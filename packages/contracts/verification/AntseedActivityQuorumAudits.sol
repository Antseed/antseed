// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedActivityStore } from "../interfaces/IAntseedActivityStore.sol";
import { IAntseedChannelsView } from "../interfaces/IAntseedChannelsView.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationResults } from "../interfaces/IAntseedVerificationResults.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";

/// @notice Quorum audits: approved auditors probe sellers as ordinary paying buyers (canary and
///         availability checks) and report GOOD or BAD per (epoch, agent, module).
///
///         Roster: owner changes take effect from the next epoch, so the auditor set of an epoch
///         never moves while it runs. Assignment: for each (epoch, agent, module) the set is
///         shuffled with the hash of the epoch's first block (`store.epochStartBlockHash`), which
///         nobody knew before the epoch began. The first `min(quorumSize, auditors)` are assigned.
///         Two standby auditors follow: the first may also report from half way through the epoch,
///         the second from three quarters through and during the one-epoch grace after it. Only
///         approved auditors ever report, and never for an agent they own.
///
///         A BAD needs a non-empty evidence hash and URI and is recorded into the store once
///         `requiredBadReports` assigned auditors agree, mid-epoch if that happens mid-epoch. A
///         GOOD needs a probe proof: a channel to the agent's seller, settled in the audited epoch
///         for at least `minProbeSpend`, whose buyer signed this auditor, epoch, agent and channel.
///         Each channel proves one GOOD.
///
///         Credits go through `results.credit` only, never `results.record`, so activity audits
///         never touch model verification verdicts. A GOOD earns `creditsPerObservation`; a BAD earns
///         nothing alone and `confirmedBadBonusCredits` once its quorum is reached (paid to every
///         reporter at that moment; a report after the BAD is on chain earns nothing). Observations are
///         accepted only for the current epoch and the one before it, so credits can never be
///         earned for older epochs.
contract AntseedActivityQuorumAudits is Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant MAX_AUDITORS = 64;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 200;
    uint8 public constant STANDBY_AUDITORS = 2;
    uint8 public constant MAX_QUORUM_SIZE = 16;
    /// @notice Domain tag of the probe message a probe buyer signs (EIP-191 personal message).
    bytes32 public constant PROBE_TAG = keccak256("AntseedActivityProbe(v1)");
    /// @dev `AntseedChannels.ChannelStatus.Settled`: closed by the seller with the buyer's final signature.
    uint8 private constant CHANNEL_SETTLED = 2;

    IAntseedActivityStore public immutable store;
    IAntseedVerificationResults public immutable results;
    IAntseedSellerPools public immutable sellerPools;
    IAntseedChannelsView public immutable channels;
    IERC8004Registry public immutable identityRegistry;

    uint8 public quorumSize = 3;
    uint8 public requiredBadReports = 2;
    uint8 public requiredGoodReports = 1;
    uint128 public minProbeSpend = 50_000;
    uint32 public creditsPerObservation = 1;
    uint32 public confirmedBadBonusCredits = 2;

    address[] private _auditorList;
    mapping(address auditor => bool listed) private _listed;
    mapping(address auditor => Checkpoints.Trace208 approvals) private _approvals;

    mapping(bytes32 key => mapping(address auditor => IAntseedActivityStore.VerdictKind verdict)) public observations;
    mapping(bytes32 key => address[] reporters) private _badReporters;
    mapping(bytes32 key => uint256 reports) public goodReports;
    mapping(bytes32 key => bool confirmed) public badConfirmed;
    mapping(bytes32 key => bool recorded) public goodRecorded;
    mapping(bytes32 channelId => bool used) public usedProbeChannel;

    event AuditorSet(address indexed auditor, bool approved, uint256 fromEpoch);
    event QuorumParamsSet(uint8 quorumSize, uint8 requiredBadReports, uint8 requiredGoodReports);
    event MinProbeSpendSet(uint128 minProbeSpend);
    event CreditsSet(uint32 creditsPerObservation, uint32 confirmedBadBonusCredits);
    event ObservationSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        uint8 moduleIdx,
        IAntseedActivityStore.VerdictKind verdict,
        bytes32 serviceId,
        bytes32 evidenceHash,
        string evidenceUri
    );
    event ProbeVerified(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, bytes32 channelId);
    event BadQuorumReached(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded);
    event GoodRecorded(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded);
    event ObservationCredited(uint256 indexed epoch, address indexed auditor, uint256 requested, uint256 credited);

    error InvalidAddress();
    error InvalidValue();
    error TooManyAuditors();
    error EpochClosed();
    error EpochSeedMissing(uint256 epoch);
    error NotQuorumModule();
    error InvalidVerdict();
    error UnknownAgent();
    error SelfAudit();
    error NotEligible();
    error NotAssigned();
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
        address store_,
        address results_,
        address sellerPools_,
        address channels_,
        address identityRegistry_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            store_.code.length == 0 || results_.code.length == 0 || sellerPools_.code.length == 0
                || channels_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        store = IAntseedActivityStore(store_);
        results = IAntseedVerificationResults(results_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        channels = IAntseedChannelsView(channels_);
        identityRegistry = IERC8004Registry(identityRegistry_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Approves or removes an auditor from the next epoch on.
    function setAuditor(address auditor, bool approved) external onlyOwner {
        if (auditor == address(0)) revert InvalidAddress();
        if (!_listed[auditor]) {
            if (!approved) revert InvalidValue();
            if (_auditorList.length >= MAX_AUDITORS) revert TooManyAuditors();
            _listed[auditor] = true;
            _auditorList.push(auditor);
        }
        uint256 fromEpoch = store.currentEpoch() + 1;
        _approvals[auditor].push(uint48(fromEpoch), approved ? 1 : 0);
        emit AuditorSet(auditor, approved, fromEpoch);
    }

    function setQuorumParams(uint8 quorumSize_, uint8 requiredBadReports_, uint8 requiredGoodReports_)
        external
        onlyOwner
    {
        if (
            quorumSize_ == 0 || quorumSize_ > MAX_QUORUM_SIZE || requiredBadReports_ == 0
                || requiredBadReports_ > quorumSize_ || requiredGoodReports_ == 0 || requiredGoodReports_ > quorumSize_
        ) revert InvalidValue();
        quorumSize = quorumSize_;
        requiredBadReports = requiredBadReports_;
        requiredGoodReports = requiredGoodReports_;
        emit QuorumParamsSet(quorumSize_, requiredBadReports_, requiredGoodReports_);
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
    //                        ROSTER AND ASSIGNMENT
    // ═══════════════════════════════════════════════════════════════════

    function auditorCount() external view returns (uint256) {
        return _auditorList.length;
    }

    function isApprovedAt(address auditor, uint256 epoch) public view returns (bool) {
        if (epoch > type(uint48).max) return false;
        return _approvals[auditor].upperLookup(uint48(epoch)) == 1;
    }

    /// @notice Auditors approved for `epoch`, in the order they were first listed.
    function auditorSetAt(uint256 epoch) public view returns (address[] memory set) {
        uint256 listed = _auditorList.length;
        set = new address[](listed);
        uint256 count;
        for (uint256 i; i < listed; ++i) {
            address auditor = _auditorList[i];
            if (isApprovedAt(auditor, epoch)) set[count++] = auditor;
        }
        assembly ("memory-safe") {
            mstore(set, count)
        }
    }

    /// @notice The `min(quorumSize, auditors)` auditors assigned to (epoch, agent, module).
    function assignedAuditors(uint256 epoch, uint256 agentId, uint8 moduleIdx)
        external
        view
        returns (address[] memory assigned)
    {
        (address[] memory order, uint256 assignedCount,) = _order(epoch, agentId, moduleIdx);
        assigned = new address[](assignedCount);
        for (uint256 i; i < assignedCount; ++i) {
            assigned[i] = order[i];
        }
    }

    /// @notice The standby auditors of (epoch, agent, module), first standby first.
    function standbyAuditors(uint256 epoch, uint256 agentId, uint8 moduleIdx)
        external
        view
        returns (address[] memory standby)
    {
        (address[] memory order, uint256 assignedCount, uint256 picked) = _order(epoch, agentId, moduleIdx);
        standby = new address[](picked - assignedCount);
        for (uint256 i = assignedCount; i < picked; ++i) {
            standby[i - assignedCount] = order[i];
        }
    }

    /// @notice Standby auditors allowed to report for `epoch` right now: 0 in the first half of
    ///         the epoch, 1 from half way, 2 from three quarters and after the epoch.
    function activeStandbyCount(uint256 epoch) public view returns (uint256) {
        uint256 nowEpoch = store.currentEpoch();
        if (epoch < nowEpoch) return STANDBY_AUDITORS;
        if (epoch > nowEpoch) return 0;
        uint256 start = store.epochStartTime(epoch);
        uint256 duration = store.epochDuration();
        uint256 elapsed = block.timestamp > start ? block.timestamp - start : 0;
        if (elapsed * 4 >= duration * 3) return 2;
        if (elapsed * 2 >= duration) return 1;
        return 0;
    }

    /// @notice Whether `auditor` may report on (epoch, agent, module) right now.
    function canReport(uint256 epoch, uint256 agentId, uint8 moduleIdx, address auditor) public view returns (bool) {
        if (!isApprovedAt(auditor, epoch)) return false;
        (address[] memory order, uint256 assignedCount, uint256 picked) = _order(epoch, agentId, moduleIdx);
        uint256 limit = assignedCount + activeStandbyCount(epoch);
        if (limit > picked) limit = picked;
        for (uint256 i; i < limit; ++i) {
            if (order[i] == auditor) return true;
        }
        return false;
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
        return keccak256(abi.encode(epoch, agentId, moduleIdx, store.moduleConfig(moduleIdx).configVersion));
    }

    function badReports(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (uint256) {
        return _badReporters[observationKey(epoch, agentId, moduleIdx)].length;
    }

    /// @param probeProof For GOOD: `abi.encode(bytes32 channelId, bytes buyerSig)`. Ignored for BAD.
    function submitObservation(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        IAntseedActivityStore.VerdictKind verdict,
        bytes32 serviceId,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        bytes calldata probeProof
    ) external {
        bytes32 key = _admit(epoch, agentId, moduleIdx, verdict, serviceId);
        bool bad = verdict == IAntseedActivityStore.VerdictKind.BAD;
        if (bad && (evidenceHash == bytes32(0) || bytes(evidenceUri).length == 0)) revert MissingEvidence();
        _validateEvidenceUri(evidenceUri);
        emit ObservationSubmitted(epoch, agentId, msg.sender, moduleIdx, verdict, serviceId, evidenceHash, evidenceUri);
        if (bad) _onBad(key, epoch, agentId, moduleIdx, evidenceHash);
        else _onGood(key, epoch, agentId, moduleIdx, probeProof);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Every check that does not depend on the verdict; records the auditor's observation.
    function _admit(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        IAntseedActivityStore.VerdictKind verdict,
        bytes32 serviceId
    ) private returns (bytes32 key) {
        uint256 nowEpoch = store.currentEpoch();
        if (epoch > nowEpoch || epoch + 1 < nowEpoch) revert EpochClosed();
        IAntseedActivityStore.ModuleConfig memory config = store.moduleConfig(moduleIdx);
        if (
            !config.enabled || config.kind != IAntseedActivityStore.AuditKind.QUORUM
                || config.submitter != address(this)
        ) revert NotQuorumModule();
        if (verdict != IAntseedActivityStore.VerdictKind.GOOD && verdict != IAntseedActivityStore.VerdictKind.BAD) {
            revert InvalidVerdict();
        }
        if (serviceId == bytes32(0)) revert InvalidValue();
        if (agentId == 0) revert UnknownAgent();
        _checkNotOwner(agentId);
        if (sellerPools.poolActiveStakeAtEpoch(agentId, epoch) == 0) revert NotEligible();
        if (!canReport(epoch, agentId, moduleIdx, msg.sender)) revert NotAssigned();

        key = keccak256(abi.encode(epoch, agentId, moduleIdx, config.configVersion));
        if (observations[key][msg.sender] != IAntseedActivityStore.VerdictKind.NONE) revert AlreadyObserved();
        observations[key][msg.sender] = verdict;
    }

    function _onGood(bytes32 key, uint256 epoch, uint256 agentId, uint8 moduleIdx, bytes calldata probeProof) private {
        bytes32 channelId = _verifyProbe(epoch, agentId, probeProof);
        emit ProbeVerified(epoch, agentId, msg.sender, channelId);
        _credit(epoch, msg.sender, creditsPerObservation);
        uint256 goods = ++goodReports[key];
        // `>=`: lowering `requiredGoodReports` below the count so far must not strand the verdict.
        if (!goodRecorded[key] && goods >= requiredGoodReports) {
            goodRecorded[key] = true;
            bool recorded = store.recordVerdict(
                epoch, agentId, moduleIdx, IAntseedActivityStore.VerdictKind.GOOD, 1, keccak256(abi.encode(channelId))
            );
            emit GoodRecorded(epoch, agentId, moduleIdx, recorded);
        }
    }

    function _onBad(bytes32 key, uint256 epoch, uint256 agentId, uint8 moduleIdx, bytes32 evidenceHash) private {
        address[] storage reporters = _badReporters[key];
        reporters.push(msg.sender);
        // Repeating a BAD already confirmed on chain costs nothing, so it earns nothing.
        if (badConfirmed[key]) return;
        uint32 bonus = confirmedBadBonusCredits;
        if (reporters.length < requiredBadReports) return;
        badConfirmed[key] = true;
        bool recorded =
            store.recordVerdict(epoch, agentId, moduleIdx, IAntseedActivityStore.VerdictKind.BAD, 1, evidenceHash);
        emit BadQuorumReached(epoch, agentId, moduleIdx, recorded);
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
        // Only a cooperatively closed channel (`ChannelStatus.Settled`) proves the seller served and
        // settled; an active or timed-out one does not.
        if (status != CHANNEL_SETTLED) revert ProbeNotClosed();
        if (settled < minProbeSpend) revert ProbeTooSmall();
        if (settledAt < store.epochStartTime(epoch)) revert ProbeOutsideEpoch();
        if (sellerPools.agentIdForSeller(seller) != agentId) revert ProbeWrongSeller();
        bytes32 digest =
            MessageHashUtils.toEthSignedMessageHash(probeMessageHash(epoch, msg.sender, agentId, channelId));
        (address signer, ECDSA.RecoverError error_,) = ECDSA.tryRecover(digest, buyerSig);
        if (error_ != ECDSA.RecoverError.NoError || signer != buyer) revert InvalidProbeSignature();
        usedProbeChannel[channelId] = true;
    }

    /// @dev Credits through the results layer only. A results layer that refuses (e.g. this
    ///      contract is not an approved audit there) never blocks a verdict.
    function _credit(uint256 epoch, address auditor, uint256 credits) private {
        if (credits == 0) return;
        try results.credit(auditor, credits) returns (uint256 credited) {
            emit ObservationCredited(epoch, auditor, credits, credited);
        } catch {
            emit ObservationCredited(epoch, auditor, credits, 0);
        }
    }

    /// @dev Empty, or an `ipfs://` / `https://` link of at most `MAX_EVIDENCE_URI_BYTES` with no spaces,
    ///      control characters, quotes, angle brackets, backslashes or backticks (as auditor profile
    ///      links in `AntseedKbfAudits`), so a UI can link it without it turning into markup.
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

    function _checkNotOwner(uint256 agentId) private view {
        try identityRegistry.ownerOf(agentId) returns (address agentOwner) {
            if (agentOwner == address(0)) revert UnknownAgent();
            if (agentOwner == msg.sender) revert SelfAudit();
        } catch {
            revert UnknownAgent();
        }
    }

    /// @dev The epoch's auditor set shuffled for (agent, module): the first `assignedCount` are
    ///      assigned and the next ones, up to `picked`, are standbys in order.
    function _order(uint256 epoch, uint256 agentId, uint8 moduleIdx)
        private
        view
        returns (address[] memory order, uint256 assignedCount, uint256 picked)
    {
        bytes32 seed = store.epochStartBlockHash(epoch);
        if (seed == bytes32(0)) revert EpochSeedMissing(epoch);
        order = auditorSetAt(epoch);
        uint256 n = order.length;
        assignedCount = quorumSize < n ? quorumSize : n;
        picked = assignedCount + STANDBY_AUDITORS < n ? assignedCount + STANDBY_AUDITORS : n;
        for (uint256 i; i < picked; ++i) {
            uint256 j = i + (uint256(keccak256(abi.encode(seed, agentId, moduleIdx, i))) % (n - i));
            (order[i], order[j]) = (order[j], order[i]);
        }
    }
}
