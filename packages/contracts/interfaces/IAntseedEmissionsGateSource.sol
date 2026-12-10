// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A contract that reads epochs (and pays) through an emissions gate. Verification contracts
///         check at construction that the ones they call share one gate.
interface IAntseedEmissionsGateSource {
    function emissionsGate() external view returns (address);
}
