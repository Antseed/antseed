// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console2 } from "forge-std/Test.sol";
import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPointsPolicy } from "../policies/AntseedVerificationPointsPolicy.sol";
import { IAntseedVerificationResults } from "../interfaces/IAntseedVerificationResults.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { AntseedSellerRegistry } from "../sellers/AntseedSellerRegistry.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockLegacySellerStaking } from "./mocks/MockLegacySellerStaking.sol";

/// Stand-in for the verification results layer: verified and DIFF service counts per agent.
contract VerificationCountsMock {
    mapping(uint256 => IAntseedVerificationResults.AgentStatus) internal _status;

    function set(uint256 agentId, uint16 verified, uint16 diff) external {
        _status[agentId] = IAntseedVerificationResults.AgentStatus(verified, diff);
    }

    function agentStatus(uint256 agentId) external view returns (IAntseedVerificationResults.AgentStatus memory) {
        return _status[agentId];
    }
}

/// Attack scenarios for the stake-backed usage policy, run against the real seller pools, seller
/// registry, usage accounting, policy registry and verification points policy. The identity
/// registry, the legacy staking contract, the emissions gate (this contract) and the verification
/// results are stand-ins.
contract AntseedStakeBackedUsageScenariosTest is Test {
    ANTSToken token;
    AntseedSellerPools pools;
    AntseedSellerRegistry sellers;
    AntseedUsageAccounting accounting;
    AntseedPointsPolicyRegistry policies;
    AntseedStakeBackedUsagePolicy policy;
    MockERC8004Registry identity;

    uint256 genesis;
    address buyer = address(0xB0B);
    uint256 constant USD = 1e6;
    uint256 constant ANTS = 1e18;
    uint16 constant COMMITMENT = 26;

    // Two honest pools: 2M and 1M ANTS at max lock, using $0.01 per ANTS each epoch.
    address honestA;
    address honestB;
    uint256 agentA;
    uint256 agentB;

    function setUp() public {
        vm.warp(1_700_000_000);
        genesis = block.timestamp;
        AntseedRegistry registry = new AntseedRegistry();
        token = new ANTSToken();
        token.setRegistry(address(registry));
        registry.setAntsToken(address(token));
        registry.setEmissions(address(this));
        token.enableTransfers();
        identity = new MockERC8004Registry();
        MockLegacySellerStaking legacy = new MockLegacySellerStaking();
        pools = new AntseedSellerPools(address(token), address(this), address(identity), address(legacy));
        sellers = new AntseedSellerRegistry(address(identity), address(pools), address(legacy));
        pools.setStakingSource(address(sellers));
        accounting = new AntseedUsageAccounting(address(pools), address(this), address(this));
        policies = new AntseedPointsPolicyRegistry(address(this));
        policy = new AntseedStakeBackedUsagePolicy(address(accounting), address(this));
        policies.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(policies));
        _setConfig(20_000); // $0.02 per ANTS while the network has no history

        (honestA, agentA) = _seller("honestA");
        (honestB, agentB) = _seller("honestB");
        _stake(makeAddr("stakerA"), agentA, 2_000_000, 104);
        _stake(makeAddr("stakerB"), agentB, 1_000_000, 104);
        _next();
        // Two epochs of ordinary usage so capacity is derived from real network figures.
        for (uint256 i = 0; i < 2; ++i) {
            _honestEpochAndAdvance();
        }
    }

    // ─── emissions gate stand-in ─────────────────────────────────────
    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - genesis) / 1 weeks;
    }

    function effectiveEpoch() external pure returns (uint256) {
        return 1;
    }

    // ─── helpers ─────────────────────────────────────────────────────
    function _setConfig(uint256 minCapacity) internal {
        _setConfig(minCapacity, 0, 0);
    }

    function _setConfig(uint256 minCapacity, uint32 otherSellersMultipleBps, uint256 buyerFreePoints) internal {
        policy.setConfig(
            AntseedStakeBackedUsagePolicy.Config({
                enabled: true,
                capacityMultipleBps: 20_000,
                commitmentEpochs: COMMITMENT,
                otherSellersMultipleBps: otherSellersMultipleBps,
                minCapacityPointsPerAnts: minCapacity,
                buyerFreePoints: buyerFreePoints
            })
        );
    }

    function _seller(string memory name) internal returns (address seller, uint256 agentId) {
        seller = makeAddr(name);
        vm.startPrank(seller);
        agentId = identity.register();
        sellers.registerSeller(agentId);
        vm.stopPrank();
    }

    function _stake(address staker, uint256 agentId, uint256 ants, uint256 epochs) internal returns (uint256 id) {
        token.mint(staker, ants * ANTS);
        vm.startPrank(staker);
        token.approve(address(pools), type(uint256).max);
        id = pools.stake(agentId, ants * ANTS, epochs);
        vm.stopPrank();
    }

    function _next() internal {
        vm.warp(block.timestamp + 1 weeks);
    }

    /// Offer `usd` of usage to a seller; returns how much of it was rewarded.
    function _use(address seller, uint256 agentId, uint256 usd) internal returns (uint256 rewarded) {
        return _useAs(buyer, seller, agentId, usd);
    }

    function _useAs(address from, address seller, uint256 agentId, uint256 usd) internal returns (uint256 rewarded) {
        uint256 e = currentEpoch();
        uint256 before = accounting.agentPoolPointsByEpoch(e, agentId);
        accounting.accruePoints(bytes32(0), from, seller, usd * USD);
        rewarded = (accounting.agentPoolPointsByEpoch(e, agentId) - before) / USD;
    }

    function _honestEpoch() internal {
        _use(honestA, agentA, 20_000);
        _use(honestB, agentB, 10_000);
    }

    function _honestEpochAndAdvance() internal {
        _honestEpoch();
        _next();
    }

    function _limit(address seller) internal view returns (uint256) {
        (uint256 limit,) = policy.usageLimit(seller);
        return limit / USD;
    }

    function _eff(uint256 agentId) internal view returns (uint256) {
        return policy.committedStake(agentId, currentEpoch()) / ANTS;
    }

    // ═════════════════════════════════════════════════════════════════
    // 1. A big short-term stake lands in someone else's pool
    // ═════════════════════════════════════════════════════════════════
    function test_s1_bigShortStakeIntoAnotherPool() public {
        uint256 effBefore = _eff(agentA);
        uint256 limitBefore = _limit(honestA);
        address whale = makeAddr("whale");
        uint256 pos = _stake(whale, agentA, 10_000_000, 1); // 5x the pool, for one epoch
        _honestEpochAndAdvance();

        // The stake is active now. The pool's capacity is exactly what it was.
        assertEq(_eff(agentA), effBefore);
        assertEq(_limit(honestA), limitBefore);
        assertEq(_use(honestA, agentA, 20_000), 20_000);

        // What it does do: it takes a slice of this pool's staker rewards for the epoch.
        uint256 e = currentEpoch();
        uint256 whaleWeight = pools.positionWeightAtEpoch(pos, e);
        uint256 poolWeight = pools.poolWeightAtEpoch(agentA, e);
        console2.log("s1  pool committed stake before / during (ANTS):", effBefore, _eff(agentA));
        console2.log(
            "s1  whale share of the pool's staker rewards that epoch (bps):", (whaleWeight * 10_000) / poolWeight
        );

        // And it leaves a week later with everything.
        _use(honestB, agentB, 10_000);
        _next();
        vm.prank(whale);
        pools.withdrawStake(pos);
        assertEq(token.balanceOf(whale), 10_000_000 * ANTS);
        assertEq(_eff(agentA), effBefore);
    }

    // ═════════════════════════════════════════════════════════════════
    // 2. Stake long enough to count, use the capacity, pull the stake out
    // ═════════════════════════════════════════════════════════════════
    function test_s2_stakeUseCapacityThenWithdrawEarly() public {
        (address attacker, uint256 agent) = _seller("attacker");
        uint256 pos = _stake(attacker, agent, 1_000_000, COMMITMENT + 1); // the shortest lock that counts
        _honestEpochAndAdvance();

        uint256 limit = _limit(attacker);
        uint256 rewarded = _use(attacker, agent, 1_000_000);
        assertEq(rewarded, limit);
        _honestEpoch();

        // Same epoch: withdraw. The rewarded usage stays; the exit burns part of the stake.
        vm.prank(attacker);
        pools.withdrawStake(pos);
        uint256 back = token.balanceOf(attacker) / ANTS;
        console2.log("s2  rewarded usage that epoch ($):", rewarded);
        console2.log("s2  ANTS back out of 1,000,000 after early exit:", back);
        assertLt(back, 1_000_000);
        assertEq(_limit(attacker), 0); // nothing more this epoch

        // Next epoch it has no stake, so no capacity, however much usage it pays itself.
        _next();
        assertEq(_use(attacker, agent, 1_000_000), 0);
    }

    // ═════════════════════════════════════════════════════════════════
    // 3. The lock that just meets the commitment counts for one epoch only
    // ═════════════════════════════════════════════════════════════════
    function test_s3_minimumLockCountsOnceThenLapses() public {
        (address attacker, uint256 agent) = _seller("attacker");
        _stake(attacker, agent, 1_000_000, COMMITMENT + 1);
        _honestEpochAndAdvance();
        assertEq(_eff(agent), 1_000_000);
        _use(attacker, agent, 1_000_000);
        _honestEpochAndAdvance();
        // One epoch on, the lock no longer reaches the commitment horizon.
        assertEq(_eff(agent), 0);
        assertEq(_use(attacker, agent, 1_000_000), 0);
    }

    // ═════════════════════════════════════════════════════════════════
    // 4. Use one pool's capacity, move the stake, use another's
    // ═════════════════════════════════════════════════════════════════
    function test_s4_moveStakeBetweenOwnPools() public {
        (address attackerA, uint256 poolA) = _seller("attackerA");
        (address attackerB, uint256 poolB) = _seller("attackerB");
        uint256 pos = _stake(attackerA, poolA, 1_000_000, 104);
        _honestEpochAndAdvance();

        uint256 capacity = _limit(attackerA);
        uint256 usedA = _use(attackerA, poolA, 1_000_000);
        vm.prank(attackerA);
        pools.moveStake(pos, poolB);
        // Same epoch: the second pool has no active stake yet.
        uint256 usedB = _use(attackerB, poolB, 1_000_000);
        console2.log("s4  one pool's capacity ($):", capacity);
        console2.log("s4  rewarded in the move epoch, first pool / second pool ($):", usedA, usedB);
        assertEq(usedB, 0);
        assertLe(usedA + usedB, capacity);
        _honestEpochAndAdvance();

        // Next epoch the stake counts in the second pool only.
        uint256 limitB = _limit(attackerB);
        assertGt(limitB, 0);
        uint256 nextA = _use(attackerA, poolA, 1_000_000);
        uint256 nextB = _use(attackerB, poolB, 1_000_000);
        console2.log("s4  rewarded the epoch after, first pool / second pool ($):", nextA, nextB);
        assertEq(nextA, 0);
        assertEq(nextB, limitB);
    }

    // ═════════════════════════════════════════════════════════════════
    // 5. Splitting one stake across many pools
    // ═════════════════════════════════════════════════════════════════
    function test_s5_splitStakeAcrossTenPools() public {
        (address single, uint256 singleAgent) = _seller("single");
        _stake(single, singleAgent, 1_000_000, 104);
        address[10] memory many;
        uint256[10] memory manyAgents;
        for (uint256 i = 0; i < 10; ++i) {
            (many[i], manyAgents[i]) = _seller(string.concat("split", vm.toString(i)));
            _stake(many[i], manyAgents[i], 100_000, 104);
        }
        _honestEpochAndAdvance();
        uint256 whole = _use(single, singleAgent, 10_000_000);
        uint256 parts;
        for (uint256 i = 0; i < 10; ++i) {
            parts += _use(many[i], manyAgents[i], 10_000_000);
        }
        console2.log("s5  rewarded with one pool / with ten pools ($):", whole, parts);
        assertEq(parts, whole);
    }

    // ═════════════════════════════════════════════════════════════════
    // 6. Moving the network ratio that sets everyone's capacity
    // ═════════════════════════════════════════════════════════════════
    function test_s6_shortStakeCannotMoveTheNetworkRatio() public {
        // No minimum to fall back on: if the short stake were counted, capacity would drop.
        _setConfig(1);
        _honestEpoch();
        uint256 before = policy.capacityPointsPerAnts(currentEpoch());
        assertEq(before, 20_000);
        (, uint256 agent) = _seller("idle");
        _stake(makeAddr("whale"), agent, 30_000_000, 1); // 10x the network, one epoch
        _next();
        _honestEpochAndAdvance();
        // The epoch in which it was active is now "last epoch". The ratio has not moved.
        assertEq(policy.capacityPointsPerAnts(currentEpoch()), before);
        assertEq(_use(honestA, agentA, 20_000), 20_000);
    }

    /// A whale stakes 10x the network, committed, into an idle pool. That dilutes the network
    /// ratio. The minimum capacity is what stops honest pools from being squeezed.
    function test_s6_idleCommittedWhale_minimumCapacityProtectsHonestPools() public {
        _honestEpoch();
        (, uint256 agent) = _seller("idle");
        _stake(makeAddr("whale"), agent, 30_000_000, 104);
        _next();
        _honestEpochAndAdvance();
        // The raw ratio would be 2 x $30,000 / 33M ANTS; the $0.02 minimum holds instead.
        assertEq(policy.capacityPointsPerAnts(currentEpoch()), 20_000);
        assertEq(_use(honestA, agentA, 20_000), 20_000);
    }

    /// The same whale with the minimum set too low to help: honest pools are squeezed, the low
    /// figure can be pinned for the epoch by a checkpoint, and leaving early burns the whale.
    function test_s6_idleCommittedWhale_withoutAMinimumItSqueezesEveryone() public {
        _setConfig(1);
        _honestEpoch();
        uint256 before = policy.capacityPointsPerAnts(currentEpoch());
        (, uint256 agent) = _seller("idle");
        address whale = makeAddr("whale");
        uint256 pos = _stake(whale, agent, 30_000_000, 104);
        _next();
        _honestEpochAndAdvance();
        uint256 during = policy.checkpointCapacity(); // anyone can pin the epoch's figure
        console2.log("s6  capacity per ANTS before / with the whale (micro-USDC):", before, during);
        assertLt(during, before / 5);

        // The whale leaves in the same epoch and pays for it.
        vm.prank(whale);
        pools.withdrawStake(pos);
        console2.log("s6  ANTS burned by the whale's early exit:", 30_000_000 - token.balanceOf(whale) / ANTS);
        // The pinned figure stays for the rest of the epoch, and a second checkpoint returns it.
        assertEq(policy.checkpointCapacity(), during);
        uint256 honestRewarded = _use(honestA, agentA, 20_000);
        console2.log("s6  honest pool A rewarded out of $20,000 that epoch:", honestRewarded);
        assertLt(honestRewarded, 20_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // 7. A pool that is rewarded up to its capacity gets a committed backer
    // ═════════════════════════════════════════════════════════════════
    function test_s7_committedStakeRaisesAHotPoolsCapacityNextEpoch() public {
        // Pool B's real usage triples; only its capacity is rewarded.
        uint256 clipped = _use(honestB, agentB, 30_000);
        _use(honestA, agentA, 20_000);
        _stake(makeAddr("backer"), agentB, 1_000_000, 104);
        // Not this epoch: the new stake is not active yet.
        assertEq(_use(honestB, agentB, 30_000), 0);
        _next();
        uint256 after_ = _use(honestB, agentB, 30_000);
        console2.log("s7  hot pool rewarded before / after a committed backer ($):", clipped, after_);
        assertGt(after_, clipped);
    }

    // ═════════════════════════════════════════════════════════════════
    // 8. One long stake moved through several pools that hold short stake
    // ═════════════════════════════════════════════════════════════════

    /// A moved or new stake is scheduled in the destination before it is active there. Next to
    /// short stake that is active now, the two pool totals alone would count it in every pool it
    /// passes through. The lock time behind the active stake is what stops that.
    function test_s8_longStakeCycledThroughPoolsWithShortStake() public {
        (address sA, uint256 pA) = _seller("cycleA");
        (address sB, uint256 pB) = _seller("cycleB");
        (address sC, uint256 pC) = _seller("cycleC");
        address attacker = makeAddr("cycler");
        _stake(attacker, pA, 1_000_000, 1);
        _stake(attacker, pB, 1_000_000, 1);
        _stake(attacker, pC, 1_000_000, 1);
        _honestEpochAndAdvance();

        uint256 long = _stake(attacker, pA, 1_000_000, 104); // active from the next epoch
        uint256 usedA = _use(sA, pA, 10_000_000);
        vm.prank(attacker);
        long = pools.moveStake(long, pB);
        uint256 usedB = _use(sB, pB, 10_000_000);
        vm.prank(attacker);
        long = pools.moveStake(long, pC);
        uint256 usedC = _use(sC, pC, 10_000_000);
        console2.log("s8  rewarded while the long stake is not active anywhere ($):", usedA, usedB, usedC);
        assertEq(usedA + usedB + usedC, 0);
        _honestEpochAndAdvance();

        // Active in the last pool now; restake the short stake and cycle again.
        _stake(attacker, pA, 1_000_000, 1);
        _stake(attacker, pB, 1_000_000, 1);
        _honestEpochAndAdvance();
        uint256 limit = _limit(sC);
        usedC = _use(sC, pC, 10_000_000);
        vm.prank(attacker);
        long = pools.moveStake(long, pA);
        usedA = _use(sA, pA, 10_000_000);
        vm.prank(attacker);
        long = pools.moveStake(long, pB);
        usedB = _use(sB, pB, 10_000_000);
        console2.log("s8  one pool's limit / rewarded in the three pools ($):", limit, usedC, usedA + usedB);
        assertEq(usedC, limit);
        assertEq(usedA + usedB, 0);
    }

    /// What the pool totals cannot rule out: a long position's spare lock time can stand behind
    /// short stake in the same pool while another long stake is on its way in. The total stays
    /// within the stake active in the pool and within its lock time.
    function test_s8_spareLockTimeBoundsWhatShortStakeCanBack() public {
        (, uint256 pA) = _seller("anchorA");
        address attacker = makeAddr("anchorStaker");
        _stake(attacker, pA, 250_000, 104);
        _stake(attacker, pA, 1_000_000, 1);
        _honestEpochAndAdvance();

        assertEq(_eff(pA), 250_000);
        _stake(attacker, pA, 1_000_000, 104); // not active yet
        uint256 counted = _eff(pA);
        uint256 e = currentEpoch();
        uint256 active = pools.poolActiveStakeAtEpoch(pA, e) / ANTS;
        uint256 power = pools.poolWeightAtEpoch(pA, e) / ANTS;
        console2.log("s8  truly committed / counted / active now (ANTS):", uint256(250_000), counted, active);
        assertLe(counted, active);
        assertLe(counted * (COMMITMENT + 1), power);
    }

    /// The same limit across two pools: the stake active later is a live read, so one long stake
    /// that is on its way in can be moved and fill that figure in both pools in one epoch. Each
    /// pool still counts no more than its own active stake and its own lock time, so the short
    /// stake has to be staked and active in every pool it is counted in.
    function test_s8_aMovedStakeFillsTwoPoolsOnlyWithinTheirOwnStakeAndLockTime() public {
        (address sA, uint256 pA) = _seller("anchorA");
        (address sB, uint256 pB) = _seller("anchorB");
        address attacker = makeAddr("anchorStaker");
        _stake(attacker, pA, 250_000, 104);
        _stake(attacker, pA, 1_000_000, 1);
        _stake(attacker, pB, 250_000, 104);
        _stake(attacker, pB, 1_000_000, 1);
        _honestEpochAndAdvance();
        assertEq(_eff(pA) + _eff(pB), 500_000);

        uint256 e = currentEpoch();
        uint256 long = _stake(attacker, pA, 1_000_000, 104); // not active yet
        uint256 countedA = _eff(pA);
        uint256 usedA = _use(sA, pA, 10_000_000);
        vm.prank(attacker);
        pools.moveStake(long, pB);
        uint256 countedB = _eff(pB);
        uint256 usedB = _use(sB, pB, 10_000_000);
        console2.log("s8  truly committed / counted in the two pools (ANTS):", uint256(500_000), countedA + countedB);
        console2.log("s8  rewarded in the two pools ($):", usedA + usedB);

        // Known limit: more than the committed 250,000 counts in each pool.
        assertGt(countedA, 250_000);
        assertGt(countedB, 250_000);
        // The bound: each pool's own active stake and lock time.
        assertLe(countedA, pools.poolActiveStakeAtEpoch(pA, e) / ANTS);
        assertLe(countedB, pools.poolActiveStakeAtEpoch(pB, e) / ANTS);
        assertLe(countedA * (COMMITMENT + 1), pools.poolWeightAtEpoch(pA, e) / ANTS);
        assertLe(countedB * (COMMITMENT + 1), pools.poolWeightAtEpoch(pB, e) / ANTS);
        assertLe(usedA + usedB, (countedA + countedB) * policy.capacityPointsPerAnts(e) / USD);
    }

    // ═════════════════════════════════════════════════════════════════
    // 9. Reward weight is still rewarded usage x pool power
    // ═════════════════════════════════════════════════════════════════
    function test_s9_stakeAndLockStillMultiplyRewardedUsage() public {
        uint256 e = currentEpoch();
        // The same $1,000 of usage in a 2M pool and in a 1M pool, both at the longest lock.
        assertEq(_use(honestA, agentA, 1_000), 1_000);
        assertEq(_use(honestB, agentB, 1_000), 1_000);
        uint256 weightA = accounting.weightedPoolPointsByEpoch(e, agentA);
        uint256 weightB = accounting.weightedPoolPointsByEpoch(e, agentB);
        assertEq(weightA, 1_000 * USD * pools.poolWeightAtEpoch(agentA, e));
        assertEq(weightB, 1_000 * USD * pools.poolWeightAtEpoch(agentB, e));
        assertEq(weightA, 2 * weightB);
    }

    // ═════════════════════════════════════════════════════════════════
    // 10. Verification bonus and penalty for pools at their limit
    // ═════════════════════════════════════════════════════════════════
    function test_s10_verificationKeepsItsEffectAtTheLimit() public {
        // The real verification policy runs before the limit: +10% per verified service,
        // -4% x (DIFF services)^2.
        VerificationCountsMock counts = new VerificationCountsMock();
        AntseedVerificationPointsPolicy verification =
            new AntseedVerificationPointsPolicy(address(counts), address(accounting), 1_000, address(this));
        verification.setPenaltyBps(400);
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(verification));
        policies.registerPolicy(address(policy));

        assertEq(_limit(honestA), 40_000);
        assertEq(_limit(honestB), 20_000);
        counts.set(agentA, 2, 0); // 1.2x
        counts.set(agentB, 0, 1); // 0.96x

        // Both pools are offered far more usage than their limit.
        assertEq(_use(honestA, agentA, 100_000), 48_000); // the limit, with the bonus on top
        assertEq(_use(honestB, agentB, 100_000), 19_200); // the limit, less the penalty
        assertEq(_use(honestA, agentA, 100_000), 0);
        assertEq(_use(honestB, agentB, 100_000), 0);

        // Five DIFF services remove everything, at any volume.
        _next();
        counts.set(agentB, 0, 5);
        assertGt(_limit(honestB), 0);
        assertEq(_use(honestB, agentB, 100_000), 0);
    }

    // ═════════════════════════════════════════════════════════════════
    // 11. Usage a seller pays itself through buyers that use nobody else
    // ═════════════════════════════════════════════════════════════════
    function _selfDealer() internal returns (address seller, uint256 agentId) {
        (seller, agentId) = _seller("selfDealer");
        _stake(makeAddr("selfDealerStaker"), agentId, 1_000_000, 104);
        _honestEpochAndAdvance();
        // A buyer's points with one pool: at most 3x its points with other pools, plus $10.
        _setConfig(20_000, 30_000, 10 * USD);
    }

    function test_s11_buyersThatUseNobodyElseEarnOnlyTheFreeAllowance() public {
        (address dealer, uint256 agentX) = _selfDealer();
        assertGe(_limit(dealer), 20_000);

        // His own wallets pay him $10,000 each: every wallet earns the free $10 and no more.
        uint256 rewarded;
        for (uint256 i = 0; i < 10; ++i) {
            rewarded += _useAs(makeAddr(string.concat("sock", vm.toString(i))), dealer, agentX, 10_000);
        }
        assertEq(rewarded, 100);

        // A buyer with real usage elsewhere is rewarded in full with the same seller.
        assertEq(_use(dealer, agentX, 5_000), 5_000);
    }

    function test_s11_toBeRewardedHisBuyersHaveToPayOtherSellers() public {
        (address dealer, uint256 agentX) = _selfDealer();
        address sock = makeAddr("sock");
        assertEq(_useAs(sock, dealer, agentX, 10_000), 10);
        // $1,000 paid to an honest seller, which keeps it: $40 of that is rewarded there
        // (3 x the $10 he has elsewhere, plus the free $10).
        assertEq(_useAs(sock, honestB, agentB, 1_000), 40);
        // Back at his own pool that buys $120 of rewarded usage, not $10,000.
        assertEq(_useAs(sock, dealer, agentX, 10_000), 120);
    }

    /// Known limit: the rule counts pools, not owners.
    function test_s11_twoOwnPoolsGetAroundTheBuyerRule() public {
        (address dealer, uint256 agentX) = _selfDealer();
        (address second, uint256 agentY) = _seller("selfDealer2");
        _stake(makeAddr("selfDealerStaker2"), agentY, 1_000_000, 104);
        _next();

        address sock = makeAddr("sock");
        uint256 last;
        for (uint256 i = 0; i < 6; ++i) {
            last = i % 2 == 0 ? _useAs(sock, dealer, agentX, 10_000) : _useAs(sock, second, agentY, 10_000);
        }
        // Alternating between his two pools roughly triples what counts on each hop.
        assertGt(last, 1_000);
    }
}
