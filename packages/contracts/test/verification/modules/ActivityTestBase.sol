// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRoster } from "../../../verification/AntseedAuditorRoster.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../../mocks/MockVerificationSellerPools.sol";

/// @notice Shared wiring for verification tests: a mock gate on a fixed schedule, mock seller pools, the
///         real auditor roster, verification registry (which is also the points modifier) and rewards, and
///         helpers to move through epochs.
abstract contract ActivityTestBase is Test {
    uint256 internal constant GENESIS = 1_000_000;
    uint256 internal constant EPOCH_DURATION = 7 days;
    uint256 internal constant BPS = 10_000;

    MockVerificationEmissionsGate internal gate;
    MockVerificationSellerPools internal pools;
    AntseedVerificationRegistry internal verificationRegistry;
    /// @dev The auditor roster every module asks.
    AntseedAuditorRoster internal registry;
    AntseedVerificationRewards internal rewards;

    bytes32 internal constant MINTER_ID = keccak256("example-verification-minter");

    function _deployStack() internal {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(GENESIS, EPOCH_DURATION);
        pools = new MockVerificationSellerPools();
        registry = new AntseedAuditorRoster(address(gate), address(this));
        verificationRegistry = new AntseedVerificationRegistry(address(gate), address(pools), address(this));
        rewards = new AntseedVerificationRewards(address(gate), address(verificationRegistry), MINTER_ID, address(this));
        _enableGraceEpoch();
    }

    /// @notice The module suites run with a full grace epoch: audits and credits for epoch `e` land
    ///         until the end of `e + 1`, the registry finalizes `e` at `e + 2` and rewards hold it
    ///         back one more epoch. The defaults (no grace, no delay) are tested on their own.
    function _enableGraceEpoch() internal {
        verificationRegistry.setGraceSeconds(uint32(EPOCH_DURATION));
        rewards.setClaimDelayEpochs(1);
    }

    /// @notice Routes `auditor`'s rewards to `recipient` in every epoch, as a roster that maps
    ///         several keys of one operator to one recipient would.
    function _payoutNow(address auditor, address recipient) internal {
        vm.mockCall(
            address(registry), abi.encodeWithSelector(registry.payoutOfAt.selector, auditor), abi.encode(recipient)
        );
        vm.mockCall(address(registry), abi.encodeCall(registry.payoutOf, (auditor)), abi.encode(recipient));
    }

    /// @notice Gives `auditor` `roleMask` on the roster, at once.
    function _addAuditor(address auditor, uint32 roleMask) internal {
        registry.setAuditorRoles(auditor, roleMask);
    }

    /// @notice Starts `audit`'s rewards in the earliest epoch the rewards contract takes.
    function _startRewards(address audit) internal {
        uint256 epoch = gate.currentEpoch();
        if (epoch < rewards.firstEpoch()) epoch = rewards.firstEpoch();
        rewards.setRewardsStartEpoch(audit, uint64(epoch));
    }

    /// @notice Moves to `epoch`, `elapsedBps` of the way through it.
    function _enterEpoch(uint256 epoch, uint256 elapsedBps) internal {
        gate.setCurrentEpoch(epoch);
        vm.warp(GENESIS + epoch * EPOCH_DURATION + (EPOCH_DURATION * elapsedBps) / BPS);
    }

    /// @notice Open guardrails: the module may cut to zero, give up to 10,000 bps on each side and set
    ///         faults.
    function _openGuardrails() internal pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.maxSellerBonusBps = 10_000;
        g.maxBuyerBonusBps = 10_000;
        g.canRevokeBonuses = true;
    }

    /// @notice Registers `module` in `slotIdx` with open guardrails.
    function _registerModule(uint8 slotIdx, address module) internal {
        verificationRegistry.setModule(slotIdx, module, _openGuardrails());
    }
}
