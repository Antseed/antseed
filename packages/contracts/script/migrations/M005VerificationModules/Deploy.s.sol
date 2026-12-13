// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { IAntseedRegistry } from "../../../interfaces/IAntseedRegistry.sol";
import { IAntseedEpochSchedule } from "../../../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRewards } from "../../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedVerificationPointsPolicyV2 } from "../../../policies/AntseedVerificationPointsPolicyV2.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedEpochBoundaries } from "../../../verification/AntseedEpochBoundaries.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../../../verification/AntseedVerificationRewards.sol";
import { AntseedBillingAudits, BillingCodes } from "../../../verification/modules/AntseedBillingAudits.sol";
import { AntseedCaptiveBaseAudits } from "../../../verification/modules/AntseedCaptiveBaseAudits.sol";
import { AntseedKbfAuditsV2 } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";

interface IM005UsageAccounting {
    function sellerPools() external view returns (address);
    function pointsPolicy() external view returns (address);
    function emissionsGate() external view returns (address);
}

/// @notice M005: deploys the V2 verification contracts. From `VERIFICATION_OWNER` at
///         `VERIFICATION_V2_DEPLOYMENT_NONCE`, in order:
///         N   `AntseedAuditorRegistry(emissionsGate, owner)`
///         N+1 `AntseedVerificationRegistry(emissionsGate, owner)`
///         N+2 `AntseedVerificationRewards(emissionsGate, V2_MINTER_ID, owner)`
///         N+3 `AntseedEpochBoundaries(emissionsGate, blockhashStore)`
///         N+4 `AntseedVerificationPointsPolicyV2(verificationRegistry, sellerPools, owner)`
///         N+5 `AntseedKbfAuditsV2(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)`
///         N+6 `AntseedBillingAudits(auditorRegistry, verificationRegistry, rewards, sellerPools, identityRegistry, owner)`
///         N+7 `AntseedCaptiveBaseAudits(auditorRegistry, verificationRegistry, usageAccounting, sellerPools, owner)`
///         N+8 `AntseedTeeAttestationAudits(auditorRegistry, verificationRegistry, identityRegistry, owner)`
///         then, in the same broadcast, the wiring the verification owner can do itself: module slots
///         0..3 on the verification registry, KBF and billing as `PRO_RATA` audits on the rewards
///         contract with their shares, the billing excessive-price check severity, and the optional
///         timing settings, rewards start epoch and auditor roles. Every setting is logged as set, in
///         place or kept.
///         Resumable with the ORIGINAL N: deploys whose predicted address has code are skipped, and a
///         nonce just past an earlier M005 deployment is refused. The wiring only fills what is still
///         unset (an empty slot, an unlisted audit, a zero share, billing severities never changed,
///         timing at the contract default, an auditor with no roles), so a re-run never undoes what the
///         owner changed after the deployment. The emissions gate minter and the points policy
///         registry belong to other owners and stay manual; see README.
contract M005DeployVerificationModules is Script {
    bytes32 public constant V2_MINTER_ID = keccak256("antseed.emissions.verification.v2");
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8453;
    /// @notice How many contracts M005 deploys, from nonce N.
    uint256 public constant CONTRACT_COUNT = 9;
    /// @notice How many nonces before N are searched for an earlier M005 deployment: its nine creates
    ///      and the wiring a broadcast sends after them.
    uint256 public constant EARLIER_DEPLOYMENT_LOOKBACK = 64;
    uint256 public constant BPS = 10_000;
    /// @notice Marks an optional setting that is left as the contract has it.
    uint256 public constant UNSET = type(uint256).max;

    uint8 public constant KBF_SLOT = 0;
    uint8 public constant CAPTIVE_SLOT = 1;
    uint8 public constant TEE_SLOT = 2;
    uint8 public constant BILLING_SLOT = 3;

    /// @notice The verification registry's bonus cap (`MAX_GOOD_BONUS_BPS`) and both contracts' claim delay cap.
    uint256 public constant MAX_BONUS_BPS = 5_000;
    uint256 public constant MAX_CLAIM_DELAY_EPOCHS = 8;

    uint256 public constant DEFAULT_KBF_SHARE_BPS = 5_000;
    uint256 public constant DEFAULT_BILLING_SHARE_BPS = 5_000;

    struct Config {
        uint256 chainId;
        address registry;
        address identityRegistry;
        address sellerPools;
        address usageAccounting;
        address pointsPolicyRegistry;
        address owner;
        uint256 deploymentNonce;
        /// @dev Tier-3 block hash source of the epoch boundaries; zero for none, which Base mainnet
        ///      refuses unless `allowNoBlockhashStore`: the boundaries contract is immutable and ownerless.
        address blockhashStore;
        bool allowNoBlockhashStore;
        AntseedVerificationRegistry.ModuleGuardrails kbfSlot;
        AntseedVerificationRegistry.ModuleGuardrails captiveSlot;
        AntseedVerificationRegistry.ModuleGuardrails teeSlot;
        AntseedVerificationRegistry.ModuleGuardrails billingSlot;
        uint256 kbfShareBps;
        uint256 billingShareBps;
        /// @dev `UNSET` leaves KBF and billing rewards off.
        uint256 rewardsStartEpoch;
        /// @dev Severity of billing check bit 4 (`CHECK_EXCESSIVE_PRICE`): `OBSERVE` or `CRITICAL`.
        AntseedBillingAudits.Severity excessivePriceSeverity;
        uint256 registryGraceSeconds;
        uint256 registryClaimDelayEpochs;
        uint256 rewardsGraceSeconds;
        uint256 rewardsClaimDelayEpochs;
        address[] auditors;
        /// @dev 0: `ROLE_KBF | ROLE_BILLING | ROLE_TEE_ATTESTATION`, read from the auditor registry.
        uint256 auditorRoleMask;
    }

    struct Deployment {
        AntseedAuditorRegistry auditorRegistry;
        AntseedVerificationRegistry verificationRegistry;
        AntseedVerificationRewards rewards;
        AntseedEpochBoundaries boundaries;
        AntseedVerificationPointsPolicyV2 policy;
        AntseedKbfAuditsV2 kbf;
        AntseedBillingAudits billing;
        AntseedCaptiveBaseAudits captive;
        AntseedTeeAttestationAudits tee;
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
        config.blockhashStore = vm.envOr("EPOCH_BOUNDARIES_BLOCKHASH_STORE", address(0));
        config.allowNoBlockhashStore = vm.envOr("EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE", false);
        config.kbfSlot = _envGuardrails("KBF", defaultGuardrails(KBF_SLOT));
        config.captiveSlot = _envGuardrails("CAPTIVE", defaultGuardrails(CAPTIVE_SLOT));
        config.teeSlot = _envGuardrails("TEE", defaultGuardrails(TEE_SLOT));
        config.billingSlot = _envGuardrails("BILLING", defaultGuardrails(BILLING_SLOT));
        config.kbfShareBps = vm.envOr("KBF_V2_SHARE_BPS", DEFAULT_KBF_SHARE_BPS);
        config.billingShareBps = vm.envOr("BILLING_SHARE_BPS", DEFAULT_BILLING_SHARE_BPS);
        config.rewardsStartEpoch = vm.envOr("V2_REWARDS_START_EPOCH", UNSET);
        config.excessivePriceSeverity = parseSeverity(vm.envOr("BILLING_EXCESSIVE_PRICE_SEVERITY", string("OBSERVE")));
        config.registryGraceSeconds = vm.envOr("VERIFICATION_REGISTRY_GRACE_SECONDS", UNSET);
        config.registryClaimDelayEpochs = vm.envOr("VERIFICATION_REGISTRY_CLAIM_DELAY_EPOCHS", UNSET);
        config.rewardsGraceSeconds = vm.envOr("VERIFICATION_REWARDS_GRACE_SECONDS", UNSET);
        config.rewardsClaimDelayEpochs = vm.envOr("VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS", UNSET);
        config.auditors = vm.envOr("V2_AUDITORS", ",", new address[](0));
        config.auditorRoleMask = vm.envOr("V2_AUDITOR_ROLE_MASK", uint256(0));
        return config;
    }

    /// @notice The default guardrails of module slots 0..3.
    function defaultGuardrails(uint8 slot) public pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        if (slot == KBF_SLOT) {
            g.canRevokeBonuses = true;
            g.maxSellerBonusBps = 2_000;
            g.maxBuyerBonusBps = 2_000;
        } else if (slot == CAPTIVE_SLOT || slot == BILLING_SLOT) {
            g.canRevokeBonuses = true;
        } else if (slot == TEE_SLOT) {
            g.minSellerCapBps = 10_000;
            g.minBuyerCapBps = 10_000;
            g.maxSellerBonusBps = 1_000;
        } else {
            revert("M005: unknown slot");
        }
    }

    /// @notice `OBSERVE` or `CRITICAL`; anything else reverts.
    function parseSeverity(string memory value) public pure returns (AntseedBillingAudits.Severity) {
        bytes32 h = keccak256(bytes(value));
        if (h == keccak256("OBSERVE")) return AntseedBillingAudits.Severity.OBSERVE;
        if (h == keccak256("CRITICAL")) return AntseedBillingAudits.Severity.CRITICAL;
        revert("M005: BILLING_EXCESSIVE_PRICE_SEVERITY must be OBSERVE or CRITICAL");
    }

    /// @notice The nine CREATE addresses M005 deploys to, in deployment order.
    function predict(Config memory config) public pure returns (address[9] memory addresses) {
        for (uint256 i; i < 9; ++i) {
            addresses[i] = vm.computeCreateAddress(config.owner, config.deploymentNonce + i);
        }
    }

    function runWith(Config memory config) public returns (Deployment memory d) {
        _validate(config);
        address[9] memory p = predict(config);
        d = Deployment({
            auditorRegistry: AntseedAuditorRegistry(p[0]),
            verificationRegistry: AntseedVerificationRegistry(p[1]),
            rewards: AntseedVerificationRewards(p[2]),
            boundaries: AntseedEpochBoundaries(p[3]),
            policy: AntseedVerificationPointsPolicyV2(p[4]),
            kbf: AntseedKbfAuditsV2(p[5]),
            billing: AntseedBillingAudits(p[6]),
            captive: AntseedCaptiveBaseAudits(p[7]),
            tee: AntseedTeeAttestationAudits(p[8])
        });
        address gate = IM005UsageAccounting(config.usageAccounting).emissionsGate();
        if (p[0].code.length == 0) _rejectEarlierDeployment(config, gate);
        _logPlan(config, p);
        _checkGraceParity(config, p);

        vm.startBroadcast(config.owner);
        if (p[0].code.length == 0) {
            _expectNonce(config, 0);
            require(address(new AntseedAuditorRegistry(gate, config.owner)) == p[0], "M005: unexpected address");
        }
        if (p[1].code.length == 0) {
            _expectNonce(config, 1);
            require(address(new AntseedVerificationRegistry(gate, config.owner)) == p[1], "M005: unexpected address");
        }
        if (p[2].code.length == 0) {
            _expectNonce(config, 2);
            require(
                address(new AntseedVerificationRewards(gate, V2_MINTER_ID, config.owner)) == p[2],
                "M005: unexpected address"
            );
        }
        if (p[3].code.length == 0) {
            _expectNonce(config, 3);
            require(
                address(new AntseedEpochBoundaries(gate, config.blockhashStore)) == p[3], "M005: unexpected address"
            );
        }
        if (p[4].code.length == 0) {
            _expectNonce(config, 4);
            require(
                address(new AntseedVerificationPointsPolicyV2(p[1], config.sellerPools, config.owner)) == p[4],
                "M005: unexpected address"
            );
        }
        if (p[5].code.length == 0) {
            _expectNonce(config, 5);
            require(
                address(
                    new AntseedKbfAuditsV2(p[0], p[1], p[2], config.sellerPools, config.identityRegistry, config.owner)
                ) == p[5],
                "M005: unexpected address"
            );
        }
        if (p[6].code.length == 0) {
            _expectNonce(config, 6);
            require(
                address(
                    new AntseedBillingAudits(
                        p[0], p[1], p[2], config.sellerPools, config.identityRegistry, config.owner
                    )
                ) == p[6],
                "M005: unexpected address"
            );
        }
        if (p[7].code.length == 0) {
            _expectNonce(config, 7);
            require(
                address(
                    new AntseedCaptiveBaseAudits(p[0], p[1], config.usageAccounting, config.sellerPools, config.owner)
                ) == p[7],
                "M005: unexpected address"
            );
        }
        if (p[8].code.length == 0) {
            _expectNonce(config, 8);
            require(
                address(new AntseedTeeAttestationAudits(p[0], p[1], config.identityRegistry, config.owner)) == p[8],
                "M005: unexpected address"
            );
        }

        _wireSlots(config, d);
        _wireRewards(config, d);
        _wireExcessivePrice(config, d);
        _wireTiming(config, d);
        _wireAuditors(config, d);
        vm.stopBroadcast();

        _check(config, d);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WIRING
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Only an empty slot is set. A slot that holds a module was set by an earlier run or by the
    ///      owner, and its guardrails are left as they are.
    function _wireSlots(Config memory config, Deployment memory d) private {
        _setSlot(d.verificationRegistry, KBF_SLOT, "KBF", address(d.kbf), config.kbfSlot);
        _setSlot(d.verificationRegistry, CAPTIVE_SLOT, "captive", address(d.captive), config.captiveSlot);
        _setSlot(d.verificationRegistry, TEE_SLOT, "TEE", address(d.tee), config.teeSlot);
        _setSlot(d.verificationRegistry, BILLING_SLOT, "billing", address(d.billing), config.billingSlot);
    }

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
            require(_slotMatches(registry, slot, module, g), "M005: slot not set");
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

    /// @dev An audit not yet listed is allowed as `PRO_RATA`; a listed one, allowed or stopped, is left
    ///      as it is. A share is only ever raised from 0 (KBF, then billing), and only while the total
    ///      stays within 100%; a share the owner set is never lowered or raised.
    function _wireRewards(Config memory config, Deployment memory d) private {
        AntseedVerificationRewards rewards = d.rewards;
        _listAudit(rewards, address(d.kbf), "KBF");
        _listAudit(rewards, address(d.billing), "billing");
        _setShare(rewards, address(d.kbf), "KBF", config.kbfShareBps);
        _setShare(rewards, address(d.billing), "billing", config.billingShareBps);
        if (config.rewardsStartEpoch != UNSET) {
            _setRewardsStart(rewards, address(d.kbf), "KBF", config.rewardsStartEpoch);
            _setRewardsStart(rewards, address(d.billing), "billing", config.rewardsStartEpoch);
        } else {
            console2.log("M005 rewards start epoch: not set (V2_REWARDS_START_EPOCH unset); rewards stay as they are");
        }
    }

    function _listAudit(AntseedVerificationRewards rewards, address audit, string memory name) private {
        if (!rewards.auditConfig(audit).listed) {
            rewards.setAudit(audit, true, IAntseedVerificationRewards.AuditMode.PRO_RATA);
            console2.log(string.concat("M005 rewards ", name, " audit: listed as PRO_RATA"));
        } else {
            console2.log(
                string.concat(
                    "M005 rewards ", name, " audit: kept (listed; allowed=", vm.toString(rewards.isAudit(audit)), ")"
                )
            );
        }
    }

    function _setShare(AntseedVerificationRewards rewards, address audit, string memory name, uint256 shareBps)
        private
    {
        uint256 current = rewards.auditShareBps(audit);
        if (current == 0 && shareBps != 0 && rewards.totalShareBps() + shareBps <= BPS) {
            rewards.setAuditShareBps(audit, uint16(shareBps));
            require(rewards.auditShareBps(audit) == shareBps, "M005: audit share not set");
            console2.log(string.concat("M005 rewards ", name, " share: set to ", vm.toString(shareBps), " bps"));
        } else if (current == 0 && shareBps != 0) {
            console2.log(
                string.concat(
                    "M005 rewards ",
                    name,
                    " share: NOT set (",
                    vm.toString(shareBps),
                    " bps would pass 100% beside the shares already set)"
                )
            );
        } else {
            console2.log(string.concat("M005 rewards ", name, " share: kept at ", vm.toString(current), " bps"));
        }
    }

    /// @dev Only while the audit's rewards are off: a start epoch already set, by an earlier run or the
    ///      owner, is kept.
    function _setRewardsStart(AntseedVerificationRewards rewards, address audit, string memory name, uint256 epoch)
        private
    {
        uint64 current = rewards.auditConfig(audit).rewardsStartEpoch;
        if (current == rewards.REWARDS_OFF()) {
            rewards.setRewardsStartEpoch(audit, uint64(epoch));
            console2.log(string.concat("M005 rewards ", name, " start epoch: set to ", vm.toString(epoch)));
        } else {
            console2.log(string.concat("M005 rewards ", name, " start epoch: kept at ", vm.toString(uint256(current))));
        }
    }

    /// @dev Only on a billing contract whose severities were never changed (`configRound` 0): its
    ///      constructor sets bit 4 to `CRITICAL`, and every severity change moves `configRound`, which
    ///      restarts open billing rounds.
    function _wireExcessivePrice(Config memory config, Deployment memory d) private {
        AntseedBillingAudits.Severity current = d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE);
        string memory action;
        if (d.billing.configRound() != 0) {
            action = "kept (billing severities changed after the deployment)";
        } else if (current != config.excessivePriceSeverity) {
            d.billing.setCheckSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE, config.excessivePriceSeverity);
            current = config.excessivePriceSeverity;
            action = "set";
        } else {
            action = "in place";
        }
        console2.log(
            string.concat("M005 billing bit 4 (excessive price): ", _severityName(current), ", ", action)
        );
    }

    /// @dev When this run sets a grace (`_wireTiming` sets one only over the default 0), the rewards
    ///      grace it leaves must cover the registry grace: the registry takes last epoch's billing
    ///      reports during its grace, and a report after the rewards grace closed records its verdict
    ///      but earns no credit. A grace not set by this run is read from its contract (0 before it is
    ///      deployed). Checked before anything is sent.
    function _checkGraceParity(Config memory config, address[9] memory p) private view {
        uint256 registryGrace = p[1].code.length == 0 ? 0 : AntseedVerificationRegistry(p[1]).graceSeconds();
        uint256 rewardsGrace = p[2].code.length == 0 ? 0 : AntseedVerificationRewards(p[2]).graceSeconds();
        bool setsRegistry =
            config.registryGraceSeconds != UNSET && registryGrace == 0 && config.registryGraceSeconds != 0;
        bool setsRewards = config.rewardsGraceSeconds != UNSET && rewardsGrace == 0 && config.rewardsGraceSeconds != 0;
        if (!setsRegistry && !setsRewards) return;
        require(
            (setsRewards ? config.rewardsGraceSeconds : rewardsGrace)
                >= (setsRegistry ? config.registryGraceSeconds : registryGrace),
            "M005: rewards grace below registry grace"
        );
    }

    /// @dev A timing value is set only while the contract still has its default (0); one the owner set
    ///      is kept. The two graces are checked first (`_checkGraceParity`).
    function _wireTiming(Config memory config, Deployment memory d) private {
        AntseedVerificationRegistry registry = d.verificationRegistry;
        AntseedVerificationRewards rewards = d.rewards;
        if (config.registryGraceSeconds != UNSET) {
            uint256 current = registry.graceSeconds();
            if (current == 0 && config.registryGraceSeconds != 0) {
                registry.setGraceSeconds(uint32(config.registryGraceSeconds));
            }
            _logTiming("registry grace seconds", current, registry.graceSeconds());
        }
        if (config.registryClaimDelayEpochs != UNSET) {
            uint256 current = registry.claimDelayEpochs();
            if (current == 0 && config.registryClaimDelayEpochs != 0) {
                registry.setClaimDelayEpochs(uint8(config.registryClaimDelayEpochs));
            }
            _logTiming("registry claim delay epochs", current, registry.claimDelayEpochs());
        }
        if (config.rewardsGraceSeconds != UNSET) {
            uint256 current = rewards.graceSeconds();
            if (current == 0 && config.rewardsGraceSeconds != 0) rewards.setGraceSeconds(uint32(config.rewardsGraceSeconds));
            _logTiming("rewards grace seconds", current, rewards.graceSeconds());
        }
        if (config.rewardsClaimDelayEpochs != UNSET) {
            uint256 current = rewards.claimDelayEpochs();
            if (current == 0 && config.rewardsClaimDelayEpochs != 0) {
                rewards.setClaimDelayEpochs(uint8(config.rewardsClaimDelayEpochs));
            }
            _logTiming("rewards claim delay epochs", current, rewards.claimDelayEpochs());
        }
    }

    function _logTiming(string memory name, uint256 before, uint256 after_) private pure {
        console2.log(
            string.concat("M005 ", name, ": ", vm.toString(after_), before == after_ ? " (kept)" : " (set)")
        );
    }

    /// @dev An auditor with no roles gets the mask; one that has roles keeps them.
    function _wireAuditors(Config memory config, Deployment memory d) private {
        uint32 mask = auditorRoleMask(config, d.auditorRegistry);
        for (uint256 i; i < config.auditors.length; ++i) {
            uint32 roles = d.auditorRegistry.roles(config.auditors[i]);
            if (roles == 0) {
                d.auditorRegistry.setAuditorRoles(config.auditors[i], mask);
                roles = mask;
                console2.log("M005 auditor approved, roles:", config.auditors[i], uint256(roles));
            } else {
                console2.log("M005 auditor kept, roles:", config.auditors[i], uint256(roles));
            }
        }
    }

    /// @notice The role mask M005 gives each auditor in `config.auditors`.
    function auditorRoleMask(Config memory config, AntseedAuditorRegistry auditorRegistry)
        public
        view
        returns (uint32)
    {
        if (config.auditorRoleMask != 0) return uint32(config.auditorRoleMask);
        return auditorRegistry.ROLE_KBF() | auditorRegistry.ROLE_BILLING() | auditorRegistry.ROLE_TEE_ATTESTATION();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _check(Config memory config, Deployment memory d) private view {
        address gate = IM005UsageAccounting(config.usageAccounting).emissionsGate();
        address auditors = address(d.auditorRegistry);
        address registry = address(d.verificationRegistry);
        address rewards = address(d.rewards);

        require(address(d.auditorRegistry.emissionsGate()) == gate, "M005: wrong auditor registry gate");
        require(d.verificationRegistry.emissionsGate() == gate, "M005: wrong verification registry gate");
        require(address(d.rewards.emissionsGate()) == gate, "M005: wrong rewards gate");
        require(d.rewards.minterId() == V2_MINTER_ID, "M005: wrong rewards minter id");
        require(address(d.boundaries.emissionsGate()) == gate, "M005: wrong boundaries gate");
        require(d.boundaries.blockhashStore() == config.blockhashStore, "M005: wrong boundaries blockhash store");
        require(address(d.policy.verificationRegistry()) == registry, "M005: wrong policy registry");
        require(address(d.policy.sellerPools()) == config.sellerPools, "M005: wrong policy seller pools");

        _checkModule(address(d.kbf), auditors, registry, gate);
        require(address(d.kbf.rewards()) == rewards, "M005: wrong KBF rewards");
        require(address(d.kbf.sellerPools()) == config.sellerPools, "M005: wrong KBF seller pools");
        require(address(d.kbf.identityRegistry()) == config.identityRegistry, "M005: wrong KBF identity registry");
        _checkModule(address(d.billing), auditors, registry, gate);
        require(address(d.billing.rewards()) == rewards, "M005: wrong billing rewards");
        require(address(d.billing.sellerPools()) == config.sellerPools, "M005: wrong billing seller pools");
        require(
            address(d.billing.identityRegistry()) == config.identityRegistry, "M005: wrong billing identity registry"
        );
        _checkModule(address(d.captive), auditors, registry, gate);
        require(address(d.captive.usageAccounting()) == config.usageAccounting, "M005: wrong captive usage accounting");
        require(address(d.captive.sellerPools()) == config.sellerPools, "M005: wrong captive seller pools");
        _checkModule(address(d.tee), auditors, registry, gate);
        require(address(d.tee.identityRegistry()) == config.identityRegistry, "M005: wrong TEE identity registry");

        _checkOwner(auditors, config.owner);
        _checkOwner(registry, config.owner);
        _checkOwner(rewards, config.owner);
        _checkOwner(address(d.policy), config.owner);
        _checkOwner(address(d.kbf), config.owner);
        _checkOwner(address(d.billing), config.owner);
        _checkOwner(address(d.captive), config.owner);
        _checkOwner(address(d.tee), config.owner);

        _checkAudit(d.rewards, address(d.kbf));
        _checkAudit(d.rewards, address(d.billing));
    }

    function _checkModule(address module, address auditors, address registry, address gate) private view {
        AntseedKbfAuditsV2 m = AntseedKbfAuditsV2(module); // every module shares the base getters
        require(address(m.auditorRegistry()) == auditors, "M005: wrong module auditor registry");
        require(address(m.verificationRegistry()) == registry, "M005: wrong module verification registry");
        require(m.emissionsGate() == gate, "M005: wrong module gate");
    }

    function _checkOwner(address target, address owner) private view {
        require(AntseedVerificationRegistry(target).owner() == owner, "M005: wrong owner");
        require(AntseedVerificationRegistry(target).pendingOwner() == address(0), "M005: pending ownership transfer");
    }

    /// @dev Listed as `PRO_RATA` (a mode is fixed for life); whether it is allowed is the owner's call.
    function _checkAudit(AntseedVerificationRewards rewards, address audit) private view {
        AntseedVerificationRewards.AuditConfig memory c = rewards.auditConfig(audit);
        require(c.listed, "M005: audit not listed on rewards");
        require(c.mode == IAntseedVerificationRewards.AuditMode.PRO_RATA, "M005: audit not pro rata");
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
            && s.maxBuyerBonusBps == g.maxBuyerBonusBps && s.canRevokeBonuses == g.canRevokeBonuses
            && s.canDisqualifyStanding == g.canDisqualifyStanding;
    }

    /// @dev A nonce that lands just after an earlier M005 deployment from the same owner (the operator
    ///      re-ran with the then-current nonce instead of the original N) would deploy a second set. An
    ///      auditor registry of this gate and owner in the `EARLIER_DEPLOYMENT_LOOKBACK` nonces before N
    ///      marks that set.
    function _rejectEarlierDeployment(Config memory config, address gate) private view {
        for (uint256 back = 1; back <= EARLIER_DEPLOYMENT_LOOKBACK && back <= config.deploymentNonce; ++back) {
            uint256 nonce = config.deploymentNonce - back;
            address candidate = vm.computeCreateAddress(config.owner, nonce);
            if (_isAuditorRegistry(candidate, gate, config.owner)) {
                revert(
                    string.concat(
                        "M005: an M005 deployment already starts at nonce ",
                        vm.toString(nonce),
                        "; resume it with VERIFICATION_V2_DEPLOYMENT_NONCE=",
                        vm.toString(nonce)
                    )
                );
            }
        }
    }

    function _isAuditorRegistry(address candidate, address gate, address owner) private view returns (bool) {
        if (candidate.code.length == 0) return false;
        (bool ok, bytes memory data) = candidate.staticcall(abi.encodeWithSignature("ROLE_KBF()"));
        if (!ok || data.length != 32 || abi.decode(data, (uint256)) != 1) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("emissionsGate()"));
        if (!ok || data.length != 32 || abi.decode(data, (address)) != gate) return false;
        (ok, data) = candidate.staticcall(abi.encodeWithSignature("owner()"));
        return ok && data.length == 32 && abi.decode(data, (address)) == owner;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        LOGS
    // ═══════════════════════════════════════════════════════════════════

    function _logPlan(Config memory config, address[9] memory p) private view {
        console2.log("M005 owner:", config.owner);
        console2.log("M005 deployment nonce N:", config.deploymentNonce);
        string[9] memory names = [
            string("AntseedAuditorRegistry"),
            "AntseedVerificationRegistry",
            "AntseedVerificationRewards",
            "AntseedEpochBoundaries",
            "AntseedVerificationPointsPolicyV2",
            "AntseedKbfAuditsV2",
            "AntseedBillingAudits",
            "AntseedCaptiveBaseAudits",
            "AntseedTeeAttestationAudits"
        ];
        for (uint256 i; i < CONTRACT_COUNT; ++i) {
            console2.log(
                string.concat(
                    "M005 N+",
                    vm.toString(i),
                    " ",
                    names[i],
                    " ",
                    vm.toString(p[i]),
                    p[i].code.length == 0 ? " (to deploy)" : " (deployed)"
                )
            );
        }
        console2.log("M005 epoch boundaries block hash store:", config.blockhashStore);
    }

    function _logSlot(AntseedVerificationRegistry registry, uint8 slot, string memory name, string memory action)
        private
        view
    {
        AntseedVerificationRegistry.ModuleSlot memory s = registry.moduleSlot(slot);
        console2.log(
            string.concat(
                "M005 slot ",
                vm.toString(uint256(slot)),
                " ",
                name,
                ": ",
                action,
                "; enabled=",
                vm.toString(s.enabled),
                " canRevokeBonuses=",
                vm.toString(s.canRevokeBonuses),
                " canDisqualifyStanding=",
                vm.toString(s.canDisqualifyStanding)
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

    function _severityName(AntseedBillingAudits.Severity severity) private pure returns (string memory) {
        if (severity == AntseedBillingAudits.Severity.DISABLED) return "DISABLED";
        if (severity == AntseedBillingAudits.Severity.OBSERVE) return "OBSERVE";
        if (severity == AntseedBillingAudits.Severity.MINOR) return "MINOR";
        if (severity == AntseedBillingAudits.Severity.SEVERE) return "SEVERE";
        return "CRITICAL";
    }

    function _expectNonce(Config memory config, uint256 offset) private view {
        require(vm.getNonce(config.owner) == config.deploymentNonce + offset, "M005: deployment nonce changed");
    }

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M005: wrong chain");
        require(config.registry.code.length > 0, "M005: missing registry");
        require(config.identityRegistry.code.length > 0, "M005: missing identity registry");
        require(
            IAntseedRegistry(config.registry).identityRegistry() == config.identityRegistry,
            "M005: wrong identity registry"
        );
        require(config.sellerPools.code.length > 0, "M005: missing seller pools");
        require(config.usageAccounting.code.length > 0, "M005: missing usage accounting");
        require(
            IM005UsageAccounting(config.usageAccounting).sellerPools() == config.sellerPools,
            "M005: wrong usage accounting seller pools"
        );
        require(
            IAntseedRegistry(config.registry).emissions() == config.usageAccounting,
            "M005: registry emissions is not usage accounting"
        );
        address gate = IM005UsageAccounting(config.usageAccounting).emissionsGate();
        require(gate.code.length > 0, "M005: missing emissions gate");
        require(IAntseedEpochSchedule(gate).epochDuration() != 0, "M005: gate has no epoch schedule");
        require(config.pointsPolicyRegistry.code.length > 0, "M005: missing points policy registry");
        require(
            IM005UsageAccounting(config.usageAccounting).pointsPolicy() == config.pointsPolicyRegistry,
            "M005: wrong points policy registry"
        );
        require(config.owner != address(0), "M005: missing owner");
        require(
            config.blockhashStore == address(0) || config.blockhashStore.code.length > 0,
            "M005: missing blockhash store"
        );
        require(
            config.chainId != BASE_MAINNET_CHAIN_ID || config.blockhashStore != address(0)
                || config.allowNoBlockhashStore,
            "M005: Base mainnet needs EPOCH_BOUNDARIES_BLOCKHASH_STORE (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)"
        );
        require(config.kbfShareBps + config.billingShareBps <= BPS, "M005: audit shares above 100%");
        require(
            config.excessivePriceSeverity == AntseedBillingAudits.Severity.OBSERVE
                || config.excessivePriceSeverity == AntseedBillingAudits.Severity.CRITICAL,
            "M005: excessive price severity must be OBSERVE or CRITICAL"
        );
        require(
            config.rewardsStartEpoch == UNSET || config.rewardsStartEpoch < type(uint64).max,
            "M005: rewards start epoch too large"
        );
        uint256 epochDuration = IAntseedEpochSchedule(gate).epochDuration();
        require(
            config.registryGraceSeconds == UNSET || config.registryGraceSeconds <= epochDuration,
            "M005: registry grace above one epoch"
        );
        require(
            config.rewardsGraceSeconds == UNSET || config.rewardsGraceSeconds <= epochDuration,
            "M005: rewards grace above one epoch"
        );
        require(
            config.registryClaimDelayEpochs == UNSET || config.registryClaimDelayEpochs <= MAX_CLAIM_DELAY_EPOCHS,
            "M005: registry claim delay above 8 epochs"
        );
        require(
            config.rewardsClaimDelayEpochs == UNSET || config.rewardsClaimDelayEpochs <= MAX_CLAIM_DELAY_EPOCHS,
            "M005: rewards claim delay above 8 epochs"
        );
        _validateGuardrails(config.kbfSlot);
        _validateGuardrails(config.captiveSlot);
        _validateGuardrails(config.teeSlot);
        _validateGuardrails(config.billingSlot);
        require(config.auditorRoleMask <= type(uint32).max, "M005: auditor role mask too large");
        for (uint256 i; i < config.auditors.length; ++i) {
            require(config.auditors[i] != address(0), "M005: zero auditor");
        }
    }

    function _validateGuardrails(AntseedVerificationRegistry.ModuleGuardrails memory g) private pure {
        require(g.minSellerCapBps <= BPS && g.minBuyerCapBps <= BPS, "M005: slot cap above 10000");
        require(
            g.maxSellerBonusBps <= MAX_BONUS_BPS && g.maxBuyerBonusBps <= MAX_BONUS_BPS, "M005: slot bonus above 5000"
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
        g.canDisqualifyStanding = vm.envOr(string.concat(p, "CAN_DISQUALIFY_STANDING"), g.canDisqualifyStanding);
        return g;
    }

    function _envBps(string memory name, uint16 defaultValue) private view returns (uint16) {
        uint256 value = vm.envOr(name, uint256(defaultValue));
        require(value <= BPS, string.concat("M005: ", name, " above 10000"));
        return uint16(value);
    }
}
