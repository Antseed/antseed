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

    function setBps(uint256 bps_) external {
        bps = bps_;
    }

    function points(bytes32, address, address, uint256 rawPoints) external view returns (uint256, uint256) {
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

    function test_higherFeeLeavesAWorkedEpochUnchanged() public {
        vm.prank(owner);
        pool.setOperatorFee(0, recipient);
        _work(workerA, 100e6);
        _warpEpoch(6);
        vm.prank(owner);
        pool.setOperatorFee(2_000, recipient);
        _pull(5);
        assertEq(pool.antsOwed(recipient), 0);
        assertEq(_pending(workerA, 5), pool.epochAnts(address(accounting), 5));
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
