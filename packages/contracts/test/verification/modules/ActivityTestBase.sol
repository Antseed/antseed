// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../../mocks/MockVerificationSellerPools.sol";

/// @notice Minimal usage-accounting stand-in exposing a mutable `sellerPools()` pointer.
contract MockVerificationUsageAccounting {
    address public sellerPools;

    constructor(address sellerPools_) {
        sellerPools = sellerPools_;
    }

    function setSellerPools(address sellerPools_) external {
        sellerPools = sellerPools_;
    }
}

/// @notice Shared wiring for verification tests: a mock gate on a fixed schedule, mock seller pools, the
///         real auditor registry, verification registry (which is also the points modifier) and rewards, and
///         helpers to move through epochs.
abstract contract ActivityTestBase is Test {
    uint256 internal constant GENESIS = 1_000_000;
    uint256 internal constant EPOCH_DURATION = 7 days;
    uint256 internal constant BPS = 10_000;

    MockVerificationEmissionsGate internal gate;
    MockVerificationSellerPools internal pools;
    MockVerificationUsageAccounting internal accounting;
    AntseedVerificationRegistry internal verificationRegistry;
    /// @dev The auditor registry every module asks.
    AntseedAuditorRegistry internal registry;
    AntseedVerificationRewards internal rewards;

    bytes32 internal constant MINTER_ID = keccak256("example-verification-minter");

    function _deployStack() internal {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(GENESIS, EPOCH_DURATION);
        pools = new MockVerificationSellerPools();
        accounting = new MockVerificationUsageAccounting(address(pools));
        registry = new AntseedAuditorRegistry(address(gate), address(this));
        verificationRegistry = new AntseedVerificationRegistry(address(gate), address(accounting), address(this));
        rewards = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
    }

    /// @notice Routes `auditor`'s rewards to `recipient` in every epoch, as an auditor registry that maps
    ///         several keys of one operator to one recipient would.
    function _payoutNow(address auditor, address recipient) internal {
        vm.mockCall(
            address(registry), abi.encodeWithSelector(registry.payoutOfAt.selector, auditor), abi.encode(recipient)
        );
    }

    /// @notice Bit `i` is set while slot `i` of `hub` holds an enabled module, the ones a settlement asks.
    /// @dev Slot 1: the pending owner, `policyActive`, then this mask.
    function _enabledSlotsMask(AntseedVerificationRegistry hub) internal view returns (uint16) {
        return uint16(uint256(vm.load(address(hub), bytes32(uint256(1)))) >> 168);
    }

    /// @notice Gives `auditor` `roleMask` on the auditor registry, at once.
    function _addAuditor(address auditor, uint32 roleMask) internal {
        registry.setAuditorRoles(auditor, roleMask);
    }

    /// @notice Starts the rewards in the earliest epoch the rewards contract takes.
    function _startRewards() internal {
        uint256 epoch = gate.currentEpoch();
        if (epoch < rewards.firstEpoch()) epoch = rewards.firstEpoch();
        rewards.setRewardsStartEpoch(uint64(epoch));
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
