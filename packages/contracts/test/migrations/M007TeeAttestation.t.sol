// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedTeeAttestationAudits } from "../../verification/modules/AntseedTeeAttestationAudits.sol";
import { DeployLocalFull } from "../../script/DeployLocalFull.s.sol";
import { M007DeployTeeAttestation } from "../../script/migrations/M007TeeAttestation/DeployTeeAttestation.s.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { MockVerificationUsageAccounting } from "../verification/modules/ActivityTestBase.sol";
import { OwnAudit } from "../verification/modules/OwnAudit.sol";

/// @notice M007 on a core as M006 leaves it: an auditor registry with KBF auditors, and a registry whose slot 0 is
///         taken (a mock stands in for KBF, which M007 never reads).
contract M007TeeAttestationTest is Test {
    uint256 private constant ANVIL_ACCOUNT_0_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 private constant EPOCH = 3;

    M007DeployTeeAttestation private script;
    AntseedRegistry private registry;
    MockERC8004Registry private identity;
    MockVerificationEmissionsGate private gate;
    MockVerificationUsageAccounting private accounting;
    AntseedAuditorRegistry private auditorRegistry;
    AntseedVerificationRegistry private verificationRegistry;
    MockVerificationModule private kbf;
    address private owner = address(0xA11CE);
    address private kbfAuditor = address(0xB0B);
    address private teeAuditor = address(0xB0B2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setSchedule(1_000_000, 7 days);
        gate.setCurrentEpoch(EPOCH);
        accounting = new MockVerificationUsageAccounting(address(new MockVerificationSellerPools()));
        registry = new AntseedRegistry();
        identity = new MockERC8004Registry();
        registry.setIdentityRegistry(address(identity));
        script = new M007DeployTeeAttestation();
        _deployCore();
    }

    function _deployCore() private {
        vm.startPrank(owner);
        auditorRegistry = new AntseedAuditorRegistry(address(gate), owner);
        verificationRegistry = new AntseedVerificationRegistry(address(gate), address(accounting), owner);
        kbf = new MockVerificationModule();
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.maxSellerBonusBps = 2_000;
        g.maxBuyerBonusBps = 2_000;
        verificationRegistry.setModule(0, address(kbf), g);
        auditorRegistry.setAuditorRoles(kbfAuditor, auditorRegistry.ROLE_KBF());
        vm.stopPrank();
    }

    function config() private view returns (M007DeployTeeAttestation.Config memory c) {
        c.chainId = block.chainid;
        c.registry = address(registry);
        c.identityRegistry = address(identity);
        c.auditorRegistry = address(auditorRegistry);
        c.verificationRegistry = address(verificationRegistry);
        c.owner = owner;
        c.deploymentNonce = vm.getNonce(owner);
        c.teeSlot = script.defaultGuardrails();
    }

    function _withAuditors(M007DeployTeeAttestation.Config memory c) private view {
        c.auditors = new address[](2);
        c.auditors[0] = kbfAuditor;
        c.auditors[1] = teeAuditor;
    }

    function _assertBonusOnlySlot(AntseedTeeAttestationAudits tee) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = verificationRegistry.moduleSlot(1);
        assertEq(s.module, address(tee), "slot module");
        assertEq(verificationRegistry.moduleSlotPlusOne(address(tee)), 2, "moduleSlotPlusOne");
        assertTrue(s.enabled, "enabled");
        assertFalse(s.canRevokeBonuses, "canRevokeBonuses");
        assertEq(s.minSellerCapBps, 10_000, "minSellerCapBps");
        assertEq(s.minBuyerCapBps, 10_000, "minBuyerCapBps");
        assertEq(s.maxSellerBonusBps, 2_500, "maxSellerBonusBps");
        assertEq(s.maxBuyerBonusBps, 2_500, "maxBuyerBonusBps");
    }

    function test_deploysWiresAndRepeatsAsANoOp() public {
        M007DeployTeeAttestation.Config memory settings = config();
        AntseedTeeAttestationAudits tee = script.runWith(settings);
        assertEq(address(tee), vm.computeCreateAddress(owner, settings.deploymentNonce));
        assertEq(vm.getNonce(owner), settings.deploymentNonce + 2, "one create, one slot");
        assertEq(address(tee.auditorRegistry()), address(auditorRegistry));
        assertEq(address(tee.identityRegistry()), address(identity));
        assertEq(tee.emissionsGate(), address(gate));
        assertEq(tee.owner(), owner);
        _assertBonusOnlySlot(tee);

        assertEq(verificationRegistry.moduleSlot(0).module, address(kbf), "KBF keeps its slot");
        assertEq(verificationRegistry.enabledSlotsMask(), 3, "slots 0 and 1");
        assertEq(auditorRegistry.auditorCount(), 1, "no auditors by default");
        assertEq(auditorRegistry.roles(kbfAuditor), auditorRegistry.ROLE_KBF());
        assertFalse(verificationRegistry.policyActive(), "M007 never turns the points policy on");

        uint64 nonce = vm.getNonce(owner);
        vm.recordLogs();
        assertEq(address(script.runWith(settings)), address(tee));
        assertEq(vm.getRecordedLogs().length, 0, "nothing is sent again");
        assertEq(vm.getNonce(owner), nonce);
    }

    /// @dev The whole path: two bootstrapped auditors confirm FULL_STACK and the registry gives +25%,
    ///      beside a KBF cut the TEE slot neither lifts nor deepens.
    function test_deployedModuleGivesItsBonus() public {
        M007DeployTeeAttestation.Config memory settings = config();
        _withAuditors(settings);
        AntseedTeeAttestationAudits tee = script.runWith(settings);
        address sellerOwner = address(0x0A11);
        vm.prank(sellerOwner);
        uint256 agentId = identity.register();
        for (uint256 i; i < 2; ++i) {
            vm.prank(settings.auditors[i]);
            tee.submitTeeAttestations(
                OwnAudit.tee(
                    EPOCH,
                    0,
                    agentId,
                    sellerOwner,
                    AntseedTeeAttestationAudits.TeeLevel.FULL_STACK,
                    keccak256("example-image"),
                    keccak256("evidence")
                )
            );
        }
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        assertEq(sellerBps, 12_500);
        assertEq(buyerBps, 12_500);
        kbf.setLive(9_600, 9_600, 0, 1);
        (sellerBps, buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        assertEq(sellerBps, 12_000);
        assertEq(buyerBps, 12_000);
    }

    /// @dev The optional variables, read through `withEnvOptions`. `run()` is left to the runner: the
    ///      required names are shared with M006's test, and the environment with every test running now.
    function test_environmentOptions() public {
        M007DeployTeeAttestation.Config memory c = script.withEnvOptions(config());
        assertTrue(c.teeSlot.enabled);
        assertFalse(c.teeSlot.canRevokeBonuses);
        assertEq(c.teeSlot.minSellerCapBps, 10_000);
        assertEq(c.teeSlot.minBuyerCapBps, 10_000);
        assertEq(c.teeSlot.maxSellerBonusBps, 2_500);
        assertEq(c.teeSlot.maxBuyerBonusBps, 2_500);
        assertEq(c.auditors.length, 0);
        assertEq(c.bootstrapRevocationNonce, 0);

        vm.setEnv("TEE_SLOT_ENABLED", "false");
        vm.setEnv("TEE_SLOT_MAX_SELLER_BONUS_BPS", "1500");
        vm.setEnv("TEE_AUDITORS", string.concat(vm.toString(kbfAuditor), ",", vm.toString(teeAuditor)));
        vm.setEnv("TEE_BOOTSTRAP_REVOCATION_NONCE", "4");
        c = script.withEnvOptions(config());
        assertFalse(c.teeSlot.enabled);
        assertEq(c.teeSlot.maxSellerBonusBps, 1_500);
        assertEq(c.teeSlot.maxBuyerBonusBps, 2_500, "unset fields keep their default");
        assertEq(c.auditors.length, 2);
        assertEq(c.auditors[1], teeAuditor);
        assertEq(c.bootstrapRevocationNonce, 4);

        vm.setEnv("TEE_SLOT_MIN_BUYER_CAP_BPS", "9999");
        c = script.withEnvOptions(config());
        vm.expectRevert("M007: the TEE slot must not cut points");
        script.runWith(c);
    }

    // ── auditors ─────────────────────────────────────────────────────

    function test_grantsTheRoleWithoutRemovingOthers() public {
        M007DeployTeeAttestation.Config memory settings = config();
        _withAuditors(settings);
        script.runWith(settings);
        uint32 roleTee = auditorRegistry.ROLE_TEE_ATTESTATION();
        assertEq(auditorRegistry.roles(kbfAuditor), auditorRegistry.ROLE_KBF() | roleTee, "keeps ROLE_KBF");
        assertEq(auditorRegistry.roles(teeAuditor), roleTee);
        assertEq(auditorRegistry.revocationNonce(), 0, "no role was removed");

        // The owner grants more afterwards: a re-run keeps it and sends nothing.
        vm.startPrank(owner);
        auditorRegistry.setAuditorRoles(teeAuditor, roleTee | auditorRegistry.ROLE_KBF());
        vm.stopPrank();
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce);
        assertEq(auditorRegistry.roles(teeAuditor), roleTee | auditorRegistry.ROLE_KBF());
    }

    function test_rerunNeverReapprovesARevokedAuditor() public {
        M007DeployTeeAttestation.Config memory settings = config();
        _withAuditors(settings);
        script.runWith(settings);
        vm.startPrank(owner);
        auditorRegistry.setAuditorRoles(teeAuditor, 0);
        auditorRegistry.setAuditorRoles(kbfAuditor, auditorRegistry.ROLE_KBF());
        vm.stopPrank();
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce, "nothing is sent");
        assertEq(auditorRegistry.roles(teeAuditor), 0);
        assertEq(auditorRegistry.roles(kbfAuditor), auditorRegistry.ROLE_KBF());
    }

    /// @dev An auditor registry that already revoked somebody before M007: by default no role is granted; with the
    ///      nonce found at the first run, the named auditors are, until the next revocation.
    function test_bootstrapOnAnAuditorRegistryWithEarlierRevocations() public {
        vm.startPrank(owner);
        auditorRegistry.setAuditorRoles(address(0xDEAD), 1);
        auditorRegistry.setAuditorRoles(address(0xDEAD), 0);
        vm.stopPrank();
        assertEq(auditorRegistry.revocationNonce(), 1);
        M007DeployTeeAttestation.Config memory settings = config();
        _withAuditors(settings);
        uint256 clean = vm.snapshotState();
        script.runWith(settings);
        assertEq(auditorRegistry.roles(teeAuditor), 0, "skipped after a revocation");

        vm.revertToState(clean);
        settings.bootstrapRevocationNonce = 1;
        script.runWith(settings);
        assertEq(auditorRegistry.roles(teeAuditor), auditorRegistry.ROLE_TEE_ATTESTATION());
        vm.prank(owner);
        auditorRegistry.setAuditorRoles(teeAuditor, 0);
        script.runWith(settings);
        assertEq(auditorRegistry.roles(teeAuditor), 0, "stays revoked");
    }

    // ── resume ───────────────────────────────────────────────────────

    /// @dev Every way a broadcast can stop between its transactions resumes to the same state.
    function test_resumesBetweenSteps() public {
        M007DeployTeeAttestation.Config memory settings = config();
        _withAuditors(settings);
        uint32 roleTee = auditorRegistry.ROLE_TEE_ATTESTATION();
        uint256 clean = vm.snapshotState();
        for (uint256 done; done < 3; ++done) {
            vm.startPrank(owner);
            AntseedTeeAttestationAudits deployed = new AntseedTeeAttestationAudits(
                address(auditorRegistry), address(identity), owner
            );
            if (done > 0) verificationRegistry.setModule(1, address(deployed), settings.teeSlot);
            if (done > 1) auditorRegistry.setAuditorRoles(kbfAuditor, 1 | roleTee);
            vm.stopPrank();
            AntseedTeeAttestationAudits tee = script.runWith(settings);
            assertEq(address(tee), address(deployed));
            _assertBonusOnlySlot(tee);
            assertEq(auditorRegistry.roles(kbfAuditor), 1 | roleTee);
            assertEq(auditorRegistry.roles(teeAuditor), roleTee);
            assertEq(vm.getNonce(owner), settings.deploymentNonce + 4, "nothing sent twice");
            vm.revertToState(clean);
        }
    }

    function test_rerunKeepsWhatTheOwnerChanged() public {
        M007DeployTeeAttestation.Config memory settings = config();
        AntseedTeeAttestationAudits tee = script.runWith(settings);
        AntseedVerificationRegistry.ModuleGuardrails memory g = script.defaultGuardrails();
        g.enabled = false;
        g.maxSellerBonusBps = 1_000;
        vm.prank(owner);
        verificationRegistry.setModule(1, address(tee), g);
        uint64 nonce = vm.getNonce(owner);
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce);
        assertFalse(verificationRegistry.moduleSlot(1).enabled, "a disabled slot stays disabled");
        assertEq(verificationRegistry.moduleSlot(1).maxSellerBonusBps, 1_000);

        // Guardrails that would let the slot cut points are never confirmed.
        g.minSellerCapBps = 9_999;
        vm.prank(owner);
        verificationRegistry.setModule(1, address(tee), g);
        vm.expectRevert("M007: slot 1 is no longer bonus-only");
        script.runWith(settings);
    }

    function test_refusesTheNonceAfterAnEarlierDeployment() public {
        M007DeployTeeAttestation.Config memory settings = config();
        string memory n = vm.toString(settings.deploymentNonce);
        vm.prank(owner);
        new AntseedTeeAttestationAudits(address(auditorRegistry), address(identity), owner);
        bytes memory refusal = bytes(
            string.concat(
                "M007: an M007 deployment already exists at nonce ", n, "; resume it with TEE_DEPLOYMENT_NONCE=", n
            )
        );
        M007DeployTeeAttestation.Config memory later = config();
        vm.expectRevert(refusal);
        script.runWith(later);

        script.runWith(settings);
        later = config();
        vm.expectRevert(refusal);
        script.runWith(later);

        // Past the lookback, the occupied slot refuses it.
        vm.setNonce(owner, uint64(settings.deploymentNonce + 100));
        later = config();
        vm.expectRevert("M007: slot 1 already holds a module");
        script.runWith(later);
    }

    function test_refusesASlotTakenByAnotherModule() public {
        M007DeployTeeAttestation.Config memory settings = config();
        address other = address(new MockVerificationModule());
        vm.prank(owner);
        verificationRegistry.setModule(1, other, settings.teeSlot);
        settings = config();
        vm.expectRevert("M007: slot 1 already holds a module");
        script.runWith(settings);
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M007DeployTeeAttestation.Config memory settings = config();
        vm.setNonce(owner, uint64(settings.deploymentNonce + 1));
        vm.expectRevert("M007: deployment nonce changed");
        script.runWith(settings);
    }

    function test_rejectsPendingOwnershipTransfer() public {
        M007DeployTeeAttestation.Config memory settings = config();
        AntseedTeeAttestationAudits tee = script.runWith(settings);
        vm.prank(owner);
        tee.transferOwnership(address(0xCAFE));
        vm.expectRevert("M007: pending ownership transfer");
        script.runWith(settings);
    }

    // ── config ───────────────────────────────────────────────────────

    /// @dev No setting gives the TEE slot a way to cut points or revoke bonuses.
    function testFuzz_refusesASlotThatCanCut(uint16 sellerFloor, uint16 buyerFloor, bool canRevoke) public {
        sellerFloor = uint16(bound(sellerFloor, 0, 10_000));
        buyerFloor = uint16(bound(buyerFloor, 0, 10_000));
        vm.assume(sellerFloor != 10_000 || buyerFloor != 10_000 || canRevoke);
        M007DeployTeeAttestation.Config memory settings = config();
        settings.teeSlot.minSellerCapBps = sellerFloor;
        settings.teeSlot.minBuyerCapBps = buyerFloor;
        settings.teeSlot.canRevokeBonuses = canRevoke;
        uint64 nonce = vm.getNonce(owner);
        vm.expectRevert(
            sellerFloor != 10_000 || buyerFloor != 10_000
                ? bytes("M007: the TEE slot must not cut points")
                : bytes("M007: the TEE slot must not revoke bonuses")
        );
        script.runWith(settings);
        assertEq(vm.getNonce(owner), nonce);
    }

    function test_rejectsBadConfig() public {
        M007DeployTeeAttestation.Config memory settings = config();
        settings.chainId++;
        vm.expectRevert("M007: wrong chain");
        script.runWith(settings);

        settings = config();
        settings.identityRegistry = address(new MockERC8004Registry());
        vm.expectRevert("M007: wrong identity registry");
        script.runWith(settings);

        settings = config();
        settings.auditorRegistry = address(0x1234);
        vm.expectRevert("M007: missing auditor registry; run M006 first");
        script.runWith(settings);

        settings = config();
        settings.verificationRegistry = address(0x1234);
        vm.expectRevert("M007: missing verification registry; run M006 first");
        script.runWith(settings);

        settings = config();
        settings.auditorRegistry = address(new AntseedAuditorRegistry(address(new MockVerificationEmissionsGate()), owner));
        vm.expectRevert("M007: auditor and verification registry gates differ");
        script.runWith(settings);

        settings = config();
        settings.teeSlot.maxBuyerBonusBps = 10_001;
        vm.expectRevert("M007: slot bonus above 10000");
        script.runWith(settings);

        settings = config();
        settings.auditors = new address[](1);
        vm.expectRevert("M007: zero auditor");
        script.runWith(settings);

        settings = config();
        settings.owner = address(0xD00D);
        vm.expectRevert("M007: owner does not own the verification registry");
        script.runWith(settings);

        settings = config();
        _withAuditors(settings);
        AntseedAuditorRegistry foreign = new AntseedAuditorRegistry(address(gate), address(this));
        settings.auditorRegistry = address(foreign);
        vm.expectRevert("M007: owner does not own the auditor registry");
        script.runWith(settings);
    }

    // ── local chain ──────────────────────────────────────────────────

    /// @dev `DeployLocalFull.deployTeeAttestation` adds the module with M007's own guardrails, once.
    function test_localDeployTeeAttestation() public {
        owner = vm.addr(ANVIL_ACCOUNT_0_KEY);
        _deployCore();
        DeployLocalFull local = new DeployLocalFull();
        AntseedTeeAttestationAudits tee = local.deployTeeAttestationWith(
            ANVIL_ACCOUNT_0_KEY, address(auditorRegistry), address(verificationRegistry), address(identity)
        );
        _assertBonusOnlySlot(tee);
        assertEq(tee.owner(), owner);
        assertEq(address(tee.auditorRegistry()), address(auditorRegistry));

        uint64 nonce = vm.getNonce(owner);
        AntseedTeeAttestationAudits again = local.deployTeeAttestationWith(
            ANVIL_ACCOUNT_0_KEY, address(auditorRegistry), address(verificationRegistry), address(identity)
        );
        assertEq(address(again), address(tee));
        assertEq(vm.getNonce(owner), nonce, "a second run changes nothing");
    }
}
