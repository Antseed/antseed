// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What verification modules, the rewards contract and off-chain readers use of
///         `AntseedVerificationRegistry`: the epoch clock, the audit window, whether it adjusts points
///         and each agent's combined multipliers.
interface IAntseedVerificationRegistry {
    function emissionsGate() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    /// @notice How long into epoch `e + 1` audits of `e` may still land; 0 audits `e` only during `e`.
    function graceSeconds() external view returns (uint32);
    /// @notice True once `epoch`'s audit window has closed: no module records anything about it
    ///         from then on, so its verdicts are final. Never turns false again.
    function claimableAt(uint256 epoch) external view returns (bool);
    /// @notice The first epoch that is not final: `claimableAt(e)` is `e < finalizedEpochBound()`.
    ///         Never decreases.
    function finalizedEpochBound() external view returns (uint256);
    /// @notice Whether audits of `auditedEpoch` may land now: during that epoch, or within
    ///         `graceSeconds` of the next one while it is not final.
    function isAuditWindowOpen(uint256 auditedEpoch) external view returns (bool);

    /// @notice Whether settlements' points are adjusted; false is shadow mode, points pass unchanged.
    function policyActive() external view returns (bool);

    /// @notice The seller and buyer multipliers for a settlement of `agentId` now, in bps (10,000
    ///         neutral), as `points` applies them once the policy is active. Consumes all its gas when
    ///         the caller left too little for a module call's full stipend, so a settler cannot
    ///         starve a module to skip its penalty; a module that fails is skipped.
    function settlementMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps);

    /// @notice The same multipliers, and whether a fault is live, for off-chain readers; never
    ///         reverts for lack of gas.
    function agentMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps, bool anyFault);
}
