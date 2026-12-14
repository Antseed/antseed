// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedAuditorRoster } from "../../verification/AntseedAuditorRoster.sol";
import { MockAuditorBackend } from "../mocks/MockAuditorBackend.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";

/// @notice The registry facade: it holds no auditors and forwards every read to the roster in charge
///         of the epoch asked about. The roster's own rules are `AntseedAuditorRosterTest`.
contract AntseedAuditorRegistryTest is Test {
    uint256 private constant EPOCH = 10;

    MockVerificationEmissionsGate private gate;
    AntseedAuditorRoster private roster;
    AntseedAuditorRegistry private registry;
    uint32 private kbf;
    uint32 private billing;
    uint32 private witness;

    address private auditor = address(0xA0D1);
    address private other = address(0xA0D2);

    function setUp() public {
        gate = new MockVerificationEmissionsGate();
        gate.setCurrentEpoch(EPOCH);
        roster = new AntseedAuditorRoster(address(gate), address(this));
        registry = new AntseedAuditorRegistry(address(gate), address(roster), address(this));
        kbf = registry.ROLE_KBF();
        billing = registry.ROLE_BILLING();
        witness = registry.ROLE_STATE_WITNESS();
    }

    function _backend() private returns (MockAuditorBackend v2) {
        v2 = new MockAuditorBackend(address(gate));
    }

    // ── construction ─────────────────────────────────────────────────

    function test_roleConstantsMatchTheRoster() public view {
        assertEq(kbf, roster.ROLE_KBF());
        assertEq(witness, roster.ROLE_STATE_WITNESS());
        assertEq(registry.ROLE_FRAUD_PROVER(), roster.ROLE_FRAUD_PROVER());
        assertEq(registry.ROLE_TEE_ATTESTATION(), roster.ROLE_TEE_ATTESTATION());
        assertEq(billing, roster.ROLE_BILLING());
        assertEq(registry.currentEpoch(), EPOCH);
        assertEq(address(registry.emissionsGate()), address(gate));
    }

    /// @dev The first roster serves every epoch, from 0 on, until a switch.
    function test_constructor_firstRosterServesEveryEpoch() public {
        vm.expectEmit(true, false, false, true);
        emit AntseedAuditorRegistry.BackendSet(address(roster), 0);
        AntseedAuditorRegistry fresh = new AntseedAuditorRegistry(address(gate), address(roster), address(this));
        assertEq(fresh.backendAt(0), address(roster));
        assertEq(fresh.backendAt(EPOCH), address(roster));
        assertEq(fresh.backendAt(type(uint256).max), address(roster));
        assertEq(fresh.owner(), address(this));
    }

    function test_constructor_validation() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(0x1234), address(roster), address(this));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(gate), address(0), address(this));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        new AntseedAuditorRegistry(address(gate), address(0xE0A), address(this));
        AntseedAuditorRoster foreign = new AntseedAuditorRoster(address(new MockVerificationEmissionsGate()), address(this));
        vm.expectRevert(AntseedAuditorRegistry.GateMismatch.selector);
        new AntseedAuditorRegistry(address(gate), address(foreign), address(this));
    }

    // ── forwarding ───────────────────────────────────────────────────

    /// @dev Every read answers what the roster answers, and roster writes show at once.
    function test_forwardsEveryReadToTheRoster() public {
        address cold = address(0xC01D);
        address third = address(0xA0D3);
        roster.setAuditorRoles(auditor, kbf | billing);
        roster.setAuditorRoles(other, billing);
        roster.setAuditorRoles(third, witness);
        vm.prank(auditor);
        roster.setAuditorPayout(auditor, cold);
        vm.prank(auditor);
        roster.setAuditorProfile("Example Auditor", "", "https://example.com");

        assertEq(registry.rolesAt(auditor, EPOCH), kbf | billing);
        assertTrue(registry.hasRoleAt(auditor, EPOCH, kbf | billing));
        assertFalse(registry.hasRoleAt(auditor, EPOCH, kbf | witness));
        assertTrue(registry.canActAt(other, EPOCH, billing));
        assertFalse(registry.canActAt(other, EPOCH, kbf));
        assertFalse(registry.canActAt(auditor, EPOCH, 0));
        address[] memory list = registry.rosterAt(EPOCH, billing);
        assertEq(list.length, 2);
        assertEq(list[0], auditor);
        assertEq(list[1], other);
        assertEq(registry.actorsAt(EPOCH, witness).length, 1);
        assertEq(registry.payoutOf(auditor), auditor, "a payout change applies from the next epoch");
        assertEq(registry.payoutOfAt(auditor, EPOCH + 1), cold);
        assertEq(registry.payoutOfAt(other, EPOCH), other);
        assertEq(registry.auditorProfile(auditor).name, "Example Auditor");
        assertEq(registry.auditorProfile(auditor).url, "https://example.com");

        assertEq(registry.revocationNonce(), 0);
        roster.setAuditorRoles(auditor, kbf);
        assertEq(registry.revocationNonce(), 1, "the first roster's nonce, with no offset");
        assertEq(registry.revocationNonceAt(EPOCH), roster.revocationNonceAt(EPOCH));
        assertFalse(registry.canActAt(auditor, EPOCH, billing), "a removal shows at once");
    }

    /// @dev The registry has no writes of its own: roles, payouts and profiles live on the roster.
    function test_registryHoldsNoAuditors() public {
        (bool ok,) = address(registry).call(abi.encodeWithSignature("setAuditorRoles(address,uint32)", auditor, kbf));
        assertFalse(ok);
        (ok,) = address(registry).call(abi.encodeWithSignature("setAuditorPayout(address,address)", auditor, other));
        assertFalse(ok);
        (ok,) = address(registry).call(abi.encodeWithSignature("roles(address)", auditor));
        assertFalse(ok);
    }

    // ── backend ──────────────────────────────────────────────────────

    function test_backend_validation() public {
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBackend(address(registry));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBackend(address(0));
        vm.expectRevert(AntseedAuditorRegistry.InvalidAddress.selector);
        registry.setBackend(address(0xE0A));
        MockAuditorBackend foreign = new MockAuditorBackend(address(new MockVerificationEmissionsGate()));
        vm.expectRevert(AntseedAuditorRegistry.GateMismatch.selector);
        registry.setBackend(address(foreign));
        MockAuditorBackend v2 = _backend();
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH + 1), address(roster));
    }

    /// @dev A backend serves every epoch-scoped read from the next epoch on; the running epoch, and
    ///      reads about it later (grace reports), stay on the roster it started with.
    function test_backend_appliesFromTheNextEpochOnly() public {
        address enclaveA = address(0xE1);
        address enclaveB = address(0xE2);
        address cold = address(0xC01D);
        roster.setAuditorRoles(auditor, kbf | billing);
        vm.prank(auditor);
        roster.setAuditorProfile("Example Auditor", "", "");
        MockAuditorBackend v2 = _backend();
        v2.setRoles(enclaveA, billing);
        v2.setRoles(enclaveB, billing);
        v2.setPayout(enclaveA, cold);
        v2.setPayout(enclaveB, cold);
        v2.setNonce(7);
        v2.setProfile(enclaveA, "Example Enclave");

        vm.expectEmit(true, false, false, true, address(registry));
        emit AntseedAuditorRegistry.BackendSet(address(v2), EPOCH + 1);
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH), address(roster));
        assertEq(registry.backendAt(EPOCH + 1), address(v2));
        assertEq(registry.backendAt(type(uint256).max), address(v2));

        // The running epoch stays on the first roster.
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        assertFalse(registry.canActAt(enclaveA, EPOCH, billing));
        assertEq(registry.payoutOfAt(enclaveA, EPOCH), enclaveA);
        assertEq(registry.revocationNonce(), 0);
        assertEq(registry.auditorProfile(auditor).name, "Example Auditor");

        // The next epoch reads the backend.
        uint256 next = EPOCH + 1;
        assertFalse(registry.canActAt(auditor, next, kbf));
        assertTrue(registry.canActAt(enclaveA, next, billing));
        assertTrue(registry.hasRoleAt(enclaveB, next, billing));
        assertEq(registry.rolesAt(enclaveA, next), billing);
        assertEq(registry.payoutOfAt(enclaveA, next), cold);
        assertEq(registry.payoutOfAt(enclaveB, next), cold, "two keys, one recipient");
        address[] memory list = registry.rosterAt(next, billing);
        assertEq(list.length, 2);
        assertEq(list[0], enclaveA);
        assertEq(registry.actorsAt(next, billing).length, 2);
        assertEq(registry.revocationNonceAt(next), (next << 128) + 7);

        gate.setCurrentEpoch(next);
        assertEq(registry.revocationNonce(), (next << 128) + 7);
        assertEq(registry.payoutOf(enclaveA), cold);
        assertEq(registry.auditorProfile(enclaveA).name, "Example Enclave");
        assertEq(bytes(registry.auditorProfile(auditor).name).length, 0);
        // Reads about the previous epoch still go to the first roster, live.
        assertTrue(registry.canActAt(auditor, EPOCH, kbf));
        assertEq(registry.rosterAt(EPOCH, billing).length, 1);
        assertEq(registry.revocationNonceAt(EPOCH), 0);
        roster.setAuditorRoles(auditor, kbf);
        assertEq(registry.revocationNonceAt(EPOCH), 1, "a revocation on the first roster still drops its pending reports");
        assertFalse(registry.canActAt(auditor, EPOCH, billing));
        assertEq(registry.revocationNonceAt(next), (next << 128) + 7, "and never touches the backend's");
    }

    /// @dev Backends chain, the first roster can be set again (rollback), a second switch in one
    ///      epoch replaces the first, and the revocation nonce never moves backwards across a switch.
    function test_backend_chainsAndRollsBack() public {
        roster.setAuditorRoles(auditor, kbf);
        roster.setAuditorRoles(auditor, 0);
        roster.setAuditorRoles(auditor, kbf);
        assertEq(registry.revocationNonceAt(EPOCH), 1);
        MockAuditorBackend v2 = _backend();
        MockAuditorBackend v3 = _backend();
        v2.setNonce(50);
        v2.setRoles(other, kbf);
        registry.setBackend(address(v3));
        registry.setBackend(address(v2));
        assertEq(registry.backendAt(EPOCH + 1), address(v2), "the later call in one epoch wins");

        gate.setCurrentEpoch(EPOCH + 1);
        registry.setBackend(address(v3));
        gate.setCurrentEpoch(EPOCH + 2);
        registry.setBackend(address(roster));
        assertEq(registry.backendAt(EPOCH), address(roster));
        assertEq(registry.backendAt(EPOCH + 1), address(v2));
        assertEq(registry.backendAt(EPOCH + 2), address(v3));
        assertEq(registry.backendAt(EPOCH + 3), address(roster));
        assertTrue(registry.canActAt(other, EPOCH + 1, kbf));
        assertFalse(registry.canActAt(other, EPOCH + 2, kbf));
        assertTrue(registry.canActAt(auditor, EPOCH + 3, kbf), "back on the first roster, its roles intact");

        uint256 n0 = registry.revocationNonceAt(EPOCH);
        uint256 n1 = registry.revocationNonceAt(EPOCH + 1);
        uint256 n2 = registry.revocationNonceAt(EPOCH + 2);
        uint256 n3 = registry.revocationNonceAt(EPOCH + 3);
        assertTrue(n0 < n1 && n1 < n2 && n2 < n3, "never backwards, though v3 reports 0 after v2's 50");
        assertEq(n3, ((EPOCH + 3) << 128) + 1, "the first roster again, offset by the epoch it returns in");
    }

    /// @dev The interface every roster implements is the one the registry exposes.
    function test_rosterAndRegistryShareTheInterface() public view {
        IAntseedAuditorRegistry asRoster = IAntseedAuditorRegistry(address(roster));
        IAntseedAuditorRegistry asRegistry = IAntseedAuditorRegistry(address(registry));
        assertEq(asRoster.currentEpoch(), asRegistry.currentEpoch());
        assertEq(asRoster.payoutOfAt(auditor, EPOCH), asRegistry.payoutOfAt(auditor, EPOCH));
    }
}
