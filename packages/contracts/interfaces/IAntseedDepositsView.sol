// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The read side of `AntseedDeposits` that activity audits use.
interface IAntseedDepositsView {
    /// @dev The public getter of `AntseedDeposits.buyers`. `firstChannelAt` is the timestamp of the
    ///      buyer's first reserved channel, or 0 before it has one.
    function buyers(address buyer)
        external
        view
        returns (
            uint256 balance,
            uint256 reserved,
            uint256 lastActivityAt,
            uint256 firstChannelAt,
            address operator,
            uint256 operatorNonce
        );
    function uniqueSellersCharged(address buyer) external view returns (uint256);
}
