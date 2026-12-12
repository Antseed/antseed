// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedUsageAccounting } from "../../interfaces/IAntseedUsageAccounting.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";

/// @notice Captive-base audits, a penalty-only, permissionless verification module: a seller whose
///         epoch points come almost only from buyers that spend nowhere else is penalized.
///
///         Anyone can stage an audit for a finished epoch, feed buyers in strictly ascending address
///         order (across any number of chunks, so no buyer counts twice), and finalize it. A buyer is
///         captive when its lifetime spend at other agents is below `minExternalBps` of its lifetime
///         raw points, proven from on-chain totals alone (raw points, never stake-weighted ones, so a
///         large pool cannot mask captivity).
///
///         An epoch is a captive hit when captive buyers hold at least `minCaptiveShareBps` of the
///         agent's epoch buyer points and the remaining organic points stay under
///         `organicAnchorPoints`. Hits alone change nothing. With `requiredWindowCount` hits in the
///         last `windowEpochs` epochs (this one included) the epoch is penalized: moderate
///         (`moderateSellerCapBps`), or severe (`severeSellerCapBps`) when any module disqualified
///         the agent's standing (a confirmed BAD from another module, or an earlier captive-base
///         penalty) in one of the last `probationLookbackEpochs` epochs up to the audited one, read
///         live from the verification registry, so a cleared verdict stops escalating at once.
///
///         A penalty counts for `validityEpochs` from the audited epoch, costs good standing, and cuts
///         the claim of the audited epoch while it is not claimable. Buyers always share the seller's
///         cap (`buyerCapBps == sellerCapBps`). A record the owner clears after its epoch is final
///         keeps its claim cut but no longer counts as a hit or costs standing.
contract AntseedCaptiveBaseAudits is AntseedVerificationModuleBase {
    uint256 public constant MAX_CHUNK_BUYERS = 64;
    uint8 public constant MAX_WINDOW_EPOCHS = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;

    struct CaptiveParams {
        uint16 minExternalBps;
        uint16 minCaptiveShareBps;
        uint8 windowEpochs;
        uint8 requiredWindowCount;
        uint8 validityEpochs;
        uint8 probationLookbackEpochs;
        uint16 moderateSellerCapBps;
        uint16 severeSellerCapBps;
        uint128 minEpochPoints;
        uint128 organicAnchorPoints;
    }

    /// @dev One slot. The cap is fixed when recorded, so a claim cut never moves afterwards.
    struct CaptiveRecord {
        bool captiveHit;
        bool penalized;
        bool severe;
        bool beforeClaimable;
        uint16 sellerCapBps;
        uint16 captiveShareBps;
        uint32 paramsVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    /// @param agentEpochBuyerPoints All buyer-side points recorded for the agent in the epoch.
    /// @param matchedEpochPoints Points of captive buyers witnessed in the epoch.
    struct Submission {
        address stager;
        uint64 epoch;
        bool finalized;
        uint32 paramsVersion;
        uint32 buyerCount;
        address lastBuyer;
        uint256 agentId;
        uint256 agentEpochPoints;
        uint256 agentEpochBuyerPoints;
        uint256 matchedEpochPoints;
        uint256 witnessedEpochPoints;
        address registryAtStage;
    }

    IAntseedUsageAccounting public immutable usageAccounting;

    CaptiveParams public params;
    mapping(bytes32 subId => Submission submission) private _submissions;
    mapping(uint256 epoch => mapping(uint256 agentId => CaptiveRecord record)) private _records;
    mapping(uint256 agentId => CaptiveRecord record) private _latestPenalty;
    /// @notice Records cleared after their epoch was final: kept for the claim cut, ignored otherwise.
    mapping(uint256 epoch => mapping(uint256 agentId => bool cleared)) public recordCleared;
    uint256 public submissionNonce;
    uint32 public paramsVersion;

    event ParamsSet(CaptiveParams params, uint32 paramsVersion);
    event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager);
    event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer);
    event CaptiveAuditFinalized(
        bytes32 indexed subId,
        uint256 indexed epoch,
        uint256 indexed agentId,
        CaptiveRecord record,
        uint256 agentEpochPoints,
        uint256 captiveEpochPoints,
        uint256 witnessedEpochPoints,
        bool recorded
    );
    event RecordCleared(uint256 indexed epoch, uint256 indexed agentId, bool historyCleared);

    error EpochNotFinished();
    error UnknownAgent();
    error BelowMinEpochPoints();
    error NoBuyerEpochPoints();
    error UnknownSubmission();
    error NotStager();
    error AlreadyFinalized();
    error ConfigChanged();
    error LengthMismatch();
    error BuyersNotAscending();
    error BuyerNotActive(address buyer);

    constructor(address auditorRegistry_, address verificationRegistry_, address usageAccounting_, address initialOwner)
        AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner)
    {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        _checkGate(usageAccounting_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        _setParams(
            CaptiveParams({
                minExternalBps: 1_000,
                minCaptiveShareBps: 9_000,
                windowEpochs: 4,
                requiredWindowCount: 2,
                validityEpochs: 2,
                probationLookbackEpochs: 4,
                moderateSellerCapBps: 6_400,
                severeSellerCapBps: 0,
                minEpochPoints: 1_000e6,
                organicAnchorPoints: 2_000e6
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setParams(CaptiveParams calldata params_) external onlyOwner {
        _setParams(params_);
    }

    /// @notice Emergency removal of a wrong record. Its live effect, standing cost and window hit
    ///         always go; the record itself (and its claim cut) only while `epoch` is not claimable, so
    ///         a final epoch's claim never moves.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        if (_latestPenalty[agentId].auditedEpoch == epoch) delete _latestPenalty[agentId];
        bool historyCleared = !verificationRegistry.claimableAt(epoch);
        if (historyCleared) delete _records[epoch][agentId];
        else if (_records[epoch][agentId].captiveHit) recordCleared[epoch][agentId] = true;
        emit RecordCleared(epoch, agentId, historyCleared);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Opens an audit of `agentId` for the finished `epoch`.
    function stageAudit(uint256 epoch, uint256 agentId) external returns (bytes32 subId) {
        if (epoch >= currentEpoch()) revert EpochNotFinished();
        if (agentId == 0) revert UnknownAgent();
        uint256 agentPoints = usageAccounting.agentEpochUsage(epoch, agentId).points;
        if (agentPoints == 0 || agentPoints < params.minEpochPoints) revert BelowMinEpochPoints();
        uint256 agentBuyerPoints = usageAccounting.agentEpochBuyerUsage(epoch, agentId).points;
        if (agentBuyerPoints == 0) revert NoBuyerEpochPoints();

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
            agentEpochBuyerPoints: agentBuyerPoints,
            matchedEpochPoints: 0,
            witnessedEpochPoints: 0,
            registryAtStage: address(verificationRegistry)
        });
        emit StateAuditStaged(subId, epoch, agentId, msg.sender);
    }

    /// @notice Adds buyers, strictly ascending, to an open audit.
    function addWitnessChunk(bytes32 subId, address[] calldata buyers) external {
        Submission storage sub = _open(subId);
        uint256 count = buyers.length;
        if (count == 0 || count > MAX_CHUNK_BUYERS) revert LengthMismatch();

        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 minExternalBps = params.minExternalBps;
        address last = sub.lastBuyer;
        uint256 matched;
        uint256 witnessed;
        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            if (buyer <= last) revert BuyersNotAscending();
            last = buyer;
            uint256 buyerPoints = usageAccounting.buyerAgentEpochUsage(epoch, buyer, agentId).points;
            if (buyerPoints == 0) revert BuyerNotActive(buyer);
            witnessed += buyerPoints;
            if (_provablyCaptive(buyer, agentId, minExternalBps)) matched += buyerPoints;
        }
        sub.lastBuyer = last;
        sub.buyerCount += uint32(count);
        sub.matchedEpochPoints += matched;
        sub.witnessedEpochPoints += witnessed;
        emit WitnessChunkAdded(subId, count, last);
    }

    /// @notice Turns the witness into a record. Returns the record and whether it was stored; a clean
    ///         epoch stores nothing, and a record replaces an earlier one for the same epoch only when it
    ///         is stronger and the epoch is not claimable yet.
    function finalizeAudit(bytes32 subId) external returns (CaptiveRecord memory record, bool recorded) {
        Submission storage sub = _open(subId);
        sub.finalized = true;
        CaptiveParams memory p = params;
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 agentPoints = sub.agentEpochPoints;
        uint256 buyerPoints = sub.agentEpochBuyerPoints;
        uint256 captive = sub.matchedEpochPoints;
        uint256 witnessed = sub.witnessedEpochPoints;
        uint256 cappedCaptive = captive > buyerPoints ? buyerPoints : captive;
        uint256 shareBps = (cappedCaptive * BPS) / buyerPoints;
        uint256 organic = buyerPoints - cappedCaptive;
        if (shareBps >= p.minCaptiveShareBps && organic < p.organicAnchorPoints) {
            record = _evaluate(p, epoch, agentId, shareBps);
            recorded = _store(record, epoch, agentId);
        }
        emit CaptiveAuditFinalized(subId, epoch, agentId, record, agentPoints, captive, witnessed, recorded);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (!latest.penalized || latest.paramsVersion != paramsVersion || currentEpoch() >= latest.validUntilEpoch) {
            return VerificationEffects.neutral();
        }
        return _effect(latest);
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        CaptiveRecord memory record = _records[epoch][agentId];
        if (!record.penalized || !record.beforeClaimable) return VerificationEffects.neutral();
        return _effect(record);
    }

    /// @inheritdoc IVerificationModule
    /// @dev A current-parameter penalty about a prior epoch whose validity covers `epoch`.
    function disqualifiesStandingAt(uint256 agentId, uint256 epoch) external view override returns (bool) {
        if (epoch == 0) return false;
        uint32 version = paramsVersion;
        uint256 validity = params.validityEpochs;
        uint256 first = epoch >= validity ? epoch + 1 - validity : 0;
        for (uint256 e = first; e < epoch; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (
                record.penalized && record.paramsVersion == version && epoch < record.validUntilEpoch
                    && !recordCleared[e][agentId]
            ) return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function submission(bytes32 subId) external view returns (Submission memory) {
        return _submissions[subId];
    }

    function recordAt(uint256 epoch, uint256 agentId) external view returns (CaptiveRecord memory) {
        return _records[epoch][agentId];
    }

    function latestPenalty(uint256 agentId) external view returns (CaptiveRecord memory) {
        return _latestPenalty[agentId];
    }

    /// @notice Current-parameter captive hits of `agentId` in the `window` epochs ending at `endEpoch`.
    function hitsInWindow(uint256 endEpoch, uint256 agentId, uint256 window) public view returns (uint256 hits) {
        if (window == 0) return 0;
        uint32 version = paramsVersion;
        uint256 first = endEpoch + 1 >= window ? endEpoch + 1 - window : 0;
        for (uint256 e = first; e <= endEpoch; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (record.captiveHit && record.paramsVersion == version && !recordCleared[e][agentId]) ++hits;
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev True when `buyer`'s spend at agents other than `agentId` is below `minExternalBps` of its
    ///      lifetime points.
    function _provablyCaptive(address buyer, uint256 agentId, uint256 minExternalBps) private view returns (bool) {
        uint256 total = usageAccounting.buyerUsageTotal(buyer).points;
        if (total == 0) return true;
        uint256 withAgent = usageAccounting.buyerAgentUsageTotal(buyer, agentId).points;
        uint256 externalTotal = total > withAgent ? total - withAgent : 0;
        return externalTotal * BPS < minExternalBps * total;
    }

    function _evaluate(CaptiveParams memory p, uint256 epoch, uint256 agentId, uint256 shareBps)
        private
        view
        returns (CaptiveRecord memory record)
    {
        record.captiveHit = true;
        record.captiveShareBps = uint16(shareBps);
        record.paramsVersion = paramsVersion;
        record.auditedEpoch = uint64(epoch);
        record.validUntilEpoch = uint64(epoch + p.validityEpochs);
        uint256 earlier = epoch > 0 && p.windowEpochs > 1 ? hitsInWindow(epoch - 1, agentId, p.windowEpochs - 1) : 0;
        if (earlier + 1 < p.requiredWindowCount) return record;
        record.penalized = true;
        record.beforeClaimable = !verificationRegistry.claimableAt(epoch);
        record.severe = _hasRecentDisqualification(epoch, agentId, p.probationLookbackEpochs);
        record.sellerCapBps = record.severe ? p.severeSellerCapBps : p.moderateSellerCapBps;
    }

    /// @dev Whether the verification registry disqualifies `agentId` in any of the `lookback` epochs
    ///      ending with `epoch`.
    function _hasRecentDisqualification(uint256 epoch, uint256 agentId, uint256 lookback) private view returns (bool) {
        if (lookback == 0 || epoch == 0) return false;
        uint256 first = epoch > lookback ? epoch - lookback + 1 : 1;
        for (uint256 e = epoch; e >= first; --e) {
            if (verificationRegistry.isDisqualifiedAt(e, agentId)) return true;
        }
        return false;
    }

    function _store(CaptiveRecord memory record, uint256 epoch, uint256 agentId) private returns (bool) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (existing.captiveHit) {
            // A final epoch never moves; otherwise only a stronger record under the same rules replaces.
            if (verificationRegistry.claimableAt(epoch)) return false;
            if (existing.paramsVersion == record.paramsVersion && _strength(record) <= _strength(existing)) {
                return false;
            }
        }
        _records[epoch][agentId] = record;
        if (!record.penalized || currentEpoch() >= record.validUntilEpoch) return true;

        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (!latest.penalized || latest.paramsVersion != record.paramsVersion || epoch >= latest.auditedEpoch) {
            _latestPenalty[agentId] = record;
        }
        verificationRegistry.markActive(agentId);
        return true;
    }

    function _open(bytes32 subId) private view returns (Submission storage sub) {
        sub = _submissions[subId];
        if (sub.stager == address(0)) revert UnknownSubmission();
        if (sub.stager != msg.sender) revert NotStager();
        if (sub.finalized) revert AlreadyFinalized();
        if (sub.paramsVersion != paramsVersion || sub.registryAtStage != address(verificationRegistry)) {
            revert ConfigChanged();
        }
    }

    function _strength(CaptiveRecord memory record) private pure returns (uint256) {
        if (record.severe) return 3;
        if (record.penalized) return 2;
        return record.captiveHit ? 1 : 0;
    }

    function _effect(CaptiveRecord memory record) private pure returns (Effect memory) {
        return VerificationEffects.fault(record.sellerCapBps, record.sellerCapBps, VerificationEffects.FLAG_NO_STANDING);
    }

    function _setParams(CaptiveParams memory p) private {
        if (
            p.minExternalBps > BPS || p.minCaptiveShareBps == 0 || p.minCaptiveShareBps > BPS || p.windowEpochs == 0
                || p.windowEpochs > MAX_WINDOW_EPOCHS || p.requiredWindowCount == 0
                || p.requiredWindowCount > p.windowEpochs || p.validityEpochs < 2
                || p.validityEpochs > MAX_VALIDITY_EPOCHS || p.probationLookbackEpochs > MAX_WINDOW_EPOCHS
                || p.moderateSellerCapBps > BPS || p.severeSellerCapBps > p.moderateSellerCapBps
        ) revert InvalidValue();
        params = p;
        ++paramsVersion;
        emit ParamsSet(p, paramsVersion);
    }
}
