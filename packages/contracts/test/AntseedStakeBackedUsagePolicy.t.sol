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

    function subStake(uint256 agentId, uint256 epoch, uint256 amount) external {
        poolActiveStakeAtEpoch[agentId][epoch] -= amount;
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
    address public pointsPolicy;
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

    function setPointsPolicy(address policy) external {
        pointsPolicy = policy;
    }

    function setUsage(uint256 epoch, uint256 agentId, uint256 points) external {
        agentPoolPointsByEpoch[epoch][agentId] = points;
    }
}

/// Stand-in for AntseedPointsPolicyRegistry: the ordered list of modifiers.
contract PolicyListMock {
    address[] internal _policies;

    function set(address[] calldata list) external {
        _policies = list;
    }

    function policyCount() external view returns (uint256) {
        return _policies.length;
    }

    function policyAt(uint256 index) external view returns (address) {
        return _policies[index];
    }
}

contract AntseedStakeBackedUsagePolicyTest is Test {
    StakeBackedPoolsMock pools;
    StakeBackedAccountingMock accounting;
    PolicyListMock registry;
    AntseedStakeBackedUsagePolicy policy;

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;
    uint256 constant POINTS_PER_ANTS = 20_000; // $0.02 of usage per staked ANTS

    event PointsPerAntsSet(uint256 pointsPerAnts);

    function setUp() public {
        pools = new StakeBackedPoolsMock();
        accounting = new StakeBackedAccountingMock(pools);
        registry = new PolicyListMock();
        accounting.setPointsPolicy(address(registry));
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        // 1M ANTS active now and through the commitment window: a $20,000 cap.
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 80);
        _deploy();
    }

    function _deploy() internal {
        policy = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        _order(address(0xBEEF), address(policy));
    }

    function _order(address first, address second) internal {
        address[] memory list = new address[](2);
        list[0] = first;
        list[1] = second;
        registry.set(list);
    }

    function _set(uint256 pointsPerAnts) internal {
        vm.prank(owner);
        policy.setPointsPerAnts(pointsPerAnts);
    }

    function _enable() internal {
        _set(POINTS_PER_ANTS);
    }

    function _points(uint256 sellerPoints, uint256 buyerPoints) internal view returns (uint256, uint256) {
        return policy.points(bytes32(0), buyer, seller, sellerPoints, buyerPoints);
    }

    function _cap() internal view returns (uint256 cap) {
        (cap,) = policy.pointsCap(seller);
    }

    // ─── Off ────────────────────────────────────────────────────────

    function test_offByDefault_passesThrough() public view {
        (uint256 s, uint256 b) = _points(1e30, 1e30);
        assertEq(s, 1e30);
        assertEq(b, 1e30);
        assertEq(_cap(), type(uint256).max);
    }

    function test_offPassesThroughUnequalSides() public view {
        (uint256 s, uint256 b) = _points(0, 100 * USD);
        assertEq(s, 0);
        assertEq(b, 100 * USD);
    }

    function test_offDoesNotCheckItsPlace() public {
        _order(address(policy), address(0xBEEF));
        (uint256 s,) = _points(1, 1);
        assertEq(s, 1);
    }

    // ─── The cap ────────────────────────────────────────────────────

    function test_capIsPointsPerAntsTimesActiveStake() public {
        _enable();
        assertEq(_cap(), 20_000 * USD);
    }

    function test_underTheCapPassesThrough() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(5_000 * USD, 5_000 * USD);
        assertEq(s, 5_000 * USD);
        assertEq(b, 5_000 * USD);
    }

    function test_overTheCapIsCutToTheRoomLeft() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(10_000 * USD, 10_000 * USD);
        assertEq(s, 5_000 * USD);
        assertEq(b, 5_000 * USD);
    }

    function test_buyerPointsNeverExceedSellerPoints() public {
        _enable();
        (uint256 s, uint256 b) = _points(1_000 * USD, 3_000 * USD);
        assertEq(s, 1_000 * USD);
        assertEq(b, 1_000 * USD);
        // Fewer buyer points than seller points stay as they are.
        (s, b) = _points(1_000 * USD, 400 * USD);
        assertEq(s, 1_000 * USD);
        assertEq(b, 400 * USD);
    }

    function test_atTheCapNothingIsRewarded() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 25_000 * USD);
        (uint256 s, uint256 b) = _points(1, 1);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_noBuyerPointsWithoutSellerPoints() public {
        _enable();
        (uint256 s, uint256 b) = _points(0, 100 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_noStakeNoPoints() public {
        pools.setPool(AGENT, EPOCH, 0, 0);
        _enable();
        assertEq(_cap(), 0);
        (uint256 s, uint256 b) = _points(1, 1);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_usesTheFirstRewardedEpochBeforeItStarts() public {
        accounting.setFirstRewardedEpoch(EPOCH + 1);
        _deploy();
        pools.setPool(AGENT, EPOCH + 1, 500_000 * ANTS, 80);
        _enable();
        assertEq(_cap(), 10_000 * USD);
        accounting.setUsage(EPOCH + 1, AGENT, 10_000 * USD);
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
    }

    // ─── Committed stake ────────────────────────────────────────────

    function test_stakeMustCoverTheCommitmentWindow() public {
        _enable();
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 12); // active through EPOCH + 9
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        assertEq(_cap(), 0);
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 13); // active through EPOCH + 10
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
    }

    function test_committedStakeIsTheLowestInTheWindow() public {
        _enable();
        // A dip anywhere in the window sets the figure, and a short burst adds nothing.
        pools.addStake(AGENT, EPOCH, 5_000_000 * ANTS, 3);
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
        pools.setPool(AGENT, EPOCH - 2, 1_000_000 * ANTS, 80);
        // Remove 400K in one epoch inside the window.
        pools.subStake(AGENT, EPOCH + 5, 400_000 * ANTS);
        assertEq(policy.committedStake(AGENT, EPOCH), 600_000 * ANTS);
    }

    function test_stakeArrivingLaterDoesNotCountYet() public {
        pools.setPool(AGENT, EPOCH + 1, 1_000_000 * ANTS, 80);
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
    }

    // ─── Place in the chain ─────────────────────────────────────────

    function test_revertsWhenNotTheLastModifier() public {
        _enable();
        _order(address(policy), address(0xBEEF));
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastModifier.selector);
        _points(1, 1);
    }

    function test_revertsWhenNotRegistered() public {
        _enable();
        registry.set(new address[](0));
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastModifier.selector);
        _points(1, 1);
    }

    // ─── Owner settings ─────────────────────────────────────────────

    function test_setPointsPerAntsStoresAndEmits() public {
        vm.expectEmit(address(policy));
        emit PointsPerAntsSet(POINTS_PER_ANTS);
        _enable();
        assertEq(policy.pointsPerAnts(), POINTS_PER_ANTS);
    }

    function test_changesApplyToTheNextSettlement() public {
        _enable();
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        _set(10_000); // $10,000 cap, already used
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
        _set(0); // off
        (s,) = _points(1, 1);
        assertEq(s, 1);
    }

    function test_onlyOwnerCanSet() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setPointsPerAnts(1);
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
        assertLe(s, room);
        assertLe(b, s);
        assertEq(b, buyerPoints < s ? buyerPoints : s);
    }

    function testFuzz_capIsLinearInStake(uint256 stake) public {
        stake = bound(stake, 0, 1e30);
        pools.setPool(AGENT, EPOCH - 2, stake, 80);
        _enable();
        assertEq(_cap(), stake * POINTS_PER_ANTS / ANTS);
    }
}
