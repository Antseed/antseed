// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

/// @notice Stands in for an audit contract: forwards credits as itself.
contract CreditingAudit {
    AntseedVerificationRewards public immutable rewards;

    constructor(AntseedVerificationRewards rewards_) {
        rewards = rewards_;
    }

    function credit(uint256 auditedEpoch, address recipient, uint256 credits) external returns (uint256) {
        return rewards.credit(auditedEpoch, recipient, credits);
    }
}

contract AntseedVerificationRewardsTest is Test {
    uint256 private constant EPOCH = 10;
    uint256 private constant BUDGET = 10_000e18;
    bytes32 private constant MINTER_ID = keccak256("example-verification-minter");

    MockVerificationEmissionsGate private gate;
    AntseedVerificationRewards private rewards;
    CreditingAudit private kbf;
    CreditingAudit private quorum;

    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    address private carol = address(0xCA201);
    address private cold = address(0xC01D);
    address private reserve = address(0x5E5E);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setEmissionsReserve(reserve);
        // Credits land only in the current epoch; with the default delay of 0, e is claimable at e + 1.
        gate.setCurrentEpoch(EPOCH - 1);
        rewards = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        kbf = new CreditingAudit(rewards);
        quorum = new CreditingAudit(rewards);
        rewards.setAudit(address(kbf), true);
        rewards.setAudit(address(quorum), true);
        rewards.setRewardsStartEpoch(uint64(rewards.firstEpoch()));
        gate.setCurrentEpoch(EPOCH);
        gate.setBudget(address(rewards), EPOCH, BUDGET);
    }

    /// @dev Sets the share cap as if set the epoch before, so it applies now.
    function _capNow(uint16 shareBps) private {
        uint256 epoch = gate.currentEpoch();
        gate.setCurrentEpoch(epoch - 1);
        rewards.setMaxAuditorShareBps(shareBps);
        gate.setCurrentEpoch(epoch);
    }

    /// @dev Epoch e is claimable from e + 1 with the default delay of 0.
    function _toClaimable() private {
        gate.setCurrentEpoch(EPOCH + 1);
    }

    function _claimAs(address recipient) private returns (uint256) {
        vm.prank(recipient);
        return rewards.claimAuditorReward(EPOCH);
    }

    // ── wiring and admin ─────────────────────────────────────────────

    function test_defaults() public view {
        assertEq(address(rewards.emissionsGate()), address(gate));
        assertEq(rewards.minterId(), MINTER_ID);
        assertEq(rewards.MIN_CLAIM_DELAY_EPOCHS(), 0);
        assertEq(rewards.MAX_CLAIM_DELAY_EPOCHS(), 8);
        assertEq(rewards.claimDelayEpochs(), 0);
        assertEq(rewards.firstEpoch(), EPOCH);
        assertEq(rewards.rewardsStartEpoch(), EPOCH);
        assertEq(rewards.maxCreditsPerAuditorPerEpoch(), 100);
        assertEq(rewards.maxAuditorShareBpsAt(EPOCH), 2_000, "default share cap");
        assertEq(rewards.highestClaimableEpochPlusOne(), 0);
        assertEq(rewards.epochBudget(EPOCH), BUDGET);
        assertTrue(rewards.isAudit(address(kbf)));
        assertTrue(rewards.isAudit(address(quorum)));
    }

    function test_constructorValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        new AntseedVerificationRewards(address(0x1234), MINTER_ID, address(this));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        new AntseedVerificationRewards(address(gate), bytes32(0), address(this));
    }

    function test_freshContract_rewardsOff() public {
        AntseedVerificationRewards fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        assertEq(fresh.rewardsStartEpoch(), fresh.REWARDS_OFF());
        assertFalse(fresh.isAudit(address(kbf)));
    }

    function test_setAudit_toggles() public {
        CreditingAudit fresh = new CreditingAudit(rewards);
        assertFalse(rewards.isAudit(address(fresh)));
        vm.expectEmit(true, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.AuditSet(address(fresh), true);
        rewards.setAudit(address(fresh), true);
        assertTrue(rewards.isAudit(address(fresh)));
        rewards.setAudit(address(fresh), false);
        assertFalse(rewards.isAudit(address(fresh)));
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.setAudit(address(0x1234), true);
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(10_001);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxCreditsPerAuditorPerEpoch(0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setClaimDelayEpochs(9);
        rewards.setClaimDelayEpochs(8);
        rewards.setClaimDelayEpochs(0);
        assertEq(rewards.claimDelayEpochs(), 0, "0 is a valid delay");

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        rewards.setAudit(address(kbf), false);
        vm.expectRevert();
        rewards.setRewardsStartEpoch(uint64(EPOCH + 1));
        vm.expectRevert();
        rewards.setMaxAuditorShareBps(1);
        vm.expectRevert();
        rewards.setMaxCreditsPerAuditorPerEpoch(1);
        vm.expectRevert();
        rewards.setClaimDelayEpochs(2);
        vm.expectRevert();
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        vm.expectRevert();
        rewards.pause();
        vm.expectRevert();
        rewards.unpause();
        vm.stopPrank();
    }

    function test_settingsEmit() public {
        vm.expectEmit(false, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.RewardsStartEpochSet(uint64(EPOCH + 2));
        rewards.setRewardsStartEpoch(uint64(EPOCH + 2));
        vm.expectEmit(false, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.MaxAuditorShareBpsSet(5_000, EPOCH + 1);
        rewards.setMaxAuditorShareBps(5_000);
        vm.expectEmit(false, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.MaxCreditsPerAuditorPerEpochSet(7);
        rewards.setMaxCreditsPerAuditorPerEpoch(7);
        assertEq(rewards.maxCreditsPerAuditorPerEpoch(), 7);
        vm.expectEmit(false, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.ClaimDelayEpochsSet(3);
        rewards.setClaimDelayEpochs(3);
    }

    // ── credits ──────────────────────────────────────────────────────

    function test_credit_onlyAllowedAudits() public {
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.NotAudit.selector);
        rewards.credit(EPOCH, alice, 1);
        rewards.setAudit(address(kbf), false);
        vm.expectRevert(AntseedVerificationRewards.NotAudit.selector);
        kbf.credit(EPOCH, alice, 1);
        assertEq(quorum.credit(EPOCH, alice, 1), 1, "the other audit still credits");
    }

    function test_credit_validation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        kbf.credit(EPOCH, address(0), 1);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        kbf.credit(EPOCH, alice, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH + 1, alice, 1);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH - 1, alice, 1);
        rewards.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        kbf.credit(EPOCH, alice, 1);
        rewards.unpause();
        assertEq(kbf.credit(EPOCH, alice, 1), 1);
    }

    /// @dev An epoch closes to credits the second the next one starts.
    function test_credit_currentEpochOnly() public {
        assertEq(kbf.credit(EPOCH, alice, 3), 3);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH, alice, 2);
        assertEq(kbf.credit(EPOCH + 1, alice, 2), 2, "the new epoch takes its own credits");
        assertEq(rewards.recipientCredits(EPOCH, alice), 3);
        assertEq(rewards.recipientCredits(EPOCH + 1, alice), 2);
        assertEq(rewards.epochTotalCredits(EPOCH), 3);
        assertEq(rewards.epochTotalCredits(EPOCH + 1), 2);
    }

    function test_credit_noneWhenEpochUnfunded() public {
        gate.setCurrentEpoch(EPOCH + 1);
        // EPOCH + 1 has rewards enabled, but the emissions gate has not funded it (budget == 0).
        assertEq(rewards.epochBudget(EPOCH + 1), 0);
        assertEq(kbf.credit(EPOCH + 1, alice, 3), 0, "unfunded epoch records no unclaimable credits");
        assertEq(rewards.recipientCredits(EPOCH + 1, alice), 0);
        assertEq(rewards.epochTotalCredits(EPOCH + 1), 0);
    }

    function test_credit_noneBeforeStartOrWhileOff() public {
        rewards.setRewardsStartEpoch(uint64(EPOCH + 1));
        assertEq(kbf.credit(EPOCH, alice, 3), 0, "before the start epoch");
        rewards.setRewardsStartEpoch(rewards.REWARDS_OFF());
        assertEq(kbf.credit(EPOCH, alice, 3), 0, "rewards off");
        assertEq(rewards.epochTotalCredits(EPOCH), 0);
    }

    /// @dev Indexers still see which module granted the credits.
    function test_credit_emitsGrantingAudit() public {
        vm.expectEmit(true, true, true, true, address(rewards));
        emit IAntseedVerificationRewards.CreditsRecorded(address(quorum), EPOCH, alice, 4, 4);
        quorum.credit(EPOCH, alice, 4);
    }

    /// @dev The per-recipient credit cap counts every audit's credits together.
    function test_credit_capSharedAcrossAudits() public {
        rewards.setMaxCreditsPerAuditorPerEpoch(5);
        assertEq(kbf.credit(EPOCH, alice, 4), 4);
        assertEq(quorum.credit(EPOCH, alice, 4), 1, "clamped to what is left of the shared cap");
        assertEq(kbf.credit(EPOCH, alice, 4), 0);
        assertEq(rewards.recipientCredits(EPOCH, alice), 5);
        assertEq(quorum.credit(EPOCH, bob, 4), 4, "per recipient");
        assertEq(kbf.credit(EPOCH, bob, type(uint256).max), 1, "any request is clamped, never overflows");
        assertEq(rewards.epochTotalCredits(EPOCH), 10);
    }

    // ── one shared pool ──────────────────────────────────────────────

    /// @dev Credits from two audits land in one pool and split the whole epoch budget by credits alone.
    function test_sharedPool_splitsByCreditsAcrossAudits() public {
        _capNow(10_000);
        kbf.credit(EPOCH, alice, 3);
        quorum.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, bob, 1);
        assertEq(rewards.recipientCredits(EPOCH, alice), 4);
        assertEq(rewards.epochTotalCredits(EPOCH), 5);
        _toClaimable();
        assertEq(_claimAs(alice), 8_000e18);
        assertEq(_claimAs(bob), 2_000e18);
        assertEq(gate.epochMinted(EPOCH), BUDGET, "the whole budget is paid");
        assertEq(rewards.pendingEpochRemainder(EPOCH), 0);
    }

    /// @dev A stopped audit grants nothing new, but what it granted stays in the pool.
    function test_sharedPool_stoppedAuditKeepsGrantedCredits() public {
        _capNow(10_000);
        kbf.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, bob, 1);
        rewards.setAudit(address(kbf), false);
        _toClaimable();
        assertEq(_claimAs(alice), 5_000e18);
        assertEq(_claimAs(bob), 5_000e18);
    }

    // ── claim window and holdback ────────────────────────────────────

    uint256 private constant GENESIS = 1_000_000;

    /// @dev Rewards with the default delay on a clock that warps, deployed in E - 1 with one audit.
    function _freshRewards() private returns (AntseedVerificationRewards fresh, CreditingAudit audit) {
        gate.setSchedule(GENESIS, 7 days);
        _at(EPOCH - 1, 0);
        fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        audit = new CreditingAudit(fresh);
        fresh.setAudit(address(audit), true);
        fresh.setRewardsStartEpoch(uint64(fresh.firstEpoch()));
        gate.setBudget(address(fresh), EPOCH, BUDGET);
        _at(EPOCH, 0);
    }

    /// @dev Epoch `epoch`, `offset` seconds in.
    function _at(uint256 epoch, uint256 offset) private {
        gate.setCurrentEpoch(epoch);
        vm.warp(GENESIS + epoch * 7 days + offset);
    }

    /// @dev With the default delay of 0, credits for E arrive during E, the owner may forfeit during E,
    ///      and E is claimable from the first block of E + 1.
    function test_window_defaultClaimableNextEpoch() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        audit.credit(EPOCH, alice, 2);
        audit.credit(EPOCH, bob, 1);
        assertFalse(fresh.isClaimable(EPOCH));
        fresh.forfeitAuditorEpochCredits(EPOCH, bob);
        _at(EPOCH, 7 days - 1);
        audit.credit(EPOCH, carol, 2);
        assertFalse(fresh.isClaimable(EPOCH), "not before the epoch ends");

        _at(EPOCH + 1, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, alice, 1);
        assertTrue(fresh.isClaimable(EPOCH), "claimable the second the next epoch starts");
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        fresh.forfeitAuditorEpochCredits(EPOCH, carol);
        // 10,000 over alice 2 and carol 2: 5,000 gross each, capped at 20% (2,000).
        vm.prank(alice);
        assertEq(fresh.claimAuditorReward(EPOCH), 2_000e18);
        assertEq(gate.minted(reserve), 3_000e18);
    }

    /// @dev A longer delay holds E back for that many whole epochs after it ends: with 2, the owner may
    ///      forfeit through E + 2, and E is claimable at E + 3.
    function test_window_longerHoldback() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        fresh.setClaimDelayEpochs(2);
        audit.credit(EPOCH, alice, 1);
        audit.credit(EPOCH, bob, 1);
        _at(EPOCH + 1, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, carol, 1);
        _at(EPOCH + 2, 7 days - 1);
        assertFalse(fresh.isClaimable(EPOCH), "held back");
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        fresh.claimAuditorReward(EPOCH);
        fresh.forfeitAuditorEpochCredits(EPOCH, bob);
        _at(EPOCH + 3, 0);
        assertTrue(fresh.isClaimable(EPOCH));
        vm.prank(alice);
        assertEq(fresh.claimAuditorReward(EPOCH), 2_000e18);
    }

    function test_isClaimable_byDelay() public {
        gate.setCurrentEpoch(0);
        assertFalse(rewards.isClaimable(0), "the current epoch never is");
        gate.setCurrentEpoch(EPOCH);
        assertFalse(rewards.isClaimable(EPOCH));
        assertTrue(rewards.isClaimable(EPOCH - 1));
        gate.setCurrentEpoch(EPOCH + 1);
        assertTrue(rewards.isClaimable(EPOCH), "e + 1 with the default delay");
        assertFalse(rewards.isClaimable(EPOCH + 1));

        gate.setCurrentEpoch(EPOCH);
        rewards.setClaimDelayEpochs(3);
        gate.setCurrentEpoch(EPOCH + 3);
        assertFalse(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(EPOCH + 4);
        assertTrue(rewards.isClaimable(EPOCH), "e + 1 + claimDelayEpochs");
    }

    /// @dev Raising the delay never re-locks a claimable epoch, reopens its credits or its forfeit window.
    function test_claimDelay_raiseNeverRelocks() public {
        kbf.credit(EPOCH, alice, 1);
        _toClaimable();
        assertTrue(rewards.isClaimable(EPOCH));
        rewards.setClaimDelayEpochs(8);
        assertEq(rewards.highestClaimableEpochPlusOne(), EPOCH + 1);
        assertTrue(rewards.isClaimable(EPOCH), "still claimable");
        assertFalse(rewards.isClaimable(EPOCH + 1), "later epochs follow the new delay");
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH, bob, 1);
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        assertEq(_claimAs(alice), 2_000e18);

        rewards.setClaimDelayEpochs(0);
        gate.setCurrentEpoch(EPOCH + 2);
        assertTrue(rewards.isClaimable(EPOCH + 1), "lowering it opens later epochs as usual");
    }

    // ── forfeit ──────────────────────────────────────────────────────

    function test_forfeit_beforeClaimableOnly() public {
        kbf.credit(EPOCH, alice, 3);
        quorum.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        vm.expectEmit(true, true, false, true, address(rewards));
        emit IAntseedVerificationRewards.CreditsForfeited(EPOCH, alice, 4);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        assertEq(rewards.recipientCredits(EPOCH, alice), 0, "every audit's credits");
        assertEq(rewards.epochTotalCredits(EPOCH), 1);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);

        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, bob);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        _claimAs(alice);
    }

    /// @dev With a 1-epoch delay a credit landed in the last block of e can still be forfeited in e + 1.
    function test_forfeit_inHoldbackEpoch() public {
        rewards.setClaimDelayEpochs(1);
        kbf.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        gate.setCurrentEpoch(EPOCH + 1);
        assertFalse(rewards.isClaimable(EPOCH));
        (uint256 reward,) = rewards.pendingAuditorReward(alice, EPOCH);
        assertEq(reward, 0);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        gate.setCurrentEpoch(EPOCH + 2);
        assertTrue(rewards.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, bob);
        assertEq(_claimAs(bob), 2_000e18);
    }

    /// @dev Raising the delay after a claim never reopens forfeits: an epoch never stops being claimable.
    function test_forfeit_closedOnceAnyoneClaimed() public {
        kbf.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        _toClaimable();
        _claimAs(alice);
        rewards.setClaimDelayEpochs(3);
        assertTrue(rewards.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(EPOCH, bob);
        assertEq(rewards.epochTotalCredits(EPOCH), 2);
    }

    // ── claims ───────────────────────────────────────────────────────

    function test_claim_proRataWithShareCapAndReserve() public {
        kbf.credit(EPOCH, alice, 3);
        quorum.credit(EPOCH, bob, 1);
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        rewards.claimAuditorReward(EPOCH);

        _toClaimable();
        // Budget 10,000: alice grosses 7,500, capped at 20% (2,000); 5,500 goes to the reserve.
        (uint256 reward, uint256 overflow) = rewards.pendingAuditorReward(alice, EPOCH);
        assertEq(reward, 2_000e18);
        assertEq(overflow, 5_500e18);
        vm.expectEmit(true, true, false, true, address(rewards));
        emit IAntseedVerificationRewards.AuditorRewardClaimed(EPOCH, alice, 3, 4, 7_500e18, 2_000e18, 5_500e18);
        assertEq(_claimAs(alice), 2_000e18);
        assertEq(gate.minted(alice), 2_000e18);
        assertEq(gate.minted(reserve), 5_500e18);
        assertTrue(rewards.claimed(EPOCH, alice));
        (reward, overflow) = rewards.pendingAuditorReward(alice, EPOCH);
        assertEq(reward + overflow, 0);

        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.claimAuditorReward(EPOCH);
        // Bob grosses 2,500, capped at 2,000.
        assertEq(_claimAs(bob), 2_000e18);
        assertEq(gate.minted(reserve), 6_000e18);
    }

    function test_claim_nothingWithoutCredits() public {
        kbf.credit(EPOCH, alice, 1);
        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        _claimAs(bob);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorRewardFor(EPOCH, bob);
        assertFalse(rewards.claimed(EPOCH, bob));
    }

    /// @dev Anyone may trigger a claim for a recipient (a cold payout wallet); the reward only ever goes
    ///      to the recipient.
    function test_claimFor_permissionlessToRecipient() public {
        kbf.credit(EPOCH, cold, 1);
        _capNow(10_000);
        _toClaimable();
        vm.prank(address(0xBAD));
        assertEq(rewards.claimAuditorRewardFor(EPOCH, cold), BUDGET);
        assertEq(gate.minted(cold), BUDGET);
        assertEq(gate.minted(address(0xBAD)), 0);
        assertTrue(rewards.claimed(EPOCH, cold));
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.claimAuditorRewardFor(EPOCH, cold);
        vm.prank(cold);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.claimAuditorReward(EPOCH);
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.claimAuditorRewardFor(EPOCH, address(0));
    }

    /// @dev Each epoch is claimed on its own.
    function test_claim_perEpoch() public {
        _capNow(10_000);
        kbf.credit(EPOCH, alice, 1);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET / 2);
        quorum.credit(EPOCH + 1, alice, 1);
        assertEq(_claimAs(alice), BUDGET);
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        rewards.claimAuditorReward(EPOCH + 1);
        gate.setCurrentEpoch(EPOCH + 2);
        vm.prank(alice);
        assertEq(rewards.claimAuditorReward(EPOCH + 1), BUDGET / 2);
        assertFalse(rewards.claimed(EPOCH + 2, alice));
    }

    /// @dev The share cap is checkpointed, so a later change never splits one epoch's claimants into
    ///      early and late ones.
    function test_claim_shareCapFixedPerEpoch() public {
        kbf.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, bob, 1);
        _toClaimable();
        assertEq(_claimAs(alice), 2_000e18, "half of 10,000 grossed, capped at 20%");
        rewards.setMaxAuditorShareBps(10_000);
        assertEq(rewards.maxAuditorShareBpsAt(EPOCH), 2_000, "a finished epoch's cap never moves");
        assertEq(rewards.maxAuditorShareBpsAt(EPOCH + 1), 2_000, "nor the running one");
        assertEq(rewards.maxAuditorShareBpsAt(EPOCH + 2), 10_000);
        assertEq(_claimAs(bob), 2_000e18, "the late claimant sees the same cap");
    }

    function test_claim_overflowNeedsReserve() public {
        kbf.credit(EPOCH, alice, 1);
        gate.setEmissionsReserve(address(0));
        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        _claimAs(alice);
    }

    function test_paused_blocksClaimsAndSettlement() public {
        kbf.credit(EPOCH, alice, 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        gate.setCurrentEpoch(EPOCH + 2);
        rewards.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        rewards.claimAuditorReward(EPOCH);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        rewards.claimAuditorRewardFor(EPOCH, alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        rewards.settleEpochRemainder(EPOCH + 1);
        rewards.unpause();
        assertEq(_claimAs(alice), 2_000e18);
        rewards.settleEpochRemainder(EPOCH + 1);
    }

    function testFuzz_claimsNeverExceedBudget(uint8 a, uint8 b, uint8 c, uint8 d, uint16 capBps) public {
        capBps = uint16(bound(capBps, 1, 10_000));
        _capNow(capBps);
        if (a != 0) kbf.credit(EPOCH, alice, a);
        if (b != 0) quorum.credit(EPOCH, alice, b);
        if (c != 0) kbf.credit(EPOCH, bob, c);
        if (d != 0) quorum.credit(EPOCH, carol, d);
        _toClaimable();
        address[3] memory who = [alice, bob, carol];
        for (uint256 i; i < 3; ++i) {
            if (rewards.recipientCredits(EPOCH, who[i]) == 0) continue;
            rewards.claimAuditorRewardFor(EPOCH, who[i]);
        }
        if (rewards.epochTotalCredits(EPOCH) == 0) rewards.settleEpochRemainder(EPOCH);
        uint256 paid = gate.minted(alice) + gate.minted(bob) + gate.minted(carol) + gate.minted(reserve);
        assertLe(paid, BUDGET);
        assertGe(paid, BUDGET - 3, "only rounding dust stays unminted");
        for (uint256 i; i < 3; ++i) {
            assertLe(gate.minted(who[i]), (BUDGET * capBps) / 10_000);
        }
    }

    // ── remainder ────────────────────────────────────────────────────

    /// @dev An epoch nobody earned credits in settles its whole budget, once, after it is claimable.
    function test_remainder_settlesUncreditedEpoch() public {
        assertEq(rewards.pendingEpochRemainder(EPOCH), BUDGET);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        rewards.settleEpochRemainder(EPOCH);

        _toClaimable();
        vm.prank(address(0xBAD));
        vm.expectEmit(true, false, false, true, address(rewards));
        emit IAntseedVerificationRewards.VerificationRemainderSettled(EPOCH, BUDGET, 0, BUDGET);
        (uint256 burned, uint256 toReserve) = rewards.settleEpochRemainder(EPOCH);
        assertEq(burned + toReserve, BUDGET);
        assertEq(gate.remainderClaimed(EPOCH), BUDGET);
        assertTrue(rewards.epochRemainderSettled(EPOCH));
        assertEq(rewards.pendingEpochRemainder(EPOCH), 0);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.settleEpochRemainder(EPOCH);
    }

    /// @dev Credits spread the whole budget over the claimants: nothing is left to settle.
    function test_remainder_noneWhenCredited() public {
        quorum.credit(EPOCH, alice, 1);
        _toClaimable();
        assertEq(rewards.pendingEpochRemainder(EPOCH), 0);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.settleEpochRemainder(EPOCH);
        assertFalse(rewards.epochRemainderSettled(EPOCH));
    }

    function test_remainder_forfeitingEveryCreditReleasesBudget() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.forfeitAuditorEpochCredits(EPOCH, alice);
        _toClaimable();
        assertEq(rewards.pendingEpochRemainder(EPOCH), BUDGET, "nothing credited");
        rewards.settleEpochRemainder(EPOCH);
    }

    /// @dev A budget that arrives before the rewards start is never settled away: nobody could have
    ///      earned it.
    function test_remainder_keptBeforeRewardsStart() public {
        rewards.setRewardsStartEpoch(uint64(EPOCH + 1));
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        gate.setCurrentEpoch(EPOCH + 4);
        assertTrue(rewards.isClaimable(EPOCH));
        assertEq(rewards.pendingEpochRemainder(EPOCH), 0, "before the rewards start");
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.settleEpochRemainder(EPOCH);
        assertFalse(rewards.epochRemainderSettled(EPOCH), "kept, not marked settled");
        assertEq(gate.epochMinted(EPOCH), 0);

        assertEq(rewards.pendingEpochRemainder(EPOCH + 1), BUDGET);
        rewards.settleEpochRemainder(EPOCH + 1);
        assertEq(gate.remainderClaimed(EPOCH + 1), BUDGET);
    }

    /// @dev Turning rewards off keeps the budget of every uncredited epoch; a credited one still pays.
    function test_remainder_keptWhileRewardsOff() public {
        _capNow(10_000);
        kbf.credit(EPOCH, alice, 1);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        rewards.setRewardsStartEpoch(rewards.REWARDS_OFF());
        gate.setCurrentEpoch(EPOCH + 3);
        assertEq(rewards.pendingEpochRemainder(EPOCH + 1), 0, "kept, not burned");
        assertEq(_claimAs(alice), BUDGET, "what was earned still pays");
    }

    /// @dev Turning rewards off or moving the start forward must not strand the remainder of a completed
    ///      epoch in which rewards were enabled (while an epoch that was never enabled remains ineligible).
    function test_remainder_completedActiveEpochStaysSettleableAfterOffOnCycle() public {
        // EPOCH was active with BUDGET and 0 credits. Move to EPOCH + 1 and turn rewards off.
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        rewards.setRewardsStartEpoch(rewards.REWARDS_OFF());

        // Turn rewards back on at EPOCH + 3 (leaving EPOCH + 1 and EPOCH + 2 never enabled).
        gate.setCurrentEpoch(EPOCH + 2);
        gate.setBudget(address(rewards), EPOCH + 2, BUDGET);
        rewards.setRewardsStartEpoch(uint64(EPOCH + 3));

        gate.setCurrentEpoch(EPOCH + 4);
        assertEq(rewards.pendingEpochRemainder(EPOCH), BUDGET, "completed active epoch stays settleable");
        assertEq(rewards.pendingEpochRemainder(EPOCH + 1), 0, "off epoch stays kept");
        assertEq(rewards.pendingEpochRemainder(EPOCH + 2), 0, "never-enabled epoch stays kept");
        rewards.settleEpochRemainder(EPOCH);
        assertTrue(rewards.epochRemainderSettled(EPOCH));
    }

    /// @dev Starting rewards in a past epoch would release the budget kept for it to anyone's settlement.
    function test_rewardsStart_neverInAPastEpoch() public {
        rewards.setRewardsStartEpoch(rewards.REWARDS_OFF());
        uint256 nowEpoch = EPOCH + 4;
        for (uint256 e = EPOCH; e <= nowEpoch; ++e) {
            gate.setBudget(address(rewards), e, BUDGET);
        }
        gate.setCurrentEpoch(nowEpoch);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setRewardsStartEpoch(0);
        for (uint256 e = EPOCH - 1; e < nowEpoch; ++e) {
            vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
            rewards.setRewardsStartEpoch(uint64(e));
        }

        rewards.setRewardsStartEpoch(uint64(nowEpoch));
        gate.setCurrentEpoch(nowEpoch + 1);
        for (uint256 e = EPOCH; e < nowEpoch; ++e) {
            assertTrue(rewards.isClaimable(e));
            assertEq(rewards.pendingEpochRemainder(e), 0, "an unstarted epoch stays kept");
            vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
            rewards.settleEpochRemainder(e);
        }
        assertEq(rewards.pendingEpochRemainder(nowEpoch), BUDGET, "the started epoch settles");
    }

    function test_rewardsStart_neverBeforeTheFirstEpoch() public {
        AntseedVerificationRewards fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        fresh.setRewardsStartEpoch(uint64(EPOCH));
        fresh.setRewardsStartEpoch(uint64(EPOCH + 1));
        assertEq(fresh.rewardsStartEpoch(), fresh.firstEpoch());
    }

    /// @dev On a gate minter id that paid another controller before, the remainder of an earlier epoch is
    ///      that controller's unpaid rewards. Nothing before `firstEpoch` is ever credited or settled here.
    function test_nothingBeforeFirstEpoch() public {
        gate.setCurrentEpoch(EPOCH + 4);
        AntseedVerificationRewards fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        assertEq(fresh.firstEpoch(), EPOCH + 5, "the epoch after deployment");
        CreditingAudit audit = new CreditingAudit(fresh);
        fresh.setAudit(address(audit), true);
        fresh.setRewardsStartEpoch(uint64(fresh.firstEpoch()));
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH + 4, alice, 1);

        gate.setCurrentEpoch(EPOCH + 5);
        gate.setBudget(address(fresh), EPOCH + 3, BUDGET);
        gate.setBudget(address(fresh), EPOCH + 4, BUDGET);
        gate.setBudget(address(fresh), EPOCH + 5, BUDGET);
        gate.setBudget(address(fresh), EPOCH + 6, BUDGET);

        assertEq(audit.credit(EPOCH + 5, alice, 1), 1, "its first epoch is open");

        gate.setCurrentEpoch(EPOCH + 8);
        for (uint256 e = EPOCH + 3; e <= EPOCH + 4; ++e) {
            assertEq(fresh.pendingEpochRemainder(e), 0, "another controller's epoch, the deployment one included");
            vm.prank(address(0xCAFE));
            vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
            fresh.settleEpochRemainder(e);
        }
        assertEq(fresh.pendingEpochRemainder(EPOCH + 5), 0, "credited");
        assertEq(fresh.pendingEpochRemainder(EPOCH + 6), BUDGET, "its own uncredited epochs settle");
        fresh.settleEpochRemainder(EPOCH + 6);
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
