// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRewards } from "../../../interfaces/IAntseedVerificationRewards.sol";
import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedKbfAuditsV2, ModelCheckCodes } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../../mocks/MockVerificationSellerPools.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedKbfAuditsV2Test is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant KBF_SLOT = 0;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    string private constant EVIDENCE_URI = "ipfs://example-evidence";

    AntseedKbfAuditsV2.ModelVerdict private constant NONE = AntseedKbfAuditsV2.ModelVerdict.NONE;
    AntseedKbfAuditsV2.ModelVerdict private constant SAME = AntseedKbfAuditsV2.ModelVerdict.SAME;
    AntseedKbfAuditsV2.ModelVerdict private constant DIFF = AntseedKbfAuditsV2.ModelVerdict.DIFF;
    AntseedKbfAuditsV2.ModelVerdict private constant UNDETERMINED = AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED;

    MockERC8004Registry private identity;
    MockVerificationSellerPools private kbfPools;
    AntseedKbfAuditsV2 private kbf;

    address private sellerOwner = address(0x0A11);
    address private auditorA = address(0xA1);
    address private auditorB = address(0xB2);
    address private auditorC = address(0xC3);
    address private auditorD = address(0xD4);
    uint256 private agentId;
    uint256 private agentId2;
    uint32 private roleKbf;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        kbfPools = new MockVerificationSellerPools();
        _enterEpoch(EPOCH - 1, 1_000);

        kbf = new AntseedKbfAuditsV2(
            address(registry),
            address(verificationRegistry),
            address(rewards),
            address(kbfPools),
            address(identity),
            address(this)
        );
        _registerModule(KBF_SLOT, address(kbf));
        rewards.setAudit(address(kbf), true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        rewards.setAuditShareBps(address(kbf), 4_000);
        rewards.setRewardsStartEpoch(address(kbf), 0);

        roleKbf = registry.ROLE_KBF();
        _addAuditor(auditorA, roleKbf);
        _addAuditor(auditorB, roleKbf);
        _addAuditor(auditorC, roleKbf);
        _addAuditor(auditorD, roleKbf);

        vm.startPrank(sellerOwner);
        agentId = identity.register();
        agentId2 = identity.register();
        vm.stopPrank();

        _enterEpoch(EPOCH, 1_000);
        kbfPools.setPower(agentId, EPOCH, 1e18);
        kbfPools.setPower(agentId2, EPOCH, 1e18);
    }

    // ── helpers ──────────────────────────────────────────────────────

    function _one(uint256 agent, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict)
        private
        pure
        returns (AntseedKbfAuditsV2.ServiceResult[] memory list)
    {
        list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _row(agent, service, verdict);
    }

    /// @dev A row as the verifier sends it: a DIFF names the questions, any other verdict no check.
    function _row(uint256 agent, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict)
        private
        pure
        returns (AntseedKbfAuditsV2.ServiceResult memory)
    {
        return _rowChecks(agent, service, verdict, verdict == DIFF ? ModelCheckCodes.DIFF_QUESTIONS : 0);
    }

    function _rowChecks(uint256 agent, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict, uint16 checks)
        private
        pure
        returns (AntseedKbfAuditsV2.ServiceResult memory)
    {
        return AntseedKbfAuditsV2.ServiceResult(agent, service, verdict, checks);
    }

    function _reportChecks(address auditor, uint16 checks) private {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, checks);
        _submit(auditor, MODEL_A, list);
    }

    function _submit(address auditor, bytes32 model, AntseedKbfAuditsV2.ServiceResult[] memory list) private {
        uint256 epoch = verificationRegistry.currentEpoch();
        vm.prank(auditor);
        kbf.submitModelAudit(epoch, model, EVIDENCE, EVIDENCE_URI, list);
    }

    function _report(address auditor, AntseedKbfAuditsV2.ModelVerdict verdict) private {
        _submit(auditor, MODEL_A, _one(agentId, SERVICE_A, verdict));
    }

    function _verdict() private view returns (AntseedKbfAuditsV2.ModelVerdict) {
        return kbf.liveModelVerdict(agentId, SERVICE_A);
    }

    function _credits(address auditor) private view returns (uint256) {
        return rewards.recipientCredits(address(kbf), EPOCH, registry.payoutOf(auditor));
    }

    function _key() private view returns (bytes32) {
        return kbf.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, kbf.reportRound(agentId, SERVICE_A));
    }

    // ── admission ────────────────────────────────────────────────────

    function test_admission_needsKbfRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        address billingOnly = address(0x0904);
        _addAuditor(billingOnly, registry.ROLE_BILLING());
        vm.prank(billingOnly);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        roster.setAuditorRoles(auditorA, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
    }

    /// @dev Matches old KBF: only the current epoch is accepted, regardless of registry graceSeconds.
    function test_admission_currentEpochOnly() public {
        verificationRegistry.setGraceSeconds(1 days);
        kbfPools.setPower(agentId, EPOCH - 1, 1e18);
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudit(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.stopPrank();
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    function test_selfAudit_ownerAndPayoutRecipient() public {
        _addAuditor(sellerOwner, roleKbf);
        vm.prank(sellerOwner);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        _payoutNow(auditorA, sellerOwner);
        vm.prank(auditorA);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
    }

    // ── validation ───────────────────────────────────────────────────

    function test_validation() public {
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.submitModelAudit(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](0));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](257));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, bytes32(0), SAME));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, NONE));
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(0, SERVICE_A, SAME));

        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = _row(agentId, SERVICE_B, SAME);
        list[1] = _row(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[1] = _row(agentId, SERVICE_B, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _row(agentId2, SERVICE_A, SAME);
        list[1] = _row(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
    }

    function test_evidenceUriValidated() public {
        string[4] memory rejected = [
            "https://example.com/<e>", "ipfs://", "ipfsx//example", string(abi.encodePacked("ipfs://", new bytes(250)))
        ];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME));
        }
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, "", _one(agentId, SERVICE_A, SAME));
        vm.stopPrank();
    }

    function test_evidenceUriRejectsUnsafeCharacters() public {
        string[5] memory rejected = ["ipfs://a b", "ipfs://a\"b", "ipfs://<x>", "ipfs://a\\b", "ipfs://a`b"];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME));
        }
        vm.stopPrank();
    }

    function test_unknownAgentSkipped() public {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = _row(agentId, SERVICE_A, SAME);
        list[1] = _row(999, SERVICE_A, DIFF);
        vm.expectEmit(true, true, false, false, address(kbf));
        emit AntseedKbfAuditsV2.UnknownAgentSkipped(999, MODEL_A);
        _submit(auditorA, MODEL_A, list);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(uint8(kbf.liveModelVerdict(999, SERVICE_A)), 0);
    }

    // ── verdicts ─────────────────────────────────────────────────────

    function test_same_oneReportRecords() public {
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        AntseedKbfAuditsV2.ModelServiceStatus memory status = kbf.serviceStatus(agentId, SERVICE_A);
        assertEq(status.modelHash, MODEL_A);
        assertEq(status.validUntilEpoch, EPOCH + 2, "validityEpochs");
        assertTrue(kbf.isModelVerified(agentId));
        assertEq(
            verificationRegistry.agentActiveMask(agentId),
            uint16(1) << KBF_SLOT,
            "marked active in the verificationRegistry"
        );
    }

    function test_diff_needsTwoAuditorsAndRoutesCreditsToPayout() public {
        address coldA = address(0xC01A);
        address coldB = address(0xC01B);
        _payoutNow(auditorA, coldA);
        _payoutNow(auditorB, coldB);

        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), 0, "one DIFF is not enough");
        assertEq(uint8(kbf.reportOf(_key(), auditorA)), uint8(DIFF), "keyed by auditor, not payout");
        assertEq(uint8(kbf.reportOf(_key(), coldA)), 0);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, coldA), 1, "routine credit only");

        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, coldA), 1, "no DIFF confirmation bonus");
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, coldB), 1, "each auditor earns its own routine credit");
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, auditorA), 0);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, auditorB), 0);
    }

    function test_diff_sameAuditorRepeatDoesNotConfirmAlone() public {
        _report(auditorA, DIFF);
        _report(auditorA, DIFF);
        assertEq(kbf.reportCount(_key(), DIFF), 1);
        assertEq(uint8(_verdict()), 0);
    }

    /// @dev Matches old KBF: `diffReplacementReports` defaults to 1, and owner can raise it to 2.
    function test_diffReplacementReports_defaultsToOneAndConfigurable() public {
        assertEq(kbf.diffReplacementReports(), 1);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));

        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "default 1 replaces a live DIFF");

        kbf.setDiffReplacementReports(2);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "one SAME cannot replace when diffReplacementReports is 2");
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    function test_round_suspensionDropsWaitingReports() public {
        _report(auditorA, DIFF);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        roster.setAuditorRoles(auditorD, 0);
        assertEq(kbf.reportRound(agentId, SERVICE_A), round + 1);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), 0, "the report made before the suspension no longer counts");
        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
    }

    function test_round_ownerClearStartsOver() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(uint8(_verdict()), 0);
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), 0, "a fresh round needs two auditors again");
        _report(auditorD, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
    }

    function test_undetermined() public {
        _report(auditorA, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same + diff, 0);
        assertEq(_credits(auditorA), 1, "matches old KBF: staked agent earns routine credit even on UNDETERMINED");
    }

    // ── credits (old KBF rules) ──────────────────────────────────────

    function test_credits_perAuditorPerModelCapAndNoAllowlist() public {
        bytes32 anyModel = keccak256("example-any-model");
        _submit(auditorA, anyModel, _one(agentId, SERVICE_A, SAME));
        _submit(auditorA, anyModel, _one(agentId, SERVICE_B, SAME));
        assertEq(_credits(auditorA), 1, "capped at maxCreditsPerModelPerEpoch per auditor");
        assertEq(kbf.creditedAudits(EPOCH, auditorA, anyModel), 1);

        _submit(auditorB, anyModel, _one(agentId, SERVICE_B, SAME));
        assertEq(_credits(auditorB), 1, "each auditor earns its own credit for the model");

        _submit(auditorA, MODEL_B, _one(agentId, bytes32(uint256(7)), SAME));
        assertEq(_credits(auditorA), 2, "another model");

        kbf.setMaxCreditsPerModelPerEpoch(2);
        _submit(auditorA, anyModel, _one(agentId2, SERVICE_A, SAME));
        assertEq(_credits(auditorA), 3, "higher per-auditor cap");
    }

    function test_credits_perModelOverrideAndDefault() public {
        kbf.setCreditsPerAudit(2);
        kbf.setModelCreditsPerAudit(MODEL_A, 5);
        assertEq(kbf.creditsFor(MODEL_A), 5);
        assertEq(kbf.creditsFor(MODEL_B), 2);
        _report(auditorA, SAME);
        assertEq(_credits(auditorA), 5);

        kbf.setModelCreditsPerAudit(MODEL_A, 0);
        assertEq(kbf.creditsFor(MODEL_A), 2, "zero removes override and falls back to creditsPerAudit");
        _report(auditorB, SAME);
        assertEq(_credits(auditorB), 2);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setModelCreditsPerAudit(bytes32(0), 1);
    }

    function test_credits_unstakedAgentGetsVerdictButNoCredit() public {
        vm.prank(sellerOwner);
        uint256 dummy = identity.register();
        _submit(auditorA, MODEL_A, _one(dummy, SERVICE_A, DIFF));
        _submit(auditorB, MODEL_A, _one(dummy, SERVICE_A, DIFF));
        assertEq(uint8(kbf.liveModelVerdict(dummy, SERVICE_A)), uint8(DIFF), "the live verdict still lands");
        assertEq(_credits(auditorA), 0);
        assertEq(_credits(auditorB), 0);
    }

    function test_credits_revertingPoolsWithholdOnlyCredits() public {
        kbfPools.setReverts(true);
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(_credits(auditorA), 0);
    }

    function test_credits_refusedRewardsNeverBlockVerdicts() public {
        rewards.pause();
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_credits(auditorA), 0);
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL_A), 0, "an ungranted credit does not use the auditor's slot");

        rewards.unpause();
        rewards.setAudit(address(kbf), false, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        _submit(auditorC, MODEL_B, _one(agentId, SERVICE_B, SAME));
        assertEq(uint8(kbf.liveModelVerdict(agentId, SERVICE_B)), uint8(SAME));
    }

    /// @dev An inactive points policy leaves points alone, never audit intake.
    function test_inactivePointsPolicyStillRecordsVerdicts() public {
        pointsPolicy.setPolicyActive(false);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << KBF_SLOT);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(kbf.requiredReports(SAME), 1);
        assertEq(kbf.requiredReports(DIFF), 2);
        assertEq(kbf.requiredReports(UNDETERMINED), 1);
        assertEq(kbf.diffReplacementReports(), 1);
        assertEq(kbf.validityEpochs(), 2);
        assertEq(kbf.creditsPerAudit(), 1);
        assertEq(kbf.maxCreditsPerModelPerEpoch(), 1);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setRequiredReports(NONE, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setRequiredReports(DIFF, 0);
        kbf.setRequiredReports(DIFF, 3);
        assertEq(kbf.requiredReports(DIFF), 3);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setDiffReplacementReports(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setValidityEpochs(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setValidityEpochs(5);
        kbf.setValidityEpochs(1);
        assertEq(kbf.validityEpochs(), 1, "1..4 allowed as in old KBF");
        kbf.setValidityEpochs(4);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setCreditsPerAudit(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setMaxCreditsPerModelPerEpoch(0);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        kbf.setRequiredReports(SAME, 2);
        vm.expectRevert();
        kbf.setCreditsPerAudit(2);
        vm.expectRevert();
        kbf.setModelCreditsPerAudit(MODEL_A, 3);
        vm.expectRevert();
        kbf.setMaxCreditsPerModelPerEpoch(2);
        vm.expectRevert();
        kbf.setValidityEpochs(3);
        vm.stopPrank();
    }

    function test_validityEpochsSetsExpiry() public {
        kbf.setValidityEpochs(4);
        _report(auditorA, SAME);
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).validUntilEpoch, EPOCH + 4);
    }

    function test_constructorRejectsNonContracts() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(
            address(registry),
            address(verificationRegistry),
            address(0x1234),
            address(kbfPools),
            address(identity),
            address(this)
        );
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = _newAuditorRegistry(address(otherGate));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedKbfAuditsV2(
            address(otherRegistry),
            address(verificationRegistry),
            address(rewards),
            address(kbfPools),
            address(identity),
            address(this)
        );
    }

    // ── end to end ───────────────────────────────────────────────────

    function test_endToEnd_claimAfterHoldback() public {
        _enterEpoch(EPOCH - 1, 0);
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        _enterEpoch(EPOCH, 0);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        _enterEpoch(EPOCH + 3, 0);
        // 1 of 2 credits each of a 4,000 budget.
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH, auditorA), 2_000e18);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH, auditorB), 2_000e18);
    }

    // ── module effects ───────────────────────────────────────────────

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return kbf.liveEffect(agentId);
    }

    function test_effect_neutralWithoutVerdicts() public view {
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.flags, 0);
    }

    function test_effect_sameBonusScalesAndCaps() public {
        _report(auditorA, SAME);
        assertEq(_effect().sellerBonusBps, 200);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        assertEq(_effect().sellerBonusBps, 400);
        kbf.setEffectParams(1_000, 1_500, 400, 0);
        assertEq(_effect().sellerBonusBps, 1_500, "capped at maxBonusBps");
        assertEq(_effect().flags, 0);
    }

    function test_effect_diffPenaltyIsQuadraticAndFaults() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS - 400, "buyers are cut as much as the seller by default");
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.flags & 1, 1, "fault");

        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        assertEq(_effect().sellerCapBps, BPS - 1_600, "2^2 * 400");
        kbf.setEffectParams(200, 5_000, 4_000, 5_000);
        e = _effect();
        assertEq(e.sellerCapBps, 0, "saturates at zero");
        assertEq(e.buyerCapBps, BPS / 2, "buyers take half the penalty");
    }

    function test_effect_expiresWithVerdicts() public {
        _report(auditorA, SAME);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(_effect().sellerBonusBps, 0, "validityEpochs passed");
    }

    function test_effect_paramsValidation() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(1_001, 5_000, 400, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(200, 5_001, 400, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(200, 5_000, 10_001, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(200, 5_000, 400, 10_001);
        assertEq(kbf.bonusBpsPerSame(), 200);
        assertEq(kbf.maxBonusBps(), 5_000);
        assertEq(kbf.penaltyBpsPerDiffSq(), 400);
        assertEq(kbf.buyerPenaltyShareBps(), 10_000);
    }

    // ── checks ───────────────────────────────────────────────────────

    uint16 private constant QUESTIONS = ModelCheckCodes.DIFF_QUESTIONS;
    uint16 private constant TOKENIZER = ModelCheckCodes.DIFF_TOKENIZER;
    uint16 private constant RANDOMNESS = ModelCheckCodes.DIFF_RANDOMNESS;

    function test_checks_questionsTokenizerAndRandomnessOnFromDeployment() public view {
        assertEq(kbf.enabledChecks(), QUESTIONS | TOKENIZER | RANDOMNESS);
        assertTrue(kbf.checkEnabled(ModelCheckCodes.CHECK_QUESTIONS));
        assertTrue(kbf.checkEnabled(ModelCheckCodes.CHECK_TOKENIZER));
        assertTrue(kbf.checkEnabled(ModelCheckCodes.CHECK_RANDOMNESS));
        assertFalse(kbf.checkEnabled(3));
        assertEq(kbf.configRound(), 0);
    }

    function test_setCheck_ownerOnlyBumpsConfigRoundOnAChangeOnly() public {
        vm.prank(auditorA);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, auditorA));
        kbf.setCheck(3, true);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setCheck(16, true);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.checkEnabled(16);

        kbf.setCheck(ModelCheckCodes.CHECK_QUESTIONS, true);
        assertEq(kbf.configRound(), 0, "no change, no new round");

        vm.expectEmit(true, false, false, true, address(kbf));
        emit AntseedKbfAuditsV2.CheckSet(3, true, 1);
        kbf.setCheck(3, true);
        assertEq(kbf.enabledChecks(), QUESTIONS | TOKENIZER | RANDOMNESS | uint16(1 << 3));
        kbf.setCheck(ModelCheckCodes.CHECK_TOKENIZER, false);
        assertEq(kbf.enabledChecks(), QUESTIONS | RANDOMNESS | uint16(1 << 3));
        assertEq(kbf.configRound(), 2);
    }

    function test_checks_aDiffNamesAtLeastOneEnabledCheckAndOtherVerdictsNone() public {
        vm.startPrank(auditorA);
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS | uint16(1 << 3));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, SAME, QUESTIONS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, UNDETERMINED, TOKENIZER);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();

        // A check the owner turned off is refused.
        kbf.setCheck(ModelCheckCodes.CHECK_TOKENIZER, false);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, TOKENIZER);
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS | RANDOMNESS);
        vm.prank(auditorA);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        assertEq(kbf.reportChecksOf(_key(), auditorA), QUESTIONS | RANDOMNESS);
    }

    function test_perCheck_twoAuditorsOnDifferentChecksRecordNoDiff() public {
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, TOKENIZER);
        assertEq(kbf.reportCount(_key(), DIFF), 2, "two DIFF reports");
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 1);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_TOKENIZER), 1);
        assertTrue(_verdict() != DIFF, "no check has two auditors");
        (, uint32 diffs) = kbf.modelStatus(agentId);
        assertEq(diffs, 0);

        // A third auditor on the tokenizer confirms that check alone.
        _reportChecks(auditorC, TOKENIZER);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, TOKENIZER);
        assertEq(_effect().flags & 1, 1, "the fault flag is set");
        assertEq(_effect().sellerCapBps, BPS - 400, "one DIFF, as before");
    }

    function test_perCheck_aCheckConfirmedLaterIsAddedToTheLiveDiff() public {
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, QUESTIONS | RANDOMNESS);
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, QUESTIONS);
        // The recorded DIFF started a new round: randomness needs two fresh auditors there.
        _reportChecks(auditorC, RANDOMNESS);
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, QUESTIONS);
        _reportChecks(auditorD, RANDOMNESS);
        AntseedKbfAuditsV2.ModelServiceStatus memory status = kbf.serviceStatus(agentId, SERVICE_A);
        assertEq(status.diffChecks, QUESTIONS | RANDOMNESS);
        (, uint32 diffs) = kbf.modelStatus(agentId);
        assertEq(diffs, 1, "still one faulted service");

        // A SAME that replaces the DIFF clears its checks.
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, 0);
    }

    function test_perCheck_anAuditorChangingItsChecksMovesItsSupport() public {
        _reportChecks(auditorA, QUESTIONS | TOKENIZER);
        _reportChecks(auditorA, TOKENIZER);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 0);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_TOKENIZER), 1);
        _report(auditorA, SAME);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_TOKENIZER), 0, "a SAME withdraws the DIFF's checks");
        assertEq(kbf.reportChecksOf(_key(), auditorA), 0);
        _reportChecks(auditorB, QUESTIONS);
        assertTrue(_verdict() != DIFF);
    }

    function test_checkChange_restartsTheVotes() public {
        _reportChecks(auditorA, QUESTIONS);
        uint256 before = kbf.reportRound(agentId, SERVICE_A);
        kbf.setCheck(3, true);
        assertEq(kbf.reportRound(agentId, SERVICE_A), before + 1);
        _reportChecks(auditorB, QUESTIONS);
        assertTrue(_verdict() != DIFF, "the earlier report no longer counts");
        _reportChecks(auditorA, QUESTIONS);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, QUESTIONS);
    }

    function test_diffEvents_carryTheChecks() public {
        _reportChecks(auditorA, TOKENIZER);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        vm.expectEmit(true, true, true, true, address(kbf));
        emit AntseedKbfAuditsV2.ServiceAudited(agentId, SERVICE_A, auditorB, MODEL_A, DIFF, TOKENIZER, round, 2, 2);
        vm.expectEmit(true, true, false, false, address(kbf));
        emit AntseedKbfAuditsV2.ModelServiceStatusChanged(
            agentId, SERVICE_A, MODEL_A, NONE, DIFF, TOKENIZER, EPOCH, uint64(EPOCH + 2)
        );
        _reportChecks(auditorB, TOKENIZER);
    }

    // ── undetermined penalty ─────────────────────────────────────────

    function test_undeterminedPenalty_defaultZeroIsNeutralAndTracksCount() public {
        assertEq(kbf.penaltyBpsPerUndeterminedSq(), 0);
        _report(auditorA, SAME);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertTrue(kbf.isModelVerified(agentId), "neutral UNDETERMINED does not break SAME verification");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.sellerBonusBps, 200);
        assertEq(e.flags, 0);

        // Expires with validityEpochs just like SAME and DIFF.
        _enterEpoch(EPOCH + 2, 0);
        assertEq(kbf.undeterminedCount(agentId), 0);
    }

    function test_undeterminedPenalty_ownerOnlyAndValidated() public {
        vm.prank(auditorA);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, auditorA));
        kbf.setUndeterminedPenalty(400);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setUndeterminedPenalty(10_001);
        assertEq(kbf.penaltyBpsPerUndeterminedSq(), 0);

        vm.expectEmit(false, false, false, true, address(kbf));
        emit AntseedKbfAuditsV2.UndeterminedPenaltySet(400);
        kbf.setUndeterminedPenalty(400);
        assertEq(kbf.penaltyBpsPerUndeterminedSq(), 400);
    }

    function test_undeterminedPenalty_quadraticFaultLikeDiffAndStacksWithDiff() public {
        kbf.setUndeterminedPenalty(400);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertFalse(kbf.isModelVerified(agentId));
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS - 400);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.flags & 1, 1, "fault flag wipes bonuses");

        // Second UNDETERMINED scales quadratically (2^2 * 400 = 1,600 bps).
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 2);
        assertEq(_effect().sellerCapBps, BPS - 1_600);

        // Replacing SERVICE_B with DIFF stacks both quadratic penalties (1^2 * 400 + 1^2 * 400 = 800 bps).
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertEq(_effect().sellerCapBps, BPS - 800);

        // Buyer penalty share and saturation match DIFF.
        kbf.setEffectParams(200, 5_000, 5_000, 5_000);
        kbf.setUndeterminedPenalty(6_000);
        e = _effect();
        assertEq(e.sellerCapBps, 0, "saturates at zero");
        assertEq(e.buyerCapBps, BPS / 2, "buyers take half the penalty");

        // Setting penalty back to 0 restores neutrality on UNDETERMINED immediately.
        bytes32[] memory toClear = new bytes32[](1);
        toClear[0] = SERVICE_B;
        kbf.clearModelServiceStatuses(agentId, toClear);
        kbf.setUndeterminedPenalty(0);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(_effect().flags, 0);
    }

    function test_undeterminedPenalty_quorumReplacementAndRoundReset() public {
        kbf.setRequiredReports(UNDETERMINED, 2);
        kbf.setDiffReplacementReports(2);
        kbf.setUndeterminedPenalty(400);

        uint256 roundBefore = kbf.reportRound(agentId, SERVICE_A);
        _report(auditorA, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(NONE), "needs 2 reports");
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
        assertEq(kbf.reportRound(agentId, SERVICE_A), roundBefore + 1, "entering penalized UNDETERMINED moves round");
        assertEq(_effect().sellerCapBps, BPS - 400);

        // Replacing penalized UNDETERMINED with SAME requires diffReplacementReports (2).
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED), "one SAME cannot clear penalized UNDETERMINED");
        _report(auditorB, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(kbf.undeterminedCount(agentId), 0);
        assertEq(kbf.reportRound(agentId, SERVICE_A), roundBefore + 2, "leaving penalized UNDETERMINED moves round");
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(_effect().sellerBonusBps, 200);
        assertTrue(kbf.isModelVerified(agentId));
    }

    function test_undeterminedPenalty_ownerClearResetsCountAndPenalty() public {
        kbf.setUndeterminedPenalty(400);
        _report(auditorA, UNDETERMINED);
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertEq(_effect().sellerCapBps, BPS - 400);

        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(kbf.undeterminedCount(agentId), 0);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(_effect().flags, 0);
    }
}
