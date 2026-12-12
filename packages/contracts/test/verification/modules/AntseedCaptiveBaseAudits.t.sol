// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedCaptiveBaseAudits } from "../../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockAuditorBackend } from "../../mocks/MockAuditorBackend.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../../mocks/MockVerificationModule.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";

contract AntseedCaptiveBaseAuditsTest is ActivityTestBase {
    uint8 private constant SLOT = 2;
    uint256 private constant NOW_EPOCH = 20;
    uint256 private constant AUDITED = NOW_EPOCH - 1;
    uint256 private constant AGENT = 7;
    uint256 private constant AGENT_2 = 8;
    bytes32 private constant EVIDENCE = keccak256("example-captive-report");
    string private constant URI = "ipfs://example-captive-report";

    AntseedCaptiveBaseAudits private audits;
    address private auditorA = address(0xA001);
    address private auditorB = address(0xA002);
    address private auditorC = address(0xA003);
    address private anyone = address(0xA11CE);

    function setUp() public {
        _deployStack();
        _enterEpoch(NOW_EPOCH, 1_000);
        audits = new AntseedCaptiveBaseAudits(address(registry), address(verificationRegistry), address(this));
        _registerModule(SLOT, address(audits));
        uint32 role = registry.ROLE_STATE_WITNESS();
        _addAuditor(auditorA, role);
        _addAuditor(auditorB, role);
        _addAuditor(auditorC, role);
    }

    // ── fixtures ─────────────────────────────────────────────────────

    function _singleReport(uint256 agentId, uint16 shareBps)
        private
        pure
        returns (AntseedCaptiveBaseAudits.CaptiveReport[] memory list)
    {
        list = new AntseedCaptiveBaseAudits.CaptiveReport[](1);
        list[0] = AntseedCaptiveBaseAudits.CaptiveReport(agentId, shareBps);
    }

    function _submit(address auditor, uint256 epoch, uint256 agentId, uint16 shareBps) private {
        vm.prank(auditor);
        audits.submitCaptiveAudit(epoch, EVIDENCE, URI, _singleReport(agentId, shareBps));
    }

    /// @dev Both auditors A and B report `AGENT` as captive in `epoch`, reaching quorum.
    function _confirmHit(uint256 epoch) private returns (AntseedCaptiveBaseAudits.CaptiveRecord memory) {
        _submit(auditorA, epoch, AGENT, uint16(BPS));
        _submit(auditorB, epoch, AGENT, uint16(BPS));
        return audits.recordAt(epoch, AGENT);
    }

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return audits.liveEffect(AGENT);
    }

    function _defaultParams() private pure returns (AntseedCaptiveBaseAudits.CaptiveParams memory) {
        return AntseedCaptiveBaseAudits.CaptiveParams({
            requiredReports: 2,
            windowEpochs: 4,
            requiredWindowCount: 2,
            validityEpochs: 2,
            probationLookbackEpochs: 4,
            moderateSellerCapBps: 6_400,
            severeSellerCapBps: 0
        });
    }

    // ── defaults ─────────────────────────────────────────────────────

    function test_defaults() public view {
        (
            uint8 requiredReports,
            uint8 windowEpochs,
            uint8 requiredWindow,
            uint8 validity,
            uint8 lookback,
            uint16 moderate,
            uint16 severe
        ) = audits.params();
        assertEq(requiredReports, 2);
        assertEq(windowEpochs, 4);
        assertEq(requiredWindow, 2);
        assertEq(validity, 2);
        assertEq(lookback, 4);
        assertEq(moderate, 6_400);
        assertEq(severe, 0);
    }

    // ── quorum & batching ────────────────────────────────────────────

    function test_singleReportWaitsForQuorum() public {
        _submit(auditorA, AUDITED, AGENT, 9_500);
        bytes32 key9500 = audits.reportKey(AUDITED, AGENT, 9_500);
        assertEq(audits.reportCount(key9500), 1);
        assertFalse(audits.confirmed(key9500));
        assertTrue(audits.hasReported(AUDITED, AGENT, auditorA));
        assertFalse(audits.hasReported(AUDITED, AGENT, auditorB));
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit, "one auditor alone records nothing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0);

        // A different captiveShareBps does not reach consensus with auditorA.
        _submit(auditorB, AUDITED, AGENT, 9_400);
        bytes32 key9400 = audits.reportKey(AUDITED, AGENT, 9_400);
        assertEq(audits.reportCount(key9400), 1);
        assertFalse(audits.confirmed(key9500));
        assertFalse(audits.confirmed(key9400));
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit, "disagreeing share numbers never reach quorum");

        // A third distinct auditor matching auditorA's exact captiveShareBps confirms consensus.
        _submit(auditorC, AUDITED, AGENT, 9_500);
        assertTrue(audits.confirmed(key9500));
        assertEq(audits.reportCount(key9500), 2);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = audits.recordAt(AUDITED, AGENT);
        assertTrue(record.captiveHit);
        assertFalse(record.penalized);
        assertEq(record.captiveShareBps, 9_500);

        // A fourth auditor matching the same number logs its report without reverting or re-applying.
        address auditorD = address(0xA004);
        _addAuditor(auditorD, registry.ROLE_STATE_WITNESS());
        _submit(auditorD, AUDITED, AGENT, 9_500);
        assertEq(audits.reportCount(key9500), 3);
        assertEq(audits.recordAt(AUDITED, AGENT).captiveShareBps, 9_500);
    }

    function test_batchSubmissionCoversMultipleAgents() public {
        AntseedCaptiveBaseAudits.CaptiveReport[] memory batch = new AntseedCaptiveBaseAudits.CaptiveReport[](2);
        batch[0] = AntseedCaptiveBaseAudits.CaptiveReport(AGENT, 9_200);
        batch[1] = AntseedCaptiveBaseAudits.CaptiveReport(AGENT_2, 9_800);

        vm.prank(auditorA);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, URI, batch);
        vm.prank(auditorB);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, URI, batch);

        assertTrue(audits.recordAt(AUDITED, AGENT).captiveHit);
        assertEq(audits.recordAt(AUDITED, AGENT).captiveShareBps, 9_200);
        assertTrue(audits.recordAt(AUDITED, AGENT_2).captiveHit);
        assertEq(audits.recordAt(AUDITED, AGENT_2).captiveShareBps, 9_800);
    }

    function test_revokingAuditorDropsPendingReports() public {
        _submit(auditorA, AUDITED, AGENT, 9_500);
        bytes32 oldKey = audits.reportKey(AUDITED, AGENT, 9_500);
        assertEq(audits.reportCount(oldKey), 1);

        // Revoking any role bumps the registry revocation nonce, starting a fresh round.
        registry.setAuditorRoles(auditorC, 0);
        bytes32 newKey = audits.reportKey(AUDITED, AGENT, 9_500);
        assertTrue(newKey != oldKey);
        assertEq(audits.reportCount(newKey), 0);
        assertFalse(audits.hasReported(AUDITED, AGENT, auditorA));

        // Auditor B alone now does not complete the invalidated pending report.
        _submit(auditorB, AUDITED, AGENT, 9_500);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);
        // Auditor A can report again in the new round to reach quorum.
        _submit(auditorA, AUDITED, AGENT, 9_500);
        assertTrue(audits.recordAt(AUDITED, AGENT).captiveHit);
    }

    function test_epochScopedRosterSurvivesBackendSwap() public {
        MockAuditorBackend backend = new MockAuditorBackend(address(gate));
        address nextAuditorA = address(0xB001);
        address nextAuditorB = address(0xB002);
        uint32 role = registry.ROLE_STATE_WITNESS();
        backend.setRoles(nextAuditorA, role);
        backend.setRoles(nextAuditorB, role);
        registry.setBackend(address(backend));

        // Move into NOW_EPOCH + 1 where the new backend owns the roster.
        _enterEpoch(NOW_EPOCH + 1, 100);
        // Epoch AUDITED (before swap) still authenticates built-in auditors, not backend ones.
        vm.prank(nextAuditorA);
        vm.expectRevert(AntseedCaptiveBaseAudits.NotAuditor.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, URI, _singleReport(AGENT, 9_500));
        _confirmHit(AUDITED);
        assertTrue(audits.recordAt(AUDITED, AGENT).captiveHit);

        // Move into NOW_EPOCH + 2 so NOW_EPOCH + 1 is finished and uses the backend roster.
        _enterEpoch(NOW_EPOCH + 2, 100);
        vm.prank(auditorA);
        vm.expectRevert(AntseedCaptiveBaseAudits.NotAuditor.selector);
        audits.submitCaptiveAudit(NOW_EPOCH + 1, EVIDENCE, URI, _singleReport(AGENT, 9_500));
        _submit(nextAuditorA, NOW_EPOCH + 1, AGENT, 9_500);
        _submit(nextAuditorB, NOW_EPOCH + 1, AGENT, 9_500);
        assertTrue(audits.recordAt(NOW_EPOCH + 1, AGENT).penalized);
    }

    // ── window & escalation ──────────────────────────────────────────

    function test_singleHitIsNotAPenalty() public {
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertTrue(record.captiveHit);
        assertFalse(record.penalized);
        assertEq(record.captiveShareBps, BPS);
        assertEq(_effect().sellerCapBps, BPS, "a hit alone changes nothing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "and marks nothing");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
    }

    function test_twoHitsInWindowPenalizeModerately() public {
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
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
        _confirmHit(AUDITED - 4);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertFalse(record.penalized);
    }

    /// @dev An earlier captive-base penalty costs standing in the next epoch, so a repeat penalty in
    ///      the lookback is severe.
    function test_priorPenaltyMakesTheNextPenaltySevere() public {
        _confirmHit(AUDITED - 3);
        AntseedCaptiveBaseAudits.CaptiveRecord memory first = _confirmHit(AUDITED - 2);
        assertTrue(first.penalized);
        assertFalse(first.severe, "nothing disqualified the agent before it");
        assertTrue(verificationRegistry.isDisqualifiedAt(AUDITED - 1, AGENT));
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertTrue(record.penalized);
        assertTrue(record.severe, "escalated by the earlier penalty");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 0);
        assertEq(e.buyerCapBps, 0);
    }

    /// @dev Another module's disqualification within the lookback escalates a captive penalty to severe.
    function test_recentDisqualificationEscalatesWithinTheLookback() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifiedAt(AUDITED - 3, true);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertTrue(record.severe, "AUDITED - 3 is the oldest epoch of the lookback");
        assertEq(_effect().sellerCapBps, 0);
        assertEq(_effect().buyerCapBps, 0);
    }

    function test_disqualificationBeforeTheLookbackDoesNotEscalate() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifiedAt(AUDITED - 4, true);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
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
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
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
        _confirmHit(AUDITED - 4);
        record = _confirmHit(AUDITED - 3);
        assertTrue(record.penalized);
        assertFalse(record.severe, "a lookback of 0 never escalates");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_reportValidation() public {
        // Non-auditor or wrong role.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.NotAuditor.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, URI, _singleReport(AGENT, 9_500));

        address kbfOnly = address(0x7BF1);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedCaptiveBaseAudits.NotAuditor.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, URI, _singleReport(AGENT, 9_500));

        vm.startPrank(auditorA);
        // Running or future epoch.
        vm.expectRevert(AntseedCaptiveBaseAudits.EpochNotFinished.selector);
        audits.submitCaptiveAudit(NOW_EPOCH, EVIDENCE, URI, _singleReport(AGENT, 9_500));
        // Zero evidence hash.
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.submitCaptiveAudit(AUDITED, bytes32(0), URI, _singleReport(AGENT, 9_500));
        // Bad evidence URI.
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "http://bad", _singleReport(AGENT, 9_500));
        // Empty or oversized batch.
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", new AntseedCaptiveBaseAudits.CaptiveReport[](0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", new AntseedCaptiveBaseAudits.CaptiveReport[](65));
        // Unknown agent (0).
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", _singleReport(0, 9_500));
        // Share must be in 1..10,000 bps.
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", _singleReport(AGENT, 0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", _singleReport(AGENT, 10_001));

        // Duplicate agent inside one batch.
        AntseedCaptiveBaseAudits.CaptiveReport[] memory dup = new AntseedCaptiveBaseAudits.CaptiveReport[](2);
        dup[0] = AntseedCaptiveBaseAudits.CaptiveReport(AGENT, 9_500);
        dup[1] = AntseedCaptiveBaseAudits.CaptiveReport(AGENT, 9_400);
        vm.expectRevert(AntseedCaptiveBaseAudits.AlreadyReported.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", dup);

        // Duplicate report in a second tx (even with a different shareBps).
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", _singleReport(AGENT, 9_500));
        vm.expectRevert(AntseedCaptiveBaseAudits.AlreadyReported.selector);
        audits.submitCaptiveAudit(AUDITED, EVIDENCE, "", _singleReport(AGENT, 9_400));
        vm.stopPrank();
    }

    // ── reevaluate & F6 claim finality ───────────────────────────────

    function test_reevaluateUpgradesOutOfOrderHitsAndDisqualificationsBeforeClaimable() public {
        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));

        // Epoch AUDITED confirmed first: only 1 hit so far.
        _confirmHit(AUDITED);
        assertFalse(audits.recordAt(AUDITED, AGENT).penalized);

        // Earlier epoch AUDITED - 1 confirmed second.
        _confirmHit(AUDITED - 1);
        // Anyone can reevaluate AUDITED before claimability to upgrade hit -> moderate.
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory upgraded, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertTrue(upgraded.penalized);
        assertFalse(upgraded.severe);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);

        // Disqualification lands before claimability: reevaluate upgrades moderate -> severe.
        otherModule.setDisqualifiedAt(AUDITED, true);
        vm.prank(anyone);
        (upgraded, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertTrue(upgraded.severe);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);

        // Clearing disqualification never weakens an already stored severe record.
        otherModule.setDisqualifiedAt(AUDITED, false);
        vm.prank(anyone);
        (, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "a weaker evaluation never replaces");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
    }

    function test_f6_penaltyOfAClaimableEpochNeverCutsItsClaim() public {
        _confirmHit(AUDITED - 2);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED - 1);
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
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        _enterEpoch(NOW_EPOCH + 1, 0);
        otherModule.setDisqualifiedAt(AUDITED, true);

        (, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "the epoch is claimable");

        // Even after a params bump, confirming again on a claimable epoch never replaces its record.
        audits.setParams(_defaultParams());
        _confirmHit(AUDITED);
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400);
    }

    function test_clearRecordResetsPendingReportsAndRespectsFinality() public {
        // Pending report dropped by clearRecord.
        _submit(auditorA, AUDITED, AGENT, 9_500);
        audits.clearRecord(AUDITED, AGENT);
        assertEq(audits.clearRound(AUDITED, AGENT), 1);
        _submit(auditorB, AUDITED, AGENT, 9_500);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit, "old pending report no longer counts");

        // Clear a recorded penalty before claimability.
        _confirmHit(AUDITED - 1);
        _submit(auditorA, AUDITED, AGENT, 9_500);
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized);
        audits.clearRecord(AUDITED, AGENT);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);

        // Clear after claimability keeps claim cut, drops live effect, hit and standing.
        _confirmHit(AUDITED);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, AGENT);
        assertTrue(audits.recordCleared(AUDITED, AGENT));
        assertTrue(audits.recordAt(AUDITED, AGENT).penalized, "kept for the claim cut");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 6_400);
        assertFalse(audits.latestPenalty(AGENT).penalized);
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 1);

        vm.prank(anyone);
        vm.expectRevert();
        audits.clearRecord(AUDITED, AGENT);
    }

    function test_clearRecordOnEmptyClaimableEpochDoesNotPoisonFutureAudit() public {
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        audits.clearRecord(AUDITED - 1, AGENT);
        assertFalse(audits.recordCleared(AUDITED - 1, AGENT), "no record to clear");
        _confirmHit(AUDITED - 1);
        assertEq(audits.hitsInWindow(AUDITED - 1, AGENT, 4), 1);
    }

    function test_penaltyCostsStanding() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertTrue(verificationRegistry.isDisqualifiedAt(NOW_EPOCH, AGENT));
        assertFalse(audits.disqualifiesStandingAt(AGENT, AUDITED), "never the audited epoch itself");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH + 1), "expired after validityEpochs");
    }

    // ── params ───────────────────────────────────────────────────────

    function test_paramsChangeVoidsPendingReportsAndLivePenalties() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        _submit(auditorA, AUDITED - 2, AGENT, 9_500);
        audits.setParams(_defaultParams());

        // Pending report from before params change no longer completes quorum.
        _submit(auditorB, AUDITED - 2, AGENT, 9_500);
        assertFalse(audits.recordAt(AUDITED - 2, AGENT).captiveHit);

        assertEq(_effect().sellerCapBps, BPS, "a penalty under older rules stops counting");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 6_400, "the claim cut stays as recorded");
        assertEq(audits.epochEffect(AGENT, AUDITED).buyerCapBps, 6_400, "the buyer cap stays fixed with seller cap");
    }

    function test_paramsValidation() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.requiredReports = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.requiredReports = 6;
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
        new AntseedCaptiveBaseAudits(address(otherRegistry), address(verificationRegistry), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedCaptiveBaseAudits(address(0x1234), address(verificationRegistry), address(this));
    }
}
