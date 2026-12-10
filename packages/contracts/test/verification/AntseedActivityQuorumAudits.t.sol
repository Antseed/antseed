// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import { IAntseedActivityStore } from "../../interfaces/IAntseedActivityStore.sol";
import { IAntseedVerificationResults } from "../../interfaces/IAntseedVerificationResults.sol";
import { AntseedActivityQuorumAudits } from "../../verification/AntseedActivityQuorumAudits.sol";
import { AntseedVerificationResults } from "../../verification/AntseedVerificationResults.sol";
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

    IAntseedActivityStore.VerdictKind private constant GOOD = IAntseedActivityStore.VerdictKind.GOOD;
    IAntseedActivityStore.VerdictKind private constant BAD = IAntseedActivityStore.VerdictKind.BAD;

    AntseedVerificationResults private results;
    MockERC8004Registry private identity;
    MockActivityChannels private channels;
    AntseedActivityQuorumAudits private quorum;

    address private sellerOwner = address(0x0A11);
    address private seller = address(0x5E11);
    uint256 private agentId;
    uint256 private buyerKey = 0xB0B;
    address[] private roster;

    function setUp() public {
        _deployStore();
        identity = new MockERC8004Registry();
        channels = new MockActivityChannels();
        _enterEpoch(EPOCH - 1, 1_000);
        results = new AntseedVerificationResults(address(gate));

        quorum = _deployQuorum();
        for (uint256 i; i < 6; ++i) {
            roster.push(address(uint160(0xA0D170 + i)));
            quorum.setAuditor(roster[i], true);
        }

        IAntseedActivityStore.ModuleConfig memory canary =
            _module(IAntseedActivityStore.AuditKind.QUORUM, address(quorum));
        canary.zeroesSellerOnBad = true;
        canary.zeroesCaptiveBuyerOnBad = true;
        canary.validityEpochs = 1;
        store.setModule(CANARY, canary);
        store.setModule(STATE_MODULE, _module(IAntseedActivityStore.AuditKind.STATE, address(quorum)));

        vm.prank(sellerOwner);
        agentId = identity.register();
        pools.setSeller(seller, agentId);
        pools.setFlatStake(agentId, 1);

        _enterEpoch(EPOCH, 1_000);
        _recordBoundary(EPOCH);
    }

    function _deployQuorum() private returns (AntseedActivityQuorumAudits q) {
        q = new AntseedActivityQuorumAudits(
            address(store), address(results), address(pools), address(channels), address(identity), address(this)
        );
        results.setAudit(address(q), true);
        results.setAuditShareBps(address(q), 1_000);
        results.setRewardsStartEpoch(address(q), 0);
    }

    // ── helpers ──────────────────────────────────────────────────────

    function _assigned() private view returns (address[] memory) {
        return quorum.assignedAuditors(EPOCH, agentId, CANARY);
    }

    function _standby() private view returns (address[] memory) {
        return quorum.standbyAuditors(EPOCH, agentId, CANARY);
    }

    function _unpicked() private view returns (address) {
        address[] memory a = _assigned();
        address[] memory s = _standby();
        for (uint256 i; i < roster.length; ++i) {
            bool picked;
            for (uint256 j; j < a.length; ++j) {
                if (a[j] == roster[i]) picked = true;
            }
            for (uint256 j; j < s.length; ++j) {
                if (s[j] == roster[i]) picked = true;
            }
            if (!picked) return roster[i];
        }
        return address(0);
    }

    /// @dev Build proofs before `vm.prank`: `probeMessageHash` is an external call and would use the prank.
    function _proof(AntseedActivityQuorumAudits q, address auditor, bytes32 channelId, uint256 key)
        private
        view
        returns (bytes memory)
    {
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(q.probeMessageHash(EPOCH, auditor, agentId, channelId));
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
        return results.auditorEpochCredits(address(quorum), gate.currentEpoch(), auditor);
    }

    // ── roster ───────────────────────────────────────────────────────

    function test_roster_changesApplyNextEpoch() public {
        address newcomer = address(0xC0DE);
        quorum.setAuditor(newcomer, true);
        quorum.setAuditor(roster[0], false);
        address[] memory current = quorum.auditorSetAt(EPOCH);
        address[] memory next = quorum.auditorSetAt(EPOCH + 1);
        assertEq(current.length, 6, "this epoch's set never moves");
        assertEq(current[0], roster[0]);
        assertEq(next.length, 6);
        assertFalse(quorum.isApprovedAt(roster[0], EPOCH + 1));
        assertTrue(quorum.isApprovedAt(newcomer, EPOCH + 1));
        assertFalse(quorum.isApprovedAt(newcomer, EPOCH));
        assertEq(quorum.auditorSetAt(EPOCH - 1).length, 0, "added at epoch 4, effective from 5");
    }

    function test_roster_onlyOwnerAndValidation() public {
        vm.prank(address(0xBAD));
        vm.expectRevert();
        quorum.setAuditor(address(0xC0DE), true);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidAddress.selector);
        quorum.setAuditor(address(0), true);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setAuditor(address(0xC0DE), false);
    }

    // ── assignment ───────────────────────────────────────────────────

    function test_assignment_seededByEpochStartBlock() public {
        vm.expectRevert(abi.encodeWithSelector(AntseedActivityQuorumAudits.EpochSeedMissing.selector, EPOCH + 1));
        quorum.assignedAuditors(EPOCH + 1, agentId, CANARY);

        address[] memory a = _assigned();
        assertEq(a.length, 3);
        assertTrue(a[0] != a[1] && a[1] != a[2] && a[0] != a[2], "unique");
        address[] memory again = _assigned();
        for (uint256 i; i < 3; ++i) {
            assertEq(a[i], again[i], "deterministic");
        }
        assertEq(_standby().length, 2);

        bool differs;
        for (uint256 other = agentId + 1; other < agentId + 12 && !differs; ++other) {
            address[] memory b = quorum.assignedAuditors(EPOCH, other, CANARY);
            for (uint256 i; i < 3; ++i) {
                if (a[i] != b[i]) differs = true;
            }
        }
        assertTrue(differs, "the seed mixes in the agent");
    }

    function test_assignment_fewerAuditorsThanQuorum() public {
        _enterEpoch(EPOCH - 1, 1_000);
        AntseedActivityQuorumAudits small = _deployQuorum();
        small.setAuditor(address(0xA1), true);
        small.setAuditor(address(0xA2), true);
        _enterEpoch(EPOCH, 1_000);
        address[] memory a = small.assignedAuditors(EPOCH, agentId, CANARY);
        assertEq(a.length, 2, "min(quorumSize, auditors)");
        assertTrue(a[0] != a[1]);
        assertEq(small.standbyAuditors(EPOCH, agentId, CANARY).length, 0);
    }

    function test_handover_approvedStandbysOnly() public {
        address[] memory s = _standby();
        address outsider = _unpicked();
        address[] memory a = _assigned();

        _enterEpoch(EPOCH, 1_000);
        assertTrue(quorum.canReport(EPOCH, agentId, CANARY, a[0]));
        assertFalse(quorum.canReport(EPOCH, agentId, CANARY, s[0]), "Q1: assigned only");
        assertEq(quorum.activeStandbyCount(EPOCH), 0);

        _enterEpoch(EPOCH, 6_000);
        assertTrue(quorum.canReport(EPOCH, agentId, CANARY, s[0]), "Q3: first standby");
        assertFalse(quorum.canReport(EPOCH, agentId, CANARY, s[1]));

        _enterEpoch(EPOCH, 8_000);
        assertTrue(quorum.canReport(EPOCH, agentId, CANARY, s[1]), "Q4: second standby");
        assertFalse(quorum.canReport(EPOCH, agentId, CANARY, outsider), "never an unpicked auditor");
        assertFalse(quorum.canReport(EPOCH, agentId, CANARY, address(0xE0A)), "never an unapproved address");

        _enterEpoch(EPOCH + 1, 1_000);
        assertTrue(quorum.canReport(EPOCH, agentId, CANARY, s[1]), "grace epoch keeps both standbys");
        assertFalse(quorum.canReport(EPOCH, agentId, CANARY, outsider));
    }

    function test_submit_rejectsUnassigned() public {
        address outsider = _unpicked();
        vm.prank(outsider);
        vm.expectRevert(AntseedActivityQuorumAudits.NotAssigned.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedActivityQuorumAudits.NotAssigned.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_selfAuditGuard() public {
        _enterEpoch(EPOCH - 1, 1_000);
        AntseedActivityQuorumAudits own = _deployQuorum();
        own.setAuditor(sellerOwner, true);
        own.setAuditor(address(0xA1), true);
        own.setAuditor(address(0xA2), true);
        IAntseedActivityStore.ModuleConfig memory canary = store.moduleConfig(CANARY);
        canary.submitter = address(own);
        store.setModule(CANARY, canary);
        _enterEpoch(EPOCH, 1_000);
        vm.prank(sellerOwner);
        vm.expectRevert(AntseedActivityQuorumAudits.SelfAudit.selector);
        own.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    // ── validation ───────────────────────────────────────────────────

    function test_submit_validation() public {
        address auditor = _assigned()[0];
        vm.startPrank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.NotQuorumModule.selector);
        quorum.submitObservation(EPOCH, agentId, STATE_MODULE, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidVerdict.selector);
        quorum.submitObservation(
            EPOCH, agentId, CANARY, IAntseedActivityStore.VerdictKind.EVIDENCE, SERVICE, EVIDENCE, EVIDENCE_URI, ""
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

    function test_submit_needsActiveStake() public {
        pools.setFlatStake(agentId, 0);
        address auditor = _assigned()[0];
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.NotEligible.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_zeroedSellerStaysAuditable() public {
        address[] memory a = _assigned();
        _bad(a[0]);
        _bad(a[1]);
        (uint16 sellerBps,) = store.activityMultiplierBps(agentId, false);
        assertEq(sellerBps, 0);
        _bad(a[2]);
        assertEq(quorum.badReports(EPOCH, agentId, CANARY), 3, "stake, not points, decides eligibility");
    }

    function test_submit_epochWindow() public {
        address auditor = _assigned()[0];
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH + 1, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");

        _enterEpoch(EPOCH + 2, 0);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.EpochClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_submit_oncePerAuditor() public {
        address auditor = _assigned()[0];
        _bad(auditor);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.AlreadyObserved.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    // ── BAD quorum ───────────────────────────────────────────────────

    function test_badQuorum_twoOfThreeAndConfirmationBonus() public {
        address[] memory a = _assigned();
        _bad(a[0]);
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), 0, "one report is not a quorum");
        assertEq(_credits(a[0]), 0, "an unconfirmed BAD earns nothing");
        assertEq(quorum.badReports(EPOCH, agentId, CANARY), 1);

        _bad(a[1]);
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), uint8(BAD), "recorded mid-epoch");
        (uint16 sellerBps,) = store.activityMultiplierBps(agentId, false);
        assertEq(sellerBps, 0, "zeroed at once");
        assertEq(_credits(a[0]), 2, "2x credit for the confirmed BAD");
        assertEq(_credits(a[1]), 2);

        _bad(a[2]);
        assertEq(_credits(a[2]), 0, "repeating a BAD already on chain earns nothing");
        assertEq(_credits(a[0]), 2, "earlier reporters keep their bonus");
        assertTrue(quorum.badConfirmed(quorum.observationKey(EPOCH, agentId, CANARY)));
    }

    function test_creditOnly_resultsVerdictsUntouched() public {
        address[] memory a = _assigned();
        IAntseedVerificationResults.AgentStatus memory before = results.agentStatus(agentId);
        bytes32 channelId = keccak256("probe");
        _probeChannel(channelId, 60_000);
        bytes memory proof = _proof(quorum, a[2], channelId, buyerKey);

        vm.expectCall(address(results), abi.encodeWithSelector(IAntseedVerificationResults.record.selector), 0);
        _bad(a[0]);
        _bad(a[1]);
        _good(a[2], proof);

        IAntseedVerificationResults.AgentStatus memory afterStatus = results.agentStatus(agentId);
        assertEq(afterStatus.verifiedCount, before.verifiedCount);
        assertEq(afterStatus.diffCount, before.diffCount);
        assertFalse(results.isVerified(agentId));
        assertEq(uint8(results.liveVerdict(agentId, SERVICE)), 0);
        assertEq(results.epochCredits(address(quorum), EPOCH), 5, "credits only: 2 + 2 + 1");
    }

    function test_graceEpochCreditsLandInCurrentEpoch() public {
        address[] memory a = _assigned();
        _enterEpoch(EPOCH + 1, 1_000);
        _bad(a[0]);
        _bad(a[1]);
        assertEq(results.auditorEpochCredits(address(quorum), EPOCH + 1, a[0]), 2);
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), uint8(BAD));
    }

    // ── GOOD probes ──────────────────────────────────────────────────

    function test_good_validProbe() public {
        address auditor = _assigned()[0];
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 50_000);
        _good(auditor, _proof(quorum, auditor, channelId, buyerKey));
        IAntseedActivityStore.StoredVerdict memory stored = store.verdictAt(EPOCH, agentId, CANARY);
        assertEq(uint8(stored.verdict), uint8(GOOD));
        assertEq(stored.tier, 1);
        assertTrue(quorum.usedProbeChannel(channelId));
        assertEq(_credits(auditor), 1);
    }

    function test_good_probeReplayRejected() public {
        address[] memory a = _assigned();
        bytes32 channelId = keccak256("probe-1");
        _probeChannel(channelId, 50_000);
        _good(a[0], _proof(quorum, a[0], channelId, buyerKey));
        bytes memory proof = _proof(quorum, a[1], channelId, buyerKey);
        vm.prank(a[1]);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeChannelUsed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_dustRejected() public {
        address auditor = _assigned()[0];
        bytes32 channelId = keccak256("dust");
        _probeChannel(channelId, 49_999);
        bytes memory proof = _proof(quorum, auditor, channelId, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeTooSmall.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_signatureBindsAuditorAndBuyer() public {
        address[] memory a = _assigned();
        bytes32 channelId = keccak256("probe-sig");
        _probeChannel(channelId, 50_000);

        bytes memory wrongKey = _proof(quorum, a[0], channelId, 0xBAD);
        vm.prank(a[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", wrongKey);

        bytes memory otherAuditor = _proof(quorum, a[1], channelId, buyerKey);
        vm.prank(a[0]);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidProbeSignature.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", otherAuditor);
    }

    function test_good_channelChecks() public {
        address auditor = _assigned()[0];
        bytes32 unknown = keccak256("unknown");
        bytes memory proof = _proof(quorum, auditor, unknown, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownChannel.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);

        bytes32 otherSeller = keccak256("other-seller");
        channels.setChannel(otherSeller, vm.addr(buyerKey), address(0x0DD), 60_000, block.timestamp);
        proof = _proof(quorum, auditor, otherSeller, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeWrongSeller.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);

        bytes32 stale = keccak256("stale");
        channels.setChannel(stale, vm.addr(buyerKey), seller, 60_000, store.epochStartTime(EPOCH) - 1);
        proof = _proof(quorum, auditor, stale, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeOutsideEpoch.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
    }

    function test_good_neverOverridesConfirmedBad() public {
        address[] memory a = _assigned();
        _bad(a[0]);
        _bad(a[1]);
        bytes32 channelId = keccak256("late-good");
        _probeChannel(channelId, 50_000);
        _good(a[2], _proof(quorum, a[2], channelId, buyerKey));
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), uint8(BAD));
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        assertEq(quorum.quorumSize(), 3);
        assertEq(quorum.requiredBadReports(), 2);
        assertEq(quorum.minProbeSpend(), 50_000);
        assertEq(quorum.creditsPerObservation(), 1);
        assertEq(quorum.confirmedBadBonusCredits(), 2);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setQuorumParams(3, 4, 1);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setQuorumParams(0, 0, 0);
        quorum.setQuorumParams(5, 3, 1);
        assertEq(_assigned().length, 5);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidValue.selector);
        quorum.setMinProbeSpend(0);
    }

    // ── review regressions ───────────────────────────────────────────

    function test_good_loweredRequirementStillRecords() public {
        quorum.setQuorumParams(3, 2, 2);
        address[] memory a = _assigned();
        bytes32 first = keccak256("probe-low-1");
        _probeChannel(first, 50_000);
        _good(a[0], _proof(quorum, a[0], first, buyerKey));
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), 0, "one of two GOODs");

        quorum.setQuorumParams(3, 2, 1);
        bytes32 second = keccak256("probe-low-2");
        _probeChannel(second, 50_000);
        _good(a[1], _proof(quorum, a[1], second, buyerKey));
        assertEq(uint8(store.verdictAt(EPOCH, agentId, CANARY).verdict), uint8(GOOD), "recorded past the new bar");
        assertTrue(quorum.goodRecorded(quorum.observationKey(EPOCH, agentId, CANARY)));

        bytes32 third = keccak256("probe-low-3");
        _probeChannel(third, 50_000);
        vm.expectCall(address(store), abi.encodeWithSelector(store.recordVerdict.selector), 0);
        _good(a[2], _proof(quorum, a[2], third, buyerKey));
    }

    function test_good_probeChannelMustBeCooperativelyClosed() public {
        address auditor = _assigned()[0];
        bytes32 channelId = keccak256("probe-status");
        _probeChannel(channelId, 50_000);
        bytes memory proof = _proof(quorum, auditor, channelId, buyerKey);
        channels.setStatus(channelId, 3);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
        channels.setStatus(channelId, 1);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.ProbeNotClosed.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "", proof);
        channels.setStatus(channelId, 2);
        _good(auditor, proof);
    }

    function test_evidenceUriValidated() public {
        address auditor = _assigned()[0];
        string[6] memory rejected = [
            "http://example.com/t",
            "ipfs://with space",
            "https://example.com/<script>",
            "javascript:alert(1)",
            "ipfs://",
            string(abi.encodePacked("ipfs://", new bytes(194)))
        ];
        vm.startPrank(auditor);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(AntseedActivityQuorumAudits.InvalidEvidenceUri.selector);
            quorum.submitObservation(EPOCH, agentId, CANARY, BAD, SERVICE, EVIDENCE, rejected[i], "");
        }
        vm.stopPrank();

        bytes32 channelId = keccak256("probe-uri");
        _probeChannel(channelId, 50_000);
        bytes memory proof = _proof(quorum, auditor, channelId, buyerKey);
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.InvalidEvidenceUri.selector);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "https://x/\"", proof);
        vm.prank(auditor);
        quorum.submitObservation(EPOCH, agentId, CANARY, GOOD, SERVICE, bytes32(0), "https://example.com/t", proof);
    }

    function test_agentZeroRejected() public {
        address auditor = _assigned()[0];
        vm.prank(auditor);
        vm.expectRevert(AntseedActivityQuorumAudits.UnknownAgent.selector);
        quorum.submitObservation(EPOCH, 0, CANARY, BAD, SERVICE, EVIDENCE, EVIDENCE_URI, "");
    }

    function test_isApprovedAt_hugeEpochIsFalse() public view {
        assertTrue(quorum.isApprovedAt(roster[0], EPOCH));
        assertFalse(quorum.isApprovedAt(roster[0], uint256(type(uint48).max) + 1 + EPOCH));
    }
}
