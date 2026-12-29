// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { MockPointsModifier } from "./mocks/MockPointsModifier.sol";

/// Stand-in for AntseedSellerPools: stake and power (stake x epochs left) per pool per epoch.
contract StakeBackedPoolsMock {
    uint256 public MAX_STAKE_EPOCHS = 104;
    mapping(address => uint256) public agentIdForSeller;

    function setMaxStakeEpochs(uint256 maxStakeEpochs) external {
        MAX_STAKE_EPOCHS = maxStakeEpochs;
    }
    mapping(uint256 => mapping(uint256 => uint256)) public poolActiveStakeAtEpoch;
    mapping(uint256 => mapping(uint256 => uint256)) public poolWeightAtEpoch;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    /// Add `amount` active from `epoch` for `lockEpochs` epochs to what the pool has.
    function addStake(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) public {
        uint256 end = epoch + lockEpochs;
        for (uint256 e = epoch; e < end; ++e) {
            poolActiveStakeAtEpoch[agentId][e] += amount;
            poolWeightAtEpoch[agentId][e] += amount * (end - e);
        }
    }
}

/// Stand-in for AntseedUsageAccounting: booked pool points per epoch.
contract StakeBackedAccountingMock {
    StakeBackedPoolsMock public sellerPools;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    address public pointsPolicy;
    address public poolWeightPolicy;
    mapping(uint256 => mapping(uint256 => uint256)) public agentPoolPointsByEpoch;

    function setSellerPools(StakeBackedPoolsMock pools) external {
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

    function setPoolWeightPolicy(address policy) external {
        poolWeightPolicy = policy;
    }

    function setUsage(uint256 epoch, uint256 agentId, uint256 points) external {
        agentPoolPointsByEpoch[epoch][agentId] = points;
    }
}

contract AntseedStakeBackedUsagePolicyTest is Test {
    StakeBackedPoolsMock pools;
    StakeBackedAccountingMock accounting;
    AntseedStakeBackedUsagePolicy policy;
    address neutral; // an earlier modifier that leaves points as they are

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;
    uint256 constant POINTS_PER_ANTS = 20_000; // $0.02 of usage per staked ANTS

    function setUp() public {
        accounting = new StakeBackedAccountingMock();
        accounting.setEpoch(EPOCH);
        neutral = address(new MockPointsModifier(10_000, 10_000, false));
        // 1M ANTS at max lock: a $20,000 cap.
        _setPool(EPOCH, 1_000_000 * ANTS, 104);
        _deploy();
    }

    /// Give the pool only `amount` active from `epoch` for `lockEpochs` epochs, on a fresh mock.
    function _setPool(uint256 epoch, uint256 amount, uint256 lockEpochs) internal {
        pools = new StakeBackedPoolsMock();
        pools.setAgent(seller, AGENT);
        pools.addStake(AGENT, epoch, amount, lockEpochs);
        accounting.setSellerPools(pools);
    }

    /// The policy under test; a later version of the policy runs these tests by overriding it.
    function _newPolicy() internal virtual returns (AntseedStakeBackedUsagePolicy) {
        return new AntseedStakeBackedUsagePolicy(address(accounting), owner);
    }

    function _deploy() internal {
        policy = _newPolicy();
        _order(neutral, address(policy));
    }

    function _order(address first, address second) internal {
        address[] memory list = new address[](2);
        list[0] = first;
        list[1] = second;
        _setPolicies(list);
    }

    /// Install a real points policy registry holding `list`, in order.
    function _setPolicies(address[] memory list) internal {
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        for (uint256 i = 0; i < list.length; ++i) {
            registry.registerPolicy(list[i]);
        }
        accounting.setPointsPolicy(address(registry));
    }

    function _set(uint256 pointsPerAnts) internal {
        vm.prank(owner);
        policy.setPointsPerAnts(pointsPerAnts);
    }

    function _enable() internal {
        _set(POINTS_PER_ANTS);
    }

    function _setBuyerBps(uint256 bps) internal {
        vm.prank(owner);
        policy.setBuyerBpsAboveCap(bps);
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

    function test_offDoesNotReadTheOtherModifiers() public {
        address earlier = address(new MockPointsModifier(10_000, 10_000, false));
        _order(earlier, address(policy));
        vm.expectCall(earlier, abi.encodeWithSelector(MockPointsModifier.points.selector), 0);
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
        _setPool(EPOCH, 0, 0);
        _enable();
        assertEq(_cap(), 0);
        (uint256 s, uint256 b) = _points(1, 1);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_beforeTheFirstRewardedEpochStakeIsCurrentAndBookedPointsAreThere() public {
        accounting.setFirstRewardedEpoch(EPOCH + 1);
        _deploy();
        _enable();
        // Stake is read for the epoch the usage settles in.
        assertEq(_cap(), 20_000 * USD);
        // Booked points are read where the ledger keeps them.
        accounting.setUsage(EPOCH + 1, AGENT, 20_000 * USD);
        (uint256 s,) = _points(1, 1);
        assertEq(s, 0);
    }

    function test_stakeActivatingInTheFirstRewardedEpochDoesNotCountBefore() public {
        accounting.setFirstRewardedEpoch(EPOCH + 1);
        _deploy();
        _setPool(EPOCH + 1, 500_000 * ANTS, 104);
        _enable();
        assertEq(_cap(), 0);
    }

    // ─── Committed stake ────────────────────────────────────────────

    function test_maxLockCountsInFull() public view {
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
    }

    function test_shorterLocksCountForTheEpochsLeftAboveTheWindow() public {
        _setPool(EPOCH, 1_000_000 * ANTS, 57); // 47 of the 94 epochs above the window
        assertEq(policy.committedStake(AGENT, EPOCH), 500_000 * ANTS);
    }

    function test_stakeWithTheWindowOrLessLeftCountsNothing() public {
        _enable();
        _setPool(EPOCH - 2, 1_000_000 * ANTS, 12); // 10 epochs left
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        assertEq(_cap(), 0);
        _setPool(EPOCH - 2, 1_000_000 * ANTS, 13); // 11 epochs left
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS / 94);
    }

    function test_shortStakeLowersTheFigure() public {
        // 940K ANTS with one epoch left: 9 epochs short of the window each.
        pools.addStake(AGENT, EPOCH, 940_000 * ANTS, 1);
        assertEq(policy.committedStake(AGENT, EPOCH), 910_000 * ANTS);
    }

    function test_mixedLocksInOnePoolCountLessThanApart() public {
        // Committed stake is pool-wide: 1M with 19 epochs left and 1M with 1 left net to nothing
        // together, while the long position alone counts (19 - 10) / 94 of itself.
        _setPool(EPOCH, 1_000_000 * ANTS, 19);
        pools.addStake(AGENT, EPOCH, 1_000_000 * ANTS, 1);
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        _setPool(EPOCH, 1_000_000 * ANTS, 19);
        assertEq(policy.committedStake(AGENT, EPOCH), uint256(9_000_000 * ANTS) / 94);
    }

    function test_aPositionArrivingNextEpochAddsNothing() public {
        // The pool's only active stake ends this epoch, and a long position (a move into the
        // pool) arrives next epoch: nothing active now has more than the window left.
        _setPool(EPOCH - 5, 1_000_000 * ANTS, 6);
        pools.addStake(AGENT, EPOCH + 1, 1_000_000 * ANTS, 104);
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        assertEq(_cap(), 0);
    }

    function test_stakeArrivingLaterDoesNotCountYet() public {
        _setPool(EPOCH + 1, 1_000_000 * ANTS, 80);
        _enable();
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
    }

    // ─── Buyer points above the cap ─────────────────────────────────

    function test_buyerKeepsTheShareAboveTheCap() public {
        _enable();
        _setBuyerBps(1_000);
        accounting.setUsage(EPOCH, AGENT, 15_000 * USD);
        (uint256 s, uint256 b) = _points(10_000 * USD, 10_000 * USD);
        assertEq(s, 5_000 * USD);
        assertEq(b, 5_000 * USD + 500 * USD); // the $5,000 above the cap at 10%
    }

    function test_atTheCapOnlyTheBuyerShareIsRewarded() public {
        _enable();
        _setBuyerBps(1_000);
        accounting.setUsage(EPOCH, AGENT, 25_000 * USD);
        (uint256 s, uint256 b) = _points(1_000 * USD, 1_000 * USD);
        assertEq(s, 0);
        assertEq(b, 100 * USD);
    }

    function test_buyerShareStillNeedsSellerPoints() public {
        _enable();
        _setBuyerBps(10_000);
        accounting.setUsage(EPOCH, AGENT, 25_000 * USD);
        (uint256 s, uint256 b) = _points(0, 1_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
        // Buyer points above the settlement's seller points are not kept either.
        (s, b) = _points(1_000 * USD, 3_000 * USD);
        assertEq(b, 1_000 * USD);
    }

    function test_setBuyerBpsAboveCapStoresAndEmits() public {
        vm.expectEmit(address(policy));
        emit AntseedStakeBackedUsagePolicy.BuyerBpsAboveCapSet(1_000);
        _setBuyerBps(1_000);
        assertEq(policy.buyerBpsAboveCap(), 1_000);
    }

    function test_buyerBpsAboveCapIsAtMostAllOfThem() public {
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidBps.selector);
        policy.setBuyerBpsAboveCap(10_001);
    }

    function test_onlyOwnerCanSetBuyerBpsAboveCap() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setBuyerBpsAboveCap(1);
    }

    // ─── Commitment window ──────────────────────────────────────────

    function _setWindow(uint256 epochs) internal {
        vm.prank(owner);
        policy.setCommitmentEpochs(epochs);
    }

    function test_commitmentWindowStartsAtTen() public view {
        assertEq(policy.commitmentEpochs(), 10);
        assertEq(policy.DEFAULT_COMMITMENT_EPOCHS(), 10);
    }

    function test_setCommitmentEpochsStoresAndEmits() public {
        vm.expectEmit(address(policy));
        emit AntseedStakeBackedUsagePolicy.CommitmentEpochsSet(30);
        _setWindow(30);
        assertEq(policy.commitmentEpochs(), 30);
    }

    function test_commitmentWindowStaysBelowTheMaxLock() public {
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidCommitmentEpochs.selector);
        policy.setCommitmentEpochs(104);
        _setWindow(103);
        assertEq(policy.commitmentEpochs(), 103);
    }

    function test_onlyOwnerCanSetCommitmentEpochs() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setCommitmentEpochs(20);
    }

    function test_aWiderWindowCountsLess() public {
        _setPool(EPOCH, 1_000_000 * ANTS, 57);
        _setWindow(30); // 27 of the 74 epochs above the window
        assertEq(policy.committedStake(AGENT, EPOCH), 27 * 1_000_000 * ANTS / 74);
    }

    function test_stakeInsideANewWindowStopsCounting() public {
        _setPool(EPOCH, 1_000_000 * ANTS, 20); // 20 epochs left
        assertEq(policy.committedStake(AGENT, EPOCH), 10 * 1_000_000 * ANTS / 94);
        _setWindow(20);
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
    }

    function test_aZeroWindowCountsEveryLockByItsLength() public {
        _setPool(EPOCH, 1_000_000 * ANTS, 52);
        _setWindow(0);
        assertEq(policy.committedStake(AGENT, EPOCH), 500_000 * ANTS);
    }

    function test_aNewWindowMovesTheCapAtTheNextSettlement() public {
        _enable();
        _setPool(EPOCH, 1_000_000 * ANTS, 57);
        uint256 before = _cap();
        _setWindow(30);
        assertLt(_cap(), before);
        assertEq(_cap(), (27 * 1_000_000 * ANTS / 74) * POINTS_PER_ANTS / ANTS);
    }

    function test_sellerPoolsWithAShorterMaxLockCountNothing() public {
        _setWindow(50);
        pools.setMaxStakeEpochs(50);
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidCommitmentEpochs.selector);
        policy.setCommitmentEpochs(50);
    }

    // ─── Earlier modifiers ──────────────────────────────────────────

    function test_capFollowsTheEarlierModifiersFactor() public {
        _enable();
        _order(address(new MockPointsModifier(12_000, 12_000, false)), address(policy));
        assertEq(_cap(), 24_000 * USD);
        _order(address(new MockPointsModifier(9_600, 9_600, false)), address(policy));
        assertEq(_cap(), 19_200 * USD);
    }

    function test_factorsChainInRegistryOrder() public {
        _enable();
        address[] memory list = new address[](3);
        list[0] = address(new MockPointsModifier(12_000, 12_000, false));
        list[1] = address(new MockPointsModifier(5_000, 5_000, false));
        list[2] = address(policy);
        _setPolicies(list);
        assertEq(_cap(), 12_000 * USD);
    }

    function test_anEarlierModifierThatZeroesTheSellerZeroesTheCap() public {
        _enable();
        _order(address(new MockPointsModifier(0, 10_000, false)), address(policy));
        assertEq(_cap(), 0);
        // In the registry the seller side reaches the cap at zero, so nothing is booked.
        (uint256 s, uint256 b) = _points(0, 1_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_aProbeZeroThatTheRealSettlementContradictsCountsAsOne() public {
        _enable();
        // The probe returns zero, but the real settlement's seller points reached the cap nonzero.
        _order(address(new MockPointsModifier(0, 10_000, false)), address(policy));
        (uint256 s,) = _points(1_000 * USD, 1_000 * USD);
        assertEq(s, 1_000 * USD);
    }

    function test_aModifierThatRejectsTheProbeCountsAsOne() public {
        _enable();
        _order(address(new MockPointsModifier(10_000, 10_000, true)), address(policy));
        assertEq(_cap(), 20_000 * USD);
        (uint256 s,) = _points(1_000 * USD, 1_000 * USD);
        assertEq(s, 1_000 * USD);
    }

    function test_notLastItStepsAside() public {
        _enable();
        _order(address(policy), address(new MockPointsModifier(20_000, 20_000, false)));
        assertEq(_cap(), type(uint256).max);
        (uint256 s, uint256 b) = _points(30_000 * USD, 30_000 * USD);
        assertEq(s, 30_000 * USD);
        assertEq(b, 30_000 * USD);
    }

    function test_notRegisteredItStepsAside() public {
        _enable();
        _setPolicies(new address[](0));
        assertEq(_cap(), type(uint256).max);
        (uint256 s,) = _points(30_000 * USD, 30_000 * USD);
        assertEq(s, 30_000 * USD);
    }

    function test_withoutAPointsPolicyItCapsAtTheBareRate() public {
        _enable();
        accounting.setPointsPolicy(address(0));
        assertEq(_cap(), 20_000 * USD);
    }

    // ─── Owner settings ─────────────────────────────────────────────

    function test_setPointsPerAntsStoresAndEmits() public {
        vm.expectEmit(address(policy));
        emit AntseedStakeBackedUsagePolicy.PointsPerAntsSet(POINTS_PER_ANTS);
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

    function testFuzz_neverBooksMoreThanTheRoom(
        uint256 used,
        uint256 sellerPoints,
        uint256 buyerPoints,
        uint256 buyerBps
    ) public {
        _enable();
        used = bound(used, 0, 40_000 * USD);
        sellerPoints = bound(sellerPoints, 0, 1e30);
        buyerPoints = bound(buyerPoints, 0, 1e30);
        buyerBps = bound(buyerBps, 0, 10_000);
        _setBuyerBps(buyerBps);
        accounting.setUsage(EPOCH, AGENT, used);
        (uint256 s, uint256 b) = _points(sellerPoints, buyerPoints);
        uint256 room = used >= 20_000 * USD ? 0 : 20_000 * USD - used;
        uint256 buyerBase = buyerPoints < sellerPoints ? buyerPoints : sellerPoints;
        uint256 buyerUnderCap = buyerBase < s ? buyerBase : s;
        assertLe(s, sellerPoints);
        assertLe(s, room);
        assertLe(b, buyerBase);
        assertEq(b, buyerUnderCap + (buyerBase - buyerUnderCap) * buyerBps / 10_000);
    }

    function testFuzz_capIsLinearInStake(uint256 stake) public {
        stake = bound(stake, 0, 1e30);
        _setPool(EPOCH, stake, 104);
        _enable();
        assertEq(_cap(), stake * POINTS_PER_ANTS / ANTS);
    }
}
