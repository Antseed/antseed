// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One auditor registry for every verification method. An auditor is an address with a role mask (any
///         of the 32 bits) and an optional public profile. Modules read the auditor registry their owner set
///         (`AntseedAuditorRegistry`, or a later one through `setAuditorRegistry`). The reads take an epoch
///         so a later auditor registry can checkpoint roles and route payouts per epoch without any module changing.
interface IAntseedAuditorRegistry {
    struct AuditorProfile {
        string name;
        string iconUri;
        string url;
    }

    event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 revocationNonce);
    event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url);

    function ROLE_KBF() external view returns (uint32);
    function ROLE_TEE_ATTESTATION() external view returns (uint32);
    function ROLE_INTEGRITY() external view returns (uint32);

    function currentEpoch() external view returns (uint256);
    /// @notice Moves whenever an auditor loses a role, so audits can drop reports waiting on it; it never moves
    ///         backwards.
    function revocationNonce() external view returns (uint256);

    /// @notice Where `auditor`'s rewards go in `epoch`. Modules count reports and credits by this
    ///         address, so auditors that share a payout count once.
    function payoutOfAt(address auditor, uint256 epoch) external view returns (address);
    /// @notice Whether `auditor` may act with every bit of `requiredRole` in `epoch`; false for an empty mask.
    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool);
    /// @notice Every listed auditor holding `roleMask` in `epoch`, for off-chain assignment.
    function auditorsAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    function auditorProfile(address auditor) external view returns (AuditorProfile memory);
}
