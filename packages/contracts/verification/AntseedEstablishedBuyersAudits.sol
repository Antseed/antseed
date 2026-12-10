// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";
import { AntseedStateAuditBase } from "./AntseedStateAuditBase.sol";

/// @notice Established-buyers audits, a bonus-only verification module: a seller whose epoch points
///         come from long-standing buyers that also spend at other good standing agents earns a bonus.
///
///         A buyer is established when its first channel is at least `minBuyerAgeSeconds` older than
///         the epoch and at least `minOtherGoodSellers` good standing agents hold
///         `minExternalWeightedBps` of its lifetime weighted points (the second alone
///         `minSecondSellerBps`). Anyone may audit: leaving buyers or agents out only lowers the share,
///         and a fuller witness replaces a lower bonus.
///
///         The share is established buyers' points over the larger of the agent's seller points and
///         the witnessed buyers' points, so buyer caps above the seller cap never inflate it. An agent
///         whose claim for the epoch is cut by any module gets no bonus for it, and a zero bonus is
///         never recorded.
///
///         The bonus rises linearly with the established share: `minBonusBps` at `minShareBps`,
///         `maxBonusBps` from `fullShareBps` on. It counts for `validityEpochs` from the audited epoch,
///         never cuts a claim and never costs standing.
contract AntseedEstablishedBuyersAudits is AntseedStateAuditBase, IVerificationModule {
    uint16 public constant MAX_BONUS_BPS = 5_000;

    struct EstablishedParams {
        uint8 minOtherGoodSellers;
        uint16 minExternalWeightedBps;
        uint16 minSecondSellerBps;
        uint16 minShareBps;
        uint16 fullShareBps;
        uint16 minBonusBps;
        uint16 maxBonusBps;
        uint8 validityEpochs;
        uint32 minBuyerAgeSeconds;
        uint128 minEpochPoints;
    }

    struct EstablishedRecord {
        uint16 bonusBps;
        uint16 shareBps;
        uint32 paramsVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    EstablishedParams public params;
    mapping(uint256 epoch => mapping(uint256 agentId => EstablishedRecord record)) private _records;
    mapping(uint256 agentId => EstablishedRecord record) private _latest;

    event ParamsSet(EstablishedParams params, uint32 paramsVersion);
    event EstablishedAuditFinalized(
        bytes32 indexed subId,
        uint256 indexed epoch,
        uint256 indexed agentId,
        EstablishedRecord record,
        uint256 agentEpochPoints,
        uint256 establishedEpochPoints,
        uint256 witnessedEpochPoints,
        bool recorded
    );
    event RecordCleared(uint256 indexed epoch, uint256 indexed agentId);

    error ThresholdNotMet(uint256 shareBps);
    error AgentPenalizedInEpoch();

    constructor(
        address auditorRegistry_,
        address policy_,
        address usageAccounting_,
        address deposits_,
        address initialOwner
    ) AntseedStateAuditBase(auditorRegistry_, policy_, usageAccounting_, deposits_, initialOwner) {
        _setParams(
            EstablishedParams({
                minOtherGoodSellers: 2,
                minExternalWeightedBps: 3_000,
                minSecondSellerBps: 500,
                minShareBps: 4_000,
                fullShareBps: 8_000,
                minBonusBps: 200,
                maxBonusBps: 600,
                validityEpochs: 2,
                minBuyerAgeSeconds: 28 days,
                minEpochPoints: 1_000e6
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setParams(EstablishedParams calldata params_) external onlyOwner {
        _setParams(params_);
    }

    /// @notice Emergency removal of a wrong record and, when it is the agent's latest, its bonus.
    function clearRecord(uint256 epoch, uint256 agentId) external onlyOwner {
        delete _records[epoch][agentId];
        if (_latest[agentId].auditedEpoch == epoch) delete _latest[agentId];
        emit RecordCleared(epoch, agentId);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Turns the witness into a bonus. Reverts below `minShareBps`; stores the record when it
    ///         beats the epoch's earlier one.
    function finalizeAudit(bytes32 subId) external returns (EstablishedRecord memory record, bool recorded) {
        (Submission storage sub, uint256 matched,) = _finalize(subId);
        EstablishedParams memory p = params;
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 points = sub.agentEpochPoints;
        uint256 witnessed = sub.witnessedEpochPoints;
        uint256 shareBps = (matched * BPS) / (witnessed > points ? witnessed : points);
        uint16 bonus = bonusFor(shareBps);
        if (shareBps < p.minShareBps || bonus == 0) revert ThresholdNotMet(shareBps);
        if (policy.agentClaimBps(agentId, epoch) < BPS) revert AgentPenalizedInEpoch();
        record = EstablishedRecord({
            bonusBps: bonus,
            shareBps: uint16(shareBps),
            paramsVersion: paramsVersion,
            auditedEpoch: uint64(epoch),
            validUntilEpoch: uint64(epoch + p.validityEpochs)
        });
        recorded = _store(record, epoch, agentId);
        emit EstablishedAuditFinalized(
            subId, epoch, agentId, record, points, matched, witnessed, recorded
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        EstablishedRecord memory latest = _latest[agentId];
        if (
            latest.bonusBps == 0 || latest.paramsVersion != paramsVersion
                || currentEpoch() >= latest.validUntilEpoch
        ) return VerificationEffects.neutral();
        return VerificationEffects.bonus(latest.bonusBps);
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256, uint256) external pure override returns (Effect memory) {
        return VerificationEffects.neutral();
    }

    /// @inheritdoc IVerificationModule
    function disqualifiesStandingAt(uint256, uint256) external pure override returns (bool) {
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The bonus for an established share of `shareBps` under the current parameters.
    function bonusFor(uint256 shareBps) public view returns (uint16) {
        EstablishedParams memory p = params;
        if (shareBps < p.minShareBps) return 0;
        if (shareBps >= p.fullShareBps || p.fullShareBps == p.minShareBps) return p.maxBonusBps;
        return uint16(
            p.minBonusBps
                + ((shareBps - p.minShareBps) * (p.maxBonusBps - p.minBonusBps)) / (p.fullShareBps - p.minShareBps)
        );
    }

    function recordAt(uint256 epoch, uint256 agentId) external view returns (EstablishedRecord memory) {
        return _records[epoch][agentId];
    }

    function latestRecord(uint256 agentId) external view returns (EstablishedRecord memory) {
        return _latest[agentId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _minEpochPoints() internal view override returns (uint256) {
        return params.minEpochPoints;
    }

    function _usesWitness() internal pure override returns (bool) {
        return false;
    }

    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        address buyer,
        uint256 firstChannelAt,
        uint256 epochStart,
        uint256[] calldata others
    ) internal override returns (bool established, bool) {
        EstablishedParams memory p = params;
        established = firstChannelAt != 0 && firstChannelAt + p.minBuyerAgeSeconds <= epochStart
            && _spendsElsewhere(
                subId,
                sub.epoch,
                sub.agentId,
                buyer,
                others,
                p.minOtherGoodSellers,
                p.minExternalWeightedBps,
                p.minSecondSellerBps
            );
        return (established, false);
    }

    function _store(EstablishedRecord memory record, uint256 epoch, uint256 agentId) private returns (bool) {
        EstablishedRecord memory existing = _records[epoch][agentId];
        if (existing.paramsVersion == record.paramsVersion && existing.bonusBps >= record.bonusBps) return false;
        _records[epoch][agentId] = record;
        EstablishedRecord memory latest = _latest[agentId];
        if (
            latest.paramsVersion != record.paramsVersion || epoch > latest.auditedEpoch
                || (epoch == latest.auditedEpoch && record.bonusBps > latest.bonusBps)
        ) {
            _latest[agentId] = record;
        }
        policy.markActive(agentId);
        return true;
    }

    function _setParams(EstablishedParams memory p) private {
        if (
            p.minOtherGoodSellers == 0 || p.minExternalWeightedBps > BPS || p.minSecondSellerBps > BPS
                || p.minShareBps == 0 || p.fullShareBps < p.minShareBps || p.fullShareBps > BPS
                || p.maxBonusBps < p.minBonusBps || p.maxBonusBps > MAX_BONUS_BPS || p.validityEpochs < 2
                || p.validityEpochs > MAX_VALIDITY_EPOCHS
        ) revert InvalidValue();
        params = p;
        _bumpParams();
        emit ParamsSet(p, paramsVersion);
    }
}
