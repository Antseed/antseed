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
import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { IAntseedReferrals } from "../interfaces/IAntseedReferrals.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockReferralAccounting, MockReferralAgentLookup, MockReferralDeposits } from "./mocks/MockReferralDeps.sol";
import { TypedDataSigner } from "./mocks/TypedDataSigner.sol";

/// @dev Calls the payout library directly to check its own guards.
contract RewardPayoutHarness {
    function stake(
        address gate,
        address pools,
        address staker,
        uint256 stakeAgentId,
        uint256 claimableAmount,
        uint256 reserveAmount
    ) external returns (uint256) {
        return AntseedRewardPayout.stake(
            IAntseedEmissionsGate(gate),
            IAntseedSellerPools(pools),
            staker,
            stakeAgentId,
            4,
            5,
            claimableAmount,
            reserveAmount
        );
    }
}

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
    MockReferralAgentLookup lookup;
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
        accounting = new MockReferralAccounting();
        lookup = new MockReferralAgentLookup();
        identity = new MockERC8004Registry();
        pools = new AntseedSellerPools(address(token), address(gate), address(identity), address(lookup));
        token.setTransferWhitelist(address(pools), true);

        registry = new AntseedReferralRegistry(address(deposits), address(gate));
        referrals = new AntseedReferrals(
            address(gate), address(accounting), address(deposits), address(registry), address(pools)
        );
        gate.setMinter(REFERRALS_ID, address(referrals), REFERRALS_SHARE, true);
        registry.setDisqualifier(address(referrals), true);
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
        registry.bindPreOperator(buyer, referrer_, deadline, TERMS, sig);
    }

    function _operatorFor(address buyer) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("operator", buyer)))));
    }

    /// @dev Bound, two sellers, an operator that is not the referrer.
    function _activeBuyer(uint256 buyerPk, address referrer_) internal returns (address buyer) {
        buyer = _bind(buyerPk, referrer_);
        deposits.setUniqueSellersCharged(buyer, 2);
        deposits.setOperator(buyer, _operatorFor(buyer));
    }

    function _one(address buyer) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = buyer;
    }

    function _defaultConfig() internal pure returns (IAntseedReferrals.ReferralConfig memory) {
        return IAntseedReferrals.ReferralConfig({
            windowEpochs: 12,
            activationMinWeeks: 2,
            activationMinSellers: 2,
            maxReferrerShareBps: 500,
            claimDelayEpochs: 1,
            lifetimeSpendCap: 500e6,
            activationMinSpend: 10e6,
            volumeTarget: 1_000_000e6,
            maxAntsPerPoint: 1e17
        });
    }

    /// @dev No activation hurdle and no lifetime cap: points pay as recorded.
    function _openConfig() internal pure returns (IAntseedReferrals.ReferralConfig memory cfg) {
        cfg = _defaultConfig();
        cfg.activationMinWeeks = 0;
        cfg.activationMinSellers = 0;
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

    // ─── Wiring ──────────────────────────────────────────────────────

    function test_constructor_wiringAndDefaults() public view {
        assertEq(referrals.ANTSEED_REFERRALS_MINTER_ID(), REFERRALS_ID);
        assertEq(gate.controllerEpochBudget(address(referrals), 5), MAX_BUDGET);
        IAntseedReferrals.ReferralConfig memory cfg = referrals.configAt(5);
        assertEq(cfg.windowEpochs, 12);
        assertEq(cfg.activationMinWeeks, 2);
        assertEq(cfg.activationMinSellers, 2);
        assertEq(cfg.maxReferrerShareBps, 500);
        assertEq(cfg.claimDelayEpochs, 1);
        assertEq(cfg.lifetimeSpendCap, 500e6);
        assertEq(cfg.activationMinSpend, 10e6);
        assertEq(cfg.volumeTarget, 1_000_000e6);
        assertEq(cfg.maxAntsPerPoint, 1e17);
        assertEq(address(referrals.sellerPools()), address(pools));
    }

    function test_constructor_rejectsZeroOrMismatchedCollaborators() public {
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(0), address(accounting), address(deposits), address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(0), address(deposits), address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), address(0), address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), address(deposits), address(0), address(0));

        MockReferralDeposits otherDeposits = new MockReferralDeposits();
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), address(otherDeposits), address(registry), address(0));

        // Every collaborator must be a contract; pools too when given.
        address codeless = address(0xC0DE1E55);
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(codeless, address(accounting), address(deposits), address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), codeless, address(deposits), address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), codeless, address(registry), address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), address(deposits), codeless, address(0));
        vm.expectRevert(IAntseedReferrals.InvalidAddress.selector);
        new AntseedReferrals(address(gate), address(accounting), address(deposits), address(registry), codeless);

        // Pools are optional at deploy.
        AntseedReferrals noPools =
            new AntseedReferrals(address(gate), address(accounting), address(deposits), address(registry), address(0));
        assertEq(address(noPools.sellerPools()), address(0));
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
        accounting.addUsage(6, buyer, 9, 1);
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
        accounting.addUsage(5, buyer, 9, 600e6);
        accounting.addUsage(6, buyer, 9, 100e6);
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
        accounting.addUsage(6, buyer, 9, 1_000e6);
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
            if (points != 0) accounting.addUsage(6, buyers[i], 9, points);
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
        accounting.addUsage(5, buyer, 9, 4e6);
        accounting.addUsage(6, buyer, 9, 5e6);
        _warpEpoch(10);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
    }

    function test_activation_oneActiveWeekPaysNothing() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 9, 50e6);
        _warpEpoch(12);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
    }

    function test_activation_oneSellerPaysNothing() public {
        buyer = _activeBuyer(0xB1, referrer);
        deposits.setUniqueSellersCharged(buyer, 1);
        accounting.addUsage(5, buyer, 9, 20e6);
        accounting.addUsage(6, buyer, 9, 20e6);
        _warpEpoch(8);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
        op = _operatorFor(buyer);
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 5);
    }

    function test_activation_secondWeekUnlocksBothWeeks() public {
        buyer = _activeBuyer(0xB1, referrer);
        deposits.setUniqueSellersCharged(buyer, 1);
        accounting.addUsage(5, buyer, 9, 5e6);
        _warpEpoch(6);
        accounting.addUsage(6, buyer, 10, 6e6);
        // Week 1 alone: under $10 and one active week.
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);

        _warpEpoch(7);
        // Two weeks and $11, but still one seller.
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
        deposits.setUniqueSellersCharged(buyer, 2);
        assertEq(referrals.qualifyingPoints(buyer, 5), 5e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 6e6);
    }

    function test_window_endsAfterWindowEpochs() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 9, 20e6);
        accounting.addUsage(16, buyer, 9, 20e6); // last window epoch (5 + 12 - 1)
        accounting.addUsage(17, buyer, 9, 20e6); // outside
        _warpEpoch(19);
        assertEq(referrals.qualifyingPoints(buyer, 4), 0);
        assertEq(referrals.qualifyingPoints(buyer, 16), 20e6);
        assertEq(referrals.qualifyingPoints(buyer, 17), 0);
    }

    function test_unfinalizedEpochHasNoPoints() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 9, 20e6);
        accounting.addUsage(6, buyer, 9, 20e6);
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
        accounting.addUsage(6, buyer, 9, 20e6);
        accounting.addUsage(7, buyer, 9, 20e6);
        accounting.addUsage(8, buyer, 9, 20e6);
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
            if (points != 0) accounting.addUsage(5 + i, buyer, 9, points);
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

    // ─── Referrer self-seller exclusion ──────────────────────────────

    function test_selfSellerSpendIsExcludedPerEpochAgent() public {
        // The referrer sold under agent 7 in epoch 5 and agent 8 in epoch 6.
        accounting.setSellerAgent(5, referrer, 7);
        accounting.setSellerAgent(6, referrer, 8);

        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 7, 10e6);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 8, 5e6);
        accounting.addUsage(6, buyer, 7, 2e6); // agent 7 was not the referrer's in epoch 6
        accounting.addUsage(6, buyer, 9, 5e6);
        _warpEpoch(8);

        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 7e6);
    }

    function test_allSelfSellerSpendNeverActivates() public {
        accounting.setSellerAgent(5, referrer, 7);
        accounting.setSellerAgent(6, referrer, 7);
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 7, 20e6);
        accounting.addUsage(6, buyer, 7, 20e6);
        accounting.addUsage(7, buyer, 9, 5e6); // only $5 outside the referrer's agent
        _warpEpoch(10);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 0);
    }

    function test_selfSellerExclusionIgnoresTheLiveAgentAndPools() public {
        AntseedReferrals noPools =
            new AntseedReferrals(address(gate), address(accounting), address(deposits), address(registry), address(0));
        // The referrer's agent today is 7, but it sold under 8 in epoch 5.
        lookup.setAgent(referrer, 7);
        assertEq(pools.agentIdForSeller(referrer), 7);
        buyer = _activeBuyer(0xB1, referrer);
        accounting.setSellerAgent(5, referrer, 8);
        accounting.addUsage(5, buyer, 8, 4e6);
        accounting.addUsage(5, buyer, 7, 4e6);
        accounting.addUsage(5, buyer, 9, 10e6);
        accounting.addUsage(6, buyer, 9, 10e6);
        _warpEpoch(8);
        // Only the agent frozen for the epoch counts, with or without pools.
        assertEq(noPools.qualifyingPoints(buyer, 5), 14e6);
        assertEq(referrals.qualifyingPoints(buyer, 5), 14e6);
    }

    /// @notice P1-2 regression. The buyer spends $500 at agent A in epoch 5,
    ///         then more at agent B. After epoch 5 is claimed, A is transferred
    ///         to the referrer, who registers it. A live agent lookup would
    ///         net epoch 5 to zero: epoch 6 would reopen the lifetime cap
    ///         ($1,000 paid on a $500 cap) and the operator's unclaimed epoch 5
    ///         reward would drop to zero. Finalized epochs must not move.
    function test_agentTransferToReferrerCannotRewriteFinalizedEpochs() public {
        uint256 agentA = 11;
        uint256 agentB = 12;
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, agentA, 500e6);
        accounting.addUsage(6, buyer, agentB, 500e6);
        accounting.addUsage(7, buyer, agentB, 1e6);
        _warpEpoch(9);

        assertEq(pools.agentIdForSeller(referrer), 0);
        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 0);
        uint256 half5 = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half5, 0);

        // The referrer claims epoch 5; the operator has not claimed yet.
        vm.prank(referrer);
        (uint256 referrerClaimed5,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(referrerClaimed5, half5);

        // Agent A moves to the referrer, who registers it as its seller agent.
        lookup.setAgent(referrer, agentA);
        assertEq(pools.agentIdForSeller(referrer), agentA);

        // Nothing finalized moved.
        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 0);
        assertEq(referrals.pendingRefereeReward(buyer, 5), half5);

        // The operator still gets its epoch 5 half, equal to the referrer's.
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half5);

        // Epoch 6 still pays nothing on either side: the cap holds at $500.
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        vm.prank(op);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);

        assertEq(token.balanceOf(referrer), half5);
        assertEq(token.balanceOf(op), half5);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 6), 0);
    }

    // ─── Self-referral at claim time ─────────────────────────────────

    function _selfReferralSetup() internal {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
        _warpEpoch(8);
    }

    function test_selfReferral_buyerOperatorBecomesReferrer() public {
        _selfReferralSetup();
        deposits.setOperator(buyer, referrer);
        assertEq(referrals.pendingRefereeReward(buyer, 5), 0);
        (uint256 c, uint256 r) = referrals.pendingReferrerReward(referrer, buyer, 5);
        assertEq(c + r, 0);

        vm.expectEmit(true, true, false, true, address(referrals));
        emit IAntseedReferrals.SelfReferralEnforced(buyer, referrer, true);
        vm.prank(referrer);
        assertEq(referrals.claimRefereeRewards(buyer, 5), 0);

        // The disqualification persisted: the claim did not revert.
        assertTrue(registry.isDisqualified(buyer));
        assertEq(registry.getBinding(buyer).disqualifyReason, referrals.REASON_SELF_REFERRAL());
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
            accounting.addUsage(5, batch[i], 9, 6e6);
            accounting.addUsage(6, batch[i], 9, 6e6);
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
        _selfReferralSetup();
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

    /// @notice A referrer that takes an operator becomes a buyer hot wallet. It
    ///         needs nobody else's consent for that, so it stops only its own
    ///         payouts: whoever it names, the buyer keeps its half and the binding.
    function test_referrerWithAnOperatorLosesOnlyItsOwnPayout() public {
        address oldOp = address(0x0A0A);
        buyer = vm.addr(0xB1);
        deposits.setOperator(buyer, oldOp);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, 0, deadline, TERMS));
        bytes memory sig = _sign(0xB1, registry.domainSeparator(), structHash);
        vm.prank(oldOp);
        registry.bindByOperator(buyer, referrer, deadline, TERMS, sig);
        op = _operatorFor(buyer);
        deposits.setOperator(buyer, op);
        deposits.setUniqueSellersCharged(buyer, 2);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
        _warpEpoch(8);
        uint256 half = _expectedHalf(5, 6e6);

        // The buyer's current operator, its operator at bind, the buyer, a stranger.
        address[4] memory named = [op, oldOp, buyer, address(0x57A)];
        for (uint256 i; i < named.length; ++i) {
            deposits.setOperator(referrer, named[i]);
            (uint256 claimable, uint256 toReserve) = referrals.pendingReferrerReward(referrer, buyer, 5);
            assertEq(claimable + toReserve, 0);
            vm.prank(referrer);
            vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
            referrals.claimReferrerRewards(5, _one(buyer));
            vm.prank(referrer);
            vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
            referrals.stakeReferrerRewards(5, _one(buyer), stakeAgentId, 4);

            assertFalse(referrals.enforceSelfReferral(buyer));
            assertEq(referrals.pendingRefereeReward(buyer, 5), half);
        }
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        assertFalse(registry.isDisqualified(buyer));

        // Nothing was used up: without an operator the referrer can claim again.
        deposits.setOperator(referrer, address(0));
        vm.prank(referrer);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);
    }

    function test_selfReferral_unwiredControllerStillPaysNothing() public {
        _selfReferralSetup();
        registry.setDisqualifier(address(referrals), false);
        deposits.setOperator(buyer, referrer);

        vm.expectEmit(true, true, false, true, address(referrals));
        emit IAntseedReferrals.SelfReferralEnforced(buyer, referrer, false);
        vm.prank(referrer);
        assertEq(referrals.claimRefereeRewards(buyer, 5), 0);
        assertFalse(registry.isDisqualified(buyer));
        assertEq(token.balanceOf(referrer), 0);
        assertFalse(referrals.refereeClaimed(buyer, 5));

        // The permissionless path reports the missing wiring.
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        referrals.enforceSelfReferral(buyer);
    }

    function test_enforceSelfReferral_isPermissionless() public {
        _selfReferralSetup();
        address anyone = address(0xA11);
        vm.prank(anyone);
        assertFalse(referrals.enforceSelfReferral(buyer));
        assertFalse(referrals.enforceSelfReferral(address(0xDEAD))); // unbound

        deposits.setOperator(buyer, referrer);
        vm.prank(anyone);
        assertTrue(referrals.enforceSelfReferral(buyer));
        assertTrue(registry.isDisqualified(buyer));
        // Already disqualified: nothing more to do.
        assertFalse(referrals.enforceSelfReferral(buyer));
    }

    // ─── Referrer batch rules ────────────────────────────────────────

    function test_referrerBatch_duplicatesPayOnce() public {
        buyer = _activeBuyer(0xB1, referrer);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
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
        deposits.setUniqueSellersCharged(buyer, 2);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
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

    /// @notice A buyer that is its own operator is still a hot wallet: neither
    ///         payout path pays it, and the reward waits for a real operator.
    function test_referee_buyerAsItsOwnOperatorIsNeverPaid() public {
        buyer = _activeBuyer(0xB1, referrer);
        deposits.setOperator(buyer, buyer);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
        _warpEpoch(8);

        vm.startPrank(buyer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimRefereeRewards(buyer, 5);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.stakeRefereeRewards(buyer, 5, stakeAgentId, 4);
        vm.stopPrank();
        assertFalse(referrals.refereeClaimed(buyer, 5));

        op = _operatorFor(buyer);
        deposits.setOperator(buyer, op);
        vm.prank(op);
        assertEq(referrals.claimRefereeRewards(buyer, 5), _expectedHalf(5, 6e6));
        assertEq(token.balanceOf(buyer), 0);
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
        accounting.addUsage(6, b1, 9, 600_000e6);
        accounting.addUsage(6, b2, 9, 600_000e6);
        accounting.addUsage(7, b1, 9, 1e6);
        accounting.addUsage(7, b2, 9, 1e6);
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
            accounting.addUsage(6, all[i], 9, 600_000e6);
            accounting.addUsage(7, all[i], 9, 1e6);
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
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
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

    function test_rewardPayout_refusesZeroStakeAndMissingTargets() public {
        RewardPayoutHarness harness = new RewardPayoutHarness();
        vm.expectRevert(AntseedRewardPayout.InvalidValue.selector);
        harness.stake(address(gate), address(pools), referrer, stakeAgentId, 0, 1);
        vm.expectRevert(AntseedRewardPayout.InvalidAddress.selector);
        harness.stake(address(gate), address(0), referrer, stakeAgentId, 1, 0);
        vm.expectRevert(AntseedRewardPayout.InvalidAddress.selector);
        harness.stake(address(gate), address(pools), address(0), stakeAgentId, 1, 0);
        vm.expectRevert(AntseedRewardPayout.InvalidAddress.selector);
        harness.stake(address(gate), address(pools), referrer, 0, 1, 0);
    }

    // ─── Claim delay, remainder, pause ───────────────────────────────

    function test_claimDelay_isEnforcedPerEpochConfig() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);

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
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addOtherUsage(5, 94e6);
        _warpEpoch(6);
        accounting.addUsage(6, buyer, 9, 6e6);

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
        assertTrue(referrals.isEpochFrozen(5));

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
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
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
        assertEq(referrals.configCheckpointCount(), 2);

        // A second change in the same epoch replaces the scheduled one.
        IAntseedReferrals.ReferralConfig memory b = _defaultConfig();
        b.windowEpochs = 2;
        b.activationMinWeeks = 1;
        referrals.setConfig(b);
        assertEq(referrals.configCheckpointCount(), 2);
        assertEq(referrals.configAt(5).windowEpochs, 12);
        assertEq(referrals.configAt(6).windowEpochs, 2);

        _warpEpoch(6);
        IAntseedReferrals.ReferralConfig memory c = _defaultConfig();
        c.windowEpochs = 3;
        c.activationMinWeeks = 1;
        referrals.setConfig(c);
        assertEq(referrals.configCheckpointCount(), 3);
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

        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(9, buyer, 9, 6e6);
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

    function test_epochBudgetsFreezeOnFirstClaim() public {
        buyer = _activeBuyer(0xB1, referrer);
        op = _operatorFor(buyer);
        accounting.addUsage(5, buyer, 9, 6e6);
        accounting.addUsage(6, buyer, 9, 6e6);
        _warpEpoch(8);
        assertFalse(referrals.isEpochFrozen(5));
        vm.prank(op);
        referrals.claimRefereeRewards(buyer, 5);
        assertTrue(referrals.isEpochFrozen(5));
        (, uint256 effectiveBefore,,) = referrals.epochBudgets(5);

        // Even if the ledger moved (it cannot for a finalized epoch), the frozen numbers hold.
        accounting.addOtherUsage(5, 1_000_000e6);
        (, uint256 effectiveAfter,,) = referrals.epochBudgets(5);
        assertEq(effectiveAfter, effectiveBefore);
    }
}

/// @dev Drives random binds, usage, operator changes, config changes, drift
///      of the live inputs (seller agents, unique sellers), claims, stakes,
///      disqualifications and remainder settlements across epochs. Ghost
///      state records what was paid, so the invariants can check it, and
///      coverage counters show which mechanisms a run reached.
contract ReferralsHandler is TypedDataSigner {
    bytes32 constant TERMS = keccak256("referral-terms-v1");
    bytes32 constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");
    uint256 constant GATE_GENESIS = 1_775_728_461;
    uint256 constant FIRST_EPOCH = 5;
    uint256 constant LAST_EPOCH = 30;
    uint256 constant BUYER_COUNT = 16;

    ANTSToken token;
    AntseedEmissionsGate gate;
    AntseedReferralRegistry registry;
    AntseedReferrals referrals;
    MockReferralDeposits deposits;
    MockReferralAccounting accounting;
    MockReferralAgentLookup lookup;
    address owner;
    uint256 stakeAgentId;

    address[3] public referrers = [address(0xAEF1), address(0xAEF2), address(0xAEF3)];
    uint256[] buyerPks;
    mapping(address buyer => mapping(uint256 agentId => bool)) charged;
    /// @dev Bound buyers, and the epochs each one (and any bound buyer) used,
    ///      so random calls land on states that can pay.
    address[] boundBuyers;
    mapping(address buyer => uint256[]) usageEpochs;
    mapping(address buyer => mapping(uint256 epoch => bool)) usedIn;
    uint256[] activeEpochs;
    mapping(uint256 epoch => bool) epochActive;

    // ─── Ghost state ─────────────────────────────────────────────────
    /// @notice Set when the gate refused a mint for exceeding a budget.
    bool public budgetBreached;
    /// @notice Everything minted per epoch through referral claims (not the remainder).
    mapping(uint256 => uint256) public claimedByEpoch;
    /// @notice The referrer half paid to (or staked for) each referrer per epoch, reserve excluded.
    mapping(uint256 => mapping(address => uint256)) public referrerPaidByEpoch;
    /// @notice Qualifying points paid per buyer, on each side.
    mapping(address => uint256) public referrerPointsPaid;
    mapping(address => uint256) public refereePointsPaid;

    // ─── Coverage counters ───────────────────────────────────────────
    uint256 public calls;
    /// @notice Claims and stakes that minted something.
    uint256 public paidClaims;
    /// @notice Referrer claims or stakes that routed part of a half to the reserve.
    uint256 public reserveRouted;
    /// @notice Referrer epochs that reached the referrer cap exactly.
    uint256 public referrerCapHits;
    /// @notice Frozen epochs whose rate cap bound (allocatedMax < effectiveBudget).
    uint256 public rateCapEpochs;
    mapping(uint256 => bool) rateCapSeen;
    uint256 public configChanges;
    uint256 public sellerAgentSets;
    uint256 public liveAgentSets;
    uint256 public uniqueSellerBumps;

    constructor(
        ANTSToken token_,
        AntseedEmissionsGate gate_,
        AntseedReferralRegistry registry_,
        AntseedReferrals referrals_,
        MockReferralDeposits deposits_,
        MockReferralAccounting accounting_,
        MockReferralAgentLookup lookup_,
        address owner_,
        uint256 stakeAgentId_
    ) {
        token = token_;
        gate = gate_;
        registry = registry_;
        referrals = referrals_;
        deposits = deposits_;
        accounting = accounting_;
        lookup = lookup_;
        owner = owner_;
        stakeAgentId = stakeAgentId_;
        for (uint256 i; i < BUYER_COUNT; ++i) {
            buyerPks.push(0xC000 + i);
        }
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

    function _record(bytes memory reason) internal {
        if (reason.length >= 4) {
            bytes4 selector = bytes4(reason);
            if (
                selector == AntseedEmissionsGate.BucketBudgetExceeded.selector
                    || selector == AntseedEmissionsGate.EpochEmissionExceeded.selector
            ) budgetBreached = true;
        }
    }

    function _noteEpoch(uint256 epoch, address referrer) internal {
        if (!referrals.isEpochFrozen(epoch)) return;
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
        ++calls;
        uint256 pk = buyerPks[buyerSeed % buyerPks.length];
        address buyer = vm.addr(pk);
        address referrer = referrers[referrerSeed % 3];
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash =
            keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, registry.buyerNonces(buyer), deadline, TERMS));
        bytes memory sig = _sign(pk, registry.domainSeparator(), structHash);
        try registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig) {
            boundBuyers.push(buyer);
            // Half the buyers name an operator right away.
            if ((referrerSeed >> 8) & 1 == 0) {
                deposits.setOperator(buyer, address(uint160(uint256(keccak256(abi.encode("op", buyer))))));
            }
        } catch { }
    }

    function setOperator(uint256 buyerSeed, uint256 choice) external {
        ++calls;
        address buyer = _boundBuyer(buyerSeed);
        // Operators arrive after the bind, as for card and exchange buyers.
        if (registry.referrerOf(buyer) == address(0)) return;
        // Mostly a fresh operator, sometimes a referrer (self-referral) or the buyer itself.
        address operator = address(uint160(uint256(keccak256(abi.encode("op", buyer)))));
        if (choice % 5 == 0) operator = referrers[choice % 3];
        else if (choice % 5 == 2) operator = buyer;
        deposits.setOperator(buyer, operator);
    }

    /// @dev Usage at one of three agents; the first charge at an agent counts
    ///      a new seller, as Deposits does.
    function usage(uint256 buyerSeed, uint256 agentSeed, uint256 points) external {
        ++calls;
        points = bound(points, 1, 2_000_000e6);
        address buyer = _boundBuyer(buyerSeed);
        uint256 agentId = 1 + agentSeed % 3;
        uint256 epoch = _epoch();
        accounting.addUsage(epoch, buyer, agentId, points);
        if (registry.referrerOf(buyer) != address(0) && !usedIn[buyer][epoch]) {
            usedIn[buyer][epoch] = true;
            usageEpochs[buyer].push(epoch);
            if (!epochActive[epoch]) {
                epochActive[epoch] = true;
                activeEpochs.push(epoch);
            }
        }
        if (!charged[buyer][agentId]) {
            charged[buyer][agentId] = true;
            deposits.setUniqueSellersCharged(buyer, deposits.uniqueSellersCharged(buyer) + 1);
        }
    }

    function otherUsage(uint256 points) external {
        ++calls;
        accounting.addOtherUsage(_epoch(), bound(points, 1, 5_000_000e6));
    }

    function advance(uint256 epochs) external {
        ++calls;
        uint256 next = _epoch() + 1 + epochs % 3;
        if (next > LAST_EPOCH) next = LAST_EPOCH;
        vm.warp(GATE_GENESIS + 7 days * next + 1);
    }

    // ─── Config and live-input drift ─────────────────────────────────

    /// @dev Default rules, a whale config (no lifetime cap, a tiny volume
    ///      target and a small referrer share, so the referrer cap binds) or
    ///      a rate-bound config (a tiny maxAntsPerPoint, so rateCapTotal binds).
    function configFor(uint256 preset, uint256 seed) public pure returns (IAntseedReferrals.ReferralConfig memory cfg) {
        cfg = IAntseedReferrals.ReferralConfig({
            windowEpochs: 12,
            activationMinWeeks: 2,
            activationMinSellers: 2,
            maxReferrerShareBps: 500,
            claimDelayEpochs: 1,
            lifetimeSpendCap: 500e6,
            activationMinSpend: 10e6,
            volumeTarget: 1_000_000e6,
            maxAntsPerPoint: 1e17
        });
        uint256 kind = preset % 3;
        if (kind == 1) {
            cfg.activationMinWeeks = uint16(seed % 2);
            cfg.activationMinSellers = uint16(seed % 3);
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
        ++calls;
        IAntseedReferrals.ReferralConfig memory cfg = configFor(preset, seed);
        vm.prank(owner);
        referrals.setConfig(cfg);
        ++configChanges;
    }

    /// @dev The ledger freezes a seller's first agent of the epoch; past
    ///      epochs never change.
    function setSellerAgent(uint256 referrerSeed, uint256 agentSeed) external {
        ++calls;
        address referrer = referrers[referrerSeed % 3];
        uint256 epoch = _epoch();
        if (accounting.sellerAgentIdByEpoch(epoch, referrer) != 0) return;
        accounting.setSellerAgent(epoch, referrer, 1 + agentSeed % 3);
        ++sellerAgentSets;
    }

    /// @dev The referrer's current agent moves (an ERC-8004 transfer and
    ///      re-registration). Reward math must ignore it.
    function setLiveAgent(uint256 referrerSeed, uint256 agentSeed) external {
        ++calls;
        lookup.setAgent(referrers[referrerSeed % 3], agentSeed % 4);
        ++liveAgentSets;
    }

    /// @dev A charge at a seller that earns no points (unstaked, or a dust
    ///      settlement): one more unique seller, no usage.
    function bumpUniqueSellers(uint256 buyerSeed) external {
        ++calls;
        address buyer = _boundBuyer(buyerSeed);
        deposits.setUniqueSellersCharged(buyer, deposits.uniqueSellersCharged(buyer) + 1);
        ++uniqueSellerBumps;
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
        if (paid + reserved != 0) ++paidClaims;
        if (reserved != 0) ++reserveRouted;
        _noteEpoch(epoch, referrer);
    }

    function claimReferrer(uint256 referrerSeed, uint256 epochSeed, uint256 buyerMask) external {
        ++calls;
        address referrer = referrers[referrerSeed % 3];
        uint256 epoch = _activeEpoch(epochSeed);
        address[] memory batch = _batchFor(referrer, buyerMask);
        if (batch.length == 0) return;
        (bool[] memory wasClaimed, uint256[] memory points) = _snapshot(batch, epoch);
        vm.prank(referrer);
        try referrals.claimReferrerRewards(epoch, batch) returns (uint256 claimed, uint256 reserved) {
            _recordReferrer(referrer, epoch, batch, wasClaimed, points, claimed, reserved);
        } catch (bytes memory reason) {
            _record(reason);
        }
    }

    function stakeReferrer(uint256 referrerSeed, uint256 epochSeed, uint256 buyerMask) external {
        ++calls;
        address referrer = referrers[referrerSeed % 3];
        uint256 epoch = _activeEpoch(epochSeed);
        address[] memory batch = _batchFor(referrer, buyerMask);
        if (batch.length == 0) return;
        (bool[] memory wasClaimed, uint256[] memory points) = _snapshot(batch, epoch);
        vm.prank(referrer);
        try referrals.stakeReferrerRewards(epoch, batch, stakeAgentId, 4) returns (
            uint256, uint256 staked, uint256 reserved
        ) {
            _recordReferrer(referrer, epoch, batch, wasClaimed, points, staked, reserved);
        } catch (bytes memory reason) {
            _record(reason);
        }
    }

    function claimReferee(uint256 buyerSeed, uint256 epochSeed, bool stake) external {
        ++calls;
        address buyer = _boundBuyer(buyerSeed);
        address operator = deposits.getOperator(buyer);
        if (operator == address(0)) return;
        uint256 epoch = _buyerEpoch(buyer, epochSeed);
        uint256 points = referrals.qualifyingPoints(buyer, epoch);
        uint256 paid;
        vm.prank(operator);
        if (stake) {
            try referrals.stakeRefereeRewards(buyer, epoch, stakeAgentId, 4) returns (uint256, uint256 staked) {
                paid = staked;
            } catch (bytes memory reason) {
                _record(reason);
            }
        } else {
            try referrals.claimRefereeRewards(buyer, epoch) returns (uint256 claimed) {
                paid = claimed;
            } catch (bytes memory reason) {
                _record(reason);
            }
        }
        if (paid == 0) return;
        claimedByEpoch[epoch] += paid;
        refereePointsPaid[buyer] += points;
        ++paidClaims;
        _noteEpoch(epoch, address(0));
    }

    function disqualify(uint256 buyerSeed) external {
        ++calls;
        try registry.disqualify(_buyer(buyerSeed), 2) { } catch { }
    }

    function settle(uint256 epochSeed) external {
        ++calls;
        uint256 epoch = _claimEpoch(epochSeed);
        try referrals.settleEpochRemainder(epoch) {
            _noteEpoch(epoch, address(0));
        } catch (bytes memory reason) {
            _record(reason);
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
        handler = new ReferralsHandler(
            token, gate, registry, referrals, deposits, accounting, lookup, address(this), stakeAgentId
        );
        registry.setDisqualifier(address(handler), true);
    }

    function _assertAll() internal view {
        _checkMintsNeverExceedEpochBudget();
        _checkClaimsStayWithinAllocatedBudget();
        _checkLifetimeSpendCapPerBuyer();
        _checkReferrerHalfWithinCap();
        _checkNoAntsOnControllerOrBuyerHotWallets();
    }

    /// @notice The gate never refuses a referral mint for budget, and no epoch
    ///         ever mints past this controller's share.
    function _checkMintsNeverExceedEpochBudget() internal view {
        assertFalse(handler.budgetBreached());
        for (uint256 e = 5; e <= 30; ++e) {
            assertLe(gate.minterEpochMinted(REFERRALS_ID, e), gate.controllerEpochBudget(address(referrals), e));
        }
    }

    /// @notice Claims of a frozen epoch stay within its allocated budget.
    function _checkClaimsStayWithinAllocatedBudget() internal view {
        for (uint256 e = 5; e <= 30; ++e) {
            if (!referrals.isEpochFrozen(e)) {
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

    /// @notice What a referrer is paid or staked per epoch matches the
    ///         controller's record and never passes that epoch's referrer cap.
    function _checkReferrerHalfWithinCap() internal view {
        for (uint256 e = 5; e <= 30; ++e) {
            for (uint256 r; r < 3; ++r) {
                address referrer = handler.referrers(r);
                uint256 recorded = referrals.referrerEpochClaimed(e, referrer);
                assertEq(recorded, handler.referrerPaidByEpoch(e, referrer));
                if (!referrals.isEpochFrozen(e)) {
                    assertEq(recorded, 0);
                    continue;
                }
                (,,, uint256 maxReferrerCap) = referrals.epochBudgets(e);
                assertLe(recorded, maxReferrerCap);
            }
        }
    }

    /// @notice The controller never keeps ANTS, and no buyer hot wallet ever receives any.
    function _checkNoAntsOnControllerOrBuyerHotWallets() internal view {
        assertEq(token.balanceOf(address(referrals)), 0);
        for (uint256 i; i < handler.buyerCount(); ++i) {
            assertEq(token.balanceOf(handler.buyerAt(i)), 0);
        }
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
            handler.usage(i, i, 50e6);
            handler.usage(i, i + 1, 1e6); // a second seller
        }
        handler.otherUsage(1_000e6);
        handler.advance(0);
        for (uint256 i; i < 10; ++i) {
            handler.usage(i, i, 20e6);
        }
        handler.advance(1); // epoch 5 -> 7
        for (uint256 i; i < 10; ++i) {
            handler.claimReferee(i, 0, i % 2 == 0);
        }
        handler.claimReferrer(0, 0, type(uint256).max);
        handler.stakeReferrer(1, 0, type(uint256).max);
        handler.settle(0);
        assertGt(handler.paidClaims(), 10);
        assertFalse(handler.budgetBreached());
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
        handler.setConfig(1, 300); // share 301 bps, delay 1, min weeks 0, min sellers 0
        assertEq(referrals.configAt(6).lifetimeSpendCap, type(uint128).max);
        handler.advance(0); // epoch 6
        // Epoch 6: whale buyers, and the rate-bound config for epoch 7.
        for (uint256 i; i < 4; ++i) {
            handler.bind(i, 0);
            handler.setOperator(i, 1);
            handler.usage(i, 0, 2_000_000e6);
        }
        handler.setSellerAgent(0, 1); // referrer 0 sold under agent 2 this epoch
        handler.setLiveAgent(0, 1); // and now owns agent 1, where the buyers spent: ignored
        handler.bumpUniqueSellers(5);
        handler.setConfig(2, 7); // maxAntsPerPoint = 8
        handler.advance(0); // epoch 7
        for (uint256 i; i < 4; ++i) {
            handler.usage(i, 1, 1_000e6);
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
        assertGt(handler.configChanges(), 1);
        assertGt(handler.sellerAgentSets(), 0);
        assertGt(handler.liveAgentSets(), 0);
        assertGt(handler.uniqueSellerBumps(), 0);
        assertFalse(handler.budgetBreached());
        _assertAll();
    }
}

/// @notice Random handler runs from a seeded stack: buyers bound under the
///         default rules at epoch 5 and under a whale config at epoch 6,
///         with operators, usage at two sellers and a referrer seller agent,
///         so random runs reach paying claims, the referrer cap and its
///         reserve routing, the rate cap, config changes and input drift.
contract AntseedReferralsInvariantTest is ReferralsHandlerFixture {
    function setUp() public {
        _deployHandler();
        for (uint256 i; i < 3; ++i) {
            handler.bind(i, i); // default rules, operator set
            handler.usage(i, i, 30e6);
            handler.usage(i, i + 1, 5e6);
        }
        handler.otherUsage(200e6);
        handler.setConfig(1, 99); // whale rules from epoch 6: 100 bps share, no lifetime cap
        handler.advance(0); // epoch 6
        for (uint256 i = 3; i < 6; ++i) {
            handler.bind(i, i); // whale rules, operator set
            handler.usage(i, i, 1_500_000e6);
        }
        handler.setSellerAgent(1, 1);
        targetContract(address(handler));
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
