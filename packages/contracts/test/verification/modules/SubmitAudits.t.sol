// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { AntseedIntegrityAudits, IntegrityCodes } from "../../../verification/modules/AntseedIntegrityAudits.sol";
import { AntseedKbfAuditsV2, ModelCheckCodes } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";
import { IntegrityPenalties } from "./IntegrityPenalties.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

/// @notice A contract wallet that accepts its owner's signatures.
contract MockERC1271Wallet is IERC1271 {
    address private immutable _owner;

    constructor(address owner_) {
        _owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recoverCalldata(hash, signature) == _owner ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @notice Batches of the three modules: one auditor sends its own audits, which need no signature, and audits
///         other auditors signed. `auditorA` and `auditorB` sign, and `sender` is an auditor too.
contract SubmitAuditsTest is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    bytes32 private constant MODEL = keccak256("example-model");
    bytes32 private constant SERVICE = bytes32(uint256(1));
    bytes32 private constant IMAGE = keccak256("image");
    bytes32 private constant EVIDENCE_A = keccak256("evidence-a");
    bytes32 private constant EVIDENCE_B = keccak256("evidence-b");
    string private constant URI = "ipfs://bafyexampleevidence";

    AntseedKbfAuditsV2.ModelVerdict private constant SAME = AntseedKbfAuditsV2.ModelVerdict.SAME;
    AntseedKbfAuditsV2.ModelVerdict private constant DIFF = AntseedKbfAuditsV2.ModelVerdict.DIFF;
    AntseedIntegrityAudits.IntegrityVerdict private constant CLEAN = AntseedIntegrityAudits.IntegrityVerdict.CLEAN;
    AntseedIntegrityAudits.IntegrityVerdict private constant FAULT = AntseedIntegrityAudits.IntegrityVerdict.FAULT;
    AntseedTeeAttestationAudits.TeeLevel private constant REVOKE = AntseedTeeAttestationAudits.TeeLevel.NONE;
    AntseedTeeAttestationAudits.TeeLevel private constant FULL = AntseedTeeAttestationAudits.TeeLevel.FULL_STACK;

    MockERC8004Registry private identity;
    AntseedKbfAuditsV2 private kbf;
    AntseedIntegrityAudits private integrity;
    AntseedTeeAttestationAudits private tee;

    address private auditorA;
    address private auditorB;
    /// @dev Paid at `auditorA`.
    address private auditorA2;
    uint256 private keyA;
    uint256 private keyB;
    uint256 private keyA2;
    address private sender = address(0x5E4D);
    address private outsider = address(0xBEEF);
    address private sellerOwner = address(0x0A11);
    uint256 private agentId;
    uint32 private allRoles;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        _enterEpoch(EPOCH - 1, 1_000);
        kbf = new AntseedKbfAuditsV2(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        integrity = new AntseedIntegrityAudits(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        IntegrityPenalties.enable(integrity);
        tee = new AntseedTeeAttestationAudits(address(registry), address(identity), address(this));
        rewards.setAudit(address(kbf), true);
        rewards.setAudit(address(integrity), true);
        _startRewards();

        (auditorA, keyA) = makeAddrAndKey("auditor-a");
        (auditorB, keyB) = makeAddrAndKey("auditor-b");
        (auditorA2, keyA2) = makeAddrAndKey("auditor-a2");
        allRoles = registry.ROLE_KBF() | registry.ROLE_INTEGRITY() | registry.ROLE_TEE_ATTESTATION();
        registry.setAuditorPayout(auditorA2, auditorA);
        _addAuditor(auditorA, allRoles);
        _addAuditor(auditorB, allRoles);
        _addAuditor(auditorA2, allRoles);
        _addAuditor(sender, allRoles);
        vm.prank(sellerOwner);
        agentId = identity.register();

        _enterEpoch(EPOCH, 1_000);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        pools.setPower(agentId, EPOCH, 1e18);
    }

    // ── signing, spelled out here instead of read from the contracts ──

    function _sign(uint256 key, address module, bytes32 structHash) private view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AntseedVerification"),
                keccak256("1"),
                block.chainid,
                module
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _signModel(uint256 key, address module, AntseedKbfAuditsV2.ModelAudit memory a) private view {
        bytes memory rows;
        for (uint256 i; i < a.serviceResults.length; ++i) {
            AntseedKbfAuditsV2.ServiceResult memory r = a.serviceResults[i];
            rows = abi.encodePacked(
                rows,
                keccak256(
                    abi.encode(
                        keccak256("ServiceResult(uint256 agentId,bytes32 serviceHash,uint8 verdict,uint16 checks)"),
                        r.agentId,
                        r.serviceHash,
                        uint8(r.verdict),
                        r.checks
                    )
                )
            );
        }
        bytes32 typeHash = keccak256(
            "ModelAudit(address auditor,uint256 epoch,bytes32 modelHash,bytes32 evidenceHash,ServiceResult[] serviceResults)ServiceResult(uint256 agentId,bytes32 serviceHash,uint8 verdict,uint16 checks)"
        );
        a.signature = _sign(
            key,
            module,
            keccak256(abi.encode(typeHash, a.auditor, a.epoch, a.modelHash, a.evidenceHash, keccak256(rows)))
        );
    }

    function _signIntegrity(uint256 key, address module, AntseedIntegrityAudits.IntegrityAudit memory a) private view {
        bytes memory rows;
        for (uint256 i; i < a.serviceResults.length; ++i) {
            AntseedIntegrityAudits.ServiceIntegrityResult memory r = a.serviceResults[i];
            rows = abi.encodePacked(
                rows,
                keccak256(
                    abi.encode(
                        keccak256(
                            "ServiceIntegrityResult(uint256 agentId,bytes32 serviceHash,uint8 verdict,uint16 faultFlags)"
                        ),
                        r.agentId,
                        r.serviceHash,
                        uint8(r.verdict),
                        r.faultFlags
                    )
                )
            );
        }
        bytes32 typeHash = keccak256(
            "IntegrityAudit(address auditor,uint256 epoch,bytes32 modelHash,bytes32 evidenceHash,ServiceIntegrityResult[] serviceResults)ServiceIntegrityResult(uint256 agentId,bytes32 serviceHash,uint8 verdict,uint16 faultFlags)"
        );
        a.signature = _sign(
            key,
            module,
            keccak256(abi.encode(typeHash, a.auditor, a.epoch, a.modelHash, a.evidenceHash, keccak256(rows)))
        );
    }

    function _signTee(uint256 key, address module, AntseedTeeAttestationAudits.TeeAudit memory a) private view {
        bytes32 typeHash = keccak256(
            "TeeAudit(address auditor,uint256 epoch,uint256 round,uint256 agentId,address owner,uint8 level,bytes32 imageDigest,bytes32 evidenceHash)"
        );
        a.signature = _sign(
            key,
            module,
            keccak256(
                abi.encode(
                    typeHash,
                    a.auditor,
                    a.epoch,
                    a.round,
                    a.agentId,
                    a.owner,
                    uint8(a.level),
                    a.imageDigest,
                    a.evidenceHash
                )
            )
        );
    }

    // ── builders ──

    function _model(uint256 key, AntseedKbfAuditsV2.ModelVerdict verdict, uint16 checks, bytes32 evidenceHash)
        private
        view
        returns (AntseedKbfAuditsV2.ModelAudit memory a)
    {
        a.auditor = vm.addr(key);
        a.epoch = EPOCH;
        a.modelHash = MODEL;
        a.evidenceHash = evidenceHash;
        a.evidenceUri = URI;
        a.serviceResults = new AntseedKbfAuditsV2.ServiceResult[](1);
        a.serviceResults[0] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE, verdict, checks);
        _signModel(key, address(kbf), a);
    }

    function _diff(uint256 key, bytes32 evidenceHash) private view returns (AntseedKbfAuditsV2.ModelAudit memory) {
        return _model(key, DIFF, ModelCheckCodes.DIFF_QUESTIONS, evidenceHash);
    }

    function _models(AntseedKbfAuditsV2.ModelAudit memory first, AntseedKbfAuditsV2.ModelAudit memory second)
        private
        pure
        returns (AntseedKbfAuditsV2.ModelAudit[] memory audits)
    {
        audits = new AntseedKbfAuditsV2.ModelAudit[](2);
        audits[0] = first;
        audits[1] = second;
    }

    function _jointDiff() private view returns (AntseedKbfAuditsV2.ModelAudit[] memory) {
        return _models(_diff(keyA, EVIDENCE_A), _diff(keyB, EVIDENCE_B));
    }

    function _integrity(
        uint256 key,
        AntseedIntegrityAudits.IntegrityVerdict verdict,
        uint16 flags,
        bytes32 evidenceHash
    ) private view returns (AntseedIntegrityAudits.IntegrityAudit memory a) {
        a.auditor = vm.addr(key);
        a.epoch = EPOCH;
        a.modelHash = MODEL;
        a.evidenceHash = evidenceHash;
        a.evidenceUri = URI;
        a.serviceResults = new AntseedIntegrityAudits.ServiceIntegrityResult[](1);
        a.serviceResults[0] = AntseedIntegrityAudits.ServiceIntegrityResult(agentId, SERVICE, verdict, flags);
        _signIntegrity(key, address(integrity), a);
    }

    function _bills(
        AntseedIntegrityAudits.IntegrityAudit memory first,
        AntseedIntegrityAudits.IntegrityAudit memory second
    ) private pure returns (AntseedIntegrityAudits.IntegrityAudit[] memory audits) {
        audits = new AntseedIntegrityAudits.IntegrityAudit[](2);
        audits[0] = first;
        audits[1] = second;
    }

    function _jointFault() private view returns (AntseedIntegrityAudits.IntegrityAudit[] memory) {
        return _bills(
            _integrity(keyA, FAULT, IntegrityCodes.FAULT_OUTPUT_OVERBILL, EVIDENCE_A),
            _integrity(keyB, FAULT, IntegrityCodes.FAULT_OUTPUT_OVERBILL, EVIDENCE_B)
        );
    }

    function _tee(uint256 key, AntseedTeeAttestationAudits.TeeLevel level, bytes32 evidenceHash)
        private
        view
        returns (AntseedTeeAttestationAudits.TeeAudit memory a)
    {
        a.auditor = vm.addr(key);
        a.epoch = EPOCH;
        a.round = tee.currentRound(agentId);
        a.agentId = agentId;
        a.owner = sellerOwner;
        a.level = level;
        a.imageDigest = level == REVOKE ? bytes32(0) : IMAGE;
        a.evidenceHash = evidenceHash;
        _signTee(key, address(tee), a);
    }

    function _jointTee(uint256 keyOne, uint256 keyTwo, AntseedTeeAttestationAudits.TeeLevel level)
        private
        view
        returns (AntseedTeeAttestationAudits.TeeAudit[] memory audits)
    {
        audits = new AntseedTeeAttestationAudits.TeeAudit[](2);
        audits[0] = _tee(keyOne, level, EVIDENCE_A);
        audits[1] = _tee(keyTwo, level, EVIDENCE_B);
    }

    // ── sending ──

    function _send(AntseedKbfAuditsV2.ModelAudit[] memory audits) private {
        vm.prank(sender);
        kbf.submitModelAudits(audits);
    }

    function _send(AntseedIntegrityAudits.IntegrityAudit[] memory audits) private {
        vm.prank(sender);
        integrity.submitIntegrityAudits(audits);
    }

    function _send(AntseedTeeAttestationAudits.TeeAudit[] memory audits) private {
        vm.prank(sender);
        tee.submitTeeAttestations(audits);
    }

    function _refused(AntseedKbfAuditsV2.ModelAudit[] memory audits, bytes4 error) private {
        vm.expectRevert(error);
        _send(audits);
    }

    function _refused(AntseedIntegrityAudits.IntegrityAudit[] memory audits, bytes4 error) private {
        vm.expectRevert(error);
        _send(audits);
    }

    function _refused(AntseedTeeAttestationAudits.TeeAudit[] memory audits, bytes4 error) private {
        vm.expectRevert(error);
        _send(audits);
    }

    function _modelVerdict() private view returns (uint8) {
        return uint8(kbf.liveModelVerdict(agentId, SERVICE));
    }

    function _integrityVerdict() private view returns (uint8) {
        AntseedIntegrityAudits.IntegrityServiceStatus memory s = integrity.serviceStatus(agentId, SERVICE);
        return integrity.currentEpoch() < s.validUntilEpoch ? uint8(s.verdict) : 0;
    }

    // ── KBF ──

    function test_jointDiff_confirmsAndCreditsEachSigner() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        uint16 questions = ModelCheckCodes.DIFF_QUESTIONS;
        uint256 round = kbf.reportRound(agentId, SERVICE);
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ServiceAudited(
            agentId, SERVICE, auditorA, auditorA, MODEL, DIFF, questions, round, 1, 2
        );
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ModelAudited(MODEL, auditorA, EPOCH, EVIDENCE_A, URI, 1);
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ServiceAudited(
            agentId, SERVICE, auditorB, auditorB, MODEL, DIFF, questions, round, 2, 2
        );
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ModelAudited(MODEL, auditorB, EPOCH, EVIDENCE_B, URI, 1);
        _send(audits);

        assertEq(_modelVerdict(), uint8(DIFF));
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 1);
        assertEq(kbf.creditedAudits(EPOCH, auditorB, MODEL), 1);
        assertEq(kbf.creditedAudits(EPOCH, sender, MODEL), 0);
        assertEq(rewards.recipientCredits(EPOCH, auditorA), 1);
        assertEq(rewards.recipientCredits(EPOCH, auditorB), 1);
        assertEq(rewards.recipientCredits(EPOCH, sender), 0);
    }

    function test_model_refusesASenderWithoutTheRole() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(audits);

        // Another module's role is not enough.
        _addAuditor(outsider, registry.ROLE_INTEGRITY() | registry.ROLE_TEE_ATTESTATION());
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(audits);
    }

    function test_model_refusesAnythingItsAuditorDidNotSign() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[1].auditor = auditorA2;
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].auditor = address(0);
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].signature = "";
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].serviceResults[0].agentId += 1;
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].serviceResults[0].serviceHash = bytes32(uint256(2));
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].serviceResults[0].verdict = AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED;
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].serviceResults[0].checks = ModelCheckCodes.DIFF_RANDOMNESS;
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].serviceResults = new AntseedKbfAuditsV2.ServiceResult[](0);
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].modelHash = keccak256("another-model");
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].evidenceHash = EVIDENCE_A;
        _refused(audits, invalid);
        audits = _jointDiff();
        audits[1].epoch = EPOCH + 1;
        _refused(audits, invalid);
        audits = _jointDiff();
        _signModel(keyB, address(integrity), audits[1]);
        _refused(audits, invalid);

        // All or none: the valid first audit of every refused batch left nothing behind.
        bytes32 key = kbf.reportKey(EPOCH, agentId, SERVICE, MODEL, kbf.reportRound(agentId, SERVICE));
        assertEq(uint8(kbf.reportOf(key, auditorA)), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 0);
    }

    function test_model_theSignatureCoversEveryService() public {
        bytes32 other = keccak256("other service");
        AntseedKbfAuditsV2.ModelAudit[] memory audits = new AntseedKbfAuditsV2.ModelAudit[](1);
        audits[0] = _model(keyA, SAME, 0, EVIDENCE_A);
        audits[0].serviceResults = new AntseedKbfAuditsV2.ServiceResult[](2);
        audits[0].serviceResults[0] = AntseedKbfAuditsV2.ServiceResult(agentId, SERVICE, SAME, 0);
        audits[0].serviceResults[1] =
            AntseedKbfAuditsV2.ServiceResult(agentId, other, AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED, 0);
        _signModel(keyA, address(kbf), audits[0]);
        audits[0].serviceResults[1].verdict = SAME;
        _refused(audits, AntseedVerificationModuleBase.InvalidSignature.selector);
        _signModel(keyA, address(kbf), audits[0]);
        _send(audits);
        assertEq(_modelVerdict(), uint8(SAME));
        assertEq(uint8(kbf.liveModelVerdict(agentId, other)), uint8(SAME));
    }

    function test_model_refusesASignatureForAnotherChain() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        vm.chainId(block.chainid + 1);
        _refused(audits, AntseedVerificationModuleBase.InvalidSignature.selector);
    }

    function test_model_refusesAnAuditOfAnEarlierEpoch() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        _enterEpoch(EPOCH + 1, 0);
        _refused(audits, AntseedKbfAuditsV2.EpochChanged.selector);
    }

    function test_model_theSenderFillsInTheLink() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[1].evidenceUri = "ipfs://bafyuploadedlater";
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ModelAudited(MODEL, auditorB, EPOCH, EVIDENCE_B, "ipfs://bafyuploadedlater", 1);
        _send(audits);
        assertEq(_modelVerdict(), uint8(DIFF));
    }

    function test_model_aRemovedSignerRevertsTheBatch() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        registry.setAuditorRoles(auditorB, 0);
        _refused(audits, AntseedVerificationModuleBase.NotAuditor.selector);
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 0);
    }

    function test_model_refusesAnEmptyBatch() public {
        _refused(new AntseedKbfAuditsV2.ModelAudit[](0), AntseedVerificationModuleBase.InvalidValue.selector);
    }

    function test_model_diffPlusSameEndsSame() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits =
            _models(_diff(keyA, EVIDENCE_A), _model(keyB, SAME, 0, EVIDENCE_B));
        _send(audits);
        assertEq(_modelVerdict(), uint8(SAME));
        _send(audits);
        assertEq(_modelVerdict(), uint8(SAME));
    }

    function test_model_diffsOnDifferentChecksDoNotConfirm() public {
        _send(_models(_diff(keyA, EVIDENCE_A), _model(keyB, DIFF, ModelCheckCodes.DIFF_RANDOMNESS, EVIDENCE_B)));
        assertEq(_modelVerdict(), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));
    }

    function test_model_theSameBundleTwiceChangesNothing() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        _send(audits);
        _send(audits);
        (uint32 same, uint32 diff) = kbf.modelStatus(agentId);
        assertEq(same, 0);
        assertEq(diff, 1);
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 1);
        assertEq(kbf.creditedAudits(EPOCH, auditorB, MODEL), 1);
    }

    function test_model_takesAnERC1271Signer() public {
        address wallet = address(new MockERC1271Wallet(auditorB));
        _addAuditor(wallet, allRoles);
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[1].auditor = wallet;
        _refused(audits, AntseedVerificationModuleBase.InvalidSignature.selector);
        _signModel(keyB, address(kbf), audits[1]);
        _send(audits);
        assertEq(_modelVerdict(), uint8(DIFF));
        assertEq(kbf.creditedAudits(EPOCH, wallet, MODEL), 1);
    }

    function test_model_twoSignersWithOnePayoutCountOnce() public {
        _send(_models(_diff(keyA, EVIDENCE_A), _diff(keyA2, EVIDENCE_B)));
        assertEq(_modelVerdict(), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 1);
    }

    /// @dev The self-audit check asks about the signer, not the sender.
    function test_model_skipsTheSignersOwnSeller() public {
        vm.prank(auditorA);
        uint256 ownAgent = identity.register();
        AntseedKbfAuditsV2.ModelAudit memory own = _model(keyA, SAME, 0, EVIDENCE_A);
        own.serviceResults[0].agentId = ownAgent;
        _signModel(keyA, address(kbf), own);
        AntseedKbfAuditsV2.ModelAudit memory other = _model(keyB, SAME, 0, EVIDENCE_B);
        other.serviceResults[0].agentId = ownAgent;
        _signModel(keyB, address(kbf), other);

        AntseedKbfAuditsV2.ModelAudit[] memory audits = new AntseedKbfAuditsV2.ModelAudit[](1);
        audits[0] = own;
        _send(audits);
        assertEq(uint8(kbf.liveModelVerdict(ownAgent, SERVICE)), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));
        audits[0] = other;
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        assertEq(uint8(kbf.liveModelVerdict(ownAgent, SERVICE)), uint8(SAME));
    }

    function test_model_ownAuditNeedsNoSignature() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = new AntseedKbfAuditsV2.ModelAudit[](1);
        audits[0] = _model(keyA, SAME, 0, EVIDENCE_A);
        audits[0].signature = "";
        vm.expectEmit(address(kbf));
        emit AntseedKbfAuditsV2.ModelAudited(MODEL, auditorA, EPOCH, EVIDENCE_A, URI, 1);
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        assertEq(_modelVerdict(), uint8(SAME));
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 1);
    }

    function test_model_ownAuditNextToASignedOne() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[0].signature = "";
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        assertEq(_modelVerdict(), uint8(DIFF));
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 1);
        assertEq(kbf.creditedAudits(EPOCH, auditorB, MODEL), 1);
    }

    /// @dev Only the sender's own audit goes without a signature: every other one needs its auditor's.
    function test_model_anothersAuditNeedsItsAuditorsSignature() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[0].signature = "";
        // `auditorA`'s own unsigned audit, sent by somebody else.
        _refused(audits, invalid);
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        _signModel(keyA, address(kbf), audits[1]);
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        // A shared payout address does not replace the signature.
        audits[1].auditor = auditorA2;
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        kbf.submitModelAudits(audits);
        assertEq(kbf.creditedAudits(EPOCH, auditorA, MODEL), 0);
    }

    function test_model_refusesAnOwnAuditWithoutTheRole() public {
        AntseedKbfAuditsV2.ModelAudit[] memory audits = _jointDiff();
        audits[0].auditor = outsider;
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        kbf.submitModelAudits(audits);
    }

    // ── integrity ──

    function test_jointFault_confirmsAndCreditsEachSigner() public {
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = _jointFault();
        uint16 flags = IntegrityCodes.FAULT_OUTPUT_OVERBILL;
        uint256 round = integrity.reportRound(agentId, SERVICE);
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE, auditorA, auditorA, MODEL, FAULT, flags, round, 1, 2
        );
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.IntegrityModelAudited(MODEL, auditorA, EPOCH, EVIDENCE_A, URI, 1);
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE, auditorB, auditorB, MODEL, FAULT, flags, round, 2, 2
        );
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.IntegrityModelAudited(MODEL, auditorB, EPOCH, EVIDENCE_B, URI, 1);
        _send(audits);

        assertEq(_integrityVerdict(), uint8(FAULT));
        // The same bundle again keeps the fault and earns nothing.
        _send(audits);
        assertEq(_integrityVerdict(), uint8(FAULT));
        assertEq(integrity.liveEffect(agentId).sellerCapBps, 5_000, "one fault");
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL), 1);
        assertEq(integrity.creditedAudits(EPOCH, auditorB, MODEL), 1);
        assertEq(integrity.creditedAudits(EPOCH, sender, MODEL), 0);
    }

    function test_integrity_theSignatureCoversEveryService() public {
        bytes32 other = keccak256("other service");
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = new AntseedIntegrityAudits.IntegrityAudit[](1);
        audits[0] = _integrity(keyA, CLEAN, 0, EVIDENCE_A);
        audits[0].serviceResults = new AntseedIntegrityAudits.ServiceIntegrityResult[](2);
        audits[0].serviceResults[0] = AntseedIntegrityAudits.ServiceIntegrityResult(agentId, SERVICE, CLEAN, 0);
        audits[0].serviceResults[1] = AntseedIntegrityAudits.ServiceIntegrityResult(
            agentId, other, AntseedIntegrityAudits.IntegrityVerdict.UNDETERMINED, 0
        );
        _signIntegrity(keyA, address(integrity), audits[0]);
        audits[0].serviceResults[1].verdict = CLEAN;
        _refused(audits, AntseedVerificationModuleBase.InvalidSignature.selector);
        _signIntegrity(keyA, address(integrity), audits[0]);
        _send(audits);
        assertEq(_integrityVerdict(), uint8(CLEAN));
        assertEq(uint8(integrity.serviceStatus(agentId, other).verdict), uint8(CLEAN));
    }

    function test_integrity_refusesBadBatches() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        _refused(new AntseedIntegrityAudits.IntegrityAudit[](0), AntseedVerificationModuleBase.InvalidValue.selector);
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = _jointFault();
        audits[1].auditor = auditorA2;
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].serviceResults[0].agentId += 1;
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].serviceResults[0].serviceHash = bytes32(uint256(2));
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].serviceResults[0].verdict = AntseedIntegrityAudits.IntegrityVerdict.UNDETERMINED;
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].serviceResults[0].faultFlags = IntegrityCodes.FAULT_INPUT_OVERBILL;
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].modelHash = keccak256("another-model");
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].evidenceHash = EVIDENCE_A;
        _refused(audits, invalid);
        audits = _jointFault();
        audits[1].epoch = EPOCH + 1;
        _refused(audits, invalid);
        audits = _jointFault();
        _signIntegrity(keyB, address(kbf), audits[1]);
        _refused(audits, invalid);

        audits = _jointFault();
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(audits);
        registry.setAuditorRoles(auditorB, 0);
        _refused(audits, AntseedVerificationModuleBase.NotAuditor.selector);
        _enterEpoch(EPOCH + 1, 0);
        _refused(audits, AntseedIntegrityAudits.EpochChanged.selector);
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL), 0);
    }

    function test_integrity_reportsThatDoNotConfirm() public {
        AntseedIntegrityAudits.IntegrityAudit memory first =
            _integrity(keyA, FAULT, IntegrityCodes.FAULT_OUTPUT_OVERBILL, EVIDENCE_A);
        uint256 snapshot = vm.snapshotState();
        _send(_bills(first, _integrity(keyB, FAULT, IntegrityCodes.FAULT_INPUT_OVERBILL, EVIDENCE_B)));
        assertEq(_integrityVerdict(), uint8(AntseedIntegrityAudits.IntegrityVerdict.NONE), "different checks");
        vm.revertToState(snapshot);
        _send(_bills(first, _integrity(keyA2, FAULT, IntegrityCodes.FAULT_OUTPUT_OVERBILL, EVIDENCE_B)));
        assertEq(_integrityVerdict(), uint8(AntseedIntegrityAudits.IntegrityVerdict.NONE), "one payout");
        vm.revertToState(snapshot);
        _send(_bills(first, _integrity(keyB, CLEAN, 0, EVIDENCE_B)));
        assertEq(_integrityVerdict(), uint8(CLEAN), "fault and clean");
    }

    /// @dev An auditor may send another auditor's audit of its own seller.
    function test_integrity_theSenderMayOwnTheSeller() public {
        identity.setOwner(agentId, sender);
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = new AntseedIntegrityAudits.IntegrityAudit[](1);
        audits[0] = _integrity(keyB, CLEAN, 0, EVIDENCE_B);
        uint256 round = integrity.reportRound(agentId, SERVICE);
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.ServiceIntegrityAudited(
            agentId, SERVICE, auditorB, auditorB, MODEL, CLEAN, 0, round, 1, 1
        );
        _send(audits);
        assertEq(_integrityVerdict(), uint8(CLEAN));
    }

    function test_integrity_ownAuditNeedsNoSignature() public {
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = new AntseedIntegrityAudits.IntegrityAudit[](1);
        audits[0] = _integrity(keyA, CLEAN, 0, EVIDENCE_A);
        audits[0].signature = "";
        vm.expectEmit(address(integrity));
        emit AntseedIntegrityAudits.IntegrityModelAudited(MODEL, auditorA, EPOCH, EVIDENCE_A, URI, 1);
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(audits);
        assertEq(_integrityVerdict(), uint8(CLEAN));
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL), 1);
    }

    function test_integrity_ownAuditNextToASignedOne() public {
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = _jointFault();
        audits[0].signature = "";
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(audits);
        assertEq(_integrityVerdict(), uint8(FAULT));
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL), 1);
        assertEq(integrity.creditedAudits(EPOCH, auditorB, MODEL), 1);
    }

    function test_integrity_anothersAuditNeedsItsAuditorsSignature() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = _jointFault();
        audits[0].signature = "";
        // `auditorA`'s own unsigned audit, sent by somebody else.
        _refused(audits, invalid);
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(audits);
        _signIntegrity(keyA, address(integrity), audits[1]);
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(audits);
        // A shared payout address does not replace the signature.
        audits[1].auditor = auditorA2;
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        integrity.submitIntegrityAudits(audits);
        assertEq(integrity.creditedAudits(EPOCH, auditorA, MODEL), 0);
    }

    function test_integrity_refusesASenderWithoutTheRole() public {
        AntseedIntegrityAudits.IntegrityAudit[] memory audits = _jointFault();
        // Another module's role is not enough.
        _addAuditor(outsider, registry.ROLE_KBF() | registry.ROLE_TEE_ATTESTATION());
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(audits);
        audits[0].auditor = outsider;
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        integrity.submitIntegrityAudits(audits);
    }

    // ── TEE ──

    function test_jointRevocation_confirmsInOneTransaction() public {
        AntseedTeeAttestationAudits.TeeAudit[] memory attestations = _jointTee(keyA, keyB, FULL);
        _send(attestations);
        assertTrue(tee.isTeeVerified(agentId));
        // The same report again in a round is refused, and with it the bundle.
        _refused(attestations, AntseedTeeAttestationAudits.AlreadyReported.selector);

        AntseedTeeAttestationAudits.TeeAudit[] memory revocations = _jointTee(keyA, keyB, REVOKE);
        uint256 round = tee.currentRound(agentId);
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationSubmitted(
            EPOCH, agentId, auditorA, auditorA, round, REVOKE, 0, EVIDENCE_A, 1
        );
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationSubmitted(
            EPOCH, agentId, auditorB, auditorB, round, REVOKE, 0, EVIDENCE_B, 2
        );
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationRevoked(EPOCH, agentId, EVIDENCE_B);
        _send(revocations);
        assertFalse(tee.isTeeVerified(agentId));

        // The revocation moved the round, so neither bundle can be sent again.
        _refused(attestations, AntseedTeeAttestationAudits.StaleRound.selector);
        _refused(revocations, AntseedTeeAttestationAudits.StaleRound.selector);
        assertFalse(tee.isTeeVerified(agentId));
    }

    /// @dev An auditor may send other auditors' reports on its own seller, also after it sold that seller.
    function test_tee_theSenderMayOwnTheSeller() public {
        identity.setOwner(agentId, sender);
        _send(_jointTeeOfSender(FULL));
        assertTrue(tee.isTeeVerified(agentId));

        // A revocation still names the owner of the stored attestation.
        identity.setOwner(agentId, sellerOwner);
        uint256 round = tee.currentRound(agentId);
        _send(_jointTeeOfSender(REVOKE));
        assertEq(tee.currentRound(agentId), round + 1);
    }

    function _jointTeeOfSender(AntseedTeeAttestationAudits.TeeLevel level)
        private
        view
        returns (AntseedTeeAttestationAudits.TeeAudit[] memory audits)
    {
        audits = _jointTee(keyA, keyB, level);
        audits[0].owner = sender;
        audits[1].owner = sender;
        _signTee(keyA, address(tee), audits[0]);
        _signTee(keyB, address(tee), audits[1]);
    }

    function test_tee_refusesBadBatches() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        _refused(new AntseedTeeAttestationAudits.TeeAudit[](0), AntseedVerificationModuleBase.InvalidValue.selector);
        AntseedTeeAttestationAudits.TeeAudit[] memory audits = _jointTee(keyA, keyB, FULL);
        audits[1].auditor = auditorA2;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].epoch = EPOCH + 1;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].round += 1;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].agentId += 1;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].owner = outsider;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].level = AntseedTeeAttestationAudits.TeeLevel.NODE;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].imageDigest = keccak256("another-image");
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        audits[1].evidenceHash = EVIDENCE_A;
        _refused(audits, invalid);
        audits = _jointTee(keyA, keyB, FULL);
        _signTee(keyB, address(kbf), audits[1]);
        _refused(audits, invalid);

        // Two keys with one payout are one reporter.
        _refused(_jointTee(keyA, keyA2, FULL), AntseedTeeAttestationAudits.AlreadyReported.selector);

        audits = _jointTee(keyA, keyB, FULL);
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        tee.submitTeeAttestations(audits);
        registry.setAuditorRoles(auditorB, 0);
        audits[0] = _tee(keyA, FULL, EVIDENCE_A);
        _refused(audits, AntseedVerificationModuleBase.NotAuditor.selector);
        _enterEpoch(EPOCH + 1, 0);
        _refused(audits, AntseedTeeAttestationAudits.StaleEpoch.selector);
        assertFalse(tee.isTeeVerified(agentId));
    }

    function test_tee_ownReportNeedsNoSignature() public {
        AntseedTeeAttestationAudits.TeeAudit[] memory audits = new AntseedTeeAttestationAudits.TeeAudit[](1);
        audits[0] = _tee(keyA, FULL, EVIDENCE_A);
        audits[0].signature = "";
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationSubmitted(
            EPOCH, agentId, auditorA, auditorA, audits[0].round, FULL, IMAGE, EVIDENCE_A, 1
        );
        vm.prank(auditorA);
        tee.submitTeeAttestations(audits);
        assertTrue(tee.hasReported(agentId, false, auditorA));
    }

    function test_tee_ownReportNextToASignedOne() public {
        AntseedTeeAttestationAudits.TeeAudit[] memory audits = _jointTee(keyA, keyB, FULL);
        audits[0].signature = "";
        vm.prank(auditorA);
        tee.submitTeeAttestations(audits);
        assertTrue(tee.isTeeVerified(agentId));
    }

    function test_tee_anothersReportNeedsItsAuditorsSignature() public {
        bytes4 invalid = AntseedVerificationModuleBase.InvalidSignature.selector;
        AntseedTeeAttestationAudits.TeeAudit[] memory audits = _jointTee(keyA, keyB, FULL);
        audits[0].signature = "";
        // `auditorA`'s own unsigned report, sent by somebody else.
        _refused(audits, invalid);
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        tee.submitTeeAttestations(audits);
        _signTee(keyA, address(tee), audits[1]);
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        tee.submitTeeAttestations(audits);
        // A shared payout address does not replace the signature.
        audits[1].auditor = auditorA2;
        audits[1].signature = "";
        vm.expectRevert(invalid);
        vm.prank(auditorA);
        tee.submitTeeAttestations(audits);
        assertFalse(tee.hasReported(agentId, false, auditorA));
    }

    function test_tee_refusesASenderWithoutTheRole() public {
        AntseedTeeAttestationAudits.TeeAudit[] memory audits = _jointTee(keyA, keyB, FULL);
        // Another module's role is not enough.
        _addAuditor(outsider, registry.ROLE_KBF() | registry.ROLE_INTEGRITY());
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        tee.submitTeeAttestations(audits);
        audits[0].auditor = outsider;
        vm.prank(outsider);
        vm.expectRevert(AntseedVerificationModuleBase.NotAuditor.selector);
        tee.submitTeeAttestations(audits);
    }
}
