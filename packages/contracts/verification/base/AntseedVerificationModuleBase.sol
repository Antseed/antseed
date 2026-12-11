// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRegistry } from "../../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";

/// @notice What every verification module shares: its owner, the auditor registry and verification registry on one
///         epoch clock, and the defaults of a module that never cuts claims or standing.
abstract contract AntseedVerificationModuleBase is IVerificationModule, Ownable2Step {
    uint256 internal constant BPS = 10_000;

    IAntseedAuditorRegistry public immutable auditorRegistry;
    /// @notice The epoch clock the auditor registry, the verification registry and every contract this
    ///         module reads share.
    address public immutable emissionsGate;
    IAntseedVerificationRegistry public verificationRegistry;

    event VerificationRegistrySet(address indexed verificationRegistry);

    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();

    constructor(address auditorRegistry_, address verificationRegistry_, address initialOwner) Ownable(initialOwner) {
        if (auditorRegistry_.code.length == 0 || verificationRegistry_.code.length == 0) revert InvalidAddress();
        address gate = IAntseedVerificationRegistry(verificationRegistry_).emissionsGate();
        emissionsGate = gate;
        _checkGate(auditorRegistry_);
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        verificationRegistry = IAntseedVerificationRegistry(verificationRegistry_);
    }

    /// @notice Moves this module to another verification registry on the same epoch clock. Agents marked active in
    ///         the old registry need `syncActive` in the new one.
    function setVerificationRegistry(address newRegistry) external onlyOwner {
        if (newRegistry.code.length == 0) revert InvalidAddress();
        if (IAntseedVerificationRegistry(newRegistry).emissionsGate() != emissionsGate) revert GateMismatch();
        verificationRegistry = IAntseedVerificationRegistry(newRegistry);
        emit VerificationRegistrySet(newRegistry);
    }

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    /// @inheritdoc IVerificationModule
    /// @dev Default: never cuts a claim.
    function epochEffect(uint256, uint256) external view virtual override returns (Effect memory) {
        return VerificationEffects.neutral();
    }

    /// @inheritdoc IVerificationModule
    /// @dev Default: never costs standing.
    function disqualifiesStandingAt(uint256, uint256) external view virtual override returns (bool) {
        return false;
    }

    /// @dev Reverts unless `source` runs on this module's epoch clock.
    function _checkGate(address source) internal view {
        if (IAntseedEmissionsGateSource(source).emissionsGate() != emissionsGate) revert GateMismatch();
    }
}
