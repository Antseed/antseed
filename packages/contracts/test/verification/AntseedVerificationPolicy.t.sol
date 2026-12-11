// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { MockBuyerTrustModule } from "../mocks/MockBuyerTrustModule.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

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
        // N1: the settlement counts as spend here, so the outside history outweighs a whole one.
        accounting.addBuyerWeighted(diversifiedBuyer, 99, 100 * RAW);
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
        AntseedVerificationPolicy fresh =
            new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(this));
        assertFalse(fresh.policyActive(), "shadow mode");
        assertEq(fresh.maxTotalBonusBps(), 5_000);
        assertEq(fresh.buyerTrustModule(), address(0), "every buyer fully trusted until one is set");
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
        new AntseedVerificationPolicy(address(0x1234), address(accounting), address(pools), address(this));
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        new AntseedVerificationPolicy(address(gate), address(0x1234), address(pools), address(this));
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        new AntseedVerificationPolicy(address(gate), address(accounting), address(0x1234), address(this));
    }

    function test_adminValidation() public {
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setMaxTotalBonusBps(5_001);
        vm.expectRevert(AntseedVerificationPolicy.InvalidAddress.selector);
        policy.setBuyerTrustModule(address(0x1234));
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
        policy.voidClaimSlot(0, EPOCH);
        vm.stopPrank();
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.voidClaimSlot(16, EPOCH);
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
        g.maxSellerBonusBps = 5_001;
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        policy.setModule(2, fresh, g);
        g = _openGuardrails();
        g.maxBuyerBonusBps = 5_001;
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

        MockVerificationModule replacement = new MockVerificationModule();
        policy.setModule(1, address(replacement), _openGuardrails());
        assertEq(policy.moduleSlotPlusOne(address(moduleB)), 0, "the old module lost its slot");
        assertEq(policy.moduleSlotPlusOne(address(replacement)), 2);
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        moduleB.mark(policy, AGENT);

        policy.setModule(1, address(replacement), _openGuardrails());
        assertEq(policy.moduleSlot(1).module, address(replacement), "re-setting the same module is allowed");
        policy.setModuleEnabled(1, false);
        assertFalse(policy.moduleSlot(1).enabled);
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

        // Audit intake never depends on `policyActive`.
        policy.setPolicyActive(false);
        moduleA.mark(policy, 8);
        moduleA.probation(policy, 8, uint64(EPOCH + 1), uint64(EPOCH + 3));
        assertEq(policy.agentActiveMask(8), 1);
        assertTrue(policy.isOnProbation(EPOCH + 1, 8));
    }

    // ── shared probation ─────────────────────────────────────────────

    /// @dev Option 3.5: probation lives in the policy, shared by every module that may set a fault.
    function test_probation_sharedExtendedAndCleared() public {
        vm.expectRevert(AntseedVerificationPolicy.NotModule.selector);
        policy.extendProbation(AGENT, uint64(EPOCH), uint64(EPOCH + 2));
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        moduleA.probation(policy, AGENT, uint64(EPOCH + 2), uint64(EPOCH + 2));
        vm.expectRevert(AntseedVerificationPolicy.InvalidValue.selector);
        moduleA.probation(policy, 0, uint64(EPOCH), uint64(EPOCH + 2));

        moduleA.probation(policy, AGENT, uint64(EPOCH + 1), uint64(EPOCH + 4));
        assertFalse(policy.isOnProbation(EPOCH, AGENT));
        assertTrue(policy.isOnProbation(EPOCH + 1, AGENT));
        assertTrue(policy.isOnProbation(EPOCH + 3, AGENT));
        assertFalse(policy.isOnProbation(EPOCH + 4, AGENT), "until is exclusive");

        // Another module extends the same probation when it overlaps or touches it.
        moduleB.probation(policy, AGENT, uint64(EPOCH + 4), uint64(EPOCH + 6));
        AntseedVerificationPolicy.Probation memory p = policy.probationOf(AGENT);
        assertEq(p.fromEpoch, EPOCH + 1);
        assertEq(p.untilEpoch, EPOCH + 6);
        moduleA.probation(policy, AGENT, uint64(EPOCH), uint64(EPOCH + 2));
        p = policy.probationOf(AGENT);
        assertEq(p.fromEpoch, EPOCH, "a backfill moves the start");
        assertEq(p.untilEpoch, EPOCH + 6, "and never shortens it");

        // An older disjoint probation is kept as the previous interval and never bridges the gap.
        moduleA.probation(policy, AGENT, uint64(EPOCH - 4), uint64(EPOCH - 2));
        p = policy.probationOf(AGENT);
        assertEq(p.fromEpoch, EPOCH);
        assertEq(p.prevFrom, EPOCH - 4);
        assertEq(p.prevUntil, EPOCH - 2);
        assertTrue(policy.isOnProbation(EPOCH - 3, AGENT));
        assertFalse(policy.isOnProbation(EPOCH - 1, AGENT), "the gap stays open");

        // A later disjoint probation moves the current one into the previous slot.
        moduleA.probation(policy, AGENT, uint64(EPOCH + 8), uint64(EPOCH + 9));
        p = policy.probationOf(AGENT);
        assertEq(p.fromEpoch, EPOCH + 8);
        assertEq(p.untilEpoch, EPOCH + 9);
        assertEq(p.prevFrom, EPOCH);
        assertEq(p.prevUntil, EPOCH + 6);
        assertTrue(policy.isOnProbation(EPOCH + 5, AGENT), "the interval that just ended still counts");
        assertFalse(policy.isOnProbation(EPOCH + 7, AGENT));

        vm.prank(address(0xBAD));
        vm.expectRevert();
        policy.clearProbation(AGENT);
        policy.clearProbation(AGENT);
        assertFalse(policy.isOnProbation(EPOCH + 8, AGENT));
        assertFalse(policy.isOnProbation(EPOCH + 5, AGENT));
    }

    /// @dev Only an enabled slot that may set a fault can put an agent on probation.
    function test_probation_onlyFromEnabledFaultSlots() public {
        policy.setModuleEnabled(0, false);
        moduleA.probation(policy, AGENT, uint64(EPOCH), uint64(EPOCH + 2));
        assertFalse(policy.isOnProbation(EPOCH, AGENT), "disabled slot");
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.canSetFault = false;
        policy.setModule(1, address(moduleB), g);
        moduleB.probation(policy, AGENT, uint64(EPOCH), uint64(EPOCH + 2));
        assertFalse(policy.isOnProbation(EPOCH, AGENT), "slot without fault rights");
    }

    // ── settlement path ──────────────────────────────────────────────

    function test_shadowModeLeavesPointsButShowsMultipliers() public {
        moduleA.setLive(5_000, 10_000, 0, 1);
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
        moduleA.setLive(0, 0, 0, 1);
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
        moduleA.setLive(0, 0, 0, 1);
        (uint256 s, uint256 b) = policy.points(bytes32(0), captiveBuyer, address(0xDEAD), RAW, RAW);
        assertEq(s, RAW);
        assertEq(b, RAW);
        (s, b) = policy.points(bytes32(0), captiveBuyer, seller, 0, 0);
        assertEq(s + b, 0);
    }

    function test_inactiveLeavesPoints() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        policy.setPolicyActive(false);
        (uint256 s,) = _points(captiveBuyer);
        assertEq(s, RAW);
    }

    function test_capsMultiplyAndBonusesAdd() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(8_000, 9_000, 300, 0);
        moduleB.setLive(5_000, 10_000, 400, 0);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        // seller 8,000 * 5,000 = 4,000 bps, buyer 9,000; both times 1.07.
        assertEq(s, (RAW * 4_000 * 10_700) / BPS / BPS);
        assertEq(b, (RAW * 9_000 * 10_700) / BPS / BPS);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 4_000) / BPS, "a captive buyer's seller gets no bonus");
        assertEq(b, (RAW * 4_000) / BPS, "and the buyer shares the seller's cap");
    }

    function test_totalBonusCapped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 4_000, 0);
        moduleB.setLive(10_000, 10_000, 4_000, 0);
        (uint256 s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 15_000) / BPS);
        policy.setMaxTotalBonusBps(1_500);
        (s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 11_500) / BPS);
    }

    function test_faultSuppressesEveryBonus() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 2_000, 0);
        moduleB.setLive(9_600, 10_000, 0, 1);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 9_600) / BPS);
        assertEq(b, RAW);
    }

    function test_guardrailsClampARogueModule() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 5_000;
        g.minBuyerCapBps = 7_000;
        g.maxSellerBonusBps = 1_000;
        g.maxBuyerBonusBps = 1_000;
        policy.setModule(0, address(moduleA), g);
        _mark(moduleA);
        moduleA.setLive(0, 0, 50_000, 1);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 5_000 * 11_000) / BPS / BPS, "floor and bonus ceiling; its fault is ignored");
        assertEq(b, (RAW * 7_000 * 11_000) / BPS / BPS);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 5_000) / BPS);
        assertEq(b, (RAW * 5_000) / BPS, "an untrusted buyer gets the clamped seller cap");

        moduleA.setLive(type(uint256).max, 10_001, 0, 0);
        (s, b) = _points(captiveBuyer);
        assertEq(s, RAW, "caps above 10,000 clamp to neutral");
        assertEq(b, RAW);
    }

    /// @dev Option 3.5: seller and buyer bonuses are separate, each with its own guardrail.
    function test_asymmetricBonusesAndGuardrails() public {
        _mark(moduleA);
        moduleA.setLiveSplit(10_000, 10_000, 1_000, 0, 0);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 11_000) / BPS, "the seller earns its bonus");
        assertEq(b, RAW, "the buyer none");
        (uint16 sellerDiv, uint16 buyerDiv,,,) = policy.agentMultipliers(AGENT);
        assertEq(sellerDiv, 11_000);
        assertEq(buyerDiv, BPS);

        moduleA.setLiveSplit(10_000, 10_000, 3_000, 2_000, 0);
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.maxSellerBonusBps = 500;
        g.maxBuyerBonusBps = 1_000;
        policy.setModule(0, address(moduleA), g);
        (s, b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 10_500) / BPS);
        assertEq(b, (RAW * 11_000) / BPS);
        (s, b) = _points(captiveBuyer);
        assertEq(s, RAW, "no bonus with a captive buyer");
        assertEq(b, RAW);
    }

    function test_faultOnlyFromModulesAllowedToSetIt() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.canSetFault = false;
        policy.setModule(1, address(moduleB), g);
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(10_000, 10_000, 1_000, 0);
        moduleB.setLive(10_000, 10_000, 0, 1);
        (uint256 s,) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 11_000) / BPS);
    }

    function test_disabledSlotIgnored() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        policy.setModuleEnabled(0, false);
        (uint256 s,) = _points(captiveBuyer);
        assertEq(s, RAW);
    }

    // ── fail open ────────────────────────────────────────────────────

    function test_failOpen_brokenModulesAreSkipped() public {
        _mark(moduleA);
        _mark(moduleB);
        moduleB.setLive(5_000, 10_000, 0, 1);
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
        moduleA.setLive(0, 0, 0, 1);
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

    // ── buyer trust ──────────────────────────────────────────────────

    /// @dev Section 5: with trust `t` the seller gets `sellerCap * (1 + t * sellerBonus)` and the buyer
    ///      `(sellerCap * (1 - t) + buyerCap * t) * (1 + t * buyerBonus)`.
    function test_trust_lerpsCapsAndScalesBonuses() public {
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        policy.setBuyerTrustModule(address(mock));
        _mark(moduleA);
        moduleA.setLiveSplit(4_000, 10_000, 1_000, 2_000, 0);

        mock.setTrust(10_000);
        (uint256 s, uint256 b) = _points(captiveBuyer);
        assertEq(s, (RAW * 11_000 * 4_000) / BPS / BPS);
        assertEq(b, (RAW * 12_000) / BPS);

        mock.setTrust(5_000);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 4_000 * 10_500) / BPS / BPS, "half the seller bonus");
        assertEq(b, (RAW * 7_000 * 11_000) / BPS / BPS, "caps blended 50/50, half the buyer bonus");

        mock.setTrust(0);
        (s, b) = _points(captiveBuyer);
        assertEq(s, (RAW * 4_000) / BPS);
        assertEq(b, (RAW * 4_000) / BPS);

        mock.setTrust(50_000);
        assertEq(policy.buyerTrustOf(captiveBuyer, AGENT, 0), BPS, "clamped to 10,000");
        (s, b) = _points(captiveBuyer);
        assertEq(b, (RAW * 12_000) / BPS);

        // N2: a buyer cap below the seller cap is raised to it, so trust never costs points.
        moduleA.setLiveSplit(10_000, 2_000, 0, 0, 1);
        mock.setTrust(5_000);
        (s, b) = _points(captiveBuyer);
        assertEq(s, RAW);
        assertEq(b, RAW);

        (uint16 sellerTrusted, uint16 buyerTrusted, uint16 sellerUntrusted, uint16 buyerUntrusted,) =
            policy.agentMultipliers(AGENT);
        assertEq(sellerTrusted, BPS);
        assertEq(buyerTrusted, BPS);
        assertEq(sellerUntrusted, BPS);
        assertEq(buyerUntrusted, BPS);
    }

    /// @dev Section 5: no trust module trusts every buyer fully, which is why (N3) the policy can be
    ///      active only with one plugged in.
    function test_trust_unpluggedTrustsEveryBuyer() public {
        policy.setPolicyActive(false);
        policy.setBuyerTrustModule(address(0));
        assertEq(policy.buyerTrustOf(captiveBuyer, AGENT, 0), BPS);
    }

    /// @dev N3: with no trust module every captive buyer of a zeroed seller would keep full points,
    ///      so a policy without one cannot be switched on.
    function test_n3_cannotActivatePolicyWithoutBuyerTrustModule() public {
        policy.setPolicyActive(false);
        policy.setBuyerTrustModule(address(0));
        vm.expectRevert(AntseedVerificationPolicy.BuyerTrustNotSet.selector);
        policy.setPolicyActive(true);
        AntseedVerificationPolicy fresh =
            new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(this));
        vm.expectRevert(AntseedVerificationPolicy.BuyerTrustNotSet.selector);
        fresh.setPolicyActive(true);
        policy.setBuyerTrustModule(address(trust));
        policy.setPolicyActive(true);
        assertTrue(policy.policyActive());
    }

    /// @dev N3: the trust module cannot be unplugged while the policy is active.
    function test_n3_cannotClearBuyerTrustWhileActive() public {
        vm.expectRevert(AntseedVerificationPolicy.BuyerTrustNotSet.selector);
        policy.setBuyerTrustModule(address(0));
        assertEq(policy.buyerTrustModule(), address(trust));
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        policy.setBuyerTrustModule(address(mock));
        assertEq(policy.buyerTrustModule(), address(mock), "swapping for another module is fine");
    }

    /// @dev N1: trust is read with the settlement counted as spend at this agent, so a fresh wallet
    ///      with dust spent elsewhere is untrusted on a large first settlement with a zeroed seller.
    function test_n1_freshWalletWithDustOutsideIsNotTrustedOnALargeSettlement() public {
        _mark(moduleA);
        moduleA.setLive(0, BPS, 0, 1);
        address fresh = address(0xF4E5);
        accounting.addBuyerUsage(fresh, 99, 1, 1);
        assertEq(policy.buyerTrustOf(fresh, AGENT, 0), BPS, "on its history alone it looks diversified");
        assertEq(policy.buyerTrustOf(fresh, AGENT, 1_000_000e6), 0);
        (uint256 s, uint256 b) = policy.points(bytes32(0), fresh, seller, 1_000_000e6, 1_000_000e6);
        assertEq(s, 0);
        assertEq(b, 0, "zeroed with the seller");
    }

    /// @dev N2: an untrusted buyer (who shares the seller cap) never earns more than a trusted one.
    function test_n2_trustedBuyerNeverEarnsLessThanUntrusted() public {
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.minSellerCapBps = 10_000;
        policy.setModule(0, address(moduleA), g);
        _mark(moduleA);
        moduleA.setLive(2_000, 2_000, 0, 1);
        (, uint256 trusted) = _points(diversifiedBuyer);
        (, uint256 untrusted) = _points(captiveBuyer);
        assertEq(untrusted, RAW);
        assertEq(trusted, RAW, "the buyer cap is raised to the clamped seller cap");
    }

    /// @dev Section 5: a trust module that fails counts as no trust: penalties stay, bonuses go, and
    ///      settlement never reverts.
    function test_trust_failsClosed() public {
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        policy.setBuyerTrustModule(address(mock));
        _mark(moduleA);
        moduleA.setLive(5_000, 10_000, 1_000, 0);
        MockBuyerTrustModule.Mode[3] memory modes = [
            MockBuyerTrustModule.Mode.REVERT, MockBuyerTrustModule.Mode.BURN_GAS, MockBuyerTrustModule.Mode.SHORT_RETURN
        ];
        for (uint256 i; i < modes.length; ++i) {
            mock.setMode(modes[i]);
            assertEq(policy.buyerTrustOf(diversifiedBuyer, AGENT, 0), 0);
            (uint256 s, uint256 b) = _points(diversifiedBuyer);
            assertEq(s, (RAW * 5_000) / BPS, "no bonus");
            assertEq(b, (RAW * 5_000) / BPS, "the seller's cap");
        }
    }

    /// @dev Section 5: a clean agent, and an agent whose effects are neutral, never call the trust
    ///      module; a settler cannot starve the trust call to skip a penalty.
    function test_trust_calledOnlyWhenAnEffectApplies() public {
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        mock.setMode(MockBuyerTrustModule.Mode.REVERT);
        policy.setBuyerTrustModule(address(mock));
        (uint256 s, uint256 b) = _points(captiveBuyer);
        assertEq(s + b, 2 * RAW, "unmarked agent");
        _mark(moduleA);
        vm.record();
        (s, b) = _points(captiveBuyer);
        assertEq(s + b, 2 * RAW, "neutral effects");
        (bytes32[] memory reads,) = vm.accesses(address(mock));
        assertEq(reads.length, 0, "no trust call");

        // A trusted buyer keeps its points while the seller is zeroed; with any gas a settler sends,
        // the call either reverts or honours the trust, never reads it as none.
        mock.setMode(MockBuyerTrustModule.Mode.NORMAL);
        mock.setTrust(10_000);
        moduleA.setLive(0, 10_000, 0, 1);
        bool anySuccess;
        for (uint256 gasSent = 100_000; gasSent < 400_000; gasSent += 1_000) {
            (bool ok, bytes memory ret) = address(policy).call{ gas: gasSent }(
                abi.encodeCall(policy.points, (bytes32(0), diversifiedBuyer, seller, RAW, RAW))
            );
            if (!ok) continue;
            anySuccess = true;
            (uint256 sellerPoints, uint256 buyerPoints) = abi.decode(ret, (uint256, uint256));
            assertEq(sellerPoints, 0);
            assertEq(buyerPoints, RAW, "the trust was honoured");
        }
        assertTrue(anySuccess);
    }

    /// @dev Option 3.5 (whale bypass), through the policy: the diversification module counts raw
    ///      points, so $3 at a whale pool beside $1,000 at this agent stays untrusted.
    function test_whaleBypass_noBonusThroughAWhalePool() public {
        uint256 whale = 4_242;
        address bypass = address(0xB1A5);
        accounting.addBuyerUsage(bypass, AGENT, 1_000e6, 1_000e6);
        accounting.addBuyerUsage(bypass, whale, 3e6, 1_200e6);
        assertEq(policy.buyerTrustOf(bypass, AGENT, 0), 0);
        address indie = address(0x1D1E);
        accounting.addBuyerUsage(indie, AGENT, 400e6, 400e6);
        accounting.addBuyerUsage(indie, 99, 600e6, 600e6);
        accounting.addBuyerUsage(indie, whale, 200e6, 80_000e6);
        assertEq(policy.buyerTrustOf(indie, AGENT, 0), BPS);

        _mark(moduleA);
        moduleA.setLive(10_000, 10_000, 1_000, 0);
        (uint256 s,) = policy.points(bytes32(0), bypass, seller, RAW, RAW);
        assertEq(s, RAW, "no bonus through the whale");
        (s,) = policy.points(bytes32(0), indie, seller, RAW, RAW);
        assertEq(s, (RAW * 11_000) / BPS);
    }

    /// @dev I-05: a buyer whose history cannot be read counts as captive: the penalty still applies.
    function test_i05_unreadableAccountingCountsAsCaptive() public {
        _mark(moduleA);
        moduleA.setLive(5_000, 10_000, 1_000, 0);
        accounting.setReverts(true);
        (uint256 s, uint256 b) = _points(diversifiedBuyer);
        assertEq(s, (RAW * 5_000) / BPS);
        assertEq(b, (RAW * 5_000) / BPS);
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
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 3_200, "the running epoch keeps its config");
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), 6_400, "a slot that cannot cut sellers is skipped");
        policy.setModuleEnabled(0, false);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), BPS);
        policy.setModuleEnabled(0, true);
        moduleA.setEpoch(0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), 0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), 0, "a not yet claimable epoch follows the module");
    }

    /// @dev Option 3.5 (shadow enable): a module set or enabled in epoch E cuts claims from E + 1, so
    ///      it never slashes E - 1 or E retroactively, whatever it reports about them.
    function test_setModule_claimConfigFromNextEpoch() public {
        MockVerificationModule shadow = new MockVerificationModule();
        shadow.setEpoch(0);
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.enabled = false;
        policy.setModule(2, address(shadow), g);
        (address module, bool enabled,) = policy.claimConfigAt(2, EPOCH + 1);
        assertEq(module, address(shadow));
        assertFalse(enabled, "shadow mode");
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), BPS);

        policy.setModuleEnabled(2, true);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), BPS, "the epoch before is never slashed");
        assertEq(policy.agentClaimBps(AGENT, EPOCH), BPS, "nor the epoch it was enabled in");
        (module, enabled,) = policy.claimConfigAt(2, EPOCH);
        assertEq(module, address(0));
        (module, enabled,) = policy.claimConfigAt(2, EPOCH + 1);
        assertEq(module, address(shadow));
        assertTrue(enabled);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), 0, "it cuts from the next epoch");
        _enterEpoch(EPOCH + 1, 0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), BPS);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 1), 0);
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
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 3), 6_400, "the running epoch kept");
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 4), BPS, "the next epoch follows");

        policy.setModuleEnabled(0, true);
        AntseedVerificationPolicy.ModuleGuardrails memory g = _openGuardrails();
        g.minSellerCapBps = 8_000;
        policy.setModule(0, address(moduleA), g);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 4), 8_000);

        policy.removeModule(0);
        assertEq(policy.agentClaimBps(AGENT, EPOCH), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 3), 6_400);
        assertEq(policy.agentClaimBps(AGENT, EPOCH + 4), BPS);
        (address module, bool enabled, uint16 minCap) = policy.claimConfigAt(0, EPOCH);
        assertEq(module, address(moduleA));
        assertTrue(enabled);
        assertEq(minCap, 0);
        (module, enabled,) = policy.claimConfigAt(0, EPOCH + 4);
        assertEq(module, address(0));
        assertFalse(enabled);
        assertEq(policy.agentClaimBps(AGENT, 0), BPS, "before any module");
    }

    function test_removeModule() public {
        _mark(moduleA);
        moduleA.setLive(0, 0, 0, 1);
        policy.removeModule(0);
        assertEq(policy.moduleSlotPlusOne(address(moduleA)), 0);
        assertEq(policy.moduleSlot(0).module, address(0));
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

    /// @dev Option 3.5: anyone may clear an active bit once its module is neutral or gone, never while
    ///      the module has an effect or fails.
    function test_pruneInactive() public {
        assertFalse(policy.pruneInactive(0, AGENT), "no bit");
        _mark(moduleA);
        _mark(moduleB);
        moduleA.setLive(5_000, 10_000, 0, 0);
        vm.prank(address(0xA11CE));
        assertFalse(policy.pruneInactive(0, AGENT), "a live effect keeps its bit");
        moduleA.setMode(MockVerificationModule.Mode.REVERT);
        assertFalse(policy.pruneInactive(0, AGENT), "a failing module keeps its bit");
        moduleA.setMode(MockVerificationModule.Mode.BURN_GAS);
        assertFalse(policy.pruneInactive(0, AGENT));
        moduleA.setMode(MockVerificationModule.Mode.NORMAL);
        moduleA.setLive(10_000, 10_000, 0, 2);
        vm.expectEmit(true, true, false, false, address(policy));
        emit AntseedVerificationPolicy.AgentPrunedInactive(AGENT, 0);
        vm.prank(address(0xA11CE));
        assertTrue(policy.pruneInactive(0, AGENT), "neutral caps and bonus; a standing flag alone is no effect");
        assertEq(policy.agentActiveMask(AGENT), 2);

        policy.removeModule(1);
        assertTrue(policy.pruneInactive(1, AGENT), "an empty slot's bit goes");
        assertEq(policy.agentActiveMask(AGENT), 0);
        vm.expectRevert(AntseedVerificationPolicy.InvalidSlot.selector);
        policy.pruneInactive(16, AGENT);
    }

    /// @dev L-03: anyone may mark an agent a slot's module has a live effect on.
    function test_l03_syncActive() public {
        vm.prank(address(0xA11CE));
        assertFalse(policy.syncActive(0, AGENT), "neutral");
        assertEq(policy.agentActiveMask(AGENT), 0);
        moduleA.setLive(5_000, 10_000, 0, 0);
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

    /// @dev N1: the policy passes the settlement's buyer points to the trust module.
    function test_n1_policyPassesSettlementPointsToTrust() public {
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        policy.setBuyerTrustModule(address(mock));
        mock.setMaxSettlementPoints(RAW - 1);
        _mark(moduleA);
        moduleA.setLive(0, BPS, 0, 1);
        (, uint256 b) = _points(diversifiedBuyer);
        assertEq(b, 0, "a settlement of RAW points was passed");
        (, b) = policy.points(bytes32(0), diversifiedBuyer, seller, RAW, RAW - 1);
        assertEq(b, RAW - 1);
    }

    /// @dev N5: a historical module whose `epochEffect` reverts would block every claim of its
    ///      epochs; the owner can void that slot for those epochs alone.
    function test_n5_voidClaimSlotUnblocksRevertingHistoricalModule() public {
        moduleA.setEpoch(6_400);
        moduleB.setEpoch(5_000);
        moduleA.setEpochReverts(true);
        vm.expectRevert();
        policy.agentClaimBps(AGENT, EPOCH - 1);

        vm.prank(address(0xBAD));
        vm.expectRevert();
        policy.voidClaimSlot(0, EPOCH - 1);
        vm.expectEmit(true, true, false, false, address(policy));
        emit AntseedVerificationPolicy.ClaimSlotVoided(0, EPOCH - 1);
        policy.voidClaimSlot(0, EPOCH - 1);
        assertEq(policy.voidedClaimSlots(EPOCH - 1), 1);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 1), 5_000, "the other slots still cut");
        vm.expectRevert();
        policy.agentClaimBps(AGENT, EPOCH - 2);

        moduleA.setEpochReverts(false);
        assertEq(policy.agentClaimBps(AGENT, EPOCH - 2), 3_200, "other epochs keep the slot");
    }

    /// @dev T1: whatever three slots report, under any guardrails, settlement points stay bounded,
    ///      zero stays zero, more trust never earns less, an untrusted buyer shares the seller's cap,
    ///      and a fault from a slot allowed to set one removes every bonus.
    function testFuzz_t1_policyPointsInvariants(uint256 seed, uint256 raw, uint256 lowTrust, uint256 highTrust) public {
        raw = bound(raw, 0, 1e30);
        lowTrust = bound(lowTrust, 0, BPS);
        highTrust = bound(highTrust, lowTrust, BPS);
        uint16 maxTotal = uint16(uint256(keccak256(abi.encode(seed, "total"))) % 5_001);
        policy.setMaxTotalBonusBps(maxTotal);
        MockBuyerTrustModule mock = new MockBuyerTrustModule();
        policy.setBuyerTrustModule(address(mock));
        MockVerificationModule moduleC = new MockVerificationModule();
        MockVerificationModule[3] memory modules = [moduleA, moduleB, moduleC];
        bool fault;
        for (uint256 i; i < 3; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            AntseedVerificationPolicy.ModuleGuardrails memory g;
            g.enabled = r % 5 != 0;
            g.canSetFault = (r >> 4) & 1 != 0;
            g.minSellerCapBps = uint16((r >> 8) % 10_001);
            g.minBuyerCapBps = uint16((r >> 24) % 10_001);
            g.maxSellerBonusBps = uint16((r >> 40) % 5_001);
            g.maxBuyerBonusBps = uint16((r >> 56) % 5_001);
            policy.setModule(uint8(i), address(modules[i]), g);
            uint256 flags = (r >> 72) % 8;
            modules[i].setLiveSplit(
                _fuzzCap(r >> 80), _fuzzCap(r >> 120), (r >> 160) % 20_000, (r >> 200) % 20_000, flags
            );
            _mark(modules[i]);
            if (g.enabled && g.canSetFault && flags & 1 != 0) fault = true;
        }
        uint256 ceiling = (raw * (BPS + maxTotal)) / BPS;

        mock.setTrust(lowTrust);
        (uint256 lowSeller, uint256 lowBuyer) = policy.points(bytes32(0), captiveBuyer, seller, raw, raw);
        mock.setTrust(highTrust);
        (uint256 highSeller, uint256 highBuyer) = policy.points(bytes32(0), captiveBuyer, seller, raw, raw);
        assertLe(highSeller, ceiling);
        assertLe(highBuyer, ceiling);
        assertGe(highBuyer, lowBuyer, "more trust never earns the buyer less");
        assertGe(highSeller, lowSeller, "nor the seller");
        if (raw == 0) assertEq(lowSeller + lowBuyer + highSeller + highBuyer, 0);
        if (fault) {
            assertLe(highSeller, raw, "a fault removes every bonus");
            assertLe(highBuyer, raw);
        }

        mock.setTrust(0);
        (uint256 s0, uint256 b0) = policy.points(bytes32(0), captiveBuyer, seller, raw, raw);
        assertEq(b0, s0, "an untrusted buyer gets the seller's cap");
        (uint16 sellerTrusted, uint16 buyerTrusted, uint16 sellerUntrusted, uint16 buyerUntrusted, bool anyFault) =
            policy.agentMultipliers(AGENT);
        assertEq(buyerUntrusted, sellerUntrusted);
        assertGe(buyerTrusted, buyerUntrusted);
        assertGe(sellerTrusted, sellerUntrusted);
        assertEq(anyFault, fault);
        if (fault) {
            assertLe(sellerTrusted, BPS);
            assertLe(buyerTrusted, BPS);
        }
    }

    function _fuzzCap(uint256 r) private pure returns (uint256) {
        uint256 v = uint40(r);
        return v % 4 == 0 ? v : v % 10_001;
    }

    /// @dev I-01: the usage accounting must report the same emissions gate.
    function test_i01_constructorRejectsAccountingOnAnotherGate() public {
        accounting.setEmissionsGate(address(0x1234));
        vm.expectRevert(AntseedVerificationPolicy.GateMismatch.selector);
        new AntseedVerificationPolicy(address(gate), address(accounting), address(pools), address(this));
    }
}
