// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../../emissions/AntseedEmissionsGate.sol";
import { AntseedUsageAccounting } from "../../emissions/AntseedUsageAccounting.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedEpochBoundaries } from "../../verification/AntseedEpochBoundaries.sol";
import { AntseedBillingAudits } from "../../verification/modules/AntseedBillingAudits.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../verification/modules/AntseedTeeAttestationAudits.sol";
import { MockBlockhashStore } from "../mocks/MockBlockHeaders.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { DeployLocalFull } from "../../script/DeployLocalFull.s.sol";
import {
    M007DeployVerificationModules
} from "../../script/migrations/M007VerificationModules/DeployVerificationModules.s.sol";
import { OwnAudit } from "../verification/modules/OwnAudit.sol";

contract M007UsageAccounting {
    address public sellerPools;
    address public pointsPolicy;
    address public emissionsGate;

    constructor(address sellerPools_, address pointsPolicy_, address emissionsGate_) {
        sellerPools = sellerPools_;
        pointsPolicy = pointsPolicy_;
        emissionsGate = emissionsGate_;
    }
}

/// @notice Stands in for a registered modifier: passes points through unchanged.
contract M007PolicyStandIn {
    function points(bytes32, address, address, uint256 sellerPoints, uint256 buyerPoints)
        external
        pure
        returns (uint256, uint256)
    {
        return (sellerPoints, buyerPoints);
    }
}

/// @notice A V1 verification points policy as `wireVerificationV2` identifies it when unnamed:
///         bound to the stack's V1 verification controller (`results()`) and `usageAccounting()`.
contract M007V1PolicyStandIn {
    address public results;
    address public usageAccounting;

    constructor(address results_, address usageAccounting_) {
        results = results_;
        usageAccounting = usageAccounting_;
    }

    function points(bytes32, address, address, uint256 sellerPoints, uint256 buyerPoints)
        external
        pure
        returns (uint256, uint256)
    {
        return (sellerPoints, buyerPoints);
    }
}

/// @notice Minimal seller pools implementing the stake-backed policy's committed-stake views.
contract M007StakeBackedPools {
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    mapping(address seller => uint256 agentId) public agentIdForSeller;
    mapping(uint256 agentId => uint256 weight) private _weight;
    mapping(uint256 agentId => uint256 activeStake) private _activeStake;

    function setPool(address seller, uint256 agentId, uint256 activeStake_, uint256 weight_) external {
        agentIdForSeller[seller] = agentId;
        _activeStake[agentId] = activeStake_;
        _weight[agentId] = weight_;
    }

    function poolWeightAtEpoch(uint256 agentId, uint256) external view returns (uint256) {
        return _weight[agentId];
    }

    function poolActiveStakeAtEpoch(uint256 agentId, uint256) external view returns (uint256) {
        return _activeStake[agentId];
    }
}

/// @notice An unrelated registered modifier that also happens to expose a 32-byte `results()` view.
contract M007UnrelatedResultsModifier {
    address public results = address(0xDEAD);
}

contract M007VerificationModulesTest is Test {
    uint256 private constant ANVIL_ACCOUNT_0_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    M007DeployVerificationModules private script;
    AntseedRegistry private registry;
    MockERC8004Registry private identity;
    MockVerificationSellerPools private pools;
    MockVerificationEmissionsGate private gate;
    AntseedPointsPolicyRegistry private pointsPolicyRegistry;
    M007UsageAccounting private accounting;
    MockBlockhashStore private store;
    address private owner = address(0xA11CE);
    address private auditor = address(0xB0B);
    address private otherAuditor = address(0xB0B2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(1_000_000, 7 days);
        gate.setCurrentEpoch(3);
        _deployProtocol(address(gate), owner);
        script = new M007DeployVerificationModules();
        store = new MockBlockhashStore();
        vm.deal(owner, 10 ether);
    }

    function _deployProtocol(address gate_, address policyRegistryOwner) private {
        registry = new AntseedRegistry();
        identity = new MockERC8004Registry();
        pools = new MockVerificationSellerPools();
        registry.setIdentityRegistry(address(identity));
        pointsPolicyRegistry = new AntseedPointsPolicyRegistry(policyRegistryOwner);
        accounting = new M007UsageAccounting(address(pools), address(pointsPolicyRegistry), gate_);
        registry.setEmissions(address(accounting));
        registry.setStaking(address(0x5111));
    }

    function config() private view returns (M007DeployVerificationModules.Config memory c) {
        c.chainId = block.chainid;
        c.registry = address(registry);
        c.identityRegistry = address(identity);
        c.sellerPools = address(pools);
        c.usageAccounting = address(accounting);
        c.pointsPolicyRegistry = address(pointsPolicyRegistry);
        c.owner = owner;
        c.deploymentNonce = vm.getNonce(owner);
        c.kbfSlot = script.defaultGuardrails();
        c.rewardsStartEpoch = script.UNSET();
        c.rewardsClaimDelayEpochs = script.UNSET();
        c.blockhashStore = address(store);
    }

    /// @dev The roles an auditor gets by default: KBF, TEE and billing.
    function _allRoles(AntseedAuditorRegistry auditorRegistry) private view returns (uint32) {
        return auditorRegistry.ROLE_KBF() | auditorRegistry.ROLE_TEE_ATTESTATION() | auditorRegistry.ROLE_BILLING();
    }

    function _assertSlots(M007DeployVerificationModules.Deployment memory d, uint16 kbfMaxBonus) private view {
        _assertKbfSlot(d, kbfMaxBonus);
        assertEq(d.verificationRegistry.enabledSlotsMask(), 7, "KBF, TEE and billing");
        AntseedVerificationRegistry.ModuleSlot memory s = d.verificationRegistry.moduleSlot(1);
        assertEq(s.module, address(d.tee), "TEE slot");
        assertTrue(s.enabled);
        assertFalse(s.canRevokeBonuses, "TEE never revokes a bonus");
        assertEq(s.minSellerCapBps, 10_000, "TEE never cuts the seller");
        assertEq(s.minBuyerCapBps, 10_000, "TEE never cuts the buyer");
        assertEq(s.maxSellerBonusBps, 2_500);
        assertEq(s.maxBuyerBonusBps, 2_500);
        s = d.verificationRegistry.moduleSlot(2);
        assertEq(s.module, address(d.billing), "billing slot");
        assertTrue(s.enabled);
        assertTrue(s.canRevokeBonuses, "a billing fault cancels every bonus");
        assertEq(s.minSellerCapBps, 0);
        assertEq(s.minBuyerCapBps, 0);
        assertEq(s.maxSellerBonusBps, 0, "billing gives no bonus");
        assertEq(s.maxBuyerBonusBps, 0);
    }

    function _assertKbfSlot(M007DeployVerificationModules.Deployment memory d, uint16 maxBonus) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = d.verificationRegistry.moduleSlot(0);
        assertEq(s.module, address(d.kbf), "slot module");
        assertEq(d.verificationRegistry.moduleSlotPlusOne(address(d.kbf)), 1, "moduleSlotPlusOne");
        assertTrue(s.enabled, "slot enabled");
        assertFalse(s.canRevokeBonuses, "canRevokeBonuses");
        assertEq(s.minSellerCapBps, 0, "minSellerCapBps");
        assertEq(s.minBuyerCapBps, 0, "minBuyerCapBps");
        assertEq(s.maxSellerBonusBps, maxBonus, "maxSellerBonusBps");
        assertEq(s.maxBuyerBonusBps, maxBonus, "maxBuyerBonusBps");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M007DeployVerificationModules.Config memory settings = config();
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        uint256 n = settings.deploymentNonce;
        assertEq(address(d.auditorRegistry), vm.computeCreateAddress(owner, n));
        assertEq(address(d.verificationRegistry), vm.computeCreateAddress(owner, n + 1));
        assertEq(address(d.rewards), vm.computeCreateAddress(owner, n + 2));
        assertEq(address(d.kbf), vm.computeCreateAddress(owner, n + 3));
        assertEq(address(d.tee), vm.computeCreateAddress(owner, n + 4));
        assertEq(address(d.boundaries), vm.computeCreateAddress(owner, n + 5));
        assertEq(address(d.billing), vm.computeCreateAddress(owner, n + 6));
        assertEq(vm.getNonce(owner), n + 7 + 6, "7 deploys; 3 slots, 2 audits and the rewards start");

        // Clock and wiring.
        assertEq(address(d.auditorRegistry.emissionsGate()), address(gate));
        assertEq(d.verificationRegistry.emissionsGate(), address(gate));
        assertEq(address(d.verificationRegistry.sellerPools()), address(pools));
        assertFalse(d.verificationRegistry.policyActive(), "points start in shadow mode");
        assertEq(address(d.rewards.emissionsGate()), address(gate));
        assertEq(d.rewards.minterId(), keccak256("antseed.emissions.verification.v2"));
        assertTrue(d.rewards.minterId() != keccak256("antseed.emissions.verification.v1"));
        assertEq(d.rewards.firstEpoch(), 4, "the epoch after deployment");
        assertEq(address(d.kbf.auditorRegistry()), address(d.auditorRegistry));
        assertEq(d.kbf.emissionsGate(), address(gate));
        assertEq(address(d.kbf.rewards()), address(d.rewards));
        assertEq(address(d.kbf.sellerPools()), address(pools));
        assertEq(address(d.kbf.identityRegistry()), address(identity));
        assertEq(d.auditorRegistry.owner(), owner);
        assertEq(d.verificationRegistry.owner(), owner);
        assertEq(d.rewards.owner(), owner);
        assertEq(d.kbf.owner(), owner);
        assertEq(address(d.tee.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.tee.identityRegistry()), address(identity));
        assertEq(d.tee.emissionsGate(), address(gate));
        assertEq(d.tee.owner(), owner);
        assertEq(address(d.boundaries.emissionsGate()), address(gate));
        assertEq(d.boundaries.blockhashStore(), address(store));
        assertEq(address(d.billing.auditorRegistry()), address(d.auditorRegistry));
        assertEq(address(d.billing.rewards()), address(d.rewards));
        assertEq(address(d.billing.sellerPools()), address(pools));
        assertEq(address(d.billing.identityRegistry()), address(identity));
        assertEq(d.billing.owner(), owner);

        _assertSlots(d, 5_000);

        // Rewards: KBF and billing credit the shared pool, and the rewards start in the first epoch.
        assertTrue(d.rewards.isAudit(address(d.kbf)));
        assertTrue(d.rewards.isAudit(address(d.billing)));
        assertFalse(d.rewards.isAudit(address(d.tee)), "TEE audits earn nothing");
        assertEq(d.rewards.rewardsStartEpoch(), d.rewards.firstEpoch(), "rewards start in the first epoch");

        assertEq(d.auditorRegistry.auditorCount(), 0, "no auditors by default");
        assertEq(d.rewards.claimDelayEpochs(), 0);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "M007 never touches the points policy registry");

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        M007DeployVerificationModules.Deployment memory again = script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(address(again.auditorRegistry), address(d.auditorRegistry));
        assertEq(address(again.kbf), address(d.kbf));
        assertEq(address(again.billing), address(d.billing));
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
        M007DeployVerificationModules.Deployment memory d = script.run();

        _assertSlots(d, 5_000);
        assertTrue(d.rewards.isAudit(address(d.kbf)));
        assertEq(d.boundaries.blockhashStore(), address(0));
        assertEq(d.rewards.rewardsStartEpoch(), 4, "rewards started");
        assertEq(d.auditorRegistry.auditorCount(), 0);
        assertEq(d.rewards.claimDelayEpochs(), 0);

        vm.setEnv("KBF_SLOT_MAX_SELLER_BONUS_BPS", "1500");
        vm.setEnv("KBF_SLOT_CAN_REVOKE_BONUSES", "true");
        vm.setEnv("V2_REWARDS_START_EPOCH", "9");
        vm.setEnv("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", "1");
        vm.setEnv("V2_AUDITORS", string.concat(vm.toString(auditor), ",", vm.toString(otherAuditor)));
        vm.setEnv("V2_AUDITOR_ROLE_MASK", "1");
        vm.setEnv("EPOCH_BOUNDARIES_BLOCKHASH_STORE", vm.toString(address(store)));
        vm.setEnv("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", "true");
        M007DeployVerificationModules.Config memory c = script.withEnvOptions(config());
        assertEq(c.kbfSlot.maxSellerBonusBps, 1_500);
        assertEq(c.kbfSlot.maxBuyerBonusBps, 5_000, "unset fields keep their default");
        assertTrue(c.kbfSlot.canRevokeBonuses);
        assertEq(c.rewardsStartEpoch, 9);
        assertEq(c.rewardsClaimDelayEpochs, 1);
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], otherAuditor);
        assertEq(c.auditorRoleMask, 1);
        assertEq(c.blockhashStore, address(store));
        assertTrue(c.allowNoBlockhashStore);
    }

    function test_optionalTimingRewardsAndAuditors() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = 5;
        settings.rewardsClaimDelayEpochs = 2;
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRegistry auditorRegistry = d.auditorRegistry;
        uint32 mask = _allRoles(auditorRegistry);
        assertEq(auditorRegistry.roles(auditor), mask);
        assertEq(auditorRegistry.roles(otherAuditor), mask);
        assertEq(auditorRegistry.auditorCount(), 2);
        assertEq(d.rewards.rewardsStartEpoch(), 5);
        assertEq(d.rewards.claimDelayEpochs(), 2);

        // A re-run with other values sends nothing: the start epoch, timing and roles already set are
        // kept. A new auditor is still approved.
        settings.auditorRoleMask = auditorRegistry.ROLE_BILLING();
        settings.rewardsStartEpoch = 8;
        settings.rewardsClaimDelayEpochs = 4;
        address third = address(0xB0B3);
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = third;
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce + 1, "only the new auditor");
        assertEq(d.rewards.rewardsStartEpoch(), 5);
        assertEq(d.rewards.claimDelayEpochs(), 2);
        assertEq(auditorRegistry.roles(auditor), mask);
        assertEq(auditorRegistry.roles(third), auditorRegistry.ROLE_BILLING());
    }

    function test_resumesAfterAPartialDeployment() public {
        M007DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        vm.stopPrank();
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(address(d.auditorRegistry), address(auditorRegistry));
        assertEq(address(d.verificationRegistry), address(vr));
        assertEq(address(d.kbf.auditorRegistry()), address(auditorRegistry));
        assertEq(vr.moduleSlotPlusOne(address(d.kbf)), 1);
    }

    /// @dev Every way a broadcast can stop, after any create or wiring transaction, resumes to the same state.
    function test_resumesAfterEveryTransaction() public {
        M007DeployVerificationModules.Config memory settings = config();
        uint256 clean = vm.snapshotState();
        uint256 total = 13;
        for (uint256 done = 1; done < total; ++done) {
            vm.startPrank(owner);
            AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
            address[7] memory p = script.predict(settings);
            AntseedVerificationRegistry vr = AntseedVerificationRegistry(p[1]);
            AntseedVerificationRewards rewards = AntseedVerificationRewards(p[2]);
            if (done > 1) new AntseedVerificationRegistry(address(gate), address(accounting), owner);
            if (done > 2) {
                new AntseedVerificationRewards(address(gate), keccak256("antseed.emissions.verification.v2"), owner);
            }
            if (done > 3) {
                new AntseedKbfAuditsV2(address(auditorRegistry), p[2], address(pools), address(identity), owner);
            }
            if (done > 4) new AntseedTeeAttestationAudits(address(auditorRegistry), address(identity), owner);
            if (done > 5) new AntseedEpochBoundaries(address(gate), address(store));
            if (done > 6) {
                new AntseedBillingAudits(address(auditorRegistry), p[2], address(pools), address(identity), owner);
            }
            if (done > 7) vr.setModule(0, p[3], settings.kbfSlot);
            if (done > 8) vr.setModule(1, p[4], script.teeGuardrails());
            if (done > 9) vr.setModule(2, p[6], script.billingGuardrails());
            if (done > 10) rewards.setAudit(p[3], true);
            if (done > 11) rewards.setAudit(p[6], true);
            vm.stopPrank();
            vm.setNonce(owner, uint64(settings.deploymentNonce + done));

            M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
            assertEq(address(d.auditorRegistry), address(auditorRegistry));
            _assertSlots(d, 5_000);
            assertTrue(d.rewards.isAudit(address(d.kbf)));
            assertTrue(d.rewards.isAudit(address(d.billing)));
            assertEq(d.rewards.rewardsStartEpoch(), 4);
            assertEq(vm.getNonce(owner), settings.deploymentNonce + total, "only what was missing is sent");
            vm.revertToState(clean);
        }
    }

    /// @dev The rewards contract takes no start epoch in the past: a deployment resumed epochs later starts
    ///      the rewards in the current epoch, also when the epoch asked for at the first run has passed.
    function test_resumesInALaterEpoch() public {
        M007DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        AntseedVerificationRewards rewards = new AntseedVerificationRewards(address(gate), script.V2_MINTER_ID(), owner);
        new AntseedKbfAuditsV2(address(auditorRegistry), address(rewards), address(pools), address(identity), owner);
        vm.stopPrank();
        assertEq(rewards.firstEpoch(), 4);
        gate.setCurrentEpoch(7);
        uint256 interrupted = vm.snapshotState();
        uint256[3] memory asked = [script.UNSET(), 5, 9];
        uint64[3] memory started = [uint64(7), 7, 9];
        for (uint256 i; i < asked.length; ++i) {
            settings.rewardsStartEpoch = asked[i];
            M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
            assertEq(d.rewards.rewardsStartEpoch(), started[i]);
            vm.revertToState(interrupted);
        }
    }

    /// @dev What the owner changes after the deployment survives a re-run with the deployment's own
    ///      settings: guardrails, a stopped audit, a later start epoch, timing and roles. The
    ///      re-run sends nothing.
    function test_rerunKeepsWhatTheOwnerChanged() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.rewardsClaimDelayEpochs = 2;
        settings.auditors = new address[](1);
        settings.auditors[0] = auditor;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.defaultGuardrails();
        g.maxSellerBonusBps = 1_000;
        g.maxBuyerBonusBps = 1_000;
        vm.startPrank(owner);
        d.verificationRegistry.setModule(0, address(d.kbf), g);
        d.rewards.setRewardsStartEpoch(6);
        d.rewards.setAudit(address(d.kbf), false);
        d.rewards.setAudit(address(d.billing), false);
        d.rewards.setClaimDelayEpochs(3);
        d.verificationRegistry.setPolicyActive(true);
        d.auditorRegistry.setAuditorRoles(auditor, d.auditorRegistry.ROLE_KBF() | d.auditorRegistry.ROLE_BILLING());
        vm.stopPrank();
        uint64 nonce = vm.getNonce(owner);

        vm.recordLogs();
        script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent");
        assertEq(vm.getNonce(owner), nonce);
        _assertSlots(d, 1_000);
        assertFalse(d.rewards.isAudit(address(d.billing)), "a stopped billing audit stays stopped");
        assertFalse(d.rewards.isAudit(address(d.kbf)), "a stopped audit stays stopped");
        assertEq(d.rewards.rewardsStartEpoch(), 6, "the later start epoch is kept");
        assertEq(d.rewards.claimDelayEpochs(), 3, "timing kept");
        assertTrue(d.verificationRegistry.policyActive());
        assertEq(
            d.auditorRegistry.roles(auditor),
            d.auditorRegistry.ROLE_KBF() | d.auditorRegistry.ROLE_BILLING(),
            "roles kept"
        );

        vm.prank(owner);
        d.verificationRegistry.setModuleEnabled(0, false);
        vm.prank(owner);
        d.verificationRegistry.setModuleEnabled(2, false);
        script.runWith(settings);
        assertFalse(d.verificationRegistry.moduleSlot(0).enabled, "a disabled slot stays disabled");
        assertFalse(d.verificationRegistry.moduleSlot(2).enabled);
    }

    /// @dev Once an auditor has been revoked (bumping `revocationNonce`), re-running M007 with the
    ///      same `V2_AUDITORS` skips bootstrap grants so the revoked auditor stays at role mask 0.
    function test_rerunNeverReapprovesRevokedAuditor() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRegistry auditorRegistry = d.auditorRegistry;
        uint32 mask = _allRoles(auditorRegistry);
        assertEq(auditorRegistry.roles(auditor), mask);
        assertEq(auditorRegistry.roles(otherAuditor), mask);
        assertEq(auditorRegistry.revocationNonce(), 0);

        // Revoke `auditor`'s full role mask to 0.
        vm.prank(owner);
        auditorRegistry.setAuditorRoles(auditor, 0);
        assertEq(auditorRegistry.roles(auditor), 0);
        assertEq(auditorRegistry.revocationNonce(), 1);

        // Re-running with the same V2_AUDITORS sends nothing and leaves the revoked auditor at 0.
        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "no bootstrap grants after a revocation");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(auditorRegistry.roles(auditor), 0, "revoked auditor stays revoked");
        assertEq(auditorRegistry.roles(otherAuditor), mask, "active auditor keeps its roles");
    }

    /// @dev A broadcast that stopped after some creates, and one that finished: re-run with the nonce the
    ///      owner has then, instead of the original N, M007 refuses rather than deploying a second set.
    function test_refusesTheNonceAfterAnEarlierDeployment() public {
        M007DeployVerificationModules.Config memory settings = config();
        uint256 n = settings.deploymentNonce;
        vm.startPrank(owner);
        new AntseedAuditorRegistry(address(gate), owner);
        new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        vm.stopPrank();
        settings.deploymentNonce = vm.getNonce(owner);
        vm.expectRevert(
            bytes(
                string.concat(
                    "M007: an M007 deployment already starts at nonce ",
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
                    "M007: an M007 deployment already starts at nonce ",
                    vm.toString(n),
                    "; resume it with VERIFICATION_V2_DEPLOYMENT_NONCE=",
                    vm.toString(n)
                )
            )
        );
        script.runWith(settings);
    }

    /// @dev The deployer owns neither the emissions gate nor the points policy registry: M007 needs
    ///      neither, and changes neither.
    function test_deployerOwnsNeitherTheGateNorThePointsRegistry() public {
        address other = address(0xD00D);
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.prank(other);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 15_000, 15_000);
        _deployProtocol(address(realGate), other);
        M007DeployVerificationModules.Deployment memory d = script.runWith(config());
        assertEq(address(d.rewards.emissionsGate()), address(realGate));
        assertEq(realGate.owner(), other);
        assertEq(pointsPolicyRegistry.owner(), other);
        (address controller, uint32 share,) = realGate.minters(keccak256("antseed.emissions.verification.v2"));
        assertEq(controller, address(0), "the V2 minter is the gate owner's step");
        assertEq(share, 0);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "the policy cutover is the registry owner's step");
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M007DeployVerificationModules.Config memory settings = config();
        vm.setNonce(owner, uint64(settings.deploymentNonce + 1));
        vm.expectRevert("M007: deployment nonce changed");
        script.runWith(settings);
    }

    function test_rejectsBadConfig() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.chainId++;
        vm.expectRevert("M007: wrong chain");
        script.runWith(settings);

        settings = config();
        settings.rewardsStartEpoch = type(uint64).max;
        vm.expectRevert("M007: rewards cannot be left off");
        script.runWith(settings);

        settings = config();
        settings.identityRegistry = address(new MockERC8004Registry());
        vm.expectRevert("M007: wrong identity registry");
        script.runWith(settings);

        settings = config();
        settings.pointsPolicyRegistry = address(new AntseedPointsPolicyRegistry(owner));
        vm.expectRevert("M007: wrong points policy registry");
        script.runWith(settings);

        // The ranges the contracts accept, checked before anything is sent.
        settings = config();
        settings.kbfSlot.maxSellerBonusBps = 10_001;
        vm.expectRevert("M007: slot bonus above 10000");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 9;
        vm.expectRevert("M007: rewards claim delay outside 0..8 epochs");
        script.runWith(settings);

        settings = config();
        settings.blockhashStore = address(0xDEAD);
        vm.expectRevert("M007: missing blockhash store");
        script.runWith(settings);

        settings = config();
        settings.auditors = new address[](1);
        vm.expectRevert("M007: zero auditor");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 0;
        assertEq(script.runWith(settings).rewards.claimDelayEpochs(), 0, "0 is the contract default");
    }

    /// @dev The boundaries are immutable and ownerless, so Base mainnet never gets them without a block
    ///      hash store by accident.
    function test_baseMainnetNeedsABlockhashStore() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.blockhashStore = address(0);
        uint256 clean = vm.snapshotState();
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(0), "fine on other chains");
        vm.revertToState(clean);

        vm.chainId(8453);
        settings.chainId = 8453;
        vm.expectRevert(
            "M007: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );
        script.runWith(settings);
        settings.allowNoBlockhashStore = true;
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(0));
        vm.revertToState(clean);

        vm.chainId(8453);
        settings.allowNoBlockhashStore = false;
        settings.blockhashStore = address(store);
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(store));
    }

    /// @dev One auditor list for all three modules: a billing audit earns a credit in the shared pool, and two
    ///      auditors that confirm FULL_STACK give the seller its +25%.
    function test_auditorsCanUseEveryModule() public {
        M007DeployVerificationModules.Config memory settings = config();
        settings.auditors = new address[](2);
        (settings.auditors[0], settings.auditors[1]) = (auditor, otherAuditor);
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        gate.setCurrentEpoch(4);
        address sellerOwner = address(0x5E11);
        vm.prank(sellerOwner);
        uint256 agentId = identity.register();
        pools.setPower(agentId, 4, 1e18);
        gate.setBudget(address(d.rewards), 4, 10_000e18);

        AntseedBillingAudits.ServiceBillingResult[] memory results = new AntseedBillingAudits.ServiceBillingResult[](1);
        results[0] = AntseedBillingAudits.ServiceBillingResult(
            agentId, bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.CLEAN, 0
        );
        vm.prank(auditor);
        d.billing
            .submitBillingAudits(
                OwnAudit.billing(4, keccak256("example-model"), keccak256("evidence"), "ipfs://example", results)
            );
        assertEq(d.rewards.recipientCredits(4, auditor), 1);

        for (uint256 i; i < 2; ++i) {
            vm.prank(settings.auditors[i]);
            d.tee
                .submitTeeAttestations(
                    OwnAudit.tee(
                        4,
                        0,
                        agentId,
                        sellerOwner,
                        AntseedTeeAttestationAudits.TeeLevel.FULL_STACK,
                        keccak256("example-image"),
                        keccak256("evidence")
                    )
                );
        }
        (uint16 sellerBps, uint16 buyerBps) = d.verificationRegistry.settlementMultipliers(agentId);
        assertEq(sellerBps, 12_500);
        assertEq(buyerBps, 12_500);
    }

    function test_rejectsPendingOwnershipTransfer() public {
        M007DeployVerificationModules.Config memory settings = config();
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        vm.prank(owner);
        d.kbf.transferOwnership(address(0xCAFE));
        vm.expectRevert("M007: pending ownership transfer");
        script.runWith(settings);
    }

    /// @dev M007 on the real emissions gate, then `DeployLocalFull.wireVerificationV2With`: the V1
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
        address policyV1 = address(new M007PolicyStandIn());
        vm.prank(deployer);
        pointsPolicyRegistry.registerPolicy(policyV1);

        owner = deployer;
        M007DeployVerificationModules.Deployment memory d = script.runWith(config());
        assertFalse(d.rewards.minterIdMatches(), "not wired before the owner steps");

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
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
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.verificationRegistry)));
        assertEq(pointsPolicyRegistry.policyCount(), 1, "never both policies");
        assertTrue(d.verificationRegistry.policyActive());

        vm.recordLogs();
        local.wireVerificationV2With(w);
        assertEq(vm.getRecordedLogs().length, 0, "a second run changes nothing");
    }

    /// @dev `wireVerificationV2` after a run that stopped part way (the V1 minter removed, the V2
    ///      registry registered beside V1) and with the V1 address not given: it finds the V1 policy by `results()`,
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
        address policyV1 = address(new M007V1PolicyStandIn(address(0x9999), address(accounting)));
        address washTrading = address(new M007PolicyStandIn());
        address unrelatedResults = address(new M007UnrelatedResultsModifier());
        vm.startPrank(deployer);
        pointsPolicyRegistry.registerPolicy(washTrading);
        pointsPolicyRegistry.registerPolicy(unrelatedResults);
        pointsPolicyRegistry.registerPolicy(policyV1);
        vm.stopPrank();

        owner = deployer;
        M007DeployVerificationModules.Deployment memory d = script.runWith(config());
        // The earlier run stopped after two of its steps.
        vm.startPrank(deployer);
        realGate.removeMinter(v1Id);
        pointsPolicyRegistry.registerPolicy(address(d.verificationRegistry));
        vm.stopPrank();

        DeployLocalFull local = new DeployLocalFull();
        // Passing an unused points policy registry owned by the same deployer must revert rather than
        // moving verification emissions while leaving live settlements on V1.
        AntseedPointsPolicyRegistry unusedPolicyRegistry = new AntseedPointsPolicyRegistry(deployer);
        DeployLocalFull.WireVerificationV2 memory wrongRegistry = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(unusedPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0),
            minterShare: 10_000
        });
        vm.expectRevert("points policy registry not active on usage accounting");
        local.wireVerificationV2With(wrongRegistry);

        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0),
            minterShare: 10_000
        });
        local.wireVerificationV2With(w);

        (address v2Controller, uint32 v2Share,) = realGate.minters(v2Id);
        assertEq(v2Controller, address(d.rewards));
        assertEq(v2Share, 10_000);
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(policyV1), "the unnamed V1 policy is removed");
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(washTrading), "other policies stay");
        assertTrue(
            pointsPolicyRegistry.isPolicyRegistered(unrelatedResults),
            "unrelated modifiers answering results() stay registered"
        );
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.verificationRegistry)));
        assertTrue(d.verificationRegistry.policyActive());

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
        address policyV1 = address(new M007V1PolicyStandIn(address(0x9999), address(accounting)));
        vm.prank(deployer);
        pointsPolicyRegistry.registerPolicy(policyV1);

        owner = deployer;
        M007DeployVerificationModules.Deployment memory d = script.runWith(config());
        // Simulate interruption right after removing the V1 minter and before setting V2.
        vm.prank(deployer);
        realGate.removeMinter(v1Id);

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0),
            minterShare: 0
        });
        local.wireVerificationV2With(w);

        (address v2Controller, uint32 v2Share,) = realGate.minters(v2Id);
        assertEq(v2Controller, address(d.rewards));
        assertEq(v2Share, 10_000, "recovers exact removed V1 share without inflating to remaining denom");
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(policyV1));
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.verificationRegistry)));
        assertTrue(d.verificationRegistry.policyActive());
    }

    /// @dev The V2 minter gets no share, and V1 keeps its own, while the rewards would start after the
    ///      share does or have no start at all, or KBF is stopped.
    function test_wireVerificationV2NeedsStartedRewards() public {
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
        owner = deployer;
        uint256 shareEpoch = realGate.currentEpoch() + 1;
        M007DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = shareEpoch + 1;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0),
            minterShare: 0
        });
        uint64 off = d.rewards.REWARDS_OFF();
        uint64[2] memory tooLate = [uint64(shareEpoch + 1), off];
        for (uint256 i; i < tooLate.length; ++i) {
            vm.prank(deployer);
            d.rewards.setRewardsStartEpoch(tooLate[i]);
            vm.expectRevert("V2 rewards must start before the V2 minter share");
            local.wireVerificationV2With(w);
            (, uint32 v1Share,) = realGate.minters(v1Id);
            (, uint32 v2Share,) = realGate.minters(v2Id);
            assertEq(v1Share, 10_000, "V1 keeps its share");
            assertEq(v2Share, 0);
        }

        vm.startPrank(deployer);
        d.rewards.setRewardsStartEpoch(uint64(shareEpoch));
        d.rewards.setAudit(address(d.kbf), false);
        vm.stopPrank();
        vm.expectRevert("DeployLocalFull: KBF not allowed on V2 rewards");
        local.wireVerificationV2With(w);
        (, uint32 keptShare,) = realGate.minters(v1Id);
        assertEq(keptShare, 10_000, "V1 keeps its share");

        vm.startPrank(deployer);
        d.rewards.setAudit(address(d.kbf), true);
        vm.stopPrank();
        local.wireVerificationV2With(w);
        (, uint32 share,) = realGate.minters(v2Id);
        assertEq(share, 10_000);
    }

    /// @dev `wireVerificationV2` preserves modifier order so a trailing `AntseedStakeBackedUsagePolicy`
    ///      stays last in `AntseedPointsPolicyRegistry` and keeps enforcing its cap on settlements above
    ///      the pool's committed stake before and after cutover.
    function test_wireVerificationV2KeepsStakeBackedCapLast() public {
        address deployer = vm.addr(ANVIL_ACCOUNT_0_KEY);
        bytes32 v1Id = keccak256("antseed.emissions.verification.v1");
        address recorder = address(0xC0DE);
        address buyer = address(0xB0B1);
        address seller = address(0x5E11);
        uint256 agentId = 42;

        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.startPrank(deployer);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 50_000, 40_000);
        realGate.setMinter(v1Id, address(0x9999), 10_000, true);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);

        M007StakeBackedPools stakePools = new M007StakeBackedPools();
        // 1 ANTS locked at max lock (104 epochs) => committedStake = (104 - 10) / (104 - 10) = 1 ANTS.
        stakePools.setPool(seller, agentId, 1e18, 104e18);

        vm.startPrank(deployer);
        AntseedRegistry localRegistry = new AntseedRegistry();
        MockERC8004Registry localIdentity = new MockERC8004Registry();
        AntseedPointsPolicyRegistry localPolicyRegistry = new AntseedPointsPolicyRegistry(deployer);
        AntseedUsageAccounting realAccounting =
            new AntseedUsageAccounting(address(stakePools), recorder, address(realGate));
        realAccounting.setPointsPolicy(address(localPolicyRegistry));
        localRegistry.setIdentityRegistry(address(localIdentity));
        localRegistry.setEmissions(address(realAccounting));

        address washTrading = address(new M007PolicyStandIn());
        address policyV1 = address(new M007V1PolicyStandIn(address(0x9999), address(realAccounting)));
        AntseedStakeBackedUsagePolicy stakeCap = new AntseedStakeBackedUsagePolicy(address(realAccounting), deployer);
        // Cap = 1,000 points per committed ANTS; keep 20% (2,000 bps) of buyer points above the cap.
        stakeCap.setPointsPerAnts(1_000);
        stakeCap.setBuyerBpsAboveCap(2_000);

        localPolicyRegistry.registerPolicy(washTrading);
        localPolicyRegistry.registerPolicy(policyV1);
        localPolicyRegistry.registerPolicy(address(stakeCap));
        vm.stopPrank();

        uint256 epoch = realAccounting.currentEpoch();
        // Before cutover: settling 5,000 raw usage caps seller at 1,000 and gives buyer 1,000 + 20% of 4,000 = 1,800.
        vm.prank(recorder);
        realAccounting.accruePoints(bytes32(uint256(1)), buyer, seller, 5_000);
        assertEq(realAccounting.agentEpochUsage(epoch, agentId).points, 1_000, "pre-cutover seller capped");
        assertEq(
            realAccounting.buyerAgentEpochUsage(epoch, buyer, agentId).points, 1_800, "pre-cutover buyer above cap"
        );

        // Deploy V2 via M007 and run the local cutover helper.
        M007DeployVerificationModules.Config memory settings;
        settings.chainId = block.chainid;
        settings.registry = address(localRegistry);
        settings.identityRegistry = address(localIdentity);
        settings.sellerPools = address(stakePools);
        settings.usageAccounting = address(realAccounting);
        settings.pointsPolicyRegistry = address(localPolicyRegistry);
        settings.owner = deployer;
        settings.deploymentNonce = vm.getNonce(deployer);
        settings.kbfSlot = script.defaultGuardrails();
        settings.rewardsStartEpoch = script.UNSET();
        settings.rewardsClaimDelayEpochs = script.UNSET();
        settings.auditorRoleMask = 1;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        // Advance past rewards.firstEpoch() so cutover can move the minter share.
        vm.warp(block.timestamp + 7 days);

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory w = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(localPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0),
            minterShare: 0
        });
        local.wireVerificationV2With(w);

        assertEq(localPolicyRegistry.policyCount(), 3, "exact modifier count preserved");
        assertEq(localPolicyRegistry.policyAt(0), washTrading, "wash trading stays first");
        assertEq(localPolicyRegistry.policyAt(1), address(d.verificationRegistry), "V2 takes V1 slot");
        assertEq(localPolicyRegistry.policyAt(2), address(stakeCap), "stake-backed cap stays last");

        // After cutover (in the new epoch): settling 5,000 raw usage still enforces the cap (1,000 seller / 1,800 buyer).
        uint256 afterEpoch = realAccounting.currentEpoch();
        vm.prank(recorder);
        realAccounting.accruePoints(bytes32(uint256(2)), buyer, seller, 5_000);
        assertEq(realAccounting.agentEpochUsage(afterEpoch, agentId).points, 1_000, "post-cutover seller still capped");
        assertEq(
            realAccounting.buyerAgentEpochUsage(afterEpoch, buyer, agentId).points,
            1_800,
            "post-cutover buyer still reduced above cap"
        );
        // A second settlement in the same epoch above the exhausted cap awards 0 seller points and 20% buyer points.
        vm.prank(recorder);
        realAccounting.accruePoints(bytes32(uint256(3)), buyer, seller, 5_000);
        assertEq(realAccounting.agentEpochUsage(afterEpoch, agentId).points, 1_000, "exhausted cap awards 0 seller");
        assertEq(
            realAccounting.buyerAgentEpochUsage(afterEpoch, buyer, agentId).points,
            2_800,
            "exhausted cap keeps 20% buyer points"
        );

        // Idempotent rerun emits no logs when order is already correct.
        vm.recordLogs();
        local.wireVerificationV2With(w);
        assertEq(vm.getRecordedLogs().length, 0, "rerun with stake-backed cap last is a no-op");
    }

    /// @dev Supplying a stale explicit `policyV1` address must revert before broadcasting when another
    ///      live V1 verification policy bound to the V1 controller and usage accounting is still registered.
    function test_wireVerificationV2RejectsStaleExplicitV1Policy() public {
        address deployer = vm.addr(ANVIL_ACCOUNT_0_KEY);
        bytes32 v1Id = keccak256("antseed.emissions.verification.v1");
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        vm.startPrank(deployer);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(address(0x7EA), address(0x5E5E), 50_000, 40_000);
        realGate.setMinter(v1Id, address(0x9999), 10_000, true);
        vm.stopPrank();
        vm.warp(block.timestamp + 7 days);
        _deployProtocol(address(realGate), deployer);
        address realPolicyV1 = address(new M007V1PolicyStandIn(address(0x9999), address(accounting)));
        vm.prank(deployer);
        pointsPolicyRegistry.registerPolicy(realPolicyV1);

        owner = deployer;
        M007DeployVerificationModules.Deployment memory d = script.runWith(config());

        DeployLocalFull local = new DeployLocalFull();
        DeployLocalFull.WireVerificationV2 memory stale = DeployLocalFull.WireVerificationV2({
            deployerKey: ANVIL_ACCOUNT_0_KEY,
            gate: address(realGate),
            pointsPolicyRegistry: address(pointsPolicyRegistry),
            verificationRegistry: address(d.verificationRegistry),
            rewards: address(d.rewards),
            policyV1: address(0xDEAD),
            minterShare: 0
        });
        vm.expectRevert("stale VERIFICATION_POINTS_POLICY: another V1 verification policy is registered");
        local.wireVerificationV2With(stale);
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(realPolicyV1), "state unchanged after revert");
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(address(d.verificationRegistry)));

        // Providing the real V1 policy address succeeds and cuts over cleanly.
        stale.policyV1 = realPolicyV1;
        local.wireVerificationV2With(stale);
        assertFalse(pointsPolicyRegistry.isPolicyRegistered(realPolicyV1));
        assertTrue(pointsPolicyRegistry.isPolicyRegistered(address(d.verificationRegistry)));

        // Once no V1 verification policy remains registered, a rerun with the stale override is a clean no-op.
        stale.policyV1 = address(0xDEAD);
        vm.recordLogs();
        local.wireVerificationV2With(stale);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    /// @dev When `expectedRewardsStartEpoch` pins the dry-run reviewed epoch (E+1), an epoch rollover
    ///      to E+1 before broadcast fails before any deployment transaction is sent.
    function test_rejectsRewardsStartEpochRolloverSinceReview() public {
        M007DeployVerificationModules.Config memory settings = config();
        uint256 dryRunStart = gate.currentEpoch() + 1;
        settings.expectedRewardsStartEpoch = dryRunStart;

        // Simulate epoch rollover between dry-run and broadcast: new deployment would pick E+2.
        gate.setCurrentEpoch(dryRunStart);
        uint256 nonceBefore = vm.getNonce(owner);
        vm.expectRevert("M007: rewards start epoch changed since review");
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonceBefore, "reverted before broadcasting any deployment");

        // Updating expectedRewardsStartEpoch to the new reviewed value (E+2) succeeds.
        settings.expectedRewardsStartEpoch = gate.currentEpoch() + 1;
        M007DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(d.rewards.rewardsStartEpoch(), gate.currentEpoch() + 1);
    }
}
