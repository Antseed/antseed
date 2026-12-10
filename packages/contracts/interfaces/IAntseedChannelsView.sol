// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The read side of `AntseedChannels` that activity audits use.
interface IAntseedChannelsView {
    /// @dev The public getter of `AntseedChannels.channels`. `settled` is the cumulative amount
    ///      settled so far; `status` is the `ChannelStatus` enum (0 None, 1 Active, 2 Settled, 3 TimedOut).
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
