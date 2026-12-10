// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorBond, IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";

/// @notice The auditor roster of every verification method. See `IAntseedAuditorRegistry`.
///
///         Roles are checkpointed per auditor by the epoch they apply from. A change made with
///         `setAuditorRoles` applies from the next epoch, so an epoch's roster never moves while it
///         runs; `setAuditorRolesImmediate` applies from the current epoch and is for the first
///         roster before any epoch has run with it. `setSuspended` is the emergency brake: it stops
///         an auditor at once without touching the role history, and bumps `revocationNonce` so audits
///         can drop reports that were waiting on it.
///
///         Registrars (owner-approved contracts, e.g. one that verifies TEE quotes) may register
///         attested auditors: an enclave key that signs audits, the payout recipient that owns its
///         rewards across enclave restarts, the image measurement and an attestation expiry.
///         Audits read `canActAt` for admission and pay credits to `payoutOf`.
contract AntseedAuditorRegistry is IAntseedAuditorRegistry, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint32 public constant override ROLE_KBF = 1 << 0;
    uint32 public constant override ROLE_ACTIVITY_QUORUM = 1 << 1;
    uint32 public constant override ROLE_STATE_WITNESS = 1 << 2;
    uint32 public constant override ROLE_FRAUD_PROVER = 1 << 3;
    uint32 public constant ALL_ROLES = (1 << 4) - 1;
    uint256 public constant MAX_AUDITORS = 256;
    uint256 public constant MAX_PROFILE_NAME_BYTES = 64;
    uint256 public constant MAX_PROFILE_URI_BYTES = 256;

    IAntseedEpochSchedule public immutable emissionsGate;

    mapping(address registrar => bool allowed) public registrars;
    /// @notice Optional `IAntseedAuditorBond`; zero means no bond is required. A set module that
    ///         reverts counts as not bonded.
    address public bondModule;
    uint256 public override revocationNonce;

    address[] private _auditorList;
    mapping(address auditor => bool listed) private _listed;
    mapping(address auditor => Checkpoints.Trace208 roles) private _roles;
    mapping(address auditor => AuditorMeta meta) private _meta;
    mapping(address auditor => AuditorProfile profile) private _profiles;

    error InvalidAddress();
    error InvalidValue();
    error InvalidProfile();
    error NotAuthorized();
    error TooManyAuditors();
    error PendingRoleChange();

    modifier onlyOwnerOrRegistrar() {
        if (msg.sender != owner() && !registrars[msg.sender]) revert NotAuthorized();
        _;
    }

    constructor(address emissionsGate_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setRegistrar(address registrar, bool allowed) external onlyOwner {
        if (registrar == address(0)) revert InvalidAddress();
        registrars[registrar] = allowed;
        emit RegistrarSet(registrar, allowed);
    }

    function setBondModule(address bondModule_) external onlyOwner {
        if (bondModule_ != address(0) && bondModule_.code.length == 0) revert InvalidAddress();
        bondModule = bondModule_;
        emit BondModuleSet(bondModule_);
    }

    /// @notice Sets `auditor`'s roles from the next epoch on; 0 removes every role.
    function setAuditorRoles(address auditor, uint32 roleMask) external onlyOwner {
        _setRoles(auditor, roleMask, currentEpoch() + 1);
    }

    /// @notice Sets `auditor`'s roles from the current epoch on. For the first roster, or to add
    ///         roles before an epoch's work starts; a removal mid-epoch belongs to `setSuspended`.
    function setAuditorRolesImmediate(address auditor, uint32 roleMask) external onlyOwner {
        _setRoles(auditor, roleMask, currentEpoch());
    }

    /// @notice Stops (or restarts) an auditor at once. Suspending bumps `revocationNonce`.
    function setSuspended(address auditor, bool suspended) external onlyOwner {
        if (auditor == address(0)) revert InvalidAddress();
        AuditorMeta storage meta = _meta[auditor];
        if (suspended && !meta.suspended) revocationNonce += 1;
        meta.suspended = suspended;
        emit AuditorSuspended(auditor, suspended, revocationNonce);
    }

    function clearAuditorProfile(address auditor) external onlyOwner {
        delete _profiles[auditor];
        emit AuditorProfileSet(auditor, "", "", "");
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REGISTRARS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Registers an attested auditor: `enclaveKey` signs audits, `payoutRecipient` owns its
    ///         rewards. Roles apply from the current epoch when `immediate`, else from the next.
    function registerAttestedAuditor(
        address enclaveKey,
        address payoutRecipient,
        uint32 roleMask,
        bytes32 measurementHash,
        uint64 attestedUntilEpoch,
        bool immediate
    ) external onlyOwnerOrRegistrar {
        if (enclaveKey == address(0) || payoutRecipient == address(0)) revert InvalidAddress();
        if (roleMask == 0) revert InvalidValue();
        uint256 epoch = currentEpoch();
        _checkExpiry(attestedUntilEpoch, epoch);
        AuditorMeta storage meta = _meta[enclaveKey];
        meta.payoutRecipient = payoutRecipient;
        meta.measurementHash = measurementHash;
        meta.attestedUntilEpoch = attestedUntilEpoch;
        _setRoles(enclaveKey, roleMask, immediate ? epoch : epoch + 1);
        emit PayoutRecipientSet(enclaveKey, payoutRecipient);
        emit AuditorAttested(enclaveKey, payoutRecipient, measurementHash, attestedUntilEpoch);
    }

    function refreshAttestation(address enclaveKey, bytes32 measurementHash, uint64 attestedUntilEpoch)
        external
        onlyOwnerOrRegistrar
    {
        if (!_listed[enclaveKey]) revert InvalidAddress();
        _checkExpiry(attestedUntilEpoch, currentEpoch());
        AuditorMeta storage meta = _meta[enclaveKey];
        meta.measurementHash = measurementHash;
        meta.attestedUntilEpoch = attestedUntilEpoch;
        emit AuditorAttested(enclaveKey, meta.payoutRecipient, measurementHash, attestedUntilEpoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITORS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Where `auditor`'s rewards go. Only the current recipient (the auditor itself while
    ///         none is set) or the owner may move it, so an enclave key never redirects an operator's
    ///         rewards. Zero resets it to the auditor.
    function setPayoutRecipient(address auditor, address recipient) external {
        if (auditor == address(0)) revert InvalidAddress();
        if (msg.sender != owner() && msg.sender != payoutOf(auditor)) revert NotAuthorized();
        _meta[auditor].payoutRecipient = recipient;
        emit PayoutRecipientSet(auditor, recipient);
    }

    /// @notice Sets the public profile of `auditor`, by the auditor or its payout recipient, while it
    ///         is not suspended and holds a role now or from the next epoch. The name is plain text of
    ///         at most 64 bytes; links are empty or `https://` / `ipfs://` of at most 256 bytes.
    function setAuditorProfile(address auditor, string calldata name, string calldata iconUri, string calldata url)
        external
    {
        if (msg.sender != auditor && msg.sender != payoutOf(auditor)) revert NotAuthorized();
        uint256 epoch = currentEpoch();
        if (_meta[auditor].suspended || (rolesAt(auditor, epoch) == 0 && rolesAt(auditor, epoch + 1) == 0)) {
            revert NotAuthorized();
        }
        if (bytes(name).length > MAX_PROFILE_NAME_BYTES || !_isPlainText(bytes(name))) revert InvalidProfile();
        _validateProfileUri(iconUri);
        _validateProfileUri(url);
        _profiles[auditor] = AuditorProfile(name, iconUri, url);
        emit AuditorProfileSet(auditor, name, iconUri, url);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() public view override returns (uint256) {
        return emissionsGate.currentEpoch();
    }

    function payoutOf(address auditor) public view override returns (address) {
        address recipient = _meta[auditor].payoutRecipient;
        return recipient == address(0) ? auditor : recipient;
    }

    function rolesAt(address auditor, uint256 epoch) public view override returns (uint32) {
        if (epoch > type(uint48).max) return 0;
        return uint32(_roles[auditor].upperLookupRecent(uint48(epoch)));
    }

    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) public view override returns (bool) {
        return roleMask != 0 && rolesAt(auditor, epoch) & roleMask == roleMask;
    }

    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) public view override returns (bool) {
        if (!hasRoleAt(auditor, epoch, requiredRole)) return false;
        AuditorMeta storage meta = _meta[auditor];
        if (meta.suspended) return false;
        uint64 until = meta.attestedUntilEpoch;
        if (until != 0 && epoch >= until) return false;
        address bond = bondModule;
        if (bond == address(0)) return true;
        try IAntseedAuditorBond(bond).isBonded(payoutOf(auditor), requiredRole) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    function rosterAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory roster) {
        uint256 listed = _auditorList.length;
        roster = new address[](listed);
        uint256 count;
        for (uint256 i; i < listed; ++i) {
            address auditor = _auditorList[i];
            if (canActAt(auditor, epoch, roleMask)) roster[count++] = auditor;
        }
        assembly ("memory-safe") {
            mstore(roster, count)
        }
    }

    function auditorCount() external view returns (uint256) {
        return _auditorList.length;
    }

    function auditorAt(uint256 index) external view returns (address) {
        return _auditorList[index];
    }

    function auditorMeta(address auditor) external view override returns (AuditorMeta memory) {
        return _meta[auditor];
    }

    function auditorProfile(address auditor) external view override returns (AuditorProfile memory) {
        return _profiles[auditor];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _setRoles(address auditor, uint32 roleMask, uint256 fromEpoch) private {
        if (auditor == address(0)) revert InvalidAddress();
        if (roleMask & ~ALL_ROLES != 0 || fromEpoch > type(uint48).max) revert InvalidValue();
        Checkpoints.Trace208 storage roles = _roles[auditor];
        (bool exists, uint48 lastKey,) = roles.latestCheckpoint();
        // A change already scheduled for a later epoch would be reordered: set that one instead.
        if (exists && lastKey > fromEpoch) revert PendingRoleChange();
        if (!_listed[auditor]) {
            if (roleMask == 0) revert InvalidValue();
            if (_auditorList.length >= MAX_AUDITORS) revert TooManyAuditors();
            _listed[auditor] = true;
            _auditorList.push(auditor);
        }
        roles.push(uint48(fromEpoch), roleMask);
        emit AuditorRolesSet(auditor, roleMask, fromEpoch);
    }

    function _checkExpiry(uint64 attestedUntilEpoch, uint256 epoch) private pure {
        if (attestedUntilEpoch != 0 && attestedUntilEpoch <= epoch) revert InvalidValue();
    }

    /// @dev Empty, or an `https://` / `ipfs://` link of at most `MAX_PROFILE_URI_BYTES` with no spaces,
    ///      control characters, quotes, angle brackets, backslashes or backticks.
    function _validateProfileUri(string calldata uri) private pure {
        bytes calldata b = bytes(uri);
        uint256 length = b.length;
        if (length == 0) return;
        if (length > MAX_PROFILE_URI_BYTES) revert InvalidProfile();
        bool https = length > 8 && bytes8(b[:8]) == bytes8("https://");
        bool ipfs = length > 7 && bytes7(b[:7]) == bytes7("ipfs://");
        if (!https && !ipfs) revert InvalidProfile();
        for (uint256 i; i < length; ++i) {
            bytes1 c = b[i];
            if (c <= 0x20 || c == 0x7f || c == '"' || c == "'" || c == "<" || c == ">" || c == "\\" || c == "`") {
                revert InvalidProfile();
            }
        }
    }

    function _isPlainText(bytes calldata b) private pure returns (bool) {
        for (uint256 i; i < b.length; ++i) {
            if (b[i] < 0x20 || b[i] == 0x7f) return false;
        }
        return true;
    }
}
