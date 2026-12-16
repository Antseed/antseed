// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Check bit indices for `AntseedKbfAuditsV2`: the model tests a DIFF names. Bits `0..2` are on from
///         deployment; bits `3..15` can be enabled with `setCheck` without redeployment.
library ModelCheckCodes {
    /// @notice The KBF questions: the seller's answers differ from the reference model's.
    uint8 internal constant CHECK_QUESTIONS = 0;
    /// @notice The token-count pre-check: the seller counts text in another tokenizer than the model's.
    uint8 internal constant CHECK_TOKENIZER = 1;
    /// @notice The randomness check (FLIPS): the seller's choices do not follow the model's pattern.
    uint8 internal constant CHECK_RANDOMNESS = 2;

    uint16 internal constant DIFF_QUESTIONS = uint16(1) << CHECK_QUESTIONS;
    uint16 internal constant DIFF_TOKENIZER = uint16(1) << CHECK_TOKENIZER;
    uint16 internal constant DIFF_RANDOMNESS = uint16(1) << CHECK_RANDOMNESS;
}

/// @notice KBF (Knowledge Boundary Fingerprinting) model audits, as a verification module that
///         owns its model verdicts.
///
///         Verdicts and submission rules follow `AntseedKbfAudits`: any auditor holding `ROLE_KBF`
///         may submit one model's sorted (agent, service) results for the current epoch. Unknown
///         agents and agents owned by the auditor or its payout recipient (`payoutOfAt`) are
///         skipped without reverting the batch.
///
///         Checks: a DIFF names the model tests that flagged it (`checks`, bits of `ModelCheckCodes`), and
///         only enabled ones (`enabledChecks`; the questions, the tokenizer and randomness from deployment).
///         SAME and UNDETERMINED name none. The owner turns a check on or off with `setCheck`; any change
///         bumps `configRound`, so reports made before it stop counting.
///
///         A DIFF is recorded once `requiredReports[DIFF]` distinct auditors flag the same check for the
///         same (agent, service, model) in the same epoch and report round: two auditors flagging
///         different checks record nothing. The service keeps the checks that confirmed its live DIFF
///         (`diffChecks`); another check confirmed later in the epoch is added to them. Recording the
///         first DIFF moves the round, so a later check needs two fresh reports in the new round, even
///         when the reports that confirmed the first check named it too. SAME and
///         UNDETERMINED are recorded once `requiredReports[verdict]` auditors report them (defaults: SAME 1,
///         DIFF 2, UNDETERMINED 2). Replacing a live DIFF requires `diffReplacementReports` (default 2)
///         `SAME` reports: an inconclusive `UNDETERMINED` never clears a live `DIFF`. A later report replaces the auditor's earlier one; a repeated report adds no
///         support, so it records again only when one report is enough. A round moves whenever the
///         service's DIFF state moves, the owner clears it or changes a check, or any auditor loses a role
///         (`revocationNonce`). SAME and DIFF are counted per expiry epoch, so an agent's status sums
///         only live verdicts.
///
///         Credits follow `AntseedKbfAudits`: a submission covering at least one staked agent
///         (`poolWeightAtEpoch != 0`) earns `creditsFor(modelHash)` credits (`creditsPerAudit`,
///         default 1, or a per-model override in `modelCreditsPerAudit`) through `rewards.credit`
///         for the auditor's `payoutOfAt` recipient, for at most `maxCreditsPerModelPerEpoch`
///         credited audits per auditor, model and epoch (default 1). A rewards contract that refuses
///         never blocks a verdict.
///
///         Effects: live DIFFs and live UNDETERMINEDs always flag a fault (clearing all bonuses
///         across modules) and cut the seller using a monotonic shared-base quadratic curve
///         (`penaltyBpsPerUndeterminedSq == 0` by default, so UNDETERMINED clears all bonuses with
///         no slash while DIFFs cut `diff^2 * penaltyBpsPerDiffSq`; setting
///         `penaltyBpsPerUndeterminedSq > 0` adds a quadratic slash on UNDETERMINED too). The
///         combined cut is clamped at 10,000 bps and buyers take `buyerPenaltyShareBps` of it (all
///         of it by default). When no DIFF or UNDETERMINED is live, live SAMEs give the seller and
///         buyers `min(same * bonusBpsPerSame, maxBonusBps)`.
contract AntseedKbfAuditsV2 is AntseedVerificationModuleBase {
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 internal constant MAX_CLEARS_PER_CALL = 64;
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
    uint16 internal constant MAX_BONUS_PER_SAME_BPS = 1_000;
    uint16 internal constant MAX_BONUS_BPS = 5_000;
    uint8 internal constant MAX_CHECKS = 16;

    enum ModelVerdict {
        NONE,
        SAME,
        DIFF,
        UNDETERMINED
    }

    /// @dev The latest verdict, the epoch it was given in, the epoch it stops counting in, when
    ///      the live verdict last changed, and the checks that confirmed a DIFF (0 otherwise).
    struct ModelServiceStatus {
        bytes32 modelHash;
        ModelVerdict verdict;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
        uint16 diffChecks;
    }

    /// @param checks For a DIFF, the enabled check bits that flagged it (at least one); 0 otherwise.
    struct ServiceResult {
        uint256 agentId;
        bytes32 serviceHash;
        ModelVerdict verdict;
        uint16 checks;
    }

    struct ExpiryCounts {
        uint32 same;
        uint32 diff;
        uint32 undetermined;
    }

    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 public immutable requiredRole;

    // ── checks ──
    /// @notice The check bits a DIFF may name.
    uint16 public enabledChecks;
    /// @notice Bumped on every check change; part of every report round.
    uint64 public configRound;

    // ── reports ──
    mapping(ModelVerdict verdict => uint8 reports) public requiredReports;
    uint8 public diffReplacementReports = 2;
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
    /// @notice Quadratic penalty per live UNDETERMINED service; 0 (default) applies no slash while
    ///         still clearing all bonuses via `FLAG_FAULT`.
    uint16 public penaltyBpsPerUndeterminedSq;

    // Per report key (epoch, agent, service, model, round): reports per verdict and each auditor's report.
    mapping(bytes32 reportKey => mapping(ModelVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address auditor => ModelVerdict verdict)) private _reports;
    // Per report key: the checks each auditor's DIFF names, 16 counters of 16 bits (distinct auditors
    // behind each check bit) and the check bits already recorded as a DIFF.
    mapping(bytes32 reportKey => mapping(address auditor => uint16 checks)) private _reportChecks;
    mapping(bytes32 reportKey => uint256 counters) private _checkCounters;
    mapping(bytes32 reportKey => uint16 checks) private _recordedChecks;

    // ── verdicts ──
    mapping(uint256 agentId => mapping(bytes32 serviceHash => ModelServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev The latest expiry any of the agent's SAME or DIFF verdicts ever had; 0 while it has none.
    mapping(uint256 agentId => uint64 expiry) private _lastModelExpiry;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 changes)) private _diffChanges;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) private _serviceClears;

    event CheckSet(uint8 indexed checkBit, bool enabled, uint64 configRound);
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
    event UndeterminedPenaltySet(uint16 penaltyBpsPerUndeterminedSq);
    event ModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount
    );
    /// @param checks The check bits a DIFF names (0 otherwise). @param round The service's report round.
    /// @param reports Distinct auditors of `verdict` this epoch and round; for a DIFF, behind its
    ///        best-supported check. @param required Reports `verdict` needs to be recorded (for a DIFF, per check).
    event ServiceAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint16 checks,
        uint256 round,
        uint256 reports,
        uint256 required
    );
    event AuditCredited(
        uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
    event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
    event ModelServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        ModelVerdict previous,
        ModelVerdict current,
        uint16 diffChecks,
        uint256 epoch,
        uint64 validUntilEpoch
    );
    event ModelStatusChanged(uint256 indexed agentId, uint32 sameCount, uint32 diffCount);
    event ModelServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears);

    error NotAuditor();
    error InvalidResults();
    error EpochChanged();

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
        requiredReports[ModelVerdict.UNDETERMINED] = 2;
        enabledChecks =
            ModelCheckCodes.DIFF_QUESTIONS | ModelCheckCodes.DIFF_TOKENIZER | ModelCheckCodes.DIFF_RANDOMNESS;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Turns check bit `checkBit` (`0..15`) on or off. A change bumps `configRound`, so reports made
    ///         before it stop counting; DIFFs already recorded keep their checks.
    function setCheck(uint8 checkBit, bool enabled) external onlyOwner {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        uint16 mask = uint16(1) << checkBit;
        if ((enabledChecks & mask != 0) == enabled) return;
        if (enabled) enabledChecks |= mask;
        else enabledChecks &= ~mask;
        uint64 nextRound = ++configRound;
        emit CheckSet(checkBit, enabled, nextRound);
    }

    function setRequiredReports(ModelVerdict verdict, uint8 reports) external onlyOwner {
        if (
            verdict == ModelVerdict.NONE || reports == 0
                || (verdict == ModelVerdict.UNDETERMINED && reports < 2 && penaltyBpsPerUndeterminedSq != 0)
        ) revert InvalidValue();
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

    /// @notice Default credits per audit when `modelCreditsPerAudit[modelHash]` is 0. Setting 0
    ///         limits credits to explicitly configured `modelCreditsPerAudit` entries.
    function setCreditsPerAudit(uint32 credits) external onlyOwner {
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

    /// @notice Applies to live effects at once.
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

    /// @notice Sets the quadratic penalty on live UNDETERMINED services (same curve, buyer share and
    ///         fault flag as DIFF). 0 (default) leaves UNDETERMINED neutral. Applies to live effects at
    ///         once; if raised from 0 while agents already hold live UNDETERMINED verdicts without an
    ///         active registry bit, call `verificationRegistry.syncActive(slot, agentId)`.
    function setUndeterminedPenalty(uint16 penaltyBpsPerUndeterminedSq_) external onlyOwner {
        if (
            penaltyBpsPerUndeterminedSq_ > BPS
                || (penaltyBpsPerUndeterminedSq_ != 0 && requiredReports[ModelVerdict.UNDETERMINED] < 2)
        ) revert InvalidValue();
        penaltyBpsPerUndeterminedSq = penaltyBpsPerUndeterminedSq_;
        emit UndeterminedPenaltySet(penaltyBpsPerUndeterminedSq_);
    }

    /// @notice Remediation for wrong model verdicts: resets each listed service of `agentId` and moves
    ///         its `reportRound`, so reports made before the clear stop counting.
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
        uint16 enabled = enabledChecks;
        for (uint256 i; i < count; ++i) {
            ServiceResult calldata result = serviceResults[i];
            if (
                result.serviceHash == bytes32(0) || result.verdict == ModelVerdict.NONE
                    || result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
                    || !_checksValid(result.verdict, result.checks, enabled)
            ) revert InvalidResults();
            if (i == 0 || result.agentId != previousAgent) {
                (skipAgent, stakedAgent) = _checkAgent(result.agentId, epoch, modelHash, payout);
                if (stakedAgent) anyStaked = true;
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            _report(result.agentId, result.serviceHash, modelHash, result.verdict, result.checks, epoch, nonce);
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
        (uint32 same, uint32 diff, uint32 undetermined) = _modelCountsAt(agentId, epoch);
        uint256 pDiff = penaltyBpsPerDiffSq;
        uint256 pUndet = penaltyBpsPerUndeterminedSq;
        if (diff != 0 || undetermined != 0) {
            uint256 total = uint256(diff) + undetermined;
            uint256 penalty;
            if (pUndet == 0) {
                penalty = uint256(diff) * diff * pDiff;
            } else if (pDiff >= pUndet) {
                penalty = total * total * pUndet + uint256(diff) * diff * (pDiff - pUndet);
            } else {
                penalty = total * total * pDiff + uint256(undetermined) * undetermined * (pUndet - pDiff);
            }
            return _penaltyEffect(penalty);
        }
        uint256 bonus = uint256(same) * bonusBpsPerSame;
        uint256 maxBonus = maxBonusBps;
        return VerificationEffects.symmetricBonus(uint16(bonus > maxBonus ? maxBonus : bonus));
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

    /// @notice The checks the DIFF of `auditor` under `key` names (0 for any other report).
    function reportChecksOf(bytes32 key, address auditor) external view returns (uint16) {
        return _reportChecks[key][auditor];
    }

    /// @notice Distinct auditors flagging check bit `checkBit` under `key`.
    function checkReports(bytes32 key, uint8 checkBit) external view returns (uint256) {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        return (_checkCounters[key] >> (16 * uint256(checkBit))) & 0xffff;
    }

    function checkEnabled(uint8 checkBit) external view returns (bool) {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        return enabledChecks & (uint16(1) << checkBit) != 0;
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
        (sameCount, diffCount,) = _modelCountsAt(agentId, currentEpoch());
    }

    /// @notice Live UNDETERMINED services of `agentId` in the current epoch.
    function undeterminedCount(uint256 agentId) public view returns (uint32) {
        if (_lastModelExpiry[agentId] == 0) return 0;
        (,, uint32 undetermined) = _modelCountsAt(agentId, currentEpoch());
        return undetermined;
    }

    function isModelVerified(uint256 agentId) external view returns (bool) {
        if (_lastModelExpiry[agentId] == 0) return false;
        (uint32 same, uint32 diff, uint32 undetermined) = _modelCountsAt(agentId, currentEpoch());
        return same > 0 && diff == 0 && undetermined == 0;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS & CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _diffChanges[agentId][serviceHash] + _serviceClears[agentId][serviceHash] + configRound + nonce;
    }

    /// @dev A DIFF names at least one check and only enabled ones; any other verdict names none.
    function _checksValid(ModelVerdict verdict, uint16 checks, uint16 enabled) private pure returns (bool) {
        if (verdict != ModelVerdict.DIFF) return checks == 0;
        return checks != 0 && checks & ~enabled == 0;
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
        if (owner == msg.sender || owner == payout) {
            emit SelfAuditSkipped(agentId, modelHash);
            return (true, false);
        }
        staked = VerificationLib.poolWeight(sellerPools, agentId, epoch) != 0;
    }

    function _report(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint16 checks,
        uint256 epoch,
        uint256 nonce
    ) private {
        uint256 round = _round(agentId, serviceHash, nonce);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        bool addsSupport = _vote(key, verdict, checks);
        uint256 required = _requiredFor(verdict, agentId, serviceHash, epoch);

        if (verdict == ModelVerdict.DIFF) {
            (uint16 confirmed, uint256 best) = _confirmedChecks(_checkCounters[key], checks, required);
            emit ServiceAudited(agentId, serviceHash, msg.sender, modelHash, verdict, checks, round, best, required);
            if (confirmed == 0) return;
            uint16 recorded = _recordedChecks[key];
            if (confirmed & ~recorded == 0 && !addsSupport && required != 1) return;
            _recordedChecks[key] = recorded | confirmed;
            _record(agentId, serviceHash, modelHash, verdict, confirmed, epoch);
            return;
        }

        uint256 reports = _reportCounts[key][verdict];
        emit ServiceAudited(agentId, serviceHash, msg.sender, modelHash, verdict, 0, round, reports, required);
        if (reports < required || (!addsSupport && required != 1)) return;

        _record(agentId, serviceHash, modelHash, verdict, 0, epoch);
    }

    /// @dev Replaces the auditor's report under `key`; returns whether its verdict or checks changed.
    function _vote(bytes32 key, ModelVerdict verdict, uint16 checks) private returns (bool addsSupport) {
        ModelVerdict previous = _reports[key][msg.sender];
        uint16 previousChecks = _reportChecks[key][msg.sender];
        if (previous != verdict) {
            if (previous != ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][msg.sender] = verdict;
            addsSupport = true;
        }
        if (previousChecks != checks) {
            _checkCounters[key] =
                _checkCounters[key] + _spreadBits(checks & ~previousChecks) - _spreadBits(previousChecks & ~checks);
            _reportChecks[key][msg.sender] = checks;
            addsSupport = true;
        }
    }

    /// @dev The bits of `checks` with at least `required` auditors, and the most auditors behind any of them.
    function _confirmedChecks(uint256 counters, uint16 checks, uint256 required)
        private
        pure
        returns (uint16 confirmed, uint256 best)
    {
        for (uint256 b; b < MAX_CHECKS; ++b) {
            uint16 mask = uint16(1 << b);
            if (checks & mask == 0) continue;
            uint256 reports = (counters >> (16 * b)) & 0xffff;
            if (reports > best) best = reports;
            if (reports >= required) confirmed |= mask;
        }
    }

    function _spreadBits(uint256 flags) private pure returns (uint256 spread) {
        for (uint256 b; b < MAX_CHECKS; ++b) {
            if (flags & (1 << b) != 0) spread |= uint256(1) << (16 * b);
        }
    }

    /// @dev Auditors `verdict` needs; clearing a live DIFF (or a live penalized UNDETERMINED) with
    ///      SAME takes at least `diffReplacementReports`.
    function _requiredFor(ModelVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 epoch)
        private
        view
        returns (uint256 required)
    {
        required = requiredReports[verdict];
        ModelVerdict live = _liveModel(_services[agentId][serviceHash], epoch);
        bool replacingPenalty = verdict == ModelVerdict.SAME
            && (live == ModelVerdict.DIFF
                || (penaltyBpsPerUndeterminedSq != 0 && live == ModelVerdict.UNDETERMINED));
        if (replacingPenalty && diffReplacementReports > required) required = diffReplacementReports;
    }

    /// @dev `creditsFor(modelHash)` credits per audit, for at most `maxCreditsPerModelPerEpoch`
    ///      credited audits per auditor, model and epoch. A rewards contract that refuses never
    ///      blocks a verdict.
    function _creditAudit(uint256 epoch, bytes32 modelHash, address payout) private {
        if (creditedAudits[epoch][msg.sender][modelHash] >= maxCreditsPerModelPerEpoch) return;
        uint256 requested = creditsFor(modelHash);
        if (requested == 0) return;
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

    /// @param checks For a DIFF, the checks just confirmed; a live DIFF of this epoch keeps its earlier ones too.
    function _record(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint16 checks,
        uint256 epoch
    ) private {
        ModelServiceStatus storage service = _services[agentId][serviceHash];
        // An inconclusive UNDETERMINED verdict can never clear a live DIFF (even across a model change).
        if (verdict == ModelVerdict.UNDETERMINED && _liveModel(service, epoch) == ModelVerdict.DIFF) return;
        if (service.modelHash != modelHash) {
            if (service.modelHash != bytes32(0)) _resetService(agentId, serviceHash, service, epoch);
            service.modelHash = modelHash;
        }
        uint64 validUntilEpoch = uint64(epoch + validityEpochs);
        ModelVerdict previous = _liveModel(service, epoch);
        uint16 diffChecks = checks;
        if (verdict == ModelVerdict.DIFF && previous == ModelVerdict.DIFF && service.epoch == epoch) {
            diffChecks |= service.diffChecks;
        }
        // The same verdict again in the same epoch, counting as long and on the same checks, changes nothing.
        if (
            service.verdict == verdict && service.epoch == epoch && service.validUntilEpoch == validUntilEpoch
                && service.diffChecks == diffChecks
        ) return;
        uint64 previousEpoch = service.epoch;
        uint64 previousValidUntil = service.validUntilEpoch;
        uint16 previousChecks = service.diffChecks;
        _recount(agentId, service, verdict, validUntilEpoch);
        service.verdict = verdict;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntilEpoch;
        service.diffChecks = diffChecks;
        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        else if (previousEpoch == epoch && previousValidUntil == validUntilEpoch && previousChecks == diffChecks) {
            return;
        }
        _emitModelChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Moves the service's count to its new verdict and expiry, and marks the agent active in the
    ///      verification registry whenever the new verdict can affect settlement multipliers.
    function _recount(uint256 agentId, ModelServiceStatus storage service, ModelVerdict verdict, uint64 validUntilEpoch)
        private
    {
        _uncount(agentId, service);
        if (validUntilEpoch > _lastModelExpiry[agentId]) _lastModelExpiry[agentId] = validUntilEpoch;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntilEpoch];
        if (verdict == ModelVerdict.SAME) counts.same += 1;
        else if (verdict == ModelVerdict.DIFF) counts.diff += 1;
        else counts.undetermined += 1;
        verificationRegistry.markActive(agentId);
    }

    function _penaltyEffect(uint256 penalty) private view returns (Effect memory) {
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
        service.diffChecks = 0;
        service.updatedAt = uint64(block.timestamp);
        if (previous != ModelVerdict.NONE) _emitModelChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Removes the service's stored verdict from the counter of the epoch it stops counting in.
    function _uncount(uint256 agentId, ModelServiceStatus storage service) private {
        ModelVerdict stored = service.verdict;
        if (stored == ModelVerdict.NONE) return;
        ExpiryCounts storage counts = _expiryCounts[agentId][service.validUntilEpoch];
        if (stored == ModelVerdict.SAME) counts.same -= 1;
        else if (stored == ModelVerdict.DIFF) counts.diff -= 1;
        else counts.undetermined -= 1;
    }

    function _liveModel(ModelServiceStatus storage service, uint256 epoch) private view returns (ModelVerdict) {
        ModelVerdict stored = service.verdict;
        if (stored == ModelVerdict.NONE || epoch >= service.validUntilEpoch) return ModelVerdict.NONE;
        return stored;
    }

    /// @dev Sums the counters of the verdicts still live in `epoch`, up to the agent's latest expiry
    ///      (never more than `MAX_VALIDITY_EPOCHS` ahead), saturating at uint32.
    function _modelCountsAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32, uint32) {
        uint256 same;
        uint256 diff;
        uint256 undetermined;
        uint256 last = _lastModelExpiry[agentId];
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = _expiryCounts[agentId][until];
            same += counts.same;
            diff += counts.diff;
            undetermined += counts.undetermined;
        }
        return (
            uint32(same > type(uint32).max ? type(uint32).max : same),
            uint32(diff > type(uint32).max ? type(uint32).max : diff),
            uint32(undetermined > type(uint32).max ? type(uint32).max : undetermined)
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
        // service's DIFF or UNDETERMINED state enters, exits, extends across epochs or adds
        // confirmed checks, whoever moved it.
        ModelVerdict current = service.verdict;
        bool penaltyMoved = previous == ModelVerdict.DIFF || current == ModelVerdict.DIFF
            || previous == ModelVerdict.UNDETERMINED || current == ModelVerdict.UNDETERMINED;
        if (penaltyMoved) {
            _diffChanges[agentId][serviceHash] += 1;
        }
        emit ModelServiceStatusChanged(
            agentId,
            serviceHash,
            service.modelHash,
            previous,
            current,
            service.diffChecks,
            epoch,
            service.validUntilEpoch
        );
        (uint32 same, uint32 diff,) = _modelCountsAt(agentId, epoch);
        emit ModelStatusChanged(agentId, same, diff);
    }
}
