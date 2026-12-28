// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationModuleBase } from "../base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice TEE attestation audits, a bonus-only verification module: auditors check a seller's
///         attestation off chain and confirm the level it proves in the current epoch.
///
///         NODE (Partial TEE): the seller node runs in a TEE on a measured image and signs as the
///         seller (0 bonus by default — badge only). FULL_STACK (Full TEE): the upstream provider's
///         GPUs are attested as well (+25% symmetric bonus by default). NONE revokes: the seller
///         turned its TEE off.
///
///         Any auditor that `auditorRegistry.canActAt(currentEpoch, ROLE_TEE_ATTESTATION)` may report,
///         never on its own operator's agent (`_isOwnAgent`): one owned, now or in the attestation a
///         revocation targets, by the auditor, by its payout address or by another address with the same
///         payout address in that epoch. A report names the epoch, round and owner it observed and
///         reverts when any of them moved on, so a report prepared for one owner never lands on the
///         next. Reports are deduplicated by payout address, so several keys of one operator count as one reporter: per (epoch, agent, owner,
///         round) each reporter has one attestation and one revocation. Reporting another level or image
///         replaces the reporter's attestation, so it can correct itself or follow a seller that upgrades
///         within the epoch; what is already confirmed stays confirmed. An attestation is confirmed
///         once `quorum` reporters agree on (level, image); a revocation once `quorum` report NONE. A
///         confirmed revocation, an owner clear, a quorum change, any role an auditor loses
///         (`revocationNonce`) or a swap of the auditor registry starts a new round, so pending reports of
///         the old round never complete a quorum. Within an epoch a confirmed attestation of the same
///         owner is replaced only by a higher level.
///
///         Reports and attestations are bound to the agent's owner when reported: once the agent
///         changes hands, pending attestations no longer count and a confirmed attestation gives
///         nothing, so the new owner needs its own attestation. Revocations (`NONE`) bind to the
///         unexpired stored attestation's owner when one exists (and otherwise to the current owner),
///         so hopping the NFT across wallets cannot defeat quorum revocation while an attestation
///         remains reclaimable, and a revocation prepared for a prior owner cannot revoke a new
///         owner's attestation once replaced.
///
///         An attestation stays bound to the owner it was confirmed for, so an agent that goes from
///         `A` to `B` and back to `A` before `validUntilEpoch` gets `A`'s attestation back at once.
///
///         A confirmed level gives the seller and buyers a symmetric bonus of `nodeSellerBonusBps`
///         (0 by default, so Partial TEE is a badge only) or `fullStackSellerBonusBps` (2,500 bps /
///         +25% by default for Full TEE) for `validityEpochs` from the audited epoch. The same bonus on
///         both sides keeps buyer points equal to seller points. This module never cuts points and never
///         sets a fault. Verifying an attestation costs no inference, so it earns no auditor credits.
///
///         Parameter lifetimes: bonuses apply at once to every live attestation; `validityEpochs`
///         applies to confirmations from then on; a quorum change starts a new round (pending reports
///         are dropped, live attestations stay). To pause TEE bonuses, disable the slot with
///         `verificationRegistry.setModuleEnabled(slot, false)`: live attestations give their bonus again
///         at once when the slot is re-enabled.
///
///         Auditor registry requirements: `payoutOfAt` is stable within an epoch, and `revocationNonce()`
///         never decreases.
contract AntseedTeeAttestationAudits is AntseedVerificationModuleBase {
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_QUORUM = 5;
    /// @notice Maximum TEE bonus in bps (50%), the same for seller and buyer points.
    uint16 public constant MAX_BONUS_BPS = 5_000;
    bytes32 public constant TEE_AUDIT_TYPEHASH = keccak256(
        "TeeAudit(address auditor,uint256 epoch,uint256 round,uint256 agentId,address owner,uint8 level,bytes32 imageDigest,bytes32 evidenceHash)"
    );

    enum TeeLevel {
        NONE,
        NODE,
        FULL_STACK
    }

    /// @dev One storage slot (31 bytes).
    struct TeeAttestation {
        address owner;
        TeeLevel level;
        uint40 auditedEpoch;
        uint40 validUntilEpoch;
    }

    /// @notice A report with the EIP-712 signature of its `auditor` (ERC-1271 for a contract wallet).
    struct SignedTeeAudit {
        address auditor;
        uint256 epoch;
        uint256 round;
        uint256 agentId;
        address owner;
        TeeLevel level;
        bytes32 imageDigest;
        bytes32 evidenceHash;
        bytes signature;
    }

    // One storage slot.
    uint16 public nodeSellerBonusBps = 0;
    uint16 public fullStackSellerBonusBps = 2_500;
    uint8 public validityEpochs = 2;
    uint8 public quorum = 2;
    /// @notice Bumped by every quorum change; part of `currentRound`.
    uint48 public quorumRound;

    /// @notice Bumped by every confirmed revocation and owner clear; reports of older rounds stop counting.
    mapping(uint256 agentId => uint256 round) public revocationRound;
    /// @notice Distinct reporters whose current report is this key; see `reportKey`. It drops when a reporter
    ///         replaces its report, also below the quorum of a key that is already `confirmed`.
    mapping(bytes32 reportKey => uint256 reports) public reportCount;
    /// @notice Whether a report key reached its quorum. A quorum that changes nothing (the same or a
    ///         lower level of this epoch and owner) is recorded here too, but emits no
    ///         `TeeAttestationConfirmed`, which marks only applied live-state updates.
    mapping(bytes32 reportKey => bool confirmed) public confirmed;
    // Per position (epoch, agent, owner, round, revoke): the report key a reporter (payout address) stands behind.
    mapping(bytes32 position => mapping(address reporter => bytes32 reportKey)) private _reportOf;
    mapping(uint256 agentId => TeeAttestation attestation) private _latest;

    event ParamsSet(uint16 nodeSellerBonusBps, uint16 fullStackSellerBonusBps, uint8 validityEpochs, uint8 quorum);
    event TeeAttestationSubmitted(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed auditor,
        address reporter,
        uint256 round,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash,
        uint256 reports
    );
    /// @notice A confirmed attestation that changed the live state.
    event TeeAttestationConfirmed(
        uint256 indexed epoch,
        uint256 indexed agentId,
        address indexed owner,
        TeeLevel level,
        bytes32 imageDigest,
        uint40 validUntilEpoch,
        bytes32 evidenceHash
    );
    event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash);
    event TeeAttestationCleared(uint256 indexed agentId, uint256 revocationRound);

    error AlreadyReported();
    error StaleEpoch();
    error StaleRound();
    error StaleOwner();
    error SelfAudit();

    constructor(address auditorRegistry_, address identityRegistry_, address initialOwner)
        AntseedVerificationModuleBase(auditorRegistry_, identityRegistry_, address(0), address(0), initialOwner)
    { }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice NODE (Partial TEE) bonus may be 0 (badge only) and at most FULL_STACK; FULL_STACK
    ///         (Full TEE) is positive and at most `MAX_BONUS_BPS`. Bonuses apply symmetrically and
    ///         at once to live attestations, `validityEpochs_` to later confirmations, and a new
    ///         `quorum_` starts a new round.
    function setParams(
        uint16 nodeSellerBonusBps_,
        uint16 fullStackSellerBonusBps_,
        uint8 validityEpochs_,
        uint8 quorum_
    ) external onlyOwner {
        if (
            fullStackSellerBonusBps_ == 0 || nodeSellerBonusBps_ > fullStackSellerBonusBps_
                || fullStackSellerBonusBps_ > MAX_BONUS_BPS || validityEpochs_ == 0
                || validityEpochs_ > MAX_VALIDITY_EPOCHS || quorum_ == 0 || quorum_ > MAX_QUORUM
        ) revert InvalidValue();
        if (quorum_ != quorum) quorumRound += 1;
        nodeSellerBonusBps = nodeSellerBonusBps_;
        fullStackSellerBonusBps = fullStackSellerBonusBps_;
        validityEpochs = validityEpochs_;
        quorum = quorum_;
        emit ParamsSet(nodeSellerBonusBps_, fullStackSellerBonusBps_, validityEpochs_, quorum_);
    }

    /// @notice Drops `agentId`'s live attestation and starts a new report round.
    function clearAttestation(uint256 agentId) external onlyOwner {
        delete _latest[agentId];
        uint256 round = ++revocationRound[agentId];
        emit TeeAttestationCleared(agentId, round);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REPORTS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Reports the TEE level `agentId` proves in the current epoch; NONE (with no image)
    ///         reports that it no longer runs in a TEE. Reverts unless `expectedEpoch`,
    ///         `expectedRound` and `expectedOwner` match `currentEpoch()`, `currentRound(agentId)`
    ///         and the target owner (the agent's current owner for attestations, or the unexpired
    ///         stored attestation's owner for revocations when one exists). Another level or image replaces
    ///         the reporter's earlier attestation of this round; the same one again reverts.
    function submitTeeAttestation(
        uint256 expectedEpoch,
        uint256 expectedRound,
        uint256 agentId,
        address expectedOwner,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash
    ) external {
        _submit(msg.sender, expectedEpoch, expectedRound, agentId, expectedOwner, level, imageDigest, evidenceHash);
    }

    /// @notice Takes reports their auditors signed, all or none, each as if its auditor had sent it. The sender
    ///         must be an auditor of this module too.
    function submitSignedTeeAttestations(SignedTeeAudit[] calldata audits) external {
        _checkSignedBatch(audits.length);
        for (uint256 i; i < audits.length; ++i) {
            SignedTeeAudit calldata a = audits[i];
            bytes32 structHash = keccak256(
                abi.encode(
                    TEE_AUDIT_TYPEHASH,
                    a.auditor,
                    a.epoch,
                    a.round,
                    a.agentId,
                    a.owner,
                    a.level,
                    a.imageDigest,
                    a.evidenceHash
                )
            );
            _checkSignature(a.auditor, structHash, a.signature);
            _submit(a.auditor, a.epoch, a.round, a.agentId, a.owner, a.level, a.imageDigest, a.evidenceHash);
        }
    }

    function _submit(
        address auditor,
        uint256 expectedEpoch,
        uint256 expectedRound,
        uint256 agentId,
        address expectedOwner,
        TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash
    ) private {
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        if (evidenceHash == bytes32(0)) revert InvalidValue();
        bool revoke = level == TeeLevel.NONE;
        if (revoke != (imageDigest == bytes32(0))) revert InvalidValue();

        uint256 epoch = currentEpoch();
        if (expectedEpoch != epoch) revert StaleEpoch();
        address reporter = _requireAuditor(auditor, epoch);
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) revert VerificationLib.UnknownAgent();
        address targetOwner = revoke ? _revokeTargetOwner(agentId, epoch, owner) : owner;
        if (targetOwner != expectedOwner) revert StaleOwner();
        if (_isOwnAgent(auditor, owner, epoch, reporter)) revert SelfAudit();
        if (targetOwner != owner && _isOwnAgent(auditor, targetOwner, epoch, reporter)) revert SelfAudit();

        uint256 round = currentRound(agentId);
        if (expectedRound != round) revert StaleRound();
        bytes32 position = _position(epoch, agentId, targetOwner, round, revoke);
        bytes32 key = reportKey(epoch, agentId, targetOwner, level, imageDigest, round);
        bytes32 replaced = _reportOf[position][reporter];
        if (replaced == key) revert AlreadyReported();
        if (replaced != bytes32(0)) reportCount[replaced] -= 1;
        _reportOf[position][reporter] = key;

        uint256 reports = ++reportCount[key];
        emit TeeAttestationSubmitted(
            epoch, agentId, auditor, reporter, round, level, imageDigest, evidenceHash, reports
        );
        if (reports < quorum || confirmed[key]) return;
        confirmed[key] = true;

        if (revoke) {
            delete _latest[agentId];
            revocationRound[agentId] += 1;
            emit TeeAttestationRevoked(epoch, agentId, evidenceHash);
            return;
        }

        TeeAttestation memory latest = _latest[agentId];
        // A confirmation that changes nothing (the same or a lower level of this epoch and owner) is
        // silent. An attestation of a previous owner never blocks the current one.
        if (
            latest.level != TeeLevel.NONE && latest.owner == owner && epoch <= latest.auditedEpoch
                && level <= latest.level
        ) return;
        uint256 validUntil = epoch + validityEpochs;
        if (validUntil > type(uint40).max) revert InvalidValue();
        _latest[agentId] = TeeAttestation(owner, level, uint40(epoch), uint40(validUntil));
        emit TeeAttestationConfirmed(epoch, agentId, owner, level, imageDigest, uint40(validUntil), evidenceHash);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IVerificationModule
    function liveEffect(uint256 agentId) external view override returns (Effect memory) {
        TeeAttestation memory latest = _latest[agentId];
        if (latest.level == TeeLevel.NONE) return VerificationEffects.neutral();
        uint16 bonusBps = latest.level == TeeLevel.FULL_STACK ? fullStackSellerBonusBps : nodeSellerBonusBps;
        // A zero bonus is neutral live or not, so it skips `_isLive`'s external calls at each settlement.
        if (bonusBps == 0 || !_isLive(agentId, latest)) return VerificationEffects.neutral();
        return VerificationEffects.symmetricBonus(bonusBps);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function reportKey(
        uint256 epoch,
        uint256 agentId,
        address owner,
        TeeLevel level,
        bytes32 imageDigest,
        uint256 round
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(epoch, agentId, owner, level, imageDigest, round));
    }

    /// @notice The report round of `agentId` now: its revocations and clears, the quorum changes, the
    ///         auditor registry's revocation nonce and every auditor registry swap. It only ever grows.
    function currentRound(uint256 agentId) public view returns (uint256) {
        return revocationRound[agentId] + quorumRound + _auditorRoundNonce();
    }

    /// @notice Whether `reporter` (a payout address) already reported on `agentId` in the current
    ///         epoch, under its target owner and round; false for an unknown agent.
    function hasReported(uint256 agentId, bool revoke, address reporter) external view returns (bool) {
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) return false;
        uint256 epoch = currentEpoch();
        address targetOwner = revoke ? _revokeTargetOwner(agentId, epoch, owner) : owner;
        return _reportOf[_position(epoch, agentId, targetOwner, currentRound(agentId), revoke)][reporter] != bytes32(0);
    }

    /// @notice The stored attestation, live or not; see `isTeeVerified`.
    function latestAttestation(uint256 agentId) external view returns (TeeAttestation memory) {
        return _latest[agentId];
    }

    /// @notice Whether `agentId` has an unexpired attestation confirmed under its current owner.
    function isTeeVerified(uint256 agentId) external view returns (bool) {
        return _isLive(agentId, _latest[agentId]);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _requiredRole(IAntseedAuditorRegistry registry) internal view override returns (uint32) {
        return registry.ROLE_TEE_ATTESTATION();
    }

    function _revokeTargetOwner(uint256 agentId, uint256 epoch, address currentOwner) private view returns (address) {
        TeeAttestation memory latest = _latest[agentId];
        if (latest.level != TeeLevel.NONE && epoch < latest.validUntilEpoch) {
            return latest.owner;
        }
        return currentOwner;
    }

    function _isLive(uint256 agentId, TeeAttestation memory latest) private view returns (bool) {
        if (latest.level == TeeLevel.NONE || currentEpoch() >= latest.validUntilEpoch) return false;
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        return known && owner == latest.owner;
    }

    function _position(uint256 epoch, uint256 agentId, address owner, uint256 round, bool revoke)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, owner, round, revoke));
    }
}
