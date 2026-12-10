// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice KBF (Knowledge Boundary Fingerprinting) model audits, as a verification module that
///         owns its model verdicts.
///
///         Admission is loose: any auditor that `auditorRegistry.canActAt(epoch, ROLE_KBF)` may submit
///         for the current epoch; who audits which model is decided off chain. Reports are counted per
///         payout recipient of the epoch (`payoutOfAt`, which never moves within an epoch), and each
///         key is bound to the first recipient it reported as in an epoch, so several keys of one
///         operator are one reporter. An auditor never audits an agent owned by itself or by its
///         payout recipient.
///
///         Verdicts (as `AntseedKbfAudits`): a verdict is recorded once `requiredReports[verdict]`
///         distinct reporters report it for the same (agent, service, model) in the same epoch and
///         report round (defaults: SAME 1, DIFF 2, UNDETERMINED 1); replacing a live DIFF needs
///         `diffReplacementReports`. A reporter repeating its report confirms a verdict that already
///         has enough reports (after `requiredReports` was lowered) once per round. A round moves on whenever the service's DIFF state moves, the
///         owner clears it, or any auditor is suspended (`revocationNonce`). Each (agent, service)
///         keeps its latest verdict and the epoch it stops counting in; SAME and DIFF are counted per
///         expiry epoch, so an agent's status sums only live verdicts.
///
///         Effects: live DIFFs cut the seller and captive buyers by `min(10,000, diff^2 *
///         penaltyBpsPerDiffSq)` and diversified buyers by `diversifiedBuyerPenaltyShareBps` of that,
///         and flag a fault; otherwise live SAMEs give `min(same * bonusBpsPerSame, maxBonusBps)`.
///         The first DIFF recorded for a service in an epoch also cuts the agent's claim for that
///         epoch; the cut is fixed when recorded and never moves once the epoch is claimable. Only an
///         agent with pool power in the epoch gets a claim cut or a penalized-list entry, so unstaked
///         agents cannot crowd the list.
///
///         Credits (to `rewards.credit`, which never blocks a verdict), only for models that are
///         creditable (allowlisted, or with their own credit rate, unless the allowlist is off):
///         - Routine: a submission covering staked agents earns `creditsFor(modelHash)` when at least
///           `minRealResultsBps` of its staked agents' results are SAME or DIFF, for the first
///           `maxCreditedAuditsPerModelPerEpoch` such submissions per (epoch, model).
///         - DIFF confirmation: the reports that first confirm a DIFF for (epoch, agent, service,
///           model) of an agent with pool power each earn `confirmedDiffBonusCredits`; DIFF reports
///           after that, and DIFFs of unstaked agents, earn nothing.
contract AntseedKbfAuditsV2 is IVerificationModule, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 public constant MAX_CLEARS_PER_CALL = 64;
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
    uint16 public constant MAX_BONUS_PER_SAME_BPS = 1_000;
    uint16 public constant MAX_BONUS_BPS = 5_000;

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
        uint16 captiveBuyerCapBps;
        uint16 buyerCapBps;
    }

    struct ExpiryCounts {
        uint32 same;
        uint32 diff;
    }

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationPolicy public immutable policy;
    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    address public immutable emissionsGate;
    uint32 private immutable _roleKbf;

    // ── reports ──
    mapping(ModelVerdict verdict => uint8 reports) public requiredReports;
    uint8 public diffReplacementReports = 1;
    uint8 public validityEpochs = 2;
    uint16 public minRealResultsBps = 2_000;
    uint8 public maxCreditedAuditsPerModelPerEpoch = 1;
    uint32 public creditsPerAudit = 1;
    uint32 public confirmedDiffBonusCredits = 2;
    bool public requireAllowlistedModelForCredits = true;

    // ── effects ──
    uint16 public bonusBpsPerSame = 200;
    uint16 public maxBonusBps = 5_000;
    uint16 public penaltyBpsPerDiffSq = 400;
    uint16 public diversifiedBuyerPenaltyShareBps;

    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    mapping(bytes32 modelHash => bool creditable) public creditableModels;
    /// @notice Submissions of `modelHash` that earned routine credits in `epoch`, across all auditors.
    mapping(uint256 epoch => mapping(bytes32 modelHash => uint256 audits)) public creditedAudits;
    /// @notice Whether a DIFF was confirmed for (epoch, agent, service, model); see `confirmationKey`.
    mapping(bytes32 confirmationKey => bool confirmed) public diffConfirmed;
    /// @notice The reporter (payout recipient) `auditor` reports as in `epoch`, fixed at its first submission.
    mapping(uint256 epoch => mapping(address auditor => address reporter)) public reporterOf;

    // Per report key (epoch, agent, service, model, round): reports per verdict, each reporter's
    // report, and the auditors that reported DIFF in that round (one per reporter), in order.
    mapping(bytes32 reportKey => mapping(ModelVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address reporter => ModelVerdict verdict)) private _reports;
    mapping(bytes32 reportKey => address[] auditors) private _diffReporters;
    mapping(bytes32 reportKey => mapping(address reporter => bool listed)) private _diffListed;
    /// @dev Bit `verdict` is set once that verdict was recorded from the key.
    mapping(bytes32 reportKey => uint8 verdicts) private _recordedVerdicts;

    // ── verdicts ──
    mapping(uint256 agentId => mapping(bytes32 serviceHash => ModelServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev The latest expiry any of the agent's SAME or DIFF verdicts ever had; 0 while it has none.
    mapping(uint256 agentId => uint64 expiry) public lastModelExpiry;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 changes)) public diffChanges;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) public serviceClears;
    mapping(uint256 epoch => mapping(uint256 agentId => EpochDiff diff)) private _epochDiffs;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(bytes32 serviceHash => bool recorded))) public
        epochDiffRecorded;

    event RequiredReportsSet(ModelVerdict indexed verdict, uint8 reports);
    event DiffReplacementReportsSet(uint8 reports);
    event ValidityEpochsSet(uint8 validityEpochs);
    event CreditParamsSet(
        uint32 creditsPerAudit,
        uint32 confirmedDiffBonusCredits,
        uint8 maxCreditedAuditsPerModelPerEpoch,
        uint16 minRealResultsBps
    );
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event CreditableModelSet(bytes32 indexed modelHash, bool creditable);
    event RequireAllowlistedModelForCreditsSet(bool required);
    event EffectParamsSet(
        uint16 bonusBpsPerSame, uint16 maxBonusBps, uint16 penaltyBpsPerDiffSq, uint16 diversifiedBuyerPenaltyShareBps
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
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint256 reporters
    );
    /// @param bonus True for a DIFF confirmation bonus, false for a routine audit credit.
    event AuditCredited(
        uint256 indexed epoch,
        address indexed auditor,
        bytes32 indexed modelHash,
        bool bonus,
        uint256 requested,
        uint256 credited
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
    event EpochDiffRecorded(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochDiff diff);
    event EpochDiffCleared(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochDiff diff);

    error InvalidAddress();
    error InvalidValue();
    error NotAuditor();
    error InvalidEvidenceUri();
    error InvalidResults();
    error UnknownAgent();
    error SelfAudit();
    error EpochChanged();
    error EpochFinal();
    error GateMismatch();

    constructor(
        address auditorRegistry_,
        address policy_,
        address rewards_,
        address sellerPools_,
        address identityRegistry_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || policy_.code.length == 0 || rewards_.code.length == 0
                || sellerPools_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        policy = IAntseedVerificationPolicy(policy_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        _roleKbf = IAntseedAuditorRegistry(auditorRegistry_).ROLE_KBF();
        address gate = IAntseedVerificationPolicy(policy_).emissionsGate();
        if (
            IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate() != gate
                || IAntseedEmissionsGateSource(rewards_).emissionsGate() != gate
        ) revert GateMismatch();
        emissionsGate = gate;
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

    function setCreditParams(
        uint32 creditsPerAudit_,
        uint32 confirmedDiffBonusCredits_,
        uint8 maxCreditedAuditsPerModelPerEpoch_,
        uint16 minRealResultsBps_
    ) external onlyOwner {
        if (creditsPerAudit_ == 0 || maxCreditedAuditsPerModelPerEpoch_ == 0 || minRealResultsBps_ > BPS) {
            revert InvalidValue();
        }
        creditsPerAudit = creditsPerAudit_;
        confirmedDiffBonusCredits = confirmedDiffBonusCredits_;
        maxCreditedAuditsPerModelPerEpoch = maxCreditedAuditsPerModelPerEpoch_;
        minRealResultsBps = minRealResultsBps_;
        emit CreditParamsSet(
            creditsPerAudit_, confirmedDiffBonusCredits_, maxCreditedAuditsPerModelPerEpoch_, minRealResultsBps_
        );
    }

    /// @notice Routine credits for an audit of `modelHash`; 0 falls back to `creditsPerAudit`. A
    ///         model with its own rate is creditable.
    function setModelCreditsPerAudit(bytes32 modelHash, uint32 credits) external onlyOwner {
        if (modelHash == bytes32(0)) revert InvalidValue();
        modelCreditsPerAudit[modelHash] = credits;
        emit ModelCreditsPerAuditSet(modelHash, credits);
    }

    /// @notice Allows or removes models that earn credits while the allowlist is required.
    function setCreditableModels(bytes32[] calldata modelHashes, bool creditable) external onlyOwner {
        uint256 count = modelHashes.length;
        for (uint256 i; i < count; ++i) {
            bytes32 modelHash = modelHashes[i];
            if (modelHash == bytes32(0)) revert InvalidValue();
            creditableModels[modelHash] = creditable;
            emit CreditableModelSet(modelHash, creditable);
        }
    }

    function setRequireAllowlistedModelForCredits(bool required) external onlyOwner {
        requireAllowlistedModelForCredits = required;
        emit RequireAllowlistedModelForCreditsSet(required);
    }

    /// @notice Applies to live effects at once; an epoch's claim cut stays what it was when recorded.
    function setEffectParams(
        uint16 bonusBpsPerSame_,
        uint16 maxBonusBps_,
        uint16 penaltyBpsPerDiffSq_,
        uint16 diversifiedBuyerPenaltyShareBps_
    ) external onlyOwner {
        if (
            bonusBpsPerSame_ > MAX_BONUS_PER_SAME_BPS || maxBonusBps_ > MAX_BONUS_BPS || penaltyBpsPerDiffSq_ > BPS
                || diversifiedBuyerPenaltyShareBps_ > BPS
        ) revert InvalidValue();
        bonusBpsPerSame = bonusBpsPerSame_;
        maxBonusBps = maxBonusBps_;
        penaltyBpsPerDiffSq = penaltyBpsPerDiffSq_;
        diversifiedBuyerPenaltyShareBps = diversifiedBuyerPenaltyShareBps_;
        emit EffectParamsSet(bonusBpsPerSame_, maxBonusBps_, penaltyBpsPerDiffSq_, diversifiedBuyerPenaltyShareBps_);
    }

    /// @notice Remediation for wrong model verdicts: resets each listed service of `agentId` and bumps
    ///         its `serviceClears`, so reports made before the clear stop counting. Claim cuts already
    ///         recorded stay; `clearEpochDiff` removes those while the epoch is not claimable.
    function clearModelServiceStatuses(uint256 agentId, bytes32[] calldata serviceHashes) external onlyOwner {
        uint256 count = serviceHashes.length;
        if (count == 0 || count > MAX_CLEARS_PER_CALL) revert InvalidValue();
        uint256 epoch = currentEpoch();
        for (uint256 i; i < count; ++i) {
            bytes32 serviceHash = serviceHashes[i];
            uint256 clears = serviceClears[agentId][serviceHash] + 1;
            serviceClears[agentId][serviceHash] = clears;
            _resetService(agentId, serviceHash, _services[agentId][serviceHash], epoch);
            emit ModelServiceCleared(agentId, serviceHash, epoch, clears);
        }
    }

    /// @notice Removes a wrong DIFF from `epoch`'s claim cut; only while the epoch is not claimable.
    function clearEpochDiff(uint256 epoch, uint256 agentId, bytes32 serviceHash) external onlyOwner {
        if (policy.claimableAt(epoch)) revert EpochFinal();
        if (!epochDiffRecorded[epoch][agentId][serviceHash]) revert InvalidValue();
        epochDiffRecorded[epoch][agentId][serviceHash] = false;
        EpochDiff storage diff = _epochDiffs[epoch][agentId];
        _setEpochDiff(diff, diff.count - 1);
        emit EpochDiffCleared(epoch, agentId, serviceHash, diff);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    function submitModelAudit(
        uint256 expectedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceResult[] calldata serviceResults
    ) external {
        uint256 epoch = currentEpoch();
        if (epoch != expectedEpoch) revert EpochChanged();
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleKbf)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        _validateEvidenceUri(evidenceUri);
        uint256 count = serviceResults.length;
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();

        address reporter = reporterOf[epoch][msg.sender];
        if (reporter == address(0)) {
            reporter = auditorRegistry.payoutOfAt(msg.sender, epoch);
            reporterOf[epoch][msg.sender] = reporter;
        }
        uint256 staked;
        uint256 real;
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
                if (result.agentId == 0) revert UnknownAgent();
                (bool known, address owner) = _agentOwner(result.agentId);
                if (known && (owner == msg.sender || owner == reporter)) revert SelfAudit();
                skipAgent = !known;
                if (skipAgent) emit UnknownAgentSkipped(result.agentId, modelHash);
                stakedAgent = !skipAgent && _hasPoolPower(result.agentId, epoch);
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            if (stakedAgent) {
                ++staked;
                if (result.verdict == ModelVerdict.SAME || result.verdict == ModelVerdict.DIFF) ++real;
            }
            _report(result.agentId, result.serviceHash, modelHash, result.verdict, epoch, reporter, stakedAgent);
        }

        emit ModelAudited(modelHash, msg.sender, epoch, evidenceHash, evidenceUri, count, staked, real);
        if (staked != 0 && real * BPS >= uint256(minRealResultsBps) * staked && isCreditableModel(modelHash)) {
            _creditRoutine(epoch, modelHash);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = lastModelExpiry[agentId];
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (uint32 same, uint32 diff) = _modelStatusAt(agentId, epoch);
        if (diff != 0) return _diffEffect(diff);
        uint256 bonus = uint256(same) * bonusBpsPerSame;
        uint256 maxBonus = maxBonusBps;
        return VerificationEffects.bonus(uint16(bonus > maxBonus ? maxBonus : bonus));
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        EpochDiff memory diff = _epochDiffs[epoch][agentId];
        if (diff.count == 0) return VerificationEffects.neutral();
        return VerificationEffects.fault(diff.sellerCapBps, diff.captiveBuyerCapBps, diff.buyerCapBps, 0);
    }

    /// @inheritdoc IVerificationModule
    /// @dev KBF never costs standing.
    function disqualifiesStandingAt(uint256, uint256) external pure override returns (bool) {
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    function creditsFor(bytes32 modelHash) public view returns (uint256) {
        uint32 credits = modelCreditsPerAudit[modelHash];
        return credits == 0 ? creditsPerAudit : credits;
    }

    /// @notice Whether audits of `modelHash` earn credits: always when the allowlist is off,
    ///         otherwise when the model is allowlisted or has its own credit rate.
    function isCreditableModel(bytes32 modelHash) public view returns (bool) {
        return !requireAllowlistedModelForCredits || creditableModels[modelHash] || modelCreditsPerAudit[modelHash] > 0;
    }

    /// @notice The service's report round: only reports made in it count. It moves when the
    ///         service's DIFF state moves, when the owner clears it and when any auditor is suspended.
    function reportRound(uint256 agentId, bytes32 serviceHash) public view returns (uint256) {
        return diffChanges[agentId][serviceHash] + serviceClears[agentId][serviceHash]
            + auditorRegistry.revocationNonce();
    }

    function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash, round));
    }

    function confirmationKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash));
    }

    /// @notice The report of `reporter` (a payout recipient) under `key`.
    function reportOf(bytes32 key, address reporter) external view returns (ModelVerdict) {
        return _reports[key][reporter];
    }

    function reportCount(bytes32 key, ModelVerdict verdict) external view returns (uint256) {
        return _reportCounts[key][verdict];
    }

    function diffReporters(bytes32 key) external view returns (address[] memory) {
        return _diffReporters[key];
    }

    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (ModelServiceStatus memory) {
        return _services[agentId][serviceHash];
    }

    function liveModelVerdict(uint256 agentId, bytes32 serviceHash) public view returns (ModelVerdict) {
        return _liveModel(_services[agentId][serviceHash], currentEpoch());
    }

    function modelStatus(uint256 agentId) public view returns (uint32 sameCount, uint32 diffCount) {
        if (lastModelExpiry[agentId] == 0) return (0, 0);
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

    function _report(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint256 epoch,
        address reporter,
        bool stakedAgent
    ) private {
        uint256 round = reportRound(agentId, serviceHash);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        ModelVerdict previous = _reports[key][reporter];
        bool addsSupport = previous != verdict;
        if (addsSupport) {
            if (previous != ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][reporter] = verdict;
        }
        bool diff = verdict == ModelVerdict.DIFF;
        if (diff && !_diffListed[key][reporter]) {
            _diffListed[key][reporter] = true;
            _diffReporters[key].push(msg.sender);
        }
        uint256 reports = _reportCounts[key][verdict];
        uint256 required = requiredReports[verdict];
        // Replacing a live DIFF takes at least `diffReplacementReports` reporters.
        if (!diff && diffReplacementReports > required && liveModelVerdict(agentId, serviceHash) == ModelVerdict.DIFF)
        {
            required = diffReplacementReports;
        }
        emit ServiceAudited(agentId, serviceHash, msg.sender, modelHash, verdict, round, reports, required);
        if (reports < required) return;
        // A repeat confirms only a verdict this key has not recorded yet (`requiredReports` lowered),
        // so one reporter can never flip a service back and forth.
        uint8 bit = uint8(1) << uint8(verdict);
        uint8 recorded = _recordedVerdicts[key];
        if (!addsSupport && recorded & bit != 0) return;
        _recordedVerdicts[key] = recorded | bit;

        _record(agentId, serviceHash, modelHash, verdict, epoch, stakedAgent);
        if (diff) _confirmDiff(key, epoch, agentId, serviceHash, modelHash, stakedAgent);
    }

    /// @dev The first confirmation of a DIFF for (epoch, agent, service, model) pays every auditor
    ///      whose reporter still reports DIFF in the confirming round, when the model is creditable.
    function _confirmDiff(
        bytes32 key,
        uint256 epoch,
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        bool stakedAgent
    ) private {
        bytes32 confirmation = confirmationKey(epoch, agentId, serviceHash, modelHash);
        if (diffConfirmed[confirmation]) return;
        diffConfirmed[confirmation] = true;
        address[] storage auditors = _diffReporters[key];
        uint256 count = auditors.length;
        uint256 bonus = stakedAgent && isCreditableModel(modelHash) ? confirmedDiffBonusCredits : 0;
        uint256 paid;
        for (uint256 i; i < count; ++i) {
            address auditor = auditors[i];
            if (_reports[key][reporterOf[epoch][auditor]] != ModelVerdict.DIFF) continue;
            ++paid;
            if (bonus != 0) _credit(epoch, auditor, modelHash, true, bonus);
        }
        emit DiffConfirmed(epoch, agentId, serviceHash, modelHash, paid);
    }

    function _creditRoutine(uint256 epoch, bytes32 modelHash) private {
        if (creditedAudits[epoch][modelHash] >= maxCreditedAuditsPerModelPerEpoch) return;
        if (_credit(epoch, msg.sender, modelHash, false, creditsFor(modelHash)) != 0) {
            creditedAudits[epoch][modelHash] += 1;
        }
    }

    /// @dev A rewards contract that refuses (paused, not approved, unfunded) never blocks a verdict.
    function _credit(uint256 epoch, address auditor, bytes32 modelHash, bool bonus, uint256 credits)
        private
        returns (uint256 credited)
    {
        try rewards.credit(epoch, auditor, credits) returns (uint256 granted) {
            credited = granted;
        } catch { }
        emit AuditCredited(epoch, auditor, modelHash, bonus, credits, credited);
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
        ModelServiceStatus storage service = _services[agentId][serviceHash];
        if (service.modelHash != modelHash) {
            if (service.modelHash != bytes32(0)) _resetService(agentId, serviceHash, service, epoch);
            service.modelHash = modelHash;
        }
        if (verdict == ModelVerdict.DIFF && stakedAgent) _recordEpochDiff(epoch, agentId, serviceHash);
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
    ///      so only they extend the status sum and mark the agent active in the policy.
    function _recount(uint256 agentId, ModelServiceStatus storage service, ModelVerdict verdict, uint64 validUntilEpoch)
        private
    {
        _uncount(agentId, service);
        if (verdict == ModelVerdict.UNDETERMINED) return;
        if (validUntilEpoch > lastModelExpiry[agentId]) lastModelExpiry[agentId] = validUntilEpoch;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntilEpoch];
        if (verdict == ModelVerdict.SAME) counts.same += 1;
        else counts.diff += 1;
        policy.markActive(agentId);
    }

    /// @dev The first DIFF recorded for a service in an epoch adds to the agent's claim cut for it,
    ///      with the penalty parameters of that moment.
    function _recordEpochDiff(uint256 epoch, uint256 agentId, bytes32 serviceHash) private {
        if (epochDiffRecorded[epoch][agentId][serviceHash] || policy.claimableAt(epoch)) return;
        epochDiffRecorded[epoch][agentId][serviceHash] = true;
        EpochDiff storage diff = _epochDiffs[epoch][agentId];
        _setEpochDiff(diff, diff.count + 1);
        emit EpochDiffRecorded(epoch, agentId, serviceHash, diff);
        policy.markPenalized(epoch, agentId);
    }

    function _setEpochDiff(EpochDiff storage diff, uint32 count) private {
        Effect memory e = _diffEffect(count);
        diff.count = count;
        diff.sellerCapBps = e.sellerCapBps;
        diff.captiveBuyerCapBps = e.captiveBuyerCapBps;
        diff.buyerCapBps = e.buyerCapBps;
    }

    function _diffEffect(uint32 diffs) private view returns (Effect memory) {
        if (diffs == 0) return VerificationEffects.neutral();
        uint256 penalty = uint256(diffs) * diffs * penaltyBpsPerDiffSq;
        if (penalty > BPS) penalty = BPS;
        uint16 cap = uint16(BPS - penalty);
        uint16 buyerCap = uint16(BPS - (penalty * diversifiedBuyerPenaltyShareBps) / BPS);
        return VerificationEffects.fault(cap, cap, buyerCap, 0);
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
        uint256 last = lastModelExpiry[agentId];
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
            diffChanges[agentId][serviceHash] += 1;
        }
        emit ModelServiceStatusChanged(
            agentId, serviceHash, service.modelHash, previous, current, epoch, service.validUntilEpoch
        );
        (uint32 same, uint32 diff) = _modelStatusAt(agentId, epoch);
        emit ModelStatusChanged(agentId, same, diff);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: CHECKS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Failing pools never block an audit; they only withhold credits.
    function _hasPoolPower(uint256 agentId, uint256 epoch) private view returns (bool) {
        try sellerPools.poolWeightAtEpoch(agentId, epoch) returns (uint256 weight) {
            return weight != 0;
        } catch {
            return false;
        }
    }

    /// @dev `known` is false for agents the identity registry cannot resolve, e.g. burned ones.
    function _agentOwner(uint256 agentId) private view returns (bool known, address owner) {
        try identityRegistry.ownerOf(agentId) returns (address agentOwner) {
            return (agentOwner != address(0), agentOwner);
        } catch {
            return (false, address(0));
        }
    }

    /// @dev Empty, or an `ipfs://` link of at most `MAX_EVIDENCE_URI_BYTES` with no spaces, control
    ///      characters, quotes, angle brackets, backslashes or backticks.
    function _validateEvidenceUri(string calldata evidenceUri) private pure {
        bytes calldata b = bytes(evidenceUri);
        uint256 length = b.length;
        if (length == 0) return;
        if (length <= 7 || length > MAX_EVIDENCE_URI_BYTES || bytes7(b[:7]) != bytes7("ipfs://")) {
            revert InvalidEvidenceUri();
        }
        for (uint256 i = 7; i < length; ++i) {
            bytes1 c = b[i];
            if (c <= 0x20 || c == 0x7f || c == '"' || c == "'" || c == "<" || c == ">" || c == "\\" || c == "`") {
                revert InvalidEvidenceUri();
            }
        }
    }
}
