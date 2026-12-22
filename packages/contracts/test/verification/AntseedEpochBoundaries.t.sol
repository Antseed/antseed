// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedEpochBoundaries } from "../../verification/AntseedEpochBoundaries.sol";
import { MockBlockhashStore, TestHeaders } from "../mocks/MockBlockHeaders.sol";
import { ActivityTestBase } from "./modules/ActivityTestBase.sol";

contract AntseedEpochBoundariesTest is ActivityTestBase {
    AntseedEpochBoundaries private boundaries;

    function setUp() public {
        _deployStack();
        boundaries = new AntseedEpochBoundaries(address(gate), address(new MockBlockhashStore()));
        _enterEpoch(10, 1_000);
    }

    /// @dev Records the boundary of `epoch` with headers whose canonical hash is served by `blockhash`
    ///      (tier 1). Returns the first block's hash.
    function _recordBoundary(uint256 epoch) private returns (bytes32 firstHash) {
        uint256 start = boundaries.epochStartTime(epoch);
        uint256 number = 1_000 + epoch * 100;
        bytes memory previous = TestHeaders.header(keccak256(abi.encode("parent", epoch)), number - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), number, start);
        firstHash = keccak256(first);
        if (block.number <= number) vm.roll(number + 1);
        vm.setBlockhash(number, firstHash);
        boundaries.recordEpochStartBlock(epoch, first, previous);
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

    function test_recordingAgainAfterTheHashExpiredIsANoOp() public {
        uint256 start = boundaries.epochStartTime(3);
        bytes memory previous = TestHeaders.header(keccak256(abi.encode("parent", uint256(3))), 1_299, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), 1_300, start);
        bytes32 hash3 = _recordBoundary(3);
        assertEq(keccak256(first), hash3);
        // Past blockhash()'s 256 blocks and the history contract's 8,191; the store does not have it.
        vm.roll(1_300 + 10_000);
        boundaries.recordEpochStartBlock(3, first, previous);
        assertEq(boundaries.epochStartBlockHash(3), hash3);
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
