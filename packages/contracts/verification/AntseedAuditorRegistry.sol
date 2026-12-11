// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { VerificationLib } from "./VerificationLib.sol";

/// @notice The auditor roster of every verification method. See `IAntseedAuditorRegistry`.
///
///         Roles and payout recipients are checkpointed per auditor by the epoch they apply from. A change made with
///         `setAuditorRoles` or `setPayoutRecipient` applies from the next epoch, so an epoch's roster and an auditor's
///         recipient never move while it runs; `setAuditorRolesImmediate` applies from the current epoch and only adds
///         roles (the first roster, or a role needed before the epoch's work starts). A recipient other than the
///         auditor itself must accept, so a shared recipient proves both keys belong to one operator: audits treat the
///         keys of one recipient as one reporter. `setSuspended` is the emergency brake: it stops an auditor at once
///         without touching the role history, and bumps `revocationNonce` so audits can drop reports that were waiting
///         on it. Every one of the 32 role bits may be granted; the `ROLE_*` constants name the bits the current audits
///         use.
contract AntseedAuditorRegistry is IAntseedAuditorRegistry, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint32 public constant override ROLE_KBF = 1 << 0;
    uint32 public constant override ROLE_ACTIVITY_QUORUM = 1 << 1;
    uint32 public constant override ROLE_STATE_WITNESS = 1 << 2;
    uint32 public constant override ROLE_FRAUD_PROVER = 1 << 3;
    uint32 public constant override ROLE_TEE_ATTESTATION = 1 << 4;
    uint32 public constant override ROLE_BILLING = 1 << 5;
    uint256 public constant MAX_AUDITORS = 256;
    uint256 public constant MAX_PROFILE_NAME_BYTES = 64;
    uint256 public constant MAX_PROFILE_URI_BYTES = 256;

    IAntseedEpochSchedule public immutable emissionsGate;

    uint256 public override revocationNonce;
    mapping(address auditor => bool isSuspended) public override suspended;

    address[] private _auditorList;
    /// @dev Index in `_auditorList` plus one; zero while not listed.
    mapping(address auditor => uint256 indexPlusOne) private _listIndex;
    mapping(address auditor => Checkpoints.Trace208 roles) private _roles;
    mapping(address auditor => Checkpoints.Trace208 recipients) private _payouts;
    mapping(address auditor => AuditorProfile profile) private _profiles;
    /// @notice A recipient proposed for `auditor` that has not accepted yet.
    mapping(address auditor => address recipient) public pendingPayoutRecipient;

    event PayoutRecipientProposed(address indexed auditor, address indexed recipient);

    error InvalidAddress();
    error InvalidValue();
    error InvalidProfile();
    error NotAuthorized();
    error TooManyAuditors();
    error PendingRoleChange();
    error RolesStillLive();

    constructor(address emissionsGate_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Sets `auditor`'s roles from the next epoch on; 0 removes every role.
    function setAuditorRoles(address auditor, uint32 roleMask) external onlyOwner {
        _setRoles(auditor, roleMask, currentEpoch() + 1);
    }

    /// @notice Adds roles to `auditor` from the current epoch on, for the first roster or before an
    ///         epoch's work starts. It never removes one: the running epoch's roster only grows, and a
    ///         removal mid-epoch belongs to `setSuspended`.
    function setAuditorRolesImmediate(address auditor, uint32 roleMask) external onlyOwner {
        uint256 epoch = currentEpoch();
        uint32 current = rolesAt(auditor, epoch);
        if (roleMask & current != current) revert InvalidValue();
        _setRoles(auditor, roleMask, epoch);
    }

    /// @notice Stops (or restarts) an auditor at once. Suspending bumps `revocationNonce`.
    function setSuspended(address auditor, bool suspended_) external onlyOwner {
        if (auditor == address(0)) revert InvalidAddress();
        if (suspended_ && !suspended[auditor]) revocationNonce += 1;
        suspended[auditor] = suspended_;
        emit AuditorSuspended(auditor, suspended_, revocationNonce);
    }

    function clearAuditorProfile(address auditor) external onlyOwner {
        delete _profiles[auditor];
        emit AuditorProfileSet(auditor, "", "", "");
    }

    /// @notice Frees the list slot of a retired key: one with no role now, none scheduled and none
    ///         in the grace epoch before. Its role and recipient history stay, so a re-listed key is
    ///         never a new key.
    function removeAuditor(address auditor) external onlyOwner {
        uint256 indexPlusOne = _listIndex[auditor];
        if (indexPlusOne == 0) revert InvalidAddress();
        uint256 epoch = currentEpoch();
        if (
            _roles[auditor].latest() != 0 || rolesAt(auditor, epoch) != 0
                || (epoch != 0 && rolesAt(auditor, epoch - 1) != 0)
        ) revert RolesStillLive();
        uint256 last = _auditorList.length - 1;
        if (indexPlusOne - 1 != last) {
            address moved = _auditorList[last];
            _auditorList[indexPlusOne - 1] = moved;
            _listIndex[moved] = indexPlusOne;
        }
        _auditorList.pop();
        delete _listIndex[auditor];
        delete pendingPayoutRecipient[auditor];
        emit AuditorRemoved(auditor);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITORS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Moves where `auditor`'s rewards go, from the next epoch on. Only the current
    ///         recipient (the auditor itself while none is set) or the owner may move it, so a signing
    ///         key never redirects an operator's rewards. Zero or the auditor itself resets it at
    ///         once; any other address is only proposed and applies once it calls
    ///         `acceptPayoutRecipient`, so no key can report as another auditor's recipient.
    function setPayoutRecipient(address auditor, address recipient) external {
        if (auditor == address(0)) revert InvalidAddress();
        if (msg.sender != owner() && msg.sender != payoutOf(auditor)) revert NotAuthorized();
        if (recipient == address(0) || recipient == auditor) {
            delete pendingPayoutRecipient[auditor];
            _checkpointPayout(auditor, address(0));
        } else {
            pendingPayoutRecipient[auditor] = recipient;
            emit PayoutRecipientProposed(auditor, recipient);
        }
    }

    /// @notice Accepts being `auditor`'s payout recipient, from the next epoch on.
    function acceptPayoutRecipient(address auditor) external {
        if (msg.sender != pendingPayoutRecipient[auditor] || msg.sender == address(0)) revert NotAuthorized();
        delete pendingPayoutRecipient[auditor];
        _checkpointPayout(auditor, msg.sender);
    }

    /// @notice Sets the public profile of `auditor`, by the auditor or its payout recipient, while it
    ///         is not suspended and holds a role now or from the next epoch. The name is plain text of
    ///         at most 64 bytes; links are empty or `https://` / `ipfs://` of at most 256 bytes.
    function setAuditorProfile(address auditor, string calldata name, string calldata iconUri, string calldata url)
        external
    {
        if (msg.sender != auditor && msg.sender != payoutOf(auditor)) revert NotAuthorized();
        uint256 epoch = currentEpoch();
        if (suspended[auditor] || (rolesAt(auditor, epoch) == 0 && rolesAt(auditor, epoch + 1) == 0)) {
            revert NotAuthorized();
        }
        if (bytes(name).length > MAX_PROFILE_NAME_BYTES || !_isPlainText(bytes(name))) revert InvalidProfile();
        VerificationLib.validateUri(iconUri, MAX_PROFILE_URI_BYTES);
        VerificationLib.validateUri(url, MAX_PROFILE_URI_BYTES);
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
        return payoutOfAt(auditor, currentEpoch());
    }

    function payoutOfAt(address auditor, uint256 epoch) public view override returns (address) {
        address recipient;
        if (epoch <= type(uint48).max) {
            recipient = address(uint160(_payouts[auditor].upperLookupRecent(uint48(epoch))));
        }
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
        return hasRoleAt(auditor, epoch, requiredRole) && !suspended[auditor];
    }

    function rosterAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(epoch, roleMask, false);
    }

    function actorsAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(epoch, roleMask, true);
    }

    function auditorCount() external view returns (uint256) {
        return _auditorList.length;
    }

    function auditorAt(uint256 index) external view returns (address) {
        return _auditorList[index];
    }

    function isListed(address auditor) external view returns (bool) {
        return _listIndex[auditor] != 0;
    }

    function auditorProfile(address auditor) external view override returns (AuditorProfile memory) {
        return _profiles[auditor];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _roster(uint256 epoch, uint32 roleMask, bool actingOnly) private view returns (address[] memory roster) {
        uint256 listed = _auditorList.length;
        roster = new address[](listed);
        uint256 count;
        for (uint256 i; i < listed; ++i) {
            address auditor = _auditorList[i];
            bool include = actingOnly ? canActAt(auditor, epoch, roleMask) : hasRoleAt(auditor, epoch, roleMask);
            if (include) roster[count++] = auditor;
        }
        assembly ("memory-safe") {
            mstore(roster, count)
        }
    }

    function _setRoles(address auditor, uint32 roleMask, uint256 fromEpoch) private {
        if (auditor == address(0)) revert InvalidAddress();
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        Checkpoints.Trace208 storage roles = _roles[auditor];
        (bool exists, uint48 lastKey,) = roles.latestCheckpoint();
        // A change already scheduled for a later epoch would be reordered: set that one instead.
        if (exists && lastKey > fromEpoch) revert PendingRoleChange();
        if (_listIndex[auditor] == 0) {
            if (roleMask == 0) revert InvalidValue();
            if (_auditorList.length >= MAX_AUDITORS) revert TooManyAuditors();
            _auditorList.push(auditor);
            _listIndex[auditor] = _auditorList.length;
        }
        roles.push(uint48(fromEpoch), roleMask);
        emit AuditorRolesSet(auditor, roleMask, fromEpoch);
    }

    /// @dev Spaces and the characters a link may hold (`VerificationLib.isSafeChar`): printable
    ///      ASCII only, so a name never carries markup or hidden characters.
    function _checkpointPayout(address auditor, address recipient) private {
        uint256 fromEpoch = currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        _payouts[auditor].push(uint48(fromEpoch), uint208(uint160(recipient)));
        emit PayoutRecipientSet(auditor, recipient == address(0) ? auditor : recipient, fromEpoch);
    }

    function _isPlainText(bytes calldata b) private pure returns (bool) {
        for (uint256 i; i < b.length; ++i) {
            if (b[i] != 0x20 && !VerificationLib.isSafeChar(b[i])) return false;
        }
        return true;
    }
}
