// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The ordered list of points modifiers in `AntseedPointsPolicyRegistry`.
interface IAntseedPointsPolicyRegistry {
    function policyCount() external view returns (uint256);
    function policyAt(uint256 index) external view returns (address policy);
}
