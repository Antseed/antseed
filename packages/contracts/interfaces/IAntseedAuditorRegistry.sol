// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One roster for every verification method. An auditor is an address with a role mask (any
///         of the 32 bits) and an optional public profile. `AntseedAuditorRegistry`, the address every
///         module asks, implements it by forwarding to the roster in charge of an epoch, and every roster
///         behind it (`AntseedAuditorRoster`, a later enclave roster) implements it too. The reads take an
///         epoch so a later roster can checkpoint roles and route payouts per epoch without any module
///         changing.
interface IAntseedAuditorRegistry {
    struct AuditorProfile {
        string name;
        string iconUri;
        string url;
    }

    event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 revocationNonce);
    event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url);

    function ROLE_KBF() external view returns (uint32);
    function ROLE_STATE_WITNESS() external view returns (uint32);
    function ROLE_FRAUD_PROVER() external view returns (uint32);
    function ROLE_TEE_ATTESTATION() external view returns (uint32);
    function ROLE_BILLING() external view returns (uint32);

    function currentEpoch() external view returns (uint256);
    /// @notice `revocationNonceAt` the current epoch.
    function revocationNonce() external view returns (uint256);
    /// @notice Moves whenever an auditor of `epoch`'s roster loses a role, so audits can drop reports
    ///         waiting on it; it never moves backwards from one epoch to a later one.
    function revocationNonceAt(uint256 epoch) external view returns (uint256);

    /// @notice Where `auditor`'s rewards go now.
    function payoutOf(address auditor) external view returns (address);
    /// @notice Where `auditor`'s rewards go in `epoch`. Modules count reports by the auditor itself
    ///         and route credits to `payoutOfAt`.
    function payoutOfAt(address auditor, uint256 epoch) external view returns (address);
    function rolesAt(address auditor, uint256 epoch) external view returns (uint32);
    /// @notice Whether every bit of `roleMask` is set for `auditor` in `epoch`; false for an empty mask.
    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view returns (bool);
    /// @notice Whether `auditor` may act with `requiredRole` in `epoch`.
    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool);
    /// @notice Every listed auditor holding `roleMask` in `epoch`, for off-chain assignment.
    function rosterAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    /// @notice The part of `rosterAt` that `canActAt`.
    function actorsAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    function auditorProfile(address auditor) external view returns (AuditorProfile memory);
}
