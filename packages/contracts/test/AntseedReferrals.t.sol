// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { AntseedReferralRegistry } from "../rewards/AntseedReferralRegistry.sol";
import { AntseedReferrals } from "../rewards/AntseedReferrals.sol";
import { AntseedRewardPayout } from "../rewards/AntseedRewardPayout.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { IAntseedReferrals } from "../interfaces/IAntseedReferrals.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockLegacySellerStaking } from "./mocks/MockLegacySellerStaking.sol";
import { MockReferralAccounting, MockReferralDeposits } from "./mocks/MockReferralDeps.sol";
import { TypedDataSigner } from "./mocks/TypedDataSigner.sol";

/// @dev Real gate, ANTS token, seller pools and referral registry; mock Deposits
///      and usage accounting so each test sets exact points and operators.
abstract contract ReferralsFixture is TypedDataSigner {
    address constant KNOWN_ANTS_TOKEN = 0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263;
    uint256 constant GATE_GENESIS = 1_775_728_461;
    uint256 constant EPOCH = 7 days;
    bytes32 constant REFERRALS_ID = keccak256("antseed.emissions.referrals.v1");
    uint32 constant REFERRALS_SHARE = 2_000; // 2% of SHARE_DENOMINATOR 100_000
    uint256 constant MAX_BUDGET = 100_000e18; // 2% of the 5M ANTS epoch emission
    bytes32 constant TERMS = keccak256("referral-terms-v1");
    bytes32 constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");

    ANTSToken token;
    AntseedEmissionsGate gate;
    MockReferralDeposits deposits;
    MockReferralAccounting accounting;
    MockLegacySellerStaking lookup;
    MockERC8004Registry identity;
    AntseedSellerPools pools;
    AntseedReferralRegistry registry;
    AntseedReferrals referrals;

    address team = address(0x7EA3);
    address reserve = address(0x5E5E);
    address dead = 0x000000000000000000000000000000000000dEaD;
    address referrer = address(0xAEF1);
    address stakeSeller = address(0x5E11E2);
    uint256 stakeAgentId;

    function _deployStack() internal {
        vm.warp(1_700_000_000);
        deployCodeTo("ANTSToken.sol:ANTSToken", KNOWN_ANTS_TOKEN);
        token = ANTSToken(KNOWN_ANTS_TOKEN);

        _warpEpoch(4);
        gate = new AntseedEmissionsGate(team, reserve, 15_000, 15_000);
        token.setRegistry(address(gate));
        gate.fundLegacyEscrow(address(0xE5C0));

        deposits = new MockReferralDeposits();
        accounting = new MockReferralAccounting(address(gate));
        lookup = new MockLegacySellerStaking();
        identity = new MockERC8004Registry();
        pools = new AntseedSellerPools(address(token), address(gate), address(identity), address(lookup));
        token.setTransferWhitelist(address(pools), true);

        registry = new AntseedReferralRegistry(address(deposits), address(gate));
        referrals = new AntseedReferrals(address(accounting), address(registry), address(pools), address(0));
        gate.setMinter(REFERRALS_ID, address(referrals), REFERRALS_SHARE, true);
        token.setTransferWhitelist(address(referrals), true);

        stakeAgentId = identity.register();
        identity.setOwner(stakeAgentId, stakeSeller);
        lookup.setAgent(stakeSeller, stakeAgentId);

        _warpEpoch(5);
    }

    function _warpEpoch(uint256 epoch) internal {
        vm.warp(GATE_GENESIS + EPOCH * epoch + 1);
    }

    function _bind(uint256 buyerPk, address referrer_) internal returns (address buyer) {
        buyer = vm.addr(buyerPk);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer_, 0, deadline, TERMS));
        bytes memory sig = _sign(buyerPk, registry.domainSeparator(), structHash);
        registry.bind(buyer, referrer_, deadline, TERMS, sig);
    }

    function _operatorFor(address buyer) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("operator", buyer)))));
    }

    /// @dev Bound, with an operator that is not the referrer.
    function _activeBuyer(uint256 buyerPk, address referrer_) internal returns (address buyer) {
        buyer = _bind(buyerPk, referrer_);
        deposits.setOperator(buyer, _operatorFor(buyer));
    }

    function _one(address buyer) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = buyer;
    }

    function _defaultConfig() internal view returns (IAntseedReferrals.ReferralConfig memory) {
        return referrals.configAt(0);
    }

    /// @dev No activation hurdle and no lifetime cap: points pay as recorded.
    function _openConfig() internal view returns (IAntseedReferrals.ReferralConfig memory cfg) {
        cfg = _defaultConfig();
        cfg.activationMinWeeks = 0;
        cfg.activationMinSpend = 0;
        cfg.lifetimeSpendCap = type(uint128).max;
    }

    function _expectedHalf(uint256 epoch, uint256 points) internal view returns (uint256) {
        IAntseedReferrals.ReferralConfig memory cfg = referrals.configAt(epoch);
        uint256 total = accounting.totalBuyerPointsByEpoch(epoch);
        uint256 effective = Math.mulDiv(MAX_BUDGET, total, total + cfg.volumeTarget);
        uint256 share = Math.mulDiv(effective, points, total);
        uint256 rate = Math.mulDiv(points, cfg.maxAntsPerPoint, 1e6);
        return (share < rate ? share : rate) / 2;
    }
}

contract AntseedReferralsTest is ReferralsFixture {
    address buyer;
    address op;

    function setUp() public {
        _deployStack();
    }

    /// @dev One bound buyer with 6e6 points in epochs 5 and 6, claimable at epoch 8.
    function _payableBuyer() internal {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        _warpEpoch(8);
    }

    // ─── Wiring ──────────────────────────────────────────────────────

    function test_constructor_wiringAndDefaults() public view {
        assertEq(referrals.ANTSEED_REFERRALS_MINTER_ID(), REFERRALS_ID);
        assertEq(gate.controllerEpochBudget(address(referrals), 5), MAX_BUDGET);
        IAntseedReferrals.ReferralConfig memory cfg = referrals.configAt(5);
        assertEq(cfg.windowEpochs, 12);
        assertEq(cfg.activationMinWeeks, 2);
        assertEq(cfg.maxReferrerShareBps, 500);
        assertEq(cfg.claimDelayEpochs, 1);
        assertEq(cfg.lifetimeSpendCap, 500e6);
        assertEq(cfg.activationMinSpend, 10e6);
        assertEq(cfg.volumeTarget, 1_000_000e6);
        assertEq(cfg.maxAntsPerPoint, 1e17);
        assertEq(address(referrals.sellerPools()), address(pools));
    }

    function test_constructor_rejectsCodelessOrMismatchedCollaborators() public {
        address codeless = address(0xC0DE1E55);
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(codeless, address(registry), address(0), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(accounting), codeless, address(0), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(accounting), address(registry), codeless, address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(accounting), address(registry), address(0), codeless);
        // Usage booked under another gate's epochs.
        MockReferralAccounting otherAccounting = new MockReferralAccounting(address(0x6A7E));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(otherAccounting), address(registry), address(0), address(0));
        // Predecessor bound to a different registry.
        AntseedReferralRegistry otherRegistry = new AntseedReferralRegistry(address(deposits), address(gate));
        AntseedReferrals otherPrev =
            new AntseedReferrals(address(accounting), address(otherRegistry), address(0), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(accounting), address(registry), address(0), address(otherPrev));

        assertEq(address(referrals.deposits()), address(deposits));
        assertEq(address(referrals.emissionsGate()), address(gate));
        assertEq(address(referrals.predecessor()), address(0));
        assertEq(referrals.cutoverEpoch(), 0);
    }

    /// @notice Pools are optional at deploy. Without them a stake is refused and
    ///         the claim stays unused.
    function test_stakeWithoutPoolsKeepsTheClaim() public {
        AntseedReferrals noPools = new AntseedReferrals(address(accounting), address(registry), address(0), address(0));
        gate.setMinterController(REFERRALS_ID, address(noPools));
        _payableBuyer();
        vm.prank(op);
        vm.expectRevert(AntseedRewardPayout.InvalidAddress.selector);
        noPools.stakeRefereeRewards(buyer, 5, stakeAgentId, 4);
        vm.prank(op);
        assertEq(noPools.claimRefereeRewards(buyer, 5), _expectedHalf(5, 6e6));
    }

    function test_setSellerPools_ownerOnlyContract() public {
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        referrals.setSellerPools(address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        referrals.setSellerPools(address(0x9001)); // no code
        vm.prank(referrer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, referrer));
        referrals.setSellerPools(address(pools));

        AntseedSellerPools otherPools =
            new AntseedSellerPools(address(token), address(gate), address(identity), address(lookup));
        vm.expectEmit(true, false, false, false, address(referrals));
        emit IAntseedReferrals.SellerPoolsSet(address(otherPools));
        referrals.setSellerPools(address(otherPools));
        assertEq(address(referrals.sellerPools()), address(otherPools));
    }

    // ─── Curve and rate cap ──────────────────────────────────────────

    function test_curve_paysDownToOneMicroUsdc() public {
        referrals.setConfig(_openConfig());
        _warpEpoch(6);
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(6, buyer, 1);
        _warpEpoch(8);

        (uint256 maxBudget, uint256 effective, uint256 allocatedMax, uint256 cap) = referrals.epochBudgets(6);
        assertEq(maxBudget, MAX_BUDGET);
        assertEq(effective, Math.mulDiv(MAX_BUDGET, 1, 1 + 1_000_000e6));
        assertGt(effective, 0);
        assertLe(effective, maxBudget);
        // One point at 0.1 ANTS per USDC is 1e11; the curve is lower and binds.
        assertLt(effective, 1e11);
        assertEq(allocatedMax, effective);
        assertEq(cap, MAX_BUDGET * 500 / 10_000);

        assertEq(referrals.qualifyingPoints(buyer, 6), 1);
        uint256 half = effective / 2;
        assertEq(referrals.pendingRefereeReward(buyer, 6), half);
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 6), half);
        vm.prank(referrer);
        (uint256 claimed, uint256 reserveAmount) = referrals.claimReferrerRewards(6, _one(buyer));
        assertEq(claimed, half);
        assertEq(reserveAmount, 0);
        assertEq(token.balanceOf(op), half);
        assertEq(token.balanceOf(referrer), half);
    }

    function test_curveBindsUnderDefaultRate() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 600e6);
        accounting.addUsage(6, buyer, 100e6);
        accounting.addOtherUsage(5, 400e6);
        _warpEpoch(7);

        (, uint256 effective, uint256 allocatedMax,) = referrals.epochBudgets(5);
        uint256 rateCap = Math.mulDiv(1_000e6, 1e17, 1e6);
        assertEq(effective, Math.mulDiv(MAX_BUDGET, 1_000e6, 1_000e6 + 1_000_000e6));
        assertLt(effective, rateCap);
        assertEq(allocatedMax, effective);
        // 500e6 of the 600e6 count: the lifetime cap.
        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.pendingRefereeReward(buyer, 5), Math.mulDiv(effective, 500e6, 1_000e6) / 2);
        assertEq(referrals.pendingRefereeReward(buyer, 5), _expectedHalf(5, 500e6));
    }

    function test_rateCapBindsWhenCurveIsAbove() public {
        IAntseedReferrals.ReferralConfig memory cfg = _openConfig();
        cfg.maxAntsPerPoint = 1e15; // 0.001 ANTS per USDC
        referrals.setConfig(cfg);
        _warpEpoch(6);
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(6, buyer, 1_000e6);
        _warpEpoch(8);

        (, uint256 effective, uint256 allocatedMax,) = referrals.epochBudgets(6);
        uint256 rateCap = Math.mulDiv(1_000e6, 1e15, 1e6);
        assertGt(effective, rateCap);
        assertEq(allocatedMax, rateCap);
        assertEq(referrals.pendingRefereeReward(buyer, 6), rateCap / 2);
    }

    /// @notice Several bound buyers, two referrers, any rate up to the config
    ///         maximum: floor-rounded shares never add up past allocatedMax, and
    ///         claims plus the remainder never pass maxBudget.
    function testFuzz_budgetNeverExceedsMax(
        uint64[5] memory buyerPoints,
        uint64 otherPoints,
        uint128 rate,
        uint128 volumeTarget,
        uint16 shareBps
    ) public {
        IAntseedReferrals.ReferralConfig memory cfg = _openConfig();
        cfg.maxAntsPerPoint = bound(rate, 1, type(uint128).max);
        cfg.volumeTarget = bound(volumeTarget, 1, type(uint128).max);
        cfg.maxReferrerShareBps = uint16(bound(shareBps, 1, 10_000));
        referrals.setConfig(cfg);
        _warpEpoch(6);

        address[2] memory refs = [referrer, address(0xAEF2)];
        address[] memory buyers = new address[](5);
        for (uint256 i; i < 5; ++i) {
            buyers[i] = _activeBuyer(0xB1 + i, refs[i % 2]);
            uint256 points = bound(buyerPoints[i], 0, 1e15);
            if (points != 0) accounting.addUsage(6, buyers[i], points);
        }
        accounting.addOtherUsage(6, bound(otherPoints, 0, 1e15));
        _warpEpoch(8);

        (uint256 maxBudget, uint256 effective, uint256 allocatedMax,) = referrals.epochBudgets(6);
        assertLe(effective, maxBudget);
        assertLe(allocatedMax, effective);

        uint256 paid;
        for (uint256 i; i < 5; ++i) {
            uint256 points = accounting.buyerPointsByEpoch(6, buyers[i]);
            uint256 half = points == 0 ? 0 : _expectedHalf(6, points);
            // Only a half that rounds to zero may revert. A revert in the gate means
            // the claims did not fit the budget, and fails the test.
            if (half == 0) vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
            vm.prank(_operatorFor(buyers[i]));
            uint256 refereeClaimed = referrals.claimRefereeRewards(buyers[i], 6);
            if (half == 0) vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
            vm.prank(refs[i % 2]);
            (uint256 claimed, uint256 reserveAmount) = referrals.claimReferrerRewards(6, _one(buyers[i]));
            if (half == 0) continue;
            assertEq(refereeClaimed, half);
            assertEq(claimed + reserveAmount, half);
            paid += 2 * half;
        }
        assertLe(paid, allocatedMax);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 6), paid);
        if (maxBudget > allocatedMax) referrals.settleEpochRemainder(6);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 6), maxBudget);
        assertEq(token.balanceOf(address(referrals)), 0);
    }

    // ─── Activation ──────────────────────────────────────────────────

    function test_activation_belowMinSpendPaysNothing() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 4e6);
        accounting.addUsage(6, buyer, 5e6);
        _warpEpoch(10);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
    }

    function test_activation_oneActiveWeekPaysNothing() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 50e6);
        _warpEpoch(12);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
    }

    function test_activation_secondWeekUnlocksBothWeeks() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 5e6);
        _warpEpoch(6);
        accounting.addUsage(6, buyer, 6e6);
        // Week 1 alone: under $10 and one active week.
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);

        _warpEpoch(7);
        assertEq(referrals.qualifyingPoints(buyer, 5), 5e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 6e6);
    }

    function test_window_endsAfterWindowEpochs() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 20e6);
        accounting.addUsage(16, buyer, 20e6); // last window epoch (5 + 12 - 1)
        accounting.addUsage(17, buyer, 20e6); // outside
        _warpEpoch(19);
        assertEq(referrals.qualifyingPoints(buyer, 4), 0);
        assertEq(referrals.qualifyingPoints(buyer, 16), 20e6);
        assertEq(referrals.qualifyingPoints(buyer, 17), 0);
    }

    function test_unfinalizedEpochHasNoPoints() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 20e6);
        accounting.addUsage(6, buyer, 20e6);
        _warpEpoch(6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
    }

    // ─── Lifetime cap ────────────────────────────────────────────────

    function test_lifetimeCap_countsOnlyEarlierEpochs() public {
        IAntseedReferrals.ReferralConfig memory cfg = _defaultConfig();
        cfg.lifetimeSpendCap = 30e6;
        referrals.setConfig(cfg);
        _warpEpoch(6);
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(6, buyer, 20e6);
        accounting.addUsage(7, buyer, 20e6);
        accounting.addUsage(8, buyer, 20e6);
        _warpEpoch(11);
        assertEq(referrals.qualifyingPoints(buyer, 6), 20e6);
        assertEq(referrals.qualifyingPoints(buyer, 7), 10e6);
        assertEq(referrals.qualifyingPoints(buyer, 8), 0);
    }

    /// @notice Claiming epochs and sides in any order pays exactly what the
    ///         points said before any claim, both sides alike, never past the cap.
    function testFuzz_orderIndependentLifetimeCap(uint32[6] memory rawPoints, uint256 seed) public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        for (uint256 i; i < 6; ++i) {
            uint256 points = bound(rawPoints[i], 0, 300e6);
            if (points != 0) accounting.addUsage(5 + i, buyer, points);
        }
        _warpEpoch(12);

        uint256[6] memory expectedPoints;
        uint256[6] memory expectedHalf;
        uint256 totalQualifying;
        for (uint256 i; i < 6; ++i) {
            expectedPoints[i] = referrals.qualifyingPoints(buyer, 5 + i);
            expectedHalf[i] = referrals.pendingRefereeReward(buyer, 5 + i);
            totalQualifying += expectedPoints[i];
        }
        assertLe(totalQualifying, 500e6);

        // Shuffle the 12 claims (6 epochs x 2 sides).
        uint256[12] memory order;
        for (uint256 i; i < 12; ++i) {
            order[i] = i;
        }
        for (uint256 i = 11; i > 0; --i) {
            uint256 j = uint256(keccak256(abi.encode(seed, i))) % (i + 1);
            (order[i], order[j]) = (order[j], order[i]);
        }

        for (uint256 k; k < 12; ++k) {
            uint256 i = order[k] % 6;
            bool referrerSide = order[k] >= 6;
            uint256 epoch = 5 + i;
            assertEq(referrals.qualifyingPoints(buyer, epoch), expectedPoints[i]);
            if (expectedHalf[i] == 0) continue;
            if (referrerSide) {
                vm.prank(referrer);
                (uint256 claimed, uint256 reserveAmount) = referrals.claimReferrerRewards(epoch, _one(buyer));
                assertEq(claimed, expectedHalf[i]);
                assertEq(reserveAmount, 0);
            } else {
                vm.prank(op);
                assertEq(referrals.claimRefereeRewards(buyer, epoch), expectedHalf[i]);
            }
        }

        uint256 expectedTotal;
        for (uint256 i; i < 6; ++i) {
            expectedTotal += expectedHalf[i];
        }
        assertEq(token.balanceOf(referrer), expectedTotal);
        assertEq(token.balanceOf(op), expectedTotal);
    }

    // ─── Epochs the referrer sold in ─────────────────────────────────

    /// @notice Any sale by the referrer drops that epoch for both sides, whatever its agent.
    function test_epochInWhichTheReferrerSoldCountsForNothing() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        for (uint256 e = 5; e <= 7; ++e) {
            accounting.addUsage(e, buyer, 6e6);
        }
        accounting.setSellerAgent(6, referrer, 7);
        _warpEpoch(9);
        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 6e6);
        assertEq(referrals.pendingRefereeReward(buyer, 6), 0);
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));

        // Nor does it count towards activation.
        accounting.setSellerAgent(7, referrer, 7);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
    }

    // ─── Self-referral at claim time ─────────────────────────────────

    function test_selfReferral_buyerOperatorBecomesReferrer() public {
        _payableBuyer();
        deposits.setOperator(buyer, referrer);
        assertEq(referrals.pendingRefereeReward(buyer, 5), 0);
        (uint256 c, uint256 r) = referrals.pendingReferrerReward(referrer, buyer, 5);
        assertEq(c + r, 0);

        vm.prank(referrer);
        assertEq(referrals.claimRefereeRewards(buyer, 5), 0);

        // The disqualification persisted: the claim did not revert.
        assertTrue(registry.isDisqualified(buyer));
        assertEq(registry.getBinding(buyer).disqualifyReason, registry.REASON_SELF_REFERRAL());
        assertEq(token.balanceOf(referrer), 0);

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(5, _one(buyer));

        // Restoring the old operator does not undo it.
        deposits.setOperator(buyer, _operatorFor(buyer));
        vm.prank(_operatorFor(buyer));
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
    }

    function test_selfReferral_disqualifiesOnlyThatBuyerInBatch() public {
        address good1 = _activeBuyer(0xB1, referrer);
        address self = _activeBuyer(0xB2, referrer);
        address good2 = _activeBuyer(0xB3, referrer);
        address[] memory batch = new address[](3);
        batch[0] = good1;
        batch[1] = self;
        batch[2] = good2;
        for (uint256 i; i < 3; ++i) {
            accounting.addUsage(5, batch[i], 6e6);
            accounting.addUsage(6, batch[i], 6e6);
        }
        // One buyer names the referrer as its operator.
        deposits.setOperator(self, referrer);
        _warpEpoch(8);

        uint256 half = _expectedHalf(5, 6e6);
        vm.prank(referrer);
        (uint256 claimed, uint256 reserveAmount) = referrals.claimReferrerRewards(5, batch);
        assertEq(claimed, 2 * half);
        assertEq(reserveAmount, 0);
        assertTrue(registry.isDisqualified(self));
        assertFalse(registry.isDisqualified(good1));
        assertFalse(registry.isDisqualified(good2));
        assertFalse(referrals.referrerClaimed(self, 5));

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(self, 5);
    }

    function test_selfReferral_stakeBatchKeepsDisqualificationWithoutStaking() public {
        _payableBuyer();
        deposits.setOperator(buyer, referrer);
        vm.prank(referrer);
        (uint256 positionId, uint256 staked, uint256 reserveAmount) =
            referrals.stakeReferrerRewards(5, _one(buyer), stakeAgentId, 4);
        assertEq(positionId, 0);
        assertEq(staked, 0);
        assertEq(reserveAmount, 0);
        assertTrue(registry.isDisqualified(buyer));
        assertEq(pools.stakerPositionCount(referrer), 0);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 5), 0);
    }

    // ─── Buyer wallets are never paid directly (routed to operator) ──

    /// @dev The buyer-wallet referrer is refused on both payout paths and quoted
    ///      nothing; its claim stays unused and the binding and buyer's quote are untouched.
    function _assertHotWalletReferrerRefused(uint256 half) internal {
        (uint256 claimable, uint256 toReserve) = referrals.pendingReferrerReward(referrer, buyer, 5);
        assertEq(claimable + toReserve, 0);
        vm.startPrank(referrer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimReferrerRewards(5, _one(buyer));
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.stakeReferrerRewards(5, _one(buyer), stakeAgentId, 4);
        vm.stopPrank();
        assertFalse(referrals.referrerClaimed(buyer, 5));
        assertFalse(registry.enforceSelfReferral(buyer));
        assertEq(referrals.pendingRefereeReward(buyer, 5), half);
    }

    /// @notice A referrer with a Deposits operator never receives rewards on its
    ///         hot wallet. Clearing the operator pauses payouts (never falling back
    ///         to the hot wallet), and a valid non-buyer operator collects them.
    function test_referrerWithAnOperatorRoutesToNonBuyerOperatorAndNeverHotWallet() public {
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        address refOp = address(0x0A0A);

        // Referrer names Alice's operator (shared operator) or Alice herself (buyer wallet) or clears it.
        deposits.setOperator(referrer, op);
        assertEq(referrals.referrerRecipientOf(referrer), op);
        _assertHotWalletReferrerRefused(half);
        // Shared operator pauses only the referrer's half without disqualifying Alice.
        (uint256 cShared, uint256 rShared) = referrals.pendingReferrerReward(op, buyer, 5);
        assertEq(cShared + rShared, 0);
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(5, _one(buyer));
        assertFalse(registry.isDisqualified(buyer));
        assertFalse(referrals.referrerClaimed(buyer, 5));

        // Referrer names Alice herself (a buyer wallet): recipient resolves to 0.
        deposits.transferOperator(referrer, buyer);
        assertEq(referrals.referrerRecipientOf(referrer), address(0));
        _assertHotWalletReferrerRefused(half);

        // Clearing the operator never falls back to the hot wallet.
        deposits.transferOperator(referrer, address(0));
        assertEq(referrals.referrerRecipientOf(referrer), address(0));
        _assertHotWalletReferrerRefused(half);

        // Alice's half was unaffected throughout.
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);

        // Once the referrer names a valid non-buyer operator, that operator claims.
        deposits.transferOperator(referrer, refOp);
        assertEq(referrals.referrerRecipientOf(referrer), refOp);
        (uint256 c, uint256 r) = referrals.pendingReferrerReward(refOp, buyer, 5);
        assertEq(c, half);
        assertEq(r, 0);
        vm.prank(refOp);
        (uint256 claimed, uint256 reserved) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);
        assertEq(reserved, 0);
        assertEq(token.balanceOf(refOp), half);
        assertEq(token.balanceOf(referrer), 0);
    }

    /// @notice A referrer bound as a buyer itself waits until it sets a non-buyer operator.
    function test_referrerBoundAsABuyerRoutesToItsOperator() public {
        referrer = vm.addr(0x4EF);
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        _bind(0x4EF, address(0xA2));
        _assertHotWalletReferrerRefused(half);
        assertEq(referrals.referrerRecipientOf(referrer), address(0));

        // Alice claims unaffected.
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);

        // Setting a non-buyer operator on the referrer unlocks its half.
        address refOp = address(0x4EF0);
        deposits.setOperator(referrer, refOp);
        vm.prank(refOp);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);
        assertEq(token.balanceOf(refOp), half);
        assertEq(token.balanceOf(referrer), 0);
    }

    /// @notice A referrer that opens a channel after the bind cannot claim directly;
    ///         its operator stakes once set.
    function test_referrerThatOpensAChannelRoutesToItsOperator() public {
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        deposits.setFirstChannelAt(referrer, block.timestamp);
        _assertHotWalletReferrerRefused(half);

        vm.prank(op);
        (, uint256 refereeStaked) = referrals.stakeRefereeRewards(buyer, 5, stakeAgentId, 4);
        assertEq(refereeStaked, half);

        address refOp = address(0x4EF1);
        deposits.setOperator(referrer, refOp);
        vm.prank(refOp);
        (uint256 posId, uint256 staked,) = referrals.stakeReferrerRewards(5, _one(buyer), stakeAgentId, 4);
        assertEq(staked, half);
        assertEq(pools.ownerOf(posId), refOp);
        assertEq(pools.stakerPositionCount(referrer), 0);
    }

    /// @notice A buyer-wallet referrer whose operator sells in an epoch loses its
    ///         referrer half for that epoch while Alice's finalized qualifying points
    ///         and referee half remain immutable.
    function test_sellerOperatorBlocksOnlyReferrerHalfAndNeverRewritesBuyerPoints() public {
        address refHot = vm.addr(0x4EF2);
        address refOp = address(0x4EF3);
        deposits.setOperator(refHot, refOp);
        buyer = _activeBuyer(0xB1, refHot);
        op = _operatorFor(buyer);
        for (uint256 e = 5; e <= 7; ++e) {
            accounting.addUsage(e, buyer, 6e6);
        }
        accounting.setSellerAgent(6, refOp, 9);
        _warpEpoch(9);

        // Qualifying points and Alice's referee half are immutable for all three epochs.
        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 7), 6e6);
        uint256 half6 = _expectedHalf(6, 6e6);
        assertEq(referrals.pendingRefereeReward(buyer, 6), half6);

        // Referrer's operator cannot claim epoch 6, and its claim stays unused.
        (uint256 c6, uint256 r6) = referrals.pendingReferrerReward(refOp, buyer, 6);
        assertEq(c6 + r6, 0);
        vm.prank(refOp);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        assertFalse(referrals.referrerClaimed(buyer, 6));

        // Epochs 5 and 7 pay the operator normally, and Alice claims epoch 6 in full.
        vm.prank(refOp);
        (uint256 claimed5,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed5, _expectedHalf(5, 6e6));
        vm.prank(refOp);
        (uint256 claimed7,) = referrals.claimReferrerRewards(7, _one(buyer));
        assertEq(claimed7, _expectedHalf(7, 6e6));
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 6), half6);
    }

    /// @notice Finalized points and the buyer's half read only the bound referrer's own sales:
    ///         moving its operator to or from a seller changes neither.
    function test_operatorRotationNeverRewritesFinalizedPoints() public {
        address refHot = vm.addr(0x4EF6);
        address sellerOp = address(0x4EF7);
        address cleanOp = address(0x4EF8);
        deposits.setOperator(refHot, cleanOp);
        buyer = _activeBuyer(0xB1, refHot);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        accounting.setSellerAgent(5, sellerOp, 9);
        _warpEpoch(8);
        uint256 half = _expectedHalf(5, 6e6);

        address[4] memory operators = [cleanOp, sellerOp, address(0), cleanOp];
        for (uint256 i; i < operators.length; ++i) {
            deposits.transferOperator(refHot, operators[i]);
            assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
            assertEq(referrals.qualifyingPoints(buyer, 6), 6e6);
            assertEq(referrals.pendingRefereeReward(buyer, 5), half);
        }

        // The selling operator is refused on the stake path too, for that epoch only.
        deposits.transferOperator(refHot, sellerOp);
        vm.startPrank(sellerOp);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.stakeReferrerRewards(5, _one(buyer), stakeAgentId, 4);
        (, uint256 staked,) = referrals.stakeReferrerRewards(6, _one(buyer), stakeAgentId, 4);
        vm.stopPrank();
        assertEq(staked, _expectedHalf(6, 6e6));
        assertFalse(referrals.referrerClaimed(buyer, 5));
    }

    /// @notice A sale by the bound app wallet itself drops the epoch for both halves,
    ///         as for any other referrer.
    function test_buyerWalletReferrerThatSoldDropsTheEpochForBothSides() public {
        address refHot = vm.addr(0x4EF9);
        address refOp = address(0x4EFA);
        deposits.setOperator(refHot, refOp);
        buyer = _activeBuyer(0xB1, refHot);
        op = _operatorFor(buyer);
        for (uint256 e = 5; e <= 7; ++e) {
            accounting.addUsage(e, buyer, 6e6);
        }
        accounting.setSellerAgent(6, refHot, 9);
        _warpEpoch(9);

        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        vm.prank(refOp);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 7), 6e6);
    }

    /// @notice An operator shared by the buyer and its app-wallet referrer skips only that
    ///         buyer's referrer half in a batch. The buyer's half pays meanwhile, and the
    ///         skipped half pays once the operators differ again.
    function test_sharedOperatorPausesOnlyThatBuyersReferrerHalf() public {
        address refHot = vm.addr(0x4EFB);
        address refOp = address(0x4EFC);
        deposits.setOperator(refHot, refOp);
        address shared = _activeBuyer(0xB1, refHot);
        address other = _activeBuyer(0xB2, refHot);
        address[] memory batch = new address[](2);
        batch[0] = shared;
        batch[1] = other;
        for (uint256 i; i < 2; ++i) {
            accounting.addUsage(5, batch[i], 6e6);
            accounting.addUsage(6, batch[i], 6e6);
        }
        deposits.transferOperator(shared, refOp);
        _warpEpoch(8);
        uint256 half = _expectedHalf(5, 6e6);

        vm.expectEmit(address(referrals));
        emit IAntseedReferrals.ReferrerRewardClaimed(refHot, other, 5, refOp, 6e6, half, 0);
        vm.prank(refOp);
        (uint256 claimed, uint256 reserved) = referrals.claimReferrerRewards(5, batch);
        assertEq(claimed, half);
        assertEq(reserved, 0);
        assertTrue(referrals.referrerClaimed(other, 5));
        assertFalse(referrals.referrerClaimed(shared, 5));
        assertFalse(registry.isDisqualified(shared));

        // The shared operator still collects the buyer's half.
        assertEq(referrals.pendingRefereeReward(shared, 5), half);
        vm.prank(refOp);
        assertEq(referrals.claimRefereeRewards(shared, 5), half);

        // Once the buyer has its own operator, the waiting referrer half pays.
        deposits.transferOperator(shared, _operatorFor(shared));
        vm.prank(refOp);
        (claimed,) = referrals.claimReferrerRewards(5, batch);
        assertEq(claimed, half);
        assertEq(token.balanceOf(refOp), 3 * half);
    }

    /// @notice Direct buyer-side self-referral against a buyer-wallet referrer
    ///         (Alice sets her operator to Bob's app wallet) still permanently disqualifies.
    function test_directSelfReferralAgainstBuyerWalletReferrerDisqualifies() public {
        address refHot = vm.addr(0x4EF4);
        address refOp = address(0x4EF5);
        deposits.setOperator(refHot, refOp);
        buyer = _activeBuyer(0xB1, refHot);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        deposits.setOperator(buyer, refHot);
        _warpEpoch(8);

        vm.prank(refOp);
        (uint256 claimed, uint256 reserved) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed + reserved, 0);
        assertTrue(registry.isDisqualified(buyer));
        assertEq(registry.getBinding(buyer).disqualifyReason, registry.REASON_SELF_REFERRAL());
    }

    /// @notice One operator can claim in a single batch across multiple app-wallet
    ///         referrers and direct referrals; the 5% cap applies on BOTH the operator
    ///         and each bound referrer, so neither spinning up hot wallets nor rotating
    ///         operators bypasses the cap.
    function test_dualReferrerCap_blocksMultiHotWalletAndOperatorRotationBypasses() public {
        IAntseedReferrals.ReferralConfig memory cfg = _openConfig();
        cfg.maxReferrerShareBps = 500;
        referrals.setConfig(cfg);
        _warpEpoch(6);

        address refOp1 = address(0x0F11);
        address refOp2 = address(0x0F22);
        address refHot1 = vm.addr(0x4E01);
        address refHot2 = vm.addr(0x4E02);
        deposits.setOperator(refHot1, refOp1);
        deposits.setOperator(refHot2, refOp1);

        // b1 & b2 referred by refHot1; b3 referred by refHot2; b4 referred directly by refOp1.
        address b1 = _activeBuyer(0xB1, refHot1);
        address b2 = _activeBuyer(0xB2, refHot1);
        address b3 = _activeBuyer(0xB3, refHot2);
        address b4 = _activeBuyer(0xB4, refOp1);
        address[4] memory bs = [b1, b2, b3, b4];
        for (uint256 i; i < 4; ++i) {
            accounting.addUsage(6, bs[i], 120_000e6);
        }
        _warpEpoch(8);

        uint256 cap = MAX_BUDGET * 500 / 10_000;
        uint256 halfEach = _expectedHalf(6, 120_000e6);
        assertGt(halfEach, cap / 2);
        assertLt(halfEach, cap);

        // refOp1 claims a mixed batch: b1 (refHot1), b3 (refHot2), b4 (direct refOp1).
        address[] memory batch = new address[](3);
        batch[0] = b1;
        batch[1] = b3;
        batch[2] = b4;
        vm.prank(refOp1);
        (uint256 claimed1, uint256 reserve1) = referrals.claimReferrerRewards(6, batch);
        assertEq(claimed1, cap);
        assertEq(reserve1, 3 * halfEach - cap);
        assertEq(referrals.recipientEpochClaimed(6, refOp1), cap);
        assertEq(referrals.referrerEpochClaimed(6, refHot1), halfEach);
        assertEq(referrals.referrerEpochClaimed(6, refHot2), cap - halfEach);
        assertEq(referrals.referrerEpochClaimed(6, refOp1), 0);

        // Now refOp1 rotates refHot1 to fresh refOp2 and tries to claim b2 (refHot1):
        // refHot1 already used `halfEach` of its cap, so refOp2 can receive at most `cap - halfEach`.
        deposits.transferOperator(refHot1, refOp2);
        uint256 expectedForOp2 = cap - halfEach;
        (uint256 pClaimable, uint256 pReserve) = referrals.pendingReferrerReward(refOp2, b2, 6);
        assertEq(pClaimable, expectedForOp2);
        assertEq(pReserve, halfEach - expectedForOp2);

        vm.prank(refOp2);
        (uint256 claimed2, uint256 reserve2) = referrals.claimReferrerRewards(6, _one(b2));
        assertEq(claimed2, expectedForOp2);
        assertEq(reserve2, halfEach - expectedForOp2);
        assertEq(referrals.referrerEpochClaimed(6, refHot1), cap);
        assertEq(referrals.recipientEpochClaimed(6, refOp2), expectedForOp2);
        assertEq(token.balanceOf(refHot1), 0);
        assertEq(token.balanceOf(refHot2), 0);
    }

    /// @notice Direct referrer claims part of its epoch cap, then becomes a buyer wallet
    ///         with an operator: the operator inherits the referrer's remaining cap.
    function test_dualReferrerCap_carriesOverWhenDirectReferrerBecomesBuyerWallet() public {
        IAntseedReferrals.ReferralConfig memory cfg = _openConfig();
        referrals.setConfig(cfg);
        _warpEpoch(6);

        address b1 = _activeBuyer(0xB1, referrer);
        address b2 = _activeBuyer(0xB2, referrer);
        accounting.addUsage(6, b1, 400_000e6);
        accounting.addUsage(6, b2, 400_000e6);
        _warpEpoch(8);

        uint256 cap = MAX_BUDGET * 500 / 10_000;
        uint256 half = _expectedHalf(6, 400_000e6);
        assertGt(half, cap);

        // Referrer claims b1 directly, exhausting its 5% cap.
        vm.prank(referrer);
        (uint256 c1, uint256 r1) = referrals.claimReferrerRewards(6, _one(b1));
        assertEq(c1, cap);
        assertEq(r1, half - cap);

        // Referrer later becomes a buyer wallet with a fresh operator.
        address refOp = address(0x0F33);
        deposits.setOperator(referrer, refOp);
        (uint256 pClaimable, uint256 pReserve) = referrals.pendingReferrerReward(refOp, b2, 6);
        assertEq(pClaimable, 0);
        assertEq(pReserve, half);
        vm.prank(refOp);
        (uint256 c2, uint256 r2) = referrals.claimReferrerRewards(6, _one(b2));
        assertEq(c2, 0);
        assertEq(r2, half);
        assertEq(token.balanceOf(refOp), 0);
    }

    /// @notice The buyer's operator is a buyer wallet: the buyer itself, or another one that
    ///         was only bound, cleared its operator or opened a channel. Only that half waits.
    function test_operatorThatIsABuyerWalletIsNeverPaid() public {
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        address bound_ = _bind(0xB2, referrer);
        address clearedOperator = address(0xB0B0);
        address withChannel = address(0xB0B1);
        deposits.setOperator(clearedOperator, address(0x57A));
        deposits.setOperator(clearedOperator, address(0));
        deposits.setFirstChannelAt(withChannel, block.timestamp);
        address[4] memory wallets = [buyer, bound_, clearedOperator, withChannel];
        for (uint256 i; i < wallets.length; ++i) {
            deposits.setOperator(buyer, wallets[i]);
            assertEq(referrals.pendingRefereeReward(buyer, 5), 0);
            vm.startPrank(wallets[i]);
            vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
            referrals.claimRefereeRewards(buyer, 5);
            vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
            referrals.stakeRefereeRewards(buyer, 5, stakeAgentId, 4);
            vm.stopPrank();
            assertFalse(referrals.refereeClaimed(buyer, 5));
        }
        // The referrer's half is untouched.
        vm.prank(referrer);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);

        // A real operator collects the waiting half.
        deposits.setOperator(buyer, op);
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
    }

    // ─── Referrer batch rules ────────────────────────────────────────

    function test_referrerBatch_duplicatesPayOnce() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        _warpEpoch(8);
        address[] memory batch = new address[](2);
        batch[0] = buyer;
        batch[1] = buyer;
        vm.prank(referrer);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, batch);
        assertEq(claimed, _expectedHalf(5, 6e6));
        assertTrue(referrals.referrerClaimed(buyer, 5));

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(5, _one(buyer));
    }

    function test_referrerBatch_validation() public {
        buyer = _activeBuyer(0xB1, referrer);
        _warpEpoch(8);
        vm.startPrank(referrer);
        vm.expectRevert(IAntseedReferrals.InvalidBatch.selector);
        referrals.claimReferrerRewards(5, new address[](0));
        vm.expectRevert(IAntseedReferrals.InvalidBatch.selector);
        referrals.claimReferrerRewards(5, new address[](101));
        vm.stopPrank();

        vm.prank(address(0xBAD));
        vm.expectRevert(IAntseedReferrals.NotReferrer.selector);
        referrals.claimReferrerRewards(5, _one(buyer));

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NotReferrer.selector);
        referrals.claimReferrerRewards(5, _one(address(0xDEAD))); // unbound buyer

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        referrals.stakeReferrerRewards(5, _one(buyer), 0, 4);
    }

    // ─── Referee rules ───────────────────────────────────────────────

    function test_referee_onlyOperatorIsPaid() public {
        buyer = _bind(0xB1, referrer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        _warpEpoch(8);

        // No operator yet: nobody can claim, the buyer hot wallet included.
        vm.prank(buyer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimRefereeRewards(buyer, 5);

        op = _operatorFor(buyer);
        deposits.setOperator(buyer, op);
        vm.prank(buyer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimRefereeRewards(buyer, 5);

        vm.prank(op);
        uint256 claimed = referrals.claimRefereeRewards(buyer, 5);
        assertEq(claimed, _expectedHalf(5, 6e6));
        assertEq(token.balanceOf(op), claimed);
        assertEq(token.balanceOf(buyer), 0);

        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.AlreadyClaimed.selector);
        referrals.claimRefereeRewards(buyer, 5);

        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        referrals.stakeRefereeRewards(buyer, 6, 0, 4);
    }

    function test_referee_unboundBuyerHasNothing() public {
        buyer = vm.addr(0xB1);
        deposits.setOperator(buyer, address(0x0A0A));
        _warpEpoch(8);
        vm.prank(address(0x0A0A));
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 5);
    }

    // ─── Weekly referrer cap ─────────────────────────────────────────

    function test_referrerCap_routesExcessToReserveAndStakeNeverStakesZero() public {
        IAntseedReferrals.ReferralConfig memory cfg = _defaultConfig();
        cfg.lifetimeSpendCap = type(uint128).max;
        referrals.setConfig(cfg);
        _warpEpoch(6);
        address b1 = _activeBuyer(0xB1, referrer);
        address b2 = _activeBuyer(0xB2, referrer);
        accounting.addUsage(6, b1, 600_000e6);
        accounting.addUsage(6, b2, 600_000e6);
        accounting.addUsage(7, b1, 1e6);
        accounting.addUsage(7, b2, 1e6);
        _warpEpoch(8);

        uint256 half = _expectedHalf(6, 600_000e6);
        uint256 cap = MAX_BUDGET * 500 / 10_000;
        assertGt(half, cap);
        (uint256 pendingClaimable, uint256 pendingReserve) = referrals.pendingReferrerReward(referrer, b1, 6);
        assertEq(pendingClaimable, cap);
        assertEq(pendingReserve, half - cap);

        uint256 reserveBefore = token.balanceOf(reserve);
        vm.prank(referrer);
        (uint256 positionId, uint256 staked, uint256 reserveAmount) =
            referrals.stakeReferrerRewards(6, _one(b1), stakeAgentId, 4);
        assertEq(staked, cap);
        assertEq(reserveAmount, half - cap);
        assertEq(pools.ownerOf(positionId), referrer);
        (, uint256 agentId, uint256 amount,,,,,) = pools.positions(positionId);
        assertEq(agentId, stakeAgentId);
        assertEq(amount, cap);
        assertEq(token.balanceOf(reserve) - reserveBefore, half - cap);
        assertEq(token.balanceOf(address(referrals)), 0);
        assertEq(token.allowance(address(referrals), address(pools)), 0);
        assertEq(referrals.referrerEpochClaimed(6, referrer), cap);

        // The cap is spent: b2's half is all reserve, which cannot be staked.
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.stakeReferrerRewards(6, _one(b2), stakeAgentId, 4);

        vm.prank(referrer);
        (uint256 claimed, uint256 reserve2) = referrals.claimReferrerRewards(6, _one(b2));
        assertEq(claimed, 0);
        assertEq(reserve2, half);
        assertEq(token.balanceOf(referrer), 0);

        // The referee side is not capped.
        vm.prank(_operatorFor(b1));
        assertEq(referrals.claimRefereeRewards(b1, 6), half);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 6), MAX_BUDGET);
    }

    /// @notice A stake batch whose only payable part is reserve (the cap is
    ///         spent) and that also disqualifies a buyer: it keeps the
    ///         disqualification, mints the reserve to the emissions reserve and
    ///         never calls `stakeFor` with zero.
    function test_stakeReferrer_reserveOnlyWithDisqualificationMintsReserve() public {
        IAntseedReferrals.ReferralConfig memory cfg = _defaultConfig();
        cfg.lifetimeSpendCap = type(uint128).max;
        referrals.setConfig(cfg);
        _warpEpoch(6);
        address b1 = _activeBuyer(0xB1, referrer);
        address b2 = _activeBuyer(0xB2, referrer);
        address b3 = _activeBuyer(0xB3, referrer);
        address[3] memory all = [b1, b2, b3];
        for (uint256 i; i < 3; ++i) {
            accounting.addUsage(6, all[i], 600_000e6);
            accounting.addUsage(7, all[i], 1e6);
        }
        _warpEpoch(8);

        uint256 half = _expectedHalf(6, 600_000e6);
        uint256 cap = MAX_BUDGET * 500 / 10_000;
        assertGt(half, cap);

        // b1 uses up the referrer's cap for epoch 6.
        vm.prank(referrer);
        (uint256 claimed1, uint256 reserve1) = referrals.claimReferrerRewards(6, _one(b1));
        assertEq(claimed1, cap);
        assertEq(reserve1, half - cap);

        // b3 turns into a self-referral.
        deposits.setOperator(b3, referrer);

        address[] memory batch = new address[](2);
        batch[0] = b2;
        batch[1] = b3;
        uint256 reserveBefore = token.balanceOf(reserve);
        uint256 mintedBefore = gate.minterEpochMinted(REFERRALS_ID, 6);
        vm.expectCall(address(pools), abi.encodeWithSelector(IAntseedSellerPools.stakeFor.selector), 0);
        vm.prank(referrer);
        (uint256 positionId, uint256 staked, uint256 reserveAmount) =
            referrals.stakeReferrerRewards(6, batch, stakeAgentId, 4);

        assertEq(positionId, 0);
        assertEq(staked, 0);
        assertEq(reserveAmount, half);
        assertEq(token.balanceOf(reserve) - reserveBefore, half);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 6) - mintedBefore, half);
        assertTrue(registry.isDisqualified(b3));
        assertTrue(referrals.referrerClaimed(b2, 6));
        assertFalse(referrals.referrerClaimed(b3, 6));
        assertEq(referrals.referrerEpochClaimed(6, referrer), cap);
        assertEq(pools.stakerPositionCount(referrer), 0);
        assertEq(token.balanceOf(address(referrals)), 0);
        assertEq(token.balanceOf(referrer), cap);
    }

    // ─── Staking ─────────────────────────────────────────────────────

    function test_stakeRefereeRewards_stakesForTheOperator() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        _warpEpoch(8);

        uint256 half = _expectedHalf(5, 6e6);
        vm.prank(op);
        (uint256 positionId, uint256 staked) = referrals.stakeRefereeRewards(buyer, 5, stakeAgentId, 4);
        assertEq(staked, half);
        assertEq(pools.ownerOf(positionId), op);
        assertEq(token.balanceOf(op), 0);
        assertEq(token.balanceOf(address(referrals)), 0);
        assertTrue(referrals.refereeClaimed(buyer, 5));
    }

    // ─── Claim delay, remainder, pause ───────────────────────────────

    function test_claimDelay_isEnforcedPerEpochConfig() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);

        IAntseedReferrals.ReferralConfig memory cfg = _defaultConfig();
        cfg.claimDelayEpochs = 3;
        referrals.setConfig(cfg); // applies from epoch 6

        _warpEpoch(6);
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
        referrals.claimRefereeRewards(buyer, 5);

        _warpEpoch(8);
        vm.prank(op);
        referrals.claimRefereeRewards(buyer, 5); // epoch 5 keeps delay 1
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
        referrals.claimRefereeRewards(buyer, 6); // epoch 6 needs 6 + 1 + 3

        _warpEpoch(10);
        vm.prank(op);
        referrals.claimRefereeRewards(buyer, 6);
    }

    function test_claimableCheckNeverOverflowsOnHugeEpochs() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        uint256[4] memory epochs = [type(uint256).max, type(uint256).max - 8, type(uint256).max - 1, uint256(8)];
        _warpEpoch(8);
        for (uint256 i; i < epochs.length; ++i) {
            vm.prank(op);
            vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
            referrals.claimRefereeRewards(buyer, epochs[i]);
            vm.prank(op);
            vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
            referrals.stakeRefereeRewards(buyer, epochs[i], stakeAgentId, 4);
            vm.prank(referrer);
            vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
            referrals.claimReferrerRewards(epochs[i], _one(buyer));
            vm.prank(referrer);
            vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
            referrals.stakeReferrerRewards(epochs[i], _one(buyer), stakeAgentId, 4);
        }
        // The boundary: with delay 1, epoch 7 opens at epoch 9 and epoch 6 is open at 8.
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.EpochNotClaimable.selector);
        referrals.claimRefereeRewards(buyer, 7);
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
        assertEq(referrals.qualifyingPoints(buyer, type(uint256).max), 0);
    }

    function test_settleEpochRemainder_atEpochPlusOneNeverBreaksLateClaims() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addOtherUsage(5, 94e6);
        _warpEpoch(6);
        accounting.addUsage(6, buyer, 6e6);

        vm.expectRevert(IAntseedReferrals.EpochNotFinalized.selector);
        referrals.settleEpochRemainder(6);

        (uint256 maxBudget,, uint256 allocatedMax,) = referrals.epochBudgets(5);
        uint256 deadBefore = token.balanceOf(dead);
        uint256 reserveBefore = token.balanceOf(reserve);
        (uint256 burned, uint256 reserved) = referrals.settleEpochRemainder(5);
        assertEq(burned + reserved, maxBudget - allocatedMax);
        assertEq(token.balanceOf(dead) - deadBefore, burned);
        assertEq(token.balanceOf(reserve) - reserveBefore, reserved);
        assertTrue(referrals.epochRemainderSettled(5));

        vm.expectRevert(IAntseedReferrals.AlreadySettled.selector);
        referrals.settleEpochRemainder(5);

        // Late claims after the remainder went out still fit.
        _warpEpoch(9);
        vm.prank(op);
        uint256 refereeAmount = referrals.claimRefereeRewards(buyer, 5);
        vm.prank(referrer);
        (uint256 referrerAmount,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertGt(refereeAmount, 0);
        assertEq(refereeAmount, referrerAmount);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 5), maxBudget);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 5), maxBudget - allocatedMax + 2 * refereeAmount);
    }

    function test_settleEpochRemainder_emptyEpochReleasesWholeBudget() public {
        _warpEpoch(7);
        (uint256 burned, uint256 reserved) = referrals.settleEpochRemainder(6);
        assertEq(burned + reserved, MAX_BUDGET);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 6), MAX_BUDGET);
    }

    function test_pauseNeverForfeitsRewards() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(6, buyer, 6e6);
        _warpEpoch(8);
        uint256 half = referrals.pendingRefereeReward(buyer, 5);

        referrals.pause();
        vm.prank(op);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        referrals.claimRefereeRewards(buyer, 5);
        vm.prank(referrer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        referrals.claimReferrerRewards(5, _one(buyer));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        referrals.settleEpochRemainder(5);

        _warpEpoch(60);
        referrals.unpause();
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        vm.prank(referrer);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);
    }

    // ─── Config scheduling ───────────────────────────────────────────

    function test_setConfig_appliesFromNextEpochAndNeverRewritesThePast() public {
        IAntseedReferrals.ReferralConfig memory a = _defaultConfig();
        a.windowEpochs = 1;
        a.activationMinWeeks = 1;
        referrals.setConfig(a);

        // A second change in the same epoch replaces the scheduled one.
        IAntseedReferrals.ReferralConfig memory b = _defaultConfig();
        b.windowEpochs = 2;
        b.activationMinWeeks = 1;
        referrals.setConfig(b);
        assertEq(referrals.configAt(5).windowEpochs, 12);
        assertEq(referrals.configAt(6).windowEpochs, 2);

        _warpEpoch(6);
        IAntseedReferrals.ReferralConfig memory c = _defaultConfig();
        c.windowEpochs = 3;
        c.activationMinWeeks = 1;
        referrals.setConfig(c);
        assertEq(referrals.configAt(5).windowEpochs, 12);
        assertEq(referrals.configAt(6).windowEpochs, 2);
        assertEq(referrals.configAt(7).windowEpochs, 3);
        assertEq(referrals.configAt(500).windowEpochs, 3);
    }

    function test_setConfig_neverChangesABoundBuyersRules() public {
        buyer = _activeBuyer(0xB1, referrer); // bound at 5 under the default 12-epoch window
        IAntseedReferrals.ReferralConfig memory cfg = _defaultConfig();
        cfg.windowEpochs = 1;
        cfg.activationMinWeeks = 1;
        cfg.lifetimeSpendCap = 1e6;
        cfg.activationMinSpend = 1e6;
        referrals.setConfig(cfg);
        _warpEpoch(6);
        referrals.setConfig(cfg);

        accounting.addUsage(5, buyer, 6e6);
        accounting.addUsage(9, buyer, 6e6);
        _warpEpoch(11);
        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 9), 6e6);
    }

    function test_setConfig_validates() public {
        IAntseedReferrals.ReferralConfig memory cfg;

        cfg = _defaultConfig();
        cfg.windowEpochs = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.windowEpochs = 27;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.activationMinWeeks = 13;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.maxReferrerShareBps = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.maxReferrerShareBps = 10_001;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.claimDelayEpochs = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.claimDelayEpochs = 9;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.lifetimeSpendCap = 0;
        cfg.activationMinSpend = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.activationMinSpend = 501e6;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.volumeTarget = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        cfg.maxAntsPerPoint = 0;
        vm.expectRevert(IAntseedReferrals.InvalidValue.selector);
        referrals.setConfig(cfg);

        cfg = _defaultConfig();
        vm.prank(referrer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, referrer));
        referrals.setConfig(cfg);
    }

    // ─── Controller replacement ──────────────────────────────────────

    /// @notice A successor under the same id has no claim records of the old controller. It can
    ///         pay an epoch nobody paid from, but nothing from one the old controller did.
    function test_replacementUnderTheSameIdCannotPayAPaidEpochAgain() public {
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        vm.prank(referrer);
        referrals.claimReferrerRewards(5, _one(buyer));
        AntseedReferrals successor =
            new AntseedReferrals(address(accounting), address(registry), address(pools), address(referrals));
        gate.setMinterController(REFERRALS_ID, address(successor));

        _assertPaysNothingFrom(successor, 5);
        vm.prank(op);
        assertEq(successor.claimRefereeRewards(buyer, 6), half); // as much usage as epoch 5

        // With the id back, the old controller finishes its epoch and only that one.
        gate.setMinterController(REFERRALS_ID, address(referrals));
        _assertPaysNothingFrom(referrals, 6);
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        referrals.settleEpochRemainder(5);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 5), MAX_BUDGET);
    }

    /// @dev Every entrypoint refuses `epoch`, the quotes say so, and no claim is used up.
    function _assertPaysNothingFrom(AntseedReferrals controller, uint256 epoch) internal {
        (uint256 claimable, uint256 toReserve) = controller.pendingReferrerReward(referrer, buyer, epoch);
        assertEq(claimable + toReserve + controller.pendingRefereeReward(buyer, epoch), 0);
        vm.startPrank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        controller.claimReferrerRewards(epoch, _one(buyer));
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        controller.stakeReferrerRewards(epoch, _one(buyer), stakeAgentId, 4);
        vm.stopPrank();
        vm.startPrank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        controller.claimRefereeRewards(buyer, epoch);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        controller.stakeRefereeRewards(buyer, epoch, stakeAgentId, 4);
        vm.stopPrank();
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        controller.settleEpochRemainder(epoch);
        assertFalse(controller.refereeClaimed(buyer, epoch));
    }

    /// @notice The documented cutover: a new id for the successor, the old one removed.
    ///         The old controller still pays its past epochs, and the successor none of them.
    function test_replacementUnderANewIdKeepsPastEpochsWithTheOldController() public {
        _payableBuyer();
        uint256 half = _expectedHalf(5, 6e6);
        vm.prank(referrer);
        referrals.claimReferrerRewards(5, _one(buyer));

        AntseedReferrals successor =
            new AntseedReferrals(address(accounting), address(registry), address(pools), address(referrals));
        gate.removeMinter(REFERRALS_ID);
        gate.setMinter(keccak256("antseed.emissions.referrals.v2"), address(successor), REFERRALS_SHARE, true);
        _warpEpoch(10);

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        successor.claimReferrerRewards(5, _one(buyer));
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        assertEq(gate.controllerEpochBudget(address(referrals), 9), 0);
        assertEq(gate.controllerEpochBudget(address(successor), 9), MAX_BUDGET);
    }

    /// @notice Reviewant P2 regression: replacing the controller under a new minter ID
    ///         preserves non-default bind-epoch config checkpoints for buyers whose
    ///         earning window spans both controllers.
    function test_replacementPreservesNonDefaultBindEpochCheckpointsAcrossCutover() public {
        // Epoch 5: schedule a 5-point activation minimum from epoch 6.
        IAntseedReferrals.ReferralConfig memory lowered = _defaultConfig();
        lowered.activationMinSpend = 5e6;
        referrals.setConfig(lowered);

        // Epoch 6: buyer binds under the 5-point minimum and earns 3 points.
        _warpEpoch(6);
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(6, buyer, 3e6);

        // Still in epoch 6: deploy v2 inheriting v1's checkpoints before cutoverEpoch (7),
        // and schedule minter cutover from v1 to v2 starting at epoch 7.
        AntseedReferrals v2 =
            new AntseedReferrals(address(accounting), address(registry), address(pools), address(referrals));
        assertEq(address(v2.predecessor()), address(referrals));
        assertEq(v2.cutoverEpoch(), 7);
        assertEq(v2.configAt(5).activationMinSpend, 10e6);
        assertEq(v2.configAt(6).activationMinSpend, 5e6);
        assertEq(v2.configAt(7).activationMinSpend, 5e6);

        gate.removeMinter(REFERRALS_ID);
        gate.setMinter(keccak256("antseed.emissions.referrals.v2"), address(v2), REFERRALS_SHARE, true);

        // Later changes on v1 (which only affect >= 7) cannot mutate v2's historical or future config.
        IAntseedReferrals.ReferralConfig memory raised = _defaultConfig();
        raised.activationMinSpend = 50e6;
        referrals.setConfig(raised);
        assertEq(v2.configAt(6).activationMinSpend, 5e6);
        assertEq(v2.configAt(7).activationMinSpend, 5e6);

        // v2 can also update its own cutoverEpoch checkpoint in the deploy epoch without affecting < 7.
        IAntseedReferrals.ReferralConfig memory v2New = _defaultConfig();
        v2New.activationMinSpend = 20e6;
        v2.setConfig(v2New);
        assertEq(v2.configAt(6).activationMinSpend, 5e6);
        assertEq(v2.configAt(7).activationMinSpend, 20e6);

        // Epoch 7 (under v2): buyer earns 3 more points -> 6 total across 2 weeks (>= 5, < 10 default).
        _warpEpoch(7);
        accounting.addUsage(7, buyer, 3e6);

        // A third chained replacement v3 deployed at epoch 7 preserves epochs 5, 6, and 7.
        AntseedReferrals v3 = new AntseedReferrals(address(accounting), address(registry), address(pools), address(v2));
        assertEq(v3.configAt(5).activationMinSpend, 10e6);
        assertEq(v3.configAt(6).activationMinSpend, 5e6);
        assertEq(v3.configAt(7).activationMinSpend, 20e6);
        assertEq(v3.configAt(8).activationMinSpend, 20e6);

        _warpEpoch(9);
        assertEq(referrals.qualifyingPoints(buyer, 6), 3e6);
        assertEq(v2.qualifyingPoints(buyer, 7), 3e6);

        uint256 half6 = _expectedHalf(6, 3e6);
        uint256 half7 = _expectedHalf(7, 3e6);
        assertGt(half6, 0);
        assertGt(half7, 0);

        // v1 pays epoch 6, v2 pays epoch 7 (both halves).
        vm.prank(referrer);
        (uint256 r6,) = referrals.claimReferrerRewards(6, _one(buyer));
        assertEq(r6, half6);
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 6), half6);

        vm.prank(referrer);
        (uint256 r7,) = v2.claimReferrerRewards(7, _one(buyer));
        assertEq(r7, half7);
        vm.prank(op);
        assertEq(v2.claimRefereeRewards(buyer, 7), half7);
    }
}

/// @dev Drives random binds, usage, operator changes, config changes, drift
///      of the live inputs (operators, sales by referrers), claims, stakes,
///      disqualifications and remainder settlements across epochs. Ghost
///      state records what was paid, so the invariants can check it, and
///      coverage counters show which mechanisms a run reached.
///      A claim the views quote as payable must succeed for that amount.
contract ReferralsHandler is TypedDataSigner {
    bytes32 constant TERMS = keccak256("referral-terms-v1");
    bytes32 constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");
    uint256 constant GATE_GENESIS = 1_775_728_461;
    uint256 constant FIRST_EPOCH = 5;
    uint256 constant LAST_EPOCH = 30;
    uint256 constant BUYER_COUNT = 16;

    AntseedEmissionsGate gate;
    AntseedReferralRegistry registry;
    AntseedReferrals referrals;
    MockReferralDeposits deposits;
    MockReferralAccounting accounting;
    address owner;
    uint256 stakeAgentId;

    address[3] public referrers = [address(0xAEF1), address(0xAEF2), address(0xAEF3)];
    address[2] public referrerOps = [address(0xAEF301), address(0xAEF302)];
    uint256[] buyerPks;
    /// @dev Bound buyers, and the epochs each one (and any bound buyer) used,
    ///      so random calls land on states that can pay.
    address[] boundBuyers;
    mapping(address buyer => uint256[]) usageEpochs;
    mapping(address buyer => mapping(uint256 epoch => bool)) usedIn;
    uint256[] activeEpochs;
    mapping(uint256 epoch => bool) epochActive;

    // ─── Ghost state ─────────────────────────────────────────────────
    /// @notice Set when a payable claim or remainder reverted, or paid another amount than quoted.
    bool public payoutBroken;
    /// @notice Everything minted per epoch through referral claims (not the remainder).
    mapping(uint256 => uint256) public claimedByEpoch;
    /// @notice The referrer half paid to (or staked for) each referrer per epoch, reserve excluded.
    mapping(uint256 => mapping(address => uint256)) public referrerPaidByEpoch;
    /// @notice The referrer half paid to (or staked for) each recipient per epoch, reserve excluded.
    mapping(uint256 => mapping(address => uint256)) public recipientPaidByEpoch;
    /// @notice Qualifying points paid per buyer, on each side.
    mapping(address => uint256) public referrerPointsPaid;
    mapping(address => uint256) public refereePointsPaid;

    // ─── Coverage counters ───────────────────────────────────────────
    /// @notice Claims and stakes that minted something.
    uint256 public paidClaims;
    /// @notice Referrer claims or stakes that routed part of a half to the reserve.
    uint256 public reserveRouted;
    /// @notice Referrer epochs that reached the referrer cap exactly.
    uint256 public referrerCapHits;
    /// @notice Ended epochs whose rate cap bound (allocatedMax < effectiveBudget).
    uint256 public rateCapEpochs;
    mapping(uint256 => bool) rateCapSeen;

    constructor(
        AntseedEmissionsGate gate_,
        AntseedReferralRegistry registry_,
        AntseedReferrals referrals_,
        MockReferralDeposits deposits_,
        MockReferralAccounting accounting_,
        address owner_,
        uint256 stakeAgentId_
    ) {
        gate = gate_;
        registry = registry_;
        referrals = referrals_;
        deposits = deposits_;
        accounting = accounting_;
        owner = owner_;
        stakeAgentId = stakeAgentId_;
        for (uint256 i; i < BUYER_COUNT; ++i) {
            buyerPks.push(0xC000 + i);
        }
        // Make referrers[2] an everyday buyer wallet operated by referrerOps[0].
        deposits.setOperator(referrers[2], referrerOps[0]);
    }

    function buyerCount() external pure returns (uint256) {
        return BUYER_COUNT;
    }

    function buyerAt(uint256 index) external view returns (address) {
        return vm.addr(buyerPks[index]);
    }

    function _epoch() internal view returns (uint256) {
        return gate.currentEpoch();
    }

    function _buyer(uint256 seed) internal view returns (address) {
        return vm.addr(buyerPks[seed % buyerPks.length]);
    }

    /// @dev A bound buyer when there is one.
    function _boundBuyer(uint256 seed) internal view returns (address) {
        if (boundBuyers.length == 0) return _buyer(seed);
        return boundBuyers[seed % boundBuyers.length];
    }

    /// @dev An epoch the buyer used, or any past epoch.
    function _buyerEpoch(address buyer, uint256 seed) internal view returns (uint256) {
        uint256[] storage used = usageEpochs[buyer];
        if (used.length == 0) return _claimEpoch(seed);
        return used[seed % used.length];
    }

    /// @dev An epoch some bound buyer used, or any past epoch.
    function _activeEpoch(uint256 seed) internal view returns (uint256) {
        if (activeEpochs.length == 0) return _claimEpoch(seed);
        return activeEpochs[seed % activeEpochs.length];
    }

    function _noteEpoch(uint256 epoch, address referrer) internal {
        (, uint256 effectiveBudget, uint256 allocatedMax, uint256 maxReferrerCap) = referrals.epochBudgets(epoch);
        if (!rateCapSeen[epoch] && allocatedMax < effectiveBudget) {
            rateCapSeen[epoch] = true;
            ++rateCapEpochs;
        }
        if (referrer != address(0) && maxReferrerCap != 0) {
            if (referrals.referrerEpochClaimed(epoch, referrer) == maxReferrerCap) ++referrerCapHits;
        }
    }

    // ─── Binding, usage and operators ────────────────────────────────

    function bind(uint256 buyerSeed, uint256 referrerSeed) external {
        uint256 pk = buyerPks[buyerSeed % buyerPks.length];
        address buyer = vm.addr(pk);
        address referrer = referrers[referrerSeed % 3];
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash =
            keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, registry.buyerNonces(buyer), deadline, TERMS));
        bytes memory sig = _sign(pk, registry.domainSeparator(), structHash);
        try registry.bind(buyer, referrer, deadline, TERMS, sig) {
            boundBuyers.push(buyer);
            // Half the buyers name an operator right away.
            if ((referrerSeed >> 8) & 1 == 0) {
                deposits.setOperator(buyer, address(uint160(uint256(keccak256(abi.encode("op", buyer))))));
            }
        } catch { }
    }

    function setOperator(uint256 buyerSeed, uint256 choice) external {
        address buyer = _boundBuyer(buyerSeed);
        // Operators arrive after the bind, as for card and exchange buyers.
        if (registry.referrerOf(buyer) == address(0)) return;
        // Mostly a fresh operator, sometimes a referrer (self-referral), the buyer itself,
        // another buyer's wallet, or referrers[2]'s operator (shared operator).
        address operator = address(uint160(uint256(keccak256(abi.encode("op", buyer)))));
        if (choice % 6 == 0) {
            operator = referrers[choice % 3];
        } else if (choice % 6 == 2) {
            operator = buyer;
        } else if (choice % 6 == 3 && registry.isBuyerWallet(_boundBuyer(buyerSeed + 1))) {
            operator = _boundBuyer(buyerSeed + 1);
        } else if (choice % 6 == 4) {
            operator = referrerOps[choice % 2];
        }
        deposits.setOperator(buyer, operator);
    }

    /// @dev Rotate the app-wallet referrer's operator (including clearing to 0 or sharing a direct referrer).
    function rotateReferrerOperator(uint256 choice) external {
        uint256 kind = choice % 4;
        if (kind == 0) deposits.transferOperator(referrers[2], referrerOps[0]);
        else if (kind == 1) deposits.transferOperator(referrers[2], referrerOps[1]);
        else if (kind == 2) deposits.transferOperator(referrers[2], referrers[0]);
        else deposits.transferOperator(referrers[2], address(0));
    }

    function usage(uint256 buyerSeed, uint256 points) external {
        points = bound(points, 1, 2_000_000e6);
        address buyer = _boundBuyer(buyerSeed);
        uint256 epoch = _epoch();
        accounting.addUsage(epoch, buyer, points);
        deposits.setFirstChannelAt(buyer, block.timestamp);
        if (registry.referrerOf(buyer) != address(0) && !usedIn[buyer][epoch]) {
            usedIn[buyer][epoch] = true;
            usageEpochs[buyer].push(epoch);
            if (!epochActive[epoch]) {
                epochActive[epoch] = true;
                activeEpochs.push(epoch);
            }
        }
    }

    function otherUsage(uint256 points) external {
        accounting.addOtherUsage(_epoch(), bound(points, 1, 5_000_000e6));
    }

    function advance(uint256 epochs) external {
        uint256 next = _epoch() + 1 + epochs % 3;
        if (next > LAST_EPOCH) next = LAST_EPOCH;
        vm.warp(GATE_GENESIS + 7 days * next + 1);
    }

    // ─── Config and live-input drift ─────────────────────────────────

    /// @dev Default rules, a whale config (no lifetime cap, a tiny volume
    ///      target and a small referrer share, so the referrer cap binds) or
    ///      a rate-bound config (a tiny maxAntsPerPoint, so rateCapTotal binds).
    function configFor(uint256 preset, uint256 seed) public view returns (IAntseedReferrals.ReferralConfig memory cfg) {
        cfg = referrals.configAt(0); // the constructor defaults
        uint256 kind = preset % 3;
        if (kind == 1) {
            cfg.activationMinWeeks = uint16(seed % 2);
            cfg.activationMinSpend = 0;
            cfg.lifetimeSpendCap = type(uint128).max;
            cfg.volumeTarget = 1e6 + seed % 1e12;
            cfg.maxAntsPerPoint = 1e24;
            cfg.maxReferrerShareBps = uint16(1 + seed % 1_000);
            cfg.claimDelayEpochs = uint8(1 + seed % 2);
        } else if (kind == 2) {
            cfg.windowEpochs = uint16(2 + seed % 11);
            cfg.lifetimeSpendCap = uint128(10e6 + seed % 5_000_000e6);
            cfg.volumeTarget = 1e6;
            cfg.maxAntsPerPoint = 1 + seed % 1e12;
        }
    }

    function setConfig(uint256 preset, uint256 seed) external {
        IAntseedReferrals.ReferralConfig memory cfg = configFor(preset, seed);
        vm.prank(owner);
        referrals.setConfig(cfg);
    }

    /// @dev A referrer or one of the app-wallet referrer's operators sold this epoch. Past epochs never change.
    function setSellerAgent(uint256 referrerSeed, uint256 agentSeed) external {
        uint256 slot = referrerSeed % 5;
        address seller = slot < 3 ? referrers[slot] : referrerOps[slot - 3];
        uint256 epoch = _epoch();
        if (accounting.sellerAgentIdByEpoch(epoch, seller) != 0) return;
        accounting.setSellerAgent(epoch, seller, 1 + agentSeed % 3);
    }

    // ─── Claims ──────────────────────────────────────────────────────

    function _claimEpoch(uint256 seed) internal view returns (uint256) {
        uint256 current = _epoch();
        if (current <= FIRST_EPOCH) return FIRST_EPOCH;
        return FIRST_EPOCH + seed % (current - FIRST_EPOCH);
    }

    function _snapshot(address[] memory batch, uint256 epoch)
        internal
        view
        returns (bool[] memory wasClaimed, uint256[] memory points)
    {
        wasClaimed = new bool[](batch.length);
        points = new uint256[](batch.length);
        for (uint256 i; i < batch.length; ++i) {
            wasClaimed[i] = referrals.referrerClaimed(batch[i], epoch);
            points[i] = referrals.qualifyingPoints(batch[i], epoch);
        }
    }

    function _recordReferrer(
        address referrer,
        address recipient,
        uint256 epoch,
        address[] memory batch,
        bool[] memory wasClaimed,
        uint256[] memory points,
        uint256 paid,
        uint256 reserved
    ) internal {
        for (uint256 i; i < batch.length; ++i) {
            if (!wasClaimed[i] && referrals.referrerClaimed(batch[i], epoch)) {
                referrerPointsPaid[batch[i]] += points[i];
            }
        }
        claimedByEpoch[epoch] += paid + reserved;
        referrerPaidByEpoch[epoch][referrer] += paid;
        recipientPaidByEpoch[epoch][recipient] += paid;
        if (paid + reserved != 0) ++paidClaims;
        if (reserved != 0) ++reserveRouted;
        _noteEpoch(epoch, referrer);
    }

    function _claimable(uint256 epoch) internal view returns (bool) {
        return _epoch() >= epoch + 1 + referrals.configAt(epoch).claimDelayEpochs;
    }

    function claimReferrer(uint256 referrerSeed, uint256 epochSeed, uint256 buyerMask) external {
        _collectReferrer(referrerSeed, epochSeed, buyerMask, false);
    }

    function stakeReferrer(uint256 referrerSeed, uint256 epochSeed, uint256 buyerMask) external {
        _collectReferrer(referrerSeed, epochSeed, buyerMask, true);
    }

    function _collectReferrer(uint256 referrerSeed, uint256 epochSeed, uint256 buyerMask, bool stake) internal {
        address referrer = referrers[referrerSeed % 3];
        address recipient = referrals.referrerRecipientOf(referrer);
        if (recipient == address(0)) return;
        uint256 epoch = _activeEpoch(epochSeed);
        address[] memory batch = _batchFor(referrer, buyerMask);
        if (batch.length == 0 || !_claimable(epoch)) return;
        (bool[] memory wasClaimed, uint256[] memory points) = _snapshot(batch, epoch);
        uint256 expectedReserve; // every payable half, minus what still fits under both caps
        for (uint256 i; i < batch.length; ++i) {
            (uint256 claimable, uint256 toReserve) = referrals.pendingReferrerReward(recipient, batch[i], epoch);
            expectedReserve += claimable + toReserve;
        }
        (,,, uint256 cap) = referrals.epochBudgets(epoch);
        uint256 capRemaining = Math.min(
            Math.saturatingSub(cap, referrals.referrerEpochClaimed(epoch, referrer)),
            Math.saturatingSub(cap, referrals.recipientEpochClaimed(epoch, recipient))
        );
        uint256 expectedPaid = Math.min(expectedReserve, capRemaining);
        expectedReserve -= expectedPaid;
        uint256 paid;
        uint256 reserved;
        vm.prank(recipient);
        if (stake) {
            try referrals.stakeReferrerRewards(epoch, batch, stakeAgentId, 4) returns (
                uint256, uint256 staked, uint256 reserve
            ) {
                (paid, reserved) = (staked, reserve);
            } catch {
                if (expectedPaid == 0) expectedReserve = 0; // a stake refuses a reserve-only batch
            }
        } else {
            try referrals.claimReferrerRewards(epoch, batch) returns (uint256 claimed, uint256 reserve) {
                (paid, reserved) = (claimed, reserve);
            } catch { }
        }
        if (paid != expectedPaid || reserved != expectedReserve) payoutBroken = true;
        _recordReferrer(referrer, recipient, epoch, batch, wasClaimed, points, paid, reserved);
    }

    function claimReferee(uint256 buyerSeed, uint256 epochSeed, bool stake) external {
        address buyer = _boundBuyer(buyerSeed);
        address operator = deposits.getOperator(buyer);
        if (operator == address(0)) return;
        uint256 epoch = _buyerEpoch(buyer, epochSeed);
        if (!_claimable(epoch)) return;
        uint256 points = referrals.qualifyingPoints(buyer, epoch);
        uint256 quoted = referrals.pendingRefereeReward(buyer, epoch);
        uint256 paid;
        vm.prank(operator);
        if (stake) {
            try referrals.stakeRefereeRewards(buyer, epoch, stakeAgentId, 4) returns (uint256, uint256 staked) {
                paid = staked;
            } catch { }
        } else {
            try referrals.claimRefereeRewards(buyer, epoch) returns (uint256 claimed) {
                paid = claimed;
            } catch { }
        }
        if (paid != quoted) payoutBroken = true;
        if (paid == 0) return;
        claimedByEpoch[epoch] += paid;
        refereePointsPaid[buyer] += points;
        ++paidClaims;
        _noteEpoch(epoch, address(0));
    }

    function disqualify(uint256 buyerSeed) external {
        address buyer = _buyer(buyerSeed);
        if (registry.referrerOf(buyer) == address(0)) return;
        vm.prank(owner);
        registry.disqualify(buyer, 2);
    }

    function settle(uint256 epochSeed) external {
        uint256 epoch = _claimEpoch(epochSeed);
        if (epoch >= _epoch() || referrals.epochRemainderSettled(epoch)) return;
        (uint256 maxBudget,, uint256 allocatedMax,) = referrals.epochBudgets(epoch);
        if (maxBudget == allocatedMax) return;
        try referrals.settleEpochRemainder(epoch) {
            _noteEpoch(epoch, address(0));
        } catch {
            payoutBroken = true;
        }
    }

    function _batchFor(address referrer, uint256 mask) internal view returns (address[] memory batch) {
        address[] memory picked = new address[](buyerPks.length);
        uint256 count;
        for (uint256 i; i < buyerPks.length; ++i) {
            if ((mask >> i) & 1 == 0) continue;
            address buyer = vm.addr(buyerPks[i]);
            if (registry.referrerOf(buyer) != referrer) continue;
            picked[count++] = buyer;
        }
        if (count == 0 && mask & 1 == 1) {
            // Fall back to every buyer of this referrer.
            for (uint256 i; i < buyerPks.length; ++i) {
                address buyer = vm.addr(buyerPks[i]);
                if (registry.referrerOf(buyer) == referrer) picked[count++] = buyer;
            }
        }
        batch = new address[](count);
        for (uint256 i; i < count; ++i) {
            batch[i] = picked[i];
        }
    }
}

abstract contract ReferralsHandlerFixture is ReferralsFixture {
    ReferralsHandler handler;

    function _deployHandler() internal {
        _deployStack();
        handler = new ReferralsHandler(gate, registry, referrals, deposits, accounting, address(this), stakeAgentId);
    }

    function _assertAll() internal view {
        _checkMintsNeverExceedEpochBudget();
        _checkClaimsStayWithinAllocatedBudget();
        _checkLifetimeSpendCapPerBuyer();
        _checkReferrerHalfWithinCap();
        _checkNoAntsOnControllerOrBuyerHotWallets();
    }

    /// @notice Every payable claim and remainder went through for the quoted amount, and
    ///         no epoch ever mints past this controller's share.
    function _checkMintsNeverExceedEpochBudget() internal view {
        assertFalse(handler.payoutBroken());
        for (uint256 e = 5; e <= 30; ++e) {
            assertLe(gate.minterEpochMinted(REFERRALS_ID, e), gate.controllerEpochBudget(address(referrals), e));
        }
    }

    /// @notice Claims of an ended epoch stay within its allocated budget.
    function _checkClaimsStayWithinAllocatedBudget() internal view {
        for (uint256 e = 5; e <= 30; ++e) {
            if (e >= gate.currentEpoch()) {
                assertEq(handler.claimedByEpoch(e), 0);
                continue;
            }
            (,, uint256 allocatedMax,) = referrals.epochBudgets(e);
            assertLe(handler.claimedByEpoch(e), allocatedMax);
        }
    }

    /// @notice Over all epochs, each side is paid for at most the bind
    ///         epoch's lifetime spend cap of qualifying points per buyer.
    function _checkLifetimeSpendCapPerBuyer() internal view {
        for (uint256 i; i < handler.buyerCount(); ++i) {
            address buyer = handler.buyerAt(i);
            IAntseedReferralRegistry.Binding memory binding = registry.getBinding(buyer);
            if (binding.referrer == address(0)) {
                assertEq(handler.referrerPointsPaid(buyer), 0);
                assertEq(handler.refereePointsPaid(buyer), 0);
                continue;
            }
            uint256 cap = referrals.configAt(binding.boundAtEpoch).lifetimeSpendCap;
            assertLe(handler.referrerPointsPaid(buyer), cap);
            assertLe(handler.refereePointsPaid(buyer), cap);
        }
    }

    /// @notice What each referrer and payout recipient is paid or staked per epoch
    ///         matches the controller's records and never passes that epoch's cap.
    function _checkReferrerHalfWithinCap() internal view {
        for (uint256 e = 5; e <= 30; ++e) {
            (,,, uint256 maxReferrerCap) = referrals.epochBudgets(e);
            for (uint256 r; r < 3; ++r) {
                address referrer = handler.referrers(r);
                uint256 recordedRef = referrals.referrerEpochClaimed(e, referrer);
                assertEq(recordedRef, handler.referrerPaidByEpoch(e, referrer));
                uint256 recordedRec = referrals.recipientEpochClaimed(e, referrer);
                assertEq(recordedRec, handler.recipientPaidByEpoch(e, referrer));
                if (e >= gate.currentEpoch()) {
                    assertEq(recordedRef, 0);
                    assertEq(recordedRec, 0);
                    continue;
                }
                assertLe(recordedRef, maxReferrerCap);
                assertLe(recordedRec, maxReferrerCap);
            }
            for (uint256 o; o < 2; ++o) {
                address rec = handler.referrerOps(o);
                uint256 recordedRec = referrals.recipientEpochClaimed(e, rec);
                assertEq(recordedRec, handler.recipientPaidByEpoch(e, rec));
                if (e >= gate.currentEpoch()) {
                    assertEq(recordedRec, 0);
                    continue;
                }
                assertLe(recordedRec, maxReferrerCap);
            }
        }
    }

    /// @notice The controller never keeps ANTS, and no buyer hot wallet (including
    ///         app-wallet referrers) ever receives any.
    function _checkNoAntsOnControllerOrBuyerHotWallets() internal view {
        assertEq(token.balanceOf(address(referrals)), 0);
        for (uint256 i; i < handler.buyerCount(); ++i) {
            assertEq(token.balanceOf(handler.buyerAt(i)), 0);
            assertEq(pools.stakerPositionCount(handler.buyerAt(i)), 0);
        }
        assertEq(token.balanceOf(handler.referrers(2)), 0);
        assertEq(pools.stakerPositionCount(handler.referrers(2)), 0);
    }
}

/// @notice The handler's paths reach every mechanism from a fresh stack, and
///         every invariant holds there.
contract AntseedReferralsHandlerTest is ReferralsHandlerFixture {
    function setUp() public {
        _deployHandler();
    }

    /// @notice The handler's default paths pay, so the invariants are not vacuous.
    function test_handlerReachesPayingClaims() public {
        for (uint256 i; i < 10; ++i) {
            handler.bind(i, i);
            handler.setOperator(i, 1);
            handler.usage(i, 50e6);
        }
        handler.otherUsage(1_000e6);
        handler.advance(0);
        for (uint256 i; i < 10; ++i) {
            handler.usage(i, 20e6);
        }
        handler.advance(1); // epoch 5 -> 7
        for (uint256 i; i < 10; ++i) {
            handler.claimReferee(i, 0, i % 2 == 0);
        }
        handler.claimReferrer(0, 0, type(uint256).max);
        handler.stakeReferrer(1, 0, type(uint256).max);
        handler.claimReferrer(2, 0, type(uint256).max); // the app wallet, paid to its operator
        assertGt(handler.recipientPaidByEpoch(5, handler.referrerOps(0)), 0, "routed claim reached");
        handler.settle(0);
        assertGt(handler.paidClaims(), 10);
        assertTrue(referrals.epochRemainderSettled(5));
        (,, uint256 allocatedMax,) = referrals.epochBudgets(5);
        assertGt(handler.claimedByEpoch(5), 0);
        assertLe(handler.claimedByEpoch(5), allocatedMax);
        _assertAll();
    }

    /// @notice The handler's config and drift paths reach the referrer cap's
    ///         reserve routing, a binding rate cap, config changes and every
    ///         live-input mutation, while every invariant holds.
    function test_handlerReachesCapReserveRateCapConfigAndDrift() public {
        // Epoch 5: schedule the whale config for epoch 6.
        handler.setConfig(1, 300); // share 301 bps, delay 1, min weeks 0
        assertEq(referrals.configAt(6).lifetimeSpendCap, type(uint128).max);
        handler.advance(0); // epoch 6
        // Epoch 6: whale buyers, and the rate-bound config for epoch 7.
        for (uint256 i; i < 4; ++i) {
            handler.bind(i, 0);
            handler.setOperator(i, 1);
            handler.usage(i, 2_000_000e6);
        }
        handler.setSellerAgent(1, 1); // another referrer sold this epoch
        handler.setConfig(2, 7); // maxAntsPerPoint = 8
        handler.advance(0); // epoch 7
        for (uint256 i; i < 4; ++i) {
            handler.usage(i, 1_000e6);
        }
        handler.advance(1); // epoch 9

        handler.claimReferrer(0, 0, type(uint256).max); // epoch 6, the first active epoch
        assertGt(handler.reserveRouted(), 0, "reserve routing reached");
        assertGt(handler.referrerCapHits(), 0, "referrer cap reached");
        (,,, uint256 cap6) = referrals.epochBudgets(6);
        assertEq(referrals.referrerEpochClaimed(6, handler.referrers(0)), cap6);

        handler.claimReferee(0, 1, false); // epoch 7 (its second used epoch), rate-bound config
        handler.settle(2);
        assertGt(handler.rateCapEpochs(), 0, "rate cap bound");
        _assertAll();
    }
}

/// @notice Random handler runs from a seeded stack: buyers bound under the
///         default rules at epoch 5 and under a whale config at epoch 6,
///         with operators, usage and a referrer that sold,
///         so random runs reach paying claims, the referrer cap and its
///         reserve routing, the rate cap, config changes and input drift.
///         After every run a buyer the handler never touches collects both halves of
///         epoch 6: whatever ran before, that claim has to succeed in full.
contract AntseedReferralsInvariantTest is ReferralsHandlerFixture {
    address lateBuyer;
    address lateReferrer = address(0x1A7E);

    function setUp() public {
        _deployHandler();
        for (uint256 i; i < 3; ++i) {
            handler.bind(i, i); // default rules, operator set
            handler.usage(i, 30e6);
        }
        handler.otherUsage(200e6);
        handler.setConfig(1, 99); // whale rules from epoch 6: 100 bps share, no lifetime cap
        handler.advance(0); // epoch 6
        for (uint256 i = 3; i < 6; ++i) {
            handler.bind(i, i); // whale rules, operator set
            handler.usage(i, 1_500_000e6);
        }
        handler.setSellerAgent(1, 1);
        lateBuyer = _activeBuyer(0x1A7E, lateReferrer); // whale rules
        accounting.addUsage(6, lateBuyer, 1_000e6);
        targetContract(address(handler));
    }

    function afterInvariant() public {
        _warpEpoch(40);
        uint256 half = _expectedHalf(6, 1_000e6);
        assertGt(half, 0);
        vm.prank(_operatorFor(lateBuyer));
        assertEq(referrals.claimRefereeRewards(lateBuyer, 6), half);
        vm.prank(lateReferrer);
        (uint256 claimed, uint256 toReserve) = referrals.claimReferrerRewards(6, _one(lateBuyer));
        assertEq(claimed + toReserve, half);
        assertGt(claimed, 0);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 6), MAX_BUDGET);
    }

    function invariant_mintsNeverExceedEpochBudget() public view {
        _checkMintsNeverExceedEpochBudget();
    }

    function invariant_claimsStayWithinAllocatedBudget() public view {
        _checkClaimsStayWithinAllocatedBudget();
    }

    function invariant_lifetimeSpendCapPerBuyer() public view {
        _checkLifetimeSpendCapPerBuyer();
    }

    function invariant_referrerHalfWithinCap() public view {
        _checkReferrerHalfWithinCap();
    }

    function invariant_noAntsOnControllerOrBuyerHotWallets() public view {
        _checkNoAntsOnControllerOrBuyerHotWallets();
    }
}
