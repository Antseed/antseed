// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { VerificationLib } from "../../verification/lib/VerificationLib.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

/// @notice The owner's auditor registry on its own: roles, the list, payouts and profiles.
contract AntseedAuditorRegistryTest is Test {
    uint256 private constant EPOCH = 10;

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRegistry private registry;
    uint32 private kbf;
    uint32 private billing;
    uint32 private witness;

    address private auditor = address(0xA0D1);
    address private other = address(0xA0D2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setCurrentEpoch(EPOCH);
        registry = new AntseedAuditorRegistry(address(gate), address(this));
        kbf = registry.ROLE_KBF();
        billing = registry.ROLE_BILLING();
        witness = registry.ROLE_STATE_WITNESS();
    }

    // ── roles ────────────────────────────────────────────────────────

    function test_roleConstants() public view {
        assertEq(kbf, 1);
        assertEq(witness, 2);
        assertEq(registry.ROLE_FRAUD_PROVER(), 4);
        assertEq(registry.ROLE_TEE_ATTESTATION(), 8);
        assertEq(billing, 16);
        assertEq(registry.currentEpoch(), EPOCH);
        assertEq(address(registry.emissionsGate()), address(gate));
    }

    function test_constructorRejectsNonContract() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(0x1234), address(this));
    }

    /// @dev Roles apply at once and in every epoch: the epoch argument is the seam for a later
    ///      auditor registry that checkpoints them.
    function test_roles_applyAtOnceInEveryEpoch() public {
        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorRolesSet(auditor, kbf | billing, 0);
        registry.setAuditorRoles(auditor, kbf | billing);
        assertEq(registry.roles(auditor), kbf | billing);
        assertEq(registry.rolesAt(auditor, EPOCH), kbf | billing);
        assertEq(registry.rolesAt(auditor, 0), kbf | billing);
        assertEq(registry.rolesAt(auditor, type(uint256).max), kbf | billing);
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf));
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf | billing));
        assertFalse(registry.hasRoleAt(auditor, EPOCH, kbf | witness), "every bit of the mask");
        assertFalse(registry.hasRoleAt(auditor, EPOCH, 0), "never an empty mask");
        assertTrue(registry.canActAt(auditor, EPOCH + 1, billing));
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
        registry.setAuditorRoles(auditor, kbf | billing);
        registry.setAuditorRoles(auditor, kbf | billing);
        assertEq(registry.revocationNonce(), 0, "adding roles never bumps it");

        vm.expectEmit(true, false, false, true, address(registry));
        emit IAntseedAuditorRegistry.AuditorRolesSet(auditor, kbf | witness, 1);
        registry.setAuditorRoles(auditor, kbf | witness);
        assertEq(registry.revocationNonce(), 1, "billing removed, witness added");
        assertFalse(registry.canActAt(auditor, EPOCH, billing), "removed at once");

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
        registry.setAuditorRoles(other, billing);
        registry.setAuditorRoles(third, witness);
        registry.setAuditorRoles(other, billing | kbf);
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
        registry.setAuditorRoles(address(uint160(0x10000)), billing);
        registry.setAuditorRoles(address(uint160(0x10001)), 0);
        registry.setAuditorRoles(auditor, kbf);
        assertEq(registry.auditorCount(), max, "a freed slot takes a new auditor");
    }

    function test_auditorsAtAndActors() public {
        registry.setAuditorRoles(auditor, kbf | billing);
        registry.setAuditorRoles(other, billing);
        registry.setAuditorRoles(address(0xA0D3), witness);

        address[] memory auditors = registry.auditorsAt(EPOCH, billing);
        assertEq(auditors.length, 2);
        assertEq(auditors[0], auditor);
        assertEq(auditors[1], other);
        auditors = registry.auditorsAt(EPOCH, kbf | billing);
        assertEq(auditors.length, 1);
        assertEq(auditors[0], auditor);
        assertEq(registry.auditorsAt(EPOCH, 0).length, 0);

        registry.setAuditorRoles(auditor, kbf);
        address[] memory actors = registry.actorsAt(EPOCH, billing);
        assertEq(actors.length, 1);
        assertEq(actors[0], other);
        assertEq(registry.auditorsAt(EPOCH - 1, billing).length, 1, "every epoch reads the current roles");
    }

    // ── payouts ──────────────────────────────────────────────────────

    /// @dev Unconfigured auditors receive rewards at their own address in every epoch.
    function test_payout_defaultsToTheAuditor() public view {
        assertEq(registry.payoutOf(auditor), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, 0), auditor);
        assertEq(registry.payoutOfAt(other, type(uint256).max), other);
    }

    /// @dev Only the owner routes a payout. For an auditor that held a role it takes effect from the next
    ///      epoch on (never mid-epoch), and a later write in the same epoch replaces it.
    function test_payout_onlyOwnerAndNextEpochActivation() public {
        address cold = address(0xC01D);
        address cold2 = address(0xC02D);

        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorPayout(address(0), cold);
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setAuditorPayout(auditor, address(0));

        registry.setAuditorRoles(auditor, kbf);
        address[3] memory callers = [auditor, cold, address(0xBAD)];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            registry.setAuditorPayout(auditor, callers[i]);
        }

        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, cold, EPOCH + 1);
        registry.setAuditorPayout(auditor, cold);
        assertEq(registry.payoutOf(auditor), auditor, "running epoch unchanged");
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold);
        assertEq(registry.payoutOfAt(auditor, type(uint256).max), cold);

        registry.setAuditorPayout(auditor, cold2);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold2, "later write in the same epoch wins");

        // Moving into EPOCH + 1 activates it; reads about EPOCH still return `auditor`.
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(registry.payoutOf(auditor), cold2);
        assertEq(registry.payoutOfAt(auditor, EPOCH), auditor);

        // The owner still routes it after the auditor's roles are gone.
        registry.setAuditorRoles(auditor, 0);
        registry.setAuditorPayout(auditor, cold);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold2, "running epoch still unchanged");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 2), cold);
    }

    /// @dev Before an auditor's first role on this auditor registry no epoch can have read its payout, so the
    ///      owner's setting applies at once: an auditor registry swapped in mid-epoch keeps every payout.
    function test_payout_ownerPreOnboardingAppliesAtOnce() public {
        address cold = address(0xC01D);
        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, address(0xC02D), 0);
        registry.setAuditorPayout(auditor, address(0xC02D));
        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, cold, 0);
        registry.setAuditorPayout(auditor, cold);
        registry.setAuditorPayout(other, cold);
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(other, kbf);
        assertEq(registry.payoutOf(auditor), cold);
        assertEq(registry.payoutOf(other), cold);
        assertEq(registry.payoutOfAt(auditor, 0), cold, "from epoch 0");
        assertEq(registry.payoutOfAt(auditor, EPOCH - 1), cold, "an earlier epoch too");

        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, auditor, EPOCH + 1);
        registry.setAuditorPayout(auditor, auditor);
        assertEq(registry.payoutOf(auditor), cold, "with a role: from the next epoch");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), auditor);
    }

    /// @dev An auditor that ever held a role may have been paid, so its past and running epochs never move,
    ///      not even after its roles are gone.
    function test_payout_ownerNeverRewritesEpochsOfAFormerAuditor() public {
        address cold = address(0xC01D);
        registry.setAuditorRoles(auditor, kbf);
        registry.setAuditorRoles(auditor, 0);
        vm.expectEmit(true, true, false, true, address(registry));
        emit AntseedAuditorRegistry.AuditorPayoutSet(auditor, cold, EPOCH + 1);
        registry.setAuditorPayout(auditor, cold);
        assertEq(registry.payoutOfAt(auditor, 0), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH - 1), auditor);
        assertEq(registry.payoutOf(auditor), auditor);
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold);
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

    function _letters(uint256 count) private pure returns (bytes memory b) {
        b = new bytes(count);
        for (uint256 i; i < count; ++i) {
            b[i] = "a";
        }
    }
}
