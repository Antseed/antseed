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
///           `commitmentEpochs` epochs of lock left, as far as the pool's totals can show it.
///           Every position has 1 to `MAX_STAKE_EPOCHS` epochs left, so from the pool's power P
///           (stake x epochs left) and active stake S, that stake is at least
///           (P - S x commitmentEpochs) / (MAX_STAKE_EPOCHS - commitmentEpochs). The policy uses
///           this pool-wide lower bound: stake at max lock counts in full, shorter locks count
///           less, and stake with `commitmentEpochs` or fewer epochs left counts nothing and
///           lowers the figure.
///         - It is read for the current epoch only, so it needs no loop. New stake and moves take
///           effect from a later epoch (the seller pools' activation delay, or the next epoch for
///           a move), so stake that has not activated, or a position moving in, counts in no
///           pool's figure until it is active there, and a position counts in one pool per epoch
///           at most.
///         - Buyer points never exceed the seller points of the same settlement up to the cap, so
///           the buyer points booked with a pool stay within its cap plus the share above it.
///         - The rate is the same per committed ANTS in every pool, so splitting stake with the
///           same locks across pools gains nothing. Committed stake is a pool-wide figure, so
///           moving short locks out of a pool that also holds long ones raises its figure (see the
///           short-lock note below).
///
///         The cap is compared with the pool's booked points, which are the points after every
///         modifier, so it applies only while this policy is the LAST modifier in the
///         accounting's points policy registry. Anywhere else it passes points through unchanged,
///         as if off, until it is moved back to the end; a wrong order never stops points.
///
/// @dev    `pointsPerAnts`, `buyerBpsAboveCap` and `commitmentEpochs` apply to the next
///         settlement. Stake figures are position weights, so
///         a restaked reward's weight bonus counts. Committed stake can still be withdrawn early,
///         at the seller pools' early-exit slash. Anyone staking a short lock in a pool lowers
///         its figure, by at most `commitmentEpochs / (MAX_STAKE_EPOCHS - commitmentEpochs)` of
///         that stake. If an earlier modifier's factor for a seller changes within an epoch, the
///         cap follows it for the rest of the epoch.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    /// @notice `commitmentEpochs` when the policy is deployed.
    uint256 public constant DEFAULT_COMMITMENT_EPOCHS = 10;
    uint256 internal constant ONE_ANTS = 1e18;

    IAntseedUsageAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    uint256 internal constant BPS = 10_000;
    /// @dev The seller points run through the earlier modifiers to read their factor.
    uint256 internal constant FACTOR_UNIT = 1e18;

    /// @notice Points a pool can earn per whole staked ANTS per epoch. 0 turns the policy off.
    uint256 public pointsPerAnts;
    /// @notice Share of buyer points kept above the pool's cap, in basis points. Seller points
    ///         above the cap are always 0.
    uint256 public buyerBpsAboveCap;
    /// @notice Stake must have more than this many epochs of lock left to count. Always below the
    ///         seller pools' `MAX_STAKE_EPOCHS` when set; 0 counts every active stake by its lock.
    uint256 public commitmentEpochs = DEFAULT_COMMITMENT_EPOCHS;

    event PointsPerAntsSet(uint256 pointsPerAnts);
    event BuyerBpsAboveCapSet(uint256 buyerBpsAboveCap);
    event CommitmentEpochsSet(uint256 commitmentEpochs);

    error InvalidAddress();
    error InvalidBps();
    error InvalidCommitmentEpochs();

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

    /// @notice Set how many epochs of lock stake must have beyond to count, below the seller
    ///         pools' `MAX_STAKE_EPOCHS`. Applies to the next settlement.
    function setCommitmentEpochs(uint256 commitmentEpochs_) external onlyOwner {
        if (commitmentEpochs_ >= usageAccounting.sellerPools().MAX_STAKE_EPOCHS()) revert InvalidCommitmentEpochs();
        commitmentEpochs = commitmentEpochs_;
        emit CommitmentEpochsSet(commitmentEpochs_);
    }

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32 channelId, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (sellerPoints, buyerPoints);
        (uint256 earlierFactor, bool last) = _earlierFactor(channelId, buyer, seller);
        if (!last) return (sellerPoints, buyerPoints);
        // The probe uses invented amounts; if it zeroes what the real settlement did not, ignore it.
        if (earlierFactor == 0 && sellerPoints != 0) earlierFactor = FACTOR_UNIT;
        (uint256 cap, uint256 used) = _pointsCap(seller, rate, earlierFactor);
        // A buyer earns on at most the settlement's seller points, in full up to the cap.
        uint256 eligibleBuyerPoints = Math.min(buyerPoints, sellerPoints);
        uint256 cappedSellerPoints = Math.min(sellerPoints, Math.saturatingSub(cap, used));
        if (eligibleBuyerPoints <= cappedSellerPoints) return (cappedSellerPoints, eligibleBuyerPoints);
        uint256 keptAboveCap = Math.mulDiv(eligibleBuyerPoints - cappedSellerPoints, buyerBpsAboveCap, BPS);
        return (cappedSellerPoints, cappedSellerPoints + keptAboveCap);
    }

    /// @notice A quote of a seller pool's points cap for the current epoch, and the seller points
    ///         it has booked in it as the accounting records them. Before the first rewarded epoch,
    ///         usage is booked under that epoch, and the booked figure is read there. The quote
    ///         reads the earlier modifiers' factor for a settlement with no channel or buyer; the
    ///         cap enforced on a settlement uses that settlement's channel and buyer. While the
    ///         policy is off, or not the last modifier, it returns `(type(uint256).max, 0)`
    ///         without reading the ledger.
    function pointsCap(address seller) external view returns (uint256 cap, uint256 used) {
        uint256 rate = pointsPerAnts;
        if (rate == 0) return (type(uint256).max, 0);
        (uint256 earlierFactor, bool last) = _earlierFactor(bytes32(0), address(0), seller);
        if (!last) return (type(uint256).max, 0);
        return _pointsCap(seller, rate, earlierFactor);
    }

    function _pointsCap(address seller, uint256 rate, uint256 earlierFactor)
        private
        view
        returns (uint256 cap, uint256 used)
    {
        IAntseedUsageAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        uint256 settlementEpoch = accounting.currentEpoch();
        uint256 bookingEpoch = settlementEpoch < firstRewardedEpoch ? firstRewardedEpoch : settlementEpoch;
        cap = Math.mulDiv(_committedStake(pools, agentId, settlementEpoch), rate, ONE_ANTS);
        cap = Math.mulDiv(cap, earlierFactor, FACTOR_UNIT);
        used = accounting.agentPoolPointsByEpoch(bookingEpoch, agentId);
    }

    /// @dev Whether this policy is the last modifier in the accounting's points policy registry,
    ///      and the seller-side factor of the modifiers before it. The factor is a seller-only
    ///      probe, apart from the registry's real two-sided calculation: `FACTOR_UNIT` goes into
    ///      the first modifier as both seller and buyer points, and each later one receives the
    ///      previous seller output as both, with this settlement's channel, buyer and seller. A
    ///      modifier that reverts on these amounts counts as a factor of one, so it cannot void the
    ///      settlement. The earlier modifiers must scale points in proportion, as the verification
    ///      and wash-trading policies do: one that adds or removes a fixed amount is read as the
    ///      factor it applies to `FACTOR_UNIT`. With no points policy installed, this policy counts as last with a factor
    ///      of one.
    function _earlierFactor(bytes32 channelId, address buyer, address seller)
        private
        view
        returns (uint256 factor, bool last)
    {
        factor = FACTOR_UNIT;
        address registryAddress = address(usageAccounting.pointsPolicy());
        if (registryAddress == address(0)) return (factor, true);
        IAntseedPointsPolicyRegistry registry = IAntseedPointsPolicyRegistry(registryAddress);
        uint256 count = registry.policyCount();
        if (count == 0 || registry.policyAt(count - 1) != address(this)) return (factor, false);
        for (uint256 index = 0; index + 1 < count && factor != 0; ++index) {
            try IAntseedPointsModifier(registry.policyAt(index))
                .points(channelId, buyer, seller, factor, factor) returns (
                uint256 next, uint256
            ) {
                factor = next;
            } catch { }
        }
        return (factor, true);
    }

    /// @notice A pool's committed stake in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch);
    }

    /// @dev The pool's power is at most `commitmentEpochs` x the stake with that many epochs left or
    ///      fewer, plus MAX_STAKE_EPOCHS x the rest, which gives the bound. The accounting has just
    ///      read the same power, so the pool's storage is warm. If the accounting moves to seller
    ///      pools whose MAX_STAKE_EPOCHS is not above the window, nothing counts.
    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch) private view returns (uint256) {
        uint256 window = commitmentEpochs;
        uint256 maxEpochs = pools.MAX_STAKE_EPOCHS();
        if (window >= maxEpochs) return 0;
        uint256 power = pools.poolWeightAtEpoch(agentId, epoch);
        uint256 stake = pools.poolActiveStakeAtEpoch(agentId, epoch);
        return Math.saturatingSub(power, stake * window) / (maxEpochs - window);
    }
}
