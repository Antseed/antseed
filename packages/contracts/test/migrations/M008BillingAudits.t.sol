// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedEpochBoundaries } from "../../verification/AntseedEpochBoundaries.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { AntseedBillingAudits } from "../../verification/modules/AntseedBillingAudits.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
import { MockBlockhashStore } from "../mocks/MockBlockHeaders.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { VerificationPointsAccounting } from "../mocks/MockVerificationAccounting.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { DeployLocalFull } from "../../script/DeployLocalFull.s.sol";
import { M008DeployBillingAudits } from "../../script/migrations/M008BillingAudits/DeployBillingAudits.s.sol";
import { OwnAudit } from "../verification/modules/OwnAudit.sol";

contract M008BillingAuditsTest is Test {
    uint256 private constant ANVIL_ACCOUNT_0_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 private constant BASE_MAINNET = 8453;
    uint256 private constant EPOCH = 3;

    M008DeployBillingAudits private script;
    MockERC8004Registry private identity;
    MockVerificationSellerPools private pools;
    MockVerificationEmissionsGate private gate;
    MockBlockhashStore private store;
    AntseedAuditorRegistry private auditorRegistry;
    AntseedVerificationRegistry private verificationRegistry;
    AntseedVerificationRewards private rewards;
    AntseedKbfAuditsV2 private kbf;
    address private owner = address(0xA11CE);
    address private auditor = address(0xB0B);
    address private otherAuditor = address(0xB0B2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(1_000_000, 7 days);
        gate.setCurrentEpoch(EPOCH - 1);
        identity = new MockERC8004Registry();
        pools = new MockVerificationSellerPools();
        store = new MockBlockhashStore();
        script = new M008DeployBillingAudits();
        _deployCore();
        gate.setCurrentEpoch(EPOCH);
    }

    /// @dev The V2 core as M006 leaves it: KBF in slot 0, crediting the one shared pool, whose rewards started.
    function _deployCore() private {
        vm.startPrank(owner);
        auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        verificationRegistry = new AntseedVerificationRegistry(
            address(gate), address(new VerificationPointsAccounting(address(pools))), owner
        );
        rewards = new AntseedVerificationRewards(address(gate), keccak256("antseed.emissions.verification.v2"), owner);
        kbf = new AntseedKbfAuditsV2(
            address(auditorRegistry), address(rewards), address(pools), address(identity), owner
        );
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.maxSellerBonusBps = 2_000;
        g.maxBuyerBonusBps = 2_000;
        verificationRegistry.setModule(0, address(kbf), g);
        rewards.setAudit(address(kbf), true);
        rewards.setRewardsStartEpoch(uint64(rewards.firstEpoch()));
        vm.stopPrank();
    }

    function config() private view returns (M008DeployBillingAudits.Config memory c) {
        c.chainId = block.chainid;
        c.auditorRegistry = address(auditorRegistry);
        c.verificationRegistry = address(verificationRegistry);
        c.rewards = address(rewards);
        c.sellerPools = address(pools);
        c.identityRegistry = address(identity);
        c.owner = owner;
        c.deploymentNonce = vm.getNonce(owner);
        c.blockhashStore = address(store);
    }

    function _auditors(address a, address b) private pure returns (address[] memory list) {
        list = new address[](2);
        (list[0], list[1]) = (a, b);
    }

    function _assertSlot(address billing) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = verificationRegistry.moduleSlot(2);
        assertEq(s.module, billing, "slot module");
        assertEq(verificationRegistry.moduleSlotPlusOne(billing), 3);
        assertEq(verificationRegistry.enabledSlotsMask(), 1 | (1 << 2), "KBF and billing");
        assertTrue(s.enabled);
        assertTrue(s.canRevokeBonuses, "a billing fault cancels every bonus");
        assertEq(s.minSellerCapBps, 0);
        assertEq(s.minBuyerCapBps, 0);
        assertEq(s.maxSellerBonusBps, 0, "billing gives no bonus");
        assertEq(s.maxBuyerBonusBps, 0);
    }

    /// @dev Nothing M006 left behind moves.
    function _assertKbfUntouched() private view {
        AntseedVerificationRegistry.ModuleSlot memory s = verificationRegistry.moduleSlot(0);
        assertEq(s.module, address(kbf));
        assertTrue(s.enabled);
        assertFalse(s.canRevokeBonuses);
        assertEq(s.maxSellerBonusBps, 2_000);
        assertTrue(rewards.isAudit(address(kbf)));
        assertEq(rewards.rewardsStartEpoch(), EPOCH, "the shared pool M006 started");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M008DeployBillingAudits.Config memory settings = config();
        M008DeployBillingAudits.Deployment memory d = script.runWith(settings);
        uint256 n = settings.deploymentNonce;
        assertEq(address(d.boundaries), vm.computeCreateAddress(owner, n));
        assertEq(address(d.billing), vm.computeCreateAddress(owner, n + 1));
        assertEq(vm.getNonce(owner), n + 2 + 2, "2 deploys; slot and audit");

        assertEq(address(d.boundaries.emissionsGate()), address(gate));
        assertEq(d.boundaries.blockhashStore(), address(store));
        assertEq(d.boundaries.genesis(), 1_000_000);
        assertEq(d.boundaries.epochDuration(), 7 days);
        assertEq(address(d.billing.auditorRegistry()), address(auditorRegistry));
        assertEq(d.billing.emissionsGate(), address(gate));
        assertEq(address(d.billing.rewards()), address(rewards));
        assertEq(address(d.billing.sellerPools()), address(pools));
        assertEq(address(d.billing.identityRegistry()), address(identity));
        assertEq(d.billing.owner(), owner);

        _assertSlot(address(d.billing));
        _assertKbfUntouched();
        assertTrue(rewards.isAudit(address(d.billing)), "billing credits the shared pool");
        assertEq(auditorRegistry.auditorCount(), 0);

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        M008DeployBillingAudits.Deployment memory again = script.runWith(settings);
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
        assertEq(address(again.boundaries), address(d.boundaries));
        assertEq(address(again.billing), address(d.billing));
    }

    /// @dev The optional variables and their defaults. One test, because the environment is shared by every
    ///      test that runs at the same time; no other suite reads these names.
    function test_optionalSettingsComeFromTheEnvironment() public {
        M008DeployBillingAudits.Config memory c = script.withEnvOptions(config());
        assertEq(c.blockhashStore, address(0));
        assertFalse(c.allowNoBlockhashStore);
        assertEq(c.auditors.length, 0);
        assertEq(c.bootstrapRevocationNonce, 0);

        vm.setEnv("EPOCH_BOUNDARIES_BLOCKHASH_STORE", vm.toString(address(store)));
        vm.setEnv("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", "true");
        vm.setEnv("BILLING_AUDITORS", string.concat(vm.toString(auditor), ",", vm.toString(otherAuditor)));
        vm.setEnv("BILLING_BOOTSTRAP_REVOCATION_NONCE", "3");
        c = script.withEnvOptions(config());
        assertEq(c.bootstrapRevocationNonce, 3);
        assertEq(c.blockhashStore, address(store));
        assertTrue(c.allowNoBlockhashStore);
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], otherAuditor);
    }

    // ── rewards ──────────────────────────────────────────────────────

    /// @dev Billing credits land in the one pool KBF credits: an audit of a staked agent earns a credit for
    ///      the auditor in the epoch it is made in.
    function test_billingCreditsTheSharedPool() public {
        M008DeployBillingAudits.Config memory settings = config();
        settings.auditors = _auditors(auditor, otherAuditor);
        AntseedBillingAudits billing = script.runWith(settings).billing;
        vm.prank(address(0x5E11));
        uint256 agentId = identity.register();
        pools.setPower(agentId, EPOCH, 1e18);
        gate.setBudget(address(rewards), EPOCH, 10_000e18);
        AntseedBillingAudits.ServiceBillingResult[] memory results = new AntseedBillingAudits.ServiceBillingResult[](1);
        results[0] = AntseedBillingAudits.ServiceBillingResult(
            agentId, bytes32(uint256(1)), AntseedBillingAudits.BillingVerdict.CLEAN, 0
        );
        vm.prank(auditor);
        billing.submitBillingAudits(
            OwnAudit.billing(EPOCH, keccak256("example-model"), keccak256("evidence"), "ipfs://example", results)
        );
        assertEq(rewards.recipientCredits(EPOCH, auditor), 1);
        assertEq(rewards.epochTotalCredits(EPOCH), 1);
    }

    /// @dev Once slot 2 holds billing, a re-run never allows again an audit the owner stopped.
    function test_rerunNeverReallowsAStoppedAudit() public {
        M008DeployBillingAudits.Config memory settings = config();
        address billing = address(script.runWith(settings).billing);
        vm.prank(owner);
        rewards.setAudit(billing, false);
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce, "nothing is sent");
        assertFalse(rewards.isAudit(billing), "and it stays stopped");
        _assertSlot(billing);
    }

    // ── auditors ─────────────────────────────────────────────────────

    /// @dev The billing role is added to the roles an auditor has.
    function test_auditorsGainTheBillingRole() public {
        uint32 kbfRole = auditorRegistry.ROLE_KBF();
        uint32 billingRole = auditorRegistry.ROLE_BILLING();
        vm.prank(owner);
        auditorRegistry.setAuditorRoles(auditor, kbfRole);
        M008DeployBillingAudits.Config memory settings = config();
        settings.auditors = _auditors(auditor, otherAuditor);
        script.runWith(settings);
        assertEq(auditorRegistry.roles(auditor), kbfRole | billingRole, "KBF kept");
        assertEq(auditorRegistry.roles(otherAuditor), billingRole);
        assertEq(auditorRegistry.revocationNonce(), 0, "a grant revokes nothing");

        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce, "granted once");
    }

    /// @dev After any revocation no role is granted, so a re-run never re-approves a revoked auditor.
    function test_rerunNeverReapprovesARevokedAuditor() public {
        uint32 kbfRole = auditorRegistry.ROLE_KBF();
        M008DeployBillingAudits.Config memory settings = config();
        settings.auditors = _auditors(auditor, otherAuditor);
        script.runWith(settings);
        vm.prank(owner);
        auditorRegistry.setAuditorRoles(auditor, kbfRole);
        assertEq(auditorRegistry.revocationNonce(), 1);
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce);
        assertEq(auditorRegistry.roles(auditor), kbfRole);
        assertEq(auditorRegistry.roles(otherAuditor), auditorRegistry.ROLE_BILLING());
    }

    /// @dev An auditor registry that revoked a role before M008's first run still gets its billing auditors, and a
    ///      revocation after that run still ends the grants.
    function test_grantsOnAnAuditorRegistryWithEarlierRevocations() public {
        uint32 kbfRole = auditorRegistry.ROLE_KBF();
        uint32 billingRole = auditorRegistry.ROLE_BILLING();
        vm.startPrank(owner);
        auditorRegistry.setAuditorRoles(auditor, kbfRole);
        auditorRegistry.setAuditorRoles(auditor, 0);
        vm.stopPrank();
        assertEq(auditorRegistry.revocationNonce(), 1);
        M008DeployBillingAudits.Config memory settings = config();
        settings.auditors = _auditors(auditor, otherAuditor);
        uint256 clean = vm.snapshotState();

        script.runWith(settings);
        assertEq(auditorRegistry.roles(otherAuditor), 0, "nothing granted under another nonce");
        vm.revertToState(clean);

        settings.bootstrapRevocationNonce = 1;
        script.runWith(settings);
        assertEq(auditorRegistry.roles(auditor), billingRole);
        assertEq(auditorRegistry.roles(otherAuditor), billingRole);

        vm.prank(owner);
        auditorRegistry.setAuditorRoles(auditor, 0);
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce, "a revoked auditor stays revoked");
        assertEq(auditorRegistry.roles(auditor), 0);
    }

    // ── resuming ─────────────────────────────────────────────────────

    /// @dev Every way a broadcast can stop between its transactions resumes to the same state. Billing is
    ///      allowed on the rewards contract right before the slot is set, so a stop between the two leaves
    ///      the slot empty and the resume finishes both.
    function test_resumesBetweenSteps() public {
        M008DeployBillingAudits.Config memory settings = config();
        settings.auditors = _auditors(auditor, otherAuditor);
        uint32 billingRole = auditorRegistry.ROLE_BILLING();
        uint256 clean = vm.snapshotState();
        for (uint256 done = 1; done <= 5; ++done) {
            vm.startPrank(owner);
            AntseedEpochBoundaries boundaries = new AntseedEpochBoundaries(address(gate), address(store));
            AntseedBillingAudits billing;
            if (done > 1) {
                billing = new AntseedBillingAudits(
                    address(auditorRegistry),
                    address(rewards),
                    address(pools),
                    address(identity),
                    owner
                );
            }
            if (done > 2) rewards.setAudit(address(billing), true);
            if (done > 3) verificationRegistry.setModule(2, address(billing), script.guardrails());
            if (done > 4) auditorRegistry.setAuditorRoles(auditor, billingRole);
            vm.stopPrank();

            M008DeployBillingAudits.Deployment memory d = script.runWith(settings);
            assertEq(address(d.boundaries), address(boundaries));
            if (done > 1) assertEq(address(d.billing), address(billing));
            _assertSlot(address(d.billing));
            assertTrue(rewards.isAudit(address(d.billing)));
            assertEq(auditorRegistry.roles(auditor), billingRole);
            assertEq(auditorRegistry.roles(otherAuditor), billingRole);
            assertEq(vm.getNonce(owner), settings.deploymentNonce + 6, "nothing sent twice");
            vm.revertToState(clean);
        }
    }

    /// @dev What the owner changes after the deployment survives a re-run, which sends nothing; a slot the
    ///      owner gave another module is never replaced, and the run says billing is not in it.
    function test_rerunKeepsWhatTheOwnerChanged() public {
        M008DeployBillingAudits.Config memory settings = config();
        address billing = address(script.runWith(settings).billing);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.guardrails();
        g.canRevokeBonuses = false;
        g.minBuyerCapBps = 5_000;
        vm.prank(owner);
        verificationRegistry.setModule(2, billing, g);
        uint64 nonce = vm.getNonce(owner);

        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce, "nothing is sent");
        assertFalse(verificationRegistry.moduleSlot(2).canRevokeBonuses);
        assertEq(verificationRegistry.moduleSlot(2).minBuyerCapBps, 5_000);

        address other = address(new MockVerificationModule());
        vm.startPrank(owner);
        verificationRegistry.removeModule(2);
        verificationRegistry.setModule(2, other, g);
        vm.stopPrank();
        nonce = vm.getNonce(owner);
        vm.expectRevert("M008: slot 2 holds another module");
        script.runWith(settings);
        assertEq(verificationRegistry.moduleSlot(2).module, other, "another module is never replaced");
        assertEq(vm.getNonce(owner), nonce, "and nothing is sent");
    }

    /// @dev Re-run with the nonce the owner has by then instead of the original N, after a broadcast that
    ///      stopped half way and after a finished one, M008 refuses rather than deploying a second set.
    function test_refusesTheNonceAfterAnEarlierDeployment() public {
        M008DeployBillingAudits.Config memory settings = config();
        uint256 n = settings.deploymentNonce;
        bytes memory refusal = bytes(
            string.concat(
                "M008: an M008 deployment already starts at nonce ",
                vm.toString(n),
                "; resume it with BILLING_DEPLOYMENT_NONCE=",
                vm.toString(n)
            )
        );
        vm.prank(owner);
        new AntseedEpochBoundaries(address(gate), address(store));
        settings.deploymentNonce = vm.getNonce(owner);
        vm.expectRevert(refusal);
        script.runWith(settings);

        settings.deploymentNonce = n;
        script.runWith(settings);
        settings.deploymentNonce = vm.getNonce(owner);
        vm.expectRevert(refusal);
        script.runWith(settings);
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M008DeployBillingAudits.Config memory settings = config();
        vm.setNonce(owner, uint64(settings.deploymentNonce + 1));
        vm.expectRevert("M008: deployment nonce changed");
        script.runWith(settings);
    }

    // ── configuration ────────────────────────────────────────────────

    /// @dev The boundaries are immutable and ownerless, so Base mainnet never gets them without a block
    ///      hash store by accident.
    function test_baseMainnetNeedsABlockhashStore() public {
        M008DeployBillingAudits.Config memory settings = config();
        settings.blockhashStore = address(0);
        uint256 clean = vm.snapshotState();
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(0), "fine on other chains");
        vm.revertToState(clean);

        vm.chainId(BASE_MAINNET);
        settings.chainId = BASE_MAINNET;
        vm.expectRevert(
            "M008: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );
        script.runWith(settings);
        settings.allowNoBlockhashStore = true;
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(0));
        vm.revertToState(clean);

        vm.chainId(BASE_MAINNET);
        settings.allowNoBlockhashStore = false;
        settings.blockhashStore = address(store);
        assertEq(script.runWith(settings).boundaries.blockhashStore(), address(store));
    }

    function test_rejectsBadConfig() public {
        M008DeployBillingAudits.Config memory settings = config();
        settings.chainId++;
        vm.expectRevert("M008: wrong chain");
        script.runWith(settings);

        settings = config();
        settings.blockhashStore = address(0xDEAD);
        vm.expectRevert("M008: missing blockhash store");
        script.runWith(settings);

        settings = config();
        settings.sellerPools = address(new MockVerificationSellerPools());
        vm.expectRevert("M008: wrong seller pools");
        script.runWith(settings);

        settings = config();
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        otherGate.setSchedule(1_000_000, 7 days);
        settings.auditorRegistry = address(new AntseedAuditorRegistry(address(otherGate), owner));
        vm.expectRevert("M008: wrong auditor registry gate");
        script.runWith(settings);

        settings = config();
        settings.rewards = address(new AntseedVerificationRewards(address(otherGate), keccak256("other"), owner));
        vm.expectRevert("M008: wrong rewards gate");
        script.runWith(settings);

        settings = config();
        settings.owner = address(0xBAD);
        vm.expectRevert("M008: wrong owner");
        script.runWith(settings);

        settings = config();
        settings.auditors = _auditors(auditor, address(0));
        vm.expectRevert("M008: zero auditor");
        script.runWith(settings);
    }

    function test_rejectsAnOccupiedSlotBeforeDeploying() public {
        address other = address(new MockVerificationModule());
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.guardrails();
        vm.prank(owner);
        verificationRegistry.setModule(2, other, g);
        M008DeployBillingAudits.Config memory settings = config();
        vm.expectRevert("M008: slot 2 already holds a module");
        script.runWith(settings);
        assertEq(vm.getNonce(owner), settings.deploymentNonce);
    }

    function test_rejectsPendingOwnershipTransfer() public {
        M008DeployBillingAudits.Config memory settings = config();
        M008DeployBillingAudits.Deployment memory d = script.runWith(settings);
        vm.prank(owner);
        d.billing.transferOwnership(address(0xCAFE));
        vm.expectRevert("M008: pending ownership transfer");
        script.runWith(settings);
    }

    // ── local chain ──────────────────────────────────────────────────

    /// @dev `DeployLocalFull.deployBillingAuditsWith` finds the core from the verification registry.
    function test_localDeployBillingAudits() public {
        owner = vm.addr(ANVIL_ACCOUNT_0_KEY);
        gate.setCurrentEpoch(EPOCH - 1);
        _deployCore();
        gate.setCurrentEpoch(EPOCH);
        M008DeployBillingAudits.Config memory settings;
        settings.verificationRegistry = address(verificationRegistry);
        settings.deploymentNonce = vm.getNonce(owner);
        M008DeployBillingAudits.Deployment memory d =
            new DeployLocalFull().deployBillingAuditsWith(ANVIL_ACCOUNT_0_KEY, settings);
        _assertSlot(address(d.billing));
        _assertKbfUntouched();
        assertEq(address(d.billing.auditorRegistry()), address(auditorRegistry));
        assertEq(address(d.billing.identityRegistry()), address(identity));
        assertEq(address(d.billing.rewards()), address(rewards));
        assertTrue(rewards.isAudit(address(d.billing)));
    }
}
