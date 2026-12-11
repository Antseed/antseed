// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEpochClaimGate } from "./IAntseedEpochClaimGate.sol";

/// @notice What verification modules read from and write to `AntseedVerificationPolicy`: the epoch
///         clock, good standing, the claim gate, the active mark and the shared probation.
interface IAntseedVerificationPolicy is IAntseedEpochClaimGate {
    function emissionsGate() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    function isInGoodStanding(uint256 epoch, uint256 agentId) external view returns (bool);

    /// @notice Called by a registered module when it holds a verdict about `agentId`, so settlements
    ///         of the agent start asking the module for its live effect.
    function markActive(uint256 agentId) external;

    /// @notice Puts `agentId` on the shared probation for `[fromEpoch, untilEpoch)`, extending a
    ///         probation it overlaps or touches. Called by a registered module; ignored from a slot
    ///         that is disabled or cannot set faults.
    function extendProbation(uint256 agentId, uint64 fromEpoch, uint64 untilEpoch) external;

    /// @notice Whether `agentId` is on the shared probation in `epoch`.
    function isOnProbation(uint256 epoch, uint256 agentId) external view returns (bool);
}
