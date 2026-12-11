// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { VerificationLib } from "../../verification/lib/VerificationLib.sol";
import { MockAuditorBackend } from "../mocks/MockAuditorBackend.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

contract AntseedAuditorRegistryTest is Test {
    uint256 private constant EPOCH = 10;

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRegistry private registry;
    uint32 private kbf;
    uint32 private quorum;
    uint32 private witness;

    address private auditor = address(0xA0D1);
    address private other = address(0xA0D2);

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
        assertEq(address(registry.emissionsGate()), address(gate));
    }

    function test_constructorRejectsNonContract() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(0x1234), address(this));
    }

    /// @dev Roles apply at once and in every epoch: the epoch argument is the seam for a later
    ///      registry that checkpoints them.
    function test_roles_applyAtOnceInEveryEpoch() public {
        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorRolesSet(auditor, kbf | quorum, 0);
        registry.setAuditorRoles(auditor, kbf | quorum);
        assertEq(registry.roles(auditor), kbf | quorum);
        assertEq(registry.rolesAt(auditor, EPOCH), kbf | quorum);
        assertEq(registry.rolesAt(auditor, 0), kbf | quorum);
        assertEq(registry.rolesAt(auditor, type(uint256).max), kbf | quorum);
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf));
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf | quorum));
        assertFalse(registry.hasRoleAt(auditor, EPOCH, kbf | witness), "every bit of the mask");
        assertFalse(registry.hasRoleAt(auditor, EPOCH, 0), "never an empty mask");
        assertTrue(registry.canActAt(auditor, EPOCH + 1, quorum));
        assertFalse(registry.canActAt(auditor, EPOCH, witness));
        assertFalse(registry.canActAt(auditor, EPOCH, 0));
    }

    function test_roles_allThirtyTwoBitsOpen() public {
        uint32 future = uint32(1) << 31;
        registry.setAuditorRoles(auditor, future | 64);
        assertTrue(registry.canActAt(auditor, EPOCH, future));
        assertTrue(registry.canActAt(auditor, EPOCH, 64));
        assertTrue(registry.canActAt(auditor, EPOCH, future | 64));
        assertFalse(registry.canActAt(auditor, EPOCH, kbf));
        registry.setAuditorRoles(auditor, type(uint32).max);
        assertEq(registry.rolesAt(auditor, EPOCH), type(uint32).max);
    }

    /// @dev Only a removed bit bumps `revocationNonce`: adding roles, setting the same mask or
    ///      granting a first mask never does, and one call removing several bits bumps it once.
    function test_roles_revocationNonceBumpsOnlyOnRemoval() public {
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(auditor, kbf | quorum);
        registry.setAuditorRoles(auditor, kbf | quorum);
        assertEq(registry.revocationNonce(), 0, "adding roles never bumps it");

        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorRolesSet(auditor, kbf | witness, 1);
        registry.setAuditorRoles(auditor, kbf | witness);
        assertEq(registry.revocationNonce(), 1, "quorum removed, witness added");
        assertFalse(registry.canActAt(auditor, EPOCH, quorum), "removed at once");

        registry.setAuditorRoles(auditor, 0);
        assertEq(registry.revocationNonce(), 2, "two bits removed in one call");
        registry.setAuditorRoles(auditor, 0);
        assertEq(registry.revocationNonce(), 2, "nothing left to remove");
        assertFalse(registry.canActAt(auditor, EPOCH, kbf));
    }

    function test_roles_onlyOwnerAndNoZeroAddress() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorRoles(address(0), kbf);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setAuditorRoles(auditor, kbf);
    }

    // ── list ─────────────────────────────────────────────────────────

    /// @dev Granting a first mask lists an auditor, changing it keeps the slot, and clearing it
    ///      swaps the last auditor into the freed slot.
    function test_list_pushAndSwapAndPop() public {
        address third = address(0xA0D3);
        registry.setAuditorRoles(address(0xA0D0), 0);
        assertFalse(registry.isListed(address(0xA0D0)), "a zero mask never lists");
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(other, quorum);
        registry.setAuditorRoles(third, witness);
        registry.setAuditorRoles(other, quorum | kbf);
        assertEq(registry.auditorCount(), 3, "a changed mask keeps its slot");
        assertEq(registry.auditorAt(1), other);

        registry.setAuditorRoles(auditor, 0);
        assertFalse(registry.isListed(auditor));
        assertEq(registry.auditorCount(), 2);
        assertEq(registry.auditorAt(0), third, "the last auditor moved into the freed slot");
        assertEq(registry.auditorAt(1), other);

        registry.setAuditorRoles(third, 0);
        assertEq(registry.auditorCount(), 1);
        assertEq(registry.auditorAt(0), other);
        registry.setAuditorRoles(other, 0);
        assertEq(registry.auditorCount(), 0);

        registry.setAuditorRoles(auditor, kbf);
        assertTrue(registry.isListed(auditor), "a cleared key may be listed again");
        assertEq(registry.auditorAt(0), auditor);
    }

    function test_list_capped() public {
        uint256 max = registry.MAX_AUDITORS();
        for (uint256 i; i < max; ++i) {
            registry.setAuditorRoles(address(uint160(0x10000 + i)), kbf);
        }
        vm.expectRevert(AntseedAuditorRegistry.TooManyAuditors.selector);
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(address(uint160(0x10000)), quorum);
        registry.setAuditorRoles(address(uint160(0x10001)), 0);
        registry.setAuditorRoles(auditor, kbf);
        assertEq(registry.auditorCount(), max, "a freed slot takes a new auditor");
    }

    function test_rosterAndActors() public {
        registry.setAuditorRoles(auditor, kbf | quorum);
        registry.setAuditorRoles(other, quorum);
        registry.setAuditorRoles(address(0xA0D3), witness);

        address[] memory roster = registry.rosterAt(EPOCH, quorum);
        assertEq(roster.length, 2);
        assertEq(roster[0], auditor);
        assertEq(roster[1], other);
        roster = registry.rosterAt(EPOCH, kbf | quorum);
        assertEq(roster.length, 1);
        assertEq(roster[0], auditor);
        assertEq(registry.rosterAt(EPOCH, 0).length, 0);

        registry.setAuditorRoles(auditor, kbf);
        address[] memory actors = registry.actorsAt(EPOCH, quorum);
        assertEq(actors.length, 1);
        assertEq(actors[0], other);
        assertEq(registry.rosterAt(EPOCH - 1, quorum).length, 1, "every epoch reads the current roles");
    }

    // ── payouts ──────────────────────────────────────────────────────

    /// @dev Unconfigured auditors receive rewards at their own address in every epoch.
    function test_payout_defaultsToTheAuditor() public view {
        assertEq(registry.payoutOf(auditor), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, 0), auditor);
        assertEq(registry.payoutOfAt(other, type(uint256).max), other);
    }

    /// @dev `setAuditorPayout` takes effect from the next epoch on (never mid-epoch), is controlled by
    ///      the latest configured payout address or the owner, and defers to an active backend.
    function test_payout_nextEpochActivationAndControllerLock() public {
        address cold = address(0xC01D);
        address cold2 = address(0xC02D);
        address attacker = address(0xBAD);

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorPayout(address(0), cold);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorPayout(auditor, address(0));

        // An unlisted address cannot set its own payout; owner may pre-configure it.
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorPayout(auditor, cold);

        registry.setAuditorRoles(auditor, kbf);
        vm.prank(attacker);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorPayout(auditor, attacker);

        // The auditor routes future rewards to its cold wallet starting at EPOCH + 1.
        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, cold, EPOCH + 1);
        vm.prank(auditor);
        registry.setAuditorPayout(auditor, cold);
        assertEq(registry.payoutOf(auditor), auditor, "running epoch unchanged");
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold);
        assertEq(registry.payoutOfAt(auditor, type(uint256).max), cold);

        // Once a cold wallet is configured, even while pending for EPOCH + 1, the hot key cannot
        // hijack payouts anymore.
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorPayout(auditor, attacker);

        // Moving into EPOCH + 1 activates `cold`; reads about EPOCH (grace) still return `auditor`.
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(registry.payoutOf(auditor), cold);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold);

        // The cold wallet may rotate payouts even after the hot key loses its roles.
        registry.setAuditorRoles(auditor, 0);
        vm.prank(cold);
        registry.setAuditorPayout(auditor, cold2);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold, "running epoch still unchanged");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 2), cold2);

        // The owner can always override (e.g. recovery or pre-onboarding).
        registry.setAuditorPayout(auditor, auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 2), auditor, "later write in the same epoch wins");

        // An active backend owns `payoutOfAt` for its epochs; returning to built-in resumes `_payouts`.
        MockAuditorBackend v2 = _backend();
        v2.setPayout(auditor, cold);
        registry.setBackend(address(v2));
        assertEq(registry.payoutOfAt(auditor, EPOCH + 2), cold, "backend overrides built-in");
        gate.setCurrentEpoch(EPOCH + 2);
        registry.setBackend(address(0));
        assertEq(registry.payoutOfAt(auditor, EPOCH + 3), auditor, "back on built-in payout");
    }

    // ── profiles ─────────────────────────────────────────────────────

    function test_profile_setByAuditorWithARole() public {
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorProfile("Example Auditor", "", "");

        registry.setAuditorRoles(auditor, kbf);
        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorProfileSet(
            auditor, "Example Auditor", "ipfs://example-icon", "https://example.com"
        );
        vm.prank(auditor);
        registry.setAuditorProfile("Example Auditor", "ipfs://example-icon", "https://example.com");
        IAntseedAuditorRegistry.AuditorProfile memory profile = registry.auditorProfile(auditor);
        assertEq(profile.name, "Example Auditor");
        assertEq(profile.iconUri, "ipfs://example-icon");
        assertEq(profile.url, "https://example.com");

        registry.setAuditorRoles(auditor, 0);
        vm.prank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.NotAuthorized.selector);
        registry.setAuditorProfile("Example Auditor", "", "");
    }

    function test_profile_validation() public {
        registry.setAuditorRoles(auditor, kbf);
        vm.startPrank(auditor);
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile(string(new bytes(65)), "", "");
        vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
        registry.setAuditorProfile("line\nbreak", "", "");
        // Markup and anything outside printable ASCII (hidden, right-to-left, look-alike).
        string[5] memory names = [
            "<b>x</b>",
            "quote\"d",
            string(hex"4578616d706c65e2808b"),
            string(hex"e280ae4578616d706c65"),
            string(hex"45c3a97861")
        ];
        for (uint256 i; i < names.length; ++i) {
            vm.expectRevert(AntseedAuditorRegistry.InvalidProfile.selector);
            registry.setAuditorProfile(names[i], "", "");
        }
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "", string(hex"68747470733a2f2f6578616d706c652e636f6de2808b"));
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "", string(bytes(hex"68747470733a2f2f6578616d706c652e636f6d80")));
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "http://example.com/i.png", "");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "", "https://example.com/<x>");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "", "javascript:alert(1)");
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        registry.setAuditorProfile("ok", "", string(abi.encodePacked("https://", _letters(249))));
        registry.setAuditorProfile(
            string(_letters(64)), "ipfs://example-icon", string(abi.encodePacked("https://", _letters(248)))
        );
        vm.stopPrank();
    }

    function test_profile_moderation() public {
        registry.setAuditorRoles(auditor, kbf);
        vm.prank(auditor);
        registry.setAuditorProfile("Example Auditor", "", "https://example.com");
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.clearAuditorProfile(auditor);
        vm.prank(auditor);
        vm.expectRevert();
        registry.clearAuditorProfile(auditor);

        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorProfileSet(auditor, "", "", "");
        registry.clearAuditorProfile(auditor);
        IAntseedAuditorRegistry.AuditorProfile memory profile = registry.auditorProfile(auditor);
        assertEq(bytes(profile.name).length, 0);
        assertEq(bytes(profile.url).length, 0);
    }

    // ── backend ──────────────────────────────────────────────────────

    function _backend() private returns (MockAuditorBackend v2) {
        v2 = new MockAuditorBackend(address(gate));
    }

    function test_backend_validation() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBackend(address(registry));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBackend(address(0xE0A));
        MockAuditorBackend foreign = new MockAuditorBackend(address(new MockVerificationEmissionsGate()));
        vm.expectRevert(AntseedAuditorRegistry.GateMismatch.selector);
        registry.setBackend(address(foreign));
        MockAuditorBackend v2 = _backend();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH + 1), address(0));
    }

    /// @dev A backend serves every epoch-scoped read from the next epoch on; the running epoch, and
    ///      reads about it later (grace reports), stay on the roster it started with.
    function test_backend_appliesFromTheNextEpochOnly() public {
        address enclaveA = address(0xE1);
        address enclaveB = address(0xE2);
        address cold = address(0xC01D);
        registry.setAuditorRoles(auditor, kbf | quorum);
        vm.prank(auditor);
        registry.setAuditorProfile("Example Auditor", "", "");
        MockAuditorBackend v2 = _backend();
        v2.setRoles(enclaveA, quorum);
        v2.setRoles(enclaveB, quorum);
        v2.setPayout(enclaveA, cold);
        v2.setPayout(enclaveB, cold);
        v2.setNonce(7);
        v2.setProfile(enclaveA, "Example Enclave");

        vm.expectEmit(true, false, false, true, address(registry));
        emit AntseedAuditorRegistry.BackendSet(address(v2), EPOCH + 1);
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH), address(0));
        assertEq(registry.backendAt(EPOCH + 1), address(v2));
        assertEq(registry.backendAt(type(uint256).max), address(v2));

        // The running epoch stays on the built-in roster.
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        assertFalse(registry.canActAt(enclaveA, EPOCH, quorum));
        assertEq(registry.payoutOfAt(enclaveA, EPOCH), enclaveA);
        assertEq(registry.revocationNonce(), 0);
        assertEq(registry.auditorProfile(auditor).name, "Example Auditor");

        // The next epoch reads the backend.
        uint256 next = EPOCH + 1;
        assertFalse(registry.canActAt(auditor, next, kbf));
        assertTrue(registry.canActAt(enclaveA, next, quorum));
        assertTrue(registry.hasRoleAt(enclaveB, next, quorum));
        assertEq(registry.rolesAt(enclaveA, next), quorum);
        assertEq(registry.payoutOfAt(enclaveA, next), cold);
        assertEq(registry.payoutOfAt(enclaveB, next), cold, "two keys, one recipient");
        address[] memory roster = registry.rosterAt(next, quorum);
        assertEq(roster.length, 2);
        assertEq(roster[0], enclaveA);
        assertEq(registry.actorsAt(next, quorum).length, 2);
        assertEq(registry.revocationNonceAt(next), (next << 128) + 7);

        gate.setCurrentEpoch(next);
        assertEq(registry.revocationNonce(), (next << 128) + 7);
        assertEq(registry.payoutOf(enclaveA), cold);
        assertEq(registry.auditorProfile(enclaveA).name, "Example Enclave");
        assertEq(bytes(registry.auditorProfile(auditor).name).length, 0);
        // Reads about the previous epoch still go to the built-in roster, live.
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        assertEq(registry.rosterAt(EPOCH, quorum).length, 1);
        assertEq(registry.revocationNonceAt(EPOCH), 0);
        registry.setAuditorRoles(auditor, kbf);
        assertEq(registry.revocationNonceAt(EPOCH), 1, "a built-in revocation still drops its pending reports");
        assertFalse(registry.canActAt(auditor, EPOCH, quorum));
        assertEq(registry.revocationNonceAt(next), (next << 128) + 7, "and never touches the backend's");
    }

    /// @dev Backends chain, zero returns to the built-in roster, a second switch in one epoch replaces
    ///      the first, and the revocation nonce never moves backwards across a switch.
    function test_backend_chainsAndReturns() public {
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(auditor, 0);
        registry.setAuditorRoles(auditor, kbf);
        assertEq(registry.revocationNonceAt(EPOCH), 1);
        MockAuditorBackend v2 = _backend();
        MockAuditorBackend v3 = _backend();
        v2.setNonce(50);
        v2.setRoles(other, kbf);
        registry.setBackend(address(v3));
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH + 1), address(v2), "the later call in one epoch wins");

        gate.setCurrentEpoch(EPOCH + 1);
        registry.setBackend(address(v3));
        gate.setCurrentEpoch(EPOCH + 2);
        registry.setBackend(address(0));
        assertEq(registry.backendAt(EPOCH), address(0));
        assertEq(registry.backendAt(EPOCH + 1), address(v2));
        assertEq(registry.backendAt(EPOCH + 2), address(v3));
        assertEq(registry.backendAt(EPOCH + 3), address(0));
        assertTrue(registry.canActAt(other, EPOCH + 1, kbf));
        assertFalse(registry.canActAt(other, EPOCH + 2, kbf));
        assertTrue(registry.canActAt(auditor, EPOCH + 3, kbf), "back on the built-in roster");

        uint256 n0 = registry.revocationNonceAt(EPOCH);
        uint256 n1 = registry.revocationNonceAt(EPOCH + 1);
        uint256 n2 = registry.revocationNonceAt(EPOCH + 2);
        uint256 n3 = registry.revocationNonceAt(EPOCH + 3);
        assertTrue(n0 < n1 && n1 < n2 && n2 < n3, "never backwards, though v3 reports 0 after v2's 50");
        assertEq(n3, ((EPOCH + 3) << 128) + 1);
    }

    function _letters(uint256 count) private pure returns (bytes memory b) {
        b = new bytes(count);
        for (uint256 i; i < count; ++i) {
            b[i] = "a";
        }
    }
}
