// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { ActivityTestBase, TestHeaders } from "./ActivityTestBase.sol";

contract AntseedVerificationPolicyTest is ActivityTestBase {
    uint256 private constant EPOCH = 10;
    uint256 private constant RAW = 1_000_000;
    uint256 private constant AGENT = 7;

    address private seller = address(0x5E11);
    address private diversifiedBuyer = address(0xD1);
    address private captiveBuyer = address(0xC1);
    MockVerificationModule private moduleA;
    MockVerificationModule private moduleB;

    function setUp() public {
        _deployStack();
        _enterEpoch(EPOCH, 1_000);
        pools.setSeller(seller, AGENT);
        accounting.addBuyerWeighted(diversifiedBuyer, AGENT, 100);
        accounting.addBuyerWeighted(diversifiedBuyer, 99, 100);
        accounting.addBuyerWeighted(captiveBuyer, AGENT, 100);
        moduleA = new MockVerificationModule();
        moduleB = new MockVerificationModule();
        _registerModule(0, address(moduleA));
        _registerModule(1, address(moduleB));
        policy.setPolicyActive(true);
    }

    function _points(address buyer) private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return policy.points(bytes32(0), buyer, seller, RAW, RAW);
    }

    function _mark(MockVerificationModule module) private {
        module.mark(policy, AGENT);
    }

    // ── defaults and admin ───────────────────────────────────────────

    function test_defaults() public {
        AntseedVerificationPolicy fresh = new AntseedVerificationPolicy(
            address(gate), address(accounting), address(pools), address(0), address(this)
        );
        assertFalse(fresh.policyActive(), "shadow mode");
        assertEq(fresh.maxTotalBonusBps(), 5_000);
        assertEq(fresh.minExternalSpendBps(), 1_000);
        assertEq(fresh.moduleCallGasLimit(), 100_000);
        assertEq(fresh.claimDelayEpochs(), 1);
        assertEq(fresh.minStandingStake(), 25_000e18);
        assertEq(fresh.standingLookbackEpochs(), 4);
        assertEq(fresh.standingMinActiveEpochs(), 3);
        assertEq(fresh.standingMinEpochPoints(), 100e6);
        assertEq(fresh.emissionsGate(), address(gate));
        assertEq(fresh.epochStartTime(2), GENESIS + 2 * EPOCH_DURATION);
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        new AntseedVerificationPolicy(address(0x1234), address(accounting), address(pools), address(0), address(this));
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(0x1234), address(this));
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setBonusParams(5_001, 1_000);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setBonusParams(5_000, 10_001);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setModuleCallGasLimit(24_999);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setModuleCallGasLimit(1_000_001);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setStandingParams(1, 0, 0, 1);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setStandingParams(1, 17, 3, 1);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setStandingParams(1, 4, 5, 1);
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setClaimDelayEpochs(53);

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        policy.setPolicyActive(false);
        vm.expectRevert();
        policy.setModule(2, address(moduleA), _openGuardrails());
        vm.expectRevert();
        policy.pause();
        vm.stopPrank();
    }

    /// @dev F6: a zero delay would make an epoch claimable before audits of it can land.
    function test_f6_claimDelayAtLeastOneEpoch() public {
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setClaimDelayEpochs(0);
        policy.setClaimDelayEpochs(2);
        assertTrue(policy.claimableAt(EPOCH - 2), "already final");
        assertFalse(policy.claimableAt(EPOCH - 1));
        _enterEpoch(EPOCH + 1, 0);
        assertFalse(policy.claimableAt(EPOCH - 1), "two epochs behind now");
        _enterEpoch(EPOCH + 2, 0);
        assertTrue(policy.claimableAt(EPOCH - 1));
    }

    // ── module registry ──────────────────────────────────────────────

    function test_setModuleValidation() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        address fresh = address(new MockVerificationModule());
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.setModule(16, address(moduleA), g);
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        policy.setModule(2, address(0x1234), g);
        g.minSellerCapBps = 10_001;
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setModule(2, fresh, g);
        g = _openGuardrails();
        g.maxBonusBps = 5_001;
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setModule(2, fresh, g);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.setModuleEnabled(5, true);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.moduleSlot(16);
    }

    function test_moduleHoldsOneSlotAndReplacementFreesTheOld() public {
        vm.expectRevert(AntseedVerificationPolicy.ModuleInOtherSlot.selector);
        policy.setModule(2, address(moduleA), _openGuardrails());

        uint32 version = policy.moduleSlot(1).configVersion;
        MockVerificationModule replacement = new MockVerificationModule();
        policy.setModule(1, address(replacement), _openGuardrails());
        assertEq(policy.moduleSlotPlusOne(address(moduleB)), 0, "the old module lost its slot");
        assertEq(policy.moduleSlotPlusOne(address(replacement)), 2);
        assertEq(policy.moduleSlot(1).configVersion, version + 1);
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        moduleB.mark(policy, AGENT);

        policy.setModule(1, address(replacement), _openGuardrails());
        assertEq(policy.moduleSlot(1).configVersion, version + 2, "re-setting the same module bumps the version");
        policy.setModuleEnabled(1, false);
        assertFalse(policy.moduleSlot(1).enabled);
        assertEq(policy.configuredSlots(), 3);
    }

    function test_markActive() public {
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        policy.markActive(AGENT);
        policy.setModuleEnabled(1, false);
        _mark(moduleB);
        assertEq(policy.agentActiveMask(AGENT), 2, "a disabled module still marks, for shadow mode");
        _mark(moduleA);
        _mark(moduleA);
        assertEq(policy.agentActiveMask(AGENT), 3);

        // M-01: pause stops point adjustments, never audit intake.
        policy.pause();
        moduleA.mark(policy, 8);
        moduleA.penalize(policy, EPOCH, 8);
        assertEq(policy.agentActiveMask(8), 1);
        assertEq(policy.penalizedAgents(EPOCH)[0], 8);
    }

    function test_markPenalized_dedupedCappedAndFinal() public {
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        policy.markPenalized(EPOCH, AGENT);
        moduleA.penalize(policy, EPOCH, AGENT);
        moduleB.penalize(policy, EPOCH, AGENT);
        assertEq(policy.penalizedAgents(EPOCH).length, 1);

        for (uint256 i = 100; i < 140; ++i) {
            moduleA.penalize(policy, EPOCH - 1, i);
        }
        assertEq(policy.penalizedAgents(EPOCH - 1).length, 32);

        // F6: once claimable, an epoch's penalized list never grows.
        moduleA.penalize(policy, EPOCH - 2, AGENT);
        assertTrue(policy.claimableAt(EPOCH - 2));
        assertEq(policy.penalizedAgents(EPOCH - 2).length, 0);
    }

    // ── settlement path ──────────────────────────────────────────────

    function test_shadowModeLeavesPointsButShowsMultipliers() public {
        moduleA.setLive(5_000, 5_000, 10_000, 0, 1);
        _mark(moduleA);
        policy.setPolicyActive(false);
        (uint256 s, uint256 b) = _points(captiveBuyer);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (uint16 sellerDiv, uint16 buyerDiv, uint16 sellerCap, uint16 buyerCap, bool fault) =
            policy.agentMultipliers(AGENT);
        assertEq(sellerDiv, 5_000);
        assertEq(buyerDiv, 10_000);
        assertEq(sellerCap, 5_000);
        assertEq(buyerCap, 5_000);
        assertTrue(fault);
    }

    function test_cleanAgentCostsOneReadAndNoModuleCall() public {
        moduleA.setLive(0, 0, 0, 0, 1);
        vm.record();
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        (bytes32[] memory reads,) = vm.accesses(address(policy));
        assertEq(reads.length, 1, "one storage read of the policy");
        assertEq(s, RAW);
        assertEq(b, RAW);
        (bytes32[] memory moduleReads,) = vm.accesses(address(moduleA));
        assertEq(moduleReads.length, 0, "no module call");
    }

    function test_unknownSellerAndZeroPoints() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 0, 1);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, address(0xDEAD), RAW, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (s, b) = policy.points(bytes32(0), captiveBuyer, seller, 0, 0);
        assertEq(s + b, 0);
    }

    function test_pausedLeavesPoints() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 0, 1);
        policy.pause();
        (uint256 s,) = _points(captiveBuyer);
        assertEq(s, RAW);
    }

    function test_capsMultiplyAndBonusesAdd() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(8_000, 7_000, 9_000, 300, 0);
        moduleB.setLive(5_000, 10_000, 10_000, 400, 0);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        // seller 8,000 * 5,000 = 4,000 bps, buyer 9,000; both times 1.07.
        assertEq(s, (RAW * 4_000 * 10_700) / BPS / BPS);
        assertEq(b, (RAW * 9_000 * 10_700) / BPS / BPS);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 4_000) / BPS, "a captive buyer's seller gets no bonus");
        assertEq(b, (RAW * 7_000) / BPS);
    }

    function test_totalBonusCapped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 10_000, 4_000, 0);
        moduleB.setLive(10_000, 10_000, 10_000, 4_000, 0);
        (uint256 s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 15_000) / BPS);
        policy.setBonusParams(1_500, 1_000);
        (s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 11_500) / BPS);
    }

    function test_faultSuppressesEveryBonus() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 10_000, 2_000, 0);
        moduleB.setLive(9_600, 9_600, 10_000, 0, 1);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 9_600) / BPS);
        assertEq(b, RAW);
    }

    function test_guardrailsClampARogueModule() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 5_000;
        g.minCaptiveBuyerCapBps = 6_000;
        g.minBuyerCapBps = 7_000;
        g.maxBonusBps = 1_000;
        policy.setModule(0, address(moduleA), g);
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 50_000, 1);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 5_000 * 11_000) / BPS / BPS, "floor and bonus ceiling; its fault is ignored");
        assertEq(b, (RAW * 7_000 * 11_000) / BPS / BPS);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 5_000) / BPS);
        assertEq(b, (RAW * 6_000) / BPS);

        moduleA.setLive(type(uint256).max, 60_000, 10_001, 0, 0);
        (s, b) = _points(captiveBuyer);
        assertEq(s, RAW, "caps above 10,000 clamp to neutral");
        assertEq(b, RAW);
    }

    function test_faultOnlyFromModulesAllowedToSetIt() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.canSetFault = false;
        policy.setModule(1, address(moduleB), g);
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 10_000, 1_000, 0);
        moduleB.setLive(10_000, 10_000, 10_000, 0, 1);
        (uint256 s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 11_000) / BPS);
    }

    function test_disabledSlotIgnored() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 0, 1);
        policy.setModuleEnabled(0, false);
        (uint256 s,) = _points(captiveBuyer);
        assertEq(s, RAW);
    }

    // ── fail open ────────────────────────────────────────────────────

    function test_failOpen_brokenModulesAreSkipped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleB.setLive(5_000, 5_000, 10_000, 0, 1);
        MockVerificationModule.Mode[4] memory modes = [
            MockVerificationModule.Mode.REVERT,
            MockVerificationModule.Mode.BURN_GAS,
            MockVerificationModule.Mode.SHORT_RETURN,
            MockVerificationModule.Mode.HUGE_RETURN
        ];
        for (uint256 i; i < modes.length; ++i) {
            moduleA.setMode(modes[i]);
            (uint256 s, uint256 b) = _points(captiveBuyer);
            assertEq(s, (RAW * 5_000) / BPS, "the healthy module still applies");
            assertEq(b, (RAW * 5_000) / BPS);
        }
    }

    function test_failOpen_starvedCallRevertsInsteadOfSkipping() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 0, 1);
        (bool ok,) = address(policy).call{ gas: 90_000 }(
            abi.encodeCall(policy.points, (bytes32(0), captiveBuyer, seller, RAW, RAW))
        );
        assertFalse(ok, "a settler cannot starve a module to skip its penalty");
        (ok,) = address(policy).call{ gas: 300_000 }(
            abi.encodeCall(policy.points, (bytes32(0), captiveBuyer, seller, RAW, RAW))
        );
        assertTrue(ok);
    }

    function test_failOpen_throughTheRegistryChain() public {
        _mark(moduleA);
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(policy));
        (uint256 s, uint256 b) = chain.points(bytes32(0), captiveBuyer, seller, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    // ── F8: diversification ──────────────────────────────────────────

    function test_f8_dustExternalSpendIsCaptive() public {
        address dusty = address(0xD057);
        accounting.addBuyerWeighted(dusty, AGENT, 1e18);
        accounting.addBuyerWeighted(dusty, 99, 1);
        assertFalse(policy.buyerIsDiversified(dusty, AGENT), "1 wei outside is not diversification");
        address tenth = address(0x7E47);
        accounting.addBuyerWeighted(tenth, AGENT, 900);
        accounting.addBuyerWeighted(tenth, 99, 100);
        assertTrue(policy.buyerIsDiversified(tenth, AGENT), "exactly 10%");
        address under = address(0x0DE7);
        accounting.addBuyerWeighted(under, AGENT, 901);
        accounting.addBuyerWeighted(under, 99, 100);
        assertFalse(policy.buyerIsDiversified(under, AGENT));
        assertFalse(policy.buyerIsDiversified(address(0x4E3), AGENT), "no history");
        assertFalse(policy.buyerIsDiversified(captiveBuyer, AGENT));

        policy.setBonusParams(5_000, 0);
        assertTrue(policy.buyerIsDiversified(dusty, AGENT), "0 means any outside spend");

        _mark(moduleA);
        moduleA.setLive(10_000, 10_000, 10_000, 1_000, 0);
        policy.setBonusParams(5_000, 1_000);
        (uint256 s, uint256 b) = policy.points(bytes32(0), dusty, seller, RAW, RAW);
        assertEq(s, RAW, "no bonus for a dust-diversified buyer");
        assertEq(b, RAW);
    }

    /// @dev I-05: a buyer whose history cannot be read counts as captive: the penalty still applies.
    function test_i05_unreadableAccountingCountsAsCaptive() public {
        _mark(moduleA);
        moduleA.setLive(5_000, 4_000, 10_000, 1_000, 0);
        accounting.setReverts(true);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 5_000) / BPS);
        assertEq(b, (RAW * 4_000) / BPS);
    }

    // ── claim gate ───────────────────────────────────────────────────

    function test_claimGate() public {
        assertFalse(policy.claimableAt(EPOCH - 1));
        assertTrue(policy.claimableAt(EPOCH - 2));
        moduleA.setEpoch(6_400);
        moduleB.setEpoch(5_000);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), 3_200, "caps multiply");

        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.minSellerCapBps = 10_000;
        policy.setModule(1, address(moduleB), g);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), 6_400, "a slot that cannot cut sellers is skipped");
        policy.setModuleEnabled(0, false);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), BPS);
        policy.setModuleEnabled(0, true);
        moduleA.setEpoch(0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), 0);
    }

    // ── standing ─────────────────────────────────────────────────────

    function test_standing() public {
        assertFalse(policy.isInGoodStanding(EPOCH, 0));
        assertFalse(policy.isInGoodStanding(EPOCH, AGENT), "no stake");
        _makeGoodStanding(AGENT, EPOCH);
        assertTrue(policy.isInGoodStanding(EPOCH, AGENT));
        accounting.setAgentEpochPoints(EPOCH - 1, AGENT, 0);
        accounting.setAgentEpochPoints(EPOCH - 2, AGENT, 0);
        assertFalse(policy.isInGoodStanding(EPOCH, AGENT), "too few active epochs");
        _makeGoodStanding(AGENT, EPOCH);

        moduleA.setDisqualifies(true);
        assertFalse(policy.isInGoodStanding(EPOCH, AGENT));
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.canDisqualifyStanding = false;
        policy.setModule(0, address(moduleA), g);
        assertTrue(policy.isInGoodStanding(EPOCH, AGENT), "only slots allowed to cost standing are asked");

        pools.setReverts(true);
        assertFalse(policy.isInGoodStanding(EPOCH, AGENT), "unreadable stake");
    }

    // ── hardening ────────────────────────────────────────────────────

    /// @dev H-04: only an enabled slot that can cut the seller adds to the penalized list.
    function test_h04_penalizedListOnlyFromSlotsThatCutSellers() public {
        policy.setModuleEnabled(0, false);
        moduleA.penalize(policy, EPOCH, AGENT);
        assertEq(policy.penalizedAgents(EPOCH).length, 0, "disabled slot");
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.minSellerCapBps = 10_000;
        policy.setModule(1, address(moduleB), g);
        moduleB.penalize(policy, EPOCH, AGENT);
        assertEq(policy.penalizedAgents(EPOCH).length, 0, "bonus-only slot");
    }

    /// @dev H-04: raising the claim delay never reopens a final epoch.
    function test_h04_raisingClaimDelayNeverReopensFinalEpochs() public {
        assertTrue(policy.claimableAt(EPOCH - 2));
        policy.setClaimDelayEpochs(3);
        assertEq(policy.highestFinalizedEpochPlusOne(), EPOCH - 1);
        assertTrue(policy.claimableAt(EPOCH - 2), "stays final");
        assertFalse(policy.claimableAt(EPOCH - 1));
        _enterEpoch(EPOCH + 2, 0);
        assertFalse(policy.claimableAt(EPOCH - 1));
        _enterEpoch(EPOCH + 3, 0);
        assertTrue(policy.claimableAt(EPOCH - 1));
        policy.setClaimDelayEpochs(1);
        assertTrue(policy.claimableAt(EPOCH + 1));
        assertFalse(policy.claimableAt(EPOCH + 2));
    }

    function test_h04_genesisEpochIsNotFinal() public {
        _enterEpoch(0, 0);
        assertFalse(policy.claimableAt(0));
        policy.setClaimDelayEpochs(2);
        assertEq(policy.highestFinalizedEpochPlusOne(), 0);
        assertFalse(policy.claimableAt(0));
    }

    /// @dev H-04: enabling, disabling, re-guarding or removing a slot never moves a final epoch's claim.
    function test_h04_moduleChangesNeverMoveFinalClaims() public {
        moduleA.setEpoch(6_400);
        _enterEpoch(EPOCH + 3, 0);
        assertTrue(policy.claimableAt(EPOCH));
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 2), 6_400);

        policy.setModuleEnabled(0, false);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400, "final epoch kept");
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 2), BPS, "open epoch follows");

        policy.setModuleEnabled(0, true);
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.minSellerCapBps = 8_000;
        policy.setModule(0, address(moduleA), g);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 2), 8_000);

        policy.removeModule(0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 2), BPS);
        (address module, bool enabled, uint16 minCap) = policy.claimConfigAt(0, EPOCH);
        assertEq(module, address(moduleA));
        assertTrue(enabled);
        assertEq(minCap, 0);
        (module, enabled,) = policy.claimConfigAt(0, EPOCH + 2);
        assertEq(module, address(0));
        assertFalse(enabled);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 2), BPS, "before any module");
    }

    function test_removeModule() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 0, 1);
        policy.removeModule(0);
        assertEq(policy.moduleSlotPlusOne(address(moduleA)), 0);
        assertEq(policy.moduleSlot(0).module, address(0));
        assertEq(policy.configuredSlots(), 2);
        (uint256 s,) = _points(captiveBuyer);
        assertEq(s, RAW);
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        moduleA.mark(policy, AGENT);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.removeModule(0);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.removeModule(16);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        policy.removeModule(1);

        // L-03: moved to another slot, its live agents are marked again with `syncActive`.
        policy.setModule(2, address(moduleA), _openGuardrails());
        (s,) = _points(captiveBuyer);
        assertEq(s, RAW, "the old slot's bit no longer reaches it");
        assertTrue(policy.syncActive(2, AGENT));
        (s,) = _points(captiveBuyer);
        assertEq(s, 0);
    }

    /// @dev L-03: anyone may mark an agent a slot's module has a live effect on.
    function test_l03_syncActive() public {
        vm.prank(address(0xA11CE));
        assertFalse(policy.syncActive(0, AGENT), "neutral");
        assertEq(policy.agentActiveMask(AGENT), 0);
        moduleA.setLive(5_000, 10_000, 10_000, 0, 0);
        vm.prank(address(0xA11CE));
        assertTrue(policy.syncActive(0, AGENT));
        assertEq(policy.agentActiveMask(AGENT), 1);
        moduleB.setMode(MockVerificationModule.Mode.REVERT);
        assertFalse(policy.syncActive(1, AGENT), "a failing module marks nothing");
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.syncActive(2, AGENT);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.syncActive(16, AGENT);
    }

    /// @dev I-01: the usage accounting must report the same emissions gate.
    function test_i01_constructorRejectsAccountingOnAnotherGate() public {
        accounting.setEmissionsGate(address(0x1234));
        vm.expectRevert(AntseedVerificationPolicy.GateMismatch.selector);
        new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(0), address(this));
    }

    // ── epoch boundaries ─────────────────────────────────────────────

    function test_epochBoundaries() public {
        bytes32 hash3 = _recordBoundary(3);
        _recordBoundary(4);
        assertEq(policy.epochStartBlock(3), 1_300);
        assertEq(policy.epochStartBlockHash(3), hash3);
        (uint64 startBlock, uint64 endBlock) = policy.epochPeriod(3);
        assertEq(startBlock, 1_300);
        assertEq(endBlock, 1_399);
        _recordBoundary(3);
        (startBlock, endBlock) = policy.epochPeriod(5);
        assertEq(startBlock + endBlock, 0);
    }

    function test_epochBoundaryConflictReverts() public {
        _recordBoundary(3);
        uint256 start = policy.epochStartTime(3);
        // Another pair of headers for the same boundary, one block later.
        bytes memory previous = TestHeaders.header(keccak256("other-parent"), 1_300, start - 1);
        bytes memory first = TestHeaders.header(keccak256(previous), 1_301, start);
        vm.roll(1_400);
        vm.setBlockhash(1_301, keccak256(first));
        vm.expectRevert(abi.encodeWithSelector(AntseedVerificationPolicy.EpochStartBlockConflict.selector, 3, 1_300));
        policy.recordEpochStartBlock(3, first, previous);
    }
}
