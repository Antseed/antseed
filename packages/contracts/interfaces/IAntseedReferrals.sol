// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedEmissionsGate } from "./IAntseedEmissionsGate.sol";
import { IAntseedReferralRegistry } from "./IAntseedReferralRegistry.sol";

/// @notice Emissions controller paying referral rewards for bound buyers' finalized usage.
interface IAntseedReferrals {
    /// @notice Economic rules. Scheduled per epoch: a change applies from the next epoch on.
    ///         All spend/volume amounts are adjusted usage points (1e6 = 1 USDC base point).
    struct ReferralConfig {
        /// @notice Number of consecutive epochs (including the bind epoch) during which a buyer's usage qualifies.
        uint16 windowEpochs;
        /// @notice Minimum number of active counted epochs inside the window required for activation.
        uint16 activationMinWeeks;
        /// @notice Max share of the epoch's maxBudget a single referrer/recipient may claim, in bps (out of 10_000).
        uint16 maxReferrerShareBps;
        /// @notice Full epochs to wait after an epoch ends before rewards can be claimed.
        uint8 claimDelayEpochs;
        /// @notice Lifetime cap on qualifying usage points per bound buyer across its window (1e6 = 1 USDC point).
        uint128 lifetimeSpendCap;
        /// @notice Minimum cumulative counted usage points across the window to activate rewards (1e6 = 1 USDC point).
        uint128 activationMinSpend;
        /// @notice Volume target in usage points (1e6 = 1 USDC point) for the curve `maxBudget * V / (V + volumeTarget)`.
        uint256 volumeTarget;
        /// @notice Max gross ANTS (18 decimals) per POINT_SCALE (1e6) qualifying usage points.
        uint256 maxAntsPerPoint;
    }

    event SellerPoolsSet(address indexed sellerPools);
    event ReferralConfigSet(ReferralConfig config, uint256 fromEpoch);
    event ReferrerRewardClaimed(
        address indexed referrer,
        address indexed buyer,
        uint256 indexed epoch,
        address recipient,
        uint256 qualifyingPoints,
        uint256 claimableAmount,
        uint256 reserveAmount
    );
    event ReferrerRewardsStaked(
        address indexed recipient,
        uint256 indexed epoch,
        uint256 indexed stakeAgentId,
        uint256 newPositionId,
        uint256 stakedAmount,
        uint256 reserveAmount
    );
    event RefereeRewardClaimed(
        address indexed buyer, address indexed operator, uint256 indexed epoch, uint256 qualifyingPoints, uint256 amount
    );
    event RefereeRewardStaked(
        address indexed buyer,
        address indexed operator,
        uint256 indexed epoch,
        uint256 stakeAgentId,
        uint256 newPositionId,
        uint256 qualifyingPoints,
        uint256 amount
    );

    error InvalidAddress();
    error InvalidValue();
    error InvalidBatch();
    error EpochNotClaimable();
    error EpochNotFinalized();
    error NotReferrer();
    error NotRewardRecipient();
    error AlreadyClaimed();
    error AlreadySettled();
    error NothingToClaim();

    function emissionsGate() external view returns (IAntseedEmissionsGate);
    function referralRegistry() external view returns (IAntseedReferralRegistry);
    function predecessor() external view returns (IAntseedReferrals);
    function cutoverEpoch() external view returns (uint256);

    function claimReferrerRewards(uint256 epoch, address[] calldata buyers)
        external
        returns (uint256 totalClaimed, uint256 totalReserve);
    function stakeReferrerRewards(uint256 epoch, address[] calldata buyers, uint256 stakeAgentId, uint256 stakeEpochs)
        external
        returns (uint256 newPositionId, uint256 totalStaked, uint256 totalReserve);
    function claimRefereeRewards(address buyer, uint256 epoch) external returns (uint256 claimed);
    function stakeRefereeRewards(address buyer, uint256 epoch, uint256 stakeAgentId, uint256 stakeEpochs)
        external
        returns (uint256 newPositionId, uint256 staked);
    function settleEpochRemainder(uint256 epoch) external returns (uint256 burnedAmount, uint256 reserveAmount);

    function referrerRecipientOf(address referrer) external view returns (address);
    function configAt(uint256 epoch) external view returns (ReferralConfig memory);
    function qualifyingPoints(address buyer, uint256 epoch) external view returns (uint256);
    function pendingReferrerReward(address recipient, address buyer, uint256 epoch)
        external
        view
        returns (uint256 claimable, uint256 reserve);
    function pendingRefereeReward(address buyer, uint256 epoch) external view returns (uint256);
    function epochBudgets(uint256 epoch)
        external
        view
        returns (uint256 maxBudget, uint256 effectiveBudget, uint256 allocatedMax, uint256 maxReferrerCap);
    function referrerClaimed(address buyer, uint256 epoch) external view returns (bool);
    function refereeClaimed(address buyer, uint256 epoch) external view returns (bool);
    function referrerEpochClaimed(uint256 epoch, address referrer) external view returns (uint256);
    function recipientEpochClaimed(uint256 epoch, address recipient) external view returns (uint256);
    function epochRemainderSettled(uint256 epoch) external view returns (bool);
}
