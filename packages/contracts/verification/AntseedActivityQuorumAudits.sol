// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedChannelsView } from "../interfaces/IAntseedChannelsView.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationResultsV2 } from "../interfaces/IAntseedVerificationResultsV2.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";

/// @notice Quorum audits: auditors probe sellers as ordinary paying buyers (canary checks) and
///         report GOOD or BAD per (epoch, agent, module).
///
///         Admission is loose: any auditor that `auditorRegistry.canActAt(epoch, ROLE_ACTIVITY_QUORUM)`
///         may report; who probes which seller, and the handover when an assigned auditor is idle,
///         are decided off chain. Reports are counted once per payout recipient, so several keys of
///         one operator never make a quorum alone, and an auditor never reports on an agent owned by
///         itself or by its payout recipient.
///
///         A GOOD needs a probe proof: a cooperatively closed channel (`Settled`) with the agent's
///         seller, settled within the audited epoch for at least `minProbeSpend`, whose buyer signed
///         this auditor, epoch, agent and channel. Each channel proves one GOOD. A BAD needs an
///         evidence hash and link and is recorded once `requiredBadReports` reporters agree.
///
///         Credits go to `rewards.credit` for the audited epoch (never to the results ledger's model
///         scope): a GOOD earns `creditsPerObservation` until a GOOD is recorded or a BAD confirmed for
///         the key; a BAD earns nothing alone, and every reporter of the confirming quorum earns
///         `confirmedBadBonusCredits` once; reports after that earn nothing. Observations are accepted
///         for the current epoch and the one before it.
contract AntseedActivityQuorumAudits is Ownable2Step {
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 200;
    uint8 public constant MAX_REQUIRED_REPORTS = 16;
    /// @notice Domain tag of the probe message a probe buyer signs (EIP-191 personal message).
    bytes32 public constant PROBE_TAG = keccak256("AntseedActivityProbe(v1)");
    /// @dev `AntseedChannels.ChannelStatus.Settled`: closed by the seller with the buyer's final signature.
    uint8 private constant CHANNEL_SETTLED = 2;

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationResultsV2 public immutable results;
    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IAntseedChannelsView public immutable channels;
    IERC8004Registry public immutable identityRegistry;
    uint32 private immutable _roleQuorum;

    uint8 public requiredBadReports = 2;
    uint8 public requiredGoodReports = 1;
    uint128 public minProbeSpend = 50_000;
    uint32 public creditsPerObservation = 1;
    uint32 public confirmedBadBonusCredits = 2;

    /// @notice Observation per (key, payout recipient).
    mapping(bytes32 key => mapping(address reporter => IAntseedVerificationResultsV2.VerdictKind verdict)) public
        observations;
    mapping(bytes32 key => address[] auditors) private _badReporters;
    mapping(bytes32 key => uint256 reports) public goodReports;
    mapping(bytes32 key => bool confirmed) public badConfirmed;
    mapping(bytes32 key => bool recorded) public goodRecorded;
    mapping(bytes32 channelId => bool used) public usedProbeChannel;

    event QuorumParamsSet(uint8 requiredBadReports, uint8 requiredGoodReports);
    event MinProbeSpendSet(uint128 minProbeSpend);
    event CreditsSet(uint32 creditsPerObservation, uint32 confirmedBadBonusCredits);
    event ObservationSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        uint8 moduleIdx,
        IAntseedVerificationResultsV2.VerdictKind verdict,
        bytes32 serviceId,
        bytes32 evidenceHash,
        string evidenceUri
    );
    event ProbeVerified(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, bytes32 channelId);
    event BadQuorumReached(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded);
    event GoodRecorded(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded);
    event ObservationCredited(
        uint256 indexed auditedEpoch, address indexed auditor, address recipient, uint256 requested, uint256 credited
    );

    error InvalidAddress();
    error InvalidValue();
    error EpochClosed();
    error NotQuorumModule();
    error InvalidVerdict();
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

    constructor(
        address auditorRegistry_,
        address results_,
        address rewards_,
        address sellerPools_,
        address channels_,
        address identityRegistry_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || results_.code.length == 0 || rewards_.code.length == 0
                || sellerPools_.code.length == 0 || channels_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        results = IAntseedVerificationResultsV2(results_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        channels = IAntseedChannelsView(channels_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        _roleQuorum = IAntseedAuditorRegistry(auditorRegistry_).ROLE_ACTIVITY_QUORUM();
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

    function observationKey(uint256 epoch, uint256 agentId, uint8 moduleIdx) public view returns (bytes32) {
        return keccak256(abi.encode(epoch, agentId, moduleIdx, results.moduleConfig(moduleIdx).configVersion));
    }

    function badReports(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (uint256) {
        return _badReporters[observationKey(epoch, agentId, moduleIdx)].length;
    }

    /// @notice Whether `auditor` may report on (epoch, agent) now, from on-chain rules alone.
    function canReport(uint256 epoch, uint256 agentId, address auditor) external view returns (bool) {
        uint256 nowEpoch = results.currentEpoch();
        if (epoch > nowEpoch || epoch + 1 < nowEpoch) return false;
        if (!auditorRegistry.canActAt(auditor, epoch, _roleQuorum)) return false;
        try identityRegistry.ownerOf(agentId) returns (address owner) {
            if (owner == address(0) || owner == auditor || owner == auditorRegistry.payoutOf(auditor)) return false;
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
        uint8 moduleIdx,
        IAntseedVerificationResultsV2.VerdictKind verdict,
        bytes32 serviceId,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        bytes calldata probeProof
    ) external {
        bytes32 key = _admit(epoch, agentId, moduleIdx, verdict, serviceId);
        bool bad = verdict == IAntseedVerificationResultsV2.VerdictKind.BAD;
        if (bad && (evidenceHash == bytes32(0) || bytes(evidenceUri).length == 0)) revert MissingEvidence();
        _validateEvidenceUri(evidenceUri);
        emit ObservationSubmitted(epoch, agentId, msg.sender, moduleIdx, verdict, serviceId, evidenceHash, evidenceUri);
        if (bad) _onBad(key, epoch, agentId, moduleIdx, evidenceHash);
        else _onGood(key, epoch, agentId, moduleIdx, probeProof);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Every check that does not depend on the verdict; records the reporter's observation.
    function _admit(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        IAntseedVerificationResultsV2.VerdictKind verdict,
        bytes32 serviceId
    ) private returns (bytes32 key) {
        uint256 nowEpoch = results.currentEpoch();
        if (epoch > nowEpoch || epoch + 1 < nowEpoch) revert EpochClosed();
        IAntseedVerificationResultsV2.ModuleConfig memory config = results.moduleConfig(moduleIdx);
        if (
            !config.enabled || config.kind != IAntseedVerificationResultsV2.AuditKind.QUORUM
                || config.submitter != address(this)
        ) revert NotQuorumModule();
        if (
            verdict != IAntseedVerificationResultsV2.VerdictKind.GOOD
                && verdict != IAntseedVerificationResultsV2.VerdictKind.BAD
        ) revert InvalidVerdict();
        if (serviceId == bytes32(0)) revert InvalidValue();
        if (agentId == 0) revert UnknownAgent();
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleQuorum)) revert NotAuditor();
        address reporter = auditorRegistry.payoutOf(msg.sender);
        _checkNotOwner(agentId, reporter);
        if (sellerPools.poolActiveStakeAtEpoch(agentId, epoch) == 0) revert NotEligible();

        key = keccak256(abi.encode(epoch, agentId, moduleIdx, config.configVersion));
        if (observations[key][reporter] != IAntseedVerificationResultsV2.VerdictKind.NONE) revert AlreadyObserved();
        observations[key][reporter] = verdict;
    }

    function _onGood(bytes32 key, uint256 epoch, uint256 agentId, uint8 moduleIdx, bytes calldata probeProof) private {
        bytes32 channelId = _verifyProbe(epoch, agentId, probeProof);
        emit ProbeVerified(epoch, agentId, msg.sender, channelId);
        uint256 goods = ++goodReports[key];
        // Once a GOOD is on chain or a BAD confirmed, another GOOD proves nothing new: no credit.
        if (goodRecorded[key] || badConfirmed[key]) return;
        _credit(epoch, msg.sender, creditsPerObservation);
        // `>=`: lowering `requiredGoodReports` below the count so far must not strand the verdict.
        if (goods >= requiredGoodReports) {
            goodRecorded[key] = true;
            bool recorded = results.recordActivityVerdict(
                epoch,
                agentId,
                moduleIdx,
                IAntseedVerificationResultsV2.VerdictKind.GOOD,
                1,
                keccak256(abi.encode(channelId))
            );
            emit GoodRecorded(epoch, agentId, moduleIdx, recorded);
        }
    }

    function _onBad(bytes32 key, uint256 epoch, uint256 agentId, uint8 moduleIdx, bytes32 evidenceHash) private {
        address[] storage reporters = _badReporters[key];
        reporters.push(msg.sender);
        // Repeating a BAD already confirmed on chain costs nothing, so it earns nothing.
        if (badConfirmed[key] || reporters.length < requiredBadReports) return;
        badConfirmed[key] = true;
        bool recorded = results.recordActivityVerdict(
            epoch, agentId, moduleIdx, IAntseedVerificationResultsV2.VerdictKind.BAD, 1, evidenceHash
        );
        emit BadQuorumReached(epoch, agentId, moduleIdx, recorded);
        uint32 bonus = confirmedBadBonusCredits;
        uint256 count = reporters.length;
        for (uint256 i; i < count; ++i) {
            _credit(epoch, reporters[i], bonus);
        }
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
        if (settledAt < results.epochStartTime(epoch) || settledAt >= results.epochStartTime(epoch + 1)) {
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
        emit ObservationCredited(epoch, auditor, auditorRegistry.payoutOf(auditor), credits, credited);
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
