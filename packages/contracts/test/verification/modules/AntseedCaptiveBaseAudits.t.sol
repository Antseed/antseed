// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedCaptiveBaseAudits } from "../../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { AntseedStateAuditBase } from "../../../verification/base/AntseedStateAuditBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../../mocks/MockVerificationModule.sol";
import { StateAuditTestBase } from "./StateAuditTestBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";

contract AntseedCaptiveBaseAuditsTest is StateAuditTestBase {
    uint8 private constant SLOT = 2;

    AntseedCaptiveBaseAudits private audits;
    address private anyone = address(0xA11CE);

    function setUp() public {
        _setUpStateAudits();
        audits = new AntseedCaptiveBaseAudits(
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

    /// @dev `count` captive buyers holding `captivePoints` of the agent's `totalPoints` in `epoch`.
    function _captiveEpoch(
        uint256 epoch,
        uint256 totalPoints,
        uint256 captivePoints,
        uint256 count,
        uint256 firstChannelAt
    ) private returns (address[] memory buyers) {
        accounting.setAgentEpochPoints(epoch, AGENT, totalPoints);
        buyers = new address[](count);
        for (uint256 i; i < count; ++i) {
            buyers[i] = _captiveBuyer(epoch, AGENT, captivePoints / count, firstChannelAt);
        }
    }

    function _finalize(address stager, bytes32 subId)
        private
        returns (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded)
    {
        vm.prank(stager);
        return audits.finalizeAudit(subId);
    }

    /// @dev A fully captive epoch of 1,200 points from four buyers, audited by anyone.
    function _audit(uint256 epoch, uint256 firstChannelAt)
        private
        returns (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded)
    {
        address[] memory buyers = _captiveEpoch(epoch, 1_200e6, 1_200e6, 4, firstChannelAt);
        bytes32 subId = _stageAndWitness(audits, anyone, epoch, AGENT, buyers, _noOthers(4), 4);
        return _finalize(anyone, subId);
    }

    function _fresh(uint256 epoch) private view returns (uint256) {
        return verificationRegistry.epochStartTime(epoch) - 1 days;
    }

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return audits.liveEffect(AGENT);
    }

    // ── defaults ─────────────────────────────────────────────────────

    function test_defaults() public view {
        (
            uint8 minOther,
            uint16 minExternal,,
            uint16 minShare,
            uint16 freshEscalate,
            uint8 windowEpochs,
            uint8 requiredWindow,
            uint8 validity,
            uint8 lookback,
            uint16 moderate,
            uint16 severe,
            uint16 buyerShare,
            uint32 freshAge,
            uint128 minPoints,
            uint128 anchor
        ) = audits.params();
        assertEq(minOther, 2);
        assertEq(minExternal, 1_000);
        assertEq(minShare, 9_000);
        assertEq(freshEscalate, 5_000);
        assertEq(windowEpochs, 4);
        assertEq(requiredWindow, 2);
        assertEq(validity, 2);
        assertEq(lookback, 4);
        assertEq(moderate, 6_400);
        assertEq(severe, 0);
        assertEq(buyerShare, 10_000, "buyers are cut as much as the seller");
        assertEq(freshAge, 14 days);
        assertEq(minPoints, 1_000e6);
        assertEq(anchor, 2_000e6);
    }

    // ── window ───────────────────────────────────────────────────────

    function test_singleHitIsNotAPenalty() public {
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _audit(AUDITED, 0);
        assertTrue(recorded);
        assertTrue(record.captiveHit);
        assertFalse(record.penalized);
        assertEq(record.captiveShareBps, BPS);
        assertEq(_effect().sellerCapBps, BPS, "a hit alone changes nothing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "and marks nothing");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    function test_twoHitsInWindowPenalizeModerately() public {
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertTrue(record.penalized);
        assertFalse(record.severe);
        assertTrue(record.beforeClaimable);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 6_400);
        assertEq(e.buyerCapBps, 6_400, "buyers share the seller's cap");
        assertEq(record.buyerCapBps, 6_400);
        assertEq(e.flags, 3, "fault and no standing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 2);

        _enterEpoch(NOW_EPOCH + 1, 0);
        assertEq(_effect().sellerCapBps, BPS, "validityEpochs from the audited epoch");
    }

    function test_hitsOutsideWindowDontCount() public {
        _audit(AUDITED - 4, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertFalse(record.penalized);
    }

    function test_freshBuyersEscalateToSevere() public {
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, _fresh(AUDITED));
        assertTrue(record.severe);
        assertEq(record.freshShareBps, BPS);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 0);
        assertEq(e.flags, 3, "fault and no standing");
    }

    /// @dev An earlier captive-base penalty costs standing in the next epoch, so a repeat penalty in
    ///      the lookback is severe.
    function test_priorPenaltyMakesTheNextPenaltySevere() public {
        _audit(AUDITED - 3, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory first,) = _audit(AUDITED - 2, 0);
        assertTrue(first.penalized);
        assertFalse(first.severe, "nothing disqualified the agent before it");
        assertTrue(verificationRegistry.isDisqualifiedAt(AUDITED - 1, AGENT));
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertTrue(record.penalized);
        assertTrue(record.severe, "escalated by the earlier penalty");
        assertEq(_effect().sellerCapBps, 0);
    }

    /// @dev Another module's disqualification (a canary BAD about epoch E costs standing in E + 1)
    ///      escalates a captive penalty about E + 1 through E + 4 with the default lookback of 4.
    function test_recentDisqualificationEscalatesWithinTheLookback() public {
        MockVerificationModule canary = new MockVerificationModule();
        _registerModule(1, address(canary));
        canary.setDisqualifiedAt(AUDITED - 3, true);
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertTrue(record.severe, "AUDITED - 3 is the oldest epoch of the lookback");
        assertEq(_effect().sellerCapBps, 0);
    }

    function test_disqualificationBeforeTheLookbackDoesNotEscalate() public {
        MockVerificationModule canary = new MockVerificationModule();
        _registerModule(1, address(canary));
        canary.setDisqualifiedAt(AUDITED - 4, true);
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertTrue(record.penalized);
        assertFalse(record.severe, "AUDITED - 4 is out of the lookback");
    }

    /// @dev The lookback is read live: a disqualification cleared (or a slot that can no longer cost
    ///      standing) stops escalating at once, and a lookback of 0 never escalates.
    function test_clearedDisqualificationStopsEscalatingAtOnce() public {
        MockVerificationModule canary = new MockVerificationModule();
        _registerModule(1, address(canary));
        canary.setDisqualifiedAt(AUDITED, true);
        canary.setDisqualifiedAt(AUDITED, false);
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertFalse(record.severe, "cleared before the audit");

        canary.setDisqualifiedAt(AUDITED - 2, true);
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        verificationRegistry.setModule(1, address(canary), g);
        assertFalse(verificationRegistry.isDisqualifiedAt(AUDITED - 2, AGENT), "a slot that cannot cost standing");

        verificationRegistry.setModule(1, address(canary), _openGuardrails());
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.probationLookbackEpochs = 0;
        audits.setParams(p);
        _audit(AUDITED - 4, 0);
        (record,) = _audit(AUDITED - 3, 0);
        assertTrue(record.penalized);
        assertFalse(record.severe, "a lookback of 0 never escalates");
    }

    /// @dev Option 3.5 (whale bypass): $3 at a seller whose pool weighs 400x, beside $1,000 at the
    ///      audited agent, once looked like 54% outside spend in weighted points. Raw points decide.
    function test_whaleBypass_rawPointsDecideCaptivity() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_200e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 1_200e6);
        accounting.addBuyerUsage(buyer, AGENT, 1_000e6, 1_000e6);
        accounting.addBuyerUsage(buyer, OTHER_A, 3e6, 1_200e6);
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), _noOthers(1), 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertTrue(recorded);
        assertTrue(record.captiveHit, "provably captive from raw totals alone");
        assertEq(record.captiveShareBps, BPS);
    }

    function test_thresholds() public {
        // 85% captive: below the 90% share.
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_020e6, 4, 0);
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, _noOthers(4), 4);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertFalse(recorded);
        assertFalse(record.captiveHit);

        // 93% captive, but 2,000 organic points anchor the seller.
        buyers = _captiveEpoch(AUDITED - 1, 30_000e6, 28_000e6, 4, 0);
        subId = _stageAndWitness(audits, anyone, AUDITED - 1, AGENT, buyers, _noOthers(4), 4);
        (, recorded) = _finalize(anyone, subId);
        assertFalse(recorded, "organic anchor");
    }

    // ── witness trust ────────────────────────────────────────────────

    function test_nonOperatorCannotPassLists() public {
        address buyer = _diversifiedBuyer(AUDITED, AGENT, 1_200e6, 100, 50, 50, 0);
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_200e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        vm.startPrank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        vm.expectRevert(AntseedStateAuditBase.NotWitnessOperator.selector);
        audits.addWitnessChunk(subId, _one(buyer), others);
        audits.addWitnessChunk(subId, _one(buyer), _noOthers(1));
        (, bool recorded) = audits.finalizeAudit(subId);
        vm.stopPrank();
        assertFalse(recorded, "a buyer with real outside spend is not captive on anyone's word");
    }

    function test_operatorListDecidesAboveTheOnChainThreshold() public {
        address buyer = _diversifiedBuyer(AUDITED, AGENT, 1_200e6, 100, 50, 50, 0);
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_200e6);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(audits, operator, AUDITED, AGENT, _one(buyer), others, 1);
        (, bool recorded) = _finalize(operator, subId);
        assertFalse(recorded, "spends at two good standing agents");

        pools.setFlatStake(OTHER_B, 0);
        address buyer2 = _diversifiedBuyer(AUDITED - 1, AGENT, 1_200e6, 100, 50, 50, 0);
        accounting.setAgentEpochPoints(AUDITED - 1, AGENT, 1_200e6);
        subId = _stageAndWitness(audits, operator, AUDITED - 1, AGENT, _one(buyer2), others, 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _finalize(operator, subId);
        assertTrue(record.captiveHit, "one of its other agents lost good standing");
    }

    function test_operatorLosingRoleCannotContinue() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2, 0);
        vm.prank(operator);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        assertTrue(audits.submission(subId).operatorMode);
        registry.setAuditorRoles(operator, 0);
        vm.prank(operator);
        vm.expectRevert(AntseedStateAuditBase.NotWitnessOperator.selector);
        audits.addWitnessChunk(subId, buyers, _noOthers(2));
        vm.prank(operator);
        vm.expectRevert(AntseedStateAuditBase.NotWitnessOperator.selector);
        audits.finalizeAudit(subId);
    }

    function test_paramsChangeVoidsOpenAuditsAndLivePenalties() public {
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        address[] memory buyers = _captiveEpoch(AUDITED - 2, 1_200e6, 1_200e6, 2, 0);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED - 2, AGENT);
        audits.setParams(_defaultParams());
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.addWitnessChunk(subId, buyers, _noOthers(2));
        assertEq(_effect().sellerCapBps, BPS, "a penalty under older rules stops counting");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400, "the claim cut stays as recorded");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_witnessValidation() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2, 0);
        vm.startPrank(anyone);
        vm.expectRevert(AntseedStateAuditBase.EpochNotFinished.selector);
        audits.stageAudit(NOW_EPOCH, AGENT);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        audits.stageAudit(AUDITED, 0);
        vm.expectRevert(AntseedStateAuditBase.BelowMinEpochPoints.selector);
        audits.stageAudit(AUDITED - 5, AGENT);
        vm.expectRevert(AntseedStateAuditBase.UnknownSubmission.selector);
        audits.addWitnessChunk(bytes32(uint256(1)), buyers, _noOthers(2));

        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        address[] memory reversed = new address[](2);
        reversed[0] = buyers[1];
        reversed[1] = buyers[0];
        vm.expectRevert(AntseedStateAuditBase.BuyersNotAscending.selector);
        audits.addWitnessChunk(subId, reversed, _noOthers(2));
        vm.expectRevert(AntseedStateAuditBase.LengthMismatch.selector);
        audits.addWitnessChunk(subId, buyers, _noOthers(1));
        vm.expectRevert(AntseedStateAuditBase.LengthMismatch.selector);
        audits.addWitnessChunk(subId, new address[](65), _noOthers(65));
        vm.expectRevert(abi.encodeWithSelector(AntseedStateAuditBase.BuyerNotActive.selector, address(0xFFFFFF)));
        audits.addWitnessChunk(subId, _one(address(0xFFFFFF)), _noOthers(1));
        audits.addWitnessChunk(subId, _one(buyers[0]), _noOthers(1));
        vm.expectRevert(AntseedStateAuditBase.BuyersNotAscending.selector);
        audits.addWitnessChunk(subId, _one(buyers[0]), _noOthers(1));
        vm.stopPrank();

        vm.prank(operator);
        vm.expectRevert(AntseedStateAuditBase.NotStager.selector);
        audits.addWitnessChunk(subId, _one(buyers[1]), _noOthers(1));
        _finalize(anyone, subId);
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.AlreadyFinalized.selector);
        audits.finalizeAudit(subId);
    }

    function test_operatorListLimits() public {
        address buyer = _diversifiedBuyer(AUDITED, AGENT, 1_200e6, 100, 50, 50, 0);
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_200e6);
        vm.startPrank(operator);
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

    function test_multiChunkWitness() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 120, 0);
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, _noOthers(120), 40);
        AntseedStateAuditBase.Submission memory sub = audits.submission(subId);
        assertEq(sub.buyerCount, 120);
        assertEq(sub.lastBuyer, buyers[119]);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _finalize(anyone, subId);
        assertTrue(record.captiveHit);
    }

    // ── F6: claim finality ───────────────────────────────────────────

    function test_f6_penaltyOfAClaimableEpochNeverCutsItsClaim() public {
        _audit(AUDITED - 2, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED - 1, 0);
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        assertTrue(record.penalized);
        assertFalse(record.beforeClaimable);
        assertEq(audits.epochEffect(AGENT, AUDITED - 1).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED - 1), BPS);
    }

    function test_f6_finalRecordNeverReplaced() public {
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        _enterEpoch(NOW_EPOCH + 1, 0);
        (, bool recorded) = _audit(AUDITED, _fresh(AUDITED));
        assertFalse(recorded, "the epoch is claimable");
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400);
    }

    function test_strongerRecordReplacesBeforeClaimable() public {
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _audit(AUDITED, _fresh(AUDITED));
        assertTrue(recorded);
        assertTrue(record.severe);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
        (, recorded) = _audit(AUDITED, 0);
        assertFalse(recorded, "a weaker record never replaces");
    }

    function test_clearRecord() public {
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);

        _audit(AUDITED, 0);
        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized, "a claimable epoch keeps its record");
        assertFalse(audits.latestPenalty(AGENT).penalized);
        vm.prank(anyone);
        vm.expectRevert();
        audits.clearRecord(AUDITED, AGENT);
    }

    // ── standing ─────────────────────────────────────────────────────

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

        MockVerificationModule canary = new MockVerificationModule();
        _registerModule(1, address(canary));
        canary.setDisqualifies(true);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        verificationRegistry.setModule(1, address(canary), g);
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

    /// @dev Standing rules are part of an audit's parameters: changing them voids an audit staged
    ///      under the old rules, so no audit mixes the two.
    function test_standingParamsInvalidateInFlightSubmission() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2, 0);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        uint32 version = audits.paramsVersion();
        audits.setStandingParams(25_000e18, 4, 3, 100e6);
        assertEq(audits.paramsVersion(), version + 1);
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.addWitnessChunk(subId, buyers, _noOthers(2));
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.finalizeAudit(subId);
    }

    function test_penaltyCostsGoodStanding() public {
        _makeGoodStanding(AGENT, NOW_EPOCH);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        _makeGoodStanding(AGENT, NOW_EPOCH);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertFalse(audits.disqualifiesStandingAt(AGENT, AUDITED), "never the audited epoch itself");
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT));
    }

    // ── params ───────────────────────────────────────────────────────

    function _defaultParams() private pure returns (AntseedCaptiveBaseAudits.CaptiveParams memory) {
        return AntseedCaptiveBaseAudits.CaptiveParams({
            minOtherGoodSellers: 2,
            minExternalBps: 1_000,
            minSecondSellerBps: 500,
            minCaptiveShareBps: 9_000,
            freshEscalateShareBps: 5_000,
            windowEpochs: 4,
            requiredWindowCount: 2,
            validityEpochs: 2,
            probationLookbackEpochs: 4,
            moderateSellerCapBps: 6_400,
            severeSellerCapBps: 0,
            buyerPenaltyShareBps: 10_000,
            freshAgeSeconds: 14 days,
            minEpochPoints: 1_000e6,
            organicAnchorPoints: 2_000e6
        });
    }

    /// @dev The buyer cap is fixed with the record: a later `buyerPenaltyShareBps` never moves the
    ///      epoch effect of a record already stored (the live effect ends with any params change).
    function test_buyerCapFixedWhenRecorded() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.buyerPenaltyShareBps = 5_000;
        audits.setParams(p);
        _audit(AUDITED - 1, 0);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED, 0);
        assertEq(record.sellerCapBps, 6_400);
        assertEq(record.buyerCapBps, 8_200, "half of the 3,600 cut");
        assertEq(_effect().buyerCapBps, 8_200);
        audits.setParams(_defaultParams());
        assertEq(audits.epochEffect(AGENT, AUDITED).buyerCapBps, 8_200, "the claim-side cap stays");
        assertEq(_effect().buyerCapBps, BPS, "a params change ends the live effect");
    }

    function test_paramsValidation() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.minOtherGoodSellers = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.requiredWindowCount = 5;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.windowEpochs = 17;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.moderateSellerCapBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minCaptiveShareBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.buyerPenaltyShareBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.probationLookbackEpochs = 53;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);

        uint32 version = audits.paramsVersion();
        audits.setParams(_defaultParams());
        assertEq(audits.paramsVersion(), version + 1);
        vm.prank(anyone);
        vm.expectRevert();
        audits.setParams(_defaultParams());
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedCaptiveBaseAudits(
            address(otherRegistry),
            address(verificationRegistry),
            address(accounting),
            address(pools),
            address(deposits),
            address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedCaptiveBaseAudits(
            address(registry),
            address(verificationRegistry),
            address(accounting),
            address(pools),
            address(0x1234),
            address(this)
        );
    }

    /// @dev L-04: a record cleared after its epoch is final keeps its claim cut but stops counting
    ///      as a window hit or against standing.
    function test_l04_clearAfterFinalDropsHitAndStanding() public {
        _audit(AUDITED - 1, 0);
        _audit(AUDITED, 0);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertTrue(audits.recordCleared(AUDITED, AGENT));
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized, "kept for the claim cut");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 1);
    }

    /// @dev L-03: when the witnessed buyers hold more points than the seller recorded (fees or
    ///      rounding make them differ), the captive share is measured against the larger of the two.
    function test_l03_captiveUsesLargerDenominatorWhenBuyerPointsExceedSellerPoints() public {
        for (uint256 e = AUDITED - 1; e <= AUDITED; ++e) {
            accounting.setAgentEpochPoints(e, AGENT, 1_000e6);
            address[] memory buyers = new address[](2);
            buyers[0] = _captiveBuyer(e, AGENT, 1_000e6, 0);
            buyers[1] = _diversifiedBuyer(e, AGENT, 1_000e6, 100, 50, 50, 0);
            bytes32 subId = _stageAndWitness(audits, anyone, e, AGENT, buyers, _noOthers(2), 2);
            (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
            assertFalse(record.captiveHit, "half of the witnessed points are captive");
            assertFalse(recorded);
        }
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    /// @dev L-05: an audit staged under one verification registry cannot finish under another, whose
    ///      standing it never read.
    function test_l05_setVerificationRegistryInvalidatesInFlightSubmission() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2, 0);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        assertEq(audits.submission(subId).registryAtStage, address(verificationRegistry));
        AntseedVerificationRegistry other = new AntseedVerificationRegistry(address(gate), address(this));
        audits.setVerificationRegistry(address(other));
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.addWitnessChunk(subId, buyers, _noOthers(2));
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.finalizeAudit(subId);

        audits.setVerificationRegistry(address(verificationRegistry));
        vm.prank(anyone);
        audits.addWitnessChunk(subId, buyers, _noOthers(2));
    }

    /// @dev I-01: the usage accounting must report the same emissions gate.
    function test_i01_constructorRejectsAccountingOnAnotherGate() public {
        accounting.setEmissionsGate(address(0x1234));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedCaptiveBaseAudits(
            address(registry),
            address(verificationRegistry),
            address(accounting),
            address(pools),
            address(deposits),
            address(this)
        );
    }
}
