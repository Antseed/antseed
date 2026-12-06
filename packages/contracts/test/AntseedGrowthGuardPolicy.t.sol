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
/// (points, and points x counted weight), so the ramps can be driven across epochs.
contract GuardAccountingMock {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    GuardPoolsMock public sellerPools;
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

    function setUsage(uint256 epoch, uint256 agentId, uint256 points, uint256 weight) external {
        _usage[epoch][agentId] = SellerUsage(points, points * weight);
    }

    function setTotal(uint256 epoch, uint256 value) external {
        totalSellerPointsByEpoch[epoch] = value;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (SellerUsage memory) {
        require(!broken, "broken");
        return _usage[epoch][agentId];
    }
}

contract GuardDepositsMock {
    mapping(address => uint256) public lastActivityAt;

    function touch(address buyer) external {
        lastActivityAt[buyer] = block.timestamp;
    }

    function buyers(address buyer) external view returns (uint256, uint256, uint256, uint256, address, uint256) {
        return (0, 0, lastActivityAt[buyer], 0, address(0), 0);
    }
}

contract GuardRegistryMock {
    address public deposits;

    function setDeposits(address value) external {
        deposits = value;
    }
}

contract AntseedGrowthGuardPolicyTest is Test {
    GuardPoolsMock pools;
    GuardAccountingMock accounting;
    GuardDepositsMock deposits;
    GuardRegistryMock registry;
    AntseedGrowthGuardPolicy policy;

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant W = 1e24; // an arbitrary pool weight

    function setUp() public {
        vm.warp(1_800_000_000);
        pools = new GuardPoolsMock();
        accounting = new GuardAccountingMock(pools);
        deposits = new GuardDepositsMock();
        registry = new GuardRegistryMock();
        registry.setDeposits(address(deposits));
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        policy = new AntseedGrowthGuardPolicy(address(accounting), address(registry), owner);
    }

    function _points(uint256 sellerPoints, uint256 buyerPoints) internal view returns (uint256, uint256) {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    // ─── defaults ────────────────────────────────────────────────────

    function test_everythingDisabledByDefault_passesThrough() public {
        deposits.touch(buyer);
        (uint256 s, uint256 b) = _points(100 * USD, 100 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, 100 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function test_constructorRejectsNonContracts() public {
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidAddress.selector);
        new AntseedGrowthGuardPolicy(address(0x1), address(registry), owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidAddress.selector);
        new AntseedGrowthGuardPolicy(address(accounting), address(0x1), owner);
    }

    // ─── same-second guard ───────────────────────────────────────────

    function test_sameSecond_zeroesPointsWhenBuyerTouchedThisSecond() public {
        vm.prank(owner);
        policy.setSameSecondGuard(true);
        deposits.touch(buyer);
        (uint256 s, uint256 b) = _points(500 * USD, 500 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_sameSecond_allowsPointsOneSecondLater() public {
        vm.prank(owner);
        policy.setSameSecondGuard(true);
        deposits.touch(buyer);
        vm.warp(block.timestamp + 1);
        (uint256 s, uint256 b) = _points(500 * USD, 500 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }

    function test_sameSecond_failsOpenWhenDepositsUnset() public {
        vm.prank(owner);
        policy.setSameSecondGuard(true);
        registry.setDeposits(address(0));
        (uint256 s,) = _points(500 * USD, 500 * USD);
        assertEq(s, 500 * USD);
    }

    // ─── usage ramp ──────────────────────────────────────────────────

    function _enableUsageRamp(uint32 growthBps, uint256 floorPoints, uint16 networkBps) internal {
        vm.prank(owner);
        policy.setUsageRamp(true, growthBps, floorPoints, networkBps);
    }

    function test_usageRamp_newPoolIsLimitedToFloor() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        // A large charge on a pool with no history: only the floor earns points.
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }

    function test_usageRamp_limitIsGrowthTimesPreviousEpoch() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 4_000 * USD, W);
        accounting.setUsage(EPOCH - 2, AGENT, 90_000 * USD, W); // older epochs are not read
        (uint256 limit, uint256 used, uint256 remaining) = policy.usageAllowance(seller);
        assertEq(limit, 8_000 * USD);
        assertEq(used, 0);
        assertEq(remaining, 8_000 * USD);
    }

    function test_usageRamp_passesThroughBelowLimit() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD, W);
        accounting.setUsage(EPOCH, AGENT, 1_200 * USD, W);
        (uint256 s, uint256 b) = _points(300 * USD, 300 * USD);
        assertEq(s, 300 * USD);
        assertEq(b, 300 * USD);
    }

    function test_usageRamp_scalesChargeThatCrossesLimit_andKeepsSideRatio() public {
        _enableUsageRamp(20_000, 0, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 1_000 * USD, W); // limit 2,000
        accounting.setUsage(EPOCH, AGENT, 1_900 * USD, W); // 100 left
        // Seller side carries a bonus from an earlier modifier.
        (uint256 s, uint256 b) = _points(600 * USD, 400 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, (400 * USD * 100) / 600);
    }

    function test_usageRamp_zeroWhenLimitAlreadyUsed() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH, AGENT, 500 * USD, W);
        (uint256 s, uint256 b) = _points(10 * USD, 10 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_usageRamp_networkRelativeFloor() public {
        _enableUsageRamp(20_000, 100 * USD, 100); // 1% of last epoch's network usage
        accounting.setTotal(EPOCH - 1, 32_000 * USD);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 320 * USD);
    }

    function test_usageRamp_unrewardedBurstDoesNotRaiseNextEpoch() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        // Epoch N: a large burst is offered; accounting records only what the policy let through.
        (uint256 s,) = _points(1_000_000 * USD, 1_000_000 * USD);
        accounting.setUsage(EPOCH, AGENT, s, W);
        // Epoch N+1: the limit grows from the rewarded 500, not from the burst.
        accounting.setEpoch(EPOCH + 1);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 1_000 * USD);
    }

    function test_usageRamp_rampTakesWeeksToReachNetworkScale() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        uint256 epoch = EPOCH;
        uint256 epochs;
        uint256 rewarded;
        while (rewarded < 96_000 * USD) {
            accounting.setEpoch(epoch);
            (rewarded,) = _points(10_000_000 * USD, 10_000_000 * USD); // always pushes as hard as possible
            accounting.setUsage(epoch, AGENT, rewarded, W);
            ++epoch;
            ++epochs;
        }
        assertEq(epochs, 9); // 500, 1k, 2k … 128k
    }

    function test_usageRamp_quietEpochRestartsFromFloor() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH - 2, AGENT, 50_000 * USD, W);
        // No usage recorded in EPOCH - 1.
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 500 * USD);
    }

    function test_usageRamp_mirrorsFirstRewardedEpochClamp() public {
        accounting.setFirstRewardedEpoch(EPOCH + 2);
        AntseedGrowthGuardPolicy p = new AntseedGrowthGuardPolicy(address(accounting), address(registry), owner);
        vm.prank(owner);
        p.setUsageRamp(true, 20_000, 500 * USD, 0);
        accounting.setUsage(EPOCH + 2, AGENT, 450 * USD, W);
        (, uint256 used, uint256 remaining) = p.usageAllowance(seller);
        assertEq(used, 450 * USD);
        assertEq(remaining, 50 * USD);
    }

    function test_usageRamp_failsOpenWhenAccountingReadReverts() public {
        _enableUsageRamp(20_000, 500 * USD, 0);
        accounting.setBroken(true);
        (uint256 s, uint256 b) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(b, 9_000 * USD);
    }

    function testFuzz_usageRamp_neverIncreasesAndNeverExceedsRoom(
        uint128 sellerPoints,
        uint128 buyerPoints,
        uint64 previous,
        uint64 used,
        uint128 floorPoints
    ) public {
        _enableUsageRamp(20_000, floorPoints, 0);
        accounting.setUsage(EPOCH - 1, AGENT, previous, 1);
        accounting.setUsage(EPOCH, AGENT, used, 1);
        (uint256 limit,, uint256 remaining) = policy.usageAllowance(seller);
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        assertLe(s, sellerPoints);
        assertLe(b, buyerPoints);
        assertLe(s, remaining);
        assertLe(b, remaining);
        assertLe(uint256(used) + s, limit > used ? limit : used);
    }

    // ─── weight ramp ─────────────────────────────────────────────────

    function _enableWeightRamp(uint32 growthBps, uint256 floorWeight) internal {
        vm.prank(owner);
        policy.setWeightRamp(true, growthBps, floorWeight);
    }

    function test_weightRamp_newStakeCountsInGradually() public {
        uint256 floor = 1_000e18 * 104; // 1,000 ANTS at max lock
        uint256 full = 64_000e18 * 104; // the pool's real power, held constant
        _enableWeightRamp(20_000, floor);
        // Each epoch the pool is counted at what the policy allows, and accounting records that.
        uint256[8] memory expected = [floor, floor * 2, floor * 4, floor * 8, floor * 16, floor * 32, full, full];
        for (uint256 k = 0; k < 8; ++k) {
            uint256 epoch = EPOCH + k;
            uint256 counted = policy.poolWeight(AGENT, epoch, full);
            assertEq(counted, expected[k]);
            accounting.setUsage(epoch, AGENT, 100 * USD, counted);
        }
    }

    function test_weightRamp_floorNeverLiftsAPoolAboveItsRealPower() public {
        _enableWeightRamp(20_000, 1_000e18 * 104);
        assertEq(policy.poolWeight(AGENT, EPOCH, 10e18), 10e18);
    }

    function test_weightRamp_stablePoolIsUnaffected() public {
        _enableWeightRamp(10_000, 0);
        // Power decays as locks run down, so last epoch's counted weight sits above this epoch's.
        accounting.setUsage(EPOCH - 1, AGENT, 5_000 * USD, 101e24);
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 100e24);
    }

    function test_weightRamp_hundredfoldStakeJumpIsCapped() public {
        _enableWeightRamp(20_000, 0);
        accounting.setUsage(EPOCH - 1, AGENT, 5_000 * USD, 1e24);
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 2e24);
    }

    function test_weightRamp_idleEpochDoesNotUnlockFullWeight() public {
        uint256 floor = 1_000e18 * 104;
        _enableWeightRamp(20_000, floor);
        // A pool that staked heavily and recorded no usage last epoch still starts from the floor.
        assertEq(policy.poolWeight(AGENT, EPOCH, 1_000_000e18 * 104), floor);
    }

    function test_weightRamp_failsOpenWhenAccountingReadReverts() public {
        _enableWeightRamp(20_000, 0);
        accounting.setBroken(true);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function testFuzz_weightRamp_neverAboveRawPower(uint128 power, uint64 prevPoints, uint128 prevWeight, uint128 floor)
        public
    {
        _enableWeightRamp(20_000, floor);
        accounting.setUsage(EPOCH - 1, AGENT, prevPoints, prevWeight);
        assertLe(policy.poolWeight(AGENT, EPOCH, power), power);
    }

    // ─── configuration and ownership ─────────────────────────────────

    function test_settersAreOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setSameSecondGuard(true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setUsageRamp(true, 20_000, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setWeightRamp(true, 20_000, 0);
    }

    function test_settersRejectOutOfRangeValues() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 9_999, 0, 0); // growth below 1x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 1_000_001, 0, 0); // growth above 100x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 20_000, 0, 10_001); // network floor above 100%
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightRamp(true, 9_999, 0);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightRamp(true, 1_000_001, 0);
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
        _enableUsageRamp(20_000, 500 * USD, 0);
        vm.prank(owner);
        policy.setSameSecondGuard(true);

        (uint256 s, uint256 b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);

        deposits.touch(buyer); // deposit and charge in the same second
        (s, b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }
}
