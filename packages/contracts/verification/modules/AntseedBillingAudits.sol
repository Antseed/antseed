// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Check bit indices and flag masks for `AntseedBillingAudits`. Bits `0..4` are pre-assigned;
///         bits `5..15` can be enabled dynamically via `setCheckSeverity` without redeployment.
library BillingCodes {
    uint8 internal constant CHECK_INPUT_OVERBILL = 0;
    uint8 internal constant CHECK_OUTPUT_OVERBILL = 1;
    uint8 internal constant CHECK_IMPOSSIBLE_CACHE = 2;
    /// @notice Payment above signed usage (e.g. `PAID_ABOVE_USAGE`), starts in `OBSERVE` mode.
    uint8 internal constant CHECK_CLAIM_OVERCHARGE = 3;
    /// @notice Advertised price excessively above reference pricing on a high-usage model: off-chain
    ///         auditors evaluate models above the >10% usage threshold against market reference caps
    ///         and submit confirmed `FAULT`s with signed offer + reference snapshot evidence.
    uint8 internal constant CHECK_EXCESSIVE_PRICE = 4;

    uint16 internal constant FAULT_INPUT_OVERBILL = uint16(1) << CHECK_INPUT_OVERBILL;
    uint16 internal constant FAULT_OUTPUT_OVERBILL = uint16(1) << CHECK_OUTPUT_OVERBILL;
    uint16 internal constant FAULT_IMPOSSIBLE_CACHE = uint16(1) << CHECK_IMPOSSIBLE_CACHE;
    uint16 internal constant FAULT_CLAIM_OVERCHARGE = uint16(1) << CHECK_CLAIM_OVERCHARGE;
    uint16 internal constant FAULT_EXCESSIVE_PRICE = uint16(1) << CHECK_EXCESSIVE_PRICE;
}

/// @notice Billing integrity audits, as a penalty-only verification module that owns its verdicts.
///         It answers "does this seller bill truthfully and price within bounds?", apart from model
///         audits (KBF), which answer "does this seller serve the genuine model?".
///
///         Dynamic check categories: up to 16 billing check bits (`0..15`) map to an owner-configured
///         `Severity` category:
///         - `DISABLED`: check bit cannot be submitted.
///         - `OBSERVE`: shadow / canary rollout — recorded and emitted on chain with 0% penalty,
///           never overwrites a `CLEAN` verdict, never sets `FLAG_FAULT`, never cuts claims, and
///           never marks the agent active. Auditors may attach `OBSERVE` bits to `CLEAN`,
///           `UNDETERMINED` or `FAULT` results.
///         - `MINOR`: soft billing fault (default: `INPUT_OVERBILL`, 2 reports, 1,000 bps/fault^2).
///         - `SEVERE`: clear billing fraud (default: `OUTPUT_OVERBILL` and `IMPOSSIBLE_CACHE`,
///           2 reports, 5,000 bps/fault^2).
///         - `CRITICAL`: zero-incentive billing fault (default: `EXCESSIVE_PRICE`, 2 reports,
///           10,000 bps/fault^2 = 100% cut on a single flagged service).
///
///         Each category has its own `requiredReports`, quadratic penalty (`penaltyBpsPerFaultSq`),
///         whether it cuts the audited epoch's claim (`cutsClaim`), and whether live faults set
///         `FLAG_FAULT` (`setsFaultFlag`, turning off bonuses across all modules). New checks can be
///         enabled in `OBSERVE` mode first and promoted to `MINOR`, `SEVERE` or `CRITICAL` without
///         redeployment.
///
///         Verdicts and submission rules: any auditor holding `ROLE_BILLING` may submit one model's
///         sorted `(agent, service)` results while `verificationRegistry.isAuditWindowOpen(epoch)`
///         is open (the current epoch, or the previous epoch during `graceSeconds`). Unknown agents
///         are skipped; an auditor never audits an agent owned by itself or by its `payoutOfAt`
///         recipient. Votes are counted per auditor (`msg.sender`); a check bit confirms once
///         `categories[severity].requiredReports` distinct auditors back that bit in the same
///         `(epoch, agent, service, model, round)`. Replacing a live penalizing `FAULT` (`MINOR`,
///         `SEVERE` or `CRITICAL`) needs at least `faultReplacementReports` (default 2). A report
///         about the grace epoch never replaces a live status from a newer epoch, though its claim
///         cut still lands while the epoch is not claimable. A round moves whenever a service enters,
///         escalates, extends or leaves a penalizing fault, when the owner clears it, when check
///         severities change (`configRound`), or when any auditor loses a role (`revocationNonceAt`).
///
///         Effects: live penalizing faults cut seller and buyer symmetrically by
///         `min(10,000, minor^2 * minorPenalty + severe^2 * severePenalty + critical^2 * criticalPenalty)`
///         (matching the verification registry's `buyer <= seller` invariant) and flag a fault if
///         configured. Clean or observe-only agents are never marked active and cost settlements
///         nothing. The highest claim-cutting severity recorded for a service in an epoch updates the
///         agent's frozen `EpochFault` seller claim cap while `!claimableAt(epoch)`. Billing faults
///         never cost good standing.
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

    enum Severity {
        DISABLED,
        OBSERVE,
        MINOR,
        SEVERE,
        CRITICAL
    }

    /// @param requiredReports Distinct auditors needed behind the same check bit (1..5).
    /// @param penaltyBpsPerFaultSq Live and claim cut per squared faulted service (0..10,000; 0 for OBSERVE).
    /// @param cutsClaim Whether confirmed faults cut the audited epoch's claim (false for OBSERVE).
    /// @param setsFaultFlag Whether live faults set `FLAG_FAULT` (false for OBSERVE).
    struct CategoryConfig {
        uint8 requiredReports;
        uint16 penaltyBpsPerFaultSq;
        bool cutsClaim;
        bool setsFaultFlag;
    }

    /// @param faultFlags For `FAULT`: non-zero mask of enabled check bits. For `CLEAN` /
    ///        `UNDETERMINED`: 0 or a mask of `OBSERVE` check bits only.
    struct ServiceBillingResult {
        uint256 agentId;
        bytes32 serviceHash;
        BillingVerdict verdict;
        uint16 faultFlags;
    }

    /// @dev Two storage slots: `modelHash`, then everything else (30 bytes).
    struct BillingServiceStatus {
        bytes32 modelHash;
        BillingVerdict verdict;
        Severity severity;
        uint16 faultFlags;
        uint16 observedFlags;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    /// @notice Penalizing faults recorded for an agent in an epoch, and the frozen claim cap they set.
    struct EpochFault {
        uint32 minorCount;
        uint32 severeCount;
        uint32 criticalCount;
        uint16 sellerCapBps;
    }

    struct ExpiryCounts {
        uint32 clean;
        uint32 minorFault;
        uint32 severeFault;
        uint32 criticalFault;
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

    struct FlagEvaluation {
        uint16 confirmedPenalizing;
        Severity confirmedSeverity;
        bool hasMinor;
        bool hasSevere;
        bool hasCritical;
        uint16 confirmedObserved;
        uint256 bestReports;
        uint256 bestRequired;
    }

    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 public immutable requiredRole;

    // ── report & check configuration (packed into one slot) ──
    uint8 public requiredCleanReports = 1;
    uint8 public requiredUndeterminedReports = 1;
    uint8 public faultReplacementReports = 2;
    uint8 public validityEpochs = 2;
    /// @notice Bitmask of check bits with severity != `DISABLED`.
    uint16 public enabledChecks;
    /// @notice Bitmask of check bits with severity == `OBSERVE`.
    uint16 public observeChecks;
    /// @notice Bumped whenever any check bit changes severity, starting a fresh report round.
    uint64 public configRound;

    Severity[16] private _checkSeverity;
    mapping(Severity category => CategoryConfig config) private _categories;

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
    mapping(uint256 epoch => mapping(uint256 agentId => EpochFault fault)) private _epochFaults;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(bytes32 serviceHash => Severity recorded))) private
        _epochFaultSeverity;

    event ReportParamsSet(
        uint8 requiredCleanReports,
        uint8 requiredUndeterminedReports,
        uint8 faultReplacementReports,
        uint8 validityEpochs
    );
    event CategoryConfigSet(Severity indexed category, CategoryConfig config);
    event CheckSeveritySet(uint8 indexed checkBit, Severity severity, uint64 configRound);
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
        Severity severity,
        uint16 faultFlags,
        uint64 validUntilEpoch
    );
    event BillingServiceCleared(
        uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 roundNonce
    );
    event EpochFaultRecorded(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, Severity severity, EpochFault fault
    );
    event EpochFaultCleared(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochFault fault
    );
    event AuditCredited(
        uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);

    error NotAuditor();
    error InvalidResults();
    error EpochClosed();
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
        requiredRole = IAntseedAuditorRegistry(auditorRegistry_).ROLE_BILLING();

        _categories[Severity.OBSERVE] =
            CategoryConfig({ requiredReports: 1, penaltyBpsPerFaultSq: 0, cutsClaim: false, setsFaultFlag: false });
        _categories[Severity.MINOR] =
            CategoryConfig({ requiredReports: 2, penaltyBpsPerFaultSq: 1_000, cutsClaim: true, setsFaultFlag: true });
        _categories[Severity.SEVERE] =
            CategoryConfig({ requiredReports: 2, penaltyBpsPerFaultSq: 5_000, cutsClaim: true, setsFaultFlag: true });
        _categories[Severity.CRITICAL] =
            CategoryConfig({ requiredReports: 2, penaltyBpsPerFaultSq: 10_000, cutsClaim: true, setsFaultFlag: true });

        _setCheckBit(BillingCodes.CHECK_INPUT_OVERBILL, Severity.MINOR);
        _setCheckBit(BillingCodes.CHECK_OUTPUT_OVERBILL, Severity.SEVERE);
        _setCheckBit(BillingCodes.CHECK_IMPOSSIBLE_CACHE, Severity.SEVERE);
        _setCheckBit(BillingCodes.CHECK_CLAIM_OVERCHARGE, Severity.OBSERVE);
        _setCheckBit(BillingCodes.CHECK_EXCESSIVE_PRICE, Severity.CRITICAL);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setReportParams(
        uint8 requiredCleanReports_,
        uint8 requiredUndeterminedReports_,
        uint8 faultReplacementReports_,
        uint8 validityEpochs_
    ) external onlyOwner {
        if (
            !_reportsOk(requiredCleanReports_) || !_reportsOk(requiredUndeterminedReports_)
                || !_reportsOk(faultReplacementReports_) || validityEpochs_ < MIN_VALIDITY_EPOCHS
                || validityEpochs_ > MAX_VALIDITY_EPOCHS
        ) revert InvalidValue();
        requiredCleanReports = requiredCleanReports_;
        requiredUndeterminedReports = requiredUndeterminedReports_;
        faultReplacementReports = faultReplacementReports_;
        validityEpochs = validityEpochs_;
        emit ReportParamsSet(
            requiredCleanReports_, requiredUndeterminedReports_, faultReplacementReports_, validityEpochs_
        );
    }

    /// @notice Configures a severity category (`OBSERVE`, `MINOR`, `SEVERE` or `CRITICAL`). Live
    ///         effects follow immediately; already-recorded epoch claim cuts stay frozen.
    function setCategoryConfig(Severity category, CategoryConfig calldata config) external onlyOwner {
        if (category == Severity.DISABLED || !_reportsOk(config.requiredReports) || config.penaltyBpsPerFaultSq > BPS) {
            revert InvalidValue();
        }
        if (
            category == Severity.OBSERVE
                && (config.penaltyBpsPerFaultSq != 0 || config.cutsClaim || config.setsFaultFlag)
        ) {
            revert InvalidValue();
        }
        _categories[category] = config;
        emit CategoryConfigSet(category, config);
    }

    /// @notice Assigns check bit `checkBit` (`0..15`) to `severity`. Changing a bit's severity bumps
    ///         `configRound`, starting a fresh report round so pending votes never mix severities.
    function setCheckSeverity(uint8 checkBit, Severity severity) external onlyOwner {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        if (_checkSeverity[checkBit] == severity) return;
        _setCheckBit(checkBit, severity);
        uint64 nextRound = ++configRound;
        emit CheckSeveritySet(checkBit, severity, nextRound);
    }

    /// @notice Batch version of `setCheckSeverity`; bumps `configRound` at most once if anything changed.
    function setCheckSeverities(uint8[] calldata checkBits, Severity[] calldata severities) external onlyOwner {
        uint256 count = checkBits.length;
        if (count == 0 || count != severities.length || count > MAX_CHECKS) revert InvalidValue();
        bool changed;
        for (uint256 i; i < count; ++i) {
            uint8 bit = checkBits[i];
            if (bit >= MAX_CHECKS) revert InvalidValue();
            if (_checkSeverity[bit] != severities[i]) {
                _setCheckBit(bit, severities[i]);
                changed = true;
            }
        }
        if (!changed) return;
        uint64 nextRound = ++configRound;
        for (uint256 i; i < count; ++i) {
            emit CheckSeveritySet(checkBits[i], severities[i], nextRound);
        }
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

    /// @notice Remediation for wrong billing verdicts: resets each listed service of `agentId` and
    ///         moves its `reportRound`, so reports made before the clear stop counting. Claim cuts
    ///         already recorded stay; `clearEpochFault` removes those while the epoch is not claimable.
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

    /// @notice Removes a wrong FAULT from `epoch`'s claim cut while the epoch is not claimable.
    ///         Never worsens the remaining claim cap even if category penalties were raised since.
    function clearEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash) external onlyOwner {
        if (verificationRegistry.claimableAt(epoch)) revert EpochFinal();
        Severity prev = _epochFaultSeverity[epoch][agentId][serviceHash];
        if (prev == Severity.DISABLED) revert InvalidValue();
        _epochFaultSeverity[epoch][agentId][serviceHash] = Severity.DISABLED;
        EpochFault storage f = _epochFaults[epoch][agentId];
        if (prev == Severity.MINOR) f.minorCount -= 1;
        else if (prev == Severity.SEVERE) f.severeCount -= 1;
        else f.criticalCount -= 1;
        if (f.minorCount == 0 && f.severeCount == 0 && f.criticalCount == 0) {
            f.sellerCapBps = 0;
        } else {
            uint16 recomputed = _faultCap(f.minorCount, f.severeCount, f.criticalCount);
            if (recomputed > f.sellerCapBps) f.sellerCapBps = recomputed;
        }
        emit EpochFaultCleared(epoch, agentId, serviceHash, f);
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
                (skipAgent, stakedAgent) = _checkAgent(result.agentId, auditedEpoch, modelHash, payout);
                if (stakedAgent) anyStaked = true;
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            _report(result, auditedEpoch, nowEpoch, modelHash, nonce, stakedAgent, observe);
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
        (, uint32 minor, uint32 severe, uint32 critical) = _statusAt(agentId, epoch);
        if (minor == 0 && severe == 0 && critical == 0) return VerificationEffects.neutral();
        return _liveFaultEffect(minor, severe, critical);
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        EpochFault memory f = _epochFaults[epoch][agentId];
        if (f.minorCount == 0 && f.severeCount == 0 && f.criticalCount == 0) return VerificationEffects.neutral();
        return VerificationEffects.fault(f.sellerCapBps, f.sellerCapBps, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function categoryConfig(Severity category) external view returns (CategoryConfig memory) {
        return _categories[category];
    }

    function checkSeverity(uint8 checkBit) external view returns (Severity) {
        if (checkBit >= MAX_CHECKS) revert InvalidValue();
        return _checkSeverity[checkBit];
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

    function agentBillingStatus(uint256 agentId)
        public
        view
        returns (uint32 cleanCount, uint32 minorFaultCount, uint32 severeFaultCount, uint32 criticalFaultCount)
    {
        if (_lastExpiry[agentId] == 0) return (0, 0, 0, 0);
        return _statusAt(agentId, currentEpoch());
    }

    function isBillingClean(uint256 agentId) external view returns (bool) {
        (uint32 clean, uint32 minor, uint32 severe, uint32 critical) = agentBillingStatus(agentId);
        return clean > 0 && minor == 0 && severe == 0 && critical == 0;
    }

    function epochFault(uint256 epoch, uint256 agentId) external view returns (EpochFault memory) {
        return _epochFaults[epoch][agentId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS & CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _roundNonce[agentId][serviceHash] + configRound + nonce;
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
        ServiceBillingResult calldata result,
        uint256 epoch,
        uint256 nowEpoch,
        bytes32 modelHash,
        uint256 nonce,
        bool stakedAgent,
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
                agentId, serviceHash, msg.sender, modelHash, verdict, flags, roundNo, ev.bestReports, ev.bestRequired
            );
            if (ev.confirmedPenalizing == 0) return;
            uint16 newPenalizing = ev.confirmedPenalizing & ~r.recordedFlags;
            if (!addsFlagSupport && newPenalizing == 0) return;
            r.recordedFlags |= ev.confirmedPenalizing;
            if (stakedAgent) {
                Severity claimSev = _claimSeverity(ev.hasMinor, ev.hasSevere, ev.hasCritical);
                if (claimSev != Severity.DISABLED) _recordEpochFault(epoch, agentId, serviceHash, claimSev);
            }
            _recordFault(
                agentId,
                serviceHash,
                modelHash,
                ev.confirmedPenalizing,
                ev.confirmedSeverity,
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

    function _evaluateFlags(uint256 counters, uint16 flags) private view returns (FlagEvaluation memory ev) {
        uint8 obsReq = _categories[Severity.OBSERVE].requiredReports;
        uint8 minReq = _categories[Severity.MINOR].requiredReports;
        uint8 sevReq = _categories[Severity.SEVERE].requiredReports;
        uint8 critReq = _categories[Severity.CRITICAL].requiredReports;
        bool sawPenalizing;
        for (uint256 b; b < MAX_CHECKS; ++b) {
            uint16 mask = uint16(1 << b);
            if (flags & mask == 0) continue;
            Severity sev = _checkSeverity[b];
            uint256 bitReports = (counters >> (16 * b)) & 0xffff;
            uint8 req = sev == Severity.CRITICAL
                ? critReq
                : (sev == Severity.SEVERE ? sevReq : (sev == Severity.MINOR ? minReq : obsReq));
            bool penalizing = sev >= Severity.MINOR;
            if (penalizing && (!sawPenalizing || bitReports > ev.bestReports)) {
                sawPenalizing = true;
                ev.bestReports = bitReports;
                ev.bestRequired = req;
            } else if (!sawPenalizing && bitReports > ev.bestReports) {
                ev.bestReports = bitReports;
                ev.bestRequired = req;
            }
            if (bitReports < req) continue;
            if (sev == Severity.OBSERVE) {
                ev.confirmedObserved |= mask;
            } else {
                ev.confirmedPenalizing |= mask;
                if (sev == Severity.CRITICAL) {
                    ev.hasCritical = true;
                    ev.confirmedSeverity = Severity.CRITICAL;
                } else if (sev == Severity.SEVERE) {
                    ev.hasSevere = true;
                    if (ev.confirmedSeverity < Severity.SEVERE) ev.confirmedSeverity = Severity.SEVERE;
                } else {
                    ev.hasMinor = true;
                    if (ev.confirmedSeverity < Severity.MINOR) ev.confirmedSeverity = Severity.MINOR;
                }
            }
        }
    }

    function _claimSeverity(bool hasMinor, bool hasSevere, bool hasCritical) private view returns (Severity) {
        if (hasCritical && _categories[Severity.CRITICAL].cutsClaim) return Severity.CRITICAL;
        if (hasSevere && _categories[Severity.SEVERE].cutsClaim) return Severity.SEVERE;
        if (hasMinor && _categories[Severity.MINOR].cutsClaim) return Severity.MINOR;
        return Severity.DISABLED;
    }

    function _requiredNonFault(BillingVerdict verdict, uint256 agentId, bytes32 serviceHash, uint256 nowEpoch)
        private
        view
        returns (uint256 required)
    {
        required = verdict == BillingVerdict.CLEAN ? requiredCleanReports : requiredUndeterminedReports;
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        if (
            faultReplacementReports > required && _liveVerdict(service, nowEpoch) == BillingVerdict.FAULT
                && service.severity >= Severity.MINOR
        ) {
            required = faultReplacementReports;
        }
    }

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
        Severity confirmedSeverity,
        uint16 observedFlags,
        uint256 epoch,
        uint256 nowEpoch
    ) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        if (epoch < service.epoch) return;

        bool sameEpochFault =
            service.modelHash == modelHash && service.verdict == BillingVerdict.FAULT && service.epoch == epoch;
        BillingVerdict previous = _liveVerdict(service, nowEpoch);
        Severity prevLiveSeverity = previous == BillingVerdict.FAULT ? service.severity : Severity.DISABLED;
        uint16 prevFlags = sameEpochFault ? service.faultFlags : 0;
        uint16 mergedFlags = prevFlags | confirmedFlags;
        Severity baseSeverity = sameEpochFault ? service.severity : Severity.DISABLED;
        Severity newSeverity = confirmedSeverity > baseSeverity ? confirmedSeverity : baseSeverity;
        uint16 mergedObserved = (sameEpochFault ? service.observedFlags : 0) | observedFlags;
        uint64 validUntil = uint64(epoch + validityEpochs);

        if (
            sameEpochFault && mergedFlags == service.faultFlags && newSeverity == service.severity
                && mergedObserved == service.observedFlags && validUntil == service.validUntilEpoch
        ) return;

        _uncount(agentId, service);
        service.modelHash = modelHash;
        service.verdict = BillingVerdict.FAULT;
        service.severity = newSeverity;
        service.faultFlags = mergedFlags;
        service.observedFlags = mergedObserved;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntil;
        _count(agentId, service);

        if (previous != BillingVerdict.FAULT) service.updatedAt = uint64(block.timestamp);
        if (
            prevLiveSeverity < Severity.MINOR || mergedFlags != prevFlags || newSeverity > prevLiveSeverity
                || !sameEpochFault
        ) {
            _roundNonce[agentId][serviceHash] += 1;
        }
        verificationRegistry.markActive(agentId);
        emit BillingServiceStatusChanged(
            agentId, serviceHash, modelHash, BillingVerdict.FAULT, previous, newSeverity, mergedFlags, validUntil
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
        Severity prevLiveSeverity = previous == BillingVerdict.FAULT ? service.severity : Severity.DISABLED;
        uint64 validUntil = uint64(epoch + validityEpochs);
        uint16 mergedObserved = (sameModelEpoch ? service.observedFlags : 0) | observedFlags;

        if (
            sameModelEpoch && service.verdict == verdict && service.validUntilEpoch == validUntil
                && service.observedFlags == mergedObserved
        ) return;

        _uncount(agentId, service);
        service.modelHash = modelHash;
        service.verdict = verdict;
        service.severity = Severity.DISABLED;
        service.faultFlags = 0;
        service.observedFlags = mergedObserved;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = validUntil;
        _count(agentId, service);

        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        if (prevLiveSeverity >= Severity.MINOR) _roundNonce[agentId][serviceHash] += 1;
        emit BillingServiceStatusChanged(
            agentId, serviceHash, modelHash, verdict, previous, Severity.DISABLED, 0, validUntil
        );
    }

    function _resetService(uint256 agentId, bytes32 serviceHash, uint256 epoch) private {
        BillingServiceStatus storage service = _services[agentId][serviceHash];
        BillingVerdict previous = _liveVerdict(service, epoch);
        bytes32 modelHash = service.modelHash;
        _uncount(agentId, service);
        service.modelHash = bytes32(0);
        service.verdict = BillingVerdict.NONE;
        service.severity = Severity.DISABLED;
        service.faultFlags = 0;
        service.observedFlags = 0;
        service.epoch = 0;
        service.validUntilEpoch = 0;
        service.updatedAt = uint64(block.timestamp);
        if (previous != BillingVerdict.NONE) {
            emit BillingServiceStatusChanged(
                agentId, serviceHash, modelHash, BillingVerdict.NONE, previous, Severity.DISABLED, 0, 0
            );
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
        } else if (service.severity == Severity.MINOR) {
            counts.minorFault += 1;
        } else if (service.severity == Severity.SEVERE) {
            counts.severeFault += 1;
        } else if (service.severity == Severity.CRITICAL) {
            counts.criticalFault += 1;
        }
    }

    function _uncount(uint256 agentId, BillingServiceStatus storage service) private {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.CLEAN) {
            _expiryCounts[agentId][service.validUntilEpoch].clean -= 1;
        } else if (stored == BillingVerdict.FAULT) {
            ExpiryCounts storage counts = _expiryCounts[agentId][service.validUntilEpoch];
            if (service.severity == Severity.MINOR) counts.minorFault -= 1;
            else if (service.severity == Severity.SEVERE) counts.severeFault -= 1;
            else if (service.severity == Severity.CRITICAL) counts.criticalFault -= 1;
        }
    }

    function _recordEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash, Severity severity) private {
        if (verificationRegistry.claimableAt(epoch)) return;
        Severity prev = _epochFaultSeverity[epoch][agentId][serviceHash];
        if (severity <= prev) return;
        _epochFaultSeverity[epoch][agentId][serviceHash] = severity;
        EpochFault storage f = _epochFaults[epoch][agentId];
        bool hadPrior = f.minorCount != 0 || f.severeCount != 0 || f.criticalCount != 0;
        if (prev == Severity.MINOR) f.minorCount -= 1;
        else if (prev == Severity.SEVERE) f.severeCount -= 1;
        if (severity == Severity.MINOR) f.minorCount += 1;
        else if (severity == Severity.SEVERE) f.severeCount += 1;
        else f.criticalCount += 1;
        uint16 cap = _faultCap(f.minorCount, f.severeCount, f.criticalCount);
        if (!hadPrior || cap < f.sellerCapBps) f.sellerCapBps = cap;
        emit EpochFaultRecorded(epoch, agentId, serviceHash, severity, f);
    }

    function _liveFaultEffect(uint32 minor, uint32 severe, uint32 critical) private view returns (Effect memory) {
        CategoryConfig storage minorCfg = _categories[Severity.MINOR];
        CategoryConfig storage severeCfg = _categories[Severity.SEVERE];
        CategoryConfig storage criticalCfg = _categories[Severity.CRITICAL];
        uint256 penalty = _penalty(
            minor,
            minorCfg.penaltyBpsPerFaultSq,
            severe,
            severeCfg.penaltyBpsPerFaultSq,
            critical,
            criticalCfg.penaltyBpsPerFaultSq
        );
        bool setsFault = (minor != 0 && minorCfg.setsFaultFlag) || (severe != 0 && severeCfg.setsFaultFlag)
            || (critical != 0 && criticalCfg.setsFaultFlag);
        if (penalty == 0 && !setsFault) return VerificationEffects.neutral();
        uint16 cap = uint16(BPS - penalty);
        return setsFault ? VerificationEffects.fault(cap, cap, 0) : Effect(cap, cap, 0, 0, 0);
    }

    function _faultCap(uint32 minor, uint32 severe, uint32 critical) private view returns (uint16) {
        uint256 penalty = _penalty(
            minor,
            _categories[Severity.MINOR].penaltyBpsPerFaultSq,
            severe,
            _categories[Severity.SEVERE].penaltyBpsPerFaultSq,
            critical,
            _categories[Severity.CRITICAL].penaltyBpsPerFaultSq
        );
        return uint16(BPS - penalty);
    }

    function _penalty(
        uint32 minor,
        uint16 minorBpsPerSq,
        uint32 severe,
        uint16 severeBpsPerSq,
        uint32 critical,
        uint16 criticalBpsPerSq
    ) private pure returns (uint256 penalty) {
        penalty = uint256(minor) * minor * minorBpsPerSq + uint256(severe) * severe * severeBpsPerSq + uint256(critical)
            * critical * criticalBpsPerSq;
        if (penalty > BPS) penalty = BPS;
    }

    function _statusAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32, uint32, uint32) {
        uint256 clean;
        uint256 minor;
        uint256 severe;
        uint256 critical;
        uint256 last = _lastExpiry[agentId];
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = _expiryCounts[agentId][until];
            clean += counts.clean;
            minor += counts.minorFault;
            severe += counts.severeFault;
            critical += counts.criticalFault;
        }
        return (_sat32(clean), _sat32(minor), _sat32(severe), _sat32(critical));
    }

    function _liveVerdict(BillingServiceStatus storage service, uint256 epoch) private view returns (BillingVerdict) {
        BillingVerdict stored = service.verdict;
        if (stored == BillingVerdict.NONE || epoch >= service.validUntilEpoch) return BillingVerdict.NONE;
        return stored;
    }

    function _setCheckBit(uint8 checkBit, Severity severity) private {
        _checkSeverity[checkBit] = severity;
        uint16 mask = uint16(1) << checkBit;
        if (severity == Severity.DISABLED) enabledChecks &= ~mask;
        else enabledChecks |= mask;
        if (severity == Severity.OBSERVE) observeChecks |= mask;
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
