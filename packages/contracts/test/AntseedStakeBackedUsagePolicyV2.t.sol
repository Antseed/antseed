// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedStakeBackedUsagePolicyV2 } from "../policies/AntseedStakeBackedUsagePolicyV2.sol";
import { MockPointsModifier } from "./mocks/MockPointsModifier.sol";
import {
    AntseedStakeBackedUsagePolicyTest,
    StakeBackedAccountingMock,
    StakeBackedPoolsMock
} from "./AntseedStakeBackedUsagePolicy.t.sol";

/// Every test of the first version's cap, run against the second version with no buyer reference
/// weight set. The two share the cap's functions, events and errors.
contract AntseedStakeBackedUsagePolicyV2CapTest is AntseedStakeBackedUsagePolicyTest {
    function _newPolicy() internal override returns (AntseedStakeBackedUsagePolicy) {
        return AntseedStakeBackedUsagePolicy(address(new AntseedStakeBackedUsagePolicyV2(address(accounting), owner)));
    }
}

/// A pool weight policy that counts a set share of a pool's power or returns a fixed weight, can
/// insist on the arguments it is called with, and can revert.
contract StakeBackedV2PoolWeightPolicyMock {
    uint256 public shareBps = 10_000;
    uint256 public fixedWeight;
    bool public hasFixedWeight;
    bool public reverts;
    bytes32 public expectedArguments;

    function setShareBps(uint256 shareBps_) external {
        shareBps = shareBps_;
    }

    function setFixedWeight(uint256 fixedWeight_) external {
        fixedWeight = fixedWeight_;
        hasFixedWeight = true;
    }

    function setReverts(bool reverts_) external {
        reverts = reverts_;
    }

    function expectArguments(uint256 agentId, uint256 epoch, uint256 poolPower) external {
        expectedArguments = keccak256(abi.encode(agentId, epoch, poolPower));
    }

    function poolWeight(uint256 agentId, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        if (reverts) revert("weight policy failure");
        if (expectedArguments != bytes32(0)) {
            require(keccak256(abi.encode(agentId, epoch, poolPower)) == expectedArguments, "unexpected arguments");
        }
        return hasFixedWeight ? fixedWeight : poolPower * shareBps / 10_000;
    }
}

/// The second version's own behaviour: the flat buyer weight and the packed settings.
contract AntseedStakeBackedUsagePolicyV2Test is Test {
    StakeBackedPoolsMock pools;
    StakeBackedAccountingMock accounting;
    AntseedStakeBackedUsagePolicyV2 policy;

    address owner = address(0xA11CE);
    address large = address(0x100);
    address small = address(0x101);
    address tiny = address(0x102);
    address buyer = address(0x200);
    uint256 constant LARGE_AGENT = 7;
    uint256 constant SMALL_AGENT = 8;
    uint256 constant TINY_AGENT = 9;
    // A pool the fuzz tests stake themselves.
    address fuzzed = address(0x103);
    uint256 constant FUZZED_AGENT = 10;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;
    uint256 constant MAX_LOCK = 104;
    uint256 constant BPS = 10_000;
    uint256 constant POINTS_PER_ANTS = 20_000; // $0.02 of usage per committed ANTS
    // Stake at the longest lock in `EPOCH`: caps of $100,000, $1,000 and $10.
    uint256 constant LARGE_STAKE = 5_000_000 * ANTS;
    uint256 constant SMALL_STAKE = 50_000 * ANTS;
    uint256 constant TINY_STAKE = 500 * ANTS;
    uint256 constant LARGE_CAP = 100_000 * USD;
    // The power of 5,000 ANTS at the longest lock: a thousandth of the large pool's, a tenth of
    // the small pool's, and ten times the tiny pool's.
    uint256 constant REFERENCE = 5_000 * ANTS * MAX_LOCK;
    // The largest reference that can be set: a whole number of ANTS x epochs in 48 bits.
    uint256 constant MAX_REFERENCE = uint256(type(uint48).max) * ANTS;

    event BuyerReferenceWeightSet(uint256 buyerReferenceWeight, uint256 fromEpoch);

    function setUp() public {
        pools = new StakeBackedPoolsMock();
        pools.setAgent(large, LARGE_AGENT);
        pools.setAgent(small, SMALL_AGENT);
        pools.setAgent(tiny, TINY_AGENT);
        pools.setAgent(fuzzed, FUZZED_AGENT);
        pools.addStake(LARGE_AGENT, EPOCH, LARGE_STAKE, MAX_LOCK);
        pools.addStake(SMALL_AGENT, EPOCH, SMALL_STAKE, MAX_LOCK);
        pools.addStake(TINY_AGENT, EPOCH, TINY_STAKE, MAX_LOCK);
        accounting = new StakeBackedAccountingMock();
        accounting.setSellerPools(pools);
        accounting.setEpoch(EPOCH - 1);
        policy = new AntseedStakeBackedUsagePolicyV2(address(accounting), owner);
        _register(address(policy));
        vm.startPrank(owner);
        policy.setPointsPerAnts(POINTS_PER_ANTS);
        policy.setBuyerBpsAboveCap(1_000);
        vm.stopPrank();
    }

    /// Install a registry holding a modifier that leaves points as they are, then `last`.
    function _register(address last) internal {
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        registry.registerPolicy(address(new MockPointsModifier(10_000, 10_000, false)));
        registry.registerPolicy(last);
        accounting.setPointsPolicy(address(registry));
    }

    function _set(uint256 referenceWeight) internal {
        vm.prank(owner);
        policy.setBuyerReferenceWeight(referenceWeight);
    }

    /// Set the reference in the epoch before `EPOCH` and move to `EPOCH`, where it applies.
    function _enable(uint256 referenceWeight) internal {
        _set(referenceWeight);
        accounting.setEpoch(EPOCH);
    }

    function _points(address seller, uint256 sellerPoints, uint256 buyerPoints)
        internal
        view
        returns (uint256, uint256)
    {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    function _buyerPoints(address seller, uint256 points) internal view returns (uint256 buyerPoints) {
        (, buyerPoints) = _points(seller, points, points);
    }

    /// The weight the accounting would book the buyer with: buyer points x the pool's weight.
    function _bookedBuyerWeight(address seller, uint256 agentId, uint256 points) internal view returns (uint256) {
        return _buyerPoints(seller, points) * pools.poolWeightAtEpoch(agentId, EPOCH);
    }

    /// A first-version policy with this test's settings, last in the registry of an accounting of
    /// its own that shows the same pools, epoch and booked points for the fuzzed pool. Both
    /// registries get the same earlier modifier, which scales both sides by `earlierBps`.
    function _firstVersionTwin(uint256 used, uint256 buyerBps, uint256 window, uint256 earlierBps)
        internal
        returns (AntseedStakeBackedUsagePolicy first)
    {
        address earlier = address(new MockPointsModifier(earlierBps, earlierBps, false));
        StakeBackedAccountingMock firstAccounting = new StakeBackedAccountingMock();
        firstAccounting.setSellerPools(pools);
        firstAccounting.setEpoch(EPOCH);
        firstAccounting.setUsage(EPOCH, FUZZED_AGENT, used);
        accounting.setUsage(EPOCH, FUZZED_AGENT, used);
        first = new AntseedStakeBackedUsagePolicy(address(firstAccounting), owner);
        AntseedPointsPolicyRegistry firstRegistry = new AntseedPointsPolicyRegistry(address(this));
        firstRegistry.registerPolicy(earlier);
        firstRegistry.registerPolicy(address(first));
        firstAccounting.setPointsPolicy(address(firstRegistry));
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        registry.registerPolicy(earlier);
        registry.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(registry));
        vm.startPrank(owner);
        first.setPointsPerAnts(POINTS_PER_ANTS);
        first.setBuyerBpsAboveCap(buyerBps);
        first.setCommitmentEpochs(window);
        policy.setBuyerBpsAboveCap(buyerBps);
        policy.setCommitmentEpochs(window);
        vm.stopPrank();
    }

    // ─── No reference ───────────────────────────────────────────────

    function test_defaultsOfAFreshPolicy() public {
        policy = new AntseedStakeBackedUsagePolicyV2(address(accounting), owner);
        assertEq(policy.pointsPerAnts(), 0);
        assertEq(policy.buyerBpsAboveCap(), 0);
        assertEq(policy.commitmentEpochs(), 10);
        assertEq(policy.DEFAULT_COMMITMENT_EPOCHS(), 10);
        assertEq(policy.buyerReferenceWeight(0), 0);
        assertEq(policy.owner(), owner);
        assertEq(address(policy.usageAccounting()), address(accounting));
    }

    function test_noReferenceByDefault() public {
        accounting.setEpoch(EPOCH);
        assertEq(policy.buyerReferenceWeight(EPOCH), 0);
        assertEq(policy.buyerReferenceWeight(type(uint256).max), 0);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD);
    }

    function test_withoutAReferenceThePoolsDifferByTheirPower() public {
        accounting.setEpoch(EPOCH);
        assertEq(
            _bookedBuyerWeight(large, LARGE_AGENT, 100 * USD), 100 * _bookedBuyerWeight(small, SMALL_AGENT, 100 * USD)
        );
    }

    function test_noReferenceDoesNotCallPoolWeight() public {
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        weightPolicy.setReverts(true);
        accounting.setPoolWeightPolicy(address(weightPolicy));
        accounting.setEpoch(EPOCH);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD);
    }

    function testFuzz_withoutAReferenceItReturnsWhatTheFirstVersionReturns(
        uint256 stake,
        uint256 lockEpochs,
        uint256 used,
        uint256 sellerPoints,
        uint256 buyerPoints,
        uint256 buyerBps,
        uint256 window,
        uint256 earlierBps
    ) public {
        stake = bound(stake, 0, 1_000_000_000 * ANTS);
        lockEpochs = bound(lockEpochs, 1, MAX_LOCK);
        used = bound(used, 0, 1e15);
        sellerPoints = bound(sellerPoints, 0, 1e15);
        buyerPoints = bound(buyerPoints, 0, 1e15);
        buyerBps = bound(buyerBps, 0, BPS);
        window = bound(window, 0, MAX_LOCK - 1);
        earlierBps = bound(earlierBps, 0, 20_000);
        pools.addStake(FUZZED_AGENT, EPOCH, stake, lockEpochs);
        accounting.setEpoch(EPOCH);
        AntseedStakeBackedUsagePolicy first = _firstVersionTwin(used, buyerBps, window, earlierBps);

        (uint256 firstSeller, uint256 firstBuyer) = first.points(bytes32(0), buyer, fuzzed, sellerPoints, buyerPoints);
        (uint256 secondSeller, uint256 secondBuyer) = _points(fuzzed, sellerPoints, buyerPoints);
        assertEq(secondSeller, firstSeller, "seller points");
        assertEq(secondBuyer, firstBuyer, "buyer points");
        (uint256 firstCap, uint256 firstUsed) = first.pointsCap(fuzzed);
        (uint256 secondCap, uint256 secondUsed) = policy.pointsCap(fuzzed);
        assertEq(secondCap, firstCap, "cap");
        assertEq(secondUsed, firstUsed, "used");
        assertEq(
            policy.committedStake(FUZZED_AGENT, EPOCH), first.committedStake(FUZZED_AGENT, EPOCH), "committed stake"
        );
    }

    function testFuzz_withAReferenceItScalesWhatTheFirstVersionReturns(
        uint256 stake,
        uint256 lockEpochs,
        uint256 referenceAntsEpochs,
        uint256 used,
        uint256 sellerPoints,
        uint256 buyerPoints,
        uint256 buyerBps,
        uint256 window,
        uint256 earlierBps
    ) public {
        stake = bound(stake, 1 * ANTS, 1_000_000_000 * ANTS);
        lockEpochs = bound(lockEpochs, 1, MAX_LOCK);
        uint256 power = stake * lockEpochs;
        // From far below the pool's power to twice it, so the pool falls on either side.
        referenceAntsEpochs = bound(referenceAntsEpochs, 1, 2 * power / ANTS);
        used = bound(used, 0, 1e15);
        sellerPoints = bound(sellerPoints, 0, 1e15);
        buyerPoints = bound(buyerPoints, 0, 1e15);
        buyerBps = bound(buyerBps, 0, BPS);
        window = bound(window, 0, MAX_LOCK - 1);
        earlierBps = bound(earlierBps, 0, 20_000);
        pools.addStake(FUZZED_AGENT, EPOCH, stake, lockEpochs);
        uint256 referenceWeight = referenceAntsEpochs * ANTS;
        _enable(referenceWeight);
        AntseedStakeBackedUsagePolicy first = _firstVersionTwin(used, buyerBps, window, earlierBps);

        (uint256 firstSeller, uint256 firstBuyer) = first.points(bytes32(0), buyer, fuzzed, sellerPoints, buyerPoints);
        (uint256 secondSeller, uint256 secondBuyer) = _points(fuzzed, sellerPoints, buyerPoints);
        assertEq(secondSeller, firstSeller, "seller points");
        uint256 expectedBuyer = power <= referenceWeight ? firstBuyer : Math.mulDiv(firstBuyer, referenceWeight, power);
        assertEq(secondBuyer, expectedBuyer, "buyer points");
        (uint256 firstCap,) = first.pointsCap(fuzzed);
        (uint256 secondCap,) = policy.pointsCap(fuzzed);
        assertEq(secondCap, firstCap, "cap");
    }

    function test_windowNotBelowTheMaxLockCountsNothingWithoutReadingThePower() public {
        // As in the first version: seller pools whose longest lock is within the window give no
        // committed stake, and the pool's power is not needed to say so.
        accounting.setEpoch(EPOCH);
        AntseedStakeBackedUsagePolicy first = _firstVersionTwin(0, 1_000, 10, BPS);
        pools.setMaxStakeEpochs(10);
        vm.mockCallRevert(address(pools), abi.encodeWithSignature("poolWeightAtEpoch(uint256,uint256)"), "no power");
        (uint256 firstSeller, uint256 firstBuyer) = first.points(bytes32(0), buyer, large, 100 * USD, 100 * USD);
        (uint256 secondSeller, uint256 secondBuyer) = _points(large, 100 * USD, 100 * USD);
        assertEq(firstSeller, 0);
        assertEq(firstBuyer, 10 * USD);
        assertEq(secondSeller, firstSeller);
        assertEq(secondBuyer, firstBuyer);
        assertEq(policy.committedStake(LARGE_AGENT, EPOCH), 0);
    }

    function test_windowNotBelowTheMaxLockStillScalesTheBuyerShare() public {
        // Nothing is committed, so every point is above the cap; the share kept is scaled by the
        // pool's power, which the cap did not read.
        pools.setMaxStakeEpochs(10);
        _enable(REFERENCE);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 100 * USD);
        assertEq(sellerPoints, 0);
        assertEq(buyerPoints, 10 * USD / 1000);
    }

    // ─── The flat weight ────────────────────────────────────────────

    function test_equalWeightedBuyerPointsAtTwoPoolsWithExactRatios() public {
        _enable(REFERENCE);
        uint256 atLarge = _bookedBuyerWeight(large, LARGE_AGENT, 100 * USD);
        assertEq(atLarge, 100 * USD * REFERENCE);
        assertEq(_bookedBuyerWeight(small, SMALL_AGENT, 100 * USD), atLarge);
    }

    function test_poolBelowTheReferenceKeepsItsOwnWeight() public {
        _enable(REFERENCE);
        assertEq(_buyerPoints(tiny, 5 * USD), 5 * USD);
        assertEq(_bookedBuyerWeight(tiny, TINY_AGENT, 5 * USD), 5 * USD * TINY_STAKE * MAX_LOCK);
    }

    function test_poolAtTheReferenceIsUnchanged() public {
        _enable(SMALL_STAKE * MAX_LOCK);
        assertEq(_buyerPoints(small, 100 * USD), 100 * USD);
    }

    function test_referenceLeavesSellerPointsAndTheCapAlone() public {
        accounting.setEpoch(EPOCH);
        (uint256 sellerBefore,) = _points(large, 130 * USD, 50 * USD);
        (uint256 capBefore, uint256 usedBefore) = policy.pointsCap(large);
        accounting.setEpoch(EPOCH - 1);
        _enable(REFERENCE);
        (uint256 sellerAfter, uint256 buyerAfter) = _points(large, 130 * USD, 50 * USD);
        (uint256 capAfter, uint256 usedAfter) = policy.pointsCap(large);
        assertEq(sellerAfter, sellerBefore);
        assertEq(sellerAfter, 130 * USD);
        assertEq(buyerAfter, 50 * USD / 1000);
        assertEq(capAfter, capBefore);
        assertEq(capAfter, LARGE_CAP);
        assertEq(usedAfter, usedBefore);
    }

    function test_zeroBuyerPointsStayZero() public {
        _enable(REFERENCE);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 0);
        assertEq(sellerPoints, 100 * USD);
        assertEq(buyerPoints, 0);
    }

    function test_buyerEligibilityIsLimitedToIncomingSellerPoints() public {
        _enable(REFERENCE);
        // An earlier modifier left the buyer more points than the seller: the seller's count.
        (, uint256 buyerPoints) = _points(large, 100 * USD, 300 * USD);
        assertEq(buyerPoints, 100 * USD / 1000);
    }

    // ─── With the cap ───────────────────────────────────────────────

    function test_aboveTheCapTheBuyerKeepsTheShareOfTheFlatWeight() public {
        _enable(REFERENCE);
        accounting.setUsage(EPOCH, LARGE_AGENT, LARGE_CAP);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 100 * USD);
        assertEq(sellerPoints, 0);
        assertEq(buyerPoints, 100 * USD / 1000 / 10);
    }

    function test_settlementThatCrossesTheCapIsSplitAtTheCap() public {
        _enable(REFERENCE);
        // $10 of room is left and the settlement is $3,000: $10 in full, $2,990 at the share.
        accounting.setUsage(EPOCH, LARGE_AGENT, LARGE_CAP - 10 * USD);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 3_000 * USD, 3_000 * USD);
        assertEq(sellerPoints, 10 * USD);
        assertEq(buyerPoints, (10 * USD + 2_990 * USD / 10) / 1000);
        // Its scaled buyer points alone would fit in the room; they are not what is compared.
        assertLt(3_000 * USD / 1000, 10 * USD);
    }

    function test_aboveCapShareAppliesBelowAndAboveTheReference() public {
        _enable(REFERENCE);
        // The tiny pool is below the reference and its cap is $10.
        (uint256 sellerPoints, uint256 buyerPoints) = _points(tiny, 50 * USD, 50 * USD);
        assertEq(sellerPoints, 10 * USD);
        assertEq(buyerPoints, 10 * USD + 40 * USD / 10);
        // The small pool is above it and its cap is $1,000.
        (sellerPoints, buyerPoints) = _points(small, 5_000 * USD, 5_000 * USD);
        assertEq(sellerPoints, 1_000 * USD);
        assertEq(buyerPoints, (1_000 * USD + 4_000 * USD / 10) / 10);
    }

    function test_offItPassesPointsThroughUnscaled() public {
        _enable(REFERENCE);
        vm.prank(owner);
        policy.setPointsPerAnts(0);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 100 * USD);
        assertEq(sellerPoints, 100 * USD);
        assertEq(buyerPoints, 100 * USD);
    }

    function test_notLastItPassesPointsThroughUnscaled() public {
        _enable(REFERENCE);
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        registry.registerPolicy(address(policy));
        registry.registerPolicy(address(new MockPointsModifier(10_000, 10_000, false)));
        accounting.setPointsPolicy(address(registry));
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 100 * USD);
        assertEq(sellerPoints, 100 * USD);
        assertEq(buyerPoints, 100 * USD);
    }

    function test_earlierModifierScalesTheCapNotTheFlatWeight() public {
        // A modifier before the policy that halves both sides: the cap halves with it.
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        registry.registerPolicy(address(new MockPointsModifier(5_000, 5_000, false)));
        registry.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(registry));
        _enable(REFERENCE);
        (uint256 cap,) = policy.pointsCap(large);
        assertEq(cap, LARGE_CAP / 2);
        // The registry hands the policy the halved points; they are scaled like any others.
        assertEq(_buyerPoints(large, 50 * USD), 50 * USD / 1000);
    }

    // ─── Rounding ───────────────────────────────────────────────────

    function test_buyerPointsRoundDown() public {
        _enable(REFERENCE);
        // The large pool's weight is 1,000 references: 1,999 points keep 1.
        assertEq(_buyerPoints(large, 1999), 1);
    }

    function test_settlementBelowTheRatioEarnsTheBuyerNothing() public {
        _enable(REFERENCE);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 999, 999);
        assertEq(sellerPoints, 999);
        assertEq(buyerPoints, 0);
    }

    function testFuzz_bookedBuyerWeightFallsShortOfTheExactFigureByLessThanOnePoolWeight(
        uint256 stake,
        uint256 referenceAntsEpochs,
        uint256 points
    ) public {
        stake = bound(stake, 2 * ANTS, 1_000_000_000 * ANTS);
        uint256 power = stake * MAX_LOCK;
        // Always below the pool's power, so every case is scaled.
        referenceAntsEpochs = bound(referenceAntsEpochs, 1, (power - 1) / ANTS);
        points = bound(points, 0, 1e15); // up to $1B in one settlement
        pools.addStake(FUZZED_AGENT, EPOCH, stake, MAX_LOCK);
        uint256 referenceWeight = referenceAntsEpochs * ANTS;
        _enable(referenceWeight);
        vm.prank(owner);
        policy.setPointsPerAnts(type(uint64).max); // keep the cap out of the way

        (uint256 sellerPoints, uint256 buyerPoints) = _points(fuzzed, points, points);
        assertEq(sellerPoints, points, "seller points changed");
        assertLe(buyerPoints, points, "buyer points increased");
        uint256 exact = points * referenceWeight;
        uint256 booked = buyerPoints * power;
        assertLe(booked, exact, "booked above the exact weight");
        // Less than one buyer point is lost, which the accounting books as one pool weight.
        assertLt(exact - booked, power, "lost a whole point or more");
        if (exact < power) assertEq(buyerPoints, 0, "nothing is kept below one pool weight");
    }

    function testFuzz_noPoolBooksABuyerAboveTheReferenceAndASmallerPoolNeverBooksMore(
        uint256 smallerWeight,
        uint256 largerWeight,
        uint256 referenceAntsEpochs,
        uint256 points
    ) public {
        // Two pools of any weights, on either side of the reference or both on one side.
        largerWeight = bound(largerWeight, 1, type(uint128).max);
        smallerWeight = bound(smallerWeight, 1, largerWeight);
        referenceAntsEpochs = bound(referenceAntsEpochs, 1, type(uint48).max);
        points = bound(points, 0, 1e15);
        uint256 referenceWeight = referenceAntsEpochs * ANTS;
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        accounting.setPoolWeightPolicy(address(weightPolicy));
        _enable(referenceWeight);
        accounting.setUsage(EPOCH, LARGE_AGENT, 0);

        weightPolicy.setFixedWeight(smallerWeight);
        uint256 bookedAtSmaller = _buyerPoints(large, Math.min(points, LARGE_CAP)) * smallerWeight;
        weightPolicy.setFixedWeight(largerWeight);
        uint256 bookedAtLarger = _buyerPoints(large, Math.min(points, LARGE_CAP)) * largerWeight;
        uint256 atTheReference = Math.min(points, LARGE_CAP) * referenceWeight;

        // The reference is the most any pool books a buyer with.
        assertLe(bookedAtSmaller, atTheReference, "smaller pool above the reference");
        assertLe(bookedAtLarger, atTheReference, "larger pool above the reference");
        // A pool below the reference books its own weight, which is less.
        if (smallerWeight < referenceWeight) {
            assertEq(bookedAtSmaller, Math.min(points, LARGE_CAP) * smallerWeight, "below the reference");
        }
        // The smaller pool never books more, but for the larger one's rounding: under one buyer
        // point, which it books as one pool weight.
        assertLt(bookedAtSmaller, bookedAtLarger + largerWeight, "smaller pool booked more");
    }

    function test_poolWeightAtAndAroundTheReference() public {
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        accounting.setPoolWeightPolicy(address(weightPolicy));
        _enable(REFERENCE);
        uint256[5] memory unscaled = [uint256(0), 1, REFERENCE - 1, REFERENCE, REFERENCE];
        for (uint256 index = 0; index < unscaled.length; ++index) {
            weightPolicy.setFixedWeight(unscaled[index]);
            assertEq(_buyerPoints(large, 100 * USD), 100 * USD);
        }
        weightPolicy.setFixedWeight(REFERENCE + 1);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD - 1);
        weightPolicy.setFixedWeight(2 * REFERENCE);
        assertEq(_buyerPoints(large, 100 * USD), 50 * USD);
    }

    function test_largestPoolWeightAndLargestPointsDoNotOverflow() public {
        // A pool weight policy may return any uint256; only a set reference is limited.
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        weightPolicy.setFixedWeight(type(uint256).max);
        accounting.setPoolWeightPolicy(address(weightPolicy));
        vm.prank(owner);
        policy.setBuyerBpsAboveCap(BPS);
        _enable(MAX_REFERENCE);
        // Every point above the cap is kept, so the product with the reference passes 256 bits.
        uint256 points = type(uint256).max / BPS;
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, points, points);
        assertEq(sellerPoints, LARGE_CAP);
        assertEq(buyerPoints, Math.mulDiv(points, MAX_REFERENCE, type(uint256).max));
        assertGt(buyerPoints, 0);
    }

    // ─── The weight the accounting books with ───────────────────────

    function test_readsTheWeightThroughThePoolWeightPolicy() public {
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        weightPolicy.setShareBps(2_000); // the accounting counts a fifth of every pool's power
        accounting.setPoolWeightPolicy(address(weightPolicy));
        _enable(REFERENCE);
        // It is asked as the accounting asks: the pool, the booking epoch and the pool's power.
        weightPolicy.expectArguments(LARGE_AGENT, EPOCH, LARGE_STAKE * MAX_LOCK);
        // 200 references of counted power, not 1,000 of raw power.
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD / 200);
        weightPolicy.expectArguments(SMALL_AGENT, EPOCH, SMALL_STAKE * MAX_LOCK);
        // The small pool counts two references.
        assertEq(_buyerPoints(small, 100 * USD), 100 * USD / 2);
    }

    function test_poolWeightPolicyThatLowersAPoolBelowTheReference() public {
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        weightPolicy.setShareBps(500); // the small pool counts half a reference
        accounting.setPoolWeightPolicy(address(weightPolicy));
        _enable(REFERENCE);
        assertEq(_buyerPoints(small, 100 * USD), 100 * USD);
    }

    function test_poolWeightPolicyThatFailsForThePolicyFallsBackToThePoolsPower() public {
        // A pool weight policy that answers the accounting and reverts for any other caller must
        // not cost the settlement its seller points: the buyer is scaled by the raw power.
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        weightPolicy.setShareBps(2_000);
        weightPolicy.setReverts(true);
        accounting.setPoolWeightPolicy(address(weightPolicy));
        _enable(REFERENCE);
        (uint256 sellerPoints, uint256 buyerPoints) = _points(large, 100 * USD, 100 * USD);
        assertEq(sellerPoints, 100 * USD);
        // 1,000 references of raw power, where the counted power would have been 200.
        assertEq(buyerPoints, 100 * USD / 1000);
    }

    function test_usageBeforeTheFirstRewardedEpochIsScaledByTheBookingEpochsWeight() public {
        // Usage before the first rewarded epoch is booked under it, with the pool's power there.
        accounting.setFirstRewardedEpoch(EPOCH + 4);
        policy = new AntseedStakeBackedUsagePolicyV2(address(accounting), owner);
        _register(address(policy));
        vm.prank(owner);
        policy.setPointsPerAnts(POINTS_PER_ANTS);
        StakeBackedV2PoolWeightPolicyMock weightPolicy = new StakeBackedV2PoolWeightPolicyMock();
        accounting.setPoolWeightPolicy(address(weightPolicy));
        // In the booking epoch the lock has 100 epochs left rather than 104.
        uint256 bookingPower = pools.poolWeightAtEpoch(LARGE_AGENT, EPOCH + 4);
        assertEq(bookingPower, LARGE_STAKE * (MAX_LOCK - 4));
        weightPolicy.expectArguments(LARGE_AGENT, EPOCH + 4, bookingPower);

        // The reference is the settlement epoch's: R in `EPOCH`, 2R from the next one, while both
        // settlements are booked under the same epoch.
        _enable(REFERENCE);
        _set(2 * REFERENCE);
        assertEq(_buyerPoints(large, 104 * USD), Math.mulDiv(104 * USD, REFERENCE, bookingPower));
        accounting.setEpoch(EPOCH + 1);
        assertEq(_buyerPoints(large, 104 * USD), Math.mulDiv(104 * USD, 2 * REFERENCE, bookingPower));
    }

    // ─── Changing the reference ─────────────────────────────────────

    function test_changeAppliesFromTheNextEpoch() public {
        accounting.setEpoch(EPOCH);
        vm.expectEmit(address(policy));
        emit BuyerReferenceWeightSet(REFERENCE, EPOCH + 1);
        _set(REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH), 0);
        assertEq(policy.buyerReferenceWeight(EPOCH + 1), REFERENCE);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD);

        accounting.setEpoch(EPOCH + 1);
        assertEq(_buyerPoints(large, 103 * USD), 103 * USD * 104 / 103 / 1000);
    }

    function test_secondChangeInTheSameEpochReplacesTheFirst() public {
        _enable(REFERENCE);
        _set(2 * REFERENCE);
        _set(4 * REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH), REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH + 1), 4 * REFERENCE);
    }

    function test_changeInALaterEpochKeepsTheOneInEffectUntilThen() public {
        _enable(REFERENCE);
        _set(2 * REFERENCE);
        accounting.setEpoch(EPOCH + 1);
        _set(4 * REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH + 1), 2 * REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH + 2), 4 * REFERENCE);
    }

    function test_onlyTwoReferencesAreKept() public {
        _enable(REFERENCE);
        _set(2 * REFERENCE);
        accounting.setEpoch(EPOCH + 1);
        _set(4 * REFERENCE);
        // The reference of `EPOCH` has been replaced; its event is the record.
        assertEq(policy.buyerReferenceWeight(EPOCH), 2 * REFERENCE);
    }

    function test_clearingTheReferenceAppliesFromTheNextEpochAndEmits() public {
        _enable(REFERENCE);
        vm.expectEmit(address(policy));
        emit BuyerReferenceWeightSet(0, EPOCH + 1);
        _set(0);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD / 1000);
        accounting.setEpoch(EPOCH + 1);
        assertEq(_buyerPoints(large, 100 * USD), 100 * USD);
    }

    function test_referenceAboveTheStoredRangeIsRejected() public {
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidBuyerReferenceWeight.selector);
        policy.setBuyerReferenceWeight(MAX_REFERENCE + ANTS);
        _set(MAX_REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH), MAX_REFERENCE);
    }

    function test_referenceThatIsNotAWholeNumberOfAntsEpochsIsRejected() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidBuyerReferenceWeight.selector);
        policy.setBuyerReferenceWeight(REFERENCE + 1);
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidBuyerReferenceWeight.selector);
        policy.setBuyerReferenceWeight(ANTS - 1);
        policy.setBuyerReferenceWeight(ANTS);
        vm.stopPrank();
        assertEq(policy.buyerReferenceWeight(EPOCH), ANTS);
    }

    function test_epochAboveTheStoredRangeIsRejected() public {
        accounting.setEpoch(type(uint32).max);
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(SafeCast.SafeCastOverflowedUintDowncast.selector, 32, uint256(type(uint32).max) + 1)
        );
        policy.setBuyerReferenceWeight(REFERENCE);
    }

    function test_onlyOwnerSetsTheReference() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setBuyerReferenceWeight(REFERENCE);
    }

    function test_pendingOwnerCannotSetTheReference() public {
        address next = address(0xB0B);
        vm.prank(owner);
        policy.transferOwnership(next);
        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, next));
        policy.setBuyerReferenceWeight(REFERENCE);
        vm.prank(next);
        policy.acceptOwnership();
        vm.prank(next);
        policy.setBuyerReferenceWeight(REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH), REFERENCE);
    }

    // ─── The packed settings ────────────────────────────────────────

    function test_eachSettingLeavesTheOthersAndBothReferencesAlone() public {
        // A reference in effect and a different one pending.
        _enable(REFERENCE);
        _set(2 * REFERENCE);
        vm.startPrank(owner);
        policy.setPointsPerAnts(45_000);
        _assertReferences(REFERENCE, 2 * REFERENCE);
        policy.setBuyerBpsAboveCap(BPS);
        _assertReferences(REFERENCE, 2 * REFERENCE);
        policy.setCommitmentEpochs(103);
        _assertReferences(REFERENCE, 2 * REFERENCE);
        vm.stopPrank();
        _assertCapSettings(45_000, BPS, 103);

        // A later change promotes the pending reference and writes the slot back whole.
        accounting.setEpoch(EPOCH + 1);
        _set(4 * REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH + 1), 2 * REFERENCE);
        assertEq(policy.buyerReferenceWeight(EPOCH + 2), 4 * REFERENCE);
        _assertCapSettings(45_000, BPS, 103);
    }

    function _assertReferences(uint256 inEffect, uint256 pending) internal view {
        assertEq(policy.buyerReferenceWeight(EPOCH), inEffect);
        assertEq(policy.buyerReferenceWeight(EPOCH + 1), pending);
    }

    function _assertCapSettings(uint256 pointsPerAnts, uint256 buyerBps, uint256 window) internal view {
        assertEq(policy.pointsPerAnts(), pointsPerAnts);
        assertEq(policy.buyerBpsAboveCap(), buyerBps);
        assertEq(policy.commitmentEpochs(), window);
    }

    function test_pointsPerAntsAboveTheStoredRangeIsRejected() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidPointsPerAnts.selector);
        policy.setPointsPerAnts(uint256(type(uint64).max) + 1);
        policy.setPointsPerAnts(type(uint64).max);
        vm.stopPrank();
        assertEq(policy.pointsPerAnts(), type(uint64).max);
    }

    function test_commitmentEpochsAboveTheStoredRangeIsRejected() public {
        pools.setMaxStakeEpochs(1_000_000);
        vm.startPrank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidCommitmentEpochs.selector);
        policy.setCommitmentEpochs(uint256(type(uint16).max) + 1);
        policy.setCommitmentEpochs(type(uint16).max);
        vm.stopPrank();
        assertEq(policy.commitmentEpochs(), type(uint16).max);
    }

    function test_constructorRejectsAnAccountingWithoutCode() public {
        vm.expectRevert(AntseedStakeBackedUsagePolicyV2.InvalidAddress.selector);
        new AntseedStakeBackedUsagePolicyV2(address(0x1234), owner);
    }
}
