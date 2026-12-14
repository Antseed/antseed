// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { AntseedVerificationPointsPolicyV2 } from "../../../policies/AntseedVerificationPointsPolicyV2.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedAuditorRoster } from "../../../verification/AntseedAuditorRoster.sol";
import { AntseedEpochBoundaries } from "../../../verification/AntseedEpochBoundaries.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import {
    MockActivityAccounting,
    MockActivityBlockhashStore,
    MockActivitySellerPools
} from "../../mocks/MockActivity.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";

/// @notice RLP encoding of minimal block headers for epoch-boundary tests.
library TestHeaders {
    function encodeBytes(bytes memory value) internal pure returns (bytes memory) {
        if (value.length == 1 && uint8(value[0]) < 0x80) return value;
        return bytes.concat(_prefix(0x80, value.length), value);
    }

    function encodeUint(uint256 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"80";
        uint256 length;
        for (uint256 v = value; v != 0; v >>= 8) {
            ++length;
        }
        bytes memory out = new bytes(length);
        for (uint256 i; i < length; ++i) {
            out[length - 1 - i] = bytes1(uint8(value >> (8 * i)));
        }
        return encodeBytes(out);
    }

    function encodeList(bytes memory payload) internal pure returns (bytes memory) {
        return bytes.concat(_prefix(0xc0, payload.length), payload);
    }

    /// @notice A post-London style header with the fields the parser reads set as given.
    function header(bytes32 parentHash, uint256 number, uint256 timestamp) internal pure returns (bytes memory) {
        bytes memory payload = bytes.concat(
            encodeBytes(abi.encodePacked(parentHash)),
            encodeBytes(abi.encodePacked(keccak256("ommers"))),
            encodeBytes(abi.encodePacked(address(0xC0FFEE))),
            encodeBytes(abi.encodePacked(keccak256("state"))),
            encodeBytes(abi.encodePacked(keccak256("txs"))),
            encodeBytes(abi.encodePacked(keccak256("receipts"))),
            encodeBytes(new bytes(256)),
            encodeUint(0)
        );
        payload = bytes.concat(
            payload,
            encodeUint(number),
            encodeUint(30_000_000),
            encodeUint(0),
            encodeUint(timestamp),
            encodeBytes(""),
            encodeBytes(abi.encodePacked(keccak256("mix"))),
            encodeBytes(abi.encodePacked(bytes8(0))),
            encodeUint(1_000_000)
        );
        return encodeList(payload);
    }

    function _prefix(uint8 base, uint256 length) private pure returns (bytes memory) {
        if (length <= 55) return abi.encodePacked(uint8(base + length));
        uint256 lengthOfLength;
        for (uint256 v = length; v != 0; v >>= 8) {
            ++lengthOfLength;
        }
        bytes memory out = new bytes(1 + lengthOfLength);
        out[0] = bytes1(uint8(base + 55 + lengthOfLength));
        for (uint256 i; i < lengthOfLength; ++i) {
            out[lengthOfLength - i] = bytes1(uint8(length >> (8 * i)));
        }
        return out;
    }
}

/// @notice Shared wiring for verification tests: a mock gate on a fixed schedule, mock usage accounting
///         and seller pools, the real verification registry and its points policy, auditor registry,
///         rewards and epoch boundaries, and helpers to move through epochs and record epoch
///         boundaries.
abstract contract ActivityTestBase is Test {
    uint256 internal constant GENESIS = 1_000_000;
    uint256 internal constant EPOCH_DURATION = 7 days;
    uint256 internal constant BPS = 10_000;

    MockVerificationEmissionsGate internal gate;
    MockActivityAccounting internal accounting;
    MockActivitySellerPools internal pools;
    MockActivityBlockhashStore internal blockhashStore;
    AntseedVerificationRegistry internal verificationRegistry;
    AntseedVerificationPointsPolicyV2 internal pointsPolicy;
    /// @dev The facade every module asks, and the roster behind it that takes role and payout writes.
    AntseedAuditorRegistry internal registry;
    AntseedAuditorRoster internal roster;
    AntseedVerificationRewards internal rewards;
    AntseedEpochBoundaries internal boundaries;

    bytes32 internal constant MINTER_ID = keccak256("example-verification-minter");

    function _deployStack() internal {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(GENESIS, EPOCH_DURATION);
        accounting = new MockActivityAccounting();
        pools = new MockActivitySellerPools();
        accounting.setSellerPools(address(pools));
        accounting.setEmissionsGate(address(gate));
        blockhashStore = new MockActivityBlockhashStore();
        verificationRegistry = new AntseedVerificationRegistry(address(gate), address(this));
        pointsPolicy =
            new AntseedVerificationPointsPolicyV2(address(verificationRegistry), address(pools), address(this));
        registry = _newAuditorRegistry(address(gate));
        roster = AntseedAuditorRoster(registry.backendAt(0));
        rewards = new AntseedVerificationRewards(address(gate), MINTER_ID, address(this));
        boundaries = new AntseedEpochBoundaries(address(gate), address(blockhashStore));
        _enableGraceEpoch();
    }

    /// @notice The module suites run with a full grace epoch: audits and credits for epoch `e` land
    ///         until the end of `e + 1`, the registry finalizes `e` at `e + 2` and rewards hold it
    ///         back one more epoch. The defaults (no grace, no delay) are tested on their own.
    function _enableGraceEpoch() internal {
        verificationRegistry.setGraceSeconds(uint32(EPOCH_DURATION));
        rewards.setGraceSeconds(uint32(EPOCH_DURATION));
        rewards.setClaimDelayEpochs(1);
    }

    /// @notice Routes `auditor`'s rewards to `recipient` in every epoch, as a registry that maps
    ///         several keys of one operator to one recipient would (the V1 registry pays each key).
    function _payoutNow(address auditor, address recipient) internal {
        vm.mockCall(
            address(registry), abi.encodeWithSelector(registry.payoutOfAt.selector, auditor), abi.encode(recipient)
        );
        vm.mockCall(address(registry), abi.encodeCall(registry.payoutOf, (auditor)), abi.encode(recipient));
    }

    /// @notice Gives `auditor` `roleMask` on the roster, at once.
    function _addAuditor(address auditor, uint32 roleMask) internal {
        roster.setAuditorRoles(auditor, roleMask);
    }

    /// @notice An auditor registry on `gate_` in front of a fresh roster, both owned by this test.
    function _newAuditorRegistry(address gate_) internal returns (AntseedAuditorRegistry) {
        AntseedAuditorRoster first = new AntseedAuditorRoster(gate_, address(this));
        return new AntseedAuditorRegistry(gate_, address(first), address(this));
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

    /// @notice Records the boundary of `epoch` through the boundaries contract with headers whose
    ///         canonical hash is served by `blockhash` (tier 1). Returns the first block's hash.
    function _recordBoundary(uint256 epoch) internal returns (bytes32 firstHash) {
        uint256 start = boundaries.epochStartTime(epoch);
        uint256 number = 1_000 + epoch * 100;
        bytes memory previous = TestHeaders.header(keccak256(abi.encode("parent", epoch)), number - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), number, start);
        firstHash = keccak256(first);
        if (block.number <= number) vm.roll(number + 1);
        vm.setBlockhash(number, firstHash);
        boundaries.recordEpochStartBlock(epoch, first, previous);
    }

    /// @notice Makes `agentId` pass `isEstablishedSeller` for epochs up to `epoch`.
    function _makeEstablishedSeller(uint256 agentId, uint256 epoch) internal {
        pools.setFlatStake(agentId, 25_000e18);
        uint256 first = epoch >= 3 ? epoch - 3 : 0;
        for (uint256 e = first; e <= epoch; ++e) {
            accounting.setAgentEpochPoints(e, agentId, 1_000e6);
        }
    }
}
