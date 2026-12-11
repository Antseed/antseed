// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { AntseedBillingAudits, BillingCodes } from "../../verification/AntseedBillingAudits.sol";
import { AntseedCaptiveBaseAudits } from "../../verification/AntseedCaptiveBaseAudits.sol";
import { AntseedEstablishedBuyersAudits } from "../../verification/AntseedEstablishedBuyersAudits.sol";
import { AntseedTeeAttestationAudits } from "../../verification/AntseedTeeAttestationAudits.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { StateAuditTestBase } from "./StateAuditTestBase.sol";

/// @notice The real captive-base, established-buyers, TEE and billing modules behind the verification
///         policy, read through the points policy registry the way usage accounting reads it. Slot 0
///         stands in for a model audit (a DIFF fault with a seller cap, or a SAME bonus).
contract AntseedVerificationModulesIntegrationTest is StateAuditTestBase {
    uint8 private constant FAULT_SLOT = 0;
    uint8 private constant CAPTIVE_SLOT = 2;
    uint8 private constant ESTABLISHED_SLOT = 3;
    uint8 private constant TEE_SLOT = 4;
    uint8 private constant BILLING_SLOT = 5;
    bytes32 private constant BILLED_MODEL = keccak256("example-model");
    uint256 private constant RAW = 1_000_000;
    bytes32 private constant IMAGE = keccak256("example-seller-image");

    AntseedPointsPolicyRegistry private chain;
    AntseedCaptiveBaseAudits private captive;
    AntseedEstablishedBuyersAudits private established;
    AntseedTeeAttestationAudits private tee;
    MockVerificationModule private diffModule;
    MockERC8004Registry private identity;
    AntseedBillingAudits private billing;
    MockVerificationSellerPools private billingPools;

    address private seller = address(0x5E11);
    address private sellerOwner = address(0x0A11);
    address private anyone = address(0xA11CE);
    address private diversifiedBuyer;
    address private captiveBuyer = address(0xC1);
    address[2] private teeAuditors = [address(0x7EE0), address(0x7EE1)];
    address[2] private billingAuditors = [address(0xB111), address(0xB112)];

    function setUp() public {
        _setUpStateAudits();
        identity = new MockERC8004Registry();
        vm.startPrank(sellerOwner);
        for (uint256 i; i < AGENT; ++i) {
            identity.register();
        }
        vm.stopPrank();
        pools.setSeller(seller, AGENT);

        captive = new AntseedCaptiveBaseAudits(
            address(registry), address(policy), address(accounting), address(deposits), address(this)
        );
        established = new AntseedEstablishedBuyersAudits(
            address(registry), address(policy), address(accounting), address(deposits), address(this)
        );
        tee = new AntseedTeeAttestationAudits(address(registry), address(policy), address(identity), address(this));
        diffModule = new MockVerificationModule();
        _registerModule(FAULT_SLOT, address(diffModule));
        _registerModule(CAPTIVE_SLOT, address(captive));
        _registerModule(ESTABLISHED_SLOT, address(established));
        AntseedVerificationPolicy.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxSellerBonusBps = 1_500;
        g.maxBuyerBonusBps = 1_500;
        _setModuleFromStart(TEE_SLOT, address(tee), g);

        billingPools = new MockVerificationSellerPools();
        billingPools.setPower(AGENT, NOW_EPOCH, 1e18);
        billing = new AntseedBillingAudits(
            address(registry),
            address(policy),
            address(rewards),
            address(billingPools),
            address(identity),
            address(this)
        );
        AntseedVerificationPolicy.ModuleGuardrails memory b;
        b.enabled = true;
        b.minBuyerCapBps = 10_000;
        b.maxSellerBonusBps = 500;
        b.maxBuyerBonusBps = 500;
        b.canSetFault = true;
        _setModuleFromStart(BILLING_SLOT, address(billing), b);
        policy.setPolicyActive(true);

        chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(policy));
        accounting.addBuyerWeighted(captiveBuyer, AGENT, 100);
        for (uint256 i; i < teeAuditors.length; ++i) {
            _addAuditor(teeAuditors[i], registry.ROLE_TEE_ATTESTATION());
            _addAuditor(billingAuditors[i], registry.ROLE_BILLING());
        }
    }

    /// @dev Both billing auditors report `verdict` for one of AGENT's services, with a cache status.
    function _billingAudit(
        bytes32 service,
        AntseedBillingAudits.BillingVerdict verdict,
        uint16 faultFlags,
        AntseedBillingAudits.CacheStatus cacheStatus,
        uint16 hLowBps,
        uint16 discountBps
    ) private {
        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0].agentId = AGENT;
        list[0].serviceHash = service;
        list[0].verdict = verdict;
        list[0].faultFlags = faultFlags;
        list[0].cacheStatus = cacheStatus;
        list[0].cacheHLowBps = hLowBps;
        list[0].cacheDiscountBps = discountBps;
        list[0].diagnosticsHash = keccak256("diagnostics");
        for (uint256 i; i < billingAuditors.length; ++i) {
            vm.prank(billingAuditors[i]);
            billing.submitBillingAudit(NOW_EPOCH, BILLED_MODEL, keccak256("evidence"), "", list);
        }
    }

    function _billingFault() private {
        _billingAudit(
            bytes32(uint256(1)),
            AntseedBillingAudits.BillingVerdict.FAULT,
            BillingCodes.FAULT_INPUT_OVERBILL,
            AntseedBillingAudits.CacheStatus.UNMEASURED,
            0,
            type(uint16).max
        );
    }

    /// @dev Cached input at a tenth of the input price with a 60% lower hit-rate bound: verified caching.
    function _billingCacheVerified(bytes32 service) private {
        _billingAudit(
            service,
            AntseedBillingAudits.BillingVerdict.CLEAN,
            0,
            AntseedBillingAudits.CacheStatus.VERIFIED,
            6_000,
            1_000
        );
        assertTrue(billing.isCacheVerified(AGENT, service));
    }

    function _billingEffectParams(uint16 penaltyBpsPerFaultSq, uint16 bonusBpsPerCacheVerified, uint16 maxBonusBps)
        private
    {
        AntseedBillingAudits.BillingParams memory p = billing.params();
        p.penaltyBpsPerFaultSq = penaltyBpsPerFaultSq;
        p.bonusBpsPerCacheVerified = bonusBpsPerCacheVerified;
        p.maxBonusBps = maxBonusBps;
        billing.setParams(p);
    }

    function _settle(address buyer) private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return chain.points(bytes32(0), buyer, seller, RAW);
    }

    function _attestFullStack() private {
        for (uint256 i; i < teeAuditors.length; ++i) {
            vm.prank(teeAuditors[i]);
            tee.submitTeeAttestation(
                NOW_EPOCH, AGENT, AntseedTeeAttestationAudits.TeeLevel.FULL_STACK, IMAGE, keccak256("bundle"), ""
            );
        }
    }

    /// @dev An established-buyers audit of AUDITED with one buyer at 80%: a 600 bps bonus.
    function _establishedAudit() private {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 10_000e6);
        diversifiedBuyer = _diversifiedBuyer(
            AUDITED, AGENT, 8_000e6, 100 * RAW, 50 * RAW, 50 * RAW, policy.epochStartTime(AUDITED) - 28 days
        );
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(established, anyone, AUDITED, AGENT, _one(diversifiedBuyer), others, 1);
        vm.prank(anyone);
        established.finalizeAudit(subId);
    }

    /// @dev Two fully captive audited epochs in a row: a moderate captive-base penalty on AUDITED.
    function _captivePenalty() private {
        for (uint256 e = AUDITED - 1; e <= AUDITED; ++e) {
            accounting.setAgentEpochPoints(e, AGENT, 1_200e6);
            address[] memory buyers = new address[](2);
            buyers[0] = _captiveBuyer(e, AGENT, 600e6, 0);
            buyers[1] = _captiveBuyer(e, AGENT, 600e6, 0);
            bytes32 subId = _stageAndWitness(captive, anyone, e, AGENT, buyers, _noOthers(2), 2);
            vm.prank(anyone);
            captive.finalizeAudit(subId);
        }
    }

    function test_cleanSellerSettlesRaw() public view {
        (uint256 s, uint256 b) = _settle(captiveBuyer);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    function test_teeAndEstablishedBonusesStackForDiversifiedBuyersOnly() public {
        _establishedAudit();
        _attestFullStack();
        (uint256 s, uint256 b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 11_600) / BPS, "seller: TEE +10% and established +6%");
        assertEq(b, (RAW * 10_600) / BPS, "buyer: established +6%; a TEE gives buyers nothing by default");
        (s, b) = _settle(captiveBuyer);
        assertEq(s, RAW, "no TEE bonus on a captive buyer's spend");
        assertEq(b, RAW);

        policy.setMaxTotalBonusBps(1_200);
        (s,) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        tee.setBonusParams(500, 5_000, 0, 2_000);
        policy.setMaxTotalBonusBps(5_000);
        (s, b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 12_100) / BPS, "the TEE slot's seller guardrail caps it at 15%");
        assertEq(b, (RAW * 12_100) / BPS, "the TEE slot's buyer guardrail caps it at 15%");
    }

    function test_diffFaultWipesTeeBonus() public {
        _attestFullStack();
        diffModule.setLive(9_600, 10_000, 0, 1);
        diffModule.mark(policy, AGENT);
        (uint256 s, uint256 b) = _settle(_establishedBuyerOnly());
        assertEq(s, (RAW * 9_600) / BPS);
        assertEq(b, RAW);
    }

    function test_captivePenaltyWipesTeeBonusAndCutsTheClaim() public {
        _attestFullStack();
        _captivePenalty();
        address buyer = _establishedBuyerOnly();
        (uint256 s, uint256 b) = _settle(buyer);
        assertEq(s, (RAW * 6_400) / BPS, "seller cap, no TEE bonus");
        assertEq(b, RAW, "a diversified buyer keeps its points");
        (s, b) = _settle(captiveBuyer);
        assertEq(s, (RAW * 6_400) / BPS);
        assertEq(b, (RAW * 6_400) / BPS);
        assertEq(policy.agentClaimBps(AGENT, AUDITED), 6_400, "the TEE slot never touches claims");
    }

    function test_brokenModuleNeverBlocksTheOthers() public {
        _attestFullStack();
        diffModule.mark(policy, AGENT);
        diffModule.setMode(MockVerificationModule.Mode.BURN_GAS);
        (uint256 s,) = _settle(_establishedBuyerOnly());
        assertEq(s, (RAW * 11_000) / BPS);
    }

    /// @dev Slot 5: a confirmed billing fault wipes every bonus (model, established buyers, TEE), cuts
    ///      the seller, captive buyers and the epoch claim, keeps diversified buyers whole and never
    ///      costs good standing.
    function test_billingFaultWipesBonusesAndCutsClaimButNotStanding() public {
        _makeGoodStanding(AGENT, NOW_EPOCH);
        _establishedAudit();
        _attestFullStack();
        diffModule.setLive(10_000, 10_000, 500, 0);
        diffModule.mark(policy, AGENT);
        (uint256 s, uint256 b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 12_100) / BPS, "model +5%, TEE +10%, established +6%");
        assertEq(b, (RAW * 11_100) / BPS, "model +5%, established +6%");
        assertTrue(policy.isInGoodStanding(NOW_EPOCH, AGENT));

        _billingFault();
        (s, b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 9_000) / BPS, "every bonus wiped, seller cut");
        assertEq(b, RAW, "a diversified buyer keeps its points");
        (s, b) = _settle(captiveBuyer);
        assertEq(s, (RAW * 9_000) / BPS);
        assertEq(b, (RAW * 9_000) / BPS, "a captive buyer is cut with the seller");
        assertEq(policy.agentClaimBps(AGENT, NOW_EPOCH), 9_000);
        assertTrue(policy.isInGoodStanding(NOW_EPOCH, AGENT), "billing faults never cost standing");
    }

    /// @dev Slot 5: verified caching, when its bonus is on, stacks with TEE and established buyers for
    ///      diversified buyers only, within the slot's 500 bps and the policy's total.
    function test_billingCacheBonusStacksForDiversifiedBuyersOnly() public {
        _billingEffectParams(1_000, 500, 500);
        _establishedAudit();
        _attestFullStack();
        _billingCacheVerified(bytes32(uint256(1)));
        assertEq(policy.agentActiveMask(AGENT) & (uint16(1) << BILLING_SLOT), uint16(1) << BILLING_SLOT);
        (uint256 s, uint256 b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 12_100) / BPS, "TEE +10%, established +6%, cache +5%");
        assertEq(b, (RAW * 11_100) / BPS, "established +6%, cache +5%");
        (s, b) = _settle(captiveBuyer);
        assertEq(s, RAW, "no bonus on a captive buyer's spend");
        assertEq(b, RAW);

        policy.setMaxTotalBonusBps(1_200);
        (s,) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        policy.setMaxTotalBonusBps(5_000);
        _billingEffectParams(1_000, 500, 1_000);
        _billingCacheVerified(bytes32(uint256(2)));
        assertEq(billing.liveEffect(AGENT).sellerBonusBps, 1_000);
        assertEq(billing.liveEffect(AGENT).buyerBonusBps, 1_000);
        (s,) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 12_100) / BPS, "the billing slot's guardrail caps it at 5%");
        assertEq(policy.agentClaimBps(AGENT, NOW_EPOCH), BPS, "a bonus never touches claims");
    }

    /// @dev A buyer with half its lifetime spend at other agents.
    function _establishedBuyerOnly() private returns (address buyer) {
        buyer = _nextBuyer();
        // N1: a lifetime history far larger than one settlement, so the settlement keeps it at 50%.
        accounting.addBuyerWeighted(buyer, AGENT, 100 * RAW);
        accounting.addBuyerWeighted(buyer, OTHER_A, 100 * RAW);
    }
}
