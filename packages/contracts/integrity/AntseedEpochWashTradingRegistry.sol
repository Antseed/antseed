// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    IAntseedEpochSchedule, IAntseedEpochWashTradingRegistry
} from "../interfaces/IAntseedEpochWashTradingRegistry.sol";
import { IBlockhashStore } from "../interfaces/IBlockhashStore.sol";
import { ISP1Verifier, ISP1VerifierWithHash } from "../interfaces/ISP1Verifier.sol";

/// @notice Proof-carrying wash-trading registry in which each proof covers
///         exactly one protocol epoch. The block range of an epoch is
///         derived on-chain: anyone can record the first block of an epoch
///         by presenting its canonical header and the header before it.
///         Results are kept per seller per epoch; a seller is marked once
///         any epoch has a finalized proof meeting the immutable
///         thresholds, and the mark is permanent.
contract AntseedEpochWashTradingRegistry is IAntseedEpochWashTradingRegistry {
    uint32 public constant SCHEMA_VERSION = 1;
    uint64 public constant BASE_CHAIN_ID = 8_453;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    /// @dev Positions of the fields read from an RLP-encoded block header.
    uint256 private constant HEADER_PARENT_HASH_FIELD = 0;
    uint256 private constant HEADER_NUMBER_FIELD = 8;
    uint256 private constant HEADER_TIMESTAMP_FIELD = 11;

    struct SellerJournal {
        uint32 schemaVersion;
        uint64 chainId;
        uint64 periodStartBlock;
        uint64 periodEndBlock;
        address seller;
        uint128 provenWashVolume;
        uint128 totalSellerVolume;
        bytes32 evidenceDigest;
        uint32 blockReferenceCount;
        uint32 blockAuthenticationChunkSize;
        uint32 blockAuthenticationChunkCount;
        bytes32 blockAuthenticationRoot;
    }

    struct StagedProof {
        address seller;
        uint64 periodStartBlock;
        uint128 provenWashVolume;
        uint128 totalSellerVolume;
        bytes32 evidenceDigest;
        uint64 periodEndBlock;
        uint32 blockReferenceCount;
        uint32 blockAuthenticationChunkSize;
        uint32 blockAuthenticationChunkCount;
        uint32 authenticatedBlockReferenceCount;
        uint32 authenticatedBlockChunkCount;
        bool periodEndBlockAuthenticated;
        bool finalized;
        bool exists;
        bytes32 blockAuthenticationRoot;
        uint256 epoch;
    }

    struct SellerRecord {
        uint128 provenWashVolume;
        uint128 totalSellerVolume;
        bytes32 evidenceDigest;
    }

    /// @dev Concrete SP1 verifier deployment (not the routing gateway).
    ISP1Verifier public immutable verifier;
    /// @dev `verifier.VERIFIER_HASH()` at deployment; identifies the exact
    ///      SP1 circuit release the pinned seller program vkey belongs to.
    bytes32 public immutable verifierHash;
    IBlockhashStore public immutable blockhashStore;
    bytes32 public immutable sellerProgramVKey;
    /// @dev Source of the epoch schedule; read once at deployment.
    address public immutable emissionsGate;
    /// @dev Timestamp at which epoch 0 starts.
    uint256 public immutable genesis;
    /// @dev Length of one epoch in seconds.
    uint256 public immutable epochDuration;
    /// @dev Minimum proven wash share of the epoch's seller volume, in basis
    ///      points; zero disables the share test.
    uint256 public immutable washTradingThresholdBps;
    /// @dev Minimum proven wash volume in USDC base units (6 decimals); zero
    ///      disables the volume test.
    uint128 public immutable minProvenWashVolume;

    mapping(uint256 epoch => uint64 blockNumber) private epochStartBlocks;
    mapping(bytes32 proofId => StagedProof proof) private stagedProofs;
    mapping(bytes32 proofId => mapping(uint32 chunkIndex => bool authenticated)) private authenticatedChunks;
    mapping(address seller => mapping(uint256 epoch => SellerRecord record)) private sellerRecords;
    mapping(address seller => uint256[] epochs) private provenEpochs;

    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, address submitter);
    event SellerProofStaged(
        bytes32 indexed proofId,
        address indexed seller,
        uint256 indexed epoch,
        uint128 provenWashVolume,
        uint128 totalSellerVolume,
        bytes32 evidenceDigest,
        uint32 blockReferenceCount,
        uint32 blockAuthenticationChunkSize,
        uint32 blockAuthenticationChunkCount,
        bytes32 blockAuthenticationRoot,
        address submitter
    );
    event BlockReferencesAuthenticated(
        bytes32 indexed proofId,
        uint32 indexed chunkIndex,
        uint32 authenticatedChunkCount,
        uint32 authenticatedReferenceCount,
        address submitter
    );
    event SellerResultUpdated(
        bytes32 indexed proofId,
        address indexed seller,
        uint256 indexed epoch,
        uint128 previousProvenWashVolume,
        uint128 provenWashVolume,
        uint128 totalSellerVolume,
        bytes32 evidenceDigest,
        uint64 periodStartBlock,
        uint64 periodEndBlock,
        address submitter
    );

    error ZeroAddress();
    error InvalidConfiguration();
    error InvalidVerifier();
    error InvalidEmissionsGate();
    error InvalidHeader();
    error HeaderParentMismatch();
    error NotEpochBoundary(uint256 epoch);
    error EpochStartBlockConflict(uint256 epoch, uint64 recordedBlockNumber);
    error EpochBoundaryNotRecorded(uint256 epoch);
    error EmptyEpoch(uint256 epoch);
    error InvalidSellerProof();
    error PeriodNotEpoch(uint256 epoch);
    error SellerProofAlreadyStaged(bytes32 proofId);
    error SellerProofNotStaged(bytes32 proofId);
    error SellerProofAlreadyFinalized(bytes32 proofId);
    error EmptyBlockReferenceChunk();
    error TooManyBlockReferences();
    error InvalidBlockAuthenticationChunk();
    error BlockAuthenticationChunkAlreadySubmitted(bytes32 proofId, uint32 chunkIndex);
    error UnorderedBlockReference(uint64 blockNumber);
    error NonCanonicalBlock(uint64 blockNumber);
    error IncompleteBlockAuthentication();
    error PeriodEndBlockNotAuthenticated();
    error ThresholdNotMet();
    error MinimumVolumeNotMet();
    error StrongerResultRequired();
    error TotalVolumeMismatch();
    error NoProvenEpoch(address seller);

    constructor(
        address verifier_,
        bytes32 expectedVerifierHash_,
        address blockhashStore_,
        bytes32 sellerProgramVKey_,
        address emissionsGate_,
        uint256 washTradingThresholdBps_,
        uint128 minProvenWashVolume_
    ) {
        if (verifier_ == address(0) || blockhashStore_ == address(0) || emissionsGate_ == address(0)) {
            revert ZeroAddress();
        }
        if (
            sellerProgramVKey_ == bytes32(0) || washTradingThresholdBps_ > BPS_DENOMINATOR
                || (washTradingThresholdBps_ == 0 && minProvenWashVolume_ == 0)
        ) {
            revert InvalidConfiguration();
        }
        if (expectedVerifierHash_ == bytes32(0)) revert InvalidVerifier();
        // Reverts for the SP1VerifierGateway, which does not expose
        // VERIFIER_HASH(); a concrete verifier must match the expected release.
        (bool ok, bytes memory data) = verifier_.staticcall(abi.encodeCall(ISP1VerifierWithHash.VERIFIER_HASH, ()));
        if (!ok || data.length != 32 || abi.decode(data, (bytes32)) != expectedVerifierHash_) {
            revert InvalidVerifier();
        }
        if (emissionsGate_.code.length == 0) revert InvalidEmissionsGate();
        uint256 genesis_;
        uint256 epochDuration_;
        try IAntseedEpochSchedule(emissionsGate_).genesis() returns (uint256 value) {
            genesis_ = value;
        } catch {
            revert InvalidEmissionsGate();
        }
        try IAntseedEpochSchedule(emissionsGate_).epochDuration() returns (uint256 value) {
            epochDuration_ = value;
        } catch {
            revert InvalidEmissionsGate();
        }
        if (epochDuration_ == 0) revert InvalidEmissionsGate();

        verifier = ISP1Verifier(verifier_);
        verifierHash = expectedVerifierHash_;
        blockhashStore = IBlockhashStore(blockhashStore_);
        sellerProgramVKey = sellerProgramVKey_;
        emissionsGate = emissionsGate_;
        genesis = genesis_;
        epochDuration = epochDuration_;
        washTradingThresholdBps = washTradingThresholdBps_;
        minProvenWashVolume = minProvenWashVolume_;
    }

    /// @notice Records the first block of `epoch`: the first block whose
    ///         timestamp is at or after the epoch start. Consecutive blocks
    ///         may share a timestamp, so the block before it must be
    ///         strictly earlier than the epoch start.
    /// @param firstHeader RLP-encoded header of the epoch's first block; its
    ///        hash must be available in the blockhash store.
    /// @param previousHeader RLP-encoded header of the block before it.
    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external {
        uint256 startTime = epochStartTime(epoch);
        (bytes32 parentHash, uint64 firstNumber, uint256 firstTimestamp) = _readHeader(firstHeader);
        (, uint64 previousNumber, uint256 previousTimestamp) = _readHeader(previousHeader);

        if (_canonicalBlockhash(firstNumber) != keccak256(firstHeader)) revert NonCanonicalBlock(firstNumber);
        if (keccak256(previousHeader) != parentHash || uint256(previousNumber) + 1 != firstNumber) {
            revert HeaderParentMismatch();
        }
        if (firstTimestamp < startTime || previousTimestamp >= startTime) revert NotEpochBoundary(epoch);

        uint64 recorded = epochStartBlocks[epoch];
        if (recorded != 0) {
            if (recorded != firstNumber) revert EpochStartBlockConflict(epoch, recorded);
            return;
        }
        epochStartBlocks[epoch] = firstNumber;
        emit EpochStartBlockRecorded(epoch, firstNumber, msg.sender);
    }

    function stageSellerProof(uint256 epoch, bytes calldata publicValues, bytes calldata proofBytes)
        external
        returns (bytes32 proofId)
    {
        proofId = keccak256(publicValues);
        if (stagedProofs[proofId].exists) revert SellerProofAlreadyStaged(proofId);
        verifier.verifyProof(sellerProgramVKey, publicValues, proofBytes);
        SellerJournal memory journal = abi.decode(publicValues, (SellerJournal));
        if (
            journal.schemaVersion != SCHEMA_VERSION || journal.chainId != BASE_CHAIN_ID || journal.seller == address(0)
                || journal.provenWashVolume == 0 || journal.evidenceDigest == bytes32(0) || journal.totalSellerVolume == 0
                || journal.blockReferenceCount == 0 || journal.blockAuthenticationChunkSize == 0
                || journal.blockAuthenticationChunkCount == 0 || journal.blockAuthenticationRoot == bytes32(0)
        ) revert InvalidSellerProof();
        // Both boundaries being recorded also proves the epoch has ended.
        (uint64 startBlock, uint64 endBlock) = epochPeriod(epoch);
        if (journal.periodStartBlock != startBlock || journal.periodEndBlock != endBlock) {
            revert PeriodNotEpoch(epoch);
        }
        uint256 maximumReferences =
            uint256(journal.blockAuthenticationChunkSize) * uint256(journal.blockAuthenticationChunkCount);
        uint256 minimumReferences = maximumReferences - journal.blockAuthenticationChunkSize + 1;
        if (journal.blockReferenceCount < minimumReferences || journal.blockReferenceCount > maximumReferences) {
            revert InvalidSellerProof();
        }

        stagedProofs[proofId] = StagedProof({
            seller: journal.seller,
            periodStartBlock: journal.periodStartBlock,
            provenWashVolume: journal.provenWashVolume,
            totalSellerVolume: journal.totalSellerVolume,
            evidenceDigest: journal.evidenceDigest,
            periodEndBlock: journal.periodEndBlock,
            blockReferenceCount: journal.blockReferenceCount,
            blockAuthenticationChunkSize: journal.blockAuthenticationChunkSize,
            blockAuthenticationChunkCount: journal.blockAuthenticationChunkCount,
            authenticatedBlockReferenceCount: 0,
            authenticatedBlockChunkCount: 0,
            periodEndBlockAuthenticated: false,
            finalized: false,
            exists: true,
            blockAuthenticationRoot: journal.blockAuthenticationRoot,
            epoch: epoch
        });
        emit SellerProofStaged(
            proofId,
            journal.seller,
            epoch,
            journal.provenWashVolume,
            journal.totalSellerVolume,
            journal.evidenceDigest,
            journal.blockReferenceCount,
            journal.blockAuthenticationChunkSize,
            journal.blockAuthenticationChunkCount,
            journal.blockAuthenticationRoot,
            msg.sender
        );
    }

    function authenticateBlockReferences(
        bytes32 proofId,
        uint32 chunkIndex,
        BlockRef[] calldata references,
        bytes32[] calldata proof
    ) external {
        StagedProof storage staged = stagedProofs[proofId];
        if (!staged.exists) revert SellerProofNotStaged(proofId);
        if (staged.finalized) revert SellerProofAlreadyFinalized(proofId);
        if (references.length == 0) revert EmptyBlockReferenceChunk();
        if (
            chunkIndex >= staged.blockAuthenticationChunkCount
                || references.length > staged.blockAuthenticationChunkSize
        ) {
            revert InvalidBlockAuthenticationChunk();
        }
        if (authenticatedChunks[proofId][chunkIndex]) {
            revert BlockAuthenticationChunkAlreadySubmitted(proofId, chunkIndex);
        }
        bool finalChunk = chunkIndex + 1 == staged.blockAuthenticationChunkCount;
        if (
            (!finalChunk && references.length != staged.blockAuthenticationChunkSize)
                || (finalChunk && references.length != _finalChunkSize(staged))
        ) revert InvalidBlockAuthenticationChunk();
        if (uint256(staged.authenticatedBlockReferenceCount) + references.length > staged.blockReferenceCount) {
            revert TooManyBlockReferences();
        }

        uint64 periodEndBlock = staged.periodEndBlock;
        bool includesPeriodEndBlock;
        uint64 previousNumber;
        for (uint256 index; index < references.length; ++index) {
            BlockRef calldata blockRef = references[index];
            if (index != 0 && blockRef.number <= previousNumber) revert UnorderedBlockReference(blockRef.number);
            if (blockRef.blockHash == bytes32(0) || _canonicalBlockhash(blockRef.number) != blockRef.blockHash) {
                revert NonCanonicalBlock(blockRef.number);
            }
            if (blockRef.number == periodEndBlock) includesPeriodEndBlock = true;
            previousNumber = blockRef.number;
        }
        bytes32 computed = keccak256(abi.encode(chunkIndex, references));
        uint256 path = chunkIndex;
        for (uint256 index; index < proof.length; ++index) {
            computed = path & 1 == 0
                ? keccak256(abi.encode(computed, proof[index]))
                : keccak256(abi.encode(proof[index], computed));
            path >>= 1;
        }
        if (computed != staged.blockAuthenticationRoot) revert InvalidBlockAuthenticationChunk();

        authenticatedChunks[proofId][chunkIndex] = true;
        staged.authenticatedBlockReferenceCount += uint32(references.length);
        staged.authenticatedBlockChunkCount += 1;
        if (includesPeriodEndBlock) staged.periodEndBlockAuthenticated = true;
        emit BlockReferencesAuthenticated(
            proofId,
            chunkIndex,
            staged.authenticatedBlockChunkCount,
            staged.authenticatedBlockReferenceCount,
            msg.sender
        );
    }

    function finalizeSellerProof(bytes32 proofId) external {
        StagedProof storage staged = stagedProofs[proofId];
        if (!staged.exists) revert SellerProofNotStaged(proofId);
        if (staged.finalized) revert SellerProofAlreadyFinalized(proofId);
        if (
            staged.authenticatedBlockReferenceCount != staged.blockReferenceCount
                || staged.authenticatedBlockChunkCount != staged.blockAuthenticationChunkCount
        ) revert IncompleteBlockAuthentication();
        if (!staged.periodEndBlockAuthenticated) revert PeriodEndBlockNotAuthenticated();
        if (
            uint256(staged.provenWashVolume) * BPS_DENOMINATOR
                < uint256(staged.totalSellerVolume) * washTradingThresholdBps
        ) revert ThresholdNotMet();
        if (staged.provenWashVolume < minProvenWashVolume) revert MinimumVolumeNotMet();

        address seller = staged.seller;
        uint256 epoch = staged.epoch;
        SellerRecord storage current = sellerRecords[seller][epoch];
        if (staged.provenWashVolume <= current.provenWashVolume) revert StrongerResultRequired();
        // Proofs for one epoch read the same period-end volume counter, so
        // their denominators must agree.
        if (current.totalSellerVolume != 0 && staged.totalSellerVolume != current.totalSellerVolume) {
            revert TotalVolumeMismatch();
        }
        uint128 previousVolume = current.provenWashVolume;
        if (previousVolume == 0) provenEpochs[seller].push(epoch);
        current.provenWashVolume = staged.provenWashVolume;
        current.totalSellerVolume = staged.totalSellerVolume;
        current.evidenceDigest = staged.evidenceDigest;
        staged.finalized = true;
        emit SellerResultUpdated(
            proofId,
            seller,
            epoch,
            previousVolume,
            staged.provenWashVolume,
            staged.totalSellerVolume,
            staged.evidenceDigest,
            staged.periodStartBlock,
            staged.periodEndBlock,
            msg.sender
        );
    }

    /// @notice Timestamp at which `epoch` starts.
    function epochStartTime(uint256 epoch) public view returns (uint256) {
        return genesis + epoch * epochDuration;
    }

    /// @notice First block of `epoch`, or zero when it has not been recorded.
    function epochStartBlock(uint256 epoch) external view returns (uint64) {
        return epochStartBlocks[epoch];
    }

    /// @notice Inclusive block range of `epoch`. Reverts until the first
    ///         block of both `epoch` and `epoch + 1` has been recorded.
    function epochPeriod(uint256 epoch) public view returns (uint64 startBlock, uint64 endBlock) {
        startBlock = epochStartBlocks[epoch];
        if (startBlock == 0) revert EpochBoundaryNotRecorded(epoch);
        uint64 nextStartBlock = epochStartBlocks[epoch + 1];
        if (nextStartBlock == 0) revert EpochBoundaryNotRecorded(epoch + 1);
        // Only possible if a single block skipped a whole epoch.
        if (nextStartBlock <= startBlock) revert EmptyEpoch(epoch);
        endBlock = nextStartBlock - 1;
    }

    function proofStaged(bytes32 proofId) external view returns (bool) {
        return stagedProofs[proofId].exists;
    }

    function proofFinalized(bytes32 proofId) external view returns (bool) {
        return stagedProofs[proofId].finalized;
    }

    function proofEpoch(bytes32 proofId) external view returns (uint256) {
        return stagedProofs[proofId].epoch;
    }

    function proofPeriod(bytes32 proofId) external view returns (uint64 start, uint64 end) {
        StagedProof storage staged = stagedProofs[proofId];
        return (staged.periodStartBlock, staged.periodEndBlock);
    }

    function proofPeriodEndBlockAuthenticated(bytes32 proofId) external view returns (bool) {
        return stagedProofs[proofId].periodEndBlockAuthenticated;
    }

    function proofAuthenticatedBlockReferenceCount(bytes32 proofId) external view returns (uint32) {
        return stagedProofs[proofId].authenticatedBlockReferenceCount;
    }

    function proofAuthenticatedBlockChunkCount(bytes32 proofId) external view returns (uint32) {
        return stagedProofs[proofId].authenticatedBlockChunkCount;
    }

    function proofBlockChunkAuthenticated(bytes32 proofId, uint32 chunkIndex) external view returns (bool) {
        return authenticatedChunks[proofId][chunkIndex];
    }

    /// @notice True once any epoch has a finalized proof meeting the
    ///         thresholds for the seller. Only such proofs are recorded and
    ///         records are never cleared, so the status is permanent.
    function isProvenWashTrader(address seller) external view returns (bool) {
        return provenEpochs[seller].length != 0;
    }

    function isProvenWashTraderInEpoch(address seller, uint256 epoch) external view returns (bool) {
        return sellerRecords[seller][epoch].provenWashVolume != 0;
    }

    function provenWashVolume(address seller, uint256 epoch) external view returns (uint128) {
        return sellerRecords[seller][epoch].provenWashVolume;
    }

    function totalSellerVolume(address seller, uint256 epoch) external view returns (uint128) {
        return sellerRecords[seller][epoch].totalSellerVolume;
    }

    /// @notice Proven wash volume divided by the seller volume of the
    ///         epoch, in basis points. The numerator is a lower bound from
    ///         selected evidence. The denominator is fixed across
    ///         replacements within an epoch, so the share only increases.
    function provenWashShareBps(address seller, uint256 epoch) external view returns (uint256) {
        SellerRecord storage record = sellerRecords[seller][epoch];
        if (record.totalSellerVolume == 0) return 0;
        return (uint256(record.provenWashVolume) * BPS_DENOMINATOR) / uint256(record.totalSellerVolume);
    }

    function sellerEvidenceDigest(address seller, uint256 epoch) external view returns (bytes32) {
        return sellerRecords[seller][epoch].evidenceDigest;
    }

    /// @notice Number of epochs with a recorded result for the seller.
    function provenEpochCount(address seller) external view returns (uint256) {
        return provenEpochs[seller].length;
    }

    /// @notice Epochs with a recorded result, in the order they were first finalized.
    function provenEpochAt(address seller, uint256 index) external view returns (uint256) {
        return provenEpochs[seller][index];
    }

    /// @notice Epoch of the first result finalized for the seller, which
    ///         is not necessarily the lowest epoch. Reverts for an unproven
    ///         seller, because epoch zero is a valid epoch.
    function firstProvenEpoch(address seller) external view returns (uint256) {
        uint256[] storage epochs = provenEpochs[seller];
        if (epochs.length == 0) revert NoProvenEpoch(seller);
        return epochs[0];
    }

    function _finalChunkSize(StagedProof storage staged) internal view returns (uint32) {
        return staged.blockReferenceCount
            - staged.blockAuthenticationChunkSize * (staged.blockAuthenticationChunkCount - 1);
    }

    /// @dev Chainlink's `BlockhashStore` reverts ("blockhash not found in store") for unknown
    ///      blocks; map that to `bytes32(0)` so `NonCanonicalBlock` surfaces instead.
    function _canonicalBlockhash(uint64 blockNumber) internal view returns (bytes32) {
        try blockhashStore.getBlockhash(blockNumber) returns (bytes32 blockHash) {
            return blockHash;
        } catch {
            return bytes32(0);
        }
    }

    /// @dev Reads the parent hash, number and timestamp from an RLP-encoded
    ///      block header. The header must be a single RLP list spanning the
    ///      whole input whose first twelve items are byte strings.
    function _readHeader(bytes calldata header)
        internal
        pure
        returns (bytes32 parentHash, uint64 number, uint256 timestamp)
    {
        uint256 offset = _rlpListPayloadOffset(header);
        for (uint256 field; field <= HEADER_TIMESTAMP_FIELD; ++field) {
            (uint256 start, uint256 length) = _rlpString(header, offset);
            if (field == HEADER_PARENT_HASH_FIELD) {
                if (length != 32) revert InvalidHeader();
                parentHash = bytes32(header[start:start + 32]);
            } else if (field == HEADER_NUMBER_FIELD) {
                uint256 value = _rlpUint(header, start, length);
                if (value > type(uint64).max) revert InvalidHeader();
                number = uint64(value);
            } else if (field == HEADER_TIMESTAMP_FIELD) {
                timestamp = _rlpUint(header, start, length);
            }
            offset = start + length;
        }
    }

    /// @dev Validates the outer list prefix and returns where its payload
    ///      starts. The payload must end exactly at the end of the input.
    function _rlpListPayloadOffset(bytes calldata data) private pure returns (uint256 offset) {
        if (data.length == 0) revert InvalidHeader();
        uint256 prefix = uint8(data[0]);
        if (prefix < 0xc0) revert InvalidHeader();
        uint256 length;
        if (prefix <= 0xf7) {
            length = prefix - 0xc0;
            offset = 1;
        } else {
            (length, offset) = _rlpLongLength(data, 0, prefix - 0xf7);
        }
        if (offset + length != data.length) revert InvalidHeader();
    }

    /// @dev Bounds of the byte string item at `offset`. Lists and
    ///      non-canonical encodings are rejected.
    function _rlpString(bytes calldata data, uint256 offset) private pure returns (uint256 start, uint256 length) {
        if (offset >= data.length) revert InvalidHeader();
        uint256 prefix = uint8(data[offset]);
        if (prefix < 0x80) {
            return (offset, 1);
        } else if (prefix <= 0xb7) {
            length = prefix - 0x80;
            start = offset + 1;
            if (start + length > data.length) revert InvalidHeader();
            // A single byte below 0x80 must be encoded as itself.
            if (length == 1 && uint8(data[start]) < 0x80) revert InvalidHeader();
        } else if (prefix <= 0xbf) {
            (length, start) = _rlpLongLength(data, offset, prefix - 0xb7);
            if (start + length > data.length) revert InvalidHeader();
        } else {
            revert InvalidHeader();
        }
    }

    /// @dev Decodes a long-form length of `lengthOfLength` bytes (1..8)
    ///      following the prefix at `offset`.
    function _rlpLongLength(bytes calldata data, uint256 offset, uint256 lengthOfLength)
        private
        pure
        returns (uint256 length, uint256 payloadOffset)
    {
        payloadOffset = offset + 1 + lengthOfLength;
        if (payloadOffset > data.length || data[offset + 1] == 0) revert InvalidHeader();
        for (uint256 index = offset + 1; index < payloadOffset; ++index) {
            length = (length << 8) | uint8(data[index]);
        }
        // Payloads of up to 55 bytes must use the short form.
        if (length < 56) revert InvalidHeader();
    }

    /// @dev Big-endian integer of at most 32 bytes without a leading zero byte.
    function _rlpUint(bytes calldata data, uint256 start, uint256 length) private pure returns (uint256 value) {
        if (length > 32) revert InvalidHeader();
        if (length == 0) return 0;
        if (data[start] == 0) revert InvalidHeader();
        value = uint256(bytes32(data[start:start + length])) >> (8 * (32 - length));
    }
}
