// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What verification modules and the verification points policy read from and write to
///         `AntseedVerificationRegistry`: the epoch clock, the audit window, the active mark,
///         standing disqualification and each agent's combined multipliers.
interface IAntseedVerificationRegistry {
    function emissionsGate() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    /// @notice How long into epoch `e + 1` audits of `e` may still land; 0 audits `e` only during `e`.
    function graceSeconds() external view returns (uint32);
    /// @notice True once `epoch`'s audit window has closed: no module records anything about it
    ///         from then on, so its verdicts are final. Never turns false again.
    function claimableAt(uint256 epoch) external view returns (bool);
    /// @notice Whether audits of `auditedEpoch` may land now: during that epoch, or within
    ///         `graceSeconds` of the next one while it is not final.
    function isAuditWindowOpen(uint256 auditedEpoch) external view returns (bool);

    /// @notice Called by a registered module when it holds a verdict about `agentId`, so settlements
    ///         of the agent start asking the module for its live effect.
    function markActive(uint256 agentId) external;

    /// @notice Whether an enabled module that may cost standing disqualifies `agentId` in `epoch`
    ///         (from its verdicts about earlier epochs); state audits make it the last check of good
    ///         standing.
    function isDisqualifiedAt(uint256 epoch, uint256 agentId) external view returns (bool);

    /// @notice The seller and buyer multipliers for a settlement of `agentId` now, in bps (10,000
    ///         neutral, at most 15,000). An agent no module marked costs one storage read. Reverts
    ///         when the caller left too little gas for a module call's full stipend, so a settler
    ///         cannot starve a module to skip its penalty; a module that fails is skipped.
    function settlementMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps);

    /// @notice The same multipliers, and whether a fault is live, for off-chain readers; never
    ///         reverts for lack of gas.
    function agentMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps, bool anyFault);
}
