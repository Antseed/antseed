// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedIntegrityAudits, IntegrityCodes } from "../../../verification/modules/AntseedIntegrityAudits.sol";

/// @notice Gives the checks that start observe-only a penalty, for the tests of faults and cuts.
library IntegrityPenalties {
    /// @dev Input overbilling 10%, output overbilling 50% and impossible cache 50%. Tokenizer mismatch has its 50% by default.
    function enable(AntseedIntegrityAudits integrity) internal {
        uint8[] memory bits = new uint8[](3);
        AntseedIntegrityAudits.CheckConfig[] memory configs = new AntseedIntegrityAudits.CheckConfig[](3);
        bits[0] = IntegrityCodes.CHECK_INPUT_OVERBILL;
        bits[1] = IntegrityCodes.CHECK_OUTPUT_OVERBILL;
        bits[2] = IntegrityCodes.CHECK_IMPOSSIBLE_CACHE;
        configs[0] = AntseedIntegrityAudits.CheckConfig({ enabled: true, penaltyBps: 1_000, requiredReports: 2 });
        configs[1] = AntseedIntegrityAudits.CheckConfig({ enabled: true, penaltyBps: 5_000, requiredReports: 2 });
        configs[2] = AntseedIntegrityAudits.CheckConfig({ enabled: true, penaltyBps: 5_000, requiredReports: 2 });
        for (uint256 i; i < bits.length; ++i) {
            integrity.setCheck(bits[i], configs[i]);
        }
    }
}
