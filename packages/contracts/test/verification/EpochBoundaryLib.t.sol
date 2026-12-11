// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { EpochBoundaryLib } from "../../verification/lib/EpochBoundaryLib.sol";
import { MockActivityBlockhashStore, MockHistoryStorage } from "../mocks/MockActivity.sol";
import { TestHeaders } from "./modules/ActivityTestBase.sol";

contract EpochBoundaryHarness {
    address public immutable store;

    constructor(address store_) {
        store = store_;
    }

    function verify(bytes calldata firstHeader, bytes calldata previousHeader, uint256 epochStartTime)
        external
        view
        returns (EpochBoundaryLib.EpochBoundary memory)
    {
        return EpochBoundaryLib.verify(firstHeader, previousHeader, epochStartTime, store);
    }

    function canonicalBlockhash(uint64 blockNumber) external view returns (bytes32) {
        return EpochBoundaryLib.canonicalBlockhash(blockNumber, store);
    }

    function readHeader(bytes calldata header) external pure returns (bytes32, uint64, uint256) {
        return EpochBoundaryLib.readHeader(header);
    }
}

contract EpochBoundaryLibTest is Test {
    uint256 private constant START = 1_800_000_000;
    uint64 private constant FIRST = 1_000;

    MockActivityBlockhashStore private bhStore;
    EpochBoundaryHarness private harness;
    bytes private previous;
    bytes private first;
    bytes32 private firstHash;

    function setUp() public {
        bhStore = new MockActivityBlockhashStore();
        harness = new EpochBoundaryHarness(address(bhStore));
        previous = TestHeaders.header(keccak256("grandparent"), FIRST - 1, START - 1);
        first = TestHeaders.header(keccak256(previous), FIRST, START);
        firstHash = keccak256(first);
    }

    function test_readHeader_parsesFields() public view {
        (bytes32 parentHash, uint64 number, uint256 timestamp) = harness.readHeader(first);
        assertEq(parentHash, keccak256(previous));
        assertEq(number, FIRST);
        assertEq(timestamp, START);
    }

    function test_tier1_blockhash() public {
        vm.roll(FIRST + 100);
        vm.setBlockhash(FIRST, firstHash);
        EpochBoundaryLib.EpochBoundary memory boundary = harness.verify(first, previous, START);
        assertEq(boundary.blockNumber, FIRST, "returns the block number");
        assertEq(boundary.blockHash, firstHash, "returns the block hash");
    }

    function test_tier2_historyContract() public {
        vm.roll(FIRST + 5_000);
        MockHistoryStorage history = new MockHistoryStorage();
        vm.etch(EpochBoundaryLib.HISTORY_STORAGE, address(history).code);
        MockHistoryStorage(EpochBoundaryLib.HISTORY_STORAGE).set(FIRST, firstHash);
        assertEq(harness.canonicalBlockhash(FIRST), firstHash);
        EpochBoundaryLib.EpochBoundary memory boundary = harness.verify(first, previous, START);
        assertEq(boundary.blockHash, firstHash);
    }

    function test_tier2_skippedBeyondServeWindow() public {
        vm.roll(FIRST + 9_000);
        MockHistoryStorage history = new MockHistoryStorage();
        vm.etch(EpochBoundaryLib.HISTORY_STORAGE, address(history).code);
        MockHistoryStorage(EpochBoundaryLib.HISTORY_STORAGE).set(FIRST, firstHash);
        assertEq(harness.canonicalBlockhash(FIRST), bytes32(0), "older than 8191 blocks needs the store");
    }

    function test_tier3_blockhashStore() public {
        vm.roll(FIRST + 50_000);
        bhStore.set(FIRST, firstHash);
        EpochBoundaryLib.EpochBoundary memory boundary = harness.verify(first, previous, START);
        assertEq(boundary.blockHash, firstHash);
    }

    function test_fallsThroughToStoreWhenRecentTiersUnknown() public {
        vm.roll(FIRST + 10);
        vm.setBlockhash(FIRST, bytes32(0));
        bhStore.set(FIRST, firstHash);
        assertEq(harness.canonicalBlockhash(FIRST), firstHash);
    }

    function test_futureOrCurrentBlockUnknown() public {
        vm.roll(FIRST);
        assertEq(harness.canonicalBlockhash(FIRST), bytes32(0));
    }

    function test_rejectsNonCanonical() public {
        vm.roll(FIRST + 50_000);
        vm.expectRevert(abi.encodeWithSelector(EpochBoundaryLib.NonCanonicalBlock.selector, FIRST));
        harness.verify(first, previous, START);
        bhStore.set(FIRST, keccak256("other"));
        vm.expectRevert(abi.encodeWithSelector(EpochBoundaryLib.NonCanonicalBlock.selector, FIRST));
        harness.verify(first, previous, START);
    }

    function test_rejectsBlockZero() public {
        bytes memory zeroPrev = TestHeaders.header(bytes32(0), 0, START - 1);
        bytes memory zeroFirst = TestHeaders.header(keccak256(zeroPrev), 0, START);
        vm.expectRevert(EpochBoundaryLib.InvalidHeader.selector);
        harness.verify(zeroFirst, zeroPrev, START);
    }

    function test_rejectsWrongParent() public {
        bytes memory other = TestHeaders.header(keccak256("someone else"), FIRST - 1, START - 1);
        vm.roll(FIRST + 1);
        vm.setBlockhash(FIRST, firstHash);
        vm.expectRevert(EpochBoundaryLib.HeaderParentMismatch.selector);
        harness.verify(first, other, START);
    }

    function test_rejectsNonConsecutiveNumbers() public {
        bytes memory prev2 = TestHeaders.header(keccak256("gp"), FIRST - 2, START - 1);
        bytes memory first2 = TestHeaders.header(keccak256(prev2), FIRST, START);
        vm.roll(FIRST + 1);
        vm.setBlockhash(FIRST, keccak256(first2));
        vm.expectRevert(EpochBoundaryLib.HeaderParentMismatch.selector);
        harness.verify(first2, prev2, START);
    }

    function test_rejectsWhenNotStraddlingStart() public {
        vm.roll(FIRST + 1);
        vm.setBlockhash(FIRST, firstHash);
        vm.expectRevert(abi.encodeWithSelector(EpochBoundaryLib.NotEpochBoundary.selector, START + 1));
        harness.verify(first, previous, START + 1);
        vm.expectRevert(abi.encodeWithSelector(EpochBoundaryLib.NotEpochBoundary.selector, START - 1));
        harness.verify(first, previous, START - 1);
    }

    function test_sameTimestampParentIsNotTheBoundary() public {
        bytes memory prevSame = TestHeaders.header(keccak256("gp"), FIRST - 1, START);
        bytes memory firstSame = TestHeaders.header(keccak256(prevSame), FIRST, START);
        vm.roll(FIRST + 1);
        vm.setBlockhash(FIRST, keccak256(firstSame));
        vm.expectRevert(abi.encodeWithSelector(EpochBoundaryLib.NotEpochBoundary.selector, START));
        harness.verify(firstSame, prevSame, START);
    }

    function test_rejectsMalformedHeaders() public {
        vm.expectRevert(EpochBoundaryLib.InvalidHeader.selector);
        harness.readHeader("");
        vm.expectRevert(EpochBoundaryLib.InvalidHeader.selector);
        harness.readHeader(hex"80");
        bytes memory truncated = new bytes(first.length - 1);
        for (uint256 i; i < truncated.length; ++i) {
            truncated[i] = first[i];
        }
        vm.expectRevert(EpochBoundaryLib.InvalidHeader.selector);
        harness.readHeader(truncated);
        bytes memory trailing = bytes.concat(first, hex"00");
        vm.expectRevert(EpochBoundaryLib.InvalidHeader.selector);
        harness.readHeader(trailing);
    }
}
