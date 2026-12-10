// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";
import { AntseedKbfAuditsV2 } from "../../verification/AntseedKbfAuditsV2.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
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
    AntseedKbfAuditsV2.ModelVerdict private constant UNDETERMINED =
        AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED;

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
            address(registry), address(policy), address(rewards), address(kbfPools), address(identity), address(this)
        );
        _registerModule(KBF_SLOT, address(kbf));
        bytes32[] memory models = new bytes32[](2);
        models[0] = MODEL_A;
        models[1] = MODEL_B;
        kbf.setCreditableModels(models, true);
        rewards.setAudit(address(kbf), true);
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
        list[0] = AntseedKbfAuditsV2.ServiceResult(agent, service, verdict);
    }

    function _submit(address auditor, bytes32 model, AntseedKbfAuditsV2.ServiceResult[] memory list) private {
        uint256 epoch = policy.currentEpoch();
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

        address quorumOnly = address(0x0904);
        _addAuditor(quorumOnly, registry.ROLE_ACTIVITY_QUORUM());
        vm.prank(quorumOnly);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        registry.setSuspended(auditorA, true);
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        address newcomer = address(0xC0DE);
        registry.setAuditorRoles(newcomer, roleKbf);
        vm.prank(newcomer);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
    }

    function test_admission_expectedEpoch() public {
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudit(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
    }

    function test_selfAudit_ownerAndPayoutRecipient() public {
        _addAuditor(sellerOwner, roleKbf);
        vm.prank(sellerOwner);
        vm.expectRevert(AntseedKbfAuditsV2.SelfAudit.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));

        _payoutNow(auditorA, sellerOwner);
        vm.prank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.SelfAudit.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
    }

    // ── validation ───────────────────────────────────────────────────

    function test_validation() public {
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.submitModelAudit(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, _one(agentId, SERVICE_A, SAME));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](0));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](257));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, bytes32(0), SAME));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, NONE));
        vm.expectRevert(AntseedKbfAuditsV2.UnknownAgent.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(0, SERVICE_A, SAME));

        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_B, SAME);
        list[1] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[1] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_B, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        list[0] = AntseedKbfAuditsV2.ServiceResult(agentId2, SERVICE_A, SAME);
        list[1] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
        vm.stopPrank();
    }

    function test_evidenceUriValidated() public {
        string[4] memory rejected = [
            "https://example.com/e",
            "ipfs://",
            "ipfsx//example",
            string(abi.encodePacked("ipfs://", new bytes(250)))
        ];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(AntseedKbfAuditsV2.InvalidEvidenceUri.selector);
            kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME));
        }
        kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, "", _one(agentId, SERVICE_A, SAME));
        vm.stopPrank();
    }

    function test_unknownAgentSkipped() public {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_A, SAME);
        list[1] = AntseedKbfAuditsV2.ServiceResult(999, SERVICE_A, DIFF);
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
        assertEq(policy.agentActiveMask(agentId), uint16(1) << KBF_SLOT, "marked active in the policy");
    }

    function test_diff_needsTwoReportersAndPaysConfirmationBonus() public {
        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), 0, "one DIFF is not enough");
        assertEq(_credits(auditorA), 1, "routine credit only");

        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertTrue(kbf.diffConfirmed(kbf.confirmationKey(EPOCH, agentId, SERVICE_A, MODEL_A)));
        assertEq(_credits(auditorA), 1 + 2, "confirmation bonus");
        assertEq(_credits(auditorB), 2, "bonus only: the model's routine credit went to the first audit");

        _report(auditorC, DIFF);
        assertEq(_credits(auditorC), 0, "a DIFF after the confirmation earns nothing");
    }

    function test_diff_oneOperatorCannotConfirmAlone() public {
        address operator = address(0x0FE7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), 0, "two keys of one operator are one reporter");
        assertEq(kbf.reportCount(_key(), DIFF), 1);
        assertEq(kbf.diffReporters(_key()).length, 1);

        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, operator), 1 + 2);
        assertEq(_credits(auditorC), 2);
    }

    function test_diff_bonusOnlyForReportersStillReportingDiff() public {
        _report(auditorA, DIFF);
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "the reporter switched to SAME");
        // SAME recorded: the DIFF state did not move (no DIFF yet), so the round is the same.
        _report(auditorB, DIFF);
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_credits(auditorA), 1, "listed as a DIFF reporter, but its report is SAME now");
        assertEq(_credits(auditorB), 2);
        assertEq(_credits(auditorC), 2);
    }

    function test_replacingLiveDiffNeedsReplacementReports() public {
        kbf.setDiffReplacementReports(2);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "one SAME cannot replace a live DIFF");
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    function test_round_suspensionDropsWaitingReports() public {
        _report(auditorA, DIFF);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        registry.setSuspended(auditorD, true);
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
        assertEq(uint8(_verdict()), 0, "a fresh round needs two reporters again");
        _report(auditorD, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_credits(auditorD), 0, "this epoch's DIFF was already confirmed once");
    }

    function test_undetermined() public {
        _report(auditorA, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same + diff, 0);
    }

    // ── routine credits ──────────────────────────────────────────────

    function test_credits_needRealResultsOnStakedAgents() public {
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(_credits(auditorA), 0, "no SAME or DIFF among staked results");

        kbfPools.setPower(agentId2, EPOCH, 0);
        _submit(auditorB, MODEL_A, _one(agentId2, SERVICE_A, SAME));
        assertEq(_credits(auditorB), 0, "unstaked agents earn nothing");

        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](5);
        list[0] = AntseedKbfAuditsV2.ServiceResult(agentId, bytes32(uint256(11)), SAME);
        for (uint256 i = 1; i < 5; ++i) {
            list[i] = AntseedKbfAuditsV2.ServiceResult(agentId, bytes32(uint256(11 + i)), UNDETERMINED);
        }
        _submit(auditorC, MODEL_A, list);
        assertEq(_credits(auditorC), 1, "1 of 5 real meets 20%");
    }

    function test_credits_belowRealShare() public {
        kbf.setCreditParams(1, 2, 1, 5_000);
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](3);
        list[0] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_A, SAME);
        list[1] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE_B, UNDETERMINED);
        list[2] = AntseedKbfAuditsV2.ServiceResult(agentId, bytes32(uint256(3)), UNDETERMINED);
        _submit(auditorA, MODEL_A, list);
        assertEq(_credits(auditorA), 0, "1 of 3 is below 50%");
    }

    function test_credits_capPerModelPerEpochAcrossAuditors() public {
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, SAME));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, SAME));
        assertEq(_credits(auditorA), 1);
        assertEq(_credits(auditorB), 0, "the model was already audited this epoch");
        assertEq(kbf.creditedAudits(EPOCH, MODEL_A), 1);

        _submit(auditorB, MODEL_B, _one(agentId, bytes32(uint256(7)), SAME));
        assertEq(_credits(auditorB), 1, "another model");

        kbf.setCreditParams(1, 2, 3, 2_000);
        _submit(auditorC, MODEL_A, _one(agentId2, SERVICE_A, SAME));
        assertEq(_credits(auditorC), 1, "a higher cap lets another audit earn");
    }

    function test_credits_perModelOverride() public {
        kbf.setModelCreditsPerAudit(MODEL_A, 5);
        assertEq(kbf.creditsFor(MODEL_A), 5);
        assertEq(kbf.creditsFor(MODEL_B), 1);
        _report(auditorA, SAME);
        assertEq(_credits(auditorA), 5);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setModelCreditsPerAudit(bytes32(0), 1);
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
        assertEq(kbf.creditedAudits(EPOCH, MODEL_A), 0, "an ungranted credit does not use the model's slot");

        rewards.unpause();
        rewards.setAudit(address(kbf), false);
        _submit(auditorC, MODEL_B, _one(agentId, SERVICE_B, SAME));
        assertEq(uint8(kbf.liveModelVerdict(agentId, SERVICE_B)), uint8(SAME));
    }

    /// @dev M-01: pausing the policy pauses point adjustments, never audit intake.
    function test_m01_pausedPolicyStillRecordsVerdicts() public {
        policy.pause();
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(policy.agentActiveMask(agentId), uint16(1) << KBF_SLOT);
        assertEq(policy.penalizedAgents(EPOCH)[0], agentId);
    }

    /// @dev H-03: an agent without pool power gets its live verdict, but no claim cut, no entry in
    ///      the penalized list and no DIFF bonus for its reporters.
    function test_h03_unstakedAgentDiffCutsNoClaimAndEarnsNoBonus() public {
        vm.prank(sellerOwner);
        uint256 dummy = identity.register();
        _submit(auditorA, MODEL_A, _one(dummy, SERVICE_A, DIFF));
        _submit(auditorB, MODEL_A, _one(dummy, SERVICE_A, DIFF));
        assertEq(uint8(kbf.liveModelVerdict(dummy, SERVICE_A)), uint8(DIFF), "the live verdict still lands");
        assertEq(kbf.epochDiff(EPOCH, dummy).count, 0);
        assertEq(policy.penalizedAgents(EPOCH).length, 0);
        assertEq(policy.agentClaimBps(dummy, EPOCH), BPS);
        assertEq(_credits(auditorA), 0);
        assertEq(_credits(auditorB), 0);

        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(policy.penalizedAgents(EPOCH).length, 1, "a staked agent still is listed");
        assertEq(_credits(auditorB), 2, "and its confirmation still pays");
    }

    /// @dev I-04: after `requiredReports` is lowered, a reporter repeating its report confirms once.
    function test_i04_loweredQuorumConfirmsOnRepeat() public {
        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), uint8(NONE));
        kbf.setRequiredReports(DIFF, 1);
        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.epochDiff(EPOCH, agentId).count, 1);
        assertEq(policy.penalizedAgents(EPOCH)[0], agentId);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(kbf.requiredReports(SAME), 1);
        assertEq(kbf.requiredReports(DIFF), 2);
        assertEq(kbf.requiredReports(UNDETERMINED), 1);
        assertEq(kbf.diffReplacementReports(), 1);
        assertEq(kbf.validityEpochs(), 2);
        assertEq(kbf.minRealResultsBps(), 2_000);
        assertEq(kbf.maxCreditedAuditsPerModelPerEpoch(), 1);
        assertEq(kbf.creditsPerAudit(), 1);
        assertEq(kbf.confirmedDiffBonusCredits(), 2);

        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setRequiredReports(NONE, 1);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setRequiredReports(DIFF, 0);
        kbf.setRequiredReports(DIFF, 3);
        assertEq(kbf.requiredReports(DIFF), 3);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setDiffReplacementReports(0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setValidityEpochs(0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setValidityEpochs(5);
        kbf.setValidityEpochs(4);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setCreditParams(0, 2, 1, 2_000);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setCreditParams(1, 2, 0, 2_000);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setCreditParams(1, 2, 1, 10_001);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        kbf.setRequiredReports(SAME, 2);
        vm.expectRevert();
        kbf.setCreditParams(1, 2, 1, 2_000);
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
        vm.expectRevert(AntseedKbfAuditsV2.InvalidAddress.selector);
        new AntseedKbfAuditsV2(
            address(registry), address(policy), address(0x1234), address(kbfPools), address(identity), address(this)
        );
    }

    // ── end to end ───────────────────────────────────────────────────

    function test_endToEnd_claimAfterHoldback() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        rewards.setMaxAuditorShareBps(address(kbf), 10_000);
        _enterEpoch(EPOCH + 2, 0);
        vm.prank(auditorA);
        // 3 of 5 credits of a 4,000 budget.
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 2_400e18);
        vm.prank(auditorB);
        assertEq(rewards.claimAuditorReward(address(kbf), EPOCH), 1_600e18);
    }

    // ── review regressions ───────────────────────────────────────────

    /// @dev Rotating the payout recipient mid-epoch once let one key confirm a DIFF alone.
    function test_payoutRotation_cannotConfirmDiffAlone() public {
        _report(auditorA, DIFF);
        vm.prank(auditorA);
        registry.setPayoutRecipient(auditorA, address(0xF00D));
        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), 0, "still one reporter");
        assertEq(kbf.reportCount(_key(), DIFF), 1);
        assertEq(kbf.reporterOf(EPOCH, auditorA), auditorA);
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, address(0xF00D)), 0);
    }

    /// @dev Rotating between credits once opened a fresh capped bucket each time.
    function test_payoutRotation_cannotBypassCreditCap() public {
        kbf.setRequireAllowlistedModelForCredits(false);
        rewards.setMaxCreditsPerAuditorPerEpoch(address(kbf), 1);
        for (uint256 i; i < 5; ++i) {
            address current = registry.payoutOf(auditorA);
            vm.prank(current);
            registry.setPayoutRecipient(auditorA, address(uint160(0xF000 + i)));
            _submit(auditorA, keccak256(abi.encode("example-model", i)), _one(agentId, SERVICE_A, SAME));
        }
        assertEq(rewards.recipientCredits(address(kbf), EPOCH, auditorA), 1, "one recipient, one cap");
        assertEq(rewards.epochTotalCredits(address(kbf), EPOCH), 1);
    }

    function test_evidenceUriRejectsUnsafeCharacters() public {
        string[5] memory rejected =
            ["ipfs://a b", "ipfs://a\"b", "ipfs://<x>", "ipfs://a\\b", "ipfs://a`b"];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(AntseedKbfAuditsV2.InvalidEvidenceUri.selector);
            kbf.submitModelAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME));
        }
        vm.stopPrank();
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedKbfAuditsV2.GateMismatch.selector);
        new AntseedKbfAuditsV2(
            address(otherRegistry), address(policy), address(rewards), address(kbfPools), address(identity), address(this)
        );
    }

    // ── F9: creditable models ────────────────────────────────────────

    function test_f9_unlistedModelEarnsNoRoutineOrDiffBonus() public {
        bytes32 fake = keccak256("example-unlisted-model");
        assertFalse(kbf.isCreditableModel(fake));
        _submit(auditorA, fake, _one(agentId, SERVICE_A, DIFF));
        _submit(auditorB, fake, _one(agentId, SERVICE_A, DIFF));
        assertEq(uint8(_verdict()), uint8(DIFF), "the verdict still lands");
        assertTrue(kbf.diffConfirmed(kbf.confirmationKey(EPOCH, agentId, SERVICE_A, fake)));
        assertEq(_credits(auditorA), 0, "no routine credit");
        assertEq(_credits(auditorB), 0, "no DIFF bonus");
        assertEq(kbf.creditedAudits(EPOCH, fake), 0);
    }

    function test_f9_allowlistAndOverrides() public {
        bytes32 other = keccak256("example-other-model");
        kbf.setModelCreditsPerAudit(other, 3);
        assertTrue(kbf.isCreditableModel(other), "a model with its own rate is creditable");
        bytes32[] memory models = new bytes32[](1);
        models[0] = MODEL_A;
        kbf.setCreditableModels(models, false);
        assertFalse(kbf.isCreditableModel(MODEL_A));
        kbf.setRequireAllowlistedModelForCredits(false);
        assertTrue(kbf.isCreditableModel(MODEL_A));
        models[0] = bytes32(0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setCreditableModels(models, true);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        kbf.setRequireAllowlistedModelForCredits(true);
    }

    // ── module effects ───────────────────────────────────────────────

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return kbf.liveEffect(agentId);
    }

    function test_effect_neutralWithoutVerdicts() public view {
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.bonusBps, 0);
        assertEq(e.flags, 0);
        assertFalse(kbf.disqualifiesStandingAt(agentId, EPOCH));
    }

    function test_effect_sameBonusScalesAndCaps() public {
        _report(auditorA, SAME);
        assertEq(_effect().bonusBps, 200);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        assertEq(_effect().bonusBps, 400);
        kbf.setEffectParams(1_000, 1_500, 400, 0);
        assertEq(_effect().bonusBps, 1_500, "capped at maxBonusBps");
        assertEq(_effect().flags, 0);
    }

    function test_effect_diffPenaltyIsQuadraticAndFaults() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.captiveBuyerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS, "diversified buyers are spared by default");
        assertEq(e.bonusBps, 0);
        assertEq(e.flags & 1, 1, "fault");

        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        assertEq(_effect().sellerCapBps, BPS - 1_600, "2^2 * 400");
        kbf.setEffectParams(200, 5_000, 4_000, 5_000);
        e = _effect();
        assertEq(e.sellerCapBps, 0, "saturates at zero");
        assertEq(e.buyerCapBps, BPS / 2, "half the penalty for diversified buyers");
    }

    function test_effect_expiresWithVerdicts() public {
        _report(auditorA, SAME);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(_effect().bonusBps, 0, "validityEpochs passed");
    }

    function test_effect_paramsValidation() public {
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setEffectParams(1_001, 5_000, 400, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setEffectParams(200, 5_001, 400, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setEffectParams(200, 5_000, 10_001, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.setEffectParams(200, 5_000, 400, 10_001);
        assertEq(kbf.bonusBpsPerSame(), 200);
        assertEq(kbf.maxBonusBps(), 5_000);
        assertEq(kbf.penaltyBpsPerDiffSq(), 400);
        assertEq(kbf.diversifiedBuyerPenaltyShareBps(), 0);
    }

    // ── F6: epoch claim cut ──────────────────────────────────────────

    function test_f6_diffCutsTheEpochClaimOncePerService() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        _report(auditorC, DIFF);
        AntseedKbfAuditsV2.EpochDiff memory d = kbf.epochDiff(EPOCH, agentId);
        assertEq(d.count, 1, "deduped per service");
        assertEq(d.sellerCapBps, BPS - 400);
        assertEq(kbf.epochEffect(agentId, EPOCH).sellerCapBps, BPS - 400);
        assertEq(kbf.epochEffect(agentId, EPOCH - 1).sellerCapBps, BPS, "other epochs untouched");
        uint256[] memory penalized = policy.penalizedAgents(EPOCH);
        assertEq(penalized.length, 1);
        assertEq(penalized[0], agentId);
        assertEq(policy.agentClaimBps(agentId, EPOCH), BPS - 400);
    }

    function test_f6_claimCutFrozenAfterParamChange() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        kbf.setEffectParams(200, 5_000, 10_000, 0);
        assertEq(kbf.epochEffect(agentId, EPOCH).sellerCapBps, BPS - 400, "fixed when recorded");
        assertEq(_effect().sellerCapBps, 0, "the live effect follows the new parameters");
    }

    function test_f6_clearEpochDiffOnlyBeforeClaimable() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        kbf.clearEpochDiff(EPOCH, agentId, SERVICE_A);
        assertEq(kbf.epochDiff(EPOCH, agentId).count, 0);
        assertEq(kbf.epochEffect(agentId, EPOCH).sellerCapBps, BPS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidValue.selector);
        kbf.clearEpochDiff(EPOCH, agentId, SERVICE_A);

        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _enterEpoch(EPOCH + 2, 0);
        assertTrue(policy.claimableAt(EPOCH));
        vm.expectRevert(AntseedKbfAuditsV2.EpochFinal.selector);
        kbf.clearEpochDiff(EPOCH, agentId, SERVICE_B);
        assertEq(kbf.epochEffect(agentId, EPOCH).sellerCapBps, BPS - 400);
    }

    function test_neverDisqualifiesStanding() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertFalse(kbf.disqualifiesStandingAt(agentId, EPOCH + 1));
    }
}
