// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationResultsV2 } from "../../interfaces/IAntseedVerificationResultsV2.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { MockActivityAccounting } from "../mocks/MockActivity.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedVerificationPolicyTest is ActivityTestBase {
    uint256 private constant EPOCH = 10;
    uint256 private constant AGENT = 7;
    uint256 private constant OTHER = 8;
    uint8 private constant CANARY = 0;
    uint8 private constant ESTABLISHED = 1;
    uint256 private constant RAW = 1_000_000;
    bytes32 private constant MODEL = keccak256("example-model");

    IAntseedVerificationResultsV2.ModelVerdict private constant SAME = IAntseedVerificationResultsV2.ModelVerdict.SAME;
    IAntseedVerificationResultsV2.ModelVerdict private constant DIFF = IAntseedVerificationResultsV2.ModelVerdict.DIFF;
    IAntseedVerificationResultsV2.VerdictKind private constant GOOD = IAntseedVerificationResultsV2.VerdictKind.GOOD;
    IAntseedVerificationResultsV2.VerdictKind private constant BAD = IAntseedVerificationResultsV2.VerdictKind.BAD;

    AntseedVerificationPolicy private policy;
    address private seller = address(0x5E11);
    address private captiveBuyer = address(0xCA9);
    address private diversifiedBuyer = address(0xD1F);
    uint256 private serviceSeq;

    function setUp() public {
        _deployResults();
        _enterEpoch(EPOCH, 1_000);
        policy = new AntseedVerificationPolicy(address(results), address(accounting), address(this));
        results.setModelAuditContract(address(this));

        IAntseedVerificationResultsV2.ModuleConfig memory canary =
            _module(IAntseedVerificationResultsV2.AuditKind.QUORUM, address(this));
        canary.zeroesSellerOnBad = true;
        canary.zeroesCaptiveBuyerOnBad = true;
        results.setModule(CANARY, canary);
        results.setModule(ESTABLISHED, _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(this)));

        pools.setSeller(seller, AGENT);
        accounting.addBuyerWeighted(captiveBuyer, AGENT, 100);
        accounting.addBuyerWeighted(diversifiedBuyer, AGENT, 100);
        accounting.addBuyerWeighted(diversifiedBuyer, OTHER, 50);
    }

    // ── helpers ──────────────────────────────────────────────────────

    function _models(IAntseedVerificationResultsV2.ModelVerdict verdict, uint256 count) private {
        for (uint256 i; i < count; ++i) {
            results.recordModelVerdict(AGENT, bytes32(++serviceSeq), MODEL, verdict, uint64(EPOCH + 2));
        }
    }

    function _activity(uint8 moduleIdx, IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier) private {
        results.recordActivityVerdict(EPOCH, AGENT, moduleIdx, verdict, tier, bytes32(0));
    }

    function _points(address buyer) private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return policy.points(bytes32(0), buyer, seller, RAW, RAW);
    }

    function _assertPoints(address buyer, uint256 sellerBps, uint256 buyerBps, string memory label) private view {
        (uint256 s, uint256 b) = _points(buyer);
        assertEq(s, (RAW * sellerBps) / BPS, string.concat(label, ": seller"));
        assertEq(b, (RAW * buyerBps) / BPS, string.concat(label, ": buyer"));
    }

    // ── defaults and admin ───────────────────────────────────────────

    function test_defaults() public view {
        assertTrue(policy.kbfActive());
        assertFalse(policy.activityActive(), "activity starts in shadow mode");
        assertEq(policy.kbfBonusBps(), 200);
        assertEq(policy.kbfMaxBonusBps(), 2_000);
        assertEq(policy.maxTotalBonusBps(), 3_000);
        assertEq(policy.kbfPenaltyBps(), 400);
        assertTrue(policy.gateKbfBonusOnExternalBuyer());
        assertEq(policy.diversifiedBuyerKbfPenaltyShareBps(), 0);
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setKbfParams(200, 5_001, 400);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setKbfParams(2_001, 2_000, 400);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setKbfParams(200, 2_000, 10_001);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setBonusLimits(5_001, true);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setDiversifiedBuyerKbfPenaltyShareBps(10_001);
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        new AntseedVerificationPolicy(address(0x1234), address(accounting), address(this));

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        policy.setActive(true, true);
        vm.expectRevert();
        policy.setKbfParams(200, 2_000, 400);
        vm.expectRevert();
        policy.setBonusLimits(3_000, false);
        vm.expectRevert();
        policy.setDiversifiedBuyerKbfPenaltyShareBps(1);
        vm.stopPrank();
    }

    // ── neutral paths ────────────────────────────────────────────────

    function test_cleanAgentUnchangedWithoutBuyerReads() public {
        bytes4 total = MockActivityAccounting.buyerUsageTotal.selector;
        vm.expectCall(address(accounting), abi.encodeWithSelector(total), 0);
        _assertPoints(diversifiedBuyer, BPS, BPS, "clean");
        _assertPoints(captiveBuyer, BPS, BPS, "clean captive");
    }

    function test_unknownSellerAndZeroPointsUnchanged() public {
        _models(DIFF, 1);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, address(0xDEAD), RAW, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (s, b) = policy.points(bytes32(0), captiveBuyer, seller, 0, 0);
        assertEq(s + b, 0);
    }

    function test_bothScopesOffIsNeutral() public {
        _models(DIFF, 2);
        policy.setActive(false, false);
        _assertPoints(captiveBuyer, BPS, BPS, "off");
    }

    // ── KBF ──────────────────────────────────────────────────────────

    function test_kbfBonus_diversifiedBuyerAndSeller() public {
        _models(SAME, 3);
        _assertPoints(diversifiedBuyer, BPS + 600, BPS + 600, "3 SAME");
        _assertPoints(captiveBuyer, BPS, BPS, "captive buyers never lift the seller while gated");
    }

    function test_kbfBonus_ungatedLiftsSellerOnCaptive() public {
        _models(SAME, 3);
        policy.setBonusLimits(3_000, false);
        _assertPoints(captiveBuyer, BPS + 600, BPS, "ungated");
    }

    function test_kbfBonus_capped() public {
        _models(SAME, 11);
        _assertPoints(diversifiedBuyer, BPS + 2_000, BPS + 2_000, "kbfMaxBonusBps");
        policy.setBonusLimits(1_500, true);
        _assertPoints(diversifiedBuyer, BPS + 1_500, BPS + 1_500, "maxTotalBonusBps");
    }

    function test_kbfDiff_penaltyAndNoBonus() public {
        _models(SAME, 5);
        _models(DIFF, 1);
        _assertPoints(captiveBuyer, BPS - 400, BPS - 400, "one DIFF");
        _assertPoints(diversifiedBuyer, BPS - 400, BPS, "a diversified buyer keeps its points by default");
        policy.setDiversifiedBuyerKbfPenaltyShareBps(5_000);
        _assertPoints(diversifiedBuyer, BPS - 400, BPS - 200, "half the KBF penalty");
    }

    function test_kbfDiff_quadraticToZero() public {
        _models(DIFF, 2);
        _assertPoints(captiveBuyer, BPS - 1_600, BPS - 1_600, "2^2 * 400");
        _models(DIFF, 3);
        _assertPoints(captiveBuyer, 0, 0, "5^2 * 400 = 100%");
    }

    function test_kbfInactiveIgnoresModelVerdicts() public {
        _models(DIFF, 2);
        policy.setActive(false, true);
        _assertPoints(captiveBuyer, BPS, BPS, "kbf off");
    }

    // ── activity ─────────────────────────────────────────────────────

    function test_activityShadowModeChangesNothing() public {
        _activity(CANARY, BAD, 1);
        _assertPoints(captiveBuyer, BPS, BPS, "shadow");
        policy.setActive(true, true);
        _assertPoints(captiveBuyer, 0, 0, "live: a severe BAD zeroes seller and captive buyer");
        _assertPoints(diversifiedBuyer, 0, BPS, "a diversified buyer is unharmed");
    }

    function test_activityModerateBad() public {
        policy.setActive(true, true);
        _activity(ESTABLISHED, BAD, 1);
        _assertPoints(captiveBuyer, BPS - 3_600, BPS - 3_600, "moderate");
        _assertPoints(diversifiedBuyer, BPS - 3_600, BPS, "moderate, diversified");
    }

    function test_activityBadStacksWithKbfPenalty() public {
        policy.setActive(true, true);
        _models(DIFF, 1);
        _activity(ESTABLISHED, BAD, 1);
        _assertPoints(captiveBuyer, BPS - 4_000, BPS - 4_000, "400 + 3,600");
    }

    function test_activityBadSuppressesKbfBonus() public {
        policy.setActive(true, true);
        _models(SAME, 5);
        _activity(ESTABLISHED, BAD, 1);
        _assertPoints(diversifiedBuyer, BPS - 3_600, BPS, "any fault drops every bonus");
    }

    function test_combinedBonusAdditiveAndCapped() public {
        policy.setActive(true, true);
        _models(SAME, 10);
        _activity(ESTABLISHED, GOOD, 3);
        _assertPoints(diversifiedBuyer, BPS + 2_900, BPS + 2_900, "2,000 + 900");
        _assertPoints(captiveBuyer, BPS, BPS, "captive: no bonus");

        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(ESTABLISHED);
        config.goodBpsPerTier = 1_000;
        results.setModule(ESTABLISHED, config);
        _activity(ESTABLISHED, GOOD, 3);
        _assertPoints(diversifiedBuyer, BPS + 3_000, BPS + 3_000, "maxTotalBonusBps");
    }

    // ── fail open ────────────────────────────────────────────────────

    function test_failsOpen() public {
        _models(DIFF, 1);
        accounting.setReverts(true);
        _assertPoints(captiveBuyer, BPS, BPS, "accounting down");
        accounting.setReverts(false);
        accounting.setSellerPools(address(0));
        _assertPoints(captiveBuyer, BPS, BPS, "no pools");
        accounting.setSellerPools(address(pools));

        AntseedVerificationPolicy broken =
            new AntseedVerificationPolicy(address(gate), address(accounting), address(this));
        (uint256 s, uint256 b) = broken.points(bytes32(0), captiveBuyer, seller, RAW, RAW);
        assertEq(s, RAW, "unreadable results");
        assertEq(b, RAW);
        (uint16 a1, uint16 a2, uint16 a3, uint16 a4) = broken.agentMultipliers(AGENT);
        assertEq(uint256(a1) + a2 + a3 + a4, 4 * BPS);
    }

    // ── views ────────────────────────────────────────────────────────

    function test_agentMultipliers() public {
        _models(SAME, 3);
        (uint16 sellerDiv, uint16 sellerCap, uint16 buyerDiv, uint16 buyerCap) = policy.agentMultipliers(AGENT);
        assertEq(sellerDiv, BPS + 600);
        assertEq(sellerCap, BPS);
        assertEq(buyerDiv, BPS + 600);
        assertEq(buyerCap, BPS);

        _models(DIFF, 1);
        (sellerDiv, sellerCap, buyerDiv, buyerCap) = policy.agentMultipliers(AGENT);
        assertEq(sellerDiv, BPS - 400);
        assertEq(sellerCap, BPS - 400);
        assertEq(buyerDiv, BPS);
        assertEq(buyerCap, BPS - 400);
    }

    function test_buyerHasExternalSpend() public view {
        assertTrue(policy.buyerHasExternalSpend(diversifiedBuyer, AGENT));
        assertFalse(policy.buyerHasExternalSpend(captiveBuyer, AGENT));
        assertFalse(policy.buyerHasExternalSpend(address(0xF00), AGENT));
    }

    // ── registry chain ───────────────────────────────────────────────

    function test_registryChain() public {
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(policy));
        _models(SAME, 2);
        (uint256 s, uint256 b) = chain.points(bytes32(0), diversifiedBuyer, seller, RAW);
        assertEq(s, (RAW * (BPS + 400)) / BPS);
        assertEq(b, (RAW * (BPS + 400)) / BPS);

        policy.setActive(true, true);
        _activity(CANARY, BAD, 1);
        (s, b) = chain.points(bytes32(0), captiveBuyer, seller, RAW);
        assertEq(s + b, 0, "both sides zeroed");
        (s, b) = chain.points(bytes32(0), diversifiedBuyer, seller, RAW);
        assertEq(s, 0);
        assertEq(b, RAW);
    }

    function testFuzz_multipliersBounded(uint8 same, uint8 diff, bool activity, uint8 goodTier) public {
        same = uint8(bound(same, 0, 30));
        diff = uint8(bound(diff, 0, 30));
        goodTier = uint8(bound(goodTier, 0, 3));
        policy.setActive(true, activity);
        _models(SAME, same);
        _models(DIFF, diff);
        if (goodTier != 0) _activity(ESTABLISHED, GOOD, goodTier);
        (uint16 sellerDiv, uint16 sellerCap, uint16 buyerDiv, uint16 buyerCap) = policy.agentMultipliers(AGENT);
        uint256 maxBps = BPS + policy.maxTotalBonusBps();
        assertLe(sellerDiv, maxBps);
        assertLe(sellerCap, maxBps);
        assertLe(buyerDiv, maxBps);
        assertLe(buyerCap, BPS, "a captive buyer never earns a bonus");
        if (diff != 0) {
            assertLe(sellerDiv, BPS, "no bonus with a live DIFF");
            assertLe(buyerDiv, BPS);
        }
    }
}
