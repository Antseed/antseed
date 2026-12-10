// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedChannelsView } from "../interfaces/IAntseedChannelsView.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice Canary audits, as a verification module that owns its verdicts: auditors probe sellers
///         as ordinary paying buyers and report GOOD or BAD per (epoch, agent).
///
///         Admission is loose: any auditor that `auditorRegistry.canActAt(epoch, ROLE_ACTIVITY_QUORUM)`
///         may report; who probes which seller is decided off chain. Each (epoch, agent) takes one
///         report per key and one per payout recipient of the audited epoch (`payoutOfAt`, which never
///         moves within an epoch), so several keys of one operator never make a quorum alone, and an
///         auditor never reports on an agent owned by itself or by its payout recipient.
///
///         A GOOD needs a probe proof: a cooperatively closed channel (`Settled`) with the agent's
///         seller, settled within the audited epoch for at least `minProbeSpend`, whose buyer signed
///         this auditor, epoch, agent and channel. Each channel proves one GOOD. A BAD needs an
///         evidence hash and link and is recorded once `requiredBadReports` reporters that can still
///         act for the epoch (not suspended, attestation live) agree; only those earn its bonus.
///
///         A confirmed BAD sets the seller to `badSellerCapBps` and captive buyers to
///         `badCaptiveBuyerCapBps` (both 0 by default) while it is live (`validityEpochs` from the
///         audited epoch), costs good standing, cuts the agent's claim for the audited epoch while
///         that epoch is not claimable yet, and puts the agent on probation. A GOOD has no effect.
///
///         Credits go to `rewards.credit` for the audited epoch: a GOOD earns `creditsPerObservation`
///         until a GOOD is recorded or a BAD confirmed; a BAD earns nothing alone, and every reporter
///         of the confirming quorum earns `confirmedBadBonusCredits` once; reports after that earn
///         nothing. Observations are accepted for the current epoch and the one before it.
contract AntseedActivityQuorumAudits is IVerificationModule, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint8 public constant MAX_REQUIRED_REPORTS = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    /// @notice Domain tag of the probe message a probe buyer signs (EIP-191 personal message).
    bytes32 public constant PROBE_TAG = keccak256("AntseedActivityProbe(v1)");
    /// @dev `AntseedChannels.ChannelStatus.Settled`: closed by the seller with the buyer's final signature.
    uint8 private constant CHANNEL_SETTLED = 2;

    enum CanaryOutcome {
        NONE,
        GOOD,
        BAD
    }

    /// @param beforeClaimable Whether the verdict landed before its epoch was claimable, so it cuts
    ///        the claim. @param cleared Cleared by the owner after its epoch was final: it keeps its
    ///        claim cut but no longer costs standing. @param sellerCapBps, captiveBuyerCapBps The caps
    ///        of a BAD, fixed when recorded.
    struct CanaryVerdict {
        CanaryOutcome outcome;
        bool beforeClaimable;
        bool cleared;
        uint16 sellerCapBps;
        uint16 captiveBuyerCapBps;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
        bytes32 evidenceHash;
    }

    struct Probation {
        uint64 fromEpoch;
        uint64 untilEpoch;
    }

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationPolicy public immutable policy;
    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IAntseedChannelsView public immutable channels;
    IERC8004Registry public immutable identityRegistry;
    address public immutable emissionsGate;
    uint32 private immutable _roleQuorum;

    uint8 public requiredBadReports = 2;
    uint8 public requiredGoodReports = 1;
    uint8 public validityEpochs = 2;
    uint8 public probationEpochs = 4;
    /// @notice The largest `validityEpochs` ever set: how far back standing looks for live BADs.
    uint8 public maxValidityEpochsUsed = 2;
    uint16 public badSellerCapBps;
    uint16 public badCaptiveBuyerCapBps;
    uint32 public creditsPerObservation = 1;
    uint32 public confirmedBadBonusCredits = 2;
    uint128 public minProbeSpend = 1e6;

    /// @notice Observation per (key, payout recipient).
    mapping(bytes32 key => mapping(address reporter => CanaryOutcome outcome)) public observations;
    /// @notice Whether `auditor` (the key) has reported under `key`.
    mapping(bytes32 key => mapping(address auditor => bool reported)) public observedBy;
    mapping(bytes32 key => address[] auditors) private _badReporters;
    mapping(bytes32 key => uint256 reports) public goodReports;
    mapping(bytes32 key => bool confirmed) public badConfirmed;
    mapping(bytes32 key => bool recorded) public goodRecorded;
    mapping(bytes32 channelId => bool used) public usedProbeChannel;

    mapping(uint256 epoch => mapping(uint256 agentId => CanaryVerdict verdict)) private _verdicts;
    /// @dev The agent's newest BAD, read by `liveEffect` alone.
    mapping(uint256 agentId => CanaryVerdict verdict) private _latestBad;
    mapping(uint256 agentId => Probation probation) private _probation;

    event QuorumParamsSet(uint8 requiredBadReports, uint8 requiredGoodReports);
    event VerdictParamsSet(uint8 validityEpochs, uint8 probationEpochs, uint16 badSellerCapBps, uint16 badCaptiveBuyerCapBps);
    event MinProbeSpendSet(uint128 minProbeSpend);
    event CreditsSet(uint32 creditsPerObservation, uint32 confirmedBadBonusCredits);
    event ObservationSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        bool bad,
        bytes32 evidenceHash,
        string evidenceUri
    );
    event ProbeVerified(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, bytes32 channelId);
    event VerdictRecorded(uint256 indexed epoch, uint256 indexed agentId, CanaryVerdict verdict);
    event VerdictCleared(uint256 indexed epoch, uint256 indexed agentId, bool historyCleared);
    event ProbationSet(uint256 indexed agentId, uint64 fromEpoch, uint64 untilEpoch);
    event ObservationCredited(
        uint256 indexed auditedEpoch, address indexed auditor, address recipient, uint256 requested, uint256 credited
    );

    error InvalidAddress();
    error InvalidValue();
    error EpochClosed();
    error UnknownAgent();
    error SelfAudit();
    error NotAuditor();
    error NotEligible();
    error AlreadyObserved();
    error MissingEvidence();
    error InvalidEvidenceUri();
    error ProbeNotClosed();
    error ProbeChannelUsed();
    error UnknownChannel();
    error ProbeTooSmall();
    error ProbeOutsideEpoch();
    error ProbeWrongSeller();
    error InvalidProbeSignature();
    error GateMismatch();

    constructor(
        address auditorRegistry_,
        address policy_,
        address rewards_,
        address sellerPools_,
        address channels_,
        address identityRegistry_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || policy_.code.length == 0 || rewards_.code.length == 0
                || sellerPools_.code.length == 0 || channels_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        policy = IAntseedVerificationPolicy(policy_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        channels = IAntseedChannelsView(channels_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        _roleQuorum = IAntseedAuditorRegistry(auditorRegistry_).ROLE_ACTIVITY_QUORUM();
        address gate = IAntseedVerificationPolicy(policy_).emissionsGate();
        if (
            IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate() != gate
                || IAntseedEmissionsGateSource(rewards_).emissionsGate() != gate
        ) revert GateMismatch();
        emissionsGate = gate;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setQuorumParams(uint8 requiredBadReports_, uint8 requiredGoodReports_) external onlyOwner {
        if (
            requiredBadReports_ == 0 || requiredBadReports_ > MAX_REQUIRED_REPORTS || requiredGoodReports_ == 0
                || requiredGoodReports_ > MAX_REQUIRED_REPORTS
        ) revert InvalidValue();
        requiredBadReports = requiredBadReports_;
        requiredGoodReports = requiredGoodReports_;
        emit QuorumParamsSet(requiredBadReports_, requiredGoodReports_);
    }

    /// @notice A verdict counts from the audited epoch for `validityEpochs` epochs; at least 2, so a
    ///         BAD reported in the grace epoch is still live when it lands. Recorded verdicts keep
    ///         their caps and expiry.
    function setVerdictParams(
        uint8 validityEpochs_,
        uint8 probationEpochs_,
        uint16 badSellerCapBps_,
        uint16 badCaptiveBuyerCapBps_
    ) external onlyOwner {
        if (
            validityEpochs_ < 2 || validityEpochs_ > MAX_VALIDITY_EPOCHS || probationEpochs_ > MAX_VALIDITY_EPOCHS
                || badSellerCapBps_ > BPS || badCaptiveBuyerCapBps_ > BPS
        ) revert InvalidValue();
        validityEpochs = validityEpochs_;
        if (validityEpochs_ > maxValidityEpochsUsed) maxValidityEpochsUsed = validityEpochs_;
        probationEpochs = probationEpochs_;
        badSellerCapBps = badSellerCapBps_;
        badCaptiveBuyerCapBps = badCaptiveBuyerCapBps_;
        emit VerdictParamsSet(validityEpochs_, probationEpochs_, badSellerCapBps_, badCaptiveBuyerCapBps_);
    }

    function setMinProbeSpend(uint128 minProbeSpend_) external onlyOwner {
        if (minProbeSpend_ == 0) revert InvalidValue();
        minProbeSpend = minProbeSpend_;
        emit MinProbeSpendSet(minProbeSpend_);
    }

    function setCredits(uint32 creditsPerObservation_, uint32 confirmedBadBonusCredits_) external onlyOwner {
        creditsPerObservation = creditsPerObservation_;
        confirmedBadBonusCredits = confirmedBadBonusCredits_;
        emit CreditsSet(creditsPerObservation_, confirmedBadBonusCredits_);
    }

    /// @notice Emergency removal of a wrong verdict. Its live effect always goes; its record (claim
    ///         cut and standing) only while `epoch` is not claimable, so a final epoch never moves.
    ///         Probation it caused stays until `clearProbation`.
    /// @notice Emergency removal of a wrong verdict. Its live effect and standing cost always go;
    ///         the record (and its claim cut) only while `epoch` is not claimable, so a final epoch
    ///         keeps its claim cut. Probation it caused stays until `clearProbation`.
    function clearVerdict(uint256 epoch, uint256 agentId) external onlyOwner {
        if (_latestBad[agentId].auditedEpoch == epoch) delete _latestBad[agentId];
        bool historyCleared = !policy.claimableAt(epoch);
        if (historyCleared) delete _verdicts[epoch][agentId];
        else _verdicts[epoch][agentId].cleared = true;
        emit VerdictCleared(epoch, agentId, historyCleared);
    }

    function clearProbation(uint256 agentId) external onlyOwner {
        delete _probation[agentId];
        emit ProbationSet(agentId, 0, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        OBSERVATIONS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The hash a probe buyer signs, as an EIP-191 personal message, to prove a GOOD.
    function probeMessageHash(uint256 epoch, address auditor, uint256 agentId, bytes32 channelId)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(PROBE_TAG, block.chainid, address(this), epoch, auditor, agentId, channelId));
    }

    function observationKey(uint256 epoch, uint256 agentId) public pure returns (bytes32) {
        return keccak256(abi.encode(epoch, agentId));
    }

    function badReports(uint256 epoch, uint256 agentId) external view returns (uint256) {
        return _badReporters[observationKey(epoch, agentId)].length;
    }

    /// @notice Whether `auditor` may report on (epoch, agent) now, from on-chain rules alone.
    function canReport(uint256 epoch, uint256 agentId, address auditor) external view returns (bool) {
        uint256 nowEpoch = currentEpoch();
        if (epoch > nowEpoch || epoch + 1 < nowEpoch) return false;
        if (!auditorRegistry.canActAt(auditor, epoch, _roleQuorum)) return false;
        bytes32 key = observationKey(epoch, agentId);
        address reporter = auditorRegistry.payoutOfAt(auditor, epoch);
        if (observedBy[key][auditor] || observations[key][reporter] != CanaryOutcome.NONE) return false;
        try identityRegistry.ownerOf(agentId) returns (address owner) {
            if (owner == address(0) || owner == auditor || owner == reporter) return false;
        } catch {
            return false;
        }
        try sellerPools.poolActiveStakeAtEpoch(agentId, epoch) returns (uint256 stake) {
            return stake != 0;
        } catch {
            return false;
        }
    }

    /// @param probeProof For GOOD: `abi.encode(bytes32 channelId, bytes buyerSig)`. Ignored for BAD.
    function submitObservation(
        uint256 epoch,
        uint256 agentId,
        bool isBad,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        bytes calldata probeProof
    ) external {
        bytes32 key = _admit(epoch, agentId, isBad);
        if (isBad && (evidenceHash == bytes32(0) || bytes(evidenceUri).length == 0)) revert MissingEvidence();
        _validateEvidenceUri(evidenceUri);
        emit ObservationSubmitted(epoch, agentId, msg.sender, isBad, evidenceHash, evidenceUri);
        if (isBad) _onBad(key, epoch, agentId, evidenceHash);
        else _onGood(key, epoch, agentId, probeProof);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        CanaryVerdict storage bad = _latestBad[agentId];
        if (bad.outcome != CanaryOutcome.BAD || currentEpoch() >= bad.validUntilEpoch) {
            return VerificationEffects.neutral();
        }
        return _badEffect(bad);
    }

    /// @inheritdoc IVerificationModule
    function epochEffect(uint256 agentId, uint256 epoch) external view override returns (Effect memory) {
        CanaryVerdict storage verdict = _verdicts[epoch][agentId];
        if (verdict.outcome != CanaryOutcome.BAD || !verdict.beforeClaimable) return VerificationEffects.neutral();
        return _badEffect(verdict);
    }

    /// @inheritdoc IVerificationModule
    /// @dev A BAD about `epoch - 1`, or an older BAD still live in `epoch`.
    function disqualifiesStandingAt(uint256 agentId, uint256 epoch) external view override returns (bool) {
        if (epoch == 0) return false;
        // Look back as far as any verdict could still be live, even after `validityEpochs` was lowered.
        uint256 lookback = maxValidityEpochsUsed;
        uint256 first = epoch > lookback ? epoch - lookback : 0;
        for (uint256 e = first; e < epoch; ++e) {
            CanaryVerdict storage verdict = _verdicts[e][agentId];
            if (
                verdict.outcome == CanaryOutcome.BAD && !verdict.cleared
                    && (e + 1 == epoch || epoch < verdict.validUntilEpoch)
            ) return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    function verdictAt(uint256 epoch, uint256 agentId) external view returns (CanaryVerdict memory) {
        return _verdicts[epoch][agentId];
    }

    function latestBad(uint256 agentId) external view returns (CanaryVerdict memory) {
        return _latestBad[agentId];
    }

    function isOnProbation(uint256 epoch, uint256 agentId) external view returns (bool) {
        Probation memory probation = _probation[agentId];
        return probation.fromEpoch <= epoch && epoch < probation.untilEpoch;
    }

    function probationOf(uint256 agentId) external view returns (uint64 fromEpoch, uint64 untilEpoch) {
        Probation memory probation = _probation[agentId];
        return (probation.fromEpoch, probation.untilEpoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Every check that does not depend on the verdict; records the reporter's observation.
    function _admit(uint256 epoch, uint256 agentId, bool isBad) private returns (bytes32 key) {
        uint256 nowEpoch = currentEpoch();
        if (epoch > nowEpoch || epoch + 1 < nowEpoch) revert EpochClosed();
        if (agentId == 0) revert UnknownAgent();
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleQuorum)) revert NotAuditor();
        address reporter = auditorRegistry.payoutOfAt(msg.sender, epoch);
        _checkNotOwner(agentId, reporter);
        if (sellerPools.poolActiveStakeAtEpoch(agentId, epoch) == 0) revert NotEligible();

        key = observationKey(epoch, agentId);
        if (observedBy[key][msg.sender] || observations[key][reporter] != CanaryOutcome.NONE) revert AlreadyObserved();
        observedBy[key][msg.sender] = true;
        observations[key][reporter] = isBad ? CanaryOutcome.BAD : CanaryOutcome.GOOD;
    }

    function _onGood(bytes32 key, uint256 epoch, uint256 agentId, bytes calldata probeProof) private {
        bytes32 channelId = _verifyProbe(epoch, agentId, probeProof);
        emit ProbeVerified(epoch, agentId, msg.sender, channelId);
        uint256 goods = ++goodReports[key];
        // Once a GOOD is on chain or a BAD confirmed, another GOOD proves nothing new: no credit.
        if (goodRecorded[key] || badConfirmed[key]) return;
        _credit(epoch, msg.sender, creditsPerObservation);
        // `>=`: lowering `requiredGoodReports` below the count so far must not strand the verdict.
        if (goods >= requiredGoodReports) {
            goodRecorded[key] = true;
            CanaryVerdict memory verdict;
            verdict.outcome = CanaryOutcome.GOOD;
            verdict.auditedEpoch = uint64(epoch);
            verdict.validUntilEpoch = uint64(epoch + validityEpochs);
            verdict.evidenceHash = keccak256(abi.encode(channelId));
            _verdicts[epoch][agentId] = verdict;
            emit VerdictRecorded(epoch, agentId, verdict);
        }
    }

    function _onBad(bytes32 key, uint256 epoch, uint256 agentId, bytes32 evidenceHash) private {
        address[] storage reporters = _badReporters[key];
        reporters.push(msg.sender);
        // Repeating a BAD already confirmed on chain costs nothing, so it earns nothing.
        if (badConfirmed[key]) return;
        // Only reporters that can still act for the epoch count: a suspended or expired key's BAD
        // never completes a quorum later.
        uint256 count = reporters.length;
        address[] memory active = new address[](count);
        uint256 actives;
        for (uint256 i; i < count; ++i) {
            address reporter = reporters[i];
            if (auditorRegistry.canActAt(reporter, epoch, _roleQuorum)) active[actives++] = reporter;
        }
        if (actives < requiredBadReports) return;
        badConfirmed[key] = true;

        bool beforeClaimable = !policy.claimableAt(epoch);
        uint64 validUntil = uint64(epoch + validityEpochs);
        CanaryVerdict memory verdict = CanaryVerdict({
            outcome: CanaryOutcome.BAD,
            beforeClaimable: beforeClaimable,
            cleared: false,
            sellerCapBps: badSellerCapBps,
            captiveBuyerCapBps: badCaptiveBuyerCapBps,
            auditedEpoch: uint64(epoch),
            validUntilEpoch: validUntil,
            evidenceHash: evidenceHash
        });
        _verdicts[epoch][agentId] = verdict;
        CanaryVerdict storage latest = _latestBad[agentId];
        if (latest.outcome == CanaryOutcome.NONE || epoch >= latest.auditedEpoch) _latestBad[agentId] = verdict;
        _extendProbation(agentId, uint64(epoch + 1), validUntil + probationEpochs);
        emit VerdictRecorded(epoch, agentId, verdict);

        policy.markActive(agentId);
        if (beforeClaimable) policy.markPenalized(epoch, agentId);

        uint32 bonus = confirmedBadBonusCredits;
        for (uint256 i; i < actives; ++i) {
            _credit(epoch, active[i], bonus);
        }
    }

    function _badEffect(CanaryVerdict storage verdict) private view returns (Effect memory) {
        return VerificationEffects.fault(
            verdict.sellerCapBps, verdict.captiveBuyerCapBps, uint16(BPS), VerificationEffects.FLAG_NO_STANDING
        );
    }

    function _verifyProbe(uint256 epoch, uint256 agentId, bytes calldata probeProof)
        private
        returns (bytes32 channelId)
    {
        bytes memory buyerSig;
        (channelId, buyerSig) = abi.decode(probeProof, (bytes32, bytes));
        if (usedProbeChannel[channelId]) revert ProbeChannelUsed();
        (address buyer, address seller,, uint128 settled,,, uint256 settledAt,, uint8 status) =
            channels.channels(channelId);
        if (buyer == address(0)) revert UnknownChannel();
        // Only a cooperatively closed channel proves the seller served and settled.
        if (status != CHANNEL_SETTLED) revert ProbeNotClosed();
        if (settled < minProbeSpend) revert ProbeTooSmall();
        if (settledAt < policy.epochStartTime(epoch) || settledAt >= policy.epochStartTime(epoch + 1)) {
            revert ProbeOutsideEpoch();
        }
        if (sellerPools.agentIdForSeller(seller) != agentId) revert ProbeWrongSeller();
        bytes32 digest =
            MessageHashUtils.toEthSignedMessageHash(probeMessageHash(epoch, msg.sender, agentId, channelId));
        (address signer, ECDSA.RecoverError error_,) = ECDSA.tryRecover(digest, buyerSig);
        if (error_ != ECDSA.RecoverError.NoError || signer != buyer) revert InvalidProbeSignature();
        usedProbeChannel[channelId] = true;
    }

    /// @dev A rewards contract that refuses (paused, not approved) never blocks a verdict.
    function _credit(uint256 epoch, address auditor, uint256 credits) private {
        if (credits == 0) return;
        uint256 credited;
        try rewards.credit(epoch, auditor, credits) returns (uint256 granted) {
            credited = granted;
        } catch { }
        emit ObservationCredited(epoch, auditor, auditorRegistry.payoutOfAt(auditor, epoch), credits, credited);
    }

    function _extendProbation(uint256 agentId, uint64 fromEpoch, uint64 untilEpoch) private {
        Probation storage probation = _probation[agentId];
        uint64 currentFrom = probation.fromEpoch;
        uint64 currentUntil = probation.untilEpoch;
        if (currentUntil == 0 || fromEpoch > currentUntil) {
            probation.fromEpoch = fromEpoch;
            probation.untilEpoch = untilEpoch;
        } else if (untilEpoch < currentFrom) {
            // A backfilled probation that ended before the current one began: never bridge the gap.
            return;
        } else {
            if (fromEpoch < currentFrom) probation.fromEpoch = fromEpoch;
            if (untilEpoch > currentUntil) probation.untilEpoch = untilEpoch;
        }
        emit ProbationSet(agentId, probation.fromEpoch, probation.untilEpoch);
    }

    /// @dev Empty, or an `ipfs://` / `https://` link of at most `MAX_EVIDENCE_URI_BYTES` with no spaces,
    ///      control characters, quotes, angle brackets, backslashes or backticks.
    function _validateEvidenceUri(string calldata uri) private pure {
        bytes calldata b = bytes(uri);
        uint256 length = b.length;
        if (length == 0) return;
        if (length > MAX_EVIDENCE_URI_BYTES) revert InvalidEvidenceUri();
        bool https = length > 8 && bytes8(b[:8]) == bytes8("https://");
        bool ipfs = length > 7 && bytes7(b[:7]) == bytes7("ipfs://");
        if (!https && !ipfs) revert InvalidEvidenceUri();
        for (uint256 i; i < length; ++i) {
            bytes1 c = b[i];
            if (c <= 0x20 || c == 0x7f || c == '"' || c == "'" || c == "<" || c == ">" || c == "\\" || c == "`") {
                revert InvalidEvidenceUri();
            }
        }
    }

    function _checkNotOwner(uint256 agentId, address reporter) private view {
        try identityRegistry.ownerOf(agentId) returns (address agentOwner) {
            if (agentOwner == address(0)) revert UnknownAgent();
            if (agentOwner == msg.sender || agentOwner == reporter) revert SelfAudit();
        } catch {
            revert UnknownAgent();
        }
    }
}
