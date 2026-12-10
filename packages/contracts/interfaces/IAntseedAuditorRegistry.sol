// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Optional bond check for auditors: `isBonded(recipient, roleMask)` is true when the payout
///         recipient has posted the bond the roles need. Unset (address zero) means no bond is required.
interface IAntseedAuditorBond {
    function isBonded(address recipient, uint32 roleMask) external view returns (bool);
}

/// @notice One roster for every verification method. An auditor is an address with a role mask,
///         checkpointed by the epoch it applies from, and metadata: the address its rewards go to,
///         an optional TEE image measurement and attestation expiry, and an emergency suspension
///         that applies at once.
interface IAntseedAuditorRegistry {
    struct AuditorMeta {
        /// @dev Zero means the auditor itself.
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
    event AuditorSuspended(address indexed auditor, bool suspended, uint256 revocationNonce);
    event AuditorAttested(
        address indexed auditor, address indexed payoutRecipient, bytes32 measurementHash, uint64 attestedUntilEpoch
    );
    event PayoutRecipientSet(address indexed auditor, address indexed payoutRecipient);
    event RegistrarSet(address indexed registrar, bool allowed);
    event BondModuleSet(address indexed bondModule);
    event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url);

    function ROLE_KBF() external view returns (uint32);
    function ROLE_ACTIVITY_QUORUM() external view returns (uint32);
    function ROLE_STATE_WITNESS() external view returns (uint32);
    function ROLE_FRAUD_PROVER() external view returns (uint32);

    function currentEpoch() external view returns (uint256);
    /// @notice Bumped on every suspension, so audits can drop reports waiting on a suspended auditor.
    function revocationNonce() external view returns (uint256);

    function payoutOf(address auditor) external view returns (address);
    function rolesAt(address auditor, uint256 epoch) external view returns (uint32);
    /// @notice Whether every bit of `roleMask` is set for `auditor` in `epoch`; false for an empty mask.
    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view returns (bool);
    /// @notice Holds `requiredRole` in `epoch`, is not suspended, its attestation has not expired by
    ///         `epoch`, and is bonded when a bond module is set.
    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool);
    /// @notice Every auditor that `canActAt(epoch, roleMask)`. For off-chain discovery only.
    function rosterAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory);
    function auditorMeta(address auditor) external view returns (AuditorMeta memory);
    function auditorProfile(address auditor) external view returns (AuditorProfile memory);
}
