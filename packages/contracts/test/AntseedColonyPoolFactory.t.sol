// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import { DeployColonyPool } from "../script/DeployColonyPool.s.sol";

import { AntseedColonyPool } from "../staking/AntseedColonyPool.sol";
import { AntseedColonyPoolFactory } from "../staking/AntseedColonyPoolFactory.sol";

/// @dev Init code that writes a storage slot, then returns the given runtime code.
contract PresetStorageDeployer {
    constructor(bytes memory runtime, bytes32 slot, bytes32 value) {
        assembly {
            sstore(slot, value)
            return(add(runtime, 32), mload(runtime))
        }
    }
}

/// A genuine pool is one the published factory created: the factory deploys
/// only the pinned creation code, so the pool's code and the storage its
/// constructor wrote are both known. One factory per network, at the CREATE2
/// address published in deployments/colony-pool-factories.json (rendered into
/// the node's and the Mac app's generated contract addresses).
contract AntseedColonyPoolFactoryTest is Test {
    string constant FACTORIES = "deployments/colony-pool-factories.json";

    address registry = address(0x5E61);
    address poolOwner = address(0x0A);
    address operator = address(0x0B);
    AntseedColonyPoolFactory factory;

    function setUp() public {
        factory = new AntseedColonyPoolFactory(registry, keccak256(type(AntseedColonyPool).creationCode));
    }

    function _create() internal returns (AntseedColonyPool) {
        vm.prank(poolOwner);
        return AntseedColonyPool(factory.createPool(type(AntseedColonyPool).creationCode, operator));
    }

    function test_createsAPoolOwnedByTheCaller() public {
        AntseedColonyPool pool = _create();
        assertTrue(factory.isPool(address(pool)));
        assertEq(pool.owner(), poolOwner);
        assertEq(address(pool.registry()), registry);
        assertTrue(pool.isOperator(operator));
        assertFalse(pool.isOperator(address(factory)));
        assertEq(pool.remainderRecipient(), operator);
        assertEq(pool.operatorFeeRecipient(), operator);
        assertTrue(factory.isPool(address(_create())), "any number of pools");
    }

    function test_refusesOtherCreationCode() public {
        bytes memory other = abi.encodePacked(type(AntseedColonyPool).creationCode, hex"00");
        vm.expectRevert(AntseedColonyPoolFactory.UnexpectedCreationCode.selector);
        factory.createPool(other, operator);
    }

    function test_sameRuntimeCodeFromOtherInitCodeIsNotAPool() public {
        AntseedColonyPool pool = _create();
        address other = address(
            new PresetStorageDeployer(address(pool).code, bytes32(uint256(2)), bytes32(uint256(1)))
        );
        assertEq(other.codehash, address(pool).codehash);
        assertFalse(factory.isPool(other));
        assertFalse(factory.isPool(address(new AntseedColonyPool(registry, operator))), "nor one deployed directly");
    }

    function _publishedRegistry(uint256 chainId) internal view returns (address) {
        string memory json = vm.readFile(FACTORIES);
        for (uint256 i = 0;; i++) {
            string memory entry = string.concat(".networks[", vm.toString(i), "]");
            require(vm.keyExistsJson(json, entry), "no factory published for this chain");
            if (vm.parseJsonUint(json, string.concat(entry, ".chainId")) == chainId) {
                return vm.parseJsonAddress(json, string.concat(entry, ".registry"));
            }
        }
        revert("unreachable");
    }

    /// The deploy script creates pools only through the published factory.
    function test_deployScriptRequiresThePublishedFactory() public {
        DeployColonyPool script = new DeployColonyPool();
        vm.setEnv("OPERATOR", vm.toString(operator));
        vm.chainId(84532);
        // Not that network's registry: the factory it leads to is not the published one.
        vm.setEnv("REGISTRY", vm.toString(registry));
        vm.expectRevert(bytes("factory differs from deployments/colony-pool-factories.json"));
        script.run();

        vm.setEnv("REGISTRY", vm.toString(_publishedRegistry(84532)));
        (address deployed, address pool) = script.run();
        assertTrue(AntseedColonyPoolFactory(deployed).isPool(pool));

        vm.chainId(1);
        vm.expectRevert(bytes("no factory published for this chain"));
        script.run();
    }

    function test_publishedFactoriesMatchTheBuild() public {
        string memory json = vm.readFile(FACTORIES);
        bytes32 poolHash = keccak256(type(AntseedColonyPool).creationCode);
        uint256 checked;
        uint256 stale;
        for (uint256 i = 0;; i++) {
            string memory entry = string.concat(".networks[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, entry)) break;
            address networkRegistry = vm.parseJsonAddress(json, string.concat(entry, ".registry"));
            address expected = vm.parseJsonAddress(json, string.concat(entry, ".factory"));
            address actual = vm.computeCreate2Address(
                bytes32(0),
                keccak256(
                    abi.encodePacked(
                        type(AntseedColonyPoolFactory).creationCode, abi.encode(networkRegistry, poolHash)
                    )
                ),
                CREATE2_FACTORY
            );
            if (actual != expected) {
                emit log_named_string("stale network", vm.parseJsonString(json, string.concat(entry, ".network")));
                emit log_named_address("built factory", actual);
                stale++;
            }
            checked++;
        }
        assertGt(checked, 0);
        assertEq(stale, 0, "stale factories: update deployments/colony-pool-factories.json");
    }
}
