// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title AntseedColonyPoolFactory
 * @notice Deploys AntseedColonyPool contracts from one pinned creation code and
 *         records each one. `isPool` therefore proves that a pool's runtime
 *         code and the storage its constructor wrote both come from that code,
 *         which the runtime code alone does not show.
 *
 *         No owner and nothing to change: one factory per registry, deployed
 *         at the CREATE2 address that its own creation code, the registry and
 *         the pool creation code hash determine, so clients can pin it before
 *         it exists (deployments/colony-pool-factories.json). Anyone may
 *         deploy it, and anyone may create pools with it.
 *
 *         The pool creation code is passed in calldata: embedding it would
 *         exceed the contract size limit.
 */
contract AntseedColonyPoolFactory {
    /// @notice The AntseedRegistry every pool from this factory uses.
    address public immutable registry;
    /// @notice keccak256 of the AntseedColonyPool creation code, without constructor arguments.
    bytes32 public immutable poolCreationCodeHash;

    /// @notice Whether this factory created the contract at an address.
    mapping(address => bool) public isPool;

    event PoolCreated(address indexed pool, address indexed owner, address indexed initialOperator);

    error UnexpectedCreationCode();
    error PoolCreationFailed();

    constructor(address _registry, bytes32 _poolCreationCodeHash) {
        registry = _registry;
        poolCreationCodeHash = _poolCreationCodeHash;
    }

    /// @notice Deploy a pool owned by the caller, with `initialOperator` as its first operator.
    function createPool(bytes calldata creationCode, address initialOperator) external returns (address pool) {
        if (keccak256(creationCode) != poolCreationCodeHash) revert UnexpectedCreationCode();
        bytes memory initCode = abi.encodePacked(creationCode, abi.encode(registry, initialOperator));
        assembly {
            pool := create(0, add(initCode, 32), mload(initCode))
        }
        if (pool == address(0)) revert PoolCreationFailed();
        isPool[pool] = true;
        // The constructor made this factory the owner; hand the pool to the caller.
        Ownable(pool).transferOwnership(msg.sender);
        emit PoolCreated(pool, msg.sender, initialOperator);
    }
}
