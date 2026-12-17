// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The epoch clock of the emissions gate: epoch `e` runs from `genesis + e * epochDuration`
///         for `epochDuration` seconds.
interface IAntseedEpochSchedule {
    function currentEpoch() external view returns (uint256);
    function genesis() external view returns (uint256);
    function epochDuration() external view returns (uint256);
}
