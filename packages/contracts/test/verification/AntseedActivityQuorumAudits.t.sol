// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import { AntseedVerificationModuleBase } from "../../verification/AntseedVerificationModuleBase.sol";

import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { AntseedActivityQuorumAudits } from "../../verification/AntseedActivityQuorumAudits.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { VerificationLib } from "../../verification/VerificationLib.sol";
import { MockActivityAccounting, MockActivityChannels } from "../mocks/MockActivity.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedActivityQuorumAuditsTest is ActivityTestBase {
    uint8 private constant CANARY = 1;
    uint256 private constant EPOCH = 5;
    bytes32 private constant EVIDENCE = keccak256("transcript");
    string private constant EVIDENCE_URI = "ipfs://example-transcript";

    uint8 private constant GOOD = uint8(AntseedActivityQuorumAudits.CanaryOutcome.GOOD);
    uint8 private constant BAD = uint8(AntseedActivityQuorumAudits.CanaryOutcome.BAD);

    MockERC8004Registry private identity;
    MockActivityChannels private channels;
    AntseedActivityQuorumAudits private quorum;

    address private sellerOwner = address(0x0A11);
    address private seller = address(0x5E11);
    uint256 private agentId;
    uint256 private buyerKey = 0xB0B;
    address[] private auditors;
    uint32 private roleQuorum;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        channels = new MockActivityChannels();
        _enterEpoch(EPOCH - 1, 1_000);

        quorum = new AntseedActivityQuorumAudits(
            address(registry),
            address(policy),
            address(rewards),
            address(pools),
            address(channels),
            address(identity),
            address(this)
        );
        _registerModule(CANARY, address(quorum));
        rewards.setAudit(address(quorum), true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        rewards.setAuditShareBps(address(quorum), 1_000);
        rewards.setRewardsStartEpoch(address(quorum), 0);

        roleQuorum = registry.ROLE_ACTIVITY_QUORUM();
        for (uint256 i; i < 4; ++i) {
            auditors.push(address(uint160(0xA0D170 + i)));
            _addAuditor(auditors[i], roleQuorum);
        }

        vm.prank(sellerOwner);
        agentId = identity.register();
        pools.setSeller(seller, agentId);
        pools.setFlatStake(agentId, 1);

        _enterEpoch(EPOCH, 1_000);
    }

    // ── helpers ──────────────────────────────────────────────────────

    /// @dev Build proofs before `vm.prank`: `probeMessageHash` is an external call and would use the prank.
    function _proof(address auditor, bytes32 channelId, uint256 key) private view returns (bytes memory) {
        return _proofFor(EPOCH, auditor, channelId, key);
    }

    function _proofFor(uint256 epoch, address auditor, bytes32 channelId, uint256 key)
        private
        view
        returns (bytes memory)
    {
        bytes32 digest =
            MessageHashUtils.toEthSignedMessageHash(quorum.probeMessageHash(epoch, auditor, agentId, channelId));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encode(channelId, abi.encodePacked(r, s, v));
    }

    function _probeChannel(bytes32 channelId, uint128 settled) private {
        channels.setChannel(channelId, vm.addr(buyerKey), seller, settled, block.timestamp);
    }

    function _good(address auditor, bytes memory proof) private {
        vm.prank(auditor);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
    }

    function _bad(address auditor) private {
        vm.prank(auditor);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function _credits(address auditor) private view returns (uint256) {
        return rewards.recipientCredits(address(quorum), EPOCH, registry.payoutOf(auditor));
    }

    function _verdict() private view returns (uint8) {
        return uint8(quorum.verdictAt(EPOCH, agentId).outcome);
    }

    // ── admission ────────────────────────────────────────────────────

    function test_admission_needsQuorumRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");

        address kbfOnly = address(0xCBF);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");

        _bad(auditors[3]);
        assertEq(quorum.badReports(EPOCH, agentId), 1, "any quorum auditor may report");
    }

    function test_admission_roleChangesApplyNextEpoch() public {
        address newcomer = address(0xC0DE);
        registry.setAuditorRoles(newcomer, roleQuorum);
        assertFalse(quorum.canReport(EPOCH, agentId, newcomer));
        vm.prank(newcomer);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");

        _enterEpoch(EPOCH + 1, 1_000);
        assertTrue(quorum.canReport(EPOCH + 1, agentId, newcomer));
        assertFalse(quorum.canReport(EPOCH, agentId, newcomer), "grace reports need the role in the audited epoch");
    }

    function test_admission_suspensionStopsAtOnce() public {
        registry.setSuspended(auditors[0], true);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]));
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_canReport() public {
        assertTrue(quorum.canReport(EPOCH, agentId, auditors[0]));
        assertFalse(quorum.canReport(EPOCH + 1, agentId, auditors[0]), "future epoch");
        assertFalse(quorum.canReport(EPOCH, 999, auditors[0]), "unknown agent");
        assertFalse(quorum.canReport(EPOCH, agentId, sellerOwner), "owner, and no role");
        pools.setFlatStake(agentId, 0);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]), "no active stake");
        pools.setFlatStake(agentId, 1);
        pools.setReverts(true);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]), "unreadable pools");
        pools.setReverts(false);
        _enterEpoch(EPOCH + 2, 0);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]), "past the grace epoch");
    }

    function test_selfAuditGuard_ownerAndPayoutRecipient() public {
        _addAuditor(sellerOwner, roleQuorum);
        vm.prank(sellerOwner);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");

        // An enclave key paying out to the seller's owner audits its own seller too.
        _payoutNow(auditors[1], sellerOwner);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[1]));
        vm.prank(auditors[1]);
        vm.expectRevert(VerificationLib.SelfAudit.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_submit_validation() public {
        address auditor = auditors[0];
        vm.startPrank(auditor);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        quorum.submitObservation(EPOCH, 999, true, EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.MissingEvidence.selector);
        quorum.submitObservation(EPOCH, agentId, true, bytes32(0), EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.MissingEvidence.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, "", "");
        vm.stopPrank();
    }

    function test_submit_needsActiveStake() public {
        pools.setFlatStake(agentId, 0);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotEligible.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_zeroedSellerStaysAuditable() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(quorum.liveEffect(agentId).sellerCapBps, 0);
        _bad(auditors[2]);
        assertEq(quorum.badReports(EPOCH, agentId), 3, "stake, not points, decides eligibility");
    }

    function test_submit_epochWindow() public {
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH + 1, agentId, true, EVIDENCE, EVIDENCE_URI, "");

        _enterEpoch(EPOCH + 2, 0);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_oncePerAuditor() public {
        _bad(auditors[0]);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_oncePerPayoutRecipient() public {
        address operator = address(0x0FE7);
        _payoutNow(auditors[0], operator);
        _payoutNow(auditors[1], operator);
        _bad(auditors[0]);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
        assertEq(_verdict(), 0, "one operator's two keys are one report");
    }

    // ── BAD quorum ───────────────────────────────────────────────────

    function test_badQuorum_twoReportersAndConfirmationBonus() public {
        _bad(auditors[0]);
        assertEq(_verdict(), 0, "one report is not a quorum");
        assertEq(_credits(auditors[0]), 0, "an unconfirmed BAD earns nothing");
        assertEq(quorum.badReports(EPOCH, agentId), 1);

        _bad(auditors[1]);
        assertEq(_verdict(), uint8(BAD), "recorded mid-epoch");
        IVerificationModule.Effect memory e = quorum.liveEffect(agentId);
        assertEq(e.flags & 1, 1, "fault");
        assertEq(e.sellerCapBps, 0, "zeroed at once");
        assertEq(_credits(auditors[0]), 2, "2x credit for the confirmed BAD");
        assertEq(_credits(auditors[1]), 2);

        _bad(auditors[2]);
        assertEq(_credits(auditors[2]), 0, "repeating a BAD already on chain earns nothing");
        assertEq(_credits(auditors[0]), 2, "earlier reporters keep their bonus");
        assertTrue(quorum.badConfirmed(quorum.observationKey(EPOCH, agentId)));
        assertEq(rewards.epochTotalCredits(address(quorum), EPOCH), 4);
    }

    function test_badQuorum_bonusPaidToEachReportersPayoutRecipient() public {
        address payout = address(0x9A70);
        _payoutNow(auditors[0], payout);
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, payout), 2);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, auditors[0]), 0);
    }

    function test_graceEpochCreditsLandInAuditedEpoch() public {
        _enterEpoch(EPOCH + 1, 1_000);
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, auditors[0]), 2, "keyed by the audited epoch");
        assertEq(rewards.recipientCredits(address(quorum), EPOCH + 1, auditors[0]), 0);
        assertEq(_verdict(), uint8(BAD));
    }

    function test_pausedRewardsNeverBlockVerdict() public {
        rewards.pause();
        _bad(auditors[0]);
        vm.expectEmit(true, true, false, true, address(quorum));
        emit AntseedActivityQuorumAudits.ObservationCredited(EPOCH, auditors[0], auditors[0], 2, 0);
        _bad(auditors[1]);
        assertEq(_verdict(), uint8(BAD), "a paused rewards contract changes nothing");
        assertEq(_credits(auditors[0]), 0);
    }

    function test_removedAuditNeverBlocksVerdict() public {
        rewards.setAudit(address(quorum), false, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        bytes32 channelId = keccak256("probe-refused");
        _probeChannel(channelId, 1e6);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        assertEq(_verdict(), uint8(GOOD));
        assertEq(_credits(auditors[0]), 0);
    }

    // ── GOOD probes ──────────────────────────────────────────────────

    function test_good_validProbe() public {
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 1e6);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        AntseedActivityQuorumAudits.CanaryVerdict memory stored = quorum.verdictAt(EPOCH, agentId);
        assertEq(uint8(stored.outcome), GOOD);
        assertEq(stored.evidenceHash, keccak256(abi.encode(channelId)));
        assertEq(quorum.liveEffect(agentId).sellerCapBps, BPS, "a GOOD has no effect");
        assertEq(policy.agentActiveMask(agentId), 0, "and marks nothing");
        assertTrue(quorum.usedProbeChannel(channelId));
        assertEq(_credits(auditors[0]), 1);
        assertEq(quorum.goodReports(quorum.observationKey(EPOCH, agentId)), 1);
    }

    function test_good_creditOnlyUntilRecorded() public {
        bytes32 first = keccak256("probe-a");
        bytes32 second = keccak256("probe-b");
        _probeChannel(first, 1e6);
        _probeChannel(second, 1e6);
        _good(auditors[0], _proof(auditors[0], first, buyerKey));
        _good(auditors[1], _proof(auditors[1], second, buyerKey));
        assertEq(_credits(auditors[0]), 1);
        assertEq(_credits(auditors[1]), 0, "a GOOD after the recorded one proves nothing new");
    }

    function test_good_probeReplayRejected() public {
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 1e6);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        bytes memory proof = _proof(auditors[1], channelId, buyerKey);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeChannelUsed.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
    }

    function test_good_dustRejected() public {
        bytes32 channelId = keccak256("dust");
        _probeChannel(channelId, 1e6 - 1);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeTooSmall.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
    }

    function test_good_signatureBindsAuditorBuyerAndEpoch() public {
        bytes32 channelId = keccak256("probe-sig");
        _probeChannel(channelId, 1e6);

        bytes memory wrongKey = _proof(auditors[0], channelId, 0xBAD);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", wrongKey);

        bytes memory otherAuditor = _proof(auditors[1], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", otherAuditor);

        bytes memory otherEpoch = _proofFor(EPOCH - 1, auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", otherEpoch);
    }

    function test_good_channelChecks() public {
        address auditor = auditors[0];
        bytes32 unknown = keccak256("unknown");
        bytes memory proof = _proof(auditor, unknown, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownChannel.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);

        bytes32 otherSeller = keccak256("other-seller");
        channels.setChannel(otherSeller, vm.addr(buyerKey), address(0x0DD), 1.2e6, block.timestamp);
        proof = _proof(auditor, otherSeller, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeWrongSeller.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);

        bytes32 stale = keccak256("stale");
        channels.setChannel(stale, vm.addr(buyerKey), seller, 1.2e6, policy.epochStartTime(EPOCH) - 1);
        proof = _proof(auditor, stale, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeOutsideEpoch.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
    }

    function test_good_graceProbeMustSettleInAuditedEpoch() public {
        _enterEpoch(EPOCH + 1, 1_000);
        bytes32 late = keccak256("settled-next-epoch");
        channels.setChannel(late, vm.addr(buyerKey), seller, 1.2e6, policy.epochStartTime(EPOCH + 1));
        bytes memory proof = _proof(auditors[0], late, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeOutsideEpoch.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);

        bytes32 inEpoch = keccak256("settled-in-epoch");
        channels.setChannel(inEpoch, vm.addr(buyerKey), seller, 1.2e6, policy.epochStartTime(EPOCH + 1) - 1);
        _good(auditors[0], _proof(auditors[0], inEpoch, buyerKey));
        assertEq(_verdict(), uint8(GOOD));
        assertEq(_credits(auditors[0]), 1);
    }

    function test_good_neverOverridesConfirmedBad() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        bytes32 channelId = keccak256("late-good");
        _probeChannel(channelId, 1e6);
        _good(auditors[2], _proof(auditors[2], channelId, buyerKey));
        assertEq(_verdict(), uint8(BAD));
        assertEq(_credits(auditors[2]), 0, "a GOOD after a confirmed BAD earns nothing");
    }

    function test_good_probeChannelMustBeCooperativelyClosed() public {
        bytes32 channelId = keccak256("probe-status");
        _probeChannel(channelId, 1e6);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        channels.setStatus(channelId, 3);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
        channels.setStatus(channelId, 1);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "", proof);
        channels.setStatus(channelId, 2);
        _good(auditors[0], proof);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(quorum.buyerPenaltyShareBps(), 10_000, "buyers are cut as much as the seller");
        assertEq(quorum.requiredBadReports(), 2);
        assertEq(quorum.requiredGoodReports(), 1);
        assertEq(quorum.minProbeSpend(), 1e6);
        assertEq(quorum.creditsPerObservation(), 1);
        assertEq(quorum.confirmedBadBonusCredits(), 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setQuorumParams(0, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setQuorumParams(2, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setQuorumParams(17, 1);
        quorum.setQuorumParams(3, 2);
        assertEq(quorum.requiredBadReports(), 3);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setMinProbeSpend(0);
        quorum.setCredits(0, 5);
        assertEq(quorum.creditsPerObservation(), 0);
        assertEq(quorum.confirmedBadBonusCredits(), 5);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        quorum.setQuorumParams(2, 1);
        vm.expectRevert();
        quorum.setCredits(1, 2);
        vm.stopPrank();
    }

    function test_badQuorum_higherRequirement() public {
        quorum.setQuorumParams(3, 1);
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(_verdict(), 0);
        _bad(auditors[2]);
        assertEq(_verdict(), uint8(BAD));
        assertEq(_credits(auditors[0]), 2);
        assertEq(_credits(auditors[2]), 2);
    }

    function test_good_loweredRequirementStillRecords() public {
        quorum.setQuorumParams(2, 2);
        bytes32 first = keccak256("probe-low-1");
        _probeChannel(first, 1e6);
        _good(auditors[0], _proof(auditors[0], first, buyerKey));
        assertEq(_verdict(), 0, "one of two GOODs");

        quorum.setQuorumParams(2, 1);
        bytes32 second = keccak256("probe-low-2");
        _probeChannel(second, 1e6);
        _good(auditors[1], _proof(auditors[1], second, buyerKey));
        assertEq(_verdict(), uint8(GOOD), "recorded past the new bar");
        assertTrue(quorum.goodRecorded(quorum.observationKey(EPOCH, agentId)));

        bytes32 third = keccak256("probe-low-3");
        _probeChannel(third, 1e6);
        bytes memory proof = _proof(auditors[2], third, buyerKey);
        _good(auditors[2], proof);
        assertEq(_credits(auditors[2]), 0, "a GOOD after the recorded one earns nothing");
    }

    function test_evidenceUriValidated() public {
        string[6] memory rejected = [
            "http://example.com/t",
            "ipfs://with space",
            "https://example.com/<script>",
            "javascript:alert(1)",
            "ipfs://",
            string(abi.encodePacked("ipfs://", new bytes(250)))
        ];
        vm.startPrank(auditors[0]);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(VerificationLib.InvalidUri.selector);
            quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, rejected[i], "");
        }
        vm.stopPrank();

        bytes32 channelId = keccak256("probe-uri");
        _probeChannel(channelId, 1e6);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(VerificationLib.InvalidUri.selector);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "https://x/\"", proof);
        vm.prank(auditors[0]);
        quorum.submitObservation(EPOCH, agentId, false, bytes32(0), "https://example.com/t", proof);
    }

    function test_agentZeroRejected() public {
        vm.prank(auditors[0]);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        quorum.submitObservation(EPOCH, 0, true, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_constructorRejectsNonContracts() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedActivityQuorumAudits(
            address(0x1234),
            address(policy),
            address(rewards),
            address(pools),
            address(channels),
            address(identity),
            address(this)
        );
    }

    // ── end to end ───────────────────────────────────────────────────

    function test_endToEnd_creditsClaimAfterHoldback() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        bytes32 channelId = keccak256("probe-e2e");
        _probeChannel(channelId, 1e6);
        _good(auditors[2], _proof(auditors[2], channelId, buyerKey));
        // BAD confirmed first: the GOOD earns nothing, so the two BAD reporters hold 2 credits each.
        assertEq(rewards.epochTotalCredits(address(quorum), EPOCH), 4);

        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        assertEq(rewards.auditBudget(address(quorum), EPOCH), 1_000e18, "10% share");

        _enterEpoch(EPOCH + 1, 1_000);
        assertFalse(rewards.isClaimable(EPOCH), "the grace epoch is still open");
        vm.expectRevert();
        rewards.claimAuditorReward(address(quorum), EPOCH, auditors[0]);

        _enterEpoch(EPOCH + 2, 0);
        assertFalse(rewards.isClaimable(EPOCH), "a full holdback epoch after the grace");
        _enterEpoch(EPOCH + 3, 0);
        assertTrue(rewards.isClaimable(EPOCH));
        uint256 paid = rewards.claimAuditorReward(address(quorum), EPOCH, auditors[0]);
        // Half the budget by credits, capped at the 20% recipient share; the rest goes to the reserve.
        assertEq(paid, 200e18);
        assertEq(gate.minted(auditors[0]), 200e18);
        assertEq(gate.minted(address(0x5E5E)), 300e18);
    }

    // ── review regressions ───────────────────────────────────────────

    /// @dev Rotating the payout recipient mid-epoch once let one key confirm a BAD alone.
    function test_payoutRotation_cannotMakeQuorumAlone() public {
        address rogue = auditors[0];
        _bad(rogue);
        vm.prank(rogue);
        registry.setPayoutRecipient(rogue, address(0xF00D));
        vm.prank(address(0xF00D));
        registry.acceptPayoutRecipient(rogue);
        assertEq(registry.payoutOfAt(rogue, EPOCH), rogue, "the recipient of a running epoch never moves");
        vm.prank(rogue);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
        assertFalse(quorum.badConfirmed(quorum.observationKey(EPOCH, agentId)));
        assertEq(quorum.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, address(0xF00D)), 0);
    }

    /// @dev E1: a key pointing its payout at an honest auditor once reported as that auditor and
    ///      locked it out of the quorum. Without the recipient's consent nothing moves.
    function test_e1_rogueCannotLockOutAnotherAuditor() public {
        address rogue = auditors[0];
        _enterEpoch(EPOCH - 1, 1_000);
        vm.prank(rogue);
        registry.setPayoutRecipient(rogue, auditors[1]);
        _enterEpoch(EPOCH, 1_000);
        assertEq(registry.payoutOfAt(rogue, EPOCH), rogue);
        bytes32 channelId = keccak256("probe-rogue");
        _probeChannel(channelId, 1e6);
        _good(rogue, _proof(rogue, channelId, buyerKey));
        assertTrue(quorum.canReport(EPOCH, agentId, auditors[1]), "the honest auditor can still report");
        _bad(auditors[1]);
        _bad(auditors[2]);
        assertTrue(quorum.badConfirmed(quorum.observationKey(EPOCH, agentId)));
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, auditors[1]), 2, "its own confirmation bonus only");
    }

    /// @dev A grace report counts under the audited epoch's recipient, even after a rotation.
    function test_payoutRotation_graceReportUsesAuditedEpochRecipient() public {
        _bad(auditors[0]);
        vm.prank(auditors[1]);
        registry.setPayoutRecipient(auditors[1], address(0xF00D));
        vm.prank(address(0xF00D));
        registry.acceptPayoutRecipient(auditors[1]);
        _enterEpoch(EPOCH + 1, 1_000);
        assertEq(registry.payoutOf(auditors[1]), address(0xF00D));
        _bad(auditors[1]);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, auditors[1]), 2);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, address(0xF00D)), 0);
        assertEq(
            uint8(quorum.observations(quorum.observationKey(EPOCH, agentId), auditors[1])),
            uint8(AntseedActivityQuorumAudits.CanaryOutcome.BAD),
            "recorded under the audited epoch's recipient"
        );
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedActivityQuorumAudits(
            address(otherRegistry),
            address(policy),
            address(rewards),
            address(pools),
            address(channels),
            address(identity),
            address(this)
        );
    }

    // ── module effects ───────────────────────────────────────────────

    function test_effect_badIsLiveForValidityEpochs() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(policy.agentActiveMask(agentId), uint16(1) << CANARY);
        IVerificationModule.Effect memory e = quorum.liveEffect(agentId);
        assertEq(e.sellerCapBps, 0);
        assertEq(e.buyerCapBps, 0, "buyers are zeroed with the seller");
        assertEq(e.flags, 7, "fault, no standing and probation");
        _enterEpoch(EPOCH + 1, 0);
        assertEq(quorum.liveEffect(agentId).sellerCapBps, 0, "still live in the next epoch");
        _enterEpoch(EPOCH + 2, 0);
        assertEq(quorum.liveEffect(agentId).sellerCapBps, BPS, "expired");
    }

    function test_effect_capsFixedWhenRecorded() public {
        quorum.setVerdictParams(2, 4, 5_000, 5_000);
        _bad(auditors[0]);
        _bad(auditors[1]);
        quorum.setVerdictParams(3, 4, 0, 10_000);
        IVerificationModule.Effect memory e = quorum.liveEffect(agentId);
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 7_500, "buyers take half the seller's cut");
        e = quorum.epochEffect(agentId, EPOCH);
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 7_500);
    }

    /// @dev F11: a 1-epoch verdict reported in the grace epoch would expire as it lands.
    function test_f11_validityAtLeastTwoEpochs() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setVerdictParams(1, 4, 0, 10_000);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setVerdictParams(53, 4, 0, 10_000);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setVerdictParams(2, 53, 0, 10_000);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setVerdictParams(2, 4, 10_001, 10_000);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setVerdictParams(2, 4, 0, 10_001);

        _enterEpoch(EPOCH + 1, 1_000);
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(quorum.liveEffect(agentId).sellerCapBps, 0, "a grace-epoch BAD is live when it lands");
    }

    function test_f6_epochEffectCutsClaim() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertTrue(quorum.verdictAt(EPOCH, agentId).beforeClaimable);
        assertEq(quorum.epochEffect(agentId, EPOCH).sellerCapBps, 0);
        assertEq(quorum.epochEffect(agentId, EPOCH + 1).sellerCapBps, BPS);
        assertEq(policy.agentClaimBps(agentId, EPOCH), 0);
    }

    function test_f6_clearVerdictKeepsFinalEpochs() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        _enterEpoch(EPOCH + 2, 0);
        quorum.clearVerdict(EPOCH, agentId);
        assertEq(uint8(quorum.latestBad(agentId).outcome), 0, "the live effect goes");
        assertEq(_verdict(), BAD, "a claimable epoch's record stays");
        assertEq(policy.agentClaimBps(agentId, EPOCH), 0);
    }

    function test_clearVerdictBeforeClaimable() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        quorum.clearVerdict(EPOCH, agentId);
        assertEq(_verdict(), 0);
        assertEq(quorum.liveEffect(agentId).sellerCapBps, BPS);
        assertEq(policy.agentClaimBps(agentId, EPOCH), BPS);
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH + 1));
    }

    function test_standing_badAboutPreviousEpochOrStillLive() public {
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH + 1));
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH), "never the audited epoch itself");
        assertTrue(quorum.disqualifiesStandingAt(agentId, EPOCH + 1));
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH + 2), "expired and not the previous epoch");
        assertFalse(quorum.disqualifiesStandingAt(agentId, 0));
    }

    /// @dev Option 3.5: a confirmed BAD puts the agent on the policy's shared probation and flags it.
    function test_probation_sharedInPolicy() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        AntseedVerificationPolicy.Probation memory p = policy.probationOf(agentId);
        assertEq(p.fromEpoch, EPOCH + 1);
        assertEq(p.untilEpoch, EPOCH + 2 + 4);
        assertTrue(policy.isOnProbation(EPOCH + 3, agentId));
        assertFalse(policy.isOnProbation(EPOCH, agentId));
        assertEq(
            quorum.liveEffect(agentId).flags & VerificationEffects.FLAG_PROBATION,
            VerificationEffects.FLAG_PROBATION,
            "a BAD carries the probation flag"
        );
        policy.clearProbation(agentId);
        assertFalse(policy.isOnProbation(EPOCH + 3, agentId));
    }

    /// @dev Option 3.5: an agent needs `minStakeForCanary` active stake in the audited epoch.
    function test_minStakeForCanary() public {
        pools.setFlatStake(agentId, 999e18);
        quorum.setMinStakeForCanary(1_000e18);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]));
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotEligible.selector);
        quorum.submitObservation(EPOCH, agentId, true, EVIDENCE, EVIDENCE_URI, "");
        pools.setFlatStake(agentId, 1_000e18);
        _bad(auditors[0]);
        assertEq(quorum.badReports(EPOCH, agentId), 1);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        quorum.setMinStakeForCanary(0);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        quorum.setMinStakeForCanary(1);
    }

    /// @dev Option 3.5: probe proofs follow a swapped channels contract.
    function test_setChannels() public {
        MockActivityChannels next = new MockActivityChannels();
        quorum.setChannels(address(next));
        assertEq(address(quorum.channels()), address(next));
        bytes32 channelId = keccak256("probe-on-new-channels");
        next.setChannel(channelId, vm.addr(buyerKey), seller, 1e6, block.timestamp);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        assertEq(quorum.goodReports(quorum.observationKey(EPOCH, agentId)), 1);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        quorum.setChannels(address(0x1234));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        quorum.setChannels(address(next));
    }

    /// @dev Option 3.5: the module moves to another policy on the same clock, and only such a one.
    function test_setPolicy() public {
        AntseedVerificationPolicy next =
            new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(this));
        quorum.setPolicy(address(next));
        assertEq(address(quorum.policy()), address(next));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        quorum.setPolicy(address(policy));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        quorum.setPolicy(address(0x1234));
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        MockActivityAccounting otherAccounting = new MockActivityAccounting();
        otherAccounting.setEmissionsGate(address(otherGate));
        AntseedVerificationPolicy foreign =
            new AntseedVerificationPolicy(address(otherGate), address(otherAccounting), address(pools), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        quorum.setPolicy(address(foreign));
    }

    function test_canReportFalseAfterReporting() public {
        _bad(auditors[0]);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]));
    }

    /// @dev M-02: a BAD from a key suspended before the quorum completed never counts or earns.
    function test_m02_suspendedReporterNeverCompletesQuorum() public {
        _bad(auditors[0]);
        registry.setSuspended(auditors[0], true);
        _bad(auditors[1]);
        assertEq(_verdict(), 0, "the suspended key's BAD no longer counts");
        _bad(auditors[2]);
        assertEq(_verdict(), BAD);
        assertEq(_credits(auditors[0]), 0);
        assertEq(_credits(auditors[1]), 2);
        assertEq(_credits(auditors[2]), 2);
    }

    /// @dev L-01: lowering `validityEpochs` never hides a BAD that is still live from standing.
    function test_l01_loweredValidityStillCostsStanding() public {
        quorum.setVerdictParams(4, 4, 0, 10_000);
        _bad(auditors[0]);
        _bad(auditors[1]);
        quorum.setVerdictParams(2, 4, 0, 10_000);
        assertEq(quorum.maxValidityEpochsUsed(), 4);
        assertTrue(quorum.disqualifiesStandingAt(agentId, EPOCH + 3), "live until EPOCH + 4");
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH + 4));
    }

    /// @dev L-04: a verdict cleared after its epoch is final keeps its claim cut, not its standing cost.
    function test_l04_clearAfterFinalRestoresStanding() public {
        quorum.setVerdictParams(3, 4, 0, 10_000);
        _bad(auditors[0]);
        _bad(auditors[1]);
        _enterEpoch(EPOCH + 2, 0);
        assertTrue(policy.claimableAt(EPOCH));
        assertTrue(quorum.disqualifiesStandingAt(agentId, EPOCH + 2));
        quorum.clearVerdict(EPOCH, agentId);
        assertFalse(quorum.disqualifiesStandingAt(agentId, EPOCH + 2));
        assertTrue(quorum.verdictAt(EPOCH, agentId).cleared);
        assertEq(policy.agentClaimBps(agentId, EPOCH), 0, "a final epoch keeps its claim cut");
    }
}
