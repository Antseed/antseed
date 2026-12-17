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
    uint16 private constant TOKENIZER = BillingCodes.FAULT_TOKENIZER;

    AntseedBillingAudits.BillingVerdict private constant NONE = AntseedBillingAudits.BillingVerdict.NONE;
    AntseedBillingAudits.BillingVerdict private constant CLEAN = AntseedBillingAudits.BillingVerdict.CLEAN;
    AntseedBillingAudits.BillingVerdict private constant FAULT = AntseedBillingAudits.BillingVerdict.FAULT;
    AntseedBillingAudits.BillingVerdict private constant UNDETERMINED =
    AntseedBillingAudits.BillingVerdict.UNDETERMINED;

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
        verificationRegistry.setModule(SLOT, address(billing), _guardrails());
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

    /// @dev Penalty-only billing slot: may cut sellers and buyers and set faults, never bonuses.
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

    function _check(bool enabled, uint16 penaltyBps) private pure returns (AntseedBillingAudits.CheckConfig memory) {
        return AntseedBillingAudits.CheckConfig(enabled, penaltyBps);
    }

    function _penalty(uint8 checkBit) private view returns (uint16) {
        return billing.checkConfig(checkBit).penaltyBps;
    }

    // ── wiring & params ──────────────────────────────────────────────

    function test_constructorChecksAndDefaults() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = _newAuditorRegistry(address(otherGate));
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
        assertEq(billing.requiredFaultReports(), 2);
        assertEq(billing.faultReplacementReports(), 2);
        assertEq(billing.validityEpochs(), 2);
        assertEq(billing.configRound(), 0);
        assertEq(billing.enabledChecks(), INPUT | OUTPUT | IMPOSSIBLE | CLAIM_OVERCHARGE | EXCESSIVE_PRICE | TOKENIZER);
        assertEq(billing.observeChecks(), CLAIM_OVERCHARGE);
        assertEq(_penalty(BillingCodes.CHECK_INPUT_OVERBILL), 1_000);
        assertEq(_penalty(BillingCodes.CHECK_OUTPUT_OVERBILL), 5_000);
        assertEq(_penalty(BillingCodes.CHECK_IMPOSSIBLE_CACHE), 5_000);
        assertEq(_penalty(BillingCodes.CHECK_CLAIM_OVERCHARGE), 0);
        assertEq(_penalty(BillingCodes.CHECK_EXCESSIVE_PRICE), 5_000);
        assertEq(_penalty(BillingCodes.CHECK_TOKENIZER), 5_000);
        assertTrue(billing.checkConfig(BillingCodes.CHECK_CLAIM_OVERCHARGE).enabled);
        AntseedBillingAudits.CheckConfig memory unused = billing.checkConfig(6);
        assertFalse(unused.enabled);
        assertEq(unused.penaltyBps, 0);
    }

    function test_adminParamsValidation() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(0, 1, 2, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 6, 2, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 0, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 6, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 2, 2, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setReportParams(1, 1, 2, 2, 5);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.setReportParams(1, 1, 2, 2, 2);
        vm.expectEmit(false, false, false, true, address(billing));
        emit AntseedBillingAudits.ReportParamsSet(2, 1, 3, 4, 4);
        billing.setReportParams(2, 1, 3, 4, 4);
        assertEq(billing.requiredCleanReports(), 2);
        assertEq(billing.requiredFaultReports(), 3);
        assertEq(billing.faultReplacementReports(), 4);
        assertEq(billing.validityEpochs(), 4);

        // Check validation
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCheck(16, _check(true, 1_000));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCheck(6, _check(true, 10_001));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setCheck(6, _check(false, 1_000));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.checkConfig(16);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.setCheck(6, _check(true, 0));

        uint64 beforeRound = billing.configRound();
        billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(true, 1_000));
        assertEq(billing.configRound(), beforeRound, "no-op does not bump configRound");

        vm.expectEmit(true, false, false, true, address(billing));
        emit AntseedBillingAudits.CheckConfigSet(6, _check(true, 0), beforeRound + 1);
        billing.setCheck(6, _check(true, 0));
        assertEq(billing.configRound(), beforeRound + 1);
        assertTrue(billing.enabledChecks() & (uint16(1) << 6) != 0);
        assertTrue(billing.observeChecks() & (uint16(1) << 6) != 0, "penalty 0 is observe-only");

        billing.setCheck(6, _check(true, 2_500));
        assertEq(billing.configRound(), beforeRound + 2, "a penalty change alone restarts the votes");
        assertEq(_penalty(6), 2_500);
        assertTrue(billing.observeChecks() & (uint16(1) << 6) == 0);

        billing.setCheck(6, _check(false, 0));
        assertEq(billing.configRound(), beforeRound + 3);
        assertTrue(billing.enabledChecks() & (uint16(1) << 6) == 0);
        assertTrue(billing.observeChecks() & (uint16(1) << 6) == 0);

        // Batch update bumps configRound once; an unchanged batch bumps nothing.
        uint8[] memory bits = new uint8[](2);
        AntseedBillingAudits.CheckConfig[] memory configs = new AntseedBillingAudits.CheckConfig[](2);
        bits[0] = 6;
        bits[1] = 7;
        configs[0] = _check(true, 1_000);
        configs[1] = _check(true, 8_000);
        billing.setChecks(bits, configs);
        assertEq(billing.configRound(), beforeRound + 4);
        assertEq(_penalty(6), 1_000);
        assertEq(_penalty(7), 8_000);
        billing.setChecks(bits, configs);
        assertEq(billing.configRound(), beforeRound + 4);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setChecks(new uint8[](0), new AntseedBillingAudits.CheckConfig[](0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setChecks(bits, new AntseedBillingAudits.CheckConfig[](1));
        configs[1] = _check(false, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setChecks(bits, configs);

        // Credit params (creditsPerAudit == 0 enables allowlist-only crediting via modelCreditsPerAudit)
        billing.setCreditsPerAudit(0);
        assertEq(billing.creditsPerAudit(), 0);
        billing.setCreditsPerAudit(1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setMaxCreditsPerModelPerEpoch(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setModelCreditsPerAudit(bytes32(0), 2);
    }

    function test_disabledCheckCannotBeSubmitted() public {
        billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(false, 0));
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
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

        roster.setAuditorRoles(auditorA, 0);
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
        // H-8: self-owned agents are skipped without reverting the batch, earn no credits, and record no verdict.
        vm.prank(sellerOwner);
        vm.expectEmit(true, true, false, false, address(billing));
        emit AntseedBillingAudits.SelfAuditSkipped(agentId, MODEL_A);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(_credits(sellerOwner), 0);

        // Batch containing an unsolicited self-owned agent still processes other honest agents.
        vm.prank(address(0x0A22));
        uint256 honestAgent = identity.register();
        billPools.setPower(honestAgent, EPOCH, 1e18);
        _payoutNow(auditorA, sellerOwner);
        AntseedBillingAudits.ServiceBillingResult[] memory batch = new AntseedBillingAudits.ServiceBillingResult[](2);
        batch[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        batch[1] = _res(honestAgent, SERVICE_A, CLEAN, 0);
        vm.prank(auditorA);
        vm.expectEmit(true, true, false, false, address(billing));
        emit AntseedBillingAudits.SelfAuditSkipped(agentId, MODEL_A);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, batch);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE), "payout-owned agent skipped");
        assertEq(uint8(billing.liveBillingVerdict(honestAgent, SERVICE_A)), uint8(CLEAN), "other agent still audited");
        assertEq(_credits(sellerOwner), 1, "honest staked agent in batch still credited");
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
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, uint16(1) << 6))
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

    // ── verdicts, per-check penalties & observe-only checks ──────────

    function test_clean_oneReportRecordsAndMarksNothing() public {
        _clean(auditorA, SERVICE_A);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.penaltyBps, 0);
        assertEq(s.modelHash, MODEL_A);
        assertEq(s.epoch, EPOCH);
        assertEq(s.validUntilEpoch, EPOCH + 2);
        assertTrue(billing.isBillingClean(agentId));
        (uint32 clean, uint32 faults, uint16 penalty) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(penalty, 0);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0, "clean agent costs settlements nothing");
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
    }

    function test_tokenizer_halvesRewardsAndNeedsTwoReports() public {
        _fault(auditorA, SERVICE_A, TOKENIZER);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        _fault(auditorB, SERVICE_A, TOKENIZER);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(s.penaltyBps, 5_000);
        assertEq(s.faultFlags, TOKENIZER);
        IVerificationModule.Effect memory live = billing.liveEffect(agentId);
        assertEq(live.sellerCapBps, 5_000);
        assertEq(live.buyerCapBps, 5_000);
        assertEq(live.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);
    }

    function test_excessivePrice_halvesRewardsAndNeedsTwoReports() public {
        // A single auditor alone confirms nothing.
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // A second distinct auditor confirms FAULT_EXCESSIVE_PRICE -> 50% live cut + FLAG_FAULT.
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(s.penaltyBps, 5_000);
        assertEq(s.faultFlags, EXCESSIVE_PRICE);
        assertFalse(billing.isBillingClean(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);

        IVerificationModule.Effect memory live = billing.liveEffect(agentId);
        assertEq(live.sellerCapBps, 5_000);
        assertEq(live.buyerCapBps, 5_000);
        assertEq(live.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);

        // 1 CLEAN does not clear a live fault; 2 CLEANs restore 100% live.
        _clean(auditorC, SERVICE_A);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(billing.liveEffect(agentId).buyerCapBps, BPS);
        assertEq(billing.liveEffect(agentId).flags, 0);
        assertTrue(billing.isBillingClean(agentId));
    }

    function test_excessivePrice_observeOnlyThenPenalized() public {
        billing.setCheck(BillingCodes.CHECK_EXCESSIVE_PRICE, _check(true, 0));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, EXCESSIVE_PRICE));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "CLEAN needs one report");
        assertEq(_status(SERVICE_A).observedFlags, 0, "an observation needs a confirmation");

        vm.expectEmit(true, true, true, true, address(billing));
        emit AntseedBillingAudits.BillingCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, EXCESSIVE_PRICE);
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, EXCESSIVE_PRICE));
        assertEq(_status(SERVICE_A).observedFlags, EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);

        // A penalty again bumps configRound: 2 fresh reports are needed.
        billing.setCheck(BillingCodes.CHECK_EXCESSIVE_PRICE, _check(true, 5_000));
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS, "votes from the earlier config do not count");
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);
        assertEq(billing.liveEffect(agentId).buyerCapBps, 5_000);
    }

    function test_perCheckAgreement_differentChecksConfirmNothing() public {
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
        assertEq(s.penaltyBps, 5_000, "highest confirmed check penalty, not the sum");
        assertEq(s.faultFlags, INPUT | OUTPUT);
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 5_000);
        assertEq(e.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);
    }

    function test_partialAgreement_confirmsOnlyTheSharedCheckThenEscalates() public {
        billing.setCheck(7, _check(true, 8_000));
        uint16 harsh = uint16(1) << 7;

        _fault(auditorA, SERVICE_A, INPUT | OUTPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.faultFlags, INPUT, "only INPUT has two auditors");
        assertEq(s.penaltyBps, 1_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);

        // The confirmation started a new round: two fresh OUTPUT votes escalate to its higher penalty.
        _fault(auditorA, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 1_000, "the earlier round's OUTPUT vote no longer counts");
        _fault(auditorC, SERVICE_A, OUTPUT);
        s = _status(SERVICE_A);
        assertEq(s.faultFlags, INPUT | OUTPUT, "flags merge within the epoch");
        assertEq(s.penaltyBps, 5_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // A check with an equal penalty adds its flag but never adds to the service's penalty.
        _fault(auditorA, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, SERVICE_A, IMPOSSIBLE);
        s = _status(SERVICE_A);
        assertEq(s.faultFlags, INPUT | OUTPUT | IMPOSSIBLE);
        assertEq(s.penaltyBps, 5_000);

        _fault(auditorA, SERVICE_A, harsh);
        _fault(auditorB, SERVICE_A, harsh);
        s = _status(SERVICE_A);
        assertEq(s.penaltyBps, 8_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 2_000);

        (, uint32 faults, uint16 penalty) = billing.agentBillingStatus(agentId);
        assertEq(faults, 1, "one service counted once");
        assertEq(penalty, 8_000);
    }

    function test_linearPenalty_sumsFaultedServicesAndCapsAt100Percent() public {
        // Three input overbills cost 3 x 10% = 30%.
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        _fault(auditorA, SERVICE_C, INPUT);
        _fault(auditorB, SERVICE_C, INPUT);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 7_000);
        (, uint32 faults, uint16 penalty) = billing.agentBillingStatus(agentId);
        assertEq(faults, 3);
        assertEq(penalty, 3_000);

        // Input (10%) + impossible cache (50%) on two services = 60%.
        _fault(auditorA, SERVICE_B, IMPOSSIBLE);
        _fault(auditorB, SERVICE_B, IMPOSSIBLE);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 3_000, "10% + 50% + 10%");

        // Output on the third service: 10% + 50% + 50% = 110%, capped at 100%.
        _fault(auditorA, SERVICE_C, OUTPUT);
        _fault(auditorB, SERVICE_C, OUTPUT);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 0, "saturates at 0");
        assertEq(billing.liveEffect(agentId).buyerCapBps, 0);
        (, faults, penalty) = billing.agentBillingStatus(agentId);
        assertEq(faults, 3);
        assertEq(penalty, BPS);
    }

    function test_penaltyFrozenAtConfirmation() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 1_000);

        // Raising the check's penalty never touches the recorded fault.
        billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(true, 6_000));
        assertEq(_status(SERVICE_A).penaltyBps, 1_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);

        // A fault confirmed under the new config carries the new penalty.
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        assertEq(_status(SERVICE_B).penaltyBps, 6_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 3_000, "10% frozen + 60%");

        // Lowering it, or turning the check observe-only, never lowers recorded faults either.
        billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(true, 0));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 3_000);
    }

    function test_observeOnly_needsConfirmationAndNeverPenalizes() public {
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE));
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.observedFlags, 0, "one report confirms the CLEAN, not the observation");

        vm.expectEmit(true, true, true, true, address(billing));
        emit AntseedBillingAudits.BillingCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, CLAIM_OVERCHARGE);
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE));
        s = _status(SERVICE_A);
        assertEq(s.observedFlags, CLAIM_OVERCHARGE);
        assertTrue(billing.isBillingClean(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), 0, "observe-only never marks active");
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // A FAULT with an observe-only flag never overwrites CLEAN or cuts anything.
        _submit(auditorC, _res(agentId, SERVICE_A, FAULT, CLAIM_OVERCHARGE));
        _submit(auditorD, _res(agentId, SERVICE_A, FAULT, CLAIM_OVERCHARGE));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // Giving CLAIM_OVERCHARGE a penalty bumps configRound; it is no longer allowed on a CLEAN.
        billing.setCheck(BillingCodes.CHECK_CLAIM_OVERCHARGE, _check(true, 2_000));
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE))
        );

        _fault(auditorA, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "needs 2 fresh votes");
        _fault(auditorB, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_status(SERVICE_A).penaltyBps, 2_000);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 8_000);
    }

    function test_dynamicNewCheckBit_noRedeployment() public {
        uint8 newBit = 7;
        uint16 newFlag = uint16(1) << newBit;

        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, newFlag))
        );

        billing.setCheck(newBit, _check(true, 0));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, newFlag));
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, newFlag));
        assertEq(_status(SERVICE_A).observedFlags, newFlag);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        billing.setCheck(newBit, _check(true, 1_500));
        _fault(auditorA, SERVICE_A, newFlag);
        _fault(auditorB, SERVICE_A, newFlag);
        assertEq(_status(SERVICE_A).penaltyBps, 1_500);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 8_500);
    }

    function test_configChangeAfterRecordNeverCorruptsExpiryCounts() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        (, uint32 faults, uint16 penalty) = billing.agentBillingStatus(agentId);
        assertEq(faults, 1);
        assertEq(penalty, 1_000);

        billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(true, 10_000));

        _clean(auditorC, SERVICE_A);
        _clean(auditorD, SERVICE_A);
        uint32 clean;
        (clean, faults, penalty) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(penalty, 0);
    }

    function test_requiredFaultReports_appliesToEveryCheck() public {
        billing.setReportParams(1, 1, 3, 2, 2);
        _fault(auditorA, SERVICE_A, EXCESSIVE_PRICE);
        _fault(auditorB, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE), "2 of 3");
        _fault(auditorC, SERVICE_A, EXCESSIVE_PRICE);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _submit(auditorA, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        _submit(auditorB, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        assertEq(billing.serviceStatus(agentId, SERVICE_B).observedFlags, 0, "observe-only too");
        _submit(auditorC, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        assertEq(billing.serviceStatus(agentId, SERVICE_B).observedFlags, CLAIM_OVERCHARGE);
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
    }

    function test_faultExtensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 2);

        _clean(auditorC, SERVICE_A);
        uint256 round = billing.reportRound(agentId, SERVICE_A);

        // Same epoch, flags and penalty: only the expiry moves.
        billing.setReportParams(1, 1, 2, 2, 3);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(billing.reportRound(agentId, SERVICE_A), round, "one report extends nothing");
        _fault(auditorB, SERVICE_A, INPUT);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.validUntilEpoch, EPOCH + 3);
        assertEq(s.faultFlags, INPUT);
        assertEq(s.penaltyBps, 1_000);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1, "the extension starts a new round");

        _clean(auditorD, SERVICE_A);
        assertEq(
            uint8(billing.liveBillingVerdict(agentId, SERVICE_A)),
            uint8(FAULT),
            "a CLEAN from before the extension no longer counts"
        );
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    function test_suspensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        roster.setAuditorRoles(auditorD, 0);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(NONE));
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_loweredQuorumConfirmsOnRepeatOnce() public {
        _fault(auditorA, SERVICE_A, INPUT);
        billing.setReportParams(1, 1, 1, 2, 2);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_graceEpoch_neverReplacesNewerStatus() public {
        _enterEpoch(EPOCH + 1, 0);
        // C-2: A single E+1 CLEAN (pre-fault) must NOT suppress a confirmed grace-epoch E FAULT.
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));

        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "grace FAULT overrides pre-fault E+1 CLEAN");
        assertEq(_status(SERVICE_A).epoch, EPOCH);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);

        // Once 2 fresh E+1 CLEANs explicitly clear the FAULT, a subsequent grace-epoch E FAULT does not resurrect it.
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "1 CLEAN cannot clear");
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "2 CLEANs clear the FAULT");
        assertEq(_status(SERVICE_A).epoch, EPOCH + 1);

        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, OUTPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, OUTPUT)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "remediated E+1 CLEAN blocks stale E FAULT");

        // Grace-epoch UNDETERMINED / CLEAN still never replaces a newer E+1 status, and pre-fault E+1 UNDETERMINED
        // never suppresses a confirmed grace-epoch E FAULT.
        _submit(auditorC, _res(agentId, SERVICE_B, UNDETERMINED, 0));
        assertEq(_status(SERVICE_B).epoch, EPOCH + 1);
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, CLEAN, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_B)), uint8(UNDETERMINED), "grace CLEAN never replaces E+1");
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_B)), uint8(FAULT), "grace FAULT overrides E+1 UNDETERMINED");
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // A milder grace-epoch E FAULT never downgrades a harsher E+1 FAULT, while a harsher
        // grace-epoch E FAULT upgrades a milder E+1 FAULT (REG-2).
        _fault(auditorA, SERVICE_C, INPUT);
        _fault(auditorB, SERVICE_C, INPUT);
        assertEq(_status(SERVICE_C).epoch, EPOCH + 1);
        assertEq(_status(SERVICE_C).penaltyBps, 1_000);
        _submitAt(auditorC, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_C, FAULT, OUTPUT)));
        _submitAt(auditorD, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_C, FAULT, OUTPUT)));
        assertEq(_status(SERVICE_C).epoch, EPOCH + 1, "newer E+1 epoch stays");
        assertEq(_status(SERVICE_C).validUntilEpoch, EPOCH + 3, "newer E+1 validity stays");
        assertEq(_status(SERVICE_C).penaltyBps, 5_000, "harsher grace FAULT upgrades milder E+1 FAULT");
        assertEq(_status(SERVICE_C).faultFlags, INPUT | OUTPUT);

        // Once E+1 holds the harsher 50% FAULT, a milder 10% grace FAULT is ignored without rotating the round.
        uint256 roundBeforeMild = billing.reportRound(agentId, SERVICE_C);
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_C, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_C, FAULT, INPUT)));
        assertEq(_status(SERVICE_C).penaltyBps, 5_000);
        assertEq(billing.reportRound(agentId, SERVICE_C), roundBeforeMild, "milder grace fault is a no-op");
    }

    /// @dev REG-2: A self-induced mild E+1 FAULT (10%) can neither shield against a severe (50%)
    ///      grace-epoch E FAULT nor pre-clear E via E+1 remediation, and live FAULTs never downgrade.
    function test_reg2_mildNewEpochFaultCannotShieldOrClearSevereGraceFault() public {
        _enterEpoch(EPOCH + 1, 0);

        // Attack A: Trigger 10% INPUT in E+1, then 50% OUTPUT for grace-epoch E arrives.
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);

        // One pre-upgrade CLEAN in E+1 must NOT combine with one post-upgrade CLEAN after E's 50% lands.
        _clean(auditorC, SERVICE_A);

        _submitAt(auditorC, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, OUTPUT)));
        _submitAt(auditorD, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, OUTPUT)));
        assertEq(_status(SERVICE_A).penaltyBps, 5_000, "50% grace fault upgrades 10% E+1 fault");
        assertEq(_status(SERVICE_A).faultFlags, INPUT | OUTPUT);
        assertEq(_status(SERVICE_A).epoch, EPOCH + 1);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 3);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "round rotated on upgrade");

        // Attack B: Trigger 10% INPUT in E+1, immediately clear it with 2 E+1 CLEANs, then E's 50% arrives.
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        _clean(auditorC, SERVICE_B);
        _clean(auditorD, SERVICE_B);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_B)), uint8(CLEAN));

        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        assertEq(
            uint8(billing.liveBillingVerdict(agentId, SERVICE_B)),
            uint8(FAULT),
            "clearing an E+1 fault must NOT suppress a grace-epoch E fault"
        );
        assertEq(_status(SERVICE_B).penaltyBps, 5_000);
        assertEq(_status(SERVICE_B).epoch, EPOCH);

        // Attack C: Live 50% fault cannot be downgraded to 10% by committing a 10% fault in E+1 or on another model.
        _fault(auditorC, SERVICE_B, INPUT);
        _fault(auditorD, SERVICE_B, INPUT);
        assertEq(_status(SERVICE_B).penaltyBps, 5_000, "10% E+1 fault cannot downgrade live 50% E fault");
        assertEq(_status(SERVICE_B).faultFlags, OUTPUT | INPUT);
        assertEq(_status(SERVICE_B).epoch, EPOCH + 1);
        assertEq(_status(SERVICE_B).validUntilEpoch, EPOCH + 3);

        _submitAt(auditorA, EPOCH + 1, MODEL_B, _list(_res(agentId, SERVICE_B, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH + 1, MODEL_B, _list(_res(agentId, SERVICE_B, FAULT, INPUT)));
        assertEq(_status(SERVICE_B).penaltyBps, 5_000, "cross-model 10% fault cannot downgrade live 50% fault");
    }

    /// @dev Clearing a merged `(E, E+1)` fault with 2 fresh `E+1` CLEANs records remediation for `E`
    ///      via oldest-epoch provenance, blocking a later grace-epoch `E` fault from resurrecting
    ///      the remediated fault (in both `E -> E+1` and `E+1 -> E` merge orders), while leaving
    ///      new `E+1` faults and `E+1`-only fault clears unaffected.
    function test_mergedFaultClearedInNewEpochBlocksGraceFaultResurrection() public {
        // Order A: E fault lands first, then E+1 fault merges into it (advancing service.epoch to E+1).
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).epoch, EPOCH);

        _enterEpoch(EPOCH + 1, 0);
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).epoch, EPOCH + 1, "merged fault carries newer epoch");
        assertEq(_status(SERVICE_A).penaltyBps, 5_000);
        assertEq(_status(SERVICE_A).faultFlags, INPUT | OUTPUT);

        // 2 fresh E+1 CLEANs clear the merged fault.
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "1 CLEAN cannot clear");
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN), "2 CLEANs clear merged fault");
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // A fresh grace-epoch E fault quorum is blocked from resurrecting the remediated E fault.
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, IMPOSSIBLE)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, FAULT, IMPOSSIBLE)));
        assertEq(
            uint8(billing.liveBillingVerdict(agentId, SERVICE_A)),
            uint8(CLEAN),
            "remediated merged E fault must not resurrect from grace epoch"
        );
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // Order B: Mild E+1 fault lands first, harsher grace-epoch E fault upgrades/merges into it,
        // then 2 fresh E+1 CLEANs clear the merged fault; a subsequent grace-epoch E fault is blocked.
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        _submitAt(auditorC, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        _submitAt(auditorD, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, OUTPUT)));
        assertEq(_status(SERVICE_B).epoch, EPOCH + 1);
        assertEq(_status(SERVICE_B).penaltyBps, 5_000);

        _clean(auditorC, SERVICE_B);
        _clean(auditorD, SERVICE_B);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_B)), uint8(CLEAN));

        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, IMPOSSIBLE)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_B, FAULT, IMPOSSIBLE)));
        assertEq(
            uint8(billing.liveBillingVerdict(agentId, SERVICE_B)),
            uint8(CLEAN),
            "cleared upgraded (E+1 <- E) fault must also block stale E faults"
        );
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);

        // New E+1 violations on SERVICE_A can still be recorded normally after remediation.
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 9_000);
    }

    function test_h10_creditsPerAuditZeroLimitsCreditsToAllowlistedModels() public {
        billing.setCreditsPerAudit(0);
        billing.setModelCreditsPerAudit(MODEL_A, 2);
        // Fake unconfigured modelHash earns 0 credits.
        _submitAt(auditorA, EPOCH, keccak256("fake-model"), _list(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        assertEq(_credits(auditorA), 0, "unconfigured modelHash earns no credits when creditsPerAudit == 0");
        // Explicitly configured modelHash still earns credits.
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(auditorA), 2);
    }

    function test_new1_undeterminedNeverClearsLiveFault() public {
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // Even 2+ UNDETERMINED reports on same or different model never clear a standing FAULT.
        _submit(auditorC, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        _submit(auditorD, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "UNDETERMINED cannot clear FAULT");
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        _submitAt(auditorA, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        _submitAt(auditorB, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT), "cross-model UNDETERMINED cannot clear FAULT");
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // Next epoch (while FAULT is still live): UNDETERMINED still cannot clear FAULT.
        _enterEpoch(EPOCH + 1, 0);
        _submit(auditorA, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        _submit(auditorB, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.liveEffect(agentId).sellerCapBps, 5_000);

        // Positive proof (2 CLEAN reports) DOES clear the FAULT.
        _clean(auditorC, SERVICE_A);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(billing.liveBillingVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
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
        (uint32 c, uint32 f, uint16 p) = billing.agentBillingStatus(agentId);
        assertEq(c + f, 0);
        assertEq(p, 0);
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

    function test_unstakedAgent_verdictWithoutCredits() public {
        billPools.setPower(agentId2, EPOCH, 0);
        _submit(auditorA, _res(agentId2, SERVICE_A, FAULT, EXCESSIVE_PRICE));
        _submit(auditorB, _res(agentId2, SERVICE_A, FAULT, EXCESSIVE_PRICE));
        assertEq(uint8(billing.liveBillingVerdict(agentId2, SERVICE_A)), uint8(FAULT));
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
        // Worst-case active fault path: max validity (4 expiry buckets), cold accounts & storage,
        // checked through the registry at `MIN_MODULE_CALL_GAS` (25,000).
        billing.setReportParams(1, 1, 2, 2, billing.MAX_VALIDITY_EPOCHS());
        for (uint256 i; i < 40; ++i) {
            _submit(auditorA, _res(agentId, bytes32(100 + i), CLEAN, 0));
        }
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + billing.MAX_VALIDITY_EPOCHS());

        uint32 stipend = verificationRegistry.MIN_MODULE_CALL_GAS();
        verificationRegistry.setModuleCallGasLimit(stipend);

        vm.cool(address(billing));
        vm.cool(address(gate));
        IVerificationModule.Effect memory effect = billing.liveEffect{ gas: stipend }(agentId);
        assertEq(effect.sellerCapBps, 5_000);
        assertEq(effect.buyerCapBps, 5_000);
        assertEq(effect.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);

        vm.cool(address(billing));
        vm.cool(address(gate));
        vm.cool(address(verificationRegistry));
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        assertEq(sellerBps, 5_000, "cold settlement at MIN_MODULE_CALL_GAS enforces billing penalty");
        assertEq(buyerBps, 5_000);
    }

    /// @dev Expiry counters and penalty sums never drift across arbitrary verdicts, penalty changes,
    ///      clears, model changes and epoch advances.
    function testFuzz_expiryCountsMatchServices(uint256 seed) public {
        billing.setReportParams(1, 1, 1, 1, 2);

        address[3] memory auditors = [auditorA, auditorB, auditorC];
        for (uint256 step; step < 16; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            if (r % 6 == 0 && verificationRegistry.currentEpoch() < EPOCH + 4) {
                _enterEpoch(verificationRegistry.currentEpoch() + 1, 0);
            }
            if (r % 9 == 0) {
                uint256 pick = (r >> 4) % 3;
                uint16 nextPenalty = pick == 0 ? 1_000 : (pick == 1 ? 5_000 : 10_000);
                billing.setCheck(BillingCodes.CHECK_INPUT_OVERBILL, _check(true, nextPenalty));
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
        uint256 faults;
        uint256 penalty;
        uint256 nowEp = verificationRegistry.currentEpoch();
        for (uint256 i = 1; i <= 3; ++i) {
            AntseedBillingAudits.BillingServiceStatus memory s = _status(bytes32(i));
            if (nowEp >= s.validUntilEpoch) continue;
            if (s.verdict == CLEAN) {
                ++clean;
                assertEq(s.penaltyBps, 0);
            } else if (s.verdict == FAULT) {
                ++faults;
                assertGt(s.penaltyBps, 0);
                penalty += s.penaltyBps;
            }
        }
        if (penalty > BPS) penalty = BPS;
        (uint32 c, uint32 f, uint16 p) = billing.agentBillingStatus(agentId);
        assertEq(c, clean);
        assertEq(f, faults);
        assertEq(p, penalty);
        assertEq(billing.liveEffect(agentId).sellerCapBps, faults == 0 ? BPS : BPS - penalty);
    }
}
