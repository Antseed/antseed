// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Credits and payouts for every verification method. It holds no verdicts.
///
///         Approved audit contracts credit auditors for the epoch they audited. Credits are kept per
///         payout recipient of the audited epoch (`AntseedAuditorRegistry.payoutOfAt`), so a rotated enclave key keeps its
///         operator's credits and several keys paying one wallet share one per-auditor cap. An
///         epoch's rewards become claimable `claimDelayEpochs` after the grace epoch in which late
///         credits for it may still arrive; until then the owner may forfeit a recipient's credits.
interface IAntseedVerificationRewards {
    event AuditSet(address indexed audit, bool allowed);
    event AuditShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch);
    event RewardsStartEpochSet(address indexed audit, uint64 epoch);
    event MaxAuditorShareBpsSet(address indexed audit, uint16 shareBps);
    event MaxCreditsPerAuditorPerEpochSet(address indexed audit, uint32 maxCredits);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event CreditsRecorded(
        address indexed audit,
        uint256 indexed auditedEpoch,
        address indexed auditor,
        address recipient,
        uint256 requested,
        uint256 credited
    );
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

    /// @notice Credits `auditor`'s payout recipient for `auditedEpoch` (the current or the previous
    ///         epoch). Approved audits only. Returns what was granted after the caps; 0, without
    ///         reverting, before the audit's rewards start or while it has no share of the epoch.
    function credit(uint256 auditedEpoch, address auditor, uint256 credits) external returns (uint256 credited);

    function isAudit(address audit) external view returns (bool);
    function claimDelayEpochs() external view returns (uint8);
    function auditShareBpsAt(address audit, uint256 epoch) external view returns (uint16);
    function auditBudget(address audit, uint256 epoch) external view returns (uint256);
    function recipientCredits(address audit, uint256 epoch, address recipient) external view returns (uint256);
    function epochTotalCredits(address audit, uint256 epoch) external view returns (uint256);
    function claimed(address audit, uint256 epoch, address recipient) external view returns (bool);
    /// @notice Whether `epoch`'s rewards can be claimed now.
    function isClaimable(uint256 epoch) external view returns (bool);

    /// @notice What a claim would pay `recipient` now, and the part above the cap that would go to
    ///         the reserve; both 0 before the epoch is claimable or once claimed.
    function pendingAuditorReward(address audit, address recipient, uint256 epoch)
        external
        view
        returns (uint256 reward, uint256 overflowToReserve);

    /// @notice Claims the reward of `payoutOfAt(msg.sender, epoch)`, the caller's recipient in the
    ///         claimed epoch, and sends it to that recipient: either the operator wallet or its enclave
    ///         key can claim, funds always land with the epoch's operator, and a later payout change
    ///         never strands earlier credits.
    function claimAuditorReward(address audit, uint256 epoch) external returns (uint256 claimedAmount);

    /// @notice `claimAuditorReward` for each (audits[i], epochs[i]); entries with nothing to claim are skipped.
    function claimAuditorRewardsBatch(address[] calldata audits, uint256[] calldata epochs)
        external
        returns (uint256 totalClaimed);
}
