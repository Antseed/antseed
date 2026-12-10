// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedDepositsView } from "../interfaces/IAntseedDepositsView.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";

/// @notice Shared machinery of state audits: verdicts computed from on-chain usage alone, with a
///         witness that lists a seller's buyers for a finished epoch. A state audit earns no auditor
///         credits and has no rewards contract.
///
///         An audit is staged for (epoch, agent), fed with buyer chunks in strictly ascending buyer
///         order (so no buyer counts twice, across any number of chunks), then finalized by the
///         concrete module. Each witnessed buyer comes with the other agents it claims to spend at,
///         strictly ascending; only agents in good standing (`policy.isInGoodStanding`) count. Points
///         of buyers missing from the witness count as unmatched, so leaving buyers out can only lower
///         the matched share. Every parameter change bumps `paramsVersion`; an audit staged under older
///         parameters cannot finish.
abstract contract AntseedStateAuditBase is Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_CHUNK_BUYERS = 64;
    uint256 public constant MAX_OTHER_AGENTS = 8;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;

    /// @param matchedEpochPoints Points of buyers the module's rule matched.
    /// @param freshEpochPoints Matched points of fresh buyers (captive base only).
    struct Submission {
        address stager;
        uint64 epoch;
        bool finalized;
        bool operatorMode;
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
    IAntseedVerificationPolicy public immutable policy;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedDepositsView public immutable deposits;
    address public immutable emissionsGate;
    uint32 internal immutable _roleWitness;

    mapping(bytes32 subId => Submission submission) internal _submissions;
    // Good-standing lookups cached per submission: 1 = good, 2 = not.
    mapping(bytes32 subId => mapping(uint256 agentId => uint8 standing)) private _standing;
    uint256 public submissionNonce;
    uint32 public paramsVersion;

    event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager);
    event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer);

    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();
    error EpochNotFinished();
    error UnknownAgent();
    error BelowMinEpochPoints();
    error UnknownSubmission();
    error NotStager();
    error AlreadyFinalized();
    error ConfigChanged();
    error NotWitnessOperator();
    error LengthMismatch();
    error BuyersNotAscending();
    error BuyerNotActive(address buyer);
    error OtherAgentsNotAscending();

    constructor(
        address auditorRegistry_,
        address policy_,
        address usageAccounting_,
        address deposits_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || policy_.code.length == 0 || usageAccounting_.code.length == 0
                || deposits_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        policy = IAntseedVerificationPolicy(policy_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        deposits = IAntseedDepositsView(deposits_);
        _roleWitness = IAntseedAuditorRegistry(auditorRegistry_).ROLE_STATE_WITNESS();
        address gate = IAntseedVerificationPolicy(policy_).emissionsGate();
        if (
            IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate() != gate
                || IAntseedEmissionsGateSource(usageAccounting_).emissionsGate() != gate
        ) revert GateMismatch();
        emissionsGate = gate;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Opens an audit of `agentId` for the finished `epoch`.
    function stageAudit(uint256 epoch, uint256 agentId) external returns (bytes32 subId) {
        uint256 nowEpoch = currentEpoch();
        if (epoch >= nowEpoch) revert EpochNotFinished();
        if (agentId == 0) revert UnknownAgent();
        uint256 agentPoints = usageAccounting.agentEpochUsage(epoch, agentId).points;
        if (agentPoints == 0 || agentPoints < _minEpochPoints()) revert BelowMinEpochPoints();

        subId = keccak256(abi.encode(address(this), msg.sender, epoch, agentId, ++submissionNonce));
        _submissions[subId] = Submission({
            stager: msg.sender,
            epoch: uint64(epoch),
            finalized: false,
            operatorMode: _usesWitness() && _isWitness(nowEpoch),
            paramsVersion: paramsVersion,
            buyerCount: 0,
            lastBuyer: address(0),
            agentId: agentId,
            agentEpochPoints: agentPoints,
            matchedEpochPoints: 0,
            freshEpochPoints: 0,
            witnessedEpochPoints: 0
        });
        emit StateAuditStaged(subId, epoch, agentId, msg.sender);
    }

    /// @notice Adds buyers to an open audit. `otherGoodAgents[i]` lists, strictly ascending, the
    ///         other agents `buyers[i]` spends at.
    function addWitnessChunk(bytes32 subId, address[] calldata buyers, uint256[][] calldata otherGoodAgents)
        external
    {
        Submission storage sub = _open(subId);
        uint256 count = buyers.length;
        if (count == 0 || count > MAX_CHUNK_BUYERS || count != otherGoodAgents.length) revert LengthMismatch();

        uint256 epoch = sub.epoch;
        uint256 agentId = sub.agentId;
        uint256 epochStart = policy.epochStartTime(epoch);
        address last = sub.lastBuyer;
        uint256 matched;
        uint256 fresh;
        uint256 witnessed;
        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            if (buyer <= last) revert BuyersNotAscending();
            last = buyer;
            if (otherGoodAgents[i].length > MAX_OTHER_AGENTS) revert LengthMismatch();
            uint256 buyerPoints = usageAccounting.buyerAgentEpochUsage(epoch, buyer, agentId).points;
            if (buyerPoints == 0) revert BuyerNotActive(buyer);
            witnessed += buyerPoints;
            (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
            (bool isMatched, bool isFresh) =
                _scoreBuyer(subId, sub, buyer, firstChannelAt, epochStart, otherGoodAgents[i]);
            if (isMatched) {
                matched += buyerPoints;
                if (isFresh) fresh += buyerPoints;
            }
        }
        sub.lastBuyer = last;
        sub.buyerCount += uint32(count);
        sub.matchedEpochPoints += matched;
        sub.freshEpochPoints += fresh;
        sub.witnessedEpochPoints += witnessed;
        emit WitnessChunkAdded(subId, count, last);
    }

    function submission(bytes32 subId) external view returns (Submission memory) {
        return _submissions[subId];
    }

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        HOOKS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Seller points an agent needs in the epoch before it can be audited.
    function _minEpochPoints() internal view virtual returns (uint256);

    /// @dev Whether a witness operator's `otherGoodAgents` lists get extra trust in this module.
    function _usesWitness() internal pure virtual returns (bool);

    /// @dev Whether the module's rule matches `buyer`, and whether it counts as fresh.
    function _scoreBuyer(
        bytes32 subId,
        Submission storage sub,
        address buyer,
        uint256 firstChannelAt,
        uint256 epochStart,
        uint256[] calldata others
    ) internal virtual returns (bool matched, bool fresh);

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Opens the stager's submission for finalization and returns its matched share.
    function _finalize(bytes32 subId)
        internal
        returns (Submission storage sub, uint256 matched, uint256 shareBps)
    {
        sub = _open(subId);
        sub.finalized = true;
        uint256 points = sub.agentEpochPoints;
        matched = sub.matchedEpochPoints > points ? points : sub.matchedEpochPoints;
        shareBps = (matched * BPS) / points;
    }

    function _bumpParams() internal {
        ++paramsVersion;
    }

    /// @dev Whether agents other than `agentId` in good standing hold enough of `buyer`'s lifetime
    ///      weighted points: at least `minGood` of them, together `minExternalBps`, and the second
    ///      largest alone `minSecondBps` when two or more are required.
    function _spendsElsewhere(
        bytes32 subId,
        uint256 epoch,
        uint256 agentId,
        address buyer,
        uint256[] calldata others,
        uint256 minGood,
        uint256 minExternalBps,
        uint256 minSecondBps
    ) internal returns (bool) {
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
        if (combined * BPS < minExternalBps * total) return false;
        if (minGood >= 2 && top2 * BPS < minSecondBps * total) return false;
        return true;
    }

    /// @dev True when `buyer`'s spend at agents other than `agentId` is below `minExternalBps` of its
    ///      lifetime weighted points: captive from on-chain totals alone, whoever the witness is.
    function _provablyCaptive(address buyer, uint256 agentId, uint256 minExternalBps) internal view returns (bool) {
        uint256 total = usageAccounting.buyerUsageTotal(buyer).weightedPoints;
        if (total == 0) return true;
        uint256 withAgent = usageAccounting.buyerAgentUsageTotal(buyer, agentId).weightedPoints;
        uint256 externalTotal = total > withAgent ? total - withAgent : 0;
        return externalTotal * BPS < minExternalBps * total;
    }

    function _goodStanding(bytes32 subId, uint256 epoch, uint256 agentId) private returns (bool) {
        uint8 cached = _standing[subId][agentId];
        if (cached != 0) return cached == 1;
        bool good = policy.isInGoodStanding(epoch, agentId);
        _standing[subId][agentId] = good ? 1 : 2;
        return good;
    }

    /// @dev The stager's open submission, still under the current parameters. An operator's witness
    ///      is trusted only while the operator still is one (role held now, not suspended, attested).
    function _open(bytes32 subId) private view returns (Submission storage sub) {
        sub = _submissions[subId];
        if (sub.stager == address(0)) revert UnknownSubmission();
        if (sub.stager != msg.sender) revert NotStager();
        if (sub.finalized) revert AlreadyFinalized();
        if (sub.paramsVersion != paramsVersion) revert ConfigChanged();
        if (sub.operatorMode && !_isWitness(currentEpoch())) revert NotWitnessOperator();
    }

    function _isWitness(uint256 epoch) private view returns (bool) {
        return auditorRegistry.canActAt(msg.sender, epoch, _roleWitness);
    }
}
