// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Credits and payouts for every verification method. It holds no verdicts and reads no
///         auditor registry: an approved audit names the recipient it pays.
///
///         Every approved audit credits recipients into one shared pool per epoch, and each
///         recipient's share of the epoch budget follows its credits across all audits. Credits for
///         epoch `e` arrive only while `e` is the current epoch; `e` closes the second `e + 1` starts
///         and becomes claimable `claimDelayEpochs` whole epochs later (by default at `e + 1`), and
///         until then the owner may forfeit a recipient's credits. Anyone may claim for a recipient:
///         the reward always goes to the recipient. The budget of an epoch nobody earned credits in is
///         settled to the emissions gate, but only for epochs from the rewards start on.
interface IAntseedVerificationRewards {
    event AuditSet(address indexed audit, bool allowed);
    event RewardsStartEpochSet(uint64 epoch);
    event MaxAuditorShareBpsSet(uint16 shareBps, uint256 fromEpoch);
    event MaxCreditsPerAuditorPerEpochSet(uint32 maxCredits);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event ClaimableEpochFloorSet(uint256 highestClaimableEpochPlusOne);
    /// @param audit The audit module that granted the credits.
    event CreditsRecorded(
        address indexed audit,
        uint256 indexed auditedEpoch,
        address indexed recipient,
        uint256 requested,
        uint256 credited
    );
    event CreditsForfeited(uint256 indexed epoch, address indexed recipient, uint256 credits);
    /// @param claimableAmount What the recipient received. @param reserveAmount The gross reward above
    ///        the per-auditor cap, minted to the emissions reserve.
    event AuditorRewardClaimed(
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

    /// @notice Credits `recipient` for `auditedEpoch` while it is the current epoch. Approved audits
    ///         only. Returns what was granted after the per-recipient cap; 0, without reverting, before
    ///         the rewards start.
    function credit(uint256 auditedEpoch, address recipient, uint256 credits) external returns (uint256 credited);

    function isAudit(address audit) external view returns (bool);
    function claimDelayEpochs() external view returns (uint8);
    function rewardsStartEpoch() external view returns (uint64);
    function maxCreditsPerAuditorPerEpoch() external view returns (uint32);
    function epochBudget(uint256 epoch) external view returns (uint256);
    function maxAuditorShareBpsAt(uint256 epoch) external view returns (uint16);
    function recipientCredits(uint256 epoch, address recipient) external view returns (uint256);
    function epochTotalCredits(uint256 epoch) external view returns (uint256);
    function claimed(uint256 epoch, address recipient) external view returns (bool);
    /// @notice Whether `epoch`'s rewards can be claimed now.
    function isClaimable(uint256 epoch) external view returns (bool);

    /// @notice What a claim would pay `recipient` now, and the part above the cap that would go to
    ///         the reserve; both 0 before the epoch is claimable or once claimed.
    function pendingAuditorReward(address recipient, uint256 epoch)
        external
        view
        returns (uint256 reward, uint256 overflowToReserve);

    /// @notice Pays the caller's reward for `epoch` to the caller.
    function claimAuditorReward(uint256 epoch) external returns (uint256 claimedAmount);

    /// @notice Pays `recipient`'s reward for `epoch` to `recipient`. Anyone may call it.
    function claimAuditorRewardFor(uint256 epoch, address recipient) external returns (uint256 claimedAmount);

    /// @notice Settles the budget of `epoch` to the emissions gate when nobody earned credits in it;
    ///         never for an epoch before the rewards start.
    function settleEpochRemainder(uint256 epoch) external returns (uint256 burnedAmount, uint256 reserveAmount);
}
