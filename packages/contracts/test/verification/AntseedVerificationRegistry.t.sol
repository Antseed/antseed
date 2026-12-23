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
            new AntseedVerificationRegistry(address(gate), address(accounting), address(this));
        assertEq(fresh.maxTotalBonusBps(), 10_000);
        assertFalse(fresh.policyActive(), "points start in shadow mode");
        assertEq(fresh.enabledSlotsMask(), 0);
        assertEq(address(fresh.usageAccounting()), address(accounting));
        assertEq(address(fresh.sellerPools()), address(pools));
        assertEq(fresh.emissionsGate(), address(gate));
        assertEq(fresh.epochStartTime(2), GENESIS + 2 * EPOCH_DURATION);
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0x1234), address(accounting), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(0), address(accounting), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(gate), address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(gate), address(0), address(this));
        accounting.setSellerPools(address(0x1234));
        vm.expectRevert(AntseedVerificationRegistry.InvalidAddress.selector);
        new AntseedVerificationRegistry(address(gate), address(accounting), address(this));
        accounting.setSellerPools(address(pools));
        gate.setSchedule(GENESIS, 0);
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        new AntseedVerificationRegistry(address(gate), address(accounting), address(this));
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationRegistry.InvalidValue.selector);
        verificationRegistry.setMaxTotalBonusBps(10_001);

        MockVerificationModule freshMod = new MockVerificationModule();
        vm.startPrank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        verificationRegistry.setModule(2, address(freshMod), _openGuardrails());
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        verificationRegistry.setPolicyActive(false);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBAD)));
        verificationRegistry.setModuleEnabled(0, false);
        vm.stopPrank();
    }

    // ── epoch clock ──────────────────────────────────────────────────

    /// @dev Modules audit only `currentEpoch()`, which follows the gate; there is no window into the
    ///      next epoch.
    function test_epochClockFollowsTheGate() public {
        assertEq(verificationRegistry.currentEpoch(), EPOCH);
        _enterEpoch(EPOCH + 1, 0);
        assertEq(verificationRegistry.currentEpoch(), EPOCH + 1);
        assertEq(verificationRegistry.epochStartTime(EPOCH + 1), GENESIS + (EPOCH + 1) * EPOCH_DURATION);
        assertEq(verificationRegistry.genesis(), GENESIS);
        assertEq(verificationRegistry.epochDuration(), EPOCH_DURATION);
    }

    // ── module registry ──────────────────────────────────────────────

    /// @dev All 16 module slots can be enabled concurrently and all contribute to multipliers.
    function test_all16SlotsCanBeEnabledConcurrently() public {
        MockVerificationModule[] memory extra = new MockVerificationModule[](14);
        for (uint8 i = 2; i < 16; ++i) {
            MockVerificationModule mod = new MockVerificationModule();
            extra[i - 2] = mod;
            _registerModule(i, address(mod));
        }
        assertEq(verificationRegistry.enabledSlotsMask(), 0xffff, "all 16 slots enabled");

        moduleA.setLive(10_000, 10_000, 1_000, 0); // slot 0: +10%
        extra[6].setLive(9_000, 9_000, 0, 0); // slot 8: 90% cap
        extra[13].setLive(10_000, 10_000, 500, 0); // slot 15: +5%

        // 9,000 * (10,000 + 1,500) / 10,000 = 10,350 bps.
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        assertEq(sellerBps, 10_350);
        assertEq(buyerBps, 10_350);
        (uint16 sellerView, uint16 buyerView, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerView, 10_350);
        assertEq(buyerView, 10_350);
        assertFalse(anyFault);
        (uint256 s, uint256 b) = _points();
        assertEq(s, (RAW * 10_350) / BPS);
        assertEq(b, (RAW * 10_350) / BPS);

        verificationRegistry.setModuleEnabled(15, false);
        assertEq(verificationRegistry.enabledSlotsMask(), 0x7fff);
        verificationRegistry.setModuleEnabled(15, true);
        assertEq(verificationRegistry.enabledSlotsMask(), 0xffff);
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
        verificationRegistry.setModuleEnabled(1, false);
        verificationRegistry.setPolicyActive(false);
        assertEq(verificationRegistry.maxTotalBonusBps(), 1_234);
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

    /// @dev With no enabled module a settlement or multiplier read does one storage read and calls no module.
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
        (uint16 sellerView, uint16 buyerView, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        (reads,) = vm.accesses(address(verificationRegistry));
        assertEq(reads.length, 1, "agentMultipliers also reads one storage slot");
        assertEq(sellerView, BPS);
        assertEq(buyerView, BPS);
        assertFalse(anyFault);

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

        moduleA.setLive(type(uint16).max, 10_001, 0, 0);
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

    // ── fail closed ──────────────────────────────────────────────────

    /// @dev A reverting or malformed enabled module causes points and multiplier reads to revert
    ///      (fail-closed inside the registry). Disabling that slot immediately restores the rest.
    function test_revertingModuleRevertsPointsAndMultipliers() public {
        moduleB.setLive(5_000, 5_000, 0, 1);
        AntseedPointsPolicyRegistry chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(verificationRegistry));

        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.points(bytes32(0), buyer, seller, RAW, RAW);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.settlementMultipliers(AGENT);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.agentMultipliers(AGENT);
        vm.expectRevert(bytes("module down"));
        chain.points(bytes32(0), buyer, seller, RAW);

        moduleA.setMode(MockVerificationModule.Mode.SHORT_RETURN);
        vm.expectRevert();
        verificationRegistry.points(bytes32(0), buyer, seller, RAW, RAW);
        vm.expectRevert();
        verificationRegistry.settlementMultipliers(AGENT);
        vm.expectRevert();
        verificationRegistry.agentMultipliers(AGENT);
        vm.expectRevert();
        chain.points(bytes32(0), buyer, seller, RAW);

        // Shadow mode leaves points unchanged without calling modules; multiplier reads still revert.
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        verificationRegistry.setPolicyActive(false);
        (uint256 s, uint256 b) = _points();
        assertEq(s, RAW);
        assertEq(b, RAW);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.settlementMultipliers(AGENT);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.agentMultipliers(AGENT);

        // Disabling the broken module immediately restores all reads with the healthy module.
        verificationRegistry.setPolicyActive(true);
        verificationRegistry.setModuleEnabled(0, false);
        (s, b) = _points();
        assertEq(s, (RAW * 5_000) / BPS);
        assertEq(b, (RAW * 5_000) / BPS);
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        assertEq(sellerBps, 5_000);
        assertEq(buyerBps, 5_000);
        (uint16 sellerView, uint16 buyerView, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerView, 5_000);
        assertEq(buyerView, 5_000);
        assertTrue(anyFault);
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

    /// @dev Settlement and view multipliers agree and both call every enabled module directly.
    function test_settlementMultipliers_matchAgentMultipliers() public {
        moduleA.setLiveSplit(8_000, 6_000, 0, 0, 1);
        moduleB.setLive(10_000, 10_000, 1_500, 0);
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(AGENT);
        (uint16 sellerView, uint16 buyerView, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 8_000);
        assertEq(buyerBps, 6_000);
        assertEq(sellerView, sellerBps);
        assertEq(buyerView, buyerBps);
        assertTrue(fault);

        moduleB.setMode(MockVerificationModule.Mode.REVERT);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.settlementMultipliers(AGENT);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.agentMultipliers(AGENT);
    }

    // ── hardening ────────────────────────────────────────────────────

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
            uint16 sellerCap = _fuzzCap(r >> 80);
            uint16 buyerCap = _fuzzCap(r >> 120);
            uint16 sellerBonus = uint16((r >> 160) % 20_000);
            uint16 buyerBonus = uint16((r >> 200) % 20_000);
            uint8 flags = uint8((r >> 72) % 8);
            modules[i].setLiveSplit(sellerCap, buyerCap, sellerBonus, buyerBonus, flags);
            if (!g.enabled) continue;
            want[0] = (want[0] * _clampFuzz(sellerCap, g.minSellerCapBps)) / BPS;
            want[1] = (want[1] * _clampFuzz(buyerCap, g.minBuyerCapBps)) / BPS;
            want[2] += sellerBonus < g.maxSellerBonusBps ? sellerBonus : g.maxSellerBonusBps;
            want[3] += buyerBonus < g.maxBuyerBonusBps ? buyerBonus : g.maxBuyerBonusBps;
            if (g.canRevokeBonuses && flags & 1 != 0) want[4] = 1;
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
        (uint16 sellerSettle, uint16 buyerSettle) = verificationRegistry.settlementMultipliers(AGENT);
        assertEq(sellerSettle, sellerBps);
        assertEq(buyerSettle, buyerBps);
        (uint16 sellerView, uint16 buyerView, bool anyFault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerView, sellerBps);
        assertEq(buyerView, buyerBps);
        assertEq(anyFault, want[4] == 1);
    }

    function _clampFuzz(uint256 cap, uint256 minCap) private pure returns (uint256) {
        if (cap > BPS) return BPS;
        return cap < minCap ? minCap : cap;
    }

    function _fuzzCap(uint256 r) private pure returns (uint16) {
        uint16 v = uint16(r);
        return v % 4 == 0 ? v : v % 10_001;
    }
}
