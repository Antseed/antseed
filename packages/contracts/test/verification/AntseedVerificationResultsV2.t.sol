// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { IAntseedVerificationResultsV2 } from "../../interfaces/IAntseedVerificationResultsV2.sol";
import { AntseedVerificationResultsV2 } from "../../verification/AntseedVerificationResultsV2.sol";
import { EpochBoundaryLib } from "../../verification/EpochBoundaryLib.sol";
import { ActivityTestBase, TestHeaders } from "./ActivityTestBase.sol";

contract AntseedVerificationResultsV2Test is ActivityTestBase {
    uint8 private constant CAPTIVE = 0;
    uint8 private constant CANARY = 1;
    uint8 private constant ESTABLISHED = 2;
    uint256 private constant AGENT = 7;
    uint256 private constant EPOCH = 10;

    IAntseedVerificationResultsV2.VerdictKind private constant GOOD = IAntseedVerificationResultsV2.VerdictKind.GOOD;
    IAntseedVerificationResultsV2.VerdictKind private constant BAD = IAntseedVerificationResultsV2.VerdictKind.BAD;
    IAntseedVerificationResultsV2.VerdictKind private constant EVIDENCE = IAntseedVerificationResultsV2.VerdictKind.EVIDENCE;

    address private stateSubmitter = address(0x5717E);
    address private quorumSubmitter = address(0x0904);

    function setUp() public {
        _deployResults();
        _enterEpoch(EPOCH, 1_000);

        IAntseedVerificationResultsV2.ModuleConfig memory captive =
            _module(IAntseedVerificationResultsV2.AuditKind.STATE, stateSubmitter);
        captive.disqualifiesStanding = true;
        captive.zeroesCaptiveBuyerOnBad = true;
        results.setModule(CAPTIVE, captive);

        IAntseedVerificationResultsV2.ModuleConfig memory canary =
            _module(IAntseedVerificationResultsV2.AuditKind.QUORUM, quorumSubmitter);
        canary.zeroesSellerOnBad = true;
        canary.zeroesCaptiveBuyerOnBad = true;
        canary.validityEpochs = 1;
        results.setModule(CANARY, canary);

        results.setModule(ESTABLISHED, _module(IAntseedVerificationResultsV2.AuditKind.STATE, stateSubmitter));
    }

    /// @dev The multipliers the retired activity-only policy applied, rebuilt from the assessment, so
    ///      the activity rules are checked exactly as before.
    function _activity(uint256 agentId, bool external_) private view returns (uint16 s, uint16 b) {
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(agentId);
        if (a.hasActivityBad) {
            s = a.zeroesSeller ? 0 : uint16(BPS - a.sellerPenaltyBps);
            if (external_) b = uint16(BPS);
            else b = a.zeroesCaptiveBuyer ? 0 : uint16(BPS - a.captivePenaltyBps);
        } else if (external_) {
            s = uint16(BPS + a.activityGoodBonusBps);
            b = s;
        } else {
            s = uint16(BPS);
            b = s;
        }
    }

    // ── wiring and admin ─────────────────────────────────────────────

    function test_defaults() public view {
        assertEq(address(results.emissionsGate()), address(gate));
        assertEq(results.genesis(), GENESIS);
        assertEq(results.epochDuration(), EPOCH_DURATION);
        assertEq(results.currentEpoch(), EPOCH);
        assertEq(results.minStandingStake(), 25_000e18);
        assertEq(results.standingLookbackEpochs(), 4);
        assertEq(results.standingMinActiveEpochs(), 3);
        assertEq(results.standingMinEpochPoints(), 100e6);
        assertEq(results.probationEpochs(), 4);
        assertEq(results.maxGoodBonusBps(), 2_000);
        assertEq(results.moduleConfig(CAPTIVE).configVersion, 1);
    }

    function test_setModule_bumpsVersionAndIgnoresPassedVersion() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(CAPTIVE);
        config.configVersion = 999;
        config.ruleHash = keccak256("new rule");
        results.setModule(CAPTIVE, config);
        assertEq(results.moduleConfig(CAPTIVE).configVersion, 2);
        results.setModuleEnabled(CAPTIVE, false);
        assertEq(results.moduleConfig(CAPTIVE).configVersion, 3);
        assertFalse(results.moduleConfig(CAPTIVE).enabled);
    }

    function test_setModule_validates() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(1));
        config.validityEpochs = 0;
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setModule(3, config);
        config.validityEpochs = 53;
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setModule(3, config);
        config.validityEpochs = 2;
        config.maxTier = 8;
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setModule(3, config);
        config.maxTier = 3;
        config.escalateTier = 4;
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setModule(3, config);
        config.escalateTier = 2;
        config.submitter = address(0);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidAddress.selector);
        results.setModule(3, config);
        config.submitter = address(1);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidModule.selector);
        results.setModule(16, config);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidModule.selector);
        results.setModuleEnabled(5, true);
    }

    function test_onlyOwnerAdmin() public {
        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        results.setModule(3, _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(1)));
        vm.expectRevert();
        results.setStandingParams(1, 4, 3, 1);
        vm.expectRevert();
        results.clearActivityVerdict(EPOCH, AGENT, CAPTIVE);
        vm.stopPrank();
    }

    // ── recording ────────────────────────────────────────────────────

    function test_record_onlySubmitterOfEnabledModule() public {
        vm.expectRevert(AntseedVerificationResultsV2.NotSubmitter.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));

        vm.prank(stateSubmitter);
        vm.expectRevert(AntseedVerificationResultsV2.NotSubmitter.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));

        results.setModuleEnabled(CAPTIVE, false);
        vm.prank(stateSubmitter);
        vm.expectRevert(AntseedVerificationResultsV2.ModuleDisabled.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
    }

    function test_record_validatesInput() public {
        vm.startPrank(stateSubmitter);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, IAntseedVerificationResultsV2.VerdictKind.NONE, 1, bytes32(0));
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordActivityVerdict(EPOCH, 0, CAPTIVE, BAD, 1, bytes32(0));
        vm.expectRevert(AntseedVerificationResultsV2.InvalidTier.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 0, bytes32(0));
        vm.expectRevert(AntseedVerificationResultsV2.InvalidTier.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 4, bytes32(0));
        vm.expectRevert(AntseedVerificationResultsV2.FutureEpoch.selector);
        results.recordActivityVerdict(EPOCH + 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0)), "evidence takes tier 0");
        vm.stopPrank();
    }

    function test_record_storesPackedVerdictAndEvidence() public {
        vm.prank(stateSubmitter);
        assertTrue(results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, keccak256("evidence")));
        IAntseedVerificationResultsV2.StoredVerdict memory stored = results.verdictAt(EPOCH - 1, AGENT, CAPTIVE);
        assertEq(uint8(stored.verdict), uint8(BAD));
        assertEq(stored.tier, 1);
        assertEq(stored.configVersion, 1);
        assertEq(stored.auditedEpoch, EPOCH - 1);
        assertEq(stored.validUntilEpoch, EPOCH + 1);
        assertEq(results.evidenceHashAt(EPOCH - 1, AGENT, CAPTIVE), keccak256("evidence"));
        assertEq(results.agentModuleMask(AGENT), 1 << CAPTIVE);
        assertEq(results.latestVerdict(AGENT, CAPTIVE).auditedEpoch, EPOCH - 1);
    }

    function test_record_replacementRules() public {
        vm.startPrank(stateSubmitter);
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 1, bytes32(0)));
        assertFalse(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 1, bytes32(0)), "same tier is a no-op");
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0)), "tier upgrade");
        assertFalse(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 2, bytes32(0)), "no downgrade");
        assertFalse(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, EVIDENCE, 0, bytes32(0)), "evidence never replaces");
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 1, bytes32(0)), "BAD replaces GOOD");
        assertFalse(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0)), "GOOD never replaces BAD");
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 2, bytes32(0)), "BAD tier upgrade");

        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0)));
        assertTrue(results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0)), "BAD replaces EVIDENCE");
        vm.stopPrank();
        assertEq(results.agentModuleMask(AGENT), (1 << CAPTIVE) | (1 << ESTABLISHED));
    }

    function test_record_evidenceDoesNotTouchHotPath() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0));
        assertEq(results.agentModuleMask(AGENT), 0);
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, BPS);
        assertEq(b, BPS);
    }

    function test_record_olderEpochDoesNotOverrideLatest() public {
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 2, bytes32(0));
        results.recordActivityVerdict(EPOCH - 1, AGENT, ESTABLISHED, BAD, 1, bytes32(0));
        vm.stopPrank();
        assertEq(uint8(results.latestVerdict(AGENT, ESTABLISHED).verdict), uint8(GOOD));
        assertEq(uint8(results.verdictAt(EPOCH - 1, AGENT, ESTABLISHED).verdict), uint8(BAD));
    }

    function test_record_paused() public {
        results.pause();
        vm.prank(stateSubmitter);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
    }

    // ── multiplier ───────────────────────────────────────────────────

    function test_activity_cleanAgentIsNeutral() public view {
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, BPS);
        assertEq(b, BPS);
        (s, b) = _activity(AGENT, true);
        assertEq(s, BPS);
        assertEq(b, BPS);
    }

    function test_assessment_cleanAgentIsOneStorageRead() public {
        vm.record();
        results.verificationAssessment(AGENT);
        (bytes32[] memory reads,) = vm.accesses(address(results));
        assertEq(reads.length, 1, "the packed model expiry and module mask");
    }

    function test_activity_moderateBadCutsSellerAndCaptiveBuyerOnly() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, BPS - 3_600, "seller cut");
        assertEq(b, BPS - 3_600, "captive buyer cut");
        (s, b) = _activity(AGENT, true);
        assertEq(s, BPS - 3_600);
        assertEq(b, BPS, "a buyer spending elsewhere is unharmed");
    }

    function test_activity_escalatedBadZeroesSellerAndCaptiveBuyer() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
        (s, b) = _activity(AGENT, true);
        assertEq(s, 0);
        assertEq(b, BPS);
    }

    function test_activity_zeroingModuleBadIsSevereAtTierOne() public {
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_activity_severeWithoutCaptiveZeroingKeepsModeratePenaltyForBuyer() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(CANARY);
        config.zeroesCaptiveBuyerOnBad = false;
        config.escalateTier = 0;
        results.setModule(CANARY, config);
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, 0);
        assertEq(b, BPS - 3_600);
    }

    function test_activity_goodBonusOnlyForBuyersSpendingElsewhere() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, ESTABLISHED, GOOD, 2, bytes32(0));
        (uint16 s, uint16 b) = _activity(AGENT, true);
        assertEq(s, BPS + 600);
        assertEq(b, BPS + 600);
        (s, b) = _activity(AGENT, false);
        assertEq(s, BPS, "captive farmers stay neutral");
        assertEq(b, BPS);
    }

    function test_activity_goodBonusCapped() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(ESTABLISHED);
        config.goodBpsPerTier = 1_000;
        results.setModule(ESTABLISHED, config);
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0));
        (uint16 s,) = _activity(AGENT, true);
        assertEq(s, BPS + 2_000);
    }

    function test_activity_badOverridesGood() public {
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0));
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        (uint16 s, uint16 b) = _activity(AGENT, true);
        assertEq(s, BPS - 3_600);
        assertEq(b, BPS);
    }

    function test_activity_configChangeInvalidatesInstantly() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint16 s,) = _activity(AGENT, false);
        assertEq(s, 0);
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(CAPTIVE);
        config.ruleHash = keccak256("rule v2");
        results.setModule(CAPTIVE, config);
        (s,) = _activity(AGENT, false);
        assertEq(s, BPS, "old-config verdict no longer counts");
    }

    function test_activity_disabledModuleStopsCounting() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        results.setModuleEnabled(CAPTIVE, false);
        (uint16 s,) = _activity(AGENT, false);
        assertEq(s, BPS);
    }

    function test_activity_expires() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        _enterEpoch(EPOCH + 1, 0);
        (uint16 s,) = _activity(AGENT, false);
        assertEq(s, BPS - 3_600, "still live in validUntil - 1");
        _enterEpoch(EPOCH + 2, 0);
        (s,) = _activity(AGENT, false);
        assertEq(s, BPS, "expired at validUntilEpoch");
    }

    function test_activity_stacksModeratePenaltiesToFloor() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(ESTABLISHED);
        config.badPenaltyBps = 8_000;
        config.escalateTier = 0;
        results.setModule(ESTABLISHED, config);
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 1, bytes32(0));
        vm.stopPrank();
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    // ── probation and windows ────────────────────────────────────────

    function test_probation_onSevereBadOnly() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(results.isOnProbation(EPOCH + 1, AGENT), "moderate BAD sets no probation");

        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint64 from, uint64 until) = results.probationOf(AGENT);
        assertEq(from, EPOCH + 1);
        assertEq(until, EPOCH + 2 + 4, "validUntil + probationEpochs");
        assertFalse(results.isOnProbation(EPOCH, AGENT));
        assertTrue(results.isOnProbation(EPOCH + 1, AGENT));
        assertTrue(results.isOnProbation(EPOCH + 5, AGENT));
        assertFalse(results.isOnProbation(EPOCH + 6, AGENT));

        results.clearProbation(AGENT);
        assertFalse(results.isOnProbation(EPOCH + 1, AGENT));
    }

    function test_probation_extends() public {
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH - 2, AGENT, CANARY, BAD, 1, bytes32(0));
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint64 from, uint64 until) = results.probationOf(AGENT);
        assertEq(from, EPOCH - 1);
        assertEq(until, EPOCH + 1 + 4);
    }

    function test_windowCounts() public {
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 3, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0));
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        results.recordActivityVerdict(EPOCH - 5, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        assertEq(results.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 4), 2);
        assertEq(results.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 6), 3);
        assertEq(results.badOrEvidenceCountInWindow(2, AGENT, CAPTIVE, 8), 0, "window clamps at epoch 0");
        assertEq(results.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 0), 0);

        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(CAPTIVE);
        results.setModule(CAPTIVE, config);
        assertEq(results.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 6), 0, "old config verdicts drop out");
    }

    // ── standing ─────────────────────────────────────────────────────

    function test_goodStanding_requiresStakeAndActivity() public {
        assertFalse(results.isInGoodStanding(EPOCH, AGENT), "no stake");
        pools.setFlatStake(AGENT, 25_000e18);
        assertFalse(results.isInGoodStanding(EPOCH, AGENT), "no activity");
        accounting.setAgentEpochPoints(EPOCH, AGENT, 100e6);
        accounting.setAgentEpochPoints(EPOCH - 1, AGENT, 100e6);
        assertFalse(results.isInGoodStanding(EPOCH, AGENT), "2 of 4 active epochs");
        accounting.setAgentEpochPoints(EPOCH - 3, AGENT, 100e6);
        assertTrue(results.isInGoodStanding(EPOCH, AGENT), "3 of 4");
        accounting.setAgentEpochPoints(EPOCH - 4, AGENT, 100e6);
        accounting.setAgentEpochPoints(EPOCH - 3, AGENT, 0);
        assertFalse(results.isInGoodStanding(EPOCH, AGENT), "epoch - 4 is outside the lookback");
        pools.setFlatStake(AGENT, 25_000e18 - 1);
        accounting.setAgentEpochPoints(EPOCH - 2, AGENT, 100e6);
        assertFalse(results.isInGoodStanding(EPOCH, AGENT), "below min stake");
    }

    function test_goodStanding_earlyEpochsDoNotUnderflow() public {
        pools.setFlatStake(AGENT, 25_000e18);
        accounting.setAgentEpochPoints(0, AGENT, 100e6);
        accounting.setAgentEpochPoints(1, AGENT, 100e6);
        assertFalse(results.isInGoodStanding(1, AGENT));
        accounting.setAgentEpochPoints(2, AGENT, 100e6);
        assertTrue(results.isInGoodStanding(2, AGENT));
        assertFalse(results.isInGoodStanding(0, AGENT));
    }

    function test_goodStanding_revertingPoolsMeansNotGood() public {
        _makeGoodStanding(AGENT, EPOCH);
        pools.setReverts(true);
        assertFalse(results.isInGoodStanding(EPOCH, AGENT));
    }

    function test_goodStanding_lostOnPreviousEpochDisqualifyingBad() public {
        _makeGoodStanding(AGENT, EPOCH);
        assertTrue(results.isInGoodStanding(EPOCH, AGENT));
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(results.isInGoodStanding(EPOCH, AGENT));
        assertTrue(results.isInGoodStanding(EPOCH - 1, AGENT), "a BAD about epoch e never costs standing at e");
    }

    function test_goodStanding_nonDisqualifyingModuleKeepsStanding() public {
        _makeGoodStanding(AGENT, EPOCH);
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CANARY, BAD, 1, bytes32(0));
        assertTrue(results.isInGoodStanding(EPOCH, AGENT));
    }

    function test_setStandingParams() public {
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setStandingParams(1, 0, 0, 1);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setStandingParams(1, 4, 5, 1);
        results.setStandingParams(1e18, 2, 1, 1);
        pools.setFlatStake(AGENT, 1e18);
        accounting.setAgentEpochPoints(EPOCH - 1, AGENT, 1);
        assertTrue(results.isInGoodStanding(EPOCH, AGENT));
    }

    // ── claim gate ───────────────────────────────────────────────────

    function test_claimGate() public {
        assertFalse(results.claimableAt(EPOCH - 1), "audits of the previous epoch still run");
        assertTrue(results.claimableAt(EPOCH - 2));
        assertEq(results.agentClaimBps(AGENT, EPOCH - 1), BPS);

        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertEq(results.agentClaimBps(AGENT, EPOCH - 1), BPS - 3_600);
        assertEq(results.agentClaimBps(AGENT, EPOCH - 2), BPS, "other epochs untouched");
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        assertEq(results.agentClaimBps(AGENT, EPOCH - 1), 0);

        uint256[] memory penalized = results.penalizedAgents(EPOCH - 1);
        assertEq(penalized.length, 1, "listed once");
        assertEq(penalized[0], AGENT);
    }

    function test_penalizedListCapped() public {
        vm.startPrank(stateSubmitter);
        for (uint256 agent = 1; agent <= 33; ++agent) {
            results.recordActivityVerdict(EPOCH, agent, CAPTIVE, BAD, 1, bytes32(0));
        }
        vm.stopPrank();
        assertEq(results.penalizedAgents(EPOCH).length, 32);
    }

    // ── clearing ─────────────────────────────────────────────────────

    function test_clearVerdict() public {
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, keccak256("e"));
        results.clearActivityVerdict(EPOCH, AGENT, CAPTIVE);
        assertEq(uint8(results.verdictAt(EPOCH, AGENT, CAPTIVE).verdict), 0);
        assertEq(results.evidenceHashAt(EPOCH, AGENT, CAPTIVE), bytes32(0));
        assertEq(results.agentModuleMask(AGENT), 0);
        (uint16 s,) = _activity(AGENT, false);
        assertEq(s, BPS);
    }

    // ── epoch boundaries ─────────────────────────────────────────────

    function test_epochBoundary_recordIdempotentAndConflict() public {
        bytes32 hash = _recordBoundary(EPOCH);
        uint64 startBlock = results.epochStartBlock(EPOCH);
        assertEq(startBlock, 1_000 + EPOCH * 100);
        assertEq(results.epochStartBlockHash(EPOCH), hash);

        // Same block again: no-op.
        uint256 start = results.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256(abi.encode("parent", EPOCH)), startBlock - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), startBlock, start);
        results.recordEpochStartBlock(EPOCH, first, previous);

        // A later block that also straddles (same timestamp trick impossible): a different
        // block with a later timestamp is rejected as a conflict when proven canonical.
        bytes memory prev2 = TestHeaders.header(keccak256("x"), startBlock, start - 1);
        bytes memory first2 = TestHeaders.header(keccak256(prev2), startBlock + 1, start + 1);
        vm.roll(startBlock + 10);
        vm.setBlockhash(startBlock + 1, keccak256(first2));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedVerificationResultsV2.EpochStartBlockConflict.selector, EPOCH, startBlock)
        );
        results.recordEpochStartBlock(EPOCH, first2, prev2);
    }

    function test_epochPeriod() public {
        _recordBoundary(EPOCH - 1);
        (uint64 startBlock, uint64 endBlock) = results.epochPeriod(EPOCH - 1);
        assertEq(startBlock, 1_000 + (EPOCH - 1) * 100);
        assertEq(endBlock, 0, "open until the next start is recorded");
        _recordBoundary(EPOCH);
        (startBlock, endBlock) = results.epochPeriod(EPOCH - 1);
        assertEq(endBlock, 1_000 + EPOCH * 100 - 1);
    }

    function test_epochBoundary_rejectsWrongEpoch() public {
        uint256 start = results.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256("p"), 4_999, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), 5_000, start);
        vm.roll(5_010);
        vm.setBlockhash(5_000, keccak256(first));
        vm.expectRevert(
            abi.encodeWithSelector(EpochBoundaryLib.NotEpochBoundary.selector, results.epochStartTime(EPOCH + 1))
        );
        results.recordEpochStartBlock(EPOCH + 1, first, previous);
    }

    // ── review regressions ───────────────────────────────────────────

    function test_clearVerdict_keepsEarlierEpochHistory() public {
        _makeGoodStanding(AGENT, EPOCH);
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 2, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        results.recordActivityVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        results.clearActivityVerdict(EPOCH - 1, AGENT, CAPTIVE);

        assertEq(results.agentModuleMask(AGENT), 0, "the hot-path bit is cleared");
        assertEq(results.agentClaimBps(AGENT, EPOCH - 2), BPS - 3_600, "the earlier BAD still cuts its epoch");
        assertEq(results.agentClaimBps(AGENT, EPOCH - 1), BPS, "the cleared epoch is whole again");
        assertFalse(results.isInGoodStanding(EPOCH - 1, AGENT), "the earlier BAD still costs the next epoch");
        assertTrue(results.isInGoodStanding(EPOCH, AGENT));
    }

    function test_goodStanding_laterVerdictDoesNotRewriteHistory() public {
        IAntseedVerificationResultsV2.ModuleConfig memory captive = results.moduleConfig(CAPTIVE);
        captive.validityEpochs = 3;
        results.setModule(CAPTIVE, captive);
        _makeGoodStanding(AGENT, EPOCH);

        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 3, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(results.isInGoodStanding(EPOCH - 1, AGENT), "still live in EPOCH - 1");
        assertTrue(results.isInGoodStanding(EPOCH, AGENT), "expired in EPOCH");

        // A GOOD about a later epoch replaces the latest verdict, never the history.
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH - 2, AGENT, CAPTIVE, GOOD, 1, bytes32(0));
        assertFalse(results.isInGoodStanding(EPOCH - 1, AGENT), "the earlier epoch's standing does not flip");
    }

    function test_probation_backfillDoesNotBridgeGap() public {
        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint64 from, uint64 until) = results.probationOf(AGENT);
        assertEq(from, EPOCH + 1);
        assertEq(until, EPOCH + 1 + 4);

        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH - 9, AGENT, CANARY, BAD, 1, bytes32(0));
        (from, until) = results.probationOf(AGENT);
        assertEq(from, EPOCH + 1, "a disjoint older probation is not merged");
        assertEq(until, EPOCH + 1 + 4);
        assertFalse(results.isOnProbation(EPOCH - 1, AGENT), "the gap stays open");
    }

    function test_setModule_stateNeedsTwoEpochsOfValidity() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config =
            _module(IAntseedVerificationResultsV2.AuditKind.STATE, stateSubmitter);
        config.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.setModule(5, config);
        config.kind = IAntseedVerificationResultsV2.AuditKind.QUORUM;
        results.setModule(5, config);
    }

    function test_claimableAt_noOverflow() public view {
        assertFalse(results.claimableAt(type(uint256).max));
    }

    function test_epochBoundary_sameBlockDifferentHashConflicts() public {
        _recordBoundary(EPOCH);
        uint64 startBlock = results.epochStartBlock(EPOCH);
        uint256 start = results.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256("other parent"), startBlock - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), startBlock, start);
        vm.setBlockhash(startBlock, keccak256(first));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedVerificationResultsV2.EpochStartBlockConflict.selector, EPOCH, startBlock)
        );
        results.recordEpochStartBlock(EPOCH, first, previous);
    }

    function test_epochPeriod_ignoresNextStartNotAfterStart() public {
        _recordBoundary(EPOCH);
        // A next-epoch boundary at a lower block number (only possible with forged hashes).
        uint256 start = results.epochStartTime(EPOCH + 1);
        uint64 number = results.epochStartBlock(EPOCH) - 50;
        bytes memory previous = TestHeaders.header(keccak256("low parent"), number - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), number, start);
        vm.setBlockhash(number, keccak256(first));
        results.recordEpochStartBlock(EPOCH + 1, first, previous);
        (, uint64 endBlock) = results.epochPeriod(EPOCH);
        assertEq(endBlock, 0);
        (, endBlock) = results.epochPeriod(EPOCH - 5);
        assertEq(endBlock, 0, "an unrecorded start has no end");
    }

    // ── model scope ──────────────────────────────────────────────────

    bytes32 private constant SVC_A = keccak256("example-service-a");
    bytes32 private constant SVC_B = keccak256("example-service-b");
    bytes32 private constant MODEL = keccak256("example-model");
    IAntseedVerificationResultsV2.ModelVerdict private constant M_SAME = IAntseedVerificationResultsV2.ModelVerdict.SAME;
    IAntseedVerificationResultsV2.ModelVerdict private constant M_DIFF = IAntseedVerificationResultsV2.ModelVerdict.DIFF;
    IAntseedVerificationResultsV2.ModelVerdict private constant M_UNDET =
        IAntseedVerificationResultsV2.ModelVerdict.UNDETERMINED;

    /// @dev This test contract stands in for the KBF audit.
    function _asModelAudit() private {
        results.setModelAuditContract(address(this));
    }

    function _model(bytes32 service, IAntseedVerificationResultsV2.ModelVerdict verdict, uint256 validFor) private {
        results.recordModelVerdict(AGENT, service, MODEL, verdict, uint64(results.currentEpoch() + validFor));
    }

    function test_model_setAuditContract() public {
        vm.expectRevert(AntseedVerificationResultsV2.InvalidAddress.selector);
        results.setModelAuditContract(address(0x1234));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        results.setModelAuditContract(address(this));
        _asModelAudit();
        assertEq(results.modelAuditContract(), address(this));
    }

    function test_model_onlyModelAuditRecords() public {
        vm.expectRevert(AntseedVerificationResultsV2.NotModelAudit.selector);
        _model(SVC_A, M_SAME, 2);
        _asModelAudit();
        vm.prank(stateSubmitter);
        vm.expectRevert(AntseedVerificationResultsV2.NotModelAudit.selector);
        results.recordModelVerdict(AGENT, SVC_A, MODEL, M_SAME, uint64(EPOCH + 2));
    }

    function test_model_aclIsolation_modelAuditCannotWriteActivity() public {
        _asModelAudit();
        vm.expectRevert(AntseedVerificationResultsV2.NotSubmitter.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.expectRevert(AntseedVerificationResultsV2.NotSubmitter.selector);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
    }

    function test_model_validatesInput() public {
        _asModelAudit();
        uint64 until = uint64(EPOCH + 2);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(0, SVC_A, MODEL, M_SAME, until);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(AGENT, bytes32(0), MODEL, M_SAME, until);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(AGENT, SVC_A, bytes32(0), M_SAME, until);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(AGENT, SVC_A, MODEL, IAntseedVerificationResultsV2.ModelVerdict.NONE, until);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(AGENT, SVC_A, MODEL, M_SAME, uint64(EPOCH));
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.recordModelVerdict(AGENT, SVC_A, MODEL, M_SAME, uint64(EPOCH + 53));
        results.recordModelVerdict(AGENT, SVC_A, MODEL, M_SAME, uint64(EPOCH + 52));
    }

    function test_model_paused() public {
        _asModelAudit();
        results.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _model(SVC_A, M_SAME, 2);
    }

    function test_model_statusCountsAndExpiry() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 2);
        (uint32 same, uint32 diff) = results.modelStatus(AGENT);
        assertEq(same, 1);
        assertEq(diff, 0);
        assertTrue(results.isModelVerified(AGENT));
        assertEq(uint8(results.liveModelVerdict(AGENT, SVC_A)), uint8(M_SAME));
        IAntseedVerificationResultsV2.ModelServiceStatus memory status = results.serviceStatus(AGENT, SVC_A);
        assertEq(status.modelHash, MODEL);
        assertEq(status.epoch, EPOCH);
        assertEq(status.validUntilEpoch, EPOCH + 2);

        _model(SVC_B, M_DIFF, 1);
        (same, diff) = results.modelStatus(AGENT);
        assertEq(same, 1);
        assertEq(diff, 1);
        assertFalse(results.isModelVerified(AGENT), "a live DIFF blocks verified");

        _enterEpoch(EPOCH + 1, 0);
        (same, diff) = results.modelStatus(AGENT);
        assertEq(same, 1);
        assertEq(diff, 0, "the DIFF expired at its validUntilEpoch");
        assertEq(uint8(results.liveModelVerdict(AGENT, SVC_B)), 0);

        _enterEpoch(EPOCH + 2, 0);
        (same, diff) = results.modelStatus(AGENT);
        assertEq(same, 0);
        assertFalse(results.isModelVerified(AGENT));
    }

    function test_model_replacingAVerdictMovesItsCount() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 2);
        _model(SVC_A, M_DIFF, 2);
        (uint32 same, uint32 diff) = results.modelStatus(AGENT);
        assertEq(same, 0, "one service counts once");
        assertEq(diff, 1);
        _model(SVC_A, M_UNDET, 2);
        (same, diff) = results.modelStatus(AGENT);
        assertEq(same, 0);
        assertEq(diff, 0, "UNDETERMINED is not counted");
    }

    function test_model_diffChangesOnlyOnDiffMoves() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 2);
        assertEq(results.diffChanges(AGENT, SVC_A), 0);
        _model(SVC_A, M_DIFF, 2);
        assertEq(results.diffChanges(AGENT, SVC_A), 1, "SAME -> DIFF");
        _model(SVC_A, M_DIFF, 3);
        assertEq(results.diffChanges(AGENT, SVC_A), 1, "a DIFF extended is no move");
        _model(SVC_A, M_SAME, 2);
        assertEq(results.diffChanges(AGENT, SVC_A), 2, "DIFF -> SAME");
        _model(SVC_A, M_UNDET, 2);
        assertEq(results.diffChanges(AGENT, SVC_A), 2, "SAME -> UNDETERMINED");
    }

    function test_model_newModelHashResetsService() public {
        _asModelAudit();
        _model(SVC_A, M_DIFF, 2);
        results.recordModelVerdict(AGENT, SVC_A, keccak256("other-model"), M_SAME, uint64(EPOCH + 2));
        (uint32 same, uint32 diff) = results.modelStatus(AGENT);
        assertEq(same, 1);
        assertEq(diff, 0);
        assertEq(results.serviceStatus(AGENT, SVC_A).modelHash, keccak256("other-model"));
    }

    function test_model_sameVerdictAgainIsNoop() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 2);
        vm.recordLogs();
        _model(SVC_A, M_SAME, 2);
        assertEq(vm.getRecordedLogs().length, 0);
        (uint32 same,) = results.modelStatus(AGENT);
        assertEq(same, 1);
    }

    function test_model_clearServiceStatuses() public {
        _asModelAudit();
        _model(SVC_A, M_DIFF, 2);
        _model(SVC_B, M_SAME, 2);
        bytes32[] memory services = new bytes32[](2);
        services[0] = SVC_A;
        services[1] = SVC_B;

        vm.prank(address(0xBAD));
        vm.expectRevert();
        results.clearModelServiceStatuses(AGENT, services);
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.clearModelServiceStatuses(AGENT, new bytes32[](0));
        vm.expectRevert(AntseedVerificationResultsV2.InvalidValue.selector);
        results.clearModelServiceStatuses(AGENT, new bytes32[](65));

        results.clearModelServiceStatuses(AGENT, services);
        (uint32 same, uint32 diff) = results.modelStatus(AGENT);
        assertEq(same, 0);
        assertEq(diff, 0);
        assertEq(results.serviceClears(AGENT, SVC_A), 1);
        assertEq(results.serviceClears(AGENT, SVC_B), 1);
        assertEq(results.diffChanges(AGENT, SVC_A), 2, "set, then cleared");
        assertEq(uint8(results.serviceStatus(AGENT, SVC_A).verdict), 0);
    }

    function test_model_activityAndModelScopesIndependent() public {
        _asModelAudit();
        _model(SVC_A, M_DIFF, 2);
        (uint16 s, uint16 b) = _activity(AGENT, false);
        assertEq(s, BPS, "a model DIFF is not an activity verdict");
        assertEq(b, BPS);
        assertEq(results.agentModuleMask(AGENT), 0);

        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        (uint32 same, uint32 diff) = results.modelStatus(AGENT);
        assertEq(same, 0);
        assertEq(diff, 1, "an activity BAD leaves the model status alone");
    }

    // ── assessment ───────────────────────────────────────────────────

    function test_assessment_combinesBothScopes() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 2);
        _model(SVC_B, M_DIFF, 2);
        vm.startPrank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 2, bytes32(0));
        results.recordActivityVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(AGENT);
        assertEq(a.modelSame, 1);
        assertEq(a.modelDiff, 1);
        assertTrue(a.hasActivityBad);
        assertFalse(a.zeroesSeller);
        assertFalse(a.zeroesCaptiveBuyer);
        assertEq(a.sellerPenaltyBps, 3_600);
        assertEq(a.captivePenaltyBps, 3_600);
        assertEq(a.activityGoodBonusBps, 600);
    }

    function test_assessment_modelOnlyAndExpired() public {
        _asModelAudit();
        _model(SVC_A, M_SAME, 1);
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(AGENT);
        assertEq(a.modelSame, 1);
        assertFalse(a.hasActivityBad);
        _enterEpoch(EPOCH + 1, 0);
        a = results.verificationAssessment(AGENT);
        assertEq(a.modelSame, 0, "expired verdicts drop out");
        assertEq(a.modelDiff, 0);
    }

    function test_assessment_undeterminedLeavesItEmpty() public {
        _asModelAudit();
        _model(SVC_A, M_UNDET, 2);
        vm.record();
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(AGENT);
        (bytes32[] memory reads,) = vm.accesses(address(results));
        assertEq(reads.length, 1, "UNDETERMINED sets no model expiry");
        assertEq(a.modelSame, 0);
        assertEq(a.modelDiff, 0);
    }

    function test_assessment_severeAndCaps() public {
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(ESTABLISHED);
        config.goodBpsPerTier = 5_000;
        results.setModule(ESTABLISHED, config);
        vm.prank(stateSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0));
        assertEq(results.verificationAssessment(AGENT).activityGoodBonusBps, 2_000, "capped at maxGoodBonusBps");

        vm.prank(quorumSubmitter);
        results.recordActivityVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(AGENT);
        assertTrue(a.zeroesSeller);
        assertTrue(a.zeroesCaptiveBuyer);
        assertEq(a.activityGoodBonusBps, 2_000, "the GOOD is still reported; policies ignore it on a BAD");
    }
}
