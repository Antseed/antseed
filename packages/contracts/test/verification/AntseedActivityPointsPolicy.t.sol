// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedActivityStore } from "../../interfaces/IAntseedActivityStore.sol";
import { IAntseedVerificationResults } from "../../interfaces/IAntseedVerificationResults.sol";
import { AntseedActivityPointsPolicy } from "../../policies/AntseedActivityPointsPolicy.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPointsPolicy } from "../../policies/AntseedVerificationPointsPolicy.sol";
import { AntseedVerificationResults } from "../../verification/AntseedVerificationResults.sol";
import { MockVerificationAudit } from "../mocks/MockVerificationAudit.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract RevertingActivityStore {
    function activityMultiplierBps(uint256, bool) external pure returns (uint16, uint16) {
        revert("store down");
    }
}

contract AntseedActivityPointsPolicyTest is ActivityTestBase {
    uint8 private constant CAPTIVE = 0;
    uint8 private constant ESTABLISHED = 1;
    uint256 private constant EPOCH = 10;
    uint256 private constant AGENT = 7;
    uint256 private constant OTHER_AGENT = 8;
    uint256 private constant POINTS = 1_000e6;

    address private seller = address(0x5E11);
    address private captiveBuyer = address(0xB1);
    address private diversifiedBuyer = address(0xB2);
    address private submitter = address(0x5B);

    AntseedActivityPointsPolicy private policy;

    function setUp() public {
        _deployStore();
        _enterEpoch(EPOCH, 1_000);
        IAntseedActivityStore.ModuleConfig memory captive = _module(IAntseedActivityStore.AuditKind.STATE, submitter);
        captive.zeroesCaptiveBuyerOnBad = true;
        store.setModule(CAPTIVE, captive);
        store.setModule(ESTABLISHED, _module(IAntseedActivityStore.AuditKind.STATE, submitter));

        pools.setSeller(seller, AGENT);
        accounting.addBuyerWeighted(captiveBuyer, AGENT, 500);
        accounting.addBuyerWeighted(diversifiedBuyer, AGENT, 500);
        accounting.addBuyerWeighted(diversifiedBuyer, OTHER_AGENT, 500);

        policy = new AntseedActivityPointsPolicy(address(store), address(accounting), address(this));
        policy.setActive(true);
    }

    function _bad(uint8 tier) private {
        vm.prank(submitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, IAntseedActivityStore.VerdictKind.BAD, tier, bytes32(0));
    }

    function test_startsInactive() public {
        AntseedActivityPointsPolicy fresh =
            new AntseedActivityPointsPolicy(address(store), address(accounting), address(this));
        assertFalse(fresh.active());
        _bad(2);
        (uint256 s, uint256 b) = fresh.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS, "shadow mode passes points through");
        assertEq(b, POINTS);
    }

    function test_setActive_onlyOwner() public {
        vm.prank(address(0xBAD));
        vm.expectRevert();
        policy.setActive(false);
    }

    function test_constructorRejectsNonContracts() public {
        vm.expectRevert(AntseedActivityPointsPolicy.InvalidAddress.selector);
        new AntseedActivityPointsPolicy(address(0x1234), address(accounting), address(this));
        vm.expectRevert(AntseedActivityPointsPolicy.InvalidAddress.selector);
        new AntseedActivityPointsPolicy(address(store), address(0x1234), address(this));
    }

    function test_externalSpend() public view {
        assertFalse(policy.buyerHasExternalSpend(captiveBuyer, AGENT));
        assertTrue(policy.buyerHasExternalSpend(diversifiedBuyer, AGENT));
        assertFalse(policy.buyerHasExternalSpend(address(0xB3), AGENT), "a new buyer has no external spend");
    }

    function test_cleanSellerUnchanged() public view {
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    function test_severeBad_zeroesSellerAndCaptiveBuyerKeepsDiversifiedBuyer() public {
        _bad(2);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, 0);
        assertEq(b, 0);
        (s, b) = policy.points(bytes32(0), diversifiedBuyer, seller, POINTS, POINTS);
        assertEq(s, 0, "seller still zeroed");
        assertEq(b, POINTS, "diversified buyer unharmed");
    }

    function test_moderateBad_scalesSidesIndependently() public {
        _bad(1);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, 2 * POINTS);
        assertEq(s, (POINTS * 6_400) / BPS);
        assertEq(b, (2 * POINTS * 6_400) / BPS);
        (s, b) = policy.points(bytes32(0), diversifiedBuyer, seller, POINTS, 2 * POINTS);
        assertEq(s, (POINTS * 6_400) / BPS);
        assertEq(b, 2 * POINTS);
    }

    function test_goodBonus_onlyWithExternalSpend() public {
        vm.prank(submitter);
        store.recordVerdict(EPOCH - 1, AGENT, ESTABLISHED, IAntseedActivityStore.VerdictKind.GOOD, 2, bytes32(0));
        (uint256 s, uint256 b) = policy.points(bytes32(0), diversifiedBuyer, seller, POINTS, POINTS);
        assertEq(s, (POINTS * 10_600) / BPS);
        assertEq(b, (POINTS * 10_600) / BPS);
        (s, b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    function test_unknownSellerUnchanged() public {
        _bad(2);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, address(0xDEAD), POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    function test_failsOpen_accountingReverts() public {
        _bad(2);
        accounting.setReverts(true);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    function test_failsOpen_poolsReverts() public {
        _bad(2);
        accounting.setSellerPools(address(0x1234));
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    function test_failsOpen_storeReverts() public {
        RevertingActivityStore broken = new RevertingActivityStore();
        AntseedActivityPointsPolicy brokenPolicy =
            new AntseedActivityPointsPolicy(address(broken), address(accounting), address(this));
        brokenPolicy.setActive(true);
        (uint256 s, uint256 b) = brokenPolicy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }

    // ── integration: registry chain next to the KBF verification policy ──

    function test_registryChain_activityLeavesKbfVerificationUntouched() public {
        AntseedVerificationResults results = new AntseedVerificationResults(address(gate));
        MockVerificationAudit kbf = new MockVerificationAudit(address(results));
        results.setAudit(address(kbf), true);
        kbf.recordUntil(
            AGENT, keccak256("service"), keccak256("model"), IAntseedVerificationResults.Verdict.SAME, EPOCH + 2
        );
        assertTrue(results.isVerified(AGENT));

        AntseedVerificationPointsPolicy verification =
            new AntseedVerificationPointsPolicy(address(results), address(accounting), 1_000, address(this));
        AntseedPointsPolicyRegistry registry = new AntseedPointsPolicyRegistry(address(this));
        registry.registerPolicy(address(verification));
        registry.registerPolicy(address(policy));

        (uint256 s, uint256 b) = registry.points(bytes32(0), captiveBuyer, seller, POINTS);
        assertEq(s, (POINTS * 11_000) / BPS, "KBF bonus alone");
        assertEq(b, (POINTS * 11_000) / BPS);

        _bad(1);
        IAntseedVerificationResults.AgentStatus memory before = results.agentStatus(AGENT);
        (s, b) = registry.points(bytes32(0), captiveBuyer, seller, POINTS);
        assertEq(s, (((POINTS * 11_000) / BPS) * 6_400) / BPS, "activity cut applies after KBF");
        (, uint256 diversified) = registry.points(bytes32(0), diversifiedBuyer, seller, POINTS);
        assertEq(diversified, (POINTS * 11_000) / BPS, "diversified buyer only gets the KBF step");

        _bad(2);
        (s, b) = registry.points(bytes32(0), captiveBuyer, seller, POINTS);
        assertEq(s, 0);
        assertEq(b, 0);

        IAntseedVerificationResults.AgentStatus memory afterStatus = results.agentStatus(AGENT);
        assertEq(afterStatus.verifiedCount, before.verifiedCount, "no KBF verdict pollution");
        assertEq(afterStatus.diffCount, before.diffCount);
        assertTrue(results.isVerified(AGENT), "still verified");
    }

    function test_cleanSellerSkipsBuyerUsageReads() public {
        vm.expectCall(address(accounting), abi.encodeWithSelector(accounting.buyerUsageTotal.selector), 0);
        vm.expectCall(address(accounting), abi.encodeWithSelector(accounting.buyerAgentUsageTotal.selector), 0);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, seller, POINTS, POINTS);
        assertEq(s, POINTS);
        assertEq(b, POINTS);
    }
}
