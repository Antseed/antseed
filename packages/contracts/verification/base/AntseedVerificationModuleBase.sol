// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRegistry } from "../../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";

/// @notice What every verification module shares: its owner, and the auditor and verification registries it
///         reads, all on one epoch clock.
abstract contract AntseedVerificationModuleBase is IVerificationModule, Ownable2Step {
    uint256 internal constant BPS = 10_000;

    /// @notice The auditor registry this module asks.
    IAntseedAuditorRegistry public auditorRegistry;
    /// @notice The epoch clock the auditor registry, the verification registry and every contract this
    ///         module reads share.
    address public immutable emissionsGate;
    IAntseedVerificationRegistry public verificationRegistry;
    /// @dev Carries report rounds across auditor registry swaps (`_auditorRoundNonce`).
    uint256 private _auditorRegistryRoundOffset;

    event AuditorRegistrySet(address indexed auditorRegistry);
    event VerificationRegistrySet(address indexed verificationRegistry);

    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();

    constructor(address auditorRegistry_, address verificationRegistry_, address initialOwner) Ownable(initialOwner) {
        if (verificationRegistry_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedVerificationRegistry(verificationRegistry_).emissionsGate();
        _checkVerificationRegistry(verificationRegistry_);
        _checkAuditorRegistry(auditorRegistry_);
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        verificationRegistry = IAntseedVerificationRegistry(verificationRegistry_);
    }

    /// @notice Moves this module to another auditor registry on the same epoch clock. Reports waiting on
    ///         the old auditor registry stop counting, whatever the new auditor registry's `revocationNonce` is.
    function setAuditorRegistry(address newRegistry) external onlyOwner {
        _checkAuditorRegistry(newRegistry);
        _auditorRegistryRoundOffset += auditorRegistry.revocationNonce() + 1;
        auditorRegistry = IAntseedAuditorRegistry(newRegistry);
        emit AuditorRegistrySet(newRegistry);
    }

    /// @notice Moves this module to another verification registry on the same epoch clock.
    function setVerificationRegistry(address newRegistry) external onlyOwner {
        _checkVerificationRegistry(newRegistry);
        verificationRegistry = IAntseedVerificationRegistry(newRegistry);
        emit VerificationRegistrySet(newRegistry);
    }

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    /// @dev The auditor part of every report round: moves when an auditor loses a role or the auditor registry is
    ///      swapped, and only ever grows, so a round is never reused.
    function _auditorRoundNonce() internal view returns (uint256) {
        return _auditorRegistryRoundOffset + auditorRegistry.revocationNonce();
    }

    /// @dev Reverts unless `candidate` answers what this module asks an auditor registry. Every V2 contract
    ///      answers `emissionsGate()`, and a stored contract without `revocationNonce()` would also block
    ///      the swap away from it.
    function _checkAuditorRegistry(address candidate) internal view {
        if (candidate.code.length == 0) revert InvalidAddress();
        _checkGate(candidate);
        IAntseedAuditorRegistry registry = IAntseedAuditorRegistry(candidate);
        registry.revocationNonce();
        if (registry.ROLE_KBF() == 0) revert InvalidAddress();
        registry.payoutOfAt(address(0), 0);
    }

    /// @dev Reverts unless `candidate` is a verification registry (it answers `policyActive`) on this
    ///      epoch clock.
    function _checkVerificationRegistry(address candidate) internal view {
        if (candidate.code.length == 0) revert InvalidAddress();
        _checkGate(candidate);
        IAntseedVerificationRegistry(candidate).policyActive();
    }

    /// @dev Reverts unless `source` runs on this module's epoch clock.
    function _checkGate(address source) internal view {
        if (IAntseedEmissionsGateSource(source).emissionsGate() != emissionsGate) revert GateMismatch();
    }
}
