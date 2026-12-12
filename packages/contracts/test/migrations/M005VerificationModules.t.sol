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
        c.kbfShareBps = 5_000;
        c.billingShareBps = 5_000;
        c.rewardsStartEpoch = script.UNSET();
        c.excessivePriceSeverity = AntseedBillingAudits.Severity.OBSERVE;
        c.registryGraceSeconds = script.UNSET();
        c.registryClaimDelayEpochs = script.UNSET();
        c.rewardsGraceSeconds = script.UNSET();
        c.rewardsClaimDelayEpochs = script.UNSET();
    }

    function _assertSlot(
        AntseedVerificationRegistry vr,
        uint8 slot,
        address module,
        bool canSetFault,
        uint16 minSellerCap,
        uint16 minBuyerCap,
        uint16 maxSellerBonus,
        uint16 maxBuyerBonus
    ) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = vr.moduleSlot(slot);
        assertEq(s.module, module, "slot module");
        assertEq(vr.moduleSlotPlusOne(module), slot + 1, "moduleSlotPlusOne");
        assertTrue(s.enabled, "slot enabled");
        assertEq(s.canSetFault, canSetFault, "canSetFault");
        assertEq(s.minSellerCapBps, minSellerCap, "minSellerCapBps");
        assertEq(s.minBuyerCapBps, minBuyerCap, "minBuyerCapBps");
        assertEq(s.maxSellerBonusBps, maxSellerBonus, "maxSellerBonusBps");
        assertEq(s.maxBuyerBonusBps, maxBuyerBonus, "maxBuyerBonusBps");
        assertFalse(s.canDisqualifyStanding, "canDisqualifyStanding");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        uint256 n = settings.deploymentNonce;
        assertEq(address(d.auditorRegistry), vm.computeCreateAddress(owner, n));
        assertEq(address(d.verificationRegistry), vm.computeCreateAddress(owner, n + 1));
        assertEq(address(d.rewards), vm.computeCreateAddress(owner, n + 2));
        assertEq(address(d.boundaries), vm.computeCreateAddress(owner, n + 3));
        assertEq(address(d.policy), vm.computeCreateAddress(owner, n + 4));
        assertEq(address(d.kbf), vm.computeCreateAddress(owner, n + 5));
        assertEq(address(d.billing), vm.computeCreateAddress(owner, n + 6));
        assertEq(address(d.captive), vm.computeCreateAddress(owner, n + 7));
        assertEq(address(d.tee), vm.computeCreateAddress(owner, n + 8));
        assertEq(vm.getNonce(owner), n + 9 + 4 + 2 + 2 + 1, "9 deploys, 4 slots, 2 audits, 2 shares, 1 severity");

        // Clock and wiring.
        assertEq(address(d.auditorRegistry.emissionsGate()), address(gate));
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
        _assertSlot(vr, 0, address(d.kbf), true, 0, 0, 2_000, 2_000);
        _assertSlot(vr, 1, address(d.captive), true, 0, 0, 0, 0);
        _assertSlot(vr, 2, address(d.tee), false, 10_000, 10_000, 1_000, 0);
        _assertSlot(vr, 3, address(d.billing), true, 0, 0, 0, 0);
        (address claimModule,,) = vr.claimConfigAt(0, 3);
        assertEq(claimModule, address(0), "a slot set now cuts claims only from the next epoch");
        (claimModule,,) = vr.claimConfigAt(0, 4);
        assertEq(claimModule, address(d.kbf));

        // Rewards: KBF and billing are pro-rata audits at 50% each, rewards off.
        for (uint256 i; i < 2; ++i) {
            address audit = i == 0 ? address(d.kbf) : address(d.billing);
            assertTrue(d.rewards.isAudit(audit));
            AntseedVerificationRewards.AuditConfig memory c = d.rewards.auditConfig(audit);
            assertTrue(c.mode == IAntseedVerificationRewards.AuditMode.PRO_RATA);
            assertEq(c.rewardsStartEpoch, d.rewards.REWARDS_OFF(), "rewards stay off");
            assertEq(d.rewards.auditShareBps(audit), 5_000);
            assertEq(d.rewards.auditShareBpsAt(audit, 3), 0, "shares apply from the next epoch");
            assertEq(d.rewards.auditShareBpsAt(audit, 4), 5_000);
        }
        assertFalse(d.rewards.isAudit(address(d.captive)));
        assertFalse(d.rewards.isAudit(address(d.tee)));
        assertEq(d.rewards.totalShareBps(), 10_000);

        assertEq(
            uint8(d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE)),
            uint8(AntseedBillingAudits.Severity.OBSERVE)
        );
        assertEq(d.auditorRegistry.auditorCount(), 0, "no auditors by default");
        assertEq(vr.graceSeconds(), 0);
        assertEq(d.rewards.claimDelayEpochs(), 0);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "M005 never touches the points policy registry");

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        M005DeployVerificationModules.Deployment memory again = script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(address(again.tee), address(d.tee));
        assertEq(address(again.auditorRegistry), address(d.auditorRegistry));
    }

    function test_excessivePriceSeverityCriticalAndBack() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.excessivePriceSeverity = AntseedBillingAudits.Severity.CRITICAL;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(
            uint8(d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE)),
            uint8(AntseedBillingAudits.Severity.CRITICAL)
        );
        settings.excessivePriceSeverity = AntseedBillingAudits.Severity.OBSERVE;
        script.runWith(settings);
        assertEq(
            uint8(d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE)),
            uint8(AntseedBillingAudits.Severity.OBSERVE)
        );
    }

    function test_parseSeverity() public {
        assertEq(uint8(script.parseSeverity("OBSERVE")), uint8(AntseedBillingAudits.Severity.OBSERVE));
        assertEq(uint8(script.parseSeverity("CRITICAL")), uint8(AntseedBillingAudits.Severity.CRITICAL));
        vm.expectRevert("M005: BILLING_EXCESSIVE_PRICE_SEVERITY must be OBSERVE or CRITICAL");
        script.parseSeverity("observe");
        vm.expectRevert("M005: BILLING_EXCESSIVE_PRICE_SEVERITY must be OBSERVE or CRITICAL");
        script.parseSeverity("SEVERE");
    }

    function test_rejectsOtherSeverities() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.excessivePriceSeverity = AntseedBillingAudits.Severity.MINOR;
        vm.expectRevert("M005: excessive price severity must be OBSERVE or CRITICAL");
        script.runWith(settings);
    }

    /// @dev Sets only variables no other test reads, so it cannot race other suites' environments.
    function test_readsOptionsFromEnvironment() public {
        vm.setEnv("KBF_SLOT_MAX_SELLER_BONUS_BPS", "1500");
        vm.setEnv("TEE_SLOT_CAN_SET_FAULT", "true");
        vm.setEnv("CAPTIVE_SLOT_ENABLED", "false");
        vm.setEnv("BILLING_SLOT_MIN_SELLER_CAP_BPS", "2500");
        vm.setEnv("KBF_V2_SHARE_BPS", "6000");
        vm.setEnv("BILLING_SHARE_BPS", "4000");
        vm.setEnv("V2_REWARDS_START_EPOCH", "9");
        vm.setEnv("VERIFICATION_REGISTRY_GRACE_SECONDS", "3600");
        vm.setEnv("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", "1");
        vm.setEnv("V2_AUDITORS", string.concat(vm.toString(auditor), ",", vm.toString(otherAuditor)));
        vm.setEnv("V2_AUDITOR_ROLE_MASK", "1");
        vm.setEnv("BILLING_EXCESSIVE_PRICE_SEVERITY", "CRITICAL");
        M005DeployVerificationModules.Config memory c = script.withEnvOptions(config());
        assertEq(c.kbfSlot.maxSellerBonusBps, 1_500);
        assertEq(c.kbfSlot.maxBuyerBonusBps, 2_000, "unset fields keep their default");
        assertTrue(c.teeSlot.canSetFault);
        assertFalse(c.captiveSlot.enabled);
        assertEq(c.billingSlot.minSellerCapBps, 2_500);
        assertEq(c.kbfShareBps, 6_000);
        assertEq(c.billingShareBps, 4_000);
        assertEq(c.rewardsStartEpoch, 9);
        assertEq(c.registryGraceSeconds, 3_600);
        assertEq(c.registryClaimDelayEpochs, script.UNSET());
        assertEq(c.rewardsGraceSeconds, script.UNSET());
        assertEq(c.rewardsClaimDelayEpochs, 1);
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], otherAuditor);
        assertEq(c.auditorRoleMask, 1);
        assertEq(c.blockhashStore, address(0));
        assertEq(uint8(c.excessivePriceSeverity), uint8(AntseedBillingAudits.Severity.CRITICAL));

        vm.setEnv("BILLING_EXCESSIVE_PRICE_SEVERITY", "SEVERE");
        M005DeployVerificationModules.Config memory base = config();
        vm.expectRevert("M005: BILLING_EXCESSIVE_PRICE_SEVERITY must be OBSERVE or CRITICAL");
        script.withEnvOptions(base);
        vm.setEnv("BILLING_EXCESSIVE_PRICE_SEVERITY", "OBSERVE");
    }

    function test_optionalTimingRewardsAndAuditors() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = 5;
        settings.registryGraceSeconds = 3_600;
        settings.registryClaimDelayEpochs = 1;
        settings.rewardsGraceSeconds = 7_200;
        settings.rewardsClaimDelayEpochs = 2;
        settings.kbfShareBps = 7_000;
        settings.billingShareBps = 3_000;
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRegistry roster = d.auditorRegistry;
        uint32 mask = roster.ROLE_KBF() | roster.ROLE_BILLING() | roster.ROLE_TEE_ATTESTATION();
        assertEq(roster.roles(auditor), mask);
        assertEq(roster.roles(otherAuditor), mask);
        assertEq(roster.auditorCount(), 2);
        assertEq(d.rewards.auditConfig(address(d.kbf)).rewardsStartEpoch, 5);
        assertEq(d.rewards.auditConfig(address(d.billing)).rewardsStartEpoch, 5);
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 7_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 3_000);
        assertEq(d.verificationRegistry.graceSeconds(), 3_600);
        assertEq(d.verificationRegistry.claimDelayEpochs(), 1);
        assertEq(d.rewards.graceSeconds(), 7_200);
        assertEq(d.rewards.claimDelayEpochs(), 2);

        // A re-run moves shares both ways without passing 100%, and changes the role mask.
        settings.kbfShareBps = 2_000;
        settings.billingShareBps = 8_000;
        settings.auditorRoleMask = roster.ROLE_BILLING();
        script.runWith(settings);
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 2_000);
        assertEq(d.rewards.auditShareBps(address(d.billing)), 8_000);
        assertEq(roster.roles(auditor), roster.ROLE_BILLING());
        settings.kbfShareBps = 9_000;
        settings.billingShareBps = 1_000;
        script.runWith(settings);
        assertEq(d.rewards.auditShareBps(address(d.kbf)), 9_000);
    }

    function test_resumesAfterAPartialDeployment() public {
        M005DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRegistry roster = new AntseedAuditorRegistry(address(gate), owner);
        AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), owner);
        vm.stopPrank();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(address(d.auditorRegistry), address(roster));
        assertEq(address(d.verificationRegistry), address(vr));
        assertEq(address(d.kbf.verificationRegistry()), address(vr));
        assertEq(vr.moduleSlotPlusOne(address(d.billing)), 4);
    }

    function test_restoresChangedSlotOnARerun() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.defaultGuardrails(2); // a copy, not an alias
        g.maxSellerBonusBps = 5_000;
        vm.prank(owner);
        d.verificationRegistry.setModule(2, address(d.tee), g);
        vm.prank(owner);
        d.verificationRegistry.setModuleEnabled(3, false);
        script.runWith(settings);
        _assertSlot(d.verificationRegistry, 2, address(d.tee), false, 10_000, 10_000, 1_000, 0);
        _assertSlot(d.verificationRegistry, 3, address(d.billing), true, 0, 0, 0, 0);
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
        settings.billingShareBps = 5_001;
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
}
