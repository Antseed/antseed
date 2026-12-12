// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../../interfaces/IVerificationModule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedStateAuditBase } from "../../../verification/base/AntseedStateAuditBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { AntseedCaptiveBaseAudits } from "../../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { MockActivityAccounting } from "../../mocks/MockActivity.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../../mocks/MockVerificationModule.sol";
import { StateAuditTestBase } from "./StateAuditTestBase.sol";

contract AntseedCaptiveBaseAuditsTest is StateAuditTestBase {
    uint8 private constant SLOT = 2;
    uint256 private constant DEFAULT_EPOCH_POINTS = 5_000e6;
    uint256 private constant FAKE_AGENT = 900;
    uint256 private constant FAKE_AGENT_2 = 901;

    AntseedCaptiveBaseAudits private audits;
    address private anyone = address(0xA11CE);

    function setUp() public {
        _setUpStateAudits();
        audits = new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(accounting), address(pools), address(this)
        );
        _registerModule(SLOT, address(audits));
    }

    // ── fixtures ─────────────────────────────────────────────────────

    function _defaultParams() private pure returns (AntseedCaptiveBaseAudits.CaptiveParams memory) {
        return AntseedCaptiveBaseAudits.CaptiveParams({
            windowEpochs: 4,
            validityEpochs: 2,
            severeValidityEpochs: 51,
            tier1Hits: 1,
            tier2Hits: 2,
            tier3Hits: 3,
            minExternalBps: 1_000,
            minCaptiveShareBps: 9_000,
            tier1CapBps: 5_000,
            tier2CapBps: 2_500,
            tier3CapBps: 0,
            minEpochPoints: 5_000e6,
            maxNonCaptivePoints: 0
        });
    }

    /// @dev Seeds `epoch` with one 100%-captive buyer covering `DEFAULT_EPOCH_POINTS` and runs a 1-tx audit.
    function _confirmHit(uint256 epoch) private returns (AntseedCaptiveBaseAudits.CaptiveRecord memory record) {
        accounting.setAgentEpochPoints(epoch, AGENT, DEFAULT_EPOCH_POINTS);
        address buyer = _captiveBuyer(epoch, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (record,) = audits.audit(epoch, AGENT, _one(buyer), _noOthers(1));
    }

    function _effect() private view returns (IVerificationModule.Effect memory) {
        return audits.liveEffect(AGENT);
    }

    function _singleBad(uint256 badAgent) private pure returns (uint256[][] memory list) {
        list = new uint256[][](1);
        list[0] = new uint256[](1);
        list[0][0] = badAgent;
    }

    // ── defaults ─────────────────────────────────────────────────────

    function test_defaults() public view {
        (
            uint8 windowEpochs,
            uint8 validity,
            uint8 severeValidity,
            uint8 tier1Hits,
            uint8 tier2Hits,
            uint8 tier3Hits,
            uint16 minExternal,
            uint16 minShare,
            uint16 tier1Cap,
            uint16 tier2Cap,
            uint16 tier3Cap,
            uint128 minPoints,
            uint128 maxNonCaptive
        ) = audits.params();
        assertEq(windowEpochs, 4);
        assertEq(validity, 2);
        assertEq(severeValidity, 51);
        assertEq(tier1Hits, 1);
        assertEq(tier2Hits, 2);
        assertEq(tier3Hits, 3);
        assertEq(minExternal, 1_000);
        assertEq(minShare, 9_000);
        assertEq(tier1Cap, 5_000);
        assertEq(tier2Cap, 2_500);
        assertEq(tier3Cap, 0);
        assertEq(minPoints, 5_000e6);
        assertEq(maxNonCaptive, 0);
    }

    // ── 3-tier ladder & window ───────────────────────────────────────

    function test_singleHitPenalizesTier1() public {
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertTrue(record.captiveHit);
        assertEq(record.tier, 1);
        assertTrue(record.beforeClaimable);
        assertEq(record.sellerCapBps, 5_000);
        assertEq(record.captiveShareBps, BPS);
        assertEq(record.validUntilEpoch, AUDITED + 2);
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 5_000, "buyers always share the seller's cap");
        assertEq(e.flags, 3, "fault and no standing");
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 5_000);

        _enterEpoch(NOW_EPOCH + 1, 0);
        assertEq(_effect().sellerCapBps, BPS, "tier 1 expires after validityEpochs");
    }

    function test_twoAndThreeHitsEscalateToTier2And51EpochTier3() public {
        AntseedCaptiveBaseAudits.CaptiveRecord memory first = _confirmHit(AUDITED - 3);
        assertEq(first.tier, 1);
        assertEq(first.sellerCapBps, 5_000);
        assertEq(first.validUntilEpoch, AUDITED - 1);

        AntseedCaptiveBaseAudits.CaptiveRecord memory second = _confirmHit(AUDITED - 2);
        assertEq(second.tier, 2);
        assertEq(second.sellerCapBps, 2_500);
        assertEq(second.validUntilEpoch, AUDITED);

        AntseedCaptiveBaseAudits.CaptiveRecord memory third = _confirmHit(AUDITED);
        assertEq(third.tier, 3);
        assertEq(third.sellerCapBps, 0);
        assertEq(third.validUntilEpoch, AUDITED + 51, "tier 3 lasts severeValidityEpochs (51)");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 0);
        assertEq(e.buyerCapBps, 0);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 3);

        // Still zeroed and disqualified 50 epochs after AUDITED; expires cleanly at AUDITED + 51.
        _enterEpoch(AUDITED + 50, 0);
        assertEq(_effect().sellerCapBps, 0);
        assertEq(_effect().buyerCapBps, 0);
        assertTrue(audits.disqualifiesStandingAt(AGENT, AUDITED + 50));

        _enterEpoch(AUDITED + 51, 0);
        assertEq(_effect().sellerCapBps, BPS, "tier 3 expires at auditedEpoch + severeValidityEpochs");
        assertFalse(audits.disqualifiesStandingAt(AGENT, AUDITED + 51));
    }

    function test_hitsOutsideWindowDontEscalate() public {
        _enterEpoch(AUDITED - 3, 1_000);
        _confirmHit(AUDITED - 4);
        _enterEpoch(NOW_EPOCH, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED);
        assertEq(record.tier, 1, "hit outside the 4-epoch window does not escalate to tier 2");
        assertEq(record.sellerCapBps, 5_000);
    }

    function test_epochTooOldReverts() public {
        accounting.setAgentEpochPoints(AUDITED - 4, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.EpochTooOld.selector);
        audits.stageAudit(AUDITED - 4, AGENT);

        // Exact boundary: currentEpoch() - epoch == windowEpochs (20 - 16 == 4) is accepted.
        AntseedCaptiveBaseAudits.CaptiveRecord memory r = _confirmHit(NOW_EPOCH - 4);
        assertEq(r.tier, 1);
    }

    // ── flipped badAgents zero-trust proof ───────────────────────────

    /// @dev A 2-seller sybil ring where buyers split 80/20 with an unstaked fake seller: assumed
    ///      diversified when `badAgents` is empty, proven captive when `FAKE_AGENT` is witnessed.
    function test_sybilRingCaughtViaBadAgentsProof() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 8_000e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        accounting.setBuyerEpochPoints(AUDITED, buyer, FAKE_AGENT, 2_000e6); // 20% at unstaked fake seller

        // Retroactive staking in NOW_EPOCH does not give FAKE_AGENT standing in AUDITED.
        pools.setStake(FAKE_AGENT, NOW_EPOCH, 50_000e18);
        assertFalse(audits.isEstablishedSeller(AUDITED, FAKE_AGENT));
        assertFalse(audits.isInGoodStanding(AUDITED, FAKE_AGENT));

        // Without naming FAKE_AGENT, the contract conservatively assumes the 20% went to established sellers.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));

        // Naming FAKE_AGENT proves 0% established outside spend => caught permissionlessly!
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) =
            audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(FAKE_AGENT));
        assertTrue(recorded);
        assertEq(record.tier, 1);
        assertEq(record.captiveShareBps, BPS);
        assertEq(record.sellerCapBps, 5_000);
    }

    /// @dev `badAgents` uses frozen stake + activity (`isEstablishedSeller`), not dynamic
    ///      `isDisqualifiedAt`, so a penalty on one established seller cannot cascade across other
    ///      established sellers that share buyers with it.
    function test_noSelfCascadeBetweenTwoEstablishedSellers() public {
        // FAKE_AGENT has full stake and activity, then gets penalized in AUDITED - 1.
        _makeGoodStanding(FAKE_AGENT, NOW_EPOCH);
        accounting.setAgentEpochPoints(AUDITED - 1, FAKE_AGENT, DEFAULT_EPOCH_POINTS);
        address fakeCaptive = _captiveBuyer(AUDITED - 1, FAKE_AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED - 1, FAKE_AGENT, _one(fakeCaptive), _noOthers(1));
        assertFalse(audits.isInGoodStanding(AUDITED, FAKE_AGENT), "penalized in AUDITED - 1 => disqualified in AUDITED");
        assertTrue(audits.isEstablishedSeller(AUDITED, FAKE_AGENT), "stake + activity in AUDITED remain frozen");

        // AGENT's buyer spent 20% at FAKE_AGENT in AUDITED: FAKE_AGENT still counts as established,
        // so naming it in `badAgents` is skipped and cannot cascade a penalty onto AGENT.
        accounting.setAgentEpochPoints(AUDITED, AGENT, 8_000e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        accounting.setBuyerEpochPoints(AUDITED, buyer, FAKE_AGENT, 2_000e6);

        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(FAKE_AGENT));
    }

    /// @dev Per-epoch buyer accounting freezes the snapshot once `AUDITED` ends: post-epoch spend at
    ///      an established seller cannot rescue a captive buyer, and post-epoch concentration at
    ///      `AGENT` cannot retroactively frame an honest buyer.
    function test_postEpochSpendCannotBypassOrRetroactivelyFrame() public {
        // Case 1: 100% captive in AUDITED, then spends $100k at OTHER_A in NOW_EPOCH => still caught.
        accounting.setAgentEpochPoints(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        address captiveInAudited = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        accounting.setBuyerEpochPoints(NOW_EPOCH, captiveInAudited, OTHER_A, 100_000e6);
        accounting.addBuyerWeighted(captiveInAudited, OTHER_A, 100_000e6);

        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r, bool recorded) =
            audits.audit(AUDITED, AGENT, _one(captiveInAudited), _noOthers(1));
        assertTrue(recorded);
        assertEq(r.tier, 1);
        assertEq(r.captiveShareBps, BPS);

        // Case 2: 80/20 diversified with OTHER_A in AUDITED, then spends $100k at AGENT in NOW_EPOCH => still clean.
        uint256 honestAgent = 88;
        accounting.setAgentEpochPoints(AUDITED, honestAgent, 8_000e6);
        address honestInAudited = _diversifiedBuyer(AUDITED, honestAgent, 8_000e6, 8_000e6, 2_000e6, 0);
        accounting.setBuyerEpochPoints(NOW_EPOCH, honestInAudited, honestAgent, 100_000e6);
        accounting.addBuyerWeighted(honestInAudited, honestAgent, 100_000e6);

        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, honestAgent, _one(honestInAudited), _noOthers(1));
    }

    /// @dev An honest buyer with >= 10% spend at a good-standing seller (OTHER_A) can never be framed:
    ///      empty lists, listing OTHER_A, listing unrelated bad sellers, or invalid bad-agent lists all fail.
    function test_honestDiversifiedBuyerCannotBeFramed() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        address buyer = _diversifiedBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS, 8_000e6, 2_000e6, 0);
        assertTrue(audits.isInGoodStanding(AUDITED, OTHER_A));

        vm.startPrank(anyone);
        // Empty badAgents => not captive.
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));

        // Passing good-standing OTHER_A => skipped, still not captive!
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(OTHER_A));

        // Passing unrelated FAKE_AGENT (0 spend) => still not captive!
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(FAKE_AGENT));

        // Invalid badAgents: 0, self (AGENT), or duplicate/unsorted.
        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(0));

        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(AGENT));

        uint256[][] memory dupBad = new uint256[][](1);
        dupBad[0] = new uint256[](2);
        dupBad[0][0] = FAKE_AGENT;
        dupBad[0][1] = FAKE_AGENT;
        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), dupBad);
        vm.stopPrank();
    }

    function test_exactTenPercentOutsideBoundary() public {
        // Exactly 10.00% at OTHER_A => NOT captive.
        accounting.setAgentEpochPoints(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        address borderClean = _diversifiedBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS, 9_000e6, 1_000e6, 0);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(borderClean), _noOthers(1));

        // 9.99% (999 of 10,000) at OTHER_A => captive!
        accounting.setAgentEpochPoints(AUDITED - 1, AGENT, DEFAULT_EPOCH_POINTS);
        address borderCaptive = _diversifiedBuyer(AUDITED - 1, AGENT, DEFAULT_EPOCH_POINTS, 9_001e6, 999e6, 0);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record,) =
            audits.audit(AUDITED - 1, AGENT, _one(borderCaptive), _noOthers(1));
        assertEq(record.tier, 1);
        assertEq(record.captiveShareBps, BPS);
    }

    function test_multiChunkAuditAndBadAgentsLimit32() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 6_000e6);
        address[] memory buyers = new address[](3);
        uint256[][] memory bads = new uint256[][](3);

        // Buyer 0: 100% captive ($2,000), 0 bad agents.
        buyers[0] = _captiveBuyer(AUDITED, AGENT, 2_000e6);
        bads[0] = new uint256[](0);

        // Buyer 1: split across AGENT ($2,000) + 32 unstaked fake sellers ($100 each = $3,200 outside).
        buyers[1] = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyers[1], AGENT, 2_000e6);
        bads[1] = new uint256[](32);
        for (uint256 k; k < 32; ++k) {
            uint256 fakeId = 1_000 + k;
            accounting.setBuyerEpochPoints(AUDITED, buyers[1], fakeId, 100e6);
            bads[1][k] = fakeId;
        }

        // Buyer 2: 100% captive ($1,600) => total captive $5,600 / $6,000 = 93.33% ($400 organic unwitnessed).
        buyers[2] = _captiveBuyer(AUDITED, AGENT, 1_600e6);
        bads[2] = new uint256[](0);

        // Exceeding MAX_BAD_AGENTS (33) reverts.
        uint256[][] memory tooMany = new uint256[][](1);
        tooMany[0] = new uint256[](33);
        for (uint256 k; k < 33; ++k) {
            tooMany[0][k] = 2_000 + k;
        }
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.LengthMismatch.selector);
        audits.audit(AUDITED, AGENT, _one(buyers[0]), tooMany);

        // Multi-chunk submission (chunk size 2 -> 2 chunks) succeeds!
        bytes32 subId = _stageAndWitness(audits, anyone, AUDITED, AGENT, buyers, bads, 2);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = audits.finalizeAudit(subId);
        assertTrue(recorded);
        assertEq(record.tier, 1);
        assertEq(record.captiveShareBps, 9_333);
        assertEq(record.sellerCapBps, 5_000);
    }

    // ── volume floor, captive floor, safe harbor & denominator ───────

    function test_volumeCaptiveShareAndSafeHarborGuardrails() public {
        // Below $5,000 weekly floor reverts at staging (0 and $4,999.999999).
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.BelowMinEpochPoints.selector);
        audits.stageAudit(AUDITED, AGENT);

        accounting.setAgentEpochPoints(AUDITED, AGENT, 5_000e6 - 1);
        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.BelowMinEpochPoints.selector);
        audits.stageAudit(AUDITED, AGENT);

        // Below 90% captive share reverts at finalization (4,499 / 5,000 = 89.98%).
        accounting.setAgentEpochPoints(AUDITED, AGENT, 5_000e6);
        address b89 = _captiveBuyer(AUDITED, AGENT, 4_499e6);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(b89), _noOthers(1));

        // Exactly $5,000 and 90.00% captive ($500 organic < $2,000) succeeds.
        address b90 = _captiveBuyer(AUDITED, AGENT, 4_500e6);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r1,) = audits.audit(AUDITED, AGENT, _one(b90), _noOthers(1));
        assertEq(r1.tier, 1);
        assertEq(r1.captiveShareBps, 9_000);

        // Default maxNonCaptivePoints == 0: $20,000 at 90% ($2,000 non-captive) is NOT shielded.
        uint256 agent2 = 8;
        accounting.setAgentEpochPoints(AUDITED, agent2, 20_000e6);
        address bSafe = _captiveBuyer(AUDITED, agent2, 18_000e6);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory rNoSafe,) =
            audits.audit(AUDITED, agent2, _one(bSafe), _noOthers(1));
        assertEq(rNoSafe.tier, 1);
        assertEq(rNoSafe.captiveShareBps, 9_000);

        // Larger witnessed denominator prevents share > 100% if buyerPoints > sellerPoints.
        uint256 agent3 = 9;
        accounting.setAgentEpochPoints(AUDITED, agent3, 5_000e6);
        address[] memory both = new address[](2);
        both[0] = _captiveBuyer(AUDITED, agent3, 5_000e6);
        both[1] = _diversifiedBuyer(AUDITED, agent3, 5_000e6, 5_000e6, 5_000e6, 0);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, agent3, both, _noOthers(2));

        // Optional safe harbor when owner enables maxNonCaptivePoints = $2,000:
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.maxNonCaptivePoints = 2_000e6;
        audits.setParams(p);

        uint256 agentSafe = 10;
        accounting.setAgentEpochPoints(AUDITED, agentSafe, 20_000e6);
        address bAtLimit = _captiveBuyer(AUDITED, agentSafe, 18_000e6);
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.AboveMaxNonCaptivePoints.selector);
        audits.audit(AUDITED, agentSafe, _one(bAtLimit), _noOthers(1));

        // $18,000.000001 captive ($1,999.999999 organic < $2,000) passes!
        address bJustOver = _captiveBuyer(AUDITED, agentSafe, 18_000e6 + 1);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r2,) =
            audits.audit(AUDITED, agentSafe, _one(bJustOver), _noOthers(1));
        assertEq(r2.tier, 1);
        assertEq(r2.captiveShareBps, 9_000);

        // Huge 100%-captive seller ($100,000 total, $0 organic) is never shielded by safe harbor.
        uint256 hugeAgent = 99;
        accounting.setAgentEpochPoints(AUDITED, hugeAgent, 100_000e6);
        address bHuge = _captiveBuyer(AUDITED, hugeAgent, 100_000e6);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory rHuge,) =
            audits.audit(AUDITED, hugeAgent, _one(bHuge), _noOthers(1));
        assertEq(rHuge.tier, 1);
        assertEq(rHuge.captiveShareBps, BPS);
    }

    // ── tunable ladder ───────────────────────────────────────────────

    function test_tunableLadderSupportsWarningAndCustomCaps() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.tier1Hits = 2;
        p.tier2Hits = 3;
        p.tier3Hits = 4;
        p.tier1CapBps = 6_400;
        p.tier2CapBps = 3_200;
        p.tier3CapBps = 0;
        p.severeValidityEpochs = 12;
        audits.setParams(p);

        // Hit 1 of 4 is warning-only (tier 0) when tier1Hits == 2.
        AntseedCaptiveBaseAudits.CaptiveRecord memory r1 = _confirmHit(AUDITED - 3);
        assertTrue(r1.captiveHit);
        assertEq(r1.tier, 0);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0);

        // Hits 2, 3, 4 climb through the custom caps and duration.
        AntseedCaptiveBaseAudits.CaptiveRecord memory r2 = _confirmHit(AUDITED - 2);
        assertEq(r2.tier, 1);
        assertEq(r2.sellerCapBps, 6_400);

        AntseedCaptiveBaseAudits.CaptiveRecord memory r3 = _confirmHit(AUDITED - 1);
        assertEq(r3.tier, 2);
        assertEq(r3.sellerCapBps, 3_200);

        AntseedCaptiveBaseAudits.CaptiveRecord memory r4 = _confirmHit(AUDITED);
        assertEq(r4.tier, 3);
        assertEq(r4.sellerCapBps, 0);
        assertEq(r4.validUntilEpoch, AUDITED + 12);
        assertEq(_effect().sellerCapBps, 0);
    }

    // ── reevaluate, F6 claim finality, clearRecord & standing ────────

    function test_reevaluateUpgradesOutOfOrderHitsBeforeClaimable() public {
        _confirmHit(AUDITED);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 1);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 5_000);

        _confirmHit(AUDITED - 1);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory upgraded, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertEq(upgraded.tier, 2);
        assertEq(upgraded.sellerCapBps, 2_500);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 2_500);
        assertEq(_effect().sellerCapBps, 2_500);

        _confirmHit(AUDITED - 2);
        vm.prank(anyone);
        (upgraded, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertEq(upgraded.tier, 3);
        assertEq(upgraded.sellerCapBps, 0);
        assertEq(upgraded.validUntilEpoch, AUDITED + 51);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
        assertEq(_effect().sellerCapBps, 0);

        audits.clearRecord(AUDITED - 2, AGENT);
        vm.prank(anyone);
        (, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "a weaker evaluation never replaces");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
    }

    function test_f6_penaltyOfAClaimableEpochNeverCutsItsClaim() public {
        _confirmHit(AUDITED - 2);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED - 1);
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        assertEq(record.tier, 2);
        assertFalse(record.beforeClaimable);
        assertEq(audits.epochEffect(AGENT, AUDITED - 1).sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED - 1), BPS);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "expired historical penalty does not mark active");
    }

    function test_f6_finalRecordNeverReplaced() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        _enterEpoch(NOW_EPOCH + 1, 0);
        _confirmHit(AUDITED - 2);

        (, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "the epoch is claimable");

        // Even after a params bump, re-auditing a claimable epoch never replaces its record.
        audits.setParams(_defaultParams());
        _confirmHit(AUDITED);
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 2_500);
    }

    function test_clearRecordRespectsFinality() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 2);

        // Stage a competing submission before clearRecord to verify post-clear finalization is also blocked.
        address buyer = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        bytes32 stagedBeforeClear = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), _noOthers(1), 1);

        audits.clearRecord(AUDITED, AGENT);
        assertEq(_effect().sellerCapBps, BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), BPS);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);
        assertEq(audits.clearedVersion(AUDITED, AGENT), audits.paramsVersion());

        // Pre-finality clear blocks both immediate re-submission and pre-staged finalization.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.RecordWasCleared.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.RecordWasCleared.selector);
        audits.finalizeAudit(stagedBeforeClear);

        // Clear after claimability keeps claim cut, drops live effect, hit and standing.
        uint256 agentFinal = 11;
        accounting.setAgentEpochPoints(AUDITED - 1, agentFinal, DEFAULT_EPOCH_POINTS);
        address bPrev = _captiveBuyer(AUDITED - 1, agentFinal, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED - 1, agentFinal, _one(bPrev), _noOthers(1));
        accounting.setAgentEpochPoints(AUDITED, agentFinal, DEFAULT_EPOCH_POINTS);
        address bCurr = _captiveBuyer(AUDITED, agentFinal, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED, agentFinal, _one(bCurr), _noOthers(1));
        assertTrue(audits.disqualifiesStandingAt(agentFinal, NOW_EPOCH));

        _enterEpoch(NOW_EPOCH + 1, 0);
        audits.clearRecord(AUDITED, agentFinal);
        assertTrue(audits.recordCleared(AUDITED, agentFinal));
        assertEq(audits.recordAt(AUDITED, agentFinal).tier, 2, "kept for the claim cut");
        assertEq(verificationRegistry.agentClaimBps(agentFinal, AUDITED), 2_500);
        assertEq(audits.latestPenalty(agentFinal).tier, 0);
        assertFalse(audits.disqualifiesStandingAt(agentFinal, NOW_EPOCH));
        assertEq(audits.hitsInWindow(AUDITED, agentFinal, 4), 1);

        vm.prank(anyone);
        vm.expectRevert();
        audits.clearRecord(AUDITED, agentFinal);
    }

    function test_clearRecordRestoresEarlierActivePenalty() public {
        _confirmHit(AUDITED - 2);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory ban1 = _confirmHit(AUDITED);
        assertEq(ban1.tier, 3);
        assertEq(ban1.sellerCapBps, 0);

        _enterEpoch(NOW_EPOCH + 1, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory ban2 = _confirmHit(NOW_EPOCH);
        assertEq(ban2.tier, 3);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, NOW_EPOCH);

        // Clearing the newer epoch restores the earlier still-active tier-3 ban in _latestPenalty.
        audits.clearRecord(NOW_EPOCH, AGENT);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED);
        assertEq(audits.latestPenalty(AGENT).tier, 3);
        assertEq(_effect().sellerCapBps, 0);
        assertEq(_effect().buyerCapBps, 0);

        // Clearing the earlier ban as well returns liveEffect to neutral.
        audits.clearRecord(AUDITED, AGENT);
        assertEq(audits.latestPenalty(AGENT).tier, 0);
        assertEq(_effect().sellerCapBps, BPS);
    }

    function test_paramsBumpCannotSelfWeakenPreClaimableCut() public {
        _confirmHit(AUDITED - 2);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory r = _confirmHit(AUDITED);
        assertEq(r.tier, 3);
        assertTrue(r.beforeClaimable);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);

        // Owner bumps paramsVersion while AUDITED is still pre-claimable.
        audits.setStandingParams(25_000e18, 4, 3, 100e6);

        // Self-auditing AUDITED under the new paramsVersion yields only tier 1 (50%), which must not
        // weaken the pre-claimable 0% cut.
        address buyer = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (, bool recorded) = audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        assertFalse(recorded, "weaker new-version record must not replace pre-claimable cut");
        assertEq(audits.recordAt(AUDITED, AGENT).sellerCapBps, 0);
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
    }

    function test_weakerCapNeverOverwritesStrongerActiveLivePenalty() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.validityEpochs = 4;
        p.severeValidityEpochs = 5;
        p.tier3CapBps = 1_000;
        audits.setParams(p);

        _confirmHit(AUDITED - 2);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory strong = _confirmHit(AUDITED);
        assertEq(strong.tier, 3);
        assertEq(strong.sellerCapBps, 1_000);
        assertEq(strong.validUntilEpoch, AUDITED + 5);

        // Move to AUDITED + 4 (strong 10% cap still active until AUDITED + 5).
        // Hit at AUDITED + 3 has only 2 hits in [AUDITED..AUDITED+3] => tier 2 (25% cap, validUntil AUDITED + 7).
        _enterEpoch(AUDITED + 4, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory weaker = _confirmHit(AUDITED + 3);
        assertEq(weaker.tier, 2);
        assertEq(weaker.sellerCapBps, 2_500);
        assertGt(weaker.validUntilEpoch, strong.validUntilEpoch);

        // The weaker 25% cap must not overwrite the stronger active 10% cap in liveEffect.
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED);
        assertEq(_effect().sellerCapBps, 1_000);
    }

    function test_clearRecordOnEmptyClaimableEpochDoesNotPoisonFutureAudit() public {
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        audits.clearRecord(AUDITED - 1, AGENT);
        assertFalse(audits.recordCleared(AUDITED - 1, AGENT), "no record to clear");
        _confirmHit(AUDITED - 1);
        assertEq(audits.hitsInWindow(AUDITED - 1, AGENT, 4), 1);
    }

    function test_penaltyCostsStanding() public {
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH), "clean agent fast-paths false");
        _confirmHit(AUDITED);
        assertTrue(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertTrue(verificationRegistry.isDisqualifiedAt(NOW_EPOCH, AGENT));
        assertFalse(audits.disqualifiesStandingAt(AGENT, AUDITED), "never the audited epoch itself");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH + 1), "expired after validityEpochs");

        // Clearing a later penalty still respects an earlier uncleared tier-3 ban in standing fallback.
        _enterEpoch(NOW_EPOCH + 1, 0);
        assertEq(_confirmHit(NOW_EPOCH).tier, 2);
        _enterEpoch(NOW_EPOCH + 2, 0);
        assertEq(_confirmHit(NOW_EPOCH + 1).tier, 3);
        _enterEpoch(NOW_EPOCH + 3, 0);
        assertEq(_confirmHit(NOW_EPOCH + 2).tier, 3);
        audits.clearRecord(NOW_EPOCH + 2, AGENT);
        assertTrue(
            audits.disqualifiesStandingAt(AGENT, NOW_EPOCH + 20),
            "earlier uncleared 51-epoch tier-3 penalty still disqualifies standing"
        );
    }

    // ── params & config invalidation ─────────────────────────────────

    function test_paramsAndStandingChangesInvalidateOpenSubmissionsAndLivePenalties() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);

        // Stage a fresh audit, then bump params via setStandingParams => open submission invalidated.
        accounting.setAgentEpochPoints(AUDITED - 2, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        bytes32 subId = audits.stageAudit(AUDITED - 2, AGENT);
        audits.setStandingParams(25_000e18, 4, 3, 100e6);

        vm.prank(anyone);
        vm.expectRevert(AntseedStateAuditBase.ConfigChanged.selector);
        audits.finalizeAudit(subId);

        assertEq(_effect().sellerCapBps, BPS, "a penalty under older rules stops counting");
        assertFalse(audits.disqualifiesStandingAt(AGENT, NOW_EPOCH));
        assertEq(audits.epochEffect(AGENT, AUDITED).sellerCapBps, 2_500, "the claim cut stays as recorded");
        assertEq(audits.epochEffect(AGENT, AUDITED).buyerCapBps, 2_500, "the buyer cap stays fixed with seller cap");
    }

    /// @dev Good standing (`AntseedStateAuditBase`): enough active stake, enough active epochs in the
    ///      lookback, and no slot of the verification registry allowed to cost standing disqualifying
    ///      the agent.
    function test_standing() public {
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, 0));
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "no stake");
        _makeGoodStanding(AGENT, NOW_EPOCH);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "too few active epochs");
        _makeGoodStanding(AGENT, NOW_EPOCH);

        MockVerificationModule otherModule = new MockVerificationModule();
        _registerModule(1, address(otherModule));
        otherModule.setDisqualifies(true);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT));
        assertTrue(audits.isEstablishedSeller(NOW_EPOCH, AGENT), "established check ignores dynamic disqualification");
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        verificationRegistry.setModule(1, address(otherModule), g);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT), "only slots allowed to cost standing are asked");

        // Unreadable stake reverts (fail-closed) rather than proving an agent is non-established.
        pools.setReverts(true);
        vm.expectRevert("pools down");
        audits.isEstablishedSeller(NOW_EPOCH, AGENT);
        vm.expectRevert("pools down");
        audits.isInGoodStanding(NOW_EPOCH, AGENT);

        accounting.setAgentEpochPoints(AUDITED, AGENT, 8_000e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        accounting.setBuyerEpochPoints(AUDITED, buyer, OTHER_A, 2_000e6);
        vm.prank(anyone);
        vm.expectRevert("pools down");
        audits.audit(AUDITED, AGENT, _one(buyer), _singleBad(OTHER_A));
    }

    function test_standingParams() public {
        assertEq(audits.minStandingStake(), 25_000e18);
        assertEq(audits.standingLookbackEpochs(), 4);
        assertEq(audits.standingMinActiveEpochs(), 3);
        assertEq(audits.standingMinEpochPoints(), 100e6);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 0, 0, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 17, 3, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 4, 5, 1);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setStandingParams(1, 4, 0, 1);
        vm.prank(anyone);
        vm.expectRevert();
        audits.setStandingParams(1, 4, 3, 1);

        _makeGoodStanding(AGENT, NOW_EPOCH);
        vm.expectEmit(false, false, false, true, address(audits));
        emit AntseedStateAuditBase.StandingParamsSet(50_000e18, 2, 1, 100e6);
        audits.setStandingParams(50_000e18, 2, 1, 100e6);
        assertFalse(audits.isInGoodStanding(NOW_EPOCH, AGENT), "below the new stake floor");
        pools.setFlatStake(AGENT, 50_000e18);
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertTrue(audits.isInGoodStanding(NOW_EPOCH, AGENT), "one active epoch in a lookback of two");
    }

    function test_paramsValidation() public {
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.windowEpochs = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.windowEpochs = 17;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 53;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.validityEpochs = 4;
        p.severeValidityEpochs = 3;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.severeValidityEpochs = 53;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier1Hits = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier1Hits = 2;
        p.tier2Hits = 1;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier2Hits = 3;
        p.tier3Hits = 2;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier3Hits = 5;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minExternalBps = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minExternalBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minCaptiveShareBps = 0;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.minCaptiveShareBps = 10_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier1CapBps = 10_000;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier2CapBps = 5_001;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);
        p = _defaultParams();
        p.tier3CapBps = 2_501;
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        audits.setParams(p);

        uint32 version = audits.paramsVersion();
        audits.setParams(_defaultParams());
        assertEq(audits.paramsVersion(), version + 1);
        vm.prank(anyone);
        vm.expectRevert();
        audits.setParams(_defaultParams());
    }

    function test_constructorRejectsGateMismatch() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        MockActivityAccounting otherAccounting = new MockActivityAccounting();
        otherAccounting.setEmissionsGate(address(otherGate));

        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedCaptiveBaseAudits(
            address(otherRegistry), address(verificationRegistry), address(accounting), address(pools), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(otherAccounting), address(pools), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(0x1234), address(pools), address(this)
        );
    }

    // ── fuzz soundness ───────────────────────────────────────────────

    /// @dev Whenever a buyer has >= 10% of its epoch total at established agents, no combination
    ///      of `badAgents` (established or not) can ever classify that buyer as captive.
    function testFuzz_badAgentsProofNeverFramesGoodBuyer(uint96 atAgent, uint96 atGoodA, uint96 atFake1, uint96 atFake2)
        public
    {
        uint256 a = bound(atAgent, 5_000e6, 1_000_000e6);
        uint256 f1 = bound(atFake1, 0, 500_000e6);
        uint256 f2 = bound(atFake2, 0, 500_000e6);
        // Ensure atGoodA >= 10% of (a + f1 + f2 + atGoodA) => 9 * atGoodA >= a + f1 + f2.
        uint256 minGood = (a + f1 + f2 + 8) / 9;
        uint256 g = bound(atGoodA, minGood, minGood + 500_000e6);

        accounting.setAgentEpochPoints(AUDITED, AGENT, a);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, a);
        accounting.setBuyerEpochPoints(AUDITED, buyer, OTHER_A, g);
        if (f1 != 0) accounting.setBuyerEpochPoints(AUDITED, buyer, FAKE_AGENT, f1);
        if (f2 != 0) accounting.setBuyerEpochPoints(AUDITED, buyer, FAKE_AGENT_2, f2);

        // Pass ALL other agents (including established OTHER_A + both fake agents): OTHER_A is skipped, so buyer stays clean!
        uint256[][] memory bads = new uint256[][](1);
        bads[0] = new uint256[](3);
        bads[0][0] = OTHER_A;
        bads[0][1] = FAKE_AGENT;
        bads[0][2] = FAKE_AGENT_2;

        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), bads);
    }
}
