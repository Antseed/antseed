// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { VerificationLib } from "./lib/VerificationLib.sol";

/// @notice An auditor roster the owner keeps. Verification modules read it directly through
///         `IAntseedAuditorRegistry`; a module moves to another roster with `setAuditorRegistry`.
///
///         The owner sets each auditor's role mask, which applies at once and in every epoch; any of
///         the 32 bits may be granted, and the `ROLE_*` constants name the bits current and planned audits use.
///         Removing any bit bumps `revocationNonce`, so audits drop reports that were waiting on the
///         auditor. An auditor with any role is listed (at most `MAX_AUDITORS`) and leaves the list when
///         its mask becomes 0.
///
///         Payouts: rewards go to the auditor itself unless routed elsewhere. Modules count reports and
///         credits by payout address, so another address must agree before it becomes one: the auditor's
///         controller (its latest configured payout, at first the auditor itself) calls
///         `proposeAuditorPayout` and the new payout calls `acceptAuditorPayout`. The controller may
///         always point the payout back to the auditor with `setAuditorPayout`; a hot key never
///         overrides a configured cold wallet. The owner sets any payout directly. For an auditor that
///         never held a role here, the owner's setting applies at once, so a fresh roster is complete
///         before its first role is granted: set the payouts first, then the roles. Every other change
///         applies from the next epoch on, also after a swap to a roster whose auditors are already
///         active.
contract AntseedAuditorRoster is IAntseedAuditorRegistry, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint32 public constant override ROLE_KBF = 1 << 0;
    uint32 public constant override ROLE_STATE_WITNESS = 1 << 1;
    uint32 public constant override ROLE_FRAUD_PROVER = 1 << 2;
    uint32 public constant override ROLE_TEE_ATTESTATION = 1 << 3;
    uint32 public constant override ROLE_BILLING = 1 << 4;
    uint256 public constant MAX_AUDITORS = 256;
    uint256 public constant MAX_PROFILE_NAME_BYTES = 64;
    uint256 public constant MAX_PROFILE_URI_BYTES = 256;

    IAntseedEpochSchedule public immutable emissionsGate;

    uint256 private _revocationNonce;
    mapping(address auditor => uint32 roleMask) public roles;
    /// @dev Per auditor and epoch it applies from: payout recipient (0 falls back to the auditor).
    mapping(address auditor => Checkpoints.Trace208 payouts) private _payouts;
    /// @notice The payout address proposed for `auditor` that has not accepted yet; 0 for none.
    mapping(address auditor => address pendingPayout) public pendingAuditorPayout;
    /// @dev Set with the first role and never cleared: no epoch can have read this auditor's payout before.
    mapping(address auditor => bool everHadRole) private _everHadRole;

    address[] private _auditorList;
    /// @dev Index in `_auditorList` plus one; zero while not listed.
    mapping(address auditor => uint256 indexPlusOne) private _listIndex;
    mapping(address auditor => AuditorProfile profile) private _profiles;

    error InvalidAddress();
    error InvalidProfile();
    error NotAuthorized();
    error TooManyAuditors();
    error InvalidValue();

    event AuditorPayoutSet(address indexed auditor, address indexed payout, uint256 fromEpoch);
    /// @param pendingPayout The address that may accept; 0 when a proposal was cancelled.
    event AuditorPayoutProposed(address indexed auditor, address indexed pendingPayout);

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
        if (roleMask != 0) _everHadRole[auditor] = true;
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

    /// @notice Routes `auditor`'s rewards to `newPayout` and drops any pending proposal. The owner may
    ///         set any address; the auditor's controller only `auditor` itself (any other address has to
    ///         accept, see `proposeAuditorPayout`). Applies from the next epoch on, so epoch reward caps
    ///         and grace-epoch credits never shift mid-epoch, except that the owner's setting for an
    ///         auditor that never held a role applies at once.
    function setAuditorPayout(address auditor, address newPayout) external {
        if (auditor == address(0) || newPayout == address(0)) revert InvalidAddress();
        bool immediate;
        if (msg.sender == owner()) {
            // A payout accepted or reset before the first role sits at a later epoch; only follow it.
            (, uint48 lastEpoch,) = _payouts[auditor].latestCheckpoint();
            immediate = !_everHadRole[auditor] && lastEpoch == 0;
        } else if (newPayout != auditor || !_isController(auditor, msg.sender)) {
            revert NotAuthorized();
        }
        _setPayout(auditor, newPayout, immediate);
    }

    /// @notice Proposes `newPayout` as `auditor`'s payout address; nothing changes until it calls
    ///         `acceptAuditorPayout`. 0 cancels the proposal. Callable by the auditor's latest configured
    ///         payout address (initially `auditor` itself, while holding a role) or the owner.
    function proposeAuditorPayout(address auditor, address newPayout) external {
        if (auditor == address(0)) revert InvalidAddress();
        if (msg.sender != owner() && !_isController(auditor, msg.sender)) revert NotAuthorized();
        pendingAuditorPayout[auditor] = newPayout;
        emit AuditorPayoutProposed(auditor, newPayout);
    }

    /// @notice The proposed payout address agrees to receive `auditor`'s rewards, from the next epoch on.
    function acceptAuditorPayout(address auditor) external {
        if (auditor == address(0)) revert InvalidAddress();
        address pending = pendingAuditorPayout[auditor];
        if (pending == address(0) || msg.sender != pending || !_hasController(auditor)) revert NotAuthorized();
        _setPayout(auditor, pending, false);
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

    function revocationNonce() external view override returns (uint256) {
        return _revocationNonce;
    }

    /// @notice The same in every epoch: roles are not checkpointed, so a removal applies to every epoch.
    function revocationNonceAt(uint256) external view override returns (uint256) {
        return _revocationNonce;
    }

    function payoutOf(address auditor) external view override returns (address) {
        return payoutOfAt(auditor, emissionsGate.currentEpoch());
    }

    function payoutOfAt(address auditor, uint256 epoch) public view override returns (address) {
        uint256 configured =
            epoch > type(uint48).max ? _payouts[auditor].latest() : _payouts[auditor].upperLookupRecent(uint48(epoch));
        return configured == 0 ? auditor : address(uint160(configured));
    }

    /// @notice `auditor`'s roles now, whatever `epoch` is.
    function rolesAt(address auditor, uint256) external view override returns (uint32) {
        return roles[auditor];
    }

    function hasRoleAt(address auditor, uint256, uint32 roleMask) external view override returns (bool) {
        return _holds(auditor, roleMask);
    }

    function canActAt(address auditor, uint256, uint32 requiredRole) external view override returns (bool) {
        return _holds(auditor, requiredRole);
    }

    function rosterAt(uint256, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(roleMask);
    }

    function actorsAt(uint256, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(roleMask);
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

    /// @dev An auditor with no role and no configured payout has no controller but the owner.
    function _hasController(address auditor) private view returns (bool) {
        return roles[auditor] != 0 || _payouts[auditor].latest() != 0;
    }

    /// @dev The latest configured payout address, initially the auditor itself.
    function _isController(address auditor, address account) private view returns (bool) {
        uint256 latest = _payouts[auditor].latest();
        return _hasController(auditor) && account == (latest == 0 ? auditor : address(uint160(latest)));
    }

    /// @dev `immediate`: from epoch 0, only while no epoch can have read the auditor's payout.
    function _setPayout(address auditor, address newPayout, bool immediate) private {
        delete pendingAuditorPayout[auditor];
        uint256 fromEpoch = immediate ? 0 : emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        _payouts[auditor].push(uint48(fromEpoch), uint208(uint160(newPayout)));
        emit AuditorPayoutSet(auditor, newPayout, fromEpoch);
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
