// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IEvidenceVerifier} from "./IEvidenceVerifier.sol";

/**
 * @notice Level 1: the worker's own word. Any machine can use it, with no vendor and no service.
 *
 *         The evidence is the label the worker gives itself, an expiry, and the hash of its fuller
 *         off-chain statement. Nothing is checked here: the registry has already required the worker's
 *         signature over this evidence, this operator, the registry and the chain.
 */
contract SelfStatedEvidence is IEvidenceVerifier {
    uint8 public constant LEVEL = 1;

    function check(address, address, bytes32, bytes calldata evidence)
        external
        pure
        returns (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil)
    {
        (deviceClass, validUntil,) = abi.decode(evidence, (bytes32, uint48, bytes32));
        measurement = bytes32(0); // it covers no software
        deviceId = bytes32(0); // and names no machine
        level = LEVEL;
    }
}
