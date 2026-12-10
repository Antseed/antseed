// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationResultsV2 } from "../../interfaces/IAntseedVerificationResultsV2.sol";
import { AntseedActivityStateAudits } from "../../verification/AntseedActivityStateAudits.sol";
import { MockActivityDeposits } from "../mocks/MockActivity.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedActivityStateAuditsTest is ActivityTestBase {
    uint8 private constant CAPTIVE = 0;
    uint8 private constant ESTABLISHED = 1;
    uint256 private constant NOW_EPOCH = 20;
    uint256 private constant AUDITED = 12;
    uint256 private constant AGENT = 7;
    uint256 private constant OTHER_A = 101;
    uint256 private constant OTHER_B = 102;
    uint256 private constant OTHER_C = 103;

    IAntseedVerificationResultsV2.VerdictKind private constant NONE = IAntseedVerificationResultsV2.VerdictKind.NONE;
    IAntseedVerificationResultsV2.VerdictKind private constant GOOD = IAntseedVerificationResultsV2.VerdictKind.GOOD;
    IAntseedVerificationResultsV2.VerdictKind private constant BAD = IAntseedVerificationResultsV2.VerdictKind.BAD;
    IAntseedVerificationResultsV2.VerdictKind private constant EVIDENCE = IAntseedVerificationResultsV2.VerdictKind.EVIDENCE;

    address private operator = address(0x0FE8);
    MockActivityDeposits private deposits;
    AntseedActivityStateAudits private audits;
    uint256 private buyerSeq;

    function setUp() public {
        _deployResults();
        _enterEpoch(NOW_EPOCH, 1_000);
        deposits = new MockActivityDeposits();
        audits = new AntseedActivityStateAudits(
            address(registry), address(results), address(accounting), address(deposits), address(this)
        );

        IAntseedVerificationResultsV2.ModuleConfig memory captive =
            _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(audits));
        captive.maxTier = 2;
        captive.goodBpsPerTier = 0;
        captive.disqualifiesStanding = true;
        captive.zeroesCaptiveBuyerOnBad = true;
        captive.minEpochPoints = 100e6;
        results.setModule(CAPTIVE, captive);
        IAntseedVerificationResultsV2.ModuleConfig memory established =
            _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(audits));
        established.escalateTier = 0;
        results.setModule(ESTABLISHED, established);

        audits.setModuleRule(CAPTIVE, AntseedActivityStateAudits.StateRule.CAPTIVE_BASE);
        audits.setModuleRule(ESTABLISHED, AntseedActivityStateAudits.StateRule.ESTABLISHED_BUYERS);
        _addAuditor(operator, registry.ROLE_STATE_WITNESS());

        for (uint256 e = 0; e <= NOW_EPOCH; ++e) {
            _goodOthersAt(e);
        }
    }

    // ── fixtures ─────────────────────────────────────────────────────

    function _goodOthersAt(uint256 epoch) private {
        pools.setFlatStake(OTHER_A, 25_000e18);
        pools.setFlatStake(OTHER_B, 25_000e18);
        pools.setFlatStake(OTHER_C, 25_000e18);
        accounting.setAgentEpochPoints(epoch, OTHER_A, 1_000e6);
        accounting.setAgentEpochPoints(epoch, OTHER_B, 1_000e6);
        accounting.setAgentEpochPoints(epoch, OTHER_C, 1_000e6);
    }

    /// @dev Fresh ascending buyer addresses.
    function _nextBuyer() private returns (address) {
        return address(uint160(0x100000 + ++buyerSeq));
    }

    /// @dev A buyer that spends only with `agentId`.
    function _captiveBuyer(uint256 epoch, uint256 agentId, uint256 points, uint256 firstChannelAt)
        private
        returns (address buyer)
    {
        buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(epoch, buyer, agentId, points);
        accounting.addBuyerWeighted(buyer, agentId, points);
        deposits.setFirstChannelAt(buyer, firstChannelAt);
    }

    /// @dev A buyer with `agentId` and the two good-standing others, at the given lifetime weights.
    function _diversifiedBuyer(
        uint256 epoch,
        uint256 agentId,
        uint256 points,
        uint256 agentWeight,
        uint256 weightA,
        uint256 weightB,
        uint256 firstChannelAt
    ) private returns (address buyer) {
        buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(epoch, buyer, agentId, points);
        accounting.addBuyerWeighted(buyer, agentId, agentWeight);
        if (weightA != 0) accounting.addBuyerWeighted(buyer, OTHER_A, weightA);
        if (weightB != 0) accounting.addBuyerWeighted(buyer, OTHER_B, weightB);
        deposits.setFirstChannelAt(buyer, firstChannelAt);
    }

    function _othersAB() private pure returns (uint256[] memory others) {
        others = new uint256[](2);
        others[0] = OTHER_A;
        others[1] = OTHER_B;
    }

    function _run(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        address[] memory buyers,
        uint256[][] memory others,
        uint256 chunkSize
    ) private returns (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier, bytes32 subId) {
        vm.startPrank(operator);
        subId = audits.stageStateAudit(epoch, agentId, moduleIdx);
        for (uint256 offset; offset < buyers.length; offset += chunkSize) {
            uint256 size = buyers.length - offset < chunkSize ? buyers.length - offset : chunkSize;
            address[] memory chunk = new address[](size);
            uint256[][] memory chunkOthers = new uint256[][](size);
            for (uint256 i; i < size; ++i) {
                chunk[i] = buyers[offset + i];
                chunkOthers[i] = others[offset + i];
            }
            if (moduleIdx == CAPTIVE) audits.addCaptiveWitnessChunk(subId, chunk, chunkOthers);
            else audits.addEstablishedWitnessChunk(subId, chunk, chunkOthers);
        }
        (verdict, tier) = audits.finalizeStateAudit(subId);
        vm.stopPrank();
    }

    /// @dev An epoch where `captivePoints` come from `captiveCount` captive buyers and the rest of
    ///      `totalPoints` from unwitnessed organic buyers.
    function _captiveEpoch(
        uint256 epoch,
        uint256 agentId,
        uint256 totalPoints,
        uint256 captiveCount,
        uint256 captivePoints,
        uint256 firstChannelAt
    ) private returns (address[] memory buyers, uint256[][] memory others) {
        accounting.setAgentEpochPoints(epoch, agentId, totalPoints);
        buyers = new address[](captiveCount);
        others = new uint256[][](captiveCount);
        for (uint256 i; i < captiveCount; ++i) {
            buyers[i] = _captiveBuyer(epoch, agentId, captivePoints / captiveCount, firstChannelAt);
        }
    }

    function _auditCaptiveEpoch(uint256 epoch, uint256 agentId, uint256 totalPoints, uint256 captivePoints)
        private
        returns (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier)
    {
        (address[] memory buyers, uint256[][] memory others) =
            _captiveEpoch(epoch, agentId, totalPoints, 4, captivePoints, 0);
        (verdict, tier,) = _run(epoch, agentId, CAPTIVE, buyers, others, 4);
    }

    // ── captive-base ─────────────────────────────────────────────────

    function test_defaults() public view {
        (
            uint8 minOther,
            uint16 minExt,
            uint16 minSecond,
            uint16 threshold,
            uint16 immediate,
            uint16 freshEsc,
            uint8 window,
            uint8 windowCount,
            uint32 freshWindow,
            uint128 maxNonCaptive,
            uint128 freshMaxNonCaptive
        ) = audits.captiveParams();
        assertEq(minOther, 2);
        assertEq(minExt, 1_000);
        assertEq(minSecond, 500);
        assertEq(threshold, 8_500);
        assertEq(immediate, 9_200);
        assertEq(freshEsc, 8_500);
        assertEq(window, 4);
        assertEq(windowCount, 2);
        assertEq(freshWindow, 14 days);
        assertEq(maxNonCaptive, 750e6);
        assertEq(freshMaxNonCaptive, 2_000e6);
    }

    function test_multiChunkWitness_over100Buyers() public {
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(AUDITED, AGENT, 1_200e6, 120, 1_200e6, 0);
        (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier, bytes32 subId) =
            _run(AUDITED, AGENT, CAPTIVE, buyers, others, 40);
        assertEq(uint8(verdict), uint8(BAD), "100% captive is an immediate BAD");
        assertEq(tier, 1);
        AntseedActivityStateAudits.Submission memory sub = audits.submission(subId);
        assertEq(sub.buyerCount, 120);
        assertEq(sub.witnessedEpochPoints, 1_200e6);
        assertEq(sub.matchedEpochPoints, 1_200e6);
        assertTrue(sub.finalized);
        assertEq(uint8(results.verdictAt(AUDITED, AGENT, CAPTIVE).verdict), uint8(BAD));
        assertEq(results.evidenceHashAt(AUDITED, AGENT, CAPTIVE) != bytes32(0), true);
    }

    function test_organicDollarAnchor() public {
        // High-organic seller farmed by outside captive buyers: 95% captive, but 1,000 organic points.
        (IAntseedVerificationResultsV2.VerdictKind verdict,) = _auditCaptiveEpoch(AUDITED, AGENT, 20_000e6, 19_000e6);
        assertEq(uint8(verdict), uint8(NONE), "organic volume above the anchor is immune");
        // Low-organic captive seller at the same share is caught.
        (verdict,) = _auditCaptiveEpoch(AUDITED, AGENT + 1, 2_000e6, 1_900e6);
        assertEq(uint8(verdict), uint8(BAD));
    }

    function test_nonCaptiveNeedsTwoGoodOtherSellers() public {
        uint256 firstAt = 1;
        uint256[][] memory others = new uint256[][](1);
        address[] memory buyers = new address[](1);

        // One good other seller holding 40%: still captive.
        accounting.setAgentEpochPoints(AUDITED, 21, 1_000e6);
        buyers[0] = _diversifiedBuyer(AUDITED, 21, 1_000e6, 600, 400, 0, firstAt);
        others[0] = new uint256[](1);
        others[0][0] = OTHER_A;
        (IAntseedVerificationResultsV2.VerdictKind verdict,,) = _run(AUDITED, 21, CAPTIVE, buyers, others, 1);
        assertEq(uint8(verdict), uint8(BAD), "one other seller is not enough");

        // Two good others, 20% each: non-captive.
        accounting.setAgentEpochPoints(AUDITED, 22, 1_000e6);
        buyers[0] = _diversifiedBuyer(AUDITED, 22, 1_000e6, 600, 200, 200, firstAt);
        others[0] = _othersAB();
        (verdict,,) = _run(AUDITED, 22, CAPTIVE, buyers, others, 1);
        assertEq(uint8(verdict), uint8(NONE), "two good others make the buyer organic");

        // Two others, but the second holds only 3%: captive (cashback laundering through one seller).
        accounting.setAgentEpochPoints(AUDITED, 23, 1_000e6);
        buyers[0] = _diversifiedBuyer(AUDITED, 23, 1_000e6, 600, 370, 30, firstAt);
        others[0] = _othersAB();
        (verdict,,) = _run(AUDITED, 23, CAPTIVE, buyers, others, 1);
        assertEq(uint8(verdict), uint8(BAD), "second seller below 5%");

        // Two others holding only 8% together: captive.
        accounting.setAgentEpochPoints(AUDITED, 24, 1_000e6);
        buyers[0] = _diversifiedBuyer(AUDITED, 24, 1_000e6, 920, 40, 40, firstAt);
        others[0] = _othersAB();
        (verdict,,) = _run(AUDITED, 24, CAPTIVE, buyers, others, 1);
        assertEq(uint8(verdict), uint8(BAD), "combined below 10%");

        // Two others that are not in good standing (a cross-trading ring): captive.
        accounting.setAgentEpochPoints(AUDITED, 25, 1_000e6);
        buyers[0] = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyers[0], 25, 1_000e6);
        accounting.addBuyerWeighted(buyers[0], 25, 500);
        accounting.addBuyerWeighted(buyers[0], 201, 250);
        accounting.addBuyerWeighted(buyers[0], 202, 250);
        others[0] = new uint256[](2);
        others[0][0] = 201;
        others[0][1] = 202;
        (verdict,,) = _run(AUDITED, 25, CAPTIVE, buyers, others, 1);
        assertEq(uint8(verdict), uint8(BAD), "unstaked ring members do not count");
    }

    function test_rollingWindow_twoMarkersInFourEpochs() public {
        // 88% captive: a marker, not an immediate BAD.
        (IAntseedVerificationResultsV2.VerdictKind verdict,) = _auditCaptiveEpoch(10, AGENT, 1_000e6, 880e6);
        assertEq(uint8(verdict), uint8(EVIDENCE), "first marker only");
        (verdict,) = _auditCaptiveEpoch(11, AGENT, 1_000e6, 880e6);
        assertEq(uint8(verdict), uint8(BAD), "second marker in the window");
    }

    function test_rollingWindow_alternatingBypassCaught() public {
        (IAntseedVerificationResultsV2.VerdictKind verdict,) = _auditCaptiveEpoch(10, AGENT, 1_000e6, 880e6);
        assertEq(uint8(verdict), uint8(EVIDENCE));
        (verdict,) = _auditCaptiveEpoch(11, AGENT, 1_000e6, 100e6);
        assertEq(uint8(verdict), uint8(NONE), "clean epoch");
        (verdict,) = _auditCaptiveEpoch(12, AGENT, 1_000e6, 880e6);
        assertEq(uint8(verdict), uint8(BAD), "1-on/1-off still hits 2 of 4");
        (verdict,) = _auditCaptiveEpoch(17, AGENT, 1_000e6, 880e6);
        assertEq(uint8(verdict), uint8(EVIDENCE), "outside the window again");
    }

    function test_immediateThreshold() public {
        (IAntseedVerificationResultsV2.VerdictKind verdict,) = _auditCaptiveEpoch(10, AGENT, 1_000e6, 920e6);
        assertEq(uint8(verdict), uint8(BAD), "92% fires at once");
        (verdict,) = _auditCaptiveEpoch(10, AGENT + 1, 1_000e6, 910e6);
        assertEq(uint8(verdict), uint8(EVIDENCE));
    }

    function test_freshEscalationAndProbation() public {
        uint256 fresh = results.epochStartTime(10) - 1 days;
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(10, AGENT, 1_000e6, 8, 1_000e6, fresh);
        (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier,) = _run(10, AGENT, CAPTIVE, buyers, others, 8);
        assertEq(uint8(verdict), uint8(BAD));
        assertEq(tier, 2, "fresh captive buyers escalate to a zeroing BAD");
        assertTrue(results.isOnProbation(14, AGENT));

        // After the BAD expires, a single 86% marker during probation is BAD at once.
        (verdict,) = _auditCaptiveEpoch(14, AGENT, 1_000e6, 860e6);
        assertEq(uint8(verdict), uint8(BAD), "comeback during probation");

        // Long after probation and outside the window: a marker again.
        (verdict,) = _auditCaptiveEpoch(19, AGENT, 1_000e6, 860e6);
        assertEq(uint8(verdict), uint8(EVIDENCE));
    }

    function test_freshEscalationNeedsLowNonCaptive() public {
        uint256 fresh = results.epochStartTime(10) - 1 days;
        // 92% fresh captive but 2,000 non-captive points: tier 1 only.
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(10, AGENT, 25_000e6, 8, 23_000e6, fresh);
        AntseedActivityStateAudits.CaptiveParams memory p;
        (
            p.minOtherGoodSellers,
            p.minExternalWeightedBps,
            p.minSecondSellerBps,
            p.captiveThresholdBps,
            p.immediateCaptiveBps,
            p.freshEscalationBps,
            p.window,
            p.windowCount,
            p.freshWindowSec,
            p.maxNonCaptivePoints,
            p.freshMaxNonCaptivePoints
        ) = audits.captiveParams();
        p.maxNonCaptivePoints = 3_000e6;
        audits.setCaptiveParams(p);
        (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier,) = _run(10, AGENT, CAPTIVE, buyers, others, 8);
        assertEq(uint8(verdict), uint8(BAD));
        assertEq(tier, 1);
    }

    function test_firstChannelAtZeroIsNeverFresh() public {
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(10, AGENT, 1_000e6, 8, 1_000e6, 0);
        (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier, bytes32 subId) =
            _run(10, AGENT, CAPTIVE, buyers, others, 8);
        assertEq(uint8(verdict), uint8(BAD));
        assertEq(tier, 1, "no first channel recorded: not fresh");
        assertEq(audits.submission(subId).freshEpochPoints, 0);
        assertFalse(results.isOnProbation(11, AGENT), "tier 1 sets no probation");
    }

    // ── witness validation ───────────────────────────────────────────

    function test_rejectsDuplicateAndUnorderedBuyers() public {
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(AUDITED, AGENT, 1_000e6, 3, 900e6, 0);
        vm.startPrank(operator);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);

        address[] memory one = new address[](1);
        uint256[][] memory oneOthers = new uint256[][](1);
        one[0] = address(0);
        vm.expectRevert(AntseedActivityStateAudits.BuyersNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, one, oneOthers);

        address[] memory unordered = new address[](2);
        unordered[0] = buyers[1];
        unordered[1] = buyers[0];
        vm.expectRevert(AntseedActivityStateAudits.BuyersNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, unordered, new uint256[][](2));

        one[0] = buyers[1];
        audits.addCaptiveWitnessChunk(subId, one, oneOthers);
        vm.expectRevert(AntseedActivityStateAudits.BuyersNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, one, oneOthers);
        one[0] = buyers[0];
        vm.expectRevert(AntseedActivityStateAudits.BuyersNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, one, oneOthers);

        vm.expectRevert(AntseedActivityStateAudits.LengthMismatch.selector);
        audits.addCaptiveWitnessChunk(subId, one, new uint256[][](0));

        one[0] = address(0xFFFFFF);
        vm.expectRevert(abi.encodeWithSelector(AntseedActivityStateAudits.BuyerNotActive.selector, address(0xFFFFFF)));
        audits.addCaptiveWitnessChunk(subId, one, oneOthers);
        vm.stopPrank();
        assertEq(others.length, 3);
    }

    function test_rejectsBadOtherAgentLists() public {
        // A buyer with external spend, so the operator's list is read.
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        address[] memory buyers = new address[](1);
        buyers[0] = _diversifiedBuyer(AUDITED, AGENT, 1_000e6, 600, 200, 200, 1);
        vm.startPrank(operator);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        uint256[][] memory others = new uint256[][](1);
        others[0] = new uint256[](2);
        others[0][0] = OTHER_B;
        others[0][1] = OTHER_A;
        vm.expectRevert(AntseedActivityStateAudits.OtherAgentsNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, buyers, others);
        others[0][0] = OTHER_A;
        others[0][1] = OTHER_A;
        vm.expectRevert(AntseedActivityStateAudits.OtherAgentsNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, buyers, others);
        others[0] = new uint256[](1);
        others[0][0] = AGENT;
        vm.expectRevert(AntseedActivityStateAudits.OtherAgentsNotAscending.selector);
        audits.addCaptiveWitnessChunk(subId, buyers, others);
        vm.stopPrank();
    }

    function test_stagingRules() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        vm.startPrank(operator);
        vm.expectRevert(AntseedActivityStateAudits.EpochNotFinished.selector);
        audits.stageStateAudit(NOW_EPOCH, AGENT, CAPTIVE);
        accounting.setAgentEpochPoints(AUDITED, AGENT + 1, 99e6);
        vm.expectRevert(AntseedActivityStateAudits.BelowMinEpochPoints.selector);
        audits.stageStateAudit(AUDITED, AGENT + 1, CAPTIVE);
        vm.expectRevert(AntseedActivityStateAudits.NotStateModule.selector);
        audits.stageStateAudit(AUDITED, AGENT, 5);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        vm.stopPrank();

        address[] memory none = new address[](1);
        vm.expectRevert(AntseedActivityStateAudits.NotStager.selector);
        audits.addCaptiveWitnessChunk(subId, none, new uint256[][](1));
        vm.expectRevert(AntseedActivityStateAudits.UnknownSubmission.selector);
        audits.finalizeStateAudit(bytes32(uint256(1)));

        vm.startPrank(operator);
        vm.expectRevert(AntseedActivityStateAudits.WrongRule.selector);
        audits.addEstablishedWitnessChunk(subId, none, new uint256[][](1));
        audits.finalizeStateAudit(subId);
        vm.expectRevert(AntseedActivityStateAudits.AlreadyFinalized.selector);
        audits.finalizeStateAudit(subId);
        vm.stopPrank();
    }

    function test_configChangeBetweenStageAndFinalize() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        vm.prank(operator);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        results.setModule(CAPTIVE, results.moduleConfig(CAPTIVE));
        vm.prank(operator);
        vm.expectRevert(AntseedActivityStateAudits.ConfigChanged.selector);
        audits.finalizeStateAudit(subId);
    }

    function test_establishedStagingIsPermissionless() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        vm.prank(address(0xA11CE));
        audits.stageStateAudit(AUDITED, AGENT, ESTABLISHED);
    }

    function test_noAuditorCreditsAndOnlyActivityScope() public view {
        // No rewards contract: state audits earn no credits; they write only activity verdicts.
        assertEq(address(audits.results()), address(results));
        assertEq(address(audits.auditorRegistry()), address(registry));
        assertEq(address(audits.usageAccounting()), address(accounting));
        assertEq(address(audits.deposits()), address(deposits));
    }

    // ── established-buyers ───────────────────────────────────────────

    function test_established_tiersAndUpgrade() public {
        uint256 old = results.epochStartTime(AUDITED) - 60 days;
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        address[] memory buyers = new address[](10);
        uint256[][] memory others = new uint256[][](10);
        for (uint256 i; i < 10; ++i) {
            buyers[i] = _diversifiedBuyer(AUDITED, AGENT, 100e6, 500, 300, 200, old);
            others[i] = _othersAB();
        }

        address[] memory half = new address[](5);
        uint256[][] memory halfOthers = new uint256[][](5);
        for (uint256 i; i < 5; ++i) {
            half[i] = buyers[i];
            halfOthers[i] = others[i];
        }
        (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier,) = _runAsAnyone(AUDITED, AGENT, half, halfOthers);
        assertEq(uint8(verdict), uint8(GOOD));
        assertEq(tier, 1, "50% qualified");

        (verdict, tier,) = _runAsAnyone(AUDITED, AGENT, buyers, others);
        assertEq(tier, 3, "full witness upgrades the tier");
        assertEq(results.verdictAt(AUDITED, AGENT, ESTABLISHED).tier, 3);

        (verdict, tier,) = _runAsAnyone(AUDITED, AGENT, half, halfOthers);
        assertEq(results.verdictAt(AUDITED, AGENT, ESTABLISHED).tier, 3, "partial witness cannot downgrade");
    }

    function test_established_youngOrUnknownBuyersDoNotQualify() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        address[] memory buyers = new address[](2);
        uint256[][] memory others = new uint256[][](2);
        buyers[0] = _diversifiedBuyer(AUDITED, AGENT, 500e6, 500, 300, 200, results.epochStartTime(AUDITED) - 10 days);
        buyers[1] = _diversifiedBuyer(AUDITED, AGENT, 500e6, 500, 300, 200, 0);
        others[0] = _othersAB();
        others[1] = _othersAB();
        (IAntseedVerificationResultsV2.VerdictKind verdict,,) = _runAsAnyone(AUDITED, AGENT, buyers, others);
        assertEq(uint8(verdict), uint8(NONE));
    }

    function _runAsAnyone(uint256 epoch, uint256 agentId, address[] memory buyers, uint256[][] memory others)
        private
        returns (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier, bytes32 subId)
    {
        vm.startPrank(address(0xA11CE));
        subId = audits.stageStateAudit(epoch, agentId, ESTABLISHED);
        audits.addEstablishedWitnessChunk(subId, buyers, others);
        (verdict, tier) = audits.finalizeStateAudit(subId);
        vm.stopPrank();
    }

    // ── review regressions ───────────────────────────────────────────

    function _currentCaptiveParams() private view returns (AntseedActivityStateAudits.CaptiveParams memory p) {
        (
            p.minOtherGoodSellers,
            p.minExternalWeightedBps,
            p.minSecondSellerBps,
            p.captiveThresholdBps,
            p.immediateCaptiveBps,
            p.freshEscalationBps,
            p.window,
            p.windowCount,
            p.freshWindowSec,
            p.maxNonCaptivePoints,
            p.freshMaxNonCaptivePoints
        ) = audits.captiveParams();
    }

    /// @dev Stages, witnesses in one chunk and finalizes as `stager`.
    function _runAs(address stager, uint256 agentId, address[] memory buyers, uint256[][] memory others)
        private
        returns (IAntseedVerificationResultsV2.VerdictKind verdict)
    {
        vm.startPrank(stager);
        bytes32 subId = audits.stageStateAudit(AUDITED, agentId, CAPTIVE);
        audits.addCaptiveWitnessChunk(subId, buyers, others);
        (verdict,) = audits.finalizeStateAudit(subId);
        vm.stopPrank();
    }

    function test_captive_provablyCaptiveBuyersArePermissionless() public {
        (address[] memory buyers, uint256[][] memory others) = _captiveEpoch(AUDITED, AGENT, 1_000e6, 3, 1_000e6, 0);
        address anyone = address(0xA11CE);
        assertFalse(registry.canActAt(anyone, NOW_EPOCH, registry.ROLE_STATE_WITNESS()));
        assertEq(uint8(_runAs(anyone, AGENT, buyers, others)), uint8(BAD), "on-chain totals alone prove it");
    }

    function test_captive_nonOperatorCannotClaimExternalSpendIsFake() public {
        // 50% of the buyer's lifetime spend went to two unstaked ring members.
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        address[] memory buyers = new address[](1);
        buyers[0] = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyers[0], AGENT, 1_000e6);
        accounting.addBuyerWeighted(buyers[0], AGENT, 500);
        accounting.addBuyerWeighted(buyers[0], 201, 250);
        accounting.addBuyerWeighted(buyers[0], 202, 250);

        uint256[][] memory empty = new uint256[][](1);
        assertEq(uint8(_runAs(address(0xA11CE), AGENT, buyers, empty)), uint8(NONE), "counted non-captive");

        uint256[][] memory ring = new uint256[][](1);
        ring[0] = new uint256[](2);
        ring[0][0] = 201;
        ring[0][1] = 202;
        vm.startPrank(address(0xA11CE));
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        vm.expectRevert(AntseedActivityStateAudits.NotWitnessOperator.selector);
        audits.addCaptiveWitnessChunk(subId, buyers, ring);
        vm.stopPrank();

        assertEq(uint8(_runAs(operator, AGENT, buyers, ring)), uint8(BAD), "an operator's list decides it");
    }

    function test_captive_revokedOperatorCannotFinishStagedAudit() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        address[] memory buyers = new address[](1);
        buyers[0] = _diversifiedBuyer(AUDITED, AGENT, 1_000e6, 600, 200, 200, 1);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();

        vm.prank(operator);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        vm.prank(operator);
        audits.addCaptiveWitnessChunk(subId, buyers, others);
        registry.setSuspended(operator, true);

        vm.startPrank(operator);
        address[] memory more = new address[](1);
        more[0] = _diversifiedBuyer(AUDITED, AGENT, 1, 600, 200, 200, 1);
        vm.expectRevert(AntseedActivityStateAudits.NotWitnessOperator.selector);
        audits.addCaptiveWitnessChunk(subId, more, others);
        vm.expectRevert(AntseedActivityStateAudits.NotWitnessOperator.selector);
        audits.finalizeStateAudit(subId);
        vm.stopPrank();
    }

    function test_paramsChangeBetweenStageAndFinalize() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_000e6);
        vm.prank(operator);
        bytes32 subId = audits.stageStateAudit(AUDITED, AGENT, CAPTIVE);
        assertEq(audits.submission(subId).paramsVersion, audits.paramsVersion());
        audits.setCaptiveParams(_currentCaptiveParams());
        vm.prank(operator);
        vm.expectRevert(AntseedActivityStateAudits.ConfigChanged.selector);
        audits.finalizeStateAudit(subId);
    }

    function test_params_rejectZeroMinOtherGoodSellers() public {
        AntseedActivityStateAudits.CaptiveParams memory captive = _currentCaptiveParams();
        captive.minOtherGoodSellers = 0;
        vm.expectRevert(AntseedActivityStateAudits.InvalidValue.selector);
        audits.setCaptiveParams(captive);

        AntseedActivityStateAudits.EstablishedParams memory established =
            AntseedActivityStateAudits.EstablishedParams(0, 3_000, 500, 28 days, 4_000, 6_000, 8_000);
        vm.expectRevert(AntseedActivityStateAudits.InvalidValue.selector);
        audits.setEstablishedParams(established);
        established.minOtherGoodSellers = 2;
        audits.setEstablishedParams(established);
    }
}
