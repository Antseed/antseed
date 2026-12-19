// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPointsPolicyRegistry } from "../interfaces/IAntseedPointsPolicyRegistry.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

/// @title AntseedStakeBackedUsagePolicy
/// @notice Caps the seller points a pool books per epoch at `pointsPerAnts x` its committed stake,
///         scaled by what the modifiers before this one do to the seller's points. With no
///         earlier modifier a point is one micro-USDC of settled usage; a verification bonus
///         raises the cap and a penalty lowers it in the same proportion as the points. Usage
///         above the cap still settles in USDC; seller points stop at the cap, and buyer points
///         above it are scaled by `buyerBpsAboveCap` (0 means none).
///
///         - Committed stake is stake active in the pool in the current epoch with more than
///           `COMMITMENT_EPOCHS` epochs of lock left, as far as the pool's totals can show it.
///           Every position has 1 to `MAX_STAKE_EPOCHS` epochs left, so from the pool's power P
///           (stake x epochs left) and active stake S, that stake is at least
///           (P - S x COMMITMENT_EPOCHS) / (MAX_STAKE_EPOCHS - COMMITMENT_EPOCHS). The policy uses
///           this pool-wide lower bound: stake at max lock counts in full, shorter locks count
///           less, and stake with `COMMITMENT_EPOCHS` or fewer epochs left counts nothing and
///           lowers the figure.
///         - It is read for the current epoch only, so it needs no loop. Stake and moves take
///           effect from the next epoch, so stake that has not activated, or a position moving in,
///           counts in no pool's figure until it is active there, and a position counts in one
///           pool per epoch at most.
///         - Buyer points never exceed the seller points of the same settlement up to the cap, so
///           the buyer points booked with a pool stay within its cap plus the share above it.
///         - The rate is the same per committed ANTS in every pool, so splitting stake with the
///           same locks across pools gains nothing. Committed stake is a pool-wide figure, so
///           moving short locks out of a pool that also holds long ones raises its figure (see the
///           short-lock note below).
///
///         The cap is compared with the pool's booked points, which are the points after every
///         modifier, so this policy belongs LAST in the accounting's points policy registry. If a
///         modifier is added after it, the cap still holds: booked points are converted back by
///         that modifier's factor before they are compared with the cap.
///
/// @dev    `pointsPerAnts` applies to the next settlement. Stake figures are position weights, so
///         a restaked reward's weight bonus counts. Committed stake can still be withdrawn early,
///         at the seller pools' early-exit slash. Anyone staking a short lock in a pool lowers
///         its figure, by at most `COMMITMENT_EPOCHS / (MAX_STAKE_EPOCHS - COMMITMENT_EPOCHS)` of
///         that stake. If an earlier modifier's factor for a seller changes within an epoch, the
///         cap follows it for the rest of the epoch. With modifiers after this policy, the pool's
///         booked points are converted at their current seller factor, so a change of that factor
///         within an epoch shifts the room left, and a modifier after it that raises only buyer
///         points can book buyer points above the cap: keep this policy last.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    /// @notice Stake must have more than this many epochs of lock left to count.
    uint256 public constant COMMITMENT_EPOCHS = 10;
    uint256 internal constant ONE_ANTS = 1e18;

    IAntseedUsageAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    uint256 internal constant BPS = 10_000;
    /// @dev The seller points run through the other modifiers to read their factors.
    uint256 internal constant FACTOR_UNIT = 1e18;

    /// @notice Points a pool can earn per whole staked ANTS per epoch. 0 turns the policy off.
    uint256 public pointsPerAnts;
    /// @notice Share of buyer points kept above the pool's cap, in basis points. Seller points
    ///         above the cap are always 0.
    uint256 public buyerBpsAboveCap;

    event PointsPerAntsSet(uint256 pointsPerAnts);
    event BuyerBpsAboveCapSet(uint256 buyerBpsAboveCap);

    error InvalidAddress();
    error InvalidBps();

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
    function points(bytes32 channelId, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (sellerPoints, buyerPoints);
        (uint256 cap, uint256 used) = _pointsCap(channelId, buyer, seller, rate, sellerPoints != 0);
        // A buyer earns on at most the settlement's seller points, in full up to the cap.
        uint256 eligibleBuyerPoints = Math.min(buyerPoints, sellerPoints);
        uint256 cappedSellerPoints = Math.min(sellerPoints, Math.saturatingSub(cap, used));
        uint256 buyerPointsUnderCap = Math.min(eligibleBuyerPoints, cappedSellerPoints);
        uint256 buyerPointsAboveCap = eligibleBuyerPoints - buyerPointsUnderCap;
        uint256 keptAboveCap;
        if (buyerPointsAboveCap != 0) keptAboveCap = Math.mulDiv(buyerPointsAboveCap, buyerBpsAboveCap, BPS);
        return (cappedSellerPoints, buyerPointsUnderCap + keptAboveCap);
    }

    /// @notice A seller pool's points cap for the current epoch and the seller points it has
    ///         booked in it, both in the cap's own units: the points as they reach this policy.
    ///         Booked points are converted by the factor of any modifiers after it, so they equal
    ///         the ledger's figure when this policy is last. Before the first rewarded epoch,
    ///         usage is booked under that epoch, and the booked figure is read there. Modifier
    ///         factors are read for a settlement with no channel or buyer. While the policy is off
    ///         it returns `(type(uint256).max, 0)` without reading the ledger.
    function pointsCap(address seller) external view returns (uint256 cap, uint256 used) {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (type(uint256).max, 0);
        return _pointsCap(bytes32(0), address(0), seller, rate, false);
    }

    /// @param sellerPointsReachedIt Whether the real settlement's seller points reached this policy
    ///        nonzero, so the earlier modifiers did not zero them.
    function _pointsCap(bytes32 channelId, address buyer, address seller, uint256 rate, bool sellerPointsReachedIt)
        private
        view
        returns (uint256 cap, uint256 used)
    {
        IAntseedUsageAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        uint256 settlementEpoch = accounting.currentEpoch();
        uint256 bookingEpoch = settlementEpoch < firstRewardedEpoch ? firstRewardedEpoch : settlementEpoch;
        (uint256 earlierFactor, uint256 laterFactor) = _modifierFactors(channelId, buyer, seller);
        // The probe uses invented amounts; if it zeroes what the real settlement did not, ignore it.
        if (earlierFactor == 0 && sellerPointsReachedIt) earlierFactor = FACTOR_UNIT;
        cap = Math.mulDiv(_committedStake(pools, agentId, settlementEpoch), rate, ONE_ANTS);
        cap = Math.mulDiv(cap, earlierFactor, FACTOR_UNIT);
        used = accounting.agentPoolPointsByEpoch(bookingEpoch, agentId);
        // Booked points went through the modifiers after this one too; undo their factor, rounding
        // up, so the cap holds however a pool's usage is split into settlements.
        if (laterFactor != 0) used = Math.mulDiv(used, FACTOR_UNIT, laterFactor, Math.Rounding.Ceil);
    }

    /// @dev The seller-side factor of the modifiers registered before this policy and of those
    ///      after it, each chained as the registry chains them. This is a seller-only probe, apart
    ///      from the registry's real two-sided calculation: it passes `FACTOR_UNIT` points on both
    ///      sides through each modifier with this settlement's channel, buyer and seller, and
    ///      keeps only the seller output. A modifier that reverts on these amounts counts as a
    ///      factor of one, so it cannot void the settlement. Both factors are `FACTOR_UNIT` when
    ///      the accounting has no points policy or this policy is not registered in it.
    function _modifierFactors(bytes32 channelId, address buyer, address seller)
        private
        view
        returns (uint256 earlierFactor, uint256 laterFactor)
    {
        address registryAddress = address(usageAccounting.pointsPolicy());
        if (registryAddress == address(0)) return (FACTOR_UNIT, FACTOR_UNIT);
        IAntseedPointsPolicyRegistry registry = IAntseedPointsPolicyRegistry(registryAddress);
        uint256 count = registry.policyCount();
        uint256 factor = FACTOR_UNIT;
        bool registered;
        for (uint256 index = 0; index < count; ++index) {
            address policy = registry.policyAt(index);
            if (policy == address(this)) {
                registered = true;
                earlierFactor = factor;
                factor = FACTOR_UNIT;
            } else if (factor != 0) {
                try IAntseedPointsModifier(policy).points(channelId, buyer, seller, factor, factor) returns (
                    uint256 next, uint256
                ) {
                    factor = next;
                } catch { }
            }
        }
        if (!registered) return (FACTOR_UNIT, FACTOR_UNIT);
        laterFactor = factor;
    }

    /// @notice A pool's committed stake in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch);
    }

    /// @dev The pool's power is at most COMMITMENT_EPOCHS x the stake with that many epochs left or
    ///      fewer, plus MAX_STAKE_EPOCHS x the rest, which gives the bound. The accounting has just
    ///      read the same power, so the pool's storage is warm.
    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch) private view returns (uint256) {
        uint256 power = pools.poolWeightAtEpoch(agentId, epoch);
        uint256 stake = pools.poolActiveStakeAtEpoch(agentId, epoch);
        return Math.saturatingSub(power, stake * COMMITMENT_EPOCHS) / (pools.MAX_STAKE_EPOCHS() - COMMITMENT_EPOCHS);
    }
}
