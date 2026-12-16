// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../../emissions/AntseedEmissionsGate.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedAuditorRoster } from "../../verification/AntseedAuditorRoster.sol";
import { AntseedBillingAudits, BillingCodes } from "../../verification/modules/AntseedBillingAudits.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { DeployLocalFull } from "../../script/DeployLocalFull.s.sol";
import { M005DeployVerificationModules } from "../../script/migrations/M005VerificationModules/Deploy.s.sol";

contract M005UsageAccounting {
    address public sellerPools;
    address public pointsPolicy;
    address public emissionsGate;

    constructor(address sellerPools_, address pointsPolicy_, address emissionsGate_) {
        sellerPools = sellerPools_;
        pointsPolicy = pointsPolicy_;
        emissionsGate = emissionsGate_;
    }
}

/// @notice Stands in for a registered V1 verification points policy: the registry only needs code.
contract M005PolicyStandIn { }

/// @notice A V1 verification points policy as `wireVerificationV2` finds it unnamed: it answers `results()`.
contract M005V1PolicyStandIn {
    address public results = address(0x7E5);
}

/// @notice Stands in for a block hash store: the boundaries only need code.
contract M005BlockhashStoreStandIn { }

contract M005VerificationModulesTest is Test {
    uint256 private constant ANVIL_ACCOUNT_0_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    M005DeployVerificationModules private script;
    AntseedRegistry private registry;
    MockERC8004Registry private identity;
    MockVerificationSellerPools private pools;
    MockVerificationEmissionsGate private gate;
    AntseedPointsPolicyRegistry private pointsPolicyRegistry;
    M005UsageAccounting private accounting;
    address private owner = address(0xA11CE);
    address private auditor = address(0xB0B);
    address private otherAuditor = address(0xB0B2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(1_000_000, 7 days);
        gate.setCurrentEpoch(3);
        _deployProtocol(address(gate), owner);
        script = new M005DeployVerificationModules();
        vm.deal(owner, 10 ether);
    }

    function _deployProtocol(address gate_, address policyRegistryOwner) private {
        registry = new AntseedRegistry();
        identity = new MockERC8004Registry();
        pools = new MockVerificationSellerPools();
        registry.setIdentityRegistry(address(identity));
        pointsPolicyRegistry = new AntseedPointsPolicyRegistry(policyRegistryOwner);
        accounting = new M005UsageAccounting(address(pools), address(pointsPolicyRegistry), gate_);
        registry.setEmissions(address(accounting));
        registry.setStaking(address(0x5111));
    }

    function config() private view returns (M005DeployVerificationModules.Config memory c) {
        c.chainId = block.chainid;
        c.registry = address(registry);
        c.identityRegistry = address(identity);
        c.sellerPools = address(pools);
        c.usageAccounting = address(accounting);
        c.pointsPolicyRegistry = address(pointsPolicyRegistry);
        c.owner = owner;
        c.deploymentNonce = vm.getNonce(owner);
        c.kbfSlot = script.defaultGuardrails(0);
        c.captiveSlot = script.defaultGuardrails(1);
        c.teeSlot = script.defaultGuardrails(2);
        c.billingSlot = script.defaultGuardrails(3);
        c.kbfShareBps = 10_000;
        c.billingShareBps = 0;
        c.rewardsStartEpoch = script.UNSET();
        c.registryGraceSeconds = script.UNSET();
        c.rewardsGraceSeconds = script.UNSET();
        c.rewardsClaimDelayEpochs = script.UNSET();
    }

    function _assertSlot(
        AntseedVerificationRegistry vr,
        uint8 slot,
        address module,
        bool canRevokeBonuses,
        uint16 minSellerCap,
        uint16 minBuyerCap,
        uint16 maxSellerBonus,
        uint16 maxBuyerBonus
    ) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = vr.moduleSlot(slot);
        assertEq(s.module, module, "slot module");
        assertEq(vr.moduleSlotPlusOne(module), slot + 1, "moduleSlotPlusOne");
        assertTrue(s.enabled, "slot enabled");
        assertEq(s.canRevokeBonuses, canRevokeBonuses, "canRevokeBonuses");
        assertEq(s.minSellerCapBps, minSellerCap, "minSellerCapBps");
        assertEq(s.minBuyerCapBps, minBuyerCap, "minBuyerCapBps");
        assertEq(s.maxSellerBonusBps, maxSellerBonus, "maxSellerBonusBps");
        assertEq(s.maxBuyerBonusBps, maxBuyerBonus, "maxBuyerBonusBps");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        uint256 n = settings.deploymentNonce;
        assertEq(address(d.auditorRoster), vm.computeCreateAddress(owner, n));
        assertEq(address(d.auditorRegistry), vm.computeCreateAddress(owner, n + 1));
        assertEq(address(d.verificationRegistry), vm.computeCreateAddress(owner, n + 2));
        assertEq(address(d.rewards), vm.computeCreateAddress(owner, n + 3));
        assertEq(address(d.boundaries), vm.computeCreateAddress(owner, n + 4));
        assertEq(address(d.policy), vm.computeCreateAddress(owner, n + 5));
        assertEq(address(d.kbf), vm.computeCreateAddress(owner, n + 6));
        assertEq(address(d.billing), vm.computeCreateAddress(owner, n + 7));
        assertEq(address(d.captive), vm.computeCreateAddress(owner, n + 8));
        assertEq(address(d.tee), vm.computeCreateAddress(owner, n + 9));
        assertEq(vm.getNonce(owner), n + 10 + 4 + 2 + 1, "10 deploys, 4 slots, 2 audits, 1 non-zero share");

        // Clock and wiring.
        assertEq(address(d.auditorRoster.emissionsGate()), address(gate));
        assertEq(address(d.auditorRegistry.emissionsGate()), address(gate));
        assertEq(d.auditorRegistry.backendAt(0), address(d.auditorRoster), "the roster serves every epoch");
        assertEq(d.verificationRegistry.emissionsGate(), address(gate));
        assertEq(address(d.rewards.emissionsGate()), address(gate));
        assertEq(d.rewards.minterId(), keccak256("antseed.emissions.verification.v2"));
        assertTrue(d.rewards.minterId() != keccak256("antseed.emissions.verification.v1"));
        assertEq(d.rewards.firstEpoch(), 4, "the epoch after deployment");
        assertEq(address(d.boundaries.emissionsGate()), address(gate));
        assertEq(d.boundaries.blockhashStore(), address(0));
        assertEq(address(d.policy.verificationRegistry()), address(d.verificationRegistry));
        assertEq(address(d.policy.sellerPools()), address(pools));
        assertFalse(d.policy.policyActive(), "the policy starts off");

        assertEq(address(d.kbf.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.kbf.verificationRegistry()), address(d.verificationRegistry));
        assertEq(address(d.kbf.rewards()), address(d.rewards));
        assertEq(address(d.kbf.sellerPools()), address(pools));
        assertEq(address(d.kbf.identityRegistry()), address(identity));
        assertEq(address(d.billing.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.billing.verificationRegistry()), address(d.verificationRegistry));
        assertEq(address(d.billing.rewards()), address(d.rewards));
        assertEq(address(d.billing.sellerPools()), address(pools));
        assertEq(address(d.billing.identityRegistry()), address(identity));
        assertEq(address(d.captive.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.captive.verificationRegistry()), address(d.verificationRegistry));
        assertEq(address(d.captive.usageAccounting()), address(accounting));
        assertEq(address(d.captive.sellerPools()), address(pools));
        assertEq(address(d.tee.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.tee.verificationRegistry()), address(d.verificationRegistry));
        assertEq(address(d.tee.identityRegistry()), address(identity));

        assertEq(d.auditorRoster.owner(), owner);
        assertEq(d.auditorRegistry.owner(), owner);
        assertEq(d.verificationRegistry.owner(), owner);
        assertEq(d.rewards.owner(), owner);
        assertEq(d.policy.owner(), owner);
        assertEq(d.kbf.owner(), owner);
        assertEq(d.billing.owner(), owner);
        assertEq(d.captive.owner(), owner);
        assertEq(d.tee.owner(), owner);

        // Slots and guardrails.
        AntseedVerificationRegistry vr = d.verificationRegistry;
        _assertSlot(vr, 0, address(d.kbf), false, 0, 0, 2_000, 2_000);
        _assertSlot(vr, 1, address(d.captive), true, 0, 0, 0, 0);
        _assertSlot(vr, 2, address(d.tee), false, 10_000, 10_000, 2_500, 2_500);
        _assertSlot(vr, 3, address(d.billing), true, 0, 0, 0, 0);

        // Rewards: KBF and billing are listed as pro-rata audits, with 100% KBF / 0% billing by default, rewards off.
        for (uint256 i; i < 2; ++i) {
            address audit = i == 0 ? address(d.kbf) : address(d.billing);
            uint256 expectedShare = i == 0 ? 10_000 : 0;
            assertTrue(d.rewards.isAudit(audit));
            AntseedVerificationRewards.AuditConfig memory c = d.rewards.auditConfig(audit);
            assertTrue(c.mode == IAntseedVerificationRewards.AuditMode.PRO_RATA);
            assertEq(c.rewardsStartEpoch, d.rewards.REWARDS_OFF(), "rewards stay off");
            assertEq(d.rewards.auditShareBps(audit), expectedShare);
            assertEq(d.rewards.auditShareBpsAt(audit, 3), 0, "shares apply from the next epoch");
            assertEq(d.rewards.auditShareBpsAt(audit, 4), expectedShare);
        }
        assertFalse(d.rewards.isAudit(address(d.captive)));
        assertFalse(d.rewards.isAudit(address(d.tee)));
        assertEq(d.rewards.totalShareBps(), 10_000);

        AntseedBillingAudits.CheckConfig memory excessive = d.billing.checkConfig(BillingCodes.CHECK_EXCESSIVE_PRICE);
        assertTrue(excessive.enabled);
        assertEq(excessive.penaltyBps, 5_000, "the constructor's 50%: M005 sends no check transaction");
        AntseedBillingAudits.CheckConfig memory tokenizer = d.billing.checkConfig(BillingCodes.CHECK_TOKENIZER);
        assertTrue(tokenizer.enabled);
        assertEq(tokenizer.penaltyBps, 5_000, "tokenizer mismatch cuts 50% in billing");
        assertEq(d.billing.configRound(), 0, "no check change, no new billing round");
        assertEq(d.kbf.enabledChecks(), 3, "the statistical questions and randomness checks, from the constructor");
        assertEq(d.kbf.configRound(), 0, "no check change, no new KBF round");
        assertEq(d.auditorRoster.auditorCount(), 0, "no auditors by default");
        assertEq(vr.graceSeconds(), 0);
        assertEq(d.rewards.claimDelayEpochs(), 1);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "M005 never touches the points policy registry");

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        M005DeployVerificationModules.Deployment memory again = script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(address(again.tee), address(d.tee));
        assertEq(address(again.auditorRegistry), address(d.auditorRegistry));
    }

    /// @dev `run()` with only the required variables set: every optional setting takes its default.
    ///      Then the optional variables, read back through `withEnvOptions`. One test, because the
    ///      environment is shared by every test that runs at the same time; the optional names are
    ///      read by no other suite.
    function test_runReadsTheEnvironmentWithItsDefaults() public {
        vm.setEnv("EXPECTED_CHAIN_ID", vm.toString(block.chainid));
        vm.setEnv("ANTSEED_REGISTRY", vm.toString(address(registry)));
        vm.setEnv("EXPECTED_IDENTITY_REGISTRY", vm.toString(address(identity)));
        vm.setEnv("SELLER_POOLS", vm.toString(address(pools)));
        vm.setEnv("USAGE_ACCOUNTING", vm.toString(address(accounting)));
        vm.setEnv("POINTS_POLICY_REGISTRY", vm.toString(address(pointsPolicyRegistry)));
        vm.setEnv("VERIFICATION_OWNER", vm.toString(owner));
        vm.setEnv("VERIFICATION_V2_DEPLOYMENT_NONCE", vm.toString(vm.getNonce(owner)));
        M005DeployVerificationModules.Deployment memory d = script.run();

        AntseedVerificationRegistry vr = d.verificationRegistry;
        _assertSlot(vr, 0, address(d.kbf), false, 0, 0, 2_000, 2_000);
        _assertSlot(vr, 1, address(d.captive), true, 0, 0, 0, 0);
        _assertSlot(vr, 2, address(d.tee), false, 10_000, 10_000, 2_500, 2_500);
        _assertSlot(vr, 3, address(d.billing), true, 0, 0, 0, 0);
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 10_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 0);
        assertEq(d.rewards.auditConfig(address(d.kbf)).rewardsStartEpoch, d.rewards.REWARDS_OFF(), "rewards off");
        assertEq(d.rewards.auditConfig(address(d.billing)).rewardsStartEpoch, d.rewards.REWARDS_OFF());
        assertEq(d.boundaries.blockhashStore(), address(0));
        assertEq(d.auditorRoster.auditorCount(), 0);
        assertEq(vr.graceSeconds(), 0);
        assertEq(d.rewards.graceSeconds(), 0);
        assertEq(d.rewards.claimDelayEpochs(), 1);

        vm.setEnv("KBF_SLOT_MAX_SELLER_BONUS_BPS", "1500");
        vm.setEnv("KBF_SLOT_CAN_REVOKE_BONUSES", "true");
        vm.setEnv("TEE_SLOT_CAN_REVOKE_BONUSES", "true");
        vm.setEnv("CAPTIVE_SLOT_ENABLED", "false");
        vm.setEnv("BILLING_SLOT_MIN_SELLER_CAP_BPS", "2500");
        vm.setEnv("KBF_V2_SHARE_BPS", "6000");
        vm.setEnv("BILLING_SHARE_BPS", "4000");
        vm.setEnv("V2_REWARDS_START_EPOCH", "9");
        vm.setEnv("VERIFICATION_REGISTRY_GRACE_SECONDS", "3600");
        vm.setEnv("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", "1");
        vm.setEnv("V2_AUDITORS", string.concat(vm.toString(auditor), ",", vm.toString(otherAuditor)));
        vm.setEnv("V2_AUDITOR_ROLE_MASK", "1");
        vm.setEnv("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", "true");
        M005DeployVerificationModules.Config memory c = script.withEnvOptions(config());
        assertEq(c.kbfSlot.maxSellerBonusBps, 1_500);
        assertEq(c.kbfSlot.maxBuyerBonusBps, 2_000, "unset fields keep their default");
        assertTrue(c.kbfSlot.canRevokeBonuses);
        assertTrue(c.teeSlot.canRevokeBonuses);
        assertFalse(c.captiveSlot.enabled);
        assertEq(c.billingSlot.minSellerCapBps, 2_500);
        assertEq(c.kbfShareBps, 6_000);
        assertEq(c.billingShareBps, 4_000);
        assertEq(c.rewardsStartEpoch, 9);
        assertEq(c.registryGraceSeconds, 3_600);
        assertEq(c.rewardsGraceSeconds, script.UNSET());
        assertEq(c.rewardsClaimDelayEpochs, 1);
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], otherAuditor);
        assertEq(c.auditorRoleMask, 1);
        assertEq(c.blockhashStore, address(0));
        assertTrue(c.allowNoBlockhashStore);
    }

    function test_optionalTimingRewardsAndAuditors() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = 5;
        settings.registryGraceSeconds = 3_600;
        settings.rewardsGraceSeconds = 7_200;
        settings.rewardsClaimDelayEpochs = 2;
        settings.kbfShareBps = 7_000;
        settings.billingShareBps = 3_000;
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRoster roster = d.auditorRoster;
        uint32 mask = roster.ROLE_KBF() | roster.ROLE_BILLING() | roster.ROLE_TEE_ATTESTATION();
        assertEq(roster.roles(auditor), mask);
        assertEq(roster.roles(otherAuditor), mask);
        assertEq(roster.auditorCount(), 2);
        assertEq(d.rewards.auditConfig(address(d.kbf)).rewardsStartEpoch, 5);
        assertEq(d.rewards.auditConfig(address(d.billing)).rewardsStartEpoch, 5);
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 7_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 3_000);
        assertEq(d.verificationRegistry.graceSeconds(), 3_600);
        assertEq(d.rewards.graceSeconds(), 7_200);
        assertEq(d.rewards.claimDelayEpochs(), 2);

        // A re-run with other values sends nothing: shares, start epochs, timing and roles already set
        // are kept. A new auditor is still approved.
        settings.kbfShareBps = 2_000;
        settings.billingShareBps = 8_000;
        settings.auditorRoleMask = roster.ROLE_BILLING();
        settings.rewardsStartEpoch = 8;
        settings.registryGraceSeconds = 60;
        settings.rewardsClaimDelayEpochs = 4;
        address third = address(0xB0B3);
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = third;
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce + 1, "only the new auditor");
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 7_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 3_000);
        assertEq(d.rewards.auditConfig(address(d.kbf)).rewardsStartEpoch, 5);
        assertEq(d.verificationRegistry.graceSeconds(), 3_600);
        assertEq(d.rewards.claimDelayEpochs(), 2);
        assertEq(roster.roles(auditor), mask);
        assertEq(roster.roles(third), roster.ROLE_BILLING());
    }

    function test_resumesAfterAPartialDeployment() public {
        M005DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRoster roster = new AntseedAuditorRoster(address(gate), owner);
        AntseedAuditorRegistry auditors = new AntseedAuditorRegistry(address(gate), address(roster), owner);
        AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), owner);
        vm.stopPrank();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(address(d.auditorRoster), address(roster));
        assertEq(address(d.auditorRegistry), address(auditors));
        assertEq(address(d.verificationRegistry), address(vr));
        assertEq(address(d.kbf.verificationRegistry()), address(vr));
        assertEq(vr.moduleSlotPlusOne(address(d.billing)), 4);
    }

    /// @dev What the owner changes after the deployment survives a re-run with the deployment's own
    ///      settings: guardrails, a disabled slot, bit 4's penalty raised to 100% (no new `configRound`),
    ///      shares, a stopped audit, timing and roles. The re-run sends nothing.
    function test_rerunKeepsWhatTheOwnerChanged() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.registryGraceSeconds = 3_600;
        settings.rewardsGraceSeconds = 3_600;
        settings.auditors = new address[](1);
        settings.auditors[0] = auditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.defaultGuardrails(2); // a copy, not an alias
        g.maxSellerBonusBps = 4_000;
        g.maxBuyerBonusBps = 4_000;
        vm.startPrank(owner);
        d.verificationRegistry.setModule(2, address(d.tee), g);
        d.verificationRegistry.setModuleEnabled(3, false);
        d.billing.setCheck(BillingCodes.CHECK_EXCESSIVE_PRICE, AntseedBillingAudits.CheckConfig(true, 10_000));
        d.rewards.setAuditShareBps(address(d.kbf), 2_000);
        d.rewards.setAuditShareBps(address(d.billing), 8_000);
        d.rewards.setAudit(address(d.kbf), false, IAntseedVerificationRewards.AuditMode.PRO_RATA);
        d.verificationRegistry.setGraceSeconds(7_200);
        d.auditorRoster.setAuditorRoles(auditor, d.auditorRoster.ROLE_TEE_ATTESTATION());
        vm.stopPrank();
        uint64 round = d.billing.configRound();
        uint64 nonce = vm.getNonce(owner);

        vm.recordLogs();
        script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent");
        assertEq(vm.getNonce(owner), nonce);
        _assertSlot(d.verificationRegistry, 2, address(d.tee), false, 10_000, 10_000, 4_000, 4_000);
        assertFalse(d.verificationRegistry.moduleSlot(3).enabled, "the disabled slot stays disabled");
        assertEq(d.billing.checkConfig(BillingCodes.CHECK_EXCESSIVE_PRICE).penaltyBps, 10_000, "the owner's 100% stays");
        assertEq(d.billing.configRound(), round, "no new billing round");
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 2_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 8_000);
        assertFalse(d.rewards.isAudit(address(d.kbf)), "a stopped audit stays stopped");
        assertEq(d.verificationRegistry.graceSeconds(), 7_200);
        assertEq(d.auditorRoster.roles(auditor), d.auditorRoster.ROLE_TEE_ATTESTATION());
    }

    /// @dev Once an auditor has been revoked (bumping `revocationNonce`), re-running M005 with the
    ///      same `V2_AUDITORS` skips bootstrap grants so the revoked auditor stays at role mask 0.
    function test_rerunNeverReapprovesRevokedAuditor() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRoster roster = d.auditorRoster;
        uint32 mask = roster.ROLE_KBF() | roster.ROLE_BILLING() | roster.ROLE_TEE_ATTESTATION();
        assertEq(roster.roles(auditor), mask);
        assertEq(roster.roles(otherAuditor), mask);
        assertEq(roster.revocationNonce(), 0);

        // Revoke `auditor`'s full role mask to 0.
        vm.prank(owner);
        roster.setAuditorRoles(auditor, 0);
        assertEq(roster.roles(auditor), 0);
        assertEq(roster.revocationNonce(), 1);

        // Re-running with the same V2_AUDITORS sends nothing and leaves the revoked auditor at 0.
        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "no bootstrap grants after a revocation");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(roster.roles(auditor), 0, "revoked auditor stays revoked");
        assertEq(roster.roles(otherAuditor), mask, "active auditor keeps its roles");
    }

    /// @dev A broadcast that stopped after some creates, and one that finished: re-run with the nonce the
    ///      owner has then, instead of the original N, M005 refuses rather than deploying a second set.
    function test_refusesTheNonceAfterAnEarlierDeployment() public {
        M005DeployVerificationModules.Config memory settings = config();
        uint256 n = settings.deploymentNonce;
        vm.startPrank(owner);
        AntseedAuditorRoster roster = new AntseedAuditorRoster(address(gate), owner);
        new AntseedAuditorRegistry(address(gate), address(roster), owner);
        new AntseedVerificationRegistry(address(gate), owner);
        vm.stopPrank();
        settings.deploymentNonce = vm.getNonce(owner);
        vm.expectRevert(
            bytes(
                string.concat(
                    "M005: an M005 deployment already starts at nonce ",
                    vm.toString(n),
                    "; resume it with VERIFICATION_V2_DEPLOYMENT_NONCE=",
                    vm.toString(n)
                )
            )
        );
        script.runWith(settings);

        settings.deploymentNonce = n;
        script.runWith(settings);
        settings.deploymentNonce = vm.getNonce(owner);
        vm.expectRevert(
            bytes(
                string.concat(
                    "M005: an M005 deployment already starts at nonce ",
                    vm.toString(n),
                    "; resume it with VERIFICATION_V2_DEPLOYMENT_NONCE=",
                    vm.toString(n)
                )
            )
        );
        script.runWith(settings);
    }

    /// @dev The boundaries contract is immutable and has no owner: on Base mainnet it needs a block hash
    ///      store unless that is waived explicitly.
    function test_baseMainnetNeedsABlockhashStore() public {
        vm.chainId(8453);
        M005DeployVerificationModules.Config memory settings = config();
        vm.expectRevert(
            "M005: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );
        script.runWith(settings);
        settings.blockhashStore = address(new M005BlockhashStoreStandIn());
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(d.boundaries.blockhashStore(), settings.blockhashStore);
    }

    function test_baseMainnetWithoutABlockhashStoreWhenWaived() public {
        vm.chainId(8453);
        M005DeployVerificationModules.Config memory settings = config();
        settings.allowNoBlockhashStore = true;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(d.boundaries.blockhashStore(), address(0));
    }

    /// @dev The deployer owns neither the emissions gate nor the points policy registry: M005 needs
    ///      neither, and changes neither.
    function test_deployerOwnsNeitherTheGateNorThePointsRegistry() public {
        address other = address(0xD00D);
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.prank(other);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 15_000, 15_000);
        _deployProtocol(address(realGate), other);
        M005DeployVerificationModules.Deployment memory d = script.runWith(config());
        assertEq(address(d.rewards.emissionsGate()), address(realGate));
        assertEq(realGate.owner(), other);
        assertEq(pointsPolicyRegistry.owner(), other);
        (address controller, uint32 share,) = realGate.minters(keccak256("antseed.emissions.verification.v2"));
        assertEq(controller, address(0), "the V2 minter is the gate owner's step");
        assertEq(share, 0);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "the policy cutover is the registry owner's step");
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M005DeployVerificationModules.Config memory settings = config();
        vm.setNonce(owner, uint64(settings.deploymentNonce + 1));
        vm.expectRevert("M005: deployment nonce changed");
        script.runWith(settings);
    }

    function test_rejectsBadConfig() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.chainId++;
        vm.expectRevert("M005: wrong chain");
        script.runWith(settings);

        settings = config();
        settings.billingShareBps = 1;
        vm.expectRevert("M005: audit shares above 100%");
        script.runWith(settings);

        settings = config();
        settings.identityRegistry = address(new MockERC8004Registry());
        vm.expectRevert("M005: wrong identity registry");
        script.runWith(settings);

        settings = config();
        settings.pointsPolicyRegistry = address(new AntseedPointsPolicyRegistry(owner));
        vm.expectRevert("M005: wrong points policy registry");
        script.runWith(settings);

        settings = config();
        settings.blockhashStore = address(0xB10C);
        vm.expectRevert("M005: missing blockhash store");
        script.runWith(settings);

        // The ranges the contracts accept, checked before anything is sent.
        settings = config();
        settings.kbfSlot.maxSellerBonusBps = 10_001;
        vm.expectRevert("M005: slot bonus above 10000");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 0;
        vm.expectRevert("M005: rewards claim delay outside 1..8 epochs");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 9;
        vm.expectRevert("M005: rewards claim delay outside 1..8 epochs");
        script.runWith(settings);

        settings = config();
        settings.registryGraceSeconds = 7 days + 1;
        vm.expectRevert("M005: registry grace above one epoch");
        script.runWith(settings);
    }

    /// @dev The registry takes last epoch's billing reports for its grace; a rewards grace shorter than
    ///      that would let them record verdicts with no credit. Read from the contracts when unset.
    function test_registryGraceAboveRewardsGraceReverts() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.registryGraceSeconds = 600;
        settings.rewardsGraceSeconds = 0;
        vm.expectRevert("M005: rewards grace below registry grace");
        script.runWith(settings);

        settings.rewardsGraceSeconds = script.UNSET(); // the contract's 0
        vm.expectRevert("M005: rewards grace below registry grace");
        script.runWith(settings);

        settings.rewardsGraceSeconds = 599;
        vm.expectRevert("M005: rewards grace below registry grace");
        script.runWith(settings);

        settings.rewardsGraceSeconds = 600;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(d.verificationRegistry.graceSeconds(), 600);
        assertEq(d.rewards.graceSeconds(), 600);

        // A wider registry grace on a re-run is checked against the rewards grace on chain: but a grace
        // already set is kept, so a re-run asking for more sends nothing and passes.
        settings.registryGraceSeconds = 900;
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce);
    }

    function test_rejectsPendingOwnershipTransfer() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        vm.prank(owner);
        d.billing.transferOwnership(address(0xCAFE));
        vm.expectRevert("M005: pending ownership transfer");
        script.runWith(settings);
    }

    /// @dev M005 on the real emissions gate, then `DeployLocalFull.wireVerificationV2With`: the V1
    ///      minter's share moves to the V2 rewards under the new minter id from the next epoch, and the
    ///      points policy cuts over in one broadcast.
    function test_localWireVerificationV2() public {
        address deployer = vm.addr(ANVIL_ACCOUNT_0_KEY);
        bytes32 v1Id = keccak256("antseed.emissions.verification.v1");
        bytes32 v2Id = keccak256("antseed.emissions.verification.v2");
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.startPrank(deployer);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 15_000, 15_000);
        realGate.setMinter(v1Id, address(0x9999), 10_000, true);
        realGate.setMinter(keccak256("antseed.emissions.seller-pools.v1"), address(0x5001), 40_000, true);
        realGate.setMinter(keccak256("antseed.emissions.usage.v1"), address(0x5002), 20_000, true);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days); // minter shares apply from the epoch after they are set
        assertEq(realGate.totalMinterShareBps(), 100_000, "the gate is full, as on a local chain");
        _deployProtocol(address(realGate), deployer);
        address policyV1 = address(new M005PolicyStandIn());
        vm.prank(deployer);
        pointsPolicyRegistry.registerPolicy(policyV1);

        owner = deployer;
        M005DeployVerificationModules.Deployment memory d = script.runWith(config());
        assertFalse(d.rewards.minterIdMatches(), "not wired before the owner steps");

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            rewards: address(d.rewards),
            policyV2: address(d.policy),
            policyV1: policyV1,
            minterShare: 0
        });
        local.wireVerificationV2With(w);

        uint256 epoch = realGate.currentEpoch();
        (address v1Controller, uint32 v1Share,) = realGate.minters(v1Id);
        (address v2Controller, uint32 v2Share, bool v2Editable) = realGate.minters(v2Id);
        assertEq(v1Controller, address(0x9999), "the V1 controller stays for earlier claims");
        assertEq(v1Share, 0);
        assertEq(v2Controller, address(d.rewards));
        assertEq(v2Share, 10_000, "V2 takes the V1 share");
        assertTrue(v2Editable);
        assertTrue(d.rewards.minterIdMatches());
        assertGt(realGate.minterEpochBudget(v1Id, epoch), 0, "the running epoch keeps the V1 share");
        assertEq(realGate.minterEpochBudget(v1Id, epoch + 1), 0);
        assertEq(realGate.minterEpochBudget(v2Id, epoch), 0, "the V2 share starts the next epoch");
        assertGt(realGate.minterEpochBudget(v2Id, epoch + 1), 0);
        assertEq(d.rewards.firstEpoch(), epoch + 1);
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(policyV1));
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.policy)));
        assertEq(pointsPolicyRegistry.policyCount(), 1, "never both policies");
        assertTrue(d.policy.policyActive());

        vm.recordLogs();
        local.wireVerificationV2With(w);
        assertEq(vm.getRecordedLogs().length, 0, "a second run changes nothing");
    }

    /// @dev `wireVerificationV2` after a run that stopped part way (the V1 minter removed, PolicyV2
    ///      registered beside V1) and with the V1 address not given: it finds the V1 policy by `results()`,
    ///      removes it, and finishes; it never leaves both policies registered.
    function test_resumedWireVerificationV2FindsTheV1Policy() public {
        address deployer = vm.addr(ANVIL_ACCOUNT_0_KEY);
        bytes32 v1Id = keccak256("antseed.emissions.verification.v1");
        bytes32 v2Id = keccak256("antseed.emissions.verification.v2");
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.startPrank(deployer);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 15_000, 15_000);
        realGate.setMinter(v1Id, address(0x9999), 10_000, true);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        _deployProtocol(address(realGate), deployer);
        address policyV1 = address(new M005V1PolicyStandIn());
        address washTrading = address(new M005PolicyStandIn());
        vm.startPrank(deployer);
        pointsPolicyRegistry.registerPolicy(washTrading);
        pointsPolicyRegistry.registerPolicy(policyV1);
        vm.stopPrank();

        owner = deployer;
        M005DeployVerificationModules.Deployment memory d = script.runWith(config());
        // The earlier run stopped after two of its steps.
        vm.startPrank(deployer);
        realGate.removeMinter(v1Id);
        pointsPolicyRegistry.registerPolicy(address(d.policy));
        vm.stopPrank();

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            rewards: address(d.rewards),
            policyV2: address(d.policy),
            policyV1: address(0),
            minterShare: 10_000
        });
        local.wireVerificationV2With(w);

        (address v2Controller, uint32 v2Share,) = realGate.minters(v2Id);
        assertEq(v2Controller, address(d.rewards));
        assertEq(v2Share, 10_000);
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(policyV1), "the unnamed V1 policy is removed");
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(washTrading), "other policies stay");
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.policy)));
        assertTrue(d.policy.policyActive());

        vm.recordLogs();
        local.wireVerificationV2With(w);
        assertEq(vm.getRecordedLogs().length, 0, "a second run changes nothing");
    }

    /// @dev `wireVerificationV2` resumed with default `minterShare == 0` right after `removeMinter(v1)`
    ///      recovers V1's exact share (10_000) from its in-progress epoch budget, even when total gate
    ///      shares sum to less than 100_000.
    function test_resumedWireVerificationV2RecoversRemovedV1ShareWithDefaultConfig() public {
        address deployer = vm.addr(ANVIL_ACCOUNT_0_KEY);
        bytes32 v1Id = keccak256("antseed.emissions.verification.v1");
        bytes32 v2Id = keccak256("antseed.emissions.verification.v2");
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.startPrank(deployer);
        // Total shares = 15_000 + 15_000 + 10_000 = 40_000 (< 100_000), ensuring recovery reads V1's
        // exact share rather than `SHARE_DENOMINATOR - totalMinterShareBps`.
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 15_000, 15_000);
        realGate.setMinter(v1Id, address(0x9999), 10_000, true);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        _deployProtocol(address(realGate), deployer);
        address policyV1 = address(new M005V1PolicyStandIn());
        vm.prank(deployer);
        pointsPolicyRegistry.registerPolicy(policyV1);

        owner = deployer;
        M005DeployVerificationModules.Deployment memory d = script.runWith(config());
        // Simulate interruption right after removing the V1 minter and before setting V2.
        vm.prank(deployer);
        realGate.removeMinter(v1Id);

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            rewards: address(d.rewards),
            policyV2: address(d.policy),
            policyV1: address(0),
            minterShare: 0
        });
        local.wireVerificationV2With(w);

        (address v2Controller, uint32 v2Share,) = realGate.minters(v2Id);
        assertEq(v2Controller, address(d.rewards));
        assertEq(v2Share, 10_000, "recovers exact removed V1 share without inflating to remaining denom");
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(policyV1));
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.policy)));
        assertTrue(d.policy.policyActive());
    }
}
