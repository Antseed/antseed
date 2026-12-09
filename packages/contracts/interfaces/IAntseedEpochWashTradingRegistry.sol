// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedWashTradingStatus } from "./IAntseedWashTradingStatus.sol";

/// @notice Epoch schedule surface the registry reads once at deployment.
interface IAntseedEpochSchedule {
    function genesis() external view returns (uint256);
    function epochDuration() external view returns (uint256);
}

/// @notice Wash-trading registry in which each proof covers exactly one
///         protocol epoch and results are kept per seller per epoch.
interface IAntseedEpochWashTradingRegistry is IAntseedWashTradingStatus {
    struct BlockRef {
        uint64 number;
        bytes32 blockHash;
    }

    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external;
    function stageSellerProof(uint256 epoch, bytes calldata publicValues, bytes calldata proofBytes)
        external
        returns (bytes32 proofId);
    function authenticateBlockReferences(
        bytes32 proofId,
        uint32 chunkIndex,
        BlockRef[] calldata references,
        bytes32[] calldata proof
    ) external;
    function finalizeSellerProof(bytes32 proofId) external;

    function verifierHash() external view returns (bytes32);
    function sellerProgramVKey() external view returns (bytes32);
    function emissionsGate() external view returns (address);
    function genesis() external view returns (uint256);
    function epochDuration() external view returns (uint256);
    function washTradingThresholdBps() external view returns (uint256);
    function minProvenWashVolume() external view returns (uint128);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    function epochStartBlock(uint256 epoch) external view returns (uint64);
    function epochPeriod(uint256 epoch) external view returns (uint64 startBlock, uint64 endBlock);
    function proofStaged(bytes32 proofId) external view returns (bool);
    function proofFinalized(bytes32 proofId) external view returns (bool);
    function proofEpoch(bytes32 proofId) external view returns (uint256);
    function proofPeriod(bytes32 proofId) external view returns (uint64 start, uint64 end);
    function proofPeriodEndBlockAuthenticated(bytes32 proofId) external view returns (bool);
    function proofAuthenticatedBlockReferenceCount(bytes32 proofId) external view returns (uint32);
    function proofAuthenticatedBlockChunkCount(bytes32 proofId) external view returns (uint32);
    function proofBlockChunkAuthenticated(bytes32 proofId, uint32 chunkIndex) external view returns (bool);
    function isProvenWashTraderInEpoch(address seller, uint256 epoch) external view returns (bool);
    function provenWashVolume(address seller, uint256 epoch) external view returns (uint128);
    function totalSellerVolume(address seller, uint256 epoch) external view returns (uint128);
    function provenWashShareBps(address seller, uint256 epoch) external view returns (uint256);
    function sellerEvidenceDigest(address seller, uint256 epoch) external view returns (bytes32);
    function provenEpochCount(address seller) external view returns (uint256);
    function provenEpochAt(address seller, uint256 index) external view returns (uint256);
    function firstProvenEpoch(address seller) external view returns (uint256);
}
