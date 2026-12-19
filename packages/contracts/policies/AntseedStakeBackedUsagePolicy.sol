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
/// @notice Caps the points a seller pool earns per epoch at `pointsPerAnts x` its committed stake.
///         Points are counted after the earlier modifiers, so the cap is in booked points: one
///         micro-USDC of settled usage when no earlier modifier scales them. Usage above the cap
///         still settles in USDC; seller points stop at the cap, and buyer points above it are
///         scaled by `buyerBpsAboveCap` (0 means none).
///
///         - Committed stake is the lowest active stake the pool has in any epoch from the current
///           one through `COMMITMENT_EPOCHS` later, and at most a `COMMITMENT_EPOCHS`th of the
///           pool's power in the current epoch. Stake that ends sooner, or has not activated yet,
///           does not count, and short stakes cannot fill a gap in any of those epochs.
///         - The power bound stops a position that is moving out of one pool from backing a
///           second pool in the same epoch: the destination's power in the current epoch only
///           holds the stake active there now, so stake about to expire adds almost nothing.
///         - Stake changes and moves take effect from the next epoch, so a moved position leaves
///           the source pool's window at once and enters the destination's only once active.
///         - Buyer points never exceed the seller points of the same settlement up to the cap, so
///           the buyer points booked with a pool stay within its cap plus the share above it.
///         - The cap is linear in stake, so splitting stake across pools gains nothing.
///
///         The cap is compared with the pool's booked points, which are the points after every
///         modifier, so this policy must be the LAST modifier in the accounting's points policy
///         registry. While enabled it reverts otherwise, and the accounting books no points for
///         that settlement.
///
/// @dev    `pointsPerAnts` applies to the next settlement. Stake figures are position weights, so
///         a restaked reward's weight bonus counts. Stake scheduled in later epochs can still be
///         withdrawn early, at the seller pools' early-exit slash. A move weight penalty lowers a
///         moved position's power, so a penalty above about 9% can bring the power bound below a
///         pool's committed stake.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    /// @notice Stake must stay in the pool this many epochs past the current one to count.
    uint256 public constant COMMITMENT_EPOCHS = 10;
    uint256 internal constant ONE_ANTS = 1e18;

    IAntseedUsageAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    uint256 internal constant BPS = 10_000;

    /// @notice Points a pool can earn per whole staked ANTS per epoch. 0 turns the policy off.
    uint256 public pointsPerAnts;
    /// @notice Share of buyer points kept above the pool's cap, in basis points. Seller points
    ///         above the cap are always 0.
    uint256 public buyerBpsAboveCap;

    event PointsPerAntsSet(uint256 pointsPerAnts);
    event BuyerBpsAboveCapSet(uint256 buyerBpsAboveCap);

    error InvalidAddress();
    error InvalidBps();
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

    /// @notice Set the share of buyer points kept above the cap, at most 10,000 bps. Applies to
    ///         the next settlement.
    function setBuyerBpsAboveCap(uint256 buyerBpsAboveCap_) external onlyOwner {
        if (buyerBpsAboveCap_ > BPS) revert InvalidBps();
        buyerBpsAboveCap = buyerBpsAboveCap_;
        emit BuyerBpsAboveCapSet(buyerBpsAboveCap_);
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
        buyerPoints = Math.min(buyerPoints, sellerPoints);
        sellerPoints = Math.min(sellerPoints, Math.saturatingSub(cap, used));
        uint256 buyerUnderCap = Math.min(buyerPoints, sellerPoints);
        buyerPoints = buyerUnderCap + Math.mulDiv(buyerPoints - buyerUnderCap, buyerBpsAboveCap, BPS);
        return (sellerPoints, buyerPoints);
    }

    /// @notice A seller pool's points cap for the current epoch and the seller points it has
    ///         booked in that epoch (the first rewarded epoch before it starts), as the
    ///         accounting records them. While the policy is off it returns
    ///         `(type(uint256).max, 0)` without reading the ledger.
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
        stake = Math.min(
            pools.poolActiveStakeAtEpoch(agentId, epoch), pools.poolWeightAtEpoch(agentId, epoch) / COMMITMENT_EPOCHS
        );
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
