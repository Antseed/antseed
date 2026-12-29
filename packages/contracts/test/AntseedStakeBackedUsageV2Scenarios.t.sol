// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedUsageRewards } from "../emissions/AntseedUsageRewards.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedStakeBackedUsagePolicyV2 } from "../policies/AntseedStakeBackedUsagePolicyV2.sol";
import { AntseedStakeBackedUsageScenariosTest } from "./AntseedStakeBackedUsageScenarios.t.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockPointsModifier } from "./mocks/MockPointsModifier.sol";

contract StakeBackedV2AgentLookupMock {
    mapping(address => uint256) public agentIdBySeller;

    function setAgent(address seller, uint256 agentId) external {
        agentIdBySeller[seller] = agentId;
    }

    function getAgentId(address seller) external view returns (uint256) {
        return agentIdBySeller[seller];
    }
}

contract StakeBackedV2DepositsMock {
    mapping(address => address) public operatorOf;

    function setOperator(address buyer, address operator) external {
        operatorOf[buyer] = operator;
    }

    function getOperator(address buyer) external view returns (address) {
        return operatorOf[buyer];
    }
}

/// A pool weight policy that counts half of every pool's power.
contract StakeBackedV2HalfPowerPolicy is IAntseedPoolWeightPolicy {
    function poolWeight(uint256, uint256, uint256 poolPower) external pure returns (uint256) {
        return poolPower / 2;
    }
}

/// A pool weight policy that counts half of a pool's power for the accounting and reverts for any
/// other caller.
contract StakeBackedV2AccountingOnlyWeightPolicy is IAntseedPoolWeightPolicy {
    address internal immutable _accounting;

    constructor(address accounting) {
        _accounting = accounting;
    }

    function poolWeight(uint256, uint256, uint256 poolPower) external view returns (uint256) {
        require(msg.sender == _accounting, "accounting only");
        return poolPower / 2;
    }
}

/// Every scenario of the first version's cap, run against the second version with no buyer
/// reference weight set.
contract AntseedStakeBackedUsageV2CapScenariosTest is AntseedStakeBackedUsageScenariosTest {
    function _newPolicy() internal override returns (AntseedStakeBackedUsagePolicy) {
        return AntseedStakeBackedUsagePolicy(
            address(new AntseedStakeBackedUsagePolicyV2(address(accounting), address(this)))
        );
    }
}

/// Scenarios for the flat buyer weight, run against the real emissions gate, seller pools, usage
/// accounting, usage rewards and points policy registry. The identity registry, the seller lookup
/// and the deposits contract are stand-ins.
contract AntseedStakeBackedUsageV2ScenariosTest is Test {
    ANTSToken token;
    AntseedEmissionsGate gate;
    AntseedSellerPools pools;
    AntseedUsageAccounting accounting;
    AntseedUsageRewards rewards;
    AntseedPointsPolicyRegistry policies;
    AntseedStakeBackedUsagePolicyV2 policy;
    MockERC8004Registry identity;
    StakeBackedV2AgentLookupMock agentLookup;
    StakeBackedV2DepositsMock deposits;

    address constant KNOWN_ANTS_TOKEN = 0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263;
    bytes32 constant USAGE_MINTER_ID = keccak256("antseed.emissions.usage.v1");
    uint256 constant USD = 1e6;
    uint256 constant ANTS = 1e18;
    uint256 constant BPS = 10_000;
    uint256 constant POINTS_PER_ANTS = 20_000; // $0.02 of usage per committed ANTS per epoch
    uint256 constant BUYERS_PER_POOL = 20; // enough that no buyer reaches the per-account reward cap
    uint256 constant EPOCH = 5;
    /// A test tolerance, not a guarantee of the policy: these scenarios settle whole dollars, where
    /// rounding down per settlement stays within one part in 10,000.
    uint256 constant ROUNDING = 1e14;

    address operator = makeAddr("operator");
    // 2M and 20k ANTS at the longest lock: the large pool has 100 times the small one's power.
    address large = makeAddr("large");
    address small = makeAddr("small");
    uint256 largeAgent;
    uint256 smallAgent;
    uint256 flatWeight;

    function setUp() public {
        vm.warp(1_700_000_000);
        deployCodeTo("ANTSToken.sol:ANTSToken", KNOWN_ANTS_TOKEN);
        token = ANTSToken(KNOWN_ANTS_TOKEN);
        AntseedRegistry registry = new AntseedRegistry();
        agentLookup = new StakeBackedV2AgentLookupMock();
        identity = new MockERC8004Registry();
        deposits = new StakeBackedV2DepositsMock();
        address teamWallet = makeAddr("team");
        address reserve = makeAddr("reserve");
        registry.setAntsToken(address(token));
        registry.setEmissions(makeAddr("legacy controller"));
        registry.setTeamWallet(teamWallet);
        registry.setProtocolReserve(reserve);
        registry.setDeposits(address(deposits));
        registry.setStaking(address(agentLookup));
        registry.setIdentityRegistry(address(identity));
        token.setRegistry(address(registry));
        token.enableTransfers();

        gate = new AntseedEmissionsGate(teamWallet, reserve, 15_000, 15_000);
        _warpEpoch(EPOCH - 1);
        token.setRegistry(address(gate));
        // No bucket mints until the legacy escrow is settled.
        gate.fundLegacyEscrow(makeAddr("legacy escrow"));

        pools = new AntseedSellerPools(address(token), address(gate), address(identity), address(agentLookup));
        token.setTransferWhitelist(address(pools), true);
        accounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        registry.setEmissions(address(accounting));
        rewards = new AntseedUsageRewards(address(gate), address(accounting), address(identity), address(deposits));
        gate.setMinter(USAGE_MINTER_ID, address(rewards), 20_000, true);

        policies = new AntseedPointsPolicyRegistry(address(this));
        policy = new AntseedStakeBackedUsagePolicyV2(address(accounting), address(this));
        policy.setPointsPerAnts(POINTS_PER_ANTS);
        policy.setBuyerBpsAboveCap(1_000);
        policies.registerPolicy(address(policy));
        accounting.setPointsPolicy(address(policies));

        largeAgent = _pool(large, 2_000_000);
        smallAgent = _pool(small, 20_000);
        // The power of 5,000 ANTS at the longest lock: both pools are above it.
        flatWeight = 5_000 * ANTS * pools.MAX_STAKE_EPOCHS();
        _warpEpoch(EPOCH);
    }

    // ─── helpers ─────────────────────────────────────────────────────

    function _warpEpoch(uint256 epoch) internal {
        vm.warp(gate.genesis() + gate.epochDuration() * epoch + 1);
    }

    function _pool(address seller, uint256 ants) internal returns (uint256 agentId) {
        agentId = identity.register();
        identity.setOwner(agentId, seller);
        agentLookup.setAgent(seller, agentId);
        address staker = makeAddr(string.concat("staker of ", vm.toString(seller)));
        deal(address(token), staker, ants * ANTS);
        vm.startPrank(staker);
        token.approve(address(pools), ants * ANTS);
        uint256 positionId = pools.stake(agentId, ants * ANTS, pools.MAX_STAKE_EPOCHS());
        pools.enableMaxLock(positionId);
        vm.stopPrank();
    }

    function _buyer(address seller, uint256 index) internal returns (address buyer) {
        buyer = makeAddr(string.concat("buyer ", vm.toString(seller), " ", vm.toString(index)));
        deposits.setOperator(buyer, operator);
    }

    function _use(address buyer, address seller, uint256 points) internal {
        accounting.accruePoints(keccak256(abi.encode(buyer, seller, points)), buyer, seller, points);
    }

    /// `BUYERS_PER_POOL` buyers at each pool, each settling `usd` once.
    function _useAtBothPools(uint256 usd) internal {
        for (uint256 index = 0; index < BUYERS_PER_POOL; ++index) {
            _use(_buyer(large, index), large, usd * USD);
            _use(_buyer(small, index), small, usd * USD);
        }
    }

    /// Set the reference and move to the next epoch, where it applies.
    function _enableFlat() internal returns (uint256 epoch) {
        policy.setBuyerReferenceWeight(flatWeight);
        epoch = EPOCH + 1;
        _warpEpoch(epoch);
    }

    function _weightedBuyerPoints(address seller, uint256 index, uint256 epoch) internal returns (uint256) {
        return accounting.weightedBuyerPointsByEpoch(epoch, _buyer(seller, index));
    }

    function _pointsCap(address seller) internal view returns (uint256 pointsCap) {
        (pointsCap,) = policy.pointsCap(seller);
    }

    // ═════════════════════════════════════════════════════════════════
    // The buyer reward
    // ═════════════════════════════════════════════════════════════════

    function test_withoutAReferenceTheLargePoolPays100TimesTheBuyerReward() public {
        _useAtBothPools(10);
        _warpEpoch(EPOCH + 1);
        uint256 atLarge = rewards.pendingBuyerReward(_buyer(large, 0), EPOCH);
        uint256 atSmall = rewards.pendingBuyerReward(_buyer(small, 0), EPOCH);
        assertGt(atSmall, 0);
        assertApproxEqRel(atLarge, 100 * atSmall, ROUNDING);
    }

    function test_sameUsageEarnsTheSameBuyerRewardAtBothPools() public {
        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        _warpEpoch(epoch + 1);

        uint256 atLarge = rewards.pendingBuyerReward(_buyer(large, 0), epoch);
        uint256 atSmall = rewards.pendingBuyerReward(_buyer(small, 0), epoch);
        assertGt(atLarge, 0);
        assertApproxEqRel(atLarge, atSmall, ROUNDING);
        // Forty buyers with the same usage: each holds a fortieth of the buyer budget.
        assertApproxEqRel(atLarge, rewards.buyerEpochBudget(epoch) / (2 * BUYERS_PER_POOL), ROUNDING);
    }

    function test_theSameRewardIsWhatTheOperatorIsMinted() public {
        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        _warpEpoch(epoch + 1);

        address atLarge = _buyer(large, 0);
        address atSmall = _buyer(small, 0);
        uint256 pendingAtLarge = rewards.pendingBuyerReward(atLarge, epoch);
        uint256 pendingAtSmall = rewards.pendingBuyerReward(atSmall, epoch);
        // Both buyers share one operator, so each claim is read off its balance in turn.
        uint256 before = token.balanceOf(operator);
        vm.prank(operator);
        rewards.claimBuyerReward(atLarge, epoch);
        uint256 paidAtLarge = token.balanceOf(operator) - before;
        vm.prank(operator);
        rewards.claimBuyerReward(atSmall, epoch);
        uint256 paidAtSmall = token.balanceOf(operator) - before - paidAtLarge;

        assertGt(paidAtLarge, 0);
        assertEq(paidAtLarge, pendingAtLarge);
        assertEq(paidAtSmall, pendingAtSmall);
        assertApproxEqRel(paidAtLarge, paidAtSmall, ROUNDING);
        assertEq(token.balanceOf(atLarge), 0, "buyer wallet received funds");
        assertEq(token.balanceOf(atSmall), 0, "buyer wallet received funds");
    }

    function test_buyerIsBookedWithTheReferenceAtBothPools() public {
        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        // The small pool's weight is a whole multiple of the reference, so it books exactly.
        assertEq(_weightedBuyerPoints(small, 0, epoch), 10 * USD * flatWeight);
        assertApproxEqRel(_weightedBuyerPoints(large, 0, epoch), 10 * USD * flatWeight, ROUNDING);
        assertLe(_weightedBuyerPoints(large, 0, epoch), 10 * USD * flatWeight, "rounded up");
    }

    function test_poolBelowTheReferenceKeepsItsOwnWeight() public {
        address tiny = makeAddr("tiny");
        uint256 tinyAgent = _pool(tiny, 1_000);
        uint256 epoch = _enableFlat();
        address buyer = _buyer(tiny, 0);
        _use(buyer, tiny, 10 * USD);
        assertEq(accounting.buyerPointsByEpoch(epoch, buyer), 10 * USD);
        assertEq(
            accounting.weightedBuyerPointsByEpoch(epoch, buyer), 10 * USD * pools.poolWeightAtEpoch(tinyAgent, epoch)
        );
        assertLt(pools.poolWeightAtEpoch(tinyAgent, epoch), flatWeight);
    }

    function test_referenceSetDuringAnEpochAppliesFromTheNext() public {
        _use(_buyer(large, 0), large, 10 * USD);
        policy.setBuyerReferenceWeight(flatWeight);
        _use(_buyer(large, 1), large, 10 * USD);
        // Both settlements of the epoch are booked with the pool's own weight.
        assertEq(_weightedBuyerPoints(large, 0, EPOCH), _weightedBuyerPoints(large, 1, EPOCH));
        assertEq(accounting.buyerPointsByEpoch(EPOCH, _buyer(large, 1)), 10 * USD);

        _warpEpoch(EPOCH + 1);
        _use(_buyer(large, 1), large, 10 * USD);
        assertApproxEqRel(_weightedBuyerPoints(large, 1, EPOCH + 1), 10 * USD * flatWeight, ROUNDING);
    }

    function test_weightIsReadThroughTheAccountingsPoolWeightPolicy() public {
        accounting.setPoolWeightPolicy(address(new StakeBackedV2HalfPowerPolicy()));
        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        // Counted power is half of each pool's power; both are still above the reference.
        assertEq(_weightedBuyerPoints(small, 0, epoch), 10 * USD * flatWeight);
        assertApproxEqRel(_weightedBuyerPoints(large, 0, epoch), 10 * USD * flatWeight, ROUNDING);
        assertEq(
            accounting.weightedPoolPointsByEpoch(epoch, smallAgent),
            BUYERS_PER_POOL * 10 * USD * (pools.poolWeightAtEpoch(smallAgent, epoch) / 2)
        );
    }

    function test_poolWeightPolicyThatAnswersOnlyTheAccountingKeepsTheSettlement() public {
        accounting.setPoolWeightPolicy(address(new StakeBackedV2AccountingOnlyWeightPolicy(address(accounting))));
        uint256 epoch = _enableFlat();
        address buyer = _buyer(large, 0);
        _use(buyer, large, 10 * USD);
        // The seller's points are booked, with the half power the accounting was given.
        uint256 countedWeight = pools.poolWeightAtEpoch(largeAgent, epoch) / 2;
        assertEq(accounting.agentPoolPointsByEpoch(epoch, largeAgent), 10 * USD);
        assertEq(accounting.weightedPoolPointsByEpoch(epoch, largeAgent), 10 * USD * countedWeight);
        // The policy could not read that weight and scaled the buyer by the raw power instead,
        // so the buyer is booked with half the reference.
        assertApproxEqRel(accounting.weightedBuyerPointsByEpoch(epoch, buyer), 10 * USD * flatWeight / 2, ROUNDING);
    }

    // ═════════════════════════════════════════════════════════════════
    // The seller side
    // ═════════════════════════════════════════════════════════════════

    function test_sellerPointsWeightsAndRewardsAreUnchangedUnderTheCaps() public {
        uint256 state = vm.snapshotState();
        _warpEpoch(EPOCH + 1);
        _useAtBothPools(10);
        _warpEpoch(EPOCH + 2);
        uint256 largePoints = accounting.agentPoolPointsByEpoch(EPOCH + 1, largeAgent);
        uint256 largeWeighted = accounting.weightedPoolPointsByEpoch(EPOCH + 1, largeAgent);
        uint256 totalWeighted = accounting.totalWeightedPoolPointsByEpoch(EPOCH + 1);
        uint256 totalSeller = accounting.totalSellerPointsByEpoch(EPOCH + 1);
        uint256 largeReward = rewards.pendingAgentReward(largeAgent, EPOCH + 1);
        uint256 smallReward = rewards.pendingAgentReward(smallAgent, EPOCH + 1);
        assertGt(smallReward, 0);
        vm.revertToState(state);

        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        _warpEpoch(epoch + 1);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, largeAgent), largePoints);
        assertEq(accounting.weightedPoolPointsByEpoch(epoch, largeAgent), largeWeighted);
        assertEq(accounting.totalWeightedPoolPointsByEpoch(epoch), totalWeighted);
        assertEq(accounting.totalSellerPointsByEpoch(epoch), totalSeller);
        assertEq(rewards.pendingAgentReward(largeAgent, epoch), largeReward);
        assertEq(rewards.pendingAgentReward(smallAgent, epoch), smallReward);
    }

    // ═════════════════════════════════════════════════════════════════
    // With the cap
    // ═════════════════════════════════════════════════════════════════

    function test_poolEarnsSellerPointsUpToItsCapAndNoFurther() public {
        uint256 epoch = _enableFlat();
        uint256 smallCap = _pointsCap(small);
        _use(_buyer(small, 0), small, smallCap + 50 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, smallAgent), smallCap);
        _use(_buyer(small, 1), small, 50 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, smallAgent), smallCap);
    }

    function test_buyersAboveASmallPoolsCapKeepTheShareOfTheFlatWeightedBuyerPoints() public {
        uint256 epoch = _enableFlat();
        uint256 smallCap = _pointsCap(small);
        // The first buyer fills the cap exactly; the second buys the same amount above it.
        _use(_buyer(small, 0), small, smallCap);
        _use(_buyer(small, 1), small, smallCap);
        uint256 underCap = _weightedBuyerPoints(small, 0, epoch);
        uint256 aboveCap = _weightedBuyerPoints(small, 1, epoch);
        assertEq(underCap, smallCap * flatWeight);
        assertApproxEqRel(aboveCap, underCap * policy.buyerBpsAboveCap() / BPS, ROUNDING);
        // The same usage under the large pool's cap is booked like the small pool's first buyer.
        _use(_buyer(large, 0), large, smallCap);
        assertApproxEqRel(_weightedBuyerPoints(large, 0, epoch), underCap, ROUNDING);
    }

    function test_capsAreWhatTheyAreWithoutAReference() public {
        uint256 largeCap = _pointsCap(large);
        uint256 smallCap = _pointsCap(small);
        _enableFlat();
        assertEq(_pointsCap(large), largeCap);
        assertEq(_pointsCap(small), smallCap);
        assertGt(smallCap, 0);
        assertLt(smallCap, type(uint256).max, "the cap stepped aside");
    }

    function test_settlementThatCrossesTheCapIsSplitAtTheCap() public {
        uint256 epoch = _enableFlat();
        uint256 largeCap = _pointsCap(large);
        _use(_buyer(large, 0), large, largeCap - 10 * USD);
        // $10 of room is left: a $3,000 settlement keeps $10 in full and $2,990 at the share,
        // although its scaled buyer points alone would fit in the room.
        _use(_buyer(large, 1), large, 3_000 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, largeAgent), largeCap);
        assertApproxEqRel(
            _weightedBuyerPoints(large, 1, epoch),
            (10 * USD + 2_990 * USD * policy.buyerBpsAboveCap() / BPS) * flatWeight,
            ROUNDING
        );
    }

    function test_notLastThePolicyStepsAsideFlatWeightIncluded() public {
        uint256 epoch = _enableFlat();
        policies.registerPolicy(address(new MockPointsModifier(10_000, 10_000, false)));
        assertEq(_pointsCap(small), type(uint256).max);
        address buyer = _buyer(large, 0);
        _use(buyer, large, 10 * USD);
        assertEq(accounting.buyerPointsByEpoch(epoch, buyer), 10 * USD);
        // Re-registering it last, as its migration notes require, restores both.
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(policy));
        assertLt(_pointsCap(small), type(uint256).max);
        _use(_buyer(large, 1), large, 10 * USD);
        assertApproxEqRel(_weightedBuyerPoints(large, 1, epoch), 10 * USD * flatWeight, ROUNDING);
    }

    function test_earlierModifierScalesTheCapAndTheWeightedBuyerPointsAlike() public {
        uint256 capBefore = _pointsCap(small);
        // A modifier before the policy that halves the seller's and the buyer's points.
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(new MockPointsModifier(5_000, 5_000, false)));
        policies.registerPolicy(address(policy));
        uint256 epoch = _enableFlat();
        assertEq(_pointsCap(small), capBefore / 2);
        _use(_buyer(small, 0), small, 10 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, smallAgent), 5 * USD);
        assertEq(_weightedBuyerPoints(small, 0, epoch), 5 * USD * flatWeight);
    }

    // ═════════════════════════════════════════════════════════════════
    // The usage reward budget
    // ═════════════════════════════════════════════════════════════════

    function test_budgetsAreUnchangedWhenSellerPointsAreTheEpochVolume() public {
        uint256 state = vm.snapshotState();
        _warpEpoch(EPOCH + 1);
        _useAtBothPools(10);
        (uint256 buyerBudget, uint256 sellerBudget) = rewards.usageEpochBudgets(EPOCH + 1);
        assertEq(accounting.totalBuyerPointsByEpoch(EPOCH + 1), accounting.totalSellerPointsByEpoch(EPOCH + 1));
        vm.revertToState(state);

        uint256 epoch = _enableFlat();
        _useAtBothPools(10);
        // Buyer points are scaled down, so the controller's volume is the seller total.
        assertLt(accounting.totalBuyerPointsByEpoch(epoch), accounting.totalSellerPointsByEpoch(epoch));
        (uint256 flatBuyerBudget, uint256 flatSellerBudget) = rewards.usageEpochBudgets(epoch);
        assertEq(flatBuyerBudget, buyerBudget);
        assertEq(flatSellerBudget, sellerBudget);
    }

    function test_referenceCanLowerTheBuyerBudgetWhenBuyerPointsAreTheEpochVolume() public {
        // Without a reference, the buyer share kept above a cap makes buyer points the larger total.
        uint256 state = vm.snapshotState();
        _warpEpoch(EPOCH + 1);
        uint256 smallCap = _pointsCap(small);
        _use(_buyer(small, 0), small, 10 * smallCap);
        assertGt(accounting.totalBuyerPointsByEpoch(EPOCH + 1), accounting.totalSellerPointsByEpoch(EPOCH + 1));
        (uint256 buyerBudget,) = rewards.usageEpochBudgets(EPOCH + 1);
        vm.revertToState(state);

        // The small pool's weight is four references: its buyer points fall below the seller's.
        uint256 epoch = _enableFlat();
        _use(_buyer(small, 0), small, 10 * smallCap);
        assertEq(accounting.totalSellerPointsByEpoch(epoch), smallCap);
        assertApproxEqRel(accounting.totalBuyerPointsByEpoch(epoch), (smallCap + 9 * smallCap / 10) / 4, ROUNDING);
        (uint256 flatBuyerBudget,) = rewards.usageEpochBudgets(epoch);
        assertLt(flatBuyerBudget, buyerBudget);
    }

    function test_buyerPointsCanStayTheEpochVolumeWithAReference() public {
        // Far enough above the cap, the share kept still exceeds the seller points after scaling.
        uint256 epoch = _enableFlat();
        uint256 smallCap = _pointsCap(small);
        _use(_buyer(small, 0), small, 41 * smallCap);
        assertEq(accounting.totalSellerPointsByEpoch(epoch), smallCap);
        assertApproxEqRel(accounting.totalBuyerPointsByEpoch(epoch), 5 * smallCap / 4, ROUNDING);
        assertGt(accounting.totalBuyerPointsByEpoch(epoch), accounting.totalSellerPointsByEpoch(epoch));
    }

    // ═════════════════════════════════════════════════════════════════
    // Replacing the first version
    // ═════════════════════════════════════════════════════════════════

    function test_replacingTheFirstVersionKeepsTheCapAndWhatIsBooked() public {
        // The first version is registered and part of the small pool's cap is used.
        AntseedStakeBackedUsagePolicy first = new AntseedStakeBackedUsagePolicy(address(accounting), address(this));
        first.setPointsPerAnts(POINTS_PER_ANTS);
        first.setBuyerBpsAboveCap(1_000);
        policies.removePolicy(address(policy));
        policies.registerPolicy(address(first));
        (uint256 capBefore,) = first.pointsCap(small);
        _use(_buyer(small, 0), small, capBefore - 100 * USD);
        (, uint256 usedBefore) = first.pointsCap(small);
        assertEq(usedBefore, capBefore - 100 * USD);

        // The swap the registry owner makes in one batch: the second version has the same settings.
        policies.removePolicy(address(first));
        policies.registerPolicy(address(policy));
        (uint256 capAfter, uint256 usedAfter) = policy.pointsCap(small);
        assertEq(capAfter, capBefore);
        assertEq(usedAfter, usedBefore);

        // With no reference, a settlement across what is left of the cap books as before.
        address crossing = _buyer(small, 1);
        _use(crossing, small, 300 * USD);
        assertEq(accounting.agentPoolPointsByEpoch(EPOCH, smallAgent), capBefore);
        assertEq(accounting.buyerPointsByEpoch(EPOCH, crossing), 100 * USD + 200 * USD / 10);

        // A reference set now applies from the next settlement epoch.
        policy.setBuyerReferenceWeight(flatWeight);
        _use(_buyer(large, 0), large, 10 * USD);
        assertEq(accounting.buyerPointsByEpoch(EPOCH, _buyer(large, 0)), 10 * USD);
        _warpEpoch(EPOCH + 1);
        _use(_buyer(large, 0), large, 10 * USD);
        assertApproxEqRel(_weightedBuyerPoints(large, 0, EPOCH + 1), 10 * USD * flatWeight, ROUNDING);
    }

    // ═════════════════════════════════════════════════════════════════
    // Any usage
    // ═════════════════════════════════════════════════════════════════

    function testFuzz_usageWithinBothCapsIsBookedAlikeAndAboveACapAtTheShare(uint256 points, uint256 settlements)
        public
    {
        points = bound(points, 1 * USD, 1_000 * USD);
        settlements = bound(settlements, 1, 8);
        uint256 epoch = _enableFlat();
        address atLarge = _buyer(large, 0);
        address atSmall = _buyer(small, 0);
        for (uint256 index = 0; index < settlements; ++index) {
            accounting.accruePoints(bytes32(index), atLarge, large, points);
            accounting.accruePoints(bytes32(index), atSmall, small, points);
        }
        uint256 total = points * settlements;
        uint256 smallCap = _pointsCap(small);
        // Seller points are capped by committed stake alone.
        assertEq(accounting.agentPoolPointsByEpoch(epoch, largeAgent), total);
        assertEq(accounting.agentPoolPointsByEpoch(epoch, smallAgent), Math.min(total, smallCap));

        // The large pool stays under its cap: every point at the reference. The small pool's
        // points above its cap keep the share. Each settlement loses less than one buyer point,
        // booked as one pool weight, and the share above the cap rounds down once more.
        uint256 aboveSmallCap = total - Math.min(total, smallCap);
        uint256 smallExpected = Math.min(total, smallCap) + aboveSmallCap * policy.buyerBpsAboveCap() / BPS;
        assertApproxEqAbs(
            accounting.weightedBuyerPointsByEpoch(epoch, atLarge),
            total * flatWeight,
            settlements * pools.poolWeightAtEpoch(largeAgent, epoch)
        );
        assertApproxEqAbs(
            accounting.weightedBuyerPointsByEpoch(epoch, atSmall),
            smallExpected * flatWeight,
            settlements * (pools.poolWeightAtEpoch(smallAgent, epoch) + flatWeight)
        );
        assertLe(accounting.weightedBuyerPointsByEpoch(epoch, atLarge), total * flatWeight);
        assertLe(accounting.weightedBuyerPointsByEpoch(epoch, atSmall), smallExpected * flatWeight);
    }
}
