// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISP1VerifierWithHash} from "../interfaces/ISP1Verifier.sol";

/// @dev Probes a concrete SP1 verifier's `VERIFIER_HASH()` release identity without reverting on gateways
///      or contracts with unexpected return payloads.
library SP1VerifierRelease {
    function matches(address verifier_, bytes32 expectedHash) internal view returns (bool) {
        if (verifier_.code.length == 0 || expectedHash == bytes32(0)) return false;
        (bool ok, bytes memory data) = verifier_.staticcall(abi.encodeCall(ISP1VerifierWithHash.VERIFIER_HASH, ()));
        return ok && data.length == 32 && abi.decode(data, (bytes32)) == expectedHash;
    }
}
