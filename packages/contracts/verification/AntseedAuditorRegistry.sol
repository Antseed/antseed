// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";

/// @notice The auditor registry every verification module asks: a facade that holds no auditors. It
///         forwards each epoch-scoped read to the roster in charge of that epoch, so modules and rewards
///         keep this one address while the roster behind it changes. See `IAntseedAuditorRegistry`.
///
///         Rosters: the first is set at construction for every epoch (`AntseedAuditorRoster`, which the
///         owner keeps by hand). The owner may hand every epoch from the next one on to another roster
///         on the same epoch clock (`setBackend`), for example one backed by enclave attestation, and
///         back again. Every epoch-scoped read follows the roster of the epoch it asks about, so the
///         running epoch and the grace reports about it keep their roster. Roles, payouts and profiles
///         are written on the roster itself, never here.
///
///         Revocation nonce: each roster's nonce is offset by the epoch its period starts in, so it
///         never moves backwards across a switch and a report round of one period never comes back in a
///         later one.
contract AntseedAuditorRegistry is IAntseedAuditorRegistry, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint32 public constant override ROLE_KBF = 1 << 0;
    uint32 public constant override ROLE_STATE_WITNESS = 1 << 1;
    uint32 public constant override ROLE_FRAUD_PROVER = 1 << 2;
    uint32 public constant override ROLE_TEE_ATTESTATION = 1 << 3;
    uint32 public constant override ROLE_BILLING = 1 << 4;

    IAntseedEpochSchedule public immutable emissionsGate;

    /// @dev Per epoch the first applies from: `fromEpoch << 160 | roster`. Never empty: the first entry
    ///      (epoch 0) is the constructor's roster.
    Checkpoints.Trace208 private _backends;

    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();

    event BackendSet(address indexed backend, uint256 fromEpoch);

    constructor(address emissionsGate_, address initialBackend, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
        _checkBackend(initialBackend);
        _backends.push(0, uint208(uint160(initialBackend)));
        emit BackendSet(initialBackend, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Hands every epoch from the next one on to `newBackend`, a roster on this registry's epoch
    ///         clock. A second call in one epoch replaces the first.
    function setBackend(address newBackend) external onlyOwner {
        _checkBackend(newBackend);
        uint256 fromEpoch = emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        _backends.push(uint48(fromEpoch), uint208((fromEpoch << 160) | uint160(newBackend)));
        emit BackendSet(newBackend, fromEpoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() external view override returns (uint256) {
        return emissionsGate.currentEpoch();
    }

    /// @notice The roster in charge of `epoch`.
    function backendAt(uint256 epoch) public view returns (address) {
        return address(uint160(_backendEntry(epoch)));
    }

    function revocationNonce() external view override returns (uint256) {
        return revocationNonceAt(emissionsGate.currentEpoch());
    }

    function revocationNonceAt(uint256 epoch) public view override returns (uint256) {
        uint256 entry = _backendEntry(epoch);
        uint256 nonce = IAntseedAuditorRegistry(address(uint160(entry))).revocationNonceAt(epoch);
        return ((entry >> 160) << 128) + nonce;
    }

    function payoutOf(address auditor) external view override returns (address) {
        return payoutOfAt(auditor, emissionsGate.currentEpoch());
    }

    function payoutOfAt(address auditor, uint256 epoch) public view override returns (address) {
        return _backend(epoch).payoutOfAt(auditor, epoch);
    }

    function rolesAt(address auditor, uint256 epoch) external view override returns (uint32) {
        return _backend(epoch).rolesAt(auditor, epoch);
    }

    function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) external view override returns (bool) {
        return _backend(epoch).hasRoleAt(auditor, epoch, roleMask);
    }

    function canActAt(address auditor, uint256 epoch, uint32 requiredRole) external view override returns (bool) {
        return _backend(epoch).canActAt(auditor, epoch, requiredRole);
    }

    function rosterAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _backend(epoch).rosterAt(epoch, roleMask);
    }

    function actorsAt(uint256 epoch, uint32 roleMask) external view override returns (address[] memory) {
        return _backend(epoch).actorsAt(epoch, roleMask);
    }

    /// @notice `auditor`'s profile on the roster in charge of the current epoch.
    function auditorProfile(address auditor) external view override returns (AuditorProfile memory) {
        return _backend(emissionsGate.currentEpoch()).auditorProfile(auditor);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev A roster has code, shares this registry's epoch clock and is never this registry.
    function _checkBackend(address backend) private view {
        if (backend == address(this) || backend.code.length == 0) revert InvalidAddress();
        if (IAntseedEmissionsGateSource(backend).emissionsGate() != address(emissionsGate)) revert GateMismatch();
    }

    function _backend(uint256 epoch) private view returns (IAntseedAuditorRegistry) {
        return IAntseedAuditorRegistry(backendAt(epoch));
    }

    function _backendEntry(uint256 epoch) private view returns (uint256) {
        if (epoch > type(uint48).max) return _backends.latest();
        return _backends.upperLookupRecent(uint48(epoch));
    }
}
