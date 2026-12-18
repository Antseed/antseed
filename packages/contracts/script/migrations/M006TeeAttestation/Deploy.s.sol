// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { IAntseedRegistry } from "../../../interfaces/IAntseedRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";

/// @notice M006: adds TEE attestation audits to the V2 verification core that M005 deployed. From
///         `VERIFICATION_OWNER` at `TEE_DEPLOYMENT_NONCE` (N), one create:
///         N   `AntseedTeeAttestationAudits(auditorRegistry, verificationRegistry, identityRegistry, owner)`
///         then, in the same broadcast, the module in slot 2 of the verification registry and the TEE role
///         for the auditors in `TEE_AUDITORS`. It changes nothing else M005 set up: KBF keeps its slot,
///         and an auditor keeps the roles it has (`roles | ROLE_TEE_ATTESTATION`).
///         The slot is bonus-only: both cap floors are 10,000 and it never revokes bonuses, so TEE audits
///         never cut points. Any other value is refused.
///         Resumable with the ORIGINAL N: a module already at the predicted address is not deployed again,
///         and a nonce just past an earlier M006 deployment, or a slot 2 that already holds a module, is
///         refused. Only an empty slot is set. Roles are granted only while the auditor registry's `revocationNonce`
///         is still `TEE_BOOTSTRAP_REVOCATION_NONCE` (0 by default; the runner pins the value it found at
///         the first run), so a re-run never gives a revoked auditor its role back.
contract M006DeployTeeAttestation is Script {
    /// @notice How many nonces before N are searched for an earlier M006 deployment.
    uint256 public constant EARLIER_DEPLOYMENT_LOOKBACK = 64;
    uint256 public constant BPS = 10_000;
    uint8 public constant TEE_SLOT = 2;
    uint16 public constant DEFAULT_MAX_BONUS_BPS = 2_500;

    struct Config {
        uint256 chainId;
        address registry;
        address identityRegistry;
        address auditorRegistry;
        address verificationRegistry;
        address owner;
        uint256 deploymentNonce;
        AntseedVerificationRegistry.ModuleGuardrails teeSlot;
        address[] auditors;
        /// @dev Roles are granted only while the auditor registry's `revocationNonce` is this.
        uint256 bootstrapRevocationNonce;
    }

    function run() external returns (AntseedTeeAttestationAudits) {
        Config memory config;
        config.chainId = vm.envUint("EXPECTED_CHAIN_ID");
        config.registry = vm.envAddress("ANTSEED_REGISTRY");
        config.identityRegistry = vm.envAddress("EXPECTED_IDENTITY_REGISTRY");
        config.auditorRegistry = vm.envAddress("AUDITOR_REGISTRY");
        config.verificationRegistry = vm.envAddress("VERIFICATION_REGISTRY");
        config.owner = vm.envAddress("VERIFICATION_OWNER");
        config.deploymentNonce = vm.envUint("TEE_DEPLOYMENT_NONCE");
        return runWith(withEnvOptions(config));
    }

    /// @notice `config` with every optional setting read from the environment, or its default.
    function withEnvOptions(Config memory config) public view returns (Config memory) {
        AntseedVerificationRegistry.ModuleGuardrails memory g = defaultGuardrails();
        g.enabled = vm.envOr("TEE_SLOT_ENABLED", g.enabled);
        g.canRevokeBonuses = vm.envOr("TEE_SLOT_CAN_REVOKE_BONUSES", g.canRevokeBonuses);
        g.minSellerCapBps = _envBps("TEE_SLOT_MIN_SELLER_CAP_BPS", g.minSellerCapBps);
        g.minBuyerCapBps = _envBps("TEE_SLOT_MIN_BUYER_CAP_BPS", g.minBuyerCapBps);
        g.maxSellerBonusBps = _envBps("TEE_SLOT_MAX_SELLER_BONUS_BPS", g.maxSellerBonusBps);
        g.maxBuyerBonusBps = _envBps("TEE_SLOT_MAX_BUYER_BONUS_BPS", g.maxBuyerBonusBps);
        config.teeSlot = g;
        config.auditors = vm.envOr("TEE_AUDITORS", ",", new address[](0));
        config.bootstrapRevocationNonce = vm.envOr("TEE_BOOTSTRAP_REVOCATION_NONCE", uint256(0));
        return config;
    }

    /// @notice The TEE slot's default guardrails: never a cut, never a bonus revocation, at most +25%.
    function defaultGuardrails() public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minSellerCapBps = uint16(BPS);
        g.minBuyerCapBps = uint16(BPS);
        g.maxSellerBonusBps = DEFAULT_MAX_BONUS_BPS;
        g.maxBuyerBonusBps = DEFAULT_MAX_BONUS_BPS;
    }

    /// @notice The CREATE address M006 deploys to.
    function predict(Config memory config) public pure returns (address) {
        return vm.computeCreateAddress(config.owner, config.deploymentNonce);
    }

    function runWith(Config memory config) public returns (AntseedTeeAttestationAudits tee) {
        _validate(config);
        AntseedVerificationRegistry registry = AntseedVerificationRegistry(config.verificationRegistry);
        AntseedAuditorRegistry auditorRegistry = AntseedAuditorRegistry(config.auditorRegistry);
        address predicted = predict(config);
        tee = AntseedTeeAttestationAudits(predicted);
        bool deploy = predicted.code.length == 0;
        if (deploy) {
            _rejectEarlierDeployment(config, registry.emissionsGate());
            require(registry.moduleSlot(TEE_SLOT).module == address(0), "M006: slot 2 already holds a module");
        }
        console2.log("M006 owner:", config.owner);
        console2.log("M006 deployment nonce N:", config.deploymentNonce);
        console2.log(
            string.concat("M006 N AntseedTeeAttestationAudits ", vm.toString(predicted)),
            deploy ? "(to deploy)" : "(deployed)"
        );

        vm.startBroadcast(config.owner);
        if (deploy) {
            require(vm.getNonce(config.owner) == config.deploymentNonce, "M006: deployment nonce changed");
            AntseedTeeAttestationAudits created = new AntseedTeeAttestationAudits(
                config.auditorRegistry, config.verificationRegistry, config.identityRegistry, config.owner
            );
            require(address(created) == predicted, "M006: unexpected address");
        }
        _setSlot(registry, predicted, config.teeSlot);
        _grantRoles(config, auditorRegistry);
        vm.stopBroadcast();

        _check(config, tee);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WIRING
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Only an empty slot is set. A slot that holds a module was set by an earlier run or by the
    ///      owner, and its guardrails are left as they are.
    function _setSlot(
        AntseedVerificationRegistry registry,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private {
        address current = registry.moduleSlot(TEE_SLOT).module;
        string memory action;
        if (current == address(0)) {
            registry.setModule(TEE_SLOT, module, g);
            require(_slotMatches(registry.moduleSlot(TEE_SLOT), module, g), "M006: slot not set");
            action = "set";
        } else if (_slotMatches(registry.moduleSlot(TEE_SLOT), module, g)) {
            action = "in place";
        } else {
            action = current == module ? "kept (changed after the deployment)" : "kept (holds another module)";
        }
        _logSlot(registry.moduleSlot(TEE_SLOT), action);
    }

    /// @dev Adds the TEE role to the roles each auditor already has, only while no auditor has lost a role
    ///      since the first run.
    function _grantRoles(Config memory config, AntseedAuditorRegistry auditorRegistry) private {
        if (config.auditors.length == 0) return;
        if (auditorRegistry.revocationNonce() != config.bootstrapRevocationNonce) {
            console2.log("M006 auditors: bootstrap grants skipped after a revocation");
            return;
        }
        uint32 roleTee = auditorRegistry.ROLE_TEE_ATTESTATION();
        for (uint256 i; i < config.auditors.length; ++i) {
            address auditor = config.auditors[i];
            uint32 roles = auditorRegistry.roles(auditor);
            if (roles & roleTee != 0) {
                console2.log("M006 auditor kept, roles:", auditor, uint256(roles));
                continue;
            }
            auditorRegistry.setAuditorRoles(auditor, roles | roleTee);
            console2.log("M006 auditor approved, roles:", auditor, uint256(roles | roleTee));
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _check(Config memory config, AntseedTeeAttestationAudits tee) private view {
        AntseedVerificationRegistry registry = AntseedVerificationRegistry(config.verificationRegistry);
        require(address(tee.auditorRegistry()) == config.auditorRegistry, "M006: wrong auditor registry");
        require(address(tee.verificationRegistry()) == config.verificationRegistry, "M006: wrong verification registry");
        require(address(tee.identityRegistry()) == config.identityRegistry, "M006: wrong module identity registry");
        require(tee.emissionsGate() == registry.emissionsGate(), "M006: wrong gate");
        require(tee.owner() == config.owner, "M006: wrong owner");
        require(tee.pendingOwner() == address(0), "M006: pending ownership transfer");
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(TEE_SLOT);
        require(s.module == address(tee), "M006: slot 2 holds another module");
        require(
            s.minSellerCapBps == BPS && s.minBuyerCapBps == BPS && !s.canRevokeBonuses,
            "M006: slot 2 is no longer bonus-only"
        );
    }

    function _slotMatches(
        AntseedVerificationRegistry.ModuleSlot memory s,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private pure returns (bool) {
        return s.module == module && s.enabled == g.enabled && s.minSellerCapBps == g.minSellerCapBps
            && s.minBuyerCapBps == g.minBuyerCapBps && s.maxSellerBonusBps == g.maxSellerBonusBps
            && s.maxBuyerBonusBps == g.maxBuyerBonusBps && s.canRevokeBonuses == g.canRevokeBonuses;
    }

    /// @dev A nonce that lands just after an earlier M006 deployment from the same owner (the operator
    ///      re-ran with the then-current nonce instead of the original N) would deploy a second module.
    function _rejectEarlierDeployment(Config memory config, address gate) private view {
        for (uint256 back = 1; back <= EARLIER_DEPLOYMENT_LOOKBACK && back <= config.deploymentNonce; ++back) {
            uint256 nonce = config.deploymentNonce - back;
            address candidate = vm.computeCreateAddress(config.owner, nonce);
            if (_isTeeModule(candidate, gate, config.owner)) {
                revert(
                    string.concat(
                        "M006: an M006 deployment already exists at nonce ",
                        vm.toString(nonce),
                        "; resume it with TEE_DEPLOYMENT_NONCE=",
                        vm.toString(nonce)
                    )
                );
            }
        }
    }

    /// @dev Only the TEE module answers `fullStackSellerBonusBps()`.
    function _isTeeModule(address candidate, address gate, address owner) private view returns (bool) {
        if (candidate.code.length == 0) return false;
        (bool ok, bytes memory data) = candidate.staticcall(abi.encodeWithSignature("fullStackSellerBonusBps()"));
        if (!ok || data.length != 32) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("emissionsGate()"));
        if (!ok || data.length != 32 || abi.decode(data, (address)) != gate) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("owner()"));
        return ok && data.length == 32 && abi.decode(data, (address)) == owner;
    }

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M006: wrong chain");
        require(config.owner != address(0), "M006: missing owner");
        require(config.registry.code.length > 0, "M006: missing registry");
        require(config.identityRegistry.code.length > 0, "M006: missing identity registry");
        require(
            IAntseedRegistry(config.registry).identityRegistry() == config.identityRegistry,
            "M006: wrong identity registry"
        );
        require(config.auditorRegistry.code.length > 0, "M006: missing auditor registry; run M005 first");
        require(config.verificationRegistry.code.length > 0, "M006: missing verification registry; run M005 first");
        AntseedVerificationRegistry registry = AntseedVerificationRegistry(config.verificationRegistry);
        AntseedAuditorRegistry auditorRegistry = AntseedAuditorRegistry(config.auditorRegistry);
        require(address(auditorRegistry.emissionsGate()) == registry.emissionsGate(), "M006: auditor and verification registry gates differ");
        require(registry.owner() == config.owner, "M006: owner does not own the verification registry");
        require(
            config.auditors.length == 0 || auditorRegistry.owner() == config.owner, "M006: owner does not own the auditor registry"
        );
        for (uint256 i; i < config.auditors.length; ++i) {
            require(config.auditors[i] != address(0), "M006: zero auditor");
        }
        AntseedVerificationRegistry.ModuleGuardrails memory g = config.teeSlot;
        require(g.minSellerCapBps == BPS && g.minBuyerCapBps == BPS, "M006: the TEE slot must not cut points");
        require(!g.canRevokeBonuses, "M006: the TEE slot must not revoke bonuses");
        require(g.maxSellerBonusBps <= BPS && g.maxBuyerBonusBps <= BPS, "M006: slot bonus above 10000");
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        LOGS AND ENVIRONMENT
    // ═══════════════════════════════════════════════════════════════════

    function _logSlot(AntseedVerificationRegistry.ModuleSlot memory s, string memory action) private pure {
        console2.log(
            string.concat(
                "M006 slot 2 TEE: ",
                action,
                "; enabled=",
                vm.toString(s.enabled),
                " canRevokeBonuses=",
                vm.toString(s.canRevokeBonuses)
            )
        );
        console2.log(
            string.concat(
                "  minSellerCapBps=",
                vm.toString(uint256(s.minSellerCapBps)),
                " minBuyerCapBps=",
                vm.toString(uint256(s.minBuyerCapBps)),
                " maxSellerBonusBps=",
                vm.toString(uint256(s.maxSellerBonusBps)),
                " maxBuyerBonusBps=",
                vm.toString(uint256(s.maxBuyerBonusBps))
            )
        );
    }

    function _envBps(string memory name, uint16 defaultValue) private view returns (uint16) {
        uint256 value = vm.envOr(name, uint256(defaultValue));
        require(value <= BPS, string.concat("M006: ", name, " above 10000"));
        return uint16(value);
    }
}
