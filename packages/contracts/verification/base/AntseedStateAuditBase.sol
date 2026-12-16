// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../../interfaces/IAntseedUsageAccounting.sol";
import { AntseedVerificationModuleBase } from "./AntseedVerificationModuleBase.sol";

/// @notice Shared machinery of state audits: verdicts computed from on-chain usage alone, with a
///         witness that lists a seller's buyers for a finished epoch. A state audit earns no auditor
///         credits and has no rewards contract.
///
///         An audit is staged for (epoch, agent), fed with buyer chunks in ascending buyer order
///         (repeating the current `lastBuyer` with non-empty strictly ascending `otherAgents` slices
///         to accumulate arbitrarily many other agents for one buyer across chunks without double
///         counting), then finalized by the concrete module. Each witnessed buyer comes with the
///         other agents it spends at, strictly ascending. Points of buyers missing from the witness
///         count as unmatched, so leaving buyers out can only lower the matched share. Every
///         parameter change bumps `paramsVersion`; an audit staged under older parameters, or under
///         another verification registry, cannot finish. Buyer spend is compared in unweighted
///         recognized points, never stake-weighted ones: weighted points scale with each seller's
///         pool, so a large pool could otherwise make a buyer look diversified (or captive) at will.
abstract contract AntseedStateAuditBase is AntseedVerificationModuleBase {
    uint256 public constant MAX_CHUNK_BUYERS = 64;
    uint256 public constant MAX_OTHER_AGENTS = 8;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;

    /// @param matchedEpochPoints Points of buyers the module's rule matched.
    struct Submission {
        address stager;
        uint64 epoch;
        bool finalized;
        uint32 paramsVersion;
        uint32 buyerCount;
        address lastBuyer;
        uint256 agentId;
        uint256 agentEpochPoints;
        uint256 matchedEpochPoints;
        uint256 witnessedEpochPoints;
        address registryAtStage;
    }

    /// @dev Per-submission cursor for the most recently witnessed buyer, allowing its `otherAgents`
    ///      list to span arbitrarily many witness entries/chunks in strictly ascending order.
    struct BuyerCursor {
        bool matched;
        uint256 buyerPoints;
        uint256 totalPoints;
        uint256 accumulated;
        uint256 lastOther;
    }

    uint8 public constant MAX_LOOKBACK_EPOCHS = 16;

    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedSellerPools public immutable sellerPools;

    // ── established sellers (see `isEstablishedSeller`) ──
    uint8 public standingLookbackEpochs = 4;
    uint8 public standingMinActiveEpochs = 3;
    uint256 public minStandingStake = 25_000e18;
    uint256 public standingMinEpochPoints = 100e6;

    mapping(bytes32 subId => Submission submission) internal _submissions;
    mapping(bytes32 subId => BuyerCursor cursor) private _buyerCursor;
    // Established-seller lookups cached per submission: 1 = established, 2 = not.
    mapping(bytes32 subId => mapping(uint256 agentId => uint8 standing)) private _standing;
    uint256 public submissionNonce;
    uint32 public paramsVersion;

    event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager);
    event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer);
    event StandingParamsSet(
        uint256 minStandingStake, uint8 lookbackEpochs, uint8 minActiveEpochs, uint256 minEpochPoints
    );

    error EpochNotFinished();
    error UnknownAgent();
    error BelowMinEpochPoints();
    error UnknownSubmission();
    error NotStager();
    error AlreadyFinalized();
    error ConfigChanged();
    error LengthMismatch();
    error BuyersNotAscending();
    error BuyerNotActive(address buyer);
    error OtherAgentsNotAscending();

    constructor(
        address auditorRegistry_,
        address verificationRegistry_,
        address usageAccounting_,
        address sellerPools_,
        address initialOwner
    ) AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner) {
        if (usageAccounting_.code.length == 0 || sellerPools_.code.length == 0) {
            revert InvalidAddress();
        }
        _checkGate(usageAccounting_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        sellerPools = IAntseedSellerPools(sellerPools_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ESTABLISHED SELLERS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The established-seller floors `isEstablishedSeller` applies. Bumps `paramsVersion`, so an
    ///         audit staged under the old rules cannot finish under the new ones.
    function setStandingParams(uint256 minStake, uint8 lookback, uint8 minActive, uint256 minEpochPoints)
        external
        onlyOwner
    {
        if (lookback == 0 || lookback > MAX_LOOKBACK_EPOCHS || minActive == 0 || minActive > lookback) {
            revert InvalidValue();
        }
        minStandingStake = minStake;
        standingLookbackEpochs = lookback;
        standingMinActiveEpochs = minActive;
        standingMinEpochPoints = minEpochPoints;
        _bumpParams();
        emit StandingParamsSet(minStake, lookback, minActive, minEpochPoints);
    }

    /// @notice Whether `agentId` met the frozen stake and activity floors at `epoch`: at least
    ///         `minStandingStake` of active pool weight in `epoch` and at least
    ///         `standingMinActiveEpochs` epochs with `standingMinEpochPoints` in the last
    ///         `standingLookbackEpochs` (this one included). Reverts if the pool lookup fails so
    ///         unreadable state is never treated as proof of anything.
    function isEstablishedSeller(uint256 epoch, uint256 agentId) public view returns (bool) {
        if (agentId == 0) return false;
        if (sellerPools.poolActiveStakeAtEpoch(agentId, epoch) < minStandingStake) return false;
        uint256 lookback = standingLookbackEpochs;
        uint256 first = epoch + 1 >= lookback ? epoch + 1 - lookback : 0;
        uint256 needed = standingMinActiveEpochs;
        uint256 minPoints = standingMinEpochPoints;
        uint256 active;
        for (uint256 e = first; e <= epoch && active < needed; ++e) {
            if (usageAccounting.agentEpochUsage(e, agentId).points >= minPoints) ++active;
        }
        return active >= needed;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Opens an audit of `agentId` for the finished `epoch`.
    function stageAudit(uint256 epoch, uint256 agentId) external returns (bytes32 subId) {
        return _stageAudit(epoch, agentId);
    }

    /// @notice Adds buyers to an open audit. `otherAgents[i]` lists, strictly ascending, the other
    ///         agents `buyers[i]` spends at.
    function addWitnessChunk(bytes32 subId, address[] calldata buyers, uint256[][] calldata otherAgents) external {
        _addWitnessChunk(subId, buyers, otherAgents);
    }

    function submission(bytes32 subId) external view returns (Submission memory) {
        return _submissions[subId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        HOOKS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Seller points an agent needs in the epoch before it can be audited.
    function _minEpochPoints() internal view virtual returns (uint256);

    /// @dev Maximum `otherAgents[i].length` accepted per buyer in a witness chunk.
    function _maxOtherAgents() internal view virtual returns (uint256) {
        return MAX_OTHER_AGENTS;
    }

    /// @dev Optional pre-staging check run after `epoch < currentEpoch()` and `agentId != 0`.
    function _beforeStageAudit(uint256, uint256) internal view virtual { }

    /// @dev Processes one slice of `others` for `buyer` (starting a new buyer when `isNew` is true,
    ///      or continuing `cursor` for the current `lastBuyer` when `isNew` is false), updating
    ///      `cursor.matched`, `cursor.accumulated` and `cursor.lastOther` in place.
    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        BuyerCursor memory cursor,
        address buyer,
        uint256[] calldata others,
        bool isNew
    ) internal virtual;

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _stageAudit(uint256 epoch, uint256 agentId) internal returns (bytes32 subId) {
        if (epoch >= currentEpoch()) revert EpochNotFinished();
        if (agentId == 0) revert UnknownAgent();
        _beforeStageAudit(epoch, agentId);
        uint256 agentPoints = usageAccounting.agentEpochUsage(epoch, agentId).points;
        if (agentPoints == 0 || agentPoints < _minEpochPoints()) revert BelowMinEpochPoints();

        subId = keccak256(abi.encode(address(this), msg.sender, epoch, agentId, ++submissionNonce));
        _submissions[subId] = Submission({
            stager: msg.sender,
            epoch: uint64(epoch),
            finalized: false,
            paramsVersion: paramsVersion,
            buyerCount: 0,
            lastBuyer: address(0),
            agentId: agentId,
            agentEpochPoints: agentPoints,
            matchedEpochPoints: 0,
            witnessedEpochPoints: 0,
            registryAtStage: address(verificationRegistry)
        });
        emit StateAuditStaged(subId, epoch, agentId, msg.sender);
    }

    function _addWitnessChunk(bytes32 subId, address[] calldata buyers, uint256[][] calldata otherAgents) internal {
        Submission storage sub = _open(subId);
        uint256 count = buyers.length;
        if (count == 0 || count > MAX_CHUNK_BUYERS || count != otherAgents.length) revert LengthMismatch();

        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 maxOthers = _maxOtherAgents();
        address last = sub.lastBuyer;
        BuyerCursor memory cursor = last == address(0) ? BuyerCursor(false, 0, 0, 0, 0) : _buyerCursor[subId];
        uint256 newBuyers;
        uint256 matched;
        uint256 witnessed;
        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            if (buyer == address(0) || buyer < last) revert BuyersNotAscending();
            if (otherAgents[i].length > maxOthers) revert LengthMismatch();
            if (buyer == last) {
                if (otherAgents[i].length == 0) revert BuyersNotAscending();
                bool wasMatched = cursor.matched;
                _scoreBuyer(subId, sub, cursor, buyer, otherAgents[i], false);
                if (!wasMatched && cursor.matched) matched += cursor.buyerPoints;
            } else {
                last = buyer;
                uint256 buyerPoints = usageAccounting.buyerAgentEpochUsage(epoch, buyer, agentId).points;
                if (buyerPoints == 0) revert BuyerNotActive(buyer);
                witnessed += buyerPoints;
                newBuyers += 1;
                cursor = BuyerCursor({
                    matched: false,
                    buyerPoints: buyerPoints,
                    totalPoints: 0,
                    accumulated: 0,
                    lastOther: 0
                });
                _scoreBuyer(subId, sub, cursor, buyer, otherAgents[i], true);
                if (cursor.matched) matched += buyerPoints;
            }
        }
        sub.lastBuyer = last;
        sub.buyerCount += uint32(newBuyers);
        sub.matchedEpochPoints += matched;
        sub.witnessedEpochPoints += witnessed;
        _buyerCursor[subId] = cursor;
        emit WitnessChunkAdded(subId, newBuyers, last);
    }

    /// @dev Opens the stager's submission and marks it finalized.
    function _finalize(bytes32 subId) internal returns (Submission storage sub) {
        sub = _open(subId);
        sub.finalized = true;
    }

    function _bumpParams() internal {
        ++paramsVersion;
    }

    /// @dev Cached `isEstablishedSeller(epoch, agentId)` lookup for one submission. Because epoch
    ///      stake and past epoch usage are frozen once `epoch` finishes, the cache cannot go stale
    ///      across chunks.
    function _establishedSeller(bytes32 subId, uint256 epoch, uint256 agentId) internal returns (bool) {
        uint8 cached = _standing[subId][agentId];
        if (cached != 0) return cached == 1;
        bool established = isEstablishedSeller(epoch, agentId);
        _standing[subId][agentId] = established ? 1 : 2;
        return established;
    }

    /// @dev The stager's open submission, still under the current parameters and verification registry.
    function _open(bytes32 subId) private view returns (Submission storage sub) {
        sub = _submissions[subId];
        if (sub.stager == address(0)) revert UnknownSubmission();
        if (sub.stager != msg.sender) revert NotStager();
        if (sub.finalized) revert AlreadyFinalized();
        if (sub.paramsVersion != paramsVersion || sub.registryAtStage != address(verificationRegistry)) {
            revert ConfigChanged();
        }
    }
}
