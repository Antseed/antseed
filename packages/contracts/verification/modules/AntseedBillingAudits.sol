// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Check bit indices and flag masks for `AntseedBillingAudits`. Bits `0..5` are pre-assigned;
///         bits `6..15` can be enabled with `setCheck` without redeployment.
library BillingCodes {
    uint8 internal constant CHECK_INPUT_OVERBILL = 0;
    uint8 internal constant CHECK_OUTPUT_OVERBILL = 1;
    uint8 internal constant CHECK_IMPOSSIBLE_CACHE = 2;
    /// @notice Payment above signed usage (e.g. `PAID_ABOVE_USAGE`); starts observe-only (penalty 0).
    uint8 internal constant CHECK_CLAIM_OVERCHARGE = 3;
    /// @notice Advertised price excessively above reference pricing on a high-usage model: off-chain
    ///         auditors evaluate models above the >10% usage threshold against market reference caps
    ///         and submit confirmed `FAULT`s with signed offer + reference snapshot evidence.
    uint8 internal constant CHECK_EXCESSIVE_PRICE = 4;
    /// @notice The token-count pre-check: the seller's signed input-token differences disagree with
    ///         the model's tokenizer across corroborated rounds.
    uint8 internal constant CHECK_TOKENIZER = 5;

    uint16 internal constant FAULT_INPUT_OVERBILL = uint16(1) << CHECK_INPUT_OVERBILL;
    uint16 internal constant FAULT_OUTPUT_OVERBILL = uint16(1) << CHECK_OUTPUT_OVERBILL;
    uint16 internal constant FAULT_IMPOSSIBLE_CACHE = uint16(1) << CHECK_IMPOSSIBLE_CACHE;
    uint16 internal constant FAULT_CLAIM_OVERCHARGE = uint16(1) << CHECK_CLAIM_OVERCHARGE;
    uint16 internal constant FAULT_EXCESSIVE_PRICE = uint16(1) << CHECK_EXCESSIVE_PRICE;
    uint16 internal constant FAULT_TOKENIZER = uint16(1) << CHECK_TOKENIZER;
}

/// @notice Billing integrity audits, as a penalty-only verification module that owns its verdicts.
///         It answers "does this seller bill truthfully and price within bounds?", apart from model
///         audits (KBF), which answer "does this seller serve the genuine model?".
///
///         Checks: up to 16 billing check bits (`0..15`). The owner sets each one's `CheckConfig`:
///         whether it is enabled, and the penalty one confirmed fault of it costs (`penaltyBps`).
///         Defaults: input overbill 10%, output overbill 50%, impossible cache 50%, claim overcharge
///         0%, excessive price 50% and tokenizer mismatch 50%. A check with penalty 0 is observe-only: its confirmed findings
///         are recorded and emitted, but never overwrite a `CLEAN` verdict, never set `FLAG_FAULT`,
///         never cut anything and never mark the agent active. Auditors may attach observe-only bits
///         to `CLEAN`, `UNDETERMINED` or `FAULT` results. A new check can start observe-only and get a
///         penalty later, without redeployment.
///
///         Verdicts and submission rules: any auditor holding `ROLE_BILLING` may submit one model's
///         sorted `(agent, service)` results while `verificationRegistry.isAuditWindowOpen(epoch)`
///         is open (the current epoch, or the previous epoch during `graceSeconds`). Unknown agents
///         and agents owned by the auditor or its `payoutOfAt` recipient are skipped without
///         reverting the batch. Votes are counted per auditor (`msg.sender`). A `CLEAN` or `UNDETERMINED`
///         verdict records once `requiredCleanReports` or `requiredUndeterminedReports` auditors
///         report it (default 1). A check bit, observe-only or not, confirms once
///         `requiredFaultReports` distinct auditors (default 2) back that same bit in the same
///         `(epoch, agent, service, model, round)`: two auditors flagging different checks confirm
///         neither. Replacing a live `FAULT` requires `faultReplacementReports` (default 2) `CLEAN`
///         reports: an inconclusive `UNDETERMINED` never clears a live `FAULT`. A
///         non-FAULT report about the grace epoch never replaces a live status from a newer epoch;
///         a confirmed grace-epoch `FAULT` overrides a pre-fault `CLEAN` or `UNDETERMINED` from the
///         new epoch and upgrades any milder newer `FAULT` unless an earlier-epoch `FAULT` was
///         already cleared in the new epoch. A live `FAULT` never downgrades its penalty or expiry
///         on subsequent faults. A round moves
///         whenever a service enters, escalates, extends or leaves a fault, when the owner clears it,
///         when any check's config changes (`configRound`), or when any auditor loses a role
///         (`revocationNonceAt`).
///
///         Effects: a confirmed `FAULT` stores the highest penalty among its confirmed checks, frozen
///         at confirmation: a later config change never alters it. While live, faults cut seller and
///         buyer symmetrically by the sum of the agent's faulted services' penalties, capped at
///         10,000 (matching the verification registry's `buyer <= seller` invariant), and set
///         `FLAG_FAULT`. Clean or observe-only agents are never marked active and cost settlements
///         nothing.
///
///         Credits follow `AntseedKbfAuditsV2`: a submission covering at least one staked agent
///         (`poolWeightAtEpoch != 0`) earns `creditsFor(modelHash)` through `rewards.credit` for the
///         auditor's `payoutOfAt` recipient, up to `maxCreditsPerModelPerEpoch` per `(epoch, auditor,
///         model)`. A rewards contract that refuses never blocks a verdict.
contract AntseedBillingAudits is AntseedVerificationModuleBase {
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 internal constant MAX_CLEARS_PER_CALL = 64;
    uint8 public constant MAX_CHECKS = 16;
    /// @notice A verdict about the grace epoch must still be live when it lands.
    uint8 public constant MIN_VALIDITY_EPOCHS = 2;
    /// @notice Most epochs a billing verdict can count for, including the one it was given in.
    ///         Bounds `liveEffect` to at most this many counter reads.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
    uint8 public constant MAX_REQUIRED_REPORTS = 5;

    enum BillingVerdict {
        NONE,
        CLEAN,
        FAULT,
        UNDETERMINED
    }

    /// @param enabled Whether auditors may submit the check bit.
    /// @param penaltyBps Cut one confirmed fault of this check costs while live (0..10,000). 0 makes the
    ///        check observe-only; a disabled check always has 0.
    struct CheckConfig {
        bool enabled;
        uint16 penaltyBps;
    }

    /// @param faultFlags For `FAULT`: non-zero mask of enabled check bits. For `CLEAN` /
    ///        `UNDETERMINED`: 0 or a mask of observe-only check bits.
    struct ServiceBillingResult {
        uint256 agentId;
        bytes32 serviceHash;
        BillingVerdict verdict;
        uint16 faultFlags;
    }

    /// @dev Two storage slots: `modelHash`, then everything else (31 bytes).
    /// @param penaltyBps For a `FAULT`: the highest penalty among its confirmed checks, frozen when
    ///        it was confirmed; 0 otherwise.
    struct BillingServiceStatus {
        bytes32 modelHash;
        BillingVerdict verdict;
        uint16 penaltyBps;
        uint16 faultFlags;
        uint16 observedFlags;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    /// @param penaltyBps Sum of the frozen penalties of the `fault` services.
    struct ExpiryCounts {
        uint32 clean;
        uint32 fault;
        uint32 penaltyBps;
    }

    struct Report {
        BillingVerdict verdict;
        uint16 faultFlags;
    }

    struct Round {
        mapping(BillingVerdict verdict => uint256 reports) counts;
        mapping(address auditor => Report report) reports;
        /// @dev 16 counters of 16 bits: distinct auditors behind each check bit.
        uint256 faultBits;
        /// @dev Bit `verdict` is set once that non-FAULT verdict was recorded from this round.
        uint8 recordedVerdicts;
        /// @dev Check bits already confirmed from this round.
        uint16 recordedFlags;
    }

    /// @param penaltyBps Highest penalty among the confirmed penalizing check bits.
    struct FlagEvaluation {
        uint16 confirmedPenalizing;
        uint16 penaltyBps;
        uint16 confirmedObserved;
        uint256 bestReports;
    }

    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 public immutable requiredRole;

    // ── report & check configuration (packed into one slot) ──
    uint8 public requiredCleanReports = 1;
    uint8 public requiredUndeterminedReports = 1;
    /// @notice Distinct auditors needed behind the same check bit, for every check.
    uint8 public requiredFaultReports = 2;
    uint8 public faultReplacementReports = 2;
    uint8 public validityEpochs = 2;
    /// @notice Bitmask of enabled check bits.
    uint16 public enabledChecks;
    /// @notice Bitmask of enabled check bits with penalty 0 (observe-only).
    uint16 public observeChecks;
    /// @notice Bumped whenever any check's config changes, starting a fresh report round.
    uint64 public configRound;

    uint16[16] private _checkPenaltyBps;

    // ── credits (mirrors AntseedKbfAuditsV2) ──
    uint32 public maxCreditsPerModelPerEpoch = 1;
    uint32 public creditsPerAudit = 1;
    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    mapping(uint256 epoch => mapping(address auditor => mapping(bytes32 modelHash => uint256 audits))) public
        creditedAudits;

    // ── rounds & verdicts ──
    mapping(bytes32 reportKey => Round round) private _rounds;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => BillingServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev Latest expiry any of the agent's CLEAN or penalizing FAULT verdicts ever had; 0 while none.
    mapping(uint256 agentId => uint64 expiry) private _lastExpiry;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 nonce)) private _roundNonce;
    /// @dev Latest epoch in which a `CLEAN` verdict cleared a live `FAULT`; prevents an earlier
    ///      grace-epoch `FAULT` from resurrecting after remediation while allowing a grace-epoch
    ///      `FAULT` to override a pre-fault `CLEAN` or `UNDETERMINED` from the new epoch.
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint64 epoch)) private _faultClearedEpoch;
    /// @dev Earliest epoch contributing to the service's current live `FAULT`; 0 when none.
    ///      Preserved across cross-epoch fault merges so clearing a merged `(E, E+1)` fault in
    ///      `E+1` records `_faultClearedEpoch` and blocks a stale grace-epoch `E` fault, while
    ///      clearing an `E+1`-only fault still allows grace-epoch `E` faults to land.
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint64 epoch)) private _faultOriginEpoch;

    event ReportParamsSet(
        uint8 requiredCleanReports,
        uint8 requiredUndeterminedReports,
        uint8 requiredFaultReports,
        uint8 faultReplacementReports,
        uint8 validityEpochs
    );
    event CheckConfigSet(uint8 indexed checkBit, CheckConfig config, uint64 configRound);
    event MaxCreditsPerModelPerEpochSet(uint32 maxCredits);
    event CreditsPerAuditSet(uint32 credits);
    /// @param credits Credits an audit of `modelHash` earns; 0 means it earns `creditsPerAudit`.
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event BillingModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount
    );
    /// @param reports Distinct auditors behind `verdict` (for `FAULT`: behind the highest-progress
    ///        check bit in `faultFlags`) this epoch and round.
    /// @param required Reports needed to confirm.
    event ServiceBillingAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        bytes32 modelHash,
        BillingVerdict verdict,
        uint16 faultFlags,
        uint256 round,
        uint256 reports,
        uint256 required
    );
    event BillingCheckObserved(
        uint256 indexed epoch,
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        uint16 observedFlags
    );
    event BillingServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        BillingVerdict verdict,
        BillingVerdict previous,
        uint16 penaltyBps,
        uint16 faultFlags,
        uint64 validUntilEpoch
    );
    event BillingServiceCleared(
        uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 roundNonce
    );
    event AuditCredited(
        uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
    event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash);

    error NotAuditor();
    error InvalidResults();
    error EpochClosed();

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
        requiredRole = IAntseedAuditorRegistry(auditorRegistry_).ROLE_BILLING();

        _setCheckBit(BillingCodes.CHECK_INPUT_OVERBILL, CheckConfig({ enabled: true, penaltyBps: 1_000 }));
        _setCheckBit(BillingCodes.CHECK_OUTPUT_OVERBILL, CheckConfig({ enabled: true, penaltyBps: 5_000 }));
        _setCheckBit(BillingCodes.CHECK_IMPOSSIBLE_CACHE, CheckConfig({ enabled: true, penaltyBps: 5_000 }));
        _setCheckBit(BillingCodes.CHECK_CLAIM_OVERCHARGE, CheckConfig({ enabled: true, penaltyBps: 0 }));
        _setCheckBit(BillingCodes.CHECK_EXCESSIVE_PRICE, CheckConfig({ enabled: true, penaltyBps: 5_000 }));
        _setCheckBit(BillingCodes.CHECK_TOKENIZER, CheckConfig({ enabled: true, penaltyBps: 5_000 }));
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setReportParams(
        uint8 requiredCleanReports_,
        uint8 requiredUndeterminedReports_,
        uint8 requiredFaultReports_,
        uint8 faultReplacementReports_,
        uint8 validityEpochs_
    ) external onlyOwner {
        if (
            !_reportsOk(requiredCleanReports_) || !_reportsOk(requiredUndeterminedReports_)
                || !_reportsOk(requiredFaultReports_) || !_reportsOk(faultReplacementReports_)
                || validityEpochs_ < MIN_VALIDITY_EPOCHS || validityEpochs_ > MAX_VALIDITY_EPOCHS
        ) revert InvalidValue();
        requiredCleanReports = requiredCleanReports_;
        requiredUndeterminedReports = requiredUndeterminedReports_;
        requiredFaultReports = requiredFaultReports_;
        faultReplacementReports = faultReplacementReports_;
        validityEpochs = validityEpochs_;
        emit ReportParamsSet(
            requiredCleanReports_,
            requiredUndeterminedReports_,
            requiredFaultReports_,
            faultReplacementReports_,
            validityEpochs_
        );
    }

    /// @notice Sets check bit `checkBit` (`0..15`). Any change bumps `configRound`, starting a fresh
    ///         report round so pending votes never count under another config. Faults already
    ///         recorded keep their frozen penalty.
    function setCheck(uint8 checkBit, CheckConfig calldata config) external onlyOwner {
        if (!_applyCheck(checkBit, config)) return;
        uint64 nextRound = ++configRound;
        emit CheckConfigSet(checkBit, config, nextRound);
    }

    /// @notice Batch version of `setCheck`; bumps `configRound` at most once if anything changed.
    function setChecks(uint8[] calldata checkBits, CheckConfig[] calldata configs) external onlyOwner {
        uint256 count = checkBits.length;
        if (count == 0 || count != configs.length || count > MAX_CHECKS) revert InvalidValue();
        bool changed;
        for (uint256 i; i < count; ++i) {
            if (_applyCheck(checkBits[i], configs[i])) changed = true;
        }
        if (!changed) return;
        uint64 nextRound = ++configRound;
        for (uint256 i; i < count; ++i) {
            emit CheckConfigSet(checkBits[i], configs[i], nextRound);
        }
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

    /// @notice Remediation for wrong billing verdicts: resets each listed service of `agentId` and
    ///         moves its `reportRound`, so reports made before the clear stop counting.
    function clearBillingServiceStatuses(uint256 agentId, bytes32[] calldata serviceHashes) external onlyOwner {
        uint256 count = serviceHashes.length;
        if (count == 0 || count > MAX_CLEARS_PER_CALL) revert InvalidValue();
        uint256 epoch = currentEpoch();
        for (uint256 i; i < count; ++i) {
            bytes32 serviceHash = serviceHashes[i];
            _resetService(agentId, serviceHash, epoch);
            uint256 nextNonce = ++_roundNonce[agentId][serviceHash];
            emit BillingServiceCleared(agentId, serviceHash, epoch, nextNonce);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Billing results of one model's services, sorted by `(agentId, serviceHash)`, about
    ///         the current epoch or the previous epoch during `graceSeconds`.
    function submitBillingAudit(
        uint256 auditedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceBillingResult[] calldata serviceResults
    ) external {
        uint256 nowEpoch = currentEpoch();
        if (!verificationRegistry.isAuditWindowOpen(auditedEpoch)) revert EpochClosed();
        if (!auditorRegistry.canActAt(msg.sender, auditedEpoch, requiredRole)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        VerificationLib.validateUri(evidenceUri, MAX_EVIDENCE_URI_BYTES);
        uint256 count = serviceResults.length;
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();

        address payout = auditorRegistry.payoutOfAt(msg.sender, auditedEpoch);
        address nowPayout = auditedEpoch == nowEpoch ? payout : auditorRegistry.payoutOfAt(msg.sender, nowEpoch);
        uint256 nonce = auditorRegistry.revocationNonceAt(auditedEpoch);
        uint16 enabled = enabledChecks;
        uint16 observe = observeChecks;
        bool anyStaked;
        bool skipAgent;
        bool stakedAgent;
        uint256 previousAgent;
        bytes32 previousService;

        for (uint256 i; i < count; ++i) {
            ServiceBillingResult calldata result = serviceResults[i];
            if (
                result.serviceHash == bytes32(0) || result.verdict == BillingVerdict.NONE
                    || result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            if (result.verdict == BillingVerdict.FAULT) {
                if (result.faultFlags == 0 || result.faultFlags & ~enabled != 0) revert InvalidResults();
            } else if (result.faultFlags & ~observe != 0) {
                revert InvalidResults();
            }
            if (i == 0 || result.agentId != previousAgent) {
                (skipAgent, stakedAgent) = _checkAgent(result.agentId, auditedEpoch, modelHash, payout, nowPayout);
                if (stakedAgent) anyStaked = true;
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            _report(result, auditedEpoch, nowEpoch, modelHash, nonce, observe);
        }

        emit BillingModelAudited(modelHash, msg.sender, auditedEpoch, evidenceHash, evidenceUri, count);
        if (anyStaked) _creditAudit(auditedEpoch, modelHash, payout);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    /// @dev Reads at most `MAX_VALIDITY_EPOCHS` expiry buckets.
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = _lastExpiry[agentId];
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (, uint32 faults, uint16 penalty) = _statusAt(agentId, epoch);
        if (faults == 0) return VerificationEffects.neutral();
        uint16 cap = uint16(BPS - penalty);
        return VerificationEffects.fault(cap, cap, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function checkConfig(uint8 checkBit) external view returns (CheckConfig memory) {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        uint16 mask = uint16(1) << checkBit;
        return CheckConfig({ enabled: enabledChecks & mask != 0, penaltyBps: _checkPenaltyBps[checkBit] });
    }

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

    /// @notice The service's current report round: only reports made in it count.
    function reportRound(uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonce());
    }

    /// @notice The report round of reports about `epoch`, under that epoch's roster.
    function reportRoundAt(uint256 epoch, uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonceAt(epoch));
    }

    function reportOf(bytes32 key, address auditor) external view returns (BillingVerdict verdict, uint16 faultFlags) {
        Report storage r = _rounds[key].reports[auditor];
        return (r.verdict, r.faultFlags);
    }

    function reportCount(bytes32 key, BillingVerdict verdict) external view returns (uint256) {
        return _rounds[key].counts[verdict];
    }

    function faultFlagCount(bytes32 key, uint8 checkBit) external view returns (uint256) {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        return (_rounds[key].faultBits >> (16 * uint256(checkBit))) & 0xffff;
    }

    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (BillingServiceStatus memory) {
        return _services[agentId][serviceHash];
    }

    function liveBillingVerdict(uint256 agentId, bytes32 serviceHash) external view returns (BillingVerdict) {
        return _liveVerdict(_services[agentId][serviceHash], currentEpoch());
    }

    /// @return cleanCount Live `CLEAN` services.
    /// @return faultCount Live `FAULT` services.
    /// @return penaltyBps Live cut: the sum of the live faults' frozen penalties, capped at 10,000.
    function agentBillingStatus(uint256 agentId)
        public
        view
        returns (uint32 cleanCount, uint32 faultCount, uint16 penaltyBps)
    {
        if (_lastExpiry[agentId] == 0) return (0, 0, 0);
        return _statusAt(agentId, currentEpoch());
    }

    function isBillingClean(uint256 agentId) external view returns (bool) {
        (uint32 clean, uint32 faults,) = agentBillingStatus(agentId);
        return clean > 0 && faults == 0;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS & CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _roundNonce[agentId][serviceHash] + configRound + nonce;
    }

    function _checkAgent(uint256 agentId, uint256 epoch, bytes32 modelHash, address payout, address nowPayout)
        private
        returns (bool skip, bool staked)
    {
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) {
            emit UnknownAgentSkipped(agentId, modelHash);
            return (true, false);
        }
        if (owner == msg.sender || owner == payout || owner == nowPayout) {
            emit SelfAuditSkipped(agentId, modelHash);
            return (true, false);
        }
        staked = VerificationLib.poolWeight(sellerPools, agentId, epoch) != 0;
    }

    function _report(
        ServiceBillingResult calldata result,
        uint256 epoch,
        uint256 nowEpoch,
        bytes32 modelHash,
        uint256 nonce,
        uint16 observeMask
    ) private {
        uint256 agentId = result.agentId;
        bytes32 serviceHash = result.serviceHash;
        BillingVerdict verdict = result.verdict;
        uint16 flags = result.faultFlags;

        uint256 roundNo = _round(agentId, serviceHash, nonce);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, roundNo);
        Round storage r = _rounds[key];
        (bool addsVerdictSupport, bool addsFlagSupport) = _vote(r, msg.sender, verdict, flags);

        FlagEvaluation memory ev;
        if (flags != 0) {
            ev = _evaluateFlags(r.faultBits, flags);
            uint16 newObserved = ev.confirmedObserved & ~r.recordedFlags;
            if (newObserved != 0) {
                r.recordedFlags |= newObserved;
                _recordObserved(agentId, serviceHash, modelHash, epoch, newObserved);
            }
        }

        if (verdict == BillingVerdict.FAULT) {
            emit ServiceBillingAudited(
                agentId, serviceHash, msg.sender, modelHash, verdict, flags, roundNo, ev.bestReports, requiredFaultReports
            );
            if (ev.confirmedPenalizing == 0) return;
            uint16 newPenalizing = ev.confirmedPenalizing & ~r.recordedFlags;
            if (!addsFlagSupport && newPenalizing == 0) return;
            r.recordedFlags |= ev.confirmedPenalizing;
            _recordFault(
                agentId,
                serviceHash,
                modelHash,
                ev.confirmedPenalizing,
                ev.penaltyBps,
                r.recordedFlags & observeMask,
                epoch,
                nowEpoch
            );
            return;
        }

        uint256 reports = r.counts[verdict];
        uint256 required = _requiredNonFault(verdict, agentId, serviceHash, nowEpoch);
        emit ServiceBillingAudited(
            agentId, serviceHash, msg.sender, modelHash, verdict, flags, roundNo, reports, required
        );
        uint8 bit = uint8(1) << uint8(verdict);
        uint8 recorded = r.recordedVerdicts;
        if (reports < required || (!addsVerdictSupport && recorded & bit != 0)) return;
        r.recordedVerdicts = recorded | bit;
        _recordNonFault(agentId, serviceHash, modelHash, verdict, r.recordedFlags & observeMask, epoch, nowEpoch);
    }

    function _vote(Round storage r, address auditor, BillingVerdict verdict, uint16 flags)
        private
        returns (bool addsVerdictSupport, bool addsFlagSupport)
    {
        Report storage report = r.reports[auditor];
        BillingVerdict prevVerdict = report.verdict;
        uint16 prevFlags = report.faultFlags;
        addsVerdictSupport = prevVerdict != verdict;
        addsFlagSupport = prevFlags != flags;
        if (addsVerdictSupport) {
            if (prevVerdict != BillingVerdict.NONE) r.counts[prevVerdict] -= 1;
            r.counts[verdict] += 1;
            report.verdict = verdict;
        }
        if (addsFlagSupport) {
            r.faultBits = r.faultBits + _spreadBits(flags & ~prevFlags) - _spreadBits(prevFlags & ~flags);
            report.faultFlags = flags;
        }
    }

    /// @dev `bestReports`: distinct auditors behind the highest-progress penalizing bit in `flags`, or behind
    ///      the highest-progress observe-only bit when `flags` holds no penalizing bit.
    function _evaluateFlags(uint256 counters, uint16 flags) private view returns (FlagEvaluation memory ev) {
        uint256 required = requiredFaultReports;
        bool sawPenalizing;
        for (uint256 b; b < MAX_CHECKS; ++b) {
            uint16 mask = uint16(1 << b);
            if (flags & mask == 0) continue;
            uint16 penalty = _checkPenaltyBps[b];
            uint256 bitReports = (counters >> (16 * b)) & 0xffff;
            if (penalty != 0) {
                if (!sawPenalizing || bitReports > ev.bestReports) ev.bestReports = bitReports;
                sawPenalizing = true;
            } else if (!sawPenalizing && bitReports > ev.bestReports) {
                ev.bestReports = bitReports;
            }
            if (bitReports < required) continue;
            if (penalty == 0) {
                ev.confirmedObserved |= mask;
            } else {
                ev.confirmedPenalizing |= mask;
                if (penalty > ev.penaltyBps) ev.penaltyBps = penalty;
            }
        }
    }

    function _requiredNonFault(BillingVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 nowEpoch)
        private
        view
        returns (uint256 required)
    {
        required = verdict == BillingVerdict.CLEAN ? requiredCleanReports : requiredUndeterminedReports;
        if (
            verdict == BillingVerdict.CLEAN && faultReplacementReports > required
                && _liveVerdict(_services[agentId][serviceHash], nowEpoch) == BillingVerdict.FAULT
        ) {
            required = faultReplacementReports;
        }
    }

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

    function _recordObserved(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        uint256 epoch,
        uint16 observedFlags
    ) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        if (service.epoch == epoch && service.modelHash == modelHash) {
            service.observedFlags |= observedFlags;
        }
        emit BillingCheckObserved(epoch, agentId, serviceHash, modelHash, observedFlags);
    }

    function _recordFault(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        uint16 confirmedFlags,
        uint16 confirmedPenaltyBps,
        uint16 observedFlags,
        uint256 epoch,
        uint256 nowEpoch
    ) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        bool olderEpoch = epoch < service.epoch;
        if (olderEpoch && epoch < _faultClearedEpoch[agentId][serviceHash]) return;

        BillingVerdict previous = _liveVerdict(service, nowEpoch);
        bool liveFault = previous == BillingVerdict.FAULT;
        uint16 prevLivePenalty = liveFault ? service.penaltyBps : 0;
        if (olderEpoch && liveFault && confirmedPenaltyBps <= prevLivePenalty) return;

        bool sameEpochFault = liveFault && service.modelHash == modelHash && service.epoch == epoch;
        uint16 prevFlags = liveFault ? service.faultFlags : 0;
        uint16 mergedFlags = prevFlags | confirmedFlags;
        uint16 newPenalty = confirmedPenaltyBps > prevLivePenalty ? confirmedPenaltyBps : prevLivePenalty;
        uint16 mergedObserved =
            (liveFault && service.modelHash == modelHash ? service.observedFlags : 0) | observedFlags;
        uint64 incomingUntil = uint64(epoch + validityEpochs);
        uint64 validUntil =
            liveFault && service.validUntilEpoch > incomingUntil ? service.validUntilEpoch : incomingUntil;
        uint64 newEpoch = olderEpoch && liveFault ? service.epoch : uint64(epoch);
        uint64 faultOrigin = uint64(epoch);
        if (liveFault) {
            uint64 existingOrigin = _faultOriginEpoch[agentId][serviceHash];
            if (existingOrigin == 0) existingOrigin = service.epoch;
            if (existingOrigin < faultOrigin) faultOrigin = existingOrigin;
        }

        if (
            sameEpochFault && mergedFlags == service.faultFlags && newPenalty == service.penaltyBps
                && mergedObserved == service.observedFlags && validUntil == service.validUntilEpoch
        ) return;

        uint64 prevValidUntil = service.validUntilEpoch;
        _uncount(agentId, service);
        service.modelHash = modelHash;
        service.verdict = BillingVerdict.FAULT;
        service.penaltyBps = newPenalty;
        service.faultFlags = mergedFlags;
        service.observedFlags = mergedObserved;
        service.epoch = newEpoch;
        service.validUntilEpoch = validUntil;
        _faultOriginEpoch[agentId][serviceHash] = faultOrigin;
        _count(agentId, service);

        if (!liveFault) service.updatedAt = uint64(block.timestamp);
        if (
            prevLivePenalty == 0 || mergedFlags != prevFlags || newPenalty > prevLivePenalty || !sameEpochFault
                || validUntil > prevValidUntil
        ) {
            _roundNonce[agentId][serviceHash] += 1;
        }
        verificationRegistry.markActive(agentId);
        emit BillingServiceStatusChanged(
            agentId, serviceHash, modelHash, BillingVerdict.FAULT, previous, newPenalty, mergedFlags, validUntil
        );
    }

    function _recordNonFault(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        BillingVerdict verdict,
        uint16 observedFlags,
        uint256 epoch,
        uint256 nowEpoch
    ) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        if (epoch < service.epoch) return;

        bool sameModelEpoch = service.modelHash == modelHash && service.epoch == epoch;
        BillingVerdict previous = _liveVerdict(service, nowEpoch);
        bool wasLiveFault = previous == BillingVerdict.FAULT;
        // An inconclusive UNDETERMINED verdict can never clear a live FAULT (even across a model change).
        if (wasLiveFault && verdict == BillingVerdict.UNDETERMINED) return;
        uint64 faultOrigin = _faultOriginEpoch[agentId][serviceHash];
        if (faultOrigin == 0) faultOrigin = service.epoch;
        uint64 validUntil = uint64(epoch + validityEpochs);
        uint16 mergedObserved = (sameModelEpoch ? service.observedFlags : 0) | observedFlags;

        if (
            sameModelEpoch && service.verdict == verdict && service.validUntilEpoch == validUntil
                && service.observedFlags == mergedObserved
        ) return;

        _uncount(agentId, service);
        service.modelHash = modelHash;
        service.verdict = verdict;
        service.penaltyBps = 0;
        service.faultFlags = 0;
        service.observedFlags = mergedObserved;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntil;
        _count(agentId, service);

        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        if (wasLiveFault) {
            delete _faultOriginEpoch[agentId][serviceHash];
            _roundNonce[agentId][serviceHash] += 1;
            if (verdict == BillingVerdict.CLEAN && faultOrigin < epoch) {
                _faultClearedEpoch[agentId][serviceHash] = uint64(epoch);
            }
        }
        emit BillingServiceStatusChanged(agentId, serviceHash, modelHash, verdict, previous, 0, 0, validUntil);
    }

    function _resetService(uint256 agentId, bytes32 serviceHash, uint256 epoch) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        BillingVerdict previous = _liveVerdict(service, epoch);
        bytes32 modelHash = service.modelHash;
        _uncount(agentId, service);
        service.modelHash = bytes32(0);
        service.verdict = BillingVerdict.NONE;
        service.penaltyBps = 0;
        service.faultFlags = 0;
        service.observedFlags = 0;
        service.epoch = 0;
        service.validUntilEpoch = 0;
        service.updatedAt = uint64(block.timestamp);
        delete _faultClearedEpoch[agentId][serviceHash];
        delete _faultOriginEpoch[agentId][serviceHash];
        if (previous != BillingVerdict.NONE) {
            emit BillingServiceStatusChanged(agentId, serviceHash, modelHash, BillingVerdict.NONE, previous, 0, 0, 0);
        }
    }

    function _count(uint256 agentId, BillingServiceStatus storage service) private {
        BillingVerdict verdict = service.verdict;
        if (verdict != BillingVerdict.CLEAN && verdict != BillingVerdict.FAULT) return;
        uint64 validUntil = service.validUntilEpoch;
        if (validUntil > _lastExpiry[agentId]) _lastExpiry[agentId] = validUntil;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntil];
        if (verdict == BillingVerdict.CLEAN) {
            counts.clean += 1;
        } else {
            counts.fault += 1;
            counts.penaltyBps += service.penaltyBps;
        }
    }

    function _uncount(uint256 agentId, BillingServiceStatus storage service) private {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.CLEAN) {
            _expiryCounts[agentId][service.validUntilEpoch].clean -= 1;
        } else if (stored == BillingVerdict.FAULT) {
            ExpiryCounts storage counts = _expiryCounts[agentId][service.validUntilEpoch];
            counts.fault -= 1;
            counts.penaltyBps -= service.penaltyBps;
        }
    }

    /// @return clean Live `CLEAN` services.
    /// @return faults Live `FAULT` services.
    /// @return penalty Sum of the live faults' frozen penalties, capped at `BPS`.
    function _statusAt(uint256 agentId, uint256 epoch)
        private
        view
        returns (uint32 clean, uint32 faults, uint16 penalty)
    {
        uint256 cleanSum;
        uint256 faultSum;
        uint256 penaltySum;
        uint256 last = _lastExpiry[agentId];
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = _expiryCounts[agentId][until];
            cleanSum += counts.clean;
            faultSum += counts.fault;
            penaltySum += counts.penaltyBps;
        }
        return (_sat32(cleanSum), _sat32(faultSum), uint16(penaltySum > BPS ? BPS : penaltySum));
    }

    function _liveVerdict(BillingServiceStatus storage service, uint256 epoch) private view returns (BillingVerdict) {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.NONE || epoch >= service.validUntilEpoch) return BillingVerdict.NONE;
        return stored;
    }

    /// @dev Validates `config` and applies it to `checkBit`; returns whether anything changed.
    function _applyCheck(uint8 checkBit, CheckConfig calldata config) private returns (bool) {
        if (checkBit >= MAX_CHECKS || config.penaltyBps > BPS || (!config.enabled && config.penaltyBps != 0)) {
            revert InvalidValue();
        }
        uint16 mask = uint16(1) << checkBit;
        if ((enabledChecks & mask != 0) == config.enabled && _checkPenaltyBps[checkBit] == config.penaltyBps) {
            return false;
        }
        _setCheckBit(checkBit, config);
        return true;
    }

    function _setCheckBit(uint8 checkBit, CheckConfig memory config) private {
        _checkPenaltyBps[checkBit] = config.penaltyBps;
        uint16 mask = uint16(1) << checkBit;
        if (config.enabled) enabledChecks |= mask;
        else enabledChecks &= ~mask;
        if (config.enabled && config.penaltyBps == 0) observeChecks |= mask;
        else observeChecks &= ~mask;
    }

    function _reportsOk(uint8 reports) private pure returns (bool) {
        return reports != 0 && reports <= MAX_REQUIRED_REPORTS;
    }

    function _spreadBits(uint256 flags) private pure returns (uint256 spread) {
        for (uint256 b; b < MAX_CHECKS; ++b) {
            if (flags & (1 << b) != 0) spread |= uint256(1) << (16 * b);
        }
    }

    function _sat32(uint256 value) private pure returns (uint32) {
        return uint32(value > type(uint32).max ? type(uint32).max : value);
    }
}
