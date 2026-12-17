// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRewards } from "../../../interfaces/IAntseedVerificationRewards.sol";
import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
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
        // H-8: self-owned agents are skipped without reverting the batch, earn no credits, and record no verdict.
        _addAuditor(sellerOwner, roleKbf);
        vm.prank(sellerOwner);
        vm.expectEmit(true, true, false, false, address(kbf));
        emit AntseedKbfAuditsV2.SelfAuditSkipped(agentId, MODEL_A);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        assertEq(uint8(_verdict()), uint8(NONE));
        assertEq(_credits(sellerOwner), 0);

        // Batch with an unsolicited transferred self-owned agent skips only that agent and audits the honest one.
        vm.prank(address(0x0A22));
        uint256 honestAgent = identity.register();
        kbfPools.setPower(honestAgent, EPOCH, 1e18);
        _payoutNow(auditorA, sellerOwner);
        AntseedKbfAuditsV2.ServiceResult[] memory batch = new AntseedKbfAuditsV2.ServiceResult[](2);
        batch[0] = _row(agentId, SERVICE_A, SAME);
        batch[1] = _row(honestAgent, SERVICE_A, SAME);
        vm.prank(auditorA);
        vm.expectEmit(true, true, false, false, address(kbf));
        emit AntseedKbfAuditsV2.SelfAuditSkipped(agentId, MODEL_A);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, batch);
        assertEq(uint8(_verdict()), uint8(NONE), "payout-owned agent skipped");
        assertEq(uint8(kbf.liveModelVerdict(honestAgent, SERVICE_A)), uint8(SAME), "honest agent still audited");
        assertEq(_credits(auditorA), 1, "honest staked agent in batch still credited");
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

    /// @dev H-5: `diffReplacementReports` defaults to 2 so a single rogue auditor cannot erase a live DIFF.
    function test_diffReplacementReports_defaultsToTwoAndConfigurable() public {
        assertEq(kbf.diffReplacementReports(), 2);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));

        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "one SAME cannot replace a live DIFF by default");
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "two SAME reports replace a live DIFF");

        kbf.setDiffReplacementReports(1);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "owner can still configure replacement threshold");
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
        assertEq(uint8(_verdict()), uint8(NONE), "H-5: 1 UNDETERMINED cannot overwrite live verdicts by default");
        assertEq(_credits(auditorA), 1, "matches old KBF: staked agent earns routine credit even on UNDETERMINED");
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same + diff, 0);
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
        assertEq(kbf.requiredReports(UNDETERMINED), 2);
        assertEq(kbf.diffReplacementReports(), 2);
        assertEq(kbf.validityEpochs(), 2);
        assertEq(kbf.creditsPerAudit(), 1);
        assertEq(kbf.maxCreditsPerModelPerEpoch(), 1);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setRequiredReports(NONE, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setRequiredReports(DIFF, 0);
        kbf.setRequiredReports(DIFF, 3);
        assertEq(kbf.requiredReports(DIFF), 3);

        // H-5: cannot enable undetermined penalty while requiredReports[UNDETERMINED] < 2, or lower it below 2 while active.
        kbf.setRequiredReports(UNDETERMINED, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setUndeterminedPenalty(400);
        kbf.setRequiredReports(UNDETERMINED, 2);
        kbf.setUndeterminedPenalty(400);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setRequiredReports(UNDETERMINED, 1);
        kbf.setUndeterminedPenalty(0);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setDiffReplacementReports(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setValidityEpochs(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setValidityEpochs(5);
        kbf.setValidityEpochs(1);
        assertEq(kbf.validityEpochs(), 1, "1..4 allowed as in old KBF");
        kbf.setValidityEpochs(4);
        // H-10: creditsPerAudit == 0 is allowed to restrict credits to allowlisted modelCreditsPerAudit entries.
        kbf.setCreditsPerAudit(0);
        assertEq(kbf.creditsPerAudit(), 0);
        kbf.setCreditsPerAudit(1);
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

    /// @dev A live SAME keeps its active bit while either bonus parameter is 0, so restoring the
    ///      bonus applies at once; an expired one is pruned.
    function test_effect_zeroBonusKeepsLiveSameActive() public {
        _report(auditorA, SAME);
        assertEq(_settledBps(), 10_200);
        uint16[2][2] memory zeroed = [[uint16(0), 5_000], [uint16(200), 0]];
        for (uint256 i; i < zeroed.length; ++i) {
            kbf.setEffectParams(zeroed[i][0], zeroed[i][1], 400, 10_000);
            assertEq(_effect().sellerBonusBps, 0);
            assertEq(_effect().flags, VerificationEffects.FLAG_LIVE);
            assertEq(_settledBps(), BPS);
            assertFalse(verificationRegistry.pruneInactive(KBF_SLOT, agentId), "a live SAME keeps its bit");
            assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << KBF_SLOT);

            kbf.setEffectParams(200, 5_000, 400, 10_000);
            assertEq(_settledBps(), 10_200, "restored without syncActive");
        }

        kbf.setEffectParams(0, 5_000, 400, 10_000);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(_effect().flags, 0, "expired: plain neutral");
        assertTrue(verificationRegistry.pruneInactive(KBF_SLOT, agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);
    }

    /// @dev An owner clear leaves no live verdict behind, so the bit goes even before the old expiry.
    function test_effect_clearedSameIsPruned() public {
        _report(auditorA, SAME);
        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(_effect().flags, 0);
        assertTrue(verificationRegistry.pruneInactive(KBF_SLOT, agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);
    }

    function _settledBps() private view returns (uint16 sellerBps) {
        uint16 buyerBps;
        (sellerBps, buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        assertEq(buyerBps, sellerBps, "symmetric");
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
    uint16 private constant RANDOMNESS = ModelCheckCodes.DIFF_RANDOMNESS;

    function test_checks_questionsAndRandomnessOnFromDeployment() public view {
        assertEq(kbf.enabledChecks(), QUESTIONS | RANDOMNESS);
        assertTrue(kbf.checkEnabled(ModelCheckCodes.CHECK_QUESTIONS));
        assertTrue(kbf.checkEnabled(ModelCheckCodes.CHECK_RANDOMNESS));
        assertFalse(kbf.checkEnabled(2));
        assertEq(kbf.configRound(), 0);
    }

    function test_setCheck_ownerOnlyBumpsConfigRoundOnAChangeOnly() public {
        vm.prank(auditorA);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, auditorA));
        kbf.setCheck(2, true);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setCheck(16, true);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.checkEnabled(16);

        kbf.setCheck(ModelCheckCodes.CHECK_QUESTIONS, true);
        assertEq(kbf.configRound(), 0, "no change, no new round");

        vm.expectEmit(true, false, false, true, address(kbf));
        emit AntseedKbfAuditsV2.CheckSet(2, true, 1);
        kbf.setCheck(2, true);
        assertEq(kbf.enabledChecks(), QUESTIONS | RANDOMNESS | uint16(1 << 2));
        kbf.setCheck(ModelCheckCodes.CHECK_RANDOMNESS, false);
        assertEq(kbf.enabledChecks(), QUESTIONS | uint16(1 << 2));
        assertEq(kbf.configRound(), 2);
    }

    function test_checks_aDiffNamesAtLeastOneEnabledCheckAndOtherVerdictsNone() public {
        vm.startPrank(auditorA);
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS | uint16(1 << 2));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, SAME, QUESTIONS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, UNDETERMINED, RANDOMNESS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();

        // A check the owner turned off is refused.
        kbf.setCheck(ModelCheckCodes.CHECK_RANDOMNESS, false);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, RANDOMNESS);
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS);
        vm.prank(auditorA);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        assertEq(kbf.reportChecksOf(_key(), auditorA), QUESTIONS);
    }

    function test_perCheck_twoAuditorsOnDifferentChecksRecordNoDiff() public {
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, RANDOMNESS);
        assertEq(kbf.reportCount(_key(), DIFF), 2, "two DIFF reports");
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 1);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 1);
        assertTrue(_verdict() != DIFF, "no check has two auditors");
        (, uint32 diffs) = kbf.modelStatus(agentId);
        assertEq(diffs, 0);

        // A third auditor on randomness confirms that check alone.
        _reportChecks(auditorC, RANDOMNESS);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, RANDOMNESS);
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

        // Two SAMEs replace the live DIFF and clear its checks (default diffReplacementReports == 2).
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "1 SAME does not clear DIFF");
        _report(auditorB, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, 0);
    }

    function test_perCheck_anAuditorChangingItsChecksMovesItsSupport() public {
        _reportChecks(auditorA, QUESTIONS | RANDOMNESS);
        _reportChecks(auditorA, RANDOMNESS);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 0);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 1);
        _report(auditorA, SAME);
        assertEq(kbf.checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 0, "a SAME withdraws the DIFF's checks");
        assertEq(kbf.reportChecksOf(_key(), auditorA), 0);
        _reportChecks(auditorB, QUESTIONS);
        assertTrue(_verdict() != DIFF);
    }

    function test_checkChange_restartsTheVotes() public {
        _reportChecks(auditorA, QUESTIONS);
        uint256 before = kbf.reportRound(agentId, SERVICE_A);
        kbf.setCheck(2, true);
        assertEq(kbf.reportRound(agentId, SERVICE_A), before + 1);
        _reportChecks(auditorB, QUESTIONS);
        assertTrue(_verdict() != DIFF, "the earlier report no longer counts");
        _reportChecks(auditorA, QUESTIONS);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, QUESTIONS);
    }

    function test_diffEvents_carryTheChecks() public {
        _reportChecks(auditorA, RANDOMNESS);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        vm.expectEmit(true, true, true, true, address(kbf));
        emit AntseedKbfAuditsV2.ServiceAudited(agentId, SERVICE_A, auditorB, MODEL_A, DIFF, RANDOMNESS, round, 2, 2);
        vm.expectEmit(true, true, false, false, address(kbf));
        emit AntseedKbfAuditsV2.ModelServiceStatusChanged(
            agentId, SERVICE_A, MODEL_A, NONE, DIFF, RANDOMNESS, EPOCH, uint64(EPOCH + 2)
        );
        _reportChecks(auditorB, RANDOMNESS);
    }

    // ── undetermined penalty ─────────────────────────────────────────

    function test_undeterminedPenalty_defaultZeroCancelsAllBonusesAndClearsWithOneSame() public {
        assertEq(kbf.penaltyBpsPerUndeterminedSq(), 0);
        _report(auditorA, SAME);
        assertEq(_effect().sellerBonusBps, 200);
        assertTrue(kbf.isModelVerified(agentId));

        // Two UNDETERMINED reports on SERVICE_B clear all bonuses via FLAG_FAULT without slashing.
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertFalse(kbf.isModelVerified(agentId), "live UNDETERMINED revokes verification");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0, "UNDETERMINED clears KBF SAME bonus");
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.flags, VerificationEffects.FLAG_FAULT, "FLAG_FAULT clears bonuses across all modules");
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << KBF_SLOT);

        // A single SAME report clears an unpenalized UNDETERMINED and restores bonuses.
        _submit(auditorC, MODEL_A, _one(agentId, SERVICE_B, SAME));
        assertEq(kbf.undeterminedCount(agentId), 0);
        assertTrue(kbf.isModelVerified(agentId));
        e = _effect();
        assertEq(e.sellerBonusBps, 400);
        assertEq(e.buyerBonusBps, 400);
        assertEq(e.flags, 0);

        // Round rotated on exit, so the same auditors can re-flag UNDETERMINED; expiry clears it.
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertEq(_effect().flags, VerificationEffects.FLAG_FAULT);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(kbf.undeterminedCount(agentId), 0);
        assertEq(_effect().flags, 0);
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
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertFalse(kbf.isModelVerified(agentId));
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS - 400);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.flags & 1, 1, "fault flag wipes bonuses");

        // Second UNDETERMINED scales quadratically (2^2 * 400 = 1,600 bps).
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(kbf.undeterminedCount(agentId), 2);
        assertEq(_effect().sellerCapBps, BPS - 1_600);

        // H-7: Escalating SERVICE_B from UNDETERMINED -> DIFF is monotonic: (1 + 1)^2 * 400 = 1,600 bps (never drops).
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertEq(_effect().sellerCapBps, BPS - 1_600);

        // When pDiff > pUndet (600 > 400), 1D + 1U = (2^2 * 400) + (1^2 * 200) = 1,800 bps > 2U (1,600 bps).
        kbf.setEffectParams(200, 5_000, 600, 10_000);
        assertEq(_effect().sellerCapBps, BPS - 1_800);

        // Buyer penalty share and saturation match DIFF.
        kbf.setEffectParams(200, 5_000, 5_000, 5_000);
        kbf.setUndeterminedPenalty(6_000);
        e = _effect();
        assertEq(e.sellerCapBps, 0, "saturates at zero");
        assertEq(e.buyerCapBps, BPS / 2, "buyers take half the penalty");

        // Setting penalty back to 0 removes the slash while keeping FLAG_FAULT (bonuses cleared) on live UNDETERMINED.
        bytes32[] memory toClear = new bytes32[](1);
        toClear[0] = SERVICE_B;
        kbf.clearModelServiceStatuses(agentId, toClear);
        kbf.setUndeterminedPenalty(0);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(_effect().flags, VerificationEffects.FLAG_FAULT);

        // One SAME report clears the unpenalized UNDETERMINED and removes FLAG_FAULT.
        _report(auditorC, SAME);
        assertEq(_effect().flags, 0);
        assertEq(_effect().sellerBonusBps, 200);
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
        _report(auditorB, UNDETERMINED);
        assertEq(kbf.undeterminedCount(agentId), 1);
        assertEq(_effect().sellerCapBps, BPS - 400);

        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(kbf.undeterminedCount(agentId), 0);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(_effect().flags, 0);
    }

    function test_h9_crossEpochDiffExtensionAndNewChecksRotateRound() public {
        // Confirm DIFF(QUESTIONS) in EPOCH.
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, QUESTIONS);
        assertEq(uint8(_verdict()), uint8(DIFF));

        // Move to EPOCH + 1 (DIFF still live until EPOCH + 2).
        _enterEpoch(EPOCH + 1, 0);
        kbfPools.setPower(agentId, EPOCH + 1, 1e18);
        uint256 roundAtStart = kbf.reportRound(agentId, SERVICE_A);

        // Auditor C submits a pre-extension SAME vote (1/2 in roundAtStart).
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF));

        // Auditors A & B extend the live DIFF into EPOCH + 1 -> MUST rotate the round!
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, QUESTIONS);
        assertEq(kbf.reportRound(agentId, SERVICE_A), roundAtStart + 1, "cross-epoch DIFF extension rotates round");

        // Auditor D submits SAME -> must NOT combine with Auditor C's stale pre-extension SAME vote!
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "stale pre-extension SAME vote invalidated");

        // Now Auditors A & B add a new check bit (RANDOMNESS) in the same epoch -> MUST rotate the round again!
        _reportChecks(auditorA, RANDOMNESS);
        _reportChecks(auditorB, RANDOMNESS);
        assertEq(kbf.reportRound(agentId, SERVICE_A), roundAtStart + 2, "adding diffChecks rotates round");

        // Auditor C submits SAME -> must NOT combine with Auditor D's stale pre-new-check SAME vote!
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "stale pre-new-check SAME vote invalidated");

        // A second fresh SAME in the new round finally clears DIFF.
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    function test_h10_creditsPerAuditZeroLimitsCreditsToAllowlistedModels() public {
        kbf.setCreditsPerAudit(0);
        kbf.setModelCreditsPerAudit(MODEL_A, 3);
        // Fake unconfigured modelHash earns 0 credits.
        _submit(auditorA, keccak256("fake-model"), _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(_credits(auditorA), 0, "unconfigured modelHash earns no credits when creditsPerAudit == 0");
        // Explicitly allowlisted modelHash still earns configured credits.
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, SAME));
        assertEq(_credits(auditorA), 3);
    }

    function testFuzz_h7_monotonicUndeterminedAndDiffPenalty(uint8 d, uint8 u, uint16 pDiff, uint16 pUndet) public {
        d = uint8(bound(d, 0, 5));
        u = uint8(bound(u, 1, 5));
        pDiff = uint16(bound(pDiff, 1, 2_000));
        pUndet = uint16(bound(pUndet, 1, pDiff));

        kbf.setEffectParams(200, 5_000, pDiff, 10_000);
        kbf.setUndeterminedPenalty(pUndet);

        for (uint256 i; i < d; ++i) {
            bytes32 s = bytes32(uint256(100 + i));
            _submit(auditorA, MODEL_A, _one(agentId, s, DIFF));
            _submit(auditorB, MODEL_A, _one(agentId, s, DIFF));
        }
        for (uint256 i; i < u; ++i) {
            bytes32 s = bytes32(uint256(200 + i));
            _submit(auditorA, MODEL_A, _one(agentId, s, UNDETERMINED));
            _submit(auditorB, MODEL_A, _one(agentId, s, UNDETERMINED));
        }
        uint16 capBefore = _effect().sellerCapBps;

        // Escalating one UNDETERMINED service to DIFF must NEVER reduce penalty (cap must not increase).
        bytes32 escalated = bytes32(uint256(200));
        _submit(auditorA, MODEL_A, _one(agentId, escalated, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, escalated, DIFF));
        uint16 capAfter = _effect().sellerCapBps;
        assertLe(capAfter, capBefore, "escalating UNDETERMINED -> DIFF must never reduce penalty");
    }

    function test_new1_undeterminedNeverClearsLiveDiff() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_effect().sellerCapBps, BPS - 400);

        // Two honest UNDETERMINED reports on the same model never clear a standing DIFF.
        _report(auditorC, UNDETERMINED);
        _report(auditorD, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(DIFF), "UNDETERMINED cannot clear live DIFF");
        assertEq(_effect().sellerCapBps, BPS - 400);

        // Two honest UNDETERMINED reports on a DIFFERENT modelHash on the same serviceHash also never clear DIFF.
        _submit(auditorA, MODEL_B, _one(agentId, SERVICE_A, UNDETERMINED));
        _submit(auditorB, MODEL_B, _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(uint8(_verdict()), uint8(DIFF), "cross-model UNDETERMINED cannot clear live DIFF");
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).modelHash, MODEL_A, "modelHash unchanged");
        assertEq(_effect().sellerCapBps, BPS - 400);

        // Next epoch (still live): UNDETERMINED still cannot clear DIFF.
        _enterEpoch(EPOCH + 1, 0);
        kbfPools.setPower(agentId, EPOCH + 1, 1e18);
        _report(auditorA, UNDETERMINED);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(DIFF), "next-epoch UNDETERMINED cannot clear live DIFF");

        // Positive proof (2 SAME reports) DOES clear the DIFF.
        _report(auditorC, SAME);
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(_effect().sellerCapBps, BPS);

        // Once the DIFF has expired (or been cleared), UNDETERMINED records normally again.
        _report(auditorA, UNDETERMINED);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
    }
}
