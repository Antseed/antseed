// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedEpochBoundaries } from "../../../verification/AntseedEpochBoundaries.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import { AntseedBillingAudits } from "../../../verification/modules/AntseedBillingAudits.sol";

/// @notice M007: adds billing audits to the V2 verification core M005 deployed. From `VERIFICATION_OWNER`
///         at `BILLING_DEPLOYMENT_NONCE`, in order:
///         N   `AntseedEpochBoundaries(emissionsGate, blockhashStore)`
///         N+1 `AntseedBillingAudits(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)`
///         then, in the same broadcast, the wiring: billing allowed to credit the one shared rewards pool M005
///         started, then billing in slot 2 of the verification registry, and the optional auditor roles.
///         Every setting is logged as set, in place or kept. Nothing M005 deployed or wired is changed.
///         Resumable with the ORIGINAL N: deploys whose predicted address has code are skipped, and a
///         nonce just past an earlier M007 deployment is refused. Filling slot 2 is the commit point: billing
///         is allowed on the rewards contract only while the slot is still empty, right before it is set, so
///         an interrupted broadcast finishes both on resume, and a re-run after the slot is set never allows
///         again an audit the owner stopped. Roles are only added while the auditor registry's
///         `revocationNonce` is still `BILLING_BOOTSTRAP_REVOCATION_NONCE`, so a re-run keeps every value the
///         owner set after the deployment. That nonce is 0 by default; the runner pins the value it found at the
///         first run.
contract M007DeployBillingAudits is Script {
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;
    /// @notice How many contracts M007 deploys, from nonce N.
    uint256 public constant CONTRACT_COUNT = 2;
    /// @notice How many nonces before N are searched for an earlier M007 deployment: its two creates and
    ///         the wiring a broadcast sends after them.
    uint256 public constant EARLIER_DEPLOYMENT_LOOKBACK = 64;

    uint8 public constant BILLING_SLOT = 2;

    struct Config {
        uint256 chainId;
        address auditorRegistry;
        address verificationRegistry;
        address rewards;
        address sellerPools;
        address identityRegistry;
        address owner;
        uint256 deploymentNonce;
        /// @dev Tier-3 block hash source of the epoch boundaries; zero for none, which Base mainnet
        ///      refuses unless `allowNoBlockhashStore`: the boundaries contract is immutable and ownerless.
        address blockhashStore;
        bool allowNoBlockhashStore;
        address[] auditors;
        /// @dev Roles are granted only while the auditor registry's `revocationNonce` is this.
        uint256 bootstrapRevocationNonce;
    }

    struct Deployment {
        AntseedEpochBoundaries boundaries;
        AntseedBillingAudits billing;
    }

    function run() external returns (Deployment memory) {
        Config memory config;
        config.chainId = vm.envUint("EXPECTED_CHAIN_ID");
        config.auditorRegistry = vm.envAddress("AUDITOR_REGISTRY");
        config.verificationRegistry = vm.envAddress("VERIFICATION_REGISTRY");
        config.rewards = vm.envAddress("VERIFICATION_REWARDS");
        config.sellerPools = vm.envAddress("SELLER_POOLS");
        config.identityRegistry = vm.envAddress("EXPECTED_IDENTITY_REGISTRY");
        config.owner = vm.envAddress("VERIFICATION_OWNER");
        config.deploymentNonce = vm.envUint("BILLING_DEPLOYMENT_NONCE");
        return runWith(withEnvOptions(config));
    }

    /// @notice `config` with every optional setting read from the environment, or its default.
    function withEnvOptions(Config memory config) public view returns (Config memory) {
        config.blockhashStore = vm.envOr("EPOCH_BOUNDARIES_BLOCKHASH_STORE", address(0));
        config.allowNoBlockhashStore = vm.envOr("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", false);
        config.auditors = vm.envOr("BILLING_AUDITORS", ",", new address[](0));
        config.bootstrapRevocationNonce = vm.envOr("BILLING_BOOTSTRAP_REVOCATION_NONCE", uint256(0));
        return config;
    }

    /// @notice Billing's guardrails: it may cut both sides to 0 and cancel every module's bonus, and never
    ///         gives a bonus of its own.
    function guardrails() public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.canRevokeBonuses = true;
    }

    /// @notice The two CREATE addresses M007 deploys to, in deployment order.
    function predict(Config memory config) public pure returns (address[2] memory addresses) {
        for (uint256 i; i < CONTRACT_COUNT; ++i) {
            addresses[i] = vm.computeCreateAddress(config.owner, config.deploymentNonce + i);
        }
    }

    function runWith(Config memory config) public returns (Deployment memory d) {
        _validate(config);
        address[2] memory p = predict(config);
        d = Deployment({ boundaries: AntseedEpochBoundaries(p[0]), billing: AntseedBillingAudits(p[1]) });
        address gate = AntseedVerificationRegistry(config.verificationRegistry).emissionsGate();
        if (p[0].code.length == 0) _rejectEarlierDeployment(config, gate);
        if (p[1].code.length == 0) _validateFirstWiring(config);
        _logPlan(config, p);

        vm.startBroadcast(config.owner);
        if (p[0].code.length == 0) {
            _expectNonce(config, 0);
            require(
                address(new AntseedEpochBoundaries(gate, config.blockhashStore)) == p[0], "M007: unexpected address"
            );
        }
        if (p[1].code.length == 0) {
            _expectNonce(config, 1);
            require(
                address(
                    new AntseedBillingAudits(
                        config.auditorRegistry,
                        config.verificationRegistry,
                        config.rewards,
                        config.sellerPools,
                        config.identityRegistry,
                        config.owner
                    )
                ) == p[1],
                "M007: unexpected address"
            );
        }

        _wireBilling(config, p[1]);
        _wireAuditors(config);
        vm.stopBroadcast();

        _check(config, d, gate);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WIRING
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Only an empty slot is set, and billing is allowed to credit the shared rewards pool right before
    ///      it: setting the slot is the commit point. A broadcast interrupted between the two leaves the slot
    ///      empty, so a resume allows billing (unless it already is) and sets the slot. Once the slot holds a
    ///      module, set by an earlier run or by the owner, its guardrails and billing's standing on the rewards
    ///      contract are left as they are: an audit the owner stopped stays stopped.
    function _wireBilling(Config memory config, address module) private {
        AntseedVerificationRegistry registry = AntseedVerificationRegistry(config.verificationRegistry);
        AntseedVerificationRewards rewards = AntseedVerificationRewards(config.rewards);
        AntseedVerificationRegistry.ModuleGuardrails memory g = guardrails();
        address current = registry.moduleSlot(BILLING_SLOT).module;
        string memory action;
        if (current == address(0)) {
            if (!rewards.isAudit(module)) {
                rewards.setAudit(module, true);
                console2.log("M007 rewards billing audit: allowed");
            } else {
                console2.log("M007 rewards billing audit: in place");
            }
            registry.setModule(BILLING_SLOT, module, g);
            require(_slotMatches(registry, module, g), "M007: slot not set");
            action = "set";
        } else {
            console2.log("M007 rewards billing audit: kept, allowed:", rewards.isAudit(module));
            if (_slotMatches(registry, module, g)) action = "in place";
            else if (current == module) action = "kept (changed after the deployment)";
            else action = "kept (holds another module)";
        }
        _logSlot(registry, action);
    }

    /// @dev Adds `ROLE_BILLING` to the roles an auditor has, and takes none away. Only while no role has been
    ///      revoked on the auditor registry since the first run: a re-run never re-approves a revoked auditor, and an
    ///      earlier revocation does not stop the first run.
    function _wireAuditors(Config memory config) private {
        if (config.auditors.length == 0) return;
        AntseedAuditorRegistry auditorRegistry = AntseedAuditorRegistry(config.auditorRegistry);
        uint256 revocationNonce = auditorRegistry.revocationNonce();
        if (revocationNonce != config.bootstrapRevocationNonce) {
            console2.log(
                "M007 auditors: grants skipped, the auditor registry's revocation nonce is not the bootstrap one:",
                revocationNonce,
                config.bootstrapRevocationNonce
            );
            return;
        }
        uint32 role = auditorRegistry.ROLE_BILLING();
        for (uint256 i; i < config.auditors.length; ++i) {
            address auditor = config.auditors[i];
            uint32 roles = auditorRegistry.roles(auditor);
            if (roles & role == 0) {
                auditorRegistry.setAuditorRoles(auditor, roles | role);
                console2.log("M007 auditor approved for billing, roles:", auditor, uint256(roles | role));
            } else {
                console2.log("M007 auditor kept, roles:", auditor, uint256(roles));
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _check(Config memory config, Deployment memory d, address gate) private view {
        require(address(d.boundaries.emissionsGate()) == gate, "M007: wrong boundaries gate");
        require(d.boundaries.blockhashStore() == config.blockhashStore, "M007: wrong boundaries blockhash store");

        require(address(d.billing.auditorRegistry()) == config.auditorRegistry, "M007: wrong billing auditor registry");
        require(
            address(d.billing.verificationRegistry()) == config.verificationRegistry,
            "M007: wrong billing verification registry"
        );
        require(d.billing.emissionsGate() == gate, "M007: wrong billing gate");
        require(address(d.billing.rewards()) == config.rewards, "M007: wrong billing rewards");
        require(address(d.billing.sellerPools()) == config.sellerPools, "M007: wrong billing seller pools");
        require(
            address(d.billing.identityRegistry()) == config.identityRegistry, "M007: wrong billing identity registry"
        );
        _checkOwner(address(d.billing), config.owner);
        require(
            AntseedVerificationRegistry(config.verificationRegistry).moduleSlot(BILLING_SLOT).module
                == address(d.billing),
            "M007: slot 2 holds another module"
        );
    }

    function _checkOwner(address target, address owner) private view {
        require(AntseedVerificationRegistry(target).owner() == owner, "M007: wrong owner");
        require(AntseedVerificationRegistry(target).pendingOwner() == address(0), "M007: pending ownership transfer");
    }

    function _slotMatches(
        AntseedVerificationRegistry registry,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private view returns (bool) {
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(BILLING_SLOT);
        return s.module == module && s.enabled == g.enabled && s.minSellerCapBps == g.minSellerCapBps
            && s.minBuyerCapBps == g.minBuyerCapBps && s.maxSellerBonusBps == g.maxSellerBonusBps
            && s.maxBuyerBonusBps == g.maxBuyerBonusBps && s.canRevokeBonuses == g.canRevokeBonuses;
    }

    /// @dev A nonce that lands just after an earlier M007 deployment from the same owner (the operator
    ///      re-ran with the then-current nonce instead of the original N) would deploy a second set. Epoch
    ///      boundaries of this gate in the `EARLIER_DEPLOYMENT_LOOKBACK` nonces before N mark that set; they
    ///      are the first contract of a set, so their nonce is where the set starts.
    function _rejectEarlierDeployment(Config memory config, address gate) private view {
        for (uint256 back = 1; back <= EARLIER_DEPLOYMENT_LOOKBACK && back <= config.deploymentNonce; ++back) {
            uint256 nonce = config.deploymentNonce - back;
            if (_isEpochBoundaries(vm.computeCreateAddress(config.owner, nonce), gate)) {
                revert(
                    string.concat(
                        "M007: an M007 deployment already starts at nonce ",
                        vm.toString(nonce),
                        "; resume it with BILLING_DEPLOYMENT_NONCE=",
                        vm.toString(nonce)
                    )
                );
            }
        }
    }

    /// @dev Only epoch boundaries answer both `blockhashStore()` and `epochStartBlockHash(uint256)`.
    function _isEpochBoundaries(address candidate, address gate) private view returns (bool) {
        if (candidate.code.length == 0) return false;
        (bool ok, bytes memory data) = candidate.staticcall(abi.encodeWithSignature("blockhashStore()"));
        if (!ok || data.length != 32) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("epochStartBlockHash(uint256)", uint256(0)));
        if (!ok || data.length != 32) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("emissionsGate()"));
        return ok && data.length == 32 && abi.decode(data, (address)) == gate;
    }

    /// @dev What has to hold before billing is deployed at all. Later runs keep what they find instead.
    function _validateFirstWiring(Config memory config) private view {
        require(
            AntseedVerificationRegistry(config.verificationRegistry).moduleSlot(BILLING_SLOT).module == address(0),
            "M007: slot 2 already holds a module"
        );
    }

    function _expectNonce(Config memory config, uint256 offset) private view {
        require(vm.getNonce(config.owner) == config.deploymentNonce + offset, "M007: deployment nonce changed");
    }

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M007: wrong chain");
        require(config.owner != address(0), "M007: missing owner");
        require(config.auditorRegistry.code.length > 0, "M007: missing auditor registry");
        require(config.verificationRegistry.code.length > 0, "M007: missing verification registry");
        require(config.rewards.code.length > 0, "M007: missing verification rewards");
        require(config.sellerPools.code.length > 0, "M007: missing seller pools");
        require(config.identityRegistry.code.length > 0, "M007: missing identity registry");

        AntseedVerificationRegistry registry = AntseedVerificationRegistry(config.verificationRegistry);
        AntseedVerificationRewards rewards = AntseedVerificationRewards(config.rewards);
        address gate = registry.emissionsGate();
        require(address(registry.sellerPools()) == config.sellerPools, "M007: wrong seller pools");
        require(
            address(AntseedAuditorRegistry(config.auditorRegistry).emissionsGate()) == gate,
            "M007: wrong auditor registry gate"
        );
        require(address(rewards.emissionsGate()) == gate, "M007: wrong rewards gate");
        _checkOwner(config.auditorRegistry, config.owner);
        _checkOwner(config.verificationRegistry, config.owner);
        _checkOwner(config.rewards, config.owner);

        require(
            config.blockhashStore == address(0) || config.blockhashStore.code.length > 0,
            "M007: missing blockhash store"
        );
        require(
            config.chainId != BASE_MAINNET_CHAIN_ID || config.blockhashStore != address(0)
                || config.allowNoBlockhashStore,
            "M007: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );

        for (uint256 i; i < config.auditors.length; ++i) {
            require(config.auditors[i] != address(0), "M007: zero auditor");
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        LOGS
    // ═══════════════════════════════════════════════════════════════════

    function _logPlan(Config memory config, address[2] memory p) private view {
        console2.log("M007 owner:", config.owner);
        console2.log("M007 deployment nonce N:", config.deploymentNonce);
        console2.log("M007 epoch boundaries block hash store:", config.blockhashStore);
        string[2] memory names = [string("AntseedEpochBoundaries"), "AntseedBillingAudits"];
        for (uint256 i; i < CONTRACT_COUNT; ++i) {
            console2.log(
                string.concat(
                    "M007 N+",
                    vm.toString(i),
                    " ",
                    names[i],
                    " ",
                    vm.toString(p[i]),
                    p[i].code.length == 0 ? " (to deploy)" : " (deployed)"
                )
            );
        }
    }

    function _logSlot(AntseedVerificationRegistry registry, string memory action) private view {
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(BILLING_SLOT);
        console2.log(
            string.concat(
                "M007 slot 2 billing: ",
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
}
