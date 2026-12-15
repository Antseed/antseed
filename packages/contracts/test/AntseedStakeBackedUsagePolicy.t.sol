// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";

/// Stand-in for AntseedSellerPools: stake per pool per epoch.
contract StakeBackedPoolsMock {
    mapping(address => uint256) public agentIdForSeller;
    mapping(uint256 => mapping(uint256 => uint256)) public poolActiveStakeAtEpoch;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    /// Replace a pool's stake with `amount` active from `epoch` for `lockEpochs` epochs.
    function setPool(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        for (uint256 e = 0; e < 200; ++e) {
            delete poolActiveStakeAtEpoch[agentId][e];
        }
        addStake(agentId, epoch, amount, lockEpochs);
    }

    /// Add `amount` active from `epoch` for `lockEpochs` epochs to what the pool has.
    function addStake(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) public {
        for (uint256 e = epoch; e < epoch + lockEpochs; ++e) {
            poolActiveStakeAtEpoch[agentId][e] += amount;
        }
    }
}

/// Stand-in for AntseedUsageAccounting: booked pool points per epoch.
contract StakeBackedAccountingMock {
    StakeBackedPoolsMock public sellerPools;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    mapping(uint256 => mapping(uint256 => uint256)) public agentPoolPointsByEpoch;

    constructor(StakeBackedPoolsMock pools) {
        sellerPools = pools;
    }

    function setEpoch(uint256 epoch) external {
        currentEpoch = epoch;
    }

    function setFirstRewardedEpoch(uint256 epoch) external {
        firstRewardedEpoch = epoch;
    }

    function setUsage(uint256 epoch, uint256 agentId, uint256 points) external {
        agentPoolPointsByEpoch[epoch][agentId] = points;
    }
}

contract AntseedStakeBackedUsagePolicyTest is Test {
    StakeBackedPoolsMock pools;
    StakeBackedAccountingMock accounting;
    AntseedStakeBackedUsagePolicy policy;

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;
    uint64 constant POINTS_PER_ANTS = 20_000; // $0.02 of usage per committed ANTS

    event ConfigSet(bool enabled, uint16 commitmentEpochs, uint128 maxCommittedStake, uint64 pointsPerAnts);

    function setUp() public {
        pools = new StakeBackedPoolsMock();
        accounting = new StakeBackedAccountingMock(pools);
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        // 1M ANTS locked well past the commitment: a $20,000 limit.
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 80);
        policy = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
    }

    function _config() internal pure returns (AntseedStakeBackedUsagePolicy.Config memory) {
        return AntseedStakeBackedUsagePolicy.Config({
            enabled: true, commitmentEpochs: 26, maxCommittedStake: 0, pointsPerAnts: POINTS_PER_ANTS
        });
    }

    function _apply(AntseedStakeBackedUsagePolicy.Config memory c) internal {
        vm.prank(owner);
        policy.setConfig(c);
    }

    function _enable() internal {
        _apply(_config());
    }

    function _points(uint256 sellerPoints, uint256 buyerPoints) internal view returns (uint256, uint256) {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    function _limit() internal view returns (uint256 limit) {
        (limit,) = policy.usageLimit(seller);
    }

    // ─── Off ────────────────────────────────────────────────────────

    function test_disabledByDefault_passesThrough() public view {
        (uint256 s, uint256 b) = _points(1e30, 1e30);
        assertEq(s, 1e30);
        assertEq(b, 1e30);
        assertEq(_limit(), type(uint256).max);
    }

    // ─── The limit ──────────────────────────────────────────────────

    function test_limitIsPointsPerAntsTimesCommittedStake() public {
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
        assertEq(_limit(), 20_000 * USD);
    }

    function test_underTheLimitPassesThrough() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(5_000 * USD, 5_000 * USD);
        assertEq(s, 5_000 * USD);
        assertEq(b, 5_000 * USD);
    }

    function test_overTheLimitIsCutToTheRoomLeft() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(10_000 * USD, 10_000 * USD);
        assertEq(s, 5_000 * USD);
        assertEq(b, 5_000 * USD);
    }

    function test_bothSidesShrinkByTheSameRatioSizedOnTheLargerSide() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(5_000 * USD, 10_000 * USD);
        assertEq(b, 5_000 * USD);
        assertEq(s, 2_500 * USD);
    }

    function test_atTheLimitNothingIsRewarded() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 25_000 * USD);
        (uint256 s, uint256 b) = _points(1, 1);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_noBuyerPointsWithoutSellerPoints() public {
        _enable();
        // An earlier modifier that zeroed only the seller side must not let buyers earn
        // without using up the pool's room.
        (uint256 s, uint256 b) = _points(0, 100 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_noBuyerPointsWhenTheSellerSideRoundsToZero() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 20_000 * USD - 50);
        // Room of 50: (1, 100) would clip to (0, 50) and book nothing.
        (uint256 s, uint256 b) = _points(1, 100);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_disabledPassesThroughUnequalSides() public view {
        (uint256 s, uint256 b) = _points(0, 100 * USD);
        assertEq(s, 0);
        assertEq(b, 100 * USD);
    }

    function test_usesTheFirstRewardedEpochBeforeItStarts() public {
        accounting.setFirstRewardedEpoch(EPOCH + 1);
        policy = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        pools.setPool(AGENT, EPOCH + 1, 500_000 * ANTS, 80);
        _enable();
        assertEq(_limit(), 10_000 * USD);
        accounting.setUsage(EPOCH + 1, AGENT, 10_000 * USD);
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
    }

    // ─── Committed stake ────────────────────────────────────────────

    function test_stakeEndingBeforeTheCommitmentDoesNotCount() public {
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 20); // ends 18 epochs from now
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
    }

    function test_committedStakeIsTheSmallerOfNowAndLater() public {
        // 300K more arrives later but is not active now; only the stake active at both counts.
        pools.addStake(AGENT, EPOCH + 1, 300_000 * ANTS, 80);
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
    }

    function test_zeroCommitmentCountsStakeActiveNow() public {
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 3);
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.commitmentEpochs = 0;
        _apply(c);
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
    }

    function test_maxCommittedStakeCapsTheLimit() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.maxCommittedStake = uint128(750_000 * ANTS);
        _apply(c);
        assertEq(policy.committedStake(AGENT, EPOCH), 750_000 * ANTS);
        assertEq(_limit(), 15_000 * USD);
        // A pool below the ceiling keeps its stake.
        pools.setPool(AGENT, EPOCH - 2, 500_000 * ANTS, 80);
        assertEq(_limit(), 10_000 * USD);
    }

    // ─── Owner settings ─────────────────────────────────────────────

    function test_setConfigStoresAndEmits() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        vm.expectEmit(address(policy));
        emit ConfigSet(true, 26, 0, POINTS_PER_ANTS);
        _apply(c);
        AntseedStakeBackedUsagePolicy.Config memory stored = policy.config();
        assertTrue(stored.enabled);
        assertEq(stored.commitmentEpochs, 26);
        assertEq(stored.pointsPerAnts, POINTS_PER_ANTS);
    }

    function test_changesApplyToTheNextSettlement() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.pointsPerAnts = 10_000; // $10,000 limit, already used
        _apply(c);
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
    }

    function test_rejectsCommitmentAtTheLongestLock() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.commitmentEpochs = 104;
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
    }

    function test_rejectsEnablingWithNoCapacity() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.pointsPerAnts = 0;
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        // Disabled with no capacity is fine.
        c.enabled = false;
        _apply(c);
    }

    function test_onlyOwnerCanSet() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setConfig(c);
    }

    function test_ownershipIsTwoStep() public {
        address next = address(0xB0B);
        vm.prank(owner);
        policy.transferOwnership(next);
        assertEq(policy.owner(), owner);
        vm.prank(next);
        policy.acceptOwnership();
        assertEq(policy.owner(), next);
    }

    function test_rejectsAccountingWithoutCode() public {
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidAddress.selector);
        new AntseedStakeBackedUsagePolicy(address(0x1234), owner);
    }

    // ─── Properties ─────────────────────────────────────────────────

    function testFuzz_neverBooksMoreThanTheRoom(uint256 used, uint256 sellerPoints, uint256 buyerPoints) public {
        _enable();
        used = bound(used, 0, 40_000 * USD);
        sellerPoints = bound(sellerPoints, 0, 1e30);
        buyerPoints = bound(buyerPoints, 0, 1e30);
        accounting.setUsage(EPOCH, AGENT, used);
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        uint256 room = used >= 20_000 * USD ? 0 : 20_000 * USD - used;
        assertLe(s, sellerPoints);
        assertLe(b, buyerPoints);
        assertLe(s, room);
        assertLe(b, room);
        if (s == 0) assertEq(b, 0);
    }

    function testFuzz_limitIsLinearInStakeBelowTheCeiling(uint256 stake) public {
        stake = bound(stake, 0, 1e30);
        pools.setPool(AGENT, EPOCH - 2, stake, 80);
        _enable();
        assertEq(_limit(), stake * POINTS_PER_ANTS / ANTS);
    }
}
