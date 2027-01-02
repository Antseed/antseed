// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { MockVerificationEmissionsGate } from "./MockVerificationEmissionsGate.sol";

/// @notice Stands in for `AntseedUsageAccounting` as `registry.emissions()`: exposes the gate behind it.
contract UsageAccountingFront {
    address public immutable emissionsGate;

    constructor(address gate) {
        emissionsGate = gate;
    }

    function currentEpoch() external view returns (uint256) {
        return MockVerificationEmissionsGate(emissionsGate).currentEpoch();
    }
}

/// @notice The usage-accounting surface the verification points policy and V2 registry read:
///         its seller pools and active points policy.
contract VerificationPointsAccounting {
    address public immutable sellerPools;
    address public pointsPolicy;

    constructor(address pools) {
        sellerPools = pools;
    }

    function setPointsPolicy(address policy) external {
        pointsPolicy = policy;
    }
}
