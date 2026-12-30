// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { IAntseedRegistry } from "../../../interfaces/IAntseedRegistry.sol";
import { IAntseedEpochSchedule } from "../../../interfaces/IAntseedEpochSchedule.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedEpochBoundaries } from "../../../verification/AntseedEpochBoundaries.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import { AntseedBillingAudits } from "../../../verification/modules/AntseedBillingAudits.sol";
import { AntseedKbfAuditsV2 } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";

interface IM007UsageAccounting {
    function sellerPools() external view returns (address);
    function pointsPolicy() external view returns (address);
    function emissionsGate() external view returns (address);
}

/// @notice M007: deploys the whole V2 verification system. From `VERIFICATION_OWNER` at
///         `VERIFICATION_V2_DEPLOYMENT_NONCE`, in order:
///         N   `AntseedAuditorRegistry(emissionsGate, owner)`
///         N+1 `AntseedVerificationRegistry(emissionsGate, usageAccounting, owner)`
///         N+2 `AntseedVerificationRewards(emissionsGate, V2_MINTER_ID, owner)`
///         N+3 `AntseedKbfAuditsV2(auditorRegistry, rewards, sellerPools, identityRegistry, owner)`
///         N+4 `AntseedTeeAttestationAudits(auditorRegistry, identityRegistry, owner)`
///         N+5 `AntseedEpochBoundaries(emissionsGate, blockhashStore)`
///         N+6 `AntseedBillingAudits(auditorRegistry, rewards, sellerPools, identityRegistry, owner)`
///         then, in the same broadcast, the wiring the verification owner can do itself: KBF, TEE and
///         billing in slots 0, 1 and 2 of the verification registry, KBF and billing as audits on the
///         rewards contract, the rewards start epoch, and the optional claim delay and auditor roles. The
///         rewards always start (by default in the rewards contract's `firstEpoch`), so once the gate gives
///         the V2 minter a share, no epoch has a budget but no started rewards. Auditors get their roles
///         last, so nobody can audit before everything is wired. Every setting is logged as set, in place or
///         kept.
///         Resumable with the ORIGINAL N: deploys whose predicted address has code are skipped, and a
///         nonce just past an earlier M007 deployment is refused. The wiring only fills what is still
///         unset (an empty slot, an audit not allowed while the rewards are off, rewards off, a claim delay
///         at the contract default, an auditor with no roles while no revocation has occurred), so a re-run
///         keeps every value the owner set after the deployment. The emissions gate minter and the points
///         policy registry belong to other owners and stay manual; see README.
contract M007DeployVerificationModules is Script {
    bytes32 public constant V2_MINTER_ID = keccak256("antseed.emissions.verification.v2");
    /// @notice How many contracts M007 deploys, from nonce N.
    uint256 public constant CONTRACT_COUNT = 7;
    /// @notice How many nonces before N are searched for an earlier M007 deployment: its creates
    ///         and the wiring a broadcast sends after them.
    uint256 public constant EARLIER_DEPLOYMENT_LOOKBACK = 64;
    uint256 public constant BPS = 10_000;
    /// @notice Marks an optional setting that is left as the contract has it.
    uint256 public constant UNSET = type(uint256).max;

    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;

    uint8 public constant KBF_SLOT = 0;
    uint8 public constant TEE_SLOT = 1;
    uint8 public constant BILLING_SLOT = 2;

    /// @notice The verification registry's bonus cap (`MAX_GOOD_BONUS_BPS`) and claim delay bounds.
    uint256 public constant MAX_BONUS_BPS = 10_000;
    uint256 public constant MIN_CLAIM_DELAY_EPOCHS = 0;
    uint256 public constant MAX_CLAIM_DELAY_EPOCHS = 8;

    struct Config {
        uint256 chainId;
        address registry;
        address identityRegistry;
        address sellerPools;
        address usageAccounting;
        address pointsPolicyRegistry;
        address owner;
        uint256 deploymentNonce;
        AntseedVerificationRegistry.ModuleGuardrails kbfSlot;
        /// @dev `UNSET`: the rewards contract's `firstEpoch`, or the current epoch when resumed later.
        ///      Rewards are never left off.
        uint256 rewardsStartEpoch;
        /// @dev 0: no review check. When non-zero, `runWith` fails before broadcasting if the effective
        ///      rewards start epoch would differ from the reviewed dry-run plan (e.g. after an epoch rollover).
        uint256 expectedRewardsStartEpoch;
        uint256 rewardsClaimDelayEpochs;
        address[] auditors;
        /// @dev 0: the KBF, TEE and billing roles, read from the auditor registry.
        uint256 auditorRoleMask;
        /// @dev Tier-3 block hash source of the epoch boundaries; zero for none, which Base mainnet
        ///      refuses unless `allowNoBlockhashStore`: the boundaries contract is immutable and ownerless.
        address blockhashStore;
        bool allowNoBlockhashStore;
    }

    struct Deployment {
        AntseedAuditorRegistry auditorRegistry;
        AntseedVerificationRegistry verificationRegistry;
        AntseedVerificationRewards rewards;
        AntseedKbfAuditsV2 kbf;
        AntseedTeeAttestationAudits tee;
        AntseedEpochBoundaries boundaries;
        AntseedBillingAudits billing;
    }

    function run() external returns (Deployment memory) {
        Config memory config;
        config.chainId = vm.envUint("EXPECTED_CHAIN_ID");
        config.registry = vm.envAddress("ANTSEED_REGISTRY");
        config.identityRegistry = vm.envAddress("EXPECTED_IDENTITY_REGISTRY");
        config.sellerPools = vm.envAddress("SELLER_POOLS");
        config.usageAccounting = vm.envAddress("USAGE_ACCOUNTING");
        config.pointsPolicyRegistry = vm.envAddress("POINTS_POLICY_REGISTRY");
        config.owner = vm.envAddress("VERIFICATION_OWNER");
        config.deploymentNonce = vm.envUint("VERIFICATION_V2_DEPLOYMENT_NONCE");
        return runWith(withEnvOptions(config));
    }

    /// @notice `config` with every optional setting read from the environment, or its default.
    function withEnvOptions(Config memory config) public view returns (Config memory) {
        config.kbfSlot = _envGuardrails("KBF", defaultGuardrails());
        config.blockhashStore = vm.envOr("EPOCH_BOUNDARIES_BLOCKHASH_STORE", address(0));
        config.allowNoBlockhashStore = vm.envOr("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", false);
        config.rewardsStartEpoch = vm.envOr("V2_REWARDS_START_EPOCH", UNSET);
        config.expectedRewardsStartEpoch = vm.envOr("V2_EXPECTED_REWARDS_START_EPOCH", uint256(0));
        config.rewardsClaimDelayEpochs = vm.envOr("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", UNSET);
        config.auditors = vm.envOr("V2_AUDITORS", ",", new address[](0));
        config.auditorRoleMask = vm.envOr("V2_AUDITOR_ROLE_MASK", uint256(0));
        return config;
    }

    /// @notice KBF's default guardrails: it may cut both sides to 0, gives at most +50% (matching V1),
    ///         and never revokes other modules' bonuses.
    function defaultGuardrails() public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.maxSellerBonusBps = 5_000;
        g.maxBuyerBonusBps = 5_000;
    }

    /// @notice The TEE module's guardrails: never a cut, never a bonus revocation, at most +25%.
    function teeGuardrails() public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minSellerCapBps = uint16(BPS);
        g.minBuyerCapBps = uint16(BPS);
        g.maxSellerBonusBps = 2_500;
        g.maxBuyerBonusBps = 2_500;
    }

    /// @notice Billing's guardrails: it may cut both sides to 0 and cancel every module's bonus, and never
    ///         gives a bonus of its own.
    function billingGuardrails() public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.canRevokeBonuses = true;
    }

    /// @notice The seven CREATE addresses M007 deploys to, in deployment order.
    function predict(Config memory config) public pure returns (address[7] memory addresses) {
        for (uint256 i; i < CONTRACT_COUNT; ++i) {
            addresses[i] = vm.computeCreateAddress(config.owner, config.deploymentNonce + i);
        }
    }

    function runWith(Config memory config) public returns (Deployment memory d) {
        _validate(config);
        address[7] memory p = predict(config);
        d = Deployment({
            auditorRegistry: AntseedAuditorRegistry(p[0]),
            verificationRegistry: AntseedVerificationRegistry(p[1]),
            rewards: AntseedVerificationRewards(p[2]),
            kbf: AntseedKbfAuditsV2(p[3]),
            tee: AntseedTeeAttestationAudits(p[4]),
            boundaries: AntseedEpochBoundaries(p[5]),
            billing: AntseedBillingAudits(p[6])
        });
        address gate = IM007UsageAccounting(config.usageAccounting).emissionsGate();
        if (p[0].code.length == 0) _rejectEarlierDeployment(config, gate);
        if (config.expectedRewardsStartEpoch != 0) {
            require(
                _plannedRewardsStartEpoch(config, d, gate) == config.expectedRewardsStartEpoch,
                "M007: rewards start epoch changed since review"
            );
        }
        _logPlan(config, p);

        vm.startBroadcast(config.owner);
        _deploy(config, p, gate);
        _setSlot(d.verificationRegistry, KBF_SLOT, "KBF", p[3], config.kbfSlot);
        _setSlot(d.verificationRegistry, TEE_SLOT, "TEE", p[4], teeGuardrails());
        _setSlot(d.verificationRegistry, BILLING_SLOT, "billing", p[6], billingGuardrails());
        _wireRewards(config, d);
        _wireTiming(config, d);
        _wireAuditors(config, d);
        vm.stopBroadcast();

        _check(config, d);
    }

    /// @dev Deploys what has no code yet, in nonce order.
    function _deploy(Config memory config, address[7] memory p, address gate) private {
        for (uint256 i; i < CONTRACT_COUNT; ++i) {
            if (p[i].code.length > 0) continue;
            require(vm.getNonce(config.owner) == config.deploymentNonce + i, "M007: deployment nonce changed");
            address created;
            if (i == 0) {
                created = address(new AntseedAuditorRegistry(gate, config.owner));
            } else if (i == 1) {
                created = address(new AntseedVerificationRegistry(gate, config.usageAccounting, config.owner));
            } else if (i == 2) {
                created = address(new AntseedVerificationRewards(gate, V2_MINTER_ID, config.owner));
            } else if (i == 3) {
                created = address(
                    new AntseedKbfAuditsV2(p[0], p[2], config.sellerPools, config.identityRegistry, config.owner)
                );
            } else if (i == 4) {
                created = address(new AntseedTeeAttestationAudits(p[0], config.identityRegistry, config.owner));
            } else if (i == 5) {
                created = address(new AntseedEpochBoundaries(gate, config.blockhashStore));
            } else {
                created = address(
                    new AntseedBillingAudits(p[0], p[2], config.sellerPools, config.identityRegistry, config.owner)
                );
            }
            require(created == p[i], "M007: unexpected address");
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WIRING
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Only an empty slot is set. A slot that holds a module was set by an earlier run or by the
    ///      owner, and its guardrails are left as they are.
    function _setSlot(
        AntseedVerificationRegistry registry,
        uint8 slot,
        string memory name,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private {
        address current = registry.moduleSlot(slot).module;
        string memory action;
        if (current == address(0)) {
            registry.setModule(slot, module, g);
            require(_slotMatches(registry, slot, module, g), "M007: slot not set");
            action = "set";
        } else if (_slotMatches(registry, slot, module, g)) {
            action = "in place";
        } else if (current == module) {
            action = "kept (changed after the deployment)";
        } else {
            action = "kept (holds another module)";
        }
        _logSlot(registry, slot, name, action);
    }

    /// @dev An audit never allowed is allowed; one the owner stopped stays stopped. The rewards start
    ///      only while they are off: a start epoch already set, by an earlier run or the owner, is kept.
    ///      The rewards contract takes no start before its `firstEpoch` or the current epoch, so a run
    ///      resumed after the configured start epoch passed starts the rewards in the current one:
    ///      nothing could be credited before.
    function _plannedRewardsStartEpoch(Config memory config, Deployment memory d, address gate)
        private
        view
        returns (uint256 startEpoch)
    {
        if (address(d.rewards).code.length > 0) {
            uint64 current = d.rewards.rewardsStartEpoch();
            if (current != d.rewards.REWARDS_OFF()) return current;
        }
        uint256 epoch = IAntseedEpochSchedule(gate).currentEpoch();
        uint256 firstEpoch = address(d.rewards).code.length > 0 ? d.rewards.firstEpoch() : epoch + 1;
        startEpoch = epoch < firstEpoch ? firstEpoch : epoch;
        if (config.rewardsStartEpoch != UNSET && config.rewardsStartEpoch > startEpoch) {
            startEpoch = config.rewardsStartEpoch;
        }
    }

    function _wireRewards(Config memory config, Deployment memory d) private {
        AntseedVerificationRewards rewards = d.rewards;
        _allowAudit(rewards, address(d.kbf), "KBF");
        _allowAudit(rewards, address(d.billing), "billing");
        uint256 startEpoch = _plannedRewardsStartEpoch(config, d, address(rewards.emissionsGate()));
        if (config.expectedRewardsStartEpoch != 0) {
            require(startEpoch == config.expectedRewardsStartEpoch, "M007: rewards start epoch changed since review");
        }
        _setRewardsStart(rewards, startEpoch);
    }

    /// @dev Uses rewardsStartEpoch as the bootstrap marker: if the audit is not allowed and rewards are still
    ///      off, allow it. Once a start epoch is set, leave a disabled audit alone. This script sets the start
    ///      epoch after the initial approvals; it does not read event history.
    function _allowAudit(AntseedVerificationRewards rewards, address audit, string memory name) private {
        if (rewards.isAudit(audit)) {
            console2.log(string.concat("M007 rewards ", name, " audit: in place"));
        } else if (rewards.rewardsStartEpoch() == rewards.REWARDS_OFF()) {
            rewards.setAudit(audit, true);
            console2.log(string.concat("M007 rewards ", name, " audit: allowed"));
        } else {
            console2.log(string.concat("M007 rewards ", name, " audit: kept (stopped by the owner)"));
        }
    }

    function _setRewardsStart(AntseedVerificationRewards rewards, uint256 epoch) private {
        uint64 current = rewards.rewardsStartEpoch();
        if (current == rewards.REWARDS_OFF()) {
            rewards.setRewardsStartEpoch(uint64(epoch));
            console2.log(string.concat("M007 rewards start epoch: set to ", vm.toString(epoch)));
        } else {
            console2.log(string.concat("M007 rewards start epoch: kept at ", vm.toString(uint256(current))));
        }
    }

    /// @dev A timing value is set only while the contract still has its default; one the owner set
    ///      is kept.
    function _wireTiming(Config memory config, Deployment memory d) private {
        AntseedVerificationRewards rewards = d.rewards;
        if (config.rewardsClaimDelayEpochs != UNSET) {
            uint256 current = rewards.claimDelayEpochs();
            if (current == rewards.MIN_CLAIM_DELAY_EPOCHS() && config.rewardsClaimDelayEpochs != current) {
                rewards.setClaimDelayEpochs(uint8(config.rewardsClaimDelayEpochs));
            }
            _logTiming("rewards claim delay epochs", current, rewards.claimDelayEpochs());
        }
    }

    function _logTiming(string memory name, uint256 before, uint256 after_) private pure {
        console2.log(string.concat("M007 ", name, ": ", vm.toString(after_), before == after_ ? " (kept)" : " (set)"));
    }

    /// @dev An auditor with no roles on the auditor registry gets the mask during initial bootstrap (while
    ///      `revocationNonce == 0`); once any role has been revoked, bootstrap grants are skipped so
    ///      a re-run never re-approves a revoked auditor. An auditor that already has roles keeps them.
    function _wireAuditors(Config memory config, Deployment memory d) private {
        if (config.auditors.length == 0) return;
        if (d.auditorRegistry.revocationNonce() != 0) {
            console2.log("M007 auditors: bootstrap grants skipped after revocation");
            return;
        }
        uint32 mask = auditorRoleMask(config, d.auditorRegistry);
        for (uint256 i; i < config.auditors.length; ++i) {
            uint32 roles = d.auditorRegistry.roles(config.auditors[i]);
            if (roles == 0) {
                d.auditorRegistry.setAuditorRoles(config.auditors[i], mask);
                roles = mask;
                console2.log("M007 auditor approved, roles:", config.auditors[i], uint256(roles));
            } else {
                console2.log("M007 auditor kept, roles:", config.auditors[i], uint256(roles));
            }
        }
    }

    /// @notice The role mask M007 gives each auditor in `config.auditors`.
    function auditorRoleMask(Config memory config, AntseedAuditorRegistry auditorRegistry)
        public
        view
        returns (uint32)
    {
        if (config.auditorRoleMask != 0) return uint32(config.auditorRoleMask);
        return auditorRegistry.ROLE_KBF() | auditorRegistry.ROLE_TEE_ATTESTATION() | auditorRegistry.ROLE_BILLING();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _check(Config memory config, Deployment memory d) private view {
        address gate = IM007UsageAccounting(config.usageAccounting).emissionsGate();

        require(address(d.auditorRegistry.emissionsGate()) == gate, "M007: wrong auditor registry gate");
        require(d.verificationRegistry.emissionsGate() == gate, "M007: wrong verification registry gate");
        require(
            address(d.verificationRegistry.usageAccounting()) == config.usageAccounting,
            "M007: wrong verification registry usage accounting"
        );
        require(
            address(d.verificationRegistry.sellerPools()) == config.sellerPools,
            "M007: wrong verification registry seller pools"
        );
        require(address(d.rewards.emissionsGate()) == gate, "M007: wrong rewards gate");
        require(d.rewards.minterId() == V2_MINTER_ID, "M007: wrong rewards minter id");

        require(address(d.kbf.auditorRegistry()) == address(d.auditorRegistry), "M007: wrong KBF auditor registry");
        require(d.kbf.emissionsGate() == gate, "M007: wrong KBF gate");
        require(address(d.kbf.rewards()) == address(d.rewards), "M007: wrong KBF rewards");
        require(address(d.kbf.sellerPools()) == config.sellerPools, "M007: wrong KBF seller pools");
        require(address(d.kbf.identityRegistry()) == config.identityRegistry, "M007: wrong KBF identity registry");

        require(address(d.tee.auditorRegistry()) == address(d.auditorRegistry), "M007: wrong TEE auditor registry");
        require(d.tee.emissionsGate() == gate, "M007: wrong TEE gate");
        require(address(d.tee.identityRegistry()) == config.identityRegistry, "M007: wrong TEE identity registry");

        require(address(d.boundaries.emissionsGate()) == gate, "M007: wrong boundaries gate");
        require(d.boundaries.blockhashStore() == config.blockhashStore, "M007: wrong boundaries blockhash store");

        require(
            address(d.billing.auditorRegistry()) == address(d.auditorRegistry), "M007: wrong billing auditor registry"
        );
        require(d.billing.emissionsGate() == gate, "M007: wrong billing gate");
        require(address(d.billing.rewards()) == address(d.rewards), "M007: wrong billing rewards");
        require(address(d.billing.sellerPools()) == config.sellerPools, "M007: wrong billing seller pools");
        require(
            address(d.billing.identityRegistry()) == config.identityRegistry, "M007: wrong billing identity registry"
        );

        _checkOwner(address(d.auditorRegistry), config.owner);
        _checkOwner(address(d.verificationRegistry), config.owner);
        _checkOwner(address(d.rewards), config.owner);
        _checkOwner(address(d.kbf), config.owner);
        _checkOwner(address(d.tee), config.owner);
        _checkOwner(address(d.billing), config.owner);

        // Whether an audit is still allowed is the owner's call. That the rewards started is not: a V2 minter
        // share without started rewards would leave epochs whose budget nobody can earn.
        require(d.rewards.rewardsStartEpoch() != d.rewards.REWARDS_OFF(), "M007: rewards start epoch not set");
    }

    function _checkOwner(address target, address owner) private view {
        require(AntseedVerificationRegistry(target).owner() == owner, "M007: wrong owner");
        require(AntseedVerificationRegistry(target).pendingOwner() == address(0), "M007: pending ownership transfer");
    }

    function _slotMatches(
        AntseedVerificationRegistry registry,
        uint8 slot,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private view returns (bool) {
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(slot);
        return s.module == module && s.enabled == g.enabled && s.minSellerCapBps == g.minSellerCapBps
            && s.minBuyerCapBps == g.minBuyerCapBps && s.maxSellerBonusBps == g.maxSellerBonusBps
            && s.maxBuyerBonusBps == g.maxBuyerBonusBps && s.canRevokeBonuses == g.canRevokeBonuses;
    }

    /// @dev A nonce that lands just after an earlier M007 deployment from the same owner (the operator
    ///      re-ran with the then-current nonce instead of the original N) would deploy a second set. An
    ///      auditor registry of this gate and owner in the `EARLIER_DEPLOYMENT_LOOKBACK` nonces before N
    ///      marks that set; it is the first contract of a set, so its nonce is where the set starts.
    function _rejectEarlierDeployment(Config memory config, address gate) private view {
        for (uint256 back = 1; back <= EARLIER_DEPLOYMENT_LOOKBACK && back <= config.deploymentNonce; ++back) {
            uint256 nonce = config.deploymentNonce - back;
            address candidate = vm.computeCreateAddress(config.owner, nonce);
            if (_isAuditorRegistry(candidate, gate, config.owner)) {
                revert(
                    string.concat(
                        "M007: an M007 deployment already starts at nonce ",
                        vm.toString(nonce),
                        "; resume it with VERIFICATION_V2_DEPLOYMENT_NONCE=",
                        vm.toString(nonce)
                    )
                );
            }
        }
    }

    /// @dev Only an auditor registry answers both `ROLE_KBF()` and `MAX_AUDITORS()`.
    function _isAuditorRegistry(address candidate, address gate, address owner) private view returns (bool) {
        if (candidate.code.length == 0) return false;
        (bool ok, bytes memory data) = candidate.staticcall(abi.encodeWithSignature("ROLE_KBF()"));
        if (!ok || data.length != 32 || abi.decode(data, (uint256)) != 1) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("MAX_AUDITORS()"));
        if (!ok || data.length != 32) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("emissionsGate()"));
        if (!ok || data.length != 32 || abi.decode(data, (address)) != gate) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("owner()"));
        return ok && data.length == 32 && abi.decode(data, (address)) == owner;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        LOGS
    // ═══════════════════════════════════════════════════════════════════

    function _logPlan(Config memory config, address[7] memory p) private view {
        console2.log("M007 owner:", config.owner);
        console2.log("M007 deployment nonce N:", config.deploymentNonce);
        console2.log("M007 epoch boundaries block hash store:", config.blockhashStore);
        string[7] memory names = [
            string("AntseedAuditorRegistry"),
            "AntseedVerificationRegistry",
            "AntseedVerificationRewards",
            "AntseedKbfAuditsV2",
            "AntseedTeeAttestationAudits",
            "AntseedEpochBoundaries",
            "AntseedBillingAudits"
        ];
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

    function _logSlot(AntseedVerificationRegistry registry, uint8 slot, string memory name, string memory action)
        private
        view
    {
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(slot);
        console2.log(
            string.concat(
                "M007 slot ",
                vm.toString(uint256(slot)),
                " ",
                name,
                ": ",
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

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M007: wrong chain");
        require(config.registry.code.length > 0, "M007: missing registry");
        require(config.identityRegistry.code.length > 0, "M007: missing identity registry");
        require(
            IAntseedRegistry(config.registry).identityRegistry() == config.identityRegistry,
            "M007: wrong identity registry"
        );
        require(config.sellerPools.code.length > 0, "M007: missing seller pools");
        require(config.usageAccounting.code.length > 0, "M007: missing usage accounting");
        require(
            IM007UsageAccounting(config.usageAccounting).sellerPools() == config.sellerPools,
            "M007: wrong usage accounting seller pools"
        );
        require(
            IAntseedRegistry(config.registry).emissions() == config.usageAccounting,
            "M007: registry emissions is not usage accounting"
        );
        address gate = IM007UsageAccounting(config.usageAccounting).emissionsGate();
        require(gate.code.length > 0, "M007: missing emissions gate");
        require(IAntseedEpochSchedule(gate).epochDuration() != 0, "M007: gate has no epoch schedule");
        require(config.pointsPolicyRegistry.code.length > 0, "M007: missing points policy registry");
        require(
            IM007UsageAccounting(config.usageAccounting).pointsPolicy() == config.pointsPolicyRegistry,
            "M007: wrong points policy registry"
        );
        require(config.owner != address(0), "M007: missing owner");
        require(
            config.rewardsStartEpoch == UNSET || config.rewardsStartEpoch < type(uint64).max,
            "M007: rewards cannot be left off"
        );
        require(
            config.rewardsClaimDelayEpochs == UNSET || config.rewardsClaimDelayEpochs <= MAX_CLAIM_DELAY_EPOCHS,
            "M007: rewards claim delay outside 0..8 epochs"
        );
        _validateGuardrails(config.kbfSlot);
        require(
            config.blockhashStore == address(0) || config.blockhashStore.code.length > 0,
            "M007: missing blockhash store"
        );
        require(
            config.chainId != BASE_MAINNET_CHAIN_ID || config.blockhashStore != address(0)
                || config.allowNoBlockhashStore,
            "M007: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );
        require(config.auditorRoleMask <= type(uint32).max, "M007: auditor role mask too large");
        for (uint256 i; i < config.auditors.length; ++i) {
            require(config.auditors[i] != address(0), "M007: zero auditor");
        }
    }

    function _validateGuardrails(AntseedVerificationRegistry.ModuleGuardrails memory g) private pure {
        require(g.minSellerCapBps <= BPS && g.minBuyerCapBps <= BPS, "M007: slot cap above 10000");
        require(
            g.maxSellerBonusBps <= MAX_BONUS_BPS && g.maxBuyerBonusBps <= MAX_BONUS_BPS, "M007: slot bonus above 10000"
        );
    }

    function _envGuardrails(string memory prefix, AntseedVerificationRegistry.ModuleGuardrails memory g)
        private
        view
        returns (AntseedVerificationRegistry.ModuleGuardrails memory)
    {
        string memory p = string.concat(prefix, "_SLOT_");
        g.enabled = vm.envOr(string.concat(p, "ENABLED"), g.enabled);
        g.canRevokeBonuses = vm.envOr(string.concat(p, "CAN_REVOKE_BONUSES"), g.canRevokeBonuses);
        g.minSellerCapBps = _envBps(string.concat(p, "MIN_SELLER_CAP_BPS"), g.minSellerCapBps);
        g.minBuyerCapBps = _envBps(string.concat(p, "MIN_BUYER_CAP_BPS"), g.minBuyerCapBps);
        g.maxSellerBonusBps = _envBps(string.concat(p, "MAX_SELLER_BONUS_BPS"), g.maxSellerBonusBps);
        g.maxBuyerBonusBps = _envBps(string.concat(p, "MAX_BUYER_BONUS_BPS"), g.maxBuyerBonusBps);
        return g;
    }

    function _envBps(string memory name, uint16 defaultValue) private view returns (uint16) {
        uint256 value = vm.envOr(name, uint256(defaultValue));
        require(value <= BPS, string.concat("M007: ", name, " above 10000"));
        return uint16(value);
    }
}
