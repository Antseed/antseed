// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedEstablishedBuyersAudits } from "../../../verification/modules/AntseedEstablishedBuyersAudits.sol";
import { AntseedStateAuditBase } from "../../../verification/base/AntseedStateAuditBase.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../../mocks/MockVerificationModule.sol";
import { StateAuditTestBase } from "./StateAuditTestBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";

contract AntseedEstablishedBuyersAuditsTest is StateAuditTestBase {
    uint8 private constant SLOT = 3;
    uint256 private constant AGENT_POINTS = 10_000e6;

    AntseedEstablishedBuyersAudits private audits;
    address private anyone = address(0xA11CE);

    function setUp() public {
        _setUpStateAudits();
        audits = new AntseedEstablishedBuyersAudits(
            address(registry),
            address(verificationRegistry),
            address(accounting),
            address(pools),
            address(deposits),
            address(this)
        );
        _registerModule(SLOT, address(audits));
    }

    // ── fixtures ─────────────────────────────────────────────────────

    function _old(uint256 epoch) private view returns (uint256) {
        return verificationRegistry.epochStartTime(epoch) - 28 days;
    }

    /// @dev An established buyer holding `points` of the agent's 10,000 points in `epoch`.
    function _established(uint256 epoch, uint256 points) private returns (address) {
        return _diversifiedBuyer(epoch, AGENT, points, 100, 50, 50, _old(epoch));
    }

    /// @dev Audits `epoch` with one established buyer at `shareBps`, witnessed by anyone.
    function _audit(uint256 epoch, uint256 shareBps)
        private
        returns (AntseedEstablishedBuyersAudits.EstablishedRecord memory record, bool recorded)
    {
        accounting.setAgentEpochPoints(epoch, AGENT, AGENT_POINTS);
        address buyer = _established(epoch, (AGENT_POINTS * shareBps) / BPS);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, epoch, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        return audits.finalizeAudit(subId);
    }

    function _bonus() private view returns (uint16) {
        return audits.liveEffect(AGENT).sellerBonusBps;
    }

    // ── bonus curve ──────────────────────────────────────────────────

    function test_bonusIsContinuous() public view {
        assertEq(audits.bonusFor(3_999), 0);
        assertEq(audits.bonusFor(4_000), 200);
        assertEq(audits.bonusFor(6_000), 400);
        assertEq(audits.bonusFor(7_300), 530);
        assertEq(audits.bonusFor(8_000), 600);
        assertEq(audits.bonusFor(10_000), 600);
    }

    function testFuzz_bonusIsMonotoneAndBounded(uint256 a, uint256 b) public view {
        a = bound(a, 0, BPS);
        b = bound(b, a, BPS);
        uint16 low = audits.bonusFor(a);
        uint16 high = audits.bonusFor(b);
        assertLe(low, high);
        assertLe(high, 600);
        if (a >= 4_000) assertGe(low, 200);
    }

    // ── audits ───────────────────────────────────────────────────────

    function test_finalizeRecordsBonus() public {
        (AntseedEstablishedBuyersAudits.EstablishedRecord memory record, bool recorded) = _audit(AUDITED, 7_300);
        assertTrue(recorded);
        assertEq(record.bonusBps, 530);
        assertEq(record.shareBps, 7_300);
        assertEq(record.validUntilEpoch, AUDITED + 2);
        IVerificationModule.Effect memory e = audits.liveEffect(AGENT);
        assertEq(e.sellerBonusBps, 530);
        assertEq(e.buyerBonusBps, 530, "established buyers earn their buyers the same bonus");
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.flags, 0);
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);

        _enterEpoch(NOW_EPOCH + 1, 0);
        assertEq(_bonus(), 0, "expired");
    }

    function test_belowThresholdReverts() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 3_000e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 3_000));
        audits.finalizeAudit(subId);
    }

    function test_youngOrUnknownBuyersDontCount() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address young = _diversifiedBuyer(
            AUDITED, AGENT, 5_000e6, 100, 50, 50, verificationRegistry.epochStartTime(AUDITED) - 27 days
        );
        address unknown = _diversifiedBuyer(AUDITED, AGENT, 5_000e6, 100, 50, 50, 0);
        address[] memory buyers = new address[](2);
        buyers[0] = young;
        buyers[1] = unknown;
        uint256[][] memory others = new uint256[][](2);
        others[0] = _othersAB();
        others[1] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, others, 2);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 0));
        audits.finalizeAudit(subId);
    }

    /// @dev Option 3.5 (whale bypass): $3 at a seller whose pool weighs 400x is not outside spend
    ///      that makes a $1,000 buyer established; raw points decide.
    function test_whaleBypass_rawPointsDecideEstablishment() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        accounting.addBuyerUsage(buyer, AGENT, 1_000e6, 1_000e6);
        accounting.addBuyerUsage(buyer, OTHER_A, 3e6, 1_200e6);
        deposits.setFirstChannelAt(buyer, _old(AUDITED));
        uint256[][] memory others = new uint256[][](1);
        others[0] = new uint256[](1);
        others[0][0] = OTHER_A;
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 0));
        audits.finalizeAudit(subId);
    }

    function test_outsideSpendMustBeAtGoodStandingAgents() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        // Too little outside spend: 20% < 30%.
        address thin = _diversifiedBuyer(AUDITED, AGENT, 5_000e6, 400, 50, 50, _old(AUDITED));
        // A token second seller: 1 of 201 is under 5%.
        address token = _diversifiedBuyer(AUDITED, AGENT, 5_000e6, 100, 100, 1, _old(AUDITED));
        address[] memory buyers = new address[](2);
        buyers[0] = thin;
        buyers[1] = token;
        uint256[][] memory others = new uint256[][](2);
        others[0] = _othersAB();
        others[1] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, others, 2);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 0));
        audits.finalizeAudit(subId);

        pools.setFlatStake(OTHER_B, 0);
        accounting.setAgentEpochPoints(AUDITED - 1, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED - 1, 8_000e6);
        others = new uint256[][](1);
        others[0] = _othersAB();
        subId = _stageAndWitness(audits, anyone, AUDITED - 1, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 0));
        audits.finalizeAudit(subId);
    }

    function test_omissionsOnlyLowerTheBonus() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 8_000e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = new uint256[](1);
        others[0][0] = OTHER_A;
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 0));
        audits.finalizeAudit(subId);
    }

    function test_higherBonusReplacesLowerNever() public {
        _audit(AUDITED, 5_000);
        assertEq(_bonus(), 300);
        (, bool recorded) = _audit(AUDITED, 8_000);
        assertTrue(recorded);
        assertEq(_bonus(), 600);
        (, recorded) = _audit(AUDITED, 4_000);
        assertFalse(recorded);
        assertEq(_bonus(), 600);
        assertEq(audits.recordAt(AUDITED, AGENT).bonusBps, 600);
    }

    function test_newerEpochReplacesLatest() public {
        _audit(AUDITED - 1, 8_000);
        _audit(AUDITED, 4_000);
        assertEq(audits.latestRecord(AGENT).auditedEpoch, AUDITED);
        assertEq(_bonus(), 200);
        _audit(AUDITED - 1, 9_000);
        assertEq(audits.latestRecord(AGENT).auditedEpoch, AUDITED, "an older epoch never replaces the latest");
    }

    function test_neverCutsClaimsOrStanding() public {
        _audit(AUDITED, 8_000);
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, BPS);
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerBonusBps, 0);
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    function test_paramsChangeDropsLiveBonus() public {
        _audit(AUDITED, 8_000);
        audits.setParams(_defaultParams());
        assertEq(_bonus(), 0);
    }

    function test_clearRecord() public {
        _audit(AUDITED, 8_000);
        audits.clearRecord(AUDITED, AGENT);
        assertEq(_bonus(), 0);
        assertEq(audits.recordAt(AUDITED, AGENT).bonusBps, 0);
        vm.prank(anyone);
        vm.expectRevert();
        audits.clearRecord(AUDITED, AGENT);
    }

    // ── params ───────────────────────────────────────────────────────

    function _defaultParams() private pure returns (AntseedEstablishedBuyersAudits.EstablishedParams memory) {
        return AntseedEstablishedBuyersAudits.EstablishedParams({
            minOtherGoodSellers: 2,
            minExternalBps: 3_000,
            minSecondSellerBps: 500,
            minShareBps: 4_000,
            fullShareBps: 8_000,
            minBonusBps: 200,
            maxBonusBps: 600,
            validityEpochs: 2,
            minBuyerAgeSeconds: 28 days,
            minEpochPoints: 1_000e6
        });
    }

    function test_paramsValidation() public {
        AntseedEstablishedBuyersAudits.EstablishedParams memory p = _defaultParams();
        p.fullShareBps = 3_999;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.maxBonusBps = 199;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.maxBonusBps = 5_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minShareBps = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minOtherGoodSellers = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);

        p = _defaultParams();
        p.fullShareBps = 4_000;
        audits.setParams(p);
        assertEq(audits.bonusFor(4_000), 600, "a step at minShareBps");
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedEstablishedBuyersAudits(
            address(otherRegistry),
            address(verificationRegistry),
            address(accounting),
            address(pools),
            address(deposits),
            address(this)
        );
    }

    /// @dev M-04: no bonus for an epoch whose claim any module cut.
    function test_m04_penalizedEpochEarnsNoBonus() public {
        MockVerificationModule penalty = new MockVerificationModule();
        _registerModule(0, address(penalty));
        penalty.setEpoch(6_400);
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 8_000e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(AntseedEstablishedBuyersAudits.AgentPenalizedInEpoch.selector);
        audits.finalizeAudit(subId);
    }

    /// @dev M-04: buyer points above the seller's (buyer caps above the seller cap) never inflate the share.
    function test_m04_shareUsesTheLargerDenominator() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address established = _established(AUDITED, 8_000e6);
        address young = _diversifiedBuyer(
            AUDITED, AGENT, 8_000e6, 100, 50, 50, verificationRegistry.epochStartTime(AUDITED) - 1 days
        );
        address[] memory buyers = new address[](2);
        buyers[0] = established;
        buyers[1] = young;
        uint256[][] memory others = new uint256[][](2);
        others[0] = _othersAB();
        others[1] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, others, 2);
        vm.prank(anyone);
        (AntseedEstablishedBuyersAudits.EstablishedRecord memory record,) = audits.finalizeAudit(subId);
        assertEq(record.shareBps, 5_000, "8,000 of 16,000 witnessed, not of 10,000 seller points");
        assertEq(record.bonusBps, 300);
    }

    /// @dev I-03: a zero bonus is never recorded.
    function test_i03_zeroBonusNotRecorded() public {
        AntseedEstablishedBuyersAudits.EstablishedParams memory p = _defaultParams();
        p.minBonusBps = 0;
        audits.setParams(p);
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 4_000e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), others, 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(AntseedEstablishedBuyersAudits.ThresholdNotMet.selector, 4_000));
        audits.finalizeAudit(subId);
    }

    // ── standing & witness list validation (AntseedStateAuditBase) ──

    /// @dev Good standing: enough active stake, enough active epochs in the lookback, and no slot of
    ///      the verification registry allowed to cost standing disqualifying the agent.
    function test_standing() public {
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, 0));
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "no stake");
        _makeGoodStanding(AGENT, NOW_EPOCH);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "too few active epochs");
        _makeGoodStanding(AGENT, NOW_EPOCH);

        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifies(true);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        verificationRegistry.setModule(1, address(otherModule), g);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT), "only slots allowed to cost standing are asked");

        pools.setReverts(true);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "unreadable stake");
    }

    function test_standingParams() public {
        assertEq(audits.minStandingStake(), 25_000e18);
        assertEq(audits.standingLookbackEpochs(), 4);
        assertEq(audits.standingMinActiveEpochs(), 3);
        assertEq(audits.standingMinEpochPoints(), 100e6);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 0, 0, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 17, 3, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 4, 5, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 4, 0, 1);
        vm.prank(anyone);
        vm.expectRevert();
        audits.setStandingParams(1, 4, 3, 1);

        _makeGoodStanding(AGENT, NOW_EPOCH);
        vm.expectEmit(false, false, false, true, address(audits));
        emit AntseedStateAuditBase.StandingParamsSet(50_000e18, 2, 1, 100e6);
        audits.setStandingParams(50_000e18, 2, 1, 100e6);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "below the new stake floor");
        pools.setFlatStake(AGENT, 50_000e18);
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT), "one active epoch in a lookback of two");
    }

    function test_standingParamsInvalidateInFlightSubmission() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 8_000e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        uint32 version = audits.paramsVersion();
        audits.setStandingParams(25_000e18, 4, 3, 100e6);
        assertEq(audits.paramsVersion(), version + 1);
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.addWitnessChunk(subId, _one(buyer), others);
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.finalizeAudit(subId);
    }

    function test_otherAgentsListLimits() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, AGENT_POINTS);
        address buyer = _established(AUDITED, 8_000e6);
        vm.startPrank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        uint256[][] memory others = new uint256[][](1);
        others[0] = new uint256[](9);
        vm.expectRevert(AntseedStateAuditBase.LengthMismatch.selector);
        audits.addWitnessChunk(subId, _one(buyer), others);
        others[0] = new uint256[](2);
        others[0][0] = OTHER_B;
        others[0][1] = OTHER_A;
        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.addWitnessChunk(subId, _one(buyer), others);
        others[0][0] = AGENT;
        others[0][1] = OTHER_A;
        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.addWitnessChunk(subId, _one(buyer), others);
        vm.stopPrank();
    }
}
