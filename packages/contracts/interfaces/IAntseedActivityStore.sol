// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEpochClaimGate } from "./IAntseedEpochClaimGate.sol";

/// @notice Seller activity verdicts, kept apart from model verification (`AntseedVerificationResults`).
///
///         Audit modules (at most `MAX_MODULES`) are owner-configured slots. Each names the one
///         contract allowed to write its verdicts (`submitter`) and how its verdicts move points.
///         Every change to a module bumps its `configVersion`; a verdict counts only while its
///         version matches, so a rule change drops every older verdict at once without any cleanup.
///
///         A verdict is stored per (epoch audited, agent, module) for history, and the newest
///         GOOD or BAD per (agent, module) drives the settlement multiplier while
///         `currentEpoch < validUntilEpoch`.
interface IAntseedActivityStore is IAntseedEpochClaimGate {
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
    /// @param validityEpochs Epochs a verdict counts for, starting at the epoch it audits (1..52).
    /// @param maxTier Highest tier a verdict may carry (1..7).
    /// @param configVersion Set by the store; bumped on every change.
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

    event ModuleConfigured(uint8 indexed moduleIdx, uint32 configVersion, ModuleConfig config);
    event VerdictRecorded(
        uint256 indexed epoch,
        uint256 indexed agentId,
        uint8 indexed moduleIdx,
        VerdictKind verdict,
        uint8 tier,
        uint32 configVersion,
        uint64 validUntilEpoch,
        bytes32 evidenceHash
    );
    event VerdictCleared(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx);
    event ProbationSet(uint256 indexed agentId, uint64 fromEpoch, uint64 untilEpoch);
    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder);
    event PenalizedListFull(uint256 indexed epoch, uint256 indexed agentId);

    // ───────────────────────────── epochs ─────────────────────────────

    function currentEpoch() external view returns (uint256);
    function genesis() external view returns (uint256);
    function epochDuration() external view returns (uint256);
    function epochStartTime(uint256 epoch) external view returns (uint256);

    /// @notice Records the first block of `epoch` from its header and its parent's header. Anyone
    ///         may call it; once recorded, the same block is a no-op and any other block reverts.
    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external;
    function epochStartBlock(uint256 epoch) external view returns (uint64);
    function epochStartBlockHash(uint256 epoch) external view returns (bytes32);
    /// @notice First and last block of `epoch`; `endBlock` is 0 until the next epoch's start is recorded.
    function epochPeriod(uint256 epoch) external view returns (uint64 startBlock, uint64 endBlock);

    // ───────────────────────────── modules ────────────────────────────

    function moduleConfig(uint8 moduleIdx) external view returns (ModuleConfig memory);

    // ───────────────────────────── verdicts ───────────────────────────

    /// @notice Records a verdict of `moduleIdx` for `agentId` about `epoch`. Module submitter only.
    ///         Within one epoch a verdict is replaced only by a stronger one: a BAD over a GOOD or
    ///         EVIDENCE, the same kind at a higher tier, anything over EVIDENCE or a verdict of an
    ///         older config. Returns false, without reverting, when nothing changed.
    function recordVerdict(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        VerdictKind verdict,
        uint8 tier,
        bytes32 evidenceHash
    ) external returns (bool written);

    function verdictAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (StoredVerdict memory);
    function evidenceHashAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view returns (bytes32);
    function latestVerdict(uint256 agentId, uint8 moduleIdx) external view returns (StoredVerdict memory);
    function agentModuleMask(uint256 agentId) external view returns (uint16);

    /// @notice Settlement multipliers, in bps of 10,000, for points earned with `agentId`'s seller.
    ///         A buyer that also spends at other sellers is never penalized for the seller's BAD
    ///         verdicts and is the only kind of buyer that gets the GOOD bonus.
    function activityMultiplierBps(uint256 agentId, bool buyerHasExternalSpend)
        external
        view
        returns (uint16 sellerBps, uint16 buyerBps);

    /// @notice Staked enough at `epoch`, active in enough recent epochs, and no live BAD of a
    ///         standing-disqualifying module for `epoch - 1`.
    function isInGoodStanding(uint256 epoch, uint256 agentId) external view returns (bool);
    /// @notice Epochs in `[endEpoch - window + 1, endEpoch]` with a current-config BAD of the module.
    function badEpochCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window)
        external
        view
        returns (uint8);
    /// @notice Like `badEpochCountInWindow`, counting EVIDENCE markers too.
    function badOrEvidenceCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window)
        external
        view
        returns (uint8);
    function isOnProbation(uint256 epoch, uint256 agentId) external view returns (bool);
}
