// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./AntseedColonyPoolStacks.t.sol";

import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedUsageRewards } from "../emissions/AntseedUsageRewards.sol";
import { IAntseedPointsPolicy } from "../interfaces/IAntseedPointsPolicy.sol";

/// @dev A points policy that records a share of each settlement's points.
contract ScaledPointsPolicy is IAntseedPointsPolicy {
    uint256 public bps = 10_000;
    /// @dev When set, recorded for every settlement instead.
    uint256 public fixedPoints;

    function setBps(uint256 bps_) external {
        bps = bps_;
    }

    function setFixedPoints(uint256 fixedPoints_) external {
        fixedPoints = fixedPoints_;
    }

    function points(bytes32, address, address, uint256 rawPoints) external view returns (uint256, uint256) {
        if (fixedPoints != 0) return (fixedPoints, fixedPoints);
        return ((rawPoints * bps) / 10_000, (rawPoints * bps) / 10_000);
    }
}

/// The pool's ANTS and operator fee on the recognized-usage stack: the real
/// emissions gate, usage accounting and usage rewards.
contract AntseedColonyPoolUsageRewardsTest is ColonyPoolStackBase {
    address constant ANTS_ADDRESS = 0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263;
    uint256 constant GATE_GENESIS = 1_775_728_461;

    address workerB = address(0x2000);
    address recipient = address(0xFEED);

    AntseedEmissionsGate gate;
    AntseedSellerPools sellerPools;
    AntseedSellerRegistry sellerRegistry;
    AntseedUsageAccounting accounting;
    AntseedUsageRewards rewards;
    ScaledPointsPolicy policy;
    uint256 agentId;
    uint256 salts;

    function _newAnts() internal override returns (ANTSToken) {
        deployCodeTo("ANTSToken.sol:ANTSToken", ANTS_ADDRESS);
        return ANTSToken(ANTS_ADDRESS);
    }

    function setUp() public {
        _deployCore();
        vm.warp(GATE_GENESIS + EPOCH_DURATION * 3 + 1);
        gate = new AntseedEmissionsGate(address(0xBEEF), address(0xFEE), 15_000, 15_000);
        sellerPools = new AntseedSellerPools(address(ants), address(gate), address(identityRegistry), address(0));
        sellerRegistry = new AntseedSellerRegistry(address(identityRegistry), address(sellerPools), address(0));
        sellerPools.setStakingSource(address(sellerRegistry));
        antseedRegistry.setStaking(address(sellerRegistry));
        accounting = new AntseedUsageAccounting(address(sellerPools), address(channels), address(gate));
        rewards = new AntseedUsageRewards(address(gate), address(accounting), address(identityRegistry), address(deposits));
        rewards.setSellerPools(address(sellerPools));
        gate.setMinter(keccak256("antseed.emissions.usage.v1"), address(rewards), 20_000, true);
        accounting.setUsageRewards(address(rewards));
        rewards.setClaimForwarder(address(accounting));
        policy = new ScaledPointsPolicy();
        accounting.setPointsPolicy(address(policy));
        antseedRegistry.setEmissions(address(accounting));
        ants.enableTransfers();
        ants.setRegistry(address(gate));
        gate.fundLegacyEscrow(address(0xE5C0));

        vm.startPrank(owner);
        agentId = pool.registerAgent("ipfs://colony-pool");
        pool.registerSeller(agentId);
        vm.stopPrank();

        address staker = address(0x57A);
        deal(address(ants), staker, 100 ether);
        vm.startPrank(staker);
        ants.approve(address(sellerPools), 100 ether);
        sellerPools.stake(agentId, 100 ether, 26);
        vm.stopPrank();
        _warpEpoch(5);
    }

    function _warpEpoch(uint256 epoch) internal {
        vm.warp(gate.genesis() + gate.epochDuration() * epoch + 1);
    }

    /// @dev A new channel settling `amount` for `worker`.
    function _work(address worker, uint128 amount) internal {
        _settle(_reserve(bytes32(++salts), amount), amount, worker);
    }

    function _pull(uint256 epoch) internal {
        pool.claimEpochEmissions(address(accounting), _epochs1(epoch));
    }

    function _pending(address account, uint256 epoch) internal view returns (uint256) {
        return pool.pendingAnts(account, address(accounting), _epochs1(epoch));
    }

    function test_epochEmissionsReachWorkersThroughUsageRewards() public {
        _work(workerA, 100e6);
        _warpEpoch(6);
        uint256 gross = rewards.pendingAgentReward(agentId, 5);
        assertGt(gross, 0);
        _pull(5);
        uint256 net = gross - (gross * 1_000) / 10_000;
        assertEq(pool.epochAnts(address(accounting), 5), net);
        vm.prank(workerA);
        pool.claimAnts(address(accounting), _epochs1(5));
        assertEq(ants.balanceOf(workerA), net);
    }

    function test_settlementWithoutRecordedPointsAddsNoAntsWeight() public {
        _work(workerA, 100e6);
        policy.setBps(0);
        _work(workerB, 900e6);
        assertGt(pool.usdcBalance(workerB), 0, "USDC is paid as usual");
        _warpEpoch(6);
        _pull(5);
        assertEq(_pending(workerB, 5), 0);
        assertEq(_pending(workerA, 5), pool.epochAnts(address(accounting), 5));
    }

    function test_antsWeightFollowsRecordedPoints() public {
        _work(workerA, 100e6);
        policy.setBps(2_500);
        _work(workerB, 100e6);
        _warpEpoch(6);
        _pull(5);
        assertApproxEqAbs(_pending(workerA, 5), _pending(workerB, 5) * 4, 4);
    }

    /// @dev Settle `cumulative` on `ch` with a tail naming `workers` (ascending) for `amounts`.
    function _settleTail(bytes32 ch, uint128 cumulative, address[] memory workers, uint128[] memory amounts) internal {
        (bytes memory metadata, bytes memory sig) = _signedTail(ch, cumulative, workers, amounts);
        vm.prank(operator);
        pool.settle(ch, cumulative, metadata, sig);
    }

    function _none() internal pure returns (address[] memory, uint128[] memory) {
        return (new address[](0), new uint128[](0));
    }

    function _weight(address account) internal view returns (uint256) {
        return pool.epochWeight(address(accounting), 5, account);
    }

    function test_heldWeightStaysWithTheSettlementThatEarnedIt() public {
        bytes32 ch = _reserve(bytes32(++salts), 1_000e6);
        (address[] memory w, uint128[] memory a) = _none();
        policy.setBps(0);
        _settleTail(ch, 100e6, w, a); // held without points
        policy.setBps(10_000);
        _settleTail(ch, 200e6, w, a); // held with points
        uint256 earned = pool.epochTotalWeight(address(accounting), 5);
        assertGt(earned, 0);
        policy.setBps(0);
        (w, a) = _one(workerA, 100e6);
        _settleTail(ch, 200e6 + 1, w, a);
        assertEq(_weight(workerA), 0, "drawn from the settlement without points");
        (w, a) = _one(workerB, 100e6);
        _settleTail(ch, 200e6 + 2, w, a);
        assertApproxEqRel(_weight(workerB), earned, 1e12, "drawn from the one with points");
    }

    function test_antsWeightIsAllAllocated() public {
        vm.mockCall(
            address(sellerPools),
            abi.encodeWithSignature("poolWeightAtEpoch(uint256,uint256)"),
            abi.encode(uint256(1))
        );
        policy.setFixedPoints(7);
        address[] memory w = new address[](2);
        uint128[] memory a = new uint128[](2);
        (w[0], w[1]) = (workerA, workerB);
        (a[0], a[1]) = (100e6, 100e6);
        _settleTail(_reserve(bytes32(++salts), 200e6), 200e6, w, a);
        assertEq(pool.epochTotalWeight(address(accounting), 5), 7);
        assertEq(_weight(workerA) + _weight(workerB), 7);
    }

    /// @dev A channel with 300,000 units held, then `count` small holds whose
    ///      points round down, so that no two have the same weight per unit.
    function _holdMany(uint256 count) internal returns (bytes32 ch, uint128 cumulative) {
        policy.setBps(10_250);
        ch = _reserve(bytes32(++salts), 1_000e6);
        (address[] memory w, uint128[] memory a) = _none();
        cumulative = 300_000;
        _settleTail(ch, cumulative, w, a);
        for (uint256 i = 0; i < count; i++) {
            cumulative += uint128(10_001 + i);
            _settleTail(ch, cumulative, w, a);
        }
    }

    function _assertAllHeld(bytes32 ch, uint128 cumulative) internal view {
        (uint256 gross,) = pool.heldUnattributed(ch);
        assertEq(gross, cumulative, "everything signed is still held");
        assertEq(pool.usdcBalance(operator), 0, "nothing went to the remainder recipient");
    }

    /// However many settlements of one epoch are held, none leaves an open channel.
    function test_holdsOfOneEpochAreNeverReleasedFromAnOpenChannel() public {
        (bytes32 ch, uint128 cumulative) = _holdMany(40);
        _assertAllHeld(ch, cumulative);
        uint256 recorded = pool.epochTotalWeight(address(accounting), 5);
        assertEq(pool.epochHeldWeight(address(accounting), 5), recorded);
        // The oldest headroom can still be attributed.
        (address[] memory w, uint128[] memory a) = _one(workerA, cumulative + 1);
        _settleTail(ch, cumulative + 1, w, a);
        assertEq(_paid(ch, workerA), cumulative + 1);
        assertEq(
            _weight(workerA) + pool.epochHeldWeight(address(accounting), 5),
            pool.epochTotalWeight(address(accounting), 5),
            "every recorded weight is accounted for"
        );
    }

    /// A later epoch's hold on a full queue makes room without releasing anything.
    function test_aNewEpochsHoldOnAFullQueueKeepsEarlierHolds() public {
        (bytes32 ch, uint128 cumulative) = _holdMany(15);
        uint256 earlier = pool.epochHeldWeight(address(accounting), 5);
        _warpEpoch(6);
        (address[] memory w, uint128[] memory a) = _none();
        for (uint256 i = 0; i < 3; i++) {
            cumulative += 10_001;
            _settleTail(ch, cumulative, w, a);
        }
        _assertAllHeld(ch, cumulative);
        assertEq(pool.epochHeldWeight(address(accounting), 5), earlier, "each epoch keeps its own weight");

        // Part of the oldest hold: it pays from, and weighs in, the earlier epoch only.
        (, uint256 heldNet) = pool.heldUnattributed(ch);
        uint256 later = pool.epochHeldWeight(address(accounting), 6);
        assertGt(later, 0);
        policy.setBps(0);
        (w, a) = _one(workerA, 200_000);
        _settleTail(ch, cumulative + 1, w, a);
        assertEq(_paid(ch, workerA), 200_000);
        assertApproxEqRel(pool.usdcBalance(workerA), (heldNet * 200_000) / cumulative, 1e15);
        uint256 drawn = pool.epochWeight(address(accounting), 5, workerA);
        assertGt(drawn, 0);
        assertEq(pool.epochHeldWeight(address(accounting), 5), earlier - drawn);
        assertEq(pool.epochWeight(address(accounting), 6, workerA), 0);
        assertEq(pool.epochHeldWeight(address(accounting), 6), later);
    }

    function _paid(bytes32 ch, address worker) internal view returns (uint256 credited) {
        (, credited) = pool.workerCredit(ch, worker);
    }

    /// A close that settles nothing new leaves the epoch's fee open.
    function test_closeWithoutNewSpendDoesNotFixTheFee() public {
        vm.prank(owner);
        pool.setOperatorFee(1_000, recipient);
        bytes32 ch = _reserve(bytes32(++salts), 200e6);
        _settle(ch, 100e6, workerA);
        _warpEpoch(6);
        (address[] memory w, uint128[] memory a) = _one(workerA, 100e6);
        (bytes memory metadata, bytes memory sig) = _signedTail(ch, 100e6, w, a);
        vm.prank(operator);
        pool.close(ch, 100e6, metadata, sig);
        _assertLowerFeeApplies();
    }

    function test_topUpWithoutNewSpendDoesNotFixTheFee() public {
        vm.prank(owner);
        pool.setOperatorFee(1_000, recipient);
        bytes32 ch = _reserve(bytes32(++salts), 100e6);
        _settle(ch, 90e6, workerA);
        _warpEpoch(6);
        (address[] memory w, uint128[] memory a) = _one(workerA, 90e6);
        (bytes memory metadata, bytes memory sig) = _signedTail(ch, 90e6, w, a);
        usdc.mint(buyerOperator, 100e6);
        vm.startPrank(buyerOperator);
        usdc.approve(address(deposits), 100e6);
        deposits.deposit(buyer, 100e6);
        vm.stopPrank();
        uint256 deadline = block.timestamp + 1 days;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            BUYER_PK, _digest(keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, ch, uint128(200e6), deadline)))
        );
        vm.prank(operator);
        pool.topUp(ch, 90e6, metadata, sig, 200e6, deadline, abi.encodePacked(r, s, v));
        _assertLowerFeeApplies();
    }

    function _assertLowerFeeApplies() internal {
        vm.prank(owner);
        pool.setOperatorFee(0, recipient);
        uint256 before = usdc.balanceOf(recipient);
        _work(workerA, 100e6);
        assertEq(usdc.balanceOf(recipient), before);
        assertEq(pool.epochOperatorFeeBps(address(accounting), 6), 0);
    }

    /// Points the agent earned before it was the pool's are no settlement's weight.
    function test_agentWithEarlierPointsWeighsOnlyThePoolsSettlements() public {
        address earlier = address(0x5E11);
        vm.prank(earlier);
        uint256 agent = identityRegistry.register();
        vm.prank(earlier);
        sellerRegistry.registerSeller(agent);
        address staker = address(0x57B);
        deal(address(ants), staker, 100 ether);
        vm.startPrank(staker);
        ants.approve(address(sellerPools), 100 ether);
        sellerPools.stake(agent, 100 ether, 26);
        vm.stopPrank();
        _warpEpoch(6);
        vm.prank(address(channels));
        accounting.accruePoints(bytes32(0), buyer, earlier, 900e6);

        vm.prank(owner);
        pool = new AntseedColonyPool(address(antseedRegistry), operator);
        vm.prank(earlier);
        identityRegistry.transferAgent(agent, address(pool));
        vm.prank(owner);
        pool.registerSeller(agent);
        _work(workerA, 100e6);
        _work(workerB, 100e6);

        uint256 a = pool.epochWeight(address(accounting), 6, workerA);
        assertGt(a, 0);
        assertEq(a, pool.epochWeight(address(accounting), 6, workerB), "equal settlements, equal weight");
        assertEq(pool.epochTotalWeight(address(accounting), 6), 2 * a);
    }

    /// A draw too small to pay any USDC takes no weight with it either.
    function test_partialHeldDrawWeighsByTheUsdcItPays() public {
        bytes32 ch = _reserve(bytes32(++salts), 1_000e6);
        (address[] memory w, uint128[] memory a) = _none();
        _settleTail(ch, 100e6, w, a);
        uint256 held = pool.epochHeldWeight(address(accounting), 5);
        assertGt(held, 0);
        policy.setBps(0);
        // One fresh unit and one held unit, which pays nothing after fees.
        (w, a) = _one(workerA, 2);
        _settleTail(ch, 100e6 + 1, w, a);
        assertEq(_weight(workerA), 0);
        assertEq(pool.epochHeldWeight(address(accounting), 5), held);
    }

    function test_higherFeeLeavesAWorkedEpochUnchanged() public {
        vm.prank(owner);
        pool.setOperatorFee(0, recipient);
        _work(workerA, 100e6);
        vm.prank(owner);
        pool.setOperatorFee(2_000, recipient);
        // Pulled once the increase has matured.
        _warpEpoch(7);
        assertEq(pool.operatorFeeBps(), 2_000);
        uint256 gross = rewards.pendingAgentReward(agentId, 5);
        assertGt(gross, 0);
        _pull(5);
        assertEq(pool.antsOwed(recipient), 0);
        assertEq(pool.epochAnts(address(accounting), 5), gross);
        assertEq(_pending(workerA, 5), gross);
    }

    function test_higherFeeAppliesOnlyAfterTheDelay() public {
        vm.prank(owner);
        pool.setOperatorFee(2_000, recipient);
        assertEq(pool.operatorFeeBps(), 1_000);
        _work(workerA, 100e6);
        uint256 oldFee = usdc.balanceOf(recipient);
        assertEq(oldFee, (pool.usdcBalance(workerA) * 1_000) / 9_000, "10% while the increase waits");
        _warpEpoch(6);
        assertEq(pool.operatorFeeBps(), 2_000);
        uint256 before = pool.usdcBalance(workerA);
        _work(workerA, 100e6);
        assertEq(usdc.balanceOf(recipient) - oldFee, (pool.usdcBalance(workerA) - before) / 4, "20% after it");
    }

    function test_higherFeeStartsExactlyAfterTheDelay() public {
        // Not block.timestamp: the optimizer may read it again after a warp.
        uint256 scheduled = vm.getBlockTimestamp();
        vm.prank(owner);
        pool.setOperatorFee(2_000, recipient);
        uint256 delay = pool.FEE_INCREASE_DELAY();
        assertEq(delay, 7 days);
        // No settlement yet in the epoch the delay ends in, so its fee is still open.
        vm.warp(scheduled + delay - 1);
        uint256 epoch = gate.currentEpoch();
        assertEq(pool.epochOperatorFeeBps(address(accounting), epoch), 1_000);
        assertEq(pool.operatorFeeBps(), 1_000);
        vm.warp(scheduled + delay);
        assertEq(gate.currentEpoch(), epoch);
        assertEq(pool.epochOperatorFeeBps(address(accounting), epoch), 2_000);
        assertEq(pool.operatorFeeBps(), 2_000);
    }

    function test_feeIsFixedForTheEpoch() public {
        vm.prank(owner);
        pool.setOperatorFee(1_000, recipient);
        _work(workerA, 100e6);
        uint256 first = usdc.balanceOf(recipient);
        vm.prank(owner);
        pool.setOperatorFee(0, recipient);
        _work(workerA, 100e6);
        assertEq(usdc.balanceOf(recipient), 2 * first, "same fee for the rest of the epoch");
        _warpEpoch(6);
        _work(workerA, 100e6);
        assertEq(usdc.balanceOf(recipient), 2 * first, "the lower fee from the next one");
        _pull(5);
        assertGt(pool.antsOwed(recipient), 0, "the worked epoch keeps its fee on ANTS");
    }
}
