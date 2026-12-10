// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Optional bond check for auditors: `isBonded(recipient, roleMask)` is true when the payout
///         recipient has posted the bond the roles need. Unset (address zero) means no bond is required.
interface IAntseedAuditorBond {
    function isBonded(address recipient, uint32 roleMask) external view returns (bool);
}

/// @notice One roster for every verification method. An auditor is an address with a role mask and a
///         payout recipient, both checkpointed by the epoch they apply from, and metadata: an optional
///         TEE image measurement and attestation expiry, the registrar that registered it, and an
///         emergency suspension that applies at once.
interface IAntseedAuditorRegistry {
    struct AuditorMeta {
        /// @dev The recipient in the current epoch (the auditor itself when none is set).
        address payoutRecipient;
        /// @dev Pinned TEE image measurement; zero for auditors approved without attestation.
        bytes32 measurementHash;
        /// @dev The auditor stops acting from this epoch; zero never expires.
        uint64 attestedUntilEpoch;
        bool suspended;
    }

    struct AuditorProfile {
        string name;
        string iconUri;
        string url;
    }

    event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 fromEpoch);
    event AuditorRemoved(address indexed auditor);
    event AuditorSuspended(address indexed auditor, bool suspended, uint256 revocationNonce);
    event AuditorAttested(
        address indexed auditor, address indexed registrar, bytes32 measurementHash, uint64 attestedUntilEpoch
    );
    event PayoutRecipientSet(address indexed auditor, address indexed payoutRecipient, uint256 fromEpoch);
    event RegistrarSet(address indexed registrar, uint32 allowedRoles);
    event BondModuleSet(address indexed bondModule);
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

    /// @notice The payout recipient in the current epoch.
    function payoutOf(address auditor) external view returns (address);
    /// @notice The payout recipient in `epoch`. A change applies from the next epoch, so one key maps
    ///         to one recipient for a whole epoch: audits count reports and credits by it.
    function payoutOfAt(address auditor, uint256 epoch) external view returns (address);
    function rolesAt(address auditor, uint256 epoch) external view returns (uint32);
    /// @notice Whether every bit of `roleMask` is set for `auditor` in `epoch`; false for an empty mask.
    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view returns (bool);
    /// @notice Holds `requiredRole` in `epoch`, is not suspended, its attestation has expired neither
    ///         by `epoch` nor by now, and is bonded when a bond module is set.
    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool);
    /// @notice Every listed auditor holding `roleMask` in `epoch` by its role checkpoints alone, so an
    ///         epoch's roster never moves on a suspension or an expiry. For off-chain assignment.
    function rosterAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    /// @notice The part of `rosterAt` that `canActAt` right now.
    function actorsAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    function auditorMeta(address auditor) external view returns (AuditorMeta memory);
    function auditorProfile(address auditor) external view returns (AuditorProfile memory);
}
