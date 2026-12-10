// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEpochClaimGate } from "./IAntseedEpochClaimGate.sol";

/// @notice The verdict ledger of every verification method. It holds no rewards.
///
///         Model scope: per (agent, service) the latest model verdict, written only by
///         `modelAuditContract` (KBF). An agent's status counts its live SAME and DIFF services.
///
///         Activity scope: 16 module slots, each naming the one contract that may write its verdicts
///         (`submitter`). Every change to a module bumps its `configVersion`, and a verdict counts only
///         while its version matches, so a rule change drops every older verdict at once. A verdict is
///         stored per (epoch audited, agent, module) for history, and the newest GOOD or BAD per
///         (agent, module) is what settlements see while `currentEpoch < validUntilEpoch`.
///
///         The two scopes never write each other: a model verdict never moves activity state and an
///         activity verdict never changes `isModelVerified`. Policies read both with one call,
///         `verificationAssessment`.
interface IAntseedVerificationResultsV2 is IAntseedEpochClaimGate {
    // ───────────────────────────── model scope ─────────────────────────────

    enum ModelVerdict {
        NONE,
        SAME,
        DIFF,
        UNDETERMINED
    }

    /// @dev One slot plus the audit address: the latest verdict, the epoch it was given in, the epoch
    ///      it stops counting in, and when the live verdict last changed.
    struct ModelServiceStatus {
        bytes32 modelHash;
        ModelVerdict verdict;
        uint64 epoch;
        uint64 validUntilEpoch;
        uint64 updatedAt;
    }

    // ───────────────────────────── activity scope ─────────────────────────────

    enum AuditKind {
        STATE,
        QUORUM,
        PROOF
    }

    enum VerdictKind {
        NONE,
        GOOD,
        BAD,
        EVIDENCE
    }

    /// @param kind How the module's verdicts are reached; submitters check it.
    /// @param enabled Disabled modules accept no verdicts and their verdicts stop counting.
    /// @param validityEpochs Epochs a verdict counts for, starting at the epoch it audits (1..52; STATE 2..52).
    /// @param maxTier Highest tier a verdict may carry (1..7).
    /// @param configVersion Set by the ledger; bumped on every change.
    /// @param goodBpsPerTier Bonus per GOOD tier, for buyers that also spend elsewhere.
    /// @param badPenaltyBps Points removed by a moderate BAD.
    /// @param zeroesSellerOnBad Every BAD of this module is severe: seller points go to zero.
    /// @param zeroesCaptiveBuyerOnBad A severe BAD also zeroes buyers without spend at other sellers.
    /// @param escalateTier A BAD at or above this tier is severe and zeroes both; 0 never escalates.
    /// @param disqualifiesStanding A BAD of this module for the previous epoch costs good standing.
    /// @param minEpochPoints Seller points an agent needs in an epoch before a state audit may judge it.
    /// @param ruleHash Hash of the off-chain rule text the module implements.
    /// @param submitter The only address that may record this module's verdicts.
    struct ModuleConfig {
        AuditKind kind;
        bool enabled;
        uint8 validityEpochs;
        uint8 maxTier;
        uint32 configVersion;
        uint16 goodBpsPerTier;
        uint16 badPenaltyBps;
        bool zeroesSellerOnBad;
        bool zeroesCaptiveBuyerOnBad;
        uint8 escalateTier;
        bool disqualifiesStanding;
        uint128 minEpochPoints;
        bytes32 ruleHash;
        address submitter;
    }

    /// @dev One storage slot.
    struct StoredVerdict {
        VerdictKind verdict;
        uint8 tier;
        uint32 configVersion;
        uint64 auditedEpoch;
        uint64 validUntilEpoch;
    }

    /// @notice Everything a points policy needs about an agent, from one call.
    /// @param modelSame Live SAME services. @param modelDiff Live DIFF services.
    /// @param hasActivityBad A live BAD in an enabled, current-config activity module.
    /// @param zeroesSeller A live severe BAD: seller points go to zero.
    /// @param zeroesCaptiveBuyer A live severe BAD that also zeroes buyers without spend elsewhere.
    /// @param sellerPenaltyBps Sum of moderate BAD penalties, capped at 10,000.
    /// @param captivePenaltyBps Penalties for captive buyers (moderate, and severe without zeroing), capped.
    /// @param activityGoodBonusBps Live GOOD tiers times their bonus, capped at `maxGoodBonusBps`.
    struct VerificationAssessment {
        uint32 modelSame;
        uint32 modelDiff;
        bool hasActivityBad;
        bool zeroesSeller;
        bool zeroesCaptiveBuyer;
        uint16 sellerPenaltyBps;
        uint16 captivePenaltyBps;
        uint16 activityGoodBonusBps;
    }

    event ModelAuditContractSet(address indexed modelAuditContract);
    /// @param epoch The epoch the change happened in. @param validUntilEpoch 0 when `current` is NONE.
    event ModelServiceStatusChanged(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        bytes32 modelHash,
        ModelVerdict previous,
        ModelVerdict current,
        uint256 epoch,
        uint256 validUntilEpoch
    );
    event ModelServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears);
    event ModelStatusChanged(uint256 indexed agentId, uint32 sameCount, uint32 diffCount);

    event ModuleConfigured(uint8 indexed moduleIdx, uint32 configVersion, ModuleConfig config);
    event ActivityVerdictRecorded(
        uint256 indexed epoch,
        uint256 indexed agentId,
        uint8 indexed moduleIdx,
        VerdictKind verdict,
        uint8 tier,
        uint32 configVersion,
        uint64 validUntilEpoch,
        bytes32 evidenceHash
    );
    event ActivityVerdictCleared(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx);
    event ProbationSet(uint256 indexed agentId, uint64 fromEpoch, uint64 untilEpoch);
    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder);
    event PenalizedListFull(uint256 indexed epoch, uint256 indexed agentId);

    // ───────────────────────────── epochs ─────────────────────────────

    function currentEpoch() external view returns (uint256);
    function genesis() external view returns (uint256);
    function epochDuration() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);
    /// @notice Records the first block of `epoch` from its header and its parent's. Anyone may call
    ///         it; once recorded, the same block is a no-op and any other block reverts.
    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external;
    function epochStartBlock(uint256 epoch) external view returns (uint64);
    function epochStartBlockHash(uint256 epoch) external view returns (bytes32);
    /// @notice First and last block of `epoch`; `endBlock` is 0 until the next epoch's start is recorded.
    function epochPeriod(uint256 epoch) external view returns (uint64 startBlock, uint64 endBlock);

    // ───────────────────────────── model scope ─────────────────────────────

    function modelAuditContract() external view returns (address);
    /// @notice Records the latest model verdict of (agent, service). `modelAuditContract` only.
    function recordModelVerdict(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        ModelVerdict verdict,
        uint64 validUntilEpoch
    ) external;
    function serviceStatus(uint256 agentId, bytes32 serviceHash) external view returns (ModelServiceStatus memory);
    function liveModelVerdict(uint256 agentId, bytes32 serviceHash) external view returns (ModelVerdict);
    function modelStatus(uint256 agentId) external view returns (uint32 sameCount, uint32 diffCount);
    /// @notice A live SAME and no live DIFF; activity verdicts never change it.
    function isModelVerified(uint256 agentId) external view returns (bool);
    /// @notice Bumped whenever a service's live verdict moves into or out of DIFF.
    function diffChanges(uint256 agentId, bytes32 serviceHash) external view returns (uint256);
    /// @notice Bumped whenever the owner clears the service.
    function serviceClears(uint256 agentId, bytes32 serviceHash) external view returns (uint256);

    // ───────────────────────────── activity scope ─────────────────────────────

    function moduleConfig(uint8 moduleIdx) external view returns (ModuleConfig memory);
    /// @notice Records a verdict of `moduleIdx` for `agentId` about `epoch`; module submitter only.
    ///         Within one epoch a verdict is replaced only by a stronger one: a BAD over a GOOD or
    ///         EVIDENCE, the same kind at a higher tier, anything over EVIDENCE or over a verdict of an
    ///         older config. Returns false, without reverting, when nothing changed.
    function recordActivityVerdict(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        VerdictKind verdict,
        uint8 tier,
        bytes32 evidenceHash
    ) external returns (bool recorded);
    function verdictAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (StoredVerdict memory);
    function evidenceHashAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (bytes32);
    function latestVerdict(uint256 agentId, uint8 moduleIdx) external view returns (StoredVerdict memory);
    function agentModuleMask(uint256 agentId) external view returns (uint16);
    /// @notice Staked enough at `epoch`, active in enough recent epochs, and no live BAD of a
    ///         standing-disqualifying module for `epoch - 1`.
    function isInGoodStanding(uint256 epoch, uint256 agentId) external view returns (bool);
    /// @notice Epochs in `[endEpoch - window + 1, endEpoch]` with a current-config BAD or EVIDENCE of the module.
    function badOrEvidenceCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window)
        external
        view
        returns (uint8);
    function isOnProbation(uint256 epoch, uint256 agentId) external view returns (bool);

    // ───────────────────────────── policies ─────────────────────────────

    function verificationAssessment(uint256 agentId) external view returns (VerificationAssessment memory);
}
