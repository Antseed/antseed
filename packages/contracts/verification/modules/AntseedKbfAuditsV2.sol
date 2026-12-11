// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedModelAuditBase } from "../base/AntseedModelAuditBase.sol";

/// @notice KBF (Knowledge Boundary Fingerprinting) model audits, as a verification module that
///         owns its model verdicts. Admission, reporters and credits: `AntseedModelAuditBase`.
///
///         Verdicts (as `AntseedKbfAudits`): a verdict is recorded once `requiredReports[verdict]`
///         distinct auditors report it for the same (agent, service, model) in the same epoch and
///         report round (defaults: SAME 1, DIFF 2, UNDETERMINED 1); a DIFF counts only auditors that
///         can still act for the epoch. Replacing a live DIFF needs `diffReplacementReports`
///         (default 2, as many as confirming one).
///         An auditor repeating its report confirms a verdict that already has enough reports (after
///         `requiredReports` was lowered) once per round. A round moves on whenever the service's DIFF
///         state moves, the owner clears it, or any auditor loses a role (`revocationNonce`). Each
///         (agent, service) keeps its latest verdict and the epoch it stops counting in; a report about
///         the grace epoch never replaces a newer one. SAME and DIFF are counted per expiry epoch, so
///         an agent's status sums only live verdicts.
///
///         Effects: live DIFFs cut the seller by `min(10,000, diff^2 * penaltyBpsPerDiffSq)` and
///         buyers by `buyerPenaltyShareBps` of that (all of it by default), and flag a fault;
///         otherwise live SAMEs give the seller and buyers `min(same * bonusBpsPerSame, maxBonusBps)`.
///         The first DIFF recorded for a service in an epoch also cuts the claim for that epoch of an
///         agent with pool power; the cut is fixed when recorded and never moves once the epoch is
///         claimable.
///
///         The auditors that first confirm a DIFF for (epoch, agent, service, model) and can still act
///         each earn `confirmedBonusCredits` (routed to their `payoutOfAt` recipient), for
///         credit-worthy agents of creditable models.
contract AntseedKbfAuditsV2 is AntseedModelAuditBase {
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 internal constant MAX_VALIDITY_EPOCHS = 4;
    /// @notice A verdict about the grace epoch must still be live when it lands.
    uint8 internal constant MIN_VALIDITY_EPOCHS = 2;
    uint16 internal constant MAX_BONUS_PER_SAME_BPS = 1_000;
    uint16 internal constant MAX_BONUS_BPS = 5_000;

    enum ModelVerdict {
        NONE,
        SAME,
        DIFF,
        UNDETERMINED
    }

    /// @dev The latest verdict, the epoch it was given in, the epoch it stops counting in, and when
    ///      the live verdict last changed.
    struct ModelServiceStatus {
        bytes32 modelHash;
        ModelVerdict verdict;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    struct ServiceResult {
        uint256 agentId;
        bytes32 serviceHash;
        ModelVerdict verdict;
    }

    /// @notice DIFFs recorded for an agent in an epoch, and the caps they set on its claim then.
    struct EpochDiff {
        uint32 count;
        uint16 sellerCapBps;
        uint16 buyerCapBps;
    }

    struct ExpiryCounts {
        uint32 same;
        uint32 diff;
    }

    /// @dev One auditor's vote in a round, packed in one slot: its current verdict and whether it is
    ///      already listed in `_diffReporters`.
    struct Vote {
        ModelVerdict verdict;
        bool diffListed;
    }

    // ── reports ──
    mapping(ModelVerdict verdict => uint8 reports) public requiredReports;
    uint8 public diffReplacementReports = 2;
    uint8 public validityEpochs = 2;

    // ── effects ──
    uint16 public bonusBpsPerSame = 200;
    uint16 public maxBonusBps = 5_000;
    uint16 public penaltyBpsPerDiffSq = 400;
    uint16 public buyerPenaltyShareBps = 10_000;

    /// @notice Whether a DIFF was confirmed for (epoch, agent, service, model); see `confirmationKey`.
    mapping(bytes32 confirmationKey => bool confirmed) public diffConfirmed;

    // Per report key (epoch, agent, service, model, round): reports per verdict, each auditor's vote,
    // and the auditors that reported DIFF in that round in order.
    mapping(bytes32 reportKey => mapping(ModelVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address auditor => Vote vote)) private _reports;
    mapping(bytes32 reportKey => address[] auditors) private _diffReporters;
    /// @dev Bit `verdict` is set once that verdict was recorded from the key.
    mapping(bytes32 reportKey => uint8 verdicts) private _recordedVerdicts;

    // ── verdicts ──
    mapping(uint256 agentId => mapping(bytes32 serviceHash => ModelServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev The latest expiry any of the agent's SAME or DIFF verdicts ever had; 0 while it has none.
    mapping(uint256 agentId => uint64 expiry) private _lastModelExpiry;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 changes)) private _diffChanges;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) private _serviceClears;
    mapping(uint256 epoch => mapping(uint256 agentId => EpochDiff diff)) private _epochDiffs;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(bytes32 serviceHash => bool recorded))) private
        _epochDiffRecorded;

    event RequiredReportsSet(ModelVerdict indexed verdict, uint8 reports);
    event DiffReplacementReportsSet(uint8 reports);
    event ValidityEpochsSet(uint8 validityEpochs);
    event EffectParamsSet(
        uint16 bonusBpsPerSame, uint16 maxBonusBps, uint16 penaltyBpsPerDiffSq, uint16 buyerPenaltyShareBps
    );
    event ModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount,
        uint256 stakedResults,
        uint256 realResults
    );
    /// @param round The service's report round. @param reports Distinct reporters of `verdict` this
    ///        epoch and round. @param required Reports `verdict` needs to be recorded.
    event ServiceAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint256 round,
        uint256 reports,
        uint256 required
    );
    event DiffConfirmed(
        uint256 indexed epoch,
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        uint256 reporters
    );
    event ModelServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        ModelVerdict previous,
        ModelVerdict current,
        uint256 epoch,
        uint64 validUntilEpoch
    );
    event ModelStatusChanged(uint256 indexed agentId, uint32 sameCount, uint32 diffCount);
    event ModelServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears);
    event EpochDiffRecorded(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochDiff diff
    );
    event EpochDiffCleared(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochDiff diff);

    constructor(
        address auditorRegistry_,
        address verificationRegistry_,
        address rewards_,
        address sellerPools_,
        address identityRegistry_,
        address initialOwner
    )
        AntseedModelAuditBase(
            auditorRegistry_,
            verificationRegistry_,
            rewards_,
            sellerPools_,
            identityRegistry_,
            IAntseedAuditorRegistry(auditorRegistry_).ROLE_KBF(),
            initialOwner
        )
    {
        requiredReports[ModelVerdict.SAME] = 1;
        requiredReports[ModelVerdict.DIFF] = 2;
        requiredReports[ModelVerdict.UNDETERMINED] = 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setRequiredReports(ModelVerdict verdict, uint8 reports) external onlyOwner {
        if (verdict == ModelVerdict.NONE || reports == 0) revert InvalidValue();
        requiredReports[verdict] = reports;
        emit RequiredReportsSet(verdict, reports);
    }

    function setDiffReplacementReports(uint8 reports) external onlyOwner {
        if (reports == 0) revert InvalidValue();
        diffReplacementReports = reports;
        emit DiffReplacementReportsSet(reports);
    }

    function setValidityEpochs(uint8 epochs) external onlyOwner {
        if (epochs < MIN_VALIDITY_EPOCHS || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        validityEpochs = epochs;
        emit ValidityEpochsSet(epochs);
    }

    /// @notice Applies to live effects at once; an epoch's claim cut stays what it was when recorded.
    function setEffectParams(
        uint16 bonusBpsPerSame_,
        uint16 maxBonusBps_,
        uint16 penaltyBpsPerDiffSq_,
        uint16 buyerPenaltyShareBps_
    ) external onlyOwner {
        if (
            bonusBpsPerSame_ > MAX_BONUS_PER_SAME_BPS || maxBonusBps_ > MAX_BONUS_BPS || penaltyBpsPerDiffSq_ > BPS
                || buyerPenaltyShareBps_ > BPS
        ) revert InvalidValue();
        bonusBpsPerSame = bonusBpsPerSame_;
        maxBonusBps = maxBonusBps_;
        penaltyBpsPerDiffSq = penaltyBpsPerDiffSq_;
        buyerPenaltyShareBps = buyerPenaltyShareBps_;
        emit EffectParamsSet(bonusBpsPerSame_, maxBonusBps_, penaltyBpsPerDiffSq_, buyerPenaltyShareBps_);
    }

    /// @notice Remediation for wrong model verdicts: resets each listed service of `agentId` and moves
    ///         its `reportRound`, so reports made before the clear stop counting. Claim cuts already
    ///         recorded stay; `clearEpochDiff` removes those while the epoch is not claimable.
    function clearModelServiceStatuses(uint256 agentId, bytes32[] calldata serviceHashes) external onlyOwner {
        uint256 count = serviceHashes.length;
        if (count == 0 || count > MAX_CLEARS_PER_CALL) revert InvalidValue();
        uint256 epoch = currentEpoch();
        for (uint256 i; i < count; ++i) {
            bytes32 serviceHash = serviceHashes[i];
            uint256 clears = _serviceClears[agentId][serviceHash] + 1;
            _serviceClears[agentId][serviceHash] = clears;
            _resetService(agentId, serviceHash, _services[agentId][serviceHash], epoch);
            emit ModelServiceCleared(agentId, serviceHash, epoch, clears);
        }
    }

    /// @notice Removes a wrong DIFF from `epoch`'s claim cut; only while the epoch is not claimable.
    function clearEpochDiff(uint256 epoch, uint256 agentId, bytes32 serviceHash) external onlyOwner {
        if (verificationRegistry.claimableAt(epoch)) revert EpochFinal();
        if (!_epochDiffRecorded[epoch][agentId][serviceHash]) revert InvalidValue();
        _epochDiffRecorded[epoch][agentId][serviceHash] = false;
        EpochDiff storage diff = _epochDiffs[epoch][agentId];
        _setEpochDiff(diff, diff.count - 1);
        emit EpochDiffCleared(epoch, agentId, serviceHash, diff);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Verdicts of one model's services, sorted by (agentId, serviceHash), about the current
    ///         epoch or the one before it.
    function submitModelAudit(
        uint256 auditedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceResult[] calldata serviceResults
    ) external {
        uint256 count = serviceResults.length;
        Batch memory b = _admit(auditedEpoch, modelHash, evidenceHash, evidenceUri, count);
        uint256 tally;
        bool newAgent;
        bool skipAgent;
        bool stakedAgent;
        bool creditWorthy;
        uint256 previousAgent;
        bytes32 previousService;
        for (uint256 i; i < count; ++i) {
            ServiceResult calldata result = serviceResults[i];
            if (
                result.serviceHash == bytes32(0) || result.verdict == ModelVerdict.NONE
                    || result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            newAgent = i == 0 || result.agentId != previousAgent;
            if (newAgent) {
                (skipAgent, stakedAgent, creditWorthy) = _checkAgent(result.agentId, auditedEpoch, modelHash, b.payout);
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            if (creditWorthy) {
                tally =
                    _tally(tally, newAgent, result.verdict == ModelVerdict.SAME || result.verdict == ModelVerdict.DIFF);
            }
            _report(result.agentId, result.serviceHash, result.verdict, b, stakedAgent, creditWorthy);
        }

        emit ModelAudited(
            modelHash, msg.sender, auditedEpoch, evidenceHash, evidenceUri, count, uint64(tally >> 64), uint64(tally)
        );
        _creditRoutine(auditedEpoch, modelHash, b.payout, tally);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = _lastModelExpiry[agentId];
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (uint32 same, uint32 diff) = _modelStatusAt(agentId, epoch);
        if (diff != 0) return _diffEffect(diff);
        uint256 bonus = uint256(same) * bonusBpsPerSame;
        uint256 maxBonus = maxBonusBps;
        return VerificationEffects.symmetricBonus(uint16(bonus > maxBonus ? maxBonus : bonus));
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        EpochDiff memory diff = _epochDiffs[epoch][agentId];
        if (diff.count == 0) return VerificationEffects.neutral();
        return VerificationEffects.fault(diff.sellerCapBps, diff.buyerCapBps, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The service's report round: only reports made in it count. It moves when the
    ///         service's DIFF state moves, when the owner clears it and when any auditor loses a role.
    function reportRound(uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonce());
    }

    /// @notice The report round of reports about `epoch`, under that epoch's roster.
    function reportRoundAt(uint256 epoch, uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonceAt(epoch));
    }

    /// @notice The report of `auditor` under `key`.
    function reportOf(bytes32 key, address auditor) external view returns (ModelVerdict) {
        return _reports[key][auditor].verdict;
    }

    function reportCount(bytes32 key, ModelVerdict verdict) external view returns (uint256) {
        return _reportCounts[key][verdict];
    }

    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (ModelServiceStatus memory) {
        return _services[agentId][serviceHash];
    }

    function liveModelVerdict(uint256 agentId, bytes32 serviceHash) external view returns (ModelVerdict) {
        return _liveModel(_services[agentId][serviceHash], currentEpoch());
    }

    function modelStatus(uint256 agentId) public view returns (uint32 sameCount, uint32 diffCount) {
        if (_lastModelExpiry[agentId] == 0) return (0, 0);
        return _modelStatusAt(agentId, currentEpoch());
    }

    function isModelVerified(uint256 agentId) external view returns (bool) {
        (uint32 same, uint32 diff) = modelStatus(agentId);
        return same > 0 && diff == 0;
    }

    function epochDiff(uint256 epoch, uint256 agentId) external view returns (EpochDiff memory) {
        return _epochDiffs[epoch][agentId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _diffChanges[agentId][serviceHash] + _serviceClears[agentId][serviceHash] + nonce;
    }

    function _report(
        uint256 agentId,
        bytes32 serviceHash,
        ModelVerdict verdict,
        Batch memory b,
        bool stakedAgent,
        bool creditWorthy
    ) private {
        uint256 round = _round(agentId, serviceHash, b.nonce);
        bytes32 key = reportKey(b.epoch, agentId, serviceHash, b.modelHash, round);
        bool addsSupport = _vote(key, msg.sender, verdict);
        bool diff = verdict == ModelVerdict.DIFF;
        uint256 required = _requiredFor(verdict, agentId, serviceHash, b.nowEpoch);
        uint256 reports = _reportCounts[key][verdict];
        // A DIFF counts only auditors that can still act for the epoch.
        if (diff && reports >= required) reports = _liveDiffReporters(key, b.epoch, false, 0, b.modelHash);
        emit ServiceAudited(agentId, serviceHash, msg.sender, b.modelHash, verdict, round, reports, required);
        if (reports < required) return;
        // A repeat confirms only a verdict this key has not recorded yet (`requiredReports` lowered),
        // so one auditor can never flip a service back and forth.
        uint8 bit = uint8(1) << uint8(verdict);
        uint8 recorded = _recordedVerdicts[key];
        if (!addsSupport && recorded & bit != 0) return;
        _recordedVerdicts[key] = recorded | bit;

        _record(agentId, serviceHash, b.modelHash, verdict, b.epoch, stakedAgent);
        if (diff) _confirmDiff(key, b.epoch, agentId, serviceHash, b.modelHash, creditWorthy);
    }

    /// @dev Moves `auditor`'s vote under `key` to `verdict` and lists a first DIFF once. Returns
    ///      whether the vote changed.
    function _vote(bytes32 key, address auditor, ModelVerdict verdict) private returns (bool addsSupport) {
        Vote storage v = _reports[key][auditor];
        ModelVerdict previous = v.verdict;
        addsSupport = previous != verdict;
        if (addsSupport) {
            if (previous != ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            v.verdict = verdict;
        }
        if (verdict == ModelVerdict.DIFF && !v.diffListed) {
            v.diffListed = true;
            _diffReporters[key].push(auditor);
        }
    }

    /// @dev Reporters `verdict` needs; replacing a live DIFF takes at least `diffReplacementReports`.
    function _requiredFor(ModelVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 nowEpoch)
        private
        view
        returns (uint256 required)
    {
        required = requiredReports[verdict];
        if (
            verdict != ModelVerdict.DIFF && diffReplacementReports > required
                && _liveModel(_services[agentId][serviceHash], nowEpoch) == ModelVerdict.DIFF
        ) required = diffReplacementReports;
    }

    /// @dev Counts (and with `pay`, credits the `payoutOfAt` recipient of) the listed DIFF auditors
    ///      that still report DIFF under `key` and can still act for `epoch`.
    function _liveDiffReporters(bytes32 key, uint256 epoch, bool pay, uint256 bonus, bytes32 modelHash)
        private
        returns (uint256 live)
    {
        address[] storage auditors = _diffReporters[key];
        uint256 count = auditors.length;
        for (uint256 i; i < count; ++i) {
            address auditor = auditors[i];
            if (_reports[key][auditor].verdict != ModelVerdict.DIFF || !_canAct(auditor, epoch)) continue;
            ++live;
            if (pay && bonus != 0) _credit(epoch, auditorRegistry.payoutOfAt(auditor, epoch), modelHash, true, bonus);
        }
    }

    /// @dev The first confirmation of a DIFF for (epoch, agent, service, model) pays every reporter
    ///      that still reports DIFF in the confirming round and can still act.
    function _confirmDiff(
        bytes32 key,
        uint256 epoch,
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        bool creditWorthy
    ) private {
        bytes32 confirmation = confirmationKey(epoch, agentId, serviceHash, modelHash);
        if (diffConfirmed[confirmation]) return;
        diffConfirmed[confirmation] = true;
        uint256 bonus = _confirmationBonus(creditWorthy, modelHash);
        uint256 paid = _liveDiffReporters(key, epoch, true, bonus, modelHash);
        emit DiffConfirmed(epoch, agentId, serviceHash, modelHash, paid);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: VERDICTS
    // ═══════════════════════════════════════════════════════════════════

    function _record(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint256 epoch,
        bool stakedAgent
    ) private {
        // The claim cut of the audited epoch lands even when a newer status already exists.
        if (verdict == ModelVerdict.DIFF && stakedAgent) _recordEpochDiff(epoch, agentId, serviceHash);
        ModelServiceStatus storage service = _services[agentId][serviceHash];
        // A report about the grace epoch never replaces a status from the current one.
        if (epoch < service.epoch) return;
        if (service.modelHash != modelHash) {
            if (service.modelHash != bytes32(0)) _resetService(agentId, serviceHash, service, epoch);
            service.modelHash = modelHash;
        }
        uint64 validUntilEpoch = uint64(epoch + validityEpochs);
        // The same verdict again in the same epoch, counting as long, changes nothing.
        if (service.verdict == verdict && service.epoch == epoch && service.validUntilEpoch == validUntilEpoch) return;
        ModelVerdict previous = _liveModel(service, epoch);
        uint64 previousValidUntil = service.validUntilEpoch;
        _recount(agentId, service, verdict, validUntilEpoch);
        service.verdict = verdict;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntilEpoch;
        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        else if (previousValidUntil == validUntilEpoch) return;
        _emitModelChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Moves the service's count to its new verdict and expiry. Only SAME and DIFF are counted,
    ///      so only they extend the status sum and mark the agent active in the verification registry.
    function _recount(uint256 agentId, ModelServiceStatus storage service, ModelVerdict verdict, uint64 validUntilEpoch)
        private
    {
        _uncount(agentId, service);
        if (verdict == ModelVerdict.UNDETERMINED) return;
        if (validUntilEpoch > _lastModelExpiry[agentId]) _lastModelExpiry[agentId] = validUntilEpoch;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntilEpoch];
        if (verdict == ModelVerdict.SAME) counts.same += 1;
        else counts.diff += 1;
        verificationRegistry.markActive(agentId);
    }

    /// @dev The first DIFF recorded for a service in an epoch adds to the agent's claim cut for it,
    ///      with the penalty parameters of that moment.
    function _recordEpochDiff(uint256 epoch, uint256 agentId, bytes32 serviceHash) private {
        if (_epochDiffRecorded[epoch][agentId][serviceHash] || verificationRegistry.claimableAt(epoch)) return;
        _epochDiffRecorded[epoch][agentId][serviceHash] = true;
        EpochDiff storage diff = _epochDiffs[epoch][agentId];
        _setEpochDiff(diff, diff.count + 1);
        emit EpochDiffRecorded(epoch, agentId, serviceHash, diff);
    }

    function _setEpochDiff(EpochDiff storage diff, uint32 count) private {
        Effect memory e = _diffEffect(count);
        diff.count = count;
        diff.sellerCapBps = e.sellerCapBps;
        diff.buyerCapBps = e.buyerCapBps;
    }

    function _diffEffect(uint32 diffs) private view returns (Effect memory) {
        if (diffs == 0) return VerificationEffects.neutral();
        uint256 penalty = uint256(diffs) * diffs * penaltyBpsPerDiffSq;
        if (penalty > BPS) penalty = BPS;
        uint16 cap = uint16(BPS - penalty);
        uint16 buyerCap = uint16(BPS - (penalty * buyerPenaltyShareBps) / BPS);
        return VerificationEffects.fault(cap, buyerCap, 0);
    }

    function _resetService(uint256 agentId, bytes32 serviceHash, ModelServiceStatus storage service, uint256 epoch)
        private
    {
        ModelVerdict previous = _liveModel(service, epoch);
        _uncount(agentId, service);
        service.verdict = ModelVerdict.NONE;
        service.epoch = 0;
        service.validUntilEpoch = 0;
        service.updatedAt = uint64(block.timestamp);
        if (previous != ModelVerdict.NONE) _emitModelChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Removes the service's stored verdict from the counter of the epoch it stops counting in.
    function _uncount(uint256 agentId, ModelServiceStatus storage service) private {
        ModelVerdict stored = service.verdict;
        if (stored != ModelVerdict.SAME && stored != ModelVerdict.DIFF) return;
        ExpiryCounts storage counts = _expiryCounts[agentId][service.validUntilEpoch];
        if (stored == ModelVerdict.SAME) counts.same -= 1;
        else counts.diff -= 1;
    }

    function _liveModel(ModelServiceStatus storage service, uint256 epoch) private view returns (ModelVerdict) {
        ModelVerdict stored = service.verdict;
        if (stored == ModelVerdict.NONE || epoch >= service.validUntilEpoch) return ModelVerdict.NONE;
        return stored;
    }

    /// @dev Sums the counters of the verdicts still live in `epoch`, up to the agent's latest expiry
    ///      (never more than `MAX_VALIDITY_EPOCHS` ahead), saturating at uint32.
    function _modelStatusAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32) {
        uint256 same;
        uint256 diff;
        uint256 last = _lastModelExpiry[agentId];
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = _expiryCounts[agentId][until];
            same += counts.same;
            diff += counts.diff;
        }
        return (
            uint32(same > type(uint32).max ? type(uint32).max : same),
            uint32(diff > type(uint32).max ? type(uint32).max : diff)
        );
    }

    function _emitModelChange(
        uint256 agentId,
        bytes32 serviceHash,
        ModelServiceStatus storage service,
        ModelVerdict previous,
        uint256 epoch
    ) private {
        // Counted for audit writes and owner clears alike, so report rounds start over whenever the
        // service's DIFF state moves, whoever moved it.
        ModelVerdict current = service.verdict;
        if (previous != current && (previous == ModelVerdict.DIFF || current == ModelVerdict.DIFF)) {
            _diffChanges[agentId][serviceHash] += 1;
        }
        emit ModelServiceStatusChanged(
            agentId, serviceHash, service.modelHash, previous, current, epoch, service.validUntilEpoch
        );
        (uint32 same, uint32 diff) = _modelStatusAt(agentId, epoch);
        emit ModelStatusChanged(agentId, same, diff);
    }
}
