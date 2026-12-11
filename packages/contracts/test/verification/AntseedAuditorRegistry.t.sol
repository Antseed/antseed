// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { VerificationLib } from "../../verification/VerificationLib.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

contract AntseedAuditorRegistryTest is Test {
    uint256 private constant EPOCH = 10;

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRegistry private registry;
    uint32 private kbf;
    uint32 private quorum;
    uint32 private witness;

    address private auditor = address(0xA0D1);
    address private operator = address(0x0FE7);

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

    /// @dev E5: the immediate path only adds roles, so the running epoch's roster never shrinks.
    function test_e5_immediateRolesOnlyAdd() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.setAuditorRolesImmediate(auditor, quorum);
        vm.expectRevert(AntseedAuditorRegistry.InvalidValue.selector);
        registry.setAuditorRolesImmediate(auditor, 0);
        registry.setAuditorRolesImmediate(auditor, kbf | quorum);
        assertEq(registry.rolesAt(auditor, EPOCH), kbf | quorum);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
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

    /// @dev Option 3.5: every one of the 32 role bits may be granted, so a new verification method
    ///      needs no registry redeployment.
    function test_roles_allThirtyTwoBitsOpen() public {
        uint32 future = uint32(1) << 31;
        registry.setAuditorRolesImmediate(auditor, future | 64);
        assertTrue(registry.canActAt(auditor, EPOCH, future));
        assertTrue(registry.canActAt(auditor, EPOCH, 64));
        assertTrue(registry.canActAt(auditor, EPOCH, future | 64));
        assertFalse(registry.canActAt(auditor, EPOCH, kbf));
        registry.setAuditorRoles(auditor, type(uint32).max);
        assertEq(registry.rolesAt(auditor, EPOCH + 1), type(uint32).max);
        address[] memory roster = registry.rosterAt(EPOCH, future);
        assertEq(roster.length, 1);
        assertEq(roster[0], auditor);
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

    // ── payout recipient ─────────────────────────────────────────────

    function _accept(address recipient) private {
        vm.prank(recipient);
        registry.acceptPayoutRecipient(auditor);
    }

    function test_payout_defaultsToAuditorAndOnlyRecipientMovesIt() public {
        assertEq(registry.payoutOf(auditor), auditor);
        vm.prank(auditor);
        registry.setPayoutRecipient(auditor, operator);
        _accept(operator);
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
        _accept(address(0x0FE8));
        gate.setCurrentEpoch(EPOCH + 2);
        assertEq(registry.payoutOf(auditor), address(0x0FE8));

        registry.setPayoutRecipient(auditor, address(0));
        gate.setCurrentEpoch(EPOCH + 3);
        assertEq(registry.payoutOf(auditor), auditor, "zero resets");
        assertEq(registry.payoutOfAt(auditor, uint256(type(uint48).max) + 1), auditor);

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setPayoutRecipient(address(0), operator);
    }

    function test_payout_ownerMovesFromNextEpochToo() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        registry.setPayoutRecipient(auditor, operator);
        _accept(operator);
        assertEq(registry.payoutOf(auditor), auditor, "even the owner never moves a running epoch's recipient");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), operator);
        assertEq(registry.payoutOfAt(auditor, EPOCH - 1), auditor);
    }

    /// @dev E1: a recipient other than the auditor must accept, so no key can make another
    ///      auditor's address its recipient and report as that auditor.
    function test_e1_recipientMustAccept() public {
        vm.prank(auditor);
        registry.setPayoutRecipient(auditor, operator);
        assertEq(registry.pendingPayoutRecipient(auditor), operator);
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(registry.payoutOf(auditor), auditor, "a proposal alone moves nothing");

        vm.prank(address(0xBAD));
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.acceptPayoutRecipient(auditor);
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.acceptPayoutRecipient(auditor);
        vm.prank(operator);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.acceptPayoutRecipient(address(0xA1));

        vm.prank(auditor);
        registry.setPayoutRecipient(auditor, address(0x0FE8));
        vm.prank(operator);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.acceptPayoutRecipient(auditor);

        _accept(address(0x0FE8));
        assertEq(registry.pendingPayoutRecipient(auditor), address(0));
        assertEq(registry.payoutOf(auditor), auditor, "accepting applies from the next epoch");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 2), address(0x0FE8));

        // The recipient proposes the next one; resetting to the auditor needs no consent and clears it.
        gate.setCurrentEpoch(EPOCH + 2);
        vm.prank(address(0x0FE8));
        registry.setPayoutRecipient(auditor, operator);
        registry.setPayoutRecipient(auditor, auditor);
        assertEq(registry.pendingPayoutRecipient(auditor), address(0));
        assertEq(registry.payoutOfAt(auditor, EPOCH + 3), auditor);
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
        _accept(operator);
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
        // E6: markup and anything outside printable ASCII (hidden, right-to-left, look-alike).
        string[5] memory names = [
            "<b>x</b>",
            "quote\"d",
            string(hex"4578616d706c65e2808b"),
            string(hex"e280ae4578616d706c65"),
            string(hex"45c3a97861")
        ];
        for (uint256 i; i < names.length; ++i) {
            vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
            registry.setAuditorProfile(auditor, names[i], "", "");
        }
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "", string(hex"68747470733a2f2f6578616d706c652e636f6de2808b"));
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "", string(bytes(hex"68747470733a2f2f6578616d706c652e636f6d80")));
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "http://example.com/i.png", "");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "", "https://example.com/<x>");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "", "javascript:alert(1)");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile(auditor, "ok", "", string(abi.encodePacked("https://", _letters(249))));
        registry.setAuditorProfile(
            auditor, "ok", "ipfs://example-icon", string(abi.encodePacked("https://", _letters(248)))
        );
        vm.stopPrank();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.clearAuditorProfile(auditor);
    }

    function _letters(uint256 count) private pure returns (bytes memory b) {
        b = new bytes(count);
        for (uint256 i; i < count; ++i) {
            b[i] = "a";
        }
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
        vm.expectRevert();
        registry.removeAuditor(address(0xFFFFFF));
    }

    /// @dev H-02: a removed key keeps its role and recipient history, so a re-listed key is never new.
    function test_removedKeyIsNeverNewAgain() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        registry.setPayoutRecipient(auditor, operator);
        _accept(operator);
        registry.setAuditorRoles(auditor, 0);
        gate.setCurrentEpoch(EPOCH + 1);
        vm.expectRevert(AntseedAuditorRegistry.RolesStillLive.selector);
        registry.removeAuditor(auditor);
        assertTrue(registry.canActAt(auditor, EPOCH, kbf), "grace-epoch reports stay possible");

        gate.setCurrentEpoch(EPOCH + 2);
        registry.removeAuditor(auditor);
        assertFalse(registry.isListed(auditor));
        registry.setAuditorRoles(auditor, kbf);
        assertTrue(registry.isListed(auditor));
        assertEq(registry.payoutOf(auditor), operator, "the recipient history stays");
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf), "the role history stays");
        assertFalse(registry.canActAt(auditor, EPOCH + 2, kbf), "re-listing applies from the next epoch");
        assertTrue(registry.canActAt(auditor, EPOCH + 3, kbf));
    }

    /// @dev I-01: removing a key drops a recipient proposal it left open, so it cannot be accepted
    ///      once the key is listed again.
    function test_i01_removeAuditorDropsPendingRecipient() public {
        registry.setAuditorRolesImmediate(auditor, kbf);
        registry.setPayoutRecipient(auditor, operator);
        assertEq(registry.pendingPayoutRecipient(auditor), operator);
        registry.setAuditorRoles(auditor, 0);
        gate.setCurrentEpoch(EPOCH + 2);
        registry.removeAuditor(auditor);
        assertEq(registry.pendingPayoutRecipient(auditor), address(0));
        registry.setAuditorRoles(auditor, kbf);
        vm.prank(operator);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.acceptPayoutRecipient(auditor);
    }
}
