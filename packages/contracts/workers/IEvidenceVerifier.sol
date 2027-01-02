// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @notice One kind of hardware evidence. AntseedWorkers calls `check` while it registers a worker.
 *
 *         `binding` is the 32-byte value the registry requires this evidence to carry (see `bindingOf` there).
 *         It commits to the chain, the registry, the worker, the operator and the worker's registration
 *         number, so evidence made for one registration is useless for any other. An implementation that
 *         vouches for hardware reverts unless the evidence carries exactly this value. (One that only repeats
 *         the worker's own word needs no such check: the registry has the worker's signature.)
 */
interface IEvidenceVerifier {
    /// @return deviceClass An opaque label for the kind of machine, e.g. keccak256("cuda/linux-x86_64/…").
    /// @return measurement What identifies the software the evidence covers, or zero when it covers none.
    /// @return deviceId    The one machine the evidence is about: a hash of the most stable identity its
    ///                     format exposes (a device certificate, an attestation key). Zero when the evidence
    ///                     names no machine, which the registry accepts at level 1 only.
    /// @return level       How strong the proof is (see the LEVEL constants of AntseedWorkers).
    /// @return validUntil  When the evidence stops counting, in unix seconds.
    function check(address worker, address operator, bytes32 binding, bytes calldata evidence)
        external
        view
        returns (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil);
}

/// @dev The call a verifier makes on AntseedWorkers to take back its word for one machine.
interface IDeviceVoiding {
    function voidDevice(bytes32 deviceId) external;
}
