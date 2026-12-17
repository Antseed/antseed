// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRegistry } from "./IAntseedVerificationRegistry.sol";

/// @notice Credits and payouts for every verification method. It holds no verdicts and reads no
///         auditor roster: an approved audit names the recipient it pays.
///
///         An audit credits recipients for the epoch they audited, and each recipient's share of the
///         audit's epoch budget follows its credits. Credits for epoch `e` arrive while the
///         verification registry's audit window for `e` is open; `e` becomes claimable
///         `claimDelayEpochs` epochs after the registry calls it final, and until then the owner may
///         forfeit a recipient's credits. Anyone may claim for a recipient: the reward always goes to
///         the recipient. Budget no audit could pay is settled to the emissions gate, but only for
///         epochs in which some audit's rewards had started.
interface IAntseedVerificationRewards {
    event AuditSet(address indexed audit, bool allowed);
    event AuditShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch);
    event RewardsStartEpochSet(address indexed audit, uint64 epoch);
    event MaxAuditorShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch);
    event MaxCreditsPerAuditorPerEpochSet(address indexed audit, uint32 maxCredits);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event ClaimableEpochFloorSet(uint256 highestClaimableEpochPlusOne);
    event CreditsRecorded(
        address indexed audit,
        uint256 indexed auditedEpoch,
        address indexed recipient,
        uint256 requested,
        uint256 credited
    );
    event CreditsForfeited(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 credits);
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

    /// @notice Credits `recipient` for `auditedEpoch` while its audit window is open. Approved audits
    ///         only. Returns what was granted after the caps; 0, without reverting, before the audit's
    ///         rewards start or while it has no share of the epoch.
    function credit(uint256 auditedEpoch, address recipient, uint256 credits) external returns (uint256 credited);

    function isAudit(address audit) external view returns (bool);
    function verificationRegistry() external view returns (IAntseedVerificationRegistry);
    function claimDelayEpochs() external view returns (uint8);
    function auditShareBpsAt(address audit, uint256 epoch) external view returns (uint16);
    function maxAuditorShareBpsAt(address audit, uint256 epoch) external view returns (uint16);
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

    /// @notice Pays `recipient`'s reward of `audit` for `epoch` to `recipient`. Anyone may call it.
    function claimAuditorReward(address audit, uint256 epoch, address recipient)
        external
        returns (uint256 claimedAmount);

    /// @notice `claimAuditorReward` for each (audits[i], epochs[i]); entries with nothing to claim are skipped.
    function claimAuditorRewardsBatch(address[] calldata audits, uint256[] calldata epochs, address recipient)
        external
        returns (uint256 totalClaimed);

    /// @notice Settles the part of `epoch`'s budget that no audit can pay to the emissions gate; never
    ///         for an epoch in which no audit's rewards had started.
    function settleEpochRemainder(uint256 epoch) external returns (uint256 burnedAmount, uint256 reserveAmount);
}
