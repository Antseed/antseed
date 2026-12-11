// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { AntseedVerificationModuleBase } from "./AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Shared machinery of per-service audits that submit one model's results in a batch (KBF
///         model audits, billing audits): admission, reporters, self-audit and pool checks, and
///         auditor credits.
///
///         Admission: any auditor that `auditorRegistry.canActAt(epoch, requiredRole)` may submit for
///         an epoch while the verification registry's audit window for it is open
///         (`isAuditWindowOpen`: the epoch itself, then `graceSeconds` of the next, the grace epoch).
///         Reports are counted per auditor (`msg.sender`), while credits go to the auditor's payout
///         recipient of the audited epoch (`payoutOfAt`, which never moves once that epoch has begun).
///         An auditor never audits an agent owned by itself or by its payout recipient; agents the
///         identity registry cannot resolve are skipped.
///
///         Credits go to `rewards.credit` for the auditor's payout recipient (which never blocks a
///         verdict), only for creditable models (with a credit rate in `modelCredits`, unless the
///         allowlist is off), and only for agents whose pool weight in the audited epoch is at least
///         `minPoolPowerForCredits`, so dust-staked agents earn auditors nothing (see `CreditParams`):
///         - Routine: a submission covering at least `minStakedAgentsForCredits` distinct such agents
///           earns `creditsFor(modelHash)` when at least `minRealResultsBps` of their results are
///           conclusive, for the first `maxCreditedAuditsPerModelPerEpoch` such submissions per
///           (epoch, model), each from another auditor.
///         - Confirmation: the auditors that first confirm a finding each earn `confirmedBonusCredits`
///           (sent to their `payoutOfAt` recipient).
abstract contract AntseedModelAuditBase is AntseedVerificationModuleBase {
    uint256 internal constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 internal constant MAX_EVIDENCE_URI_BYTES = 256;
    uint256 internal constant MAX_CLEARS_PER_CALL = 64;

    /// @param creditsPerAudit Routine credits of a model without its own rate.
    /// @param confirmedBonusCredits Credits for each reporter behind a first confirmation.
    /// @param minRealResultsBps Conclusive share of a submission's credit-worthy results.
    /// @param minStakedAgentsForCredits Distinct credit-worthy agents a submission needs.
    /// @param maxCreditedAuditsPerModelPerEpoch Routine credits per (epoch, model), across auditors.
    /// @param requireAllowlistedModelForCredits Whether only models in `modelCredits` earn credits.
    /// @param minPoolPowerForCredits Pool weight an agent needs in the audited epoch to be credit-worthy.
    struct CreditParams {
        uint32 creditsPerAudit;
        uint32 confirmedBonusCredits;
        uint16 minRealResultsBps;
        uint16 minStakedAgentsForCredits;
        uint8 maxCreditedAuditsPerModelPerEpoch;
        bool requireAllowlistedModelForCredits;
        uint128 minPoolPowerForCredits;
    }

    /// @dev One submission: the audited epoch, the current one, the registry's revocation nonce and
    ///      the auditor's payout recipient, each read once per batch.
    struct Batch {
        uint256 epoch;
        uint256 nowEpoch;
        uint256 nonce;
        bytes32 modelHash;
        address payout;
    }

    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 public immutable requiredRole;

    CreditParams public creditParams = CreditParams({
        creditsPerAudit: 1,
        confirmedBonusCredits: 2,
        minRealResultsBps: 2_000,
        minStakedAgentsForCredits: 1,
        maxCreditedAuditsPerModelPerEpoch: 1,
        requireAllowlistedModelForCredits: true,
        minPoolPowerForCredits: 1
    });

    /// @notice A model's routine credits per audit; non-zero also allowlists it.
    mapping(bytes32 modelHash => uint32 credits) public modelCredits;
    /// @notice Submissions of `modelHash` that earned routine credits in `epoch`, across all auditors.
    mapping(uint256 epoch => mapping(bytes32 modelHash => uint256 audits)) public creditedAudits;
    /// @notice Whether `auditor` already earned routine credits for `modelHash` in `epoch`.
    mapping(uint256 epoch => mapping(bytes32 modelHash => mapping(address auditor => bool credited))) public
        routineCredited;

    event CreditParamsSet(CreditParams params);
    event ModelCreditsSet(bytes32 indexed modelHash, uint32 credits);
    /// @param bonus True for a confirmation bonus, false for a routine audit credit.
    event AuditCredited(
        uint256 indexed epoch,
        address indexed recipient,
        bytes32 indexed modelHash,
        bool bonus,
        uint256 requested,
        uint256 credited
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
        uint32 requiredRole_,
        address initialOwner
    ) AntseedVerificationModuleBase(auditorRegistry_, verificationRegistry_, initialOwner) {
        if (rewards_.code.length == 0 || sellerPools_.code.length == 0 || identityRegistry_.code.length == 0) {
            revert InvalidAddress();
        }
        if (requiredRole_ == 0) revert InvalidValue();
        _checkGate(rewards_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        requiredRole = requiredRole_;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setCreditParams(CreditParams calldata params) external onlyOwner {
        if (
            params.creditsPerAudit == 0 || params.maxCreditedAuditsPerModelPerEpoch == 0
                || params.minRealResultsBps > BPS || params.minStakedAgentsForCredits == 0
                || params.minPoolPowerForCredits == 0
        ) revert InvalidValue();
        creditParams = params;
        emit CreditParamsSet(params);
    }

    /// @notice Sets the routine credits per audit of each model; non-zero allowlists it, 0 removes it.
    function setModelCredits(bytes32[] calldata modelHashes, uint32 credits) external onlyOwner {
        uint256 count = modelHashes.length;
        for (uint256 i; i < count; ++i) {
            bytes32 modelHash = modelHashes[i];
            if (modelHash == bytes32(0)) revert InvalidValue();
            modelCredits[modelHash] = credits;
            emit ModelCreditsSet(modelHash, credits);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function creditsFor(bytes32 modelHash) public view returns (uint256) {
        uint32 credits = modelCredits[modelHash];
        return credits == 0 ? creditParams.creditsPerAudit : credits;
    }

    /// @notice Whether audits of `modelHash` earn credits: always when the allowlist is off,
    ///         otherwise when the model has a credit rate.
    function isCreditableModel(bytes32 modelHash) public view returns (bool) {
        return !creditParams.requireAllowlistedModelForCredits || modelCredits[modelHash] != 0;
    }

    function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash, round));
    }

    function confirmationKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash));
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Checks a submission's header and returns its batch, with the payout recipient of
    ///      `msg.sender` for `auditedEpoch`.
    function _admit(
        uint256 auditedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        uint256 count
    ) internal view returns (Batch memory b) {
        uint256 nowEpoch = currentEpoch();
        if (!verificationRegistry.isAuditWindowOpen(auditedEpoch)) revert EpochClosed();
        if (!_canAct(msg.sender, auditedEpoch)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        VerificationLib.validateUri(evidenceUri, MAX_EVIDENCE_URI_BYTES);
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();
        b = Batch({
            epoch: auditedEpoch,
            nowEpoch: nowEpoch,
            nonce: auditorRegistry.revocationNonceAt(auditedEpoch),
            modelHash: modelHash,
            payout: auditorRegistry.payoutOfAt(msg.sender, auditedEpoch)
        });
    }

    /// @dev Per agent: reverts on agent 0 and self-audits; `skip` for agents the identity registry
    ///      cannot resolve; `staked` with any pool weight in `epoch` (claim cuts); `creditWorthy` with
    ///      at least `minPoolPowerForCredits`.
    function _checkAgent(uint256 agentId, uint256 epoch, bytes32 modelHash, address payout)
        internal
        returns (bool skip, bool staked, bool creditWorthy)
    {
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) {
            emit UnknownAgentSkipped(agentId, modelHash);
            return (true, false, false);
        }
        if (owner == msg.sender || owner == payout) revert VerificationLib.SelfAudit();
        uint256 weight = VerificationLib.poolWeight(sellerPools, agentId, epoch);
        staked = weight != 0;
        creditWorthy = staked && weight >= creditParams.minPoolPowerForCredits;
    }

    function _canAct(address auditor, uint256 epoch) internal view returns (bool) {
        return auditorRegistry.canActAt(auditor, epoch, requiredRole);
    }

    /// @dev `tally` packs the submission's distinct credit-worthy agents (bits 128+), their results
    ///      (bits 64..127) and the conclusive ones of those (bits 0..63); see `_tally`.
    function _creditRoutine(uint256 epoch, bytes32 modelHash, address payout, uint256 tally) internal {
        if (!_routineEligible(epoch, modelHash, msg.sender, tally)) return;
        if (_credit(epoch, payout, modelHash, false, creditsFor(modelHash)) != 0) {
            creditedAudits[epoch][modelHash] += 1;
            routineCredited[epoch][modelHash][msg.sender] = true;
        }
    }

    /// @dev Adds a result to `tally`: a new credit-worthy agent with `newAgent`, and with `real` a
    ///      conclusive result.
    function _tally(uint256 tally, bool newAgent, bool real) internal pure returns (uint256) {
        return tally + (newAgent ? 1 << 128 : 0) + (1 << 64) + (real ? 1 : 0);
    }

    function _routineEligible(uint256 epoch, bytes32 modelHash, address auditor, uint256 tally)
        private
        view
        returns (bool)
    {
        CreditParams storage p = creditParams;
        uint256 agents = tally >> 128;
        uint256 results = uint64(tally >> 64);
        uint256 real = uint64(tally);
        return agents != 0 && agents >= p.minStakedAgentsForCredits
            && real * BPS >= uint256(p.minRealResultsBps) * results && isCreditableModel(modelHash)
            && creditedAudits[epoch][modelHash] < p.maxCreditedAuditsPerModelPerEpoch
            && !routineCredited[epoch][modelHash][auditor];
    }

    /// @dev The confirmation bonus for an agent that is credit-worthy, of a creditable model.
    function _confirmationBonus(bool creditWorthy, bytes32 modelHash) internal view returns (uint256) {
        return creditWorthy && isCreditableModel(modelHash) ? creditParams.confirmedBonusCredits : 0;
    }

    /// @dev A rewards contract that refuses (paused, not approved, unfunded) never blocks a verdict.
    function _credit(uint256 epoch, address recipient, bytes32 modelHash, bool bonus, uint256 credits)
        internal
        returns (uint256 credited)
    {
        try rewards.credit(epoch, recipient, credits) returns (uint256 granted) {
            credited = granted;
        } catch { }
        emit AuditCredited(epoch, recipient, modelHash, bonus, credits, credited);
    }
}
