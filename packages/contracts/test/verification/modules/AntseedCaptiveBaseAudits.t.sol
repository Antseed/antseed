// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedCaptiveBaseAudits } from "../../../verification/modules/AntseedCaptiveBaseAudits.sol";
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
    address private otherCaller = address(0xB0B);

    function setUp() public {
        _setUpStateAudits();
        audits = new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(accounting), address(this)
        );
        _registerModule(SLOT, address(audits));
    }

    // ── fixtures ─────────────────────────────────────────────────────

    /// @dev `count` captive buyers holding `captivePoints` of the agent's `totalPoints` in `epoch`.
    ///      Any remainder is an unwitnessed diversified buyer, so the on-chain buyer denominator
    ///      includes organic points omitted from the witness.
    function _captiveEpoch(uint256 epoch, uint256 totalPoints, uint256 captivePoints, uint256 count)
        private
        returns (address[] memory buyers)
    {
        accounting.setAgentEpochPoints(epoch, AGENT, totalPoints);
        buyers = new address[](count);
        for (uint256 i; i < count; ++i) {
            uint256 points = captivePoints / count + (i == count - 1 ? captivePoints % count : 0);
            buyers[i] = _captiveBuyer(epoch, AGENT, points, 0);
        }
        if (totalPoints > captivePoints) {
            uint256 organicPoints = totalPoints - captivePoints;
            _diversifiedBuyer(epoch, AGENT, organicPoints, organicPoints, organicPoints, 0, 0);
        }
        accounting.setAgentEpochBuyerPoints(epoch, AGENT, totalPoints);
    }

    function _stageAndWitnessCaptive(
        address stager,
        uint256 epoch,
        uint256 agentId,
        address[] memory buyers,
        uint256 chunkSize
    ) private returns (bytes32 subId) {
        vm.startPrank(stager);
        subId = audits.stageAudit(epoch, agentId);
        for (uint256 offset; offset < buyers.length; offset += chunkSize) {
            uint256 size = buyers.length - offset < chunkSize ? buyers.length - offset : chunkSize;
            address[] memory chunk = new address[](size);
            for (uint256 i; i < size; ++i) {
                chunk[i] = buyers[offset + i];
            }
            audits.addWitnessChunk(subId, chunk);
        }
        vm.stopPrank();
    }

    function _finalize(address stager, bytes32 subId)
        private
        returns (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded)
    {
        vm.prank(stager);
        return audits.finalizeAudit(subId);
    }

    /// @dev A fully captive epoch of 1,200 points from four buyers, audited by anyone.
    function _audit(uint256 epoch)
        private
        returns (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded)
    {
        address[] memory buyers = _captiveEpoch(epoch, 1_200e6, 1_200e6, 4);
        bytes32 subId = _stageAndWitnessCaptive(anyone, epoch, AGENT, buyers, 4);
        return _finalize(anyone, subId);
    }

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return audits.liveEffect(AGENT);
    }

    // ── defaults ─────────────────────────────────────────────────────

    function test_defaults() public view {
        (
            uint16 minExternal,
            uint16 minShare,
            uint8 windowEpochs,
            uint8 requiredWindow,
            uint8 validity,
            uint8 lookback,
            uint16 moderate,
            uint16 severe,
            uint128 minPoints,
            uint128 anchor
        ) = audits.params();
        assertEq(minExternal, 1_000);
        assertEq(minShare, 9_000);
        assertEq(windowEpochs, 4);
        assertEq(requiredWindow, 2);
        assertEq(validity, 2);
        assertEq(lookback, 4);
        assertEq(moderate, 6_400);
        assertEq(severe, 0);
        assertEq(minPoints, 1_000e6);
        assertEq(anchor, 2_000e6);
    }

    // ── window & escalation ──────────────────────────────────────────

    function test_singleHitIsNotAPenalty() public {
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _audit(AUDITED);
        assertTrue(recorded);
        assertTrue(record.captiveHit);
        assertFalse(record.penalized);
        assertEq(record.captiveShareBps, BPS);
        assertEq(_effect().sellerCapBps, BPS, "a hit alone changes nothing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "and marks nothing");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    function test_twoHitsInWindowPenalizeModerately() public {
        _audit(AUDITED - 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertTrue(record.penalized);
        assertFalse(record.severe);
        assertTrue(record.beforeClaimable);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 6_400);
        assertEq(e.buyerCapBps, 6_400, "buyers always share the seller's cap");
        assertEq(e.flags, 3, "fault and no standing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 2);

        _enterEpoch(NOW_EPOCH + 1, 0);
        assertEq(_effect().sellerCapBps, BPS, "validityEpochs from the audited epoch");
    }

    function test_hitsOutsideWindowDontCount() public {
        _audit(AUDITED - 4);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertFalse(record.penalized);
    }

    /// @dev An earlier captive-base penalty costs standing in the next epoch, so a repeat penalty in
    ///      the lookback is severe.
    function test_priorPenaltyMakesTheNextPenaltySevere() public {
        _audit(AUDITED - 3);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory first,) = _audit(AUDITED - 2);
        assertTrue(first.penalized);
        assertFalse(first.severe, "nothing disqualified the agent before it");
        assertTrue(verificationRegistry.isDisqualifiedAt(AUDITED - 1, AGENT));
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertTrue(record.penalized);
        assertTrue(record.severe, "escalated by the earlier penalty");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 0);
        assertEq(e.buyerCapBps, 0);
    }

    /// @dev Another module's disqualification (a confirmed BAD about epoch E costs standing in E + 1)
    ///      escalates a captive penalty about E + 1 through E + 4 with the default lookback of 4.
    function test_recentDisqualificationEscalatesWithinTheLookback() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifiedAt(AUDITED - 3, true);
        _audit(AUDITED - 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertTrue(record.severe, "AUDITED - 3 is the oldest epoch of the lookback");
        assertEq(_effect().sellerCapBps, 0);
        assertEq(_effect().buyerCapBps, 0);
    }

    function test_disqualificationBeforeTheLookbackDoesNotEscalate() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifiedAt(AUDITED - 4, true);
        _audit(AUDITED - 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertTrue(record.penalized);
        assertFalse(record.severe, "AUDITED - 4 is out of the lookback");
    }

    /// @dev The lookback is read live: a disqualification cleared (or a slot that can no longer cost
    ///      standing) stops escalating at once, and a lookback of 0 never escalates.
    function test_clearedDisqualificationStopsEscalatingAtOnce() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifiedAt(AUDITED, true);
        otherModule.setDisqualifiedAt(AUDITED, false);
        _audit(AUDITED - 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED);
        assertFalse(record.severe, "cleared before the audit");

        otherModule.setDisqualifiedAt(AUDITED - 2, true);
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        verificationRegistry.setModule(1, address(otherModule), g);
        assertFalse(verificationRegistry.isDisqualifiedAt(AUDITED - 2, AGENT), "a slot that cannot cost standing");

        verificationRegistry.setModule(1, address(otherModule), _openGuardrails());
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.probationLookbackEpochs = 0;
        audits.setParams(p);
        _audit(AUDITED - 4);
        (record,) = _audit(AUDITED - 3);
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
        bytes32 subId = _stageAndWitnessCaptive(anyone, AUDITED, AGENT, _one(buyer), 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertTrue(recorded);
        assertTrue(record.captiveHit, "provably captive from raw totals alone");
        assertEq(record.captiveShareBps, BPS);
    }

    function test_diversifiedBuyerNotCaptive() public {
        address buyer = _diversifiedBuyer(AUDITED, AGENT, 1_200e6, 100, 50, 50, 0);
        accounting.setAgentEpochPoints(AUDITED, AGENT, 1_200e6);
        bytes32 subId = _stageAndWitnessCaptive(anyone, AUDITED, AGENT, _one(buyer), 1);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertFalse(recorded, "a buyer with >= minExternalBps outside spend is never captive");
        assertFalse(record.captiveHit);
    }

    function test_thresholds() public {
        // 85% captive: below the 90% share.
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_020e6, 4);
        bytes32 subId = _stageAndWitnessCaptive(anyone, AUDITED, AGENT, buyers, 4);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertFalse(recorded);
        assertFalse(record.captiveHit);

        // 93% captive, but 2,000 organic points anchor the seller.
        buyers = _captiveEpoch(AUDITED - 1, 30_000e6, 28_000e6, 4);
        subId = _stageAndWitnessCaptive(anyone, AUDITED - 1, AGENT, buyers, 4);
        (, recorded) = _finalize(anyone, subId);
        assertFalse(recorded, "organic anchor");
    }

    function test_sellerBonusCannotCreateOrganicAnchor() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 22_000e6);
        address[] memory buyers = new address[](4);
        for (uint256 i; i < buyers.length; ++i) {
            buyers[i] = _captiveBuyer(AUDITED, AGENT, 5_000e6, 0);
        }
        bytes32 subId = _stageAndWitnessCaptive(anyone, AUDITED, AGENT, buyers, 4);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
        assertTrue(recorded);
        assertTrue(record.captiveHit);
        assertEq(record.captiveShareBps, BPS);
    }

    function test_paramsChangeVoidsOpenAuditsAndLivePenalties() public {
        _audit(AUDITED - 1);
        _audit(AUDITED);
        address[] memory buyers = _captiveEpoch(AUDITED - 2, 1_200e6, 1_200e6, 2);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED - 2, AGENT);
        audits.setParams(_defaultParams());
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.ConfigChanged.selector);
        audits.addWitnessChunk(subId, buyers);
        assertEq(_effect().sellerCapBps, BPS, "a penalty under older rules stops counting");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400, "the claim cut stays as recorded");
        assertEq(audits.epochEffect(AGENT, AUDITED).buyerCapBps, 6_400, "the buyer cap stays fixed with seller cap");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_witnessValidation() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2);
        accounting.setAgentEpochPoints(AUDITED - 6, AGENT, 1_200e6);
        vm.startPrank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.EpochNotFinished.selector);
        audits.stageAudit(NOW_EPOCH, AGENT);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        audits.stageAudit(AUDITED, 0);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinEpochPoints.selector);
        audits.stageAudit(AUDITED - 5, AGENT);
        vm.expectRevert(AntseedCaptiveBaseAudits.NoBuyerEpochPoints.selector);
        audits.stageAudit(AUDITED - 6, AGENT);
        vm.expectRevert(AntseedCaptiveBaseAudits.UnknownSubmission.selector);
        audits.addWitnessChunk(bytes32(uint256(1)), buyers);

        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        address[] memory reversed = new address[](2);
        reversed[0] = buyers[1];
        reversed[1] = buyers[0];
        vm.expectRevert(AntseedCaptiveBaseAudits.BuyersNotAscending.selector);
        audits.addWitnessChunk(subId, reversed);
        vm.expectRevert(AntseedCaptiveBaseAudits.LengthMismatch.selector);
        audits.addWitnessChunk(subId, new address[](0));
        vm.expectRevert(AntseedCaptiveBaseAudits.LengthMismatch.selector);
        audits.addWitnessChunk(subId, new address[](65));
        vm.expectRevert(abi.encodeWithSelector(AntseedCaptiveBaseAudits.BuyerNotActive.selector, address(0xFFFFFF)));
        audits.addWitnessChunk(subId, _one(address(0xFFFFFF)));
        audits.addWitnessChunk(subId, _one(buyers[0]));
        vm.expectRevert(AntseedCaptiveBaseAudits.BuyersNotAscending.selector);
        audits.addWitnessChunk(subId, _one(buyers[0]));
        vm.stopPrank();

        vm.prank(otherCaller);
        vm.expectRevert(AntseedCaptiveBaseAudits.NotStager.selector);
        audits.addWitnessChunk(subId, _one(buyers[1]));
        _finalize(anyone, subId);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.AlreadyFinalized.selector);
        audits.finalizeAudit(subId);
    }

    function test_multiChunkWitness() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 120);
        bytes32 subId = _stageAndWitnessCaptive(anyone, AUDITED, AGENT, buyers, 40);
        AntseedCaptiveBaseAudits.Submission memory sub = audits.submission(subId);
        assertEq(sub.buyerCount, 120);
        assertEq(sub.lastBuyer, buyers[119]);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _finalize(anyone, subId);
        assertTrue(record.captiveHit);
    }

    // ── F6: claim finality ───────────────────────────────────────────

    function test_f6_penaltyOfAClaimableEpochNeverCutsItsClaim() public {
        _audit(AUDITED - 2);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) = _audit(AUDITED - 1);
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        assertTrue(record.penalized);
        assertFalse(record.beforeClaimable);
        assertEq(audits.epochEffect(AGENT, AUDITED - 1).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED - 1), BPS);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "expired historical penalty does not mark active");
    }

    function test_f6_finalRecordNeverReplaced() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        _audit(AUDITED - 1);
        _audit(AUDITED);
        _enterEpoch(NOW_EPOCH + 1, 0);
        otherModule.setDisqualifiedAt(AUDITED, true);
        (, bool recorded) = _audit(AUDITED);
        assertFalse(recorded, "the epoch is claimable");
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400);
    }

    function test_strongerRecordReplacesBeforeClaimable() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        _audit(AUDITED - 1);
        _audit(AUDITED);
        otherModule.setDisqualifiedAt(AUDITED, true);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _audit(AUDITED);
        assertTrue(recorded);
        assertTrue(record.severe);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
        otherModule.setDisqualifiedAt(AUDITED, false);
        (, recorded) = _audit(AUDITED);
        assertFalse(recorded, "a weaker record never replaces");
    }

    function test_clearRecord() public {
        _audit(AUDITED - 1);
        _audit(AUDITED);
        audits.clearRecord(AUDITED, AGENT);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);

        _audit(AUDITED);
        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized, "a claimable epoch keeps its record");
        assertFalse(audits.latestPenalty(AGENT).penalized);
        vm.prank(anyone);
        vm.expectRevert();
        audits.clearRecord(AUDITED, AGENT);
    }

    function test_clearRecordOnEmptyClaimableEpochDoesNotPoisonFutureAudit() public {
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        audits.clearRecord(AUDITED - 1, AGENT);
        assertFalse(audits.recordCleared(AUDITED - 1, AGENT), "no record to clear");
        _audit(AUDITED - 1);
        assertEq(audits.hitsInWindow(AUDITED - 1, AGENT, 4), 1);
    }

    function test_penaltyCostsStanding() public {
        _audit(AUDITED - 1);
        _audit(AUDITED);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertTrue(verificationRegistry.isDisqualifiedAt(NOW_EPOCH, AGENT));
        assertFalse(audits.disqualifiesStandingAt(AGENT, AUDITED), "never the audited epoch itself");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH + 1), "expired after validityEpochs");
    }

    // ── params ───────────────────────────────────────────────────────

    function _defaultParams() private pure returns (AntseedCaptiveBaseAudits.CaptiveParams memory) {
        return AntseedCaptiveBaseAudits.CaptiveParams({
            minExternalBps: 1_000,
            minCaptiveShareBps: 9_000,
            windowEpochs: 4,
            requiredWindowCount: 2,
            validityEpochs: 2,
            probationLookbackEpochs: 4,
            moderateSellerCapBps: 6_400,
            severeSellerCapBps: 0,
            minEpochPoints: 1_000e6,
            organicAnchorPoints: 2_000e6
        });
    }

    function test_paramsValidation() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.minExternalBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minCaptiveShareBps = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minCaptiveShareBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 53;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.requiredWindowCount = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.requiredWindowCount = 5;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.windowEpochs = 0;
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
        p.severeSellerCapBps = 6_401;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.probationLookbackEpochs = 17;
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
            address(otherRegistry), address(verificationRegistry), address(accounting), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedCaptiveBaseAudits(address(registry), address(verificationRegistry), address(0x1234), address(this));
    }

    /// @dev L-04: a record cleared after its epoch is final keeps its claim cut but stops counting
    ///      as a window hit or against standing.
    function test_l04_clearAfterFinalDropsHitAndStanding() public {
        _audit(AUDITED - 1);
        _audit(AUDITED);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertTrue(audits.recordCleared(AUDITED, AGENT));
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized, "kept for the claim cut");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 1);
    }

    /// @dev Buyer-side points are the denominator, so omitted organic buyers remain in the score even
    ///      when the witness only submits the captive buyers.
    function test_buyerDenominatorIncludesUnwitnessedOrganicPoints() public {
        for (uint256 e = AUDITED - 1; e <= AUDITED; ++e) {
            accounting.setAgentEpochPoints(e, AGENT, 1_000e6);
            address captive = _captiveBuyer(e, AGENT, 1_000e6, 0);
            _diversifiedBuyer(e, AGENT, 1_000e6, 100, 50, 50, 0);
            // Submit ONLY the captive buyer, omitting the organic buyer.
            bytes32 subId = _stageAndWitnessCaptive(anyone, e, AGENT, _one(captive), 1);
            (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = _finalize(anyone, subId);
            assertFalse(record.captiveHit, "half of the epoch buyer points are organic");
            assertFalse(recorded);
        }
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    /// @dev L-05: an audit staged under one verification registry cannot finish under another.
    function test_l05_setVerificationRegistryInvalidatesInFlightSubmission() public {
        address[] memory buyers = _captiveEpoch(AUDITED, 1_200e6, 1_200e6, 2);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        assertEq(audits.submission(subId).registryAtStage, address(verificationRegistry));
        AntseedVerificationRegistry other = new AntseedVerificationRegistry(address(gate), address(this));
        audits.setVerificationRegistry(address(other));
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.ConfigChanged.selector);
        audits.addWitnessChunk(subId, buyers);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.ConfigChanged.selector);
        audits.finalizeAudit(subId);

        audits.setVerificationRegistry(address(verificationRegistry));
        vm.prank(anyone);
        audits.addWitnessChunk(subId, buyers);
    }

    /// @dev I-01: the usage accounting must report the same emissions gate.
    function test_i01_constructorRejectsAccountingOnAnotherGate() public {
        accounting.setEmissionsGate(address(0x1234));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(accounting), address(this)
        );
    }
}
