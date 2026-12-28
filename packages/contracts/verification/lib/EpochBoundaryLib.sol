// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IBlockhashStore } from "../../interfaces/IBlockhashStore.sol";

/// @notice Proves which block opened an epoch: the first block whose timestamp is at or after the
///         epoch start. The caller presents that block's RLP header and the header before it; the
///         first header must hash to the canonical block hash, the second must be its parent, and
///         the epoch start must fall between their timestamps. Consecutive blocks may share a
///         timestamp, so the parent must be strictly earlier than the epoch start.
///
///         The canonical hash is looked up in three tiers, newest first:
///         1. `blockhash` for the 256 most recent blocks (about 51 s of 200 ms Base blocks);
///         2. the EIP-2935 history contract for the last 8191 blocks (about 27 min) where it is deployed;
///         3. a Chainlink-style `BlockhashStore`, which anyone can backfill, for anything older.
library EpochBoundaryLib {
    /// @notice EIP-2935 block hash history contract (same address on every chain that has it).
    address internal constant HISTORY_STORAGE = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// @notice Blocks the EIP-2935 contract serves.
    uint256 internal constant HISTORY_SERVE_WINDOW = 8191;
    /// @notice Blocks `blockhash` serves.
    uint256 internal constant BLOCKHASH_WINDOW = 256;

    /// @dev Positions of the fields read from an RLP-encoded block header.
    uint256 private constant HEADER_PARENT_HASH_FIELD = 0;
    uint256 private constant HEADER_NUMBER_FIELD = 8;
    uint256 private constant HEADER_TIMESTAMP_FIELD = 11;

    /// @param blockNumber The epoch's first block; never 0.
    /// @param blockHash Its canonical hash, usable as a seed nobody knew before the epoch began.
    struct EpochBoundary {
        uint64 blockNumber;
        bytes32 blockHash;
    }

    error InvalidHeader();
    error NonCanonicalBlock(uint64 blockNumber);
    error HeaderParentMismatch();
    error NotEpochBoundary(uint256 epochStartTime);

    /// @notice Verifies a boundary proof against `epochStartTime` and returns the epoch's first block.
    /// @param firstHeader RLP header of the first block at or after `epochStartTime`.
    /// @param previousHeader RLP header of its parent.
    /// @param blockhashStore Tier-3 store; zero disables tier 3.
    function verify(
        bytes calldata firstHeader,
        bytes calldata previousHeader,
        uint256 epochStartTime,
        address blockhashStore
    ) internal view returns (EpochBoundary memory boundary) {
        (bytes32 parentHash, uint64 firstNumber, uint256 firstTimestamp) = readHeader(firstHeader);
        (, uint64 previousNumber, uint256 previousTimestamp) = readHeader(previousHeader);
        if (firstNumber == 0) revert InvalidHeader();

        bytes32 firstHash = keccak256(firstHeader);
        if (canonicalBlockhash(firstNumber, blockhashStore) != firstHash) revert NonCanonicalBlock(firstNumber);
        if (keccak256(previousHeader) != parentHash || uint256(previousNumber) + 1 != firstNumber) {
            revert HeaderParentMismatch();
        }
        if (firstTimestamp < epochStartTime || previousTimestamp >= epochStartTime) {
            revert NotEpochBoundary(epochStartTime);
        }
        boundary = EpochBoundary({ blockNumber: firstNumber, blockHash: firstHash });
    }

    /// @notice The canonical hash of `blockNumber`, or zero when no tier knows it.
    function canonicalBlockhash(uint64 blockNumber, address blockhashStore) internal view returns (bytes32 hash) {
        if (blockNumber >= block.number) return bytes32(0);
        uint256 age = block.number - blockNumber;
        if (age <= BLOCKHASH_WINDOW) {
            hash = blockhash(blockNumber);
            if (hash != bytes32(0)) return hash;
        }
        if (age <= HISTORY_SERVE_WINDOW && HISTORY_STORAGE.code.length > 0) {
            (bool ok, bytes memory data) = HISTORY_STORAGE.staticcall(abi.encode(uint256(blockNumber)));
            if (ok && data.length == 32) {
                hash = abi.decode(data, (bytes32));
                if (hash != bytes32(0)) return hash;
            }
        }
        if (blockhashStore != address(0)) {
            // Chainlink's store reverts ("blockhash not found in store") for unknown blocks.
            try IBlockhashStore(blockhashStore).getBlockhash(blockNumber) returns (bytes32 stored) {
                return stored;
            } catch {
                return bytes32(0);
            }
        }
        return bytes32(0);
    }

    /// @notice Reads the parent hash, number and timestamp of an RLP-encoded block header. The
    ///         header must be a single RLP list spanning the whole input whose first twelve items
    ///         are canonically encoded byte strings.
    function readHeader(bytes calldata header)
        internal
        pure
        returns (bytes32 parentHash, uint64 number, uint256 timestamp)
    {
        uint256 offset = _rlpListPayloadOffset(header);
        for (uint256 field; field <= HEADER_TIMESTAMP_FIELD; ++field) {
            (uint256 start, uint256 length) = _rlpString(header, offset);
            if (field == HEADER_PARENT_HASH_FIELD) {
                if (length != 32) revert InvalidHeader();
                parentHash = bytes32(header[start:start + 32]);
            } else if (field == HEADER_NUMBER_FIELD) {
                uint256 value = _rlpUint(header, start, length);
                if (value > type(uint64).max) revert InvalidHeader();
                number = uint64(value);
            } else if (field == HEADER_TIMESTAMP_FIELD) {
                timestamp = _rlpUint(header, start, length);
            }
            offset = start + length;
        }
    }

    /// @dev Validates the outer list prefix and returns where its payload starts. The payload must
    ///      end exactly at the end of the input.
    function _rlpListPayloadOffset(bytes calldata data) private pure returns (uint256 offset) {
        if (data.length == 0) revert InvalidHeader();
        uint256 prefix = uint8(data[0]);
        if (prefix < 0xc0) revert InvalidHeader();
        uint256 length;
        if (prefix <= 0xf7) {
            length = prefix - 0xc0;
            offset = 1;
        } else {
            (length, offset) = _rlpLongLength(data, 0, prefix - 0xf7);
        }
        if (offset + length != data.length) revert InvalidHeader();
    }

    /// @dev Bounds of the byte string item at `offset`. Lists and non-canonical encodings are rejected.
    function _rlpString(bytes calldata data, uint256 offset) private pure returns (uint256 start, uint256 length) {
        if (offset >= data.length) revert InvalidHeader();
        uint256 prefix = uint8(data[offset]);
        if (prefix < 0x80) {
            return (offset, 1);
        } else if (prefix <= 0xb7) {
            length = prefix - 0x80;
            start = offset + 1;
            if (start + length > data.length) revert InvalidHeader();
            // A single byte below 0x80 must be encoded as itself.
            if (length == 1 && uint8(data[start]) < 0x80) revert InvalidHeader();
        } else if (prefix <= 0xbf) {
            (length, start) = _rlpLongLength(data, offset, prefix - 0xb7);
            if (start + length > data.length) revert InvalidHeader();
        } else {
            revert InvalidHeader();
        }
    }

    /// @dev Decodes a long-form length of `lengthOfLength` bytes (1..8) following the prefix at `offset`.
    function _rlpLongLength(bytes calldata data, uint256 offset, uint256 lengthOfLength)
        private
        pure
        returns (uint256 length, uint256 payloadOffset)
    {
        payloadOffset = offset + 1 + lengthOfLength;
        if (payloadOffset > data.length || data[offset + 1] == 0) revert InvalidHeader();
        for (uint256 index = offset + 1; index < payloadOffset; ++index) {
            length = (length << 8) | uint8(data[index]);
        }
        // Payloads of up to 55 bytes must use the short form.
        if (length < 56) revert InvalidHeader();
    }

    /// @dev Big-endian integer of at most 32 bytes without a leading zero byte.
    function _rlpUint(bytes calldata data, uint256 start, uint256 length) private pure returns (uint256 value) {
        if (length > 32) revert InvalidHeader();
        if (length == 0) return 0;
        if (data[start] == 0) revert InvalidHeader();
        value = uint256(bytes32(data[start:start + length])) >> (8 * (32 - length));
    }
}
