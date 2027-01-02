// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev One `(worker, cumulativeAmount)` entry in a Colony Pool worker-attribution tail.
struct WorkerTailEntry {
    address worker;
    uint128 amount;
}

/// @dev Shared test encoder for Colony Pool worker-attribution tails. Preserves input entry order so
///      tests can encode both canonical (ascending) and malformed (unsorted or duplicate) tails.
library WorkerTailHelper {
    function encodeWorkerEntries(WorkerTailEntry[] memory entries) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < entries.length; ++i) {
            out = abi.encodePacked(out, entries[i].worker, entries[i].amount);
        }
    }

    function encodeWorkerTail(WorkerTailEntry[] memory entries, bytes32 magic) internal pure returns (bytes memory) {
        return abi.encodePacked(encodeWorkerEntries(entries), uint8(entries.length), magic);
    }
}
