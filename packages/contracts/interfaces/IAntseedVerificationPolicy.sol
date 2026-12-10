// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEpochClaimGate } from "./IAntseedEpochClaimGate.sol";

/// @notice What verification modules read from and write to `AntseedVerificationPolicy`: the epoch
///         clock, good standing, the claim gate, and the two marks a module sets on an agent.
interface IAntseedVerificationPolicy is IAntseedEpochClaimGate {
    function emissionsGate() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    function isInGoodStanding(uint256 epoch, uint256 agentId) external view returns (bool);

    /// @notice Called by a registered module when it holds a verdict about `agentId`, so settlements
    ///         of the agent start asking the module for its live effect.
    function markActive(uint256 agentId) external;

    /// @notice Called by a registered module when it cut `agentId`'s reward for `epoch`. Ignored once
    ///         the epoch is claimable, and from a slot that is disabled or cannot cut the seller.
    function markPenalized(uint256 epoch, uint256 agentId) external;
}
