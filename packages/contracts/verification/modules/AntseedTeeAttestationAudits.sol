// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice TEE attestation audits, a bonus-only verification module: auditors check a seller's
///         attestation off chain and confirm the level it proves for an epoch.
///
///         NODE: the seller node runs in a TEE on an approved measured image and signs as the seller.
///         FULL_STACK: the upstream provider's GPUs are attested as well. NONE revokes: the seller
///         turned its TEE off.
///
///         Admission is loose: any auditor that `auditorRegistry.canActAt(epoch, ROLE_TEE_ATTESTATION)`
///         may report for the current epoch and the one before it, never on an agent owned by itself
///         or by its payout recipient (`payoutOfAt`, which never moves within an epoch). Per (epoch,
///         agent, round) each reporter (payout recipient) makes one attestation and one revocation,
///         so several keys of one operator never make a quorum alone and nobody backs two levels. An
///         attestation is confirmed once `requiredReports` reporters agree on (level, image); a
///         revocation once `requiredRevokeReports` report NONE. A confirmed revocation, an owner clear
///         or any role an auditor loses (`revocationNonce`) starts a new round, so a revoked auditor's
///         pending reports never complete a quorum and a seller that turns its TEE back on can be
///         attested again. Within an epoch a confirmed attestation is replaced only by a higher level,
///         or by an approved image while its own is not approved. Contracts set as
///         `attestationVerifiers` (on-chain quote verifiers) record directly.
///
///         A confirmed level gives the seller `nodeSellerBonusBps` or `fullStackSellerBonusBps`, and
///         diversified buyers `nodeBuyerBonusBps` or `fullStackBuyerBonusBps`, for `validityEpochs` from
///         the audited epoch, only for an approved image while `requireApprovedMeasurement` is on
///         (reports of an unapproved image are refused then). It never
///         cuts points or claims and never costs standing. Verifying an attestation costs no inference,
///         so it earns no auditor credits.
contract AntseedTeeAttestationAudits is AntseedVerificationModuleBase {
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 256;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_REQUIRED_REPORTS = 5;
    uint16 public constant MAX_BONUS_BPS = 5_000;

    enum TeeLevel {
        NONE,
        NODE,
        FULL_STACK
    }

    struct TeeAttestation {
        TeeLevel level;
        bytes32 imageDigest;
        bytes32 evidenceHash;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    IERC8004Registry public immutable identityRegistry;
    uint32 private immutable _roleTee;

    uint16 public nodeSellerBonusBps = 500;
    uint16 public fullStackSellerBonusBps = 1_000;
    uint16 public nodeBuyerBonusBps;
    uint16 public fullStackBuyerBonusBps;
    uint8 public validityEpochs = 2;
    uint8 public requiredReports = 2;
    uint8 public requiredRevokeReports = 2;
    bool public requireApprovedMeasurement;

    mapping(bytes32 imageDigest => bool approved) public approvedMeasurements;
    mapping(address verifier => bool allowed) public attestationVerifiers;
    /// @notice Bumped by every confirmed revocation and owner clear; reports of older rounds stop counting.
    mapping(uint256 agentId => uint256 round) public revocationRound;
    /// @notice Distinct reporters per report key; see `reportKey`.
    mapping(bytes32 reportKey => uint256 reports) public reportCount;
    mapping(bytes32 reportKey => bool confirmed) public confirmed;
    // Per position key (epoch, agent, round, revoke): whether a reporter (payout recipient) has
    // reported. Keyed by reporter only, so a key's own address never collides with a recipient.
    mapping(bytes32 positionKey => mapping(address reporter => bool reported)) private _reportedBy;

    mapping(uint256 epoch => mapping(uint256 agentId => TeeAttestation attestation)) private _attestations;
    mapping(uint256 agentId => TeeAttestation attestation) private _latest;

    event BonusParamsSet(
        uint16 nodeSellerBonusBps,
        uint16 fullStackSellerBonusBps,
        uint16 nodeBuyerBonusBps,
        uint16 fullStackBuyerBonusBps
    );
    event ValidityEpochsSet(uint8 validityEpochs);
    event RequiredReportsSet(uint8 requiredReports, uint8 requiredRevokeReports);
    event RequireApprovedMeasurementSet(bool required);
    event ApprovedMeasurementSet(bytes32 indexed imageDigest, bool approved);
    event AttestationVerifierSet(address indexed verifier, bool allowed);
    event TeeAttestationSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 reports
    );
    event TeeAttestationConfirmed(
        uint256 indexed epoch,
        uint256 indexed agentId,
        TeeLevel level,
        bytes32 imageDigest,
        uint64 validUntilEpoch,
        bytes32 evidenceHash
    );
    event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash);
    event TeeAttestationCleared(uint256 indexed agentId, uint256 round);

    error EpochClosed();
    error NotAuditor();
    error NotVerifier();
    error AlreadyReported();
    error MeasurementNotApproved();

    constructor(
        address auditorRegistry_,
        address verificationRegistry_,
        address identityRegistry_,
        address initialOwner
    ) AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner) {
        if (identityRegistry_.code.length == 0) revert InvalidAddress();
        identityRegistry = IERC8004Registry(identityRegistry_);
        _roleTee = IAntseedAuditorRegistry(auditorRegistry_).ROLE_TEE_ATTESTATION();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Per side, NODE gives at most what FULL_STACK gives, and FULL_STACK at most 5,000 bps.
    function setBonusParams(
        uint16 nodeSellerBonusBps_,
        uint16 fullStackSellerBonusBps_,
        uint16 nodeBuyerBonusBps_,
        uint16 fullStackBuyerBonusBps_
    ) external onlyOwner {
        if (
            nodeSellerBonusBps_ > fullStackSellerBonusBps_ || fullStackSellerBonusBps_ > MAX_BONUS_BPS
                || nodeBuyerBonusBps_ > fullStackBuyerBonusBps_ || fullStackBuyerBonusBps_ > MAX_BONUS_BPS
        ) revert InvalidValue();
        nodeSellerBonusBps = nodeSellerBonusBps_;
        fullStackSellerBonusBps = fullStackSellerBonusBps_;
        nodeBuyerBonusBps = nodeBuyerBonusBps_;
        fullStackBuyerBonusBps = fullStackBuyerBonusBps_;
        emit BonusParamsSet(nodeSellerBonusBps_, fullStackSellerBonusBps_, nodeBuyerBonusBps_, fullStackBuyerBonusBps_);
    }

    /// @notice At least 2, so an attestation confirmed in the grace epoch is still live when it lands.
    function setValidityEpochs(uint8 epochs) external onlyOwner {
        if (epochs < 2 || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        validityEpochs = epochs;
        emit ValidityEpochsSet(epochs);
    }

    function setRequiredReports(uint8 requiredReports_, uint8 requiredRevokeReports_) external onlyOwner {
        if (
            requiredReports_ == 0 || requiredReports_ > MAX_REQUIRED_REPORTS || requiredRevokeReports_ == 0
                || requiredRevokeReports_ > MAX_REQUIRED_REPORTS
        ) revert InvalidValue();
        requiredReports = requiredReports_;
        requiredRevokeReports = requiredRevokeReports_;
        emit RequiredReportsSet(requiredReports_, requiredRevokeReports_);
    }

    function setRequireApprovedMeasurement(bool required) external onlyOwner {
        requireApprovedMeasurement = required;
        emit RequireApprovedMeasurementSet(required);
    }

    function setApprovedMeasurements(bytes32[] calldata imageDigests, bool approved) external onlyOwner {
        uint256 count = imageDigests.length;
        for (uint256 i; i < count; ++i) {
            bytes32 imageDigest = imageDigests[i];
            if (imageDigest == bytes32(0)) revert InvalidValue();
            approvedMeasurements[imageDigest] = approved;
            emit ApprovedMeasurementSet(imageDigest, approved);
        }
    }

    /// @notice Allows an on-chain quote verifier to record attestations without a quorum.
    function setAttestationVerifier(address verifier, bool allowed) external onlyOwner {
        if (verifier == address(0) || (allowed && verifier.code.length == 0)) revert InvalidAddress();
        attestationVerifiers[verifier] = allowed;
        emit AttestationVerifierSet(verifier, allowed);
    }

    /// @notice Drops `agentId`'s live attestation, and its epoch record, and starts a new report round.
    function clearAttestation(uint256 agentId) external onlyOwner {
        TeeAttestation storage latest = _latest[agentId];
        if (latest.level != TeeLevel.NONE) delete _attestations[latest.auditedEpoch][agentId];
        delete _latest[agentId];
        uint256 round = ++revocationRound[agentId];
        emit TeeAttestationCleared(agentId, round);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REPORTS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Reports the TEE level `agentId` proved in `epoch`; NONE (with no image) reports that it
    ///         no longer runs in a TEE.
    function submitTeeAttestation(
        uint256 epoch,
        uint256 agentId,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash,
        string calldata evidenceUri
    ) external {
        _checkReport(epoch, agentId, level, imageDigest, evidenceHash);
        VerificationLib.validateUri(evidenceUri, MAX_EVIDENCE_URI_BYTES);
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleTee)) revert NotAuditor();
        address reporter = auditorRegistry.payoutOfAt(msg.sender, epoch);
        VerificationLib.checkNotSelfAudit(identityRegistry, agentId, msg.sender, reporter);

        uint256 round = currentRoundAt(epoch, agentId);
        bytes32 position = keccak256(abi.encode(epoch, agentId, round, level == TeeLevel.NONE));
        if (_reportedBy[position][reporter]) revert AlreadyReported();
        _reportedBy[position][reporter] = true;

        bytes32 key = reportKey(epoch, agentId, level, imageDigest, round);
        uint256 reports = ++reportCount[key];
        emit TeeAttestationSubmitted(epoch, agentId, msg.sender, level, imageDigest, evidenceHash, evidenceUri, reports);
        uint256 required = level == TeeLevel.NONE ? requiredRevokeReports : requiredReports;
        if (reports < required || confirmed[key]) return;
        confirmed[key] = true;
        _apply(epoch, agentId, level, imageDigest, evidenceHash);
    }

    /// @notice Records a level an approved on-chain verifier checked itself; NONE revokes.
    function recordVerifiedAttestation(
        uint256 epoch,
        uint256 agentId,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash
    ) external {
        if (!attestationVerifiers[msg.sender]) revert NotVerifier();
        _checkReport(epoch, agentId, level, imageDigest, evidenceHash);
        VerificationLib.checkNotSelfAudit(identityRegistry, agentId, msg.sender, address(0));
        _apply(epoch, agentId, level, imageDigest, evidenceHash);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        TeeAttestation storage latest = _latest[agentId];
        if (!_isLive(latest)) return VerificationEffects.neutral();
        if (latest.level == TeeLevel.FULL_STACK) {
            return VerificationEffects.bonus(fullStackSellerBonusBps, fullStackBuyerBonusBps);
        }
        return VerificationEffects.bonus(nodeSellerBonusBps, nodeBuyerBonusBps);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function reportKey(uint256 epoch, uint256 agentId, TeeLevel level, bytes32 imageDigest, uint256 round)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, level, imageDigest, round));
    }

    /// @notice The report round of `agentId` now: its revocations and clears plus the current
    ///         roster's revocation nonce.
    function currentRound(uint256 agentId) public view returns (uint256) {
        return revocationRound[agentId] + auditorRegistry.revocationNonce();
    }

    /// @notice The report round of reports about `epoch`: the revocation nonce comes from that
    ///         epoch's roster, so a grace report keeps the roster it was audited under.
    function currentRoundAt(uint256 epoch, uint256 agentId) public view returns (uint256) {
        return revocationRound[agentId] + auditorRegistry.revocationNonceAt(epoch);
    }

    /// @notice Whether `reporter` (a payout recipient) already reported in this position.
    function hasReported(uint256 epoch, uint256 agentId, bool revoke, address reporter) external view returns (bool) {
        return _reportedBy[keccak256(abi.encode(epoch, agentId, currentRoundAt(epoch, agentId), revoke))][reporter];
    }

    function latestAttestation(uint256 agentId) external view returns (TeeAttestation memory) {
        return _latest[agentId];
    }

    function attestationAt(uint256 epoch, uint256 agentId) external view returns (TeeAttestation memory) {
        return _attestations[epoch][agentId];
    }

    function isTeeVerified(uint256 agentId) external view returns (bool) {
        return _isLive(_latest[agentId]);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _checkReport(uint256 epoch, uint256 agentId, TeeLevel level, bytes32 imageDigest, bytes32 evidenceHash)
        private
        view
    {
        if (!verificationRegistry.isAuditWindowOpen(epoch)) revert EpochClosed();
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        if (evidenceHash == bytes32(0)) revert InvalidValue();
        if ((level == TeeLevel.NONE) != (imageDigest == bytes32(0))) revert InvalidValue();
        if (level != TeeLevel.NONE && !_measurementOk(imageDigest)) revert MeasurementNotApproved();
    }

    function _apply(uint256 epoch, uint256 agentId, TeeLevel level, bytes32 imageDigest, bytes32 evidenceHash) private {
        TeeAttestation storage latest = _latest[agentId];
        if (level == TeeLevel.NONE) {
            TeeAttestation memory revoked = TeeAttestation(TeeLevel.NONE, bytes32(0), evidenceHash, uint64(epoch), 0);
            _attestations[epoch][agentId] = revoked;
            // A late revocation of an earlier epoch never touches a newer attestation or its round.
            if (epoch >= latest.auditedEpoch) {
                revocationRound[agentId] += 1;
                _latest[agentId] = revoked;
            }
            emit TeeAttestationRevoked(epoch, agentId, evidenceHash);
            return;
        }
        uint64 validUntil = uint64(epoch + validityEpochs);
        TeeAttestation memory attestation = TeeAttestation(level, imageDigest, evidenceHash, uint64(epoch), validUntil);
        bool epochUpdated = _replaces(_attestations[epoch][agentId], level);
        if (epochUpdated) _attestations[epoch][agentId] = attestation;
        bool latestUpdated = epoch > latest.auditedEpoch || (epoch == latest.auditedEpoch && _replaces(latest, level));
        if (latestUpdated) _latest[agentId] = attestation;
        // A confirmation that changes nothing (a lower level of an epoch already recorded) is silent.
        if (!epochUpdated && !latestUpdated) return;
        if (latestUpdated) verificationRegistry.markActive(agentId);
        emit TeeAttestationConfirmed(epoch, agentId, level, imageDigest, validUntil, evidenceHash);
    }

    /// @dev Within one epoch: a higher level, or anything over an empty or no-longer-approved one.
    function _replaces(TeeAttestation storage current, TeeLevel level) private view returns (bool) {
        TeeLevel currentLevel = current.level;
        return currentLevel == TeeLevel.NONE || level > currentLevel || !_measurementOk(current.imageDigest);
    }

    function _measurementOk(bytes32 imageDigest) private view returns (bool) {
        return !requireApprovedMeasurement || approvedMeasurements[imageDigest];
    }

    function _isLive(TeeAttestation storage attestation) private view returns (bool) {
        return attestation.level != TeeLevel.NONE && currentEpoch() < attestation.validUntilEpoch
            && _measurementOk(attestation.imageDigest);
    }
}
