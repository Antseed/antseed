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
    function totalSellerPointsByEpoch(uint256 epoch) external view returns (uint256);
}

interface IGrowthGuardRegistry {
    function deposits() external view returns (address);
}

interface IGrowthGuardDeposits {
    function buyers(address buyer)
        external
        view
        returns (
            uint256 balance,
            uint256 reserved,
            uint256 lastActivityAt,
            uint256 firstChannelAt,
            address operator,
            uint256 operatorNonce
        );
}

/// @title AntseedGrowthGuardPolicy
/// @notice Stops a seller pool's share of usage rewards from jumping in a single epoch. Three
///         independent guards, each with its own switch and parameters:
///
///         1. Same-second guard (points). A settlement earns no points when the buyer's deposit
///            account was already touched in the same block timestamp (deposit, reserve, top-up or
///            an earlier charge). A flash-loaned deposit must be charged in the transaction that
///            made it, so it can never earn points.
///
///         2. Usage ramp (points). A pool's rewarded points in an epoch are limited to
///            max(floor, growth x its rewarded points in the previous epoch). Usage above the
///            limit still settles in USDC; it earns no points.
///
///         3. Weight ramp (pool weight). A pool's counted weight is limited to
///            max(floor, growth x the weight it was counted at in the previous epoch), and never
///            exceeds its raw pool power. New stake therefore counts in gradually.
///
///         Both ramps compound from what the accounting contract actually recorded for the pool in
///         the previous epoch (`agentEpochUsage`): its rewarded points, and its weighted points
///         divided by its points, which is the weight it was counted at. Those figures already
///         reflect this policy, so unrewarded usage or uncounted stake cannot raise a later limit,
///         and a pool with no recorded usage in the previous epoch starts again from the floors.
///         Each ramp costs one read of that record; there is no loop over past epochs.
///
///         Register this contract as the LAST points modifier in `AntseedPointsPolicyRegistry`
///         (guards 1 and 2) and set it as `poolWeightPolicy` on `AntseedUsageAccounting` (guard 3).
///         The usage ramp compares against points as recorded, so a modifier that runs after this
///         one and raises points would push a pool past its limit.
/// @dev Every guard starts disabled. Every external read fails open (points or weight returned
///      unchanged): a reverting modifier would otherwise zero rewards for the whole network.
contract AntseedGrowthGuardPolicy is IAntseedPointsModifier, IAntseedPoolWeightPolicy, Ownable2Step {
    uint256 public constant BPS = 10_000;
    /// @notice Growth multipliers are bounded to [1x, 100x] per epoch.
    uint256 public constant MIN_GROWTH_BPS = 10_000;
    uint256 public constant MAX_GROWTH_BPS = 1_000_000;

    struct UsageRamp {
        bool enabled;
        /// @dev Limit = previous epoch's rewarded points x growthBps / BPS.
        uint32 growthBps;
        /// @dev Network-relative floor: previous epoch's total rewarded points x this / BPS. 0 disables.
        uint16 floorNetworkBps;
        /// @dev Absolute floor in points (1 point = 1 micro-USDC settled).
        uint256 floorPoints;
    }

    struct WeightRamp {
        bool enabled;
        /// @dev Limit = weight the pool was counted at in the previous epoch x growthBps / BPS.
        uint32 growthBps;
        /// @dev Absolute floor in pool-power units (staked wei x epochs remaining).
        uint256 floorWeight;
    }

    IGrowthGuardAccounting public immutable usageAccounting;
    IGrowthGuardRegistry public immutable registry;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and the usage ramp has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    bool public sameSecondGuardEnabled;
    UsageRamp public usageRamp;
    WeightRamp public weightRamp;

    event SameSecondGuardSet(bool enabled);
    event UsageRampSet(bool enabled, uint32 growthBps, uint256 floorPoints, uint16 floorNetworkBps);
    event WeightRampSet(bool enabled, uint32 growthBps, uint256 floorWeight);

    error InvalidAddress();
    error InvalidValue();

    constructor(address usageAccounting_, address registry_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0 || registry_.code.length == 0) revert InvalidAddress();
        usageAccounting = IGrowthGuardAccounting(usageAccounting_);
        registry = IGrowthGuardRegistry(registry_);
        firstRewardedEpoch = IGrowthGuardAccounting(usageAccounting_).firstRewardedEpoch();
        // Inert defaults: guards are off until the owner enables them.
        usageRamp = UsageRamp({ enabled: false, growthBps: 20_000, floorNetworkBps: 0, floorPoints: 0 });
        weightRamp = WeightRamp({ enabled: false, growthBps: 20_000, floorWeight: 0 });
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    function setSameSecondGuard(bool enabled) external onlyOwner {
        sameSecondGuardEnabled = enabled;
        emit SameSecondGuardSet(enabled);
    }

    function setUsageRamp(bool enabled, uint32 growthBps, uint256 floorPoints, uint16 floorNetworkBps)
        external
        onlyOwner
    {
        _checkGrowth(growthBps);
        if (floorNetworkBps > BPS) revert InvalidValue();
        usageRamp = UsageRamp({
            enabled: enabled,
            growthBps: growthBps,
            floorNetworkBps: floorNetworkBps,
            floorPoints: floorPoints
        });
        emit UsageRampSet(enabled, growthBps, floorPoints, floorNetworkBps);
    }

    function setWeightRamp(bool enabled, uint32 growthBps, uint256 floorWeight) external onlyOwner {
        _checkGrowth(growthBps);
        weightRamp = WeightRamp({ enabled: enabled, growthBps: growthBps, floorWeight: floorWeight });
        emit WeightRampSet(enabled, growthBps, floorWeight);
    }

    function _checkGrowth(uint32 growthBps) private pure {
        if (growthBps < MIN_GROWTH_BPS || growthBps > MAX_GROWTH_BPS) revert InvalidValue();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                         POINTS (guards 1 and 2)
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (0, 0);
        if (sameSecondGuardEnabled && _buyerActiveThisSecond(buyer)) return (0, 0);

        UsageRamp memory ramp = usageRamp;
        if (!ramp.enabled) return (sellerPoints, buyerPoints);

        (bool ok, uint256 limit, uint256 used) = _usageAllowance(seller, ramp);
        if (!ok) return (sellerPoints, buyerPoints);
        uint256 remaining = limit > used ? limit - used : 0;

        // Both sides shrink by the same ratio, sized on the larger side so neither exceeds the room left.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis <= remaining) return (sellerPoints, buyerPoints);
        if (remaining == 0) return (0, 0);
        return (Math.mulDiv(sellerPoints, remaining, basis), Math.mulDiv(buyerPoints, remaining, basis));
    }

    /// @notice A pool's rewarded-points limit for the current epoch, what it has used, and what is left.
    ///         `limit` is `type(uint256).max` when the ramp is off or a read failed.
    function usageAllowance(address seller) external view returns (uint256 limit, uint256 used, uint256 remaining) {
        UsageRamp memory ramp = usageRamp;
        if (!ramp.enabled) return (type(uint256).max, 0, type(uint256).max);
        bool ok;
        (ok, limit, used) = _usageAllowance(seller, ramp);
        if (!ok) return (type(uint256).max, 0, type(uint256).max);
        remaining = limit > used ? limit - used : 0;
    }

    function _buyerActiveThisSecond(address buyer) private view returns (bool) {
        try registry.deposits() returns (address deposits) {
            if (deposits.code.length == 0) return false;
            try IGrowthGuardDeposits(deposits).buyers(buyer) returns (
                uint256, uint256, uint256 lastActivityAt, uint256, address, uint256
            ) {
                return lastActivityAt == block.timestamp;
            } catch {
                return false;
            }
        } catch {
            return false;
        }
    }

    /// @dev `ok` is false when any read failed; the caller then leaves points unchanged.
    function _usageAllowance(address seller, UsageRamp memory ramp)
        private
        view
        returns (bool ok, uint256 limit, uint256 used)
    {
        try this.usageLimitFor(seller, ramp.growthBps, ramp.floorPoints, ramp.floorNetworkBps) returns (
            uint256 limit_, uint256 used_
        ) {
            return (true, limit_, used_);
        } catch {
            return (false, 0, 0);
        }
    }

    /// @notice Read of a seller pool's limit and usage under the given parameters. External so the
    ///         guard can wrap every underlying read in one try/catch; it changes no state.
    function usageLimitFor(address seller, uint32 growthBps, uint256 floorPoints, uint16 floorNetworkBps)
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
            limit = Math.mulDiv(accounting.agentEpochUsage(epoch - 1, agentId).points, growthBps, BPS);
        }

        uint256 floor = floorPoints;
        if (floorNetworkBps != 0 && epoch != 0) {
            uint256 networkFloor = Math.mulDiv(accounting.totalSellerPointsByEpoch(epoch - 1), floorNetworkBps, BPS);
            if (networkFloor > floor) floor = networkFloor;
        }
        if (floor > limit) limit = floor;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                         POOL WEIGHT (guard 3)
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256 agentId, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        WeightRamp memory ramp = weightRamp;
        if (!ramp.enabled || poolPower == 0) return poolPower;
        try this.weightLimitFor(agentId, epoch, ramp.growthBps, ramp.floorWeight) returns (uint256 limit) {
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
