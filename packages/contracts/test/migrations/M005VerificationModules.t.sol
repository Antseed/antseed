// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../../emissions/AntseedEmissionsGate.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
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

/// @notice A V1 verification points policy as `wireVerificationV2` identifies it when unnamed:
///         bound to the stack's V1 verification controller (`results()`) and `usageAccounting()`.
contract M005V1PolicyStandIn {
    address public results;
    address public usageAccounting;

    constructor(address results_, address usageAccounting_) {
        results = results_;
        usageAccounting = usageAccounting_;
    }
}

/// @notice An unrelated registered modifier that also happens to expose a 32-byte `results()` view.
contract M005UnrelatedResultsModifier {
    address public results = address(0xDEAD);
}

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
        c.kbfSlot = script.defaultGuardrails();
        c.rewardsStartEpoch = script.UNSET();
        c.rewardsClaimDelayEpochs = script.UNSET();
    }

    function _assertKbfSlot(M005DeployVerificationModules.Deployment memory d, uint16 maxBonus) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = d.verificationRegistry.moduleSlot(0);
        assertEq(s.module, address(d.kbf), "slot module");
        assertEq(d.verificationRegistry.moduleSlotPlusOne(address(d.kbf)), 1, "moduleSlotPlusOne");
        assertEq(d.verificationRegistry.enabledSlotsMask(), 1, "only KBF's slot");
        assertTrue(s.enabled, "slot enabled");
        assertFalse(s.canRevokeBonuses, "canRevokeBonuses");
        assertEq(s.minSellerCapBps, 0, "minSellerCapBps");
        assertEq(s.minBuyerCapBps, 0, "minBuyerCapBps");
        assertEq(s.maxSellerBonusBps, maxBonus, "maxSellerBonusBps");
        assertEq(s.maxBuyerBonusBps, maxBonus, "maxBuyerBonusBps");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        uint256 n = settings.deploymentNonce;
        assertEq(address(d.auditorRegistry), vm.computeCreateAddress(owner, n));
        assertEq(address(d.verificationRegistry), vm.computeCreateAddress(owner, n + 1));
        assertEq(address(d.rewards), vm.computeCreateAddress(owner, n + 2));
        assertEq(address(d.kbf), vm.computeCreateAddress(owner, n + 3));
        assertEq(vm.getNonce(owner), n + 4 + 3, "4 deploys; slot, audit and rewards start");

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

        _assertKbfSlot(d, 5_000);

        // Rewards: KBF credits the shared pool, and the rewards start in the first epoch.
        assertTrue(d.rewards.isAudit(address(d.kbf)));
        assertEq(d.rewards.rewardsStartEpoch(), d.rewards.firstEpoch(), "rewards start in the first epoch");

        assertEq(d.auditorRegistry.auditorCount(), 0, "no auditors by default");
        assertEq(d.rewards.claimDelayEpochs(), 0);
        assertEq(pointsPolicyRegistry.policyCount(), 0, "M005 never touches the points policy registry");

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        M005DeployVerificationModules.Deployment memory again = script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(address(again.auditorRegistry), address(d.auditorRegistry));
        assertEq(address(again.kbf), address(d.kbf));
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

        _assertKbfSlot(d, 5_000);
        assertTrue(d.rewards.isAudit(address(d.kbf)));
        assertEq(d.rewards.rewardsStartEpoch(), 4, "rewards started");
        assertEq(d.auditorRegistry.auditorCount(), 0);
        assertEq(d.rewards.claimDelayEpochs(), 0);

        vm.setEnv("KBF_SLOT_MAX_SELLER_BONUS_BPS", "1500");
        vm.setEnv("KBF_SLOT_CAN_REVOKE_BONUSES", "true");
        vm.setEnv("V2_REWARDS_START_EPOCH", "9");
        vm.setEnv("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", "1");
        vm.setEnv("V2_AUDITORS", string.concat(vm.toString(auditor), ",", vm.toString(otherAuditor)));
        vm.setEnv("V2_AUDITOR_ROLE_MASK", "1");
        M005DeployVerificationModules.Config memory c = script.withEnvOptions(config());
        assertEq(c.kbfSlot.maxSellerBonusBps, 1_500);
        assertEq(c.kbfSlot.maxBuyerBonusBps, 5_000, "unset fields keep their default");
        assertTrue(c.kbfSlot.canRevokeBonuses);
        assertEq(c.rewardsStartEpoch, 9);
        assertEq(c.rewardsClaimDelayEpochs, 1);
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], otherAuditor);
        assertEq(c.auditorRoleMask, 1);
    }

    function test_optionalTimingRewardsAndAuditors() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = 5;
        settings.rewardsClaimDelayEpochs = 2;
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRegistry auditorRegistry = d.auditorRegistry;
        uint32 mask = auditorRegistry.ROLE_KBF();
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
        M005DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        vm.stopPrank();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        assertEq(address(d.auditorRegistry), address(auditorRegistry));
        assertEq(address(d.verificationRegistry), address(vr));
        assertEq(address(d.kbf.auditorRegistry()), address(auditorRegistry));
        assertEq(vr.moduleSlotPlusOne(address(d.kbf)), 1);
    }

    /// @dev Every way a broadcast can stop between the wiring transactions resumes to the same state.
    function test_resumesBetweenWiringSteps() public {
        M005DeployVerificationModules.Config memory settings = config();
        uint256 clean = vm.snapshotState();
        for (uint256 done; done < 4; ++done) {
            vm.startBroadcast(owner);
            AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
            AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), address(accounting), owner);
            AntseedVerificationRewards rewards =
                new AntseedVerificationRewards(address(gate), script.V2_MINTER_ID(), owner);
            AntseedKbfAuditsV2 kbf = new AntseedKbfAuditsV2(
                address(auditorRegistry), address(rewards), address(pools), address(identity), owner
            );
            if (done > 0) vr.setModule(0, address(kbf), settings.kbfSlot);
            if (done > 1) rewards.setAudit(address(kbf), true);
            if (done > 2) rewards.setRewardsStartEpoch(4);
            vm.stopBroadcast();

            uint64 nonceBefore = vm.getNonce(owner);
            assertEq(nonceBefore, settings.deploymentNonce + uint64(4 + done), "pre-applied broadcast nonces");
            M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
            assertEq(address(d.kbf), address(kbf));
            _assertKbfSlot(d, 5_000);
            assertTrue(d.rewards.isAudit(address(kbf)));
            assertEq(d.rewards.rewardsStartEpoch(), 4);
            assertEq(vm.getNonce(owner), nonceBefore + uint64(3 - done), "only remaining wiring sent");
            assertEq(vm.getNonce(owner), settings.deploymentNonce + 7, "nothing sent twice");
            vm.revertToState(clean);
        }
    }

    /// @dev The rewards contract takes no start epoch in the past: a deployment resumed epochs later starts
    ///      the rewards in the current epoch, also when the epoch asked for at the first run has passed.
    function test_resumesInALaterEpoch() public {
        M005DeployVerificationModules.Config memory settings = config();
        vm.startPrank(owner);
        AntseedAuditorRegistry auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        AntseedVerificationRegistry vr = new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        AntseedVerificationRewards rewards =
            new AntseedVerificationRewards(address(gate), script.V2_MINTER_ID(), owner);
        new AntseedKbfAuditsV2(address(auditorRegistry), address(rewards), address(pools), address(identity), owner);
        vm.stopPrank();
        assertEq(rewards.firstEpoch(), 4);
        gate.setCurrentEpoch(7);
        uint256 interrupted = vm.snapshotState();
        uint256[3] memory asked = [script.UNSET(), 5, 9];
        uint64[3] memory started = [uint64(7), 7, 9];
        for (uint256 i; i < asked.length; ++i) {
            settings.rewardsStartEpoch = asked[i];
            M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
            assertEq(d.rewards.rewardsStartEpoch(), started[i]);
            vm.revertToState(interrupted);
        }
    }

    /// @dev What the owner changes after the deployment survives a re-run with the deployment's own
    ///      settings: guardrails, a stopped audit, a later start epoch, timing and roles. The
    ///      re-run sends nothing.
    function test_rerunKeepsWhatTheOwnerChanged() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.rewardsClaimDelayEpochs = 2;
        settings.auditors = new address[](1);
        settings.auditors[0] = auditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.defaultGuardrails();
        g.maxSellerBonusBps = 1_000;
        g.maxBuyerBonusBps = 1_000;
        vm.startPrank(owner);
        d.verificationRegistry.setModule(0, address(d.kbf), g);
        d.rewards.setRewardsStartEpoch(6);
        d.rewards.setAudit(address(d.kbf), false);
        d.rewards.setClaimDelayEpochs(3);
        d.verificationRegistry.setPolicyActive(true);
        d.auditorRegistry.setAuditorRoles(auditor, d.auditorRegistry.ROLE_KBF() | d.auditorRegistry.ROLE_BILLING());
        vm.stopPrank();
        uint64 nonce = vm.getNonce(owner);

        vm.recordLogs();
        script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent");
        assertEq(vm.getNonce(owner), nonce);
        _assertKbfSlot(d, 1_000);
        assertFalse(d.rewards.isAudit(address(d.kbf)), "a stopped audit stays stopped");
        assertEq(d.rewards.rewardsStartEpoch(), 6, "the later start epoch is kept");
        assertEq(d.rewards.claimDelayEpochs(), 3, "timing kept");
        assertTrue(d.verificationRegistry.policyActive());
        assertEq(
            d.auditorRegistry.roles(auditor), d.auditorRegistry.ROLE_KBF() | d.auditorRegistry.ROLE_BILLING(), "roles kept"
        );

        vm.prank(owner);
        d.verificationRegistry.setModuleEnabled(0, false);
        script.runWith(settings);
        assertFalse(d.verificationRegistry.moduleSlot(0).enabled, "a disabled slot stays disabled");
    }

    /// @dev Once an auditor has been revoked (bumping `revocationNonce`), re-running M005 with the
    ///      same `V2_AUDITORS` skips bootstrap grants so the revoked auditor stays at role mask 0.
    function test_rerunNeverReapprovesRevokedAuditor() public {
        M005DeployVerificationModules.Config memory settings = config();
        settings.auditors = new address[](2);
        settings.auditors[0] = auditor;
        settings.auditors[1] = otherAuditor;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        AntseedAuditorRegistry auditorRegistry = d.auditorRegistry;
        uint32 mask = auditorRegistry.ROLE_KBF();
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
    ///      owner has then, instead of the original N, M005 refuses rather than deploying a second set.
    function test_refusesTheNonceAfterAnEarlierDeployment() public {
        M005DeployVerificationModules.Config memory settings = config();
        uint256 n = settings.deploymentNonce;
        vm.startPrank(owner);
        new AntseedAuditorRegistry(address(gate), owner);
        new AntseedVerificationRegistry(address(gate), address(accounting), owner);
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
        settings.rewardsStartEpoch = type(uint64).max;
        vm.expectRevert("M005: rewards cannot be left off");
        script.runWith(settings);

        settings = config();
        settings.identityRegistry = address(new MockERC8004Registry());
        vm.expectRevert("M005: wrong identity registry");
        script.runWith(settings);

        settings = config();
        settings.pointsPolicyRegistry = address(new AntseedPointsPolicyRegistry(owner));
        vm.expectRevert("M005: wrong points policy registry");
        script.runWith(settings);

        // The ranges the contracts accept, checked before anything is sent.
        settings = config();
        settings.kbfSlot.maxSellerBonusBps = 10_001;
        vm.expectRevert("M005: slot bonus above 10000");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 9;
        vm.expectRevert("M005: rewards claim delay outside 0..8 epochs");
        script.runWith(settings);

        settings = config();
        settings.rewardsClaimDelayEpochs = 0;
        assertEq(script.runWith(settings).rewards.claimDelayEpochs(), 0, "0 is the contract default");
    }

    function test_rejectsPendingOwnershipTransfer() public {
        M005DeployVerificationModules.Config memory settings = config();
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);
        vm.prank(owner);
        d.kbf.transferOwnership(address(0xCAFE));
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
        address policyV1 = address(new M005V1PolicyStandIn(address(0x9999), address(accounting)));
        address washTrading = address(new M005PolicyStandIn());
        address unrelatedResults = address(new M005UnrelatedResultsModifier());
        vm.startPrank(deployer);
        pointsPolicyRegistry.registerPolicy(washTrading);
        pointsPolicyRegistry.registerPolicy(unrelatedResults);
        pointsPolicyRegistry.registerPolicy(policyV1);
        vm.stopPrank();

        owner = deployer;
        M005DeployVerificationModules.Deployment memory d = script.runWith(config());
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
        address policyV1 = address(new M005V1PolicyStandIn(address(0x9999), address(accounting)));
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
        M005DeployVerificationModules.Config memory settings = config();
        settings.rewardsStartEpoch = shareEpoch + 1;
        M005DeployVerificationModules.Deployment memory d = script.runWith(settings);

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
}
