// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPointsPolicyV2 } from "../../policies/AntseedVerificationPointsPolicyV2.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { ActivityTestBase } from "./modules/ActivityTestBase.sol";

/// @notice The thin points modifier over the verification registry: shadow mode, delegation of the
///         multipliers, the seller lookup, and gas starvation reaching the accounting.
contract AntseedVerificationPointsPolicyV2Test is ActivityTestBase {
    uint256 private constant EPOCH = 10;
    uint256 private constant RAW = 1_000_000;
    uint256 private constant AGENT = 7;

    address private seller = address(0x5E11);
    address private buyer = address(0xB1);
    MockVerificationModule private module;

    function setUp() public {
        _deployStack();
        _enterEpoch(EPOCH, 1_000);
        pools.setSeller(seller, AGENT);
        module = new MockVerificationModule();
        _registerModule(0, address(module));
        pointsPolicy.setPolicyActive(true);
    }

    function _points() private view returns (uint256, uint256) {
        return pointsPolicy.points(bytes32(0), buyer, seller, RAW, RAW);
    }

    function test_constructor() public {
        assertEq(address(pointsPolicy.verificationRegistry()), address(verificationRegistry));
        assertEq(address(pointsPolicy.sellerPools()), address(pools));
        assertEq(pointsPolicy.owner(), address(this));
        AntseedVerificationPointsPolicyV2 fresh =
            new AntseedVerificationPointsPolicyV2(address(verificationRegistry), address(pools), address(this));
        assertFalse(fresh.policyActive(), "starts in shadow mode");

        vm.expectRevert(AntseedVerificationPointsPolicyV2.InvalidAddress.selector);
        new AntseedVerificationPointsPolicyV2(address(0x1234), address(pools), address(this));
        vm.expectRevert(AntseedVerificationPointsPolicyV2.InvalidAddress.selector);
        new AntseedVerificationPointsPolicyV2(address(verificationRegistry), address(0x1234), address(this));
    }

    function test_setPolicyActive() public {
        vm.expectEmit(false, false, false, true, address(pointsPolicy));
        emit AntseedVerificationPointsPolicyV2.PolicyActiveSet(false);
        pointsPolicy.setPolicyActive(false);
        assertFalse(pointsPolicy.policyActive());
        vm.prank(address(0xBAD));
        vm.expectRevert();
        pointsPolicy.setPolicyActive(true);
    }

    /// @dev Shadow mode: points pass unchanged and the registry is never asked, while its view
    ///      already shows what would apply.
    function test_shadowModeLeavesPointsAndSkipsTheRegistry() public {
        module.setLive(5_000, 5_000, 0, 1);
        module.mark(verificationRegistry, AGENT);
        pointsPolicy.setPolicyActive(false);
        vm.record();
        (uint256 s, uint256 b) = _points();
        (bytes32[] memory reads,) = vm.accesses(address(verificationRegistry));
        assertEq(reads.length, 0, "no registry read");
        assertEq(s, RAW);
        assertEq(b, RAW);
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 5_000);
        assertEq(buyerBps, 5_000);
    }

    function test_pointsScaleByTheRegistryMultipliers() public {
        module.setLiveSplit(4_000, 9_000, 1_000, 2_000, 0);
        module.mark(verificationRegistry, AGENT);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 4_000 * 11_000) / BPS / BPS);
        assertEq(b, s, "buyer multiplier is clamped to <= seller multiplier");
        (s, b) = pointsPolicy.points(bytes32(0), buyer, seller, 3 * RAW, 0);
        assertEq(s, (3 * RAW * 4_400) / BPS);
        assertEq(b, 0);
    }

    function test_cleanAgentPassesUnchanged() public view {
        (uint256 s, uint256 b) = _points();
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    function test_unknownOrUnreadableSellerAndZeroPointsPassUnchanged() public {
        module.setLive(0, 0, 0, 1);
        module.mark(verificationRegistry, AGENT);
        (uint256 s, uint256 b) = pointsPolicy.points(bytes32(0), buyer, address(0xDEAD), RAW, RAW);
        assertEq(s + b, 2 * RAW, "unknown seller");
        (s, b) = pointsPolicy.points(bytes32(0), buyer, seller, 0, 0);
        assertEq(s + b, 0, "zero points");
        vm.mockCallRevert(address(pools), abi.encodeCall(pools.agentIdForSeller, (seller)), "pools down");
        (s, b) = _points();
        assertEq(s + b, 2 * RAW, "unreadable seller pools");
    }

    /// @dev A failing module is skipped inside the registry, but a settler who starves the module
    ///      calls makes `points` revert (so the accounting records zero points), never skips a penalty.
    function test_failingModuleSkippedButStarvationReverts() public {
        module.setMode(MockVerificationModule.Mode.REVERT);
        module.mark(verificationRegistry, AGENT);
        (uint256 s, uint256 b) = _points();
        assertEq(s + b, 2 * RAW, "fail open");

        module.setMode(MockVerificationModule.Mode.NORMAL);
        module.setLive(0, 0, 0, 1);
        (bool ok, bytes memory ret) = address(pointsPolicy).call{ gas: 90_000 }(
            abi.encodeCall(pointsPolicy.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertFalse(ok);
        assertEq(bytes4(ret), AntseedVerificationRegistry.InsufficientGas.selector);
        (ok, ret) = address(pointsPolicy).call{ gas: 300_000 }(
            abi.encodeCall(pointsPolicy.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertTrue(ok);
        (s, b) = abi.decode(ret, (uint256, uint256));
        assertEq(s + b, 0);
    }

    /// @dev Through the points policy registry the way usage accounting reads it.
    function test_throughThePointsPolicyRegistry() public {
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(pointsPolicy));
        module.setLive(6_000, 6_000, 0, 1);
        module.mark(verificationRegistry, AGENT);
        (uint256 s, uint256 b) = chain.points(bytes32(0), buyer, seller, RAW);
        assertEq(s, (RAW * 6_000) / BPS);
        assertEq(b, (RAW * 6_000) / BPS);
    }
}
