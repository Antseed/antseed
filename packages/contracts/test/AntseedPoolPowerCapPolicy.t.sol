// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedPoolPowerCapPolicy } from "../policies/AntseedPoolPowerCapPolicy.sol";

contract AntseedPoolPowerCapPolicyTest is Test {
    uint256 constant MAX_POOL_STAKE = 1_000_000 ether;

    AntseedPoolPowerCapPolicy policy;
    address owner = address(0xA11CE);

    event MaxPoolStakeSet(uint256 maxPoolStake);

    function setUp() public {
        policy = new AntseedPoolPowerCapPolicy(MAX_POOL_STAKE, owner);
    }

    function test_capIsStakeAtTheLongestLock() public view {
        assertEq(policy.MAX_STAKE_EPOCHS(), 104);
        assertEq(policy.maxPoolStake(), MAX_POOL_STAKE);
        assertEq(policy.maxPoolPower(), MAX_POOL_STAKE * 104);
        assertEq(policy.owner(), owner);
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

    function test_rejectsZeroCap() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(0, owner);
    }

    function test_rejectsCapAbove128Bits() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(uint256(type(uint128).max) + 1, owner);
    }

    function test_acceptsLargestCap() public {
        AntseedPoolPowerCapPolicy largest = new AntseedPoolPowerCapPolicy(type(uint128).max, owner);
        assertEq(largest.maxPoolPower(), uint256(type(uint128).max) * 104);
    }

    function test_ownerSetsTheCap() public {
        vm.expectEmit(address(policy));
        emit MaxPoolStakeSet(750_000 ether);
        vm.prank(owner);
        policy.setMaxPoolStake(750_000 ether);
        assertEq(policy.maxPoolStake(), 750_000 ether);
        assertEq(policy.poolWeight(1, 5, 900_000 ether * 104), 750_000 ether * 104);
    }

    function test_setRejectsBadValues() public {
        vm.startPrank(owner);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolStake(0);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolStake(uint256(type(uint128).max) + 1);
        vm.stopPrank();
    }

    function test_onlyOwnerCanSet() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setMaxPoolStake(750_000 ether);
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

    function testFuzz_countedPowerIsMinOfPowerAndCap(uint256 cap, uint256 power) public {
        cap = bound(cap, 1, type(uint128).max);
        vm.prank(owner);
        policy.setMaxPoolStake(cap);
        uint256 counted = policy.poolWeight(1, 5, power);
        assertEq(counted, power < cap * 104 ? power : cap * 104);
    }

    function testFuzz_neverDecreasesWithMorePower(uint256 power, uint256 extra) public view {
        extra = bound(extra, 0, type(uint256).max - power);
        assertGe(policy.poolWeight(1, 5, power + extra), policy.poolWeight(1, 5, power));
    }
}
