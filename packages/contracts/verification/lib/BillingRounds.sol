// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { AntseedBillingAudits as Billing, BillingCodes } from "../modules/AntseedBillingAudits.sol";
import { AntseedModelAuditBase } from "../base/AntseedModelAuditBase.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";

/// @notice The bookkeeping of `AntseedBillingAudits`: per report round who reported what, the
///         fault-check quorum and the cache-status quorum; per agent its services' verdicts, cache
///         priors and expiry counters. Internal, so it compiles into the audit contract and emits
///         that contract's events.
library BillingRounds {
    uint16 internal constant BPS = 10_000;
    /// @notice A ratio nobody measured.
    uint16 internal constant UNMEASURED_U16 = type(uint16).max;
    /// @notice Most epochs a verdict can count for, including the one it was given in. Bounds
    ///         `liveEffect` to this many counter reads.
    uint8 internal constant MAX_VALIDITY_EPOCHS = 4;
    /// @notice A verdict about the grace epoch must still be live when it lands.
    uint8 internal constant MIN_VALIDITY_EPOCHS = 2;
    uint8 internal constant MAX_REQUIRED_REPORTS = 5;
    uint16 internal constant MAX_BONUS_PER_SERVICE_BPS = 500;
    uint16 internal constant MAX_BONUS_BPS = 1_000;

    /// @dev One reporter's report in a round, in one storage slot: its verdict and fault checks, its
    ///      cache vote (status, bound and ratio), whether it is listed as a FAULT or cache reporter,
    ///      and the auditor key it first reported FAULT with (checked for `canActAt`).
    struct Report {
        Billing.BillingVerdict verdict;
        Billing.CacheStatus cacheStatus;
        uint16 faultFlags;
        uint16 cacheHLowBps;
        uint16 cacheDiscountBps;
        bool faultListed;
        bool cacheListed;
        address auditor;
    }

    /// @dev One report: where it lands and what its verdict needs.
    /// @param roundNo The service's report round. @param required Reporters the verdict needs.
    struct Context {
        IAntseedAuditorRegistry registry;
        uint32 role;
        uint256 epoch;
        bytes32 modelHash;
        address reporter;
        uint256 roundNo;
        uint256 required;
        uint8 requiredCache;
    }

    /// @dev An agent's verdicts.
    /// @param services Each service's status.
    /// @param expiry Counters of CLEAN, FAULT and cache-verified verdicts by the epoch they stop
    ///        counting in.
    /// @param lastExpiry The latest expiry any of the agent's CLEAN or FAULT verdicts ever had.
    /// @param faultChanges Per service, how often its FAULT state moved (part of its report round).
    struct Agent {
        mapping(bytes32 serviceHash => Billing.BillingServiceStatus status) services;
        mapping(uint256 validUntilEpoch => Billing.ExpiryCounts counts) expiry;
        uint64 lastExpiry;
        mapping(bytes32 serviceHash => uint256 changes) faultChanges;
    }

    /// @dev A verdict to record for a service from a round.
    /// @param bonusOn Whether verified caching earns a bonus now.
    struct Verdict {
        uint256 agentId;
        bytes32 serviceHash;
        bytes32 modelHash;
        Billing.BillingVerdict verdict;
        uint16 confirmed;
        uint256 epoch;
        uint8 validityEpochs;
        uint8 requiredCache;
        bool bonusOn;
    }

    /// @dev Who may be paid a confirmation bonus and from where.
    struct Payout {
        IAntseedAuditorRegistry registry;
        uint32 role;
        IAntseedVerificationRewards rewards;
        uint256 epoch;
        bytes32 modelHash;
    }

    /// @param counts Reporters per verdict.
    /// @param faultBits 16 counters of 16 bits: reporters behind each fault flag bit.
    /// @param faultReporters Reporters that ever reported FAULT in the round, once each.
    /// @param cacheReporters Reporters that ever cast a cache vote in the round, once each.
    /// @param recordedVerdicts Bit `verdict` is set once that verdict was recorded from the round.
    /// @param readyCache The status that last reached the cache quorum.
    /// @param cacheVotes Reporters now behind each cache status.
    struct Round {
        mapping(Billing.BillingVerdict verdict => uint256 reports) counts;
        mapping(address reporter => Report report) reports;
        uint256 faultBits;
        address[] faultReporters;
        address[] cacheReporters;
        uint8 recordedVerdicts;
        Billing.CacheStatus readyCache;
        mapping(Billing.CacheStatus status => uint16 votes) cacheVotes;
    }

    /// @notice Records `ctx.reporter`'s report (made by `msg.sender`) in the round. Returns whether
    ///         the verdict is to be recorded now: it has its quorum (a FAULT: the `confirmed` checks),
    ///         and the report adds support or the round has not recorded that verdict yet, so one
    ///         reporter can never flip a service back and forth. `cacheMoved`: whether the round's
    ///         publishable cache prior may have changed.
    function submit(Round storage round, Context memory ctx, Billing.ServiceBillingResult calldata result)
        internal
        returns (bool record, bool cacheMoved, uint16 confirmed)
    {
        bool addsSupport;
        (addsSupport, cacheMoved) = _vote(round, ctx.reporter, result, ctx.requiredCache);
        Billing.BillingVerdict verdict = result.verdict;
        bool fault = verdict == Billing.BillingVerdict.FAULT;
        uint256 reports;
        if (fault) {
            (reports, confirmed) =
                _faultQuorum(round, ctx.registry, ctx.role, ctx.epoch, result.faultFlags, ctx.required);
        } else {
            reports = round.counts[verdict];
        }
        emit Billing.ServiceBillingAudited(
            result.agentId, result.serviceHash, msg.sender, ctx.modelHash, result, ctx.roundNo, reports, ctx.required
        );
        uint8 bit = uint8(1) << uint8(verdict);
        uint8 recorded = round.recordedVerdicts;
        if ((fault ? confirmed == 0 : reports < ctx.required) || (!addsSupport && recorded & bit != 0)) {
            return (false, cacheMoved, confirmed);
        }
        round.recordedVerdicts = recorded | bit;
        record = true;
    }

    /// @dev Moves `reporter`'s report (made by `msg.sender`) to `result`. A FAULT withdraws the
    ///      reporter's cache vote. Returns whether the report adds support it did not give yet, and
    ///      whether the round's publishable cache prior may have changed.
    function _vote(
        Round storage round,
        address reporter,
        Billing.ServiceBillingResult calldata result,
        uint8 requiredCache
    ) private returns (bool addsSupport, bool cacheMoved) {
        Report storage report = round.reports[reporter];
        Billing.BillingVerdict verdict = result.verdict;
        uint16 flags = result.faultFlags;
        Billing.BillingVerdict previous = report.verdict;
        uint16 previousFlags = report.faultFlags;
        addsSupport = previous != verdict || previousFlags != flags;
        if (previous != verdict) {
            if (previous != Billing.BillingVerdict.NONE) round.counts[previous] -= 1;
            round.counts[verdict] += 1;
            report.verdict = verdict;
        }
        if (previousFlags != flags) {
            round.faultBits = round.faultBits + spreadBits(flags & ~previousFlags) - spreadBits(previousFlags & ~flags);
            report.faultFlags = flags;
        }
        bool fault = verdict == Billing.BillingVerdict.FAULT;
        if (fault && !report.faultListed) {
            report.faultListed = true;
            report.auditor = msg.sender;
            round.faultReporters.push(reporter);
        }
        cacheMoved = _voteCache(
            round, report, reporter, fault ? Billing.CacheStatus.UNMEASURED : result.cacheStatus, result, requiredCache
        );
    }

    /// @notice The checks of `flags` that at least `required` reporters behind them back and whose
    ///         auditors can still act for `epoch`, and the most reporters behind any one of them.
    function _faultQuorum(
        Round storage round,
        IAntseedAuditorRegistry registry,
        uint32 role,
        uint256 epoch,
        uint16 flags,
        uint256 required
    ) private view returns (uint256 reports, uint16 confirmed) {
        uint256 counters = round.faultBits;
        uint16 candidates;
        for (uint256 b; b < 16; ++b) {
            if (flags & (1 << b) == 0) continue;
            uint256 bitReports = (counters >> (16 * b)) & 0xffff;
            if (bitReports > reports) reports = bitReports;
            if (bitReports >= required) candidates |= uint16(1 << b);
        }
        if (candidates == 0) return (reports, 0);
        // Only reporters whose auditor can still act count toward the quorum.
        (uint256 live,) = _liveReporters(round, registry, role, epoch, candidates, false);
        for (uint256 b; b < 16; ++b) {
            if (candidates & (1 << b) != 0 && (live >> (16 * b)) & 0xffff >= required) confirmed |= uint16(1 << b);
        }
    }

    /// @notice Credits `bonus` to each reporter that still reports FAULT with a check in `mask` and
    ///         whose auditor can still act for the epoch; returns how many there are. A rewards
    ///         contract that refuses never blocks a verdict.
    function payConfirmed(Round storage round, Payout memory payout, uint16 mask, uint256 bonus)
        internal
        returns (uint256 paid)
    {
        (, address[] memory live) = _liveReporters(round, payout.registry, payout.role, payout.epoch, mask, true);
        paid = live.length;
        if (bonus == 0) return paid;
        for (uint256 i; i < paid; ++i) {
            uint256 credited;
            try payout.rewards.credit(payout.epoch, live[i], bonus) returns (uint256 granted) {
                credited = granted;
            } catch { }
            emit AntseedModelAuditBase.AuditCredited(payout.epoch, live[i], payout.modelHash, true, bonus, credited);
        }
    }

    /// @notice Reverts with `InvalidValue` unless every report count is 1..5, validity is 2..4
    ///         epochs, some fault flag is allowed, and the effect parameters are within their bounds.
    function checkParams(Billing.BillingParams calldata p) internal pure {
        if (
            !_reportsOk(p.requiredCleanReports) || !_reportsOk(p.requiredFaultReports)
                || !_reportsOk(p.requiredUndeterminedReports) || !_reportsOk(p.faultReplacementReports)
                || !_reportsOk(p.requiredCacheReports)
        ) revert AntseedVerificationModuleBase.InvalidValue();
        if (
            p.validityEpochs < MIN_VALIDITY_EPOCHS || p.validityEpochs > MAX_VALIDITY_EPOCHS || p.allowedFaultFlags == 0
                || p.penaltyBpsPerFaultSq > BPS || p.buyerPenaltyShareBps > BPS
                || p.bonusBpsPerCacheVerified > MAX_BONUS_PER_SERVICE_BPS || p.maxBonusBps > MAX_BONUS_BPS
        ) revert AntseedVerificationModuleBase.InvalidValue();
    }

    /// @dev The prior a non-FAULT `verdict` recorded from the round carries: the published status,
    ///      VERIFIED only for CLEAN (MEASURED otherwise), with the lowest bound and the highest
    ///      measured ratio (the least discount) of the reporters backing it now, so a withdrawn or
    ///      corrected vote never lingers and an unmeasured ratio never hides a measured one;
    ///      UNMEASURED without a quorum.
    function _prior(Round storage round, Billing.BillingVerdict verdict, uint8 requiredCache)
        private
        view
        returns (Billing.CacheStatus status, uint16 hLowBps, uint16 discountBps)
    {
        discountBps = UNMEASURED_U16;
        status = _ready(round, requiredCache);
        if (status == Billing.CacheStatus.UNMEASURED) return (status, 0, discountBps);
        hLowBps = BPS;
        address[] storage reporters = round.cacheReporters;
        uint256 count = reporters.length;
        for (uint256 i; i < count; ++i) {
            Report storage report = round.reports[reporters[i]];
            if (report.cacheStatus != status) continue;
            if (report.cacheHLowBps < hLowBps) hLowBps = report.cacheHLowBps;
            uint16 discount = report.cacheDiscountBps;
            if (discount != UNMEASURED_U16 && (discountBps == UNMEASURED_U16 || discount > discountBps)) {
                discountBps = discount;
            }
        }
        if (status == Billing.CacheStatus.VERIFIED && verdict != Billing.BillingVerdict.CLEAN) {
            status = Billing.CacheStatus.MEASURED;
        }
    }

    /// @notice Reverts unless `r` has a verdict; fault flags exactly when it is FAULT, all in
    ///         `allowedFlags`; a cache status that fits the verdict (UNMEASURED or, with the
    ///         impossible-cache flag, IMPOSSIBLE on a FAULT; never IMPOSSIBLE otherwise; VERIFIED
    ///         only on a CLEAN); a bound only for VERIFIED, MEASURED or LOW; and both ratios in range.
    function validate(
        Billing.ServiceBillingResult calldata r,
        uint16 allowedFlags,
        uint16 impossibleFlag,
        uint16 unmeasured
    ) internal pure {
        if (r.serviceHash == bytes32(0) || r.verdict == Billing.BillingVerdict.NONE) {
            revert AntseedModelAuditBase.InvalidResults();
        }
        Billing.CacheStatus status = r.cacheStatus;
        uint16 flags = r.faultFlags;
        if (r.verdict == Billing.BillingVerdict.FAULT) {
            if (flags == 0 || flags & ~allowedFlags != 0) revert AntseedModelAuditBase.InvalidResults();
            if (
                status != Billing.CacheStatus.UNMEASURED
                    && (status != Billing.CacheStatus.IMPOSSIBLE || flags & impossibleFlag == 0)
            ) revert AntseedModelAuditBase.InvalidResults();
        } else if (
            flags != 0 || status == Billing.CacheStatus.IMPOSSIBLE
                || (status == Billing.CacheStatus.VERIFIED && r.verdict != Billing.BillingVerdict.CLEAN)
        ) {
            revert AntseedModelAuditBase.InvalidResults();
        }
        bool bounded = status == Billing.CacheStatus.VERIFIED || status == Billing.CacheStatus.MEASURED
            || status == Billing.CacheStatus.LOW;
        uint16 discount = r.cacheDiscountBps;
        if (r.cacheHLowBps > BPS || (!bounded && r.cacheHLowBps != 0) || (discount > BPS && discount != unmeasured)) {
            revert AntseedModelAuditBase.InvalidResults();
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VERDICTS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Records `v` for the service, unless the service holds a status from a newer epoch (a
    ///         report about the grace epoch never replaces one from the current epoch). A new model
    ///         resets the service first; a second FAULT of the same epoch adds its checks; a FAULT
    ///         publishes IMPOSSIBLE caching when its checks include it, and UNMEASURED otherwise.
    ///         Returns whether the agent is to be marked active in the verification registry.
    function recordVerdict(Agent storage agent, Round storage round, Verdict memory v)
        internal
        returns (bool markActive)
    {
        Billing.BillingServiceStatus storage service = agent.services[v.serviceHash];
        uint256 epoch = v.epoch;
        if (epoch < service.epoch) return false;
        if (service.modelHash != v.modelHash) {
            if (service.modelHash != bytes32(0)) reset(agent, v.agentId, v.serviceHash, epoch);
            service.modelHash = v.modelHash;
        }
        Billing.BillingVerdict verdict = v.verdict;
        Billing.BillingVerdict previous = liveVerdict(service, epoch);
        bool fault = verdict == Billing.BillingVerdict.FAULT;
        uint16 flags = fault && service.verdict == Billing.BillingVerdict.FAULT && service.epoch == epoch
            ? service.faultFlags | v.confirmed
            : v.confirmed;
        Billing.CacheStatus status;
        uint16 hLowBps;
        uint16 discountBps = UNMEASURED_U16;
        if (!fault) {
            (status, hLowBps, discountBps) = _prior(round, verdict, v.requiredCache);
        } else if (flags & BillingCodes.FAULT_IMPOSSIBLE_CACHE != 0) {
            status = Billing.CacheStatus.IMPOSSIBLE;
        }
        _uncount(agent, service);
        service.verdict = verdict;
        service.faultFlags = flags;
        service.epoch = uint64(epoch);
        service.validUntilEpoch = uint64(epoch + v.validityEpochs);
        _setPrior(v.agentId, v.serviceHash, service, status, hLowBps, discountBps);
        markActive = _count(agent, service, v.bonusOn);
        if (previous != verdict) service.updatedAt = uint64(block.timestamp);
        _emitChange(agent, v.agentId, v.serviceHash, service, previous);
    }

    /// @notice Republishes the cache prior of the service's live non-FAULT status of (epoch, model)
    ///         after a cache vote moved without a new verdict; never a status of another epoch or
    ///         model. Returns whether the agent is to be marked active in the verification registry.
    function refresh(Agent storage agent, Round storage round, Verdict memory v) internal returns (bool markActive) {
        Billing.BillingServiceStatus storage service = agent.services[v.serviceHash];
        Billing.BillingVerdict verdict = service.verdict;
        if (
            service.modelHash != v.modelHash || service.epoch != v.epoch || verdict == Billing.BillingVerdict.NONE
                || verdict == Billing.BillingVerdict.FAULT
        ) return false;
        (Billing.CacheStatus status, uint16 hLowBps, uint16 discountBps) = _prior(round, verdict, v.requiredCache);
        bool wasVerified = _verified(service);
        _setPrior(v.agentId, v.serviceHash, service, status, hLowBps, discountBps);
        bool verified = _verified(service);
        if (wasVerified == verified) return false;
        Billing.ExpiryCounts storage counts = agent.expiry[service.validUntilEpoch];
        if (verified) {
            counts.cacheVerified += 1;
            return v.bonusOn;
        }
        counts.cacheVerified -= 1;
    }

    /// @notice The verdict that counts for the service in `epoch`.
    function liveVerdict(Billing.BillingServiceStatus storage service, uint256 epoch)
        internal
        view
        returns (Billing.BillingVerdict)
    {
        Billing.BillingVerdict stored = service.verdict;
        if (stored == Billing.BillingVerdict.NONE || epoch >= service.validUntilEpoch) {
            return Billing.BillingVerdict.NONE;
        }
        return stored;
    }

    /// @notice Resets the service with its cache prior.
    function reset(Agent storage agent, uint256 agentId, bytes32 serviceHash, uint256 epoch) internal {
        Billing.BillingServiceStatus storage service = agent.services[serviceHash];
        Billing.BillingVerdict previous = liveVerdict(service, epoch);
        _uncount(agent, service);
        service.verdict = Billing.BillingVerdict.NONE;
        service.faultFlags = 0;
        service.epoch = 0;
        service.validUntilEpoch = 0;
        service.updatedAt = uint64(block.timestamp);
        _setPrior(agentId, serviceHash, service, Billing.CacheStatus.UNMEASURED, 0, UNMEASURED_U16);
        if (previous != Billing.BillingVerdict.NONE) _emitChange(agent, agentId, serviceHash, service, previous);
    }

    /// @dev Counts the service's verdict in the epoch it stops counting in. Only CLEAN and FAULT are
    ///      counted. A FAULT marks the agent active in the verification registry; a cache-verified CLEAN does only
    ///      while it earns a bonus, so clean agents cost settlements nothing.
    function _count(Agent storage agent, Billing.BillingServiceStatus storage service, bool bonusOn)
        private
        returns (bool markActive)
    {
        Billing.BillingVerdict verdict = service.verdict;
        if (verdict != Billing.BillingVerdict.CLEAN && verdict != Billing.BillingVerdict.FAULT) return false;
        uint64 validUntil = service.validUntilEpoch;
        if (validUntil > agent.lastExpiry) agent.lastExpiry = validUntil;
        Billing.ExpiryCounts storage counts = agent.expiry[validUntil];
        bool fault = verdict == Billing.BillingVerdict.FAULT;
        bool verified = _verified(service);
        if (fault) counts.fault += 1;
        else counts.clean += 1;
        if (verified) counts.cacheVerified += 1;
        return fault || (verified && bonusOn);
    }

    /// @dev Removes the service's stored verdict from the counters of the epoch it stops counting in.
    function _uncount(Agent storage agent, Billing.BillingServiceStatus storage service) private {
        Billing.BillingVerdict stored = service.verdict;
        if (stored == Billing.BillingVerdict.CLEAN) {
            Billing.ExpiryCounts storage counts = agent.expiry[service.validUntilEpoch];
            counts.clean -= 1;
            if (service.cacheStatus == Billing.CacheStatus.VERIFIED) counts.cacheVerified -= 1;
        } else if (stored == Billing.BillingVerdict.FAULT) {
            agent.expiry[service.validUntilEpoch].fault -= 1;
        }
    }

    function _setPrior(
        uint256 agentId,
        bytes32 serviceHash,
        Billing.BillingServiceStatus storage service,
        Billing.CacheStatus status,
        uint16 hLowBps,
        uint16 discountBps
    ) private {
        service.cacheStatus = status;
        service.cacheHLowBps = hLowBps;
        service.cacheDiscountBps = discountBps;
        emit Billing.CachePriorSet(agentId, serviceHash, status, hLowBps, discountBps, service.validUntilEpoch);
    }

    function _verified(Billing.BillingServiceStatus storage service) private view returns (bool) {
        return service.verdict == Billing.BillingVerdict.CLEAN && service.cacheStatus == Billing.CacheStatus.VERIFIED;
    }

    function _emitChange(
        Agent storage agent,
        uint256 agentId,
        bytes32 serviceHash,
        Billing.BillingServiceStatus storage service,
        Billing.BillingVerdict previous
    ) private {
        // Counted for audit writes and owner clears alike, so report rounds start over whenever the
        // service's FAULT state moves, whoever moved it.
        Billing.BillingVerdict current = service.verdict;
        if (
            previous != current && (previous == Billing.BillingVerdict.FAULT || current == Billing.BillingVerdict.FAULT)
        ) {
            agent.faultChanges[serviceHash] += 1;
        }
        emit Billing.BillingServiceStatusChanged(
            agentId, serviceHash, current, previous, service.faultFlags, service.validUntilEpoch
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        HELPERS
    // ═══════════════════════════════════════════════════════════════════

    function _reportsOk(uint8 reports) private pure returns (bool) {
        return reports != 0 && reports <= MAX_REQUIRED_REPORTS;
    }

    /// @dev One 16-bit counter increment per set bit.
    function spreadBits(uint256 flags) internal pure returns (uint256 spread) {
        for (uint256 b; b < 16; ++b) {
            if (flags & (1 << b) != 0) spread |= uint256(1) << (16 * b);
        }
    }

    /// @dev Walks the listed FAULT reporters that still report FAULT with a check in `mask` and whose
    ///      auditor key can still act for `epoch`: per-check counts of them (16-bit lanes), and with
    ///      `collect` the reporters themselves.
    function _liveReporters(
        Round storage round,
        IAntseedAuditorRegistry registry,
        uint32 role,
        uint256 epoch,
        uint16 mask,
        bool collect
    ) private view returns (uint256 lanes, address[] memory live) {
        address[] storage reporters = round.faultReporters;
        uint256 count = reporters.length;
        if (collect) live = new address[](count);
        uint256 n;
        for (uint256 i; i < count; ++i) {
            address reporter = reporters[i];
            Report storage report = round.reports[reporter];
            uint16 checks = report.faultFlags & mask;
            if (report.verdict != Billing.BillingVerdict.FAULT || checks == 0) continue;
            if (!registry.canActAt(report.auditor, epoch, role)) continue;
            lanes += spreadBits(checks);
            if (collect) live[n++] = reporter;
        }
        if (collect) {
            assembly ("memory-safe") {
                mstore(live, n)
            }
        }
    }

    /// @dev Moves `report`'s cache vote to `status` with the result's bound and ratio. Returns
    ///      whether the round's publishable prior may have changed: the ready status moved, or the
    ///      vote went to or left the ready status.
    function _voteCache(
        Round storage round,
        Report storage report,
        address reporter,
        Billing.CacheStatus status,
        Billing.ServiceBillingResult calldata result,
        uint8 requiredCache
    ) private returns (bool) {
        Billing.CacheStatus previous = report.cacheStatus;
        Billing.CacheStatus readyBefore = _ready(round, requiredCache);
        if (previous != status) {
            if (previous != Billing.CacheStatus.UNMEASURED) round.cacheVotes[previous] -= 1;
            if (status != Billing.CacheStatus.UNMEASURED) round.cacheVotes[status] += 1;
            report.cacheStatus = status;
        }
        if (status != Billing.CacheStatus.UNMEASURED) {
            if (!report.cacheListed) {
                report.cacheListed = true;
                round.cacheReporters.push(reporter);
            }
            report.cacheHLowBps = result.cacheHLowBps;
            report.cacheDiscountBps = result.cacheDiscountBps;
            if (round.cacheVotes[status] >= requiredCache) round.readyCache = status;
        }
        Billing.CacheStatus ready = _ready(round, requiredCache);
        return
            ready != readyBefore || (ready != Billing.CacheStatus.UNMEASURED && (ready == status || ready == previous));
    }

    /// @dev The round's publishable status: the last one that reached the quorum, while it still has it.
    function _ready(Round storage round, uint8 requiredCache) private view returns (Billing.CacheStatus status) {
        status = round.readyCache;
        if (status != Billing.CacheStatus.UNMEASURED && round.cacheVotes[status] < requiredCache) {
            status = Billing.CacheStatus.UNMEASURED;
        }
    }
}
