// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice KBF (Knowledge Boundary Fingerprinting) model audits, as a verification module that
///         owns its model verdicts.
///
///         Verdicts and submission rules follow `AntseedKbfAudits`: any auditor holding `ROLE_KBF`
///         may submit one model's sorted (agent, service) results for the current epoch. Unknown
///         agents are skipped; an auditor never audits an agent owned by itself or by its payout
///         recipient (`payoutOfAt`). A verdict is recorded once `requiredReports[verdict]` distinct
///         auditors report it for the same (agent, service, model) in the same epoch and report
///         round (defaults: SAME 1, DIFF 2, UNDETERMINED 1). Replacing a live DIFF needs at least
///         `diffReplacementReports` reports (default 1). A later report replaces the auditor's
///         earlier one; a repeated report adds no support, so it records again only when one report
///         is enough. A round moves whenever the service's DIFF state moves, the owner clears it, or
///         any auditor loses a role (`revocationNonce`). SAME and DIFF are counted per expiry epoch,
///         so an agent's status sums only live verdicts.
///
///         Credits follow `AntseedKbfAudits`: a submission covering at least one staked agent
///         (`poolWeightAtEpoch != 0`) earns `creditsFor(modelHash)` credits (`creditsPerAudit`,
///         default 1, or a per-model override in `modelCreditsPerAudit`) through `rewards.credit`
///         for the auditor's `payoutOfAt` recipient, for at most `maxCreditsPerModelPerEpoch`
///         credited audits per auditor, model and epoch (default 1). A rewards contract that refuses
///         never blocks a verdict.
///
///         Effects: live DIFFs cut the seller by `min(10,000, diff^2 * penaltyBpsPerDiffSq)` and
///         buyers by `buyerPenaltyShareBps` of that (all of it by default), and flag a fault;
///         otherwise live SAMEs give the seller and buyers `min(same * bonusBpsPerSame, maxBonusBps)`.
///         The first DIFF recorded for a service in an epoch also cuts the claim for that epoch of an
///         agent with pool power; the cut is fixed when recorded and never moves once the epoch is
///         claimable.
contract AntseedKbfAuditsV2 is AntseedVerificationModuleBase {
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 internal constant MAX_CLEARS_PER_CALL = 64;
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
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

    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 public immutable requiredRole;

    // ── reports ──
    mapping(ModelVerdict verdict => uint8 reports) public requiredReports;
    uint8 public diffReplacementReports = 1;
    uint8 public validityEpochs = 2;

    // ── credits ──
    uint32 public maxCreditsPerModelPerEpoch = 1;
    uint32 public creditsPerAudit = 1;
    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    mapping(uint256 epoch => mapping(address auditor => mapping(bytes32 modelHash => uint256 audits))) public
        creditedAudits;

    // ── effects ──
    uint16 public bonusBpsPerSame = 200;
    uint16 public maxBonusBps = 5_000;
    uint16 public penaltyBpsPerDiffSq = 400;
    uint16 public buyerPenaltyShareBps = 10_000;

    // Per report key (epoch, agent, service, model, round): reports per verdict and each auditor's report.
    mapping(bytes32 reportKey => mapping(ModelVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address auditor => ModelVerdict verdict)) private _reports;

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
    event MaxCreditsPerModelPerEpochSet(uint32 maxCredits);
    event CreditsPerAuditSet(uint32 credits);
    /// @param credits Credits an audit of `modelHash` earns; 0 means it earns `creditsPerAudit`.
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event EffectParamsSet(
        uint16 bonusBpsPerSame, uint16 maxBonusBps, uint16 penaltyBpsPerDiffSq, uint16 buyerPenaltyShareBps
    );
    event ModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount
    );
    /// @param round The service's report round. @param reports Distinct auditors of `verdict` this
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
    event AuditCredited(
        uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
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

    error NotAuditor();
    error InvalidResults();
    error EpochChanged();
    error EpochFinal();

    constructor(
        address auditorRegistry_,
        address verificationRegistry_,
        address rewards_,
        address sellerPools_,
        address identityRegistry_,
        address initialOwner
    ) AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner) {
        if (rewards_.code.length == 0 || sellerPools_.code.length == 0 || identityRegistry_.code.length == 0) {
            revert InvalidAddress();
        }
        _checkGate(rewards_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        requiredRole = IAntseedAuditorRegistry(auditorRegistry_).ROLE_KBF();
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
        if (epochs == 0 || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        validityEpochs = epochs;
        emit ValidityEpochsSet(epochs);
    }

    function setCreditsPerAudit(uint32 credits) external onlyOwner {
        if (credits == 0) revert InvalidValue();
        creditsPerAudit = credits;
        emit CreditsPerAuditSet(credits);
    }

    /// @notice Credits an audit of `modelHash` earns; 0 removes the override so it earns
    ///         `creditsPerAudit` again.
    function setModelCreditsPerAudit(bytes32 modelHash, uint32 credits) external onlyOwner {
        if (modelHash == bytes32(0)) revert InvalidValue();
        modelCreditsPerAudit[modelHash] = credits;
        emit ModelCreditsPerAuditSet(modelHash, credits);
    }

    /// @notice Safety limit on credited audits of one model per auditor and epoch.
    function setMaxCreditsPerModelPerEpoch(uint32 maxCredits) external onlyOwner {
        if (maxCredits == 0) revert InvalidValue();
        maxCreditsPerModelPerEpoch = maxCredits;
        emit MaxCreditsPerModelPerEpochSet(maxCredits);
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

    /// @notice Verdicts of one model's services, sorted by (agentId, serviceHash), for the current epoch.
    function submitModelAudit(
        uint256 expectedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceResult[] calldata serviceResults
    ) external {
        uint256 epoch = currentEpoch();
        if (epoch != expectedEpoch) revert EpochChanged();
        if (!auditorRegistry.canActAt(msg.sender, epoch, requiredRole)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        VerificationLib.validateUri(evidenceUri, MAX_EVIDENCE_URI_BYTES);
        uint256 count = serviceResults.length;
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();

        address payout = auditorRegistry.payoutOfAt(msg.sender, epoch);
        uint256 nonce = auditorRegistry.revocationNonce();
        bool anyStaked;
        bool skipAgent;
        bool stakedAgent;
        uint256 previousAgent;
        bytes32 previousService;
        for (uint256 i; i < count; ++i) {
            ServiceResult calldata result = serviceResults[i];
            if (
                result.serviceHash == bytes32(0) || result.verdict == ModelVerdict.NONE
                    || result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            if (i == 0 || result.agentId != previousAgent) {
                (skipAgent, stakedAgent) = _checkAgent(result.agentId, epoch, modelHash, payout);
                if (stakedAgent) anyStaked = true;
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            _report(result.agentId, result.serviceHash, modelHash, result.verdict, epoch, nonce, stakedAgent);
        }

        emit ModelAudited(modelHash, msg.sender, epoch, evidenceHash, evidenceUri, count);
        if (anyStaked) _creditAudit(epoch, modelHash, payout);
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

    function creditsFor(bytes32 modelHash) public view returns (uint256) {
        uint32 credits = modelCreditsPerAudit[modelHash];
        return credits == 0 ? creditsPerAudit : credits;
    }

    function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash, round));
    }

    /// @notice The service's report round: only reports made in it count. It moves when the
    ///         service's DIFF state moves, when the owner clears it and when any auditor loses a role.
    function reportRound(uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonce());
    }

    /// @notice The report of `auditor` under `key`.
    function reportOf(bytes32 key, address auditor) external view returns (ModelVerdict) {
        return _reports[key][auditor];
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
    //                        INTERNAL: REPORTS & CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _diffChanges[agentId][serviceHash] + _serviceClears[agentId][serviceHash] + nonce;
    }

    function _checkAgent(uint256 agentId, uint256 epoch, bytes32 modelHash, address payout)
        private
        returns (bool skip, bool staked)
    {
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) {
            emit UnknownAgentSkipped(agentId, modelHash);
            return (true, false);
        }
        if (owner == msg.sender || owner == payout) revert VerificationLib.SelfAudit();
        staked = VerificationLib.poolWeight(sellerPools, agentId, epoch) != 0;
    }

    function _report(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint256 epoch,
        uint256 nonce,
        bool stakedAgent
    ) private {
        uint256 round = _round(agentId, serviceHash, nonce);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        ModelVerdict previous = _reports[key][msg.sender];
        bool addsSupport = previous != verdict;
        if (addsSupport) {
            if (previous != ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][msg.sender] = verdict;
        }
        uint256 reports = _reportCounts[key][verdict];
        uint256 required = _requiredFor(verdict, agentId, serviceHash, epoch);
        emit ServiceAudited(agentId, serviceHash, msg.sender, modelHash, verdict, round, reports, required);
        if (reports < required || (!addsSupport && required != 1)) return;

        _record(agentId, serviceHash, modelHash, verdict, epoch, stakedAgent);
    }

    /// @dev Auditors `verdict` needs; replacing a live DIFF takes at least `diffReplacementReports`.
    function _requiredFor(ModelVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 epoch)
        private
        view
        returns (uint256 required)
    {
        required = requiredReports[verdict];
        if (
            verdict != ModelVerdict.DIFF && diffReplacementReports > required
                && _liveModel(_services[agentId][serviceHash], epoch) == ModelVerdict.DIFF
        ) required = diffReplacementReports;
    }

    /// @dev `creditsFor(modelHash)` credits per audit, for at most `maxCreditsPerModelPerEpoch`
    ///      credited audits per auditor, model and epoch. A rewards contract that refuses never
    ///      blocks a verdict.
    function _creditAudit(uint256 epoch, bytes32 modelHash, address payout) private {
        if (creditedAudits[epoch][msg.sender][modelHash] >= maxCreditsPerModelPerEpoch) return;
        uint256 requested = creditsFor(modelHash);
        uint256 credited;
        try rewards.credit(epoch, payout, requested) returns (uint256 granted) {
            credited = granted;
        } catch { }
        if (credited != 0) creditedAudits[epoch][msg.sender][modelHash] += 1;
        emit AuditCredited(epoch, payout, modelHash, requested, credited);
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
        if (verdict == ModelVerdict.DIFF && stakedAgent) _recordEpochDiff(epoch, agentId, serviceHash);
        ModelServiceStatus storage service = _services[agentId][serviceHash];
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
