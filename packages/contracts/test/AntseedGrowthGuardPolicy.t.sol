// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedGrowthGuardPolicy } from "../policies/AntseedGrowthGuardPolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";

contract GuardPoolsMock {
    mapping(address => uint256) public agentIdForSeller;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }
}

/// Stand-in for AntseedUsageAccounting: records per-pool usage the way the real contract does
/// (points, and points x counted weight), so the guards can be driven across epochs.
contract GuardAccountingMock {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    GuardPoolsMock public sellerPools;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    mapping(uint256 => mapping(uint256 => SellerUsage)) internal _usage;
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

    function setUsage(uint256 epoch, uint256 agentId, uint256 points, uint256 weight) external {
        _usage[epoch][agentId] = SellerUsage(points, points * weight);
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
    uint256 constant ANTS = 104e18; // weight of 1 ANTS at max lock
    uint256 constant CAPACITY = 50_000; // 0.05 USDC of rewarded usage per ANTS at max lock

    function setUp() public {
        pools = new GuardPoolsMock();
        accounting = new GuardAccountingMock(pools);
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        policy = new AntseedGrowthGuardPolicy(address(accounting), owner);
    }

    function _points(uint256 sellerPoints, uint256 buyerPoints) internal view returns (uint256, uint256) {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    function _enableUsage(uint32 growthBps, uint256 floorPoints, uint256 capacity) internal {
        vm.prank(owner);
        policy.setUsageGuard(true, growthBps, floorPoints, capacity);
    }

    function _enableWeight(uint32 growthBps, uint256 floorWeight) internal {
        vm.prank(owner);
        policy.setWeightGuard(true, growthBps, floorWeight);
    }

    // ─── defaults ────────────────────────────────────────────────────

    function test_everythingDisabledByDefault_passesThrough() public view {
        (uint256 s, uint256 b) = _points(100 * USD, 100 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, 100 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function test_constructorRejectsNonContract() public {
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidAddress.selector);
        new AntseedGrowthGuardPolicy(address(0x1), owner);
    }

    function test_weightUnitMatchesMaxStakeEpochs() public view {
        assertEq(policy.WEIGHT_PER_ANTS_AT_MAX_LOCK(), 1e18 * 104);
    }

    // ─── usage guard: growth ─────────────────────────────────────────

    function test_usage_newPoolIsLimitedToFloor() public {
        _enableUsage(20_000, 500 * USD, 0);
        // A large charge on a pool with no history: only the floor earns points.
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }

    function test_usage_limitIsGrowthTimesPreviousEpoch() public {
        _enableUsage(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD, ANTS);
        accounting.setUsage(EPOCH - 2, AGENT, 90_000 * USD, ANTS); // older epochs are not read
        (uint256 limit, uint256 used, uint256 remaining) = policy.usageAllowance(seller);
        assertEq(limit, 8_000 * USD);
        assertEq(used, 0);
        assertEq(remaining, 8_000 * USD);
    }

    function test_usage_passesThroughBelowLimit() public {
        _enableUsage(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD, ANTS);
        accounting.setUsage(EPOCH, AGENT, 1_200 * USD, ANTS);
        (uint256 s, uint256 b) = _points(300 * USD, 300 * USD);
        assertEq(s, 300 * USD);
        assertEq(b, 300 * USD);
    }

    function test_usage_scalesChargeThatCrossesLimit_andKeepsSideRatio() public {
        _enableUsage(20_000, 1, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD, ANTS); // limit 2,000
        accounting.setUsage(EPOCH, AGENT, 1_900 * USD, ANTS); // 100 left
        // Seller side carries a bonus from an earlier modifier.
        (uint256 s, uint256 b) = _points(600 * USD, 400 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, (400 * USD * 100) / 600);
    }

    function test_usage_zeroWhenLimitAlreadyUsed() public {
        _enableUsage(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH, AGENT, 500 * USD, ANTS);
        (uint256 s, uint256 b) = _points(10 * USD, 10 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_usage_unrewardedBurstDoesNotRaiseNextEpoch() public {
        _enableUsage(20_000, 500 * USD, 0);
        // Epoch N: a large burst is offered; accounting records only what the policy let through.
        (uint256 s,) = _points(1_000_000 * USD, 1_000_000 * USD);
        accounting.setUsage(EPOCH, AGENT, s, ANTS);
        // Epoch N+1: the limit grows from the rewarded 500, not from the burst.
        accounting.setEpoch(EPOCH + 1);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 1_000 * USD);
    }

    function test_usage_quietEpochRestartsFromFloor() public {
        _enableUsage(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 2, AGENT, 50_000 * USD, ANTS);
        // No usage recorded in EPOCH - 1.
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 500 * USD);
    }

    function test_usage_bootstrapsFromAnEmptyLedger() public {
        _enableUsage(20_000, 500 * USD, CAPACITY);
        _enableWeight(20_000, 10_000 * ANTS);
        uint256 realPower = 1_000_000 * ANTS;
        // Epoch 1 of a brand-new pool: floors apply, and it earns its first points.
        uint256 counted = policy.poolWeight(AGENT, EPOCH, realPower);
        (uint256 s,) = _points(5_000 * USD, 5_000 * USD);
        assertEq(counted, 10_000 * ANTS);
        assertEq(s, 500 * USD);
        accounting.setUsage(EPOCH, AGENT, s, counted);
        // Epoch 2: both limits have moved up from what was recorded.
        accounting.setEpoch(EPOCH + 1);
        assertEq(policy.poolWeight(AGENT, EPOCH + 1, realPower), 20_000 * ANTS);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 500 * USD); // capacity on 10,000 counted ANTS is exactly the floor
    }

    function test_usage_mirrorsFirstRewardedEpochClamp() public {
        accounting.setFirstRewardedEpoch(EPOCH + 2);
        AntseedGrowthGuardPolicy p = new AntseedGrowthGuardPolicy(address(accounting), owner);
        vm.prank(owner);
        p.setUsageGuard(true, 20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH + 2, AGENT, 450 * USD, ANTS);
        (, uint256 used, uint256 remaining) = p.usageAllowance(seller);
        assertEq(used, 450 * USD);
        assertEq(remaining, 50 * USD);
    }

    function test_usage_failsOpenWhenAccountingReadReverts() public {
        _enableUsage(20_000, 500 * USD, CAPACITY);
        accounting.setBroken(true);
        (uint256 s, uint256 b) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(b, 9_000 * USD);
    }

    // ─── usage guard: capacity ───────────────────────────────────────

    function test_capacity_limitsRewardedUsageToStake() public {
        _enableUsage(100_000, 500 * USD, CAPACITY); // growth 10x so capacity is what binds
        // Counted at 100,000 ANTS last epoch: rewarded for at most $5,000 this epoch.
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD, 100_000 * ANTS);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 5_000 * USD);
    }

    function test_capacity_growthStillBindsWhenLower() public {
        _enableUsage(20_000, 500 * USD, CAPACITY);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD, 1_000_000 * ANTS); // capacity $50,000
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 2_000 * USD);
    }

    function test_capacity_zeroDisablesIt() public {
        _enableUsage(100_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD, 1 * ANTS);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 40_000 * USD);
    }

    function test_capacity_floorStillAppliesToTinyStake() public {
        _enableUsage(20_000, 500 * USD, CAPACITY);
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD, 100 * ANTS); // capacity $5
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 500 * USD);
    }

    function test_capacity_splittingStakeAcrossPoolsGainsNothing() public {
        _enableUsage(1_000_000, 1, CAPACITY); // only capacity binds
        uint256 stake = 1_000_000 * ANTS;
        accounting.setUsage(EPOCH - 1, AGENT, 1_000_000 * USD, stake);
        (uint256 whole,,) = policy.usageAllowance(seller);
        // The same stake split over 10 pools: each gets a tenth of the capacity.
        uint256 split;
        for (uint256 i = 1; i <= 10; ++i) {
            address s = address(uint160(0x9000 + i));
            pools.setAgent(s, 100 + i);
            accounting.setUsage(EPOCH - 1, 100 + i, 1_000_000 * USD, stake / 10);
            (uint256 part,,) = policy.usageAllowance(s);
            split += part;
        }
        assertEq(split, whole);
        assertEq(whole, 50_000 * USD);
    }

    function testFuzz_usage_neverIncreasesAndNeverExceedsRoom(
        uint128 sellerPoints,
        uint128 buyerPoints,
        uint64 previous,
        uint64 used,
        uint64 prevWeight,
        uint64 capacity,
        uint128 floorPoints
    ) public {
        vm.assume(floorPoints != 0);
        _enableUsage(20_000, floorPoints, capacity);
        accounting.setUsage(EPOCH - 1, AGENT, previous, prevWeight);
        accounting.setUsage(EPOCH, AGENT, used, 1);
        (uint256 limit,, uint256 remaining) = policy.usageAllowance(seller);
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        assertLe(s, sellerPoints);
        assertLe(b, buyerPoints);
        assertLe(s, remaining);
        assertLe(b, remaining);
        assertLe(uint256(used) + s, limit > used ? limit : used);
        assertGe(limit, floorPoints);
    }

    // ─── weight guard ────────────────────────────────────────────────

    function test_weight_newStakeCountsInGradually() public {
        uint256 floor = 1_000 * ANTS;
        uint256 full = 64_000 * ANTS; // the pool's real power, held constant
        _enableWeight(20_000, floor);
        // Each epoch the pool is counted at what the policy allows, and accounting records that.
        uint256[8] memory expected = [floor, floor * 2, floor * 4, floor * 8, floor * 16, floor * 32, full, full];
        for (uint256 k = 0; k < 8; ++k) {
            uint256 epoch = EPOCH + k;
            uint256 counted = policy.poolWeight(AGENT, epoch, full);
            assertEq(counted, expected[k]);
            accounting.setUsage(epoch, AGENT, 100 * USD, counted);
        }
    }

    function test_weight_floorNeverLiftsAPoolAboveItsRealPower() public {
        _enableWeight(20_000, 1_000 * ANTS);
        assertEq(policy.poolWeight(AGENT, EPOCH, 10e18), 10e18);
    }

    function test_weight_stablePoolIsUnaffected() public {
        _enableWeight(10_000, 1);
        // Power decays as locks run down, so last epoch's counted weight sits above this epoch's.
        accounting.setUsage(EPOCH - 1, AGENT, 5_000 * USD, 101e24);
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 100e24);
    }

    function test_weight_hundredfoldStakeJumpIsCapped() public {
        _enableWeight(20_000, 1);
        accounting.setUsage(EPOCH - 1, AGENT, 5_000 * USD, 1e24);
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 2e24);
    }

    function test_weight_idleEpochDoesNotUnlockFullWeight() public {
        uint256 floor = 1_000 * ANTS;
        _enableWeight(20_000, floor);
        // A pool that staked heavily and recorded no usage last epoch still starts from the floor.
        assertEq(policy.poolWeight(AGENT, EPOCH, 1_000_000 * ANTS), floor);
    }

    function test_weight_failsOpenWhenAccountingReadReverts() public {
        _enableWeight(20_000, 1);
        accounting.setBroken(true);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function testFuzz_weight_neverAboveRawPower(uint128 power, uint64 prevPoints, uint128 prevWeight, uint128 floor)
        public
    {
        vm.assume(floor != 0);
        _enableWeight(20_000, floor);
        accounting.setUsage(EPOCH - 1, AGENT, prevPoints, prevWeight);
        assertLe(policy.poolWeight(AGENT, EPOCH, power), power);
    }

    // ─── configuration and ownership ─────────────────────────────────

    function test_settersAreOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setUsageGuard(true, 20_000, 1, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setWeightGuard(true, 20_000, 1);
    }

    function test_settersRejectOutOfRangeGrowth() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageGuard(true, 9_999, 1, 0); // growth below 1x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageGuard(true, 1_000_001, 1, 0); // growth above 100x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightGuard(true, 9_999, 1);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightGuard(true, 1_000_001, 1);
        vm.stopPrank();
    }

    function test_enablingWithoutAFloorIsRefused() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageGuard(true, 20_000, 0, CAPACITY);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightGuard(true, 20_000, 0);
        // A zero floor is fine while the guard stays off.
        policy.setUsageGuard(false, 20_000, 0, CAPACITY);
        policy.setWeightGuard(false, 20_000, 0);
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
        AntseedPointsPolicyRegistry policies = new AntseedPointsPolicyRegistry(address(this));
        policies.registerPolicy(address(policy));
        _enableUsage(20_000, 500 * USD, CAPACITY);
        (uint256 s, uint256 b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }
}
