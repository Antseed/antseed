// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Swappable eligibility policy deciding which addresses may refer new buyers.
interface IReferrerGate {
    function isEligibleReferrer(address referrer) external view returns (bool);
}
