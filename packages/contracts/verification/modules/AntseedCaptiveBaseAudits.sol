// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Captive-base audits, a penalty-only, auditor-quorum verification module: independent
///         auditors evaluate captive buyer activity off chain from public on-chain usage, stake and
///         standing data, and submit captive-hit reports for finished epochs.
///
///         Any auditor holding `ROLE_STATE_WITNESS` in `auditorRegistry` for `epoch` may submit a
///         batch of captive-hit reports with an evidence hash and URI. Each auditor votes at most
///         once per `(epoch, agentId)` in a round; once `requiredReports` distinct auditors submit
///         the exact same `(epoch, agentId, captiveShareBps)` in the current round, a captive hit is
///         confirmed. Any auditor role revocation (`revocationNonceAt`), parameter change
///         (`paramsVersion`), or owner clear (`clearRound`) starts a new round so pending reports
///         from an invalidated round cannot complete a quorum.
///
///         Hits alone change nothing. With `requiredWindowCount` hits in the last `windowEpochs`
///         epochs (this one included) the epoch is penalized: moderate (`moderateSellerCapBps`), or
///         severe (`severeSellerCapBps`) when any module disqualified the agent's standing in one of
///         the last `probationLookbackEpochs` epochs up to the audited one, read live from the
///         verification registry, so a cleared verdict stops escalating at once. If hits or
///         disqualifications land out of order before `epoch` becomes claimable, anyone may call
///         `reevaluate` to upgrade the stored record.
///
///         A penalty counts for `validityEpochs` from the audited epoch, costs good standing, and cuts
///         the claim of the audited epoch while it is not claimable. Buyers always share the seller's
///         cap (`buyerCapBps == sellerCapBps`). A record the owner clears after its epoch is final
///         keeps its claim cut but no longer counts as a hit or costs standing. This module earns no
///         auditor credits and has no rewards contract.
contract AntseedCaptiveBaseAudits is AntseedVerificationModuleBase {
    uint256 public constant MAX_BATCH_AGENTS = 64;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint8 public constant MAX_REQUIRED_REPORTS = 5;
    uint8 public constant MAX_WINDOW_EPOCHS = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;

    struct CaptiveParams {
        uint8 requiredReports;
        uint8 windowEpochs;
        uint8 requiredWindowCount;
        uint8 validityEpochs;
        uint8 probationLookbackEpochs;
        uint16 moderateSellerCapBps;
        uint16 severeSellerCapBps;
    }

    struct CaptiveReport {
        uint256 agentId;
        uint16 captiveShareBps;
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

    uint32 private immutable _roleWitness;

    CaptiveParams public params;
    uint32 public paramsVersion;

    /// @notice Bumped by every owner `clearRecord`; pending reports of older rounds stop counting.
    mapping(uint256 epoch => mapping(uint256 agentId => uint256 round)) public clearRound;
    /// @notice Distinct reporters per report key; see `reportKey`.
    mapping(bytes32 key => uint256 reports) public reportCount;
    mapping(bytes32 key => bool isConfirmed) public confirmed;
    // Per position key (epoch, agent, paramsVersion, clearRound, revNonce): one vote per auditor.
    mapping(bytes32 positionKey => mapping(address auditor => bool reported)) private _reportedBy;

    mapping(uint256 epoch => mapping(uint256 agentId => CaptiveRecord record)) private _records;
    mapping(uint256 agentId => CaptiveRecord record) private _latestPenalty;
    /// @notice Records cleared after their epoch was final: kept for the claim cut, ignored otherwise.
    mapping(uint256 epoch => mapping(uint256 agentId => bool cleared)) public recordCleared;

    event ParamsSet(CaptiveParams params, uint32 paramsVersion);
    event CaptiveReportSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        uint16 captiveShareBps,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 reports
    );
    event CaptiveAuditRecorded(
        uint256 indexed epoch, uint256 indexed agentId, CaptiveRecord record, bytes32 evidenceHash, bool recorded
    );
    event RecordCleared(uint256 indexed epoch, uint256 indexed agentId, bool historyCleared, uint256 round);

    error EpochNotFinished();
    error NotAuditor();
    error AlreadyReported();

    constructor(address auditorRegistry_, address verificationRegistry_, address initialOwner)
        AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner)
    {
        _roleWitness = IAntseedAuditorRegistry(auditorRegistry_).ROLE_STATE_WITNESS();
        _setParams(
            CaptiveParams({
                requiredReports: 2,
                windowEpochs: 4,
                requiredWindowCount: 2,
                validityEpochs: 2,
                probationLookbackEpochs: 4,
                moderateSellerCapBps: 6_400,
                severeSellerCapBps: 0
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setParams(CaptiveParams calldata params_) external onlyOwner {
        _setParams(params_);
    }

    /// @notice Emergency removal of a wrong record (and reset of any pending reports for it). Its live
    ///         effect, standing cost and window hit always go; the record itself (and its claim cut)
    ///         only while `epoch` is not claimable, so a final epoch's claim never moves.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        if (_latestPenalty[agentId].auditedEpoch == epoch) delete _latestPenalty[agentId];
        bool historyCleared = !verificationRegistry.claimableAt(epoch);
        if (historyCleared) delete _records[epoch][agentId];
        else if (_records[epoch][agentId].captiveHit) recordCleared[epoch][agentId] = true;
        uint256 round = ++clearRound[epoch][agentId];
        emit RecordCleared(epoch, agentId, historyCleared, round);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REPORTS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Submits off-chain captive-hit reports for one finished `epoch`. Each auditor votes at
    ///         most once per `(epoch, agentId)` in the current round; once `requiredReports` distinct
    ///         approved auditors agree on `(epoch, agentId, captiveShareBps)`, the captive hit is
    ///         evaluated and stored.
    function submitCaptiveAudit(
        uint256 epoch,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        CaptiveReport[] calldata reports
    ) external {
        if (epoch >= currentEpoch()) revert EpochNotFinished();
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleWitness)) revert NotAuditor();
        if (evidenceHash == bytes32(0)) revert InvalidValue();
        VerificationLib.validateUri(evidenceUri, MAX_EVIDENCE_URI_BYTES);

        uint256 count = reports.length;
        if (count == 0 || count > MAX_BATCH_AGENTS) revert InvalidValue();

        CaptiveParams memory p = params;
        uint32 version = paramsVersion;
        uint256 revNonce = auditorRegistry.revocationNonceAt(epoch);

        for (uint256 i; i < count; ++i) {
            uint256 agentId = reports[i].agentId;
            uint16 shareBps = reports[i].captiveShareBps;
            if (agentId == 0) revert VerificationLib.UnknownAgent();
            if (shareBps == 0 || shareBps > BPS) revert InvalidValue();

            uint256 round = clearRound[epoch][agentId];
            bytes32 position = _positionKey(epoch, agentId, version, round, revNonce);
            if (_reportedBy[position][msg.sender]) revert AlreadyReported();
            _reportedBy[position][msg.sender] = true;

            bytes32 key = _reportKey(position, shareBps);
            uint256 tally = ++reportCount[key];
            emit CaptiveReportSubmitted(epoch, agentId, msg.sender, shareBps, evidenceHash, evidenceUri, tally);
            if (tally < p.requiredReports || confirmed[key]) continue;

            confirmed[key] = true;
            CaptiveRecord memory record = _evaluate(p, epoch, agentId, shareBps);
            bool recorded = _store(record, epoch, agentId);
            emit CaptiveAuditRecorded(epoch, agentId, record, evidenceHash, recorded);
        }
    }

    /// @notice Re-evaluates a confirmed current-parameter captive hit while `epoch` is not claimable,
    ///         so an earlier-epoch hit or disqualification that landed afterwards can upgrade the
    ///         stored record (hit -> moderate -> severe). Anyone may call it.
    function reevaluate(uint256 epoch, uint256 agentId) external returns (CaptiveRecord memory record, bool recorded) {
        CaptiveRecord memory existing = _records[epoch][agentId];
        if (
            !existing.captiveHit || existing.paramsVersion != paramsVersion || recordCleared[epoch][agentId]
                || verificationRegistry.claimableAt(epoch)
        ) return (existing, false);

        record = _evaluate(params, epoch, agentId, existing.captiveShareBps);
        recorded = _store(record, epoch, agentId);
        if (recorded) emit CaptiveAuditRecorded(epoch, agentId, record, bytes32(0), true);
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

    /// @notice The current-round quorum key for `(epoch, agentId, captiveShareBps)`.
    function reportKey(uint256 epoch, uint256 agentId, uint16 captiveShareBps) public view returns (bytes32) {
        bytes32 position = _positionKey(
            epoch, agentId, paramsVersion, clearRound[epoch][agentId], auditorRegistry.revocationNonceAt(epoch)
        );
        return _reportKey(position, captiveShareBps);
    }

    /// @notice Whether `auditor` already reported `(epoch, agentId)` in the current round.
    function hasReported(uint256 epoch, uint256 agentId, address auditor) external view returns (bool) {
        bytes32 position = _positionKey(
            epoch, agentId, paramsVersion, clearRound[epoch][agentId], auditorRegistry.revocationNonceAt(epoch)
        );
        return _reportedBy[position][auditor];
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

    function _positionKey(uint256 epoch, uint256 agentId, uint32 version, uint256 round, uint256 revNonce)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, version, round, revNonce));
    }

    function _reportKey(bytes32 position, uint16 captiveShareBps) private pure returns (bytes32) {
        return keccak256(abi.encode(position, captiveShareBps));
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
            p.requiredReports == 0 || p.requiredReports > MAX_REQUIRED_REPORTS || p.windowEpochs == 0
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
