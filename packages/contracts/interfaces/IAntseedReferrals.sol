// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Emissions controller paying referral rewards for bound buyers' finalized usage.
interface IAntseedReferrals {
    /// @notice Economic rules. Scheduled per epoch: a change applies from the next epoch on.
    struct ReferralConfig {
        uint16 windowEpochs;
        uint16 activationMinWeeks;
        uint16 activationMinSellers;
        uint16 maxReferrerShareBps;
        uint8 claimDelayEpochs;
        uint128 lifetimeSpendCap;
        uint128 activationMinSpend;
        uint256 volumeTarget;
        uint256 maxAntsPerPoint;
    }

    event SellerPoolsSet(address indexed sellerPools);
    event ReferralConfigSet(ReferralConfig config, uint256 fromEpoch);
    event ReferralEpochFrozen(
        uint256 indexed epoch,
        uint256 maxBudget,
        uint256 totalBuyerPoints,
        uint256 effectiveBudget,
        uint256 allocatedMax,
        uint256 maxReferrerCap
    );
    event ReferrerRewardClaimed(
        address indexed referrer,
        address indexed buyer,
        uint256 indexed epoch,
        uint256 qualifyingPoints,
        uint256 claimableAmount,
        uint256 reserveAmount
    );
    event ReferrerRewardsStaked(
        address indexed referrer,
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
    event SelfReferralEnforced(address indexed buyer, address indexed referrer, bool recorded);
    event ReferralRemainderSettled(
        uint256 indexed epoch, uint256 unallocatedAmount, uint256 burnedAmount, uint256 reserveAmount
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
    function enforceSelfReferral(address buyer) external returns (bool disqualified);

    function configAt(uint256 epoch) external view returns (ReferralConfig memory);
    function qualifyingPoints(address buyer, uint256 epoch) external view returns (uint256);
    function pendingReferrerReward(address referrer, address buyer, uint256 epoch)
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
    function epochRemainderSettled(uint256 epoch) external view returns (bool);
}
