// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice RLP encoding of minimal block headers for epoch-boundary tests.
library TestHeaders {
    function encodeBytes(bytes memory value) internal pure returns (bytes memory) {
        if (value.length == 1 && uint8(value[0]) < 0x80) return value;
        return bytes.concat(_prefix(0x80, value.length), value);
    }

    function encodeUint(uint256 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"80";
        uint256 length;
        for (uint256 v = value; v != 0; v >>= 8) {
            ++length;
        }
        bytes memory out = new bytes(length);
        for (uint256 i; i < length; ++i) {
            out[length - 1 - i] = bytes1(uint8(value >> (8 * i)));
        }
        return encodeBytes(out);
    }

    function encodeList(bytes memory payload) internal pure returns (bytes memory) {
        return bytes.concat(_prefix(0xc0, payload.length), payload);
    }

    /// @notice A post-London style header with the fields the parser reads set as given.
    function header(bytes32 parentHash, uint256 number, uint256 timestamp) internal pure returns (bytes memory) {
        bytes memory payload = bytes.concat(
            encodeBytes(abi.encodePacked(parentHash)),
            encodeBytes(abi.encodePacked(keccak256("ommers"))),
            encodeBytes(abi.encodePacked(address(0xC0FFEE))),
            encodeBytes(abi.encodePacked(keccak256("state"))),
            encodeBytes(abi.encodePacked(keccak256("txs"))),
            encodeBytes(abi.encodePacked(keccak256("receipts"))),
            encodeBytes(new bytes(256)),
            encodeUint(0)
        );
        payload = bytes.concat(
            payload,
            encodeUint(number),
            encodeUint(30_000_000),
            encodeUint(0),
            encodeUint(timestamp),
            encodeBytes(""),
            encodeBytes(abi.encodePacked(keccak256("mix"))),
            encodeBytes(abi.encodePacked(bytes8(0))),
            encodeUint(1_000_000)
        );
        return encodeList(payload);
    }

    function _prefix(uint8 base, uint256 length) private pure returns (bytes memory) {
        if (length <= 55) return abi.encodePacked(uint8(base + length));
        uint256 lengthOfLength;
        for (uint256 v = length; v != 0; v >>= 8) {
            ++lengthOfLength;
        }
        bytes memory out = new bytes(1 + lengthOfLength);
        out[0] = bytes1(uint8(base + 55 + lengthOfLength));
        for (uint256 i; i < lengthOfLength; ++i) {
            out[lengthOfLength - i] = bytes1(uint8(length >> (8 * i)));
        }
        return out;
    }
}

/// @notice Chainlink-style block hash store: reverts for unknown blocks.
contract MockBlockhashStore {
    mapping(uint256 blockNumber => bytes32 hash) private _hashes;

    function set(uint256 blockNumber, bytes32 hash) external {
        _hashes[blockNumber] = hash;
    }

    function getBlockhash(uint256 blockNumber) external view returns (bytes32) {
        bytes32 hash = _hashes[blockNumber];
        require(hash != bytes32(0), "blockhash not found in store");
        return hash;
    }

    function storeVerifyHeader(uint256, bytes calldata) external pure { }
}

/// @notice Stands in for the EIP-2935 history contract when etched at its address: 32-byte block
///         number in, 32-byte hash out, revert when unknown.
contract MockHistoryStorage {
    mapping(uint256 blockNumber => bytes32 hash) private _hashes;

    function set(uint256 blockNumber, bytes32 hash) external {
        _hashes[blockNumber] = hash;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length != 32) revert();
        bytes32 hash = _hashes[abi.decode(input, (uint256))];
        if (hash == bytes32(0)) revert();
        return abi.encode(hash);
    }
}
