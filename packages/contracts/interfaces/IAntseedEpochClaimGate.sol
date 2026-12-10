// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What a reward controller reads before it pays an agent for an epoch: whether the
///         epoch's audits are final, the share of its reward the agent may claim, and the agents
///         whose claim was cut.
interface IAntseedEpochClaimGate {
    /// @notice True once audits of `epoch` can no longer change the agent claim shares.
    function claimableAt(uint256 epoch) external view returns (bool);
    /// @notice Share of its `epoch` reward the agent may claim, in bps of 10,000.
    function agentClaimBps(uint256 agentId, uint256 epoch) external view returns (uint16);
    /// @notice Agents with a BAD verdict for `epoch`, at most `MAX_PENALIZED_PER_EPOCH`, in recording order.
    function penalizedAgents(uint256 epoch) external view returns (uint256[] memory);
}
