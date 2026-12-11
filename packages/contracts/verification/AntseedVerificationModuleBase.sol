// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice What every verification module shares: its owner, the auditor registry and policy on one
///         epoch clock, and the defaults of a module that never cuts claims or standing.
abstract contract AntseedVerificationModuleBase is IVerificationModule, Ownable2Step {
    uint256 internal constant BPS = 10_000;

    IAntseedAuditorRegistry public immutable auditorRegistry;
    /// @notice The epoch clock the registry, the policy and every contract this module reads share.
    address public immutable emissionsGate;
    IAntseedVerificationPolicy public policy;

    event PolicySet(address indexed policy);

    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();

    constructor(address auditorRegistry_, address policy_, address initialOwner) Ownable(initialOwner) {
        if (auditorRegistry_.code.length == 0 || policy_.code.length == 0) revert InvalidAddress();
        address gate = IAntseedVerificationPolicy(policy_).emissionsGate();
        emissionsGate = gate;
        _checkGate(auditorRegistry_);
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        policy = IAntseedVerificationPolicy(policy_);
    }

    /// @notice Moves this module to another policy on the same epoch clock. Agents marked active in
    ///         the old policy need `syncActive` in the new one.
    function setPolicy(address newPolicy) external onlyOwner {
        if (newPolicy.code.length == 0) revert InvalidAddress();
        if (IAntseedVerificationPolicy(newPolicy).emissionsGate() != emissionsGate) revert GateMismatch();
        policy = IAntseedVerificationPolicy(newPolicy);
        emit PolicySet(newPolicy);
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
