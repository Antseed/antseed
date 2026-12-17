// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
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
        verificationRegistry.setPolicyActive(true);
    }

    function _points() private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return verificationRegistry.points(bytes32(0), buyer, seller, RAW, RAW);
    }

    // ── defaults and admin ───────────────────────────────────────────

    function test_defaults() public {
        AntseedVerificationRegistry fresh =
            new AntseedVerificationRegistry(address(gate), address(pools), address(this));
        assertEq(fresh.maxTotalBonusBps(), 10_000);
        assertEq(fresh.moduleCallGasLimit(), 50_000);
        assertEq(fresh.MAX_MODULE_CALL_GAS(), 250_000);
        assertEq(fresh.graceSeconds(), 0);
        assertFalse(fresh.policyActive(), "points start in shadow mode");
        assertEq(fresh.enabledSlotsMask(), 0);
        assertEq(address(fresh.sellerPools()), address(pools));
        assertEq(fresh.emissionsGate(), address(gate));
        assertEq(fresh.epochStartTime(2), GENESIS + 2 * EPOCH_DURATION);
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0x1234), address(pools), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0), address(pools), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(gate), address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(gate), address(0), address(this));
        gate.setSchedule(GENESIS, 0);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        new AntseedVerificationRegistry(address(gate), address(pools), address(this));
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
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        verificationRegistry.setPolicyActive(false);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        verificationRegistry.setModuleEnabled(0, false);
        vm.stopPrank();
    }

    // ── audit window ─────────────────────────────────────────────────

    function _freshRegistry() private returns (AntseedVerificationRegistry fresh) {
        fresh = new AntseedVerificationRegistry(address(gate), address(pools), address(this));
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
        assertEq(fresh.finalizedEpochBound(), EPOCH + 1, "every epoch below the bound is final");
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
        assertEq(fresh.finalizedEpochBound(), EPOCH);
        vm.warp(start + 1 days);
        assertEq(fresh.finalizedEpochBound(), EPOCH + 1);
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

    function test_window_lastPossibleEpochNeverOverflows() public {
        verificationRegistry.setGraceSeconds(uint32(EPOCH_DURATION));
        assertFalse(verificationRegistry.isAuditWindowOpen(type(uint256).max));
        _enterEpoch(0, 0);
        assertFalse(verificationRegistry.isAuditWindowOpen(type(uint256).max), "epoch 0 has no previous epoch");
        assertTrue(verificationRegistry.isAuditWindowOpen(0));
    }

    // ── module registry ──────────────────────────────────────────────

    /// @dev The stipends of all enabled modules stay within `MAX_TOTAL_MODULE_GAS`, whichever setter would
    ///      pass it, and a refused change leaves everything as it was.
    function test_moduleGasBudget_boundsEverySetter() public {
        assertEq(verificationRegistry.MAX_TOTAL_MODULE_GAS(), 400_000);
        for (uint8 i = 2; i < 8; ++i) {
            _registerModule(i, address(new MockVerificationModule()));
        }
        assertEq(verificationRegistry.enabledSlotsMask(), 0xff, "8 modules at the default 50,000 fill it");

        address ninth = address(new MockVerificationModule());
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModule(8, ninth, _openGuardrails());
        assertEq(verificationRegistry.moduleSlot(8).module, address(0));
        assertEq(verificationRegistry.moduleSlotPlusOne(ninth), 0);

        // A disabled module costs nothing; enabling it does.
        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.enabled = false;
        verificationRegistry.setModule(8, ninth, g);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModuleEnabled(8, true);
        assertFalse(verificationRegistry.moduleSlot(8).enabled);
        assertEq(verificationRegistry.enabledSlotsMask(), 0xff);

        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModuleCallGasLimit(50_001);
        assertEq(verificationRegistry.moduleCallGasLimit(), 50_000);

        // Replacing or re-enabling a module within the budget is fine.
        verificationRegistry.setModule(7, address(new MockVerificationModule()), _openGuardrails());
        verificationRegistry.setModuleEnabled(7, true);
        verificationRegistry.setModuleEnabled(7, false);
        verificationRegistry.setModuleEnabled(8, true);
        assertEq(verificationRegistry.enabledSlotsMask(), 0x17f);

        // All 16 slots fit at the smallest stipend, and one module alone gets the largest.
        verificationRegistry.setModuleCallGasLimit(25_000);
        verificationRegistry.setModuleEnabled(7, true);
        for (uint8 i = 9; i < 16; ++i) {
            _registerModule(i, address(new MockVerificationModule()));
        }
        assertEq(verificationRegistry.enabledSlotsMask(), 0xffff);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModuleCallGasLimit(25_001);
        for (uint8 i = 1; i < 16; ++i) {
            verificationRegistry.removeModule(i);
        }
        verificationRegistry.setModuleCallGasLimit(250_000);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setModule(1, address(moduleB), _openGuardrails());
    }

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

        verificationRegistry.setModule(1, address(replacement), _openGuardrails());
        assertEq(
            verificationRegistry.moduleSlot(1).module, address(replacement), "re-setting the same module is allowed"
        );
        verificationRegistry.setModuleEnabled(1, false);
        assertFalse(verificationRegistry.moduleSlot(1).enabled);
    }

    /// @dev The mask follows every way a slot's module is enabled, disabled, replaced or removed.
    function test_enabledSlotsMaskFollowsTheSlots() public {
        assertEq(verificationRegistry.enabledSlotsMask(), 3);
        verificationRegistry.setModuleEnabled(0, false);
        assertEq(verificationRegistry.enabledSlotsMask(), 2);
        verificationRegistry.setModuleEnabled(0, false);
        assertEq(verificationRegistry.enabledSlotsMask(), 2, "disabling twice changes nothing");
        verificationRegistry.setModuleEnabled(0, true);
        assertEq(verificationRegistry.enabledSlotsMask(), 3);

        AntseedVerificationRegistry.ModuleGuardrails memory g = _openGuardrails();
        g.enabled = false;
        verificationRegistry.setModule(1, address(new MockVerificationModule()), g);
        assertEq(verificationRegistry.enabledSlotsMask(), 1, "replaced by a disabled module");
        _registerModule(15, address(moduleB));
        assertEq(verificationRegistry.enabledSlotsMask(), 0x8001, "the last slot");
        verificationRegistry.removeModule(15);
        verificationRegistry.removeModule(0);
        verificationRegistry.removeModule(1);
        assertEq(verificationRegistry.enabledSlotsMask(), 0);
    }

    /// @dev The packed settings never disturb each other.
    function test_packedSettingsStayIndependent() public {
        verificationRegistry.setMaxTotalBonusBps(1_234);
        verificationRegistry.setModuleCallGasLimit(99_999);
        verificationRegistry.setGraceSeconds(3 days);
        verificationRegistry.setModuleEnabled(1, false);
        verificationRegistry.setPolicyActive(false);
        assertEq(verificationRegistry.maxTotalBonusBps(), 1_234);
        assertEq(verificationRegistry.moduleCallGasLimit(), 99_999);
        assertEq(verificationRegistry.graceSeconds(), 3 days);
        assertEq(verificationRegistry.enabledSlotsMask(), 1);
        assertFalse(verificationRegistry.policyActive());
        verificationRegistry.transferOwnership(address(0xBEEF));
        assertEq(verificationRegistry.enabledSlotsMask(), 1);
    }

    // ── settlement path ──────────────────────────────────────────────

    function test_setPolicyActive() public {
        vm.expectEmit(false, false, false, true, address(verificationRegistry));
        emit AntseedVerificationRegistry.PolicyActiveSet(false);
        verificationRegistry.setPolicyActive(false);
        assertFalse(verificationRegistry.policyActive());
        vm.expectEmit(false, false, false, true, address(verificationRegistry));
        emit AntseedVerificationRegistry.PolicyActiveSet(true);
        verificationRegistry.setPolicyActive(true);
        assertTrue(verificationRegistry.policyActive());
    }

    function test_shadowModeLeavesPointsButShowsMultipliers() public {
        moduleA.setLive(5_000, 10_000, 0, 1);
        verificationRegistry.setPolicyActive(false);
        (uint256 s, uint256 b) = _points();
        assertEq(s, RAW);
        assertEq(b, RAW);
        (uint16 sellerBps, uint16 buyerBps, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 5_000);
        assertEq(buyerBps, 5_000, "buyer multiplier never exceeds seller multiplier");
        assertTrue(fault);
    }

    /// @dev With no enabled module a settlement reads one storage slot and calls no module.
    function test_noEnabledModuleIsOneReadAndNoModuleCall() public {
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.setModuleEnabled(0, false);
        verificationRegistry.setModuleEnabled(1, false);
        vm.expectCall(address(moduleA), abi.encodeCall(moduleA.liveEffect, (AGENT)), 0);
        vm.record();
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        (bytes32[] memory reads,) = vm.accesses(address(verificationRegistry));
        assertEq(reads.length, 1, "one storage read");
        assertEq(sellerBps, BPS);
        assertEq(buyerBps, BPS);

        vm.record();
        (uint256 s, uint256 b) = _points();
        (reads,) = vm.accesses(address(verificationRegistry));
        for (uint256 i; i < reads.length; ++i) {
            assertEq(reads[i], reads[0], "points reads only the packed settings");
        }
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    /// @dev Every enabled module is asked about every agent; nothing has to mark the agent first.
    function test_everyEnabledModuleIsAsked() public {
        moduleA.setLive(8_000, 8_000, 0, 0);
        moduleB.setLive(5_000, 5_000, 0, 0);
        vm.expectCall(address(moduleA), abi.encodeCall(moduleA.liveEffect, (AGENT)), 1);
        vm.expectCall(address(moduleB), abi.encodeCall(moduleB.liveEffect, (AGENT)), 1);
        (uint256 s,) = _points();
        assertEq(s, (RAW * 4_000) / BPS);
    }

    /// @dev Seller pools that cannot answer leave the points as they are.
    function test_unreadableSellerPoolsLeavePoints() public {
        moduleA.setLive(0, 0, 0, 1);
        vm.mockCallRevert(address(pools), abi.encodeCall(pools.agentIdForSeller, (seller)), "pools down");
        (uint256 s, uint256 b) = _points();
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    function test_unknownSellerAndZeroPoints() public {
        moduleA.setLive(0, 0, 0, 1);
        (uint256 s, uint256 b) = verificationRegistry.points(bytes32(0), buyer, address(0xDEAD), RAW, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (s, b) = verificationRegistry.points(bytes32(0), buyer, seller, 0, 0);
        assertEq(s + b, 0);
    }

    function test_inactiveLeavesPoints() public {
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.setPolicyActive(false);
        (uint256 s,) = _points();
        assertEq(s, RAW);
    }

    function test_capsMultiplyAndBonusesAdd() public {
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
        moduleA.setLive(10_000, 10_000, 7_000, 0);
        moduleB.setLive(10_000, 10_000, 7_000, 0);
        (uint256 s,) = _points();
        assertEq(s, (RAW * 20_000) / BPS);
        verificationRegistry.setMaxTotalBonusBps(1_500);
        (s,) = _points();
        assertEq(s, (RAW * 11_500) / BPS);
    }

    function test_faultSuppressesEveryBonus() public {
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
        moduleA.setLive(0, 0, 50_000, 1);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 5_000 * 11_000) / BPS / BPS, "floor and bonus ceiling; its fault is ignored");
        assertEq(b, s, "buyer multiplier is clamped to <= seller multiplier");

        moduleA.setLive(type(uint256).max, 10_001, 0, 0);
        (s, b) = _points();
        assertEq(s, RAW, "caps above 10,000 clamp to neutral");
        assertEq(b, RAW);
    }

    /// @dev Seller and buyer bonuses are separate, each with its own guardrail.
    function test_asymmetricBonusesAndGuardrails() public {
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
        moduleA.setLive(10_000, 10_000, 1_000, 0);
        moduleB.setLive(10_000, 10_000, 0, 1);
        (uint256 s,) = _points();
        assertEq(s, (RAW * 11_000) / BPS);
    }

    function test_disabledSlotIgnored() public {
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.setModuleEnabled(0, false);
        (uint256 s,) = _points();
        assertEq(s, RAW);
    }

    // ── fail open ────────────────────────────────────────────────────

    function test_failOpen_brokenModulesAreSkipped() public {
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
        moduleA.setLive(0, 0, 0, 1);
        (bool ok, bytes memory ret) = address(verificationRegistry).call{ gas: 50_000 }(
            abi.encodeCall(verificationRegistry.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertFalse(ok, "a settler cannot starve a module to skip its penalty");
        assertEq(ret.length, 0, "settlement starvation burns frame gas via invalid()");
        (ok,) = address(verificationRegistry).call{ gas: 200_000 }(
            abi.encodeCall(verificationRegistry.points, (bytes32(0), buyer, seller, RAW, RAW))
        );
        assertTrue(ok);
    }

    function test_failOpen_throughTheRegistryChain() public {
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(verificationRegistry));
        (uint256 s, uint256 b) = chain.points(bytes32(0), buyer, seller, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    // ── buyer caps ───────────────────────────────────────────────────

    /// @dev The buyer's multiplier may fall below the seller's, but is always clamped so it can
    ///      never exceed the seller's (preserving `buyerPoints <= sellerPoints` for state audits).
    function test_buyerCapIndependentOfSellerCap() public {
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

    /// @dev Settlement and view multipliers agree; only the settlement read reverts when a caller
    ///      starves the module calls, and a failing module is skipped in both.
    function test_settlementMultipliers_matchViewAndRevertWhenStarved() public {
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

        (ok,) = address(verificationRegistry).call{ gas: 50_000 }(
            abi.encodeCall(verificationRegistry.agentMultipliers, (AGENT))
        );
        assertTrue(ok, "the view never demands the full stipend");
    }

    // ── hardening ────────────────────────────────────────────────────

    function test_genesisEpochIsNotFinal() public {
        _enterEpoch(0, 0);
        assertFalse(verificationRegistry.claimableAt(0));
        verificationRegistry.setGraceSeconds(0);
        assertEq(verificationRegistry.highestFinalizedEpochPlusOne(), 0);
        assertFalse(verificationRegistry.claimableAt(0));
        _enterEpoch(1, 0);
        assertTrue(verificationRegistry.claimableAt(0), "no grace: final at once");
    }

    function test_removeModule() public {
        moduleA.setLive(0, 0, 0, 1);
        verificationRegistry.removeModule(0);
        assertEq(verificationRegistry.moduleSlotPlusOne(address(moduleA)), 0);
        assertEq(verificationRegistry.moduleSlot(0).module, address(0));
        (uint256 s,) = _points();
        assertEq(s, RAW);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.removeModule(0);
        vm.expectRevert(AntseedVerificationRegistry.InvalidSlot.selector);
        verificationRegistry.removeModule(16);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        verificationRegistry.removeModule(1);

        // Moved to another slot, it applies again at once.
        verificationRegistry.setModule(2, address(moduleA), _openGuardrails());
        (s,) = _points();
        assertEq(s, 0);
    }

    /// @dev Whatever three slots report, under any guardrails, each side's points are exactly
    ///      its own clamped caps times one plus its own capped bonuses, so they stay bounded, zero
    ///      stays zero, and a fault from a slot allowed to set one removes every bonus.
    function testFuzz_registryPointsInvariants(uint256 seed, uint256 raw) public {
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

        (uint256 s, uint256 b) = verificationRegistry.points(bytes32(0), buyer, seller, raw, raw);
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
