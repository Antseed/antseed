// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { IAntseedUsageAccounting } from "../../../interfaces/IAntseedUsageAccounting.sol";
import { AntseedStakeBackedUsagePolicy } from "../../../policies/AntseedStakeBackedUsagePolicy.sol";

/// @notice M005: deploys the AIP-7 stake-backed usage policy. From `STAKE_BACKED_OWNER` at
///         `STAKE_BACKED_DEPLOYMENT_NONCE`: `AntseedStakeBackedUsagePolicy(usageAccounting, owner)`,
///         then sets `pointsPerAnts`, `buyerBpsAboveCap` and `commitmentEpochs`. Re-runnable: a deploy whose predicted
///         address has code is skipped and only settings that differ are sent. It does not register
///         the policy in the points policy registry, so no points change until the registry owner
///         registers it, as the last modifier; see README. The runner never runs it again once the
///         release is recorded, so it cannot undo a later settings change by the owner.
contract M005DeployStakeBackedUsage is Script {
    uint256 internal constant BPS = 10_000;

    struct Config {
        uint256 chainId;
        address usageAccounting;
        address pointsPolicyRegistry;
        address owner;
        uint256 deploymentNonce;
        uint256 pointsPerAnts;
        uint256 buyerBpsAboveCap;
        uint256 commitmentEpochs;
    }

    function run() external returns (AntseedStakeBackedUsagePolicy) {
        return runWith(
            Config({
                chainId: vm.envUint("EXPECTED_CHAIN_ID"),
                usageAccounting: vm.envAddress("STAKE_BACKED_USAGE_ACCOUNTING"),
                pointsPolicyRegistry: vm.envAddress("STAKE_BACKED_POINTS_POLICY_REGISTRY"),
                owner: vm.envAddress("STAKE_BACKED_OWNER"),
                deploymentNonce: vm.envUint("STAKE_BACKED_DEPLOYMENT_NONCE"),
                pointsPerAnts: vm.envUint("STAKE_BACKED_POINTS_PER_ANTS"),
                buyerBpsAboveCap: vm.envUint("STAKE_BACKED_BUYER_BPS_ABOVE_CAP"),
                commitmentEpochs: vm.envUint("STAKE_BACKED_COMMITMENT_EPOCHS")
            })
        );
    }

    /// @notice The CREATE address M005 deploys to.
    function predict(Config memory config) public pure returns (address) {
        return vm.computeCreateAddress(config.owner, config.deploymentNonce);
    }

    function runWith(Config memory config) public returns (AntseedStakeBackedUsagePolicy policy) {
        _validate(config);
        address predicted = predict(config);
        policy = AntseedStakeBackedUsagePolicy(predicted);

        vm.startBroadcast(config.owner);
        if (predicted.code.length == 0) {
            require(vm.getNonce(config.owner) == config.deploymentNonce, "M005: deployment nonce changed");
            policy = new AntseedStakeBackedUsagePolicy(config.usageAccounting, config.owner);
            require(address(policy) == predicted, "M005: unexpected policy address");
        }
        // Settings first, so the policy is complete before anyone can register it.
        if (policy.pointsPerAnts() != config.pointsPerAnts) policy.setPointsPerAnts(config.pointsPerAnts);
        if (policy.buyerBpsAboveCap() != config.buyerBpsAboveCap) {
            policy.setBuyerBpsAboveCap(config.buyerBpsAboveCap);
        }
        if (policy.commitmentEpochs() != config.commitmentEpochs) {
            policy.setCommitmentEpochs(config.commitmentEpochs);
        }
        vm.stopBroadcast();

        _check(config, policy);
    }

    function _check(Config memory config, AntseedStakeBackedUsagePolicy policy) private view {
        require(address(policy.usageAccounting()) == config.usageAccounting, "M005: wrong usage accounting");
        require(
            policy.firstRewardedEpoch() == IAntseedUsageAccounting(config.usageAccounting).firstRewardedEpoch(),
            "M005: wrong first rewarded epoch"
        );
        require(policy.owner() == config.owner, "M005: wrong owner");
        require(policy.pendingOwner() == address(0), "M005: pending ownership transfer");
        require(policy.pointsPerAnts() == config.pointsPerAnts, "M005: wrong points per ANTS");
        require(policy.buyerBpsAboveCap() == config.buyerBpsAboveCap, "M005: wrong buyer share above cap");
        require(policy.commitmentEpochs() == config.commitmentEpochs, "M005: wrong commitment epochs");
    }

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M005: wrong chain");
        require(config.usageAccounting.code.length > 0, "M005: missing usage accounting");
        IAntseedUsageAccounting accounting = IAntseedUsageAccounting(config.usageAccounting);
        require(address(accounting.sellerPools()).code.length > 0, "M005: missing seller pools");
        require(config.pointsPolicyRegistry.code.length > 0, "M005: missing points policy registry");
        require(address(accounting.pointsPolicy()) == config.pointsPolicyRegistry, "M005: wrong points policy registry");
        require(config.owner != address(0), "M005: missing owner");
        // 0 would deploy the policy switched off; turning it off later is the owner's call.
        require(config.pointsPerAnts > 0, "M005: points per ANTS must be set");
        require(config.buyerBpsAboveCap <= BPS, "M005: buyer share above 100%");
        require(
            config.commitmentEpochs < accounting.sellerPools().MAX_STAKE_EPOCHS(),
            "M005: commitment epochs not below the max lock"
        );
    }
}
