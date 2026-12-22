// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import { AntseedColonyPool } from "../staking/AntseedColonyPool.sol";

/// @dev A look-alike pool: answers `workerCredit` like the real one, but keeps
///      whatever it settles.
contract LookalikeColonyPool {
    address public immutable registry;

    constructor(address registry_) {
        registry = registry_;
    }

    function workerCredit(bytes32, address) external pure returns (uint128, uint128) {
        return (0, 0);
    }
}

/// Workers tell a genuine pool from a look-alike by its runtime code hash.
/// The only immutable in AntseedColonyPool is the registry, so every pool on
/// one network has the same code hash, published per network in
/// deployments/colony-pool-code-hashes.json (rendered into the node's and the
/// Mac app's generated contract addresses).
contract AntseedColonyPoolCodeHashTest is Test {
    string constant HASHES = "deployments/colony-pool-code-hashes.json";

    function _pool(address registry, address operator) internal returns (address) {
        return address(new AntseedColonyPool(registry, operator));
    }

    function test_codeHashDependsOnlyOnTheRegistry() public {
        address registry = address(0x5E61);
        bytes32 first = _pool(registry, address(0xA1)).codehash;
        vm.prank(address(0xD3));
        bytes32 second = _pool(registry, address(0xB2)).codehash;
        assertEq(second, first, "operator and deployer do not change the code");
        assertTrue(_pool(address(0x5E62), address(0xA1)).codehash != first, "the registry does");
    }

    function test_publishedCodeHashesMatchTheBuild() public {
        string memory json = vm.readFile(HASHES);
        uint256 checked;
        uint256 stale;
        for (uint256 i = 0;; i++) {
            string memory entry = string.concat(".networks[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, entry)) break;
            address registry = vm.parseJsonAddress(json, string.concat(entry, ".registry"));
            bytes32 expected = vm.parseJsonBytes32(json, string.concat(entry, ".runtimeCodeHash"));
            bytes32 actual = _pool(registry, address(0xA1)).codehash;
            if (actual != expected) {
                emit log_named_string("stale network", vm.parseJsonString(json, string.concat(entry, ".network")));
                emit log_named_bytes32("built runtimeCodeHash", actual);
                stale++;
            }
            checked++;
        }
        assertGt(checked, 0);
        assertEq(stale, 0, "stale code hashes: update deployments/colony-pool-code-hashes.json");
    }

    function test_lookalikePoolHasAnotherCodeHash() public {
        address registry = address(0x5E61);
        assertTrue(address(new LookalikeColonyPool(registry)).codehash != _pool(registry, address(0xA1)).codehash);
    }
}
