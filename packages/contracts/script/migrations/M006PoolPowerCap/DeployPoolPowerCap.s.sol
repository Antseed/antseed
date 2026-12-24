// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script } from "forge-std/Script.sol";
import { IAntseedUsageAccounting } from "../../../interfaces/IAntseedUsageAccounting.sol";
import { AntseedPoolPowerCapPolicy } from "../../../policies/AntseedPoolPowerCapPolicy.sol";

/// @notice M006: deploys the AIP-8 pool power cap policy. From `POOL_POWER_CAP_DEPLOYER` at
///         `POOL_POWER_CAP_DEPLOYMENT_NONCE`:
///         `AntseedPoolPowerCapPolicy(sellerPools, maxPoolShareBps, owner)`. The owner is set in the
///         constructor, so it can be the Safe and no other transaction is sent. Re-runnable: a deploy
///         whose predicted address has code is skipped. It does not set the policy on usage
///         accounting, so no reward weight changes until the accounting owner sets it; and a share
///         of 10,000 deploys it switched off, so setting it changes nothing until the policy owner
///         sets the announced share; see README.
contract M006DeployPoolPowerCap is Script {
    uint256 internal constant BPS = 10_000;

    struct Config {
        uint256 chainId;
        address usageAccounting;
        address sellerPools;
        address deployer;
        address owner;
        uint256 deploymentNonce;
        uint256 maxPoolShareBps;
    }

    function run() external returns (AntseedPoolPowerCapPolicy) {
        return runWith(
            Config({
                chainId: vm.envUint("EXPECTED_CHAIN_ID"),
                usageAccounting: vm.envAddress("POOL_POWER_CAP_USAGE_ACCOUNTING"),
                sellerPools: vm.envAddress("POOL_POWER_CAP_SELLER_POOLS"),
                deployer: vm.envAddress("POOL_POWER_CAP_DEPLOYER"),
                owner: vm.envAddress("POOL_POWER_CAP_OWNER"),
                deploymentNonce: vm.envUint("POOL_POWER_CAP_DEPLOYMENT_NONCE"),
                maxPoolShareBps: vm.envUint("POOL_POWER_CAP_SHARE_BPS")
            })
        );
    }

    /// @notice The CREATE address M006 deploys to.
    function predict(Config memory config) public pure returns (address) {
        return vm.computeCreateAddress(config.deployer, config.deploymentNonce);
    }

    function runWith(Config memory config) public returns (AntseedPoolPowerCapPolicy policy) {
        _validate(config);
        address predicted = predict(config);
        policy = AntseedPoolPowerCapPolicy(predicted);

        vm.startBroadcast(config.deployer);
        if (predicted.code.length == 0) {
            require(vm.getNonce(config.deployer) == config.deploymentNonce, "M006: deployment nonce changed");
            policy = new AntseedPoolPowerCapPolicy(config.sellerPools, config.maxPoolShareBps, config.owner);
            require(address(policy) == predicted, "M006: unexpected policy address");
        }
        vm.stopBroadcast();

        _check(config, policy);
    }

    function _check(Config memory config, AntseedPoolPowerCapPolicy policy) private view {
        require(address(policy.sellerPools()) == config.sellerPools, "M006: wrong seller pools");
        require(policy.owner() == config.owner, "M006: wrong owner");
        require(policy.pendingOwner() == address(0), "M006: pending ownership transfer");
        require(
            policy.maxPoolShareBps(policy.sellerPools().currentEpoch()) == config.maxPoolShareBps,
            "M006: wrong max pool share"
        );
    }

    function _validate(Config memory config) private view {
        require(block.chainid == config.chainId, "M006: wrong chain");
        require(config.usageAccounting.code.length > 0, "M006: missing usage accounting");
        require(config.sellerPools.code.length > 0, "M006: missing seller pools");
        require(
            address(IAntseedUsageAccounting(config.usageAccounting).sellerPools()) == config.sellerPools,
            "M006: wrong seller pools"
        );
        require(config.deployer != address(0), "M006: missing deployer");
        require(config.owner != address(0), "M006: missing owner");
        // 10,000 deploys the cap switched off (raw power); 0 would zero every pool's weight.
        require(config.maxPoolShareBps > 0 && config.maxPoolShareBps <= BPS, "M006: share out of range");
    }
}
