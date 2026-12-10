// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";
import { AntseedStateAuditBase } from "./AntseedStateAuditBase.sol";

/// @notice Captive-base audits, a penalty-only verification module: a seller whose epoch points come
///         almost only from buyers that spend nowhere else is penalized.
///
///         A buyer is captive when its spend at other agents is below `minExternalWeightedBps` of its
///         lifetime weighted points, which anyone can prove from on-chain totals. A buyer above that is
///         captive only on a witness operator's word (`ROLE_STATE_WITNESS` in the auditor registry,
///         checked again on every chunk and at finalization): the operator's `otherGoodAgents` list
///         must then fall short of `minOtherGoodSellers` good standing agents holding
///         `minExternalWeightedBps` (the second alone `minSecondSellerBps`). Anyone else must pass
///         empty lists, and those buyers count as not captive.
///
///         An epoch is a captive hit when captive buyers hold `minCaptiveShareBps` of the agent's
///         points and the other points stay under `organicAnchorPoints`. Hits alone change nothing.
///         With `requiredWindowCount` hits in the last `windowEpochs` epochs (this one included) the
///         epoch is penalized: moderate (`moderateSellerCapBps` for the seller and captive buyers), or
///         severe (`severeSellerCapBps` and `severeCaptiveBuyerCapBps`) when fresh buyers (first channel
///         within `freshAgeSeconds` before the epoch) hold `freshEscalateShareBps` of the points or the
///         agent is on probation. A penalty counts for `validityEpochs` from the audited epoch, costs
///         good standing, cuts the claim of the audited epoch while it is not claimable, and a severe
///         one puts the agent on probation.
///
///         The captive share compares buyer points with seller points, so a penalty keeps the seller
///         and captive buyer caps equal: unequal caps would skew the next epoch's share while it is
///         live. A record the owner clears after its epoch is final keeps its claim cut but no longer
///         counts as a hit or costs standing.
contract AntseedCaptiveBaseAudits is AntseedStateAuditBase, IVerificationModule {
    struct CaptiveParams {
        uint8 minOtherGoodSellers;
        uint16 minExternalWeightedBps;
        uint16 minSecondSellerBps;
        uint16 minCaptiveShareBps;
        uint16 freshEscalateShareBps;
        uint8 windowEpochs;
        uint8 requiredWindowCount;
        uint8 validityEpochs;
        uint8 probationEpochs;
        uint16 moderateSellerCapBps;
        uint16 severeSellerCapBps;
        uint16 severeCaptiveBuyerCapBps;
        uint32 freshAgeSeconds;
        uint128 minEpochPoints;
        uint128 organicAnchorPoints;
    }

    /// @dev One slot. The caps are fixed when recorded, so a claim cut never moves afterwards.
    struct CaptiveRecord {
        bool captiveHit;
        bool penalized;
        bool severe;
        bool beforeClaimable;
        uint16 sellerCapBps;
        uint16 captiveBuyerCapBps;
        uint16 captiveShareBps;
        uint16 freshShareBps;
        uint32 paramsVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    struct Probation {
        uint64 fromEpoch;
        uint64 untilEpoch;
    }

    uint8 public constant MAX_WINDOW_EPOCHS = 16;

    CaptiveParams public params;
    mapping(uint256 epoch => mapping(uint256 agentId => CaptiveRecord record)) private _records;
    mapping(uint256 agentId => CaptiveRecord record) private _latestPenalty;
    mapping(uint256 agentId => Probation probation) private _probation;
    /// @notice Records cleared after their epoch was final: kept for the claim cut, ignored otherwise.
    mapping(uint256 epoch => mapping(uint256 agentId => bool cleared)) public recordCleared;

    event ParamsSet(CaptiveParams params, uint32 paramsVersion);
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
    event ProbationSet(uint256 indexed agentId, uint64 fromEpoch, uint64 untilEpoch);

    constructor(
        address auditorRegistry_,
        address policy_,
        address usageAccounting_,
        address deposits_,
        address initialOwner
    ) AntseedStateAuditBase(auditorRegistry_, policy_, usageAccounting_, deposits_, initialOwner) {
        _setParams(
            CaptiveParams({
                minOtherGoodSellers: 2,
                minExternalWeightedBps: 1_000,
                minSecondSellerBps: 500,
                minCaptiveShareBps: 9_000,
                freshEscalateShareBps: 5_000,
                windowEpochs: 4,
                requiredWindowCount: 2,
                validityEpochs: 2,
                probationEpochs: 4,
                moderateSellerCapBps: 6_400,
                severeSellerCapBps: 0,
                severeCaptiveBuyerCapBps: 0,
                freshAgeSeconds: 14 days,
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
    ///         a final epoch's claim never moves. Probation it caused stays until `clearProbation`.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        if (_latestPenalty[agentId].auditedEpoch == epoch) delete _latestPenalty[agentId];
        bool historyCleared = !policy.claimableAt(epoch);
        if (historyCleared) delete _records[epoch][agentId];
        else recordCleared[epoch][agentId] = true;
        emit RecordCleared(epoch, agentId, historyCleared);
    }

    function clearProbation(uint256 agentId) external onlyOwner {
        delete _probation[agentId];
        emit ProbationSet(agentId, 0, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Turns the witness into a record. Returns the record and whether it was stored; a clean
    ///         epoch stores nothing, and a record replaces an earlier one for the same epoch only when it
    ///         is stronger and the epoch is not claimable yet.
    function finalizeAudit(bytes32 subId) external returns (CaptiveRecord memory record, bool recorded) {
        (Submission storage sub, uint256 captive, uint256 shareBps) = _finalize(subId);
        CaptiveParams memory p = params;
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 points = sub.agentEpochPoints;
        if (shareBps >= p.minCaptiveShareBps && points - captive < p.organicAnchorPoints) {
            record = _evaluate(p, epoch, agentId, points, shareBps, sub.freshEpochPoints);
            recorded = _store(record, epoch, agentId, p.probationEpochs);
        }
        emit CaptiveAuditFinalized(subId, epoch, agentId, record, points, captive, sub.witnessedEpochPoints, recorded);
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
    /// @dev A current-parameter penalty about `epoch - 1`, or an older one still live in `epoch`.
    function disqualifiesStandingAt(uint256 agentId, uint256 epoch) external view override returns (bool) {
        if (epoch == 0) return false;
        uint32 version = paramsVersion;
        uint256 validity = params.validityEpochs;
        uint256 first = epoch > validity ? epoch - validity : 0;
        for (uint256 e = first; e < epoch; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (
                record.penalized && record.paramsVersion == version
                    && (e + 1 == epoch || epoch < record.validUntilEpoch) && !recordCleared[e][agentId]
            ) return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function recordAt(uint256 epoch, uint256 agentId) external view returns (CaptiveRecord memory) {
        return _records[epoch][agentId];
    }

    function latestPenalty(uint256 agentId) external view returns (CaptiveRecord memory) {
        return _latestPenalty[agentId];
    }

    function isOnProbation(uint256 epoch, uint256 agentId) public view returns (bool) {
        Probation memory probation = _probation[agentId];
        return probation.fromEpoch <= epoch && epoch < probation.untilEpoch;
    }

    function probationOf(uint256 agentId) external view returns (uint64 fromEpoch, uint64 untilEpoch) {
        Probation memory probation = _probation[agentId];
        return (probation.fromEpoch, probation.untilEpoch);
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

    function _minEpochPoints() internal view override returns (uint256) {
        return params.minEpochPoints;
    }

    function _usesWitness() internal pure override returns (bool) {
        return true;
    }

    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        address buyer,
        uint256 firstChannelAt,
        uint256 epochStart,
        uint256[] calldata others
    ) internal override returns (bool captive, bool fresh) {
        bool operator = sub.operatorMode;
        // Only an operator's list is trusted; anyone else must not pass one.
        if (!operator && others.length != 0) revert NotWitnessOperator();
        CaptiveParams memory p = params;
        uint256 agentId = sub.agentId;
        captive = _provablyCaptive(buyer, agentId, p.minExternalWeightedBps)
            || (operator
                && !_spendsElsewhere(
                    subId,
                    sub.epoch,
                    agentId,
                    buyer,
                    others,
                    p.minOtherGoodSellers,
                    p.minExternalWeightedBps,
                    p.minSecondSellerBps
                ));
        fresh = captive && firstChannelAt != 0 && firstChannelAt + p.freshAgeSeconds >= epochStart;
    }

    function _evaluate(
        CaptiveParams memory p,
        uint256 epoch,
        uint256 agentId,
        uint256 points,
        uint256 shareBps,
        uint256 freshPoints
    ) private view returns (CaptiveRecord memory record) {
        uint256 fresh = freshPoints > points ? points : freshPoints;
        record.captiveHit = true;
        record.captiveShareBps = uint16(shareBps);
        record.freshShareBps = uint16((fresh * BPS) / points);
        record.paramsVersion = paramsVersion;
        record.auditedEpoch = uint64(epoch);
        record.validUntilEpoch = uint64(epoch + p.validityEpochs);
        uint256 earlier = epoch > 0 && p.windowEpochs > 1 ? hitsInWindow(epoch - 1, agentId, p.windowEpochs - 1) : 0;
        if (earlier + 1 < p.requiredWindowCount) return record;
        record.penalized = true;
        record.beforeClaimable = !policy.claimableAt(epoch);
        record.severe = record.freshShareBps >= p.freshEscalateShareBps || isOnProbation(epoch, agentId);
        if (record.severe) {
            record.sellerCapBps = p.severeSellerCapBps;
            record.captiveBuyerCapBps = p.severeCaptiveBuyerCapBps;
        } else {
            record.sellerCapBps = p.moderateSellerCapBps;
            record.captiveBuyerCapBps = p.moderateSellerCapBps;
        }
    }

    function _store(CaptiveRecord memory record, uint256 epoch, uint256 agentId, uint8 probationEpochs)
        private
        returns (bool)
    {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (existing.captiveHit) {
            // A final epoch never moves; otherwise only a stronger record under the same rules replaces.
            if (policy.claimableAt(epoch)) return false;
            if (existing.paramsVersion == record.paramsVersion && _strength(record) <= _strength(existing)) {
                return false;
            }
        }
        _records[epoch][agentId] = record;
        if (!record.penalized) return true;

        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (!latest.penalized || latest.paramsVersion != record.paramsVersion || epoch >= latest.auditedEpoch) {
            _latestPenalty[agentId] = record;
        }
        if (record.severe) _extendProbation(agentId, uint64(epoch + 1), record.validUntilEpoch + probationEpochs);
        policy.markActive(agentId);
        if (record.beforeClaimable) policy.markPenalized(epoch, agentId);
        return true;
    }

    function _strength(CaptiveRecord memory record) private pure returns (uint256) {
        if (record.severe) return 3;
        if (record.penalized) return 2;
        return record.captiveHit ? 1 : 0;
    }

    function _effect(CaptiveRecord memory record) private pure returns (Effect memory) {
        return VerificationEffects.fault(
            record.sellerCapBps, record.captiveBuyerCapBps, uint16(BPS), VerificationEffects.FLAG_NO_STANDING
        );
    }

    function _extendProbation(uint256 agentId, uint64 fromEpoch, uint64 untilEpoch) private {
        Probation storage probation = _probation[agentId];
        uint64 currentFrom = probation.fromEpoch;
        uint64 currentUntil = probation.untilEpoch;
        if (currentUntil == 0 || fromEpoch > currentUntil) {
            probation.fromEpoch = fromEpoch;
            probation.untilEpoch = untilEpoch;
        } else if (untilEpoch < currentFrom) {
            // A backfilled probation that ended before the current one began: never bridge the gap.
            return;
        } else {
            if (fromEpoch < currentFrom) probation.fromEpoch = fromEpoch;
            if (untilEpoch > currentUntil) probation.untilEpoch = untilEpoch;
        }
        emit ProbationSet(agentId, probation.fromEpoch, probation.untilEpoch);
    }

    function _setParams(CaptiveParams memory p) private {
        if (
            p.minOtherGoodSellers == 0 || p.minExternalWeightedBps > BPS || p.minSecondSellerBps > BPS
                || p.minCaptiveShareBps > BPS || p.freshEscalateShareBps > BPS || p.windowEpochs == 0
                || p.windowEpochs > MAX_WINDOW_EPOCHS || p.requiredWindowCount == 0
                || p.requiredWindowCount > p.windowEpochs || p.validityEpochs < 2
                || p.validityEpochs > MAX_VALIDITY_EPOCHS || p.probationEpochs > MAX_VALIDITY_EPOCHS
                || p.moderateSellerCapBps > BPS || p.severeSellerCapBps > BPS
                || p.severeCaptiveBuyerCapBps != p.severeSellerCapBps
        ) revert InvalidValue();
        params = p;
        _bumpParams();
        emit ParamsSet(p, paramsVersion);
    }
}
