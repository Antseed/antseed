// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

/// @notice Stands in for an audit contract: forwards credits and bounties as itself.
contract CreditingAudit {
    AntseedVerificationRewards public immutable rewards;

    constructor(AntseedVerificationRewards rewards_) {
        rewards = rewards_;
    }

    function credit(uint256 auditedEpoch, address recipient, uint256 credits) external returns (uint256) {
        return rewards.credit(auditedEpoch, recipient, credits);
    }

    function award(uint256 epoch, address recipient, uint256 amount) external {
        rewards.awardBounty(epoch, recipient, amount);
    }
}

contract AntseedVerificationRewardsTest is Test {
    uint256 private constant EPOCH = 10;
    uint256 private constant BUDGET = 10_000e18;
    bytes32 private constant MINTER_ID = keccak256("example-verification-minter");

    IAntseedVerificationRewards.AuditMode private constant PRO_RATA = IAntseedVerificationRewards.AuditMode.PRO_RATA;
    IAntseedVerificationRewards.AuditMode private constant BOUNTY = IAntseedVerificationRewards.AuditMode.BOUNTY;

    MockVerificationEmissionsGate private gate;
    AntseedVerificationRewards private rewards;
    CreditingAudit private kbf;
    CreditingAudit private quorum;
    CreditingAudit private prover;

    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    address private carol = address(0xCA201);
    address private reserve = address(0x5E5E);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setEmissionsReserve(reserve);
        // Most tests run with a full grace epoch and one epoch of holdback (e claimable at e + 3).
        // The mock clock never warps, so the grace window of the current epoch is always open. The
        // defaults (no grace, no delay) are tested on their own.
        gate.setCurrentEpoch(EPOCH - 1);
        rewards = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        gate.setCurrentEpoch(0);
        rewards.setGraceSeconds(7 days);
        rewards.setClaimDelayEpochs(1);
        gate.setCurrentEpoch(EPOCH - 1);
        kbf = new CreditingAudit(rewards);
        quorum = new CreditingAudit(rewards);
        prover = new CreditingAudit(rewards);
        _enable(kbf, PRO_RATA, 4_000);
        _enable(quorum, PRO_RATA, 1_000);
        _enable(prover, BOUNTY, 2_000);
        gate.setCurrentEpoch(EPOCH);
        gate.setBudget(address(rewards), EPOCH, BUDGET);
    }

    function _enable(CreditingAudit audit, IAntseedVerificationRewards.AuditMode mode, uint16 shareBps) private {
        rewards.setAudit(address(audit), true, mode);
        rewards.setAuditShareBps(address(audit), shareBps);
        rewards.setRewardsStartEpoch(address(audit), 0);
    }

    /// @dev Sets a share cap as if set the epoch before, so it applies now.
    function _capNow(CreditingAudit audit, uint16 shareBps) private {
        uint256 epoch = gate.currentEpoch();
        gate.setCurrentEpoch(epoch - 1);
        rewards.setMaxAuditorShareBps(address(audit), shareBps);
        gate.setCurrentEpoch(epoch);
    }

    /// @dev M-02: epoch e is claimable from e + 3 with a one-epoch delay, a full epoch after its grace.
    function _toClaimable() private {
        gate.setCurrentEpoch(EPOCH + 3);
    }

    function _claim(CreditingAudit audit, address recipient) private returns (uint256) {
        return rewards.claimAuditorReward(address(audit), EPOCH, recipient);
    }

    // ── wiring and admin ─────────────────────────────────────────────

    function test_defaults() public view {
        assertEq(address(rewards.emissionsGate()), address(gate));
        assertEq(rewards.minterId(), MINTER_ID);
        assertEq(rewards.claimDelayEpochs(), 1);
        assertEq(rewards.totalShareBps(), 7_000);
        assertEq(rewards.auditCount(), 3);
        AntseedVerificationRewards.AuditConfig memory config = rewards.auditConfig(address(kbf));
        assertTrue(config.listed);
        assertTrue(config.allowed);
        assertTrue(config.mode == PRO_RATA);
        assertEq(config.maxCreditsPerAuditorPerEpoch, 100);
        assertEq(config.rewardsStartEpoch, 0);
        assertEq(rewards.maxAuditorShareBpsAt(address(kbf), EPOCH), 2_000, "default share cap");
        assertTrue(rewards.auditConfig(address(prover)).mode == BOUNTY);
    }

    function test_constructorValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        new AntseedVerificationRewards(address(0x1234), MINTER_ID, address(this));
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        new AntseedVerificationRewards(address(gate), bytes32(0), address(this));
    }

    function test_setAudit_listsOffByDefault() public {
        CreditingAudit fresh = new CreditingAudit(rewards);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setAudit(address(fresh), false, PRO_RATA);
        rewards.setAudit(address(fresh), true, PRO_RATA);
        AntseedVerificationRewards.AuditConfig memory config = rewards.auditConfig(address(fresh));
        assertEq(config.rewardsStartEpoch, rewards.REWARDS_OFF(), "rewards start off");
        assertTrue(rewards.isAudit(address(fresh)));
        rewards.setAudit(address(fresh), false, PRO_RATA);
        assertFalse(rewards.isAudit(address(fresh)));
        assertTrue(rewards.auditConfig(address(fresh)).listed, "settings kept");
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.setAudit(address(0x1234), true, PRO_RATA);
    }

    /// @dev Option 3.5: an audit's mode is fixed once listed, so credits and bounties never mix.
    function test_setAudit_modeFixedForLife() public {
        vm.expectRevert(AntseedVerificationRewards.WrongMode.selector);
        rewards.setAudit(address(kbf), true, BOUNTY);
        vm.expectRevert(AntseedVerificationRewards.WrongMode.selector);
        rewards.setAudit(address(prover), false, PRO_RATA);
        rewards.setAudit(address(prover), false, BOUNTY);
        assertFalse(rewards.isAudit(address(prover)));
    }

    function test_setAudit_capped() public {
        for (uint256 i = rewards.auditCount(); i < 32; ++i) {
            rewards.setAudit(address(new CreditingAudit(rewards)), true, PRO_RATA);
        }
        address extra = address(new CreditingAudit(rewards));
        vm.expectRevert(AntseedVerificationRewards.TooManyAudits.selector);
        rewards.setAudit(extra, true, PRO_RATA);
    }

    function test_shares_applyNextEpochAndCapTotal() public {
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH - 1), 0, "set during EPOCH - 1, applies from EPOCH");
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH), 4_000);
        rewards.setAuditShareBps(address(kbf), 2_000);
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH), 4_000, "this epoch's share never moves");
        assertEq(rewards.auditShareBpsAt(address(kbf), EPOCH + 1), 2_000);
        assertEq(rewards.auditShareBps(address(kbf)), 2_000);
        assertEq(rewards.totalShareBps(), 5_000);
        vm.expectRevert(AntseedVerificationRewards.SharesExceedBps.selector);
        rewards.setAuditShareBps(address(quorum), 6_001);
        rewards.setAuditShareBps(address(quorum), 6_000);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setAuditShareBps(address(0x1234), 1);
        assertEq(rewards.auditBudget(address(kbf), EPOCH), 4_000e18);
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(address(kbf), 0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxAuditorShareBps(address(kbf), 10_001);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setMaxAuditorShareBps(address(0x1234), 1_000);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setClaimDelayEpochs(0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setClaimDelayEpochs(9);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.setGraceSeconds(7 days + 1);
        vm.expectRevert(AntseedVerificationRewards.UnknownAudit.selector);
        rewards.setRewardsStartEpoch(address(0x1234), 0);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        rewards.setAudit(address(kbf), false, PRO_RATA);
        vm.expectRevert();
        rewards.setAuditShareBps(address(kbf), 1);
        vm.expectRevert();
        rewards.setMaxAuditorShareBps(address(kbf), 1);
        vm.expectRevert();
        rewards.setClaimDelayEpochs(2);
        vm.expectRevert();
        rewards.setGraceSeconds(0);
        vm.expectRevert();
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        vm.expectRevert();
        rewards.pause();
        vm.stopPrank();
    }

    // ── credits ──────────────────────────────────────────────────────

    function test_credit_onlyAllowedProRataAudits() public {
        vm.prank(alice);
        vm.expectRevert(AntseedVerificationRewards.NotAudit.selector);
        rewards.credit(EPOCH, alice, 1);
        vm.expectRevert(AntseedVerificationRewards.WrongMode.selector);
        prover.credit(EPOCH, alice, 1);
        rewards.setAudit(address(kbf), false, PRO_RATA);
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
        rewards.setAudit(address(unshared), true, PRO_RATA);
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

    // ── bounties ─────────────────────────────────────────────────────

    /// @dev Option 3.5: a BOUNTY audit pays fixed amounts out of its share of the budget, never more.
    function test_bounty_awardsWithinBudgetAndPaysExactly() public {
        assertEq(rewards.auditBudget(address(prover), EPOCH), 2_000e18);
        prover.award(EPOCH, alice, 1_500e18);
        prover.award(EPOCH, bob, 400e18);
        assertEq(rewards.recipientBounties(address(prover), EPOCH, alice), 1_500e18);
        assertEq(rewards.epochBountiesTotal(address(prover), EPOCH), 1_900e18);
        vm.expectRevert(AntseedVerificationRewards.BudgetExceeded.selector);
        prover.award(EPOCH, carol, 100e18 + 1);
        prover.award(EPOCH, carol, 100e18);

        _toClaimable();
        (uint256 reward, uint256 overflow) = rewards.pendingAuditorReward(address(prover), alice, EPOCH);
        assertEq(reward, 1_500e18, "no share cap on a bounty");
        assertEq(overflow, 0);
        assertEq(_claim(prover, alice), 1_500e18);
        assertEq(_claim(prover, bob), 400e18);
        assertEq(_claim(prover, carol), 100e18);
        assertEq(gate.minted(alice) + gate.minted(bob) + gate.minted(carol), 2_000e18);
        assertEq(gate.minted(reserve), 0);
    }

    function test_bounty_validation() public {
        vm.expectRevert(AntseedVerificationRewards.WrongMode.selector);
        kbf.award(EPOCH, alice, 1);
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        prover.award(EPOCH, address(0), 1);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        prover.award(EPOCH, alice, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        prover.award(EPOCH + 1, alice, 1);
        rewards.setRewardsStartEpoch(address(prover), uint64(EPOCH + 1));
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        prover.award(EPOCH, alice, 1);
        rewards.setRewardsStartEpoch(address(prover), 0);

        gate.setCurrentEpoch(EPOCH + 1);
        prover.award(EPOCH, alice, 1);
        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        prover.award(EPOCH, alice, 1);
    }

    function test_bounty_forfeitDuringHoldback() public {
        prover.award(EPOCH, alice, 500e18);
        rewards.forfeitAuditorEpochCredits(address(prover), EPOCH, alice);
        assertEq(rewards.recipientBounties(address(prover), EPOCH, alice), 0);
        assertEq(rewards.epochBountiesTotal(address(prover), EPOCH), 0);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.forfeitAuditorEpochCredits(address(prover), EPOCH, alice);
    }

    // ── credit window and holdback ───────────────────────────────────

    uint256 private constant GENESIS = 1_000_000;

    /// @dev Rewards with the default window (no grace, no delay) on a clock that warps, deployed in
    ///      E - 1 with the kbf-like audit `audit` at a 40% share.
    function _freshRewards() private returns (AntseedVerificationRewards fresh, CreditingAudit audit) {
        gate.setSchedule(GENESIS, 7 days);
        _at(EPOCH - 1, 0);
        fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        audit = new CreditingAudit(fresh);
        fresh.setAudit(address(audit), true, PRO_RATA);
        fresh.setAuditShareBps(address(audit), 4_000);
        fresh.setRewardsStartEpoch(address(audit), 0);
        gate.setBudget(address(fresh), EPOCH, BUDGET);
        _at(EPOCH, 0);
    }

    /// @dev Epoch `epoch`, `offset` seconds in.
    function _at(uint256 epoch, uint256 offset) private {
        gate.setCurrentEpoch(epoch);
        vm.warp(GENESIS + epoch * 7 days + offset);
    }

    function test_window_constructorReadsTheSchedule() public {
        (AntseedVerificationRewards fresh,) = _freshRewards();
        assertEq(fresh.genesis(), GENESIS);
        assertEq(fresh.epochDuration(), 7 days);
        assertEq(fresh.MIN_CLAIM_DELAY_EPOCHS(), 1);
        assertEq(fresh.claimDelayEpochs(), 1);
        assertEq(fresh.graceSeconds(), 0);
        gate.setSchedule(GENESIS, 0);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
    }

    /// @dev H-10: defaults enforce a 1-epoch claim delay (no grace): credits for E arrive only during
    ///      E, E stays held back through E + 1 so last-block credit farmers can be forfeited, and E
    ///      becomes claimable at E + 2.
    function test_window_defaultsMatchM003() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        audit.credit(EPOCH, alice, 2);
        audit.credit(EPOCH, bob, 1);
        assertFalse(fresh.isClaimable(EPOCH));
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, bob);
        _at(EPOCH, 7 days - 1);
        audit.credit(EPOCH, carol, 1);

        // At block 0 of E + 1: credits for E are closed, E is NOT claimable yet, and owner can forfeit carol!
        _at(EPOCH + 1, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, alice, 1);
        assertFalse(fresh.isClaimable(EPOCH), "held back for 1 full epoch");
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, carol);

        // At E + 2: E is claimable and forfeit window is closed.
        _at(EPOCH + 2, 0);
        assertTrue(fresh.isClaimable(EPOCH), "claimable after 1-epoch holdback");
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, alice);
        // 4,000 audit budget over 2 remaining credits (alice), capped at 20% of it (800).
        assertEq(fresh.claimAuditorReward(address(audit), EPOCH, alice), 800e18);
        (uint256 burned, uint256 toReserve) = fresh.settleEpochRemainder(EPOCH);
        assertEq(burned + toReserve, 6_000e18, "the unshared 60%");
    }

    /// @dev A one-day grace with the default 1-epoch delay: credits for E arrive until a day into
    ///      E + 1, E stays held back for one full epoch after that (forfeit stays open), and turns
    ///      claimable at E + 2 + 1 day.
    function test_window_subEpochGrace() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        vm.expectEmit(false, false, false, true, address(fresh));
        emit IAntseedVerificationRewards.GraceSecondsSet(1 days);
        fresh.setGraceSeconds(1 days);
        audit.credit(EPOCH, alice, 1);

        _at(EPOCH + 1, 1 days - 1);
        audit.credit(EPOCH, bob, 1);
        assertFalse(fresh.isClaimable(EPOCH));
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, bob);

        _at(EPOCH + 1, 1 days);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, bob, 1);
        assertFalse(fresh.isClaimable(EPOCH), "still held back by 1-epoch claimDelayEpochs");

        _at(EPOCH + 2, 1 days - 1);
        assertFalse(fresh.isClaimable(EPOCH), "still held back before E+2 grace ends");

        _at(EPOCH + 2, 1 days);
        assertTrue(fresh.isClaimable(EPOCH), "claimable one epoch after the credit window closed");
        assertFalse(fresh.isClaimable(EPOCH + 1), "E + 1 has its own holdback");
    }

    /// @dev A full-epoch grace and one epoch of holdback: credits for E arrive through E + 1, the
    ///      owner may forfeit through E + 2, and E is claimable at E + 3.
    function test_window_fullEpochGraceAndHoldback() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        fresh.setGraceSeconds(7 days);
        fresh.setClaimDelayEpochs(1);
        audit.credit(EPOCH, alice, 1);
        _at(EPOCH + 1, 7 days - 1);
        audit.credit(EPOCH, bob, 1);
        _at(EPOCH + 2, 0);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, carol, 1);
        assertFalse(fresh.isClaimable(EPOCH), "held back");
        _at(EPOCH + 2, 7 days - 1);
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, bob);
        _at(EPOCH + 3, 0);
        assertTrue(fresh.isClaimable(EPOCH));
        assertEq(fresh.claimAuditorReward(address(audit), EPOCH, alice), 800e18);
    }

    /// @dev Raising the grace or the delay never re-locks a claimable epoch nor reopens its credits.
    function test_window_raisingNeverRelocks() public {
        (AntseedVerificationRewards fresh, CreditingAudit audit) = _freshRewards();
        audit.credit(EPOCH, alice, 1);
        _at(EPOCH + 2, 0);
        assertTrue(fresh.isClaimable(EPOCH));
        fresh.setGraceSeconds(7 days);
        assertEq(fresh.highestClaimableEpochPlusOne(), EPOCH + 1);
        assertTrue(fresh.isClaimable(EPOCH), "still claimable");
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH, bob, 1);
        fresh.setClaimDelayEpochs(8);
        assertTrue(fresh.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        fresh.forfeitAuditorEpochCredits(address(audit), EPOCH, alice);
        assertEq(fresh.claimAuditorReward(address(audit), EPOCH, alice), 800e18);
    }

    // ── holdback and forfeit ─────────────────────────────────────────

    function test_isClaimable_holdback() public {
        gate.setCurrentEpoch(1);
        assertFalse(rewards.isClaimable(0), "no underflow early on");
        gate.setCurrentEpoch(EPOCH);
        assertFalse(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(EPOCH + 1);
        assertFalse(rewards.isClaimable(EPOCH), "grace epoch");
        gate.setCurrentEpoch(EPOCH + 2);
        assertFalse(rewards.isClaimable(EPOCH), "the holdback epoch after the grace");
        gate.setCurrentEpoch(EPOCH + 3);
        assertTrue(rewards.isClaimable(EPOCH));
        assertFalse(rewards.isClaimable(EPOCH + 1));
        gate.setCurrentEpoch(EPOCH + 1);
        rewards.setClaimDelayEpochs(3);
        gate.setCurrentEpoch(EPOCH + 4);
        assertFalse(rewards.isClaimable(EPOCH));
        gate.setCurrentEpoch(EPOCH + 5);
        assertTrue(rewards.isClaimable(EPOCH));
    }

    /// @dev Option 3.5: raising the delay never re-locks an epoch that was already claimable.
    function test_claimDelay_raiseNeverRelocks() public {
        kbf.credit(EPOCH, alice, 1);
        _toClaimable();
        assertTrue(rewards.isClaimable(EPOCH));
        rewards.setClaimDelayEpochs(5);
        assertEq(rewards.highestClaimableEpochPlusOne(), EPOCH + 1);
        assertTrue(rewards.isClaimable(EPOCH), "still claimable");
        assertFalse(rewards.isClaimable(EPOCH + 1), "later epochs follow the new delay");
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        assertEq(_claim(kbf, alice), 800e18);

        rewards.setClaimDelayEpochs(1);
        gate.setCurrentEpoch(EPOCH + 4);
        assertTrue(rewards.isClaimable(EPOCH + 1), "lowering it opens later epochs as usual");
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
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        _claim(kbf, alice);
    }

    // ── claims ───────────────────────────────────────────────────────

    function test_claim_proRataWithShareCapAndReserve() public {
        kbf.credit(EPOCH, alice, 3);
        kbf.credit(EPOCH, bob, 1);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        _claim(kbf, alice);

        _toClaimable();
        // Budget 4,000: alice grosses 3,000, capped at 20% (800); 2,200 goes to the reserve.
        (uint256 reward, uint256 overflow) = rewards.pendingAuditorReward(address(kbf), alice, EPOCH);
        assertEq(reward, 800e18);
        assertEq(overflow, 2_200e18);
        assertEq(_claim(kbf, alice), 800e18);
        assertEq(gate.minted(alice), 800e18);
        assertEq(gate.minted(reserve), 2_200e18);
        assertTrue(rewards.claimed(address(kbf), EPOCH, alice));
        (reward,) = rewards.pendingAuditorReward(address(kbf), alice, EPOCH);
        assertEq(reward, 0);

        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        _claim(kbf, alice);
    }

    /// @dev Option 3.5: the share cap is checkpointed, so a later change never splits one epoch's
    ///      claimants into early and late ones.
    function test_claim_shareCapFixedPerEpoch() public {
        kbf.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        _toClaimable();
        assertEq(_claim(kbf, alice), 800e18, "half of 4,000 grossed, capped at 20%");
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        assertEq(rewards.maxAuditorShareBpsAt(address(kbf), EPOCH), 2_000, "a finished epoch's cap never moves");
        assertEq(rewards.maxAuditorShareBpsAt(address(kbf), EPOCH + 4), 10_000);
        assertEq(_claim(kbf, bob), 800e18, "the late claimant sees the same cap");
    }

    /// @dev Option 3.5: anyone may trigger a claim; the reward only ever goes to the recipient.
    function test_claim_permissionlessToRecipient() public {
        kbf.credit(EPOCH, carol, 1);
        _capNow(kbf, 10_000);
        _toClaimable();
        vm.prank(address(0xBAD));
        assertEq(_claim(kbf, carol), 4_000e18);
        assertEq(gate.minted(carol), 4_000e18);
        assertEq(gate.minted(address(0xBAD)), 0);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        _claim(kbf, carol);
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        _claim(kbf, address(0));
    }

    function test_claim_auditsAreSeparateBuckets() public {
        _capNow(kbf, 10_000);
        _capNow(quorum, 10_000);
        kbf.credit(EPOCH, alice, 1);
        quorum.credit(EPOCH, alice, 1);
        _toClaimable();
        assertEq(_claim(kbf, alice), 4_000e18);
        assertEq(_claim(quorum, alice), 1_000e18);
    }

    function test_claim_overflowNeedsReserve() public {
        kbf.credit(EPOCH, alice, 1);
        gate.setEmissionsReserve(address(0));
        _toClaimable();
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        _claim(kbf, alice);
    }

    function test_claim_paused() public {
        kbf.credit(EPOCH, alice, 1);
        _toClaimable();
        rewards.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _claim(kbf, alice);
        rewards.unpause();
        _claim(kbf, alice);
    }

    function test_claim_stoppedAuditKeepsGrantedCredits() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.setAudit(address(kbf), false, PRO_RATA);
        _toClaimable();
        assertEq(_claim(kbf, alice), 800e18);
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
        uint256 total = rewards.claimAuditorRewardsBatch(audits, epochs, alice);
        assertEq(total, 800e18 + 200e18);
        assertFalse(rewards.claimed(address(kbf), EPOCH + 1, alice));

        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorRewardsBatch(audits, epochs, alice);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorRewardsBatch(audits, epochs, bob);
    }

    function test_claimBatch_validation() public {
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](0), new uint256[](0), alice);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](2), new uint256[](1), alice);
        vm.expectRevert(AntseedVerificationRewards.InvalidValue.selector);
        rewards.claimAuditorRewardsBatch(new address[](65), new uint256[](65), alice);
        vm.expectRevert(AntseedVerificationRewards.InvalidAddress.selector);
        rewards.claimAuditorRewardsBatch(new address[](1), new uint256[](1), address(0));
    }

    function test_claim_usesShareOfAuditedEpoch() public {
        _capNow(kbf, 10_000);
        kbf.credit(EPOCH, alice, 1);
        rewards.setAuditShareBps(address(kbf), 1_000);
        _toClaimable();
        assertEq(_claim(kbf, alice), 4_000e18, "the later change applies later");
    }

    function testFuzz_claimsNeverExceedBudget(uint8 a, uint8 b, uint8 c, uint16 capBps) public {
        capBps = uint16(bound(capBps, 1, 10_000));
        _capNow(kbf, capBps);
        if (a != 0) kbf.credit(EPOCH, alice, a);
        if (b != 0) kbf.credit(EPOCH, bob, b);
        if (c != 0) kbf.credit(EPOCH, carol, c);
        _toClaimable();
        address[3] memory who = [alice, bob, carol];
        for (uint256 i; i < 3; ++i) {
            if (rewards.recipientCredits(address(kbf), EPOCH, who[i]) == 0) continue;
            _claim(kbf, who[i]);
        }
        uint256 paid = gate.minted(alice) + gate.minted(bob) + gate.minted(carol) + gate.minted(reserve);
        assertLe(paid, rewards.auditBudget(address(kbf), EPOCH));
        assertLe(gate.minted(alice), (rewards.auditBudget(address(kbf), EPOCH) * capBps) / 10_000);
    }

    // ── remainder ────────────────────────────────────────────────────

    /// @dev Option 3.5: the budget no audit can pay (unshared, uncredited, unawarded) is settled
    ///      through the gate once the epoch is claimable, and only once.
    function test_remainder_settlesWhatNoAuditCanPay() public {
        kbf.credit(EPOCH, alice, 1);
        prover.award(EPOCH, bob, 500e18);
        // 10,000 budget: kbf 4,000 credited; quorum 1,000 uncredited; prover 2,000 with 500 awarded;
        // 3,000 unshared. 1,000 + 1,500 + 3,000 remain.
        assertEq(rewards.pendingEpochRemainder(EPOCH), 5_500e18);
        vm.expectRevert(AntseedVerificationRewards.EpochNotClaimable.selector);
        rewards.settleEpochRemainder(EPOCH);

        _toClaimable();
        vm.prank(address(0xBAD));
        (uint256 burned, uint256 toReserve) = rewards.settleEpochRemainder(EPOCH);
        assertEq(burned + toReserve, 5_500e18);
        assertEq(gate.remainderClaimed(EPOCH), 5_500e18);
        assertEq(rewards.pendingEpochRemainder(EPOCH), 0);
        vm.expectRevert(AntseedVerificationRewards.AlreadyClaimed.selector);
        rewards.settleEpochRemainder(EPOCH);

        // Every claim still fits the budget beside the settled remainder.
        _claim(kbf, alice);
        _claim(prover, bob);
        assertEq(gate.epochMinted(EPOCH), 5_500e18 + 4_000e18 + 500e18);
    }

    function test_remainder_noneWhenAllPaid() public {
        rewards.setAuditShareBps(address(kbf), 7_000);
        gate.setCurrentEpoch(EPOCH + 1);
        gate.setBudget(address(rewards), EPOCH + 1, BUDGET);
        kbf.credit(EPOCH + 1, alice, 1);
        quorum.credit(EPOCH + 1, alice, 1);
        prover.award(EPOCH + 1, bob, 2_000e18);
        gate.setCurrentEpoch(EPOCH + 4);
        assertEq(rewards.pendingEpochRemainder(EPOCH + 1), 0);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.settleEpochRemainder(EPOCH + 1);
    }

    function test_remainder_forfeitReleasesShare() public {
        kbf.credit(EPOCH, alice, 1);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        _toClaimable();
        assertEq(rewards.pendingEpochRemainder(EPOCH), BUDGET, "nothing credited or awarded");
    }

    // ── review regressions ───────────────────────────────────────────

    /// @dev E4: on a gate minter id that paid another controller before, the remainder of an earlier
    ///      epoch is that controller's unpaid rewards. Nothing before `firstEpoch` is ever credited,
    ///      awarded or settled here.
    function test_e4_nothingBeforeFirstEpoch() public {
        gate.setCurrentEpoch(EPOCH + 4);
        AntseedVerificationRewards fresh = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        assertEq(fresh.firstEpoch(), EPOCH + 5, "the epoch after deployment");
        CreditingAudit audit = new CreditingAudit(fresh);
        CreditingAudit bounty = new CreditingAudit(fresh);
        fresh.setAudit(address(audit), true, PRO_RATA);
        fresh.setAuditShareBps(address(audit), 4_000);
        fresh.setRewardsStartEpoch(address(audit), 0);
        fresh.setAudit(address(bounty), true, BOUNTY);
        fresh.setAuditShareBps(address(bounty), 2_000);
        fresh.setRewardsStartEpoch(address(bounty), 0);
        gate.setCurrentEpoch(EPOCH + 5);
        gate.setBudget(address(fresh), EPOCH + 3, BUDGET);
        gate.setBudget(address(fresh), EPOCH + 4, BUDGET);
        gate.setBudget(address(fresh), EPOCH + 5, BUDGET);

        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        audit.credit(EPOCH + 4, alice, 1);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        bounty.award(EPOCH + 4, bob, 1e18);
        assertEq(audit.credit(EPOCH + 5, alice, 1), 1, "its first epoch is open");

        gate.setCurrentEpoch(EPOCH + 8);
        for (uint256 e = EPOCH + 3; e <= EPOCH + 4; ++e) {
            assertEq(fresh.pendingEpochRemainder(e), 0, "another controller's epoch, the deployment one included");
            vm.prank(address(0xCAFE));
            vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
            fresh.settleEpochRemainder(e);
        }
        assertGt(fresh.pendingEpochRemainder(EPOCH + 5), 0, "its own epochs settle");
        fresh.settleEpochRemainder(EPOCH + 5);
    }

    /// @dev M-02: a credit landed in the grace epoch e + 1 still has a whole epoch (e + 2) of holdback
    ///      in which the owner can forfeit it, before e is claimable at e + 3. Bounties stay open
    ///      until then.
    function test_m02_graceEpochStillHasFullHoldbackEpochBeforeClaimable() public {
        gate.setCurrentEpoch(EPOCH + 1);
        assertEq(kbf.credit(EPOCH, alice, 1), 1, "a grace credit");
        kbf.credit(EPOCH, bob, 1);
        gate.setCurrentEpoch(EPOCH + 2);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        kbf.credit(EPOCH, alice, 1);
        prover.award(EPOCH, carol, 1e18);
        assertFalse(rewards.isClaimable(EPOCH));
        (uint256 reward,) = rewards.pendingAuditorReward(address(kbf), alice, EPOCH);
        assertEq(reward, 0);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 1);

        gate.setCurrentEpoch(EPOCH + 3);
        assertTrue(rewards.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, bob);
        vm.expectRevert(AntseedVerificationRewards.EpochClosed.selector);
        prover.award(EPOCH, carol, 1e18);
        assertGt(_claim(kbf, bob), 0);
    }

    /// @dev Raising the delay after a claim once reopened forfeits and over-paid the epoch: an epoch
    ///      never stops being claimable, so its forfeit window stays closed.
    function test_forfeit_closedOnceAnyoneClaimed() public {
        kbf.credit(EPOCH, alice, 1);
        kbf.credit(EPOCH, bob, 1);
        _toClaimable();
        _claim(kbf, alice);
        rewards.setClaimDelayEpochs(3);
        assertTrue(rewards.isClaimable(EPOCH));
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, alice);
        vm.expectRevert(AntseedVerificationRewards.ForfeitWindowClosed.selector);
        rewards.forfeitAuditorEpochCredits(address(kbf), EPOCH, bob);
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 2);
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
