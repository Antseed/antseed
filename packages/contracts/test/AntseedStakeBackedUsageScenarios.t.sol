// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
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

/// Scenarios for the stake-backed usage policy, run against the real seller pools, seller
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

    // Two pools: 2M and 1M ANTS at max lock.
    address steadyA;
    address steadyB;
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
        _setConfig(20_000); // $0.02 of usage per committed ANTS per epoch

        (steadyA, agentA) = _seller("steadyA");
        (steadyB, agentB) = _seller("steadyB");
        _stake(makeAddr("stakerA"), agentA, 2_000_000, 104);
        _stake(makeAddr("stakerB"), agentB, 1_000_000, 104);
        _next();
    }

    // ─── emissions gate stand-in ─────────────────────────────────────
    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - genesis) / 1 weeks;
    }

    function effectiveEpoch() external pure returns (uint256) {
        return 1;
    }

    // ─── helpers ─────────────────────────────────────────────────────
    function _setConfig(uint64 pointsPerAnts) internal {
        _setConfig(pointsPerAnts, 0);
    }

    function _setConfig(uint64 pointsPerAnts, uint128 maxCommittedStake) internal {
        policy.setConfig(
            AntseedStakeBackedUsagePolicy.Config({
                enabled: true,
                commitmentEpochs: COMMITMENT,
                maxCommittedStake: maxCommittedStake,
                pointsPerAnts: pointsPerAnts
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

    /// Offer `usd` of usage to a seller; returns how much of it was rewarded, in whole dollars.
    function _use(address seller, uint256 agentId, uint256 usd) internal returns (uint256 rewarded) {
        return _usePoints(seller, agentId, usd) / USD;
    }

    /// Returns the seller points booked and checks that the buyer's totals moved by the same
    /// amount.
    function _usePoints(address seller, uint256 agentId, uint256 usd) internal returns (uint256 booked) {
        uint256 e = currentEpoch();
        uint256 before = accounting.agentPoolPointsByEpoch(e, agentId);
        uint256 withPool = accounting.buyerAgentUsageTotal(buyer, agentId).points;
        uint256 inTotal = accounting.buyerUsageTotal(buyer).points;
        accounting.accruePoints(bytes32(0), buyer, seller, usd * USD);
        booked = accounting.agentPoolPointsByEpoch(e, agentId) - before;
        assertEq(accounting.buyerAgentUsageTotal(buyer, agentId).points - withPool, booked, "buyer points with the pool");
        assertEq(accounting.buyerUsageTotal(buyer).points - inTotal, booked, "buyer points in total");
    }

    function _limit(address seller) internal view returns (uint256) {
        (uint256 limit,) = policy.usageLimit(seller);
        return limit / USD;
    }

    function _eff(uint256 agentId) internal view returns (uint256) {
        return policy.committedStake(agentId, currentEpoch()) / ANTS;
    }

    // ═════════════════════════════════════════════════════════════════
    // The limit
    // ═════════════════════════════════════════════════════════════════
    function test_limitIsPointsPerAntsTimesCommittedStake() public view {
        // 2M and 1M ANTS at $0.02 each.
        assertEq(_limit(steadyA), 40_000);
        assertEq(_limit(steadyB), 20_000);
        assertEq(_eff(agentA), 2_000_000);
    }

    function test_usageUnderTheLimitIsRewardedInFull() public {
        assertEq(_use(steadyA, agentA, 20_000), 20_000);
        assertEq(_use(steadyA, agentA, 20_000), 20_000);
    }

    function test_usageAboveTheLimitIsCutAndLaterUsageEarnsNothing() public {
        assertEq(_use(steadyA, agentA, 30_000), 30_000);
        // Only $10,000 of room left: the settlement is cut to it, buyer and seller alike.
        assertEq(_use(steadyA, agentA, 30_000), 10_000);
        assertEq(_usePoints(steadyA, agentA, 1), 0);
        // The other pool is untouched.
        assertEq(_use(steadyB, agentB, 20_000), 20_000);
    }

    function test_limitResetsEachEpoch() public {
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
        _next();
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Committed stake
    // ═════════════════════════════════════════════════════════════════
    function test_stakeLockedShorterThanTheCommitmentDoesNotCount() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, COMMITMENT);
        _next();
        assertEq(_eff(agent), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_stakeLockedPastTheCommitmentCountsUntilItNoLongerReaches() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, COMMITMENT + 1);
        _next();
        assertEq(_eff(agent), 1_000_000);
        assertEq(_use(entrant, agent, 100_000), 20_000);
        _next();
        // One epoch on, the lock no longer reaches the commitment horizon.
        assertEq(_eff(agent), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_stakeThatHasNotActivatedDoesNotCount() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, 104);
        assertEq(_eff(agent), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_aSellerWithoutStakeEarnsNothing() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _next();
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    // ═════════════════════════════════════════════════════════════════
    // Splitting and the per-pool ceiling
    // ═════════════════════════════════════════════════════════════════
    function test_splittingStakeAcrossPoolsGainsNothing() public {
        (address one, uint256 agentOne) = _seller("one");
        (address a, uint256 agentSplitA) = _seller("splitA");
        (address b, uint256 agentSplitB) = _seller("splitB");
        _stake(one, agentOne, 1_000_000, 104);
        _stake(a, agentSplitA, 500_000, 104);
        _stake(b, agentSplitB, 500_000, 104);
        _next();
        uint256 single = _use(one, agentOne, 1_000_000);
        uint256 split = _use(a, agentSplitA, 1_000_000) + _use(b, agentSplitB, 1_000_000);
        assertEq(single, 20_000);
        assertEq(split, single);
    }

    function test_maxCommittedStakeCapsOnePool() public {
        _setConfig(20_000, 1_500_000 * uint128(ANTS));
        assertEq(_eff(agentA), 1_500_000);
        assertEq(_limit(steadyA), 30_000);
        // Under the ceiling: unchanged.
        assertEq(_limit(steadyB), 20_000);
        assertEq(_use(steadyA, agentA, 100_000), 30_000);

        // More stake behind the capped pool adds nothing.
        _stake(makeAddr("more"), agentA, 1_000_000, 104);
        _next();
        assertEq(_limit(steadyA), 30_000);
    }

    function test_maxCommittedStakeIsPerPool() public {
        // The ceiling bounds one pool. Splitting the same stake across pools gets around it.
        _setConfig(20_000, 500_000 * uint128(ANTS));
        (address one, uint256 agentOne) = _seller("one");
        (address a, uint256 agentSplitA) = _seller("splitA");
        (address b, uint256 agentSplitB) = _seller("splitB");
        _stake(one, agentOne, 1_000_000, 104);
        _stake(a, agentSplitA, 500_000, 104);
        _stake(b, agentSplitB, 500_000, 104);
        _next();
        assertEq(_use(one, agentOne, 1_000_000), 10_000);
        assertEq(_use(a, agentSplitA, 1_000_000) + _use(b, agentSplitB, 1_000_000), 20_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Owner settings
    // ═════════════════════════════════════════════════════════════════
    function test_ownerChangeAppliesToTheNextSettlement() public {
        assertEq(_use(steadyA, agentA, 30_000), 30_000);
        _setConfig(10_000); // $0.01 per ANTS: the pool's limit is now $20,000, already used
        assertEq(_usePoints(steadyA, agentA, 1_000), 0);
        _setConfig(40_000); // $80,000
        assertEq(_use(steadyA, agentA, 100_000), 50_000);
    }

    function test_disablingPassesEverythingThrough() public {
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
        policy.setConfig(
            AntseedStakeBackedUsagePolicy.Config({
                enabled: false, commitmentEpochs: COMMITMENT, maxCommittedStake: 0, pointsPerAnts: 0
            })
        );
        assertEq(_use(steadyA, agentA, 100_000), 100_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Other modifiers
    // ═════════════════════════════════════════════════════════════════
    function test_limitIsOnBookedPointsAfterTheOtherModifiers() public {
        // The real verification policy runs before the limit: +10% per verified service,
        // -4% x (DIFF services)^2. The limit is on the points booked after it.
        VerificationCountsMock counts = new VerificationCountsMock();
        AntseedVerificationPointsPolicy verification =
            new AntseedVerificationPointsPolicy(address(counts), address(accounting), 1_000, address(this));
        verification.setPenaltyBps(400);
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(verification));
        policies.registerPolicy(address(policy));
        counts.set(agentA, 2, 0); // 1.2x
        counts.set(agentB, 0, 1); // 0.96x

        // Below the limit the bonus and penalty apply as usual.
        assertEq(_usePoints(steadyA, agentA, 10_000), 12_000 * USD);
        assertEq(_usePoints(steadyB, agentB, 10_000), 9_600 * USD);
        // At the limit, both book exactly the limit: the bonus pool gets there on less usage.
        assertEq(_usePoints(steadyA, agentA, 100_000), 28_000 * USD);
        assertEq(_usePoints(steadyB, agentB, 100_000), 10_400 * USD);
        assertEq(_usePoints(steadyA, agentA, 100_000), 0);

        // Five DIFF services remove everything, at any volume.
        _next();
        counts.set(agentB, 0, 5);
        assertEq(_usePoints(steadyB, agentB, 100_000), 0);
    }
}
