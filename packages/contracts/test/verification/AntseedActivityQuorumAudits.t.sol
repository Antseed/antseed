// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import { IAntseedVerificationResultsV2 } from "../../interfaces/IAntseedVerificationResultsV2.sol";
import { AntseedActivityQuorumAudits } from "../../verification/AntseedActivityQuorumAudits.sol";
import { MockActivityChannels } from "../mocks/MockActivity.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedActivityQuorumAuditsTest is ActivityTestBase {
    uint8 private constant CANARY = 0;
    uint8 private constant STATE_MODULE = 1;
    uint256 private constant EPOCH = 5;
    bytes32 private constant SERVICE = keccak256("example-service");
    bytes32 private constant EVIDENCE = keccak256("transcript");
    string private constant EVIDENCE_URI = "ipfs://example-transcript";

    IAntseedVerificationResultsV2.VerdictKind private constant GOOD = IAntseedVerificationResultsV2.VerdictKind.GOOD;
    IAntseedVerificationResultsV2.VerdictKind private constant BAD = IAntseedVerificationResultsV2.VerdictKind.BAD;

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
        _deployResults();
        identity = new MockERC8004Registry();
        channels = new MockActivityChannels();
        _enterEpoch(EPOCH - 1, 1_000);

        quorum = new AntseedActivityQuorumAudits(
            address(registry),
            address(results),
            address(rewards),
            address(pools),
            address(channels),
            address(identity),
            address(this)
        );
        rewards.setAudit(address(quorum), true);
        rewards.setAuditShareBps(address(quorum), 1_000);
        rewards.setRewardsStartEpoch(address(quorum), 0);

        roleQuorum = registry.ROLE_ACTIVITY_QUORUM();
        for (uint256 i; i < 4; ++i) {
            auditors.push(address(uint160(0xA0D170 + i)));
            _addAuditor(auditors[i], roleQuorum);
        }

        IAntseedVerificationResultsV2.ModuleConfig memory canary =
            _module(IAntseedVerificationResultsV2.AuditKind.QUORUM, address(quorum));
        canary.zeroesSellerOnBad = true;
        canary.zeroesCaptiveBuyerOnBad = true;
        canary.validityEpochs = 1;
        results.setModule(CANARY, canary);
        results.setModule(STATE_MODULE, _module(IAntseedVerificationResultsV2.AuditKind.STATE, address(quorum)));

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
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function _bad(address auditor) private {
        vm.prank(auditor);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function _credits(address auditor) private view returns (uint256) {
        return rewards.recipientCredits(address(quorum), EPOCH, registry.payoutOf(auditor));
    }

    function _verdict() private view returns (uint8) {
        return uint8(results.verdictAt(EPOCH, agentId, CANARY).verdict);
    }

    // ── admission ────────────────────────────────────────────────────

    function test_admission_needsQuorumRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        address kbfOnly = address(0xCBF);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        _bad(auditors[3]);
        assertEq(quorum.badReports(EPOCH, agentId, CANARY), 1, "any quorum auditor may report");
    }

    function test_admission_roleChangesApplyNextEpoch() public {
        address newcomer = address(0xC0DE);
        registry.setAuditorRoles(newcomer, roleQuorum);
        assertFalse(quorum.canReport(EPOCH, agentId, newcomer));
        vm.prank(newcomer);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        _enterEpoch(EPOCH + 1, 1_000);
        assertTrue(quorum.canReport(EPOCH + 1, agentId, newcomer));
        assertFalse(quorum.canReport(EPOCH, agentId, newcomer), "grace reports need the role in the audited epoch");
    }

    function test_admission_suspensionStopsAtOnce() public {
        registry.setSuspended(auditors[0], true);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[0]));
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAuditor.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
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
        vm.expectRevert(AntseedActivityQuorumAudits.SelfAudit.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        // An enclave key paying out to the seller's owner audits its own seller too.
        registry.setPayoutRecipient(auditors[1], sellerOwner);
        assertFalse(quorum.canReport(EPOCH, agentId, auditors[1]));
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.SelfAudit.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_submit_validation() public {
        address auditor = auditors[0];
        vm.startPrank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.NotQuorumModule.selector);
        quorum.submitObservation(EPOCH, agentId, STATE_MODULE, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.NotQuorumModule.selector);
        quorum.submitObservation(EPOCH, agentId, 9, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidVerdict.selector);
        quorum.submitObservation(
            EPOCH,
            agentId,
            CANARY,
            IAntseedVerificationResultsV2.VerdictKind.EVIDENCE,
            SERVICE,
            EVIDENCE,
            EVIDENCE_URI,
            ""
        );
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, bytes32(0), EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownAgent.selector);
        quorum.submitObservation(EPOCH, 999, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.MissingEvidence.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, bytes32(0), EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.MissingEvidence.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, "", "");
        vm.stopPrank();
    }

    function test_submit_disabledModuleRejected() public {
        results.setModuleEnabled(CANARY, false);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotQuorumModule.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_needsActiveStake() public {
        pools.setFlatStake(agentId, 0);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.NotEligible.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_zeroedSellerStaysAuditable() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertTrue(results.verificationAssessment(agentId).zeroesSeller);
        _bad(auditors[2]);
        assertEq(quorum.badReports(EPOCH, agentId, CANARY), 3, "stake, not points, decides eligibility");
    }

    function test_submit_epochWindow() public {
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH + 1, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        _enterEpoch(EPOCH + 2, 0);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_oncePerAuditor() public {
        _bad(auditors[0]);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_oncePerPayoutRecipient() public {
        address operator = address(0x0FE7);
        registry.setPayoutRecipient(auditors[0], operator);
        registry.setPayoutRecipient(auditors[1], operator);
        _bad(auditors[0]);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        assertEq(_verdict(), 0, "one operator's two keys are one report");
    }

    // ── BAD quorum ───────────────────────────────────────────────────

    function test_badQuorum_twoReportersAndConfirmationBonus() public {
        _bad(auditors[0]);
        assertEq(_verdict(), 0, "one report is not a quorum");
        assertEq(_credits(auditors[0]), 0, "an unconfirmed BAD earns nothing");
        assertEq(quorum.badReports(EPOCH, agentId, CANARY), 1);

        _bad(auditors[1]);
        assertEq(_verdict(), uint8(BAD), "recorded mid-epoch");
        IAntseedVerificationResultsV2.VerificationAssessment memory a = results.verificationAssessment(agentId);
        assertTrue(a.hasActivityBad);
        assertTrue(a.zeroesSeller, "zeroed at once");
        assertEq(_credits(auditors[0]), 2, "2x credit for the confirmed BAD");
        assertEq(_credits(auditors[1]), 2);

        _bad(auditors[2]);
        assertEq(_credits(auditors[2]), 0, "repeating a BAD already on chain earns nothing");
        assertEq(_credits(auditors[0]), 2, "earlier reporters keep their bonus");
        assertTrue(quorum.badConfirmed(quorum.observationKey(EPOCH, agentId, CANARY)));
        assertEq(rewards.epochTotalCredits(address(quorum), EPOCH), 4);
    }

    function test_badQuorum_bonusPaidToEachReportersPayoutRecipient() public {
        address payout = address(0x9A70);
        registry.setPayoutRecipient(auditors[0], payout);
        _bad(auditors[0]);
        _bad(auditors[1]);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, payout), 2);
        assertEq(rewards.recipientCredits(address(quorum), EPOCH, auditors[0]), 0);
    }

    function test_activityOnly_modelScopeUntouched() public {
        bytes32 channelId = keccak256("probe");
        _probeChannel(channelId, 60_000);
        bytes memory proof = _proof(auditors[2], channelId, buyerKey);

        vm.expectCall(address(results), abi.encodeWithSelector(results.recordModelVerdict.selector), 0);
        _bad(auditors[0]);
        _bad(auditors[1]);
        _good(auditors[2], proof);

        (uint32 same, uint32 diff) = results.modelStatus(agentId);
        assertEq(same, 0);
        assertEq(diff, 0);
        assertFalse(results.isModelVerified(agentId));
        assertEq(uint8(results.liveModelVerdict(agentId, SERVICE)), 0);
        assertEq(rewards.epochTotalCredits(address(quorum), EPOCH), 4, "BAD bonus 2 + 2, the late GOOD earns nothing");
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
        rewards.setAudit(address(quorum), false);
        bytes32 channelId = keccak256("probe-refused");
        _probeChannel(channelId, 50_000);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        assertEq(_verdict(), uint8(GOOD));
        assertEq(_credits(auditors[0]), 0);
    }

    // ── GOOD probes ──────────────────────────────────────────────────

    function test_good_validProbe() public {
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 50_000);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        IAntseedVerificationResultsV2.StoredVerdict memory stored = results.verdictAt(EPOCH, agentId, CANARY);
        assertEq(uint8(stored.verdict), uint8(GOOD));
        assertEq(stored.tier, 1);
        assertTrue(quorum.usedProbeChannel(channelId));
        assertEq(_credits(auditors[0]), 1);
        assertEq(quorum.goodReports(quorum.observationKey(EPOCH, agentId, CANARY)), 1);
    }

    function test_good_creditOnlyUntilRecorded() public {
        bytes32 first = keccak256("probe-a");
        bytes32 second = keccak256("probe-b");
        _probeChannel(first, 50_000);
        _probeChannel(second, 50_000);
        _good(auditors[0], _proof(auditors[0], first, buyerKey));
        _good(auditors[1], _proof(auditors[1], second, buyerKey));
        assertEq(_credits(auditors[0]), 1);
        assertEq(_credits(auditors[1]), 0, "a GOOD after the recorded one proves nothing new");
    }

    function test_good_probeReplayRejected() public {
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 50_000);
        _good(auditors[0], _proof(auditors[0], channelId, buyerKey));
        bytes memory proof = _proof(auditors[1], channelId, buyerKey);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeChannelUsed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_dustRejected() public {
        bytes32 channelId = keccak256("dust");
        _probeChannel(channelId, 49_999);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeTooSmall.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_signatureBindsAuditorBuyerAndEpoch() public {
        bytes32 channelId = keccak256("probe-sig");
        _probeChannel(channelId, 50_000);

        bytes memory wrongKey = _proof(auditors[0], channelId, 0xBAD);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", wrongKey);

        bytes memory otherAuditor = _proof(auditors[1], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", otherAuditor);

        bytes memory otherEpoch = _proofFor(EPOCH - 1, auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", otherEpoch);
    }

    function test_good_channelChecks() public {
        address auditor = auditors[0];
        bytes32 unknown = keccak256("unknown");
        bytes memory proof = _proof(auditor, unknown, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownChannel.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);

        bytes32 otherSeller = keccak256("other-seller");
        channels.setChannel(otherSeller, vm.addr(buyerKey), address(0x0DD), 60_000, block.timestamp);
        proof = _proof(auditor, otherSeller, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeWrongSeller.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);

        bytes32 stale = keccak256("stale");
        channels.setChannel(stale, vm.addr(buyerKey), seller, 60_000, results.epochStartTime(EPOCH) - 1);
        proof = _proof(auditor, stale, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeOutsideEpoch.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_graceProbeMustSettleInAuditedEpoch() public {
        _enterEpoch(EPOCH + 1, 1_000);
        bytes32 late = keccak256("settled-next-epoch");
        channels.setChannel(late, vm.addr(buyerKey), seller, 60_000, results.epochStartTime(EPOCH + 1));
        bytes memory proof = _proof(auditors[0], late, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeOutsideEpoch.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);

        bytes32 inEpoch = keccak256("settled-in-epoch");
        channels.setChannel(inEpoch, vm.addr(buyerKey), seller, 60_000, results.epochStartTime(EPOCH + 1) - 1);
        _good(auditors[0], _proof(auditors[0], inEpoch, buyerKey));
        assertEq(_verdict(), uint8(GOOD));
        assertEq(_credits(auditors[0]), 1);
    }

    function test_good_neverOverridesConfirmedBad() public {
        _bad(auditors[0]);
        _bad(auditors[1]);
        bytes32 channelId = keccak256("late-good");
        _probeChannel(channelId, 50_000);
        _good(auditors[2], _proof(auditors[2], channelId, buyerKey));
        assertEq(_verdict(), uint8(BAD));
        assertEq(_credits(auditors[2]), 0, "a GOOD after a confirmed BAD earns nothing");
    }

    function test_good_probeChannelMustBeCooperativelyClosed() public {
        bytes32 channelId = keccak256("probe-status");
        _probeChannel(channelId, 50_000);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        channels.setStatus(channelId, 3);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
        channels.setStatus(channelId, 1);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
        channels.setStatus(channelId, 2);
        _good(auditors[0], proof);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(quorum.requiredBadReports(), 2);
        assertEq(quorum.requiredGoodReports(), 1);
        assertEq(quorum.minProbeSpend(), 50_000);
        assertEq(quorum.creditsPerObservation(), 1);
        assertEq(quorum.confirmedBadBonusCredits(), 2);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setQuorumParams(0, 1);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setQuorumParams(2, 0);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setQuorumParams(17, 1);
        quorum.setQuorumParams(3, 2);
        assertEq(quorum.requiredBadReports(), 3);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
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
        _probeChannel(first, 50_000);
        _good(auditors[0], _proof(auditors[0], first, buyerKey));
        assertEq(_verdict(), 0, "one of two GOODs");

        quorum.setQuorumParams(2, 1);
        bytes32 second = keccak256("probe-low-2");
        _probeChannel(second, 50_000);
        _good(auditors[1], _proof(auditors[1], second, buyerKey));
        assertEq(_verdict(), uint8(GOOD), "recorded past the new bar");
        assertTrue(quorum.goodRecorded(quorum.observationKey(EPOCH, agentId, CANARY)));

        bytes32 third = keccak256("probe-low-3");
        _probeChannel(third, 50_000);
        bytes memory proof = _proof(auditors[2], third, buyerKey);
        vm.expectCall(address(results), abi.encodeWithSelector(results.recordActivityVerdict.selector), 0);
        _good(auditors[2], proof);
    }

    function test_evidenceUriValidated() public {
        string[6] memory rejected = [
            "http://example.com/t",
            "ipfs://with space",
            "https://example.com/<script>",
            "javascript:alert(1)",
            "ipfs://",
            string(abi.encodePacked("ipfs://", new bytes(194)))
        ];
        vm.startPrank(auditors[0]);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(AntseedActivityQuorumAudits.InvalidEvidenceUri.selector);
            quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, rejected[i], "");
        }
        vm.stopPrank();

        bytes32 channelId = keccak256("probe-uri");
        _probeChannel(channelId, 50_000);
        bytes memory proof = _proof(auditors[0], channelId, buyerKey);
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidEvidenceUri.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "https://x/\"", proof);
        vm.prank(auditors[0]);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "https://example.com/t", proof);
    }

    function test_agentZeroRejected() public {
        vm.prank(auditors[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownAgent.selector);
        quorum.submitObservation(EPOCH, 0, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_constructorRejectsNonContracts() public {
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidAddress.selector);
        new AntseedActivityQuorumAudits(
            address(0x1234),
            address(results),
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
        _probeChannel(channelId, 50_000);
        _good(auditors[2], _proof(auditors[2], channelId, buyerKey));
        // BAD confirmed first: the GOOD earns nothing, so the two BAD reporters hold 2 credits each.
        assertEq(rewards.epochTotalCredits(address(quorum), EPOCH), 4);

        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        assertEq(rewards.auditBudget(address(quorum), EPOCH), 1_000e18, "10% share");

        _enterEpoch(EPOCH + 1, 1_000);
        assertFalse(rewards.isClaimable(EPOCH), "the grace epoch is still open");
        vm.prank(auditors[0]);
        vm.expectRevert();
        rewards.claimAuditorReward(address(quorum), EPOCH);

        _enterEpoch(EPOCH + 2, 0);
        assertTrue(rewards.isClaimable(EPOCH));
        vm.prank(auditors[0]);
        uint256 paid = rewards.claimAuditorReward(address(quorum), EPOCH);
        // Half the budget by credits, capped at the 20% recipient share; the rest goes to the reserve.
        assertEq(paid, 200e18);
        assertEq(gate.minted(auditors[0]), 200e18);
        assertEq(gate.minted(address(0x5E5E)), 300e18);
    }
}
