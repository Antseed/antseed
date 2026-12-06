// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedGrowthGuardPolicy } from "../policies/AntseedGrowthGuardPolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";

/// Stand-in for AntseedSellerPools: per-pool and network stake (amount and power) per epoch.
contract GuardPoolsMock {
    mapping(address => uint256) public agentIdForSeller;
    mapping(uint256 => mapping(uint256 => uint256)) public poolActiveStakeAtEpoch;
    mapping(uint256 => mapping(uint256 => uint256)) public poolWeightAtEpoch;
    mapping(uint256 => uint256) public totalActiveStakeAtEpoch;
    mapping(uint256 => uint256) public totalPowerWeightAtEpoch;
    bool public broken;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    /// Stake `amount` wei in a pool with an average remaining lock of `lockEpochs`.
    function setPool(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        poolActiveStakeAtEpoch[agentId][epoch] = amount;
        poolWeightAtEpoch[agentId][epoch] = amount * lockEpochs;
    }

    function setNetwork(uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        totalActiveStakeAtEpoch[epoch] = amount;
        totalPowerWeightAtEpoch[epoch] = amount * lockEpochs;
    }
}

/// Stand-in for AntseedUsageAccounting: per-pool and network rewarded points per epoch.
contract GuardAccountingMock {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    GuardPoolsMock public sellerPools;
    address public pointsPolicy;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    mapping(uint256 => mapping(uint256 => SellerUsage)) internal _usage;
    mapping(uint256 => uint256) public totalSellerPointsByEpoch;
    bool public broken;

    constructor(GuardPoolsMock pools) {
        sellerPools = pools;
    }

    function setEpoch(uint256 epoch) external {
        currentEpoch = epoch;
    }

    function setFirstRewardedEpoch(uint256 epoch) external {
        firstRewardedEpoch = epoch;
    }

    function setPointsPolicy(address registry) external {
        pointsPolicy = registry;
    }

    function setUsage(uint256 epoch, uint256 agentId, uint256 points) external {
        _usage[epoch][agentId] = SellerUsage(points, points);
    }

    function setTotal(uint256 epoch, uint256 points) external {
        totalSellerPointsByEpoch[epoch] = points;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (SellerUsage memory) {
        require(!broken, "broken");
        return _usage[epoch][agentId];
    }
}

contract AntseedGrowthGuardPolicyTest is Test {
    GuardPoolsMock pools;
    GuardAccountingMock accounting;
    AntseedGrowthGuardPolicy policy;

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;

    // Network last epoch: $32,000 of rewarded usage on 3.2M ANTS locked 80 epochs on average,
    // so $0.01 per ANTS. With a 2x capacity multiple, capacity is $0.02 per ANTS.
    uint256 constant NET_USAGE = 32_000 * USD;
    uint256 constant NET_STAKE = 3_200_000 * ANTS;

    function setUp() public {
        pools = new GuardPoolsMock();
        accounting = new GuardAccountingMock(pools);
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        accounting.setTotal(EPOCH - 1, NET_USAGE);
        pools.setNetwork(EPOCH - 1, NET_STAKE, 80);
        policy = new AntseedGrowthGuardPolicy(address(accounting), owner);
    }

    function _guard(uint32 growthBps, uint256 floorPoints)
        internal
        pure
        returns (AntseedGrowthGuardPolicy.Guard memory)
    {
        return AntseedGrowthGuardPolicy.Guard({
            enabled: true,
            growthBps: growthBps,
            capacityMultipleBps: 20_000,
            fullCreditLockEpochs: 52,
            floorPoints: floorPoints,
            minCapacityPointsPerAnts: 1,
            maxCapacityPointsPerAnts: 0
        });
    }

    function _enable(uint32 growthBps, uint256 floorPoints) internal {
        vm.prank(owner);
        policy.setGuard(_guard(growthBps, floorPoints));
    }

    /// Enabled with the ramp wide open, so capacity is what binds.
    function _enableCapacityOnly() internal {
        _enable(1_000_000, type(uint128).max);
    }

    function _points(uint256 sellerPoints, uint256 buyerPoints) internal view returns (uint256, uint256) {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    function _limit() internal view returns (uint256 limit) {
        (limit,) = policy.usageLimit(seller);
    }

    // ─── defaults ────────────────────────────────────────────────────

    function test_disabledByDefault_passesThrough() public view {
        (uint256 s, uint256 b) = _points(100 * USD, 100 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, 100 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function test_constructorRejectsNonContract() public {
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidAddress.selector);
        new AntseedGrowthGuardPolicy(address(0x1), owner);
    }

    // ─── capacity: stake backs usage at a ratio ──────────────────────

    function test_capacity_followsNetworkAverageTimesMultiple() public {
        _enableCapacityOnly();
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000); // $0.02 per ANTS
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        assertEq(_limit(), 2_000 * USD);
    }

    function test_capacity_usageAboveItEarnsNothing() public {
        _enableCapacityOnly();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 2_000 * USD);
        assertEq(b, 2_000 * USD);
        accounting.setUsage(EPOCH, AGENT, 2_000 * USD);
        (s, b) = _points(10 * USD, 10 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_capacity_noStakeMeansNoRewardedUsage_evenWithAFloor() public {
        _enable(20_000, 500 * USD);
        // The pool has no stake recorded for this epoch.
        (uint256 s, uint256 b) = _points(1_000 * USD, 1_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_capacity_splittingStakeAcrossPoolsGainsNothing() public {
        _enableCapacityOnly();
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104);
        uint256 whole = _limit();
        uint256 split;
        for (uint256 i = 1; i <= 10; ++i) {
            address s = address(uint160(0x9000 + i));
            pools.setAgent(s, 100 + i);
            pools.setPool(100 + i, EPOCH, 100_000 * ANTS, 104);
            (uint256 part,) = policy.usageLimit(s);
            split += part;
        }
        assertEq(split, whole);
        assertEq(whole, 20_000 * USD);
    }

    function test_capacity_minimumBootstrapsAnEmptyNetwork() public {
        accounting.setTotal(EPOCH - 1, 0);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(1_000_000, type(uint128).max);
        g.minCapacityPointsPerAnts = 5_000;
        vm.prank(owner);
        policy.setGuard(g);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 5_000);
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        assertEq(_limit(), 500 * USD);
    }

    function test_capacity_maximumClampsARunawayRatio() public {
        accounting.setTotal(EPOCH - 1, 100 * NET_USAGE);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(1_000_000, type(uint128).max);
        g.maxCapacityPointsPerAnts = 50_000;
        vm.prank(owner);
        policy.setGuard(g);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 50_000);
    }

    // ─── effective stake: capital counts, lock time cannot replace it ─

    function test_stake_longerLockThanFullCreditAddsNothing() public {
        _enableCapacityOnly();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 52);
        uint256 atOneYear = _limit();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        assertEq(_limit(), atOneYear);
        assertEq(policy.effectiveStake(AGENT, EPOCH), 100_000 * ANTS);
    }

    function test_stake_shortLockCountsFarLessThanProportionally() public {
        _enableCapacityOnly();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 26); // half the full-credit lock
        assertEq(policy.effectiveStake(AGENT, EPOCH), 25_000 * ANTS); // a quarter, not a half
    }

    function test_stake_oneMillionForAYearIsNotFiftyTwoMillionForAWeek() public {
        _enableCapacityOnly();
        // Same pool power (amount x epochs) in both cases.
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 52);
        uint256 patient = policy.effectiveStake(AGENT, EPOCH);
        pools.setPool(AGENT, EPOCH, 52_000_000 * ANTS, 1);
        uint256 hot = policy.effectiveStake(AGENT, EPOCH);
        assertEq(patient, 1_000_000 * ANTS);
        assertLt(hot, patient / 50); // about 19,000 ANTS
    }

    function testFuzz_stake_neverExceedsAmount(uint96 amount, uint8 lock, uint8 full) public {
        vm.assume(full != 0 && full <= 104 && lock <= 104);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(20_000, 1);
        g.fullCreditLockEpochs = full;
        vm.prank(owner);
        policy.setGuard(g);
        pools.setPool(AGENT, EPOCH, amount, lock);
        assertLe(policy.effectiveStake(AGENT, EPOCH), amount);
    }

    // ─── ramp ────────────────────────────────────────────────────────

    function test_ramp_newPoolStartsAtTheFloor() public {
        _enable(20_000, 500 * USD);
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104); // capacity $20,000
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }

    function test_ramp_growsFromPreviousEpochUpToCapacity() public {
        _enable(20_000, 500 * USD);
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104); // capacity $20,000
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD);
        assertEq(_limit(), 8_000 * USD);
        accounting.setUsage(EPOCH - 1, AGENT, 15_000 * USD);
        assertEq(_limit(), 20_000 * USD); // capacity binds
    }

    function test_ramp_unrewardedBurstDoesNotRaiseNextEpoch() public {
        _enable(20_000, 500 * USD);
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104);
        pools.setPool(AGENT, EPOCH + 1, 1_000_000 * ANTS, 104);
        (uint256 s,) = _points(1_000_000 * USD, 1_000_000 * USD);
        accounting.setUsage(EPOCH, AGENT, s);
        accounting.setEpoch(EPOCH + 1);
        accounting.setTotal(EPOCH, NET_USAGE);
        pools.setNetwork(EPOCH, NET_STAKE, 80);
        assertEq(_limit(), 1_000 * USD);
    }

    function test_ramp_scalesChargeThatCrossesLimit_andKeepsSideRatio() public {
        _enable(20_000, 1);
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD); // limit 2,000
        accounting.setUsage(EPOCH, AGENT, 1_900 * USD); // 100 left
        (uint256 s, uint256 b) = _points(600 * USD, 400 * USD); // seller side carries a bonus
        assertEq(s, 100 * USD);
        assertEq(b, (400 * USD * 100) / 600);
    }

    function test_ramp_mirrorsFirstRewardedEpochClamp() public {
        accounting.setFirstRewardedEpoch(EPOCH + 2);
        AntseedGrowthGuardPolicy p = new AntseedGrowthGuardPolicy(address(accounting), owner);
        vm.prank(owner);
        p.setGuard(_guard(20_000, 500 * USD));
        accounting.setTotal(EPOCH + 1, NET_USAGE);
        pools.setNetwork(EPOCH + 1, NET_STAKE, 80);
        pools.setPool(AGENT, EPOCH + 2, 1_000_000 * ANTS, 104);
        accounting.setUsage(EPOCH + 2, AGENT, 450 * USD);
        (uint256 limit, uint256 used) = p.usageLimit(seller);
        assertEq(used, 450 * USD);
        assertEq(limit, 500 * USD);
    }

    // ─── the bound: reward share <= capacity multiple x stake share ───

    /// An attacker holding a fifth of the network's stake pays itself unlimited usage every epoch.
    /// Honest pools run at the network average. Its share of rewarded usage settles at twice its
    /// stake share (the capacity multiple) and never goes beyond.
    function test_bound_attackerShareIsCappedByStakeShare() public {
        _enableCapacityOnly();
        uint256 honestStake = 4_000_000 * ANTS;
        uint256 attackerStake = 1_000_000 * ANTS; // 20% of the network
        uint256 honestUsage = 40_000 * USD; // $0.01 per honest ANTS
        uint256 lastNetworkUsage = honestUsage;
        uint256 attackerUsage;
        for (uint256 e = EPOCH; e < EPOCH + 60; ++e) {
            accounting.setEpoch(e);
            accounting.setTotal(e - 1, lastNetworkUsage);
            pools.setNetwork(e - 1, honestStake + attackerStake, 104);
            pools.setPool(AGENT, e, attackerStake, 104);
            (attackerUsage,) = _points(type(uint128).max, type(uint128).max);
            lastNetworkUsage = honestUsage + attackerUsage;
        }
        uint256 shareBps = (attackerUsage * 10_000) / (honestUsage + attackerUsage);
        assertLe(shareBps, 4_000); // 2 x 20%
        assertGe(shareBps, 3_950); // and it does reach the bound
    }

    // ─── capacity checkpoint ─────────────────────────────────────────

    function test_checkpoint_storesTheFigureAndSetGuardClearsIt() public {
        _enableCapacityOnly();
        assertEq(policy.checkpointCapacity(), 20_000);
        assertEq(policy.capacityCheckpoint(EPOCH), 20_001);
        // The stored figure is what settlements read, even if the inputs were to change.
        accounting.setTotal(EPOCH - 1, 2 * NET_USAGE);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000);
        // New parameters clear it.
        _enableCapacityOnly();
        assertEq(policy.capacityCheckpoint(EPOCH), 0);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 40_000);
    }

    // ─── flat pool weight ────────────────────────────────────────────

    function _register() internal returns (AntseedPointsPolicyRegistry policies) {
        policies = new AntseedPointsPolicyRegistry(address(this));
        policies.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(policies));
    }

    function test_flatWeight_returnsTheSameWeightForEveryPool() public {
        _register();
        _enable(20_000, 500 * USD);
        vm.prank(owner);
        policy.setFlatWeight(true);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), policy.FLAT_WEIGHT());
        assertEq(policy.poolWeight(AGENT + 1, EPOCH, 9e27), policy.FLAT_WEIGHT());
        assertEq(policy.poolWeight(AGENT, EPOCH, 0), 0);
    }

    function test_flatWeight_requiresTheGuardEnabled() public {
        _register();
        vm.prank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.GuardNotActive.selector);
        policy.setFlatWeight(true);
    }

    function test_flatWeight_requiresRegistrationAsAPointsModifier() public {
        _enable(20_000, 500 * USD);
        vm.prank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.GuardNotActive.selector);
        policy.setFlatWeight(true);
        // Registered in some registry the accounting contract does not use: still refused.
        AntseedPointsPolicyRegistry other = new AntseedPointsPolicyRegistry(address(this));
        other.registerPolicy(address(policy));
        vm.prank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.GuardNotActive.selector);
        policy.setFlatWeight(true);
    }

    function test_flatWeight_turnsOffWhenTheGuardIsDisabled() public {
        _register();
        _enable(20_000, 500 * USD);
        vm.startPrank(owner);
        policy.setFlatWeight(true);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(20_000, 500 * USD);
        g.enabled = false;
        policy.setGuard(g);
        vm.stopPrank();
        assertFalse(policy.flatWeight());
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    // ─── failure handling, fuzz ──────────────────────────────────────

    function test_failsOpenWhenAReadReverts() public {
        _enable(20_000, 500 * USD);
        accounting.setBroken(true);
        (uint256 s, uint256 b) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(b, 9_000 * USD);
    }

    function testFuzz_pointsNeverIncreaseOrExceedTheRoomLeft(
        uint128 sellerPoints,
        uint128 buyerPoints,
        uint64 previous,
        uint64 used,
        uint96 stakeAmount,
        uint8 lock,
        uint64 floorPoints
    ) public {
        vm.assume(floorPoints != 0 && lock <= 104);
        _enable(20_000, floorPoints);
        pools.setPool(AGENT, EPOCH, stakeAmount, lock);
        accounting.setUsage(EPOCH - 1, AGENT, previous);
        accounting.setUsage(EPOCH, AGENT, used);
        (uint256 limit,) = policy.usageLimit(seller);
        uint256 remaining = limit > used ? limit - used : 0;
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        assertLe(s, sellerPoints);
        assertLe(b, buyerPoints);
        assertLe(s, remaining);
        assertLe(b, remaining);
    }

    // ─── configuration and ownership ─────────────────────────────────

    function test_settersAreOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setGuard(_guard(20_000, 1));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setFlatWeight(false);
    }

    function test_setGuardRejectsOutOfRangeValues() public {
        vm.startPrank(owner);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(9_999, 1); // growth below 1x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g = _guard(1_000_001, 1); // growth above 100x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g = _guard(20_000, 1);
        g.capacityMultipleBps = 9_999;
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g = _guard(20_000, 1);
        g.fullCreditLockEpochs = 0;
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g.fullCreditLockEpochs = 105;
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g = _guard(20_000, 1);
        g.minCapacityPointsPerAnts = 10;
        g.maxCapacityPointsPerAnts = 9;
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        vm.stopPrank();
    }

    function test_enablingNeedsAFloorAndAMinimumCapacity() public {
        vm.startPrank(owner);
        AntseedGrowthGuardPolicy.Guard memory g = _guard(20_000, 0);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        g = _guard(20_000, 1);
        g.minCapacityPointsPerAnts = 0;
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setGuard(g);
        // Both are fine while the guard stays off.
        g.enabled = false;
        g.floorPoints = 0;
        policy.setGuard(g);
        vm.stopPrank();
    }

    function test_ownershipTransferIsTwoStep() public {
        address next = address(0xB0B);
        vm.prank(owner);
        policy.transferOwnership(next);
        assertEq(policy.owner(), owner);
        vm.prank(next);
        policy.acceptOwnership();
        assertEq(policy.owner(), next);
    }

    // ─── inside the real policy registry ─────────────────────────────

    function test_worksAsLastModifierInPolicyRegistry() public {
        AntseedPointsPolicyRegistry policies = _register();
        _enable(20_000, 500 * USD);
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 104);
        (uint256 s, uint256 b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }
}
