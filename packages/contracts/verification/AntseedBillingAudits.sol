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

/// @notice Codes of `AntseedBillingAudits` results: fault flags, probe variants and cache
///         diagnostic flags. A library, so they cost the audit contract no code.
library BillingCodes {
    uint8 internal constant MAX_PROBE_VARIANT = 4;

    // ── fault flags ──
    uint16 internal constant FAULT_INPUT_OVERBILL = 1 << 0;
    uint16 internal constant FAULT_OUTPUT_OVERBILL = 1 << 1;
    uint16 internal constant FAULT_IMPOSSIBLE_CACHE = 1 << 2;
    /// @notice Reserved: a signed claim above the response's own usage.
    uint16 internal constant FAULT_CLAIM_OVERCHARGE = 1 << 3;
    uint16 internal constant INITIAL_ALLOWED_FAULT_FLAGS = (1 << 4) - 1;

    // ── probe variants ──
    uint8 internal constant VARIANT_NONE = 0;
    uint8 internal constant VARIANT_MESSAGES_CC = 1;
    uint8 internal constant VARIANT_RESPONSES_KEY = 2;
    uint8 internal constant VARIANT_CHAT_CC = 3;
    uint8 internal constant VARIANT_CHAT = 4;

    // ── cache diagnostic flags ──
    uint8 internal constant CACHE_FLAG_BREAKPOINTS_DROPPED = 1 << 0;
    uint8 internal constant CACHE_FLAG_NO_WARM_HITS = 1 << 1;
    uint8 internal constant CACHE_FLAG_WRITES_NEVER_READ = 1 << 2;
    uint8 internal constant CACHE_FLAG_NO_CACHE_FIELDS = 1 << 3;
    uint8 internal constant CACHE_FLAG_TOKEN_SIZED_READ = 1 << 4;
    uint8 internal constant CACHE_FLAG_STEADY_MISSES = 1 << 5;
    uint8 internal constant CACHE_FLAG_LOW_RECOGNITION = 1 << 6;
    uint8 internal constant CACHE_FLAG_AUDIT_BELOW_CHAIN = 1 << 7;
}

/// @notice Billing integrity and prompt-cache recognition audits, as a verification module that owns
///         its verdicts. It answers "does this seller bill truthfully and deliver prompt caching?",
///         apart from model audits, which answer "does this seller serve the genuine model?".
///
///         Admission: any auditor that `auditorRegistry.canActAt(epoch, requiredRole)` may submit for
///         the current epoch or the one before it. Reports are counted per payout recipient of the
///         audited epoch, and each key is bound to the first recipient it reported as in an epoch, so
///         several keys of one operator are one reporter. An auditor never audits an agent owned by
///         itself or by its payout recipient.
///
///         Verdicts per (agent, service, model), epoch and report round: CLEAN, FAULT (with the
///         billing checks that failed, `faultFlags`) or UNDETERMINED. A verdict is recorded once
///         `requiredReports[verdict]` distinct reporters report it (defaults: CLEAN 1, FAULT 2,
///         UNDETERMINED 1); a FAULT needs that many reporters behind the same failed check, and
///         records only the checks that have them. Replacing a live FAULT needs
///         `faultReplacementReports`. A round moves whenever the service's FAULT state moves, the owner
///         clears it, or any auditor is suspended (`revocationNonce`). A report about the epoch before
///         never replaces a newer one.
///
///         Cache recognition: CLEAN and UNDETERMINED reports may carry a cache sample. Once
///         `requiredCacheReports` reporters sent one, their mean is published as the service's
///         `CacheMetrics`, classified on chain. A confirmed impossible-cache fault publishes
///         IMPOSSIBLE. Cache recognition is routing data and never a fault: no discount, low
///         recognition and no recognition cost nothing.
///
///         Effects: live FAULTs cut the seller and captive buyers by `min(10,000, faults^2 *
///         penaltyBpsPerFaultSq)`, never diversified buyers, and flag a fault; otherwise live CLEAN
///         services with verified caching give `min(verified * bonusBpsPerCacheVerified, maxBonusBps)`
///         (0 at launch). The first FAULT recorded for a service in an epoch also cuts the agent's
///         claim for that epoch, fixed when recorded and never moved once the epoch is claimable. Only
///         an agent with pool power in the epoch gets a claim cut or a penalized-list entry. Billing
///         faults never cost good standing.
///
///         Credits (to `rewards.credit`, which never blocks a verdict), only for creditable models:
///         routine credits for submissions whose staked results are at least `minRealResultsBps` CLEAN
///         or FAULT, for the first `maxCreditedAuditsPerModelPerEpoch` per (epoch, model); and
///         `confirmedFaultBonusCredits` for each reporter behind the first confirmation of a FAULT of
///         an agent with pool power.
contract AntseedBillingAudits is IVerificationModule, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 public constant MAX_CLEARS_PER_CALL = 64;
    /// @notice Most epochs a verdict can count for, including the one it was given in. Bounds
    ///         `liveEffect` to this many counter reads.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;
    /// @notice A verdict about the epoch before must still be live when it lands.
    uint8 public constant MIN_VALIDITY_EPOCHS = 2;
    uint8 public constant MAX_REQUIRED_REPORTS = 5;
    uint16 public constant MAX_BONUS_PER_SERVICE_BPS = 500;
    uint16 public constant MAX_BONUS_BPS = 1_000;
    uint16 public constant UNMEASURED_U16 = type(uint16).max;

    enum BillingVerdict {
        NONE,
        CLEAN,
        FAULT,
        UNDETERMINED
    }

    enum CacheStatus {
        UNMEASURED,
        VERIFIED,
        MEASURED,
        LOW,
        NONE_DELIVERED,
        IMPOSSIBLE,
        NO_DISCOUNT,
        INCONCLUSIVE
    }

    /// @notice One reporter's cache measurement of a service. All zero (`warmCalls == 0 &&
    ///         sessions == 0`) means no cache probe ran, e.g. an input-overhead-only audit.
    struct CacheSample {
        uint8 probeVariant;
        uint8 sessions;
        uint16 warmCalls;
        uint16 hBps;
        uint16 hLowBps;
        uint16 discountBps;
        uint16 editShareBps;
        uint16 retained7mBps;
        uint8 cacheFlags;
    }

    struct ServiceBillingResult {
        uint256 agentId;
        bytes32 serviceHash;
        BillingVerdict verdict;
        /// @dev Non-zero exactly when `verdict` is FAULT.
        uint16 faultFlags;
        uint16 inputExcessBps;
        uint16 outputExcessBps;
        CacheSample cache;
    }

    /// @dev The latest verdict, its failed checks, the epoch it was given in, the epoch it stops
    ///      counting in, and when the live verdict last changed.
    struct BillingServiceStatus {
        bytes32 modelHash;
        BillingVerdict verdict;
        bool cacheVerified;
        uint16 faultFlags;
        uint16 inputExcessBps;
        uint16 outputExcessBps;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    struct CacheMetrics {
        CacheStatus status;
        uint8 probeVariant;
        uint16 hBps;
        uint16 hLowBps;
        uint16 discountBps;
        uint16 editShareBps;
        uint16 retained7mBps;
        uint16 warmCalls;
        uint8 sessions;
        uint8 cacheFlags;
        uint64 measuredEpoch;
        uint64 validUntilEpoch;
    }

    /// @notice FAULTs recorded for an agent in an epoch, and the caps they set on its claim then.
    struct EpochFault {
        uint32 count;
        uint16 sellerCapBps;
        uint16 captiveBuyerCapBps;
        uint16 buyerCapBps;
    }

    struct ExpiryCounts {
        uint32 clean;
        uint32 fault;
        uint32 cacheVerified;
    }

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationPolicy public immutable policy;
    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    address public immutable emissionsGate;
    uint32 public immutable requiredRole;

    // ── reports ──
    mapping(BillingVerdict verdict => uint8 reports) public requiredReports;
    uint8 public faultReplacementReports = 1;
    uint8 public requiredCacheReports = 1;
    uint8 public validityEpochs = 2;
    uint16 public allowedFaultFlags = BillingCodes.INITIAL_ALLOWED_FAULT_FLAGS;

    // ── cache classification ──
    uint16 public minVerifiedHLowBps = 5_000;
    uint16 public noRecognitionMaxHBps = 1_000;
    uint16 public discountThresholdBps = 9_000;
    uint16 public discountToleranceBps = 1_000;
    uint16 public minWarmCallsForCache = 12;

    // ── effects ──
    uint16 public penaltyBpsPerFaultSq = 1_000;
    uint16 public bonusBpsPerCacheVerified;
    uint16 public maxBonusBps = 500;

    // ── credits ──
    uint16 public minRealResultsBps = 2_000;
    uint8 public maxCreditedAuditsPerModelPerEpoch = 1;
    uint32 public creditsPerAudit = 1;
    uint32 public confirmedFaultBonusCredits = 2;
    bool public requireAllowlistedModelForCredits = true;

    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    mapping(bytes32 modelHash => bool creditable) public creditableModels;
    /// @notice Submissions of `modelHash` that earned routine credits in `epoch`, across all auditors.
    mapping(uint256 epoch => mapping(bytes32 modelHash => uint256 audits)) public creditedAudits;
    /// @notice Whether a FAULT was confirmed for (epoch, agent, service, model); see `confirmationKey`.
    mapping(bytes32 confirmationKey => bool confirmed) public faultConfirmed;
    /// @notice The reporter (payout recipient) `auditor` reports as in `epoch`, fixed at its first submission.
    mapping(uint256 epoch => mapping(address auditor => address reporter)) public reporterOf;

    // Per report key (epoch, agent, service, model, round).
    mapping(bytes32 reportKey => mapping(BillingVerdict verdict => uint256 reports)) private _reportCounts;
    mapping(bytes32 reportKey => mapping(address reporter => BillingVerdict verdict)) private _reports;
    mapping(bytes32 reportKey => mapping(address reporter => uint16 flags)) private _reporterFaultFlags;
    /// @dev Reporters behind each fault flag bit, one 16-bit counter per bit.
    mapping(bytes32 reportKey => uint256 counters) private _faultBitCounts;
    mapping(bytes32 reportKey => address[] auditors) private _faultReporters;
    mapping(bytes32 reportKey => mapping(address reporter => bool listed)) private _faultListed;
    /// @dev Bit `verdict` is set once that verdict was recorded from the key.
    mapping(bytes32 reportKey => uint8 verdicts) private _recordedVerdicts;
    /// @dev Each reporter's latest cache sample, and their sums in 32-bit lanes (see `_sampleLanes`).
    mapping(bytes32 reportKey => mapping(address reporter => CacheSample sample)) private _reporterCache;
    mapping(bytes32 reportKey => uint256[2] lanes) private _cacheLanes;
    mapping(bytes32 reportKey => uint8 variant) private _latestVariant;

    // ── verdicts ──
    mapping(uint256 agentId => mapping(bytes32 serviceHash => BillingServiceStatus status)) private _services;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => CacheMetrics cache)) private _cache;
    mapping(uint256 agentId => mapping(uint256 validUntilEpoch => ExpiryCounts counts)) private _expiryCounts;
    /// @dev The latest expiry any of the agent's CLEAN or FAULT verdicts ever had; 0 while it has none.
    mapping(uint256 agentId => uint64 expiry) public lastBillingExpiry;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 changes)) public faultChanges;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) public serviceClears;
    mapping(uint256 epoch => mapping(uint256 agentId => EpochFault fault)) private _epochFaults;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(bytes32 serviceHash => bool recorded))) public
        epochFaultRecorded;

    event RequiredReportsSet(BillingVerdict indexed verdict, uint8 reports);
    event FaultReplacementReportsSet(uint8 reports);
    event RequiredCacheReportsSet(uint8 reports);
    event ValidityEpochsSet(uint8 validityEpochs);
    event AllowedFaultFlagsSet(uint16 mask);
    event CacheThresholdsSet(
        uint16 minVerifiedHLowBps,
        uint16 noRecognitionMaxHBps,
        uint16 discountThresholdBps,
        uint16 discountToleranceBps,
        uint16 minWarmCallsForCache
    );
    event EffectParamsSet(uint16 penaltyBpsPerFaultSq, uint16 bonusBpsPerCacheVerified, uint16 maxBonusBps);
    event CreditParamsSet(
        uint32 creditsPerAudit,
        uint32 confirmedFaultBonusCredits,
        uint8 maxCreditedAuditsPerModelPerEpoch,
        uint16 minRealResultsBps
    );
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event CreditableModelSet(bytes32 indexed modelHash, bool creditable);
    event RequireAllowlistedModelForCreditsSet(bool required);
    event BillingModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount,
        uint256 stakedResults,
        uint256 realResults
    );
    /// @param reports Distinct reporters of `verdict` this epoch and round; for a FAULT, the most
    ///        reporters behind any one of `faultFlags`. @param required Reports `verdict` needs.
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
    event FaultConfirmed(
        uint256 indexed epoch,
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        uint16 confirmedFaultFlags,
        uint256 reporters
    );
    /// @param bonus True for a FAULT confirmation bonus, false for a routine audit credit.
    event AuditCredited(
        uint256 indexed epoch,
        address indexed auditor,
        bytes32 indexed modelHash,
        bool bonus,
        uint256 requested,
        uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
    event BillingServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        BillingVerdict previous,
        BillingVerdict current,
        uint16 faultFlags,
        uint256 epoch,
        uint64 validUntilEpoch
    );
    event BillingStatusChanged(uint256 indexed agentId, uint32 cleanCount, uint32 faultCount, uint32 cacheVerifiedCount);
    event CacheMetricsUpdated(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        CacheStatus status,
        uint8 probeVariant,
        uint16 hBps,
        uint16 hLowBps,
        uint16 discountBps,
        uint16 warmCalls,
        uint256 epoch,
        uint64 validUntilEpoch
    );
    event BillingServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears);
    event EpochFaultRecorded(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochFault fault
    );
    event EpochFaultCleared(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochFault fault);

    error InvalidAddress();
    error InvalidValue();
    error NotAuditor();
    error InvalidEvidenceUri();
    error InvalidResults();
    error UnknownAgent();
    error SelfAudit();
    error EpochClosed();
    error EpochFinal();
    error GateMismatch();

    /// @param requiredRole_ The auditor role mask that may submit, e.g. `registry.ROLE_BILLING()`.
    constructor(
        address auditorRegistry_,
        address policy_,
        address rewards_,
        address sellerPools_,
        address identityRegistry_,
        uint32 requiredRole_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || policy_.code.length == 0 || rewards_.code.length == 0
                || sellerPools_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        if (requiredRole_ == 0) revert InvalidValue();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        policy = IAntseedVerificationPolicy(policy_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        requiredRole = requiredRole_;
        address gate = IAntseedVerificationPolicy(policy_).emissionsGate();
        if (
            IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate() != gate
                || IAntseedEmissionsGateSource(rewards_).emissionsGate() != gate
        ) revert GateMismatch();
        emissionsGate = gate;
        requiredReports[BillingVerdict.CLEAN] = 1;
        requiredReports[BillingVerdict.FAULT] = 2;
        requiredReports[BillingVerdict.UNDETERMINED] = 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setRequiredReports(BillingVerdict verdict, uint8 reports) external onlyOwner {
        if (verdict == BillingVerdict.NONE) revert InvalidValue();
        _checkReports(reports);
        requiredReports[verdict] = reports;
        emit RequiredReportsSet(verdict, reports);
    }

    function setFaultReplacementReports(uint8 reports) external onlyOwner {
        _checkReports(reports);
        faultReplacementReports = reports;
        emit FaultReplacementReportsSet(reports);
    }

    function setRequiredCacheReports(uint8 reports) external onlyOwner {
        _checkReports(reports);
        requiredCacheReports = reports;
        emit RequiredCacheReportsSet(reports);
    }

    function setValidityEpochs(uint8 epochs) external onlyOwner {
        if (epochs < MIN_VALIDITY_EPOCHS || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        validityEpochs = epochs;
        emit ValidityEpochsSet(epochs);
    }

    /// @notice The fault flags auditors may report, so new billing checks need no redeployment.
    function setAllowedFaultFlags(uint16 mask) external onlyOwner {
        if (mask == 0) revert InvalidValue();
        allowedFaultFlags = mask;
        emit AllowedFaultFlagsSet(mask);
    }

    /// @notice Applies to cache metrics published from now on.
    function setCacheThresholds(
        uint16 minVerifiedHLowBps_,
        uint16 noRecognitionMaxHBps_,
        uint16 discountThresholdBps_,
        uint16 discountToleranceBps_,
        uint16 minWarmCallsForCache_
    ) external onlyOwner {
        if (
            minVerifiedHLowBps_ > BPS || noRecognitionMaxHBps_ > minVerifiedHLowBps_ || discountThresholdBps_ > BPS
                || discountToleranceBps_ > BPS || minWarmCallsForCache_ == 0
        ) revert InvalidValue();
        minVerifiedHLowBps = minVerifiedHLowBps_;
        noRecognitionMaxHBps = noRecognitionMaxHBps_;
        discountThresholdBps = discountThresholdBps_;
        discountToleranceBps = discountToleranceBps_;
        minWarmCallsForCache = minWarmCallsForCache_;
        emit CacheThresholdsSet(
            minVerifiedHLowBps_, noRecognitionMaxHBps_, discountThresholdBps_, discountToleranceBps_, minWarmCallsForCache_
        );
    }

    /// @notice Applies to live effects at once; an epoch's claim cut stays what it was when recorded.
    ///         Agents with verified caching recorded while the bonus was 0 get it once anyone calls
    ///         `policy.syncActive` for them, or at their next audit.
    function setEffectParams(uint16 penaltyBpsPerFaultSq_, uint16 bonusBpsPerCacheVerified_, uint16 maxBonusBps_)
        external
        onlyOwner
    {
        if (
            penaltyBpsPerFaultSq_ > BPS || bonusBpsPerCacheVerified_ > MAX_BONUS_PER_SERVICE_BPS
                || maxBonusBps_ > MAX_BONUS_BPS
        ) revert InvalidValue();
        penaltyBpsPerFaultSq = penaltyBpsPerFaultSq_;
        bonusBpsPerCacheVerified = bonusBpsPerCacheVerified_;
        maxBonusBps = maxBonusBps_;
        emit EffectParamsSet(penaltyBpsPerFaultSq_, bonusBpsPerCacheVerified_, maxBonusBps_);
    }

    function setCreditParams(
        uint32 creditsPerAudit_,
        uint32 confirmedFaultBonusCredits_,
        uint8 maxCreditedAuditsPerModelPerEpoch_,
        uint16 minRealResultsBps_
    ) external onlyOwner {
        if (creditsPerAudit_ == 0 || maxCreditedAuditsPerModelPerEpoch_ == 0 || minRealResultsBps_ > BPS) {
            revert InvalidValue();
        }
        creditsPerAudit = creditsPerAudit_;
        confirmedFaultBonusCredits = confirmedFaultBonusCredits_;
        maxCreditedAuditsPerModelPerEpoch = maxCreditedAuditsPerModelPerEpoch_;
        minRealResultsBps = minRealResultsBps_;
        emit CreditParamsSet(
            creditsPerAudit_, confirmedFaultBonusCredits_, maxCreditedAuditsPerModelPerEpoch_, minRealResultsBps_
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

    /// @notice Remediation for wrong billing verdicts: resets each listed service of `agentId` with its
    ///         cache metrics, and bumps its `serviceClears`, so reports made before the clear stop
    ///         counting. Claim cuts already recorded stay; `clearEpochFault` removes those while the
    ///         epoch is not claimable.
    function clearBillingServiceStatuses(uint256 agentId, bytes32[] calldata serviceHashes) external onlyOwner {
        uint256 count = serviceHashes.length;
        if (count == 0 || count > MAX_CLEARS_PER_CALL) revert InvalidValue();
        uint256 epoch = currentEpoch();
        for (uint256 i; i < count; ++i) {
            bytes32 serviceHash = serviceHashes[i];
            uint256 clears = serviceClears[agentId][serviceHash] + 1;
            serviceClears[agentId][serviceHash] = clears;
            _resetService(agentId, serviceHash, _services[agentId][serviceHash], epoch);
            emit BillingServiceCleared(agentId, serviceHash, epoch, clears);
        }
    }

    /// @notice Removes a wrong FAULT from `epoch`'s claim cut; only while the epoch is not claimable.
    function clearEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash) external onlyOwner {
        if (policy.claimableAt(epoch)) revert EpochFinal();
        if (!epochFaultRecorded[epoch][agentId][serviceHash]) revert InvalidValue();
        epochFaultRecorded[epoch][agentId][serviceHash] = false;
        EpochFault memory fault = _setEpochFault(epoch, agentId, _epochFaults[epoch][agentId].count - 1);
        emit EpochFaultCleared(epoch, agentId, serviceHash, fault);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Billing results of one model's services, sorted by (agentId, serviceHash), about the
    ///         current epoch or the one before it.
    function submitBillingAudit(
        uint256 auditedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceBillingResult[] calldata serviceResults
    ) external {
        uint256 nowEpoch = currentEpoch();
        if (auditedEpoch > nowEpoch || auditedEpoch + 1 < nowEpoch) revert EpochClosed();
        if (!auditorRegistry.canActAt(msg.sender, auditedEpoch, requiredRole)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        _validateEvidenceUri(evidenceUri);
        uint256 count = serviceResults.length;
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();

        address reporter = reporterOf[auditedEpoch][msg.sender];
        if (reporter == address(0)) {
            reporter = auditorRegistry.payoutOfAt(msg.sender, auditedEpoch);
            reporterOf[auditedEpoch][msg.sender] = reporter;
        }
        uint256 staked;
        uint256 real;
        bool skipAgent;
        bool stakedAgent;
        uint256 previousAgent;
        bytes32 previousService;
        for (uint256 i; i < count; ++i) {
            ServiceBillingResult memory result = serviceResults[i];
            if (
                result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            _validateResult(result);
            if (i == 0 || result.agentId != previousAgent) {
                if (result.agentId == 0) revert UnknownAgent();
                (bool known, address owner) = _agentOwner(result.agentId);
                if (known && (owner == msg.sender || owner == reporter)) revert SelfAudit();
                skipAgent = !known;
                if (skipAgent) emit UnknownAgentSkipped(result.agentId, modelHash);
                stakedAgent = !skipAgent && _hasPoolPower(result.agentId, auditedEpoch);
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            if (stakedAgent) {
                ++staked;
                if (result.verdict == BillingVerdict.CLEAN || result.verdict == BillingVerdict.FAULT) ++real;
            }
            _report(result, modelHash, auditedEpoch, reporter, stakedAgent);
        }

        emit BillingModelAudited(modelHash, msg.sender, auditedEpoch, evidenceHash, evidenceUri, count, staked, real);
        if (staked != 0 && real * BPS >= uint256(minRealResultsBps) * staked && isCreditableModel(modelHash)) {
            _creditRoutine(auditedEpoch, modelHash);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    /// @dev Reads at most `MAX_VALIDITY_EPOCHS` counters.
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = lastBillingExpiry[agentId];
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (, uint32 faults, uint32 verified) = _statusAt(agentId, epoch);
        if (faults != 0) return _faultEffect(faults);
        uint256 bonus = uint256(verified) * bonusBpsPerCacheVerified;
        if (bonus == 0) return VerificationEffects.neutral();
        uint256 maxBonus = maxBonusBps;
        return VerificationEffects.bonus(uint16(bonus > maxBonus ? maxBonus : bonus));
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        EpochFault memory f = _epochFaults[epoch][agentId];
        if (f.count == 0) return VerificationEffects.neutral();
        return VerificationEffects.fault(f.sellerCapBps, f.captiveBuyerCapBps, f.buyerCapBps, 0);
    }

    /// @inheritdoc IVerificationModule
    /// @dev Billing faults are per service and never cost standing, so the agent's buyers keep their
    ///      diversification.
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
    ///         service's FAULT state moves, when the owner clears it and when any auditor is suspended.
    function reportRound(uint256 agentId, bytes32 serviceHash) public view returns (uint256) {
        return faultChanges[agentId][serviceHash] + serviceClears[agentId][serviceHash]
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
    function reportOf(bytes32 key, address reporter) external view returns (BillingVerdict verdict, uint16 faultFlags) {
        return (_reports[key][reporter], _reporterFaultFlags[key][reporter]);
    }

    function reportCount(bytes32 key, BillingVerdict verdict) external view returns (uint256) {
        return _reportCounts[key][verdict];
    }

    /// @notice Reporters behind fault flag bit `bit` under `key`.
    function faultBitCount(bytes32 key, uint8 bit) external view returns (uint256) {
        return bit < 16 ? (_faultBitCounts[key] >> (16 * uint256(bit))) & 0xffff : 0;
    }

    function faultReporters(bytes32 key) external view returns (address[] memory) {
        return _faultReporters[key];
    }

    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (BillingServiceStatus memory) {
        return _services[agentId][serviceHash];
    }

    function cacheMetrics(uint256 agentId, bytes32 serviceHash) external view returns (CacheMetrics memory) {
        return _cache[agentId][serviceHash];
    }

    function liveBillingVerdict(uint256 agentId, bytes32 serviceHash) public view returns (BillingVerdict) {
        return _live(_services[agentId][serviceHash], currentEpoch());
    }

    function liveCacheStatus(uint256 agentId, bytes32 serviceHash) public view returns (CacheStatus) {
        CacheMetrics storage cm = _cache[agentId][serviceHash];
        return currentEpoch() < cm.validUntilEpoch ? cm.status : CacheStatus.UNMEASURED;
    }

    /// @notice Whether the service bills cleanly and its caching is verified, now.
    function isCacheVerified(uint256 agentId, bytes32 serviceHash) external view returns (bool) {
        return liveBillingVerdict(agentId, serviceHash) == BillingVerdict.CLEAN
            && liveCacheStatus(agentId, serviceHash) == CacheStatus.VERIFIED;
    }

    function agentBillingStatus(uint256 agentId)
        public
        view
        returns (uint32 cleanCount, uint32 faultCount, uint32 cacheVerifiedCount)
    {
        if (lastBillingExpiry[agentId] == 0) return (0, 0, 0);
        return _statusAt(agentId, currentEpoch());
    }

    function isBillingClean(uint256 agentId) external view returns (bool) {
        (uint32 clean, uint32 faults,) = agentBillingStatus(agentId);
        return clean > 0 && faults == 0;
    }

    function epochFault(uint256 epoch, uint256 agentId) external view returns (EpochFault memory) {
        return _epochFaults[epoch][agentId];
    }

    /// @notice An audited cache-hit prior for routing a buyer's first turns to the service.
    /// @param liveDiscountBps The seller's cached-to-input price ratio now, in bps.
    /// @return hLowBps The conservative hit-rate bound, 0 unless `usable`.
    /// @return usable Whether routing may use it: false when the measurement is missing, expired,
    ///         inconclusive, without a discount, or made at a discount that is no longer offered.
    /// @return status The live cache status; UNMEASURED when it needs measuring again.
    function effectiveCacheRecognition(uint256 agentId, bytes32 serviceHash, uint16 liveDiscountBps)
        external
        view
        returns (uint16 hLowBps, bool usable, CacheStatus status)
    {
        status = liveCacheStatus(agentId, serviceHash);
        if (status == CacheStatus.UNMEASURED) return (0, false, status);
        // A live impossible-cache finding stays usable (a zero prior) whatever other fault lands later.
        if (status == CacheStatus.IMPOSSIBLE) return (0, true, status);
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        if (_live(service, currentEpoch()) == BillingVerdict.FAULT) {
            if (service.faultFlags & BillingCodes.FAULT_IMPOSSIBLE_CACHE != 0) return (0, true, CacheStatus.IMPOSSIBLE);
            return (0, false, status);
        }
        if (status == CacheStatus.NO_DISCOUNT || status == CacheStatus.INCONCLUSIVE) return (0, false, status);
        CacheMetrics storage cm = _cache[agentId][serviceHash];
        if (
            liveDiscountBps > BPS || cm.discountBps == UNMEASURED_U16
                || !_discountMatches(liveDiscountBps, cm.discountBps)
        ) {
            return (0, false, CacheStatus.UNMEASURED);
        }
        return (status == CacheStatus.NONE_DELIVERED ? 0 : cm.hLowBps, true, status);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS
    // ═══════════════════════════════════════════════════════════════════

    function _report(
        ServiceBillingResult memory result,
        bytes32 modelHash,
        uint256 epoch,
        address reporter,
        bool stakedAgent
    ) private {
        uint256 agentId = result.agentId;
        bytes32 serviceHash = result.serviceHash;
        BillingVerdict verdict = result.verdict;
        uint16 flags = result.faultFlags;
        uint256 round = reportRound(agentId, serviceHash);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);

        BillingVerdict previous = _reports[key][reporter];
        uint16 previousFlags = _reporterFaultFlags[key][reporter];
        bool addsSupport = previous != verdict || previousFlags != flags;
        if (previous != verdict) {
            if (previous != BillingVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][reporter] = verdict;
        }
        if (previousFlags != flags) {
            _faultBitCounts[key] = _faultBitCounts[key] + _spreadBits(flags & ~previousFlags)
                - _spreadBits(previousFlags & ~flags);
            _reporterFaultFlags[key][reporter] = flags;
        }
        bool fault = verdict == BillingVerdict.FAULT;
        bool sampled = _hasSample(result.cache);
        if (fault) {
            if (!_faultListed[key][reporter]) {
                _faultListed[key][reporter] = true;
                _faultReporters[key].push(msg.sender);
            }
            // A FAULT report withdraws the reporter's cache sample from the round.
            _setSample(key, reporter, result.cache, false);
        } else if (sampled) {
            _setSample(key, reporter, result.cache, true);
        }

        uint256 required = requiredReports[verdict];
        // Replacing a live FAULT takes at least `faultReplacementReports` reporters.
        if (
            !fault && faultReplacementReports > required
                && liveBillingVerdict(agentId, serviceHash) == BillingVerdict.FAULT
        ) required = faultReplacementReports;
        uint256 reports;
        uint16 confirmed;
        if (fault) {
            // A FAULT is confirmed only for the checks enough reporters say failed.
            uint256 counters = _faultBitCounts[key];
            for (uint256 b; b < 16; ++b) {
                if (flags & (1 << b) == 0) continue;
                uint256 bitReports = (counters >> (16 * b)) & 0xffff;
                if (bitReports > reports) reports = bitReports;
                if (bitReports >= required) confirmed |= uint16(1 << b);
            }
        } else {
            reports = _reportCounts[key][verdict];
        }
        emit ServiceBillingAudited(agentId, serviceHash, msg.sender, modelHash, verdict, flags, round, reports, required);
        if (fault ? confirmed == 0 : reports < required) return;
        // A repeat confirms only a verdict this key has not recorded yet (`requiredReports` lowered),
        // so one reporter can never flip a service back and forth. A repeat with a new cache sample
        // only refreshes the cache metrics of the very status this key set: never a status of a newer
        // epoch (L-02), of another model, or a verdict that replaced it since; `_record` then
        // recounts the service's cache-verified state.
        uint8 bit = uint8(1) << uint8(verdict);
        uint8 recorded = _recordedVerdicts[key];
        if (!addsSupport && recorded & bit != 0) {
            BillingServiceStatus storage service = _services[agentId][serviceHash];
            if (
                !sampled || fault || service.verdict != verdict || service.epoch != epoch
                    || service.modelHash != modelHash
            ) return;
        } else {
            _recordedVerdicts[key] = recorded | bit;
        }

        _record(key, result, modelHash, confirmed, epoch, stakedAgent);
        if (fault) _confirmFault(key, epoch, agentId, serviceHash, modelHash, confirmed, stakedAgent);
    }

    /// @dev One 16-bit counter increment per set bit.
    function _spreadBits(uint256 flags) private pure returns (uint256 spread) {
        for (uint256 b; b < 16; ++b) {
            if (flags & (1 << b) != 0) spread |= uint256(1) << (16 * b);
        }
    }

    /// @dev The first confirmation of a FAULT for (epoch, agent, service, model) pays every auditor
    ///      whose reporter still reports FAULT with a confirmed check and who can still act.
    function _confirmFault(
        bytes32 key,
        uint256 epoch,
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        uint16 confirmed,
        bool stakedAgent
    ) private {
        bytes32 confirmation = confirmationKey(epoch, agentId, serviceHash, modelHash);
        if (faultConfirmed[confirmation]) return;
        faultConfirmed[confirmation] = true;
        address[] storage auditors = _faultReporters[key];
        uint256 count = auditors.length;
        uint256 bonus = stakedAgent && isCreditableModel(modelHash) ? confirmedFaultBonusCredits : 0;
        uint256 paid;
        for (uint256 i; i < count; ++i) {
            address auditor = auditors[i];
            address rep = reporterOf[epoch][auditor];
            if (_reports[key][rep] != BillingVerdict.FAULT || _reporterFaultFlags[key][rep] & confirmed == 0) continue;
            if (!auditorRegistry.canActAt(auditor, epoch, requiredRole)) continue;
            ++paid;
            if (bonus != 0) _credit(epoch, auditor, modelHash, true, bonus);
        }
        emit FaultConfirmed(epoch, agentId, serviceHash, modelHash, confirmed, paid);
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
    //                        INTERNAL: CACHE SAMPLES
    // ═══════════════════════════════════════════════════════════════════

    function _hasSample(CacheSample memory s) private pure returns (bool) {
        return s.warmCalls != 0 || s.sessions != 0;
    }

    /// @dev Replaces `reporter`'s sample under `key` with `s` (`add`) or removes it, so each
    ///      reporter counts once.
    function _setSample(bytes32 key, address reporter, CacheSample memory s, bool add) private {
        CacheSample storage stored = _reporterCache[key][reporter];
        bool had = stored.warmCalls != 0 || stored.sessions != 0;
        if (!had && !add) return;
        uint256[2] storage lanes = _cacheLanes[key];
        uint256 l0 = lanes[0];
        uint256 l1 = lanes[1];
        if (had) {
            (uint256 v0, uint256 v1) = _sampleLanes(stored);
            l0 -= v0;
            l1 -= v1;
        }
        if (add) {
            (uint256 v0, uint256 v1) = _sampleLanes(s);
            l0 += v0;
            l1 += v1;
            _reporterCache[key][reporter] = s;
            _latestVariant[key] = s.probeVariant;
        } else {
            delete _reporterCache[key][reporter];
        }
        lanes[0] = l0;
        lanes[1] = l1;
    }

    /// @dev A sample as 32-bit lanes that add up across reporters. Lanes 0: h, hLow, then (sum,
    ///      count) of discount, edit share and 7-minute retention, each counted only when measured.
    ///      Lanes 1: warm calls, sessions, reporters, and from bit 128 one 16-bit counter per cache flag.
    function _sampleLanes(CacheSample memory s) private pure returns (uint256 l0, uint256 l1) {
        l0 = uint256(s.hBps) | (uint256(s.hLowBps) << 32);
        if (s.discountBps != UNMEASURED_U16) l0 |= (uint256(s.discountBps) << 64) | (1 << 96);
        if (s.editShareBps != UNMEASURED_U16) l0 |= (uint256(s.editShareBps) << 128) | (1 << 160);
        if (s.retained7mBps != UNMEASURED_U16) l0 |= (uint256(s.retained7mBps) << 192) | (1 << 224);
        l1 = uint256(s.warmCalls) | (uint256(s.sessions) << 32) | (1 << 64);
        l1 |= _spreadBits(s.cacheFlags) << 128;
    }

    /// @dev The mean of a (sum, count) lane pair, or UNMEASURED_U16 when nobody measured it.
    function _laneMean(uint256 pair) private pure returns (uint16) {
        uint256 count = (pair >> 32) & 0xffffffff;
        return count == 0 ? UNMEASURED_U16 : uint16((pair & 0xffffffff) / count);
    }

    /// @dev Publishes the mean of the key's samples as the service's cache metrics once enough
    ///      reporters sent one. Flags are those a strict majority of reporters set.
    function _publishCache(
        bytes32 key,
        uint256 agentId,
        bytes32 serviceHash,
        BillingVerdict verdict,
        uint256 epoch,
        uint64 validUntil
    ) private returns (bool) {
        uint256[2] storage lanes = _cacheLanes[key];
        uint256 l0 = lanes[0];
        uint256 l1 = lanes[1];
        uint256 n = (l1 >> 64) & 0xffffffff;
        if (n == 0 || n < requiredCacheReports) return false;
        CacheMetrics memory cm;
        cm.probeVariant = _latestVariant[key];
        cm.hBps = uint16((l0 & 0xffffffff) / n);
        cm.hLowBps = uint16(((l0 >> 32) & 0xffffffff) / n);
        cm.discountBps = _laneMean(l0 >> 64);
        cm.editShareBps = _laneMean(l0 >> 128);
        cm.retained7mBps = _laneMean(l0 >> 192);
        cm.warmCalls = uint16((l1 & 0xffffffff) / n);
        cm.sessions = uint8(((l1 >> 32) & 0xffffffff) / n);
        for (uint256 b; b < 8; ++b) {
            if (((l1 >> (128 + 16 * b)) & 0xffff) * 2 > n) cm.cacheFlags |= uint8(1 << b);
        }
        cm.status = _classifyCache(verdict, cm.hBps, cm.hLowBps, cm.discountBps, cm.warmCalls, cm.cacheFlags);
        cm.measuredEpoch = uint64(epoch);
        cm.validUntilEpoch = validUntil;
        _storeCache(agentId, serviceHash, cm);
        return true;
    }

    function _storeCache(uint256 agentId, bytes32 serviceHash, CacheMetrics memory cm) private {
        _cache[agentId][serviceHash] = cm;
        emit CacheMetricsUpdated(
            agentId,
            serviceHash,
            cm.status,
            cm.probeVariant,
            cm.hBps,
            cm.hLowBps,
            cm.discountBps,
            cm.warmCalls,
            cm.measuredEpoch,
            cm.validUntilEpoch
        );
    }

    /// @dev Routing data only: no discount, low or no recognition are never faults.
    function _classifyCache(
        BillingVerdict verdict,
        uint16 hBps,
        uint16 hLowBps,
        uint16 discountBps,
        uint16 warmCalls,
        uint8 cacheFlags
    ) private view returns (CacheStatus) {
        if (warmCalls == 0) return CacheStatus.UNMEASURED;
        if (discountBps == UNMEASURED_U16 || discountBps >= discountThresholdBps) return CacheStatus.NO_DISCOUNT;
        bool noWarmHits = cacheFlags & BillingCodes.CACHE_FLAG_NO_WARM_HITS != 0;
        bool steadyMisses = cacheFlags & BillingCodes.CACHE_FLAG_STEADY_MISSES != 0;
        bool lowRecognition = cacheFlags & BillingCodes.CACHE_FLAG_LOW_RECOGNITION != 0;
        bool dropped = cacheFlags & BillingCodes.CACHE_FLAG_BREAKPOINTS_DROPPED != 0;
        if (warmCalls < minWarmCallsForCache) return CacheStatus.INCONCLUSIVE;
        if (dropped && (lowRecognition || noWarmHits || hLowBps < minVerifiedHLowBps)) return CacheStatus.INCONCLUSIVE;
        if (noWarmHits && hBps < noRecognitionMaxHBps) return CacheStatus.NONE_DELIVERED;
        if (lowRecognition || noWarmHits || steadyMisses) return CacheStatus.LOW;
        if (verdict == BillingVerdict.CLEAN && hLowBps >= minVerifiedHLowBps) return CacheStatus.VERIFIED;
        return CacheStatus.MEASURED;
    }

    /// @dev A CLEAN service counts as cache-verified only while its verified cache metrics last at
    ///      least as long as the verdict, so a later audit without a cache probe never extends them.
    function _cacheVerifiedFor(BillingVerdict verdict, uint256 agentId, bytes32 serviceHash, uint64 validUntil)
        private
        view
        returns (bool)
    {
        CacheMetrics storage cm = _cache[agentId][serviceHash];
        return verdict == BillingVerdict.CLEAN && cm.status == CacheStatus.VERIFIED && cm.validUntilEpoch >= validUntil;
    }

    function _discountMatches(uint16 live, uint16 measured) private view returns (bool) {
        (uint256 hi, uint256 lo) = live > measured ? (uint256(live), uint256(measured)) : (uint256(measured), uint256(live));
        return (hi - lo) * BPS <= hi * discountToleranceBps;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: VERDICTS
    // ═══════════════════════════════════════════════════════════════════

    function _record(
        bytes32 key,
        ServiceBillingResult memory result,
        bytes32 modelHash,
        uint16 confirmed,
        uint256 epoch,
        bool stakedAgent
    ) private {
        uint256 agentId = result.agentId;
        bytes32 serviceHash = result.serviceHash;
        BillingVerdict verdict = result.verdict;
        bool fault = verdict == BillingVerdict.FAULT;
        // The claim cut of the audited epoch lands even when a newer status already exists.
        if (fault && stakedAgent) _recordEpochFault(epoch, agentId, serviceHash);
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        // L-02: a report about the epoch before never replaces a status from the current one.
        if (epoch < service.epoch) return;
        if (service.modelHash != modelHash) {
            if (service.modelHash != bytes32(0)) _resetService(agentId, serviceHash, service, epoch);
            service.modelHash = modelHash;
        }
        uint64 validUntil = uint64(epoch + validityEpochs);
        if (fault) {
            if (confirmed & BillingCodes.FAULT_IMPOSSIBLE_CACHE != 0) {
                CacheMetrics memory cm;
                cm.status = CacheStatus.IMPOSSIBLE;
                cm.discountBps = UNMEASURED_U16;
                cm.editShareBps = UNMEASURED_U16;
                cm.retained7mBps = UNMEASURED_U16;
                cm.measuredEpoch = uint64(epoch);
                cm.validUntilEpoch = validUntil;
                _storeCache(agentId, serviceHash, cm);
            }
        } else if (
            !_publishCache(key, agentId, serviceHash, verdict, epoch, validUntil)
                && _cache[agentId][serviceHash].status == CacheStatus.IMPOSSIBLE
        ) {
            // An impossible-cache finding goes with the FAULT this verdict replaces.
            delete _cache[agentId][serviceHash];
        }
        bool verified = _cacheVerifiedFor(verdict, agentId, serviceHash, validUntil);

        BillingVerdict previous = _live(service, epoch);
        // A second FAULT of the same epoch adds its checks and keeps the largest excess seen.
        bool merge = fault && service.verdict == BillingVerdict.FAULT && service.epoch == epoch;
        uint16 flags = merge ? service.faultFlags | confirmed : confirmed;
        uint16 inputExcess = result.inputExcessBps;
        uint16 outputExcess = result.outputExcessBps;
        if (merge) {
            if (service.inputExcessBps > inputExcess) inputExcess = service.inputExcessBps;
            if (service.outputExcessBps > outputExcess) outputExcess = service.outputExcessBps;
        }
        _recount(agentId, service, verdict, verified, validUntil);
        service.verdict = verdict;
        service.cacheVerified = verified;
        service.faultFlags = flags;
        service.inputExcessBps = inputExcess;
        service.outputExcessBps = outputExcess;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntil;
        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        _emitChange(agentId, serviceHash, service, previous, epoch);
    }

    /// @dev Moves the service's count to its new verdict and expiry. Only CLEAN and FAULT are counted.
    ///      A FAULT marks the agent active in the policy; a cache-verified CLEAN does only while it
    ///      earns a bonus, so clean agents cost settlements nothing.
    function _recount(
        uint256 agentId,
        BillingServiceStatus storage service,
        BillingVerdict verdict,
        bool verified,
        uint64 validUntil
    ) private {
        _uncount(agentId, service);
        if (verdict == BillingVerdict.UNDETERMINED) return;
        if (validUntil > lastBillingExpiry[agentId]) lastBillingExpiry[agentId] = validUntil;
        ExpiryCounts storage counts = _expiryCounts[agentId][validUntil];
        bool fault = verdict == BillingVerdict.FAULT;
        if (fault) counts.fault += 1;
        else counts.clean += 1;
        if (verified) counts.cacheVerified += 1;
        if (fault || (verified && bonusBpsPerCacheVerified != 0)) policy.markActive(agentId);
    }

    /// @dev Removes the service's stored verdict from the counters of the epoch it stops counting in.
    function _uncount(uint256 agentId, BillingServiceStatus storage service) private {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.CLEAN) {
            ExpiryCounts storage counts = _expiryCounts[agentId][service.validUntilEpoch];
            counts.clean -= 1;
            if (service.cacheVerified) counts.cacheVerified -= 1;
        } else if (stored == BillingVerdict.FAULT) {
            _expiryCounts[agentId][service.validUntilEpoch].fault -= 1;
        }
    }

    /// @dev The first FAULT recorded for a service in an epoch adds to the agent's claim cut for it,
    ///      with the penalty parameters of that moment.
    function _recordEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash) private {
        if (epochFaultRecorded[epoch][agentId][serviceHash] || policy.claimableAt(epoch)) return;
        epochFaultRecorded[epoch][agentId][serviceHash] = true;
        EpochFault memory fault = _setEpochFault(epoch, agentId, _epochFaults[epoch][agentId].count + 1);
        emit EpochFaultRecorded(epoch, agentId, serviceHash, fault);
        policy.markPenalized(epoch, agentId);
    }

    function _setEpochFault(uint256 epoch, uint256 agentId, uint32 count) private returns (EpochFault memory fault) {
        Effect memory e = _faultEffect(count);
        fault = EpochFault(count, e.sellerCapBps, e.captiveBuyerCapBps, e.buyerCapBps);
        _epochFaults[epoch][agentId] = fault;
    }

    /// @dev Diversified buyers are never cut by billing faults.
    function _faultEffect(uint32 faults) private view returns (Effect memory) {
        if (faults == 0) return VerificationEffects.neutral();
        uint256 penalty = uint256(faults) * faults * penaltyBpsPerFaultSq;
        if (penalty > BPS) penalty = BPS;
        uint16 cap = uint16(BPS - penalty);
        return VerificationEffects.fault(cap, cap, uint16(BPS), 0);
    }

    function _resetService(uint256 agentId, bytes32 serviceHash, BillingServiceStatus storage service, uint256 epoch)
        private
    {
        BillingVerdict previous = _live(service, epoch);
        _uncount(agentId, service);
        service.verdict = BillingVerdict.NONE;
        service.cacheVerified = false;
        service.faultFlags = 0;
        service.inputExcessBps = 0;
        service.outputExcessBps = 0;
        service.epoch = 0;
        service.validUntilEpoch = 0;
        service.updatedAt = uint64(block.timestamp);
        delete _cache[agentId][serviceHash];
        if (previous != BillingVerdict.NONE) _emitChange(agentId, serviceHash, service, previous, epoch);
    }

    function _live(BillingServiceStatus storage service, uint256 epoch) private view returns (BillingVerdict) {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.NONE || epoch >= service.validUntilEpoch) return BillingVerdict.NONE;
        return stored;
    }

    /// @dev Sums the counters of the verdicts still live in `epoch`, up to the agent's latest expiry
    ///      (never more than `MAX_VALIDITY_EPOCHS` ahead), saturating at uint32.
    function _statusAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32, uint32) {
        uint256 clean;
        uint256 faults;
        uint256 verified;
        uint256 last = lastBillingExpiry[agentId];
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = _expiryCounts[agentId][until];
            clean += counts.clean;
            faults += counts.fault;
            verified += counts.cacheVerified;
        }
        return (_sat32(clean), _sat32(faults), _sat32(verified));
    }

    function _sat32(uint256 value) private pure returns (uint32) {
        return uint32(value > type(uint32).max ? type(uint32).max : value);
    }

    function _emitChange(
        uint256 agentId,
        bytes32 serviceHash,
        BillingServiceStatus storage service,
        BillingVerdict previous,
        uint256 epoch
    ) private {
        // Counted for audit writes and owner clears alike, so report rounds start over whenever the
        // service's FAULT state moves, whoever moved it.
        BillingVerdict current = service.verdict;
        if (previous != current && (previous == BillingVerdict.FAULT || current == BillingVerdict.FAULT)) {
            faultChanges[agentId][serviceHash] += 1;
        }
        emit BillingServiceStatusChanged(
            agentId, serviceHash, service.modelHash, previous, current, service.faultFlags, epoch, service.validUntilEpoch
        );
        (uint32 clean, uint32 faults, uint32 verified) = _statusAt(agentId, epoch);
        emit BillingStatusChanged(agentId, clean, faults, verified);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _checkReports(uint8 reports) private pure {
        if (reports == 0 || reports > MAX_REQUIRED_REPORTS) revert InvalidValue();
    }

    /// @dev A verdict, fault flags exactly when it is FAULT and only allowed ones, and a cache sample
    ///      that is either empty or in range.
    function _validateResult(ServiceBillingResult memory r) private view {
        if (r.serviceHash == bytes32(0) || r.verdict == BillingVerdict.NONE) revert InvalidResults();
        if (r.verdict == BillingVerdict.FAULT) {
            if (r.faultFlags == 0 || r.faultFlags & ~allowedFaultFlags != 0) revert InvalidResults();
        } else if (r.faultFlags != 0) {
            revert InvalidResults();
        }
        CacheSample memory s = r.cache;
        if (!_hasSample(s)) {
            if (s.probeVariant != BillingCodes.VARIANT_NONE || s.hBps != 0 || s.hLowBps != 0 || s.cacheFlags != 0) {
                revert InvalidResults();
            }
        } else if (s.probeVariant > BillingCodes.MAX_PROBE_VARIANT || s.hBps > BPS || s.hLowBps > s.hBps) {
            revert InvalidResults();
        }
        if (!_bpsOrUnmeasured(s.discountBps) || !_bpsOrUnmeasured(s.editShareBps) || !_bpsOrUnmeasured(s.retained7mBps))
        {
            revert InvalidResults();
        }
    }

    function _bpsOrUnmeasured(uint16 value) private pure returns (bool) {
        return value <= BPS || value == UNMEASURED_U16;
    }

    /// @dev Failing pools never block an audit; they only withhold credits and claim cuts.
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

    /// @dev Empty, or an `ipfs://` or `https://` link of at most `MAX_EVIDENCE_URI_BYTES` with no
    ///      spaces, control characters, quotes, angle brackets, backslashes or backticks.
    function _validateEvidenceUri(string calldata evidenceUri) private pure {
        bytes calldata b = bytes(evidenceUri);
        uint256 length = b.length;
        if (length == 0) return;
        uint256 start;
        if (length > 7 && bytes7(b[:7]) == bytes7("ipfs://")) start = 7;
        else if (length > 8 && bytes8(b[:8]) == bytes8("https://")) start = 8;
        if (start == 0 || length > MAX_EVIDENCE_URI_BYTES) revert InvalidEvidenceUri();
        for (uint256 i = start; i < length; ++i) {
            bytes1 c = b[i];
            if (c <= 0x20 || c == 0x7f || c == '"' || c == "'" || c == "<" || c == ">" || c == "\\" || c == "`") {
                revert InvalidEvidenceUri();
            }
        }
    }
}
