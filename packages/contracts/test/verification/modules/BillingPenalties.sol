// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedBillingAudits, BillingCodes } from "../../../verification/modules/AntseedBillingAudits.sol";

/// @notice Gives the checks that start observe-only a penalty, for the tests of faults and cuts.
library BillingPenalties {
    /// @dev Input overbilling 10%, output overbilling 50% and impossible cache 50%. Tokenizer mismatch has its 50% by default.
    function enable(AntseedBillingAudits billing) internal {
        uint8[] memory bits = new uint8[](3);
        AntseedBillingAudits.CheckConfig[] memory configs = new AntseedBillingAudits.CheckConfig[](3);
        bits[0] = BillingCodes.CHECK_INPUT_OVERBILL;
        bits[1] = BillingCodes.CHECK_OUTPUT_OVERBILL;
        bits[2] = BillingCodes.CHECK_IMPOSSIBLE_CACHE;
        configs[0] = AntseedBillingAudits.CheckConfig({ enabled: true, penaltyBps: 1_000, requiredReports: 2 });
        configs[1] = AntseedBillingAudits.CheckConfig({ enabled: true, penaltyBps: 5_000, requiredReports: 2 });
        configs[2] = AntseedBillingAudits.CheckConfig({ enabled: true, penaltyBps: 5_000, requiredReports: 2 });
        for (uint256 i; i < bits.length; ++i) {
            billing.setCheck(bits[i], configs[i]);
        }
    }
}
