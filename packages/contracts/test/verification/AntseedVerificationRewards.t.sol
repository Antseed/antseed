// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

/// @notice Stands in for an audit contract: forwards credits as itself.
contract CreditingAudit {
    AntseedVerificationRewards public immutable rewards;

    constructor(AntseedVerificationRewards rewards_) {
        rewards = rewards_;
    }

    function credit(uint256 auditedEpoch, address auditor, uint256 credits) external returns (uint256) {
        return rewards.credit(auditedEpoch, auditor, credits);
    }
}

contract AntseedVerificationRewardsTest is Test {
    uint256 private constant EPOCH = 10;
    uint256 private constant BUDGET = 10_000e18;
    bytes32 private constant MINTER_ID = keccak256("example-verification-minter");

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRegistry private registry;
    AntseedVerificationRewards private rewards;
    CreditingAudit private kbf;
    CreditingAudit private quorum;

    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    address private carol = address(0xCA201);
    address private reserve = address(0x5E5E);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setCurrentEpoch(EPOCH - 1);
        gate.setEmissionsReserve(reserve);
        registry = new AntseedAuditorRegistry(address(gate), address(this));
        rewards = new AntseedVerificationRewards(address(gate), MINTER_ID, address(registry), address(this));
        kbf = new CreditingAudit(rewards);
        quorum = new CreditingAudit(rewards);
        _enable(kbf, 4_000);
        _enable(quorum, 1_000);
        gate.setCurrentEpoch(EPOCH);
        gate.setBudget(address(rewards), EPOCH, BUDGET);
    }

    function _enable(CreditingAudit audit, uint16 shareBps) private {
        rewards.setAudit(address(audit), true);
        rewards.setAuditShareBps(address(audit), shareBps);
        rewards.setRewardsStartEpoch(address(audit), 0);
    }

    /// @dev Sets a recipient as if set the epoch before, so it applies now.
    function _payoutNow(address auditor, address recipient) private {
        gate.setCurrentEpoch(EPOCH - 1);
        registry.setPayoutRecipient(auditor, recipient);
        gate.setCurrentEpoch(EPOCH);
    }

    function _toClaimable() private {
        gate.setCurrentEpoch(EPOCH + 2);
    }

    // ── wiring and admin ─────────────────────────────────────────────

    function test_defaults() public view {
        assertEq(address(rewards.emissionsGate()), address(gate));
        assertEq(rewards.minterId(), MINTER_ID);
        assertEq(address(rewards.auditorRegistry()), address(registry));
        assertEq(rewards.claimDelayEpochs(), 1);
        assertEq(rewards.totalShareBps(), 5_000);
        assertEq(rewards.auditCount(), 2);
        AntseedVerificationRewards.AuditConfig memory config = rewards.auditConfig(address(kbf));
        assertTrue(config.listed);
        assertTrue(config.allowed);
        assertEq(config.maxAuditorShareBps, 2_000);
        assertEq(config.maxCreditsPerAuditorPerEpoch, 100);
        assertEq(config.rewardsStartEpoch, 0);
    }

    function test_constructorValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        new AntseedVerificationRewards(address(0x1234), MINTER_ID, address(registry), address(this));
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        new AntseedVerificationRewards(address(gate), MINTER_ID, address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        new AntseedVerificationRewards(address(gate), bytes32(0), address(registry), address(this));
    }

    function test_setAudit_listsOffByDefault() public {
        CreditingAudit fresh = new CreditingAudit(rewards);
        rewards.setAudit(address(fresh), true);
        AntseedVerificationRewards.AuditConfig memory config = rewards.auditConfig(address(fresh));
        assertEq(config.rewardsStartEpoch, rewards.REWARDS_OFF(), "rewards start off");
        assertTrue(rewards.isAudit(address(fresh)));
        rewards.setAudit(address(fresh), false);
        assertFalse(rewards.isAudit(address(fresh)));
        assertTrue(rewards.auditConfig(address(fresh)).listed, "settings kept");
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.setAudit(address(0x1234), true);
    }

    function test_setAudit_capped() public {
        for (uint256 i = rewards.auditCount(); i < 32; ++i) {
            rewards.setAudit(address(new CreditingAudit(rewards)), true);
        }
        address extra = address(new CreditingAudit(rewards));
        vm.expectRevert(AntseedVerificationRewards.TooManyAudits.selector);
        rewards.setAudit(extra, true);
    }

    function test_shares_applyNextEpochAndCapTotal() public {
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH - 1), 0, "set during EPOCH - 1, applies from EPOCH");
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH), 4_000);
        rewards.setAuditShareBps(address(kbf), 2_000);
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH), 4_000, "this epoch's share never moves");
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH + 1), 2_000);
        assertEq(rewards.auditShareBps(address(kbf)), 2_000);
        assertEq(rewards.totalShareBps(), 3_000);
        vm.expectRevert(AntseedVerificationRewards.SharesExceedBps.selector);
        rewards.setAuditShareBps(address(quorum), 8_001);
        rewards.setAuditShareBps(address(quorum), 8_000);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setAuditShareBps(address(0x1234), 1);
        assertEq(rewards.auditBudget(address(kbf), EPOCH), 4_000e18);
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(address(kbf), 0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(address(kbf), 10_001);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setClaimDelayEpochs(0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setClaimDelayEpochs(9);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setRewardsStartEpoch(address(0x1234), 0);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        rewards.setAudit(address(kbf), false);
        vm.expectRevert();
        rewards.setAuditShareBps(address(kbf), 1);
        vm.expectRevert();
        rewards.setClaimDelayEpochs(2);
        vm.expectRevert();
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        vm.expectRevert();
        rewards.pause();
        vm.stopPrank();
    }

    // ── credits ──────────────────────────────────────────────────────

    function test_credit_onlyAllowedAudits() public {
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.NotAudit.selector);
        rewards.credit(EPOCH, alice, 1);
        rewards.setAudit(address(kbf), false);
        vm.expectRevert(AntseedVerificationRewards.NotAudit.selector);
        kbf.credit(EPOCH, alice, 1);
    }

    function test_credit_validation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        kbf.credit(EPOCH, address(0), 1);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        kbf.credit(EPOCH, alice, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH + 1, alice, 1);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH - 2, alice, 1);
        rewards.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        kbf.credit(EPOCH, alice, 1);
    }

    function test_credit_explicitAuditedEpochIncludingGrace() public {
        assertEq(kbf.credit(EPOCH, alice, 3), 3);
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(kbf.credit(EPOCH, alice, 2), 2, "grace credit lands in the audited epoch");
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, alice), 5);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH + 1, alice), 0);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 5);
    }

    function test_credit_noneWithoutStartOrShare() public {
        rewards.setRewardsStartEpoch(address(kbf), uint64(EPOCH + 1));
        assertEq(kbf.credit(EPOCH, alice, 3), 0, "before the start epoch");
        rewards.setRewardsStartEpoch(address(kbf), rewards.REWARDS_OFF());
        assertEq(kbf.credit(EPOCH, alice, 3), 0, "rewards off");

        CreditingAudit unshared = new CreditingAudit(rewards);
        rewards.setAudit(address(unshared), true);
        rewards.setRewardsStartEpoch(address(unshared), 0);
        assertEq(unshared.credit(EPOCH, alice, 3), 0, "no share, nothing could pay it");
        assertEq(rewards.epochTotalCredits(address(unshared), EPOCH), 0);
    }

    function test_credit_cappedPerRecipient() public {
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 5);
        assertEq(kbf.credit(EPOCH, alice, 4), 4);
        assertEq(kbf.credit(EPOCH, alice, 4), 1, "clamped to the cap");
        assertEq(kbf.credit(EPOCH, alice, 4), 0);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, alice), 5);
        assertEq(kbf.credit(EPOCH, bob, 4), 4, "per recipient");
    }

    function test_credit_keyedByPayoutRecipient() public {
        _payoutNow(alice, carol);
        _payoutNow(bob, carol);
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 5);
        kbf.credit(EPOCH, alice, 3);
        assertEq(kbf.credit(EPOCH, bob, 3), 2, "one operator's keys share one cap");
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, carol), 5);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, alice), 0);
    }

    // ── holdback and forfeit ─────────────────────────────────────────

    function test_isClaimable_holdback() public {
        assertFalse(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(EPOCH + 1);
        assertFalse(rewards.isClaimable(EPOCH), "grace epoch");
        gate.setCurrentEpoch(EPOCH + 2);
        assertTrue(rewards.isClaimable(EPOCH));
        assertFalse(rewards.isClaimable(EPOCH + 1));
        rewards.setClaimDelayEpochs(3);
        assertFalse(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(EPOCH + 4);
        assertTrue(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(1);
        assertFalse(rewards.isClaimable(0), "no underflow early on");
    }

    function test_forfeit_duringHoldbackOnly() public {
        kbf.credit(EPOCH, alice, 3);
        kbf.credit(EPOCH, bob, 1);
        gate.setCurrentEpoch(EPOCH + 1);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, alice), 0);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 1);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);

        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, bob);
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);
    }

    // ── claims ───────────────────────────────────────────────────────

    function test_claim_proRataWithShareCapAndReserve() public {
        kbf.credit(EPOCH, alice, 3);
        kbf.credit(EPOCH, bob, 1);
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);

        _toClaimable();
        // Budget 4,000: alice grosses 3,000, capped at 20% (800); 2,200 goes to the reserve.
        (uint256 reward, uint256 overflow) = rewards.pendingAuditorReward(address(kbf), alice, EPOCH);
        assertEq(reward, 800e18);
        assertEq(overflow, 2_200e18);
        vm.prank(alice);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 800e18);
        assertEq(gate.minted(alice), 800e18);
        assertEq(gate.minted(reserve), 2_200e18);
        assertTrue(rewards.claimed(address(kbf), EPOCH, alice));
        (reward,) = rewards.pendingAuditorReward(address(kbf), alice, EPOCH);
        assertEq(reward, 0);

        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);

        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        vm.prank(bob);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 1_000e18, "uncapped: a quarter of 4,000");
    }

    function test_claim_paysPayoutRecipientOfCaller() public {
        _payoutNow(alice, carol);
        kbf.credit(EPOCH, alice, 1);
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        _toClaimable();
        vm.prank(alice);
        rewards.claimAuditorReward(address(kbf), EPOCH);
        assertEq(gate.minted(carol), 4_000e18);
        assertEq(gate.minted(alice), 0);
        vm.prank(carol);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);
    }

    /// @dev H-01: a key that moves its payout to a wallet after the audited epoch still claims what
    ///      it earned as its own recipient.
    function test_claim_payoutRotationAfterEpochKeepsCredits() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        kbf.credit(EPOCH + 1, alice, 1);
        vm.prank(alice);
        registry.setPayoutRecipient(alice, carol);
        gate.setCurrentEpoch(EPOCH + 3);
        assertEq(registry.payoutOf(alice), carol);

        vm.prank(carol);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);
        vm.prank(alice);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 4_000e18);
        assertEq(gate.minted(alice), 4_000e18);

        address[] memory audits = new address[](1);
        audits[0] = address(kbf);
        uint256[] memory epochs = new uint256[](1);
        epochs[0] = EPOCH + 1;
        vm.prank(alice);
        assertEq(rewards.claimAuditorRewardsBatch(audits, epochs), 4_000e18, "batch resolves per epoch");
        assertEq(gate.minted(alice), 8_000e18);
    }

    function test_claim_auditsAreSeparateBuckets() public {
        kbf.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, alice, 1);
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        rewards.setMaxAuditorShareBps(address(quorum), 10_000);
        _toClaimable();
        vm.startPrank(alice);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 4_000e18);
        assertEq(rewards.claimAuditorReward(address(quorum), EPOCH), 1_000e18);
        vm.stopPrank();
    }

    function test_claim_overflowNeedsReserve() public {
        kbf.credit(EPOCH, alice, 1);
        gate.setEmissionsReserve(address(0));
        _toClaimable();
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);
    }

    function test_claim_paused() public {
        kbf.credit(EPOCH, alice, 1);
        _toClaimable();
        rewards.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        rewards.claimAuditorReward(address(kbf), EPOCH);
        rewards.unpause();
        vm.prank(alice);
        rewards.claimAuditorReward(address(kbf), EPOCH);
    }

    function test_claim_stoppedAuditKeepsGrantedCredits() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.setAudit(address(kbf), false);
        _toClaimable();
        vm.prank(alice);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 800e18);
    }

    function test_claimBatch_skipsAndClaims() public {
        kbf.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, alice, 1);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        kbf.credit(EPOCH + 1, alice, 1);
        _toClaimable();

        address[] memory audits = new address[](4);
        uint256[] memory epochs = new uint256[](4);
        audits[0] = address(kbf);
        epochs[0] = EPOCH;
        audits[1] = address(quorum);
        epochs[1] = EPOCH;
        audits[2] = address(kbf);
        epochs[2] = EPOCH + 1; // not claimable yet: skipped
        audits[3] = address(kbf);
        epochs[3] = EPOCH; // already claimed in this batch: skipped
        vm.prank(alice);
        uint256 total = rewards.claimAuditorRewardsBatch(audits, epochs);
        assertEq(total, 800e18 + 200e18);
        assertFalse(rewards.claimed(address(kbf), EPOCH + 1, alice));

        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorRewardsBatch(audits, epochs);

        vm.prank(bob);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorRewardsBatch(audits, epochs);
    }

    function test_claimBatch_validation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](0), new uint256[](0));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](2), new uint256[](1));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](65), new uint256[](65));
    }

    function test_claim_usesShareOfAuditedEpoch() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.setAuditShareBps(address(kbf), 1_000);
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        _toClaimable();
        vm.prank(alice);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 4_000e18, "the later change applies later");
    }

    function testFuzz_claimsNeverExceedBudget(uint8 a, uint8 b, uint8 c, uint16 capBps) public {
        capBps = uint16(bound(capBps, 1, 10_000));
        rewards.setMaxAuditorShareBps(address(kbf), capBps);
        if (a != 0) kbf.credit(EPOCH, alice, a);
        if (b != 0) kbf.credit(EPOCH, bob, b);
        if (c != 0) kbf.credit(EPOCH, carol, c);
        _toClaimable();
        address[3] memory who = [alice, bob, carol];
        for (uint256 i; i < 3; ++i) {
            if (rewards.recipientCredits(address(kbf), EPOCH, who[i]) == 0) continue;
            vm.prank(who[i]);
            rewards.claimAuditorReward(address(kbf), EPOCH);
        }
        uint256 paid = gate.minted(alice) + gate.minted(bob) + gate.minted(carol) + gate.minted(reserve);
        assertLe(paid, rewards.auditBudget(address(kbf), EPOCH));
        assertLe(gate.minted(alice), (rewards.auditBudget(address(kbf), EPOCH) * capBps) / 10_000);
    }

    // ── review regressions ───────────────────────────────────────────

    /// @dev Credits once followed the current recipient, so rotating opened a fresh capped bucket.
    function test_credit_rotationKeepsAuditedEpochRecipient() public {
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 1);
        for (uint256 i; i < 5; ++i) {
            vm.prank(registry.payoutOf(alice));
            registry.setPayoutRecipient(alice, address(uint160(0xF000 + i)));
            kbf.credit(EPOCH, alice, 1);
        }
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, alice), 1);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 1);

        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(kbf.credit(EPOCH, alice, 1), 0, "a grace credit uses the audited epoch's recipient and cap");
        assertEq(kbf.credit(EPOCH + 1, alice, 1), 1);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH + 1, registry.payoutOf(alice)), 1);
    }

    /// @dev Raising the delay after a claim once reopened forfeits and over-paid the epoch.
    function test_forfeit_closedOnceAnyoneClaimed() public {
        kbf.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        _toClaimable();
        vm.prank(alice);
        rewards.claimAuditorReward(address(kbf), EPOCH);
        assertTrue(rewards.claimStarted(address(kbf), EPOCH));
        rewards.setClaimDelayEpochs(3);
        assertFalse(rewards.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, bob);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 2);
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationRewards.GateMismatch.selector);
        new AntseedVerificationRewards(address(gate), MINTER_ID, address(otherRegistry), address(this));
    }

    function test_minterIdMatches() public {
        assertFalse(rewards.minterIdMatches(), "the gate maps this controller to another minter");
        vm.mockCall(
            address(gate),
            abi.encodeWithSelector(gate.controllerMinterIds.selector, address(rewards)),
            abi.encode(MINTER_ID)
        );
        assertTrue(rewards.minterIdMatches());
    }
}
