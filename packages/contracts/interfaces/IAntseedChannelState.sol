// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev AntseedChannels' public `channels` getter and EIP-712 domain separator.
interface IAntseedChannelState {
    function domainSeparator() external view returns (bytes32);

    function channels(bytes32 channelId)
        external
        view
        returns (
            address buyer,
            address seller,
            uint128 deposit,
            uint128 settled,
            bytes32 metadataHash,
            uint256 deadline,
            uint256 settledAt,
            uint256 closeRequestedAt,
            uint8 status
        );
}
