// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedUsageAccounting } from "../../emissions/AntseedUsageAccounting.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedBillingAudits, BillingCodes } from "../../verification/modules/AntseedBillingAudits.sol";
import { AntseedCaptiveBaseAudits } from "../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../verification/modules/AntseedTeeAttestationAudits.sol";
import { AntseedModelAuditBase } from "../../verification/base/AntseedModelAuditBase.sol";
import { MockAuditorBackend } from "../mocks/MockAuditorBackend.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { StateAuditTestBase } from "./modules/StateAuditTestBase.sol";

/// @notice All four real modules (KBF, captive base, TEE and billing) behind the verification
///         registry, read through the points policy registry and `AntseedVerificationPointsPolicyV2`
///         the way usage accounting reads them. Slot 7 holds a mock module for failure modes. Every
///         penalty slot has open buyer floors (`minBuyerCapBps` 0), so a penalty cuts every buyer as
///         much as the seller, and every buyer of an honest seller gets its bonuses.
contract AntseedVerificationModulesIntegrationTest is StateAuditTestBase {
    uint8 private constant KBF_SLOT = 0;
    uint8 private constant CAPTIVE_SLOT = 1;
    uint8 private constant TEE_SLOT = 2;
    uint8 private constant BILLING_SLOT = 3;
    uint8 private constant MOCK_SLOT = 7;
    bytes32 private constant KBF_MODEL = keccak256("example-kbf-model");
    bytes32 private constant BILLED_MODEL = keccak256("example-model");
    uint256 private constant RAW = 1_000_000;
    bytes32 private constant IMAGE = keccak256("example-seller-image");

    AntseedPointsPolicyRegistry private chain;
    AntseedCaptiveBaseAudits private captive;
    AntseedTeeAttestationAudits private tee;
    MockVerificationModule private mockModule;
    AntseedKbfAuditsV2 private kbf;
    MockERC8004Registry private identity;
    AntseedBillingAudits private billing;
    MockVerificationSellerPools private billingPools;

    address private seller = address(0x5E11);
    address private sellerOwner = address(0x0A11);
    address private anyone = address(0xA11CE);
    address private otherBuyer = address(0xC1);
    address[2] private teeAuditors = [address(0x7EE0), address(0x7EE1)];
    address[2] private kbfAuditors = [address(0xCBF0), address(0xCBF1)];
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
            address(registry), address(verificationRegistry), address(accounting), address(pools), address(this)
        );
        tee = new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), address(identity), address(this)
        );
        mockModule = new MockVerificationModule();
        _registerModule(MOCK_SLOT, address(mockModule));
        _registerModule(CAPTIVE_SLOT, address(captive));
        AntseedVerificationRegistry.ModuleGuardrails memory g;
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
            address(verificationRegistry),
            address(rewards),
            address(billingPools),
            address(identity),
            address(this)
        );
        kbf = new AntseedKbfAuditsV2(
            address(registry),
            address(verificationRegistry),
            address(rewards),
            address(billingPools),
            address(identity),
            address(this)
        );
        _registerModule(KBF_SLOT, address(kbf));
        rewards.setAudit(address(kbf), true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        AntseedVerificationRegistry.ModuleGuardrails memory b;
        b.enabled = true;
        b.maxSellerBonusBps = 500;
        b.maxBuyerBonusBps = 500;
        b.canSetFault = true;
        _setModuleFromStart(BILLING_SLOT, address(billing), b);
        pointsPolicy.setPolicyActive(true);

        chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(pointsPolicy));
        for (uint256 i; i < teeAuditors.length; ++i) {
            _addAuditor(teeAuditors[i], registry.ROLE_TEE_ATTESTATION());
            _addAuditor(billingAuditors[i], registry.ROLE_BILLING());
            _addAuditor(kbfAuditors[i], registry.ROLE_KBF());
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

    /// @dev Both KBF auditors report `verdict` for one of AGENT's services.
    function _kbfAudit(AntseedKbfAuditsV2.ModelVerdict verdict) private {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, bytes32(uint256(1)), verdict);
        for (uint256 i; i < kbfAuditors.length; ++i) {
            vm.prank(kbfAuditors[i]);
            kbf.submitModelAudit(NOW_EPOCH, KBF_MODEL, keccak256("evidence"), "ipfs://example", list);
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

    /// @dev Confirms a single permissionless captive hit on `epoch`.
    function _captiveHitAt(uint256 epoch) private {
        uint256 pts = accounting.agentEpochUsage(epoch, AGENT).points;
        if (pts < 5_000e6) {
            pts = 5_000e6;
            accounting.setAgentEpochPoints(epoch, AGENT, pts);
        }
        address buyer = _captiveBuyer(epoch, AGENT, pts);
        vm.prank(anyone);
        captive.audit(epoch, AGENT, _one(buyer), _noOthers(1));
    }

    function test_cleanSellerSettlesRaw() public view {
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    function test_teeAndModelBonusesStackForEveryBuyer() public {
        kbf.setEffectParams(500, 5_000, 400, 10_000);
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.SAME);
        _attestFullStack();
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_500) / BPS, "seller: TEE +10% and model +5%");
        assertEq(b, (RAW * 10_500) / BPS, "buyer: model +5%; a TEE gives buyers nothing by default");
        (s, b) = _settle(_nextBuyer());
        assertEq(s, (RAW * 11_500) / BPS, "an honest seller earns its bonuses on every buyer's spend");
        assertEq(b, (RAW * 10_500) / BPS, "and every buyer earns the buyer bonuses");

        verificationRegistry.setMaxTotalBonusBps(1_200);
        (s,) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        tee.setBonusParams(500, 5_000, 0, 2_000);
        verificationRegistry.setMaxTotalBonusBps(5_000);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_000) / BPS, "the TEE slot's seller guardrail caps it at 15% (+5% model)");
        assertEq(b, (RAW * 12_000) / BPS, "the TEE slot's buyer guardrail caps it at 15% (+5% model)");
    }

    function test_diffFaultWipesTeeBonus() public {
        _attestFullStack();
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.DIFF);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_600) / BPS, "one DIFF: 400 bps, no TEE bonus");
        assertEq(b, (RAW * 9_600) / BPS, "the buyer is cut with the seller");
        assertEq(verificationRegistry.agentClaimBps(AGENT, NOW_EPOCH), 9_600);
    }

    function test_captivePenaltyWipesTeeBonusAndCutsTheClaim() public {
        _attestFullStack();
        _captiveHitAt(AUDITED);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 5_000) / BPS, "tier 1 (1/4): 50% cap, no TEE bonus");
        assertEq(b, (RAW * 5_000) / BPS, "the buyer shares the seller's cap");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 5_000, "the TEE slot never touches claims");

        _captiveHitAt(AUDITED - 1);
        captive.reevaluate(AUDITED, AGENT);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 2_500) / BPS, "tier 2 (2/4): 25% cap, no TEE bonus");
        assertEq(b, (RAW * 2_500) / BPS, "the buyer shares the tier 2 cap");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 2_500);
    }

    /// @dev Three captive hits in 4 epochs escalate to tier 3 (0% for 51 epochs), zeroing the seller,
    ///      every buyer and the epoch claim.
    function test_severeCaptivePenaltyZeroesSellerAndBuyers() public {
        _attestFullStack();
        _captiveHitAt(AUDITED - 2);
        _captiveHitAt(AUDITED - 1);
        _captiveHitAt(AUDITED);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, 0);
        assertEq(b, 0, "the buyer is zeroed with the seller");
        (s, b) = _settle(_nextBuyer());
        assertEq(s + b, 0, "so is any other buyer");
        assertEq(verificationRegistry.agentClaimBps(AGENT, AUDITED), 0);
    }

    /// @dev A captive-base penalty costs good standing, and clearing the record restores standing at
    ///      once.
    function test_captivePenaltyCostsGoodStandingUntilCleared() public {
        _makeGoodStanding(AGENT, NOW_EPOCH);
        assertTrue(captive.isInGoodStanding(NOW_EPOCH, AGENT));
        accounting.setAgentEpochPoints(AUDITED, AGENT, 5_000e6);

        _captiveHitAt(AUDITED);
        assertTrue(verificationRegistry.isDisqualifiedAt(NOW_EPOCH, AGENT));
        assertFalse(captive.isInGoodStanding(NOW_EPOCH, AGENT), "captive penalty disqualifies standing");

        captive.clearRecord(AUDITED, AGENT);
        assertFalse(verificationRegistry.isDisqualifiedAt(NOW_EPOCH, AGENT));
        assertTrue(captive.isInGoodStanding(NOW_EPOCH, AGENT), "clearing restores standing at once");
    }

    /// @dev A live swap to a new auditor registry across an epoch boundary, with a one-day grace:
    ///      reports about the epoch before the swap keep authenticating, deduplicating and rounding
    ///      on the built-in roster during the grace, while reports about the new epoch use the
    ///      backend (two enclave keys of one operator share one cold wallet, and its own revocation
    ///      nonce). Both credit the same rewards contract; no module or rewards rewiring.
    function test_auditorRegistrySwapAcrossEpochWithGrace() public {
        uint256 n = NOW_EPOCH;
        bytes32 serviceA = bytes32(uint256(1));
        bytes32 serviceB = bytes32(uint256(2));
        verificationRegistry.setGraceSeconds(1 days);
        rewards.setGraceSeconds(1 days);
        _kbfAndBillingCredits();
        billingPools.setPower(AGENT, n + 1, 1e18);

        // Epoch N on the built-in roster: the first billing FAULT.
        _billingFaultFrom(billingAuditors[0], n, serviceA);

        address enclaveA = address(0xE1);
        address enclaveB = address(0xE2);
        address otherEnclave = address(0xE3);
        address cold = address(0xC01D);
        MockAuditorBackend v2 = new MockAuditorBackend(address(gate));
        uint32 roleKbf = registry.ROLE_KBF();
        v2.setRoles(enclaveA, roleKbf);
        v2.setRoles(enclaveB, roleKbf);
        v2.setRoles(otherEnclave, roleKbf);
        v2.setPayout(enclaveA, cold);
        v2.setPayout(enclaveB, cold);
        v2.setNonce(3);
        registry.setBackend(address(v2));

        _enterEpoch(n + 1, 50);
        assertLt(block.timestamp, verificationRegistry.epochStartTime(n + 1) + 1 days, "inside the grace");

        // Grace report about N (billing): built-in roster and nonce, so it completes N's quorum.
        assertEq(billing.reportRoundAt(n, AGENT, serviceA), registry.revocationNonceAt(n));
        _billingFaultFrom(billingAuditors[1], n, serviceA);
        assertEq(
            uint8(billing.serviceStatus(AGENT, serviceA).verdict), uint8(AntseedBillingAudits.BillingVerdict.FAULT)
        );
        assertGt(rewards.recipientCredits(address(billing), n, billingAuditors[1]), 0, "the built-in key is credited");
        // KBF accepts only the current epoch; a built-in key is no auditor of the new epoch.
        vm.prank(kbfAuditors[1]);
        vm.expectRevert(AntseedKbfAuditsV2.EpochChanged.selector);
        kbf.submitModelAudit(n, KBF_MODEL, keccak256("evidence"), "ipfs://example", _kbfList(serviceA));
        vm.prank(kbfAuditors[0]);
        vm.expectRevert(AntseedKbfAuditsV2.NotAuditor.selector);
        kbf.submitModelAudit(n + 1, KBF_MODEL, keccak256("evidence"), "ipfs://example", _kbfList(serviceB));

        // Reports about N + 1: the backend's roster, recipients and nonce.
        assertEq(kbf.reportRound(AGENT, serviceB), ((n + 1) << 128) + 3);
        _kbfReport(enclaveA, n + 1, serviceB, AntseedKbfAuditsV2.ModelVerdict.DIFF);
        bytes32 keyB = kbf.reportKey(n + 1, AGENT, serviceB, KBF_MODEL, kbf.reportRound(AGENT, serviceB));
        assertEq(kbf.reportCount(keyB, AntseedKbfAuditsV2.ModelVerdict.DIFF), 1);
        assertEq(uint8(kbf.reportOf(keyB, enclaveA)), uint8(AntseedKbfAuditsV2.ModelVerdict.DIFF));
        assertEq(uint8(kbf.liveModelVerdict(AGENT, serviceB)), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));

        // A revocation in the backend starts a new round there: the pending DIFF no longer counts.
        v2.setNonce(4);
        _kbfReport(otherEnclave, n + 1, serviceB, AntseedKbfAuditsV2.ModelVerdict.DIFF);
        assertEq(uint8(kbf.liveModelVerdict(AGENT, serviceB)), uint8(AntseedKbfAuditsV2.ModelVerdict.NONE));
        _kbfReport(enclaveB, n + 1, serviceB, AntseedKbfAuditsV2.ModelVerdict.DIFF);
        assertEq(uint8(kbf.liveModelVerdict(AGENT, serviceB)), uint8(AntseedKbfAuditsV2.ModelVerdict.DIFF));
        assertGt(rewards.recipientCredits(address(kbf), n + 1, cold), 0, "the cold wallet is credited");
        assertEq(rewards.recipientCredits(address(kbf), n + 1, enclaveA), 0);
        assertEq(rewards.recipientCredits(address(kbf), n + 1, enclaveB), 0);

        // After the grace, N is closed for billing too.
        vm.warp(verificationRegistry.epochStartTime(n + 1) + 1 days);
        vm.prank(billingAuditors[1]);
        vm.expectRevert(AntseedModelAuditBase.EpochClosed.selector);
        billing.submitBillingAudit(n, BILLED_MODEL, keccak256("evidence"), "", _billingFaultList(serviceB));
    }

    /// @dev KBF and billing earn credits from NOW_EPOCH.
    function _kbfAndBillingCredits() private {
        gate.setCurrentEpoch(NOW_EPOCH - 1);
        rewards.setAudit(address(billing), true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        rewards.setAuditShareBps(address(kbf), 4_000);
        rewards.setAuditShareBps(address(billing), 4_000);
        rewards.setRewardsStartEpoch(address(kbf), 0);
        rewards.setRewardsStartEpoch(address(billing), 0);
        gate.setCurrentEpoch(NOW_EPOCH);
        AntseedModelAuditBase.CreditParams memory p;
        (
            p.creditsPerAudit,
            p.confirmedBonusCredits,
            p.minRealResultsBps,
            p.minStakedAgentsForCredits,
            p.maxCreditedAuditsPerModelPerEpoch,
            p.requireAllowlistedModelForCredits,
            p.minPoolPowerForCredits
        ) = billing.creditParams();
        p.requireAllowlistedModelForCredits = false;
        billing.setCreditParams(p);
    }

    function _billingFaultList(bytes32 service)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult[] memory list)
    {
        list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0].agentId = AGENT;
        list[0].serviceHash = service;
        list[0].verdict = AntseedBillingAudits.BillingVerdict.FAULT;
        list[0].faultFlags = BillingCodes.FAULT_INPUT_OVERBILL;
        list[0].cacheStatus = AntseedBillingAudits.CacheStatus.UNMEASURED;
        list[0].cacheDiscountBps = type(uint16).max;
        list[0].diagnosticsHash = keccak256("diagnostics");
    }

    function _billingFaultFrom(address auditor, uint256 epoch, bytes32 service) private {
        vm.prank(auditor);
        billing.submitBillingAudit(epoch, BILLED_MODEL, keccak256("evidence"), "", _billingFaultList(service));
    }

    function _kbfList(bytes32 service) private pure returns (AntseedKbfAuditsV2.ServiceResult[] memory list) {
        list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, service, AntseedKbfAuditsV2.ModelVerdict.DIFF);
    }

    function _kbfReport(address auditor, uint256 epoch, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict)
        private
    {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, service, verdict);
        vm.prank(auditor);
        kbf.submitModelAudit(epoch, KBF_MODEL, keccak256("evidence"), "ipfs://example", list);
    }

    function test_brokenModuleNeverBlocksTheOthers() public {
        _attestFullStack();
        mockModule.mark(verificationRegistry, AGENT);
        mockModule.setMode(MockVerificationModule.Mode.BURN_GAS);
        (uint256 s,) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_000) / BPS);
    }

    /// @dev Billing slot: a confirmed billing fault wipes every bonus (model, TEE), cuts the seller,
    ///      every buyer and the epoch claim, and never costs good standing.
    function test_billingFaultWipesBonusesAndCutsClaimButNotStanding() public {
        _makeGoodStanding(AGENT, NOW_EPOCH);
        _attestFullStack();
        kbf.setEffectParams(500, 5_000, 400, 10_000);
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.SAME);
        address buyerA = _nextBuyer();
        (uint256 s, uint256 b) = _settle(buyerA);
        assertEq(s, (RAW * 11_500) / BPS, "model +5%, TEE +10%");
        assertEq(b, (RAW * 10_500) / BPS, "model +5%");
        assertTrue(captive.isInGoodStanding(NOW_EPOCH, AGENT));

        _billingFault();
        (s, b) = _settle(buyerA);
        assertEq(s, (RAW * 9_000) / BPS, "every bonus wiped, seller cut");
        assertEq(b, (RAW * 9_000) / BPS, "the buyer is cut with the seller");
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_000) / BPS);
        assertEq(b, (RAW * 9_000) / BPS);
        assertEq(verificationRegistry.agentClaimBps(AGENT, NOW_EPOCH), 9_000);
        assertTrue(captive.isInGoodStanding(NOW_EPOCH, AGENT), "billing faults never cost standing");
    }

    /// @dev Billing slot: verified caching, when its bonus is on, stacks with TEE for every buyer,
    ///      within the slot's 500 bps and the verification registry's total.
    function test_billingCacheBonusStacksForEveryBuyer() public {
        _billingEffectParams(1_000, 500, 500);
        _attestFullStack();
        _billingCacheVerified(bytes32(uint256(1)));
        assertEq(verificationRegistry.agentActiveMask(AGENT) & (uint16(1) << BILLING_SLOT), uint16(1) << BILLING_SLOT);
        address buyerA = _nextBuyer();
        (uint256 s, uint256 b) = _settle(buyerA);
        assertEq(s, (RAW * 11_500) / BPS, "TEE +10%, cache +5%");
        assertEq(b, (RAW * 10_500) / BPS, "cache +5%");
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_500) / BPS, "the same bonuses on any buyer's spend");
        assertEq(b, (RAW * 10_500) / BPS);

        verificationRegistry.setMaxTotalBonusBps(1_200);
        (s,) = _settle(buyerA);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        verificationRegistry.setMaxTotalBonusBps(5_000);
        _billingEffectParams(1_000, 500, 1_000);
        _billingCacheVerified(bytes32(uint256(2)));
        assertEq(billing.liveEffect(AGENT).sellerBonusBps, 1_000);
        assertEq(billing.liveEffect(AGENT).buyerBonusBps, 1_000);
        (s,) = _settle(buyerA);
        assertEq(s, (RAW * 11_500) / BPS, "the billing slot's guardrail caps it at 5%");
        assertEq(verificationRegistry.agentClaimBps(AGENT, NOW_EPOCH), BPS, "a bonus never touches claims");
    }

    /// @dev End-to-end against real `AntseedUsageAccounting`:
    ///      1. A $20,000 100%-captive full-stack TEE seller (+10% seller bonus, 0% buyer bonus) is
    ///         still caught (no phantom-organic gap shielding it with default `maxNonCaptivePoints == 0`).
    ///      2. Even when KBF sets `buyerPenaltyShareBps == 0` (50% seller cap, 100% module buyer cap),
    ///         `AntseedVerificationRegistry` clamps `buyerBps <= sellerBps`, so omitting an honest
    ///         buyer can never inflate a 50%-captive seller into a false captive-base hit.
    function test_realUsageAccountingTeeAndAsymmetricKbfPreservesSoundness() public {
        AntseedUsageAccounting realAccounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        realAccounting.setPointsPolicy(address(chain));

        AntseedCaptiveBaseAudits realCaptive = new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(realAccounting), address(pools), address(this)
        );
        _setModuleFromStart(CAPTIVE_SLOT, address(realCaptive), _openGuardrails());

        // 1. Full-stack TEE seller (+10% seller / 0% buyer) in AUDITED with $20k single captive buyer.
        _enterEpoch(AUDITED, 1_000);
        pools.setFlatStake(AGENT, 25_000e18);
        for (uint256 i; i < teeAuditors.length; ++i) {
            vm.prank(teeAuditors[i]);
            tee.submitTeeAttestation(
                AUDITED, AGENT, AntseedTeeAttestationAudits.TeeLevel.FULL_STACK, IMAGE, keccak256("bundle"), ""
            );
        }
        address bTee = _nextBuyer();
        realAccounting.accruePoints(bytes32(uint256(1)), bTee, seller, 20_000e6);
        assertEq(realAccounting.agentEpochUsage(AUDITED, AGENT).points, 22_000e6, "seller got +10% TEE bonus");
        assertEq(realAccounting.buyerAgentEpochUsage(AUDITED, bTee, AGENT).points, 20_000e6, "buyer got 0% TEE bonus");

        _enterEpoch(NOW_EPOCH, 1_000);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory teeHit, bool recorded) =
            realCaptive.audit(AUDITED, AGENT, _one(bTee), _noOthers(1));
        assertTrue(recorded);
        assertEq(teeHit.tier, 1);
        assertEq(teeHit.captiveShareBps, 9_090, "20k / 22k = 90.90% passes the 90% floor");
        assertEq(teeHit.sellerCapBps, 5_000);

        // 2. Asymmetric KBF penalty (50% seller cap, 0% buyerPenaltyShareBps) on a second seller:
        //    registry clamps buyerBps <= sellerBps so partial-witness omission cannot frame it.
        uint256 agent2 = AGENT + 1;
        address seller2 = address(0x5E22);
        vm.prank(sellerOwner);
        assertEq(identity.register(), agent2);
        pools.setSeller(seller2, agent2);
        pools.setFlatStake(agent2, 25_000e18);
        billingPools.setPower(agent2, NOW_EPOCH, 1e18);

        kbf.setEffectParams(500, 5_000, 5_000, 0);
        AntseedKbfAuditsV2.ServiceResult[] memory kbfList = new AntseedKbfAuditsV2.ServiceResult[](1);
        kbfList[0] = AntseedKbfAuditsV2.ServiceResult(agent2, bytes32(uint256(1)), AntseedKbfAuditsV2.ModelVerdict.DIFF);
        for (uint256 i; i < kbfAuditors.length; ++i) {
            vm.prank(kbfAuditors[i]);
            kbf.submitModelAudit(NOW_EPOCH, KBF_MODEL, keccak256("evidence-2"), "ipfs://example", kbfList);
        }
        assertEq(kbf.liveEffect(agent2).sellerCapBps, 5_000);
        assertEq(kbf.liveEffect(agent2).buyerCapBps, BPS, "module itself did not cut buyers");
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(agent2);
        assertEq(sellerBps, 5_000);
        assertEq(buyerBps, 5_000, "registry clamps buyerBps <= sellerBps");

        address bCap = _nextBuyer();
        address bOrg = _nextBuyer();
        realAccounting.accruePoints(bytes32(uint256(2)), bCap, seller2, 10_000e6);
        realAccounting.accruePoints(bytes32(uint256(3)), bOrg, seller2, 10_000e6);
        assertEq(realAccounting.agentEpochUsage(NOW_EPOCH, agent2).points, 10_000e6);
        assertEq(realAccounting.buyerAgentEpochUsage(NOW_EPOCH, bCap, agent2).points, 5_000e6);

        _enterEpoch(NOW_EPOCH + 1, 1_000);
        // Omitting bOrg leaves only 5k / 10k = 50% captive share instead of a forged 10k / 10k = 100%.
        vm.prank(anyone);
        vm.expectRevert(AntseedCaptiveBaseAudits.BelowMinCaptiveShare.selector);
        realCaptive.audit(NOW_EPOCH, agent2, _one(bCap), _noOthers(1));
    }
}
