// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { ActivityTestBase } from "./modules/ActivityTestBase.sol";

contract AntseedVerificationRegistryTest is ActivityTestBase {
    uint256 private constant EPOCH = 10;
    uint256 private constant RAW = 1_000_000;
    uint256 private constant AGENT = 7;

    address private seller = address(0x5E11);
    address private buyer = address(0xB1);
    MockVerificationModule private moduleA;
    MockVerificationModule private moduleB;

    function setUp() public {
        _deployStack();
        _enterEpoch(EPOCH, 1_000);
        pools.setSeller(seller, AGENT);
        moduleA = new MockVerificationModule();
        moduleB = new MockVerificationModule();
        _registerModule(0, address(moduleA));
        _registerModule(1, address(moduleB));
        pointsPolicy.setPolicyActive(true);
    }

    function _points() private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return pointsPolicy.points(bytes32(0), buyer, seller, RAW, RAW);
    }

    function _mark(MockVerificationModule module) private {
        module.mark(verificationRegistry, AGENT);
    }

    // ── defaults and admin ───────────────────────────────────────────

    function test_defaults() public {
        AntseedVerificationRegistry fresh = new AntseedVerificationRegistry(address(gate), address(this));
        assertEq(fresh.maxTotalBonusBps(), 10_000);
        assertEq(fresh.moduleCallGasLimit(), 50_000);
        assertEq(fresh.MAX_MODULE_CALL_GAS(), 250_000);
        assertEq(fresh.graceSeconds(), 0);
        assertEq(fresh.emissionsGate(), address(gate));
        assertEq(fresh.epochStartTime(2), GENESIS + 2 * EPOCH_DURATION);
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0), address(this));
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setMaxTotalBonusBps(10_001);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModuleCallGasLimit(24_999);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModuleCallGasLimit(250_001);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setGraceSeconds(uint32(EPOCH_DURATION + 1));

        vm.startPrank(address(0xBAD));
        vm.expectRevert();
        verificationRegistry.setModule(2, address(moduleA), _openGuardrails());
        vm.stopPrank();
    }

    // ── audit window ─────────────────────────────────────────────────

    function _freshRegistry() private returns (AntseedVerificationRegistry fresh) {
        fresh = new AntseedVerificationRegistry(address(gate), address(this));
    }

    /// @dev The default (no grace) matches M003: epoch E is audited only during E and is
    ///      final from the first second of E + 1.
    function test_window_defaultsMatchM003() public {
        AntseedVerificationRegistry fresh = _freshRegistry();
        assertTrue(fresh.isAuditWindowOpen(EPOCH));
        assertFalse(fresh.isAuditWindowOpen(EPOCH - 1));
        assertFalse(fresh.isAuditWindowOpen(EPOCH + 1), "never a future epoch");
        assertFalse(fresh.claimableAt(EPOCH));
        assertTrue(fresh.claimableAt(EPOCH - 1));

        vm.warp(fresh.epochStartTime(EPOCH + 1) - 1);
        assertTrue(fresh.isAuditWindowOpen(EPOCH), "the last second of E");
        _enterEpoch(EPOCH + 1, 0);
        assertFalse(fresh.isAuditWindowOpen(EPOCH), "closed at the first second of E + 1");
        assertTrue(fresh.claimableAt(EPOCH), "and final at once");
        assertFalse(fresh.claimableAt(EPOCH + 1));
    }

    /// @dev A one-day grace keeps E open for audits until a day into E + 1 and final from that
    ///      very second; E stays final through E + 2, while E + 1 gets its own day.
    function test_window_subEpochGrace() public {
        AntseedVerificationRegistry fresh = _freshRegistry();
        vm.expectEmit(false, false, false, true, address(fresh));
        emit AntseedVerificationRegistry.GraceSecondsSet(1 days);
        fresh.setGraceSeconds(1 days);
        _enterEpoch(EPOCH + 1, 0);
        uint256 start = fresh.epochStartTime(EPOCH + 1);
        vm.warp(start + 1 days - 1);
        assertTrue(fresh.isAuditWindowOpen(EPOCH));
        assertFalse(fresh.claimableAt(EPOCH));
        vm.warp(start + 1 days);
        assertFalse(fresh.isAuditWindowOpen(EPOCH));
        assertTrue(fresh.claimableAt(EPOCH), "final the second the window closes");

        _enterEpoch(EPOCH + 2, 0);
        assertTrue(fresh.claimableAt(EPOCH), "stays final");
        assertFalse(fresh.isAuditWindowOpen(EPOCH));
        assertTrue(fresh.isAuditWindowOpen(EPOCH + 1));
        assertFalse(fresh.claimableAt(EPOCH + 1));
    }

    /// @dev A full-epoch grace: E is audited through the last second of E + 1 and final at E + 2.
    function test_window_fullEpochGrace() public {
        AntseedVerificationRegistry fresh = _freshRegistry();
        fresh.setGraceSeconds(uint32(EPOCH_DURATION));
        vm.warp(fresh.epochStartTime(EPOCH + 2) - 1);
        gate.setCurrentEpoch(EPOCH + 1);
        assertTrue(fresh.isAuditWindowOpen(EPOCH), "the last second of E + 1");
        assertFalse(fresh.claimableAt(EPOCH));
        _enterEpoch(EPOCH + 2, 0);
        assertFalse(fresh.isAuditWindowOpen(EPOCH));
        assertTrue(fresh.claimableAt(EPOCH), "final the second the window closes");
        assertFalse(fresh.claimableAt(EPOCH + 1));
    }

    /// @dev Raising the grace never reopens a final epoch to audits.
    function test_window_raisingNeverReopens() public {
        AntseedVerificationRegistry fresh = _freshRegistry();
        _enterEpoch(EPOCH + 1, 0);
        assertTrue(fresh.claimableAt(EPOCH));
        vm.expectEmit(false, false, false, true, address(fresh));
        emit AntseedVerificationRegistry.FinalizedEpochFloorSet(EPOCH + 1);
        fresh.setGraceSeconds(uint32(EPOCH_DURATION));
        assertEq(fresh.highestFinalizedEpochPlusOne(), EPOCH + 1);
        assertTrue(fresh.claimableAt(EPOCH), "stays final");
        assertFalse(fresh.isAuditWindowOpen(EPOCH), "and closed to audits");
        _enterEpoch(EPOCH + 2, 0);
        assertTrue(fresh.claimableAt(EPOCH));
        assertFalse(fresh.claimableAt(EPOCH + 1), "later epochs follow the new setting");
        assertTrue(fresh.isAuditWindowOpen(EPOCH + 1));

        vm.prank(address(0xBAD));
        vm.expectRevert();
        fresh.setGraceSeconds(0);
        fresh.setGraceSeconds(0);
        assertTrue(fresh.claimableAt(EPOCH + 1), "lowering it closes later epochs");
        assertFalse(fresh.isAuditWindowOpen(EPOCH + 1));
    }

    // ── module registry ──────────────────────────────────────────────

    function test_setModuleValidation() public {
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        address fresh = address(new MockVerificationModule());
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.setModule(16, address(moduleA), g);
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        verificationRegistry.setModule(2, address(0x1234), g);
        g.minSellerCapBps = 10_001;
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModule(2, fresh, g);
        g = _openGuardrails();
        g.maxSellerBonusBps = 10_001;
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModule(2, fresh, g);
        g = _openGuardrails();
        g.maxBuyerBonusBps = 10_001;
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModule(2, fresh, g);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.setModuleEnabled(5, true);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.moduleSlot(16);
    }

    function test_moduleHoldsOneSlotAndReplacementFreesTheOld() public {
        vm.expectRevert(AntseedVerificationRegistry.ModuleInOtherSlot.selector);
        verificationRegistry.setModule(2, address(moduleA), _openGuardrails());

        MockVerificationModule replacement = new MockVerificationModule();
        verificationRegistry.setModule(1, address(replacement), _openGuardrails());
        assertEq(verificationRegistry.moduleSlotPlusOne(address(moduleB)), 0, "the old module lost its slot");
        assertEq(verificationRegistry.moduleSlotPlusOne(address(replacement)), 2);
        vm.expectRevert(AntseedVerificationRegistry.NotModule.selector);
        moduleB.mark(verificationRegistry, AGENT);

        verificationRegistry.setModule(1, address(replacement), _openGuardrails());
        assertEq(
            verificationRegistry.moduleSlot(1).module, address(replacement), "re-setting the same module is allowed"
        );
        verificationRegistry.setModuleEnabled(1, false);
        assertFalse(verificationRegistry.moduleSlot(1).enabled);
    }

    function test_markActive() public {
        vm.expectRevert(AntseedVerificationRegistry.NotModule.selector);
        verificationRegistry.markActive(AGENT);
        verificationRegistry.setModuleEnabled(1, false);
        _mark(moduleB);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 2, "a disabled module still marks, for shadow mode");
        _mark(moduleA);
        _mark(moduleA);
        assertEq(verificationRegistry.agentActiveMask(AGENT), 3);

        // Audit intake never depends on the points policy being active.
        pointsPolicy.setPolicyActive(false);
        moduleA.mark(verificationRegistry, 8);
        assertEq(verificationRegistry.agentActiveMask(8), 1);
    }

    // ── settlement path ──────────────────────────────────────────────

    function test_shadowModeLeavesPointsButShowsMultipliers() public {
        moduleA.setLive(5_000, 10_000, 0, 1);
        _mark(moduleA);
        pointsPolicy.setPolicyActive(false);
        (uint256 s, uint256 b) = _points();
        assertEq(s, RAW);
        assertEq(b, RAW);
        (uint16 sellerBps, uint16 buyerBps, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 5_000);
        assertEq(buyerBps, 5_000, "buyer multiplier never exceeds seller multiplier");
        assertTrue(fault);
    }

    function test_cleanAgentCostsOneReadAndNoModuleCall() public {
        moduleA.setLive(0, 0, 0, 1);
        vm.record();
        (uint256 s, uint256 b) = _points();
        (bytes32[] memory reads,) = vm.accesses(address(verificationRegistry));
        assertEq(reads.length, 1, "one storage read of the verification registry");
        assertEq(s, RAW);
        assertEq(b, RAW);
        (bytes32[] memory moduleReads,) = vm.accesses(address(moduleA));
        assertEq(moduleReads.length, 0, "no module call");
    }

    function test_unknownSellerAndZeroPoints() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        (uint256 s, uint256 b) = pointsPolicy.points(bytes32(0), buyer, address(0xDEAD), RAW, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (s, b) = pointsPolicy.points(bytes32(0), buyer, seller, 0, 0);
        assertEq(s + b, 0);
    }

    function test_inactiveLeavesPoints() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        pointsPolicy.setPolicyActive(false);
        (uint256 s,) = _points();
        assertEq(s, RAW);
    }

    function test_capsMultiplyAndBonusesAdd() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(8_000, 7_000, 300, 0);
        moduleB.setLive(5_000, 5_000, 400, 0);
        (uint256 s, uint256 b) = _points();
        // seller 8,000 * 5,000 = 4,000 bps, buyer 7,000 * 5,000 = 3,500 bps; both times 1.07.
        assertEq(s, (RAW * 4_000 * 10_700) / BPS / BPS);
        assertEq(b, (RAW * 3_500 * 10_700) / BPS / BPS);

        // When buyer's product exceeds seller's, buyer clamps to seller.
        moduleA.setLive(8_000, 9_000, 300, 0);
        moduleB.setLive(5_000, 10_000, 400, 0);
        (s, b) = _points();
        assertEq(s, (RAW * 4_000 * 10_700) / BPS / BPS);
        assertEq(b, s, "buyer multiplier clamps to <= seller multiplier");
    }

    function test_totalBonusCapped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 7_000, 0);
        moduleB.setLive(10_000, 10_000, 7_000, 0);
        (uint256 s,) = _points();
        assertEq(s, (RAW * 20_000) / BPS);
        verificationRegistry.setMaxTotalBonusBps(1_500);
        (s,) = _points();
        assertEq(s, (RAW * 11_500) / BPS);
    }

    function test_faultSuppressesEveryBonus() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 2_000, 0);
        moduleB.setLive(9_600, 10_000, 0, 1);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 9_600) / BPS);
        assertEq(b, s, "fault suppresses bonuses and clamps buyer to <= seller");
    }

    function test_guardrailsClampARogueModule() public {
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 5_000;
        g.minBuyerCapBps = 7_000;
        g.maxSellerBonusBps = 1_000;
        g.maxBuyerBonusBps = 1_000;
        verificationRegistry.setModule(0, address(moduleA), g);
        _mark(moduleA);
        moduleA.setLive(0, 0, 50_000, 1);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 5_000 * 11_000) / BPS / BPS, "floor and bonus ceiling; its fault is ignored");
        assertEq(b, s, "buyer multiplier is clamped to <= seller multiplier");

        moduleA.setLive(type(uint256).max, 10_001, 0, 0);
        (s, b) = _points();
        assertEq(s, RAW, "caps above 10,000 clamp to neutral");
        assertEq(b, RAW);
    }

    /// @dev Option 3.5: seller and buyer bonuses are separate, each with its own guardrail.
    function test_asymmetricBonusesAndGuardrails() public {
        _mark(moduleA);
        moduleA.setLiveSplit(10_000, 10_000, 1_000, 0, 0);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 11_000) / BPS, "the seller earns its bonus");
        assertEq(b, RAW, "the buyer none");
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 11_000);
        assertEq(buyerBps, BPS);

        moduleA.setLiveSplit(10_000, 10_000, 3_000, 2_000, 0);
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.maxSellerBonusBps = 500;
        g.maxBuyerBonusBps = 1_000;
        verificationRegistry.setModule(0, address(moduleA), g);
        (s, b) = _points();
        assertEq(s, (RAW * 10_500) / BPS);
        assertEq(b, s, "buyer multiplier never exceeds seller multiplier");
    }

    function test_faultOnlyFromModulesAllowedToSetIt() public {
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.canRevokeBonuses = false;
        verificationRegistry.setModule(1, address(moduleB), g);
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 1_000, 0);
        moduleB.setLive(10_000, 10_000, 0, 1);
        (uint256 s,) = _points();
        assertEq(s, (RAW * 11_000) / BPS);
    }

    function test_disabledSlotIgnored() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.setModuleEnabled(0, false);
        (uint256 s,) = _points();
        assertEq(s, RAW);
    }

    // ── fail open ────────────────────────────────────────────────────

    function test_failOpen_brokenModulesAreSkipped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleB.setLive(5_000, 5_000, 0, 1);
        MockVerificationModule.Mode[4] memory modes = [
            MockVerificationModule.Mode.REVERT,
            MockVerificationModule.Mode.BURN_GAS,
            MockVerificationModule.Mode.SHORT_RETURN,
            MockVerificationModule.Mode.HUGE_RETURN
        ];
        for (uint256 i; i < modes.length; ++i) {
            moduleA.setMode(modes[i]);
            (uint256 s, uint256 b) = _points();
            assertEq(s, (RAW * 5_000) / BPS, "the healthy module still applies");
            assertEq(b, (RAW * 5_000) / BPS);
        }
    }

    function test_failOpen_starvedCallRevertsInsteadOfSkipping() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        (bool ok, bytes memory ret) = address(pointsPolicy).call{ gas: 50_000 }(
            abi.encodeCall(pointsPolicy.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertFalse(ok, "a settler cannot starve a module to skip its penalty");
        assertEq(ret.length, 0, "settlement starvation burns frame gas via invalid()");
        (ok,) = address(pointsPolicy).call{ gas: 200_000 }(
            abi.encodeCall(pointsPolicy.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertTrue(ok);
    }

    function test_failOpen_throughTheRegistryChain() public {
        _mark(moduleA);
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(pointsPolicy));
        (uint256 s, uint256 b) = chain.points(bytes32(0), buyer, seller, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    // ── buyer caps ───────────────────────────────────────────────────

    /// @dev The buyer's multiplier may fall below the seller's, but is always clamped so it can
    ///      never exceed the seller's (preserving `buyerPoints <= sellerPoints` for state audits).
    function test_buyerCapIndependentOfSellerCap() public {
        _mark(moduleA);
        moduleA.setLiveSplit(4_000, 10_000, 1_000, 2_000, 0);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 4_000 * 11_000) / BPS / BPS);
        assertEq(b, s, "buyer multiplier never exceeds seller multiplier");

        moduleA.setLiveSplit(10_000, 2_000, 0, 0, 1);
        (s, b) = _points();
        assertEq(s, RAW);
        assertEq(b, (RAW * 2_000) / BPS, "a buyer cap below the seller's stays below it");
        (uint16 sellerBps, uint16 buyerBps, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, BPS);
        assertEq(buyerBps, 2_000);
        assertTrue(fault);
    }

    /// @dev A penalty module that cuts both sides to 0 (buyer cap equal to seller cap, open floors)
    ///      zeroes every buyer of the agent, and an honest agent's buyers get every bonus.
    function test_caughtAgentZeroesBothSidesAndHonestAgentPaysBonuses() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        (uint256 s, uint256 b) = _points();
        assertEq(s, 0);
        assertEq(b, 0);
        moduleA.setLive(10_000, 10_000, 1_000, 0);
        (s, b) = _points();
        assertEq(s, (RAW * 11_000) / BPS);
        assertEq(b, (RAW * 11_000) / BPS);
    }

    // ── settlement multipliers ───────────────────────────────────────

    /// @dev An agent no module marked costs one storage read of the registry and no module call.
    function test_settlementMultipliers_cleanAgentIsOneRead() public {
        moduleA.setLive(0, 0, 0, 1);
        vm.record();
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        (bytes32[] memory reads,) = vm.accesses(address(verificationRegistry));
        assertEq(reads.length, 1);
        assertEq(sellerBps, BPS);
        assertEq(buyerBps, BPS);
        (bytes32[] memory moduleReads,) = vm.accesses(address(moduleA));
        assertEq(moduleReads.length, 0, "no module call");
    }

    /// @dev Settlement and view multipliers agree; only the settlement read reverts when a caller
    ///      starves the module calls, and a failing module is skipped in both.
    function test_settlementMultipliers_matchViewAndRevertWhenStarved() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLiveSplit(8_000, 6_000, 0, 0, 1);
        moduleB.setMode(MockVerificationModule.Mode.REVERT);
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        (uint16 sellerView, uint16 buyerView, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 8_000);
        assertEq(buyerBps, 6_000);
        assertEq(sellerView, sellerBps);
        assertEq(buyerView, buyerBps);
        assertTrue(fault);

        uint256 gasBefore = gasleft();
        (bool ok, bytes memory ret) = address(verificationRegistry).call{ gas: 50_000 }(
            abi.encodeCall(verificationRegistry.settlementMultipliers, (AGENT))
        );
        uint256 gasUsed = gasBefore - gasleft();
        assertFalse(ok);
        assertEq(ret.length, 0, "settlementMultipliers executes invalid() instead of clean revert");
        assertGt(gasUsed, 45_000, "invalid() consumes the frame gas instead of refunding it");

        // pruneInactive still uses a clean InsufficientGas() revert.
        (ok, ret) = address(verificationRegistry).call{ gas: 50_000 }(
            abi.encodeCall(verificationRegistry.pruneInactive, (0, AGENT))
        );
        assertFalse(ok);
        assertEq(bytes4(ret), AntseedVerificationRegistry.InsufficientGas.selector);

        (ok,) = address(verificationRegistry).call{ gas: 50_000 }(
            abi.encodeCall(verificationRegistry.agentMultipliers, (AGENT))
        );
        assertTrue(ok, "the view never demands the full stipend");
    }

    // ── hardening ────────────────────────────────────────────────────

    function test_h04_genesisEpochIsNotFinal() public {
        _enterEpoch(0, 0);
        assertFalse(verificationRegistry.claimableAt(0));
        verificationRegistry.setGraceSeconds(0);
        assertEq(verificationRegistry.highestFinalizedEpochPlusOne(), 0);
        assertFalse(verificationRegistry.claimableAt(0));
        _enterEpoch(1, 0);
        assertTrue(verificationRegistry.claimableAt(0), "no grace: final at once");
    }

    function test_removeModule() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.removeModule(0);
        assertEq(verificationRegistry.moduleSlotPlusOne(address(moduleA)), 0);
        assertEq(verificationRegistry.moduleSlot(0).module, address(0));
        (uint256 s,) = _points();
        assertEq(s, RAW);
        vm.expectRevert(AntseedVerificationRegistry.NotModule.selector);
        moduleA.mark(verificationRegistry, AGENT);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.removeModule(0);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.removeModule(16);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        verificationRegistry.removeModule(1);

        // L-03: moved to another slot, its live agents are marked again with `syncActive`.
        verificationRegistry.setModule(2, address(moduleA), _openGuardrails());
        (s,) = _points();
        assertEq(s, RAW, "the old slot's bit no longer reaches it");
        assertTrue(verificationRegistry.syncActive(2, AGENT));
        (s,) = _points();
        assertEq(s, 0);
    }

    /// @dev Option 3.5: anyone may clear an active bit once its module is neutral or gone, never while
    ///      the module has an effect or fails.
    function test_pruneInactive() public {
        assertFalse(verificationRegistry.pruneInactive(0, AGENT), "no bit");
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(5_000, 10_000, 0, 0);
        vm.prank(address(0xA11CE));
        assertFalse(verificationRegistry.pruneInactive(0, AGENT), "a live effect keeps its bit");
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        assertFalse(verificationRegistry.pruneInactive(0, AGENT), "a failing module keeps its bit");
        moduleA.setMode(MockVerificationModule.Mode.BURN_GAS);
        assertFalse(verificationRegistry.pruneInactive(0, AGENT));
        moduleA.setMode(MockVerificationModule.Mode.NORMAL);
        moduleA.setLive(10_000, 10_000, 0, 4);
        vm.expectEmit(true, true, false, false, address(verificationRegistry));
        emit AntseedVerificationRegistry.AgentPrunedInactive(AGENT, 0);
        vm.prank(address(0xA11CE));
        assertTrue(
            verificationRegistry.pruneInactive(0, AGENT), "neutral caps and bonus; an unknown flag alone is no effect"
        );
        assertEq(verificationRegistry.agentActiveMask(AGENT), 2);

        verificationRegistry.removeModule(1);
        assertTrue(verificationRegistry.pruneInactive(1, AGENT), "an empty slot's bit goes");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.pruneInactive(16, AGENT);
    }

    /// @dev `FLAG_LIVE` (an unexpired verdict with a 0 effect) keeps and sets the active bit, and
    ///      never revokes a bonus or moves a multiplier, even from a slot allowed to revoke.
    function test_flagLive_keepsTheBitAndLeavesMultipliersAlone() public {
        assertTrue(verificationRegistry.moduleSlot(0).canRevokeBonuses);
        moduleA.setLive(10_000, 10_000, 0, VerificationEffects.FLAG_LIVE);
        moduleB.setLive(10_000, 10_000, 1_000, 0);
        _mark(moduleB);
        assertTrue(verificationRegistry.syncActive(0, AGENT), "an unexpired verdict is marked");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 3);

        (uint16 sellerBps, uint16 buyerBps, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 11_000, "the other module's bonus stands");
        assertEq(buyerBps, 11_000);
        assertFalse(anyFault);
        (sellerBps, buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        assertEq(sellerBps, 11_000);
        assertEq(buyerBps, 11_000);

        assertFalse(verificationRegistry.pruneInactive(0, AGENT), "an unexpired verdict keeps its bit");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 3);
        moduleA.setLive(10_000, 10_000, 0, 0);
        assertTrue(verificationRegistry.pruneInactive(0, AGENT));
        assertEq(verificationRegistry.agentActiveMask(AGENT), 2);
    }

    /// @dev L-03: anyone may mark an agent a slot's module has a live effect on.
    function test_l03_syncActive() public {
        vm.prank(address(0xA11CE));
        assertFalse(verificationRegistry.syncActive(0, AGENT), "neutral");
        assertEq(verificationRegistry.agentActiveMask(AGENT), 0);
        moduleA.setLive(5_000, 10_000, 0, 0);
        vm.prank(address(0xA11CE));
        assertTrue(verificationRegistry.syncActive(0, AGENT));
        assertEq(verificationRegistry.agentActiveMask(AGENT), 1);
        moduleB.setMode(MockVerificationModule.Mode.REVERT);
        assertFalse(verificationRegistry.syncActive(1, AGENT), "a failing module marks nothing");
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.syncActive(2, AGENT);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.syncActive(16, AGENT);
    }

    /// @dev T1: whatever three slots report, under any guardrails, each side's points are exactly
    ///      its own clamped caps times one plus its own capped bonuses, so they stay bounded, zero
    ///      stays zero, and a fault from a slot allowed to set one removes every bonus.
    function testFuzz_t1_registryPointsInvariants(uint256 seed, uint256 raw) public {
        raw = bound(raw, 0, 1e30);
        uint16 maxTotal = uint16(uint256(keccak256(abi.encode(seed, "total"))) % 10_001);
        verificationRegistry.setMaxTotalBonusBps(maxTotal);
        MockVerificationModule moduleC = new MockVerificationModule();
        MockVerificationModule[3] memory modules = [moduleA, moduleB, moduleC];
        // [sellerCap, buyerCap, sellerBonus, buyerBonus, fault]
        uint256[5] memory want = [BPS, BPS, 0, 0, 0];
        for (uint256 i; i < 3; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            AntseedVerificationRegistry.ModuleGuardrails memory g;
            g.enabled = r % 5 != 0;
            g.canRevokeBonuses = (r >> 4) & 1 != 0;
            g.minSellerCapBps = uint16((r >> 8) % 10_001);
            g.minBuyerCapBps = uint16((r >> 24) % 10_001);
            g.maxSellerBonusBps = uint16((r >> 40) % 10_001);
            g.maxBuyerBonusBps = uint16((r >> 56) % 10_001);
            verificationRegistry.setModule(uint8(i), address(modules[i]), g);
            uint256[5] memory e =
                [_fuzzCap(r >> 80), _fuzzCap(r >> 120), (r >> 160) % 20_000, (r >> 200) % 20_000, (r >> 72) % 8];
            modules[i].setLiveSplit(e[0], e[1], e[2], e[3], e[4]);
            _mark(modules[i]);
            if (!g.enabled) continue;
            want[0] = (want[0] * _clampFuzz(e[0], g.minSellerCapBps)) / BPS;
            want[1] = (want[1] * _clampFuzz(e[1], g.minBuyerCapBps)) / BPS;
            want[2] += e[2] < g.maxSellerBonusBps ? e[2] : g.maxSellerBonusBps;
            want[3] += e[3] < g.maxBuyerBonusBps ? e[3] : g.maxBuyerBonusBps;
            if (g.canRevokeBonuses && e[4] & 1 != 0) want[4] = 1;
        }
        uint256 cap = want[4] == 1 ? 0 : maxTotal;
        uint256 sellerBps = (want[0] * (BPS + (want[2] < cap ? want[2] : cap))) / BPS;
        uint256 rawBuyerBps = (want[1] * (BPS + (want[3] < cap ? want[3] : cap))) / BPS;
        uint256 buyerBps = rawBuyerBps > sellerBps ? sellerBps : rawBuyerBps;

        (uint256 s, uint256 b) = pointsPolicy.points(bytes32(0), buyer, seller, raw, raw);
        assertEq(s, (raw * sellerBps) / BPS, "seller: caps times bonuses");
        assertEq(b, (raw * buyerBps) / BPS, "buyer: clamped to <= seller");
        assertLe(b, s, "buyer points never exceed seller points");
        assertLe(s, (raw * (BPS + maxTotal)) / BPS);
        assertLe(b, (raw * (BPS + maxTotal)) / BPS);
        if (raw == 0) assertEq(s + b, 0);
        if (want[4] == 1) {
            assertLe(s, raw, "a fault removes every bonus");
            assertLe(b, raw);
        }
        (uint16 sellerView, uint16 buyerView, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerView, sellerBps);
        assertEq(buyerView, buyerBps);
        assertEq(anyFault, want[4] == 1);
    }

    function _clampFuzz(uint256 cap, uint256 minCap) private pure returns (uint256) {
        if (cap > BPS) return BPS;
        return cap < minCap ? minCap : cap;
    }

    function _fuzzCap(uint256 r) private pure returns (uint256) {
        uint256 v = uint40(r);
        return v % 4 == 0 ? v : v % 10_001;
    }
}
