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
///         `tier1Hits` -> `tier1CapBps` (`validityEpochs`, 1 subsequent live epoch at default 2),
///         `tier2Hits` -> `tier2CapBps` (`validityEpochs`), and `tier3Hits` -> `tier3CapBps`
///         (`severeValidityEpochs`, 50 subsequent live epochs at default 51). By default: 1 of 4 ->
///         50% cap, 2 of 4 -> 25% cap, and 3 of 4 -> 0% cap. If `tier1Hits > 1`, hits below
///         `tier1Hits` are stored as warnings only. If earlier hits land out of order before `epoch`
///         becomes claimable, anyone may call `reevaluate` to upgrade the stored record.
///
///         Every penalized tier costs good standing for its validity window and cuts the claim of
///         the audited epoch while it is not claimable. Buyers always share the seller's cap
///         (`buyerCapBps == sellerCapBps`). Owner `clearRecord` rebuilds the live penalty cache from
///         any remaining active bans, blocks immediate re-submission under the same `paramsVersion`
///         when pre-finality, and preserves finalized claim cuts while clearing live/standing/window
///         effects. This module earns no auditor credits and has no rewards contract.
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

    /// @dev One slot. The cap is fixed when recorded, so a claim cut never moves afterwards.
    ///      `tier`: 0 = warning only (when `hits < tier1Hits`), 1 = tier 1, 2 = tier 2, 3 = tier 3.
    struct CaptiveRecord {
        bool captiveHit;
        uint8 tier;
        bool beforeClaimable;
        uint16 sellerCapBps;
        uint16 captiveShareBps;
        uint32 paramsVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    CaptiveParams public params;

    mapping(uint256 epoch => mapping(uint256 agentId => CaptiveRecord record)) private _records;
    mapping(uint256 agentId => CaptiveRecord record) private _latestPenalty;
    // Latest paramsVersion under which `agentId` ever stored a penalty; lets clean agents skip the standing loop.
    mapping(uint256 agentId => uint32 version) private _penalizedVersion;
    /// @notice Records cleared after their epoch was final: kept for the claim cut, ignored otherwise.
    mapping(uint256 epoch => mapping(uint256 agentId => bool cleared)) public recordCleared;
    /// @notice `paramsVersion` under which a pre-finality record was cleared; blocks re-submission under that version.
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
    event RecordCleared(uint256 indexed epoch, uint256 indexed agentId, bool historyCleared);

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
                validityEpochs: 2,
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

    /// @notice Emergency removal of a record. Its live effect, standing cost and window hit always
    ///         go (with `_latestPenalty` rebuilt from any remaining active penalties). While `epoch`
    ///         is not claimable, the record itself (and its claim cut) is deleted and re-submission is
    ///         blocked under the current `paramsVersion`; after finality the claim cut stays frozen.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        bool historyCleared = !verificationRegistry.claimableAt(epoch);
        bool hadRecord = _records[epoch][agentId].captiveHit;
        if (historyCleared) {
            delete _records[epoch][agentId];
            if (hadRecord) clearedVersion[epoch][agentId] = paramsVersion;
        } else if (hadRecord) {
            recordCleared[epoch][agentId] = true;
        }
        if (_latestPenalty[agentId].auditedEpoch == epoch) {
            _rebuildLatestPenalty(agentId);
        }
        emit RecordCleared(epoch, agentId, historyCleared);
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

    /// @notice Re-evaluates a confirmed current-parameter captive hit while `epoch` is not claimable,
    ///         so an earlier-epoch hit that landed afterwards can upgrade the stored tier. Anyone may
    ///         call it.
    function reevaluate(uint256 epoch, uint256 agentId) external returns (CaptiveRecord memory record, bool recorded) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (
            !existing.captiveHit || existing.paramsVersion != paramsVersion || recordCleared[epoch][agentId]
                || verificationRegistry.claimableAt(epoch)
        ) return (existing, false);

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
        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (latest.tier == 0 || latest.paramsVersion != paramsVersion || currentEpoch() >= latest.validUntilEpoch) {
            return VerificationEffects.neutral();
        }
        return _effect(latest);
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        CaptiveRecord memory record = _records[epoch][agentId];
        if (record.tier == 0 || !record.beforeClaimable) return VerificationEffects.neutral();
        return _effect(record);
    }

    /// @inheritdoc IVerificationModule
    /// @dev A current-parameter penalty about a prior epoch whose validity covers `epoch`.
    function disqualifiesStandingAt(uint256 agentId, uint256 epoch) external view override returns (bool) {
        if (epoch == 0) return false;
        uint32 version = paramsVersion;
        if (_penalizedVersion[agentId] != version) return false;
        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (
            latest.tier != 0 && latest.paramsVersion == version && latest.auditedEpoch < epoch
                && epoch < latest.validUntilEpoch
        ) return true;
        uint256 validity = params.severeValidityEpochs;
        uint256 first = epoch >= validity ? epoch + 1 - validity : 0;
        for (uint256 e = first; e < epoch; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (
                record.tier != 0 && record.paramsVersion == version && epoch < record.validUntilEpoch
                    && !recordCleared[e][agentId]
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
    ///      epoch points at each strictly-ascending agent in `badAgents` that was NOT an established
    ///      seller at `sub.epoch`, and checks whether the remaining maximum-possible established
    ///      outside points are strictly below `minExternalBps` of `total`.
    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        address buyer,
        uint256 atAgent,
        uint256[] calldata badAgents
    ) internal override returns (bool) {
        uint256 epoch = sub.epoch;
        uint256 total = usageAccounting.buyerEpochUsage(epoch, buyer).points;
        if (total == 0 || atAgent > total) return false;
        uint256 outside = total - atAgent;

        uint256 badOutside;
        uint256 previous;
        uint256 agentId = sub.agentId;
        for (uint256 j; j < badAgents.length; ++j) {
            uint256 other = badAgents[j];
            if (other <= previous || other == agentId) revert OtherAgentsNotAscending();
            previous = other;
            if (_establishedSeller(subId, epoch, other)) continue;
            badOutside += usageAccounting.buyerAgentEpochUsage(epoch, buyer, other).points;
        }

        uint256 maxGoodOutside = badOutside >= outside ? 0 : outside - badOutside;
        return Math.mulDiv(maxGoodOutside, BPS, total) < params.minExternalBps;
    }

    function _finalizeAudit(bytes32 subId) private returns (CaptiveRecord memory record, bool recorded) {
        Submission storage sub = _finalize(subId);
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        if (clearedVersion[epoch][agentId] == paramsVersion) revert RecordWasCleared();

        CaptiveParams memory p = params;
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
            return record;
        }
        record.beforeClaimable = !verificationRegistry.claimableAt(epoch);
    }

    function _store(CaptiveRecord memory record, uint256 epoch, uint256 agentId) private returns (bool) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (existing.captiveHit) {
            // A final epoch never moves.
            if (verificationRegistry.claimableAt(epoch)) return false;
            // Under the same rules, only a stronger record replaces.
            if (existing.paramsVersion == record.paramsVersion && _strength(record) <= _strength(existing)) {
                return false;
            }
            // Across a parameter bump, never weaken an existing pre-claimable claim cut.
            if (
                existing.paramsVersion != record.paramsVersion && existing.tier != 0 && existing.beforeClaimable
                    && (record.tier == 0 || record.sellerCapBps > existing.sellerCapBps)
            ) {
                return false;
            }
        }
        _records[epoch][agentId] = record;
        if (record.tier == 0) return true;
        _penalizedVersion[agentId] = record.paramsVersion;
        uint256 nowEp = currentEpoch();
        if (nowEp >= record.validUntilEpoch) return true;

        CaptiveRecord memory latest = _latestPenalty[agentId];
        if (_outranksLive(record, latest, record.paramsVersion, nowEp)) {
            _latestPenalty[agentId] = record;
        }
        verificationRegistry.markActive(agentId);
        return true;
    }

    function _rebuildLatestPenalty(uint256 agentId) private {
        delete _latestPenalty[agentId];
        uint256 nowEp = currentEpoch();
        if (nowEp == 0) return;
        uint32 version = paramsVersion;
        uint256 validity = params.severeValidityEpochs;
        uint256 first = nowEp >= validity ? nowEp + 1 - validity : 0;
        CaptiveRecord memory best;
        for (uint256 e = first; e < nowEp; ++e) {
            CaptiveRecord memory record = _records[e][agentId];
            if (
                record.tier == 0 || record.paramsVersion != version || nowEp >= record.validUntilEpoch
                    || recordCleared[e][agentId]
            ) continue;
            if (_outranksLive(record, best, version, nowEp)) best = record;
        }
        if (best.tier != 0) _latestPenalty[agentId] = best;
    }

    /// @dev Whether active penalty `candidate` outranks `incumbent` at `nowEp`: prefers a strictly
    ///      lower cap (stronger penalty), tie-breaking on the longer validity expiry.
    function _outranksLive(
        CaptiveRecord memory candidate,
        CaptiveRecord memory incumbent,
        uint32 version,
        uint256 nowEp
    ) private pure returns (bool) {
        if (incumbent.tier == 0 || incumbent.paramsVersion != version || nowEp >= incumbent.validUntilEpoch) {
            return true;
        }
        if (candidate.sellerCapBps != incumbent.sellerCapBps) {
            return candidate.sellerCapBps < incumbent.sellerCapBps;
        }
        return candidate.validUntilEpoch >= incumbent.validUntilEpoch;
    }

    function _strength(CaptiveRecord memory record) private pure returns (uint256) {
        return record.captiveHit ? uint256(record.tier) + 1 : 0;
    }

    function _effect(CaptiveRecord memory record) private pure returns (Effect memory) {
        return VerificationEffects.fault(record.sellerCapBps, record.sellerCapBps, VerificationEffects.FLAG_NO_STANDING);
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
