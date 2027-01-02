// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../../interfaces/IAntseedAuditorRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { AntseedKbfAuditsV2, ModelCheckCodes } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { OwnAudit } from "./OwnAudit.sol";

contract MockCustomRoleAuditorRegistry {
    address public immutable emissionsGate;
    uint32 public immutable ROLE_KBF;
    uint256 public revocationNonce;
    mapping(address => uint32) public roles;

    constructor(address gate_, uint32 roleKbf_) {
        emissionsGate = gate_;
        ROLE_KBF = roleKbf_;
    }

    function setRoles(address auditor, uint32 mask) external {
        roles[auditor] = mask;
    }

    function payoutOfAt(address auditor, uint256) external pure returns (address) {
        return auditor;
    }

    function canActAt(address auditor, uint256, uint32 requiredRole_) external view returns (bool) {
        return requiredRole_ != 0 && (roles[auditor] & requiredRole_) == requiredRole_;
    }
}

contract MockNonCreditedModule is AntseedVerificationModuleBase {
    constructor(
        address auditorRegistry_,
        address identityRegistry_,
        address rewards_,
        address sellerPools_,
        address initialOwner
    ) AntseedVerificationModuleBase(auditorRegistry_, identityRegistry_, rewards_, sellerPools_, initialOwner) { }

    function _requiredRole(IAntseedAuditorRegistry registry_) internal view override returns (uint32) {
        return registry_.ROLE_TEE_ATTESTATION();
    }

    function liveEffect(uint256) external pure override returns (Effect memory) {
        return VerificationEffects.neutral();
    }

    function tryCredit(uint256 epoch, bytes32 modelHash, address reporter) external {
        _creditAudit(epoch, modelHash, reporter);
    }

    function checkAgent(uint256 agentId, uint256 epoch)
        external
        view
        returns (bool skip, bool staked, address reporter)
    {
        reporter = _requireAuditor(msg.sender, epoch);
        (skip, staked) = _checkBatchAgent(msg.sender, agentId, epoch, reporter);
    }
}

contract AntseedKbfAuditsV2Test is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant KBF_SLOT = 0;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    string private constant EVIDENCE_URI = "ipfs://bafyexampleevidence";

    AntseedKbfAuditsV2.ModelVerdict private constant NONE = AntseedKbfAuditsV2.ModelVerdict.NONE;
    AntseedKbfAuditsV2.ModelVerdict private constant SAME = AntseedKbfAuditsV2.ModelVerdict.SAME;
    AntseedKbfAuditsV2.ModelVerdict private constant DIFF = AntseedKbfAuditsV2.ModelVerdict.DIFF;
    AntseedKbfAuditsV2.ModelVerdict private constant UNDETERMINED = AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED;

    MockERC8004Registry private identity;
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
        _enterEpoch(EPOCH - 1, 1_000);

        kbf = new AntseedKbfAuditsV2(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        _registerModule(KBF_SLOT, address(kbf));
        rewards.setAudit(address(kbf), true);
        _startRewards();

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
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        pools.setPower(agentId, EPOCH, 1e18);
        pools.setPower(agentId2, EPOCH, 1e18);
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
        kbf.submitModelAudits(OwnAudit.model(epoch, model, EVIDENCE, EVIDENCE_URI, list));
    }

    function _report(address auditor, AntseedKbfAuditsV2.ModelVerdict verdict) private {
        _submit(auditor, MODEL_A, _one(agentId, SERVICE_A, verdict));
    }

    function _verdict() private view returns (AntseedKbfAuditsV2.ModelVerdict) {
        return kbf.liveModelVerdict(agentId, SERVICE_A);
    }

    function _credits(address auditor) private view returns (uint256) {
        return rewards.recipientCredits(EPOCH, registry.payoutOfAt(auditor, EPOCH));
    }

    function _key() private view returns (bytes32) {
        return kbf.reportKey(EPOCH, agentId, SERVICE_A, MODEL_A, kbf.reportRound(agentId, SERVICE_A));
    }

    /// @dev Distinct reporters of `verdict` under `key`: `_reportCounts` (slot 12).
    function _reportCount(bytes32 key, AntseedKbfAuditsV2.ModelVerdict verdict) private view returns (uint256) {
        bytes32 counts = keccak256(abi.encode(key, uint256(12)));
        return uint256(vm.load(address(kbf), keccak256(abi.encode(verdict, counts))));
    }

    /// @dev Distinct reporters flagging `checkBit` under `key`: `_checkCounts` (slot 15) packs one uint128 per check.
    function _checkReports(bytes32 key, uint8 checkBit) private view returns (uint256) {
        uint256 counts = uint256(vm.load(address(kbf), keccak256(abi.encode(key, uint256(15)))));
        return uint128(counts >> (128 * uint256(checkBit)));
    }

    /// @dev Whether the agent has a live SAME and no live DIFF.
    function _isModelVerified() private view returns (bool) {
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        return same > 0 && diff == 0;
    }

    // ── admission ────────────────────────────────────────────────────

    function test_admission_needsKbfRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));

        address integrityOnly = address(0x0904);
        _addAuditor(integrityOnly, registry.ROLE_INTEGRITY());
        vm.prank(integrityOnly);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));

        registry.setAuditorRoles(auditorA, 0);
        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));
    }

    /// @dev Matches old KBF: only the current epoch is accepted.
    function test_admission_currentEpochOnly() public {
        pools.setPower(agentId, EPOCH - 1, 1e18);
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH - 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME))
        );
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME))
        );
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));
        vm.stopPrank();
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    function test_selfAudit_ownerAndPayoutRecipient() public {
        // Self-owned agents are skipped without reverting the batch, earn no credits, and record no verdict.
        _addAuditor(sellerOwner, roleKbf);
        vm.prank(sellerOwner);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));
        assertEq(uint8(_verdict()), uint8(NONE));
        assertEq(_credits(sellerOwner), 0);

        // Batch with an unsolicited transferred self-owned agent skips only that agent and audits the honest one.
        vm.prank(address(0x0A22));
        uint256 honestAgent = identity.register();
        pools.setPower(honestAgent, EPOCH, 1e18);
        _payoutNow(auditorA, sellerOwner);
        AntseedKbfAuditsV2.ServiceResult[] memory batch = new AntseedKbfAuditsV2.ServiceResult[](2);
        batch[0] = _row(agentId, SERVICE_A, SAME);
        batch[1] = _row(honestAgent, SERVICE_A, SAME);
        vm.prank(auditorA);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, batch));
        assertEq(uint8(_verdict()), uint8(NONE), "payout-owned agent skipped");
        assertEq(uint8(kbf.liveModelVerdict(honestAgent, SERVICE_A)), uint8(SAME), "honest agent still audited");
        assertEq(_credits(auditorA), 1, "honest staked agent in batch still credited");
    }

    function test_selfAudit_anotherKeyWithTheSamePayout() public {
        address cold = address(0xC01D);
        address[2] memory keys = [address(0xE1), address(0xE2)];
        uint256[2] memory own;
        for (uint256 i; i < 2; ++i) {
            // The payouts first, then the roles: both apply in this epoch.
            registry.setAuditorPayout(keys[i], cold);
            _addAuditor(keys[i], roleKbf);
            vm.prank(keys[i]);
            own[i] = identity.register();
            pools.setPower(own[i], EPOCH, 1e18);
        }
        for (uint256 i; i < 2; ++i) {
            uint256 ofOther = own[1 - i];
            _submit(keys[i], MODEL_A, _one(ofOther, SERVICE_A, SAME));
            _submit(keys[i], MODEL_A, _one(ofOther, SERVICE_B, DIFF));
            assertEq(uint8(kbf.liveModelVerdict(ofOther, SERVICE_A)), uint8(NONE), "no verdict");
            bytes32 key = kbf.reportKey(EPOCH, ofOther, SERVICE_B, MODEL_A, kbf.reportRound(ofOther, SERVICE_B));
            assertEq(_reportCount(key, DIFF), 0, "no vote");
        }
        assertEq(rewards.recipientCredits(EPOCH, cold), 0, "no credit");

        // An owner that never was an auditor is audited as before, also in a batch with the operator's own agents.
        AntseedKbfAuditsV2.ServiceResult[] memory batch = new AntseedKbfAuditsV2.ServiceResult[](3);
        batch[0] = _row(agentId, SERVICE_A, SAME);
        batch[1] = _row(own[0], SERVICE_A, SAME);
        batch[2] = _row(own[1], SERVICE_A, SAME);
        _submit(keys[1], MODEL_A, batch);
        assertEq(uint8(_verdict()), uint8(SAME), "unrelated agent audited");
        assertEq(uint8(kbf.liveModelVerdict(own[0], SERVICE_A)), uint8(NONE));
        assertEq(uint8(kbf.liveModelVerdict(own[1], SERVICE_A)), uint8(NONE));
        assertEq(rewards.recipientCredits(EPOCH, cold), 1, "unrelated agent credited");

        // Losing the role does not make the operator's agent another's.
        registry.setAuditorRoles(keys[0], 0);
        _submit(keys[1], MODEL_A, _one(own[0], SERVICE_A, SAME));
        assertEq(uint8(kbf.liveModelVerdict(own[0], SERVICE_A)), uint8(NONE), "a removed key's agent");

        // Another operator audits both.
        _submit(auditorA, MODEL_A, _one(own[0], SERVICE_A, SAME));
        assertEq(uint8(kbf.liveModelVerdict(own[0], SERVICE_A)), uint8(SAME));
    }

    function test_selfAudit_payoutChangeCountsFromTheNextEpoch() public {
        vm.prank(auditorA);
        uint256 ofA = identity.register();
        registry.setAuditorPayout(auditorA, address(0xC01D));
        registry.setAuditorPayout(auditorB, address(0xC01D));

        _submit(auditorB, MODEL_A, _one(ofA, SERVICE_A, SAME));
        assertEq(uint8(kbf.liveModelVerdict(ofA, SERVICE_A)), uint8(SAME), "two operators in this epoch");

        _enterEpoch(EPOCH + 1, 1_000);
        _submit(auditorB, MODEL_A, _one(ofA, SERVICE_B, SAME));
        assertEq(uint8(kbf.liveModelVerdict(ofA, SERVICE_B)), uint8(NONE), "one operator from the next epoch");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_validation() public {
        vm.startPrank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, bytes32(0), EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, bytes32(0), EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](0))
        );
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, new AntseedKbfAuditsV2.ServiceResult[](257))
        );
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, bytes32(0), SAME)));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, NONE)));
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(0, SERVICE_A, SAME)));

        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = _row(agentId, SERVICE_B, SAME);
        list[1] = _row(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[1] = _row(agentId, SERVICE_B, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[0] = _row(agentId2, SERVICE_A, SAME);
        list[1] = _row(agentId, SERVICE_A, SAME);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        vm.stopPrank();
    }

    function test_evidenceUriValidated() public {
        string[4] memory rejected = [
            "https://example.com/<e>", "ipfs://", "ipfsx//example", string(abi.encodePacked("ipfs://", new bytes(250)))
        ];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME)));
        }
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "", _one(agentId, SERVICE_A, SAME)));
        vm.stopPrank();
    }

    function test_diffRequiresIpfsCidEvidenceUri() public {
        string[6] memory rejected = [
            "", "https://example.com/e", "ipfs://", "ipfs:///", "ipfs://bad-cid", "ipfs://bafyvalid/sub"
        ];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, DIFF)));
        }
        // Non-DIFF batches keep accepting empty or HTTPS evidence URIs.
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "", _one(agentId, SERVICE_A, SAME)));
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "", _one(agentId, SERVICE_B, UNDETERMINED)));
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "https://example.com/e", _one(agentId, SERVICE_A, SAME))
        );
        // DIFF batches require an `ipfs://<cid>` URI (with optional trailing slash).
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "ipfs://bafyvalidcid123", _one(agentId, SERVICE_A, DIFF))
        );
        kbf.submitModelAudits(
            OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "ipfs://bafyvalidcid123/", _one(agentId, SERVICE_B, DIFF))
        );
        vm.stopPrank();
        assertEq(uint8(kbf.reportOf(_key(), auditorA)), uint8(DIFF));
    }

    /// @dev The IPFS rule applies to a DIFF anywhere in the batch, and the revert drops the rows before it.
    function test_diffAfterASameStillRequiresIpfsEvidence() public {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = _row(agentId, SERVICE_A, SAME);
        list[1] = _row(agentId, SERVICE_B, DIFF);
        vm.prank(auditorA);
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, "https://example.com/evidence.json", list));
        assertEq(uint8(_verdict()), uint8(NONE), "the SAME before it is not recorded");
        assertEq(_credits(auditorA), 0);
    }

    function test_evidenceUriRejectsUnsafeCharacters() public {
        string[5] memory rejected = ["ipfs://a b", "ipfs://a\"b", "ipfs://<x>", "ipfs://a\\b", "ipfs://a`b"];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(agentId, SERVICE_A, SAME)));
        }
        vm.stopPrank();
    }

    function test_unknownAgentSkipped() public {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](2);
        list[0] = _row(agentId, SERVICE_A, SAME);
        list[1] = _row(999, SERVICE_A, DIFF);
        uint256 epoch = verificationRegistry.currentEpoch();
        vm.prank(auditorA);
        kbf.submitModelAudits(OwnAudit.model(epoch, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(uint8(kbf.liveModelVerdict(999, SERVICE_A)), 0);
        bytes32 key = kbf.reportKey(EPOCH, 999, SERVICE_A, MODEL_A, kbf.reportRound(999, SERVICE_A));
        assertEq(uint8(kbf.reportOf(key, auditorA)), uint8(NONE), "no vote on the unknown agent");
    }

    // ── verdicts ─────────────────────────────────────────────────────

    function test_same_oneReportRecords() public {
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        AntseedKbfAuditsV2.ModelServiceStatus memory status = kbf.serviceStatus(agentId, SERVICE_A);
        assertEq(status.modelHash, MODEL_A);
        assertEq(status.validUntilEpoch, EPOCH + 2, "validityEpochs");
        assertTrue(_isModelVerified());
    }

    function test_diff_needsTwoAuditorsAndRoutesCreditsToPayout() public {
        address coldA = address(0xC01A);
        address coldB = address(0xC01B);
        _payoutNow(auditorA, coldA);
        _payoutNow(auditorB, coldB);

        _report(auditorA, DIFF);
        assertEq(uint8(_verdict()), 0, "one DIFF is not enough");
        assertEq(uint8(kbf.reportOf(_key(), coldA)), uint8(DIFF), "keyed by payout, not auditor key");
        assertEq(uint8(kbf.reportOf(_key(), auditorA)), 0);
        assertEq(rewards.recipientCredits(EPOCH, coldA), 1, "routine credit only");

        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(rewards.recipientCredits(EPOCH, coldA), 1, "no DIFF confirmation bonus");
        assertEq(rewards.recipientCredits(EPOCH, coldB), 1, "each auditor earns its own routine credit");
        assertEq(rewards.recipientCredits(EPOCH, auditorA), 0);
        assertEq(rewards.recipientCredits(EPOCH, auditorB), 0);
    }

    function test_diff_sameAuditorRepeatDoesNotConfirmAlone() public {
        _report(auditorA, DIFF);
        _report(auditorA, DIFF);
        assertEq(_reportCount(_key(), DIFF), 1);
        assertEq(uint8(_verdict()), 0);
    }

    /// @dev One DIFF on each side of the epoch change, with the same check, model and service, never adds up to a quorum.
    function test_diff_votesOnEachSideOfTheEpochChangeDoNotAddUp() public {
        _report(auditorA, DIFF);
        _enterEpoch(EPOCH + 1, 0);
        pools.setPower(agentId, EPOCH + 1, 1e18);

        _report(auditorB, DIFF);
        bytes32 key = kbf.reportKey(EPOCH + 1, agentId, SERVICE_A, MODEL_A, kbf.reportRound(agentId, SERVICE_A));
        assertEq(_checkReports(key, ModelCheckCodes.CHECK_QUESTIONS), 1, "the vote before the change is gone");
        assertEq(uint8(_verdict()), uint8(NONE), "no quorum in either epoch");
        _assertNeutral();

        // The same auditor's vote again is still one; another payout in the new epoch completes it.
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(NONE));
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_effect().sellerCapBps, 9_600, "and only now it costs points");
    }

    /// @dev Two auditor keys with one payout are one reporter: together they never confirm a DIFF.
    function test_sharedPayout_isOneVote() public {
        address operator = address(0x09E7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(_reportCount(_key(), DIFF), 1, "one reporter");
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 1);
        assertEq(uint8(_verdict()), uint8(NONE));

        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF), "another payout confirms it");

        // Nor do they clear it where clearing takes two reporters: two SAMEs from one payout are one report.
        kbf.setDiffReplacementReports(2);
        _report(auditorA, SAME);
        _report(auditorB, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
    }

    /// @dev A later report of a shared payout replaces the earlier one, whichever key sent it.
    function test_sharedPayout_laterReportReplacesTheEarlier() public {
        address operator = address(0x09E7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, RANDOMNESS);
        assertEq(kbf.reportChecksOf(_key(), operator), RANDOMNESS);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 0);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 1);
    }

    /// @dev Two keys the owner maps to one cold wallet on a fresh auditor registry are one reporter from the moment the
    ///      auditor registry is swapped in, in the middle of an epoch.
    function test_sharedPayout_onAFreshAuditorRegistryCountsOnceMidEpoch() public {
        address cold = address(0xC01D);
        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        next.setAuditorPayout(auditorA, cold);
        next.setAuditorPayout(auditorB, cold);
        next.setAuditorRoles(auditorA, roleKbf);
        next.setAuditorRoles(auditorB, roleKbf);
        next.setAuditorRoles(auditorC, roleKbf);
        kbf.setAuditorRegistry(address(next));

        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(_reportCount(_key(), DIFF), 1, "one reporter in the current epoch");
        assertEq(uint8(kbf.reportOf(_key(), cold)), uint8(DIFF));
        assertEq(uint8(_verdict()), uint8(NONE));
        assertEq(rewards.recipientCredits(EPOCH, cold), 1, "and one credit");
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
    }

    /// @dev Only the owner routes payouts, so a rogue auditor cannot alias an honest payout: it neither
    ///      replaces its votes nor uses its credits.
    function test_rogueAuditorCannotVoteAsAnHonestPayout() public {
        vm.prank(auditorB);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, auditorB));
        registry.setAuditorPayout(auditorB, auditorA);
        _enterEpoch(EPOCH + 1, 0);
        gate.setBudget(address(rewards), EPOCH + 1, 10_000e18);
        pools.setPower(agentId, EPOCH + 1, 1e18);

        _report(auditorA, DIFF);
        _report(auditorB, SAME);
        bytes32 key = kbf.reportKey(EPOCH + 1, agentId, SERVICE_A, MODEL_A, kbf.reportRound(agentId, SERVICE_A));
        assertEq(uint8(kbf.reportOf(key, auditorA)), uint8(DIFF), "the honest vote stands");
        assertEq(uint8(kbf.reportOf(key, auditorB)), uint8(SAME));
        assertEq(rewards.recipientCredits(EPOCH + 1, auditorA), 1);
        assertEq(rewards.recipientCredits(EPOCH + 1, auditorB), 1);
    }

    /// @dev Revoking one of two keys behind one payout drops its waiting vote with the round; the other key
    ///      still votes as that payout and shares its per-model credit cap.
    function test_sharedPayout_revokingOneKeyKeepsTheOther() public {
        address operator = address(0x09E7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _report(auditorA, DIFF);
        bytes32 oldKey = _key();
        assertEq(rewards.recipientCredits(EPOCH, operator), 1);

        uint256 nonce = registry.revocationNonce();
        registry.setAuditorRoles(auditorA, 0);
        assertEq(registry.revocationNonce(), nonce + 1);
        assertTrue(_key() != oldKey, "a new round");
        assertEq(_reportCount(_key(), DIFF), 0, "the revoked key's vote no longer waits");
        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, DIFF)));

        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(NONE), "one fresh vote");
        _report(auditorB, DIFF);
        assertEq(uint8(kbf.reportOf(oldKey, operator)), uint8(DIFF));
        assertEq(uint8(_verdict()), uint8(DIFF), "the surviving key is the second reporter");
        assertEq(kbf.creditedAudits(EPOCH, operator, MODEL_A), 1);
        assertEq(rewards.recipientCredits(EPOCH, operator), 1, "the cap is shared with the revoked key");
        _submit(auditorB, MODEL_B, _one(agentId, SERVICE_B, SAME));
        assertEq(rewards.recipientCredits(EPOCH, operator), 2, "another model");
    }

    /// @dev An auditor registry that names no payout never makes all its auditors one reporter at address 0.
    function test_zeroPayoutFallsBackToTheAuditor() public {
        _payoutNow(auditorA, address(0));
        _payoutNow(auditorB, address(0));
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF), "two reporters");
        assertEq(rewards.recipientCredits(EPOCH, auditorA), 1);
        assertEq(rewards.recipientCredits(EPOCH, auditorB), 1);
    }

    /// @dev `diffReplacementReports` defaults to 1, as in V1: one SAME replaces a live DIFF. The owner can
    ///      raise it, and UNDETERMINED never clears a live DIFF at either setting.
    function test_diffReplacementReports_defaultsToOneAndConfigurable() public {
        assertEq(kbf.diffReplacementReports(), 1);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorC, UNDETERMINED);
        _report(auditorD, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(DIFF), "UNDETERMINED never clears a live DIFF");

        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "one SAME replaces a live DIFF by default");

        kbf.setDiffReplacementReports(2);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
        _report(auditorC, UNDETERMINED);
        _report(auditorD, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(DIFF), "UNDETERMINED never clears a live DIFF");
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(DIFF), "one SAME is not enough once the owner raises it");
        _report(auditorD, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "two SAME reports replace a live DIFF");
    }

    function test_round_suspensionDropsWaitingReports() public {
        _report(auditorA, DIFF);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        registry.setAuditorRoles(auditorD, 0);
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
        vm.expectEmit(true, true, false, true, address(kbf));
        emit AntseedKbfAuditsV2.ModelServiceCleared(agentId, SERVICE_A, EPOCH, 3);
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(kbf.reportRound(agentId, SERVICE_A), 3);
        assertEq(uint8(_verdict()), 0);
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), 0, "a fresh round needs two auditors again");
        _report(auditorD, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
    }

    /// @dev UNDETERMINED needs one reporter by default, is never counted, and one SAME replaces it.
    function test_undetermined() public {
        _report(auditorA, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED), "one report records UNDETERMINED by default");
        assertEq(_credits(auditorA), 1, "the audit still earns its routine credit");
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same + diff, 0);
        assertFalse(_isModelVerified(), "no live SAME");
        _assertNeutral();

        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "one SAME replaces it");
        assertTrue(_isModelVerified());
    }

    /// @dev An inconclusive service never costs the agent its other services' bonus or verification.
    function test_undetermined_leavesOtherServicesAlone() public {
        _report(auditorA, SAME);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, UNDETERMINED));
        assertEq(uint8(kbf.liveModelVerdict(agentId, SERVICE_B)), uint8(UNDETERMINED));
        assertTrue(_isModelVerified());
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 200, "SERVICE_A's bonus stands");
        assertEq(e.buyerBonusBps, 200);
        assertEq(e.flags, 0, "no fault");
    }

    /// @dev By default one UNDETERMINED replaces a live SAME; when the owner raises its quorum to 2,
    ///      one auditor cannot replace a live SAME nor reuse an old report from a prior round.
    function test_undetermined_replacesSameAtConfiguredQuorum() public {
        _report(auditorA, SAME);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED), "one UNDETERMINED replaces SAME by default");

        kbf.setRequiredReports(UNDETERMINED, 2);
        _report(auditorA, SAME);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(SAME), "one is not enough once raised to 2");
        _report(auditorC, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED), "two do");
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(SAME), "the earlier UNDETERMINED reports are in an old round");
    }

    /// @dev An UNDETERMINED decides nothing: a DIFF waiting for its second reporter keeps waiting.
    function test_undetermined_keepsWaitingDiff() public {
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        _report(auditorA, DIFF);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
        assertEq(kbf.reportRound(agentId, SERVICE_A), round, "the DIFF still counts one of two");
        _report(auditorC, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF), "the second DIFF confirms the first");
    }

    /// @dev Nor when it renews an UNDETERMINED of the epoch before, or replaces one on another model.
    function test_undetermined_keepsWaitingDiffAfterEarlierUndetermined() public {
        _report(auditorC, UNDETERMINED);
        _enterEpoch(EPOCH + 1, 0);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_A, UNDETERMINED));
        _submit(auditorA, MODEL_B, _one(agentId, SERVICE_A, DIFF));
        _submit(auditorB, MODEL_B, _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(kbf.reportRound(agentId, SERVICE_A), round);
        _submit(auditorC, MODEL_B, _one(agentId, SERVICE_A, DIFF));
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(kbf.reportRound(agentId, SERVICE_A), round + 1, "a recorded DIFF starts over");
    }

    /// @dev Only the SAME that replaces the UNDETERMINED ends the DIFF's wait.
    function test_sameAfterUndetermined_cancelsWaitingDiff() public {
        _report(auditorA, DIFF);
        _report(auditorB, UNDETERMINED);
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        _report(auditorD, DIFF);
        assertEq(uint8(_verdict()), uint8(SAME), "one of two in the new round");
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

    /// @dev The credit cap counts payouts: a second key of the same payout earns nothing more.
    function test_credits_sharedPayoutIsOneCredit() public {
        address operator = address(0x09E7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _report(auditorA, SAME);
        _submit(auditorB, MODEL_A, _one(agentId2, SERVICE_B, SAME));
        assertEq(rewards.recipientCredits(EPOCH, operator), 1, "one credit per model and payout");
        assertEq(kbf.creditedAudits(EPOCH, operator, MODEL_A), 1);
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL_A), 0, "counted on the payout, not the key");
        _submit(auditorB, MODEL_B, _one(agentId2, SERVICE_B, SAME));
        assertEq(rewards.recipientCredits(EPOCH, operator), 2, "another model");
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
        pools.setReverts(true);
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
        rewards.setAudit(address(kbf), false);
        _submit(auditorC, MODEL_B, _one(agentId, SERVICE_B, SAME));
        assertEq(uint8(kbf.liveModelVerdict(agentId, SERVICE_B)), uint8(SAME));
    }

    /// @dev An inactive points policy leaves points alone, never audit intake.
    function test_inactivePointsPolicyStillRecordsVerdicts() public {
        verificationRegistry.setPolicyActive(false);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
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
        // CreditsPerAudit == 0 is allowed to restrict credits to allowlisted modelCreditsPerAudit entries.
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
        new AntseedKbfAuditsV2(address(0x1234), address(rewards), address(pools), address(identity), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(registry), address(0x1234), address(pools), address(identity), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(registry), address(rewards), address(0x1234), address(identity), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(registry), address(rewards), address(pools), address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(registry), address(0), address(0), address(identity), address(this));
        MockCustomRoleAuditorRegistry zeroGate = new MockCustomRoleAuditorRegistry(address(0), 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(zeroGate), address(rewards), address(pools), address(identity), address(this));
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedKbfAuditsV2(
            address(otherRegistry), address(rewards), address(pools), address(identity), address(this)
        );
    }

    // ── auditor registry swap ────────────────────────────────────────

    function test_setAuditorRegistry_validation() public {
        address before = address(kbf.auditorRegistry());
        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        vm.prank(auditorA);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, auditorA));
        kbf.setAuditorRegistry(address(next));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        kbf.setAuditorRegistry(address(0x1234));
        AntseedAuditorRegistry otherGate =
            new AntseedAuditorRegistry(address(new MockVerificationEmissionsGate()), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        kbf.setAuditorRegistry(address(otherGate));
        assertEq(address(kbf.auditorRegistry()), before);

        vm.expectEmit(true, false, false, true, address(kbf));
        emit AntseedVerificationModuleBase.AuditorRegistrySet(address(next));
        kbf.setAuditorRegistry(address(next));
        assertEq(address(kbf.auditorRegistry()), address(next));
    }

    /// @dev Every V2 contract answers `emissionsGate()`. Stored as the auditor registry, a sibling without
    ///      `revocationNonce()` would block submissions and every later swap.
    function test_setAuditorRegistry_rejectsSiblingContracts() public {
        address[3] memory siblings = [address(verificationRegistry), address(rewards), address(kbf)];
        for (uint256 i; i < siblings.length; ++i) {
            vm.expectRevert();
            kbf.setAuditorRegistry(siblings[i]);
            assertEq(address(kbf.auditorRegistry()), address(registry));
        }
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "submissions still work");
        address next = address(new AntseedAuditorRegistry(address(gate), address(this)));
        kbf.setAuditorRegistry(next);
        assertEq(address(kbf.auditorRegistry()), next, "and so does a swap");
    }

    function test_constructorRejectsWrongAuditorRegistry() public {
        vm.expectRevert();
        new AntseedKbfAuditsV2(
            address(verificationRegistry), address(rewards), address(pools), address(identity), address(this)
        );
        vm.expectRevert();
        new AntseedKbfAuditsV2(
            address(rewards), address(rewards), address(pools), address(identity), address(this)
        );
    }

    /// @dev `setAuditorRegistry` resolves `_requiredRole` dynamically from the new registry and rejects
    ///      a registry whose role bitmask is 0.
    function test_setAuditorRegistry_tracksDynamicRoleAndRejectsZeroRole() public {
        MockCustomRoleAuditorRegistry zeroRole = new MockCustomRoleAuditorRegistry(address(gate), 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        kbf.setAuditorRegistry(address(zeroRole));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedKbfAuditsV2(address(zeroRole), address(rewards), address(pools), address(identity), address(this));

        uint32 shiftedBit = uint32(1 << 7);
        MockCustomRoleAuditorRegistry shifted = new MockCustomRoleAuditorRegistry(address(gate), shiftedBit);
        shifted.setRoles(auditorA, roleKbf); // old bit only
        shifted.setRoles(auditorB, shiftedBit); // new bit
        kbf.setAuditorRegistry(address(shifted));
        assertEq(kbf.requiredRole(), shiftedBit, "requiredRole reflects the new registry");

        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, SAME)));

        _report(auditorB, SAME);
        assertEq(uint8(_verdict()), uint8(SAME), "auditor holding the new registry's role bit can submit");
    }

    /// @dev A module subclass constructed with `rewards == address(0)` disables credits cleanly and
    ///      refuses non-zero `sellerPools`.
    function test_base_nonCreditedModule() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new MockNonCreditedModule(address(registry), address(identity), address(0), address(pools), address(this));

        MockNonCreditedModule mod =
            new MockNonCreditedModule(address(registry), address(identity), address(0), address(0), address(this));
        assertEq(mod.emissionsGate(), address(gate));
        assertEq(address(mod.rewards()), address(0));
        assertEq(address(mod.sellerPools()), address(0));
        assertEq(mod.requiredRole(), registry.ROLE_TEE_ATTESTATION());
        assertEq(mod.creditsPerAudit(), 0);
        assertEq(mod.maxCreditsPerModelPerEpoch(), 0);
        assertEq(mod.creditsFor(MODEL_A), 0);

        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        mod.setCreditsPerAudit(1);
        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        mod.setModelCreditsPerAudit(MODEL_A, 1);
        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        mod.setMaxCreditsPerModelPerEpoch(1);

        // `_creditAudit` is a clean no-op when rewards are disabled.
        vm.recordLogs();
        mod.tryCredit(EPOCH, MODEL_A, auditorA);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(mod.creditedAudits(EPOCH, auditorA, MODEL_A), 0);

        // Role check and `_checkBatchAgent` work with `sellerPools == address(0)`.
        vm.prank(auditorA); // holds ROLE_KBF only
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        mod.checkAgent(agentId, EPOCH);

        address teeAuditor = address(0x7EE1);
        _addAuditor(teeAuditor, registry.ROLE_TEE_ATTESTATION());
        vm.prank(teeAuditor);
        (bool skip, bool staked, address reporter) = mod.checkAgent(agentId, EPOCH);
        assertFalse(skip);
        assertFalse(staked);
        assertEq(reporter, teeAuditor);
    }

    /// @dev The report round only ever grows, through swaps to a fresh auditor registry, back to the first one,
    ///      and to the same one again, so no report made before a swap counts after it.
    function test_setAuditorRegistry_roundOnlyGrowsAndDropsOldReports() public {
        registry.setAuditorRoles(auditorD, 0);
        registry.setAuditorRoles(auditorC, 0);
        assertEq(registry.revocationNonce(), 2);
        _report(auditorA, DIFF);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);

        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        next.setAuditorRoles(auditorB, roleKbf);
        assertEq(next.revocationNonce(), 0, "a lower nonce than the old auditor registry");
        kbf.setAuditorRegistry(address(next));
        uint256 swapped = kbf.reportRound(agentId, SERVICE_A);
        assertGt(swapped, round);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(NONE), "the old auditor registry's report no longer counts");

        vm.prank(auditorA);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(agentId, SERVICE_A, DIFF)));

        kbf.setAuditorRegistry(address(registry));
        uint256 back = kbf.reportRound(agentId, SERVICE_A);
        assertGt(back, swapped);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(NONE), "neither side's earlier report counts");
        kbf.setAuditorRegistry(address(registry));
        assertGt(kbf.reportRound(agentId, SERVICE_A), back, "re-setting the same auditor registry also moves it");
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        assertEq(uint8(_verdict()), uint8(DIFF));
    }

    /// @dev Live verdicts outlive an auditor registry swap.
    function test_setAuditorRegistry_keepsLiveVerdicts() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        kbf.setAuditorRegistry(address(new AntseedAuditorRegistry(address(gate), address(this))));
        assertEq(uint8(_verdict()), uint8(DIFF));
        assertEq(_effect().sellerCapBps, BPS - 400);
    }

    // ── end to end ───────────────────────────────────────────────────

    function test_endToEnd_claimAfterHoldback() public {
        _enterEpoch(EPOCH - 1, 0);
        rewards.setMaxAuditorShareBps(10_000);
        _enterEpoch(EPOCH, 0);
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        _enterEpoch(EPOCH + 1, 0);
        // 1 of 2 credits each of a 10,000 budget, claimable the epoch after.
        vm.prank(auditorA);
        assertEq(rewards.claimAuditorReward(EPOCH), 5_000e18);
        vm.prank(auditorB);
        assertEq(rewards.claimAuditorReward(EPOCH), 5_000e18);
    }

    // ── module effects ───────────────────────────────────────────────

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return kbf.liveEffect(agentId);
    }

    function _assertNeutral() private view {
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.flags, 0);
    }

    function test_effect_neutralWithoutVerdicts() public view {
        _assertNeutral();
    }

    function test_effect_sameBonusScalesAndCaps() public {
        _report(auditorA, SAME);
        assertEq(_effect().sellerBonusBps, 200);
        _submit(auditorA, MODEL_B, _one(agentId, SERVICE_B, SAME));
        assertEq(_effect().sellerBonusBps, 400);
        kbf.setEffectParams(1_000, 1_500, 400);
        assertEq(_effect().sellerBonusBps, 1_500, "capped at maxBonusBps");
        assertEq(_effect().flags, 0);
    }

    /// @dev Two services selling the same model earn one bonus, also when different epochs verified them.
    function test_effect_oneSameBonusPerModelAcrossAliases() public {
        _report(auditorA, SAME);
        _enterEpoch(EPOCH + 1, 1_000);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        assertEq(uint8(_verdict()), uint8(SAME), "each alias keeps its own verdict");
        assertEq(uint8(kbf.liveModelVerdict(agentId, SERVICE_B)), uint8(SAME));
        (uint32 same,) = kbf.modelStatus(agentId);
        assertEq(same, 1, "one model");
        assertEq(_effect().sellerBonusBps, 200, "one bonus");

        _enterEpoch(EPOCH + 2, 1_000);
        assertEq(uint8(_verdict()), uint8(NONE), "the first alias expired");
        assertEq(_effect().sellerBonusBps, 200, "the later alias carries the bonus");
        _enterEpoch(EPOCH + 3, 1_000);
        _assertNeutral();
    }

    /// @dev Losing the alias the bonus is counted under falls back to the other alias, until that one expires.
    function test_effect_modelBonusFallsBackToTheOtherAlias() public {
        _report(auditorA, SAME);
        _enterEpoch(EPOCH + 1, 1_000);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_B;
        kbf.clearModelServiceStatuses(agentId, services);
        assertEq(_effect().sellerBonusBps, 200, "SERVICE_A still holds a SAME");
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        _assertNeutral();

        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_A, SAME));
        assertEq(_effect().sellerBonusBps, 200, "counted again after both were cleared");
        _submit(auditorB, MODEL_B, _one(agentId, SERVICE_A, SAME));
        (uint32 same,) = kbf.modelStatus(agentId);
        assertEq(same, 1, "a service that moves to another model leaves its first one");
    }

    /// @dev The contract's SAME count equals a recount of the live verdicts after any sequence of writes.
    function testFuzz_sameCountMatchesDistinctLiveModels(uint256 seed) public {
        kbf.setRequiredReports(DIFF, 1);
        bytes32[4] memory services = [SERVICE_A, SERVICE_B, bytes32(uint256(3)), bytes32(uint256(4))];
        bytes32[] memory cleared = new bytes32[](1);
        uint256 epoch = EPOCH;
        for (uint256 i; i < 24; ++i) {
            seed = uint256(keccak256(abi.encode(seed)));
            bytes32 service = services[seed % 4];
            uint256 action = (seed >> 8) % 10;
            if (action == 0) {
                cleared[0] = service;
                kbf.clearModelServiceStatuses(agentId, cleared);
            } else if (action == 1) {
                kbf.setValidityEpochs(uint8(1 + (seed >> 16) % 4));
            } else if (action == 2) {
                _enterEpoch(++epoch, 1_000);
            } else {
                AntseedKbfAuditsV2.ModelVerdict verdict = action < 8 ? SAME : action == 8 ? DIFF : UNDETERMINED;
                _submit(auditorA, (seed >> 16) % 2 == 0 ? MODEL_A : MODEL_B, _one(agentId, service, verdict));
            }

            bool liveA;
            bool liveB;
            uint32 diffs;
            for (uint256 j; j < 4; ++j) {
                AntseedKbfAuditsV2.ModelVerdict live = kbf.liveModelVerdict(agentId, services[j]);
                if (live == DIFF) ++diffs;
                if (live != SAME) continue;
                if (kbf.serviceStatus(agentId, services[j]).modelHash == MODEL_A) liveA = true;
                else liveB = true;
            }
            (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
            assertEq(same, (liveA ? 1 : 0) + (liveB ? 1 : 0), "distinct live models");
            assertEq(diff, diffs, "live DIFF services");
        }
    }

    function test_effect_diffPenaltyIsQuadraticAndFaults() public {
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS - 400, "seller and buyers are cut symmetrically");
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.flags & 1, 1, "fault");

        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        _submit(auditorB, MODEL_A, _one(agentId, SERVICE_B, DIFF));
        assertEq(_effect().sellerCapBps, BPS - 1_600, "2^2 * 400");
        assertEq(_effect().buyerCapBps, BPS - 1_600, "2^2 * 400 symmetrically");
        kbf.setEffectParams(200, 5_000, 4_000);
        e = _effect();
        assertEq(e.sellerCapBps, 0, "saturates at zero");
        assertEq(e.buyerCapBps, 0, "buyers saturate at zero symmetrically");
    }

    /// @dev Live SAMEs and DIFFs apply together: the SAME bonus, the DIFF cap and the fault flag. The
    ///      registry honours the flag only when KBF's slot may revoke bonuses.
    function test_effect_sameBonusAndDiffCapApplyTogether() public {
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same, 1);
        assertEq(diff, 1);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.buyerCapBps, BPS - 400);
        assertEq(e.sellerBonusBps, 200, "the SAME bonus stays in the effect");
        assertEq(e.buyerBonusBps, 200);
        assertEq(e.flags, 1, "fault");

        assertEq(_settledBps(), BPS - 400, "a slot that may revoke bonuses drops KBF's own too");
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canRevokeBonuses = false;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), g);
        assertEq(_settledBps(), ((BPS - 400) * (BPS + 200)) / BPS, "otherwise cap and bonus both apply");
    }

    /// @dev A zero bonus parameter leaves only the DIFF cap.
    function test_effect_diffWithZeroBonusCarriesNoBonus() public {
        kbf.setEffectParams(0, 5_000, 400);
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_B, SAME));
        _report(auditorA, DIFF);
        _report(auditorB, DIFF);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, BPS - 400);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.flags, 1);
    }

    function test_effect_expiresWithVerdicts() public {
        _report(auditorA, SAME);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(_effect().sellerBonusBps, 0, "validityEpochs passed");
    }

    /// @dev A bonus parameter of 0 is neutral, and restoring it applies to live SAMEs at once.
    function test_effect_zeroBonusRestoresAtOnce() public {
        _report(auditorA, SAME);
        assertEq(_settledBps(), 10_200);
        uint16[2][2] memory zeroed = [[uint16(0), 5_000], [uint16(200), 0]];
        for (uint256 i; i < zeroed.length; ++i) {
            kbf.setEffectParams(zeroed[i][0], zeroed[i][1], 400);
            _assertNeutral();
            assertEq(_settledBps(), BPS);
            kbf.setEffectParams(200, 5_000, 400);
            assertEq(_settledBps(), 10_200, "restored at once");
        }
    }

    function test_effect_clearedSameIsNeutral() public {
        _report(auditorA, SAME);
        bytes32[] memory services = new bytes32[](1);
        services[0] = SERVICE_A;
        kbf.clearModelServiceStatuses(agentId, services);
        _assertNeutral();
        assertEq(_settledBps(), BPS);
        assertFalse(_isModelVerified());
    }

    function _settledBps() private view returns (uint16 sellerBps) {
        uint16 buyerBps;
        (sellerBps, buyerBps,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(buyerBps, sellerBps, "symmetric");
    }

    function test_effect_paramsValidation() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(1_001, 5_000, 400);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(200, 5_001, 400);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        kbf.setEffectParams(200, 5_000, 10_001);
        assertEq(kbf.bonusBpsPerSame(), 200);
        assertEq(kbf.maxBonusBps(), 5_000);
        assertEq(kbf.penaltyBpsPerDiffSq(), 400);
    }

    // ── checks ───────────────────────────────────────────────────────

    uint16 private constant QUESTIONS = ModelCheckCodes.DIFF_QUESTIONS;
    uint16 private constant RANDOMNESS = ModelCheckCodes.DIFF_RANDOMNESS;

    function test_checks_twoFixedBits() public view {
        assertEq(kbf.CHECK_COUNT(), 2);
        assertEq(QUESTIONS | RANDOMNESS, 3);
    }

    function test_checks_aDiffNamesAtLeastOneKnownCheckAndOtherVerdictsNone() public {
        vm.startPrank(auditorA);
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, 0);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS | uint16(1 << 2));
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[0] = _rowChecks(agentId, SERVICE_A, SAME, QUESTIONS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[0] = _rowChecks(agentId, SERVICE_A, UNDETERMINED, RANDOMNESS);
        vm.expectRevert(AntseedKbfAuditsV2.InvalidResults.selector);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, QUESTIONS);
        kbf.submitModelAudits(OwnAudit.model(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
        vm.stopPrank();
        assertEq(kbf.reportChecksOf(_key(), auditorA), QUESTIONS);
    }

    function test_perCheck_twoAuditorsOnDifferentChecksRecordNoDiff() public {
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, RANDOMNESS);
        assertEq(_reportCount(_key(), DIFF), 2, "two DIFF reports");
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 1);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 1);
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

        // One SAME replaces the live DIFF and clears its checks (default diffReplacementReports == 1).
        _report(auditorA, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(kbf.serviceStatus(agentId, SERVICE_A).diffChecks, 0);
    }

    function test_perCheck_anAuditorChangingItsChecksMovesItsSupport() public {
        _reportChecks(auditorA, QUESTIONS | RANDOMNESS);
        _reportChecks(auditorA, RANDOMNESS);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_QUESTIONS), 0);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 1);
        _report(auditorA, SAME);
        assertEq(_checkReports(_key(), ModelCheckCodes.CHECK_RANDOMNESS), 0, "a SAME withdraws the DIFF's checks");
        assertEq(kbf.reportChecksOf(_key(), auditorA), 0);
        _reportChecks(auditorB, QUESTIONS);
        assertTrue(_verdict() != DIFF);
    }

    function test_diffEvents_carryTheChecks() public {
        address payout = address(0xC01B);
        _payoutNow(auditorB, payout);
        _reportChecks(auditorA, RANDOMNESS);
        uint256 round = kbf.reportRound(agentId, SERVICE_A);
        uint256 epoch = verificationRegistry.currentEpoch();
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = _rowChecks(agentId, SERVICE_A, DIFF, RANDOMNESS);
        vm.expectEmit(true, true, true, true, address(kbf));
        emit AntseedKbfAuditsV2.ServiceAudited(
            agentId, SERVICE_A, auditorB, payout, MODEL_A, DIFF, RANDOMNESS, round, 2, 2
        );
        vm.expectEmit(true, true, false, true, address(kbf));
        emit AntseedKbfAuditsV2.ModelServiceStatusChanged(
            agentId, SERVICE_A, MODEL_A, NONE, DIFF, RANDOMNESS, EPOCH, uint64(EPOCH + 2)
        );
        vm.prank(auditorB);
        kbf.submitModelAudits(OwnAudit.model(epoch, MODEL_A, EVIDENCE, EVIDENCE_URI, list));
    }

    // ── rounds and allowlist ─────────────────────────────────────────

    function test_crossEpochDiffExtensionAndNewChecksRotateRound() public {
        // Clearing a DIFF takes two SAMEs here, so a stale SAME could otherwise complete the pair.
        kbf.setDiffReplacementReports(2);
        // Confirm DIFF(QUESTIONS) in EPOCH.
        _reportChecks(auditorA, QUESTIONS);
        _reportChecks(auditorB, QUESTIONS);
        assertEq(uint8(_verdict()), uint8(DIFF));

        // Move to EPOCH + 1 (DIFF still live until EPOCH + 2).
        _enterEpoch(EPOCH + 1, 0);
        gate.setBudget(address(rewards), EPOCH + 1, 10_000e18);
        pools.setPower(agentId, EPOCH + 1, 1e18);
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

    function test_creditsPerAuditZeroLimitsCreditsToAllowlistedModels() public {
        kbf.setCreditsPerAudit(0);
        kbf.setModelCreditsPerAudit(MODEL_A, 3);
        // Fake unconfigured modelHash earns 0 credits.
        _submit(auditorA, keccak256("fake-model"), _one(agentId, SERVICE_A, UNDETERMINED));
        assertEq(_credits(auditorA), 0, "unconfigured modelHash earns no credits when creditsPerAudit == 0");
        // Explicitly allowlisted modelHash still earns configured credits.
        _submit(auditorA, MODEL_A, _one(agentId, SERVICE_A, SAME));
        assertEq(_credits(auditorA), 3);
    }

    function test_undeterminedNeverClearsLiveDiff() public {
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
        gate.setBudget(address(rewards), EPOCH + 1, 10_000e18);
        pools.setPower(agentId, EPOCH + 1, 1e18);
        _report(auditorA, UNDETERMINED);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(DIFF), "next-epoch UNDETERMINED cannot clear live DIFF");

        // Positive proof (one SAME, the default diffReplacementReports) DOES clear the DIFF.
        _report(auditorC, SAME);
        assertEq(uint8(_verdict()), uint8(SAME));
        assertEq(_effect().sellerCapBps, BPS);

        // Once the DIFF has expired (or been cleared), UNDETERMINED records normally again.
        _report(auditorA, UNDETERMINED);
        _report(auditorB, UNDETERMINED);
        assertEq(uint8(_verdict()), uint8(UNDETERMINED));
    }
}
