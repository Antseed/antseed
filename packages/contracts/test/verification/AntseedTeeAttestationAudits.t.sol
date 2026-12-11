// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Vm } from "forge-std/Vm.sol";

import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedTeeAttestationAudits } from "../../verification/AntseedTeeAttestationAudits.sol";
import { VerificationLib } from "../../verification/VerificationLib.sol";
import { MockActivityAccounting } from "../mocks/MockActivity.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { AntseedVerificationModuleBase } from "../../verification/AntseedVerificationModuleBase.sol";

/// @notice Stands in for an on-chain quote verifier that records what it checked.
contract MockTeeQuoteVerifier {
    function record(AntseedTeeAttestationAudits tee, uint256 epoch, uint256 agentId, bytes32 image) external {
        tee.recordVerifiedAttestation(
            epoch, agentId, AntseedTeeAttestationAudits.TeeLevel.FULL_STACK, image, keccak256("example-quote")
        );
    }
}

contract AntseedTeeAttestationAuditsTest is ActivityTestBase {
    uint8 private constant SLOT = 4;
    uint256 private constant EPOCH = 5;
    bytes32 private constant IMAGE = keccak256("example-seller-image");
    bytes32 private constant EVIDENCE = keccak256("example-attestation-bundle");
    string private constant EVIDENCE_URI = "https://example.com/attestation";

    AntseedTeeAttestationAudits.TeeLevel private constant NONE = AntseedTeeAttestationAudits.TeeLevel.NONE;
    AntseedTeeAttestationAudits.TeeLevel private constant NODE = AntseedTeeAttestationAudits.TeeLevel.NODE;
    AntseedTeeAttestationAudits.TeeLevel private constant FULL = AntseedTeeAttestationAudits.TeeLevel.FULL_STACK;

    MockERC8004Registry private identity;
    AntseedTeeAttestationAudits private tee;
    address private sellerOwner = address(0x0A11);
    address[] private auditors;
    uint256 private agentId;
    uint32 private roleTee;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        _enterEpoch(EPOCH - 1, 1_000);
        tee = new AntseedTeeAttestationAudits(address(registry), address(policy), address(identity), address(this));
        _setModuleFromStart(SLOT, address(tee), _teeGuardrails());
        roleTee = registry.ROLE_TEE_ATTESTATION();
        for (uint256 i; i < 3; ++i) {
            auditors.push(address(uint160(0x7EE0 + i)));
            _addAuditor(auditors[i], roleTee);
        }
        vm.prank(sellerOwner);
        agentId = identity.register();
        _enterEpoch(EPOCH, 1_000);
    }

    function _teeGuardrails() private pure returns (AntseedVerificationPolicy.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxSellerBonusBps = 1_500;
        g.maxBuyerBonusBps = 1_500;
    }

    function _attest(address auditor, AntseedTeeAttestationAudits.TeeLevel level, bytes32 image) private {
        vm.prank(auditor);
        tee.submitTeeAttestation(EPOCH, agentId, level, image, EVIDENCE, EVIDENCE_URI);
    }

    function _bonus() private view returns (uint16) {
        return tee.liveEffect(agentId).sellerBonusBps;
    }

    // ── quorum ───────────────────────────────────────────────────────

    function test_nodeNeedsTwoReporters() public {
        _attest(auditors[0], NODE, IMAGE);
        assertEq(_bonus(), 0, "one report is not a quorum");
        assertFalse(tee.isTeeVerified(agentId));
        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 500);
        assertTrue(tee.isTeeVerified(agentId));
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(uint8(a.level), uint8(NODE));
        assertEq(a.imageDigest, IMAGE);
        assertEq(a.validUntilEpoch, EPOCH + 2);
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(NODE));
        assertEq(policy.agentActiveMask(agentId), uint16(1) << SLOT);
        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.flags, 0);

        _enterEpoch(EPOCH + 2, 0);
        assertEq(_bonus(), 0, "expired");
    }

    function test_reportersMustAgreeOnLevelAndImage() public {
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, keccak256("example-other-image"));
        assertEq(_bonus(), 0);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 0);
    }

    function test_fullStackUpgradesNodeInTheSameEpoch() public {
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, IMAGE);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedTeeAttestationAudits.AlreadyReported.selector);
        tee.submitTeeAttestation(EPOCH, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
        tee.setRequiredReports(1, 2);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 1_000);
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(FULL));
    }

    /// @dev F1: one key cannot report twice by moving its payout recipient mid-epoch.
    function test_f1_payoutRotationCannotMakeQuorumAlone() public {
        _attest(auditors[0], FULL, IMAGE);
        vm.prank(auditors[0]);
        registry.setPayoutRecipient(auditors[0], address(0xF00D));
        vm.prank(address(0xF00D));
        registry.acceptPayoutRecipient(auditors[0]);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedTeeAttestationAudits.AlreadyReported.selector);
        tee.submitTeeAttestation(EPOCH, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
        assertEq(_bonus(), 0);
    }

    /// @dev E1: a key pointing its payout at another auditor's address once blocked that auditor's
    ///      own key. Recipients must accept now, and reports are keyed by reporter only.
    function test_e1_rogueCannotBlockAnotherAuditorsKey() public {
        _enterEpoch(EPOCH - 1, 1_000);
        vm.prank(auditors[0]);
        registry.setPayoutRecipient(auditors[0], auditors[1]);
        _enterEpoch(EPOCH, 1_000);
        tee.setRequiredReports(2, 2);
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 1_000, "the honest key still reports");
        assertTrue(tee.hasReported(EPOCH, agentId, false, auditors[0]));
        assertTrue(tee.hasReported(EPOCH, agentId, false, auditors[1]));
    }

    function test_f1_twoKeysOfOneOperatorAreOneReporter() public {
        address operator = address(0x0FE7);
        _payoutNow(auditors[0], operator);
        _payoutNow(auditors[1], operator);
        _attest(auditors[0], FULL, IMAGE);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedTeeAttestationAudits.AlreadyReported.selector);
        tee.submitTeeAttestation(EPOCH, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
        assertTrue(tee.hasReported(EPOCH, agentId, false, operator));
    }

    function test_selfAttestationRejected() public {
        _addAuditor(sellerOwner, roleTee);
        vm.prank(sellerOwner);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        tee.submitTeeAttestation(EPOCH, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);

        _payoutNow(auditors[0], sellerOwner);
        vm.prank(auditors[0]);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        tee.submitTeeAttestation(EPOCH, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
    }

    // ── revocation ───────────────────────────────────────────────────

    function test_revocationZeroesAndANewRoundCanReattest() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 1_000);
        _attest(auditors[0], NONE, bytes32(0));
        assertEq(_bonus(), 1_000, "one revocation is not a quorum");
        _attest(auditors[1], NONE, bytes32(0));
        assertEq(_bonus(), 0);
        assertEq(tee.revocationRound(agentId), 1);
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(NONE));

        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[2], NODE, IMAGE);
        assertEq(_bonus(), 500, "re-attested after the TEE came back");
    }

    function test_graceAttestationNeverOverridesNewerRevocation() public {
        _enterEpoch(EPOCH + 1, 0);
        vm.prank(auditors[0]);
        tee.submitTeeAttestation(EPOCH + 1, agentId, NONE, bytes32(0), EVIDENCE, EVIDENCE_URI);
        vm.prank(auditors[1]);
        tee.submitTeeAttestation(EPOCH + 1, agentId, NONE, bytes32(0), EVIDENCE, EVIDENCE_URI);
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(FULL));
        assertEq(_bonus(), 0, "the revocation is newer");
    }

    function test_approvedMeasurementAllowlist() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        tee.setRequireApprovedMeasurement(true);
        assertEq(_bonus(), 0, "the image is not approved");
        bytes32[] memory images = new bytes32[](1);
        images[0] = IMAGE;
        tee.setApprovedMeasurements(images, true);
        assertEq(_bonus(), 1_000);
        images[0] = bytes32(0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setApprovedMeasurements(images, true);
    }

    function test_clearAttestation() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        tee.clearAttestation(agentId);
        assertEq(_bonus(), 0);
        assertEq(tee.revocationRound(agentId), 1);
        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.clearAttestation(agentId);
    }

    // ── verifier seam ────────────────────────────────────────────────

    function test_verifierRecordsDirectly() public {
        MockTeeQuoteVerifier verifier = new MockTeeQuoteVerifier();
        vm.expectRevert(AntseedTeeAttestationAudits.NotVerifier.selector);
        verifier.record(tee, EPOCH, agentId, IMAGE);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        tee.setAttestationVerifier(address(0x1234), true);
        tee.setAttestationVerifier(address(verifier), true);
        verifier.record(tee, EPOCH, agentId, IMAGE);
        assertEq(_bonus(), 1_000);
        tee.setAttestationVerifier(address(verifier), false);
        vm.expectRevert(AntseedTeeAttestationAudits.NotVerifier.selector);
        verifier.record(tee, EPOCH, agentId, IMAGE);
    }

    // ── validation ───────────────────────────────────────────────────

    function test_validation() public {
        vm.startPrank(auditors[0]);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, bytes32(0), EVIDENCE, EVIDENCE_URI);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NONE, IMAGE, EVIDENCE, EVIDENCE_URI);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, bytes32(0), EVIDENCE_URI);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestation(EPOCH, 0, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestation(EPOCH, 999, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);
        vm.expectRevert(AntseedTeeAttestationAudits.EpochClosed.selector);
        tee.submitTeeAttestation(EPOCH + 1, agentId, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);
        vm.stopPrank();

        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedTeeAttestationAudits.NotAuditor.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);
        address kbfOnly = address(0xCBF);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedTeeAttestationAudits.NotAuditor.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);

        _enterEpoch(EPOCH + 2, 0);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedTeeAttestationAudits.EpochClosed.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, EVIDENCE, EVIDENCE_URI);
    }

    /// @dev F10: the evidence link is shown to people, so it must be a plain https or ipfs link.
    function test_f10_evidenceUriSanitized() public {
        string[7] memory rejected = [
            "http://example.com/a",
            "https://a b",
            "https://a\"b",
            "ipfs://<x>",
            "ipfs://a\\b",
            "https://a`b",
            string(abi.encodePacked("https://", new bytes(249)))
        ];
        vm.startPrank(auditors[0]);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, EVIDENCE, rejected[i]);
        }
        tee.submitTeeAttestation(EPOCH, agentId, NODE, IMAGE, EVIDENCE, "ipfs://example-bundle");
        vm.stopPrank();
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(tee.nodeSellerBonusBps(), 500);
        assertEq(tee.fullStackSellerBonusBps(), 1_000);
        assertEq(tee.nodeBuyerBonusBps(), 0);
        assertEq(tee.fullStackBuyerBonusBps(), 0);
        assertEq(tee.validityEpochs(), 2);
        assertEq(tee.requiredReports(), 2);
        assertEq(tee.requiredRevokeReports(), 2);
        assertFalse(tee.requireApprovedMeasurement());
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setBonusParams(1_001, 1_000, 0, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setBonusParams(500, 5_001, 0, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setBonusParams(500, 1_000, 101, 100);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setBonusParams(500, 1_000, 0, 5_001);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setValidityEpochs(1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setValidityEpochs(53);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setRequiredReports(0, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setRequiredReports(2, 6);
        tee.setBonusParams(300, 800, 100, 200);
        tee.setValidityEpochs(4);
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 300);
        assertEq(tee.liveEffect(agentId).buyerBonusBps, 100);
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 4);
        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.setBonusParams(500, 1_000, 0, 0);
    }

    /// @dev Option 3.5: by default a TEE seller gets +10% (full stack) and its buyers nothing extra.
    function test_asymmetricBonusByDefault() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerBonusBps, 1_000);
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.flags, 0);
    }

    /// @dev Option 3.5: the module moves to another policy on the same clock, and only such a one.
    function test_setPolicy() public {
        AntseedVerificationPolicy next =
            new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(this));
        tee.setPolicy(address(next));
        assertEq(address(tee.policy()), address(next));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        tee.setPolicy(address(0x1234));
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        MockActivityAccounting otherAccounting = new MockActivityAccounting();
        otherAccounting.setEmissionsGate(address(otherGate));
        AntseedVerificationPolicy foreign =
            new AntseedVerificationPolicy(address(otherGate), address(otherAccounting), address(pools), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        tee.setPolicy(address(foreign));
        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.setPolicy(address(next));
    }

    function test_neverCutsClaimsOrStanding() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        IVerificationModule.Effect memory e = tee.epochEffect(agentId, EPOCH);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertFalse(tee.disqualifiesStandingAt(agentId, EPOCH + 1));
    }

    function test_constructorChecks() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedTeeAttestationAudits(address(otherRegistry), address(policy), address(identity), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(address(registry), address(policy), address(0x1234), address(this));
    }

    // ── hardening ────────────────────────────────────────────────────

    function _moreAuditors(uint256 count) private {
        for (uint256 i; i < count; ++i) {
            auditors.push(address(uint160(0x7EF0 + i)));
            _addAuditor(auditors[auditors.length - 1], roleTee);
        }
    }

    /// @dev M-02: a report from a key suspended before the quorum completed never counts.
    function test_m02_suspensionStartsANewRound() public {
        _attest(auditors[0], FULL, IMAGE);
        registry.setSuspended(auditors[0], true);
        assertEq(tee.currentRound(agentId), 1);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "the suspended key's report is in the old round");
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 1_000);
    }

    /// @dev M-03: while the allowlist is on an unapproved image is refused, and within an epoch a
    ///      confirmed attestation is replaced only by a higher level or over an unapproved image.
    function test_m03_unapprovedImageNeverReplacesSameLevel() public {
        bytes32 other = keccak256("example-other-image");
        _moreAuditors(2);
        tee.setRequireApprovedMeasurement(true);
        bytes32[] memory images = new bytes32[](1);
        images[0] = IMAGE;
        tee.setApprovedMeasurements(images, true);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedTeeAttestationAudits.MeasurementNotApproved.selector);
        tee.submitTeeAttestation(EPOCH, agentId, NODE, other, EVIDENCE, EVIDENCE_URI);
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 500);

        tee.setRequireApprovedMeasurement(false);
        _attest(auditors[2], NODE, other);
        _attest(auditors[3], NODE, other);
        assertEq(tee.latestAttestation(agentId).imageDigest, IMAGE, "same level, other image: kept");
        assertEq(tee.attestationAt(EPOCH, agentId).imageDigest, IMAGE);
        tee.setRequireApprovedMeasurement(true);
        assertEq(_bonus(), 500);
    }

    function test_m03_approvedImageReplacesUnapprovedOne() public {
        bytes32 other = keccak256("example-other-image");
        _moreAuditors(2);
        _attest(auditors[0], NODE, other);
        _attest(auditors[1], NODE, other);
        tee.setRequireApprovedMeasurement(true);
        bytes32[] memory images = new bytes32[](1);
        images[0] = IMAGE;
        tee.setApprovedMeasurements(images, true);
        assertEq(_bonus(), 0);
        _attest(auditors[2], NODE, IMAGE);
        _attest(auditors[3], NODE, IMAGE);
        assertEq(tee.latestAttestation(agentId).imageDigest, IMAGE);
        assertEq(_bonus(), 500);
    }

    /// @dev L-02: a late revocation of an earlier epoch never touches a newer attestation or its round.
    function test_l02_lateRevocationKeepsNewerAttestation() public {
        _enterEpoch(EPOCH + 1, 0);
        vm.prank(auditors[0]);
        tee.submitTeeAttestation(EPOCH + 1, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
        vm.prank(auditors[1]);
        tee.submitTeeAttestation(EPOCH + 1, agentId, FULL, IMAGE, EVIDENCE, EVIDENCE_URI);
        _attest(auditors[0], NONE, bytes32(0));
        _attest(auditors[1], NONE, bytes32(0));
        assertEq(_bonus(), 1_000);
        assertEq(tee.revocationRound(agentId), 0);
        AntseedTeeAttestationAudits.TeeAttestation memory revoked = tee.attestationAt(EPOCH, agentId);
        assertEq(uint8(revoked.level), uint8(NONE));
        assertEq(revoked.evidenceHash, EVIDENCE);
        assertEq(revoked.validUntilEpoch, 0);
    }

    function test_l02_clearDropsTheEpochRecord() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        tee.clearAttestation(agentId);
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(NONE));
        assertEq(tee.attestationAt(EPOCH, agentId).imageDigest, bytes32(0));
    }

    /// @dev I-02: a verifier cannot record an agent that does not exist.
    function test_i02_verifierNeedsAKnownAgent() public {
        MockTeeQuoteVerifier verifier = new MockTeeQuoteVerifier();
        tee.setAttestationVerifier(address(verifier), true);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        verifier.record(tee, EPOCH, 999, IMAGE);
    }

    /// @dev L-04: a lower level confirmed for an epoch that already holds a higher one changes
    ///      nothing, so it neither emits a confirmation nor marks the agent active again.
    function test_l04_noopLowerLevelConfirmationDoesNotEmitOrMarkActive() public {
        _moreAuditors(2);
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 1_000);
        _attest(auditors[2], NODE, IMAGE);

        vm.expectCall(address(policy), abi.encodeCall(policy.markActive, (agentId)), 0);
        vm.recordLogs();
        _attest(auditors[3], NODE, IMAGE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(
                logs[i].topics[0] != AntseedTeeAttestationAudits.TeeAttestationConfirmed.selector, "no confirmation"
            );
        }
        assertTrue(tee.confirmed(tee.reportKey(EPOCH, agentId, NODE, IMAGE, tee.currentRound(agentId))));
        assertEq(uint8(tee.attestationAt(EPOCH, agentId).level), uint8(FULL));
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(FULL));
        assertEq(_bonus(), 1_000);
    }
}
