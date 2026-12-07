// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";

/// Stand-in for AntseedSellerPools: stake is a set of lock ranges, so a read for a future epoch
/// returns the stake still locked then, as the real contract's lock schedule does.
contract StakeBackedPoolsMock {
    struct Range {
        uint256 start;
        uint256 end;
        uint256 amount;
    }

    mapping(address => uint256) public agentIdForSeller;
    mapping(uint256 => Range[]) internal _pool;
    Range[] internal _network;

    function setAgent(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    /// Replace a pool's stake with `amount` wei active from `epoch` and locked for `lockEpochs`.
    function setPool(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        delete _pool[agentId];
        _pool[agentId].push(Range(epoch, epoch + lockEpochs, amount));
    }

    /// Add another position to a pool without touching what is there.
    function addStake(uint256 agentId, uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        _pool[agentId].push(Range(epoch, epoch + lockEpochs, amount));
    }

    function setNetwork(uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        delete _network;
        _network.push(Range(epoch, epoch + lockEpochs, amount));
    }

    function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _sum(_pool[agentId], epoch);
    }

    function totalActiveStakeAtEpoch(uint256 epoch) external view returns (uint256) {
        return _sum(_network, epoch);
    }

    function addNetworkStake(uint256 epoch, uint256 amount, uint256 lockEpochs) external {
        _network.push(Range(epoch, epoch + lockEpochs, amount));
    }

    /// Pool power: stake x lock epochs remaining, over the positions active at `epoch`.
    function poolWeightAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _power(_pool[agentId], epoch);
    }

    function totalPowerWeightAtEpoch(uint256 epoch) external view returns (uint256) {
        return _power(_network, epoch);
    }

    function _power(Range[] storage ranges, uint256 epoch) private view returns (uint256 power) {
        for (uint256 i = 0; i < ranges.length; ++i) {
            if (epoch >= ranges[i].start && epoch < ranges[i].end) {
                power += ranges[i].amount * (ranges[i].end - epoch);
            }
        }
    }

    function _sum(Range[] storage ranges, uint256 epoch) private view returns (uint256 total) {
        for (uint256 i = 0; i < ranges.length; ++i) {
            if (epoch >= ranges[i].start && epoch < ranges[i].end) total += ranges[i].amount;
        }
    }
}

/// Stand-in for AntseedUsageAccounting: per-pool and network rewarded points per epoch.
contract StakeBackedAccountingMock {
    StakeBackedPoolsMock public sellerPools;
    address public pointsPolicy;
    uint256 public currentEpoch;
    uint256 public firstRewardedEpoch;
    mapping(uint256 => mapping(uint256 => uint256)) internal _usage;
    mapping(uint256 => uint256) public totalSellerPointsByEpoch;
    bool public broken;

    constructor(StakeBackedPoolsMock pools) {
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
        _usage[epoch][agentId] = points;
    }

    function setTotal(uint256 epoch, uint256 points) external {
        totalSellerPointsByEpoch[epoch] = points;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function agentPoolPointsByEpoch(uint256 epoch, uint256 agentId) external view returns (uint256) {
        require(!broken, "broken");
        return _usage[epoch][agentId];
    }
}

/// Stand-in for a verification or wash-trading modifier: scales both sides by a fixed multiplier.
contract ScalingModifierMock {
    uint256 public multiplierBps = 10_000;
    bool public broken;

    function set(uint256 multiplierBps_) external {
        multiplierBps = multiplierBps_;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function points(bytes32, address, address, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        require(!broken, "broken");
        return (sellerPoints * multiplierBps / 10_000, buyerPoints * multiplierBps / 10_000);
    }
}

contract AntseedStakeBackedUsagePolicyTest is Test {
    StakeBackedPoolsMock pools;
    StakeBackedAccountingMock accounting;
    AntseedPointsPolicyRegistry policies;
    AntseedStakeBackedUsagePolicy policy;

    address owner = address(0xA11CE);
    address seller = address(0x100);
    address buyer = address(0x200);
    uint256 constant AGENT = 7;
    uint256 constant EPOCH = 40;
    uint256 constant USD = 1e6; // 1 point = 1 micro-USDC
    uint256 constant ANTS = 1e18;

    // Network last epoch: $32,000 of rewarded usage on 3.2M committed ANTS, so $0.01 per ANTS.
    // With a 2x capacity multiple, capacity is $0.02 per ANTS.
    uint256 constant NET_USAGE = 32_000 * USD;
    uint256 constant NET_STAKE = 3_200_000 * ANTS;

    function setUp() public {
        pools = new StakeBackedPoolsMock();
        accounting = new StakeBackedAccountingMock(pools);
        pools.setAgent(seller, AGENT);
        accounting.setEpoch(EPOCH);
        accounting.setTotal(EPOCH - 1, NET_USAGE);
        pools.setNetwork(EPOCH - 1, NET_STAKE, 80);
        policy = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        policies = new AntseedPointsPolicyRegistry(address(this));
        policies.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(policies));
    }

    function _config() internal pure returns (AntseedStakeBackedUsagePolicy.Config memory) {
        return AntseedStakeBackedUsagePolicy.Config({
            enabled: true,
            capacityMultipleBps: 20_000,
            commitmentEpochs: 26,
            minCapacityPointsPerAnts: 1
        });
    }

    function _enable() internal {
        _apply(_config());
    }

    /// Set the config one epoch back, so a change to `enabled` is in effect in the current epoch.
    function _apply(AntseedStakeBackedUsagePolicy.Config memory c) internal {
        uint256 epoch = accounting.currentEpoch();
        accounting.setEpoch(epoch - 1);
        vm.prank(owner);
        policy.setConfig(c);
        accounting.setEpoch(epoch);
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
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidAddress.selector);
        new AntseedStakeBackedUsagePolicy(address(0x1), owner);
    }

    // ─── capacity: stake backs usage at a ratio ──────────────────────

    function test_capacity_followsNetworkAverageTimesMultiple() public {
        _enable();
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000); // $0.02 per ANTS
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        assertEq(_limit(), 2_000 * USD);
    }

    function test_capacity_tracksTheNetworkWithoutAPrice() public {
        _enable();
        // Usage per committed ANTS doubles (more usage, or less ANTS staked): capacity doubles.
        accounting.setTotal(EPOCH - 1, 2 * NET_USAGE);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 40_000);
        accounting.setTotal(EPOCH - 1, NET_USAGE);
        pools.setNetwork(EPOCH - 1, NET_STAKE / 2, 80);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 40_000);
    }

    function test_capacity_usageAboveItEarnsNothing() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        (uint256 s, uint256 b) = _points(96_000 * USD, 96_000 * USD);
        assertEq(s, 2_000 * USD);
        assertEq(b, 2_000 * USD);
        accounting.setUsage(EPOCH, AGENT, 2_000 * USD);
        (s, b) = _points(10 * USD, 10 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_capacity_noStakeMeansNoRewardedUsage() public {
        _enable();
        (uint256 s, uint256 b) = _points(1_000 * USD, 1_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_capacity_scalesChargeThatCrossesIt_andKeepsSideRatio() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104); // limit $2,000
        accounting.setUsage(EPOCH, AGENT, 1_900 * USD); // $100 left
        (uint256 s, uint256 b) = _points(600 * USD, 400 * USD); // seller side carries a bonus
        assertEq(s, 100 * USD);
        assertEq(b, (400 * USD * 100) / 600);
    }

    function test_capacity_splittingStakeAcrossPoolsGainsNothing() public {
        _enable();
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
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.minCapacityPointsPerAnts = 5_000;
        _apply(c);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 5_000);
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        assertEq(_limit(), 500 * USD);
    }

    function test_capacity_minimumHoldsWhenALargeIdleStakeDilutesTheNetwork() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.minCapacityPointsPerAnts = 10_000;
        _apply(c);
        pools.setNetwork(EPOCH - 1, 10 * NET_STAKE, 104); // 10x the stake, same usage
        assertEq(policy.capacityPointsPerAnts(EPOCH), 10_000);
    }

    function test_capacity_networkStakeCountsOnlyLockBackedStake() public {
        _enable();
        // Committed stake locked just past the commitment, a short stake active last epoch, and
        // an equal long stake that only starts this epoch. Both snapshots show twice the
        // committed stake; the lock-time total shows that the extra has nothing behind it.
        pools.setNetwork(EPOCH - 1, NET_STAKE, 27);
        pools.addNetworkStake(EPOCH - 1, NET_STAKE, 1);
        pools.addNetworkStake(EPOCH, NET_STAKE, 104);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000);
    }

    function test_capacity_spareLockTimeInTheNetworkCanStandBehindShortStake() public {
        _enable();
        // The same, but the committed stake is locked 80 epochs: its spare lock time covers the
        // short stake, so the network figure doubles and capacity halves. Known limit.
        pools.addNetworkStake(EPOCH - 1, NET_STAKE, 1);
        pools.addNetworkStake(EPOCH, NET_STAKE, 104);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 10_000);
    }

    // ─── committed stake ─────────────────────────────────────────────

    function test_stake_countsWhenLockedPastTheCommitment() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 27); // still locked 26 epochs from now
        assertEq(policy.committedStake(AGENT, EPOCH), 100_000 * ANTS);
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104); // a longer lock adds nothing
        assertEq(policy.committedStake(AGENT, EPOCH), 100_000 * ANTS);
    }

    function test_stake_shorterLockCountsForNothing() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 26); // expires exactly at the commitment horizon
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        assertEq(_limit(), 0);
    }

    function test_stake_oneMillionForAYearIsNotFiftyTwoMillionForAWeek() public {
        _enable();
        // Same pool power (amount x epochs) in both cases.
        pools.setPool(AGENT, EPOCH, 1_000_000 * ANTS, 52);
        assertEq(policy.committedStake(AGENT, EPOCH), 1_000_000 * ANTS);
        pools.setPool(AGENT, EPOCH, 52_000_000 * ANTS, 1);
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
    }

    function test_stake_aBigShortStakeAddedToAPoolNeitherHelpsNorHurtsIt() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 900_000 * ANTS, 90);
        uint256 before = policy.committedStake(AGENT, EPOCH);
        uint256 limitBefore = _limit();
        pools.addStake(AGENT, EPOCH, 10_000_000 * ANTS, 1); // someone else, for one epoch
        assertEq(policy.committedStake(AGENT, EPOCH), before);
        assertEq(_limit(), limitBefore);
    }

    function test_stake_notYetActiveStakeDoesNotCountEarly() public {
        _enable();
        pools.setPool(AGENT, EPOCH + 1, 100_000 * ANTS, 104); // activates next epoch
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        assertEq(policy.committedStake(AGENT, EPOCH + 1), 100_000 * ANTS);
    }

    function test_stake_pendingLongStakeNextToExpiringShortStakeDoesNotCount() public {
        _enable();
        // Short stake active now, gone next epoch; long stake scheduled from next epoch.
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 1);
        pools.addStake(AGENT, EPOCH + 1, 100_000 * ANTS, 104);
        assertEq(policy.committedStake(AGENT, EPOCH), 0);
        // Once it is active it counts in full.
        assertEq(policy.committedStake(AGENT, EPOCH + 1), 100_000 * ANTS);
    }

    function test_stake_shortStakeIsBackedOnlyByItsOwnLockTime() public {
        _enable();
        // 3 epochs remaining: (3 - 1) / 26 of the short stake can stand in for the pending one.
        pools.setPool(AGENT, EPOCH, 260_000 * ANTS, 3);
        pools.addStake(AGENT, EPOCH + 1, 260_000 * ANTS, 104);
        assertEq(policy.committedStake(AGENT, EPOCH), 20_000 * ANTS);
    }

    function testFuzz_stake_everyPositionCommittedCountsInFull(uint256 amount, uint256 lock) public {
        _enable();
        amount = bound(amount, 1, 1e27);
        lock = bound(lock, 27, 104);
        pools.setPool(AGENT, EPOCH, amount, lock);
        assertEq(policy.committedStake(AGENT, EPOCH), amount);
    }

    function test_stake_zeroCommitmentCountsEveryActiveStake() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.commitmentEpochs = 0;
        _apply(c);
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 1);
        assertEq(policy.committedStake(AGENT, EPOCH), 100_000 * ANTS);
    }

    function testFuzz_stake_neverExceedsActiveAmount_andAddingStakeNeverLowersIt(
        uint96 amount,
        uint8 lock,
        uint96 extra,
        uint8 extraLock,
        uint8 commitment
    ) public {
        vm.assume(commitment < 104 && lock <= 104 && extraLock <= 104);
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.commitmentEpochs = commitment;
        _apply(c);
        pools.setPool(AGENT, EPOCH, amount, lock);
        uint256 before = policy.committedStake(AGENT, EPOCH);
        assertLe(before, amount);
        pools.addStake(AGENT, EPOCH, extra, extraLock);
        assertGe(policy.committedStake(AGENT, EPOCH), before);
    }

    // ─── the bound: reward share <= capacity multiple x stake share ───

    /// An attacker holding a fifth of the network's stake pays itself unlimited usage every epoch.
    /// Honest pools run at the network average. Its share of rewarded usage settles at twice its
    /// stake share (the capacity multiple) and never goes beyond.
    function test_bound_attackerShareIsCappedByStakeShare() public {
        _enable();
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

    function test_checkpoint_storesTheFigureAndSetConfigClearsIt() public {
        _enable();
        assertEq(policy.checkpointCapacity(), 20_000);
        assertEq(policy.capacityCheckpoint(EPOCH), 20_001);
        // The stored figure is what settlements read, even if the inputs were to change.
        accounting.setTotal(EPOCH - 1, 2 * NET_USAGE);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000);
        vm.prank(owner);
        policy.setConfig(_config()); // new parameters clear it
        assertEq(policy.capacityCheckpoint(EPOCH), 0);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 40_000);
    }

    function test_checkpoint_firstCallInAnEpochSetsTheFigure() public {
        _enable();
        assertEq(policy.checkpointCapacity(), 20_000);
        // The network's later stake halves mid-epoch: a second call does not replace the figure.
        pools.setNetwork(EPOCH - 1, NET_STAKE / 2, 80);
        assertEq(policy.checkpointCapacity(), 20_000);
        assertEq(policy.capacityPointsPerAnts(EPOCH), 20_000);
        // The next epoch gets its own.
        accounting.setEpoch(EPOCH + 1);
        accounting.setTotal(EPOCH, NET_USAGE);
        assertEq(policy.checkpointCapacity(), 40_000);
    }

    // ─── flat pool weight ────────────────────────────────────────────

    function test_weight_isTheSameForEveryPoolWhileEnabled() public {
        _enable();
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), policy.FLAT_WEIGHT());
        assertEq(policy.poolWeight(AGENT + 1, EPOCH, 9e27), policy.FLAT_WEIGHT());
        assertEq(policy.poolWeight(AGENT, EPOCH, 0), 0);
    }

    function test_weight_revertsWhenTheLimitIsNotTheLastModifier() public {
        _enable();
        // Another modifier is appended after the limit.
        AntseedStakeBackedUsagePolicy other = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        policies.registerPolicy(address(other));
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.poolWeight(AGENT, EPOCH, 5e24);
        policies.removePolicy(address(other));
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), policy.FLAT_WEIGHT());
        // The limit is removed from the registry.
        policies.removePolicy(address(policy));
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.poolWeight(AGENT, EPOCH, 5e24);
        // Accounting is pointed at something that is not a registry, or at nothing.
        accounting.setPointsPolicy(address(pools));
        vm.expectRevert();
        policy.poolWeight(AGENT, EPOCH, 5e24);
        accounting.setPointsPolicy(address(0));
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.poolWeight(AGENT, EPOCH, 5e24);
    }

    // ─── turning on and off ──────────────────────────────────────────

    function test_enablingTakesEffectNextEpoch() public {
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        vm.prank(owner);
        policy.setConfig(_config());
        assertEq(policy.enabledFromEpoch(), EPOCH + 1);
        // This epoch already has usage booked at pool-power weights: nothing changes in it.
        assertFalse(policy.enabledAt(EPOCH));
        (uint256 s,) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), 5e24);
        // From the next epoch both the limit and the flat weight apply.
        accounting.setEpoch(EPOCH + 1);
        accounting.setTotal(EPOCH, NET_USAGE);
        pools.setNetwork(EPOCH, NET_STAKE, 80);
        (s,) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 2_000 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH + 1, 5e24), policy.FLAT_WEIGHT());
    }

    function test_disablingTakesEffectNextEpoch() public {
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.enabled = false;
        vm.prank(owner);
        policy.setConfig(c);
        (uint256 s,) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 2_000 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH, 5e24), policy.FLAT_WEIGHT());
        accounting.setEpoch(EPOCH + 1);
        (s,) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(policy.poolWeight(AGENT, EPOCH + 1, 5e24), 5e24);
    }

    function test_settingEnabledBackInTheSameEpochCancelsTheChange() public {
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        vm.startPrank(owner);
        policy.setConfig(c);
        c.enabled = false;
        policy.setConfig(c);
        vm.stopPrank();
        assertFalse(policy.enabledAt(EPOCH));
        assertFalse(policy.enabledAt(EPOCH + 1));
    }

    function test_otherSettingsApplyAtOnce() public {
        _enable();
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.capacityMultipleBps = 30_000;
        vm.prank(owner);
        policy.setConfig(c);
        assertTrue(policy.enabledAt(EPOCH));
        assertEq(policy.capacityPointsPerAnts(EPOCH), 30_000);
    }

    // ─── install guard ───────────────────────────────────────────────

    function test_enablingRequiresBeingTheLastPointsModifier() public {
        // Registered, but another modifier runs after it: refused.
        AntseedStakeBackedUsagePolicy other = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        policies.registerPolicy(address(other));
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.setConfig(_config());
        // Registered in a registry the accounting contract does not use: refused.
        accounting.setPointsPolicy(address(new AntseedPointsPolicyRegistry(address(this))));
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.setConfig(_config());
        // No registry at all: refused.
        accounting.setPointsPolicy(address(0));
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.NotLastPointsModifier.selector);
        policy.setConfig(_config());
    }

    // ─── earlier modifiers keep their effect at the limit ────────────

    /// Put a scaling modifier in front of the limit and give the pool a $2,000 limit.
    function _withEarlierModifier(uint256 multiplierBps) internal returns (ScalingModifierMock earlier) {
        earlier = new ScalingModifierMock();
        earlier.set(multiplierBps);
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(earlier));
        policies.registerPolicy(address(policy));
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
    }

    /// What the accounting contract would book for `usd` of raw usage.
    function _throughRegistry(uint256 usd) internal view returns (uint256 sellerPoints) {
        (sellerPoints,) = policies.points(bytes32(0), buyer, seller, usd * USD);
    }

    function test_earlierBonus_isKeptAtTheLimit() public {
        _withEarlierModifier(12_000);
        assertEq(policy.earlierModifiersMultiplier(bytes32(0), buyer, seller), 1.2e18);
        // $5,000 of usage against a $2,000 limit: $2,000 is rewarded, with the 20% bonus on top.
        assertEq(_throughRegistry(5_000), 2_400 * USD);
        // Under the limit the bonus applies as it does without this policy.
        assertEq(_throughRegistry(1_000), 1_200 * USD);
    }

    function test_earlierPenalty_isKeptAtTheLimit() public {
        _withEarlierModifier(5_000);
        // More usage does not make up for the penalty: $2,000 is rewarded, at half.
        assertEq(_throughRegistry(5_000), 1_000 * USD);
        assertEq(_throughRegistry(50_000), 1_000 * USD);
        assertEq(_throughRegistry(1_000), 500 * USD);
    }

    function test_earlierModifier_countsUsageAlreadyBookedOnTheSameScale() public {
        _withEarlierModifier(12_000);
        // $1,500 of the $2,000 limit is used, booked with the bonus as $1,800.
        accounting.setUsage(EPOCH, AGENT, 1_800 * USD);
        // $500 of room is left, worth $600 with the bonus.
        assertEq(_throughRegistry(5_000), 600 * USD);
    }

    function test_earlierZero_staysZero() public {
        _withEarlierModifier(0);
        assertEq(policy.earlierModifiersMultiplier(bytes32(0), buyer, seller), 0);
        assertEq(_throughRegistry(5_000), 0);
        // Called directly with points an earlier modifier would have zeroed: no room.
        (uint256 s, uint256 b) = _points(5_000 * USD, 5_000 * USD);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_earlierModifier_unreadableLeavesTheLimitUnscaled() public {
        ScalingModifierMock earlier = _withEarlierModifier(12_000);
        earlier.setBroken(true);
        (uint256 s,) = _points(5_000 * USD, 5_000 * USD);
        assertEq(s, 2_000 * USD);
    }

    function test_noEarlierModifier_multiplierIsOne() public {
        _enable();
        assertEq(policy.earlierModifiersMultiplier(bytes32(0), buyer, seller), 1e18);
        accounting.setPointsPolicy(address(0));
        assertEq(policy.earlierModifiersMultiplier(bytes32(0), buyer, seller), 1e18);
    }

    // ─── failure handling, fuzz ──────────────────────────────────────

    function test_failsOpenWhenAReadReverts() public {
        _enable();
        accounting.setBroken(true);
        (uint256 s, uint256 b) = _points(9_000 * USD, 9_000 * USD);
        assertEq(s, 9_000 * USD);
        assertEq(b, 9_000 * USD);
    }

    function testFuzz_pointsNeverIncreaseOrExceedTheRoomLeft(
        uint128 sellerPoints,
        uint128 buyerPoints,
        uint64 used,
        uint96 stakeAmount,
        uint8 lock
    ) public {
        vm.assume(lock <= 104);
        _enable();
        pools.setPool(AGENT, EPOCH, stakeAmount, lock);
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

    function test_setConfigIsOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setConfig(_config());
    }

    function test_setConfigRejectsOutOfRangeValues() public {
        vm.startPrank(owner);
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.capacityMultipleBps = 9_999; // below 1x
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        c.capacityMultipleBps = 1_000_001; // above 100x
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        c = _config();
        c.commitmentEpochs = 104; // no lock runs that far
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        c = _config();
        c.minCapacityPointsPerAnts = 0; // enabled needs a minimum
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        c.enabled = false; // fine while off
        policy.setConfig(c);
        vm.stopPrank();
    }

    function test_setConfigKeepsAMinimumWhileATurnOffIsPending() public {
        _enable();
        AntseedStakeBackedUsagePolicy.Config memory c = _config();
        c.enabled = false;
        c.minCapacityPointsPerAnts = 0;
        // Still on for the rest of this epoch: a zero minimum would apply at once.
        vm.prank(owner);
        vm.expectRevert(AntseedStakeBackedUsagePolicy.InvalidValue.selector);
        policy.setConfig(c);
        c.minCapacityPointsPerAnts = 1;
        vm.prank(owner);
        policy.setConfig(c);
        // Off from the next epoch, where a zero minimum is fine.
        accounting.setEpoch(EPOCH + 1);
        c.minCapacityPointsPerAnts = 0;
        vm.prank(owner);
        policy.setConfig(c);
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
        _enable();
        pools.setPool(AGENT, EPOCH, 100_000 * ANTS, 104);
        (uint256 s, uint256 b) = policies.points(bytes32(0), buyer, seller, 5_000 * USD);
        assertEq(s, 2_000 * USD);
        assertEq(b, 2_000 * USD);
    }
}
