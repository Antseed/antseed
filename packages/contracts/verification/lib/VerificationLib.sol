// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";

/// @notice Checks every verification contract shares: link validation, agent ownership and pool power.
library VerificationLib {
    error InvalidUri();
    error UnknownAgent();

    /// @dev Empty, or an `ipfs://` / `https://` link of at most `maxBytes` of printable ASCII with
    ///      no spaces, quotes, angle brackets, backslashes or backticks (see `isSafeChar`).
    function validateUri(string calldata uri, uint256 maxBytes) internal pure {
        bytes calldata b = bytes(uri);
        uint256 length = b.length;
        if (length == 0) return;
        if (length > maxBytes) revert InvalidUri();
        bool https = length > 8 && bytes8(b[:8]) == bytes8("https://");
        bool ipfs = length > 7 && bytes7(b[:7]) == bytes7("ipfs://");
        if (!https && !ipfs) revert InvalidUri();
        for (uint256 i; i < length; ++i) {
            if (!isSafeChar(b[i])) revert InvalidUri();
        }
    }

    /// @dev An `ipfs://<cid>` link of at most `maxBytes` where `<cid>` (ignoring trailing slashes)
    ///      is non-empty ASCII alphanumeric, matching the confirmation reader's evidence URI check.
    function validateIpfsCidUri(string calldata uri, uint256 maxBytes) internal pure {
        bytes calldata b = bytes(uri);
        uint256 length = b.length;
        if (length <= 7 || length > maxBytes || bytes7(b[:7]) != bytes7("ipfs://")) revert InvalidUri();
        uint256 end = length;
        while (end > 7 && b[end - 1] == "/") {
            --end;
        }
        if (end == 7) revert InvalidUri();
        for (uint256 i = 7; i < end; ++i) {
            bytes1 c = b[i];
            bool alnum = (c >= "0" && c <= "9") || (c >= "A" && c <= "Z") || (c >= "a" && c <= "z");
            if (!alnum) revert InvalidUri();
        }
    }

    /// @dev Printable ASCII other than space, quotes, angle brackets, backslash and backtick. Bytes
    ///      0x80 and above are refused, so no hidden, right-to-left or look-alike character passes.
    function isSafeChar(bytes1 c) internal pure returns (bool) {
        return c > 0x20 && c < 0x7f && c != '"' && c != "'" && c != "<" && c != ">" && c != "\\" && c != "`";
    }

    /// @dev Spaces and the characters a link may hold (`isSafeChar`): printable ASCII without quotes
    ///      or markup characters.
    function isPlainText(bytes memory b) internal pure returns (bool) {
        for (uint256 i; i < b.length; ++i) {
            if (b[i] != 0x20 && !isSafeChar(b[i])) return false;
        }
        return true;
    }

    /// @dev `known` is false for agents the identity registry cannot resolve, e.g. burned ones.
    function agentOwner(IERC8004Registry registry, uint256 agentId) internal view returns (bool known, address owner) {
        try registry.ownerOf(agentId) returns (address owner_) {
            return (owner_ != address(0), owner_);
        } catch {
            return (false, address(0));
        }
    }

    /// @dev The agent's pool weight in `epoch`; 0 when the pools cannot be read.
    function poolWeight(IAntseedSellerPools pools, uint256 agentId, uint256 epoch) internal view returns (uint256) {
        try pools.poolWeightAtEpoch(agentId, epoch) returns (uint256 weight) {
            return weight;
        } catch {
            return 0;
        }
    }
}
