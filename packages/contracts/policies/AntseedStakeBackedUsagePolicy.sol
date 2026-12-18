// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

/// @dev The `AntseedPointsPolicyRegistry` getters this policy reads to check its place in the chain.
interface IStakeBackedPolicyRegistry {
    function policyCount() external view returns (uint256);
    function policyAt(uint256 index) external view returns (address);
}

/// @title AntseedStakeBackedUsagePolicy
/// @notice Caps the points a seller pool earns per epoch at `pointsPerAnts x` its committed stake
///         (1 point = 1 micro-USDC settled). Usage above the cap still settles in USDC and earns
///         no points; once a pool reaches its cap, later settlements in the epoch earn nothing.
///
///         - Committed stake is the lowest active stake the pool has in any epoch from the current
///           one through `COMMITMENT_EPOCHS` later. Stake that ends sooner, or has not activated
///           yet, does not count, and short stakes cannot fill a gap in any of those epochs.
///         - Stake changes and moves take effect from the next epoch, so a moved position leaves
///           the source pool's window at once and enters the destination's only once active.
///         - Buyer points never exceed the seller points of the same settlement, so the buyer
///           points booked with a pool stay within its cap too.
///         - The cap is linear in stake, so splitting stake across pools gains nothing.
///
///         The cap is compared with the pool's booked points, which are the points after every
///         modifier, so this policy must be the LAST modifier in the accounting's points policy
///         registry. While enabled it reverts otherwise, and the accounting books no points for
///         that settlement.
///
/// @dev    `pointsPerAnts` applies to the next settlement. Stake figures are position weights, so
///         a restaked reward's weight bonus counts. Stake scheduled in later epochs can still be
///         withdrawn early, at the seller pools' early-exit slash.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    /// @notice Stake must stay in the pool this many epochs past the current one to count.
    uint256 public constant COMMITMENT_EPOCHS = 10;
    uint256 internal constant ONE_ANTS = 1e18;

    IAntseedUsageAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    /// @notice Points a pool can earn per whole staked ANTS per epoch. 0 turns the policy off.
    uint256 public pointsPerAnts;

    event PointsPerAntsSet(uint256 pointsPerAnts);

    error InvalidAddress();
    error NotLastModifier();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        firstRewardedEpoch = IAntseedUsageAccounting(usageAccounting_).firstRewardedEpoch();
    }

    /// @notice Set the rate. 0 turns the policy off. Applies to the next settlement.
    function setPointsPerAnts(uint256 pointsPerAnts_) external onlyOwner {
        pointsPerAnts = pointsPerAnts_;
        emit PointsPerAntsSet(pointsPerAnts_);
    }

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (sellerPoints, buyerPoints);
        _requireLastModifier();
        (uint256 cap, uint256 used) = _pointsCap(seller, rate);
        sellerPoints = Math.min(sellerPoints, Math.saturatingSub(cap, used));
        buyerPoints = Math.min(buyerPoints, sellerPoints);
        return (sellerPoints, buyerPoints);
    }

    /// @notice A seller pool's points cap for the current epoch and the points it has booked.
    ///         The cap is `type(uint256).max` while the policy is off.
    function pointsCap(address seller) external view returns (uint256 cap, uint256 used) {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (type(uint256).max, 0);
        return _pointsCap(seller, rate);
    }

    function _pointsCap(address seller, uint256 rate) private view returns (uint256 cap, uint256 used) {
        IAntseedUsageAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        uint256 epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
        used = accounting.agentPoolPointsByEpoch(epoch, agentId);
        cap = Math.mulDiv(_committedStake(pools, agentId, epoch), rate, ONE_ANTS);
    }

    /// @notice A pool's committed stake in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch);
    }

    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch)
        private
        view
        returns (uint256 stake)
    {
        stake = pools.poolActiveStakeAtEpoch(agentId, epoch);
        for (uint256 e = epoch + 1; stake != 0 && e <= epoch + COMMITMENT_EPOCHS; ++e) {
            stake = Math.min(stake, pools.poolActiveStakeAtEpoch(agentId, e));
        }
    }

    /// @dev A later modifier could raise points past the cap, so the cap only holds when it runs last.
    function _requireLastModifier() private view {
        IStakeBackedPolicyRegistry registry = IStakeBackedPolicyRegistry(address(usageAccounting.pointsPolicy()));
        uint256 count = registry.policyCount();
        if (count == 0 || registry.policyAt(count - 1) != address(this)) revert NotLastModifier();
    }
}
