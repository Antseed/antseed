// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";

import { AntseedEpochWashTradingRegistry } from "../integrity/AntseedEpochWashTradingRegistry.sol";
import { AntseedWashTradingPointsPolicy } from "../policies/AntseedWashTradingPointsPolicy.sol";

/// @notice Deploys the per-epoch wash-trading registry and a points policy
///         reading from it. The policy is not registered anywhere: adding it
///         to the points policy registry is a separate owner action.
contract DeployEpochWashTradingRegistry is Script {
    /// @notice Chainlink BlockhashStore on Base mainnet; the registry authenticates every proof
    ///         block reference and every epoch boundary header against this public store.
    address internal constant BASE_CHAINLINK_BLOCKHASH_STORE = 0x78b69899C8cD252126cBB1A50171ec37286C3877;

    function run() external returns (AntseedEpochWashTradingRegistry registry, AntseedWashTradingPointsPolicy policy) {
        uint256 deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address blockhashStore = vm.envOr("WASH_TRADING_BLOCKHASH_STORE", BASE_CHAINLINK_BLOCKHASH_STORE);
        require(blockhashStore.code.length != 0, "blockhash store has no code");
        if (block.chainid == 8453) {
            require(blockhashStore == BASE_CHAINLINK_BLOCKHASH_STORE, "Base registry must use Chainlink BlockhashStore");
        }
        address emissionsGate = vm.envAddress("ANTSEED_EMISSIONS_GATE");
        require(emissionsGate.code.length != 0, "emissions gate has no code");
        uint256 minProvenWashVolume = vm.envUint("WASH_TRADING_MIN_PROVEN_VOLUME");
        require(minProvenWashVolume <= type(uint128).max, "min proven volume exceeds uint128");

        vm.startBroadcast(deployerPrivateKey);
        registry = new AntseedEpochWashTradingRegistry(
            vm.envAddress("SP1_VERIFIER"),
            vm.envBytes32("SP1_VERIFIER_HASH"),
            blockhashStore,
            vm.envBytes32("WASH_TRADING_SELLER_PROGRAM_VKEY"),
            emissionsGate,
            vm.envUint("WASH_TRADING_THRESHOLD_BPS"),
            uint128(minProvenWashVolume)
        );
        policy = new AntseedWashTradingPointsPolicy(address(registry));
        vm.stopBroadcast();

        console.log("AntseedEpochWashTradingRegistry:", address(registry));
        console.log("AntseedWashTradingPointsPolicy:", address(policy));
    }
}
