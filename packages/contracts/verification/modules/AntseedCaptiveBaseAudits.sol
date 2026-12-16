// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedStateAuditBase } from "../base/AntseedStateAuditBase.sol";

/// @notice Captive-base audits, a penalty-only, permissionless on-chain state-audit module: anyone
///         can prove from frozen per-epoch on-chain usage and stake data that a seller's epoch
///         points came overwhelmingly from captive buyers.
///
///         A buyer is treated as diversified (not captive) by default: the contract assumes all of
///         its points in `epoch` outside the audited agent went to established sellers (meeting the
///         frozen stake and activity floors at `epoch`) unless the caller proves otherwise by listing
///         the non-established other agents the buyer used in `epoch` (`badAgents`). Any established
///         seller at `epoch` is skipped, so omitting buyers or agents can only lower the proven
///         captive share and never inflate it. Because both per-epoch buyer points and epoch stake /
///         activity are immutable once `epoch` ends, multi-chunk submissions evaluate one consistent
///         snapshot and cannot be front-run by post-epoch spend or self-cascade across sellers.
///
///         A buyer is proven captive for `epoch` when its remaining (at-most-established) outside
///         points in `epoch` are strictly below `minExternalBps` of its epoch total. The epoch
///         triggers a captive hit when the agent's epoch points meet `minEpochPoints`, the proven
///         captive share meets `minCaptiveShareBps`, and the remaining non-captive points stay
///         strictly below `maxNonCaptivePoints` (when non-zero; 0 by default). Because
///         `AntseedVerificationRegistry` enforces `buyerBps <= sellerBps` on every settlement,
///         witnessed buyer points never exceed seller points and omitting buyers is always
///         conservative.
///
///         Audits are accepted for finished epochs within the last `windowEpochs` epochs. Each
///         confirmed hit is scored by how many hits the agent has in the rolling `windowEpochs`
///         window (this epoch included), across three owner-tunable tiers:
///         `tier1Hits` -> `tier1CapBps` (`validityEpochs`, 7 subsequent live epochs at default 8),
///         `tier2Hits` -> `tier2CapBps` (`validityEpochs`), and `tier3Hits` -> `tier3CapBps`
///         (`severeValidityEpochs`, 50 subsequent live epochs at default 51). By default: 1 of 4 ->
///         50% cap, 2 of 4 -> 25% cap, and 3 of 4 -> 0% cap. If `tier1Hits > 1`, hits below
///         `tier1Hits` are stored as warnings only. If earlier hits land out of order while `epoch`
///         remains within `windowEpochs`, anyone may call `reevaluate` (while `paramsVersion`
///         matches) to upgrade the stored tier; confirmed records and strike history survive
///         parameter updates until expiry, with live caps read from current tier params.
///
///         Buyers always share the seller's cap (`buyerCapBps == sellerCapBps`). Owner `clearRecord`
///         deletes a record, rebuilds the live penalty cache from any remaining active bans and
///         blocks re-submission under the same `paramsVersion` when clearing a current-version hit.
///         This module earns no auditor credits and has no rewards contract.
contract AntseedCaptiveBaseAudits is AntseedStateAuditBase {
    uint8 public constant MAX_WINDOW_EPOCHS = 16;
    uint256 public constant MAX_BAD_AGENTS = 32;

    struct CaptiveParams {
        uint8 windowEpochs;
        uint8 validityEpochs;
        uint8 severeValidityEpochs;
        uint8 tier1Hits;
        uint8 tier2Hits;
        uint8 tier3Hits;
        uint16 minExternalBps;
        uint16 minCaptiveShareBps;
        uint16 tier1CapBps;
        uint16 tier2CapBps;
        uint16 tier3CapBps;
        uint128 minEpochPoints;
        uint128 maxNonCaptivePoints;
    }

    /// @dev One slot. `sellerCapBps` records the tier cap when evaluated; `liveEffect` applies the
    ///      current tier cap from `params`.
    ///      `tier`: 0 = warning only (when `hits < tier1Hits`), 1 = tier 1, 2 = tier 2, 3 = tier 3.
    struct CaptiveRecord {
        bool captiveHit;
        uint8 tier;
        uint16 sellerCapBps;
        uint16 captiveShareBps;
        uint32 paramsVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    /// @dev One storage slot (192 bits): per-tier latest expiry so a shorter higher-tier penalty
    ///      never drops a longer-lived lower-tier penalty on expiry, and `liveEffect` stays O(1)
    ///      without merging incompatible caps across `setParams` updates.
    struct PenaltyExpiry {
        uint64 tier1Until;
        uint64 tier2Until;
        uint64 tier3Until;
    }

    /// @dev One storage slot (192 bits): audited epoch backing each tier slot for `latestPenalty`.
    struct PenaltyEpochs {
        uint64 tier1Epoch;
        uint64 tier2Epoch;
        uint64 tier3Epoch;
    }

    CaptiveParams public params;

    mapping(uint256 epoch => mapping(uint256 agentId => CaptiveRecord record)) private _records;
    mapping(uint256 agentId => PenaltyExpiry expiry) private _penaltyExpiry;
    mapping(uint256 agentId => PenaltyEpochs epochs) private _penaltyEpochs;
    /// @notice `paramsVersion` under which a record was cleared; blocks re-submission under that version.
    mapping(uint256 epoch => mapping(uint256 agentId => uint32 version)) public clearedVersion;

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
    event RecordCleared(uint256 indexed epoch, uint256 indexed agentId);

    error BelowMinCaptiveShare();
    error AboveMaxNonCaptivePoints();
    error EpochTooOld();
    error RecordWasCleared();

    constructor(
        address auditorRegistry_,
        address verificationRegistry_,
        address usageAccounting_,
        address sellerPools_,
        address initialOwner
    ) AntseedStateAuditBase(auditorRegistry_, verificationRegistry_, usageAccounting_, sellerPools_, initialOwner) {
        _setParams(
            CaptiveParams({
                windowEpochs: 4,
                validityEpochs: 8,
                severeValidityEpochs: 51,
                tier1Hits: 1,
                tier2Hits: 2,
                tier3Hits: 3,
                minExternalBps: 1_000,
                minCaptiveShareBps: 9_000,
                tier1CapBps: 5_000,
                tier2CapBps: 2_500,
                tier3CapBps: 0,
                minEpochPoints: 5_000e6,
                maxNonCaptivePoints: 0
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setParams(CaptiveParams calldata params_) external onlyOwner {
        _setParams(params_);
    }

    /// @notice Emergency removal of a record: the record, its live effect and window hit go (with
    ///         the live penalty cache rebuilt from any remaining active penalties), and
    ///         re-submission is blocked under the current `paramsVersion` when clearing a
    ///         current-version record.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        CaptiveRecord memory old = _records[epoch][agentId];
        delete _records[epoch][agentId];
        if (old.captiveHit && old.paramsVersion == paramsVersion) {
            clearedVersion[epoch][agentId] = paramsVersion;
        }
        if (old.tier != 0) {
            _rebuildPenaltyCache(agentId);
        }
        emit RecordCleared(epoch, agentId);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice One-transaction captive-base audit for agents with at most `MAX_CHUNK_BUYERS`
    ///         witnessed captive buyers. Stages, verifies the witness chunk and finalizes atomically.
    ///         For larger buyer sets, call `stageAudit`, one or more `addWitnessChunk`, then
    ///         `finalizeAudit`.
    function audit(uint256 epoch, uint256 agentId, address[] calldata buyers, uint256[][] calldata badAgents)
        external
        returns (CaptiveRecord memory record, bool recorded)
    {
        bytes32 subId = _stageAudit(epoch, agentId);
        _addWitnessChunk(subId, buyers, badAgents);
        return _finalizeAudit(subId);
    }

    /// @notice Finalizes a staged captive-base audit once enough captive buyers have been witnessed.
    function finalizeAudit(bytes32 subId) external returns (CaptiveRecord memory record, bool recorded) {
        return _finalizeAudit(subId);
    }

    /// @notice Re-evaluates a confirmed captive hit from the current `paramsVersion` while `epoch`
    ///         remains within `windowEpochs`, so an earlier-epoch hit that landed afterwards can
    ///         upgrade the stored tier without re-verifying witness chunks. Anyone may call it.
    function reevaluate(uint256 epoch, uint256 agentId) external returns (CaptiveRecord memory record, bool recorded) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        uint256 nowEp = currentEpoch();
        if (
            !existing.captiveHit || existing.paramsVersion != paramsVersion || nowEp <= epoch
                || nowEp - epoch > params.windowEpochs
        ) {
            return (existing, false);
        }

        record = _evaluate(params, epoch, agentId, existing.captiveShareBps);
        recorded = _store(record, epoch, agentId);
        if (recorded) {
            emit CaptiveAuditFinalized(
                bytes32(0), epoch, agentId, record, usageAccounting.agentEpochUsage(epoch, agentId).points, 0, 0, true
            );
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        PenaltyExpiry memory p = _penaltyExpiry[agentId];
        uint256 nowEp = currentEpoch();
        // `_setParams` enforces `tier3CapBps <= tier2CapBps <= tier1CapBps < BPS`, so the highest
        // live tier always carries the strictest cap.
        if (nowEp < p.tier3Until) {
            uint16 cap = params.tier3CapBps;
            return VerificationEffects.fault(cap, cap, 0);
        }
        if (nowEp < p.tier2Until) {
            uint16 cap = params.tier2CapBps;
            return VerificationEffects.fault(cap, cap, 0);
        }
        if (nowEp < p.tier1Until) {
            uint16 cap = params.tier1CapBps;
            return VerificationEffects.fault(cap, cap, 0);
        }
        return VerificationEffects.neutral();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function recordAt(uint256 epoch, uint256 agentId) external view returns (CaptiveRecord memory) {
        return _records[epoch][agentId];
    }

    function latestPenalty(uint256 agentId) external view returns (CaptiveRecord memory) {
        CaptiveRecord memory best;
        PenaltyExpiry memory p = _penaltyExpiry[agentId];
        PenaltyEpochs memory ep = _penaltyEpochs[agentId];
        uint256 nowEp = currentEpoch();
        uint16[3] memory caps = [params.tier3CapBps, params.tier2CapBps, params.tier1CapBps];
        uint64[3] memory untils = [p.tier3Until, p.tier2Until, p.tier1Until];
        uint64[3] memory epochs = [ep.tier3Epoch, ep.tier2Epoch, ep.tier1Epoch];
        bool foundLive;
        for (uint256 i; i < 3; ++i) {
            if (untils[i] == 0) continue;
            CaptiveRecord memory c = _records[epochs[i]][agentId];
            if (c.tier == 0) continue;
            bool live = nowEp < c.validUntilEpoch;
            if (live) {
                c.sellerCapBps = caps[i];
                if (!foundLive || _outranks(c, best)) {
                    best = c;
                    foundLive = true;
                }
            } else if (!foundLive && (best.tier == 0 || c.validUntilEpoch > best.validUntilEpoch)) {
                best = c;
            }
        }
        return best;
    }

    /// @notice Confirmed captive hits of `agentId` in the `window` epochs ending at `endEpoch`.
    function hitsInWindow(uint256 endEpoch, uint256 agentId, uint256 window) public view returns (uint256 hits) {
        if (window == 0) return 0;
        uint256 first = endEpoch + 1 >= window ? endEpoch + 1 - window : 0;
        for (uint256 e = first; e <= endEpoch; ++e) {
            if (_records[e][agentId].captiveHit) ++hits;
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        HOOKS & INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _minEpochPoints() internal view override returns (uint256) {
        return params.minEpochPoints;
    }

    function _maxOtherAgents() internal pure override returns (uint256) {
        return MAX_BAD_AGENTS;
    }

    function _beforeStageAudit(uint256 epoch, uint256 agentId) internal view override {
        if (currentEpoch() - epoch > params.windowEpochs) revert EpochTooOld();
        if (clearedVersion[epoch][agentId] == paramsVersion) revert RecordWasCleared();
    }

    /// @dev Proves `buyer` is captive in `sub.epoch`: starts from `outside = total - atAgent`
    ///      (using frozen per-epoch buyer points, all assumed at established sellers), subtracts
    ///      epoch points at each strictly-ascending agent in `badAgents` (across one or more
    ///      continuation entries for the same buyer) that was NOT an established seller at
    ///      `sub.epoch`, and checks whether the remaining maximum-possible established outside
    ///      points are strictly below `minExternalBps` of `total`.
    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        BuyerCursor memory cursor,
        address buyer,
        uint256[] calldata badAgents,
        bool isNew
    ) internal override {
        uint256 epoch = sub.epoch;
        uint256 total = isNew ? usageAccounting.buyerEpochUsage(epoch, buyer).points : cursor.totalPoints;
        if (isNew) cursor.totalPoints = total;
        uint256 atAgent = cursor.buyerPoints;

        uint256 badOutside = cursor.accumulated;
        uint256 previous = cursor.lastOther;
        uint256 agentId = sub.agentId;
        for (uint256 j; j < badAgents.length; ++j) {
            uint256 other = badAgents[j];
            if (other <= previous || other == agentId) revert OtherAgentsNotAscending();
            previous = other;
            if (_establishedSeller(subId, epoch, other)) continue;
            badOutside += usageAccounting.buyerAgentEpochUsage(epoch, buyer, other).points;
        }
        cursor.accumulated = badOutside;
        cursor.lastOther = previous;

        if (cursor.matched || total == 0 || atAgent > total) return;
        uint256 outside = total - atAgent;
        uint256 maxGoodOutside = badOutside >= outside ? 0 : outside - badOutside;
        if (Math.mulDiv(maxGoodOutside, BPS, total) < params.minExternalBps) {
            cursor.matched = true;
        }
    }

    function _finalizeAudit(bytes32 subId) private returns (CaptiveRecord memory record, bool recorded) {
        Submission storage sub = _finalize(subId);
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        CaptiveParams memory p = params;
        if (currentEpoch() - epoch > p.windowEpochs) revert EpochTooOld();
        if (clearedVersion[epoch][agentId] == paramsVersion) revert RecordWasCleared();

        uint256 denom =
            sub.witnessedEpochPoints > sub.agentEpochPoints ? sub.witnessedEpochPoints : sub.agentEpochPoints;
        uint256 captive = sub.matchedEpochPoints > denom ? denom : sub.matchedEpochPoints;
        uint256 shareBps = Math.mulDiv(captive, BPS, denom);
        if (shareBps < p.minCaptiveShareBps) revert BelowMinCaptiveShare();
        if (p.maxNonCaptivePoints > 0 && denom - captive >= p.maxNonCaptivePoints) revert AboveMaxNonCaptivePoints();

        record = _evaluate(p, epoch, agentId, uint16(shareBps));
        recorded = _store(record, epoch, agentId);
        emit CaptiveAuditFinalized(
            subId, epoch, agentId, record, sub.agentEpochPoints, captive, sub.witnessedEpochPoints, recorded
        );
    }

    function _evaluate(CaptiveParams memory p, uint256 epoch, uint256 agentId, uint16 shareBps)
        private
        view
        returns (CaptiveRecord memory record)
    {
        record.captiveHit = true;
        record.captiveShareBps = shareBps;
        record.paramsVersion = paramsVersion;
        record.auditedEpoch = uint64(epoch);
        uint256 earlier = epoch > 0 && p.windowEpochs > 1 ? hitsInWindow(epoch - 1, agentId, p.windowEpochs - 1) : 0;
        uint256 hits = earlier + 1;
        if (hits >= p.tier3Hits) {
            record.tier = 3;
            record.sellerCapBps = p.tier3CapBps;
            record.validUntilEpoch = uint64(epoch + p.severeValidityEpochs);
        } else if (hits >= p.tier2Hits) {
            record.tier = 2;
            record.sellerCapBps = p.tier2CapBps;
            record.validUntilEpoch = uint64(epoch + p.validityEpochs);
        } else if (hits >= p.tier1Hits) {
            record.tier = 1;
            record.sellerCapBps = p.tier1CapBps;
            record.validUntilEpoch = uint64(epoch + p.validityEpochs);
        } else {
            record.validUntilEpoch = uint64(epoch + p.validityEpochs);
        }
    }

    function _store(CaptiveRecord memory record, uint256 epoch, uint256 agentId) private returns (bool) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (
            existing.captiveHit
                && (_strength(record) <= _strength(existing) || record.validUntilEpoch < existing.validUntilEpoch)
        ) {
            return false;
        }
        _records[epoch][agentId] = record;
        if (record.tier == 0) return true;
        uint256 nowEp = currentEpoch();
        if (existing.tier != 0 && existing.tier != record.tier) {
            _rebuildPenaltyCache(agentId);
            if (nowEp < record.validUntilEpoch) verificationRegistry.markActive(agentId);
            return true;
        }
        if (nowEp >= record.validUntilEpoch) return true;

        _recordPenalty(agentId, record);
        verificationRegistry.markActive(agentId);
        return true;
    }

    function _recordPenalty(uint256 agentId, CaptiveRecord memory record) private {
        PenaltyExpiry storage p = _penaltyExpiry[agentId];
        PenaltyEpochs storage ep = _penaltyEpochs[agentId];
        if (record.tier == 1) {
            (p.tier1Until, ep.tier1Epoch) = _mergeTierExpiry(p.tier1Until, ep.tier1Epoch, record);
        } else if (record.tier == 2) {
            (p.tier2Until, ep.tier2Epoch) = _mergeTierExpiry(p.tier2Until, ep.tier2Epoch, record);
        } else if (record.tier == 3) {
            (p.tier3Until, ep.tier3Epoch) = _mergeTierExpiry(p.tier3Until, ep.tier3Epoch, record);
        }
    }

    function _mergeTierExpiry(uint64 curUntil, uint64 curEpoch, CaptiveRecord memory record)
        private
        pure
        returns (uint64 until, uint64 auditedEpoch)
    {
        if (
            record.validUntilEpoch > curUntil
                || (record.validUntilEpoch == curUntil && record.auditedEpoch >= curEpoch)
        ) {
            return (record.validUntilEpoch, record.auditedEpoch);
        }
        return (curUntil, curEpoch);
    }

    function _rebuildPenaltyCache(uint256 agentId) private {
        delete _penaltyExpiry[agentId];
        delete _penaltyEpochs[agentId];
        uint256 nowEp = currentEpoch();
        if (nowEp == 0) return;
        uint256 first = nowEp >= MAX_VALIDITY_EPOCHS ? nowEp + 1 - MAX_VALIDITY_EPOCHS : 0;
        for (uint256 e = first; e < nowEp; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (record.tier == 0 || nowEp >= record.validUntilEpoch) continue;
            _recordPenalty(agentId, record);
        }
    }

    /// @dev Whether live penalty `candidate` outranks live penalty `incumbent`: prefers a strictly
    ///      lower cap (stronger penalty), tie-breaking on the longer validity expiry.
    function _outranks(CaptiveRecord memory candidate, CaptiveRecord memory incumbent) private pure returns (bool) {
        if (candidate.sellerCapBps != incumbent.sellerCapBps) {
            return candidate.sellerCapBps < incumbent.sellerCapBps;
        }
        return candidate.validUntilEpoch >= incumbent.validUntilEpoch;
    }

    function _strength(CaptiveRecord memory record) private pure returns (uint256) {
        return record.captiveHit ? uint256(record.tier) + 1 : 0;
    }

    function _setParams(CaptiveParams memory p) private {
        if (
            p.windowEpochs == 0 || p.windowEpochs > MAX_WINDOW_EPOCHS || p.validityEpochs < 2
                || p.validityEpochs > MAX_VALIDITY_EPOCHS || p.severeValidityEpochs < p.validityEpochs
                || p.severeValidityEpochs > MAX_VALIDITY_EPOCHS || p.tier1Hits == 0 || p.tier2Hits < p.tier1Hits
                || p.tier3Hits < p.tier2Hits || p.tier3Hits > p.windowEpochs || p.minExternalBps == 0
                || p.minExternalBps > BPS || p.minCaptiveShareBps == 0 || p.minCaptiveShareBps > BPS
                || p.tier1CapBps >= BPS || p.tier2CapBps > p.tier1CapBps || p.tier3CapBps > p.tier2CapBps
        ) revert InvalidValue();
        params = p;
        _bumpParams();
        emit ParamsSet(p, paramsVersion);
    }
}
