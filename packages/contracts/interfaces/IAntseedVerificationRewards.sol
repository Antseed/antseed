// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Credits, bounties and payouts for every verification method. It holds no verdicts and
///         reads no auditor roster: an approved audit names the recipient it pays.
///
///         A `PRO_RATA` audit credits recipients for the epoch they audited, and each recipient's
///         share of the audit's epoch budget follows its credits. A `BOUNTY` audit awards fixed
///         amounts out of its epoch budget. Credits for epoch `e` arrive during `e` and, with a grace
///         window, `graceSeconds` into `e + 1`; `e` becomes claimable once that window closes and
///         `claimDelayEpochs` more epochs pass, and until then bounties may arrive and the owner may
///         forfeit a recipient's credits or bounties. Anyone may claim for a recipient: the reward
///         always goes to the recipient. Budget no audit could pay is settled to the emissions gate.
interface IAntseedVerificationRewards {
    enum AuditMode {
        PRO_RATA,
        BOUNTY
    }

    event AuditSet(address indexed audit, bool allowed, AuditMode mode);
    event AuditShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch);
    event RewardsStartEpochSet(address indexed audit, uint64 epoch);
    event MaxAuditorShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch);
    event MaxCreditsPerAuditorPerEpochSet(address indexed audit, uint32 maxCredits);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event GraceSecondsSet(uint32 graceSeconds);
    event ClaimableEpochFloorSet(uint256 highestClaimableEpochPlusOne);
    event CreditsRecorded(
        address indexed audit,
        uint256 indexed auditedEpoch,
        address indexed recipient,
        uint256 requested,
        uint256 credited
    );
    event BountyAwarded(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 amount);
    /// @param forfeited Credits (`PRO_RATA`) or bounty amount (`BOUNTY`) dropped.
    event CreditsForfeited(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 forfeited);
    /// @param claimableAmount What the recipient received. @param reserveAmount The gross reward above
    ///        the per-auditor cap, minted to the emissions reserve.
    event AuditorRewardClaimed(
        address indexed audit,
        uint256 indexed epoch,
        address indexed recipient,
        uint256 credits,
        uint256 totalCredits,
        uint256 grossAmount,
        uint256 claimableAmount,
        uint256 reserveAmount
    );
    event VerificationRemainderSettled(
        uint256 indexed epoch, uint256 unallocatedAmount, uint256 burnedAmount, uint256 reserveAmount
    );

    /// @notice Credits `recipient` for `auditedEpoch` (the current epoch, or the previous one within
    ///         `graceSeconds`). Approved
    ///         `PRO_RATA` audits only. Returns what was granted after the caps; 0, without reverting,
    ///         before the audit's rewards start or while it has no share of the epoch.
    function credit(uint256 auditedEpoch, address recipient, uint256 credits) external returns (uint256 credited);

    /// @notice Awards `recipient` a fixed `amount` of `epoch`'s budget of the calling `BOUNTY` audit.
    ///         Reverts when the audit's bounties for the epoch would exceed its budget.
    function awardBounty(uint256 epoch, address recipient, uint256 amount) external;

    function isAudit(address audit) external view returns (bool);
    function claimDelayEpochs() external view returns (uint8);
    function graceSeconds() external view returns (uint32);
    function auditShareBpsAt(address audit, uint256 epoch) external view returns (uint16);
    function maxAuditorShareBpsAt(address audit, uint256 epoch) external view returns (uint16);
    function auditBudget(address audit, uint256 epoch) external view returns (uint256);
    function recipientCredits(address audit, uint256 epoch, address recipient) external view returns (uint256);
    function epochTotalCredits(address audit, uint256 epoch) external view returns (uint256);
    function recipientBounties(address audit, uint256 epoch, address recipient) external view returns (uint256);
    function epochBountiesTotal(address audit, uint256 epoch) external view returns (uint256);
    function claimed(address audit, uint256 epoch, address recipient) external view returns (bool);
    /// @notice Whether `epoch`'s rewards can be claimed now.
    function isClaimable(uint256 epoch) external view returns (bool);

    /// @notice What a claim would pay `recipient` now, and the part above the cap that would go to
    ///         the reserve; both 0 before the epoch is claimable or once claimed.
    function pendingAuditorReward(address audit, address recipient, uint256 epoch)
        external
        view
        returns (uint256 reward, uint256 overflowToReserve);

    /// @notice Pays `recipient`'s reward of `audit` for `epoch` to `recipient`. Anyone may call it.
    function claimAuditorReward(address audit, uint256 epoch, address recipient)
        external
        returns (uint256 claimedAmount);

    /// @notice `claimAuditorReward` for each (audits[i], epochs[i]); entries with nothing to claim are skipped.
    function claimAuditorRewardsBatch(address[] calldata audits, uint256[] calldata epochs, address recipient)
        external
        returns (uint256 totalClaimed);

    /// @notice Settles the part of `epoch`'s budget that no audit can pay to the emissions gate.
    function settleEpochRemainder(uint256 epoch) external returns (uint256 burnedAmount, uint256 reserveAmount);
}
