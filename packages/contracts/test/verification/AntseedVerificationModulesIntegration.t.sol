// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedUsageAccounting } from "../../emissions/AntseedUsageAccounting.sol";
import { AntseedChannels } from "../../payments/AntseedChannels.sol";
import { AntseedDeposits } from "../../payments/AntseedDeposits.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStaking } from "../../staking/AntseedStaking.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedBillingAudits, BillingCodes } from "../../verification/modules/AntseedBillingAudits.sol";
import { AntseedCaptiveBaseAudits } from "../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../verification/modules/AntseedTeeAttestationAudits.sol";
import { MockAuditorBackend } from "../mocks/MockAuditorBackend.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { StateAuditTestBase } from "./modules/StateAuditTestBase.sol";

/// @notice All four real modules (KBF, captive base, TEE and billing) behind the verification
///         registry, read through the points policy registry and `AntseedVerificationPointsPolicyV2`
///         the way usage accounting reads them. Slot 7 holds a mock module for failure modes. Every
///         penalty slot has open buyer floors (`minBuyerCapBps` 0), so a penalty cuts every buyer as
///         much as the seller, and every buyer of an honest seller gets the buyer bonuses (including
///         Full TEE's symmetric +25% bonus; Partial TEE gives 0%).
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
        // Production-shaped: symmetric +50% (5,000 bps) guardrail for Full TEE.
        g.maxSellerBonusBps = 5_000;
        g.maxBuyerBonusBps = 5_000;
        verificationRegistry.setModule(TEE_SLOT, address(tee), g);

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
        b.canRevokeBonuses = true;
        verificationRegistry.setModule(BILLING_SLOT, address(billing), b);
        pointsPolicy.setPolicyActive(true);

        chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(pointsPolicy));
        for (uint256 i; i < teeAuditors.length; ++i) {
            _addAuditor(teeAuditors[i], registry.ROLE_TEE_ATTESTATION());
            _addAuditor(billingAuditors[i], registry.ROLE_BILLING());
            _addAuditor(kbfAuditors[i], registry.ROLE_KBF());
        }
    }

    /// @dev Both billing auditors report `verdict` with `faultFlags` for one of AGENT's services.
    function _billingAudit(bytes32 service, AntseedBillingAudits.BillingVerdict verdict, uint16 faultFlags) private {
        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0] = AntseedBillingAudits.ServiceBillingResult(AGENT, service, verdict, faultFlags);
        for (uint256 i; i < billingAuditors.length; ++i) {
            vm.prank(billingAuditors[i]);
            billing.submitBillingAudit(NOW_EPOCH, BILLED_MODEL, keccak256("evidence"), "", list);
        }
    }

    /// @dev Both KBF auditors report `verdict` for one of AGENT's services.
    function _kbfAudit(AntseedKbfAuditsV2.ModelVerdict verdict) private {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, bytes32(uint256(1)), verdict, _kbfChecks(verdict));
        for (uint256 i; i < kbfAuditors.length; ++i) {
            vm.prank(kbfAuditors[i]);
            kbf.submitModelAudit(NOW_EPOCH, KBF_MODEL, keccak256("evidence"), "ipfs://example", list);
        }
    }

    function _billingFault() private {
        _billingAudit(bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_INPUT_OVERBILL);
    }

    function _settle(address buyer) private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return chain.points(bytes32(0), buyer, seller, RAW);
    }

    function _attestFullStack() private {
        for (uint256 i; i < teeAuditors.length; ++i) {
            uint256 epoch = tee.currentEpoch();
            uint256 round = tee.currentRound(AGENT);
            vm.prank(teeAuditors[i]);
            tee.submitTeeAttestation(
                epoch,
                round,
                AGENT,
                sellerOwner,
                AntseedTeeAttestationAudits.TeeLevel.FULL_STACK,
                IMAGE,
                keccak256("bundle")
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
        tee.setParams(0, 1_000, 2, 2);
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.SAME);
        _attestFullStack();
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_500) / BPS, "seller: Full TEE +10% and model +5%");
        assertEq(b, (RAW * 11_500) / BPS, "buyer: Full TEE +10% (symmetric) and model +5%");
        (s, b) = _settle(_nextBuyer());
        assertEq(s, (RAW * 11_500) / BPS, "an honest seller earns its bonuses on every buyer's spend");
        assertEq(b, (RAW * 11_500) / BPS, "and every buyer earns the buyer bonuses");

        verificationRegistry.setMaxTotalBonusBps(1_200);
        (s,) = _settle(otherBuyer);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        // Default +25% Full TEE stacks with model +5% under the 2x (10,000 bps bonus) registry ceiling.
        tee.setParams(0, 2_500, 2, 2);
        verificationRegistry.setMaxTotalBonusBps(10_000);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 13_000) / BPS, "Full TEE +25% + model +5% under 2x registry cap");
        assertEq(b, (RAW * 13_000) / BPS, "buyers share Full TEE +25% + model +5% symmetrically");
    }

    function test_diffFaultWipesTeeBonus() public {
        _attestFullStack();
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.DIFF);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_600) / BPS, "one DIFF: 400 bps, no TEE bonus");
        assertEq(b, (RAW * 9_600) / BPS, "the buyer is cut with the seller");
    }

    function test_defaultUndeterminedCancelsAllBonusesAndClearsWithOneSame() public {
        _attestFullStack();
        // Even with zero KBF SAME verdicts, 2 UNDETERMINED reports mark KBF active and wipe Full TEE +25%.
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_500) / BPS, "one report is below quorum: Full TEE +25% still holds");

        _kbfReport(kbfAuditors[1], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        (s, b) = _settle(otherBuyer);
        assertEq(s, RAW, "live UNDETERMINED wipes Full TEE +25% bonus with 0% slash");
        assertEq(b, RAW);

        // Adding a SAME on service 1 still grants no bonus while service 2 is UNDETERMINED.
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(1)), AntseedKbfAuditsV2.ModelVerdict.SAME);
        (s, b) = _settle(otherBuyer);
        assertEq(s, RAW, "UNDETERMINED cancels both KBF SAME and Full TEE bonuses");
        assertEq(b, RAW);

        // One SAME report clears the unpenalized UNDETERMINED and restores Full TEE +25% and KBF SAME bonuses.
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.SAME);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_900) / BPS, "one SAME clears UNDETERMINED: Full TEE +25% + 2 KBF SAME +4%");
        assertEq(b, (RAW * 12_900) / BPS);
    }

    function test_kbfCanRevokeBonusesFalseKeepsTeeBonusAndIsEditableAcrossModules() public {
        // Production default: KBF slot has canRevokeBonuses = false (statistical module does not wipe TEE).
        AntseedVerificationRegistry.ModuleGuardrails memory kbfG;
        kbfG.enabled = true;
        kbfG.maxSellerBonusBps = 2_000;
        kbfG.maxBuyerBonusBps = 2_000;
        kbfG.canRevokeBonuses = false;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), kbfG);

        _attestFullStack();
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(1)), AntseedKbfAuditsV2.ModelVerdict.SAME);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_700) / BPS, "Full TEE +25% + KBF SAME +2%");

        // 1) KBF UNDETERMINED cancels KBF SAME bonus but leaves Full TEE +25% intact.
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        _kbfReport(kbfAuditors[1], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_500) / BPS, "KBF UNDETERMINED drops KBF +2% only; TEE +25% stays");
        assertEq(b, (RAW * 12_500) / BPS);

        // 2) KBF DIFF slashes 4% (96% cap) and cancels KBF SAME bonus, while Full TEE +25% stays intact: 96% * 125% = 120%.
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.DIFF);
        _kbfReport(kbfAuditors[1], NOW_EPOCH, bytes32(uint256(2)), AntseedKbfAuditsV2.ModelVerdict.DIFF);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_000) / BPS, "KBF DIFF with canRevokeBonuses=false: 96% cap * 125% TEE = 120%");
        assertEq(b, (RAW * 12_000) / BPS);

        // 3) Owner flips KBF canRevokeBonuses = true live via setModule -> immediately wipes TEE too.
        kbfG.canRevokeBonuses = true;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), kbfG);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_600) / BPS, "enabling canRevokeBonuses on KBF wipes TEE immediately");

        // 4) Owner can likewise toggle canRevokeBonuses off on Billing live via setModule.
        kbfG.canRevokeBonuses = false;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), kbfG);
        _billingAudit(bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_INPUT_OVERBILL);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_600 * 9_000) / (BPS * BPS), "Billing canRevokeBonuses=true wipes TEE");

        AntseedVerificationRegistry.ModuleGuardrails memory billG;
        billG.enabled = true;
        billG.canRevokeBonuses = false;
        verificationRegistry.setModule(BILLING_SLOT, address(billing), billG);
        (s, b) = _settle(otherBuyer);
        assertEq(
            s,
            (((RAW * 9_600 * 9_000) / (BPS * BPS)) * 12_500) / BPS,
            "disabling canRevokeBonuses on Billing restores TEE while caps still multiply"
        );
    }

    function test_undeterminedPenaltyWipesTeeBonusAndCutsSettlements() public {
        _attestFullStack();
        kbf.setRequiredReports(AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED, 2);
        kbf.setUndeterminedPenalty(400);
        _kbfReport(kbfAuditors[0], NOW_EPOCH, bytes32(uint256(1)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_500) / BPS, "one report is below quorum: Full TEE +25% bonus still holds");

        _kbfReport(kbfAuditors[1], NOW_EPOCH, bytes32(uint256(1)), AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_600) / BPS, "one penalized UNDETERMINED: 400 bps cut, no TEE bonus");
        assertEq(b, (RAW * 9_600) / BPS, "the buyer is cut with the seller");
    }

    function test_captivePenaltyWipesTeeBonus() public {
        _attestFullStack();
        _captiveHitAt(AUDITED);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 5_000) / BPS, "tier 1 (1/4): 50% cap, no TEE bonus");
        assertEq(b, (RAW * 5_000) / BPS, "the buyer shares the seller's cap");

        _captiveHitAt(AUDITED - 1);
        captive.reevaluate(AUDITED, AGENT);
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 2_500) / BPS, "tier 2 (2/4): 25% cap, no TEE bonus");
        assertEq(b, (RAW * 2_500) / BPS, "the buyer shares the tier 2 cap");
    }

    /// @dev Three captive hits in 4 epochs escalate to tier 3 (0% for 51 epochs), zeroing the seller,
    ///      and every buyer.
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
    }

    /// @dev A live swap to a new auditor registry across an epoch boundary, with a one-day grace:
    ///      reports about the epoch before the swap keep authenticating, deduplicating and rounding
    ///      on the first roster during the grace, while reports about the new epoch use the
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

        // Epoch N on the first roster: the first billing FAULT.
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

        // Grace report about N (billing): the first roster and its nonce, so it completes N's quorum.
        assertEq(billing.reportRoundAt(n, AGENT, serviceA), registry.revocationNonceAt(n));
        _billingFaultFrom(billingAuditors[1], n, serviceA);
        assertEq(
            uint8(billing.serviceStatus(AGENT, serviceA).verdict), uint8(AntseedBillingAudits.BillingVerdict.FAULT)
        );
        assertGt(rewards.recipientCredits(address(billing), n, billingAuditors[1]), 0, "the first roster's key is credited");
        // KBF accepts only the current epoch; a key of the first roster is no auditor of the new epoch.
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
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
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
    }

    function _billingFaultList(bytes32 service)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult[] memory list)
    {
        list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0] = AntseedBillingAudits.ServiceBillingResult(
            AGENT, service, AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_INPUT_OVERBILL
        );
    }

    function _billingFaultFrom(address auditor, uint256 epoch, bytes32 service) private {
        vm.prank(auditor);
        billing.submitBillingAudit(epoch, BILLED_MODEL, keccak256("evidence"), "", _billingFaultList(service));
    }

    /// @dev A KBF row's checks as the verifier sends them: a DIFF names the questions (bit 0).
    function _kbfChecks(AntseedKbfAuditsV2.ModelVerdict verdict) private pure returns (uint16) {
        return verdict == AntseedKbfAuditsV2.ModelVerdict.DIFF ? uint16(1) : 0;
    }

    function _kbfList(bytes32 service) private pure returns (AntseedKbfAuditsV2.ServiceResult[] memory list) {
        list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(
            AGENT, service, AntseedKbfAuditsV2.ModelVerdict.DIFF, _kbfChecks(AntseedKbfAuditsV2.ModelVerdict.DIFF)
        );
    }

    function _kbfReport(address auditor, uint256 epoch, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict)
        private
    {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, service, verdict, _kbfChecks(verdict));
        vm.prank(auditor);
        kbf.submitModelAudit(epoch, KBF_MODEL, keccak256("evidence"), "ipfs://example", list);
    }

    function test_brokenModuleNeverBlocksTheOthers() public {
        _attestFullStack();
        mockModule.mark(verificationRegistry, AGENT);
        mockModule.setMode(MockVerificationModule.Mode.BURN_GAS);
        (uint256 s, uint256 b) = _settle(otherBuyer);
        assertEq(s, (RAW * 12_500) / BPS);
        assertEq(b, (RAW * 12_500) / BPS);
    }

    /// @dev Billing slot: a confirmed billing fault wipes every bonus (model, TEE) and cuts the
    ///      seller and every buyer.
    function test_billingFaultWipesBonuses() public {
        _attestFullStack();
        kbf.setEffectParams(500, 5_000, 400, 10_000);
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.SAME);
        address buyerA = _nextBuyer();
        (uint256 s, uint256 b) = _settle(buyerA);
        assertEq(s, (RAW * 13_000) / BPS, "model +5% + Full TEE +25%");
        assertEq(b, (RAW * 13_000) / BPS, "model +5% + Full TEE +25%");

        _billingFault();
        (s, b) = _settle(buyerA);
        assertEq(s, (RAW * 9_000) / BPS, "every bonus wiped, seller cut");
        assertEq(b, (RAW * 9_000) / BPS, "the buyer is cut with the seller");
        (s, b) = _settle(otherBuyer);
        assertEq(s, (RAW * 9_000) / BPS);
        assertEq(b, (RAW * 9_000) / BPS);
    }

    /// @dev Billing check penalties: an observe-only check leaves bonuses untouched; every confirmed
    ///      fault wipes bonuses and cuts by its check's penalty, summed over the faulted services.
    function test_billingCheckPenaltiesControlBonusesAndCuts() public {
        _attestFullStack();
        address buyerA = _nextBuyer();

        // Observe-only check on CLEAN: zero impact on settlements.
        _billingAudit(
            bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.CLEAN, BillingCodes.FAULT_CLAIM_OVERCHARGE
        );
        (uint256 s, uint256 b) = _settle(buyerA);
        assertEq(s, (RAW * 12_500) / BPS, "observe-only keeps Full TEE +25%");
        assertEq(b, (RAW * 12_500) / BPS, "observe-only keeps Full TEE +25% for buyers");

        // Input overbill (10%): wipes the TEE bonus and cuts seller and buyer by 10%.
        _billingAudit(bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_INPUT_OVERBILL);
        (s, b) = _settle(buyerA);
        assertEq(s, (RAW * 9_000) / BPS, "90% cap, TEE bonus wiped");
        assertEq(b, (RAW * 9_000) / BPS);

        // Impossible cache (50%) on a second service: the penalties add up.
        _billingAudit(
            bytes32(uint256(2)), AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_IMPOSSIBLE_CACHE
        );
        (s, b) = _settle(buyerA);
        assertEq(s, (RAW * 4_000) / BPS, "10% + 50% = 60% cut");
        assertEq(b, (RAW * 4_000) / BPS);

        // Excessive price (50%) on a third service: 110%, capped at a full cut.
        _billingAudit(
            bytes32(uint256(3)), AntseedBillingAudits.BillingVerdict.FAULT, BillingCodes.FAULT_EXCESSIVE_PRICE
        );
        (s, b) = _settle(buyerA);
        assertEq(s, 0, "capped at a full cut for the seller");
        assertEq(b, 0, "and the buyer");
    }

    /// @dev End-to-end against real `AntseedUsageAccounting`:
    ///      1. A $20,000 100%-captive full-stack TEE seller (+25% symmetric seller & buyer bonus) is
    ///         still caught (1:1 points parity keeps captiveShareBps == 100%).
    ///      2. Even when KBF sets `buyerPenaltyShareBps == 0` (50% seller cap, 100% module buyer cap),
    ///         `AntseedVerificationRegistry` clamps `buyerBps <= sellerBps`, so omitting an honest
    ///         buyer can never inflate a 50%-captive seller into a false captive-base hit.
    function test_realUsageAccountingTeeAndAsymmetricKbfPreservesSoundness() public {
        AntseedUsageAccounting realAccounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        realAccounting.setPointsPolicy(address(chain));

        AntseedCaptiveBaseAudits realCaptive = new AntseedCaptiveBaseAudits(
            address(registry), address(verificationRegistry), address(realAccounting), address(pools), address(this)
        );
        verificationRegistry.setModule(CAPTIVE_SLOT, address(realCaptive), _openGuardrails());

        // 1. Full TEE seller (+25% symmetric seller & buyer bonus) in AUDITED with $20k single captive buyer.
        _enterEpoch(AUDITED, 1_000);
        pools.setFlatStake(AGENT, 25_000e18);
        _attestFullStack();
        address bTee = _nextBuyer();
        realAccounting.accruePoints(bytes32(uint256(1)), bTee, seller, 20_000e6);
        assertEq(realAccounting.agentEpochUsage(AUDITED, AGENT).points, 25_000e6, "seller got +25% Full TEE bonus");
        assertEq(
            realAccounting.buyerAgentEpochUsage(AUDITED, bTee, AGENT).points,
            25_000e6,
            "buyer got +25% Full TEE bonus symmetrically (preserves captive-base parity)"
        );

        _enterEpoch(NOW_EPOCH, 1_000);
        vm.prank(anyone);
        (AntseedCaptiveBaseAudits.CaptiveRecord memory teeHit, bool recorded) =
            realCaptive.audit(AUDITED, AGENT, _one(bTee), _noOthers(1));
        assertTrue(recorded);
        assertEq(teeHit.tier, 1);
        assertEq(teeHit.captiveShareBps, 10_000, "25k / 25k = 100% passes the 90% floor even at +25% Full TEE bonus");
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
        kbfList[0] = AntseedKbfAuditsV2.ServiceResult(
            agent2,
            bytes32(uint256(1)),
            AntseedKbfAuditsV2.ModelVerdict.DIFF,
            _kbfChecks(AntseedKbfAuditsV2.ModelVerdict.DIFF)
        );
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

    bytes32 private constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");
    bytes32 private constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");

    struct C1Fixture {
        MockUSDC usdc;
        AntseedRegistry coreRegistry;
        AntseedStaking staking;
        AntseedDeposits deposits;
        AntseedChannels channels;
        AntseedUsageAccounting realAccounting;
        address protocolReserve;
        address buyerOperator;
    }

    function _deployC1Fixture() private returns (C1Fixture memory f) {
        f.protocolReserve = address(0xFEE);
        f.buyerOperator = address(0xAA01);
        f.usdc = new MockUSDC();
        f.coreRegistry = new AntseedRegistry();
        f.staking = new AntseedStaking(address(f.usdc), address(f.coreRegistry));
        f.deposits = new AntseedDeposits(address(f.usdc));
        f.channels = new AntseedChannels(address(f.coreRegistry));
        f.realAccounting = new AntseedUsageAccounting(address(pools), address(f.channels), address(gate));
        f.realAccounting.setPointsPolicy(address(chain));

        f.coreRegistry.setChannels(address(f.channels));
        f.coreRegistry.setDeposits(address(f.deposits));
        f.coreRegistry.setStaking(address(f.staking));
        f.coreRegistry.setIdentityRegistry(address(identity));
        f.coreRegistry.setProtocolReserve(f.protocolReserve);
        f.coreRegistry.setEmissions(address(f.realAccounting));
        f.deposits.setRegistry(address(f.coreRegistry));
        f.channels.setFirstSignCap(1_000_000_000);

        // Stake seller on AntseedStaking so AntseedChannels.reserve/settle follow the full production path.
        vm.prank(seller);
        uint256 sellerTokenId = identity.register();
        f.usdc.mint(seller, 10_000_000);
        vm.startPrank(seller);
        f.usdc.approve(address(f.staking), 10_000_000);
        f.staking.stake(sellerTokenId, 10_000_000);
        vm.stopPrank();
    }

    function _setupC1BuyerChannel(
        C1Fixture memory f,
        uint256 buyerPk,
        bytes32 salt,
        uint128 maxAmount
    ) private returns (address buyerAddr, bytes32 channelId) {
        buyerAddr = vm.addr(buyerPk);
        f.deposits.setCreditLimitOverride(buyerAddr, type(uint256).max);
        uint256 nonce = f.deposits.getOperatorNonce(buyerAddr);
        bytes32 opStruct = keccak256(abi.encode(f.deposits.SET_OPERATOR_TYPEHASH(), f.buyerOperator, nonce));
        bytes32 opDigest = keccak256(abi.encodePacked("\x19\x01", f.deposits.domainSeparator(), opStruct));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, opDigest);
        f.deposits.setOperator(buyerAddr, f.buyerOperator, nonce, abi.encodePacked(r, s, v));

        f.usdc.mint(f.buyerOperator, maxAmount);
        vm.startPrank(f.buyerOperator);
        f.usdc.approve(address(f.deposits), maxAmount);
        f.deposits.deposit(buyerAddr, maxAmount);
        vm.stopPrank();

        channelId = f.channels.computeChannelId(buyerAddr, seller, salt);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 resStruct = keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, maxAmount, deadline));
        bytes32 resDigest = keccak256(abi.encodePacked("\x19\x01", f.channels.domainSeparator(), resStruct));
        (v, r, s) = vm.sign(buyerPk, resDigest);
        vm.prank(seller);
        f.channels.reserve(buyerAddr, salt, maxAmount, deadline, abi.encodePacked(r, s, v));
    }

    function _signC1Spend(
        AntseedChannels channels,
        uint256 buyerPk,
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes memory metadata
    ) private view returns (bytes memory) {
        bytes32 structHash =
            keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, channelId, uint256(cumulativeAmount), keccak256(metadata)));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", channels.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _coolC1Path(C1Fixture memory f, address buyerAddr) private {
        vm.cool(address(f.channels));
        vm.cool(address(f.deposits));
        vm.cool(address(f.staking));
        vm.cool(address(f.coreRegistry));
        vm.cool(address(f.usdc));
        vm.cool(address(f.realAccounting));
        vm.cool(address(pools));
        vm.cool(address(gate));
        vm.cool(address(chain));
        vm.cool(address(pointsPolicy));
        vm.cool(address(verificationRegistry));
        vm.cool(address(kbf));
        vm.cool(address(captive));
        vm.cool(address(tee));
        vm.cool(address(billing));
        vm.cool(address(mockModule));
        vm.cool(address(registry));
        vm.cool(address(identity));
        vm.cool(buyerAddr);
        vm.cool(seller);
        vm.cool(f.protocolReserve);
    }

    /// @dev C-1 regression: sweeps gas limits across the former eth_estimateGas poison band on the
    ///      real AntseedChannels.settle() -> AntseedUsageAccounting -> AntseedPointsPolicyRegistry ->
    ///      AntseedVerificationPointsPolicyV2 -> AntseedVerificationRegistry -> modules ->
    ///      AntseedDeposits.chargeAndCreditPayouts path. Tests both cold (EIP-2929 `vm.cool`) and
    ///      warm settlements at default and MAX_MODULE_CALL_GAS. Every call must either revert or
    ///      record full verified points AND credit the USDC payout — NEVER succeed with 0 points.
    function test_c1_noGasStarvationPoisonBandInSettlement() public {
        C1Fixture memory f = _deployC1Fixture();
        pools.setFlatStake(AGENT, 25_000e18);
        _attestFullStack();
        _kbfAudit(AntseedKbfAuditsV2.ModelVerdict.SAME);

        uint128 settleDelta = 100_000_000; // 100 USDC
        uint256 expectedDeltaPts = 127_000_000; // +27% (Full TEE +25% + KBF SAME +2%)
        uint256 expectedSellerDeltaUsdc = settleDelta - (uint256(settleDelta) * f.channels.PLATFORM_FEE_BPS()) / 10_000;
        bytes memory meta = abi.encode(uint256(1), uint256(1_000), uint256(500), uint256(0));

        uint256 coldBuyerPk = 0xC01D;
        uint256 warmBuyerPk = 0xAA02;
        (address coldBuyer, bytes32 coldChannelId) =
            _setupC1BuyerChannel(f, coldBuyerPk, keccak256("c1-cold"), 500_000_000);
        (address warmBuyer, bytes32 warmChannelId) =
            _setupC1BuyerChannel(f, warmBuyerPk, keccak256("c1-warm"), 500_000_000);

        // Pre-settle once on the warm channel so storage slots are already populated.
        bytes memory warmInitSig = _signC1Spend(f.channels, warmBuyerPk, warmChannelId, settleDelta, meta);
        vm.prank(seller);
        f.channels.settle(warmChannelId, settleDelta, meta, warmInitSig);
        uint256 warmBasePts = f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, warmBuyer, AGENT).points;
        assertEq(warmBasePts, expectedDeltaPts);

        bytes memory coldCall = abi.encodeCall(
            f.channels.settle,
            (coldChannelId, settleDelta, meta, _signC1Spend(f.channels, coldBuyerPk, coldChannelId, settleDelta, meta))
        );
        bytes memory warmCall = abi.encodeCall(
            f.channels.settle,
            (
                warmChannelId,
                settleDelta * 2,
                meta,
                _signC1Spend(f.channels, warmBuyerPk, warmChannelId, settleDelta * 2, meta)
            )
        );

        uint32[2] memory limits = [verificationRegistry.moduleCallGasLimit(), verificationRegistry.MAX_MODULE_CALL_GAS()];
        for (uint256 m; m < limits.length; ++m) {
            verificationRegistry.setModuleCallGasLimit(limits[m]);
            for (uint256 warm; warm < 2; ++warm) {
                address b = warm == 0 ? coldBuyer : warmBuyer;
                bytes memory payload = warm == 0 ? coldCall : warmCall;
                uint256 expectedPts = warm == 0 ? expectedDeltaPts : warmBasePts + expectedDeltaPts;
                uint256 sellerUsdcBefore = f.usdc.balanceOf(seller);

                bool sawRevert;
                uint256 firstOkGas;
                uint256 maxGas = warm == 0 ? 900_000 : 750_000;
                for (uint256 gasLimit = 100_000; gasLimit <= maxGas; gasLimit += 5_000) {
                    uint256 snap = vm.snapshotState();
                    if (warm == 0) _coolC1Path(f, b);
                    vm.prank(seller);
                    (bool ok,) = address(f.channels).call{ gas: gasLimit }(payload);
                    if (!ok) {
                        sawRevert = true;
                    } else {
                        assertEq(
                            f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, b, AGENT).points,
                            expectedPts,
                            "C-1 poison band: AntseedChannels.settle succeeded with zeroed points"
                        );
                        assertEq(
                            f.usdc.balanceOf(seller),
                            sellerUsdcBefore + expectedSellerDeltaUsdc,
                            "seller USDC payout must match settled delta"
                        );
                        if (firstOkGas == 0) firstOkGas = gasLimit;
                    }
                    vm.revertToState(snap);
                }
                assertTrue(sawRevert, "low gas must revert");
                assertGt(firstOkGas, 0, "sufficient gas must succeed with verified points");

                // Fine 1_000-gas sweep around the exact revert/success boundary.
                uint256 fineStart = firstOkGas > 20_000 ? firstOkGas - 20_000 : 100_000;
                uint256 fineEnd = firstOkGas + 20_000;
                for (uint256 gasLimit = fineStart; gasLimit <= fineEnd; gasLimit += 1_000) {
                    uint256 snap = vm.snapshotState();
                    if (warm == 0) _coolC1Path(f, b);
                    vm.prank(seller);
                    (bool ok,) = address(f.channels).call{ gas: gasLimit }(payload);
                    if (ok) {
                        assertEq(
                            f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, b, AGENT).points,
                            expectedPts,
                            "C-1 poison band on fine boundary sweep"
                        );
                    }
                    vm.revertToState(snap);
                }
            }
        }
    }
}
