// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedGrowthGuardPolicy } from "../policies/AntseedGrowthGuardPolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";

contract GuardPoolsMock {
    mapping(address => uint256) public agentIdForSeller;
    mapping(uint256 => mapping(uint256 => uint256)) public power;
    bool public broken;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    function setPower(uint256 agentId, uint256 epoch, uint256 value) external {
        power[agentId][epoch] = value;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function poolWeightAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256) {
        require(!broken, "broken");
        return power[agentId][epoch];
    }
}

contract GuardAccountingMock {
    GuardPoolsMock public sellerPools;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    mapping(uint256 => mapping(uint256 => uint256)) public agentPoolPointsByEpoch;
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

    function setPoints(uint256 epoch, uint256 agentId, uint256 value) external {
        agentPoolPointsByEpoch[epoch][agentId] = value;
    }

    function setTotal(uint256 epoch, uint256 value) external {
        totalSellerPointsByEpoch[epoch] = value;
    }
}

contract GuardRevertingAccounting {
    function sellerPools() external pure returns (address) {
        revert("down");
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

    function _enableUsageRamp(uint32 growthBps, uint8 lookback, uint256 floorPoints, uint16 networkBps) internal {
        vm.prank(owner);
        policy.setUsageRamp(true, growthBps, lookback, floorPoints, networkBps);
    }

    function test_usageRamp_newPoolIsLimitedToFloor() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        // Out-of-the-blue $96k charge on a pool with no history: only the $500 floor earns points.
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);
    }

    function test_usageRamp_limitIsGrowthTimesBestEpochInWindow() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        accounting.setPoints(EPOCH - 1, AGENT, 1_000 * USD);
        accounting.setPoints(EPOCH - 3, AGENT, 4_000 * USD); // best in window
        accounting.setPoints(EPOCH - 5, AGENT, 90_000 * USD); // outside the window, ignored
        (uint256 limit, uint256 used, uint256 remaining) = policy.usageAllowance(seller);
        assertEq(limit, 8_000 * USD);
        assertEq(used, 0);
        assertEq(remaining, 8_000 * USD);
    }

    function test_usageRamp_passesThroughBelowLimit() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        accounting.setPoints(EPOCH - 1, AGENT, 1_000 * USD);
        accounting.setPoints(EPOCH, AGENT, 1_200 * USD);
        (uint256 s, uint256 b) = _points(300 * USD, 300 * USD);
        assertEq(s, 300 * USD);
        assertEq(b, 300 * USD);
    }

    function test_usageRamp_scalesChargeThatCrossesLimit_andKeepsSideRatio() public {
        _enableUsageRamp(20_000, 4, 0, 0);
        accounting.setPoints(EPOCH - 1, AGENT, 1_000 * USD); // limit 2,000
        accounting.setPoints(EPOCH, AGENT, 1_900 * USD); // 100 left
        // Seller side carries a +50% verification bonus from an earlier modifier.
        (uint256 s, uint256 b) = _points(600 * USD, 400 * USD);
        assertEq(s, 100 * USD);
        assertEq(b, (400 * USD * 100) / 600);
    }

    function test_usageRamp_zeroWhenLimitAlreadyUsed() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        accounting.setPoints(EPOCH, AGENT, 500 * USD);
        (uint256 s, uint256 b) = _points(10 * USD, 10 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_usageRamp_networkRelativeFloor() public {
        _enableUsageRamp(20_000, 4, 100 * USD, 100); // 1% of last epoch's network usage
        accounting.setTotal(EPOCH - 1, 32_000 * USD);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 320 * USD);
    }

    function test_usageRamp_unrewardedBurstDoesNotRaiseNextEpoch() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        // Epoch N: a $1M burst is offered; accounting records only what the policy let through.
        (uint256 s,) = _points(1_000_000 * USD, 1_000_000 * USD);
        accounting.setPoints(EPOCH, AGENT, s);
        // Epoch N+1: the limit grows from the rewarded $500, not from the $1M.
        accounting.setEpoch(EPOCH + 1);
        (uint256 limit,,) = policy.usageAllowance(seller);
        assertEq(limit, 1_000 * USD);
    }

    function test_usageRamp_rampTakesWeeksToReachNetworkScale() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        uint256 epoch = EPOCH;
        uint256 epochs;
        uint256 rewarded;
        while (rewarded < 96_000 * USD) {
            accounting.setEpoch(epoch);
            (rewarded,) = _points(10_000_000 * USD, 10_000_000 * USD); // always pushes as hard as possible
            accounting.setPoints(epoch, AGENT, rewarded);
            ++epoch;
            ++epochs;
        }
        assertEq(epochs, 9); // 500, 1k, 2k … 128k
    }

    function test_usageRamp_mirrorsFirstRewardedEpochClamp() public {
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        accounting.setFirstRewardedEpoch(EPOCH + 2);
        accounting.setPoints(EPOCH + 2, AGENT, 450 * USD);
        (, uint256 used, uint256 remaining) = policy.usageAllowance(seller);
        assertEq(used, 450 * USD);
        assertEq(remaining, 50 * USD);
    }

    function test_usageRamp_failsOpenWhenAccountingReadReverts() public {
        GuardRevertingAccounting bad = new GuardRevertingAccounting();
        AntseedGrowthGuardPolicy p = new AntseedGrowthGuardPolicy(address(bad), address(registry), owner);
        vm.prank(owner);
        p.setUsageRamp(true, 20_000, 4, 500 * USD, 0);
        (uint256 s, uint256 b) = p.points(bytes32(0), buyer, seller, 9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(b, 9_000 * USD);
    }

    function testFuzz_usageRamp_neverIncreasesAndNeverExceedsRoom(
        uint128 sellerPoints,
        uint128 buyerPoints,
        uint128 best,
        uint128 used,
        uint128 floorPoints
    ) public {
        _enableUsageRamp(20_000, 4, floorPoints, 0);
        accounting.setPoints(EPOCH - 1, AGENT, best);
        accounting.setPoints(EPOCH, AGENT, used);
        (uint256 limit,, uint256 remaining) = policy.usageAllowance(seller);
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        assertLe(s, sellerPoints);
        assertLe(b, buyerPoints);
        assertLe(s, remaining);
        assertLe(b, remaining);
        assertLe(uint256(used) + s, limit > used ? limit : used);
    }

    // ─── weight ramp ─────────────────────────────────────────────────

    function _enableWeightRamp(uint32 growthBps, uint8 lookback, uint256 floorWeight) internal {
        vm.prank(owner);
        policy.setWeightRamp(true, growthBps, lookback, floorWeight);
    }

    function test_weightRamp_newStakeCountsInGradually() public {
        _enableWeightRamp(10_000, 4, 0); // pure trailing average over 4 epochs
        uint256 full = 1_000_000e18 * 104; // 1M ANTS max-locked, held constant
        uint256[5] memory expected = [uint256(0), full / 4, full / 2, (full * 3) / 4, full];
        for (uint256 k = 0; k < 5; ++k) {
            uint256 epoch = EPOCH + k; // stake first has power in EPOCH
            pools.setPower(AGENT, epoch, full);
            assertEq(policy.poolWeight(AGENT, epoch, full), expected[k]);
        }
    }

    function test_weightRamp_floorGivesNewPoolsAStart() public {
        _enableWeightRamp(10_000, 4, 1_000e18 * 104);
        assertEq(policy.poolWeight(AGENT, EPOCH, 50_000e18 * 104), 1_000e18 * 104);
        // The floor never lifts a pool above its real power.
        assertEq(policy.poolWeight(AGENT, EPOCH, 10e18), 10e18);
    }

    function test_weightRamp_stablePoolIsUnaffected() public {
        _enableWeightRamp(10_000, 4, 0);
        // Power decays as locks run down, so the trailing average sits above the current value.
        for (uint256 i = 1; i <= 4; ++i) {
            pools.setPower(AGENT, EPOCH - i, (100 + i) * 1e24);
        }
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 100e24);
    }

    function test_weightRamp_hundredfoldStakeJumpIsCapped() public {
        _enableWeightRamp(20_000, 4, 0);
        for (uint256 i = 1; i <= 4; ++i) {
            pools.setPower(AGENT, EPOCH - i, 1e24);
        }
        assertEq(policy.poolWeight(AGENT, EPOCH, 100e24), 2e24);
    }

    function test_weightRamp_failsOpenWhenPoolsReadReverts() public {
        _enableWeightRamp(10_000, 4, 0);
        pools.setBroken(true);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
    }

    function testFuzz_weightRamp_neverAboveRawPower(uint128 power, uint128 p1, uint128 p2, uint128 floorWeight)
        public
    {
        _enableWeightRamp(20_000, 2, floorWeight);
        pools.setPower(AGENT, EPOCH - 1, p1);
        pools.setPower(AGENT, EPOCH - 2, p2);
        assertLe(policy.poolWeight(AGENT, EPOCH, power), power);
    }

    // ─── configuration and ownership ─────────────────────────────────

    function test_settersAreOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setSameSecondGuard(true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setUsageRamp(true, 20_000, 4, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setWeightRamp(true, 20_000, 4, 0);
    }

    function test_settersRejectOutOfRangeValues() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 9_999, 4, 0, 0); // growth below 1x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 1_000_001, 4, 0, 0); // growth above 100x
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 20_000, 0, 0, 0); // no lookback
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 20_000, 13, 0, 0); // lookback too long
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setUsageRamp(true, 20_000, 4, 0, 10_001); // network floor above 100%
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightRamp(true, 9_999, 4, 0);
        vm.expectRevert(AntseedGrowthGuardPolicy.InvalidValue.selector);
        policy.setWeightRamp(true, 20_000, 13, 0);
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
        _enableUsageRamp(20_000, 4, 500 * USD, 0);
        vm.prank(owner);
        policy.setSameSecondGuard(true);

        (uint256 s, uint256 b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 500 * USD);
        assertEq(b, 500 * USD);

        deposits.touch(buyer); // flash-loan shape: deposit and charge in the same second
        (s, b) = policies.points(bytes32(0), buyer, seller, 2_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }
}
