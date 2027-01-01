// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedIntegrityAudits, IntegrityCodes } from "../../../verification/modules/AntseedIntegrityAudits.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { IntegrityPenalties } from "./IntegrityPenalties.sol";
import { OwnAudit } from "./OwnAudit.sol";

contract AntseedIntegrityAuditsTest is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant SLOT = 3;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant SERVICE_C = bytes32(uint256(3));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    string private constant EVIDENCE_URI = "ipfs://bafyexampleevidence";

    uint16 private constant INPUT = IntegrityCodes.FAULT_INPUT_OVERBILL;
    uint16 private constant OUTPUT = IntegrityCodes.FAULT_OUTPUT_OVERBILL;
    uint16 private constant IMPOSSIBLE = IntegrityCodes.FAULT_IMPOSSIBLE_CACHE;
    uint16 private constant CLAIM_OVERCHARGE = IntegrityCodes.FAULT_CLAIM_OVERCHARGE;
    uint16 private constant TOKENIZER = IntegrityCodes.FAULT_TOKENIZER;
    uint16 private constant SIGNATURE_ANTHROPIC = IntegrityCodes.FAULT_SIGNATURE_ANTHROPIC;
    uint16 private constant SIGNATURE_OPENAI = IntegrityCodes.FAULT_SIGNATURE_OPENAI;
    uint16 private constant SIGNATURE_GOOGLE = IntegrityCodes.FAULT_SIGNATURE_GOOGLE;

    AntseedIntegrityAudits.IntegrityVerdict private constant NONE = AntseedIntegrityAudits.IntegrityVerdict.NONE;
    AntseedIntegrityAudits.IntegrityVerdict private constant CLEAN = AntseedIntegrityAudits.IntegrityVerdict.CLEAN;
    AntseedIntegrityAudits.IntegrityVerdict private constant FAULT = AntseedIntegrityAudits.IntegrityVerdict.FAULT;
    AntseedIntegrityAudits.IntegrityVerdict private constant UNDETERMINED =
    AntseedIntegrityAudits.IntegrityVerdict.UNDETERMINED;

    MockERC8004Registry private identity;
    AntseedIntegrityAudits private integrity;

    address private sellerOwner = address(0x0A11);
    address private auditorA = address(0xA1);
    address private auditorB = address(0xB2);
    address private auditorC = address(0xC3);
    address private auditorD = address(0xD4);
    uint256 private agentId;
    uint256 private agentId2;
    uint32 private roleIntegrity;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        _enterEpoch(EPOCH - 1, 1_000);

        integrity = new AntseedIntegrityAudits(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        IntegrityPenalties.enable(integrity);
        verificationRegistry.setModule(SLOT, address(integrity), _guardrails());
        rewards.setAudit(address(integrity), true);
        _startRewards();

        roleIntegrity = registry.ROLE_INTEGRITY();
        _addAuditor(auditorA, roleIntegrity);
        _addAuditor(auditorB, roleIntegrity);
        _addAuditor(auditorC, roleIntegrity);
        _addAuditor(auditorD, roleIntegrity);

        vm.startPrank(sellerOwner);
        agentId = identity.register();
        agentId2 = identity.register();
        vm.stopPrank();

        _enterEpoch(EPOCH, 1_000);
        for (uint256 e = EPOCH - 1; e <= EPOCH + 8; ++e) {
            pools.setPower(agentId, e, 1e18);
            pools.setPower(agentId2, e, 1e18);
            gate.setBudget(address(rewards), e, 10_000e18);
        }
    }

    // ── helpers ──────────────────────────────────────────────────────

    /// @dev Penalty-only integrity slot: may cut sellers and buyers and set faults, never bonuses.
    function _guardrails() private pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.canRevokeBonuses = true;
    }

    function _res(uint256 agent, bytes32 service, AntseedIntegrityAudits.IntegrityVerdict verdict, uint16 flags)
        private
        pure
        returns (AntseedIntegrityAudits.ServiceIntegrityResult memory)
    {
        return AntseedIntegrityAudits.ServiceIntegrityResult(agent, service, verdict, flags);
    }

    function _list(AntseedIntegrityAudits.ServiceIntegrityResult memory r)
        private
        pure
        returns (AntseedIntegrityAudits.ServiceIntegrityResult[] memory list)
    {
        list = new AntseedIntegrityAudits.ServiceIntegrityResult[](1);
        list[0] = r;
    }

    function _submitAt(
        address auditor,
        uint256 epoch,
        bytes32 model,
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list
    ) private {
        vm.prank(auditor);
        integrity.submitIntegrityAudits(OwnAudit.integrity(epoch, model, EVIDENCE, EVIDENCE_URI, list));
    }

    function _submit(address auditor, AntseedIntegrityAudits.ServiceIntegrityResult memory r) private {
        _submitAt(auditor, verificationRegistry.currentEpoch(), MODEL_A, _list(r));
    }

    function _fault(address auditor, bytes32 service, uint16 flags) private {
        _submit(auditor, _res(agentId, service, FAULT, flags));
    }

    function _clean(address auditor, bytes32 service) private {
        _submit(auditor, _res(agentId, service, CLEAN, 0));
    }

    function _status(bytes32 service) private view returns (AntseedIntegrityAudits.IntegrityServiceStatus memory) {
        return integrity.serviceStatus(agentId, service);
    }

    /// @dev The service's verdict while it counts, `NONE` once it expired.
    function _liveVerdict(uint256 agent, bytes32 service)
        private
        view
        returns (AntseedIntegrityAudits.IntegrityVerdict)
    {
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = integrity.serviceStatus(agent, service);
        return integrity.currentEpoch() < s.validUntilEpoch ? s.verdict : NONE;
    }

    /// @dev The agent's live `CLEAN` and `FAULT` services and the sum of the faults' penalties, capped at 10,000:
    ///      `_expiryCounts` (slot 15), whose words pack the clean count, the fault count and the penalty sum.
    function _integrityStatus(uint256 agent) private view returns (uint256 clean, uint256 faults, uint256 penalty) {
        bytes32 counts = keccak256(abi.encode(agent, uint256(15)));
        uint256 epoch = integrity.currentEpoch();
        for (uint256 until = epoch + 1; until <= epoch + integrity.MAX_VALIDITY_EPOCHS(); ++until) {
            uint256 word = uint256(vm.load(address(integrity), keccak256(abi.encode(until, counts))));
            clean += uint32(word);
            faults += uint32(word >> 32);
            penalty += uint32(word >> 64);
        }
        if (penalty > BPS) penalty = BPS;
    }

    function _isIntegrityClean(uint256 agent) private view returns (bool) {
        (uint256 clean, uint256 faults,) = _integrityStatus(agent);
        return clean > 0 && faults == 0;
    }

    /// @dev Distinct reporters behind `verdict` under `key`: `counts`, the first word of its round in `_rounds` (slot 13).
    function _reportCount(bytes32 key, AntseedIntegrityAudits.IntegrityVerdict verdict) private view returns (uint256) {
        bytes32 round = keccak256(abi.encode(key, uint256(13)));
        return uint256(vm.load(address(integrity), keccak256(abi.encode(verdict, round))));
    }

    /// @dev Distinct reporters behind `checkBit` under `key`: `faultBits`, the third word of its round in `_rounds`.
    function _faultFlagCount(bytes32 key, uint8 checkBit) private view returns (uint256) {
        uint256 round = uint256(keccak256(abi.encode(key, uint256(13))));
        return (uint256(vm.load(address(integrity), bytes32(round + 2))) >> (16 * uint256(checkBit))) & 0xffff;
    }

    function _credits(address recipient) private view returns (uint256) {
        return rewards.recipientCredits(EPOCH, recipient);
    }

    function _check(bool enabled, uint16 penaltyBps) private pure returns (AntseedIntegrityAudits.CheckConfig memory) {
        return AntseedIntegrityAudits.CheckConfig(enabled, penaltyBps, enabled ? 2 : 0);
    }

    /// @dev Every check keeps its penalty and needs `reports` reporters.
    function _requireFaultReports(uint8 reports) private {
        for (uint8 bit; bit <= IntegrityCodes.CHECK_TOKENIZER; ++bit) {
            integrity.setCheck(bit, AntseedIntegrityAudits.CheckConfig(true, _penalty(bit), reports));
        }
    }

    function _penalty(uint8 checkBit) private view returns (uint16) {
        return integrity.checkConfig(checkBit).penaltyBps;
    }

    // ── wiring & params ──────────────────────────────────────────────

    function test_constructorChecksAndDefaults() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedIntegrityAudits(
            address(otherRegistry), address(rewards), address(pools), address(identity), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedIntegrityAudits(address(registry), address(0x1234), address(pools), address(identity), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedIntegrityAudits(address(registry), address(0), address(pools), address(identity), address(this));

        integrity = new AntseedIntegrityAudits(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        assertEq(integrity.requiredRole(), roleIntegrity);
        assertEq(integrity.requiredCleanReports(), 1);
        assertEq(integrity.requiredUndeterminedReports(), 1);
        assertEq(integrity.faultReplacementReports(), 2);
        assertEq(integrity.validityEpochs(), 2);
        assertEq(integrity.configRound(), 0);
        assertEq(integrity.enabledChecks(), INPUT | OUTPUT | IMPOSSIBLE | CLAIM_OVERCHARGE | TOKENIZER);
        assertEq(integrity.observeChecks(), integrity.enabledChecks(), "no check has a penalty at deployment");
        assertEq(_penalty(IntegrityCodes.CHECK_INPUT_OVERBILL), 0);
        assertEq(_penalty(IntegrityCodes.CHECK_OUTPUT_OVERBILL), 0);
        assertEq(_penalty(IntegrityCodes.CHECK_IMPOSSIBLE_CACHE), 0);
        assertEq(_penalty(IntegrityCodes.CHECK_CLAIM_OVERCHARGE), 0);
        assertEq(_penalty(IntegrityCodes.CHECK_TOKENIZER), 0);
        assertTrue(integrity.checkConfig(IntegrityCodes.CHECK_CLAIM_OVERCHARGE).enabled);
        for (uint8 bit; bit < IntegrityCodes.CHECK_TOKENIZER; ++bit) {
            assertEq(integrity.checkConfig(bit).requiredReports, 2);
        }
        assertEq(
            integrity.checkConfig(IntegrityCodes.CHECK_TOKENIZER).requiredReports, 1, "exact counts need one reporter"
        );
        assertEq(IntegrityCodes.CHECK_TOKENIZER, 4, "the enabled checks take bits 0 to 4");
        assertEq(IntegrityCodes.CHECK_SIGNATURE_ANTHROPIC, 5, "the signature checks follow, disabled");
        for (uint8 bit = 5; bit < integrity.MAX_CHECKS(); ++bit) {
            AntseedIntegrityAudits.CheckConfig memory unused = integrity.checkConfig(bit);
            assertFalse(unused.enabled);
            assertEq(unused.penaltyBps, 0);
        }
    }

    /// @dev As deployed, two auditors that find every check record it: no fault, no cut and no bonus turned off.
    function test_defaultsCutNothing() public {
        integrity = new AntseedIntegrityAudits(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        uint16 observed = INPUT | OUTPUT | IMPOSSIBLE | CLAIM_OVERCHARGE | TOKENIZER;
        _fault(auditorA, SERVICE_A, observed);
        _fault(auditorB, SERVICE_A, observed);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertTrue(s.verdict != FAULT, "no fault");
        assertEq(s.faultFlags, 0);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 10_000);
        assertEq(integrity.liveEffect(agentId).buyerCapBps, 10_000);
        assertEq(integrity.liveEffect(agentId).flags, 0);

        // The verifier reports such findings with an UNDETERMINED, which keeps them in the status.
        _submit(auditorA, _res(agentId, SERVICE_B, UNDETERMINED, observed));
        _submit(auditorB, _res(agentId, SERVICE_B, UNDETERMINED, observed));
        assertEq(_status(SERVICE_B).observedFlags, observed, "recorded");
        assertEq(_status(SERVICE_B).penaltyBps, 0);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 10_000);
        assertEq(integrity.liveEffect(agentId).flags, 0);
    }

    function test_adminParamsValidation() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(0, 1, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(1, 6, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(1, 1, 0, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(1, 1, 6, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(1, 1, 2, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setReportParams(1, 1, 2, 5);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        integrity.setReportParams(1, 1, 2, 2);
        vm.expectEmit(false, false, false, true, address(integrity));
        emit AntseedIntegrityAudits.ReportParamsSet(2, 1, 4, 4);
        integrity.setReportParams(2, 1, 4, 4);
        assertEq(integrity.requiredCleanReports(), 2);
        assertEq(integrity.faultReplacementReports(), 4);
        assertEq(integrity.validityEpochs(), 4);

        // Check validation
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setCheck(16, _check(true, 1_000));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setCheck(6, _check(true, 10_001));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setCheck(6, AntseedIntegrityAudits.CheckConfig(false, 1_000, 0));
        for (uint8 reports; reports < 7; reports += 6) {
            vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
            integrity.setCheck(6, AntseedIntegrityAudits.CheckConfig(true, 1_000, reports));
        }
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setCheck(6, AntseedIntegrityAudits.CheckConfig(false, 0, 1));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.checkConfig(16);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        integrity.setCheck(6, _check(true, 0));

        uint64 beforeRound = integrity.configRound();
        integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(true, 1_000));
        assertEq(integrity.configRound(), beforeRound, "no-op does not bump configRound");

        vm.expectEmit(true, false, false, true, address(integrity));
        emit AntseedIntegrityAudits.CheckConfigSet(6, _check(true, 0), beforeRound + 1);
        integrity.setCheck(6, _check(true, 0));
        assertEq(integrity.configRound(), beforeRound + 1);
        assertTrue(integrity.enabledChecks() & (uint16(1) << 6) != 0);
        assertTrue(integrity.observeChecks() & (uint16(1) << 6) != 0, "penalty 0 is observe-only");

        integrity.setCheck(6, _check(true, 2_500));
        assertEq(integrity.configRound(), beforeRound + 2, "a penalty change alone restarts the votes");
        assertEq(_penalty(6), 2_500);
        assertTrue(integrity.observeChecks() & (uint16(1) << 6) == 0);

        integrity.setCheck(6, AntseedIntegrityAudits.CheckConfig(true, 2_500, 3));
        assertEq(integrity.configRound(), beforeRound + 3, "so does a change of the required reporters alone");
        assertEq(integrity.checkConfig(6).requiredReports, 3);
        ++beforeRound;

        integrity.setCheck(6, _check(false, 0));
        assertEq(integrity.configRound(), beforeRound + 3);
        assertTrue(integrity.enabledChecks() & (uint16(1) << 6) == 0);
        assertTrue(integrity.observeChecks() & (uint16(1) << 6) == 0);

        // Every changed check bumps configRound; repeating the same configs bumps nothing.
        for (uint256 i; i < 2; ++i) {
            integrity.setCheck(6, _check(true, 1_000));
            integrity.setCheck(7, _check(true, 8_000));
            assertEq(integrity.configRound(), beforeRound + 5);
            assertEq(_penalty(6), 1_000);
            assertEq(_penalty(7), 8_000);
        }
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setCheck(7, _check(false, 1));

        // Credit params (creditsPerAudit == 0 enables allowlist-only crediting via modelCreditsPerAudit)
        integrity.setCreditsPerAudit(0);
        assertEq(integrity.creditsPerAudit(), 0);
        integrity.setCreditsPerAudit(1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setMaxCreditsPerModelPerEpoch(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.setModelCreditsPerAudit(bytes32(0), 2);
    }

    function test_disabledCheckCannotBeSubmitted() public {
        integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(false, 0));
        vm.prank(auditorA);
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, INPUT)))
        );
    }

    // ── admission & validation ───────────────────────────────────────

    function test_admission_needsIntegrityRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );

        address kbfOnly = address(0x0B0F);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );

        registry.setAuditorRoles(auditorA, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );
    }

    function test_admission_onlyTheCurrentEpoch() public {
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list = _list(_res(agentId, SERVICE_A, CLEAN, 0));
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedIntegrityAudits.EpochChanged.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        vm.expectRevert(AntseedIntegrityAudits.EpochChanged.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        vm.stopPrank();
        assertEq(_status(SERVICE_A).epoch, EPOCH);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 2);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));

        // A submission prepared for an epoch that has just ended reverts instead of landing in the next one.
        _enterEpoch(EPOCH + 1, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedIntegrityAudits.EpochChanged.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
    }

    function test_selfAudit_keyAndPayout() public {
        _addAuditor(sellerOwner, roleIntegrity);
        // H-8: self-owned agents are skipped without reverting the batch, earn no credits, and record no verdict.
        vm.prank(sellerOwner);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(_credits(sellerOwner), 0);

        // Batch containing an unsolicited self-owned agent still processes other honest agents.
        vm.prank(address(0x0A22));
        uint256 honestAgent = identity.register();
        pools.setPower(honestAgent, EPOCH, 1e18);
        _payoutNow(auditorA, sellerOwner);
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory batch =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        batch[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        batch[1] = _res(honestAgent, SERVICE_A, CLEAN, 0);
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, batch));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "payout-owned agent skipped");
        assertEq(uint8(_liveVerdict(honestAgent, SERVICE_A)), uint8(CLEAN), "other agent still audited");
        assertEq(_credits(sellerOwner), 1, "honest staked agent in batch still credited");
    }

    function test_selfAudit_anotherKeyWithTheSamePayout() public {
        address operator = address(0xC01D);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        vm.prank(auditorA);
        uint256 ofA = identity.register();
        pools.setPower(ofA, EPOCH, 1e18);

        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(ofA, SERVICE_A, CLEAN, 0)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_res(ofA, SERVICE_B, FAULT, INPUT)));
        assertEq(uint8(_liveVerdict(ofA, SERVICE_A)), uint8(NONE), "no verdict");
        bytes32 key = integrity.reportKey(EPOCH, ofA, SERVICE_B, MODEL_A, integrity.reportRound(ofA, SERVICE_B));
        (AntseedIntegrityAudits.IntegrityVerdict verdict,) = integrity.reportOf(key, operator);
        assertEq(uint8(verdict), uint8(NONE), "no vote");
        assertEq(_credits(operator), 0, "no credit");

        // Another operator audits it.
        _submitAt(auditorC, EPOCH, MODEL_A, _list(_res(ofA, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(_liveVerdict(ofA, SERVICE_A)), uint8(CLEAN));
    }

    function test_validation_resultsAndFlags() public {
        vm.startPrank(auditorA);
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, "https://example.com/a b", _list(_res(agentId, SERVICE_A, CLEAN, 0))
            )
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, 0)))
        );

        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, bytes32(0), CLEAN, 0)))
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, NONE, 0)))
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, 0)))
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, uint16(1) << 5))
            )
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, INPUT)))
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, TOKENIZER))
            )
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, UNDETERMINED, OUTPUT))
            )
        );

        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        list[0] = _res(agentId, SERVICE_B, CLEAN, 0);
        list[1] = _res(agentId, SERVICE_A, CLEAN, 0);
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[1] = list[0];
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedIntegrityAudits.ServiceIntegrityResult[](0)
            )
        );
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedIntegrityAudits.ServiceIntegrityResult[](257)
            )
        );
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(0, SERVICE_A, CLEAN, 0)))
        );
        vm.stopPrank();
    }

    /// @dev A FAULT is confirmed from its published evidence, so nobody could confirm or clear one without a CID.
    function test_faultRequiresIpfsCidEvidenceUri() public {
        string[6] memory rejected =
            ["", "https://example.com/e", "ipfs://", "ipfs:///", "ipfs://bad-cid", "ipfs://bafyvalid/sub"];
        for (uint256 i; i < rejected.length; ++i) {
            vm.prank(auditorA);
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            integrity.submitIntegrityAudits(
                OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, rejected[i], _list(_res(agentId, SERVICE_A, FAULT, INPUT)))
            );
        }
        vm.startPrank(auditorA);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, "ipfs://bafyvalidcid123", _list(_res(agentId, SERVICE_A, FAULT, INPUT))
            )
        );
        // Results without a FAULT need no publication.
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, "", _list(_res(agentId, SERVICE_B, CLEAN, 0)))
        );
        vm.stopPrank();
    }

    /// @dev The rule applies to a FAULT anywhere in the batch, and the revert drops the rows before it.
    function test_faultAfterACleanStillRequiresIpfsEvidence() public {
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory batch =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        batch[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        batch[1] = _res(agentId, SERVICE_B, FAULT, INPUT);
        vm.prank(auditorA);
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, "", batch));
        bytes32 key = integrity.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, integrity.reportRound(agentId, SERVICE_A));
        (AntseedIntegrityAudits.IntegrityVerdict verdict,) = integrity.reportOf(key, auditorA);
        assertEq(uint8(verdict), uint8(NONE));
    }

    function test_unknownAgentSkipped() public {
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        list[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        list[1] = _res(999, SERVICE_A, FAULT, INPUT);
        _submitAt(auditorA, EPOCH, MODEL_A, list);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        bytes32 key = integrity.reportKey(EPOCH, 999, SERVICE_A, MODEL_A, integrity.reportRound(999, SERVICE_A));
        (AntseedIntegrityAudits.IntegrityVerdict verdict,) = integrity.reportOf(key, auditorA);
        assertEq(uint8(verdict), uint8(NONE), "no vote on the unknown agent");
    }

    // ── verdicts, per-check penalties & observe-only checks ──────────

    function test_clean_oneReportRecordsWithoutEffect() public {
        _clean(auditorA, SERVICE_A);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.penaltyBps, 0);
        assertEq(s.modelHash, MODEL_A);
        assertEq(s.epoch, EPOCH);
        assertEq(s.validUntilEpoch, EPOCH + 2);
        assertTrue(_isIntegrityClean(agentId));
        (uint256 clean, uint256 faults, uint256 penalty) = _integrityStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(penalty, 0);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
    }

    function test_tokenizer_halvesRewardsWithOneReport() public {
        // One auditor confirms FAULT_TOKENIZER -> 50% live cut + FLAG_FAULT.
        _fault(auditorA, SERVICE_A, TOKENIZER);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(s.penaltyBps, 5_000);
        assertEq(s.faultFlags, TOKENIZER);
        assertFalse(_isIntegrityClean(agentId));

        IVerificationModule.Effect memory live = integrity.liveEffect(agentId);
        assertEq(live.sellerCapBps, 5_000);
        assertEq(live.buyerCapBps, 5_000);
        assertEq(live.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);

        // 1 CLEAN does not clear a live fault; 2 CLEANs restore 100% live.
        _clean(auditorC, SERVICE_A);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(integrity.liveEffect(agentId).buyerCapBps, BPS);
        assertEq(integrity.liveEffect(agentId).flags, 0);
        assertTrue(_isIntegrityClean(agentId));
    }

    function test_tokenizer_observeOnlyThenPenalized() public {
        integrity.setCheck(IntegrityCodes.CHECK_TOKENIZER, _check(true, 0));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, TOKENIZER));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN), "CLEAN needs one report");
        assertEq(_status(SERVICE_A).observedFlags, 0, "an observation needs a confirmation");

        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.IntegrityCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, TOKENIZER);
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, TOKENIZER));
        assertEq(_status(SERVICE_A).observedFlags, TOKENIZER);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        // A penalty again bumps configRound: 2 fresh reports are needed.
        integrity.setCheck(IntegrityCodes.CHECK_TOKENIZER, _check(true, 5_000));
        _fault(auditorA, SERVICE_A, TOKENIZER);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS, "votes from the earlier config do not count");
        _fault(auditorB, SERVICE_A, TOKENIZER);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);
        assertEq(integrity.liveEffect(agentId).buyerCapBps, 5_000);
    }

    function test_perCheckAgreement_differentChecksConfirmNothing() public {
        uint256 round0 = integrity.reportRound(agentId, SERVICE_A);
        bytes32 key = integrity.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, round0);

        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "no check backed twice");
        assertEq(_faultFlagCount(key, IntegrityCodes.CHECK_INPUT_OVERBILL), 1);
        assertEq(_faultFlagCount(key, IntegrityCodes.CHECK_OUTPUT_OVERBILL), 1);
        assertEq(_reportCount(key, FAULT), 2);
        (AntseedIntegrityAudits.IntegrityVerdict vA, uint16 fA) = integrity.reportOf(key, auditorA);
        assertEq(uint8(vA), uint8(FAULT));
        assertEq(fA, INPUT);

        _fault(auditorC, SERVICE_A, INPUT | OUTPUT);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(FAULT));
        assertEq(s.penaltyBps, 5_000, "highest confirmed check penalty, not the sum");
        assertEq(s.faultFlags, INPUT | OUTPUT);
        IVerificationModule.Effect memory e = integrity.liveEffect(agentId);
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 5_000);
        assertEq(e.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);
    }

    function test_partialAgreement_confirmsOnlyTheSharedCheckThenEscalates() public {
        integrity.setCheck(7, _check(true, 8_000));
        uint16 harsh = uint16(1) << 7;

        _fault(auditorA, SERVICE_A, INPUT | OUTPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.faultFlags, INPUT, "only INPUT has two auditors");
        assertEq(s.penaltyBps, 1_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 9_000);

        // The confirmation started a new round: two fresh OUTPUT votes escalate to its higher penalty.
        _fault(auditorA, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 1_000, "the earlier round's OUTPUT vote no longer counts");
        _fault(auditorC, SERVICE_A, OUTPUT);
        s = _status(SERVICE_A);
        assertEq(s.faultFlags, INPUT | OUTPUT, "flags merge within the epoch");
        assertEq(s.penaltyBps, 5_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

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
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 2_000);

        (, uint256 faults, uint256 penalty) = _integrityStatus(agentId);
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
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 7_000);
        (, uint256 faults, uint256 penalty) = _integrityStatus(agentId);
        assertEq(faults, 3);
        assertEq(penalty, 3_000);

        // Input (10%) + impossible cache (50%) on two services = 60%.
        _fault(auditorA, SERVICE_B, IMPOSSIBLE);
        _fault(auditorB, SERVICE_B, IMPOSSIBLE);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 3_000, "10% + 50% + 10%");

        // Output on the third service: 10% + 50% + 50% = 110%, capped at 100%.
        _fault(auditorA, SERVICE_C, OUTPUT);
        _fault(auditorB, SERVICE_C, OUTPUT);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 0, "saturates at 0");
        assertEq(integrity.liveEffect(agentId).buyerCapBps, 0);
        (, faults, penalty) = _integrityStatus(agentId);
        assertEq(faults, 3);
        assertEq(penalty, BPS);
    }

    function test_penaltyFrozenAtConfirmation() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 1_000);

        // Raising the check's penalty never touches the recorded fault.
        integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(true, 6_000));
        assertEq(_status(SERVICE_A).penaltyBps, 1_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 9_000);

        // A fault confirmed under the new config carries the new penalty.
        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        assertEq(_status(SERVICE_B).penaltyBps, 6_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 3_000, "10% frozen + 60%");

        // Lowering it, or turning the check observe-only, never lowers recorded faults either.
        integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(true, 0));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 3_000);
    }

    function test_observeOnly_needsConfirmationAndNeverPenalizes() public {
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE));
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.observedFlags, 0, "one report confirms the CLEAN, not the observation");

        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.IntegrityCheckObserved(EPOCH, agentId, SERVICE_A, MODEL_A, CLAIM_OVERCHARGE);
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE));
        s = _status(SERVICE_A);
        assertEq(s.observedFlags, CLAIM_OVERCHARGE);
        assertTrue(_isIntegrityClean(agentId));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        // A FAULT with an observe-only flag never overwrites CLEAN or cuts anything.
        _submit(auditorC, _res(agentId, SERVICE_A, FAULT, CLAIM_OVERCHARGE));
        _submit(auditorD, _res(agentId, SERVICE_A, FAULT, CLAIM_OVERCHARGE));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        // Giving CLAIM_OVERCHARGE a penalty bumps configRound; it is no longer allowed on a CLEAN.
        integrity.setCheck(IntegrityCodes.CHECK_CLAIM_OVERCHARGE, _check(true, 2_000));
        vm.prank(auditorA);
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(
                EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, CLEAN, CLAIM_OVERCHARGE))
            )
        );

        _fault(auditorA, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN), "needs 2 fresh votes");
        _fault(auditorB, SERVICE_A, CLAIM_OVERCHARGE);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_status(SERVICE_A).penaltyBps, 2_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 8_000);
    }

    /// @dev A result naming a signature check, on a CLEAN or a FAULT, is refused while the check is disabled.
    function _expectSignatureRefused(uint16 flag) private {
        AntseedIntegrityAudits.IntegrityVerdict[2] memory verdicts = [CLEAN, FAULT];
        for (uint256 i; i < verdicts.length; ++i) {
            vm.prank(auditorA);
            vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
            integrity.submitIntegrityAudits(
                OwnAudit.integrity(
                    EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, verdicts[i], flag))
                )
            );
        }
    }

    function test_signature_disabledAtDeployment() public {
        assertEq(integrity.enabledChecks() & (SIGNATURE_ANTHROPIC | SIGNATURE_OPENAI | SIGNATURE_GOOGLE), 0);
        _expectSignatureRefused(SIGNATURE_ANTHROPIC);
        _expectSignatureRefused(SIGNATURE_OPENAI);
        _expectSignatureRefused(SIGNATURE_GOOGLE);
    }

    /// @dev Turned on without a penalty, two auditors' findings are recorded and cost the seller nothing.
    function test_signature_observedWithoutACut() public {
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_ANTHROPIC, _check(true, 0));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, SIGNATURE_ANTHROPIC));
        assertEq(_status(SERVICE_A).observedFlags, 0, "one auditor records nothing");
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, SIGNATURE_ANTHROPIC));
        assertEq(_status(SERVICE_A).observedFlags, SIGNATURE_ANTHROPIC);
        assertTrue(_isIntegrityClean(agentId));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(integrity.liveEffect(agentId).flags, 0, "no bonus is turned off");
    }

    /// @dev With a penalty it takes two auditors on the same maker's check; two makers' checks never add up.
    function test_signature_penaltyNeedsTwoAuditorsOnOneMaker() public {
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_ANTHROPIC, _check(true, 1_000));
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_OPENAI, _check(true, 1_000));
        _fault(auditorA, SERVICE_A, SIGNATURE_ANTHROPIC);
        _fault(auditorB, SERVICE_A, SIGNATURE_OPENAI);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        _fault(auditorC, SERVICE_A, SIGNATURE_ANTHROPIC);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_status(SERVICE_A).faultFlags, SIGNATURE_ANTHROPIC);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 9_000);
        assertEq(integrity.liveEffect(agentId).buyerCapBps, 9_000);
    }

    /// @dev One maker's check can be switched off alone, and reports made before it stop counting.
    function test_signature_oneMakerSwitchedOffAlone() public {
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_ANTHROPIC, _check(true, 1_000));
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_GOOGLE, _check(true, 1_000));
        _fault(auditorA, SERVICE_A, SIGNATURE_GOOGLE);
        integrity.setCheck(IntegrityCodes.CHECK_SIGNATURE_ANTHROPIC, _check(false, 0));
        _expectSignatureRefused(SIGNATURE_ANTHROPIC);

        _fault(auditorB, SERVICE_A, SIGNATURE_GOOGLE);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "the change started a new round");
        _fault(auditorC, SERVICE_A, SIGNATURE_GOOGLE);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_dynamicNewCheckBit_noRedeployment() public {
        uint8 newBit = 8;
        uint16 newFlag = uint16(1) << newBit;

        vm.prank(auditorA);
        vm.expectRevert(AntseedIntegrityAudits.InvalidResults.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, newFlag)))
        );

        integrity.setCheck(newBit, _check(true, 0));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, newFlag));
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, newFlag));
        assertEq(_status(SERVICE_A).observedFlags, newFlag);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        integrity.setCheck(newBit, _check(true, 1_500));
        _fault(auditorA, SERVICE_A, newFlag);
        _fault(auditorB, SERVICE_A, newFlag);
        assertEq(_status(SERVICE_A).penaltyBps, 1_500);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 8_500);
    }

    function test_configChangeAfterRecordNeverCorruptsExpiryCounts() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        (, uint256 faults, uint256 penalty) = _integrityStatus(agentId);
        assertEq(faults, 1);
        assertEq(penalty, 1_000);

        integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(true, 10_000));

        _clean(auditorC, SERVICE_A);
        _clean(auditorD, SERVICE_A);
        uint256 clean;
        (clean, faults, penalty) = _integrityStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(penalty, 0);
    }

    /// @dev A tokenizer mismatch counts at once; what the same report says about another check still needs a second one.
    function test_tokenizerFaultNeedsOneReporter_otherChecksTwo() public {
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE_A, auditorA, auditorA, MODEL_A, FAULT, INPUT | TOKENIZER, round, 1, 1
        );
        _fault(auditorA, SERVICE_A, INPUT | TOKENIZER);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.faultFlags, TOKENIZER, "one report never confirms input overbilling");
        assertEq(s.penaltyBps, 5_000);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        _fault(auditorA, SERVICE_B, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_B)), uint8(NONE));
        _fault(auditorB, SERVICE_B, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_B)), uint8(FAULT));

        // Two CLEANs take the tokenizer fault back, one does not.
        _clean(auditorB, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    /// @dev The event tells how far the check nearest to its confirmation is, against that check's own number.
    function test_faultEvent_countsAgainstTheNearestCheck() public {
        integrity.setCheck(IntegrityCodes.CHECK_OUTPUT_OVERBILL, AntseedIntegrityAudits.CheckConfig(true, 5_000, 4));
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE_A, auditorC, auditorC, MODEL_A, FAULT, INPUT | OUTPUT, round, 3, 4
        );
        _fault(auditorC, SERVICE_A, INPUT | OUTPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
    }

    function test_requiredReports_countForPenalizingAndObserveOnlyChecks() public {
        _requireFaultReports(3);
        _fault(auditorA, SERVICE_A, TOKENIZER);
        _fault(auditorB, SERVICE_A, TOKENIZER);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "2 of 3");
        _fault(auditorC, SERVICE_A, TOKENIZER);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _submit(auditorA, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        _submit(auditorB, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        assertEq(integrity.serviceStatus(agentId, SERVICE_B).observedFlags, 0, "observe-only too");
        _submit(auditorC, _res(agentId, SERVICE_B, CLEAN, CLAIM_OVERCHARGE));
        assertEq(integrity.serviceStatus(agentId, SERVICE_B).observedFlags, CLAIM_OVERCHARGE);
    }

    // ── rounds, replacement & remediation ────────────────────────────

    function test_faultReplacement_needsTwoEvenAcrossModelChange() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);

        _clean(auditorC, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _submitAt(auditorD, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));

        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
    }

    function test_faultExtensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 2);

        _clean(auditorC, SERVICE_A);
        uint256 round = integrity.reportRound(agentId, SERVICE_A);

        // Same epoch, flags and penalty: only the expiry moves.
        integrity.setReportParams(1, 1, 2, 3);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(integrity.reportRound(agentId, SERVICE_A), round, "one report extends nothing");
        _fault(auditorB, SERVICE_A, INPUT);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.validUntilEpoch, EPOCH + 3);
        assertEq(s.faultFlags, INPUT);
        assertEq(s.penaltyBps, 1_000);
        assertEq(integrity.reportRound(agentId, SERVICE_A), round + 1, "the extension starts a new round");

        _clean(auditorD, SERVICE_A);
        assertEq(
            uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "a CLEAN from before the extension no longer counts"
        );
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    function test_suspensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        registry.setAuditorRoles(auditorD, 0);
        assertEq(integrity.reportRound(agentId, SERVICE_A), round + 1);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    function test_loweredRequiredReportsConfirmOnRepeat() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _requireFaultReports(1);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    /// @dev A live FAULT never downgrades: a milder fault in a later epoch, on another model, or under a
    ///      shorter validity keeps the highest penalty and the latest expiry, and adds its check's flag.
    function test_liveFault_neverDowngradesPenaltyOrExpiry() public {
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 5_000);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 2);

        _enterEpoch(EPOCH + 1, 0);
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        _fault(auditorC, SERVICE_A, INPUT);
        _fault(auditorD, SERVICE_A, INPUT);
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(SERVICE_A);
        assertEq(s.penaltyBps, 5_000, "a 10% fault never lowers a live 50% fault");
        assertEq(s.faultFlags, OUTPUT | INPUT, "the new check joins the flags");
        assertEq(s.epoch, EPOCH + 1);
        assertEq(s.validUntilEpoch, EPOCH + 3, "and extends it");
        assertEq(integrity.reportRound(agentId, SERVICE_A), round + 1, "the extension starts a new round");
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        _submitAt(auditorA, EPOCH + 1, MODEL_B, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH + 1, MODEL_B, _list(_res(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(_status(SERVICE_A).penaltyBps, 5_000, "nor does a fault on another model");

        // A shorter validity never pulls the live expiry in.
        integrity.setReportParams(1, 1, 2, 1);
        _fault(auditorA, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, SERVICE_A, IMPOSSIBLE);
        s = _status(SERVICE_A);
        assertEq(s.validUntilEpoch, EPOCH + 3, "the later expiry stays");
        assertEq(s.faultFlags, OUTPUT | INPUT | IMPOSSIBLE);
        assertEq(s.penaltyBps, 5_000);
        (, uint256 faults, uint256 penalty) = _integrityStatus(agentId);
        assertEq(faults, 1);
        assertEq(penalty, 5_000);
    }

    /// @dev A CLEAN cast before a fault escalated, in the round it replaced, never combines with one cast after.
    function test_cleanBeforeEscalationNeverCountsAfterIt() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _clean(auditorC, SERVICE_A);
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).penaltyBps, 5_000);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "round rotated on escalation");
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    function test_h10_creditsPerAuditZeroLimitsCreditsToAllowlistedModels() public {
        integrity.setCreditsPerAudit(0);
        integrity.setModelCreditsPerAudit(MODEL_A, 2);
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
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        // Even 2+ UNDETERMINED reports on same or different model never clear a standing FAULT.
        _submit(auditorC, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        _submit(auditorD, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "UNDETERMINED cannot clear FAULT");
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        _submitAt(auditorA, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        _submitAt(auditorB, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "cross-model UNDETERMINED cannot clear FAULT");
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        // Next epoch (while FAULT is still live): UNDETERMINED still cannot clear FAULT.
        _enterEpoch(EPOCH + 1, 0);
        _submit(auditorA, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        _submit(auditorB, _res(agentId, SERVICE_A, UNDETERMINED, 0));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000);

        // Positive proof (2 CLEAN reports) DOES clear the FAULT.
        _clean(auditorC, SERVICE_A);
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
    }

    function test_clearIntegrityServiceStatuses_bumpsRoundOnce() public {
        _fault(auditorA, SERVICE_A, TOKENIZER);
        uint256 roundBefore = integrity.reportRound(agentId, SERVICE_A);

        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        integrity.clearIntegrityServiceStatuses(agentId, services);

        assertEq(integrity.reportRound(agentId, SERVICE_A), roundBefore + 1, "bumps round exactly once");
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(_status(SERVICE_A).modelHash, bytes32(0));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.clearIntegrityServiceStatuses(agentId, new bytes32[](0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        integrity.clearIntegrityServiceStatuses(agentId, new bytes32[](65));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        integrity.clearIntegrityServiceStatuses(agentId, services);
    }

    function test_expiresAfterValidity() public {
        _fault(auditorA, SERVICE_A, TOKENIZER);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        (uint256 c, uint256 f, uint256 p) = _integrityStatus(agentId);
        assertEq(c + f, 0);
        assertEq(p, 0);
    }

    // ── reporters: payout addresses, not auditor keys ────────────────

    /// @dev Two auditor keys with one payout are one reporter: together they never confirm a fault.
    function test_sharedPayout_isOneVote() public {
        address operator = address(0xC01D);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        bytes32 key = integrity.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, integrity.reportRound(agentId, SERVICE_A));
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(_reportCount(key, FAULT), 1);
        assertEq(_faultFlagCount(key, IntegrityCodes.CHECK_INPUT_OVERBILL), 1);
        (, uint16 flags) = integrity.reportOf(key, operator);
        assertEq(flags, INPUT, "kept under the payout");
        (, flags) = integrity.reportOf(key, auditorA);
        assertEq(flags, 0, "not under the key");
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "another payout confirms it");

        // Nor do they clear it: two CLEANs from one payout are one report.
        _clean(auditorA, SERVICE_A);
        _clean(auditorB, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN));
    }

    /// @dev A later report of a shared payout replaces the earlier one, whichever key sent it.
    function test_sharedPayout_laterReportReplacesTheEarlier() public {
        address operator = address(0xC01D);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        bytes32 key = integrity.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, integrity.reportRound(agentId, SERVICE_A));
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        (AntseedIntegrityAudits.IntegrityVerdict verdict, uint16 flags) = integrity.reportOf(key, operator);
        assertEq(uint8(verdict), uint8(FAULT));
        assertEq(flags, OUTPUT);
        assertEq(_faultFlagCount(key, IntegrityCodes.CHECK_INPUT_OVERBILL), 0, "withdrawn");
        assertEq(_faultFlagCount(key, IntegrityCodes.CHECK_OUTPUT_OVERBILL), 1);
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
    }

    /// @dev The per-model credit cap counts payouts, through the auditor registry's own payout routing.
    function test_sharedPayout_isOneCreditPerModel() public {
        address operator = address(0xC01D);
        registry.setAuditorPayout(auditorA, operator);
        registry.setAuditorPayout(auditorB, operator);
        _enterEpoch(EPOCH + 1, 1_000); // payouts of active auditors apply from the next epoch
        _clean(auditorA, SERVICE_A);
        _clean(auditorB, SERVICE_B);
        assertEq(rewards.recipientCredits(EPOCH + 1, operator), 1, "one credit per model and payout");
        assertEq(integrity.creditedAudits(EPOCH + 1, operator, MODEL_A), 1);
        assertEq(integrity.creditedAudits(EPOCH + 1, auditorA, MODEL_A), 0, "counted on the payout, not the key");
        _submitAt(auditorB, EPOCH + 1, MODEL_B, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(rewards.recipientCredits(EPOCH + 1, operator), 2, "another model has its own cap");
    }

    /// @dev Revoking one of two keys behind one payout drops its waiting vote with the round; the other
    ///      key still votes as that payout and shares its per-model credit cap.
    function test_sharedPayout_revokingOneKeyKeepsTheOther() public {
        address operator = address(0xC01D);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(_credits(operator), 1);
        uint256 round = integrity.reportRound(agentId, SERVICE_A);

        registry.setAuditorRoles(auditorA, 0);
        assertEq(integrity.reportRound(agentId, SERVICE_A), round + 1, "the revocation starts a new round");
        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, INPUT)))
        );
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "the revoked key's vote is gone");

        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT), "the other key votes as the payout");
        assertEq(_credits(operator), 1, "and shares its credit cap");
    }

    /// @dev An auditor registry that names no payout never makes all its auditors one reporter at address 0.
    function test_zeroPayoutFallsBackToTheAuditor() public {
        _payoutNow(auditorA, address(0));
        _payoutNow(auditorB, address(0));
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 1);
    }

    /// @dev The event names the auditor key that sent the report and the payout the quorum counts.
    function test_event_namesAuditorAndReporter() public {
        address operator = address(0xC01D);
        _payoutNow(auditorA, operator);
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE_A, auditorA, operator, MODEL_A, FAULT, INPUT, round, 1, 2
        );
        _fault(auditorA, SERVICE_A, INPUT);
        vm.expectEmit(true, true, true, true, address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE_B, auditorA, operator, MODEL_A, CLEAN, 0, round, 1, 1
        );
        _clean(auditorA, SERVICE_B);
    }

    /// @dev Self-audit is judged by the payout of the epoch the audit is made in: once the payout moves to
    ///      the seller's owner, its agents are skipped, not reverted, and the rest of the batch counts.
    function test_selfAudit_followsTheCurrentPayout() public {
        registry.setAuditorPayout(auditorA, sellerOwner); // from EPOCH + 1
        vm.prank(address(0x0A22));
        uint256 honestAgent = identity.register();
        pools.setPower(honestAgent, EPOCH + 1, 1e18);
        _clean(auditorA, SERVICE_A);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(CLEAN), "not the seller's payout yet");

        _enterEpoch(EPOCH + 1, 0);
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory batch =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        batch[0] = _res(agentId, SERVICE_B, CLEAN, 0);
        batch[1] = _res(honestAgent, SERVICE_A, CLEAN, 0);
        _submitAt(auditorA, EPOCH + 1, MODEL_A, batch);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_B)), uint8(NONE), "owned by the current payout");
        assertEq(uint8(_liveVerdict(honestAgent, SERVICE_A)), uint8(CLEAN));
        bytes32 key = integrity.reportKey(
            EPOCH + 1, honestAgent, SERVICE_A, MODEL_A, integrity.reportRound(honestAgent, SERVICE_A)
        );
        (AntseedIntegrityAudits.IntegrityVerdict verdict,) = integrity.reportOf(key, sellerOwner);
        assertEq(uint8(verdict), uint8(CLEAN), "counted for the current payout");
    }

    // ── auditor registry swaps ───────────────────────────────────────

    /// @dev A swap to a fresh auditor registry (`revocationNonce` 0) and back moves every round forward and
    ///      drops the reports waiting on the old auditor registry.
    function test_setAuditorRegistry_roundOnlyGrowsAndDropsWaitingReports() public {
        registry.setAuditorRoles(auditorD, 0);
        uint256 last = integrity.reportRound(agentId, SERVICE_A);
        assertEq(registry.revocationNonce(), 1);
        _fault(auditorA, SERVICE_A, INPUT);

        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        next.setAuditorRoles(auditorB, roleIntegrity);
        next.setAuditorRoles(auditorC, roleIntegrity);
        assertEq(next.revocationNonce(), 0);
        integrity.setAuditorRegistry(address(next));
        uint256 round = integrity.reportRound(agentId, SERVICE_A);
        assertGt(round, last, "an auditor registry with a lower nonce still moves the round forward");

        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE), "the old registry's vote is gone");
        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_res(agentId, SERVICE_A, FAULT, INPUT)))
        );

        // Back to the first auditor registry: neither its old votes nor the second one's count.
        integrity.setAuditorRegistry(address(registry));
        assertGt(integrity.reportRound(agentId, SERVICE_A), round, "and never repeats");
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(NONE));
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
    }

    /// @dev A swap keeps recorded verdicts and their frozen penalties.
    function test_setAuditorRegistry_keepsLiveVerdicts() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        integrity.setAuditorRegistry(address(new AntseedAuditorRegistry(address(gate), address(this))));
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 9_000);
    }

    // ── credits (KBF V2 model) ───────────────────────────────────────

    function test_credits_payoutRoutingAndModelOverride() public {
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

        integrity.setModelCreditsPerAudit(MODEL_B, 3);
        assertEq(integrity.creditsFor(MODEL_A), 1);
        assertEq(integrity.creditsFor(MODEL_B), 3);
        _submitAt(auditorA, EPOCH, MODEL_B, _list(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(coldA), 4);
    }

    function test_unstakedAgent_verdictWithoutCredits() public {
        pools.setPower(agentId2, EPOCH, 0);
        _submit(auditorA, _res(agentId2, SERVICE_A, FAULT, TOKENIZER));
        _submit(auditorB, _res(agentId2, SERVICE_A, FAULT, TOKENIZER));
        assertEq(uint8(_liveVerdict(agentId2, SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA) + _credits(auditorB), 0);
    }

    function test_refusedRewardsNeverBlockVerdicts() public {
        rewards.pause();
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_liveVerdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 0);
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL_A), 0);
    }

    /// @dev Integrity credits land in the one shared pool and are claimable as soon as the epoch ends.
    /// @dev The verifier sends at most 40 results per transaction, and Base takes no gas limit above 16,777,216. The
    ///      costliest rows are first FAULTs on staked sellers that one report records. Run with `--isolate` for the cost of
    ///      a transaction of its own; without it the storage is warm and the measure is lower.
    function test_gas_fortyFirstFaultsFitOneBaseTransaction() public {
        integrity.setReportParams(1, 1, 1, 2);
        _requireFaultReports(1);
        uint256 rows = 40;
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list =
            new AntseedIntegrityAudits.ServiceIntegrityResult[](rows);
        for (uint256 i; i < rows; ++i) {
            vm.prank(sellerOwner);
            uint256 agent = identity.register();
            pools.setPower(agent, EPOCH, 1e18);
            list[i] = _res(agent, SERVICE_A, FAULT, INPUT | OUTPUT | IMPOSSIBLE | CLAIM_OVERCHARGE | TOKENIZER);
        }
        vm.prank(auditorA);
        uint256 before = gasleft();
        integrity.submitIntegrityAudits(OwnAudit.integrity(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        uint256 used = before - gasleft();
        assertEq(uint8(_liveVerdict(list[rows - 1].agentId, SERVICE_A)), uint8(FAULT));
        // The verifier adds a 30% buffer to its estimate.
        assertLt((used * 13) / 10, 16_777_216);
    }

    function test_endToEnd_claim() public {
        _enterEpoch(EPOCH - 1, 0);
        rewards.setMaxAuditorShareBps(10_000);
        _enterEpoch(EPOCH, 0);
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(rewards.epochTotalCredits(EPOCH), 2);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        _enterEpoch(EPOCH + 1, 0);
        vm.prank(auditorA);
        assertEq(rewards.claimAuditorReward(EPOCH), 5_000e18);
        vm.prank(auditorB);
        assertEq(rewards.claimAuditorReward(EPOCH), 5_000e18);
    }

    // ── bounds & fuzz ────────────────────────────────────────────────

    function test_liveEffect_coldSettlement() public {
        // Worst-case active fault path: max validity (4 expiry buckets), cold accounts & storage,
        // checked directly and through the verification registry.
        integrity.setReportParams(1, 1, 2, integrity.MAX_VALIDITY_EPOCHS());
        for (uint256 i; i < 40; ++i) {
            _submit(auditorA, _res(agentId, bytes32(100 + i), CLEAN, 0));
        }
        _fault(auditorA, SERVICE_A, OUTPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + integrity.MAX_VALIDITY_EPOCHS());

        vm.cool(address(integrity));
        vm.cool(address(gate));
        IVerificationModule.Effect memory effect = integrity.liveEffect(agentId);
        assertEq(effect.sellerCapBps, 5_000);
        assertEq(effect.buyerCapBps, 5_000);
        assertEq(effect.flags & VerificationEffects.FLAG_FAULT, VerificationEffects.FLAG_FAULT);

        vm.cool(address(integrity));
        vm.cool(address(gate));
        vm.cool(address(verificationRegistry));
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(sellerBps, 5_000, "cold settlement enforces integrity penalty");
        assertEq(buyerBps, 5_000);
    }

    /// @dev Expiry counters and penalty sums never drift across arbitrary verdicts, penalty changes,
    ///      clears, model changes and epoch advances.
    function testFuzz_expiryCountsMatchServices(uint256 seed) public {
        integrity.setReportParams(1, 1, 1, 2);
        _requireFaultReports(1);

        address[3] memory auditors = [auditorA, auditorB, auditorC];
        for (uint256 step; step < 16; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            if (r % 6 == 0 && verificationRegistry.currentEpoch() < EPOCH + 4) {
                _enterEpoch(verificationRegistry.currentEpoch() + 1, 0);
            }
            if (r % 9 == 0) {
                uint256 pick = (r >> 4) % 3;
                uint16 nextPenalty = pick == 0 ? 1_000 : (pick == 1 ? 5_000 : 10_000);
                integrity.setCheck(IntegrityCodes.CHECK_INPUT_OVERBILL, _check(true, nextPenalty));
            }
            bytes32 service = bytes32(1 + (r >> 8) % 3);
            if (r % 11 == 0) {
                bytes32[] memory toClear = new bytes32[](1);
                toClear[0] = service;
                integrity.clearIntegrityServiceStatuses(agentId, toClear);
                continue;
            }
            uint256 kind = (r >> 16) % 6;
            bytes32 model = (r >> 20) % 2 == 0 ? MODEL_A : MODEL_B;
            AntseedIntegrityAudits.ServiceIntegrityResult memory result;
            if (kind == 0) result = _res(agentId, service, CLEAN, 0);
            else if (kind == 1) result = _res(agentId, service, CLEAN, CLAIM_OVERCHARGE);
            else if (kind == 2) result = _res(agentId, service, FAULT, INPUT);
            else if (kind == 3) result = _res(agentId, service, FAULT, OUTPUT);
            else if (kind == 4) result = _res(agentId, service, FAULT, TOKENIZER);
            else result = _res(agentId, service, UNDETERMINED, 0);
            _submitAt(auditors[(r >> 24) % 3], verificationRegistry.currentEpoch(), model, _list(result));
        }

        uint256 clean;
        uint256 faults;
        uint256 penalty;
        uint256 nowEp = verificationRegistry.currentEpoch();
        for (uint256 i = 1; i <= 3; ++i) {
            AntseedIntegrityAudits.IntegrityServiceStatus memory s = _status(bytes32(i));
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
        (uint256 c, uint256 f, uint256 p) = _integrityStatus(agentId);
        assertEq(c, clean);
        assertEq(f, faults);
        assertEq(p, penalty);
        assertEq(integrity.liveEffect(agentId).sellerCapBps, faults == 0 ? BPS : BPS - penalty);
    }
}
