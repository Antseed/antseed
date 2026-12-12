// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedPoolPowerCapPolicy } from "../policies/AntseedPoolPowerCapPolicy.sol";

contract AntseedPoolPowerCapPolicyTest is Test {
    uint256 constant MAX_POOL_STAKE = 1_000_000 ether;

    AntseedPoolPowerCapPolicy policy;

    function setUp() public {
        policy = new AntseedPoolPowerCapPolicy(MAX_POOL_STAKE);
    }

    function test_capIsStakeAtTheLongestLock() public view {
        assertEq(policy.MAX_STAKE_EPOCHS(), 104);
        assertEq(policy.maxPoolStake(), MAX_POOL_STAKE);
        assertEq(policy.maxPoolPower(), MAX_POOL_STAKE * 104);
    }

    function test_rejectsZeroCap() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(0);
    }

    function test_rejectsCapAbove128Bits() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(uint256(type(uint128).max) + 1);
    }

    function test_acceptsLargestCap() public {
        AntseedPoolPowerCapPolicy largest = new AntseedPoolPowerCapPolicy(type(uint128).max);
        assertEq(largest.maxPoolPower(), uint256(type(uint128).max) * 104);
    }

    function test_powerBelowCapCountsInFull() public view {
        uint256 power = 500_000 ether * 104;
        assertEq(policy.poolWeight(1, 5, power), power);
        assertEq(policy.poolWeight(1, 5, 0), 0);
    }

    function test_powerAtCapCountsInFull() public view {
        assertEq(policy.poolWeight(1, 5, MAX_POOL_STAKE * 104), MAX_POOL_STAKE * 104);
    }

    function test_powerAboveCapCountsAsTheCap() public view {
        // 1.3M ANTS at 88 epochs remaining is more power than 1M at the longest lock.
        assertEq(policy.poolWeight(1, 5, 1_300_000 ether * 88), MAX_POOL_STAKE * 104);
        assertEq(policy.poolWeight(1, 5, type(uint256).max), MAX_POOL_STAKE * 104);
    }

    function test_largeStakeAtShortLockIsNotCapped() public view {
        // 3M ANTS with 20 epochs left has less power than 1M at the longest lock.
        uint256 power = 3_000_000 ether * 20;
        assertEq(policy.poolWeight(1, 5, power), power);
    }

    function testFuzz_countedPowerIsMinOfPowerAndCap(uint256 agentId, uint256 epoch, uint256 power) public view {
        uint256 counted = policy.poolWeight(agentId, epoch, power);
        assertEq(counted, power < MAX_POOL_STAKE * 104 ? power : MAX_POOL_STAKE * 104);
        assertLe(counted, power);
        assertLe(counted, policy.maxPoolPower());
    }

    function testFuzz_sameResultForEveryPoolAndEpoch(uint256 agentA, uint256 agentB, uint256 epochA, uint256 epochB, uint256 power)
        public
        view
    {
        assertEq(policy.poolWeight(agentA, epochA, power), policy.poolWeight(agentB, epochB, power));
    }

    function testFuzz_neverDecreasesWithMorePower(uint256 power, uint256 extra) public view {
        extra = bound(extra, 0, type(uint256).max - power);
        assertGe(policy.poolWeight(1, 5, power + extra), policy.poolWeight(1, 5, power));
    }

    function test_callCostsUnderThreeThousandGasCold() public {
        // Fresh instance so the account is cold, as on a settlement's first call.
        AntseedPoolPowerCapPolicy cold = new AntseedPoolPowerCapPolicy(MAX_POOL_STAKE);
        vm.cool(address(cold));
        uint256 before = gasleft();
        cold.poolWeight(1, 5, 2_000_000 ether * 104);
        uint256 used = before - gasleft();
        assertLt(used, 3_000);
    }
}
