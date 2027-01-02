// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";

import { AntseedColonyPool } from "../staking/AntseedColonyPool.sol";
import { AntseedColonyPoolFactory } from "../staking/AntseedColonyPoolFactory.sol";

/**
 * @notice Deploys an AntseedColonyPool through the network's factory, so workers
 *         recognize it, deploying the factory first when the network has none.
 *         The broadcasting account becomes the pool's owner.
 *
 *         REGISTRY=0x… OPERATOR=0x… forge script script/DeployColonyPool.s.sol \
 *             --rpc-url $RPC --account pool-owner --broadcast
 */
contract DeployColonyPool is Script {
    function run() external returns (address factory, address pool) {
        address registry = vm.envAddress("REGISTRY");
        address operator = vm.envAddress("OPERATOR");
        bytes32 poolHash = keccak256(type(AntseedColonyPool).creationCode);
        factory = vm.computeCreate2Address(
            bytes32(0),
            keccak256(abi.encodePacked(type(AntseedColonyPoolFactory).creationCode, abi.encode(registry, poolHash)))
        );

        vm.startBroadcast();
        if (factory.code.length == 0) {
            address deployed = address(new AntseedColonyPoolFactory{ salt: bytes32(0) }(registry, poolHash));
            require(deployed == factory, "factory address mismatch");
        }
        pool = AntseedColonyPoolFactory(factory).createPool(type(AntseedColonyPool).creationCode, operator);
        vm.stopBroadcast();

        console.log("factory:", factory);
        console.log("pool:", pool);
    }
}
