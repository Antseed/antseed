// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";

interface IGrowthGuardPools {
    function agentIdForSeller(address seller) external view returns (uint256);
    function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256);
    function poolWeightAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256);
    function totalActiveStakeAtEpoch(uint256 epoch) external view returns (uint256);
    function totalPowerWeightAtEpoch(uint256 epoch) external view returns (uint256);
}

interface IGrowthGuardAccounting {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    function sellerPools() external view returns (IGrowthGuardPools);
    function pointsPolicy() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function firstRewardedEpoch() external view returns (uint256);
    function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (SellerUsage memory);
    function totalSellerPointsByEpoch(uint256 epoch) external view returns (uint256);
}

interface IGrowthGuardPolicyRegistry {
    function isPolicyRegistered(address policy) external view returns (bool);
}

/// @title AntseedGrowthGuardPolicy
/// @notice Makes a seller pool's rewards follow the usage its stake can back, instead of usage
///         multiplied by stake, and limits how fast that rewarded usage can grow.
///
///         Without this policy a pool's reward weight is `usage x pool power`, where pool power is
///         staked ANTS x lock epochs remaining. The two factors substitute for each other, so a
///         pool can make up for little stake with a lot of usage, or for little capital with a
///         long lock. With this policy:
///
///         1. Stake backs usage at a ratio. A pool is rewarded for at most
///            `capacity x effective stake` points per epoch. Usage above that still settles in
///            USDC; it earns no points.
///
///         2. The ratio follows the network. `capacity` is `capacityMultiple x` the network's
///            rewarded points per ANTS of effective stake in the previous epoch, clamped to an
///            owner-set range. No pool is rewarded for running more than `capacityMultiple` times
///            hotter than the network average.
///
///         3. Capital counts, and lock time cannot replace it. Effective stake is
///            `staked ANTS x min(1, average lock / fullCreditLockEpochs)^2`: it counts in full once
///            the pool's average remaining lock reaches `fullCreditLockEpochs`, a longer lock adds
///            nothing, and a short lock counts far less than proportionally. A large stake locked
///            briefly is therefore not equivalent to a small stake locked for long.
///
///         4. Rewarded usage ramps. Within its capacity, a pool's rewarded points are limited to
///            `max(floor, growth x its rewarded points in the previous epoch)`.
///
///         5. Flat pool weight. As `poolWeightPolicy`, this contract returns the same weight for
///            every pool, so reward weight is the rewarded usage itself. Inside a pool, stakers
///            still share by their position weights.
///
///         Together these bound any one party: because capacity is linear in stake, splitting a
///         stake across pools gains nothing, and a party holding a fraction `f` of the network's
///         effective stake can be rewarded for at most about `capacityMultiple x f` of the
///         network's usage, however much usage it pays itself. (The bound stops holding once
///         `capacityMultiple x f` reaches 1; `maxCapacityPointsPerAnts` caps the ratio there.)
///
///         Install order matters. Register this contract as the LAST points modifier in
///         `AntseedPointsPolicyRegistry`, enable the guard, and only then set it as
///         `poolWeightPolicy` and call `setFlatWeight(true)`. Flat weight without the usage guard
///         would reward usage with no stake behind it, so `setFlatWeight(true)` reverts unless the
///         guard is enabled and this contract is registered as a points modifier.
/// @dev Everything starts disabled. Every external read fails open (points or weight returned
///      unchanged): a reverting modifier would otherwise zero rewards for the whole network.
contract AntseedGrowthGuardPolicy is IAntseedPointsModifier, IAntseedPoolWeightPolicy, Ownable2Step {
    uint256 public constant BPS = 10_000;
    /// @notice Growth and capacity multiples are bounded to [1x, 100x].
    uint256 public constant MIN_MULTIPLE_BPS = 10_000;
    uint256 public constant MAX_MULTIPLE_BPS = 1_000_000;
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: a lock cannot be longer than this.
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    /// @notice Weight returned for every pool while flat weight is on.
    uint256 public constant FLAT_WEIGHT = 1e18;
    uint256 internal constant ONE_ANTS = 1e18;

    struct Guard {
        bool enabled;
        /// @dev Ramp: rewarded points <= previous epoch's rewarded points x growthBps / BPS.
        uint32 growthBps;
        /// @dev Capacity per ANTS = network points per ANTS last epoch x capacityMultipleBps / BPS.
        uint32 capacityMultipleBps;
        /// @dev Average remaining lock, in epochs, at which staked ANTS count in full.
        uint16 fullCreditLockEpochs;
        /// @dev Ramp floor in points (1 point = 1 micro-USDC settled). Capacity still applies to it.
        uint256 floorPoints;
        /// @dev Clamp for capacity, in points per whole ANTS of effective stake per epoch. The
        ///      minimum also bootstraps an empty network. A zero maximum means no upper clamp.
        uint256 minCapacityPointsPerAnts;
        uint256 maxCapacityPointsPerAnts;
    }

    IGrowthGuardAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and the guard has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    Guard public guard;
    bool public flatWeight;
    /// @notice Capacity per ANTS stored for an epoch by `checkpointCapacity`, plus one (0 = none).
    ///         The figure depends only on the previous epoch, so storing it once saves every
    ///         settlement in the epoch from recomputing it.
    mapping(uint256 epoch => uint256 capacityPlusOne) public capacityCheckpoint;

    event GuardSet(
        bool enabled,
        uint32 growthBps,
        uint32 capacityMultipleBps,
        uint16 fullCreditLockEpochs,
        uint256 floorPoints,
        uint256 minCapacityPointsPerAnts,
        uint256 maxCapacityPointsPerAnts
    );
    event FlatWeightSet(bool enabled);
    event CapacityCheckpointed(uint256 indexed epoch, uint256 capacityPointsPerAnts);

    error InvalidAddress();
    error InvalidValue();
    error GuardNotActive();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IGrowthGuardAccounting(usageAccounting_);
        firstRewardedEpoch = IGrowthGuardAccounting(usageAccounting_).firstRewardedEpoch();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Configure the usage guard. While enabled it needs a positive floor (a pool with no
    ///         history could otherwise never earn its first point) and a positive minimum capacity
    ///         (an empty network has no usage to derive a ratio from).
    function setGuard(Guard calldata g) external onlyOwner {
        if (g.growthBps < MIN_MULTIPLE_BPS || g.growthBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (g.capacityMultipleBps < MIN_MULTIPLE_BPS || g.capacityMultipleBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (g.fullCreditLockEpochs == 0 || g.fullCreditLockEpochs > MAX_STAKE_EPOCHS) revert InvalidValue();
        if (g.maxCapacityPointsPerAnts != 0 && g.maxCapacityPointsPerAnts < g.minCapacityPointsPerAnts) {
            revert InvalidValue();
        }
        if (g.enabled) {
            if (g.floorPoints == 0 || g.minCapacityPointsPerAnts == 0) revert InvalidValue();
        } else if (flatWeight) {
            // Flat weight without the guard would reward usage with no stake behind it.
            flatWeight = false;
            emit FlatWeightSet(false);
        }
        guard = g;
        // A capacity stored for this epoch was computed with the old parameters.
        uint256 epoch = usageAccounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
        delete capacityCheckpoint[epoch];
        emit GuardSet(
            g.enabled,
            g.growthBps,
            g.capacityMultipleBps,
            g.fullCreditLockEpochs,
            g.floorPoints,
            g.minCapacityPointsPerAnts,
            g.maxCapacityPointsPerAnts
        );
    }

    /// @notice Turn flat pool weight on or off. Turning it on requires the usage guard to be
    ///         enabled and this contract to be a registered points modifier.
    function setFlatWeight(bool enabled) external onlyOwner {
        if (enabled) {
            if (!guard.enabled) revert GuardNotActive();
            address registry = usageAccounting.pointsPolicy();
            if (registry.code.length == 0 || !IGrowthGuardPolicyRegistry(registry).isPolicyRegistered(address(this))) {
                revert GuardNotActive();
            }
        }
        flatWeight = enabled;
        emit FlatWeightSet(enabled);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                               POINTS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (0, 0);
        if (!guard.enabled) return (sellerPoints, buyerPoints);

        uint256 limit;
        uint256 used;
        try this.usageLimit(seller) returns (uint256 limit_, uint256 used_) {
            (limit, used) = (limit_, used_);
        } catch {
            return (sellerPoints, buyerPoints);
        }
        uint256 remaining = limit > used ? limit - used : 0;

        // Both sides shrink by the same ratio, sized on the larger side so neither exceeds the room left.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis <= remaining) return (sellerPoints, buyerPoints);
        if (remaining == 0) return (0, 0);
        return (Math.mulDiv(sellerPoints, remaining, basis), Math.mulDiv(buyerPoints, remaining, basis));
    }

    /// @notice A seller pool's rewarded-points limit for the current epoch and what it has used.
    ///         Reverts if an underlying read reverts; `points` treats that as "no limit".
    function usageLimit(address seller) external view returns (uint256 limit, uint256 used) {
        Guard memory g = guard;
        IGrowthGuardAccounting accounting = usageAccounting;
        IGrowthGuardPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        // Mirror the accounting contract: usage before the first rewarded epoch is booked under it.
        uint256 epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;

        used = accounting.agentEpochUsage(epoch, agentId).points;

        // Ramp from what the pool was rewarded for last epoch.
        if (epoch != 0) {
            limit = Math.mulDiv(accounting.agentEpochUsage(epoch - 1, agentId).points, g.growthBps, BPS);
        }
        if (g.floorPoints > limit) limit = g.floorPoints;

        // Capacity: the floor does not escape it, so usage is never rewarded without stake.
        uint256 stake = _effectiveStake(
            pools.poolActiveStakeAtEpoch(agentId, epoch),
            pools.poolWeightAtEpoch(agentId, epoch),
            g.fullCreditLockEpochs
        );
        uint256 capacity = Math.mulDiv(stake, _capacityPerAnts(accounting, pools, epoch, g), ONE_ANTS);
        if (capacity < limit) limit = capacity;
    }

    /// @notice Capacity for `epoch`, in points per whole ANTS of effective stake.
    function capacityPointsPerAnts(uint256 epoch) external view returns (uint256) {
        IGrowthGuardAccounting accounting = usageAccounting;
        return _capacityPerAnts(accounting, accounting.sellerPools(), epoch, guard);
    }

    /// @notice Store the current epoch's capacity so settlements read one slot instead of
    ///         recomputing it. Anyone can call this; it is exact because the figure depends only
    ///         on the previous epoch and the current parameters. `setGuard` clears the stored
    ///         figure for the current epoch.
    function checkpointCapacity() external returns (uint256 capacity) {
        IGrowthGuardAccounting accounting = usageAccounting;
        uint256 epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
        capacity = _computeCapacityPerAnts(accounting, accounting.sellerPools(), epoch, guard);
        capacityCheckpoint[epoch] = capacity + 1;
        emit CapacityCheckpointed(epoch, capacity);
    }

    /// @notice Effective stake of a pool in `epoch`, in ANTS wei.
    function effectiveStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        IGrowthGuardPools pools = usageAccounting.sellerPools();
        return _effectiveStake(
            pools.poolActiveStakeAtEpoch(agentId, epoch),
            pools.poolWeightAtEpoch(agentId, epoch),
            guard.fullCreditLockEpochs
        );
    }

    function _capacityPerAnts(IGrowthGuardAccounting accounting, IGrowthGuardPools pools, uint256 epoch, Guard memory g)
        private
        view
        returns (uint256)
    {
        uint256 stored = capacityCheckpoint[epoch];
        if (stored != 0) return stored - 1;
        return _computeCapacityPerAnts(accounting, pools, epoch, g);
    }

    function _computeCapacityPerAnts(
        IGrowthGuardAccounting accounting,
        IGrowthGuardPools pools,
        uint256 epoch,
        Guard memory g
    ) private view returns (uint256 capacity) {
        if (epoch != 0) {
            uint256 networkStake = _effectiveStake(
                pools.totalActiveStakeAtEpoch(epoch - 1),
                pools.totalPowerWeightAtEpoch(epoch - 1),
                g.fullCreditLockEpochs
            );
            if (networkStake != 0) {
                // points per whole ANTS = network points / (network stake in whole ANTS), times the multiple
                capacity = Math.mulDiv(
                    Math.mulDiv(accounting.totalSellerPointsByEpoch(epoch - 1), ONE_ANTS, networkStake),
                    g.capacityMultipleBps,
                    BPS
                );
            }
        }
        if (capacity < g.minCapacityPointsPerAnts) capacity = g.minCapacityPointsPerAnts;
        if (g.maxCapacityPointsPerAnts != 0 && capacity > g.maxCapacityPointsPerAnts) {
            capacity = g.maxCapacityPointsPerAnts;
        }
    }

    /// @dev amount x min(1, averageLock / fullCreditLockEpochs)^2, where averageLock = power / amount
    ///      (power is amount x epochs remaining). Squaring makes short locks count much less than
    ///      proportionally: 52 ANTS locked for one epoch have the same power as 1 ANTS locked for
    ///      52, but far less effective stake. Computed on the pool's average lock, which never
    ///      credits more than the staked amount.
    function _effectiveStake(uint256 amount, uint256 power, uint256 fullCreditLockEpochs)
        private
        pure
        returns (uint256)
    {
        if (amount == 0 || fullCreditLockEpochs == 0) return amount;
        if (power >= amount * fullCreditLockEpochs) return amount;
        return Math.mulDiv(power, power, amount * fullCreditLockEpochs * fullCreditLockEpochs);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                             POOL WEIGHT
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256, uint256 poolPower) external view returns (uint256) {
        if (!flatWeight || poolPower == 0) return poolPower;
        return FLAT_WEIGHT;
    }
}
