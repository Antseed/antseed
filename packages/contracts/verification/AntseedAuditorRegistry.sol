// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { VerificationLib } from "./lib/VerificationLib.sol";

/// @notice The auditor roster of every verification method. See `IAntseedAuditorRegistry`.
///
///         The owner sets each auditor's role mask, which applies at once and in every epoch; any of
///         the 32 bits may be granted, and the `ROLE_*` constants name the bits the current audits use.
///         Removing any bit bumps `revocationNonce`, so audits drop reports that were waiting on the
///         auditor. An auditor with any role is listed (at most `MAX_AUDITORS`) and leaves the list when
///         its mask becomes 0. Rewards go to the auditor itself unless routed elsewhere with
///         `setAuditorPayout` (effective from the next epoch on, controlled by the latest configured
///         payout address or the owner so a hot key cannot hijack a cold wallet).
///
///         Backend: the owner may hand the roster of every epoch from the next one on to another
///         registry on the same epoch clock (`setBackend`; zero returns to the built-in roster), for
///         example one backed by auditor stake or enclave registration. Every epoch-scoped read follows
///         the backend of the epoch it asks about, so the running epoch and the grace reports about it
///         keep their roster, and modules and rewards never need rewiring. The revocation nonce of each
///         backend period is offset by the epoch it starts in, so it never moves backwards across a
///         switch and a report round of one period never comes back in a later one.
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

    uint256 private _revocationNonce;
    mapping(address auditor => uint32 roleMask) public roles;
    /// @dev Per auditor and epoch it applies from: payout recipient (0 falls back to the auditor).
    mapping(address auditor => Checkpoints.Trace208 payouts) private _payouts;
    /// @dev Per epoch the first applies from: `fromEpoch << 160 | backend` (backend 0 is built in).
    Checkpoints.Trace208 private _backends;

    address[] private _auditorList;
    /// @dev Index in `_auditorList` plus one; zero while not listed.
    mapping(address auditor => uint256 indexPlusOne) private _listIndex;
    mapping(address auditor => AuditorProfile profile) private _profiles;

    error InvalidAddress();
    error InvalidProfile();
    error NotAuthorized();
    error TooManyAuditors();
    error InvalidValue();
    error GateMismatch();

    event AuditorPayoutSet(address indexed auditor, address indexed payout, uint256 fromEpoch);
    event BackendSet(address indexed backend, uint256 fromEpoch);

    constructor(address emissionsGate_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WRITES
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Sets `auditor`'s roles, at once; 0 removes every role and unlists it.
    function setAuditorRoles(address auditor, uint32 roleMask) external onlyOwner {
        if (auditor == address(0)) revert InvalidAddress();
        uint32 prev = roles[auditor];
        if ((prev & roleMask) != prev) _revocationNonce += 1;
        roles[auditor] = roleMask;
        if (prev == 0 && roleMask != 0) {
            if (_auditorList.length >= MAX_AUDITORS) revert TooManyAuditors();
            _auditorList.push(auditor);
            _listIndex[auditor] = _auditorList.length;
        } else if (prev != 0 && roleMask == 0) {
            uint256 indexPlusOne = _listIndex[auditor];
            uint256 last = _auditorList.length - 1;
            if (indexPlusOne - 1 != last) {
                address moved = _auditorList[last];
                _auditorList[indexPlusOne - 1] = moved;
                _listIndex[moved] = indexPlusOne;
            }
            _auditorList.pop();
            delete _listIndex[auditor];
        }
        emit AuditorRolesSet(auditor, roleMask, _revocationNonce);
    }

    /// @notice Routes `auditor`'s rewards to `newPayout` from the next epoch on, so epoch reward caps
    ///         and grace-epoch credits never shift mid-epoch. Callable by the auditor's latest
    ///         configured payout address (initially `auditor` itself, while holding a role) or the
    ///         owner, so a hot key cannot overwrite a configured cold wallet.
    function setAuditorPayout(address auditor, address newPayout) external {
        if (auditor == address(0) || newPayout == address(0)) revert InvalidAddress();
        uint256 latest = _payouts[auditor].latest();
        address controller = latest == 0 ? auditor : address(uint160(latest));
        if (msg.sender != owner()) {
            if (msg.sender != controller || (roles[auditor] == 0 && latest == 0)) revert NotAuthorized();
        }
        uint256 fromEpoch = emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        _payouts[auditor].push(uint48(fromEpoch), uint208(uint160(newPayout)));
        emit AuditorPayoutSet(auditor, newPayout, fromEpoch);
    }

    /// @notice Hands the roster to `newBackend` from the next epoch on; zero returns to the built-in
    ///         roster. A backend shares this registry's epoch clock and is never this registry.
    function setBackend(address newBackend) external onlyOwner {
        if (newBackend == address(this)) revert InvalidAddress();
        if (newBackend != address(0)) {
            if (newBackend.code.length == 0) revert InvalidAddress();
            if (IAntseedEmissionsGateSource(newBackend).emissionsGate() != address(emissionsGate)) {
                revert GateMismatch();
            }
        }
        uint256 fromEpoch = emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        _backends.push(uint48(fromEpoch), uint208((fromEpoch << 160) | uint160(newBackend)));
        emit BackendSet(newBackend, fromEpoch);
    }

    /// @notice Sets the caller's public profile while it holds a role. The name is plain text of at
    ///         most 64 bytes; links are empty or `https://` / `ipfs://` of at most 256 bytes.
    function setAuditorProfile(string calldata name, string calldata iconUri, string calldata url) external {
        if (roles[msg.sender] == 0) revert NotAuthorized();
        if (bytes(name).length > MAX_PROFILE_NAME_BYTES || !_isPlainText(bytes(name))) revert InvalidProfile();
        VerificationLib.validateUri(iconUri, MAX_PROFILE_URI_BYTES);
        VerificationLib.validateUri(url, MAX_PROFILE_URI_BYTES);
        _profiles[msg.sender] = AuditorProfile(name, iconUri, url);
        emit AuditorProfileSet(msg.sender, name, iconUri, url);
    }

    /// @notice Moderation: removes `auditor`'s profile.
    function clearAuditorProfile(address auditor) external onlyOwner {
        delete _profiles[auditor];
        emit AuditorProfileSet(auditor, "", "", "");
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() external view override returns (uint256) {
        return emissionsGate.currentEpoch();
    }

    /// @notice The registry `epoch`'s roster comes from; zero for the built-in one.
    function backendAt(uint256 epoch) public view returns (address) {
        return address(uint160(_backendEntry(epoch)));
    }

    function revocationNonce() external view override returns (uint256) {
        return revocationNonceAt(emissionsGate.currentEpoch());
    }

    function revocationNonceAt(uint256 epoch) public view override returns (uint256) {
        uint256 entry = _backendEntry(epoch);
        address b = address(uint160(entry));
        uint256 nonce = b == address(0) ? _revocationNonce : IAntseedAuditorRegistry(b).revocationNonceAt(epoch);
        return ((entry >> 160) << 128) + nonce;
    }

    function payoutOf(address auditor) external view override returns (address) {
        return payoutOfAt(auditor, emissionsGate.currentEpoch());
    }

    function payoutOfAt(address auditor, uint256 epoch) public view override returns (address) {
        address b = backendAt(epoch);
        if (b != address(0)) return IAntseedAuditorRegistry(b).payoutOfAt(auditor, epoch);
        uint256 configured =
            epoch > type(uint48).max ? _payouts[auditor].latest() : _payouts[auditor].upperLookupRecent(uint48(epoch));
        return configured == 0 ? auditor : address(uint160(configured));
    }

    function rolesAt(address auditor, uint256 epoch) external view override returns (uint32) {
        address b = backendAt(epoch);
        return b == address(0) ? roles[auditor] : IAntseedAuditorRegistry(b).rolesAt(auditor, epoch);
    }

    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view override returns (bool) {
        address b = backendAt(epoch);
        return
            b == address(0) ? _holds(auditor, roleMask) : IAntseedAuditorRegistry(b).hasRoleAt(auditor, epoch, roleMask);
    }

    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view override returns (bool) {
        address b = backendAt(epoch);
        return b == address(0)
            ? _holds(auditor, requiredRole)
            : IAntseedAuditorRegistry(b).canActAt(auditor, epoch, requiredRole);
    }

    function rosterAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        address b = backendAt(epoch);
        return b == address(0) ? _roster(roleMask) : IAntseedAuditorRegistry(b).rosterAt(epoch, roleMask);
    }

    function actorsAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        address b = backendAt(epoch);
        return b == address(0) ? _roster(roleMask) : IAntseedAuditorRegistry(b).actorsAt(epoch, roleMask);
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
        address b = backendAt(emissionsGate.currentEpoch());
        return b == address(0) ? _profiles[auditor] : IAntseedAuditorRegistry(b).auditorProfile(auditor);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _backendEntry(uint256 epoch) private view returns (uint256) {
        if (epoch > type(uint48).max) return _backends.latest();
        return _backends.upperLookupRecent(uint48(epoch));
    }

    function _holds(address auditor, uint32 roleMask) private view returns (bool) {
        return roleMask != 0 && (roles[auditor] & roleMask) == roleMask;
    }

    function _roster(uint32 roleMask) private view returns (address[] memory roster) {
        uint256 listed = _auditorList.length;
        roster = new address[](listed);
        uint256 count;
        for (uint256 i; i < listed; ++i) {
            address auditor = _auditorList[i];
            if (_holds(auditor, roleMask)) roster[count++] = auditor;
        }
        assembly ("memory-safe") {
            mstore(roster, count)
        }
    }

    /// @dev Spaces and the characters a link may hold (`VerificationLib.isSafeChar`): printable
    ///      ASCII only, so a name never carries markup or hidden characters.
    function _isPlainText(bytes calldata b) private pure returns (bool) {
        for (uint256 i; i < b.length; ++i) {
            if (b[i] != 0x20 && !VerificationLib.isSafeChar(b[i])) return false;
        }
        return true;
    }
}
