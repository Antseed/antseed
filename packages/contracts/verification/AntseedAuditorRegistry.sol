// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { VerificationLib } from "./lib/VerificationLib.sol";

/// @notice The auditor roster of every verification method. See `IAntseedAuditorRegistry`.
///
///         The owner sets each auditor's role mask, which applies at once and in every epoch; any of
///         the 32 bits may be granted, and the `ROLE_*` constants name the bits the current audits use.
///         Removing any bit bumps `revocationNonce`, so audits drop reports that were waiting on the
///         auditor. An auditor with any role is listed (at most `MAX_AUDITORS`) and leaves the list when
///         its mask becomes 0. Rewards go to the auditor itself: `payoutOfAt` is the seam a later
///         registry uses to route several keys of one operator to one recipient.
contract AntseedAuditorRegistry is IAntseedAuditorRegistry, Ownable2Step {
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
    mapping(address auditor => uint32 roleMask) public roles;

    address[] private _auditorList;
    /// @dev Index in `_auditorList` plus one; zero while not listed.
    mapping(address auditor => uint256 indexPlusOne) private _listIndex;
    mapping(address auditor => AuditorProfile profile) private _profiles;

    error InvalidAddress();
    error InvalidProfile();
    error NotAuthorized();
    error TooManyAuditors();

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
        if ((prev & roleMask) != prev) revocationNonce += 1;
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
        emit AuditorRolesSet(auditor, roleMask, revocationNonce);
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

    function payoutOf(address auditor) external pure override returns (address) {
        return auditor;
    }

    function payoutOfAt(address auditor, uint256) external pure override returns (address) {
        return auditor;
    }

    function rolesAt(address auditor, uint256) external view override returns (uint32) {
        return roles[auditor];
    }

    function hasRoleAt(address auditor, uint256, uint32 roleMask) public view override returns (bool) {
        return roleMask != 0 && (roles[auditor] & roleMask) == roleMask;
    }

    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view override returns (bool) {
        return hasRoleAt(auditor, epoch, requiredRole);
    }

    function rosterAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(epoch, roleMask);
    }

    function actorsAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _roster(epoch, roleMask);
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

    function _roster(uint256 epoch, uint32 roleMask) private view returns (address[] memory roster) {
        uint256 listed = _auditorList.length;
        roster = new address[](listed);
        uint256 count;
        for (uint256 i; i < listed; ++i) {
            address auditor = _auditorList[i];
            if (hasRoleAt(auditor, epoch, roleMask)) roster[count++] = auditor;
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
