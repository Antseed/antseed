// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What verification modules, the rewards contract and off-chain readers use of
///         `AntseedVerificationRegistry`: the epoch clock, whether it adjusts points and each agent's
///         combined multipliers. Audits only ever target `currentEpoch()`; an epoch closes the second
///         the next one starts.
interface IAntseedVerificationRegistry {
    function emissionsGate() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);

    /// @notice Whether settlements' points are adjusted; false is shadow mode, points pass unchanged.
    function policyActive() external view returns (bool);

    /// @notice The seller and buyer multipliers for a settlement of `agentId` now, in bps (10,000
    ///         neutral), as `points` applies them once the policy is active. Calls every enabled
    ///         module directly and reverts if any enabled module reverts.
    function settlementMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps);

    /// @notice The same multipliers, and whether a fault is live, for off-chain readers. Calls every
    ///         enabled module directly and reverts if any enabled module reverts.
    function agentMultipliers(uint256 agentId) external view returns (uint16 sellerBps, uint16 buyerBps, bool anyFault);
}
