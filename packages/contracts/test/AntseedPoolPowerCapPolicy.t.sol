// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedPoolPowerCapPolicy } from "../policies/AntseedPoolPowerCapPolicy.sol";

contract MockEpochSource {
    uint256 public currentEpoch = 5;

    function setEpoch(uint256 epoch) external {
        currentEpoch = epoch;
    }
}

contract AntseedPoolPowerCapPolicyTest is Test {
    uint256 constant MAX_POOL_STAKE = 1_000_000 ether;

    MockEpochSource epochs;
    AntseedPoolPowerCapPolicy policy;
    address owner = address(0xA11CE);

    event MaxPoolStakeSet(uint256 maxPoolStake, uint256 fromEpoch);

    function setUp() public {
        epochs = new MockEpochSource();
        policy = new AntseedPoolPowerCapPolicy(address(epochs), MAX_POOL_STAKE, owner);
    }

    function _set(uint256 stake) internal {
        vm.prank(owner);
        policy.setMaxPoolStake(stake);
    }

    // ─── Cap math ───────────────────────────────────────────────────────

    function test_capIsStakeAtTheLongestLock() public view {
        assertEq(policy.MAX_STAKE_EPOCHS(), 104);
        assertEq(policy.maxPoolStakeAt(5), MAX_POOL_STAKE);
        assertEq(policy.maxPoolPowerAt(5), MAX_POOL_STAKE * 104);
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

    // ─── Constructor checks ─────────────────────────────────────────────

    function test_rejectsZeroCap() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(address(epochs), 0, owner);
    }

    function test_rejectsCapAboveLimit() public {
        uint256 limit = policy.MAX_POOL_STAKE_LIMIT();
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(address(epochs), limit + 1, owner);
    }

    function test_acceptsLargestCap() public {
        uint256 limit = policy.MAX_POOL_STAKE_LIMIT();
        AntseedPoolPowerCapPolicy largest = new AntseedPoolPowerCapPolicy(address(epochs), limit, owner);
        assertEq(largest.maxPoolPowerAt(5), limit * 104);
    }

    function test_rejectsZeroAccounting() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidAddress.selector);
        new AntseedPoolPowerCapPolicy(address(0), MAX_POOL_STAKE, owner);
    }

    // ─── Changing the cap ───────────────────────────────────────────────

    function test_setAppliesFromTheNextEpoch() public {
        vm.expectEmit(address(policy));
        emit MaxPoolStakeSet(750_000 ether, 6);
        _set(750_000 ether);

        uint256 power = 900_000 ether * 104;
        // This epoch keeps the old cap, so every settlement in it uses the same one.
        assertEq(policy.maxPoolStakeAt(5), MAX_POOL_STAKE);
        assertEq(policy.poolWeight(1, 5, power), power);
        // From the next epoch the new cap applies.
        assertEq(policy.maxPoolStakeAt(6), 750_000 ether);
        assertEq(policy.poolWeight(1, 6, power), 750_000 ether * 104);
        assertEq(policy.poolWeight(1, 9, power), 750_000 ether * 104);
    }

    function test_secondSetInTheSameEpochReplacesTheFirst() public {
        _set(750_000 ether);
        _set(500_000 ether);
        assertEq(policy.maxPoolStakeAt(5), MAX_POOL_STAKE);
        assertEq(policy.maxPoolStakeAt(6), 500_000 ether);
    }

    function test_laterSetKeepsTheScheduledCapForTheCurrentEpoch() public {
        _set(750_000 ether);
        epochs.setEpoch(8);
        _set(500_000 ether);
        // Epoch 8 is still on the cap that started in epoch 6.
        assertEq(policy.maxPoolStakeAt(8), 750_000 ether);
        assertEq(policy.maxPoolStakeAt(9), 500_000 ether);
    }

    function test_setInTheEpochTheScheduledCapStarts() public {
        _set(750_000 ether);
        epochs.setEpoch(6);
        _set(2_000_000 ether);
        assertEq(policy.maxPoolStakeAt(6), 750_000 ether);
        assertEq(policy.maxPoolStakeAt(7), 2_000_000 ether);
    }

    function test_setRejectsBadValues() public {
        uint256 limit = policy.MAX_POOL_STAKE_LIMIT();
        vm.startPrank(owner);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolStake(0);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolStake(limit + 1);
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

    // ─── Properties ─────────────────────────────────────────────────────

    function testFuzz_countedPowerIsMinOfPowerAndCap(uint256 agentId, uint256 power) public view {
        uint256 counted = policy.poolWeight(agentId, 5, power);
        assertEq(counted, power < MAX_POOL_STAKE * 104 ? power : MAX_POOL_STAKE * 104);
        assertLe(counted, power);
        assertLe(counted, policy.maxPoolPowerAt(5));
    }

    function testFuzz_sameResultForEveryPool(uint256 agentA, uint256 agentB, uint256 power) public view {
        assertEq(policy.poolWeight(agentA, 5, power), policy.poolWeight(agentB, 5, power));
    }

    function testFuzz_neverDecreasesWithMorePower(uint256 power, uint256 extra) public view {
        extra = bound(extra, 0, type(uint256).max - power);
        assertGe(policy.poolWeight(1, 5, power + extra), policy.poolWeight(1, 5, power));
    }

    function testFuzz_scheduledCapApplies(uint256 stake, uint256 power) public {
        stake = bound(stake, 1, policy.MAX_POOL_STAKE_LIMIT());
        _set(stake);
        uint256 counted = policy.poolWeight(1, 6, power);
        assertEq(counted, power < stake * 104 ? power : stake * 104);
        assertEq(policy.poolWeight(1, 5, power), power < MAX_POOL_STAKE * 104 ? power : MAX_POOL_STAKE * 104);
    }

    function test_callCostsUnderSixThousandGasCold() public {
        // Fresh instance so the account and its slot are cold, as on a settlement's first call.
        AntseedPoolPowerCapPolicy cold = new AntseedPoolPowerCapPolicy(address(epochs), MAX_POOL_STAKE, owner);
        vm.cool(address(cold));
        uint256 before = gasleft();
        cold.poolWeight(1, 5, 2_000_000 ether * 104);
        uint256 used = before - gasleft();
        assertLt(used, 6_000);
    }
}
