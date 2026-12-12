// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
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
///         timing settings, rewards start epoch and auditor roles.
///         Re-runnable: deploys whose predicted address has code, and wiring already in place, are
///         skipped. The emissions gate minter and the points policy registry belong to other owners
///         and stay manual; see README.
contract M005DeployVerificationModules is Script {
    bytes32 public constant V2_MINTER_ID = keccak256("antseed.emissions.verification.v2");
    uint256 public constant BPS = 10_000;
    /// @notice Marks an optional setting that is left as the contract has it.
    uint256 public constant UNSET = type(uint256).max;

    uint8 public constant KBF_SLOT = 0;
    uint8 public constant CAPTIVE_SLOT = 1;
    uint8 public constant TEE_SLOT = 2;
    uint8 public constant BILLING_SLOT = 3;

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
        /// @dev Tier-3 block hash source of the epoch boundaries; zero for none.
        address blockhashStore;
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
            g.canSetFault = true;
            g.maxSellerBonusBps = 2_000;
            g.maxBuyerBonusBps = 2_000;
        } else if (slot == CAPTIVE_SLOT || slot == BILLING_SLOT) {
            g.canSetFault = true;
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
        if (d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE) != config.excessivePriceSeverity) {
            d.billing.setCheckSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE, config.excessivePriceSeverity);
        }
        _wireTiming(config, d);
        _wireAuditors(config, d);
        vm.stopBroadcast();

        _check(config, d);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WIRING
    // ═══════════════════════════════════════════════════════════════════

    function _wireSlots(Config memory config, Deployment memory d) private {
        _setSlot(d.verificationRegistry, KBF_SLOT, address(d.kbf), config.kbfSlot);
        _setSlot(d.verificationRegistry, CAPTIVE_SLOT, address(d.captive), config.captiveSlot);
        _setSlot(d.verificationRegistry, TEE_SLOT, address(d.tee), config.teeSlot);
        _setSlot(d.verificationRegistry, BILLING_SLOT, address(d.billing), config.billingSlot);
    }

    function _setSlot(
        AntseedVerificationRegistry registry,
        uint8 slot,
        address module,
        AntseedVerificationRegistry.ModuleGuardrails memory g
    ) private {
        if (!_slotMatches(registry, slot, module, g)) registry.setModule(slot, module, g);
    }

    /// @dev Shares are lowered before they are raised, so the total never passes 100% on the way.
    function _wireRewards(Config memory config, Deployment memory d) private {
        AntseedVerificationRewards rewards = d.rewards;
        address kbf = address(d.kbf);
        address billing = address(d.billing);
        IAntseedVerificationRewards.AuditMode proRata = IAntseedVerificationRewards.AuditMode.PRO_RATA;
        if (!rewards.isAudit(kbf)) rewards.setAudit(kbf, true, proRata);
        if (!rewards.isAudit(billing)) rewards.setAudit(billing, true, proRata);
        if (config.billingShareBps < rewards.auditShareBps(billing)) {
            rewards.setAuditShareBps(billing, uint16(config.billingShareBps));
        }
        if (rewards.auditShareBps(kbf) != config.kbfShareBps) {
            rewards.setAuditShareBps(kbf, uint16(config.kbfShareBps));
        }
        if (rewards.auditShareBps(billing) != config.billingShareBps) {
            rewards.setAuditShareBps(billing, uint16(config.billingShareBps));
        }
        if (config.rewardsStartEpoch != UNSET) {
            uint64 start = uint64(config.rewardsStartEpoch);
            if (rewards.auditConfig(kbf).rewardsStartEpoch != start) rewards.setRewardsStartEpoch(kbf, start);
            if (rewards.auditConfig(billing).rewardsStartEpoch != start) rewards.setRewardsStartEpoch(billing, start);
        }
    }

    function _wireTiming(Config memory config, Deployment memory d) private {
        AntseedVerificationRegistry registry = d.verificationRegistry;
        AntseedVerificationRewards rewards = d.rewards;
        if (config.registryGraceSeconds != UNSET && registry.graceSeconds() != config.registryGraceSeconds) {
            registry.setGraceSeconds(uint32(config.registryGraceSeconds));
        }
        if (config.registryClaimDelayEpochs != UNSET && registry.claimDelayEpochs() != config.registryClaimDelayEpochs)
        {
            registry.setClaimDelayEpochs(uint8(config.registryClaimDelayEpochs));
        }
        if (config.rewardsGraceSeconds != UNSET && rewards.graceSeconds() != config.rewardsGraceSeconds) {
            rewards.setGraceSeconds(uint32(config.rewardsGraceSeconds));
        }
        if (config.rewardsClaimDelayEpochs != UNSET && rewards.claimDelayEpochs() != config.rewardsClaimDelayEpochs) {
            rewards.setClaimDelayEpochs(uint8(config.rewardsClaimDelayEpochs));
        }
    }

    function _wireAuditors(Config memory config, Deployment memory d) private {
        uint32 mask = auditorRoleMask(config, d.auditorRegistry);
        for (uint256 i; i < config.auditors.length; ++i) {
            if (d.auditorRegistry.roles(config.auditors[i]) != mask) {
                d.auditorRegistry.setAuditorRoles(config.auditors[i], mask);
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

        AntseedVerificationRegistry vr = d.verificationRegistry;
        require(_slotMatches(vr, KBF_SLOT, address(d.kbf), config.kbfSlot), "M005: wrong KBF slot");
        require(_slotMatches(vr, CAPTIVE_SLOT, address(d.captive), config.captiveSlot), "M005: wrong captive slot");
        require(_slotMatches(vr, TEE_SLOT, address(d.tee), config.teeSlot), "M005: wrong TEE slot");
        require(_slotMatches(vr, BILLING_SLOT, address(d.billing), config.billingSlot), "M005: wrong billing slot");

        _checkAudit(d.rewards, address(d.kbf), config.kbfShareBps, config.rewardsStartEpoch);
        _checkAudit(d.rewards, address(d.billing), config.billingShareBps, config.rewardsStartEpoch);
        require(
            d.billing.checkSeverity(BillingCodes.CHECK_EXCESSIVE_PRICE) == config.excessivePriceSeverity,
            "M005: wrong excessive price severity"
        );

        uint32 mask = auditorRoleMask(config, d.auditorRegistry);
        for (uint256 i; i < config.auditors.length; ++i) {
            require(d.auditorRegistry.roles(config.auditors[i]) == mask, "M005: wrong auditor roles");
        }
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

    function _checkAudit(AntseedVerificationRewards rewards, address audit, uint256 shareBps, uint256 start)
        private
        view
    {
        AntseedVerificationRewards.AuditConfig memory c = rewards.auditConfig(audit);
        require(c.allowed, "M005: audit not allowed on rewards");
        require(c.mode == IAntseedVerificationRewards.AuditMode.PRO_RATA, "M005: audit not pro rata");
        require(rewards.auditShareBps(audit) == shareBps, "M005: wrong audit share");
        if (start != UNSET) require(c.rewardsStartEpoch == start, "M005: wrong rewards start epoch");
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
            && s.maxBuyerBonusBps == g.maxBuyerBonusBps && s.canSetFault == g.canSetFault
            && s.canDisqualifyStanding == g.canDisqualifyStanding;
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
        require(
            config.registryGraceSeconds == UNSET || config.registryGraceSeconds <= type(uint32).max,
            "M005: registry grace too large"
        );
        require(
            config.rewardsGraceSeconds == UNSET || config.rewardsGraceSeconds <= type(uint32).max,
            "M005: rewards grace too large"
        );
        require(
            config.registryClaimDelayEpochs == UNSET || config.registryClaimDelayEpochs <= type(uint8).max,
            "M005: registry claim delay too large"
        );
        require(
            config.rewardsClaimDelayEpochs == UNSET || config.rewardsClaimDelayEpochs <= type(uint8).max,
            "M005: rewards claim delay too large"
        );
        require(config.auditorRoleMask <= type(uint32).max, "M005: auditor role mask too large");
        for (uint256 i; i < config.auditors.length; ++i) {
            require(config.auditors[i] != address(0), "M005: zero auditor");
        }
    }

    function _envGuardrails(string memory prefix, AntseedVerificationRegistry.ModuleGuardrails memory g)
        private
        view
        returns (AntseedVerificationRegistry.ModuleGuardrails memory)
    {
        string memory p = string.concat(prefix, "_SLOT_");
        g.enabled = vm.envOr(string.concat(p, "ENABLED"), g.enabled);
        g.canSetFault = vm.envOr(string.concat(p, "CAN_SET_FAULT"), g.canSetFault);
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
