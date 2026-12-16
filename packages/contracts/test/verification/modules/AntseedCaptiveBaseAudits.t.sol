// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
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
            validityEpochs: 8,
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
        assertEq(validity, 8);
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
        assertEq(record.sellerCapBps, 5_000);
        assertEq(record.captiveShareBps, BPS);
        assertEq(record.validUntilEpoch, AUDITED + 8, "tier 1 lasts validityEpochs (8)");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 5_000);
        assertEq(e.buyerCapBps, 5_000, "buyers always share the seller's cap");
        assertEq(e.flags, VerificationEffects.FLAG_FAULT, "fault");
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);

        _enterEpoch(AUDITED + 7, 0);
        assertEq(_effect().sellerCapBps, 5_000, "still capped 7 epochs after AUDITED");

        _enterEpoch(AUDITED + 8, 0);
        assertEq(_effect().sellerCapBps, BPS, "tier 1 expires at auditedEpoch + validityEpochs");
    }

    function test_twoAndThreeHitsEscalateToTier2And51EpochTier3() public {
        AntseedCaptiveBaseAudits.CaptiveRecord memory first = _confirmHit(AUDITED - 3);
        assertEq(first.tier, 1);
        assertEq(first.sellerCapBps, 5_000);
        assertEq(first.validUntilEpoch, AUDITED + 5);

        AntseedCaptiveBaseAudits.CaptiveRecord memory second = _confirmHit(AUDITED - 2);
        assertEq(second.tier, 2);
        assertEq(second.sellerCapBps, 2_500);
        assertEq(second.validUntilEpoch, AUDITED + 6);

        AntseedCaptiveBaseAudits.CaptiveRecord memory third = _confirmHit(AUDITED);
        assertEq(third.tier, 3);
        assertEq(third.sellerCapBps, 0);
        assertEq(third.validUntilEpoch, AUDITED + 51, "tier 3 lasts severeValidityEpochs (51)");
        IVerificationModule.Effect memory e = _effect();
        assertEq(e.sellerCapBps, 0);
        assertEq(e.buyerCapBps, 0);
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 3);

        // Still zeroed 50 epochs after AUDITED; expires cleanly at AUDITED + 51.
        _enterEpoch(AUDITED + 50, 0);
        assertEq(_effect().sellerCapBps, 0);
        assertEq(_effect().buyerCapBps, 0);

        _enterEpoch(AUDITED + 51, 0);
        assertEq(_effect().sellerCapBps, BPS, "tier 3 expires at auditedEpoch + severeValidityEpochs");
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

    /// @dev Default validityEpochs (8) outlasts the 4-epoch audit window, so even the latest
    ///      accepted audit of a hit applies its penalty and not only a ladder strike.
    function test_latestAcceptedAuditStillPenalizes() public {
        AntseedCaptiveBaseAudits.CaptiveRecord memory r = _confirmHit(NOW_EPOCH - 4);
        assertEq(r.tier, 1);
        assertEq(r.validUntilEpoch, NOW_EPOCH + 4);
        assertEq(_effect().sellerCapBps, 5_000);
        assertEq(_effect().buyerCapBps, 5_000);
        assertEq(verificationRegistry.agentActiveMask(AGENT), uint16(1) << SLOT);
    }

    // ── flipped badAgents zero-trust proof ───────────────────────────

    /// @dev A 2-seller sybil ring where buyers split 80/20 with an unstaked fake seller: assumed
    ///      diversified when `badAgents` is empty, proven captive when `FAKE_AGENT` is witnessed.
    function test_sybilRingCaughtViaBadAgentsProof() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 8_000e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        accounting.setBuyerEpochPoints(AUDITED, buyer, FAKE_AGENT, 2_000e6); // 20% at unstaked fake seller

        // Retroactive staking in NOW_EPOCH does not make FAKE_AGENT established in AUDITED.
        pools.setStake(FAKE_AGENT, NOW_EPOCH, 50_000e18);
        assertFalse(audits.isEstablishedSeller(AUDITED, FAKE_AGENT));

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

    /// @dev `badAgents` uses frozen stake + activity (`isEstablishedSeller`), not penalties, so a
    ///      penalty on one established seller cannot cascade across other established sellers that
    ///      share buyers with it.
    function test_noSelfCascadeBetweenTwoEstablishedSellers() public {
        // FAKE_AGENT has full stake and activity, then gets penalized in AUDITED - 1.
        _makeEstablishedSeller(FAKE_AGENT, NOW_EPOCH);
        accounting.setAgentEpochPoints(AUDITED - 1, FAKE_AGENT, DEFAULT_EPOCH_POINTS);
        address fakeCaptive = _captiveBuyer(AUDITED - 1, FAKE_AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED - 1, FAKE_AGENT, _one(fakeCaptive), _noOthers(1));
        assertEq(audits.recordAt(AUDITED - 1, FAKE_AGENT).tier, 1, "penalized in AUDITED - 1");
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

    /// @dev An honest buyer with >= 10% spend at an established seller (OTHER_A) can never be framed:
    ///      empty lists, listing OTHER_A, listing unrelated bad sellers, or invalid bad-agent lists all fail.
    function test_honestDiversifiedBuyerCannotBeFramed() public {
        accounting.setAgentEpochPoints(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        address buyer = _diversifiedBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS, 8_000e6, 2_000e6, 0);
        assertTrue(audits.isEstablishedSeller(AUDITED, OTHER_A));

        vm.startPrank(anyone);
        // Empty badAgents => not captive.
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));

        // Passing established OTHER_A => skipped, still not captive!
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

    // ── reevaluate, finality & clearRecord ────────────────────────────

    function test_reevaluateUpgradesOutOfOrderHitsBeforeFinal() public {
        _confirmHit(AUDITED);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 1);

        _confirmHit(AUDITED - 1);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory upgraded, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertEq(upgraded.tier, 2);
        assertEq(upgraded.sellerCapBps, 2_500);
        assertEq(_effect().sellerCapBps, 2_500);

        _confirmHit(AUDITED - 2);
        vm.prank(anyone);
        (upgraded, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(recorded);
        assertEq(upgraded.tier, 3);
        assertEq(upgraded.sellerCapBps, 0);
        assertEq(upgraded.validUntilEpoch, AUDITED + 51);
        assertEq(_effect().sellerCapBps, 0);

        audits.clearRecord(AUDITED - 2, AGENT);
        vm.prank(anyone);
        (, recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "a weaker evaluation never replaces");
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 3);
    }

    function test_expiredPenaltyOfAFinalEpochMarksNothing() public {
        // With the default validity (8) no accepted audit can be expired; use the minimum, 2.
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.validityEpochs = 2;
        audits.setParams(p);

        _confirmHit(AUDITED - 2);
        AntseedCaptiveBaseAudits.CaptiveRecord memory record = _confirmHit(AUDITED - 1);
        assertTrue(verificationRegistry.claimableAt(AUDITED - 1));
        assertEq(record.tier, 2);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0, "expired historical penalty does not mark active");
    }

    function test_finalRecordNeverReplaced() public {
        // H-1: Captive Base is strictly prospective; reverse-chronological self-auditing cannot lock
        // Tier 1 even when `claimableAt(epoch)` is true (e.g., default `graceSeconds == 0`).
        verificationRegistry.setGraceSeconds(0);
        assertTrue(verificationRegistry.claimableAt(AUDITED));

        // Attacker self-audits in reverse chronological order: AUDITED, then AUDITED - 1, then AUDITED - 2.
        assertEq(_confirmHit(AUDITED).tier, 1);
        assertEq(_confirmHit(AUDITED - 1).tier, 1);
        assertEq(_confirmHit(AUDITED - 2).tier, 1);
        assertEq(_effect().sellerCapBps, 5_000, "stuck at tier 1 before reevaluate");

        // Anyone can reevaluate within windowEpochs to upgrade to Tier 2 and Tier 3 (51-epoch ban).
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r2, bool rec2) = audits.reevaluate(AUDITED - 1, AGENT);
        assertTrue(rec2);
        assertEq(r2.tier, 2);
        assertEq(r2.sellerCapBps, 2_500);
        assertEq(_effect().sellerCapBps, 2_500);

        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r3, bool rec3) = audits.reevaluate(AUDITED, AGENT);
        assertTrue(rec3);
        assertEq(r3.tier, 3);
        assertEq(r3.sellerCapBps, 0);
        assertEq(r3.validUntilEpoch, AUDITED + 51);
        assertEq(_effect().sellerCapBps, 0);

        // Once AUDITED ages past windowEpochs, reevaluate stops updating it.
        _enterEpoch(AUDITED + 5, 0);
        (, bool recordedOld) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recordedOld, "outside windowEpochs");

        // A params bump never downgrades an already-confirmed hit.
        audits.setParams(_defaultParams());
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 3);
        assertEq(_effect().sellerCapBps, 0, "confirmed Tier 3 ban survives setParams");
    }

    function test_h2_shorterHigherTierExpiryPreservesLongerLowerTierPenalty() public {
        // Tier 1 at AUDITED - 1, Tier 2 at AUDITED (cap 25%, validUntil AUDITED + 8).
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory tier2 = _confirmHit(AUDITED);
        assertEq(tier2.tier, 2);
        assertEq(tier2.validUntilEpoch, AUDITED + 8);

        // Stay clean for 3 epochs (AUDITED + 1..3), then wash again in AUDITED + 4 -> fresh Tier 1
        // (cap 50%, validUntil AUDITED + 12, outliving the Tier 2 ban by 4 epochs).
        _enterEpoch(AUDITED + 5, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory tier1 = _confirmHit(AUDITED + 4);
        assertEq(tier1.tier, 1);
        assertEq(tier1.validUntilEpoch, AUDITED + 12);

        // While Tier 2 is still live (AUDITED + 5..7), Tier 2's stricter 25% cap applies.
        assertEq(_effect().sellerCapBps, 2_500);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED);

        // At AUDITED + 8..11, Tier 2 has expired, but Tier 1's 50% cap MUST remain active (not dropped!).
        _enterEpoch(AUDITED + 8, 0);
        assertEq(_effect().sellerCapBps, 5_000, "Tier 1 takes over when shorter Tier 2 expires");
        assertEq(_effect().buyerCapBps, 5_000);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED + 4);
        assertFalse(verificationRegistry.pruneInactive(SLOT, AGENT), "still penalized, cannot prune");

        _enterEpoch(AUDITED + 11, 0);
        assertEq(_effect().sellerCapBps, 5_000, "still capped on final active epoch of Tier 1");

        // At AUDITED + 12, both have expired -> neutral and prunable.
        _enterEpoch(AUDITED + 12, 0);
        assertEq(_effect().sellerCapBps, BPS);
        assertTrue(verificationRegistry.pruneInactive(SLOT, AGENT));
    }

    function test_h4_multiChunkBadAgentsCatches100SybilSpray() public {
        // Attacker routes 80% to AGENT ($8,000) and splits 20% ($2,000) evenly across 100 unstaked sybils ($20 each).
        accounting.setAgentEpochPoints(AUDITED, AGENT, 8_000e6);
        address buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(AUDITED, buyer, AGENT, 8_000e6);
        for (uint256 k; k < 100; ++k) {
            accounting.setBuyerEpochPoints(AUDITED, buyer, 2_000 + k, 20e6);
        }

        // Duplicate buyer with empty badAgents still reverts BuyersNotAscending.
        vm.startPrank(anyone);
        bytes32 badSub = audits.stageAudit(AUDITED, AGENT);
        address[] memory dup = new address[](2);
        dup[0] = buyer;
        dup[1] = buyer;
        vm.expectRevert(AntseedStateAuditBase.BuyersNotAscending.selector);
        audits.addWitnessChunk(badSub, dup, _noOthers(2));

        // Non-ascending badAgents across continuation chunks reverts OtherAgentsNotAscending.
        bytes32 subId = audits.stageAudit(AUDITED, AGENT);
        uint256[][] memory chunk1 = new uint256[][](1);
        chunk1[0] = new uint256[](32);
        for (uint256 k; k < 32; ++k) chunk1[0][k] = 2_000 + k;
        audits.addWitnessChunk(subId, _one(buyer), chunk1);

        uint256[][] memory overlap = new uint256[][](1);
        overlap[0] = new uint256[](1);
        overlap[0][0] = 2_031; // same as last of chunk1
        vm.expectRevert(AntseedStateAuditBase.OtherAgentsNotAscending.selector);
        audits.addWitnessChunk(subId, _one(buyer), overlap);

        // Feed remaining 68 bad agents across 3 continuation chunks (32 + 32 + 4).
        uint256[][] memory chunk2 = new uint256[][](1);
        chunk2[0] = new uint256[](32);
        for (uint256 k; k < 32; ++k) chunk2[0][k] = 2_032 + k;
        audits.addWitnessChunk(subId, _one(buyer), chunk2);

        uint256[][] memory chunk3 = new uint256[][](1);
        chunk3[0] = new uint256[](32);
        for (uint256 k; k < 32; ++k) chunk3[0][k] = 2_064 + k;
        audits.addWitnessChunk(subId, _one(buyer), chunk3);

        uint256[][] memory chunk4 = new uint256[][](1);
        chunk4[0] = new uint256[](4);
        for (uint256 k; k < 4; ++k) chunk4[0][k] = 2_096 + k;
        audits.addWitnessChunk(subId, _one(buyer), chunk4);

        AntseedStateAuditBase.Submission memory sub = audits.submission(subId);
        assertEq(sub.buyerCount, 1, "buyer counted once across continuation chunks");
        assertEq(sub.witnessedEpochPoints, 8_000e6, "witnessed points counted once");
        assertEq(sub.matchedEpochPoints, 8_000e6, "matched points counted once");

        (AntseedCaptiveBaseAudits.CaptiveRecord memory record, bool recorded) = audits.finalizeAudit(subId);
        vm.stopPrank();
        assertTrue(recorded);
        assertEq(record.tier, 1);
        assertEq(record.captiveShareBps, BPS);
        assertEq(_effect().sellerCapBps, 5_000);
    }

    function test_clearRecordDeletesAndBlocksResubmission() public {
        _confirmHit(AUDITED - 1);
        _confirmHit(AUDITED);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 2);

        // Stage a competing submission before clearRecord to verify post-clear finalization is also blocked.
        address buyer = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        bytes32 stagedBeforeClear = _stageAndWitness(audits, anyone, AUDITED, AGENT, _one(buyer), _noOthers(1), 1);

        audits.clearRecord(AUDITED, AGENT);
        assertEq(_effect().sellerCapBps, 5_000, "the earlier tier-1 hit is still live");
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED - 1);
        assertFalse(audits.recordAt(AUDITED, AGENT).captiveHit);
        assertEq(audits.clearedVersion(AUDITED, AGENT), audits.paramsVersion());

        // A clear blocks both immediate re-submission and pre-staged finalization.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.RecordWasCleared.selector);
        audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.RecordWasCleared.selector);
        audits.finalizeAudit(stagedBeforeClear);

        // A clear after finality works the same: record, live effect and hit go.
        uint256 agentFinal = 11;
        accounting.setAgentEpochPoints(AUDITED - 1, agentFinal, DEFAULT_EPOCH_POINTS);
        address bPrev = _captiveBuyer(AUDITED - 1, agentFinal, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED - 1, agentFinal, _one(bPrev), _noOthers(1));
        accounting.setAgentEpochPoints(AUDITED, agentFinal, DEFAULT_EPOCH_POINTS);
        address bCurr = _captiveBuyer(AUDITED, agentFinal, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        audits.audit(AUDITED, agentFinal, _one(bCurr), _noOthers(1));
        assertEq(audits.latestPenalty(agentFinal).tier, 2);

        _enterEpoch(NOW_EPOCH + 1, 0);
        assertTrue(verificationRegistry.claimableAt(AUDITED));
        audits.clearRecord(AUDITED, agentFinal);
        assertFalse(audits.recordAt(AUDITED, agentFinal).captiveHit);
        assertEq(audits.clearedVersion(AUDITED, agentFinal), audits.paramsVersion());
        assertEq(audits.latestPenalty(agentFinal).tier, 1, "the earlier tier-1 hit is restored");
        assertEq(audits.latestPenalty(agentFinal).auditedEpoch, AUDITED - 1);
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

        // Clearing the earlier ban as well restores the strongest hit still live: tier 2 of AUDITED - 1.
        audits.clearRecord(AUDITED, AGENT);
        assertEq(audits.latestPenalty(AGENT).tier, 2);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, AUDITED - 1);
        assertEq(_effect().sellerCapBps, 2_500);

        // Clearing the remaining hits returns liveEffect to neutral.
        audits.clearRecord(AUDITED - 1, AGENT);
        audits.clearRecord(AUDITED - 2, AGENT);
        assertEq(audits.latestPenalty(AGENT).tier, 0);
        assertEq(_effect().sellerCapBps, BPS);
    }

    /// @dev H-6: Parameter updates never pardon confirmed live bans or wipe strike history, and
    ///      clearing an older-version record does not block auditing under the new version.
    function test_paramsBumpReauditsUnderTheNewRules() public {
        _confirmHit(AUDITED - 2);
        _confirmHit(AUDITED - 1);
        AntseedCaptiveBaseAudits.CaptiveRecord memory r = _confirmHit(AUDITED);
        assertEq(r.tier, 3);

        audits.setStandingParams(25_000e18, 4, 3, 100e6);
        assertEq(_effect().sellerCapBps, 0, "live Tier 3 ban stays frozen across parameter updates");
        assertEq(audits.hitsInWindow(AUDITED, AGENT, 4), 3, "rolling strike history stays intact");

        // Owner clearing an old-version hit does NOT block re-auditing under the new paramsVersion.
        audits.clearRecord(AUDITED, AGENT);
        assertEq(audits.clearedVersion(AUDITED, AGENT), 0, "clearing an old-version record leaves new version open");
        assertEq(_effect().sellerCapBps, 2_500, "earlier Tier 2 ban remains live");

        address buyer = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (, bool recorded) = audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        assertTrue(recorded);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 3, "counts earlier hits in the rolling window");
        assertEq(_effect().sellerCapBps, 0);
    }

    /// @dev REG-1: `reevaluate` refuses to escalate hits recorded under an older `paramsVersion`;
    ///      upgrading across parameter changes requires a fresh `audit()` proving the new rules.
    function test_reg1_reevaluateRejectsOldParamsVersion() public {
        // Under version 1, allow a 75%-captive hit (minCaptiveShareBps = 7_000).
        AntseedCaptiveBaseAudits.CaptiveParams memory p1 = _defaultParams();
        p1.minCaptiveShareBps = 7_000;
        audits.setParams(p1);

        accounting.setAgentEpochPoints(AUDITED, AGENT, 10_000e6);
        address[] memory buyers = new address[](2);
        buyers[0] = _captiveBuyer(AUDITED, AGENT, 7_500e6);
        buyers[1] = _diversifiedBuyer(AUDITED, AGENT, 2_500e6, 2_500e6, 2_500e6, 0);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r1, bool rec1) =
            audits.audit(AUDITED, AGENT, buyers, _noOthers(2));
        assertTrue(rec1);
        assertEq(r1.tier, 1);

        // Governance raises minCaptiveShareBps to 95% and makes 1 hit a 51-epoch Tier-3 ban.
        AntseedCaptiveBaseAudits.CaptiveParams memory p2 = _defaultParams();
        p2.minCaptiveShareBps = 9_500;
        p2.tier1Hits = 1;
        p2.tier2Hits = 1;
        p2.tier3Hits = 1;
        audits.setParams(p2);

        // `reevaluate` MUST NOT retroactively escalate the old 75% hit to Tier 3.
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory afterReeval, bool recorded) = audits.reevaluate(AUDITED, AGENT);
        assertFalse(recorded, "old-version hit cannot be reevaluated under new paramsVersion");
        assertEq(afterReeval.tier, 1);
        assertEq(audits.recordAt(AUDITED, AGENT).tier, 1);
        assertEq(_effect().sellerCapBps, 5_000);

        // Fresh audit also properly rejects the 75% evidence under the new 95% threshold.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        audits.audit(AUDITED, AGENT, buyers, _noOthers(2));

        // A hit that genuinely qualifies under the new params CAN still be upgraded via a fresh audit.
        uint256 fullCaptiveAgent = 77;
        accounting.setAgentEpochPoints(AUDITED, fullCaptiveAgent, 10_000e6);
        address bFull = _captiveBuyer(AUDITED, fullCaptiveAgent, 10_000e6);
        audits.setParams(p1);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory f1,) =
            audits.audit(AUDITED, fullCaptiveAgent, _one(bFull), _noOthers(1));
        assertEq(f1.tier, 1);

        audits.setParams(p2);
        vm.prank(anyone);
        (, bool reevalFull) = audits.reevaluate(AUDITED, fullCaptiveAgent);
        assertFalse(reevalFull, "reevaluate still refuses mismatched version");

        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory f2, bool recFull) =
            audits.audit(AUDITED, fullCaptiveAgent, _one(bFull), _noOthers(1));
        assertTrue(recFull, "fresh audit upgrades when evidence satisfies new params");
        assertEq(f2.tier, 3);
        assertEq(audits.liveEffect(fullCaptiveAgent).sellerCapBps, 0);
    }

    /// @dev Cross-version re-audit cannot shorten an existing hit's `validUntilEpoch` even when
    ///      a newer `paramsVersion` assigns a higher tier with a shorter `validityEpochs`.
    function test_crossVersionReauditNeverShortensLivePenalty() public {
        // Under default params (validityEpochs = 8, tier2Hits = 2), confirm a Tier-1 hit for AUDITED (validUntil = AUDITED + 8).
        accounting.setAgentEpochPoints(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        address buyer = _captiveBuyer(AUDITED, AGENT, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r1, bool rec1) =
            audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        assertTrue(rec1);
        assertEq(r1.tier, 1);
        assertEq(r1.validUntilEpoch, AUDITED + 8);
        assertEq(_effect().sellerCapBps, 5_000);

        // Governance shortens validityEpochs to 2 and lowers tier2Hits to 1.
        AntseedCaptiveBaseAudits.CaptiveParams memory shorter = _defaultParams();
        shorter.validityEpochs = 2;
        shorter.tier2Hits = 1;
        audits.setParams(shorter);

        // At AUDITED + 2 (still within windowEpochs = 4), a fresh audit evaluates to Tier 2 with
        // validUntil = AUDITED + 2 (already expired), which MUST NOT replace or shorten the Tier-1 hit.
        _enterEpoch(AUDITED + 2, 0);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r2, bool rec2) =
            audits.audit(AUDITED, AGENT, _one(buyer), _noOthers(1));
        assertFalse(rec2, "re-audit with shorter validUntilEpoch must be rejected");
        assertEq(r2.tier, 2);
        assertEq(r2.validUntilEpoch, AUDITED + 2);

        AntseedCaptiveBaseAudits.CaptiveRecord memory stored = audits.recordAt(AUDITED, AGENT);
        assertEq(stored.tier, 1, "original Tier-1 record stays intact");
        assertEq(stored.validUntilEpoch, AUDITED + 8);
        assertEq(_effect().sellerCapBps, 5_000, "live Tier-1 penalty is not erased");
        assertEq(_effect().buyerCapBps, 5_000);

        // Penalty remains live through AUDITED + 7 and expires at AUDITED + 8.
        _enterEpoch(AUDITED + 7, 0);
        assertEq(_effect().sellerCapBps, 5_000, "still live through AUDITED + 7");
        assertEq(audits.latestPenalty(AGENT).validUntilEpoch, AUDITED + 8);

        _enterEpoch(AUDITED + 8, 0);
        assertEq(_effect().sellerCapBps, BPS, "expires cleanly at AUDITED + 8");
    }

    /// @dev REG-3: Changing tier caps via `setParams` never carries an expired stricter cap past
    ///      expiry and keeps `liveEffect()`, `latestPenalty()`, and `_rebuildPenaltyCache()` in sync.
    function test_reg3_capChangeNeverFabricatesExpiredCapOrDesyncsViews() public {
        // Case 1 (chronological softening): Tier 1 at cap 20% (until 16), soften to 75%, second Tier 1 (until 18).
        AntseedCaptiveBaseAudits.CaptiveParams memory p = _defaultParams();
        p.windowEpochs = 2;
        p.validityEpochs = 6;
        p.severeValidityEpochs = 10;
        p.tier1Hits = 1;
        p.tier2Hits = 2;
        p.tier3Hits = 2;
        p.tier1CapBps = 2_000;
        p.tier2CapBps = 1_000;
        p.tier3CapBps = 0;
        audits.setParams(p);

        _enterEpoch(11, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory hit10 = _confirmHit(10);
        assertEq(hit10.tier, 1);
        assertEq(hit10.validUntilEpoch, 16);
        assertEq(_effect().sellerCapBps, 2_000);
        assertEq(audits.latestPenalty(AGENT).sellerCapBps, 2_000);

        // Soften tier1CapBps from 20% to 75%.
        p.tier1CapBps = 7_500;
        audits.setParams(p);

        // Confirm second Tier 1 at epoch 12 (outside 2-epoch window [11..12] => still Tier 1, validUntil 18).
        _enterEpoch(13, 1_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory hit12 = _confirmHit(12);
        assertEq(hit12.tier, 1);
        assertEq(hit12.validUntilEpoch, 18);

        // Both during overlap (epoch 13) and after epoch 10 expires (epoch 16..17), liveEffect and latestPenalty agree on 75%.
        assertEq(_effect().sellerCapBps, 7_500, "liveEffect uses current tier1CapBps");
        assertEq(audits.latestPenalty(AGENT).sellerCapBps, 7_500, "latestPenalty matches liveEffect");
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, 12);
        assertEq(audits.latestPenalty(AGENT).validUntilEpoch, 18);

        _enterEpoch(16, 0);
        assertEq(_effect().sellerCapBps, 7_500, "expired 20% cap is never extended into epochs 16..17");
        assertEq(audits.latestPenalty(AGENT).sellerCapBps, 7_500);
        assertEq(audits.latestPenalty(AGENT).auditedEpoch, 12);

        // Clearing epoch 10 rebuilds cache without jumping liveEffect.
        audits.clearRecord(10, AGENT);
        assertEq(_effect().sellerCapBps, 7_500, "rebuild keeps liveEffect identical");
        assertEq(audits.latestPenalty(AGENT).sellerCapBps, 7_500);

        // Case 2 (out-of-order tightening): epoch 14 audited first at 75% (until 20), tighten to 20%, then epoch 11 audited (until 17).
        uint256 agentB = 88;
        p.windowEpochs = 4;
        p.tier1Hits = 1;
        p.tier2Hits = 3;
        p.tier3Hits = 4;
        p.tier1CapBps = 7_500;
        audits.setParams(p);

        _enterEpoch(15, 1_000);
        accounting.setAgentEpochPoints(14, agentB, DEFAULT_EPOCH_POINTS);
        address b14 = _captiveBuyer(14, agentB, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r14,) = audits.audit(14, agentB, _one(b14), _noOthers(1));
        assertEq(r14.tier, 1);
        assertEq(r14.validUntilEpoch, 20);

        p.tier1CapBps = 2_000;
        audits.setParams(p);

        accounting.setAgentEpochPoints(11, agentB, DEFAULT_EPOCH_POINTS);
        address b11 = _captiveBuyer(11, agentB, DEFAULT_EPOCH_POINTS);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory r11,) = audits.audit(11, agentB, _one(b11), _noOthers(1));
        assertEq(r11.tier, 1);
        assertEq(r11.validUntilEpoch, 17);

        // At epoch 18 (epoch 11 expired, epoch 14 still live until 20): latestPenalty MUST still point to live epoch 14.
        _enterEpoch(18, 0);
        assertEq(audits.liveEffect(agentB).sellerCapBps, 2_000);
        AntseedCaptiveBaseAudits.CaptiveRecord memory latestB = audits.latestPenalty(agentB);
        assertEq(latestB.auditedEpoch, 14, "latestPenalty keeps longest-lived epoch 14, not expired epoch 11");
        assertEq(latestB.validUntilEpoch, 20);
        assertEq(latestB.sellerCapBps, 2_000, "latestPenalty matches liveEffect");

        _enterEpoch(20, 0);
        assertEq(audits.liveEffect(agentB).sellerCapBps, BPS);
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
        assertEq(audits.clearedVersion(AUDITED - 1, AGENT), 0, "no record to clear");
        _confirmHit(AUDITED - 1);
        assertEq(audits.hitsInWindow(AUDITED - 1, AGENT, 4), 1);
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

        assertEq(_effect().sellerCapBps, 2_500, "confirmed live penalty stays active across parameter changes");
        assertEq(audits.recordAt(AUDITED, AGENT).sellerCapBps, 2_500, "the record stays as recorded");
    }

    /// @dev Established seller (`AntseedStateAuditBase`): enough active stake and enough active
    ///      epochs in the lookback.
    function test_establishedSeller() public {
        assertFalse(audits.isEstablishedSeller(NOW_EPOCH, 0));
        assertFalse(audits.isEstablishedSeller(NOW_EPOCH, AGENT), "no stake");
        _makeEstablishedSeller(AGENT, NOW_EPOCH);
        assertTrue(audits.isEstablishedSeller(NOW_EPOCH, AGENT));
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertFalse(audits.isEstablishedSeller(NOW_EPOCH, AGENT), "too few active epochs");
        _makeEstablishedSeller(AGENT, NOW_EPOCH);

        // Unreadable stake reverts (fail-closed) rather than proving an agent is non-established.
        pools.setReverts(true);
        vm.expectRevert("pools down");
        audits.isEstablishedSeller(NOW_EPOCH, AGENT);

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

        _makeEstablishedSeller(AGENT, NOW_EPOCH);
        vm.expectEmit(false, false, false, true, address(audits));
        emit AntseedStateAuditBase.StandingParamsSet(50_000e18, 2, 1, 100e6);
        audits.setStandingParams(50_000e18, 2, 1, 100e6);
        assertFalse(audits.isEstablishedSeller(NOW_EPOCH, AGENT), "below the new stake floor");
        pools.setFlatStake(AGENT, 50_000e18);
        accounting.setAgentEpochPoints(NOW_EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(NOW_EPOCH - 2, AGENT, 0);
        assertTrue(audits.isEstablishedSeller(NOW_EPOCH, AGENT), "one active epoch in a lookback of two");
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
        AntseedAuditorRegistry otherRegistry = _newAuditorRegistry(address(otherGate));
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
