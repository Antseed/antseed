// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";

import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedUsageRewards } from "../emissions/AntseedUsageRewards.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedLegacyEmissionsEscrow } from "../emissions/AntseedLegacyEmissionsEscrow.sol";
import { AntseedSellerPoolsRewards } from "../emissions/AntseedSellerPoolsRewards.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedWashTradingRegistry } from "../integrity/AntseedWashTradingRegistry.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedWashTradingPointsPolicy } from "../policies/AntseedWashTradingPointsPolicy.sol";
import { AntseedPositionInit } from "../sellers/AntseedPositionInit.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { AntseedSellerRegistry } from "../sellers/AntseedSellerRegistry.sol";
import { AntseedVerificationRegistry } from "../verification/AntseedVerificationRegistry.sol";
import { AntseedVerificationRewards } from "../verification/AntseedVerificationRewards.sol";
import { AntseedKbfAuditsV2 } from "../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../verification/modules/AntseedTeeAttestationAudits.sol";
import { M008DeployBillingAudits } from "./migrations/M008BillingAudits/DeployBillingAudits.s.sol";
import {
    WashTradingDevelopmentBlockhashStore,
    WashTradingDevelopmentVerifier
} from "../test/mocks/WashTradingDevelopmentE2E.sol";

interface ILocalAntsAdmin {
    function owner() external view returns (address);
    function setRegistry(address registry) external;
    function setTransferWhitelist(address account, bool allowed) external;
}

interface ILocalLegacyEmissionsAdmin {
    function owner() external view returns (address);
    function setRegistry(address registry) external;
}

/**
 * @title DeployLocalFull
 * @notice Local Anvil (chain 31337) only. Lays the rest of the production contract stack on top of
 *         script/Deploy.s.sol so a fresh local chain has the layout Base runs: the recognized-usage stack
 *         (M001), free usage and the verification contracts (M003). The worktree testbench
 *         (e2e/testbench/lib/local-deploy.mjs) runs, in order:
 *           1. script/Deploy.s.sol (payments, legacy staking and emissions, stats, deposit relay)
 *           2. anvil_setCode: ANTSToken's runtime and storage copied to AntseedEmissionsGate.ANTS_TOKEN, the
 *              mainnet address the gate hardcodes
 *           3. this script's run(): M001 Deploy.s.sol's broadcast, adapted as listed below
 *           4. a warp past the gate's effective epoch boundary
 *           5. script/migrations/M001RecognizedUsage/Cutover.s.sol, unchanged (no DIEM proxy, as on testnets)
 *           6. script/DeployFreeUsage.s.sol, unchanged
 *           7. script/migrations/M003VerificationRegistry/Deploy.s.sol, unchanged
 *           8. this script's wireVerification(): M003's manual owner steps 1 and 3
 *
 *         Differences from M001 Deploy.s.sol, all because a fresh chain has no history:
 *           - the registry is pointed at the ANTS token at the gate's hardcoded address, and gets a team wallet;
 *           - the wash-trading registry uses the development verifier and blockhash store from
 *             test/mocks/WashTradingDevelopmentE2E.sol;
 *           - the legacy (V1) emissions clock starts at the local deploy, not at the gate's genesis, so the
 *             clock-equality and epoch-boundary guards are skipped. The legacy escrow is still funded and wired,
 *             so the pre-effective ANTS supply exists as on Base.
 *
 * Env (all optional except ANTSEED_REGISTRY and ANTS_TOKEN):
 *   DEPLOYER_PRIVATE_KEY  Broadcaster key (default: anvil account 0, the Deploy.s.sol deployer).
 *   ANTSEED_REGISTRY      AntseedRegistry from Deploy.s.sol.
 *   ANTS_TOKEN            The ANTS token copied to AntseedEmissionsGate.ANTS_TOKEN.
 *   TEAM_WALLET           Registry team wallet (default: anvil account 8).
 *   VERIFICATION_WALLET   Verification bucket controller until wireVerification() (default: anvil account 9).
 *   The gate takes one minter per controller, so these differ from each other and from the protocol reserve
 *   (Deploy.s.sol's deployer).
 */
contract DeployLocalFull is Script {
    bytes32 public constant VERIFICATION_MINTER_ID = keccak256("antseed.emissions.verification.v1");
    bytes32 public constant VERIFICATION_V2_MINTER_ID = keccak256("antseed.emissions.verification.v2");
    bytes32 public constant SELLER_POOLS_MINTER_ID = keccak256("antseed.emissions.seller-pools.v1");
    bytes32 public constant USAGE_MINTER_ID = keccak256("antseed.emissions.usage.v1");
    bytes32 public constant DEVELOPMENT_PROGRAM_VKEY = keccak256("antseed.local.wash-trading.vkey");
    /// @dev The TEE attestation module's slot, as in M007.
    uint8 internal constant TEE_SLOT = 1;
    uint256 internal constant ANVIL_ACCOUNT_0_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address internal constant ANVIL_ACCOUNT_8 = 0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f;
    address internal constant ANVIL_ACCOUNT_9 = 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720;

    function run() external {
        require(block.chainid == 31337, "DeployLocalFull: local Anvil (31337) only");
        uint256 key = vm.envOr("DEPLOYER_PRIVATE_KEY", ANVIL_ACCOUNT_0_KEY);
        address deployer = vm.addr(key);
        AntseedRegistry registry = AntseedRegistry(vm.envAddress("ANTSEED_REGISTRY"));
        address antsToken = vm.envAddress("ANTS_TOKEN");
        address teamWallet = vm.envOr("TEAM_WALLET", ANVIL_ACCOUNT_8);
        address verificationWallet = vm.envOr("VERIFICATION_WALLET", ANVIL_ACCOUNT_9);

        address existingEmissions = registry.emissions();
        address existingChannels = registry.channels();
        address existingDeposits = registry.deposits();
        address existingStaking = registry.staking();
        address identityRegistry = registry.identityRegistry();
        address protocolReserve = registry.protocolReserve();
        require(antsToken.code.length > 0, "ANTS token has no code at ANTS_TOKEN");
        require(existingEmissions != address(0) && existingChannels != address(0), "run script/Deploy.s.sol first");
        require(existingDeposits != address(0) && existingStaking != address(0), "run script/Deploy.s.sol first");
        require(identityRegistry != address(0) && protocolReserve != address(0), "registry is not wired");
        require(ILocalAntsAdmin(antsToken).owner() == deployer, "deployer must own ANTSToken");
        require(ILocalLegacyEmissionsAdmin(existingEmissions).owner() == deployer, "deployer must own legacy emissions");

        vm.startBroadcast(key);

        registry.setAntsToken(antsToken);
        if (registry.teamWallet() == address(0)) registry.setTeamWallet(teamWallet);

        WashTradingDevelopmentBlockhashStore blockhashStore = new WashTradingDevelopmentBlockhashStore();
        WashTradingDevelopmentVerifier verifier =
            new WashTradingDevelopmentVerifier(DEVELOPMENT_PROGRAM_VKEY, bytes32(0), bytes32(0));
        AntseedWashTradingRegistry washTradingRegistry = new AntseedWashTradingRegistry(
            address(verifier), verifier.VERIFIER_HASH(), address(blockhashStore), DEVELOPMENT_PROGRAM_VKEY, 1, 1
        );

        // From here on, M001 Deploy.s.sol's broadcast in the same order.
        AntseedEmissionsGate gate = new AntseedEmissionsGate(registry.teamWallet(), protocolReserve, 15_000, 15_000);
        require(gate.ANTS_TOKEN() == antsToken, "ANTS_TOKEN is not the gate's hardcoded ANTS token");
        uint256 effectiveEpoch = gate.effectiveEpoch();

        AntseedSellerPools sellerPools =
            new AntseedSellerPools(antsToken, address(gate), identityRegistry, existingStaking);
        AntseedSellerRegistry sellerRegistry =
            new AntseedSellerRegistry(identityRegistry, address(sellerPools), existingStaking);
        sellerPools.setStakingSource(address(sellerRegistry));
        gate.setMinter(VERIFICATION_MINTER_ID, verificationWallet, 10_000, true);

        AntseedPositionInit positionInit =
            new AntseedPositionInit(address(sellerPools), existingStaking, 1 ether, effectiveEpoch + 104);
        AntseedUsageAccounting usageAccounting =
            new AntseedUsageAccounting(address(sellerPools), existingChannels, address(gate));
        AntseedPointsPolicyRegistry pointsPolicyRegistry = new AntseedPointsPolicyRegistry(deployer);
        AntseedWashTradingPointsPolicy washTradingPointsPolicy =
            new AntseedWashTradingPointsPolicy(address(washTradingRegistry));
        pointsPolicyRegistry.registerPolicy(address(washTradingPointsPolicy));
        usageAccounting.setPointsPolicy(address(pointsPolicyRegistry));

        AntseedSellerPoolsRewards sellerPoolsRewards =
            new AntseedSellerPoolsRewards(address(gate), address(sellerPools), address(usageAccounting));
        AntseedUsageRewards usageRewards =
            new AntseedUsageRewards(address(gate), address(usageAccounting), identityRegistry, existingDeposits);
        usageRewards.setSellerPools(address(sellerPools));
        usageAccounting.setUsageRewards(address(usageRewards));
        usageRewards.setClaimForwarder(address(usageAccounting));

        AntseedLegacyEmissionsEscrow legacyEscrow =
            new AntseedLegacyEmissionsEscrow(address(registry), existingEmissions);

        ILocalAntsAdmin(antsToken).setTransferWhitelist(address(sellerPools), true);
        ILocalAntsAdmin(antsToken).setTransferWhitelist(address(usageRewards), true);
        ILocalAntsAdmin(antsToken).setTransferWhitelist(address(sellerPoolsRewards), true);
        ILocalAntsAdmin(antsToken).setTransferWhitelist(address(legacyEscrow), true);
        ILocalAntsAdmin(antsToken).setTransferWhitelist(address(positionInit), true);
        sellerPools.setRewardStaker(address(sellerPoolsRewards), true);
        gate.setMinter(SELLER_POOLS_MINTER_ID, address(sellerPoolsRewards), 40_000, true);
        gate.setMinter(USAGE_MINTER_ID, address(usageRewards), 20_000, true);

        ILocalAntsAdmin(antsToken).setRegistry(address(gate));
        uint256 escrowAmount = gate.fundLegacyEscrow(address(legacyEscrow));
        ILocalLegacyEmissionsAdmin(existingEmissions).setRegistry(address(legacyEscrow));

        vm.stopBroadcast();

        require(gate.owner() == deployer, "unexpected gate owner");
        require(pointsPolicyRegistry.policyCount() == 1, "unexpected points policy count");
        console.log("WashTradingRegistry:     ", address(washTradingRegistry));
        console.log("EmissionsGate:           ", address(gate));
        console.log("SellerPools:             ", address(sellerPools));
        console.log("SellerRegistry:          ", address(sellerRegistry));
        console.log("PositionInit:            ", address(positionInit));
        console.log("UsageAccounting:         ", address(usageAccounting));
        console.log("PointsPolicyRegistry:    ", address(pointsPolicyRegistry));
        console.log("WashTradingPointsPolicy: ", address(washTradingPointsPolicy));
        console.log("SellerPoolsRewards:      ", address(sellerPoolsRewards));
        console.log("UsageRewards:            ", address(usageRewards));
        console.log("LegacyEmissionsEscrow:   ", address(legacyEscrow));
        console.log("Legacy escrow funded:    ", escrowAmount);
        console.log("Effective epoch:         ", effectiveEpoch);
    }

    /**
     * @notice M003's manual owner steps 1 and 3 (script/migrations/M003VerificationRegistry/README.md): the
     *         verification bucket moves to the results layer and the verification points policy is registered.
     *         Auditor approvals and the rewards start epoch (steps 2 and 4) are left to the scenario that needs them.
     *
     * Env: DEPLOYER_PRIVATE_KEY (optional), EMISSIONS_GATE, POINTS_POLICY_REGISTRY, VERIFICATION_RESULTS,
     *      VERIFICATION_POINTS_POLICY.
     */
    function wireVerification() external {
        require(block.chainid == 31337, "DeployLocalFull: local Anvil (31337) only");
        uint256 key = vm.envOr("DEPLOYER_PRIVATE_KEY", ANVIL_ACCOUNT_0_KEY);
        AntseedEmissionsGate gate = AntseedEmissionsGate(vm.envAddress("EMISSIONS_GATE"));
        AntseedPointsPolicyRegistry pointsPolicyRegistry =
            AntseedPointsPolicyRegistry(vm.envAddress("POINTS_POLICY_REGISTRY"));
        address results = vm.envAddress("VERIFICATION_RESULTS");
        address policy = vm.envAddress("VERIFICATION_POINTS_POLICY");
        vm.startBroadcast(key);
        (address controller,,) = gate.minters(VERIFICATION_MINTER_ID);
        if (controller != results) gate.setMinterController(VERIFICATION_MINTER_ID, results);
        if (!pointsPolicyRegistry.isPolicyRegistered(policy)) pointsPolicyRegistry.registerPolicy(policy);
        vm.stopBroadcast();
        (controller,,) = gate.minters(VERIFICATION_MINTER_ID);
        require(controller == results, "verification bucket not on the results layer");
        require(pointsPolicyRegistry.isPolicyRegistered(policy), "verification points policy not registered");
    }

    /**
     * @notice M006's manual owner steps (script/migrations/M006VerificationModules/README.md), not part of run():
     *         a) the verification bucket moves to the V2 rewards contract under its own minter id: the V1 minter's
     *            share drops to 0 (`removeMinter`, which keeps its controller so M003's earlier epochs stay
     *            claimable) and the V2 rewards contract becomes minter `VERIFICATION_V2_MINTER_ID` with that
     *            share. Both changes apply from the next epoch, and are refused unless KBF is an allowed
     *            audit with a share and started rewards by then, so no epoch has a V2 budget nobody can earn;
     *         b) the points policy cutover: the V1 verification points policy is removed (the named `policyV1`,
     *            or when omitted any registered policy whose `results()` matches the gate's V1 verification
     *            controller and whose `usageAccounting()` matches the registry's usage accounting), the V2
     *            verification registry is registered on the live points policy registry attached to usage
     *            accounting and switched on, so the two are never active together.
     *         Idempotent: steps already in place are skipped. A local chain whose policy swap stopped part way is
     *         started again. The KBF module is read from the verification registry's slot 0.
     *
     * Env: DEPLOYER_PRIVATE_KEY (optional), EMISSIONS_GATE, POINTS_POLICY_REGISTRY, VERIFICATION_REGISTRY (V2),
     *      VERIFICATION_REWARDS (V2),
     *      VERIFICATION_POINTS_POLICY (V1, optional),
     *      VERIFICATION_V2_MINTER_SHARE (optional, out of the gate's 100,000; default: the V1 minter's share).
     */
    function wireVerificationV2() external {
        wireVerificationV2With(
            WireVerificationV2({
                deployerKey: vm.envOr("DEPLOYER_PRIVATE_KEY", ANVIL_ACCOUNT_0_KEY),
                gate: vm.envAddress("EMISSIONS_GATE"),
                pointsPolicyRegistry: vm.envAddress("POINTS_POLICY_REGISTRY"),
                verificationRegistry: vm.envAddress("VERIFICATION_REGISTRY"),
                rewards: vm.envAddress("VERIFICATION_REWARDS"),
                policyV1: vm.envOr("VERIFICATION_POINTS_POLICY", address(0)),
                minterShare: vm.envOr("VERIFICATION_V2_MINTER_SHARE", uint256(0))
            })
        );
    }

    /// @notice What `wireVerificationV2()` reads from the environment. `policyV1` 0: none named (registered
    ///         V1 policies are still found and removed); `minterShare` 0: the V1 verification minter's
    ///         current share.
    struct WireVerificationV2 {
        uint256 deployerKey;
        address gate;
        address pointsPolicyRegistry;
        address verificationRegistry;
        address rewards;
        address policyV1;
        uint256 minterShare;
    }

    /// @notice `wireVerificationV2()` with its settings passed in.
    function wireVerificationV2With(WireVerificationV2 memory w) public {
        require(block.chainid == 31337, "DeployLocalFull: local Anvil (31337) only");
        uint256 key = w.deployerKey;
        address deployer = vm.addr(key);
        AntseedEmissionsGate gate = AntseedEmissionsGate(w.gate);
        AntseedPointsPolicyRegistry pointsPolicyRegistry = AntseedPointsPolicyRegistry(w.pointsPolicyRegistry);
        AntseedVerificationRewards rewards = AntseedVerificationRewards(w.rewards);
        AntseedVerificationRegistry verificationRegistry = AntseedVerificationRegistry(w.verificationRegistry);
        address policyV1 = w.policyV1;
        require(address(rewards.emissionsGate()) == address(gate), "V2 rewards on another emissions gate");
        require(verificationRegistry.emissionsGate() == address(gate), "V2 registry on another emissions gate");
        address usageAccounting = address(verificationRegistry.usageAccounting());
        require(
            address(verificationRegistry.usageAccounting().pointsPolicy()) == address(pointsPolicyRegistry),
            "points policy registry not active on usage accounting"
        );
        require(rewards.minterId() == VERIFICATION_V2_MINTER_ID, "V2 rewards deployed for another minter id");
        require(gate.owner() == deployer, "deployer must own the emissions gate");
        require(pointsPolicyRegistry.owner() == deployer, "deployer must own the points policy registry");
        require(verificationRegistry.owner() == deployer, "deployer must own the V2 verification registry");

        (address v1Controller, uint32 v1Share,) = gate.minters(VERIFICATION_MINTER_ID);
        (address v2Controller, uint32 v2Share,) = gate.minters(VERIFICATION_V2_MINTER_ID);
        bool v2Wired = v2Controller == address(rewards) && v2Share != 0;
        uint256 share = w.minterShare != 0 ? w.minterShare : v1Share;
        // If an interrupted cutover already removed V1 before setting V2, recover the removed V1 share
        // from V1's still-active epoch budget (checking the previous epoch if a rollover happened mid-resume).
        if (share == 0 && !v2Wired && v1Controller != address(0)) {
            uint256 epoch = gate.currentEpoch();
            uint256 budget = gate.minterEpochBudget(VERIFICATION_MINTER_ID, epoch);
            if (budget == 0 && epoch > 0) {
                --epoch;
                budget = gate.minterEpochBudget(VERIFICATION_MINTER_ID, epoch);
            }
            uint256 emission = gate.getEpochEmission(epoch);
            if (budget != 0 && emission != 0) {
                share = (budget * gate.SHARE_DENOMINATOR() + emission - 1) / emission;
            }
        }
        require(v2Wired || (share != 0 && share <= type(uint32).max), "no share for the V2 verification minter");

        if (v1Share != 0 || !v2Wired) {
            // Minter shares apply from the next epoch. KBF's rewards must have started by then: V1 gives up
            // its share, or V2 gets one, only when that epoch's budget can be earned.
            uint256 effectiveEpoch = gate.currentEpoch() + 1;
            address kbf = verificationRegistry.moduleSlot(0).module;
            require(kbf != address(0), "no KBF module in slot 0");
            require(rewards.isAudit(kbf), "DeployLocalFull: KBF not allowed on V2 rewards");
            require(rewards.rewardsStartEpoch() <= effectiveEpoch, "V2 rewards must start before the V2 minter share");
        }

        // Read the registered modifiers once and detect live V1 verification modifiers bound to this stack
        // independently of any explicit override, so a stale `VERIFICATION_POINTS_POLICY` can never leave
        // the real V1 modifier active alongside V2.
        address[] memory currentPolicies = _currentPolicies(pointsPolicyRegistry);
        address[] memory detectedV1 =
            _detectedV1Policies(currentPolicies, v1Controller, usageAccounting, address(verificationRegistry));
        if (policyV1 != address(0)) {
            for (uint256 i; i < detectedV1.length; ++i) {
                require(
                    detectedV1[i] == policyV1,
                    "stale VERIFICATION_POINTS_POLICY: another V1 verification policy is registered"
                );
            }
        }
        address[] memory v1Policies = policyV1 == address(0)
            ? detectedV1
            : _selectNamedPolicy(currentPolicies, policyV1, address(verificationRegistry));

        address[] memory desiredPolicies =
            _desiredPolicyOrder(currentPolicies, v1Policies, address(verificationRegistry));
        uint256 firstDiff = _firstPolicyDiff(currentPolicies, desiredPolicies);

        vm.startBroadcast(key);
        // The V1 share goes first: the gate's minter shares never sum above 100%.
        if (v1Share != 0) gate.removeMinter(VERIFICATION_MINTER_ID);
        if (!v2Wired) gate.setMinter(VERIFICATION_V2_MINTER_ID, address(rewards), uint32(share), true);
        // Preserve modifier order: everything from the first difference on is removed, then registered again.
        if (firstDiff < currentPolicies.length || firstDiff < desiredPolicies.length) {
            for (uint256 i = firstDiff; i < currentPolicies.length; ++i) {
                pointsPolicyRegistry.removePolicy(currentPolicies[i]);
            }
            for (uint256 i = firstDiff; i < desiredPolicies.length; ++i) {
                pointsPolicyRegistry.registerPolicy(desiredPolicies[i]);
            }
        }
        if (!verificationRegistry.policyActive()) verificationRegistry.setPolicyActive(true);
        vm.stopBroadcast();

        (, v1Share,) = gate.minters(VERIFICATION_MINTER_ID);
        (v2Controller, v2Share,) = gate.minters(VERIFICATION_V2_MINTER_ID);
        require(v1Share == 0, "V1 verification minter still has a share");
        require(v2Controller == address(rewards) && v2Share != 0, "verification bucket not on the V2 rewards");
        require(rewards.minterIdMatches(), "gate does not pay the V2 rewards under its minter id");
        require(
            pointsPolicyRegistry.isPolicyRegistered(address(verificationRegistry)),
            "V2 verification registry not registered"
        );
        require(verificationRegistry.policyActive(), "V2 points policy not active");
        address[] memory finalPolicies = _currentPolicies(pointsPolicyRegistry);
        require(
            _detectedV1Policies(finalPolicies, v1Controller, usageAccounting, address(verificationRegistry)).length == 0
                && (policyV1 == address(0) || policyV1 == address(verificationRegistry)
                    || !_containsAddress(finalPolicies, policyV1)),
            "V1 verification points policy still registered"
        );
        require(finalPolicies.length == desiredPolicies.length, "points policy order length mismatch");
        for (uint256 i; i < finalPolicies.length; ++i) {
            require(finalPolicies[i] == desiredPolicies[i], "points policy order mismatch");
        }
    }

    function _currentPolicies(AntseedPointsPolicyRegistry registry) private view returns (address[] memory list) {
        uint256 count = registry.policyCount();
        list = new address[](count);
        for (uint256 i; i < count; ++i) {
            list[i] = registry.policyAt(i);
        }
    }

    /**
     * @notice What M007 does (script/migrations/M007TeeAttestation), for a local chain that already has M006's
     *         contracts; not part of run(). Deploys the TEE attestation module and puts it in slot 1 with the
     *         same bonus-only guardrails. A slot 1 that already holds a module is left as it is.
     *
     * Env: DEPLOYER_PRIVATE_KEY (optional), AUDITOR_REGISTRY, VERIFICATION_REGISTRY, IDENTITY_REGISTRY.
     */
    function deployTeeAttestation() external returns (AntseedTeeAttestationAudits) {
        return deployTeeAttestationWith(
            vm.envOr("DEPLOYER_PRIVATE_KEY", ANVIL_ACCOUNT_0_KEY),
            vm.envAddress("AUDITOR_REGISTRY"),
            vm.envAddress("VERIFICATION_REGISTRY"),
            vm.envAddress("IDENTITY_REGISTRY")
        );
    }

    /// @notice `deployTeeAttestation()` with its settings passed in.
    function deployTeeAttestationWith(
        uint256 deployerKey,
        address auditorRegistry,
        address verificationRegistry_,
        address identityRegistry
    ) public returns (AntseedTeeAttestationAudits tee) {
        require(block.chainid == 31337, "DeployLocalFull: local Anvil (31337) only");
        AntseedVerificationRegistry verificationRegistry = AntseedVerificationRegistry(verificationRegistry_);
        address deployer = vm.addr(deployerKey);
        require(verificationRegistry.owner() == deployer, "deployer must own the V2 verification registry");
        address held = verificationRegistry.moduleSlot(TEE_SLOT).module;
        if (held != address(0)) return AntseedTeeAttestationAudits(held);
        vm.startBroadcast(deployerKey);
        tee = new AntseedTeeAttestationAudits(auditorRegistry, identityRegistry, deployer);
        verificationRegistry.setModule(
            TEE_SLOT,
            address(tee),
            AntseedVerificationRegistry.ModuleGuardrails({
                enabled: true,
                minSellerCapBps: 10_000,
                minBuyerCapBps: 10_000,
                maxSellerBonusBps: 2_500,
                maxBuyerBonusBps: 2_500,
                canRevokeBonuses: false
            })
        );
        vm.stopBroadcast();
        console.log("TeeAttestationAudits:    ", address(tee));
    }

    /**
     * @notice M008 (script/migrations/M008BillingAudits/README.md) on top of a local M006, not part of run():
     *         epoch boundaries, and billing audits in slot 2, allowed to credit the shared rewards pool. The
     *         core's other addresses are read from the verification registry and the KBF module in slot 0.
     *
     * Env: DEPLOYER_PRIVATE_KEY (optional; must own the V2 core), VERIFICATION_REGISTRY (V2),
     *      BILLING_DEPLOYMENT_NONCE (optional, to resume; default: the deployer's next nonce), and M008's
     *      own optional settings.
     */
    function deployBillingAudits() external returns (M008DeployBillingAudits.Deployment memory) {
        uint256 key = vm.envOr("DEPLOYER_PRIVATE_KEY", ANVIL_ACCOUNT_0_KEY);
        M008DeployBillingAudits.Config memory config;
        config.verificationRegistry = vm.envAddress("VERIFICATION_REGISTRY");
        config.deploymentNonce = vm.envOr("BILLING_DEPLOYMENT_NONCE", uint256(vm.getNonce(vm.addr(key))));
        return deployBillingAuditsWith(key, new M008DeployBillingAudits().withEnvOptions(config));
    }

    /// @notice `deployBillingAudits()` with its settings passed in. Of `config`, the chain, the owner and the
    ///         core's addresses other than `verificationRegistry` are filled in here.
    function deployBillingAuditsWith(uint256 deployerKey, M008DeployBillingAudits.Config memory config)
        public
        returns (M008DeployBillingAudits.Deployment memory)
    {
        require(block.chainid == 31337, "DeployLocalFull: local Anvil (31337) only");
        AntseedVerificationRegistry verificationRegistry = AntseedVerificationRegistry(config.verificationRegistry);
        address kbf = verificationRegistry.moduleSlot(0).module;
        require(kbf != address(0), "no KBF module in slot 0");
        config.chainId = block.chainid;
        config.auditorRegistry = address(AntseedKbfAuditsV2(kbf).auditorRegistry());
        config.rewards = address(AntseedKbfAuditsV2(kbf).rewards());
        config.sellerPools = address(verificationRegistry.sellerPools());
        config.identityRegistry = address(AntseedKbfAuditsV2(kbf).identityRegistry());
        config.owner = vm.rememberKey(deployerKey);
        return new M008DeployBillingAudits().runWith(config);
    }

    function _containsAddress(address[] memory list, address target) private pure returns (bool) {
        for (uint256 i; i < list.length; ++i) {
            if (list[i] == target) return true;
        }
        return false;
    }

    /// @dev Computes the target modifier order with all `v1Policies` removed, `v2` inserted in the first
    ///      removed V1 slot (or before any trailing last-only policy such as `AntseedStakeBackedUsagePolicy`),
    ///      and every other modifier kept in its original relative order with last-only modifiers at the end.
    function _desiredPolicyOrder(address[] memory current, address[] memory v1Policies, address v2)
        private
        view
        returns (address[] memory desired)
    {
        uint256 maxLen = current.length + 1;
        address[] memory normal = new address[](maxLen);
        address[] memory trailing = new address[](maxLen);
        uint256 normalCount;
        uint256 trailingCount;
        uint256 insertAt = type(uint256).max;
        bool v2Placed;

        for (uint256 i; i < current.length; ++i) {
            address policy = current[i];
            if (_containsAddress(v1Policies, policy)) {
                if (insertAt == type(uint256).max) insertAt = normalCount;
                continue;
            }
            if (policy == v2) {
                // Keep V2 in place when no V1 slot precedes it and no last-only policy was before it.
                if (insertAt == type(uint256).max && trailingCount == 0) {
                    normal[normalCount++] = v2;
                    v2Placed = true;
                }
                continue;
            }
            if (_isLastOnlyPolicy(policy)) {
                trailing[trailingCount++] = policy;
            } else {
                normal[normalCount++] = policy;
            }
        }

        desired = new address[](normalCount + trailingCount + (v2Placed ? 0 : 1));
        uint256 out;
        if (!v2Placed) {
            uint256 v2Pos = insertAt == type(uint256).max ? normalCount : insertAt;
            for (uint256 i; i < v2Pos; ++i) {
                desired[out++] = normal[i];
            }
            desired[out++] = v2;
            for (uint256 i = v2Pos; i < normalCount; ++i) {
                desired[out++] = normal[i];
            }
        } else {
            for (uint256 i; i < normalCount; ++i) {
                desired[out++] = normal[i];
            }
        }
        for (uint256 i; i < trailingCount; ++i) {
            desired[out++] = trailing[i];
        }
    }

    function _firstPolicyDiff(address[] memory current, address[] memory desired) private pure returns (uint256) {
        uint256 shared = current.length < desired.length ? current.length : desired.length;
        for (uint256 i; i < shared; ++i) {
            if (current[i] != desired[i]) return i;
        }
        return shared;
    }

    /// @dev `AntseedStakeBackedUsagePolicy` enforces its cap only when it is the last modifier in the
    ///      points policy registry. Identify it via its `pointsPerAnts()` / `buyerBpsAboveCap()` interface.
    function _isLastOnlyPolicy(address policy) private view returns (bool) {
        return _hasUint256View(policy, "pointsPerAnts()") && _hasUint256View(policy, "buyerBpsAboveCap()");
    }

    function _hasUint256View(address target, string memory signature) private view returns (bool) {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature(signature));
        return ok && data.length == 32;
    }

    function _selectNamedPolicy(address[] memory current, address named, address v2)
        private
        pure
        returns (address[] memory found)
    {
        if (named == address(0) || named == v2 || !_containsAddress(current, named)) return new address[](0);
        found = new address[](1);
        found[0] = named;
    }

    /// @notice Registered modifiers (other than `v2`) bound to this stack's V1 verification controller
    ///         (`results() == v1Controller`) and `usageAccounting()`.
    function _detectedV1Policies(
        address[] memory current,
        address v1Controller,
        address usageAccounting,
        address v2
    ) private view returns (address[] memory found) {
        found = new address[](current.length);
        uint256 n;
        for (uint256 i; i < current.length; ++i) {
            address policy = current[i];
            if (policy == v2) continue;
            if (_isV1VerificationPolicy(policy, v1Controller, usageAccounting)) found[n++] = policy;
        }
        assembly ("memory-safe") {
            mstore(found, n)
        }
    }

    function _isV1VerificationPolicy(address policy, address v1Controller, address usageAccounting)
        private
        view
        returns (bool)
    {
        if (v1Controller == address(0) || usageAccounting == address(0)) return false;
        return _readAddress(policy, "results()") == v1Controller
            && _readAddress(policy, "usageAccounting()") == usageAccounting;
    }

    function _readAddress(address target, string memory signature) private view returns (address) {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature(signature));
        if (!ok || data.length != 32) return address(0);
        uint256 word = abi.decode(data, (uint256));
        if ((word >> 160) != 0) return address(0);
        return address(uint160(word));
    }
}
