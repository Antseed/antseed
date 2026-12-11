// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRewards } from "../../../interfaces/IAntseedVerificationRewards.sol";
import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedBillingAudits, BillingCodes } from "../../../verification/modules/AntseedBillingAudits.sol";
import { AntseedModelAuditBase } from "../../../verification/base/AntseedModelAuditBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../../mocks/MockVerificationSellerPools.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";

contract AntseedBillingAuditsTest is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant SLOT = 5;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    bytes32 private constant DIAGNOSTICS = keccak256("example-diagnostics");
    string private constant EVIDENCE_URI = "ipfs://example-evidence";
    uint16 private constant UNMEASURED = type(uint16).max;

    uint16 private constant INPUT = BillingCodes.FAULT_INPUT_OVERBILL;
    uint16 private constant OUTPUT = BillingCodes.FAULT_OUTPUT_OVERBILL;
    uint16 private constant IMPOSSIBLE = BillingCodes.FAULT_IMPOSSIBLE_CACHE;

    AntseedBillingAudits.BillingVerdict private constant NONE = AntseedBillingAudits.BillingVerdict.NONE;
    AntseedBillingAudits.BillingVerdict private constant CLEAN = AntseedBillingAudits.BillingVerdict.CLEAN;
    AntseedBillingAudits.BillingVerdict private constant FAULT = AntseedBillingAudits.BillingVerdict.FAULT;
    AntseedBillingAudits.BillingVerdict private constant UNDETERMINED =
    AntseedBillingAudits.BillingVerdict.UNDETERMINED;

    AntseedBillingAudits.CacheStatus private constant C_UNMEASURED = AntseedBillingAudits.CacheStatus.UNMEASURED;
    AntseedBillingAudits.CacheStatus private constant C_VERIFIED = AntseedBillingAudits.CacheStatus.VERIFIED;
    AntseedBillingAudits.CacheStatus private constant C_MEASURED = AntseedBillingAudits.CacheStatus.MEASURED;
    AntseedBillingAudits.CacheStatus private constant C_LOW = AntseedBillingAudits.CacheStatus.LOW;
    AntseedBillingAudits.CacheStatus private constant C_NONE = AntseedBillingAudits.CacheStatus.NONE_DELIVERED;
    AntseedBillingAudits.CacheStatus private constant C_IMPOSSIBLE = AntseedBillingAudits.CacheStatus.IMPOSSIBLE;
    AntseedBillingAudits.CacheStatus private constant C_NO_DISCOUNT = AntseedBillingAudits.CacheStatus.NO_DISCOUNT;
    AntseedBillingAudits.CacheStatus private constant C_INCONCLUSIVE = AntseedBillingAudits.CacheStatus.INCONCLUSIVE;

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
        bytes32[] memory models = new bytes32[](2);
        models[0] = MODEL_A;
        models[1] = MODEL_B;
        billing.setModelCredits(models, 1);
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

    /// @dev Slot 5 as planned: may cut sellers and buyers and set faults, never standing, and gives
    ///      at most 500 bps.
    function _guardrails() private pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.maxSellerBonusBps = 500;
        g.maxBuyerBonusBps = 500;
        g.canSetFault = true;
    }

    function _res(
        uint256 agent,
        bytes32 service,
        AntseedBillingAudits.BillingVerdict verdict,
        uint16 flags,
        AntseedBillingAudits.CacheStatus status,
        uint16 hLow,
        uint16 discount
    ) private pure returns (AntseedBillingAudits.ServiceBillingResult memory) {
        return AntseedBillingAudits.ServiceBillingResult(
            agent, service, verdict, flags, status, hLow, discount, DIAGNOSTICS
        );
    }

    function _plain(uint256 agent, bytes32 service, AntseedBillingAudits.BillingVerdict verdict, uint16 flags)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult memory)
    {
        return _res(agent, service, verdict, flags, C_UNMEASURED, 0, UNMEASURED);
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
        _submit(auditor, _plain(agentId, service, FAULT, flags));
    }

    function _clean(address auditor, bytes32 service) private {
        _submit(auditor, _plain(agentId, service, CLEAN, 0));
    }

    function _status(bytes32 service) private view returns (AntseedBillingAudits.BillingServiceStatus memory) {
        return billing.serviceStatus(agentId, service);
    }

    function _verdict(bytes32 service) private view returns (AntseedBillingAudits.BillingVerdict) {
        AntseedBillingAudits.BillingServiceStatus memory s = _status(service);
        return verificationRegistry.currentEpoch() < s.validUntilEpoch ? s.verdict : NONE;
    }

    function _credits(address reporter) private view returns (uint256) {
        return rewards.recipientCredits(address(billing), EPOCH, reporter);
    }

    function _p() private view returns (AntseedBillingAudits.BillingParams memory) {
        return billing.params();
    }

    function _prior(bytes32 service)
        private
        view
        returns (AntseedBillingAudits.CacheStatus status, uint16 hLow, uint16 discount)
    {
        (status, hLow, discount,) = billing.cachePrior(agentId, service);
    }

    // ── wiring ───────────────────────────────────────────────────────

    function test_constructorChecks() public {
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
    }

    function test_params_defaultsAndValidation() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        assertEq(p.requiredCleanReports, 1);
        assertEq(p.requiredFaultReports, 2);
        assertEq(p.requiredUndeterminedReports, 1);
        assertEq(p.faultReplacementReports, 2);
        assertEq(p.requiredCacheReports, 1);
        assertEq(p.validityEpochs, 2);
        assertEq(p.allowedFaultFlags, BillingCodes.INITIAL_ALLOWED_FAULT_FLAGS);
        assertEq(p.penaltyBpsPerFaultSq, 1_000);
        assertEq(p.buyerPenaltyShareBps, 10_000, "buyers are cut as much as the seller");
        assertEq(p.bonusBpsPerCacheVerified, 0, "no cache bonus at launch");
        assertEq(p.maxBonusBps, 500);

        AntseedBillingAudits.BillingParams memory bad = _p();
        bad.requiredFaultReports = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.requiredCacheReports = 6;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad.validityEpochs = 5;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.allowedFaultFlags = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.penaltyBpsPerFaultSq = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.buyerPenaltyShareBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.bonusBpsPerCacheVerified = 501;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);
        bad = _p();
        bad.maxBonusBps = 1_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.setParams(bad);

        AntseedBillingAudits.BillingParams memory current = _p();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.setParams(current);
        p.requiredFaultReports = 3;
        billing.setParams(p);
        assertEq(_p().requiredFaultReports, 3);
    }

    // ── admission ────────────────────────────────────────────────────

    function test_admission_needsBillingRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedModelAuditBase.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
        address kbfOnly = address(0x0B0F);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedModelAuditBase.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
        registry.setAuditorRoles(auditorA, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedModelAuditBase.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
    }

    /// @dev With the default window (no grace) the previous epoch is closed, as in M003.
    function test_admission_defaultWindowClosesThePreviousEpoch() public {
        verificationRegistry.setGraceSeconds(0);
        AntseedBillingAudits.ServiceBillingResult[] memory list = _list(_plain(agentId, SERVICE_A, CLEAN, 0));
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedModelAuditBase.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
        assertEq(_status(SERVICE_A).epoch, EPOCH);
    }

    function test_admission_currentOrGraceEpoch() public {
        AntseedBillingAudits.ServiceBillingResult[] memory list = _list(_plain(agentId, SERVICE_A, CLEAN, 0));
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedModelAuditBase.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH - 2, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.expectRevert(AntseedModelAuditBase.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        billing.submitBillingAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
        assertEq(_status(SERVICE_A).epoch, EPOCH - 1);
        assertEq(_status(SERVICE_A).validUntilEpoch, EPOCH + 1, "a grace verdict is live when it lands");
        assertEq(uint8(_verdict(SERVICE_A)), uint8(CLEAN));
    }

    function test_selfAudit_keyAndRecipient() public {
        _addAuditor(sellerOwner, roleBilling);
        vm.prank(sellerOwner);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
        _payoutNow(auditorA, sellerOwner);
        vm.prank(auditorA);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
    }

    function test_evidenceUriValidated() public {
        string[4] memory rejected = ["https://example.com/a b", "ipfs://", "ftp://example", "ipfs://a<b>"];
        AntseedBillingAudits.ServiceBillingResult[] memory list = _list(_plain(agentId, SERVICE_A, CLEAN, 0));
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], list);
        }
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, list);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.submitBillingAudit(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
    }

    // ── validation ───────────────────────────────────────────────────

    function _expectInvalid(AntseedBillingAudits.ServiceBillingResult memory r) private {
        vm.prank(auditorA);
        vm.expectRevert(AntseedModelAuditBase.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(r));
    }

    function test_validation_results() public {
        _expectInvalid(_plain(agentId, bytes32(0), CLEAN, 0));
        _expectInvalid(_plain(agentId, SERVICE_A, NONE, 0));
        _expectInvalid(_plain(agentId, SERVICE_A, FAULT, 0));
        _expectInvalid(_plain(agentId, SERVICE_A, FAULT, 1 << 4));
        _expectInvalid(_plain(agentId, SERVICE_A, CLEAN, INPUT));
        _expectInvalid(_res(agentId, SERVICE_A, CLEAN, 0, C_IMPOSSIBLE, 0, UNMEASURED));
        _expectInvalid(_res(agentId, SERVICE_A, UNDETERMINED, 0, C_VERIFIED, 5_000, 1_000));
        _expectInvalid(_res(agentId, SERVICE_A, FAULT, INPUT, C_IMPOSSIBLE, 0, UNMEASURED));
        _expectInvalid(_res(agentId, SERVICE_A, FAULT, INPUT, C_MEASURED, 5_000, 1_000));
        _expectInvalid(_res(agentId, SERVICE_A, CLEAN, 0, C_NO_DISCOUNT, 100, UNMEASURED));
        _expectInvalid(_res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 10_001, 1_000));
        _expectInvalid(_res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 10_001));

        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _plain(agentId, SERVICE_B, CLEAN, 0);
        list[1] = _plain(agentId, SERVICE_A, CLEAN, 0);
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedModelAuditBase.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[1] = list[0];
        vm.expectRevert(AntseedModelAuditBase.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.expectRevert(AntseedModelAuditBase.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedBillingAudits.ServiceBillingResult[](0)
        );
        vm.expectRevert(AntseedModelAuditBase.InvalidResults.selector);
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedBillingAudits.ServiceBillingResult[](257)
        );
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _list(_plain(0, SERVICE_A, CLEAN, 0)));
        vm.stopPrank();

        // A correct impossible-cache FAULT passes.
        _submit(auditorA, _res(agentId, SERVICE_A, FAULT, IMPOSSIBLE, C_IMPOSSIBLE, 0, 1_000));
    }

    function test_unknownAgentSkipped() public {
        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _plain(agentId, SERVICE_A, CLEAN, 0);
        list[1] = _plain(999, SERVICE_A, FAULT, INPUT);
        vm.expectEmit(true, true, false, false, address(billing));
        emit AntseedModelAuditBase.UnknownAgentSkipped(999, MODEL_A);
        _submitAt(auditorA, EPOCH, MODEL_A, list);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(CLEAN));
    }

    // ── verdicts ─────────────────────────────────────────────────────

    function test_clean_oneReportRecordsAndMarksNothing() public {
        _clean(auditorA, SERVICE_A);
        AntseedBillingAudits.BillingServiceStatus memory s = _status(SERVICE_A);
        assertEq(uint8(s.verdict), uint8(CLEAN));
        assertEq(s.modelHash, MODEL_A);
        assertEq(s.epoch, EPOCH);
        assertEq(s.validUntilEpoch, EPOCH + 2);
        assertTrue(billing.isBillingClean(agentId));
        (uint32 clean, uint32 faults, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults + verified, 0);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0, "a clean agent costs settlements nothing");
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertFalse(billing.disqualifiesStandingAt(agentId, EPOCH + 1));
    }

    /// @dev A FAULT needs two reporters behind the same failed check, and records only those checks.
    function test_faultQuorum_sameCheck() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, OUTPUT);
        assertEq(uint8(_verdict(SERVICE_A)), 0, "two reporters, but no check backed twice");
        _fault(auditorC, SERVICE_A, INPUT | OUTPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
        assertEq(_status(SERVICE_A).faultFlags, INPUT | OUTPUT, "both checks now have two reporters");
        assertTrue(billing.faultConfirmed(billing.confirmationKey(EPOCH, agentId, SERVICE_A, MODEL_A)));
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, 9_000);
        assertEq(e.buyerCapBps, 9_000, "buyers are cut as much as the seller");
        assertEq(e.flags & 1, 1);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 9_000);
    }

    function test_faultQuorum_recordsOnlyConfirmedChecks() public {
        _fault(auditorA, SERVICE_A, INPUT | OUTPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(_status(SERVICE_A).faultFlags, INPUT, "OUTPUT has one reporter");
    }

    /// @dev Option 3.5: a second FAULT of the same service and epoch (a new round) adds its checks.
    function test_faultFlags_mergeWithinTheEpoch() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        _fault(auditorC, SERVICE_A, OUTPUT);
        _fault(auditorD, SERVICE_A, OUTPUT);
        assertEq(billing.reportRound(agentId, SERVICE_A), round, "a FAULT staying a FAULT keeps the round");
        assertEq(_status(SERVICE_A).faultFlags, INPUT | OUTPUT);
        (, uint32 faults,) = billing.agentBillingStatus(agentId);
        assertEq(faults, 1, "one service, one fault");
        assertEq(billing.epochFault(EPOCH, agentId).count, 1);
    }

    function test_faultEffect_quadraticAndClaimCut() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _fault(auditorA, SERVICE_B, OUTPUT);
        _fault(auditorB, SERVICE_B, OUTPUT);
        assertEq(billing.liveEffect(agentId).sellerCapBps, 6_000, "2^2 * 1,000");
        AntseedBillingAudits.EpochFault memory f = billing.epochFault(EPOCH, agentId);
        assertEq(f.count, 2);
        assertEq(f.sellerCapBps, 6_000);
        assertEq(f.buyerCapBps, 6_000);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 6_000);

        AntseedBillingAudits.BillingParams memory p = _p();
        p.penaltyBpsPerFaultSq = 5_000;
        p.buyerPenaltyShareBps = 5_000;
        billing.setParams(p);
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, 0, "saturates; live effects follow params");
        assertEq(e.buyerCapBps, 5_000, "buyers take half the cut");
        e = billing.epochEffect(agentId, EPOCH);
        assertEq(e.sellerCapBps, 6_000, "the claim cut is fixed when recorded");
        assertEq(e.buyerCapBps, 6_000, "and so is the buyer cap");
    }

    function test_fault_creditsRouteToPayoutRecipient() public {
        address coldA = address(0xC01A);
        address coldB = address(0xC01B);
        _payoutNow(auditorA, coldA);
        _payoutNow(auditorB, coldB);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), 0);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
        assertEq(rewards.recipientCredits(address(billing), EPOCH, coldA), 1 + 2);
        assertEq(rewards.recipientCredits(address(billing), EPOCH, coldB), 2);
        assertEq(rewards.recipientCredits(address(billing), EPOCH, auditorA), 0);
        assertEq(rewards.recipientCredits(address(billing), EPOCH, auditorB), 0);
    }

    /// @dev Option 3.5: a reporter whose auditor can no longer act neither counts toward the fault
    ///      quorum nor earns the confirmation bonus.
    function test_expiredAuditor_noFaultQuorumAndNoBonus() public {
        _fault(auditorA, SERVICE_A, INPUT);
        vm.mockCall(
            address(registry), abi.encodeCall(registry.canActAt, (auditorA, EPOCH, roleBilling)), abi.encode(false)
        );
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), 0);
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 1, "routine credit only");
        assertEq(_credits(auditorB), 2);
        assertEq(_credits(auditorC), 2);
    }

    function test_suspensionStartsANewRound() public {
        _fault(auditorA, SERVICE_A, INPUT);
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        registry.setAuditorRoles(auditorD, 0);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), 0, "the report before the suspension no longer counts");
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
    }

    /// @dev N4: by default one report cannot clear a live FAULT.
    function test_n4_oneReportDoesNotClearLiveFault() public {
        assertEq(_p().faultReplacementReports, 2);
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _clean(auditorC, SERVICE_A);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT), "one CLEAN cannot replace a live FAULT");
        _clean(auditorD, SERVICE_A);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(CLEAN));
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 9_000, "the epoch's claim cut stays");
    }

    function test_loweredQuorumConfirmsOnRepeat() public {
        _fault(auditorA, SERVICE_A, INPUT);
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredFaultReports = 1;
        billing.setParams(p);
        _fault(auditorA, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
        assertEq(billing.epochFault(EPOCH, agentId).count, 1);
    }

    function test_unstakedAgentGetsVerdictButNoClaimCutOrBonus() public {
        billPools.setPower(agentId2, EPOCH, 0);
        _submit(auditorA, _plain(agentId2, SERVICE_A, FAULT, INPUT));
        _submit(auditorB, _plain(agentId2, SERVICE_A, FAULT, INPUT));
        assertEq(uint8(billing.serviceStatus(agentId2, SERVICE_A).verdict), uint8(FAULT));
        assertEq(billing.epochFault(EPOCH, agentId2).count, 0);
        assertEq(verificationRegistry.agentClaimBps(agentId2, EPOCH), BPS);
        assertEq(_credits(auditorA) + _credits(auditorB), 0);
    }

    // ── grace epoch and finality ─────────────────────────────────────

    /// @dev Option 3.5: a FAULT about the grace epoch cuts that epoch's claim, but never replaces a
    ///      status from the current epoch.
    function test_graceEpoch_neverReplacesNewerStatus() public {
        _enterEpoch(EPOCH + 1, 0);
        _clean(auditorC, SERVICE_A);
        _submitAt(auditorA, EPOCH, MODEL_A, _list(_plain(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorB, EPOCH, MODEL_A, _list(_plain(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(billing.epochFault(EPOCH, agentId).count, 1);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), 9_000);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(CLEAN), "the newer CLEAN stays");
        assertEq(_status(SERVICE_A).epoch, EPOCH + 1);
    }

    function test_clearEpochFaultOnlyBeforeClaimable() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_A);
        assertEq(billing.epochFault(EPOCH, agentId).count, 0);
        assertEq(verificationRegistry.agentClaimBps(agentId, EPOCH), BPS);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_A);

        _fault(auditorA, SERVICE_B, INPUT);
        _fault(auditorB, SERVICE_B, INPUT);
        _enterEpoch(EPOCH + 2, 0);
        vm.expectRevert(AntseedModelAuditBase.EpochFinal.selector);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_B);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 9_000);
    }

    function test_clearServiceStartsOverAndDropsCache() public {
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        billing.clearBillingServiceStatuses(agentId, services);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1);
        assertEq(uint8(_verdict(SERVICE_A)), 0);
        (AntseedBillingAudits.CacheStatus status,, uint16 discount) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_UNMEASURED));
        assertEq(discount, UNMEASURED);
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearBillingServiceStatuses(agentId, new bytes32[](0));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        billing.clearBillingServiceStatuses(agentId, new bytes32[](65));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        billing.clearBillingServiceStatuses(agentId, services);
    }

    function test_modelChangeResetsTheService() public {
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        _submitAt(auditorB, EPOCH, MODEL_B, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(_status(SERVICE_A).modelHash, MODEL_B);
        (uint32 clean,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(verified, 0, "the old model's cache prior went with it");
    }

    // ── cache prior ──────────────────────────────────────────────────

    /// @dev Cache recognition is routing data: no discount, low recognition, none delivered and an
    ///      inconclusive measurement never cost the seller anything.
    function test_cache_neverAFault() public {
        AntseedBillingAudits.CacheStatus[4] memory statuses = [C_NO_DISCOUNT, C_LOW, C_NONE, C_INCONCLUSIVE];
        for (uint256 i; i < statuses.length; ++i) {
            bytes32 service = bytes32(uint256(10 + i));
            uint16 hLow = statuses[i] == C_LOW ? 800 : 0;
            _submit(auditorA, _res(agentId, service, CLEAN, 0, statuses[i], hLow, 1_000));
            (AntseedBillingAudits.CacheStatus status, uint16 h,) = _prior(service);
            assertEq(uint8(status), uint8(statuses[i]));
            assertEq(h, hLow);
        }
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.flags, 0);
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);
        assertTrue(billing.isBillingClean(agentId));
    }

    /// @dev Option 3.5: with several reporters needed, the prior publishes the lowest bound and the
    ///      largest ratio (the least discount) of the reporters that back the status now, never an
    ///      average.
    function test_cache_quorumPublishesMinimumBound() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredCacheReports = 2;
        billing.setParams(p);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 6_000, 1_000));
        assertEq(uint8(_verdict(SERVICE_A)), uint8(CLEAN));
        (AntseedBillingAudits.CacheStatus status,,) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_UNMEASURED), "one cache report is not enough");

        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 4_000, 1_200));
        uint16 hLow;
        uint16 discount;
        (status, hLow, discount) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_VERIFIED));
        assertEq(hLow, 4_000, "the lower bound");
        assertEq(discount, 1_200, "the largest ratio");
        assertTrue(billing.isCacheVerified(agentId, SERVICE_A));

        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 7_000, 1_200));
        (, hLow,) = _prior(SERVICE_A);
        assertEq(hLow, 4_000, "a higher bound from one reporter never raises another's lower one");
        _submit(auditorC, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 3_000, 1_200));
        (, hLow,) = _prior(SERVICE_A);
        assertEq(hLow, 3_000);
        (,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 1);
    }

    /// @dev M-03: a reporter that moves its cache vote away no longer counts toward the published
    ///      bound, so a low bound it once reported cannot poison the quorum's minimum.
    function test_m03_withdrawnLowCacheVoteDoesNotPoisonMinHLow() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredCacheReports = 2;
        billing.setParams(p);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 500, 1_000));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_INCONCLUSIVE, 0, 1_000));
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 6_000, 1_000));
        _submit(auditorC, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        (AntseedBillingAudits.CacheStatus status, uint16 hLow,) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_VERIFIED));
        assertEq(hLow, 5_000, "the withdrawn 500 no longer counts");
    }

    /// @dev M-03: a lone reporter re-measuring a higher bound moves the published bound up.
    function test_m03_singleReporterCanUpdateHLowUpward() public {
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 4_000, 1_000));
        (, uint16 hLow,) = _prior(SERVICE_A);
        assertEq(hLow, 4_000);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 6_000, 900));
        uint16 discount;
        (, hLow, discount) = _prior(SERVICE_A);
        assertEq(hLow, 6_000, "its own newer bound replaces its older one");
        assertEq(discount, 900);
    }

    /// @dev M-03: a reporter that could not measure the discount never erases the ratio the others
    ///      measured, and a single reporter below the quorum publishes nothing.
    function test_m03_unmeasuredDiscountDoesNotClobberMeasuredQuorum() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredCacheReports = 2;
        billing.setParams(p);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        _submit(auditorB, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, UNMEASURED));
        (AntseedBillingAudits.CacheStatus status,, uint16 discount) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_VERIFIED));
        assertEq(discount, 1_000, "the measured ratio stays");

        _submit(auditorC, _res(agentId, SERVICE_A, CLEAN, 0, C_LOW, 800, UNMEASURED));
        (status,, discount) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_VERIFIED), "one LOW below the quorum changes nothing");
        assertEq(discount, 1_000);
    }

    /// @dev Option 3.5: VERIFIED is published only with a CLEAN verdict; an UNDETERMINED verdict from
    ///      a round whose cache quorum says VERIFIED publishes MEASURED.
    function test_cache_verifiedOnlyWithClean() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredCleanReports = 2;
        billing.setParams(p);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        assertEq(uint8(_verdict(SERVICE_A)), 0, "CLEAN needs two");
        _submit(auditorB, _plain(agentId, SERVICE_A, UNDETERMINED, 0));
        assertEq(uint8(_verdict(SERVICE_A)), uint8(UNDETERMINED));
        (AntseedBillingAudits.CacheStatus status, uint16 hLow,) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_MEASURED));
        assertEq(hLow, 5_000);
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        (,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 0);
    }

    /// @dev Option 3.5: a confirmed impossible-cache FAULT publishes IMPOSSIBLE; another FAULT
    ///      publishes UNMEASURED, and a reporter's FAULT withdraws its cache vote.
    function test_cache_impossibleOnFault() public {
        _submit(auditorA, _res(agentId, SERVICE_A, FAULT, IMPOSSIBLE, C_IMPOSSIBLE, 0, 1_000));
        _submit(auditorB, _res(agentId, SERVICE_A, FAULT, IMPOSSIBLE | INPUT, C_IMPOSSIBLE, 0, 1_000));
        (AntseedBillingAudits.CacheStatus status,,) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_IMPOSSIBLE));
        assertEq(_status(SERVICE_A).faultFlags, IMPOSSIBLE);

        _submit(auditorA, _res(agentId, SERVICE_B, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        assertTrue(billing.isCacheVerified(agentId, SERVICE_B));
        _submit(auditorB, _plain(agentId, SERVICE_B, FAULT, INPUT));
        _submit(auditorC, _plain(agentId, SERVICE_B, FAULT, INPUT));
        (status,,) = _prior(SERVICE_B);
        assertEq(uint8(status), uint8(C_UNMEASURED), "an overbilling FAULT says nothing about caching");
        assertFalse(billing.isCacheVerified(agentId, SERVICE_B));
    }

    /// @dev A cache vote that moves without a new verdict republishes the prior of the live status.
    function test_cache_refreshWithoutNewVerdict() public {
        _clean(auditorA, SERVICE_A);
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        assertTrue(billing.isCacheVerified(agentId, SERVICE_A));
        (,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 1);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_LOW, 500, 1_000));
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        (,, verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 0);
    }

    function test_cache_bonusWhenEnabled() public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.bonusBpsPerCacheVerified = 200;
        p.maxBonusBps = 300;
        billing.setParams(p);
        _submit(auditorA, _res(agentId, SERVICE_A, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        assertEq(
            verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT, "verified caching earning a bonus marks"
        );
        assertEq(billing.liveEffect(agentId).sellerBonusBps, 200);
        _submit(auditorA, _res(agentId, SERVICE_B, CLEAN, 0, C_VERIFIED, 5_000, 1_000));
        IVerificationModule.Effect memory e = billing.liveEffect(agentId);
        assertEq(e.sellerBonusBps, 300, "capped");
        assertEq(e.buyerBonusBps, 300);
        _fault(auditorB, SERVICE_A, INPUT);
        _fault(auditorC, SERVICE_A, INPUT);
        assertEq(billing.liveEffect(agentId).sellerBonusBps, 0, "a fault turns the bonus off");
    }

    function test_expiresAfterValidity() public {
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(billing.liveEffect(agentId).sellerCapBps, BPS);
        (AntseedBillingAudits.CacheStatus status,,) = _prior(SERVICE_A);
        assertEq(uint8(status), uint8(C_UNMEASURED), "the prior lives as long as the verdict");
        (uint32 clean, uint32 faults,) = billing.agentBillingStatus(agentId);
        assertEq(clean + faults, 0);
    }

    // ── credits ──────────────────────────────────────────────────────

    function test_credits_routineAndGuards() public {
        _clean(auditorA, SERVICE_A);
        assertEq(_credits(auditorA), 1);
        _clean(auditorB, SERVICE_B);
        assertEq(_credits(auditorB), 0, "the model's routine credit is taken this epoch");

        bytes32 unlisted = keccak256("example-unlisted-model");
        _submitAt(auditorC, EPOCH, unlisted, _list(_plain(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(auditorC), 0, "unlisted model");

        AntseedModelAuditBase.CreditParams memory p;
        (
            p.creditsPerAudit,
            p.confirmedBonusCredits,
            p.minRealResultsBps,
            p.minStakedAgentsForCredits,
            p.maxCreditedAuditsPerModelPerEpoch,
            p.requireAllowlistedModelForCredits,
            p.minPoolPowerForCredits
        ) = billing.creditParams();
        p.minPoolPowerForCredits = 25_000e18;
        billing.setCreditParams(p);
        billPools.setPower(agentId2, EPOCH, 1);
        _submitAt(auditorD, EPOCH, MODEL_B, _list(_plain(agentId2, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(auditorD), 0, "a 1-wei pool earns nothing");
    }

    function test_credits_refusedRewardsNeverBlockVerdicts() public {
        rewards.pause();
        _fault(auditorA, SERVICE_A, INPUT);
        _fault(auditorB, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 0);
        assertEq(billing.creditedAudits(EPOCH, MODEL_A), 0);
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
        // 3 of 5 credits of a 4,000 budget.
        assertEq(rewards.claimAuditorReward(address(billing), EPOCH, auditorA), 2_400e18);
        assertEq(rewards.claimAuditorReward(address(billing), EPOCH, auditorB), 1_600e18);
    }

    // ── bounds ───────────────────────────────────────────────────────

    function test_liveEffect_withinStipend() public {
        for (uint256 i; i < 40; ++i) {
            _submit(auditorA, _plain(agentId, bytes32(100 + i), CLEAN, 0));
        }
        uint256 before = gasleft();
        billing.liveEffect(agentId);
        assertLt(before - gasleft(), 50_000);
    }

    /// @dev Expiry counters never drift: after any sequence of verdicts across epochs, the agent's
    ///      counts equal what its services' live statuses say.
    function testFuzz_expiryCountsMatchServices(uint256 seed) public {
        AntseedBillingAudits.BillingParams memory p = _p();
        p.requiredFaultReports = 1;
        billing.setParams(p);
        address[3] memory auditors = [auditorA, auditorB, auditorC];
        for (uint256 step; step < 14; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            if (r % 5 == 0 && verificationRegistry.currentEpoch() < EPOCH + 4) {
                _enterEpoch(verificationRegistry.currentEpoch() + 1, 0);
            }
            bytes32 service = bytes32(1 + (r >> 8) % 3);
            uint256 kind = (r >> 16) % 4;
            AntseedBillingAudits.ServiceBillingResult memory result;
            if (kind == 0) result = _res(agentId, service, CLEAN, 0, C_VERIFIED, 5_000, 1_000);
            else if (kind == 1) result = _plain(agentId, service, CLEAN, 0);
            else if (kind == 2) result = _plain(agentId, service, FAULT, INPUT);
            else result = _plain(agentId, service, UNDETERMINED, 0);
            _submit(auditors[(r >> 24) % 3], result);
        }
        uint256 clean;
        uint256 faults;
        uint256 verified;
        for (uint256 i = 1; i <= 3; ++i) {
            AntseedBillingAudits.BillingServiceStatus memory s = _status(bytes32(i));
            if (verificationRegistry.currentEpoch() >= s.validUntilEpoch) continue;
            if (s.verdict == CLEAN) {
                ++clean;
                if (s.cacheStatus == C_VERIFIED) ++verified;
            } else if (s.verdict == FAULT) {
                ++faults;
            }
        }
        (uint32 c, uint32 f, uint32 v) = billing.agentBillingStatus(agentId);
        assertEq(c, clean);
        assertEq(f, faults);
        assertEq(v, verified);
    }
}
