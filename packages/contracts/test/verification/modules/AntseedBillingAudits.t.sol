// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRewards } from "../../../interfaces/IAntseedVerificationRewards.sol";
import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedBillingAudits, BillingCodes } from "../../../verification/modules/AntseedBillingAudits.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../../mocks/MockVerificationSellerPools.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedBillingAuditsTest is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant SLOT = 5;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant SERVICE_C = bytes32(uint256(3));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    string private constant EVIDENCE_URI = "ipfs://example-evidence";

    uint16 private constant INPUT = BillingCodes.FAULT_INPUT_OVERBILL;
    uint16 private constant OUTPUT = BillingCodes.FAULT_OUTPUT_OVERBILL;
    uint16 private constant IMPOSSIBLE = BillingCodes.FAULT_IMPOSSIBLE_CACHE;
    uint16 private constant CLAIM_OVERCHARGE = BillingCodes.FAULT_CLAIM_OVERCHARGE;
    uint16 private constant EXCESSIVE_PRICE = BillingCodes.FAULT_EXCESSIVE_PRICE;

    AntseedBillingAudits.BillingVerdict private constant NONE = AntseedBillingAudits.BillingVerdict.NONE;
    AntseedBillingAudits.BillingVerdict private constant CLEAN = AntseedBillingAudits.BillingVerdict.CLEAN;
    AntseedBillingAudits.BillingVerdict private constant FAULT = AntseedBillingAudits.BillingVerdict.FAULT;
    AntseedBillingAudits.BillingVerdict private constant UNDETERMINED =
    AntseedBillingAudits.BillingVerdict.UNDETERMINED;

    AntseedBillingAudits.Severity private constant DISABLED = AntseedBillingAudits.Severity.DISABLED;
    AntseedBillingAudits.Severity private constant OBSERVE = AntseedBillingAudits.Severity.OBSERVE;
    AntseedBillingAudits.Severity private constant MINOR = AntseedBillingAudits.Severity.MINOR;
    AntseedBillingAudits.Severity private constant SEVERE = AntseedBillingAudits.Severity.SEVERE;
    AntseedBillingAudits.Severity private constant CRITICAL = AntseedBillingAudits.Severity.CRITICAL;

    MockERC8004Registry private identity;
    MockVerificationSellerPools private billPools;
    AntseedBillingAudits private billing;

    address private sellerOwner = address(0x0A11);
    address private auditorA = address(0xA1);
    address private auditorB = address(0xB2);
    address private auditorC = address(0xC3);
    address private auditorD = address(0xD4);
    uint256 private agentId;
    uint256 private agentId2;
    uint32 private roleBilling;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        billPools = new MockVerificationSellerPools();
        _enterEpoch(EPOCH - 1, 1_000);

        billing = new AntseedBillingAudits(
            address(registry),
            address(verificationRegistry),
            address(rewards),
            address(billPools),
            address(identity),
            address(this)
        );
        _setModuleFromStart(SLOT, address(billing), _guardrails());
        rewards.setAudit(address(billing), true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        rewards.setAuditShareBps(address(billing), 4_000);
        rewards.setRewardsStartEpoch(address(billing), 0);

        roleBilling = registry.ROLE_BILLING();
        _addAuditor(auditorA, roleBilling);
        _addAuditor(auditorB, roleBilling);
        _addAuditor(auditorC, roleBilling);
        _addAuditor(auditorD, roleBilling);

        vm.startPrank(sellerOwner);
        agentId = identity.register();
        agentId2 = identity.register();
        vm.stopPrank();

        _enterEpoch(EPOCH, 1_000);
        for (uint256 e = EPOCH - 1; e <= EPOCH + 8; ++e) {
            billPools.setPower(agentId, e, 1e18);
            billPools.setPower(agentId2, e, 1e18);
        }
    }

    // ── helpers ──────────────────────────────────────────────────────

    /// @dev Penalty-only billing slot: may cut sellers and buyers and set faults, never standing or bonuses.
    function _guardrails() private pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.canRevokeBonuses = true;
    }

    function _res(uint256 agent, bytes32 service, AntseedBillingAudits.BillingVerdict verdict, uint16 flags)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult memory)
    {
        return AntseedBillingAudits.ServiceBillingResult(agent, service, verdict, flags);
    }

    function _list(AntseedBillingAudits.ServiceBillingResult memory r)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult[] memory list)
    {
        list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0] = r;
    }

    function _submitAt(
        address auditor,
        uint256 epoch,
        bytes32 model,
        AntseedBillingAudits.ServiceBillingResult[] memory list
    ) private {
        vm.prank(auditor);
        billing.submitBillingAudit(epoch, model, EVIDENCE, EVIDENCE_URI, list);
    }

    function _submit(address auditor, AntseedBillingAudits.ServiceBillingResult memory r) private {
        _submitAt(auditor, verificationRegistry.currentEpoch(), MODEL_A, _list(r));
    }

    function _fault(address auditor, bytes32 service, uint16 flags) private {
        _submit(auditor, _res(agentId, service, FAULT, flags));
    }

    function _clean(address auditor, bytes32 service) private {
        _submit(auditor, _res(agentId, service, CLEAN, 0));
    }

    function _status(bytes32 service) private view returns (AntseedBillingAudits.BillingServiceStatus memory) {
        return billing.serviceStatus(agentId, service);
    }

    function _credits(address recipient) private view returns (uint256) {
        return rewards.recipientCredits(address(billing), EPOCH, recipient);
    }

    // ── wiring & params ──────────────────────────────────────────────

    function test_constructorChecksAndDefaults() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedBillingAudits(
            address(otherRegistry),
            address(verificationRegistry),
            address(rewards),
            address(billPools),
            address(identity),
            address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedBillingAudits(
            address(registry),
            address(verificationRegistry),
            address(0x1234),
            address(billPools),
            address(identity),
            address(this)
        );

        assertEq(billing.requiredRole(), roleBilling);
        assertEq(billing.requiredCleanReports(), 1);
        assertEq(billing.requiredUndeterminedReports(), 1);
        assertEq(billing.faultReplacementReports(), 2);
        assertEq(billing.validityEpochs(), 2);
        assertEq(billing.enabledChecks(), INPUT | OUTPUT | IMPOSSIBLE | CLAIM_OVERCHARGE | EXCESSIVE_PRICE);
        assertEq(billing.observeChecks(), CLAIM_OVERCHARGE);
        assertEq(uint8(billing.checkSeverity(BillingCodes.CHECK_INPUT_OVERBILL)), uint8(MINOR));
        assertEq(uint8(billing.checkSeverity(BillingCodes.CHECK_OUTPUT_OVERBILL)), uint8(SEVERE));
        assertEq(uint8(billing.checkSeverity(BillingCodes.CHECK_IMPOSSIBLE_CACHE)), uint8(SEVERE));
        assertEq(uint8(billing.checkSeverity(BillingCodes.CHECK_CLAIM_OVERCHARGE)), uint8(OBSERVE));
        assertEq(uint8(billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE)), uint8(CRITICAL));
        assertEq(uint8(billing.checkSeverity(5)), uint8(DISABLED));

        AntseedBillingAudits.CategoryConfig memory obs = billing.categoryConfig(OBSERVE);
        assertEq(obs.requiredReports, 1);
        assertEq(obs.penaltyBpsPerFaultSq, 0);
        assertFalse(obs.cutsClaim);
        assertFalse(obs.setsFaultFlag);

        AntseedBillingAudits.CategoryConfig memory minorCfg = billing.categoryConfig(MINOR);
        assertEq(minorCfg.requiredReports, 2);
        assertEq(minorCfg.penaltyBpsPerFaultSq, 1_000);
        assertTrue(minorCfg.cutsClaim);
        assertTrue(minorCfg.setsFaultFlag);

        AntseedBillingAudits.CategoryConfig memory severeCfg = billing.categoryConfig(SEVERE);
        assertEq(severeCfg.requiredReports, 2);
        assertEq(severeCfg.penaltyBpsPerFaultSq, 5_000);
        assertTrue(severeCfg.cutsClaim);
        assertTrue(severeCfg.setsFaultFlag);

        AntseedBillingAudits.CategoryConfig memory critCfg = billing.categoryConfig(CRITICAL);
        assertEq(critCfg.requiredReports, 2);
        assertEq(critCfg.penaltyBpsPerFaultSq, 10_000);
        assertTrue(critCfg.cutsClaim);
        assertTrue(critCfg.setsFaultFlag);
    }

    function test_adminParamsValidation() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(0, 1, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 6, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 2, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 2, 5);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.setReportParams(1, 1, 2, 2);
        billing.setReportParams(2, 1, 3, 4);
        assertEq(billing.requiredCleanReports(), 2);
        assertEq(billing.faultReplacementReports(), 3);
        assertEq(billing.validityEpochs(), 4);

        // Category validation
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(DISABLED, AntseedBillingAudits.CategoryConfig(1, 0, false, false));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(OBSERVE, AntseedBillingAudits.CategoryConfig(1, 100, false, false));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(OBSERVE, AntseedBillingAudits.CategoryConfig(1, 0, true, false));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(OBSERVE, AntseedBillingAudits.CategoryConfig(1, 0, false, true));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(0, 1_000, true, true));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(SEVERE, AntseedBillingAudits.CategoryConfig(2, 10_001, true, true));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCategoryConfig(CRITICAL, AntseedBillingAudits.CategoryConfig(6, 10_000, true, true));

        // Check severity validation
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCheckSeverity(16, MINOR);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.checkSeverity(16);
        uint64 beforeRound = billing.configRound();
        billing.setCheckSeverity(BillingCodes.CHECK_INPUT_OVERBILL, MINOR);
        assertEq(billing.configRound(), beforeRound, "no-op does not bump configRound");
        billing.setCheckSeverity(5, OBSERVE);
        assertEq(billing.configRound(), beforeRound + 1);
        assertEq(uint8(billing.checkSeverity(5)), uint8(OBSERVE));
        assertTrue(billing.enabledChecks() & (uint16(1) << 5) != 0);
        assertTrue(billing.observeChecks() & (uint16(1) << 5) != 0);

        // Batch severity update bumps configRound once.
        uint8[] memory bits = new uint8[](2);
        AntseedBillingAudits.Severity[] memory sevs = new AntseedBillingAudits.Severity[](2);
        bits[0] = 6;
        bits[1] = 7;
        sevs[0] = MINOR;
        sevs[1] = CRITICAL;
        billing.setCheckSeverities(bits, sevs);
        assertEq(billing.configRound(), beforeRound + 2);
        assertEq(uint8(billing.checkSeverity(6)), uint8(MINOR));
        assertEq(uint8(billing.checkSeverity(7)), uint8(CRITICAL));

        // Credit params
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCreditsPerAudit(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setMaxCreditsPerModelPerEpoch(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setModelCreditsPerAudit(bytes32(0), 2);
    }

    // ── admission & validation ───────────────────────────────────────

    function test_admission_needsBillingRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));

        address kbfOnly = address(0x0B0F);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));

        registry.setAuditorRoles(auditorA, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
    }

    function test_admission_defaultWindowAndGraceEpoch() public {
        AntseedBillingAudits.ServiceBillingResult[] memory list = _list(_res(agentId, SERVICE_A, CLEAN, 0));
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH - 2, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        billing.submitBillingAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
        assertEq(_status(SERVICE_A).epoch, EPOCH - 1);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 1, "grace verdict is live when it lands");
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));

        verificationRegistry.setGraceSeconds(0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
    }

    function test_selfAudit_keyAndPayout() public {
        _addAuditor(sellerOwner, roleBilling);
        vm.prank(sellerOwner);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));

        _payoutNow(auditorA, sellerOwner);
        vm.prank(auditorA);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
    }

    function test_validation_resultsAndFlags() public {
        vm.startPrank(auditorA);
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, "https://example.com/a b", _list(_res(agentId, SERVICE_A, CLEAN, 0))
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.submitBillingAudit(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));

        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, bytes32(0), CLEAN, 0)));
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, NONE, 0)));
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, 0)));
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, uint16(1) << 5))
        );
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, INPUT))
        );
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, EXCESSIVE_PRICE))
        );
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, UNDETERMINED, OUTPUT))
        );

        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _res(agentId, SERVICE_B, CLEAN, 0);
        list[1] = _res(agentId, SERVICE_A, CLEAN, 0);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[1] = list[0];
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedBillingAudits.ServiceBillingResult[](0)
        );
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedBillingAudits.ServiceBillingResult[](257)
        );
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(0, SERVICE_A, CLEAN, 0)));
        vm.stopPrank();
    }

    function test_unknownAgentSkipped() public {
        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        list[1] = _res(999, SERVICE_A, FAULT, INPUT);
        vm.expectEmit(true, true, false, false, address(billing));
        emit AntseedBillingAudits.UnknownAgentSkipped(999, MODEL_A);
        _submitAt(auditorA, EPOCH, MODEL_A, list);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    // ── verdicts, dynamic categories & CRITICAL excessive pricing ────

    function test_clean_oneReportRecordsAndMarksNothing() public {
        _clean(auditorA, SERVICE_A);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(uint8(s.severity), uint8(DISABLED));
        assertEq(s.modelHash, MODEL_A);
        assertEq(s.epoch, EPOCH);
        assertEq(s.validUntilEpoch, EPOCH + 2);
        assertTrue(billing.isBillingClean(agentId));
        (uint32 clean, uint32 minor, uint32 severe, uint32 critical) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(minor + severe + critical, 0);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0, "clean agent costs settlements nothing");
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertFalse(billing.disqualifiesStandingAt(agentId, EPOCH + 1));
    }

    function test_excessivePrice_criticalZeroesIncentivesAndNeedsTwoReports() public {
        // Single auditor alone does not trigger CRITICAL.
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), BPS);

        // Second distinct auditor confirms FAULT_EXCESSIVE_PRICE -> 0% live + 0% claim + FLAG_FAULT.
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(uint8(s.severity), uint8(CRITICAL));
        assertEq(s.faultFlags, EXCESSIVE_PRICE);
        assertFalse(billing.isBillingClean(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);

        IVerificationModule.Effect memory live = billing.liveEffect(agentId);
        assertEq(live.sellerCapBps, 0);
        assertEq(live.buyerCapBps, 0);
        assertEq(live.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);

        IVerificationModule.Effect memory ep = billing.epochEffect(agentId, EPOCH);
        assertEq(ep.sellerCapBps, 0);
        assertEq(ep.buyerCapBps, 0);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 0);
        assertEq(billing.epochFault(EPOCH, agentId).criticalCount, 1);
        assertFalse(billing.disqualifiesStandingAt(agentId, EPOCH + 1));

        // 1 CLEAN does not clear a live CRITICAL fault; 2 CLEANs restore 100% live (claim stays 0%).
        _clean(auditorC, SERVICE_A);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 0);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(billing.liveEffect(agentId).buyerCapBps, BPS);
        assertEq(billing.liveEffect(agentId).flags, 0);
        assertTrue(billing.isBillingClean(agentId));
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 0, "epoch claim cut stays frozen");
    }

    function test_excessivePrice_shadowObserveAndRestoreCritical() public {
        // Dial CHECK_EXCESSIVE_PRICE down to OBSERVE (shadow mode).
        billing.setCheckSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE, OBSERVE);
        vm.expectEmit(true, true, true, true, address(billing));
        emit AntseedBillingAudits.BillingCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, EXCESSIVE_PRICE);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, EXCESSIVE_PRICE));
        assertEq(_status(SERVICE_A).observedFlags, EXCESSIVE_PRICE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), BPS);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);

        // Switching back to CRITICAL bumps configRound and requires 2 fresh reports -> 0% cut.
        billing.setCheckSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE, CRITICAL);
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS, "prior OBSERVE vote does not count");
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 0);
        assertEq(billing.liveEffect(agentId).buyerCapBps, 0);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 0);
    }

    function test_faultQuorum_sameCheckAndIntrospection() public {
        uint256 round0 = billing.reportRound(agentId, SERVICE_A);
        bytes32 key = billing.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, round0);

        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE), "no check backed twice");
        assertEq(billing.faultFlagCount(key, BillingCodes.CHECK_INPUT_OVERBILL), 1);
        assertEq(billing.faultFlagCount(key, BillingCodes.CHECK_OUTPUT_OVERBILL), 1);
        assertEq(billing.reportCount(key, FAULT), 2);
        (AntseedBillingAudits.BillingVerdict vA, uint16 fA) = billing.reportOf(key, auditorA);
        assertEq(uint8(vA), uint8(FAULT));
        assertEq(fA, INPUT);

        _fault(auditorC, SERVICE_A, INPUT | OUTPUT);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(uint8(s.severity), uint8(SEVERE), "highest confirmed severity wins");
        assertEq(s.faultFlags, INPUT | OUTPUT);
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, 5_000, "1 SEVERE fault = 50% cut");
        assertEq(e.buyerCapBps, 5_000);
        assertEq(e.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 5_000);
    }

    function test_faultQuorum_mixedCategoryQuorumsAndEscalationThroughCritical() public {
        // Require 3 auditors for SEVERE while MINOR and CRITICAL stay at 2.
        billing.setCategoryConfig(SEVERE, AntseedBillingAudits.CategoryConfig(3, 5_000, true, true));

        _fault(auditorA, SERVICE_A, INPUT | OUTPUT);
        _fault(auditorB, SERVICE_A, INPUT | OUTPUT);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(uint8(s.severity), uint8(MINOR), "only INPUT reached its 2-auditor quorum");
        assertEq(s.faultFlags, INPUT);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);

        // Escalate MINOR -> SEVERE once 3 auditors back OUTPUT.
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(uint8(_status(SERVICE_A).severity), uint8(MINOR), "2 of 3 on SEVERE not enough");
        _fault(auditorC, SERVICE_A, OUTPUT);
        s = _status(SERVICE_A);
        assertEq(uint8(s.severity), uint8(SEVERE));
        assertEq(s.faultFlags, INPUT | OUTPUT, "flags merge within the epoch");
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // Escalate SEVERE -> CRITICAL once 2 auditors back EXCESSIVE_PRICE.
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        s = _status(SERVICE_A);
        assertEq(uint8(s.severity), uint8(CRITICAL));
        assertEq(s.faultFlags, INPUT | OUTPUT | EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 0);

        (, uint32 minor, uint32 severe, uint32 critical) = billing.agentBillingStatus(agentId);
        assertEq(minor, 0);
        assertEq(severe, 0);
        assertEq(critical, 1, "one service counted once under CRITICAL");

        AntseedBillingAudits.EpochFault memory ef = billing.epochFault(EPOCH, agentId);
        assertEq(ef.minorCount, 0);
        assertEq(ef.severeCount, 0);
        assertEq(ef.criticalCount, 1);
        assertEq(ef.sellerCapBps, 0);
    }

    function test_observeCategory_shadowRolloutAndPromotion() public {
        vm.expectEmit(true, true, true, true, address(billing));
        emit AntseedBillingAudits.BillingCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, CLAIM_OVERCHARGE);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE));

        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.observedFlags, CLAIM_OVERCHARGE);
        assertTrue(billing.isBillingClean(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), 0, "OBSERVE never marks active");
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), BPS);

        // FAULT with OBSERVE-only flag never overwrites CLEAN or slashes.
        _submit(auditorB, _res(agentId, SERVICE_A, FAULT, CLAIM_OVERCHARGE));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // Promoting CLAIM_OVERCHARGE from OBSERVE -> SEVERE bumps configRound.
        billing.setCheckSeverity(BillingCodes.CHECK_CLAIM_OVERCHARGE, SEVERE);
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE))
        );

        _fault(auditorA, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "needs 2 fresh SEVERE votes");
        _fault(auditorB, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(uint8(_status(SERVICE_A).severity), uint8(SEVERE));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);
    }

    function test_dynamicNewCheckBit_noRedeployment() public {
        uint8 newBit = 7;
        uint16 newFlag = uint16(1) << newBit;

        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, newFlag))
        );

        billing.setCheckSeverity(newBit, OBSERVE);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, newFlag));
        assertEq(_status(SERVICE_A).observedFlags, newFlag);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        billing.setCheckSeverity(newBit, MINOR);
        _fault(auditorA, SERVICE_A, newFlag);
        _fault(auditorB, SERVICE_A, newFlag);
        assertEq(uint8(_status(SERVICE_A).severity), uint8(MINOR));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);
    }

    function test_categoryFlags_softMinorNoFaultFlagNoClaimCut() public {
        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(2, 1_500, false, false));

        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);

        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, 8_500);
        assertEq(e.buyerCapBps, 8_500);
        assertEq(e.flags, 0, "does not set FLAG_FAULT");
        assertEq(billing.epochFault(EPOCH, agentId).minorCount, 0, "no epoch claim cut");
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), BPS);
    }

    function test_combinedPenaltyMath_liveFollowsConfigWhileClaimStaysFrozen() public {
        // 1 MINOR (10%) + 1 SEVERE (50%) = 60% cut (4,000 cap).
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _fault(auditorA, SERVICE_B, IMPOSSIBLE);
        _fault(auditorB, SERVICE_B, IMPOSSIBLE);

        assertEq(billing.liveEffect(agentId).sellerCapBps, 4_000);
        AntseedBillingAudits.EpochFault memory ef = billing.epochFault(EPOCH, agentId);
        assertEq(ef.minorCount, 1);
        assertEq(ef.severeCount, 1);
        assertEq(ef.criticalCount, 0);
        assertEq(ef.sellerCapBps, 4_000);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 4_000);

        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(2, 6_000, true, true));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 0, "saturates at 0");
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 4_000, "claim cut stays frozen");
    }

    function test_severityChangeAfterRecordNeverCorruptsExpiryCounts() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        (, uint32 minor, uint32 severe, uint32 critical) = billing.agentBillingStatus(agentId);
        assertEq(minor, 1);
        assertEq(severe + critical, 0);

        billing.setCheckSeverity(BillingCodes.CHECK_INPUT_OVERBILL, CRITICAL);

        _clean(auditorC, SERVICE_A);
        _clean(auditorD, SERVICE_A);
        uint32 clean;
        (clean, minor, severe, critical) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(minor + severe + critical, 0);
    }

    // ── rounds, replacement & remediation ────────────────────────────

    function test_faultReplacement_needsTwoEvenAcrossModelChange() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);

        _clean(auditorC, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _submitAt(auditorD, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 9_000, "epoch claim cut stays");
    }

    function test_suspensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        registry.setAuditorRoles(auditorD, 0);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_loweredQuorumConfirmsOnRepeatOnce() public {
        _fault(auditorA, SERVICE_A, INPUT);
        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(1, 1_000, true, true));
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.epochFault(EPOCH, agentId).minorCount, 1);
    }

    function test_graceEpoch_neverReplacesNewerStatusButStillCutsClaim() public {
        _enterEpoch(EPOCH + 1, 0);
        _clean(auditorC, SERVICE_A);
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(billing.epochFault(EPOCH, agentId).minorCount, 1);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 9_000);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "newer CLEAN stays");
        assertEq(_status(SERVICE_A).epoch, EPOCH + 1);
    }

    /// @dev Regression: a grace-epoch FAULT landing over an expired earlier FAULT rotates the round
    ///      so a pre-fault CLEAN vote from that epoch cannot combine with one new CLEAN vote.
    function test_graceEpoch_faultOverExpiredFaultRotatesRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);

        _enterEpoch(EPOCH + 1, 0);
        _submitAt(auditorA, EPOCH + 1, MODEL_A, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _enterEpoch(EPOCH + 2, 0);
        uint256 roundBefore = billing.reportRoundAt(EPOCH + 1, agentId, SERVICE_A);
        _submitAt(auditorB, EPOCH + 1, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorC, EPOCH + 1, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.reportRoundAt(EPOCH + 1, agentId, SERVICE_A), roundBefore + 1, "round rotated");

        _submitAt(auditorD, EPOCH + 1, MODEL_A, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_clearEpochFault_neverWorsensCapAndStopsAtFinality() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        assertEq(billing.epochFault(EPOCH, agentId).sellerCapBps, 6_000, "2^2 * 1,000");

        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(2, 5_000, true, true));
        billing.clearEpochFault(EPOCH, agentId, SERVICE_B);
        AntseedBillingAudits.EpochFault memory ef = billing.epochFault(EPOCH, agentId);
        assertEq(ef.minorCount, 1);
        assertEq(ef.sellerCapBps, 6_000, "clearing a fault never lowers the cap below 6,000");

        billing.clearEpochFault(EPOCH, agentId, SERVICE_A);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, BPS);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_A);

        // Clearing a CRITICAL fault restores full neutral; after finality it reverts.
        _fault(auditorA, SERVICE_C, EXCESSIVE_PRICE);
        _fault(auditorB, SERVICE_C, EXCESSIVE_PRICE);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 0);
        _enterEpoch(EPOCH + 2, 0);
        vm.expectRevert(AntseedBillingAudits.EpochFinal.selector);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_C);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 0);
    }

    function test_clearBillingServiceStatuses_bumpsRoundOnce() public {
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        uint256 roundBefore = billing.reportRound(agentId, SERVICE_A);

        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        billing.clearBillingServiceStatuses(agentId, services);

        assertEq(billing.reportRound(agentId, SERVICE_A), roundBefore + 1, "bumps round exactly once");
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(_status(SERVICE_A).modelHash, bytes32(0));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearBillingServiceStatuses(agentId, new bytes32[](0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearBillingServiceStatuses(agentId, new bytes32[](65));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.clearBillingServiceStatuses(agentId, services);
    }

    function test_expiresAfterValidity() public {
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        (uint32 c, uint32 m, uint32 s, uint32 cr) = billing.agentBillingStatus(agentId);
        assertEq(c + m + s + cr, 0);
    }

    // ── credits (KBF V2 model) ───────────────────────────────────────

    function test_credits_perAuditorWithPayoutRoutingAndModelOverride() public {
        address coldA = address(0xC01A);
        address coldB = address(0xC01B);
        _payoutNow(auditorA, coldA);
        _payoutNow(auditorB, coldB);

        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_credits(coldA), 1);
        assertEq(_credits(coldB), 1);
        assertEq(_credits(auditorA), 0);
        assertEq(_credits(auditorB), 0);

        _clean(auditorA, SERVICE_B);
        assertEq(_credits(coldA), 1);

        billing.setModelCreditsPerAudit(MODEL_B, 3);
        assertEq(billing.creditsFor(MODEL_A), 1);
        assertEq(billing.creditsFor(MODEL_B), 3);
        _submitAt(auditorA, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(coldA), 4);
    }

    function test_unstakedAgent_verdictWithoutClaimCutOrCredits() public {
        billPools.setPower(agentId2, EPOCH, 0);
        _submit(auditorA, _res(agentId2, SERVICE_A, FAULT, EXCESSIVE_PRICE));
        _submit(auditorB, _res(agentId2, SERVICE_A, FAULT, EXCESSIVE_PRICE));
        assertEq(uint8(billing.liveBillingVerdict(agentId2, SERVICE_A)), uint8(FAULT));
        assertEq(billing.epochFault(EPOCH, agentId2).criticalCount, 0);
        assertEq(verificationRegistry.agentClaimBps(agentId2, EPOCH), BPS);
        assertEq(_credits(auditorA) + _credits(auditorB), 0);
    }

    function test_refusedRewardsNeverBlockVerdicts() public {
        rewards.pause();
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 0);
        assertEq(billing.creditedAudits(EPOCH, auditorA, MODEL_A), 0);
    }

    function test_endToEnd_claim() public {
        _enterEpoch(EPOCH - 1, 0);
        rewards.setMaxAuditorShareBps(address(billing), 10_000);
        _enterEpoch(EPOCH, 0);
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        _enterEpoch(EPOCH + 3, 0);
        assertEq(rewards.claimAuditorReward(address(billing), EPOCH, auditorA), 2_000e18);
        assertEq(rewards.claimAuditorReward(address(billing), EPOCH, auditorB), 2_000e18);
    }

    // ── bounds & fuzz ────────────────────────────────────────────────

    function test_liveEffect_withinStipend() public {
        for (uint256 i; i < 40; ++i) {
            _submit(auditorA, _res(agentId, bytes32(100 + i), CLEAN, 0));
        }
        uint256 before = gasleft();
        billing.liveEffect(agentId);
        assertLt(before - gasleft(), 50_000);
    }

    /// @dev Expiry counters never drift across arbitrary verdicts (including CRITICAL), severity
    ///      mutations, clears, model changes and epoch advances.
    function testFuzz_expiryCountsMatchServices(uint256 seed) public {
        billing.setCategoryConfig(MINOR, AntseedBillingAudits.CategoryConfig(1, 1_000, true, true));
        billing.setCategoryConfig(SEVERE, AntseedBillingAudits.CategoryConfig(1, 5_000, true, true));
        billing.setCategoryConfig(CRITICAL, AntseedBillingAudits.CategoryConfig(1, 10_000, true, true));
        billing.setReportParams(1, 1, 1, 2);

        address[3] memory auditors = [auditorA, auditorB, auditorC];
        for (uint256 step; step < 16; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            if (r % 6 == 0 && verificationRegistry.currentEpoch() < EPOCH + 4) {
                _enterEpoch(verificationRegistry.currentEpoch() + 1, 0);
            }
            if (r % 9 == 0) {
                uint256 pick = (r >> 4) % 3;
                AntseedBillingAudits.Severity nextSev = pick == 0 ? MINOR : (pick == 1 ? SEVERE : CRITICAL);
                billing.setCheckSeverity(BillingCodes.CHECK_INPUT_OVERBILL, nextSev);
            }
            bytes32 service = bytes32(1 + (r >> 8) % 3);
            if (r % 11 == 0) {
                bytes32[] memory toClear = new bytes32[](1);
                toClear[0] = service;
                billing.clearBillingServiceStatuses(agentId, toClear);
                continue;
            }
            uint256 kind = (r >> 16) % 6;
            bytes32 model = (r >> 20) % 2 == 0 ? MODEL_A : MODEL_B;
            AntseedBillingAudits.ServiceBillingResult memory result;
            if (kind == 0) result = _res(agentId, service, CLEAN, 0);
            else if (kind == 1) result = _res(agentId, service, CLEAN, CLAIM_OVERCHARGE);
            else if (kind == 2) result = _res(agentId, service, FAULT, INPUT);
            else if (kind == 3) result = _res(agentId, service, FAULT, OUTPUT);
            else if (kind == 4) result = _res(agentId, service, FAULT, EXCESSIVE_PRICE);
            else result = _res(agentId, service, UNDETERMINED, 0);
            _submitAt(auditors[(r >> 24) % 3], verificationRegistry.currentEpoch(), model, _list(result));
        }

        uint256 clean;
        uint256 minor;
        uint256 severe;
        uint256 critical;
        uint256 nowEp = verificationRegistry.currentEpoch();
        for (uint256 i = 1; i <= 3; ++i) {
            AntseedBillingAudits.BillingServiceStatus memory s = _status(bytes32(i));
            if (nowEp >= s.validUntilEpoch) continue;
            if (s.verdict == CLEAN) ++clean;
            else if (s.verdict == FAULT && s.severity == MINOR) ++minor;
            else if (s.verdict == FAULT && s.severity == SEVERE) ++severe;
            else if (s.verdict == FAULT && s.severity == CRITICAL) ++critical;
        }
        (uint32 c, uint32 m, uint32 sv, uint32 cr) = billing.agentBillingStatus(agentId);
        assertEq(c, clean);
        assertEq(m, minor);
        assertEq(sv, severe);
        assertEq(cr, critical);
    }
}
