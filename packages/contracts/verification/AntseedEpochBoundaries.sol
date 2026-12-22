// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { EpochBoundaryLib } from "./lib/EpochBoundaryLib.sol";

/// @notice The first block of each epoch, proven from block headers by anyone, for audits that need
///         an epoch's block range or a seed nobody knew before the epoch began. Ownerless: a boundary
///         is recorded once and a conflicting proof reverts.
contract AntseedEpochBoundaries {
    IAntseedEpochSchedule public immutable emissionsGate;
    /// @notice Tier-3 block hash source for epoch boundaries; zero when there is none.
    address public immutable blockhashStore;
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;

    mapping(uint256 epoch => EpochBoundaryLib.EpochBoundary boundary) private _boundaries;

    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder);

    error InvalidAddress();
    error InvalidValue();
    error EpochStartBlockConflict(uint256 epoch, uint64 recorded);

    constructor(address emissionsGate_, address blockhashStore_) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        if (blockhashStore_ != address(0) && blockhashStore_.code.length == 0) revert InvalidAddress();
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
        blockhashStore = blockhashStore_;
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
    }

    function currentEpoch() external view returns (uint256) {
        return emissionsGate.currentEpoch();
    }

    function epochStartTime(uint256 epoch) public view returns (uint256) {
        return genesis + epoch * epochDuration;
    }

    /// @notice Records `epoch`'s first block from its header and its parent's. Recording the same
    ///         boundary again is a no-op; a different one reverts.
    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external {
        EpochBoundaryLib.EpochBoundary storage recorded = _boundaries[epoch];
        // Compared with the stored hash first: the block's own hash may no longer be provable.
        if (recorded.blockNumber != 0 && recorded.blockHash == keccak256(firstHeader)) return;
        EpochBoundaryLib.EpochBoundary memory boundary =
            EpochBoundaryLib.verify(firstHeader, previousHeader, epochStartTime(epoch), blockhashStore);
        if (recorded.blockNumber != 0) revert EpochStartBlockConflict(epoch, recorded.blockNumber);
        _boundaries[epoch] = boundary;
        emit EpochStartBlockRecorded(epoch, boundary.blockNumber, boundary.blockHash, msg.sender);
    }

    function epochStartBlock(uint256 epoch) external view returns (uint64) {
        return _boundaries[epoch].blockNumber;
    }

    function epochStartBlockHash(uint256 epoch) external view returns (bytes32) {
        return _boundaries[epoch].blockHash;
    }

    /// @notice The epoch's first and last block; the last is 0 until the next epoch's start is recorded.
    function epochPeriod(uint256 epoch) external view returns (uint64 startBlock, uint64 endBlock) {
        startBlock = _boundaries[epoch].blockNumber;
        uint64 nextStart = _boundaries[epoch + 1].blockNumber;
        if (startBlock != 0 && nextStart > startBlock) endBlock = nextStart - 1;
    }
}
