// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedPoolPowerCapPolicy } from "../policies/AntseedPoolPowerCapPolicy.sol";

/// Stand-in for AntseedSellerPools: the current epoch and total pool power per epoch.
contract PowerCapPoolsMock {
    uint256 public currentEpoch;
    mapping(uint256 => uint256) public totalPowerWeightAtEpoch;

    function setEpoch(uint256 epoch) external {
        currentEpoch = epoch;
    }

    function setTotal(uint256 epoch, uint256 total) external {
        totalPowerWeightAtEpoch[epoch] = total;
    }
}

contract AntseedPoolPowerCapPolicyTest is Test {
    uint256 constant EPOCH = 40;
    uint256 constant SHARE_BPS = 2_000; // 20%

    PowerCapPoolsMock pools;
    AntseedPoolPowerCapPolicy policy;
    address owner = address(0xA11CE);

    function setUp() public {
        pools = new PowerCapPoolsMock();
        pools.setEpoch(EPOCH);
        pools.setTotal(EPOCH, 1_000);
        pools.setTotal(EPOCH + 1, 1_000);
        policy = new AntseedPoolPowerCapPolicy(address(pools), SHARE_BPS, owner);
    }

    function test_constructorSetsTheShare() public view {
        assertEq(address(policy.sellerPools()), address(pools));
        assertEq(policy.maxPoolShareBps(EPOCH), SHARE_BPS);
        assertEq(policy.owner(), owner);
    }

    function test_poolBelowItsShareCountsInFull() public view {
        // 150 of 1,000: the ceiling is 850 x 20/80 = 212.5.
        assertEq(policy.poolWeight(1, EPOCH, 150), 150);
        assertEq(policy.poolWeight(1, EPOCH, 0), 0);
    }

    function test_poolAtItsShareCountsInFull() public view {
        // 200 of 1,000 is exactly 20%: the ceiling is 800 x 20/80 = 200.
        assertEq(policy.poolWeight(1, EPOCH, 200), 200);
    }

    function test_poolAboveItsShareCountsTheCeiling() public view {
        // 600 of 1,000: others hold 400, so the pool counts 100 and is 20% of 500.
        assertEq(policy.poolWeight(1, EPOCH, 600), 100);
        assertEq(policy.maxPoolPower(EPOCH, 600), 100);
    }

    function test_stakeAddedAboveTheCeilingDoesNotRaiseIt() public {
        // The pool grows from 600 to 900; the others still hold 400.
        pools.setTotal(EPOCH, 1_300);
        assertEq(policy.poolWeight(1, EPOCH, 900), 100);
    }

    function test_ceilingGrowsWithTheOtherPools() public {
        pools.setTotal(EPOCH, 1_400);
        // Others now hold 800: the ceiling doubles to 200.
        assertEq(policy.poolWeight(1, EPOCH, 600), 200);
    }

    function test_aPoolAloneIsNotCapped() public {
        pools.setTotal(EPOCH, 500);
        assertEq(policy.poolWeight(1, EPOCH, 500), 500);
        assertEq(policy.maxPoolPower(EPOCH, 500), type(uint256).max);
    }

    function test_readsTheTotalForTheGivenEpoch() public {
        pools.setTotal(EPOCH + 1, 3_000);
        // Epoch 41: others hold 2,400, so the ceiling is 600 and the pool counts in full.
        assertEq(policy.poolWeight(1, EPOCH + 1, 600), 600);
        assertEq(policy.poolWeight(1, EPOCH, 600), 100);
    }

    function test_rejectsBadShares() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(address(pools), 0, owner);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        new AntseedPoolPowerCapPolicy(address(pools), 10_001, owner);
        vm.startPrank(owner);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolShareBps(0);
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidValue.selector);
        policy.setMaxPoolShareBps(10_001);
        vm.stopPrank();
    }

    function test_fullShareCapsNothing() public {
        AntseedPoolPowerCapPolicy off = new AntseedPoolPowerCapPolicy(address(pools), 10_000, owner);
        // Other pools hold 100 of 1,000; at 20% this pool would count only 25.
        assertEq(off.poolWeight(1, EPOCH, 900), 900);
        assertEq(off.maxPoolPower(EPOCH, 900), type(uint256).max);
    }

    function test_switchingOnAndOffAppliesFromTheNextEpoch() public {
        AntseedPoolPowerCapPolicy cap = new AntseedPoolPowerCapPolicy(address(pools), 10_000, owner);
        pools.setTotal(EPOCH + 1, 1_000);
        pools.setTotal(EPOCH + 2, 1_000);
        vm.prank(owner);
        cap.setMaxPoolShareBps(2_000);
        // The running epoch stays uncapped; the next one is capped at 20%.
        assertEq(cap.poolWeight(1, EPOCH, 900), 900);
        assertEq(cap.poolWeight(1, EPOCH + 1, 900), 25);

        pools.setEpoch(EPOCH + 1);
        vm.prank(owner);
        cap.setMaxPoolShareBps(10_000);
        assertEq(cap.poolWeight(1, EPOCH + 1, 900), 25);
        assertEq(cap.poolWeight(1, EPOCH + 2, 900), 900);
    }

    function test_rejectsPoolsWithoutCode() public {
        vm.expectRevert(AntseedPoolPowerCapPolicy.InvalidAddress.selector);
        new AntseedPoolPowerCapPolicy(address(0x1234), SHARE_BPS, owner);
    }

    // ─── Changing the share ─────────────────────────────────────────

    function test_changeAppliesFromTheNextEpoch() public {
        vm.expectEmit(address(policy));
        emit AntseedPoolPowerCapPolicy.MaxPoolShareSet(5_000, EPOCH + 1);
        vm.prank(owner);
        policy.setMaxPoolShareBps(5_000);

        assertEq(policy.maxPoolShareBps(EPOCH), SHARE_BPS);
        assertEq(policy.maxPoolShareBps(EPOCH + 1), 5_000);
        // The rest of this epoch keeps the old ceiling.
        assertEq(policy.poolWeight(1, EPOCH, 600), 100);
        // Next epoch: others hold 400 and the pool may be half, so it counts 400.
        assertEq(policy.poolWeight(1, EPOCH + 1, 600), 400);
    }

    function test_secondChangeInAnEpochReplacesThePendingOne() public {
        vm.startPrank(owner);
        policy.setMaxPoolShareBps(5_000);
        policy.setMaxPoolShareBps(3_000);
        vm.stopPrank();
        assertEq(policy.maxPoolShareBps(EPOCH), SHARE_BPS);
        assertEq(policy.maxPoolShareBps(EPOCH + 1), 3_000);
    }

    function test_changeInALaterEpochKeepsTheOneInEffect() public {
        vm.prank(owner);
        policy.setMaxPoolShareBps(5_000);
        pools.setEpoch(EPOCH + 3);
        vm.prank(owner);
        policy.setMaxPoolShareBps(3_000);
        assertEq(policy.maxPoolShareBps(EPOCH + 3), 5_000);
        assertEq(policy.maxPoolShareBps(EPOCH + 4), 3_000);
    }

    function test_onlyOwnerCanSet() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        policy.setMaxPoolShareBps(5_000);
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

    // ─── Properties ─────────────────────────────────────────────────

    function testFuzz_countedShareNeverExceedsTheShare(uint256 others, uint256 power, uint256 shareBps) public {
        others = bound(others, 1, 1e40);
        power = bound(power, 0, 1e40);
        shareBps = bound(shareBps, 1, 9_999);
        vm.prank(owner);
        policy.setMaxPoolShareBps(shareBps);
        pools.setTotal(EPOCH + 1, others + power);
        uint256 counted = policy.poolWeight(1, EPOCH + 1, power);
        assertLe(counted, power);
        // counted / (counted + others) <= share
        assertLe(counted * 10_000, shareBps * (counted + others));
    }

    function testFuzz_neverDecreasesWithMorePowerFromThePool(uint256 others, uint256 power, uint256 extra) public {
        others = bound(others, 1, 1e40);
        power = bound(power, 0, 1e40);
        extra = bound(extra, 0, 1e40);
        pools.setTotal(EPOCH, others + power);
        uint256 before = policy.poolWeight(1, EPOCH, power);
        pools.setTotal(EPOCH, others + power + extra);
        assertGe(policy.poolWeight(1, EPOCH, power + extra), before);
    }
}
