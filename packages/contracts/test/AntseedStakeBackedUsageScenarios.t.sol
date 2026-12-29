// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPointsPolicy } from "../policies/AntseedVerificationPointsPolicy.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { AntseedSellerRegistry } from "../sellers/AntseedSellerRegistry.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockLegacySellerStaking } from "./mocks/MockLegacySellerStaking.sol";
import { MockVerificationResults } from "./mocks/MockVerificationResults.sol";
import { MockPointsModifier } from "./mocks/MockPointsModifier.sol";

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

    // Two pools: 2M and 1M ANTS at max lock, which counts in full every epoch.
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
        policy = _newPolicy();
        policies.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(policies));
        policy.setPointsPerAnts(20_000); // $0.02 of usage per staked ANTS per epoch

        (steadyA, agentA) = _seller("steadyA");
        (steadyB, agentB) = _seller("steadyB");
        _stakeMaxLock(makeAddr("stakerA"), agentA, 2_000_000);
        _stakeMaxLock(makeAddr("stakerB"), agentB, 1_000_000);
        _next();
    }

    /// The policy under test; a later version of the policy runs these scenarios by overriding it.
    function _newPolicy() internal virtual returns (AntseedStakeBackedUsagePolicy) {
        return new AntseedStakeBackedUsagePolicy(address(accounting), address(this));
    }

    // ─── emissions gate stand-in ─────────────────────────────────────
    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - genesis) / 1 weeks;
    }

    function effectiveEpoch() external pure returns (uint256) {
        return 1;
    }

    // ─── helpers ─────────────────────────────────────────────────────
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

    function _stakeMaxLock(address staker, uint256 agentId, uint256 ants) internal {
        uint256 id = _stake(staker, agentId, ants, pools.MAX_STAKE_EPOCHS());
        vm.prank(staker);
        pools.enableMaxLock(id);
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
        uint256 buyerBooked;
        (booked, buyerBooked) = _record(seller, agentId, usd);
        assertEq(buyerBooked, booked, "buyer points with the pool");
    }

    /// Settle `usd` of usage; returns the seller points booked with the pool and the buyer points
    /// booked with it, after checking the buyer's totals moved with the pool's.
    function _record(address seller, uint256 agentId, uint256 usd)
        internal
        returns (uint256 sellerBooked, uint256 buyerBooked)
    {
        uint256 e = currentEpoch();
        uint256 before = accounting.agentPoolPointsByEpoch(e, agentId);
        uint256 withPool = accounting.buyerAgentUsageTotal(buyer, agentId).points;
        uint256 inTotal = accounting.buyerUsageTotal(buyer).points;
        accounting.accruePoints(bytes32(0), buyer, seller, usd * USD);
        sellerBooked = accounting.agentPoolPointsByEpoch(e, agentId) - before;
        buyerBooked = accounting.buyerAgentUsageTotal(buyer, agentId).points - withPool;
        assertEq(accounting.buyerUsageTotal(buyer).points - inTotal, buyerBooked, "buyer points in total");
    }

    /// Put `modifier_` in the chain just before the cap, which stays last.
    function _insertBeforeCap(address modifier_) internal {
        policies.removePolicy(address(policy));
        policies.registerPolicy(modifier_);
        policies.registerPolicy(address(policy));
    }

    function _cap(address seller) internal view returns (uint256) {
        (uint256 cap,) = policy.pointsCap(seller);
        return cap / USD;
    }

    // ═════════════════════════════════════════════════════════════════
    // The cap
    // ═════════════════════════════════════════════════════════════════
    function test_capIsPointsPerAntsTimesActiveStake() public view {
        // 2M and 1M ANTS at $0.02 each.
        assertEq(_cap(steadyA), 40_000);
        assertEq(_cap(steadyB), 20_000);
    }

    function test_usageUnderTheCapIsRewardedInFull() public {
        assertEq(_use(steadyA, agentA, 20_000), 20_000);
        assertEq(_use(steadyA, agentA, 20_000), 20_000);
    }

    function test_usageAboveTheCapIsCutAndLaterUsageEarnsNothing() public {
        assertEq(_use(steadyA, agentA, 30_000), 30_000);
        // Only $10,000 of room left: the settlement is cut to it, buyer and seller alike.
        assertEq(_use(steadyA, agentA, 30_000), 10_000);
        assertEq(_usePoints(steadyA, agentA, 1), 0);
        // The other pool is untouched.
        assertEq(_use(steadyB, agentB, 20_000), 20_000);
    }

    function test_capResetsEachEpoch() public {
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
        _next();
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Stake
    // ═════════════════════════════════════════════════════════════════
    function test_stakeEndingWithinTheCommitmentDoesNotCount() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, 10); // active for 10 epochs: ends one short of the window
        _next();
        assertEq(_cap(entrant), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_stakeCountsForTheLockLeftAboveTheWindowUntilNoneIsLeft() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, 57); // 57 epochs left once active: 47 of 94 above the window
        _next();
        assertEq(_cap(entrant), 10_000);
        assertEq(_use(entrant, agent, 100_000), 10_000);
        // Each epoch the lock left shrinks by one.
        _next();
        assertEq(_cap(entrant), 9_787); // 46 of 94
        for (uint256 i = 0; i < 46; ++i) {
            _next();
        }
        assertEq(_cap(entrant), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_shortStakeOnTopOfCommittedStakeLowersTheFigure() public {
        _stake(makeAddr("burst"), agentB, 5_000_000, 2);
        _next();
        // 6M active, 5M of it with 2 epochs left: (104M + 10M - 60M) / 94 = 574,468 ANTS.
        assertEq(_cap(steadyB), 11_489);
    }

    function test_stakeThatHasNotActivatedDoesNotCount() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 1_000_000, pools.MAX_STAKE_EPOCHS());
        assertEq(_cap(entrant), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_aSellerWithoutStakeEarnsNothing() public {
        (address entrant, uint256 agent) = _seller("entrant");
        _next();
        assertEq(_usePoints(entrant, agent, 1_000), 0);
    }

    function test_aMovedPositionCountsInOnePoolAtMost() public {
        (address entrant, uint256 agent) = _seller("entrant");
        address staker = makeAddr("mover");
        uint256 id = _stake(staker, agentB, 1_000_000, pools.MAX_STAKE_EPOCHS());
        _next();
        assertEq(_cap(steadyB), 40_000);

        vm.prank(staker);
        pools.moveStake(id, agent);
        // The position stays in the source this epoch and counts in the destination only once
        // it is active there.
        assertEq(_cap(steadyB), 40_000);
        assertEq(_cap(entrant), 0);
        assertEq(_usePoints(entrant, agent, 1_000), 0);

        _next();
        assertEq(_cap(steadyB), 20_000);
        assertEq(_cap(entrant), 19_787); // 103 epochs left: 93 of 94
    }

    function test_aMovedPositionCannotBackTheDestinationThroughStakeAboutToExpire() public {
        // The destination's own stake is active this epoch only; the moved position takes over
        // from the next one, so every epoch of the window has 1M ANTS in the destination.
        (address entrant, uint256 agent) = _seller("entrant");
        _stake(entrant, agent, 10_000_000, 1);
        address staker = makeAddr("mover");
        uint256 id = _stake(staker, agentB, 1_000_000, pools.MAX_STAKE_EPOCHS());
        _next();
        // The source fills its cap against the position first.
        assertEq(_use(steadyB, agentB, 100_000), 40_000);

        vm.prank(staker);
        pools.moveStake(id, agent);
        // Nothing active in the destination now has more than the window left, so the moved
        // position does not back a second cap this epoch, however much stake is expiring there.
        assertEq(_cap(entrant), 0);
        assertEq(_usePoints(entrant, agent, 100_000), 0);
    }

    // ═════════════════════════════════════════════════════════════════
    // Buyer points above the cap
    // ═════════════════════════════════════════════════════════════════
    function test_aboveTheCapBuyersKeepTheirShareAndTheSellerNothing() public {
        policy.setBuyerBpsAboveCap(1_000); // 10%
        // The seller side stops at the $40,000 cap; the buyer also gets 10% of the $20,000 above.
        (uint256 sellerBooked, uint256 buyerBooked) = _record(steadyA, agentA, 50_000);
        assertEq(sellerBooked, 40_000 * USD);
        assertEq(buyerBooked, 41_000 * USD);
        (sellerBooked, buyerBooked) = _record(steadyA, agentA, 10_000);
        assertEq(sellerBooked, 0);
        assertEq(buyerBooked, 1_000 * USD);
        // The cap still resets each epoch.
        _next();
        assertEq(_use(steadyA, agentA, 10_000), 10_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Splitting
    // ═════════════════════════════════════════════════════════════════
    function test_splittingStakeAcrossPoolsGainsNothing() public {
        (address one, uint256 agentOne) = _seller("one");
        (address a, uint256 agentSplitA) = _seller("splitA");
        (address b, uint256 agentSplitB) = _seller("splitB");
        uint256 maxLock = pools.MAX_STAKE_EPOCHS();
        _stake(one, agentOne, 1_000_000, maxLock);
        _stake(a, agentSplitA, 500_000, maxLock);
        _stake(b, agentSplitB, 500_000, maxLock);
        _next();
        uint256 single = _use(one, agentOne, 1_000_000);
        uint256 split = _use(a, agentSplitA, 1_000_000) + _use(b, agentSplitB, 1_000_000);
        assertEq(single, 20_000);
        assertEq(split, single);
    }

    // ═════════════════════════════════════════════════════════════════
    // Owner settings
    // ═════════════════════════════════════════════════════════════════
    function test_ownerChangeAppliesToTheNextSettlement() public {
        assertEq(_use(steadyA, agentA, 30_000), 30_000);
        policy.setPointsPerAnts(10_000); // $0.01 per ANTS: the pool's cap is now $20,000, already used
        assertEq(_usePoints(steadyA, agentA, 1_000), 0);
        policy.setPointsPerAnts(40_000); // $80,000
        assertEq(_use(steadyA, agentA, 100_000), 50_000);
    }

    function test_disablingPassesEverythingThrough() public {
        assertEq(_use(steadyA, agentA, 100_000), 40_000);
        policy.setPointsPerAnts(0);
        assertEq(_use(steadyA, agentA, 100_000), 100_000);
    }

    // ═════════════════════════════════════════════════════════════════
    // Other modifiers
    // ═════════════════════════════════════════════════════════════════
    function test_verificationScalesTheCap() public {
        // The real verification policy runs before the cap: +10% per verified service,
        // -4% x (DIFF services)^2. The cap is scaled by the same factor as the points.
        MockVerificationResults counts = new MockVerificationResults();
        AntseedVerificationPointsPolicy verification =
            new AntseedVerificationPointsPolicy(address(counts), address(accounting), 1_000, address(this));
        verification.setPenaltyBps(400);
        _insertBeforeCap(address(verification));
        counts.set(agentA, 2, 0); // 1.2x
        counts.set(agentB, 0, 1); // 0.96x

        // Below the cap the bonus and penalty apply as usual.
        assertEq(_usePoints(steadyA, agentA, 10_000), 12_000 * USD);
        assertEq(_usePoints(steadyB, agentB, 10_000), 9_600 * USD);
        // The same $40,000 and $20,000 of usage fill each cap: $48,000 and $19,200 of points.
        assertEq(_cap(steadyA), 48_000);
        assertEq(_cap(steadyB), 19_200);
        assertEq(_usePoints(steadyA, agentA, 100_000), 36_000 * USD);
        assertEq(_usePoints(steadyB, agentB, 100_000), 9_600 * USD);
        assertEq(_usePoints(steadyA, agentA, 100_000), 0);

        // Five DIFF services remove everything, at any volume, and the cap with it.
        _next();
        counts.set(agentB, 0, 5);
        assertEq(_cap(steadyB), 0);
        assertEq(_usePoints(steadyB, agentB, 100_000), 0);
    }

    function test_buyerPointsStayWithinTheCapWhenAnEarlierModifierHalvesTheSellerSide() public {
        _insertBeforeCap(address(new MockPointsModifier(5_000, 10_000, false)));

        // The halving scales the cap to $20,000 of points. Six settlements of $20,000 book
        // $10,000 each until it is full.
        uint256 sellerBooked;
        for (uint256 i = 0; i < 6; ++i) {
            sellerBooked += _usePoints(steadyA, agentA, 20_000);
        }
        assertEq(sellerBooked, 20_000 * USD);
        // _usePoints checks the buyer booked the same as the seller each time, so the buyer's
        // total with the pool is within the cap too.
        assertEq(accounting.buyerAgentUsageTotal(buyer, agentA).points, 20_000 * USD);
    }

    function test_buyerPointsNeverExceedSellerPoints() public {
        _insertBeforeCap(address(new MockPointsModifier(10_000, 5_000, false)));
        accounting.accruePoints(bytes32(0), buyer, steadyA, 1_000 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(currentEpoch(), agentA), 1_000 * USD);
        assertEq(accounting.buyerAgentUsageTotal(buyer, agentA).points, 500 * USD);
    }

    function test_aModifierAfterTheCapMakesItStepAsideUntilItIsLastAgain() public {
        // Appending a modifier the usual way puts it after the cap: points keep flowing, uncapped.
        address bonus = address(new MockPointsModifier(12_000, 12_000, false));
        policies.registerPolicy(bonus);
        assertEq(_usePoints(steadyA, agentA, 100_000), 120_000 * USD);

        // Moving the cap back to the end restores it; in the next epoch it caps again, with the
        // earlier bonus now counted in the cap.
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(policy));
        _next();
        assertEq(_cap(steadyA), 48_000);
        assertEq(_usePoints(steadyA, agentA, 100_000), 48_000 * USD);
    }

    function test_offItDoesNotCareWhereItSits() public {
        policies.registerPolicy(address(new MockPointsModifier(12_000, 12_000, false)));
        policy.setPointsPerAnts(0);
        assertEq(_usePoints(steadyA, agentA, 1_000), 1_200 * USD);
    }
}
