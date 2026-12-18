// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Check bits of `AntseedKbfAuditsV2`: the statistical model tests a DIFF names.
library ModelCheckCodes {
    /// @notice The KBF questions: the seller's answers differ from the reference model's.
    uint8 internal constant CHECK_QUESTIONS = 0;
    /// @notice The randomness check (FLIPS): the seller's choices do not follow the model's pattern.
    uint8 internal constant CHECK_RANDOMNESS = 1;

    uint16 internal constant DIFF_QUESTIONS = uint16(1) << CHECK_QUESTIONS;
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
///         Reporters: reports, quorums and credit caps count payout addresses, not auditor keys, so
///         auditors that share a payout are one reporter and a later report of any of them replaces the
///         earlier one.
///
///         Checks: a DIFF names the model tests that flagged it (`checks`: the questions, the randomness
///         check or both). SAME and UNDETERMINED name none.
///
///         A DIFF is recorded once `requiredReports[DIFF]` distinct reporters flag the same check for the
///         same (agent, service, model) in the same epoch and report round: two reporters flagging
///         different checks record nothing. The service keeps the checks that confirmed its live DIFF
///         (`diffChecks`); another check confirmed later in the epoch is added to them. Recording the
///         first DIFF moves the round, so a later check needs two fresh reports in the new round, even
///         when the reports that confirmed the first check named it too. SAME and UNDETERMINED are
///         recorded once `requiredReports[verdict]` reporters report them (defaults: SAME 1, DIFF 2,
///         UNDETERMINED 2, so no single auditor replaces a live SAME with an inconclusive verdict).
///         Replacing a live DIFF requires `diffReplacementReports` (default 1, as in V1) `SAME`
///         reports: an `UNDETERMINED` never clears a live `DIFF`. A repeated report adds no support, so it records
///         again only when one report is enough. A round moves whenever the service's DIFF or
///         UNDETERMINED state moves, the owner clears the service, any auditor loses a role
///         (`revocationNonce`) or the owner swaps the auditor registry. SAME and DIFF are counted per
///         expiry epoch, so an agent's status sums only live verdicts.
///
///         Credits: a submission covering at least one staked agent (`poolWeightAtEpoch != 0`) earns
///         `creditsFor(modelHash)` credits (`creditsPerAudit`, default 1, or a per-model override in
///         `modelCreditsPerAudit`) through `rewards.credit` for the auditor's `payoutOfAt` recipient,
///         for at most `maxCreditsPerModelPerEpoch` credited audits per payout, model and epoch
///         (default 1). A rewards contract that refuses never blocks a verdict.
///
///         Effects: live SAMEs give the seller and buyers `min(same * bonusBpsPerSame, maxBonusBps)`.
///         Live DIFFs cut the seller by `diff^2 * penaltyBpsPerDiffSq`, at most 10,000 bps; buyers take
///         `buyerPenaltyShareBps` of the cut (all of it by default). Both apply together, and live
///         DIFFs also set `FLAG_FAULT`, which revokes every module's bonuses (KBF's own SAME bonus
///         included) only when the registry slot enables `canRevokeBonuses`. UNDETERMINED gives no
///         bonus and no cut.
contract AntseedKbfAuditsV2 is AntseedVerificationModuleBase {
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 internal constant MAX_CLEARS_PER_CALL = 64;
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
    uint16 internal constant MAX_BONUS_PER_SAME_BPS = 1_000;
    uint16 internal constant MAX_BONUS_BPS = 5_000;
    /// @notice How many check bits a DIFF may name: the questions (0) and the randomness check (1).
    uint8 public constant CHECK_COUNT = 2;
    uint16 internal constant ALL_CHECKS = ModelCheckCodes.DIFF_QUESTIONS | ModelCheckCodes.DIFF_RANDOMNESS;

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

    /// @param checks For a DIFF, the check bits that flagged it (at least one); 0 otherwise.
    struct ServiceResult {
        uint256 agentId;
        bytes32 serviceHash;
        ModelVerdict verdict;
        uint16 checks;
    }

    struct ExpiryCounts {
        uint32 same;
        uint32 diff;
    }

    /// @dev Distinct reporters behind each check of a report key.
    struct CheckCounts {
        uint128 questions;
        uint128 randomness;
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
    mapping(uint256 epoch => mapping(address payout => mapping(bytes32 modelHash => uint256 audits))) public
        creditedAudits;

    // ── effects ──
    uint16 public bonusBpsPerSame = 200;
    uint16 public maxBonusBps = 5_000;
    uint16 public penaltyBpsPerDiffSq = 400;
    uint16 public buyerPenaltyShareBps = 10_000;

    // Per report key (epoch, agent, service, model, round): reports per verdict and each reporter's
    // report. A reporter is the auditor's payout address in that epoch.
    mapping(bytes32 reportKey => mapping(ModelVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address reporter => ModelVerdict verdict)) private _reports;
    // Per report key: the checks each reporter's DIFF names, the reporters behind each check and the
    // check bits already recorded as a DIFF.
    mapping(bytes32 reportKey => mapping(address reporter => uint16 checks)) private _reportChecks;
    mapping(bytes32 reportKey => CheckCounts counts) private _checkCounts;
    mapping(bytes32 reportKey => uint16 checks) private _recordedChecks;

    // ── verdicts ──
    mapping(uint256 agentId => mapping(bytes32 serviceHash => ModelServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev The latest expiry any of the agent's SAME or DIFF verdicts ever had; 0 while it has none.
    mapping(uint256 agentId => uint64 expiry) private _lastModelExpiry;
    /// @dev How often the service's DIFF or UNDETERMINED state moved; part of its report round.
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 changes)) private _diffChanges;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) private _serviceClears;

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
    /// @param reporter The auditor's payout address, which the quorum counts. @param checks The check bits a
    ///        DIFF names (0 otherwise). @param round The service's report round.
    /// @param reports Distinct reporters of `verdict` this epoch and round; for a DIFF, behind its
    ///        best-supported check. @param required Reports `verdict` needs to be recorded (for a DIFF, per check).
    event ServiceAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        address reporter,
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

    /// @notice Safety limit on credited audits of one model per payout address and epoch.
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
        if (payout == address(0)) payout = msg.sender;
        uint256 nonce = _auditorRoundNonce();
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
                    || !_checksValid(result.verdict, result.checks)
            ) revert InvalidResults();
            if (i == 0 || result.agentId != previousAgent) {
                (skipAgent, stakedAgent) = _checkAgent(result.agentId, epoch, modelHash, payout);
                if (stakedAgent) anyStaked = true;
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            _report(result, modelHash, payout, epoch, nonce);
        }

        emit ModelAudited(modelHash, msg.sender, epoch, evidenceHash, evidenceUri, count);
        if (anyStaked) _creditAudit(epoch, modelHash, payout);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    /// @dev Live SAMEs and live DIFFs apply together: the SAME bonus and the DIFF cap, with
    ///      `FLAG_FAULT` set whenever a DIFF is live. The registry honours the flag only when KBF's
    ///      slot has `canRevokeBonuses`, and then it revokes every module's bonus, KBF's own included.
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = _lastModelExpiry[agentId];
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (uint32 same, uint32 diff) = _modelCountsAt(agentId, epoch);
        if (same == 0 && diff == 0) return VerificationEffects.neutral();
        uint256 bonus = uint256(same) * bonusBpsPerSame;
        uint256 maxBonus = maxBonusBps;
        if (bonus > maxBonus) bonus = maxBonus;
        if (diff == 0) {
            if (bonus == 0) return VerificationEffects.neutral();
            return VerificationEffects.symmetricBonus(uint16(bonus));
        }
        uint256 penalty = uint256(diff) * diff * penaltyBpsPerDiffSq;
        if (penalty > BPS) penalty = BPS;
        uint16 cap = uint16(BPS - penalty);
        uint16 buyerCap = uint16(BPS - (penalty * buyerPenaltyShareBps) / BPS);
        return Effect(cap, buyerCap, uint16(bonus), uint16(bonus), VerificationEffects.FLAG_FAULT);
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
    ///         service's DIFF or UNDETERMINED state moves, when the owner clears it, when any auditor
    ///         loses a role and when the owner swaps the auditor registry. It only ever grows.
    function reportRound(uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, _auditorRoundNonce());
    }

    /// @notice The report of `reporter` (an auditor's payout address) under `key`.
    function reportOf(bytes32 key, address reporter) external view returns (ModelVerdict) {
        return _reports[key][reporter];
    }

    /// @notice The checks the DIFF of `reporter` (an auditor's payout address) under `key` names (0 for
    ///         any other report).
    function reportChecksOf(bytes32 key, address reporter) external view returns (uint16) {
        return _reportChecks[key][reporter];
    }

    /// @notice Distinct reporters flagging check bit `checkBit` under `key`.
    function checkReports(bytes32 key, uint8 checkBit) external view returns (uint256) {
        if (checkBit >= CHECK_COUNT) revert InvalidValue();
        CheckCounts storage counts = _checkCounts[key];
        return checkBit == ModelCheckCodes.CHECK_QUESTIONS ? counts.questions : counts.randomness;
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
        (sameCount, diffCount) = _modelCountsAt(agentId, currentEpoch());
    }

    /// @notice Whether the agent has a live SAME and no live DIFF.
    function isModelVerified(uint256 agentId) external view returns (bool) {
        (uint32 same, uint32 diff) = modelStatus(agentId);
        return same > 0 && diff == 0;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS & CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _diffChanges[agentId][serviceHash] + _serviceClears[agentId][serviceHash] + nonce;
    }

    /// @dev A DIFF names at least one check and only known ones; any other verdict names none.
    function _checksValid(ModelVerdict verdict, uint16 checks) private pure returns (bool) {
        if (verdict != ModelVerdict.DIFF) return checks == 0;
        return checks != 0 && (checks & ~ALL_CHECKS) == 0;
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

    function _report(ServiceResult calldata result, bytes32 modelHash, address reporter, uint256 epoch, uint256 nonce)
        private
    {
        uint256 agentId = result.agentId;
        bytes32 serviceHash = result.serviceHash;
        ModelVerdict verdict = result.verdict;
        uint16 checks = result.checks;
        uint256 round = _round(agentId, serviceHash, nonce);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        bool addsSupport = _vote(key, reporter, verdict, checks);
        uint256 required = _requiredFor(verdict, agentId, serviceHash, epoch);

        uint16 confirmed;
        uint256 reports;
        if (verdict == ModelVerdict.DIFF) (confirmed, reports) = _confirmedChecks(key, checks, required);
        else reports = _reportCounts[key][verdict];
        emit ServiceAudited(
            agentId, serviceHash, msg.sender, reporter, modelHash, verdict, checks, round, reports, required
        );
        if (reports < required) return;
        if (verdict == ModelVerdict.DIFF) {
            uint16 recorded = _recordedChecks[key];
            if (confirmed & ~recorded == 0 && !addsSupport && required != 1) return;
            _recordedChecks[key] = recorded | confirmed;
        } else if (!addsSupport && required != 1) {
            return;
        }
        _record(agentId, serviceHash, modelHash, verdict, confirmed, epoch);
    }

    /// @dev Replaces the reporter's report under `key`; returns whether its verdict or checks changed.
    function _vote(bytes32 key, address reporter, ModelVerdict verdict, uint16 checks)
        private
        returns (bool addsSupport)
    {
        ModelVerdict previous = _reports[key][reporter];
        uint16 previousChecks = _reportChecks[key][reporter];
        if (previous != verdict) {
            if (previous != ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][reporter] = verdict;
            addsSupport = true;
        }
        if (previousChecks != checks) {
            CheckCounts storage counts = _checkCounts[key];
            counts.questions = _recountCheck(counts.questions, previousChecks, checks, ModelCheckCodes.DIFF_QUESTIONS);
            counts.randomness =
                _recountCheck(counts.randomness, previousChecks, checks, ModelCheckCodes.DIFF_RANDOMNESS);
            _reportChecks[key][reporter] = checks;
            addsSupport = true;
        }
    }

    /// @dev `count` after one reporter's checks move from `previous` to `current`, for the check `mask`.
    function _recountCheck(uint128 count, uint16 previous, uint16 current, uint16 mask) private pure returns (uint128) {
        bool had = previous & mask != 0;
        bool has = current & mask != 0;
        if (had == has) return count;
        return has ? count + 1 : count - 1;
    }

    /// @dev The bits of `checks` with at least `required` reporters, and the most reporters behind any of them.
    function _confirmedChecks(bytes32 key, uint16 checks, uint256 required)
        private
        view
        returns (uint16 confirmed, uint256 best)
    {
        CheckCounts storage counts = _checkCounts[key];
        if (checks & ModelCheckCodes.DIFF_QUESTIONS != 0) {
            best = counts.questions;
            if (best >= required) confirmed = ModelCheckCodes.DIFF_QUESTIONS;
        }
        if (checks & ModelCheckCodes.DIFF_RANDOMNESS != 0) {
            uint256 reports = counts.randomness;
            if (reports > best) best = reports;
            if (reports >= required) confirmed |= ModelCheckCodes.DIFF_RANDOMNESS;
        }
    }

    /// @dev Reporters `verdict` needs; clearing a live DIFF with SAME takes at least
    ///      `diffReplacementReports`.
    function _requiredFor(ModelVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 epoch)
        private
        view
        returns (uint256 required)
    {
        required = requiredReports[verdict];
        if (
            verdict == ModelVerdict.SAME && diffReplacementReports > required
                && _liveModel(_services[agentId][serviceHash], epoch) == ModelVerdict.DIFF
        ) required = diffReplacementReports;
    }

    /// @dev `creditsFor(modelHash)` credits per audit, for at most `maxCreditsPerModelPerEpoch`
    ///      credited audits per payout, model and epoch. A rewards contract that refuses never
    ///      blocks a verdict.
    function _creditAudit(uint256 epoch, bytes32 modelHash, address payout) private {
        if (creditedAudits[epoch][payout][modelHash] >= maxCreditsPerModelPerEpoch) return;
        uint256 requested = creditsFor(modelHash);
        if (requested == 0) return;
        uint256 credited;
        try rewards.credit(epoch, payout, requested) returns (uint256 granted) {
            credited = granted;
        } catch { }
        if (credited != 0) creditedAudits[epoch][payout][modelHash] += 1;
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
        _recount(agentId, service, verdict, validUntilEpoch);
        service.verdict = verdict;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntilEpoch;
        service.diffChecks = diffChecks;
        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        _emitModelChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Moves the service's count to its new verdict and expiry; UNDETERMINED is not counted.
    function _recount(uint256 agentId, ModelServiceStatus storage service, ModelVerdict verdict, uint64 validUntilEpoch)
        private
    {
        _uncount(agentId, service);
        if (verdict == ModelVerdict.UNDETERMINED) return;
        if (validUntilEpoch > _lastModelExpiry[agentId]) _lastModelExpiry[agentId] = validUntilEpoch;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntilEpoch];
        if (verdict == ModelVerdict.SAME) counts.same += 1;
        else counts.diff += 1;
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
        if (stored == ModelVerdict.NONE || stored == ModelVerdict.UNDETERMINED) return;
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
    function _modelCountsAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32) {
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
        // service's DIFF or UNDETERMINED state enters, exits, extends across epochs or adds
        // confirmed checks, whoever moved it.
        ModelVerdict current = service.verdict;
        bool roundMoves = previous == ModelVerdict.DIFF || current == ModelVerdict.DIFF
            || previous == ModelVerdict.UNDETERMINED || current == ModelVerdict.UNDETERMINED;
        if (roundMoves) _diffChanges[agentId][serviceHash] += 1;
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
        (uint32 same, uint32 diff) = _modelCountsAt(agentId, epoch);
        emit ModelStatusChanged(agentId, same, diff);
    }
}
