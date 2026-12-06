// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";

interface IGrowthGuardAccounting {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    function sellerPools() external view returns (IAntseedSellerPools);
    function currentEpoch() external view returns (uint256);
    function firstRewardedEpoch() external view returns (uint256);
    function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (SellerUsage memory);
}

/// @title AntseedGrowthGuardPolicy
/// @notice Stops a seller pool's share of usage rewards from jumping in a single epoch, and ties
///         the usage a pool is rewarded for to the stake behind it. Two independent guards, each
///         with its own switch and parameters:
///
///         1. Usage guard (points). A pool's rewarded points in an epoch are limited to
///            max(floor, min(growth x its rewarded points in the previous epoch,
///                           capacity x the weight it was counted at in the previous epoch)).
///            The growth term makes rewarded usage ramp up over epochs. The capacity term means a
///            pool is rewarded for usage only in proportion to its stake; because capacity scales
///            linearly with weight, splitting one stake across many pools gains nothing. Usage
///            above the limit still settles in USDC; it earns no points.
///
///         2. Weight guard (pool weight). A pool's counted weight is limited to
///            max(floor, growth x the weight it was counted at in the previous epoch), and never
///            exceeds its raw pool power. New stake therefore counts in gradually.
///
///         Both guards read what the accounting contract recorded for the pool in the previous
///         epoch (`agentEpochUsage`): its rewarded points, and its weighted points divided by its
///         points, which is the weight it was counted at. Those figures already reflect this
///         policy, so the limits compound epoch by epoch, unrewarded usage or uncounted stake
///         cannot raise a later limit, and a pool with no recorded usage in the previous epoch
///         starts again from the floors. Each guard costs one read of that record.
///
///         Every new pool starts at the floors, so the product of the two floors is what a pool
///         can earn with no history. Keep both small relative to the network: large floors let one
///         stake split across many new pools take a meaningful share at once.
///
///         Register this contract as the LAST points modifier in `AntseedPointsPolicyRegistry`
///         (usage guard) and set it as `poolWeightPolicy` on `AntseedUsageAccounting` (weight
///         guard). The usage guard compares against points as recorded, so a modifier that runs
///         after this one and raises points would push a pool past its limit.
/// @dev Both guards start disabled. Every external read fails open (points or weight returned
///      unchanged): a reverting modifier would otherwise zero rewards for the whole network.
contract AntseedGrowthGuardPolicy is IAntseedPointsModifier, IAntseedPoolWeightPolicy, Ownable2Step {
    uint256 public constant BPS = 10_000;
    /// @notice Growth multipliers are bounded to [1x, 100x] per epoch.
    uint256 public constant MIN_GROWTH_BPS = 10_000;
    uint256 public constant MAX_GROWTH_BPS = 1_000_000;
    /// @notice Pool weight of one whole ANTS staked for the maximum term (1e18 wei x 104 epochs,
    ///         `AntseedSellerPools.MAX_STAKE_EPOCHS`). Capacity is quoted against this unit.
    uint256 public constant WEIGHT_PER_ANTS_AT_MAX_LOCK = 104e18;

    struct UsageGuard {
        bool enabled;
        /// @dev Growth limit = previous epoch's rewarded points x growthBps / BPS.
        uint32 growthBps;
        /// @dev Absolute floor in points (1 point = 1 micro-USDC settled). Must be > 0 when enabled.
        uint256 floorPoints;
        /// @dev Capacity limit = previous epoch's counted weight x this / WEIGHT_PER_ANTS_AT_MAX_LOCK:
        ///      points rewarded per epoch for each ANTS at max lock. 50_000 = 0.05 USDC. 0 disables.
        uint256 capacityPointsPerAnts;
    }

    struct WeightGuard {
        bool enabled;
        /// @dev Limit = weight the pool was counted at in the previous epoch x growthBps / BPS.
        uint32 growthBps;
        /// @dev Absolute floor in pool-power units (staked wei x epochs remaining). Must be > 0 when enabled.
        uint256 floorWeight;
    }

    IGrowthGuardAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and the usage guard has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    UsageGuard public usageGuard;
    WeightGuard public weightGuard;

    event UsageGuardSet(bool enabled, uint32 growthBps, uint256 floorPoints, uint256 capacityPointsPerAnts);
    event WeightGuardSet(bool enabled, uint32 growthBps, uint256 floorWeight);

    error InvalidAddress();
    error InvalidValue();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IGrowthGuardAccounting(usageAccounting_);
        firstRewardedEpoch = IGrowthGuardAccounting(usageAccounting_).firstRewardedEpoch();
        // Inert defaults: guards are off until the owner enables them with floors.
        usageGuard = UsageGuard({ enabled: false, growthBps: 20_000, floorPoints: 0, capacityPointsPerAnts: 0 });
        weightGuard = WeightGuard({ enabled: false, growthBps: 20_000, floorWeight: 0 });
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Configure the usage guard. A zero floor is refused while enabled: with no floor a
    ///         pool with no history can never earn its first point, and so never gains history.
    function setUsageGuard(bool enabled, uint32 growthBps, uint256 floorPoints, uint256 capacityPointsPerAnts)
        external
        onlyOwner
    {
        _checkGrowth(growthBps);
        if (enabled && floorPoints == 0) revert InvalidValue();
        usageGuard = UsageGuard({
            enabled: enabled,
            growthBps: growthBps,
            floorPoints: floorPoints,
            capacityPointsPerAnts: capacityPointsPerAnts
        });
        emit UsageGuardSet(enabled, growthBps, floorPoints, capacityPointsPerAnts);
    }

    /// @notice Configure the weight guard. A zero floor is refused while enabled, for the same
    ///         reason as the usage guard: a new pool would be counted at zero forever.
    function setWeightGuard(bool enabled, uint32 growthBps, uint256 floorWeight) external onlyOwner {
        _checkGrowth(growthBps);
        if (enabled && floorWeight == 0) revert InvalidValue();
        weightGuard = WeightGuard({ enabled: enabled, growthBps: growthBps, floorWeight: floorWeight });
        emit WeightGuardSet(enabled, growthBps, floorWeight);
    }

    function _checkGrowth(uint32 growthBps) private pure {
        if (growthBps < MIN_GROWTH_BPS || growthBps > MAX_GROWTH_BPS) revert InvalidValue();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                          POINTS (usage guard)
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (0, 0);

        UsageGuard memory guard = usageGuard;
        if (!guard.enabled) return (sellerPoints, buyerPoints);

        (bool ok, uint256 limit, uint256 used) = _usageAllowance(seller, guard);
        if (!ok) return (sellerPoints, buyerPoints);
        uint256 remaining = limit > used ? limit - used : 0;

        // Both sides shrink by the same ratio, sized on the larger side so neither exceeds the room left.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis <= remaining) return (sellerPoints, buyerPoints);
        if (remaining == 0) return (0, 0);
        return (Math.mulDiv(sellerPoints, remaining, basis), Math.mulDiv(buyerPoints, remaining, basis));
    }

    /// @notice A pool's rewarded-points limit for the current epoch, what it has used, and what is left.
    ///         `limit` is `type(uint256).max` when the guard is off or a read failed.
    function usageAllowance(address seller) external view returns (uint256 limit, uint256 used, uint256 remaining) {
        UsageGuard memory guard = usageGuard;
        if (!guard.enabled) return (type(uint256).max, 0, type(uint256).max);
        bool ok;
        (ok, limit, used) = _usageAllowance(seller, guard);
        if (!ok) return (type(uint256).max, 0, type(uint256).max);
        remaining = limit > used ? limit - used : 0;
    }

    /// @dev `ok` is false when any read failed; the caller then leaves points unchanged.
    function _usageAllowance(address seller, UsageGuard memory guard)
        private
        view
        returns (bool ok, uint256 limit, uint256 used)
    {
        try this.usageLimitFor(seller, guard.growthBps, guard.floorPoints, guard.capacityPointsPerAnts) returns (
            uint256 limit_, uint256 used_
        ) {
            return (true, limit_, used_);
        } catch {
            return (false, 0, 0);
        }
    }

    /// @notice Read of a seller pool's limit and usage under the given parameters. External so the
    ///         guard can wrap every underlying read in one try/catch; it changes no state.
    function usageLimitFor(address seller, uint32 growthBps, uint256 floorPoints, uint256 capacityPointsPerAnts)
        external
        view
        returns (uint256 limit, uint256 used)
    {
        IGrowthGuardAccounting accounting = usageAccounting;
        uint256 agentId = accounting.sellerPools().agentIdForSeller(seller);
        // Mirror the accounting contract: usage before the first rewarded epoch is booked under it.
        uint256 epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;

        used = accounting.agentEpochUsage(epoch, agentId).points;
        if (epoch != 0) {
            IGrowthGuardAccounting.SellerUsage memory previous = accounting.agentEpochUsage(epoch - 1, agentId);
            if (previous.points != 0) {
                limit = Math.mulDiv(previous.points, growthBps, BPS);
                if (capacityPointsPerAnts != 0) {
                    uint256 capacity = Math.mulDiv(
                        previous.weightedPoints / previous.points, capacityPointsPerAnts, WEIGHT_PER_ANTS_AT_MAX_LOCK
                    );
                    if (capacity < limit) limit = capacity;
                }
            }
        }
        if (floorPoints > limit) limit = floorPoints;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POOL WEIGHT (weight guard)
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256 agentId, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        WeightGuard memory guard = weightGuard;
        if (!guard.enabled || poolPower == 0) return poolPower;
        try this.weightLimitFor(agentId, epoch, guard.growthBps, guard.floorWeight) returns (uint256 limit) {
            return poolPower < limit ? poolPower : limit;
        } catch {
            return poolPower;
        }
    }

    /// @notice The most weight a pool can be counted at in `epoch` under the given parameters:
    ///         max(floor, growth x the weight it was counted at in `epoch - 1`). That weight is the
    ///         pool's recorded weighted points divided by its recorded points; a pool with no
    ///         recorded usage in `epoch - 1` gets the floor.
    function weightLimitFor(uint256 agentId, uint256 epoch, uint32 growthBps, uint256 floorWeight)
        external
        view
        returns (uint256 limit)
    {
        if (epoch != 0) {
            IGrowthGuardAccounting.SellerUsage memory previous = usageAccounting.agentEpochUsage(epoch - 1, agentId);
            if (previous.points != 0) {
                limit = Math.mulDiv(previous.weightedPoints / previous.points, growthBps, BPS);
            }
        }
        if (floorWeight > limit) limit = floorWeight;
    }
}
