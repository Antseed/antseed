// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One roster for every verification method. An auditor is an address with a role mask (any
///         of the 32 bits) and a payout recipient, both checkpointed by the epoch they apply from, an
///         emergency suspension that applies at once, and an optional public profile.
interface IAntseedAuditorRegistry {
    struct AuditorProfile {
        string name;
        string iconUri;
        string url;
    }

    event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 fromEpoch);
    event AuditorRemoved(address indexed auditor);
    event AuditorSuspended(address indexed auditor, bool suspended, uint256 revocationNonce);
    event PayoutRecipientSet(address indexed auditor, address indexed payoutRecipient, uint256 fromEpoch);
    event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url);

    function ROLE_KBF() external view returns (uint32);
    function ROLE_ACTIVITY_QUORUM() external view returns (uint32);
    function ROLE_STATE_WITNESS() external view returns (uint32);
    function ROLE_FRAUD_PROVER() external view returns (uint32);
    function ROLE_TEE_ATTESTATION() external view returns (uint32);
    function ROLE_BILLING() external view returns (uint32);

    function currentEpoch() external view returns (uint256);
    /// @notice Bumped on every suspension, so audits can drop reports waiting on a suspended auditor.
    function revocationNonce() external view returns (uint256);
    function suspended(address auditor) external view returns (bool);

    /// @notice The payout recipient in the current epoch.
    function payoutOf(address auditor) external view returns (address);
    /// @notice The payout recipient in `epoch`. A change applies from the next epoch, so one key maps
    ///         to one recipient for a whole epoch: audits count reports and credits by it.
    function payoutOfAt(address auditor, uint256 epoch) external view returns (address);
    function rolesAt(address auditor, uint256 epoch) external view returns (uint32);
    /// @notice Whether every bit of `roleMask` is set for `auditor` in `epoch`; false for an empty mask.
    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view returns (bool);
    /// @notice Holds `requiredRole` in `epoch` and is not suspended.
    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool);
    /// @notice Every listed auditor holding `roleMask` in `epoch` by its role checkpoints alone, so an
    ///         epoch's roster never moves on a suspension. For off-chain assignment.
    function rosterAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    /// @notice The part of `rosterAt` that `canActAt` right now.
    function actorsAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    function auditorProfile(address auditor) external view returns (AuditorProfile memory);
}
