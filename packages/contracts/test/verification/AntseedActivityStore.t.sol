// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { IAntseedActivityStore } from "../../interfaces/IAntseedActivityStore.sol";
import { AntseedActivityStore } from "../../verification/AntseedActivityStore.sol";
import { EpochBoundaryLib } from "../../verification/EpochBoundaryLib.sol";
import { ActivityTestBase, TestHeaders } from "./ActivityTestBase.sol";

contract AntseedActivityStoreTest is ActivityTestBase {
    uint8 private constant CAPTIVE = 0;
    uint8 private constant CANARY = 1;
    uint8 private constant ESTABLISHED = 2;
    uint256 private constant AGENT = 7;
    uint256 private constant EPOCH = 10;

    IAntseedActivityStore.VerdictKind private constant GOOD = IAntseedActivityStore.VerdictKind.GOOD;
    IAntseedActivityStore.VerdictKind private constant BAD = IAntseedActivityStore.VerdictKind.BAD;
    IAntseedActivityStore.VerdictKind private constant EVIDENCE = IAntseedActivityStore.VerdictKind.EVIDENCE;

    address private stateSubmitter = address(0x5717E);
    address private quorumSubmitter = address(0x0904);

    function setUp() public {
        _deployStore();
        _enterEpoch(EPOCH, 1_000);

        IAntseedActivityStore.ModuleConfig memory captive =
            _module(IAntseedActivityStore.AuditKind.STATE, stateSubmitter);
        captive.disqualifiesStanding = true;
        captive.zeroesCaptiveBuyerOnBad = true;
        store.setModule(CAPTIVE, captive);

        IAntseedActivityStore.ModuleConfig memory canary =
            _module(IAntseedActivityStore.AuditKind.QUORUM, quorumSubmitter);
        canary.zeroesSellerOnBad = true;
        canary.zeroesCaptiveBuyerOnBad = true;
        canary.validityEpochs = 1;
        store.setModule(CANARY, canary);

        store.setModule(ESTABLISHED, _module(IAntseedActivityStore.AuditKind.STATE, stateSubmitter));
    }

    // ── wiring and admin ─────────────────────────────────────────────

    function test_defaults() public view {
        assertEq(address(store.emissionsGate()), address(gate));
        assertEq(store.genesis(), GENESIS);
        assertEq(store.epochDuration(), EPOCH_DURATION);
        assertEq(store.currentEpoch(), EPOCH);
        assertEq(store.minStandingStake(), 25_000e18);
        assertEq(store.standingLookbackEpochs(), 4);
        assertEq(store.standingMinActiveEpochs(), 3);
        assertEq(store.standingMinEpochPoints(), 100e6);
        assertEq(store.probationEpochs(), 4);
        assertEq(store.maxGoodBonusBps(), 2_000);
        assertEq(store.moduleConfig(CAPTIVE).configVersion, 1);
    }

    function test_setModule_bumpsVersionAndIgnoresPassedVersion() public {
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(CAPTIVE);
        config.configVersion = 999;
        config.ruleHash = keccak256("new rule");
        store.setModule(CAPTIVE, config);
        assertEq(store.moduleConfig(CAPTIVE).configVersion, 2);
        store.setModuleEnabled(CAPTIVE, false);
        assertEq(store.moduleConfig(CAPTIVE).configVersion, 3);
        assertFalse(store.moduleConfig(CAPTIVE).enabled);
    }

    function test_setModule_validates() public {
        IAntseedActivityStore.ModuleConfig memory config = _module(IAntseedActivityStore.AuditKind.STATE, address(1));
        config.validityEpochs = 0;
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setModule(3, config);
        config.validityEpochs = 53;
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setModule(3, config);
        config.validityEpochs = 2;
        config.maxTier = 8;
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setModule(3, config);
        config.maxTier = 3;
        config.escalateTier = 4;
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setModule(3, config);
        config.escalateTier = 2;
        config.submitter = address(0);
        vm.expectRevert(AntseedActivityStore.InvalidAddress.selector);
        store.setModule(3, config);
        config.submitter = address(1);
        vm.expectRevert(AntseedActivityStore.InvalidModule.selector);
        store.setModule(16, config);
        vm.expectRevert(AntseedActivityStore.InvalidModule.selector);
        store.setModuleEnabled(5, true);
    }

    function test_onlyOwnerAdmin() public {
        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        store.setModule(3, _module(IAntseedActivityStore.AuditKind.STATE, address(1)));
        vm.expectRevert();
        store.setStandingParams(1, 4, 3, 1);
        vm.expectRevert();
        store.clearVerdict(EPOCH, AGENT, CAPTIVE);
        vm.stopPrank();
    }

    // ── recording ────────────────────────────────────────────────────

    function test_record_onlySubmitterOfEnabledModule() public {
        vm.expectRevert(AntseedActivityStore.NotSubmitter.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));

        vm.prank(stateSubmitter);
        vm.expectRevert(AntseedActivityStore.NotSubmitter.selector);
        store.recordVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));

        store.setModuleEnabled(CAPTIVE, false);
        vm.prank(stateSubmitter);
        vm.expectRevert(AntseedActivityStore.ModuleDisabled.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
    }

    function test_record_validatesInput() public {
        vm.startPrank(stateSubmitter);
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, IAntseedActivityStore.VerdictKind.NONE, 1, bytes32(0));
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.recordVerdict(EPOCH, 0, CAPTIVE, BAD, 1, bytes32(0));
        vm.expectRevert(AntseedActivityStore.InvalidTier.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 0, bytes32(0));
        vm.expectRevert(AntseedActivityStore.InvalidTier.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 4, bytes32(0));
        vm.expectRevert(AntseedActivityStore.FutureEpoch.selector);
        store.recordVerdict(EPOCH + 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertTrue(store.recordVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0)), "evidence takes tier 0");
        vm.stopPrank();
    }

    function test_record_storesPackedVerdictAndEvidence() public {
        vm.prank(stateSubmitter);
        assertTrue(store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, keccak256("evidence")));
        IAntseedActivityStore.StoredVerdict memory stored = store.verdictAt(EPOCH - 1, AGENT, CAPTIVE);
        assertEq(uint8(stored.verdict), uint8(BAD));
        assertEq(stored.tier, 1);
        assertEq(stored.configVersion, 1);
        assertEq(stored.auditedEpoch, EPOCH - 1);
        assertEq(stored.validUntilEpoch, EPOCH + 1);
        assertEq(store.evidenceHashAt(EPOCH - 1, AGENT, CAPTIVE), keccak256("evidence"));
        assertEq(store.agentModuleMask(AGENT), 1 << CAPTIVE);
        assertEq(store.latestVerdict(AGENT, CAPTIVE).auditedEpoch, EPOCH - 1);
    }

    function test_record_replacementRules() public {
        vm.startPrank(stateSubmitter);
        assertTrue(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 1, bytes32(0)));
        assertFalse(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 1, bytes32(0)), "same tier is a no-op");
        assertTrue(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0)), "tier upgrade");
        assertFalse(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 2, bytes32(0)), "no downgrade");
        assertFalse(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, EVIDENCE, 0, bytes32(0)), "evidence never replaces");
        assertTrue(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 1, bytes32(0)), "BAD replaces GOOD");
        assertFalse(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0)), "GOOD never replaces BAD");
        assertTrue(store.recordVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 2, bytes32(0)), "BAD tier upgrade");

        assertTrue(store.recordVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0)));
        assertTrue(store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0)), "BAD replaces EVIDENCE");
        vm.stopPrank();
        assertEq(store.agentModuleMask(AGENT), (1 << CAPTIVE) | (1 << ESTABLISHED));
    }

    function test_record_evidenceDoesNotTouchHotPath() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0));
        assertEq(store.agentModuleMask(AGENT), 0);
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS);
        assertEq(b, BPS);
    }

    function test_record_olderEpochDoesNotOverrideLatest() public {
        vm.startPrank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 2, bytes32(0));
        store.recordVerdict(EPOCH - 1, AGENT, ESTABLISHED, BAD, 1, bytes32(0));
        vm.stopPrank();
        assertEq(uint8(store.latestVerdict(AGENT, ESTABLISHED).verdict), uint8(GOOD));
        assertEq(uint8(store.verdictAt(EPOCH - 1, AGENT, ESTABLISHED).verdict), uint8(BAD));
    }

    function test_record_paused() public {
        store.pause();
        vm.prank(stateSubmitter);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
    }

    // ── multiplier ───────────────────────────────────────────────────

    function test_multiplier_cleanAgentIsNeutral() public view {
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS);
        assertEq(b, BPS);
        (s, b) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, BPS);
        assertEq(b, BPS);
    }

    function test_multiplier_cleanAgentIsOneStorageRead() public {
        vm.record();
        store.activityMultiplierBps(AGENT, true);
        (bytes32[] memory reads,) = vm.accesses(address(store));
        assertEq(reads.length, 1, "only the module mask");
    }

    function test_multiplier_moderateBadCutsSellerAndCaptiveBuyerOnly() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS - 3_600, "seller cut");
        assertEq(b, BPS - 3_600, "captive buyer cut");
        (s, b) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, BPS - 3_600);
        assertEq(b, BPS, "a buyer spending elsewhere is unharmed");
    }

    function test_multiplier_escalatedBadZeroesSellerAndCaptiveBuyer() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
        (s, b) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, 0);
        assertEq(b, BPS);
    }

    function test_multiplier_zeroingModuleBadIsSevereAtTierOne() public {
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    function test_multiplier_severeWithoutCaptiveZeroingKeepsModeratePenaltyForBuyer() public {
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(CANARY);
        config.zeroesCaptiveBuyerOnBad = false;
        config.escalateTier = 0;
        store.setModule(CANARY, config);
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, 0);
        assertEq(b, BPS - 3_600);
    }

    function test_multiplier_goodBonusOnlyForBuyersSpendingElsewhere() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, ESTABLISHED, GOOD, 2, bytes32(0));
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, BPS + 600);
        assertEq(b, BPS + 600);
        (s, b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS, "captive farmers stay neutral");
        assertEq(b, BPS);
    }

    function test_multiplier_goodBonusCapped() public {
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(ESTABLISHED);
        config.goodBpsPerTier = 1_000;
        store.setModule(ESTABLISHED, config);
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0));
        (uint16 s,) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, BPS + 2_000);
    }

    function test_multiplier_badOverridesGood() public {
        vm.startPrank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, ESTABLISHED, GOOD, 3, bytes32(0));
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, true);
        assertEq(s, BPS - 3_600);
        assertEq(b, BPS);
    }

    function test_multiplier_configChangeInvalidatesInstantly() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint16 s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, 0);
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(CAPTIVE);
        config.ruleHash = keccak256("rule v2");
        store.setModule(CAPTIVE, config);
        (s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS, "old-config verdict no longer counts");
    }

    function test_multiplier_disabledModuleStopsCounting() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        store.setModuleEnabled(CAPTIVE, false);
        (uint16 s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS);
    }

    function test_multiplier_expires() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        _enterEpoch(EPOCH + 1, 0);
        (uint16 s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS - 3_600, "still live in validUntil - 1");
        _enterEpoch(EPOCH + 2, 0);
        (s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS, "expired at validUntilEpoch");
    }

    function test_multiplier_stacksModeratePenaltiesToFloor() public {
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(ESTABLISHED);
        config.badPenaltyBps = 8_000;
        config.escalateTier = 0;
        store.setModule(ESTABLISHED, config);
        vm.startPrank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        store.recordVerdict(EPOCH, AGENT, ESTABLISHED, BAD, 1, bytes32(0));
        vm.stopPrank();
        (uint16 s, uint16 b) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, 0);
        assertEq(b, 0);
    }

    // ── probation and windows ────────────────────────────────────────

    function test_probation_onSevereBadOnly() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(store.isOnProbation(EPOCH + 1, AGENT), "moderate BAD sets no probation");

        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        (uint64 from, uint64 until) = store.probationOf(AGENT);
        assertEq(from, EPOCH + 1);
        assertEq(until, EPOCH + 2 + 4, "validUntil + probationEpochs");
        assertFalse(store.isOnProbation(EPOCH, AGENT));
        assertTrue(store.isOnProbation(EPOCH + 1, AGENT));
        assertTrue(store.isOnProbation(EPOCH + 5, AGENT));
        assertFalse(store.isOnProbation(EPOCH + 6, AGENT));

        store.clearProbation(AGENT);
        assertFalse(store.isOnProbation(EPOCH + 1, AGENT));
    }

    function test_probation_extends() public {
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH - 2, AGENT, CANARY, BAD, 1, bytes32(0));
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint64 from, uint64 until) = store.probationOf(AGENT);
        assertEq(from, EPOCH - 1);
        assertEq(until, EPOCH + 1 + 4);
    }

    function test_windowCounts() public {
        vm.startPrank(stateSubmitter);
        store.recordVerdict(EPOCH - 3, AGENT, CAPTIVE, EVIDENCE, 0, bytes32(0));
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        store.recordVerdict(EPOCH - 5, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        assertEq(store.badEpochCountInWindow(EPOCH, AGENT, CAPTIVE, 4), 1);
        assertEq(store.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 4), 2);
        assertEq(store.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 6), 3);
        assertEq(store.badOrEvidenceCountInWindow(2, AGENT, CAPTIVE, 8), 0, "window clamps at epoch 0");
        assertEq(store.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 0), 0);

        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(CAPTIVE);
        store.setModule(CAPTIVE, config);
        assertEq(store.badOrEvidenceCountInWindow(EPOCH, AGENT, CAPTIVE, 6), 0, "old config verdicts drop out");
    }

    // ── standing ─────────────────────────────────────────────────────

    function test_goodStanding_requiresStakeAndActivity() public {
        assertFalse(store.isInGoodStanding(EPOCH, AGENT), "no stake");
        pools.setFlatStake(AGENT, 25_000e18);
        assertFalse(store.isInGoodStanding(EPOCH, AGENT), "no activity");
        accounting.setAgentEpochPoints(EPOCH, AGENT, 100e6);
        accounting.setAgentEpochPoints(EPOCH - 1, AGENT, 100e6);
        assertFalse(store.isInGoodStanding(EPOCH, AGENT), "2 of 4 active epochs");
        accounting.setAgentEpochPoints(EPOCH - 3, AGENT, 100e6);
        assertTrue(store.isInGoodStanding(EPOCH, AGENT), "3 of 4");
        accounting.setAgentEpochPoints(EPOCH - 4, AGENT, 100e6);
        accounting.setAgentEpochPoints(EPOCH - 3, AGENT, 0);
        assertFalse(store.isInGoodStanding(EPOCH, AGENT), "epoch - 4 is outside the lookback");
        pools.setFlatStake(AGENT, 25_000e18 - 1);
        accounting.setAgentEpochPoints(EPOCH - 2, AGENT, 100e6);
        assertFalse(store.isInGoodStanding(EPOCH, AGENT), "below min stake");
    }

    function test_goodStanding_earlyEpochsDoNotUnderflow() public {
        pools.setFlatStake(AGENT, 25_000e18);
        accounting.setAgentEpochPoints(0, AGENT, 100e6);
        accounting.setAgentEpochPoints(1, AGENT, 100e6);
        assertFalse(store.isInGoodStanding(1, AGENT));
        accounting.setAgentEpochPoints(2, AGENT, 100e6);
        assertTrue(store.isInGoodStanding(2, AGENT));
        assertFalse(store.isInGoodStanding(0, AGENT));
    }

    function test_goodStanding_revertingPoolsMeansNotGood() public {
        _makeGoodStanding(AGENT, EPOCH);
        pools.setReverts(true);
        assertFalse(store.isInGoodStanding(EPOCH, AGENT));
    }

    function test_goodStanding_lostOnPreviousEpochDisqualifyingBad() public {
        _makeGoodStanding(AGENT, EPOCH);
        assertTrue(store.isInGoodStanding(EPOCH, AGENT));
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(store.isInGoodStanding(EPOCH, AGENT));
        assertTrue(store.isInGoodStanding(EPOCH - 1, AGENT), "a BAD about epoch e never costs standing at e");
    }

    function test_goodStanding_nonDisqualifyingModuleKeepsStanding() public {
        _makeGoodStanding(AGENT, EPOCH);
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CANARY, BAD, 1, bytes32(0));
        assertTrue(store.isInGoodStanding(EPOCH, AGENT));
    }

    function test_setStandingParams() public {
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setStandingParams(1, 0, 0, 1);
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setStandingParams(1, 4, 5, 1);
        store.setStandingParams(1e18, 2, 1, 1);
        pools.setFlatStake(AGENT, 1e18);
        accounting.setAgentEpochPoints(EPOCH - 1, AGENT, 1);
        assertTrue(store.isInGoodStanding(EPOCH, AGENT));
    }

    // ── claim gate ───────────────────────────────────────────────────

    function test_claimGate() public {
        assertFalse(store.claimableAt(EPOCH - 1), "audits of the previous epoch still run");
        assertTrue(store.claimableAt(EPOCH - 2));
        assertEq(store.agentClaimBps(AGENT, EPOCH - 1), BPS);

        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertEq(store.agentClaimBps(AGENT, EPOCH - 1), BPS - 3_600);
        assertEq(store.agentClaimBps(AGENT, EPOCH - 2), BPS, "other epochs untouched");
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 2, bytes32(0));
        assertEq(store.agentClaimBps(AGENT, EPOCH - 1), 0);

        uint256[] memory penalized = store.penalizedAgents(EPOCH - 1);
        assertEq(penalized.length, 1, "listed once");
        assertEq(penalized[0], AGENT);
    }

    function test_penalizedListCapped() public {
        vm.startPrank(stateSubmitter);
        for (uint256 agent = 1; agent <= 33; ++agent) {
            store.recordVerdict(EPOCH, agent, CAPTIVE, BAD, 1, bytes32(0));
        }
        vm.stopPrank();
        assertEq(store.penalizedAgents(EPOCH).length, 32);
    }

    // ── clearing ─────────────────────────────────────────────────────

    function test_clearVerdict() public {
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH, AGENT, CAPTIVE, BAD, 1, keccak256("e"));
        store.clearVerdict(EPOCH, AGENT, CAPTIVE);
        assertEq(uint8(store.verdictAt(EPOCH, AGENT, CAPTIVE).verdict), 0);
        assertEq(store.evidenceHashAt(EPOCH, AGENT, CAPTIVE), bytes32(0));
        assertEq(store.agentModuleMask(AGENT), 0);
        (uint16 s,) = store.activityMultiplierBps(AGENT, false);
        assertEq(s, BPS);
    }

    // ── epoch boundaries ─────────────────────────────────────────────

    function test_epochBoundary_recordIdempotentAndConflict() public {
        bytes32 hash = _recordBoundary(EPOCH);
        uint64 startBlock = store.epochStartBlock(EPOCH);
        assertEq(startBlock, 1_000 + EPOCH * 100);
        assertEq(store.epochStartBlockHash(EPOCH), hash);

        // Same block again: no-op.
        uint256 start = store.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256(abi.encode("parent", EPOCH)), startBlock - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), startBlock, start);
        store.recordEpochStartBlock(EPOCH, first, previous);

        // A later block that also straddles (same timestamp trick impossible): a different
        // block with a later timestamp is rejected as a conflict when proven canonical.
        bytes memory prev2 = TestHeaders.header(keccak256("x"), startBlock, start - 1);
        bytes memory first2 = TestHeaders.header(keccak256(prev2), startBlock + 1, start + 1);
        vm.roll(startBlock + 10);
        vm.setBlockhash(startBlock + 1, keccak256(first2));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedActivityStore.EpochStartBlockConflict.selector, EPOCH, startBlock)
        );
        store.recordEpochStartBlock(EPOCH, first2, prev2);
    }

    function test_epochPeriod() public {
        _recordBoundary(EPOCH - 1);
        (uint64 startBlock, uint64 endBlock) = store.epochPeriod(EPOCH - 1);
        assertEq(startBlock, 1_000 + (EPOCH - 1) * 100);
        assertEq(endBlock, 0, "open until the next start is recorded");
        _recordBoundary(EPOCH);
        (startBlock, endBlock) = store.epochPeriod(EPOCH - 1);
        assertEq(endBlock, 1_000 + EPOCH * 100 - 1);
    }

    function test_epochBoundary_rejectsWrongEpoch() public {
        uint256 start = store.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256("p"), 4_999, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), 5_000, start);
        vm.roll(5_010);
        vm.setBlockhash(5_000, keccak256(first));
        vm.expectRevert(
            abi.encodeWithSelector(EpochBoundaryLib.NotEpochBoundary.selector, store.epochStartTime(EPOCH + 1))
        );
        store.recordEpochStartBlock(EPOCH + 1, first, previous);
    }

    // ── review regressions ───────────────────────────────────────────

    function test_clearVerdict_keepsEarlierEpochHistory() public {
        _makeGoodStanding(AGENT, EPOCH);
        vm.startPrank(stateSubmitter);
        store.recordVerdict(EPOCH - 2, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        store.recordVerdict(EPOCH - 1, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        vm.stopPrank();
        store.clearVerdict(EPOCH - 1, AGENT, CAPTIVE);

        assertEq(store.agentModuleMask(AGENT), 0, "the hot-path bit is cleared");
        assertEq(store.agentClaimBps(AGENT, EPOCH - 2), BPS - 3_600, "the earlier BAD still cuts its epoch");
        assertEq(store.agentClaimBps(AGENT, EPOCH - 1), BPS, "the cleared epoch is whole again");
        assertFalse(store.isInGoodStanding(EPOCH - 1, AGENT), "the earlier BAD still costs the next epoch");
        assertTrue(store.isInGoodStanding(EPOCH, AGENT));
    }

    function test_goodStanding_laterVerdictDoesNotRewriteHistory() public {
        IAntseedActivityStore.ModuleConfig memory captive = store.moduleConfig(CAPTIVE);
        captive.validityEpochs = 3;
        store.setModule(CAPTIVE, captive);
        _makeGoodStanding(AGENT, EPOCH);

        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 3, AGENT, CAPTIVE, BAD, 1, bytes32(0));
        assertFalse(store.isInGoodStanding(EPOCH - 1, AGENT), "still live in EPOCH - 1");
        assertTrue(store.isInGoodStanding(EPOCH, AGENT), "expired in EPOCH");

        // A GOOD about a later epoch replaces the latest verdict, never the history.
        vm.prank(stateSubmitter);
        store.recordVerdict(EPOCH - 2, AGENT, CAPTIVE, GOOD, 1, bytes32(0));
        assertFalse(store.isInGoodStanding(EPOCH - 1, AGENT), "the earlier epoch's standing does not flip");
    }

    function test_probation_backfillDoesNotBridgeGap() public {
        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH, AGENT, CANARY, BAD, 1, bytes32(0));
        (uint64 from, uint64 until) = store.probationOf(AGENT);
        assertEq(from, EPOCH + 1);
        assertEq(until, EPOCH + 1 + 4);

        vm.prank(quorumSubmitter);
        store.recordVerdict(EPOCH - 9, AGENT, CANARY, BAD, 1, bytes32(0));
        (from, until) = store.probationOf(AGENT);
        assertEq(from, EPOCH + 1, "a disjoint older probation is not merged");
        assertEq(until, EPOCH + 1 + 4);
        assertFalse(store.isOnProbation(EPOCH - 1, AGENT), "the gap stays open");
    }

    function test_setModule_stateNeedsTwoEpochsOfValidity() public {
        IAntseedActivityStore.ModuleConfig memory config =
            _module(IAntseedActivityStore.AuditKind.STATE, stateSubmitter);
        config.validityEpochs = 1;
        vm.expectRevert(AntseedActivityStore.InvalidValue.selector);
        store.setModule(5, config);
        config.kind = IAntseedActivityStore.AuditKind.QUORUM;
        store.setModule(5, config);
    }

    function test_claimableAt_noOverflow() public view {
        assertFalse(store.claimableAt(type(uint256).max));
    }

    function test_epochBoundary_sameBlockDifferentHashConflicts() public {
        _recordBoundary(EPOCH);
        uint64 startBlock = store.epochStartBlock(EPOCH);
        uint256 start = store.epochStartTime(EPOCH);
        bytes memory previous = TestHeaders.header(keccak256("other parent"), startBlock - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), startBlock, start);
        vm.setBlockhash(startBlock, keccak256(first));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedActivityStore.EpochStartBlockConflict.selector, EPOCH, startBlock)
        );
        store.recordEpochStartBlock(EPOCH, first, previous);
    }

    function test_epochPeriod_ignoresNextStartNotAfterStart() public {
        _recordBoundary(EPOCH);
        // A next-epoch boundary at a lower block number (only possible with forged hashes).
        uint256 start = store.epochStartTime(EPOCH + 1);
        uint64 number = store.epochStartBlock(EPOCH) - 50;
        bytes memory previous = TestHeaders.header(keccak256("low parent"), number - 1, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), number, start);
        vm.setBlockhash(number, keccak256(first));
        store.recordEpochStartBlock(EPOCH + 1, first, previous);
        (, uint64 endBlock) = store.epochPeriod(EPOCH);
        assertEq(endBlock, 0);
        (, endBlock) = store.epochPeriod(EPOCH - 5);
        assertEq(endBlock, 0, "an unrecorded start has no end");
    }
}
