// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedDepositsView } from "../interfaces/IAntseedDepositsView.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedVerificationResultsV2 } from "../interfaces/IAntseedVerificationResultsV2.sol";

/// @notice State audits: activity verdicts computed from on-chain usage alone, with a witness that
///         lists a seller's buyers for a finished epoch. Earns no auditor credits (it has no rewards
///         contract) and writes only its own activity modules in the results ledger.
///
///         An audit is staged for (epoch, agent, module), fed with buyer witness chunks in strictly
///         ascending buyer order (so no buyer counts twice, across any number of chunks), then
///         finalized into one verdict in `AntseedVerificationResultsV2`. Each witnessed buyer comes with
///         the other agents it claims to spend at, strictly ascending; only agents in good standing
///         (`results.isInGoodStanding`) count. Points of buyers missing from the witness count as
///         if they were organic, so leaving buyers out can only weaken a BAD finding.
///
///         Rules (per module, owner-assigned):
///         - CAPTIVE_BASE: a buyer is non-captive only when at least `minOtherGoodSellers` good
///           standing agents hold at least `minExternalWeightedBps` of its lifetime weighted points,
///           the second of them alone at least `minSecondSellerBps`. The epoch is a captive marker
///           (EVIDENCE) when the captive share reaches `captiveThresholdBps` and the non-captive
///           points stay under `maxNonCaptivePoints`. A marker becomes BAD when the share reaches
///           `immediateCaptiveBps`, when `windowCount` markers or BADs fall in the last `window`
///           epochs, or while the agent is on probation. A BAD escalates to tier 2 when fresh
///           buyers (first channel within `freshWindowSec` before the epoch) hold
///           `freshEscalationBps` of the points and non-captive points stay under
///           `freshMaxNonCaptivePoints`. Anyone can stage it. A buyer whose spend at other agents
///           is below `minExternalWeightedBps` of its lifetime weighted points is captive from
///           on-chain totals alone. Any other buyer counts as non-captive, unless the stager is a witness
///           operator (`ROLE_STATE_WITNESS` in the auditor registry), whose `otherGoodAgents` list then
///           decides it (a list that omits a buyer's other sellers would make it look captive, so only
///           operators get that trust, checked again on every chunk and at finalization).
///         - ESTABLISHED_BUYERS: a buyer qualifies when its first channel is at least
///           `minBuyerAgeSec` older than the epoch and other good standing agents hold enough of its
///           weighted points. GOOD at tier 1, 2 or 3 as qualified buyers reach the tier thresholds.
///           Anyone can stage it: omissions only lower the tier, and a fuller witness upgrades it.
contract AntseedActivityStateAudits is Ownable2Step {
    uint256 public constant BPS = 10_000;

    enum StateRule {
        NONE,
        CAPTIVE_BASE,
        ESTABLISHED_BUYERS
    }

    struct CaptiveParams {
        uint8 minOtherGoodSellers;
        uint16 minExternalWeightedBps;
        uint16 minSecondSellerBps;
        uint16 captiveThresholdBps;
        uint16 immediateCaptiveBps;
        uint16 freshEscalationBps;
        uint8 window;
        uint8 windowCount;
        uint32 freshWindowSec;
        uint128 maxNonCaptivePoints;
        uint128 freshMaxNonCaptivePoints;
    }

    struct EstablishedParams {
        uint8 minOtherGoodSellers;
        uint16 minExternalWeightedBps;
        uint16 minSecondSellerBps;
        uint32 minBuyerAgeSec;
        uint16 tier1Bps;
        uint16 tier2Bps;
        uint16 tier3Bps;
    }

    /// @param matchedEpochPoints Captive points (CAPTIVE_BASE) or qualified points (ESTABLISHED_BUYERS).
    /// @param freshEpochPoints Captive points of fresh buyers.
    struct Submission {
        address stager;
        uint64 epoch;
        uint8 moduleIdx;
        StateRule rule;
        bool finalized;
        bool operatorMode;
        uint32 configVersion;
        uint32 paramsVersion;
        uint32 buyerCount;
        address lastBuyer;
        uint256 agentId;
        uint256 agentEpochPoints;
        uint256 matchedEpochPoints;
        uint256 freshEpochPoints;
        uint256 witnessedEpochPoints;
    }

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationResultsV2 public immutable results;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedDepositsView public immutable deposits;
    uint32 private immutable _roleWitness;

    CaptiveParams public captiveParams;
    EstablishedParams public establishedParams;
    mapping(uint8 moduleIdx => StateRule rule) public moduleRule;

    mapping(bytes32 subId => Submission submission) private _submissions;
    // Good-standing lookups cached per submission: 1 = good, 2 = not.
    mapping(bytes32 subId => mapping(uint256 agentId => uint8 standing)) private _standing;
    uint256 public submissionNonce;
    /// @notice Bumped by every parameter change; a submission staged under older parameters cannot finish.
    uint32 public paramsVersion;

    event ModuleRuleSet(uint8 indexed moduleIdx, StateRule rule);
    event CaptiveParamsSet(CaptiveParams params);
    event EstablishedParamsSet(EstablishedParams params);
    event StateAuditStaged(
        bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, uint8 moduleIdx, address stager
    );
    event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer);
    event StateAuditFinalized(
        bytes32 indexed subId,
        uint256 indexed epoch,
        uint256 indexed agentId,
        uint8 moduleIdx,
        IAntseedVerificationResultsV2.VerdictKind verdict,
        uint8 tier,
        uint256 shareBps,
        uint256 agentEpochPoints,
        uint256 matchedEpochPoints,
        uint256 witnessedEpochPoints,
        bool recorded
    );

    error InvalidAddress();
    error InvalidValue();
    error EpochNotFinished();
    error NotStateModule();
    error UnknownRule();
    error NotWitnessOperator();
    error BelowMinEpochPoints();
    error UnknownSubmission();
    error NotStager();
    error AlreadyFinalized();
    error WrongRule();
    error ConfigChanged();
    error LengthMismatch();
    error BuyersNotAscending();
    error BuyerNotActive(address buyer);
    error OtherAgentsNotAscending();

    constructor(
        address auditorRegistry_,
        address results_,
        address usageAccounting_,
        address deposits_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || results_.code.length == 0 || usageAccounting_.code.length == 0
                || deposits_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        results = IAntseedVerificationResultsV2(results_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        deposits = IAntseedDepositsView(deposits_);
        _roleWitness = IAntseedAuditorRegistry(auditorRegistry_).ROLE_STATE_WITNESS();
        _setCaptiveParams(
            CaptiveParams({
                minOtherGoodSellers: 2,
                minExternalWeightedBps: 1_000,
                minSecondSellerBps: 500,
                captiveThresholdBps: 8_500,
                immediateCaptiveBps: 9_200,
                freshEscalationBps: 8_500,
                window: 4,
                windowCount: 2,
                freshWindowSec: 14 days,
                maxNonCaptivePoints: 750e6,
                freshMaxNonCaptivePoints: 2_000e6
            })
        );
        _setEstablishedParams(
            EstablishedParams({
                minOtherGoodSellers: 2,
                minExternalWeightedBps: 3_000,
                minSecondSellerBps: 500,
                minBuyerAgeSec: 28 days,
                tier1Bps: 4_000,
                tier2Bps: 6_000,
                tier3Bps: 8_000
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setModuleRule(uint8 moduleIdx, StateRule rule) external onlyOwner {
        moduleRule[moduleIdx] = rule;
        emit ModuleRuleSet(moduleIdx, rule);
    }

    function setCaptiveParams(CaptiveParams calldata params) external onlyOwner {
        _setCaptiveParams(params);
    }

    function setEstablishedParams(EstablishedParams calldata params) external onlyOwner {
        _setEstablishedParams(params);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Opens a state audit of `agentId` for the finished `epoch` under `moduleIdx`.
    function stageStateAudit(uint256 epoch, uint256 agentId, uint8 moduleIdx) external returns (bytes32 subId) {
        uint256 nowEpoch = results.currentEpoch();
        if (epoch >= nowEpoch) revert EpochNotFinished();
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(moduleIdx);
        if (
            !config.enabled || config.kind != IAntseedVerificationResultsV2.AuditKind.STATE || config.submitter != address(this)
        ) {
            revert NotStateModule();
        }
        StateRule rule = moduleRule[moduleIdx];
        if (rule == StateRule.NONE) revert UnknownRule();
        uint256 agentPoints = usageAccounting.agentEpochUsage(epoch, agentId).points;
        if (agentPoints == 0 || agentPoints < config.minEpochPoints) revert BelowMinEpochPoints();

        subId = keccak256(abi.encode(address(this), msg.sender, epoch, agentId, moduleIdx, ++submissionNonce));
        _submissions[subId] = Submission({
            stager: msg.sender,
            epoch: uint64(epoch),
            moduleIdx: moduleIdx,
            rule: rule,
            finalized: false,
            operatorMode: _isWitness(nowEpoch),
            configVersion: config.configVersion,
            paramsVersion: paramsVersion,
            buyerCount: 0,
            lastBuyer: address(0),
            agentId: agentId,
            agentEpochPoints: agentPoints,
            matchedEpochPoints: 0,
            freshEpochPoints: 0,
            witnessedEpochPoints: 0
        });
        emit StateAuditStaged(subId, epoch, agentId, moduleIdx, msg.sender);
    }

    /// @notice Adds buyers to a CAPTIVE_BASE audit. `otherGoodAgents[i]` lists, strictly ascending,
    ///         the other agents `buyers[i]` spends at.
    function addCaptiveWitnessChunk(bytes32 subId, address[] calldata buyers, uint256[][] calldata otherGoodAgents)
        external
    {
        _addChunk(subId, StateRule.CAPTIVE_BASE, buyers, otherGoodAgents);
    }

    /// @notice Adds buyers to an ESTABLISHED_BUYERS audit, in the same format.
    function addEstablishedWitnessChunk(bytes32 subId, address[] calldata buyers, uint256[][] calldata otherGoodAgents)
        external
    {
        _addChunk(subId, StateRule.ESTABLISHED_BUYERS, buyers, otherGoodAgents);
    }

    /// @notice Turns the witness into a verdict and records it. Returns what was decided; NONE
    ///         means the epoch is clean for this rule.
    function finalizeStateAudit(bytes32 subId)
        external
        returns (IAntseedVerificationResultsV2.VerdictKind verdict, uint8 tier)
    {
        Submission storage sub = _open(subId);
        IAntseedVerificationResultsV2.ModuleConfig memory config = _checkConfig(sub);
        sub.finalized = true;

        uint256 points = sub.agentEpochPoints;
        uint256 matched = sub.matchedEpochPoints > points ? points : sub.matchedEpochPoints;
        uint256 shareBps = (matched * BPS) / points;
        if (sub.rule == StateRule.CAPTIVE_BASE) {
            (verdict, tier) = _captiveVerdict(sub, points, matched, shareBps);
        } else {
            (verdict, tier) = _establishedVerdict(shareBps);
        }
        if (tier > config.maxTier) tier = config.maxTier;

        bool recorded;
        if (verdict != IAntseedVerificationResultsV2.VerdictKind.NONE) {
            bytes32 evidenceHash =
                keccak256(abi.encode(subId, sub.buyerCount, sub.witnessedEpochPoints, matched, sub.freshEpochPoints));
            recorded =
                results.recordActivityVerdict(sub.epoch, sub.agentId, sub.moduleIdx, verdict, tier, evidenceHash);
        }
        emit StateAuditFinalized(
            subId,
            sub.epoch,
            sub.agentId,
            sub.moduleIdx,
            verdict,
            tier,
            shareBps,
            points,
            matched,
            sub.witnessedEpochPoints,
            recorded
        );
    }

    function submission(bytes32 subId) external view returns (Submission memory) {
        return _submissions[subId];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _addChunk(bytes32 subId, StateRule rule, address[] calldata buyers, uint256[][] calldata otherGoodAgents)
        private
    {
        Submission storage sub = _open(subId);
        if (sub.rule != rule) revert WrongRule();
        _checkConfig(sub);
        uint256 count = buyers.length;
        if (count == 0 || count != otherGoodAgents.length) revert LengthMismatch();

        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 epochStart = results.epochStartTime(epoch);
        address last = sub.lastBuyer;
        bool captive = rule == StateRule.CAPTIVE_BASE;
        CaptiveParams memory cp;
        EstablishedParams memory ep;
        if (captive) cp = captiveParams;
        else ep = establishedParams;
        uint256 matched;
        uint256 fresh;
        uint256 witnessed;
        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            if (buyer <= last) revert BuyersNotAscending();
            last = buyer;
            uint256 buyerPoints = usageAccounting.buyerAgentEpochUsage(epoch, buyer, agentId).points;
            if (buyerPoints == 0) revert BuyerNotActive(buyer);
            witnessed += buyerPoints;
            (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
            if (captive) {
                // Only an operator's list is trusted; anyone else must not pass one.
                if (!sub.operatorMode && otherGoodAgents[i].length != 0) revert NotWitnessOperator();
                if (
                    _provablyCaptive(buyer, agentId, cp.minExternalWeightedBps)
                        || (sub.operatorMode
                            && !_spendsElsewhere(
                                subId,
                                epoch,
                                agentId,
                                buyer,
                                otherGoodAgents[i],
                                cp.minOtherGoodSellers,
                                cp.minExternalWeightedBps,
                                cp.minSecondSellerBps
                            ))
                ) {
                    matched += buyerPoints;
                    if (firstChannelAt != 0 && firstChannelAt + cp.freshWindowSec >= epochStart) {
                        fresh += buyerPoints;
                    }
                }
            } else if (
                firstChannelAt != 0 && firstChannelAt + ep.minBuyerAgeSec <= epochStart
                    && _spendsElsewhere(
                        subId,
                        epoch,
                        agentId,
                        buyer,
                        otherGoodAgents[i],
                        ep.minOtherGoodSellers,
                        ep.minExternalWeightedBps,
                        ep.minSecondSellerBps
                    )
            ) {
                matched += buyerPoints;
            }
        }
        sub.lastBuyer = last;
        sub.buyerCount += uint32(count);
        sub.matchedEpochPoints += matched;
        sub.freshEpochPoints += fresh;
        sub.witnessedEpochPoints += witnessed;
        emit WitnessChunkAdded(subId, count, last);
    }

    /// @dev Whether good standing agents other than `agentId` hold enough of `buyer`'s lifetime
    ///      weighted points: at least `minGood` of them, together `minExternalBps`, the second
    ///      largest alone `minSecondBps` (when two or more are required).
    function _spendsElsewhere(
        bytes32 subId,
        uint256 epoch,
        uint256 agentId,
        address buyer,
        uint256[] calldata others,
        uint8 minGood,
        uint16 minExternalBps,
        uint16 minSecondBps
    ) private returns (bool) {
        uint256 total = usageAccounting.buyerUsageTotal(buyer).weightedPoints;
        uint256 previous;
        uint256 good;
        uint256 combined;
        uint256 top1;
        uint256 top2;
        for (uint256 j; j < others.length; ++j) {
            uint256 other = others[j];
            if (other <= previous || other == agentId) revert OtherAgentsNotAscending();
            previous = other;
            if (!_goodStanding(subId, epoch, other)) continue;
            uint256 weighted = usageAccounting.buyerAgentUsageTotal(buyer, other).weightedPoints;
            if (weighted == 0) continue;
            ++good;
            combined += weighted;
            if (weighted > top1) {
                top2 = top1;
                top1 = weighted;
            } else if (weighted > top2) {
                top2 = weighted;
            }
        }
        if (total == 0 || good < minGood || good == 0) return false;
        if (combined * BPS < uint256(minExternalBps) * total) return false;
        if (minGood >= 2 && top2 * BPS < uint256(minSecondBps) * total) return false;
        return true;
    }

    /// @dev True when the buyer's spend at agents other than `agentId` is below `minExternalBps` of
    ///      its lifetime weighted points: captive from on-chain totals alone, whoever the witness is.
    function _provablyCaptive(address buyer, uint256 agentId, uint16 minExternalBps) private view returns (bool) {
        uint256 total = usageAccounting.buyerUsageTotal(buyer).weightedPoints;
        if (total == 0) return true;
        uint256 withAgent = usageAccounting.buyerAgentUsageTotal(buyer, agentId).weightedPoints;
        uint256 externalTotal = total > withAgent ? total - withAgent : 0;
        return externalTotal * BPS < uint256(minExternalBps) * total;
    }

    function _goodStanding(bytes32 subId, uint256 epoch, uint256 agentId) private returns (bool) {
        uint8 cached = _standing[subId][agentId];
        if (cached != 0) return cached == 1;
        bool good = results.isInGoodStanding(epoch, agentId);
        _standing[subId][agentId] = good ? 1 : 2;
        return good;
    }

    function _captiveVerdict(Submission storage sub, uint256 points, uint256 captive, uint256 shareBps)
        private
        view
        returns (IAntseedVerificationResultsV2.VerdictKind, uint8)
    {
        CaptiveParams memory p = captiveParams;
        uint256 nonCaptive = points - captive;
        if (shareBps < p.captiveThresholdBps || nonCaptive >= p.maxNonCaptivePoints) {
            return (IAntseedVerificationResultsV2.VerdictKind.NONE, 0);
        }
        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 earlier;
        if (epoch > 0 && p.window > 1) {
            earlier = results.badOrEvidenceCountInWindow(epoch - 1, agentId, sub.moduleIdx, p.window - 1);
        }
        bool bad =
            shareBps >= p.immediateCaptiveBps || earlier + 1 >= p.windowCount || results.isOnProbation(epoch, agentId);
        if (!bad) return (IAntseedVerificationResultsV2.VerdictKind.EVIDENCE, 0);
        uint256 fresh = sub.freshEpochPoints > points ? points : sub.freshEpochPoints;
        uint256 freshBps = (fresh * BPS) / points;
        uint8 tier = (freshBps >= p.freshEscalationBps && nonCaptive < p.freshMaxNonCaptivePoints) ? 2 : 1;
        return (IAntseedVerificationResultsV2.VerdictKind.BAD, tier);
    }

    function _establishedVerdict(uint256 shareBps) private view returns (IAntseedVerificationResultsV2.VerdictKind, uint8) {
        EstablishedParams memory p = establishedParams;
        uint8 tier;
        if (shareBps >= p.tier3Bps) tier = 3;
        else if (shareBps >= p.tier2Bps) tier = 2;
        else if (shareBps >= p.tier1Bps) tier = 1;
        if (tier == 0) return (IAntseedVerificationResultsV2.VerdictKind.NONE, 0);
        return (IAntseedVerificationResultsV2.VerdictKind.GOOD, tier);
    }

    function _open(bytes32 subId) private view returns (Submission storage sub) {
        sub = _submissions[subId];
        if (sub.stager == address(0)) revert UnknownSubmission();
        if (sub.stager != msg.sender) revert NotStager();
        if (sub.finalized) revert AlreadyFinalized();
    }

    function _checkConfig(Submission storage sub)
        private
        view
        returns (IAntseedVerificationResultsV2.ModuleConfig memory config)
    {
        config = results.moduleConfig(sub.moduleIdx);
        if (!config.enabled || config.configVersion != sub.configVersion || sub.paramsVersion != paramsVersion) {
            revert ConfigChanged();
        }
        // An operator's witness is trusted only while the operator still is one (role held now, not
        // suspended, attestation live).
        if (sub.operatorMode && !_isWitness(results.currentEpoch())) revert NotWitnessOperator();
    }

    function _isWitness(uint256 epoch) private view returns (bool) {
        return auditorRegistry.canActAt(msg.sender, epoch, _roleWitness);
    }

    function _setCaptiveParams(CaptiveParams memory p) private {
        if (
            p.minOtherGoodSellers == 0 || p.minExternalWeightedBps > BPS || p.minSecondSellerBps > BPS
                || p.captiveThresholdBps > BPS || p.immediateCaptiveBps > BPS || p.freshEscalationBps > BPS
                || p.immediateCaptiveBps < p.captiveThresholdBps || p.window == 0 || p.windowCount == 0
                || p.windowCount > p.window
        ) revert InvalidValue();
        captiveParams = p;
        ++paramsVersion;
        emit CaptiveParamsSet(p);
    }

    function _setEstablishedParams(EstablishedParams memory p) private {
        if (
            p.minOtherGoodSellers == 0 || p.minExternalWeightedBps > BPS || p.minSecondSellerBps > BPS
                || p.tier1Bps == 0 || p.tier1Bps > p.tier2Bps || p.tier2Bps > p.tier3Bps || p.tier3Bps > BPS
        ) revert InvalidValue();
        establishedParams = p;
        ++paramsVersion;
        emit EstablishedParamsSet(p);
    }
}
