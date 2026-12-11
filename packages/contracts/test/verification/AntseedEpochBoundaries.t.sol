// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedEpochBoundaries } from "../../verification/AntseedEpochBoundaries.sol";
import { ActivityTestBase, TestHeaders } from "./modules/ActivityTestBase.sol";

/// @notice The epoch boundary record, split out of the verification registry in Option 3.5.
contract AntseedEpochBoundariesTest is ActivityTestBase {
    function setUp() public {
        _deployStack();
        _enterEpoch(10, 1_000);
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedEpochBoundaries.InvalidAddress.selector);
        new AntseedEpochBoundaries(address(0x1234), address(0));
        vm.expectRevert(AntseedEpochBoundaries.InvalidAddress.selector);
        new AntseedEpochBoundaries(address(gate), address(0x1234));
        AntseedEpochBoundaries fresh = new AntseedEpochBoundaries(address(gate), address(0));
        assertEq(fresh.currentEpoch(), 10);
        assertEq(fresh.epochStartTime(2), GENESIS + 2 * EPOCH_DURATION);
    }

    function test_epochBoundaries() public {
        bytes32 hash3 = _recordBoundary(3);
        _recordBoundary(4);
        assertEq(boundaries.epochStartBlock(3), 1_300);
        assertEq(boundaries.epochStartBlockHash(3), hash3);
        (uint64 startBlock, uint64 endBlock) = boundaries.epochPeriod(3);
        assertEq(startBlock, 1_300);
        assertEq(endBlock, 1_399);
        _recordBoundary(3);
        (startBlock, endBlock) = boundaries.epochPeriod(5);
        assertEq(startBlock + endBlock, 0);
        (startBlock, endBlock) = boundaries.epochPeriod(4);
        assertEq(startBlock, 1_400);
        assertEq(endBlock, 0, "open until the next start is recorded");
    }

    function test_epochBoundaryConflictReverts() public {
        _recordBoundary(3);
        uint256 start = boundaries.epochStartTime(3);
        // Another pair of headers for the same boundary, one block later.
        bytes memory previous = TestHeaders.header(keccak256("other-parent"), 1_300, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), 1_301, start);
        vm.roll(1_400);
        vm.setBlockhash(1_301, keccak256(first));
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochBoundaries.EpochStartBlockConflict.selector, 3, 1_300));
        boundaries.recordEpochStartBlock(3, first, previous);
    }
}
