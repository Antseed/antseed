// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedModelAuditBase } from "../base/AntseedModelAuditBase.sol";
import { BillingRounds } from "../lib/BillingRounds.sol";

/// @notice Fault flags of `AntseedBillingAudits` results. A library, so they cost the audit contract
///         no code.
library BillingCodes {
    uint16 internal constant FAULT_INPUT_OVERBILL = 1 << 0;
    uint16 internal constant FAULT_OUTPUT_OVERBILL = 1 << 1;
    uint16 internal constant FAULT_IMPOSSIBLE_CACHE = 1 << 2;
    /// @notice Reserved: a signed claim above the response's own usage.
    uint16 internal constant FAULT_CLAIM_OVERCHARGE = 1 << 3;
    uint16 internal constant INITIAL_ALLOWED_FAULT_FLAGS = (1 << 4) - 1;
}

/// @notice Billing integrity and prompt-cache recognition audits, as a verification module that owns
///         its verdicts. It answers "does this seller bill truthfully and deliver prompt caching?",
///         apart from model audits, which answer "does this seller serve the genuine model?".
///         Admission, reporters and credits: `AntseedModelAuditBase`.
///
///         Verdicts per (agent, service, model), epoch and report round: CLEAN, FAULT (with the billing checks that
///         failed, `faultFlags`) or UNDETERMINED. A verdict is recorded once `requiredReports[verdict]` distinct
///         reporters report it (defaults: CLEAN 1, FAULT 2, UNDETERMINED 1); a FAULT needs that many reporters that can
///         still act behind the same failed check, and records only the checks that have them. Replacing a live FAULT
///         needs `faultReplacementReports` (default 2, as many as confirming one). A round moves whenever the service's
///         FAULT state moves, the owner clears it, or any auditor loses a role (`revocationNonce`). A report about the
///         grace epoch never replaces a newer one.
///
///         Cache prior: auditors classify a service's prompt caching off chain and report its status,
///         a conservative hit-rate bound (`cacheHLowBps`) and the cached-to-input price ratio
///         (`cacheDiscountBps`); the full measurement is behind `diagnosticsHash` and the evidence
///         link. Once `requiredCacheReports` reporters back one status for a key, it is published with
///         the lowest bound and the highest measured ratio (the least discount) of the reporters
///         backing it then, never an average, so a vote withdrawn or corrected never lingers. VERIFIED is
///         published only with a CLEAN verdict (MEASURED otherwise), and a confirmed impossible-cache
///         fault publishes IMPOSSIBLE. The prior lives as long as the service's verdict. Cache
///         recognition is routing data and never a fault: no discount, low recognition and no
///         recognition cost nothing.
///
///         Effects: live FAULTs cut the seller by `min(10,000, faults^2 * penaltyBpsPerFaultSq)` and
///         buyers by `buyerPenaltyShareBps` of that (all of it by default), and flag a fault;
///         otherwise live CLEAN services with verified caching give the seller and buyers
///         `min(verified * bonusBpsPerCacheVerified, maxBonusBps)` (0 at launch). The first FAULT
///         recorded for a service in an epoch also cuts the claim for that epoch of an agent with pool
///         power, fixed when recorded and never moved once the epoch is claimable. Billing faults
///         never cost good standing.
contract AntseedBillingAudits is AntseedModelAuditBase {
    /// @notice A ratio nobody measured.
    uint16 internal constant UNMEASURED_U16 = BillingRounds.UNMEASURED_U16;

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

    /// @param requiredCleanReports, requiredFaultReports, requiredUndeterminedReports Reporters a
    ///        verdict needs (1..5); a FAULT needs them behind one failed check.
    /// @param faultReplacementReports Reporters a verdict replacing a live FAULT needs at least (1..5).
    /// @param requiredCacheReports Reporters a cache status needs to be published (1..5).
    /// @param validityEpochs Epochs a verdict counts for, the audited one included (2..4).
    /// @param allowedFaultFlags The fault flags auditors may report, so new billing checks need no
    ///        redeployment (non-zero).
    /// @param penaltyBpsPerFaultSq Live and claim cut per squared FAULT count.
    /// @param buyerPenaltyShareBps Share of the seller's cut buyers take too (0..10,000).
    /// @param bonusBpsPerCacheVerified, maxBonusBps Bonus per cache-verified service (at most 500)
    ///        and in all (at most 1,000).
    struct BillingParams {
        uint8 requiredCleanReports;
        uint8 requiredFaultReports;
        uint8 requiredUndeterminedReports;
        uint8 faultReplacementReports;
        uint8 requiredCacheReports;
        uint8 validityEpochs;
        uint16 allowedFaultFlags;
        uint16 penaltyBpsPerFaultSq;
        uint16 buyerPenaltyShareBps;
        uint16 bonusBpsPerCacheVerified;
        uint16 maxBonusBps;
    }

    /// @param faultFlags Non-zero exactly for a FAULT.
    /// @param cacheStatus Classified off chain; UNMEASURED or IMPOSSIBLE (with the impossible-cache
    ///        flag) on a FAULT, VERIFIED only on a CLEAN.
    /// @param cacheHLowBps Conservative hit-rate bound; 0 unless VERIFIED, MEASURED or LOW.
    /// @param cacheDiscountBps Cached-to-input price ratio, or `UNMEASURED_U16`.
    /// @param diagnosticsHash keccak256 of the full off-chain measurement.
    struct ServiceBillingResult {
        uint256 agentId;
        bytes32 serviceHash;
        BillingVerdict verdict;
        uint16 faultFlags;
        CacheStatus cacheStatus;
        uint16 cacheHLowBps;
        uint16 cacheDiscountBps;
        bytes32 diagnosticsHash;
    }

    /// @dev Two storage slots: the model, then everything else.
    struct BillingServiceStatus {
        bytes32 modelHash;
        BillingVerdict verdict;
        CacheStatus cacheStatus;
        uint16 faultFlags;
        uint16 cacheHLowBps;
        uint16 cacheDiscountBps;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    /// @notice FAULTs recorded for an agent in an epoch, and the caps they set for it then.
    struct EpochFault {
        uint32 count;
        uint16 sellerCapBps;
        uint16 buyerCapBps;
    }

    struct ExpiryCounts {
        uint32 clean;
        uint32 fault;
        uint32 cacheVerified;
    }

    /// @notice Applies to live effects at once; an epoch's claim cut stays what it was when recorded.
    ///         Agents with verified caching recorded while the bonus was 0 get it once anyone calls
    ///         `verificationRegistry.syncActive` for them, or at their next audit.
    BillingParams private _params;

    /// @notice Whether a FAULT was confirmed for (epoch, agent, service, model); see `confirmationKey`.
    mapping(bytes32 confirmationKey => bool confirmed) public faultConfirmed;

    /// @dev Report bookkeeping per report key (epoch, agent, service, model, round).
    mapping(bytes32 reportKey => BillingRounds.Round round) private _rounds;

    // ── verdicts ──
    mapping(uint256 agentId => BillingRounds.Agent agent) private _agents;
    mapping(uint256 agentId => mapping(bytes32 serviceHash => uint256 clears)) private _serviceClears;
    mapping(uint256 epoch => mapping(uint256 agentId => EpochFault fault)) private _epochFaults;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(bytes32 serviceHash => bool recorded))) private
        _epochFaultRecorded;

    event ParamsSet(BillingParams params);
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
    /// @param reports Distinct reporters of `verdict` (for a FAULT: behind its best-backed check)
    ///        this epoch and round. @param required Reports `verdict` needs to be recorded.
    event ServiceBillingAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        bytes32 modelHash,
        ServiceBillingResult result,
        uint256 round,
        uint256 reports,
        uint256 required
    );
    event FaultConfirmed(
        uint256 indexed epoch,
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        uint16 faultFlags,
        uint256 reporters
    );
    /// @notice The service's verdict moved; `serviceStatus` has the rest.
    event BillingServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        BillingVerdict verdict,
        BillingVerdict previous,
        uint16 faultFlags,
        uint64 validUntilEpoch
    );
    event CachePriorSet(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        CacheStatus status,
        uint16 hLowBps,
        uint16 discountBps,
        uint64 validUntilEpoch
    );
    event BillingServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears);
    event EpochFaultRecorded(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochFault fault
    );
    event EpochFaultCleared(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, EpochFault fault
    );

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
            IAntseedAuditorRegistry(auditorRegistry_).ROLE_BILLING(),
            initialOwner
        )
    {
        BillingParams storage p = _params;
        p.requiredCleanReports = 1;
        p.requiredFaultReports = 2;
        p.requiredUndeterminedReports = 1;
        p.faultReplacementReports = 2;
        p.requiredCacheReports = 1;
        p.validityEpochs = 2;
        p.allowedFaultFlags = BillingCodes.INITIAL_ALLOWED_FAULT_FLAGS;
        p.penaltyBpsPerFaultSq = 1_000;
        p.buyerPenaltyShareBps = 10_000;
        p.maxBonusBps = 500;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setParams(BillingParams calldata p) external onlyOwner {
        BillingRounds.checkParams(p);
        _params = p;
        emit ParamsSet(p);
    }

    function params() external view returns (BillingParams memory) {
        return _params;
    }

    /// @notice Remediation for wrong billing verdicts: resets each listed service of `agentId` with its
    ///         cache prior, and moves its `reportRound`, so reports made before the clear stop
    ///         counting. Claim cuts already recorded stay; `clearEpochFault` removes those while the
    ///         epoch is not claimable.
    function clearBillingServiceStatuses(uint256 agentId, bytes32[] calldata serviceHashes) external onlyOwner {
        uint256 count = serviceHashes.length;
        if (count == 0 || count > MAX_CLEARS_PER_CALL) revert InvalidValue();
        uint256 epoch = currentEpoch();
        for (uint256 i; i < count; ++i) {
            bytes32 serviceHash = serviceHashes[i];
            uint256 clears = _serviceClears[agentId][serviceHash] + 1;
            _serviceClears[agentId][serviceHash] = clears;
            BillingRounds.reset(_agents[agentId], agentId, serviceHash, epoch);
            emit BillingServiceCleared(agentId, serviceHash, epoch, clears);
        }
    }

    /// @notice Removes a wrong FAULT from `epoch`'s claim cut; only while the epoch is not claimable.
    function clearEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash) external onlyOwner {
        if (verificationRegistry.claimableAt(epoch)) revert EpochFinal();
        if (!_epochFaultRecorded[epoch][agentId][serviceHash]) revert InvalidValue();
        _epochFaultRecorded[epoch][agentId][serviceHash] = false;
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
        uint256 count = serviceResults.length;
        Batch memory b = _admit(auditedEpoch, modelHash, evidenceHash, evidenceUri, count);
        uint256 tally = _reportAll(b, serviceResults);

        emit BillingModelAudited(
            modelHash, msg.sender, auditedEpoch, evidenceHash, evidenceUri, count, uint64(tally >> 64), uint64(tally)
        );
        _creditRoutine(auditedEpoch, modelHash, b.reporter, tally);
    }

    /// @dev Records each result, in (agentId, serviceHash) order; returns the credit tally (see
    ///      `_tally`).
    function _reportAll(Batch memory b, ServiceBillingResult[] calldata serviceResults)
        private
        returns (uint256 tally)
    {
        bool newAgent;
        bool skipAgent;
        bool stakedAgent;
        bool creditWorthy;
        uint256 previousAgent;
        bytes32 previousService;
        uint256 count = serviceResults.length;
        for (uint256 i; i < count; ++i) {
            ServiceBillingResult calldata result = serviceResults[i];
            if (
                result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            BillingRounds.validate(
                result, _params.allowedFaultFlags, BillingCodes.FAULT_IMPOSSIBLE_CACHE, UNMEASURED_U16
            );
            newAgent = i == 0 || result.agentId != previousAgent;
            if (newAgent) {
                (skipAgent, stakedAgent, creditWorthy) = _checkAgent(result.agentId, b.epoch, b.modelHash, b.reporter);
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            if (creditWorthy) tally = _tally(tally, newAgent, result.verdict != BillingVerdict.UNDETERMINED);
            _report(result, b, stakedAgent, creditWorthy);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    /// @dev Reads at most `BillingRounds.MAX_VALIDITY_EPOCHS` counters.
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        uint256 last = _agents[agentId].lastExpiry;
        if (last == 0) return VerificationEffects.neutral();
        uint256 epoch = currentEpoch();
        if (last <= epoch) return VerificationEffects.neutral();
        (, uint32 faults, uint32 verified) = _statusAt(agentId, epoch);
        if (faults != 0) return _faultEffect(faults);
        BillingParams memory p = _params;
        uint256 bonus = uint256(verified) * p.bonusBpsPerCacheVerified;
        uint256 maxBonus = p.maxBonusBps;
        return VerificationEffects.symmetricBonus(uint16(bonus > maxBonus ? maxBonus : bonus));
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        EpochFault memory f = _epochFaults[epoch][agentId];
        if (f.count == 0) return VerificationEffects.neutral();
        return VerificationEffects.fault(f.sellerCapBps, f.buyerCapBps, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The service's report round: only reports made in it count. It moves when the
    ///         service's FAULT state moves, when the owner clears it and when any auditor loses a role.
    function reportRound(uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonce());
    }

    /// @notice The report round of reports about `epoch`, under that epoch's roster.
    function reportRoundAt(uint256 epoch, uint256 agentId, bytes32 serviceHash) external view returns (uint256) {
        return _round(agentId, serviceHash, auditorRegistry.revocationNonceAt(epoch));
    }

    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (BillingServiceStatus memory) {
        return _agents[agentId].services[serviceHash];
    }

    /// @notice The audited cache prior for routing a buyer's first turns to the service, while its
    ///         verdict is live; UNMEASURED (bound 0, ratio `UNMEASURED_U16`) otherwise. Routing
    ///         compares `discountBps` with the seller's current price ratio off chain.
    function cachePrior(uint256 agentId, bytes32 serviceHash)
        public
        view
        returns (CacheStatus status, uint16 hLowBps, uint16 discountBps, uint64 validUntilEpoch)
    {
        BillingServiceStatus storage service = _agents[agentId].services[serviceHash];
        if (BillingRounds.liveVerdict(service, currentEpoch()) == BillingVerdict.NONE) {
            return (CacheStatus.UNMEASURED, 0, UNMEASURED_U16, 0);
        }
        return (service.cacheStatus, service.cacheHLowBps, service.cacheDiscountBps, service.validUntilEpoch);
    }

    /// @notice Whether the service bills cleanly and its caching is verified, now.
    function isCacheVerified(uint256 agentId, bytes32 serviceHash) external view returns (bool) {
        BillingServiceStatus storage service = _agents[agentId].services[serviceHash];
        return BillingRounds.liveVerdict(service, currentEpoch()) == BillingVerdict.CLEAN
            && service.cacheStatus == CacheStatus.VERIFIED;
    }

    function agentBillingStatus(uint256 agentId)
        public
        view
        returns (uint32 cleanCount, uint32 faultCount, uint32 cacheVerifiedCount)
    {
        if (_agents[agentId].lastExpiry == 0) return (0, 0, 0);
        return _statusAt(agentId, currentEpoch());
    }

    function isBillingClean(uint256 agentId) external view returns (bool) {
        (uint32 clean, uint32 faults,) = agentBillingStatus(agentId);
        return clean > 0 && faults == 0;
    }

    function epochFault(uint256 epoch, uint256 agentId) external view returns (EpochFault memory) {
        return _epochFaults[epoch][agentId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: REPORTS
    // ═══════════════════════════════════════════════════════════════════

    function _round(uint256 agentId, bytes32 serviceHash, uint256 nonce) private view returns (uint256) {
        return _agents[agentId].faultChanges[serviceHash] + _serviceClears[agentId][serviceHash] + nonce;
    }

    function _report(ServiceBillingResult calldata result, Batch memory b, bool stakedAgent, bool creditWorthy)
        private
    {
        uint256 agentId = result.agentId;
        bytes32 serviceHash = result.serviceHash;
        BillingVerdict verdict = result.verdict;
        uint256 epoch = b.epoch;
        bytes32 modelHash = b.modelHash;
        uint256 round = _round(agentId, serviceHash, b.nonce);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        (bool record, bool cacheMoved, uint16 confirmed) = BillingRounds.submit(
            _rounds[key],
            BillingRounds.Context({
                registry: auditorRegistry,
                role: requiredRole,
                epoch: epoch,
                modelHash: modelHash,
                reporter: b.reporter,
                roundNo: round,
                required: _required(verdict, _agents[agentId].services[serviceHash], b.nowEpoch),
                requiredCache: _params.requiredCacheReports
            }),
            result
        );
        if (!record) {
            if (cacheMoved) {
                BillingRounds.Verdict memory v = _verdict(result, modelHash, 0, epoch);
                if (BillingRounds.refresh(_agents[agentId], _rounds[key], v)) verificationRegistry.markActive(agentId);
            }
            return;
        }
        // The claim cut of the audited epoch lands even when a newer status already exists.
        if (verdict == BillingVerdict.FAULT && stakedAgent) _recordEpochFault(epoch, agentId, serviceHash);
        if (BillingRounds.recordVerdict(_agents[agentId], _rounds[key], _verdict(result, modelHash, confirmed, epoch)))
        {
            verificationRegistry.markActive(agentId);
        }
        if (verdict == BillingVerdict.FAULT) {
            _confirmFault(key, epoch, agentId, serviceHash, modelHash, confirmed, creditWorthy);
        }
    }

    /// @dev The first confirmation of a FAULT for (epoch, agent, service, model) pays every reporter
    ///      that still reports FAULT with a confirmed check and can still act.
    function _confirmFault(
        bytes32 key,
        uint256 epoch,
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        uint16 confirmed,
        bool creditWorthy
    ) private {
        bytes32 confirmation = confirmationKey(epoch, agentId, serviceHash, modelHash);
        if (faultConfirmed[confirmation]) return;
        faultConfirmed[confirmation] = true;
        uint256 paid = BillingRounds.payConfirmed(
            _rounds[key],
            BillingRounds.Payout(auditorRegistry, requiredRole, rewards, epoch, modelHash),
            confirmed,
            _confirmationBonus(creditWorthy, modelHash)
        );
        emit FaultConfirmed(epoch, agentId, serviceHash, modelHash, confirmed, paid);
    }

    /// @dev The first FAULT recorded for a service in an epoch adds to the agent's claim cut for it,
    ///      with the penalty parameters of that moment.
    function _recordEpochFault(uint256 epoch, uint256 agentId, bytes32 serviceHash) private {
        if (_epochFaultRecorded[epoch][agentId][serviceHash] || verificationRegistry.claimableAt(epoch)) return;
        _epochFaultRecorded[epoch][agentId][serviceHash] = true;
        EpochFault memory fault = _setEpochFault(epoch, agentId, _epochFaults[epoch][agentId].count + 1);
        emit EpochFaultRecorded(epoch, agentId, serviceHash, fault);
    }

    function _setEpochFault(uint256 epoch, uint256 agentId, uint32 count) private returns (EpochFault memory fault) {
        Effect memory e = _faultEffect(count);
        fault = EpochFault(count, e.sellerCapBps, e.buyerCapBps);
        _epochFaults[epoch][agentId] = fault;
    }

    function _faultEffect(uint32 faults) private view returns (Effect memory) {
        if (faults == 0) return VerificationEffects.neutral();
        BillingParams storage p = _params;
        uint256 penalty = uint256(faults) * faults * p.penaltyBpsPerFaultSq;
        if (penalty > BPS) penalty = BPS;
        uint16 buyerCap = uint16(BPS - (penalty * p.buyerPenaltyShareBps) / BPS);
        return VerificationEffects.fault(uint16(BPS - penalty), buyerCap, 0);
    }

    /// @dev Sums the counters of the verdicts still live in `epoch`, up to the agent's latest expiry
    ///      (never more than `BillingRounds.MAX_VALIDITY_EPOCHS` ahead), saturating at uint32.
    function _statusAt(uint256 agentId, uint256 epoch) private view returns (uint32, uint32, uint32) {
        uint256 clean;
        uint256 faults;
        uint256 verified;
        BillingRounds.Agent storage agent = _agents[agentId];
        uint256 last = agent.lastExpiry;
        for (uint256 until = epoch + 1; until <= last; ++until) {
            ExpiryCounts storage counts = agent.expiry[until];
            clean += counts.clean;
            faults += counts.fault;
            verified += counts.cacheVerified;
        }
        return (_sat32(clean), _sat32(faults), _sat32(verified));
    }

    function _sat32(uint256 value) private pure returns (uint32) {
        return uint32(value > type(uint32).max ? type(uint32).max : value);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL: CHECKS
    // ═══════════════════════════════════════════════════════════════════

    function _verdict(ServiceBillingResult calldata result, bytes32 modelHash, uint16 confirmed, uint256 epoch)
        private
        view
        returns (BillingRounds.Verdict memory)
    {
        BillingParams storage p = _params;
        return BillingRounds.Verdict({
            agentId: result.agentId,
            serviceHash: result.serviceHash,
            modelHash: modelHash,
            verdict: result.verdict,
            confirmed: confirmed,
            epoch: epoch,
            validityEpochs: p.validityEpochs,
            requiredCache: p.requiredCacheReports,
            bonusOn: p.bonusBpsPerCacheVerified != 0
        });
    }

    /// @dev Reporters `verdict` needs; replacing a FAULT live now takes at least `faultReplacementReports`.
    function _required(BillingVerdict verdict, BillingServiceStatus storage service, uint256 nowEpoch)
        private
        view
        returns (uint256 required)
    {
        BillingParams memory p = _params;
        if (verdict == BillingVerdict.FAULT) return p.requiredFaultReports;
        required = verdict == BillingVerdict.CLEAN ? p.requiredCleanReports : p.requiredUndeterminedReports;
        if (
            p.faultReplacementReports > required && BillingRounds.liveVerdict(service, nowEpoch) == BillingVerdict.FAULT
        ) {
            required = p.faultReplacementReports;
        }
    }
}
