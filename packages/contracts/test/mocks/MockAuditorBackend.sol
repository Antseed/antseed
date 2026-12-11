// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";

/// @notice A stand-in for a later auditor registry behind `AntseedAuditorRegistry.setBackend`: its
///         own roles, payout recipients (several keys may share one) and revocation nonce.
contract MockAuditorBackend {
    address public emissionsGate;
    uint256 public nonce;
    mapping(address auditor => uint32 roleMask) public roleOf;
    mapping(address auditor => address recipient) public payout;
    mapping(address auditor => IAntseedAuditorRegistry.AuditorProfile profile) private _profiles;
    address[] private _listed;

    constructor(address emissionsGate_) {
        emissionsGate = emissionsGate_;
    }

    function setRoles(address auditor, uint32 roleMask) external {
        if (roleOf[auditor] == 0 && roleMask != 0) _listed.push(auditor);
        roleOf[auditor] = roleMask;
    }

    function setPayout(address auditor, address recipient) external {
        payout[auditor] = recipient;
    }

    function setNonce(uint256 nonce_) external {
        nonce = nonce_;
    }

    function setProfile(address auditor, string calldata name) external {
        _profiles[auditor] = IAntseedAuditorRegistry.AuditorProfile(name, "", "");
    }

    function revocationNonceAt(uint256) external view returns (uint256) {
        return nonce;
    }

    function payoutOfAt(address auditor, uint256) external view returns (address) {
        address recipient = payout[auditor];
        return recipient == address(0) ? auditor : recipient;
    }

    function rolesAt(address auditor, uint256) external view returns (uint32) {
        return roleOf[auditor];
    }

    function hasRoleAt(address auditor, uint256, uint32 roleMask) public view returns (bool) {
        return roleMask != 0 && (roleOf[auditor] & roleMask) == roleMask;
    }

    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view returns (bool) {
        return hasRoleAt(auditor, epoch, requiredRole);
    }

    function rosterAt(uint256 epoch, uint32 roleMask) public view returns (address[] memory roster) {
        roster = new address[](_listed.length);
        uint256 count;
        for (uint256 i; i < _listed.length; ++i) {
            if (hasRoleAt(_listed[i], epoch, roleMask)) roster[count++] = _listed[i];
        }
        assembly ("memory-safe") {
            mstore(roster, count)
        }
    }

    function actorsAt(uint256 epoch, uint32 roleMask) external view returns (address[] memory) {
        return rosterAt(epoch, roleMask);
    }

    function auditorProfile(address auditor) external view returns (IAntseedAuditorRegistry.AuditorProfile memory) {
        return _profiles[auditor];
    }
}
