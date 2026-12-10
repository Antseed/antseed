// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

contract MockAuditorBond {
    mapping(address recipient => bool bonded) public bonded;
    bool public reverts;

    function setBonded(address recipient, bool value) external {
        bonded[recipient] = value;
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function isBonded(address recipient, uint32) external view returns (bool) {
        if (reverts) revert("bond down");
        return bonded[recipient];
    }
}

contract AntseedAuditorRegistryTest is Test {
    uint256 private constant EPOCH = 10;

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRegistry private registry;
    uint32 private kbf;
    uint32 private quorum;
    uint32 private witness;

    address private auditor = address(0xA0D1);
    address private operator = address(0x0FE7);
    address private registrar = address(0x4E61);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setCurrentEpoch(EPOCH);
        registry = new AntseedAuditorRegistry(address(gate), address(this));
        kbf = registry.ROLE_KBF();
        quorum = registry.ROLE_ACTIVITY_QUORUM();
        witness = registry.ROLE_STATE_WITNESS();
    }

    // ── roles ────────────────────────────────────────────────────────

    function test_roleConstants() public view {
        assertEq(kbf, 1);
        assertEq(quorum, 2);
        assertEq(witness, 4);
        assertEq(registry.ROLE_FRAUD_PROVER(), 8);
        assertEq(registry.ROLE_TEE_ATTESTATION(), 16);
        assertEq(registry.ROLE_BILLING(), 32);
        assertEq(registry.ALL_ROLES(), 63);
        assertEq(registry.currentEpoch(), EPOCH);
    }

    function test_roles_applyFromNextEpoch() public {
        registry.setAuditorRoles(auditor, kbf | quorum);
        assertEq(registry.rolesAt(auditor, EPOCH), 0, "this epoch's roster never moves");
        assertEq(registry.rolesAt(auditor, EPOCH + 1), kbf | quorum);
        assertEq(registry.rolesAt(auditor, EPOCH + 30), kbf | quorum);
        assertTrue(registry.hasRoleAt(auditor, EPOCH + 1, kbf));
        assertTrue(registry.hasRoleAt(auditor, EPOCH + 1, kbf | quorum));
        assertFalse(registry.hasRoleAt(auditor, EPOCH + 1, kbf | witness), "every bit is required");
        assertFalse(registry.hasRoleAt(auditor, EPOCH + 1, 0), "an empty mask is never held");
        assertEq(registry.auditorCount(), 1);
        assertEq(registry.auditorAt(0), auditor);
    }

    function test_roles_immediateAndHistory() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        gate.setCurrentEpoch(EPOCH + 2);
        registry.setAuditorRoles(auditor, 0);
        assertTrue(registry.hasRoleAt(auditor, EPOCH + 2, kbf), "removal applies next epoch");
        assertFalse(registry.hasRoleAt(auditor, EPOCH + 3, kbf));
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf), "history is kept");
        assertEq(registry.rolesAt(auditor, EPOCH - 1), 0);
    }

    function test_roles_sameEpochChangeReplaces() public {
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(auditor, quorum);
        assertEq(registry.rolesAt(auditor, EPOCH + 1), quorum);
    }

    function test_roles_pendingChangeCannotBeReordered() public {
        registry.setAuditorRoles(auditor, kbf);
        vm.expectRevert(AntseedAuditorRegistry.PendingRoleChange.selector);
        registry.setAuditorRolesImmediate(auditor, quorum);
    }

    function test_roles_validation() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorRoles(address(0), kbf);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.setAuditorRoles(auditor, 64);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.setAuditorRoles(auditor, 0);

        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setAuditorRoles(auditor, kbf);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setAuditorRolesImmediate(auditor, kbf);
    }

    function test_roles_hugeEpochIsFalse() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        assertEq(registry.rolesAt(auditor, uint256(type(uint48).max) + 1 + EPOCH), 0);
        assertFalse(registry.canActAt(auditor, uint256(type(uint48).max) + 1, kbf));
    }

    function test_roles_listCapped() public {
        for (uint256 i; i < 256; ++i) {
            registry.setAuditorRolesImmediate(address(uint160(0x10000 + i)), kbf);
        }
        vm.expectRevert(AntseedAuditorRegistry.TooManyAuditors.selector);
        registry.setAuditorRolesImmediate(address(0xFFFFFF), kbf);
        registry.setAuditorRoles(address(0x10000), quorum);
    }

    // ── suspension ───────────────────────────────────────────────────

    function test_suspend_stopsAtOnceAndBumpsNonceOnce() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        assertEq(registry.revocationNonce(), 0);
        registry.setSuspended(auditor, true);
        assertFalse(registry.canActAt(auditor, EPOCH, kbf));
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf), "role history untouched");
        assertEq(registry.revocationNonce(), 1);
        registry.setSuspended(auditor, true);
        assertEq(registry.revocationNonce(), 1, "only a new suspension bumps");
        registry.setSuspended(auditor, false);
        assertEq(registry.revocationNonce(), 1);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setSuspended(address(0), true);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setSuspended(auditor, true);
    }

    // ── registrars and attestation ───────────────────────────────────

    function test_registrar_registersAttestedAuditor() public {
        registry.setRegistrar(registrar, kbf | quorum);
        assertTrue(registry.registrars(registrar));
        vm.prank(registrar);
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image"), uint64(EPOCH + 4), true);
        assertEq(registry.registrarOf(auditor), registrar);
        IAntseedAuditorRegistry.AuditorMeta memory meta = registry.auditorMeta(auditor);
        assertEq(meta.payoutRecipient, operator, "a new key's recipient applies at once");
        assertEq(meta.measurementHash, keccak256("image"));
        assertEq(meta.attestedUntilEpoch, EPOCH + 4);
        assertEq(registry.payoutOf(auditor), operator);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        assertTrue(registry.canActAt(auditor, EPOCH + 3, kbf));
        assertFalse(registry.canActAt(auditor, EPOCH + 4, kbf), "attestation expired");

        vm.prank(registrar);
        registry.refreshAttestation(auditor, keccak256("image-2"), uint64(EPOCH + 8));
        assertTrue(registry.canActAt(auditor, EPOCH + 6, kbf));
        assertEq(registry.auditorMeta(auditor).measurementHash, keccak256("image-2"));

        vm.prank(registrar);
        registry.registerAttestedAuditor(address(0xA0D2), operator, quorum, keccak256("image"), 0, false);
        assertFalse(registry.canActAt(address(0xA0D2), EPOCH, quorum), "not immediate: next epoch");
        assertTrue(registry.canActAt(address(0xA0D2), EPOCH + 1, quorum));
        assertTrue(registry.canActAt(address(0xA0D2), EPOCH + 1_000, quorum), "0 never expires");
    }

    function test_registrar_validation() public {
        vm.prank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, operator, kbf, bytes32(0), 0, true);

        registry.setRegistrar(registrar, kbf);
        vm.startPrank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.registerAttestedAuditor(address(0), operator, kbf, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.registerAttestedAuditor(auditor, address(0), kbf, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.registerAttestedAuditor(auditor, operator, 0, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.registerAttestedAuditor(auditor, operator, kbf, bytes32(0), uint64(EPOCH), true);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.refreshAttestation(auditor, bytes32(0), 0);
        vm.stopPrank();

        registry.setRegistrar(registrar, 0);
        vm.prank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, operator, kbf, bytes32(0), 0, true);

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setRegistrar(address(0), kbf);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.setRegistrar(registrar, 64);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setRegistrar(registrar, kbf);
    }

    // ── payout recipient ─────────────────────────────────────────────

    function test_payout_defaultsToAuditorAndOnlyRecipientMovesIt() public {
        assertEq(registry.payoutOf(auditor), auditor);
        vm.prank(auditor);
        registry.setPayoutRecipient(auditor, operator);
        assertEq(registry.payoutOf(auditor), auditor, "applies from the next epoch");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), operator);
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(registry.payoutOf(auditor), operator);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor, "history is kept");

        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setPayoutRecipient(auditor, address(0xE71));

        vm.prank(operator);
        registry.setPayoutRecipient(auditor, address(0x0FE8));
        gate.setCurrentEpoch(EPOCH + 2);
        assertEq(registry.payoutOf(auditor), address(0x0FE8));

        registry.setPayoutRecipient(auditor, address(0));
        gate.setCurrentEpoch(EPOCH + 3);
        assertEq(registry.payoutOf(auditor), auditor, "zero resets");
        assertEq(registry.payoutOfAt(auditor, uint256(type(uint48).max) + 1), auditor);

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setPayoutRecipient(address(0), operator);
    }

    // ── bond module ──────────────────────────────────────────────────

    function test_bond_checkedOnPayoutRecipientAndFailsClosed() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        registry.setPayoutRecipient(auditor, operator);
        gate.setCurrentEpoch(EPOCH + 1);
        MockAuditorBond bond = new MockAuditorBond();
        registry.setBondModule(address(bond));
        assertFalse(registry.canActAt(auditor, EPOCH + 1, kbf), "not bonded");
        bond.setBonded(auditor, true);
        assertFalse(registry.canActAt(auditor, EPOCH + 1, kbf), "the bond is the recipient's");
        bond.setBonded(operator, true);
        assertTrue(registry.canActAt(auditor, EPOCH + 1, kbf));
        bond.setReverts(true);
        assertFalse(registry.canActAt(auditor, EPOCH + 1, kbf), "a reverting bond module fails closed");

        registry.setBondModule(address(0));
        assertTrue(registry.canActAt(auditor, EPOCH + 1, kbf));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBondModule(address(0x1234));
    }

    // ── roster ───────────────────────────────────────────────────────

    function test_rosterAt_filtersByCanAct() public {
        address a = address(0xA1);
        address b = address(0xA2);
        address c = address(0xA3);
        registry.setAuditorRolesImmediate(a, kbf | quorum);
        registry.setAuditorRolesImmediate(b, quorum);
        registry.setAuditorRoles(c, kbf);
        address[] memory roster = registry.rosterAt(EPOCH, kbf);
        assertEq(roster.length, 1);
        assertEq(roster[0], a);
        roster = registry.rosterAt(EPOCH + 1, kbf);
        assertEq(roster.length, 2);
        registry.setSuspended(a, true);
        roster = registry.rosterAt(EPOCH, quorum);
        assertEq(roster.length, 2, "a suspension never moves a running epoch's roster");
        roster = registry.actorsAt(EPOCH, quorum);
        assertEq(roster.length, 1, "it only stops the auditor acting");
        assertEq(roster[0], b);
    }

    // ── profiles ─────────────────────────────────────────────────────

    function test_profile_setByAuditorOrRecipient() public {
        registry.setAuditorRoles(auditor, kbf);
        vm.prank(auditor);
        registry.setAuditorProfile(auditor, "Example Auditor", "ipfs://example-icon", "https://example.com");
        IAntseedAuditorRegistry.AuditorProfile memory profile = registry.auditorProfile(auditor);
        assertEq(profile.name, "Example Auditor");
        assertEq(profile.iconUri, "ipfs://example-icon");
        assertEq(profile.url, "https://example.com");

        registry.setPayoutRecipient(auditor, operator);
        gate.setCurrentEpoch(EPOCH + 1);
        vm.prank(operator);
        registry.setAuditorProfile(auditor, "Renamed", "", "");
        assertEq(registry.auditorProfile(auditor).name, "Renamed");

        vm.prank(address(0xBAD));
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorProfile(auditor, "x", "", "");

        registry.clearAuditorProfile(auditor);
        assertEq(registry.auditorProfile(auditor).name, "");
    }

    function test_profile_needsRoleAndNoSuspension() public {
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorProfile(auditor, "x", "", "");
        registry.setAuditorRolesImmediate(auditor, kbf);
        registry.setSuspended(auditor, true);
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorProfile(auditor, "x", "", "");
    }

    function test_profile_validation() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        vm.startPrank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, string(new bytes(65)), "", "");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, "line\nbreak", "", "");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, "ok", "http://example.com/i.png", "");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, "ok", "", "https://example.com/<x>");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, "ok", "", "javascript:alert(1)");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(auditor, "ok", "", string(abi.encodePacked("https://", new bytes(249))));
        vm.stopPrank();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.clearAuditorProfile(auditor);
    }

    function test_constructorRejectsNonContract() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(0x1234), address(this));
    }

    // ── review regressions ───────────────────────────────────────────

    function test_removeAuditor_recyclesSlots() public {
        for (uint256 i; i < 256; ++i) {
            registry.setAuditorRolesImmediate(address(uint160(0x10000 + i)), kbf);
        }
        address retired = address(0x10000);
        vm.expectRevert(AntseedAuditorRegistry.RolesStillLive.selector);
        registry.removeAuditor(retired);
        registry.setAuditorRoles(retired, 0);
        vm.expectRevert(AntseedAuditorRegistry.RolesStillLive.selector);
        registry.removeAuditor(retired);

        gate.setCurrentEpoch(EPOCH + 1);
        vm.expectRevert(AntseedAuditorRegistry.RolesStillLive.selector);
        registry.removeAuditor(retired);
        gate.setCurrentEpoch(EPOCH + 2);
        registry.removeAuditor(retired);
        assertFalse(registry.isListed(retired));
        assertEq(registry.auditorCount(), 255);
        assertEq(registry.auditorAt(0), address(0x10000 + 255), "the last key took the slot");
        assertTrue(registry.hasRoleAt(retired, EPOCH, kbf), "history stays");

        registry.setAuditorRolesImmediate(address(0xFFFFFF), kbf);
        assertEq(registry.auditorCount(), 256);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.removeAuditor(retired);
        vm.prank(address(0xBAD));
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.removeAuditor(address(0xFFFFFF));
    }

    function test_registrar_removesOnlyItsOwnRetiredKeys() public {
        registry.setRegistrar(registrar, kbf);
        vm.prank(registrar);
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image"), 0, true);
        registry.setAuditorRolesImmediate(address(0xA0D2), kbf);
        registry.setAuditorRoles(auditor, 0);
        registry.setAuditorRoles(address(0xA0D2), 0);
        gate.setCurrentEpoch(EPOCH + 2);
        vm.startPrank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.removeAuditor(address(0xA0D2));
        registry.removeAuditor(auditor);
        vm.stopPrank();
        assertEq(registry.registrarOf(auditor), registrar, "a removed key keeps its registrar");
    }

    /// @dev H-02: a removed key keeps its grace epoch, its registrar and its current recipient.
    function test_removedKeyIsNeverNewAgain() public {
        address other = address(0x4E62);
        registry.setRegistrar(registrar, kbf);
        registry.setRegistrar(other, kbf);
        vm.prank(registrar);
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image"), 0, true);
        registry.setAuditorRoles(auditor, 0);
        gate.setCurrentEpoch(EPOCH + 1);
        vm.prank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.RolesStillLive.selector);
        registry.removeAuditor(auditor);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf), "grace-epoch reports stay possible");

        gate.setCurrentEpoch(EPOCH + 2);
        vm.prank(registrar);
        registry.removeAuditor(auditor);

        vm.prank(other);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, address(0xE71), kbf, bytes32(0), 0, true);
        vm.prank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, address(0xE71), kbf, bytes32(0), 0, true);

        vm.prank(registrar);
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image-2"), 0, true);
        assertTrue(registry.isListed(auditor));

        // Even the owner moves a known key's recipient only from the next epoch.
        registry.setAuditorRoles(auditor, 0);
        gate.setCurrentEpoch(EPOCH + 4);
        registry.removeAuditor(auditor);
        registry.registerAttestedAuditor(auditor, address(0xE71), kbf, bytes32(0), 0, true);
        assertEq(registry.payoutOf(auditor), operator);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 5), address(0xE71));
        assertEq(registry.registrarOf(auditor), registrar);
    }

    function test_registrar_scopedToItsKeysRolesAndRecipients() public {
        address other = address(0x4E62);
        registry.setRegistrar(registrar, kbf);
        registry.setRegistrar(other, kbf | quorum);
        address safeKey = address(0x5AFE);
        registry.setAuditorRolesImmediate(safeKey, kbf);

        vm.startPrank(registrar);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, operator, quorum, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(safeKey, operator, kbf, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.refreshAttestation(safeKey, bytes32(0), uint64(EPOCH + 1));
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image"), uint64(EPOCH + 4), true);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, address(0xE71), kbf, keccak256("image-2"), 0, true);
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image-2"), uint64(EPOCH + 8), true);
        vm.stopPrank();
        assertEq(registry.auditorMeta(auditor).attestedUntilEpoch, EPOCH + 8);

        vm.startPrank(other);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.registerAttestedAuditor(auditor, operator, kbf, bytes32(0), 0, true);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.refreshAttestation(auditor, bytes32(0), 0);
        vm.stopPrank();
        assertEq(registry.payoutOf(auditor), operator);

        // The owner may move an existing key's recipient, from the next epoch.
        registry.registerAttestedAuditor(auditor, address(0xE71), kbf, keccak256("image-3"), 0, false);
        assertEq(registry.payoutOf(auditor), operator);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), address(0xE71));
    }

    function test_attestationExpiry_stopsGraceReports() public {
        registry.registerAttestedAuditor(auditor, operator, kbf, keccak256("image"), uint64(EPOCH + 1), true);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        gate.setCurrentEpoch(EPOCH + 1);
        assertFalse(registry.canActAt(auditor, EPOCH, kbf), "expired now, even for the grace epoch");
    }

    function test_payout_firstRecipientOfNewKeyAppliesAtOnce() public {
        registry.registerAttestedAuditor(auditor, operator, kbf, bytes32(0), 0, true);
        assertEq(registry.payoutOf(auditor), operator);
        assertEq(registry.payoutOfAt(auditor, EPOCH - 1), auditor, "no recipient before registration");
    }
}
