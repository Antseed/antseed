// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";

interface IStakeBackedPools {
    function agentIdForSeller(address seller) external view returns (uint256);
    function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256);
    function totalActiveStakeAtEpoch(uint256 epoch) external view returns (uint256);
}

interface IStakeBackedAccounting {
    struct SellerUsage {
        uint256 points;
        uint256 weightedPoints;
    }

    function sellerPools() external view returns (IStakeBackedPools);
    function pointsPolicy() external view returns (address);
    function currentEpoch() external view returns (uint256);
    function firstRewardedEpoch() external view returns (uint256);
    function agentEpochUsage(uint256 epoch, uint256 agentId) external view returns (SellerUsage memory);
    function totalSellerPointsByEpoch(uint256 epoch) external view returns (uint256);
}

interface IStakeBackedPolicyRegistry {
    function isPolicyRegistered(address policy) external view returns (bool);
}

/// @title AntseedStakeBackedUsagePolicy
/// @notice Rewards a seller pool for the usage its committed stake can back, instead of for usage
///         multiplied by stake.
///
///         Without this policy a pool's reward weight is `usage x pool power`, and pool power is
///         staked ANTS x lock epochs remaining. The factors substitute for each other: a lot of
///         usage makes up for little stake, and a long lock makes up for little capital. With it:
///
///         1. A pool is rewarded for at most `capacity x committed stake` points per epoch. Usage
///            above that still settles in USDC; it earns no points.
///            - `capacity` is `capacityMultiple x` the network's rewarded points per committed
///              ANTS in the previous epoch, and never below `minCapacityPointsPerAnts`. It uses no
///              price: it follows what the network actually did.
///            - Committed stake is the ANTS active in the pool now that will still be locked
///              `commitmentEpochs` from now. A shorter lock counts for nothing, a longer one adds
///              nothing, and adding stake to a pool can never lower the figure.
///
///         2. Every pool gets the same weight, so reward weight is the rewarded usage itself.
///            Stakers inside a pool still share by their position weights.
///
///         Capacity is linear in stake, so splitting a stake across pools gains nothing, and a
///         party holding a fraction `f` of the network's committed stake can be rewarded for at
///         most about `capacityMultiple x f` of the network's usage, however much usage it pays
///         itself. The bound stops holding once `capacityMultiple x f` reaches 1.
///
///         To install: register this contract as the LAST points modifier in
///         `AntseedPointsPolicyRegistry`, set it as `poolWeightPolicy` on `AntseedUsageAccounting`,
///         then enable it. Enabling reverts unless it is a registered points modifier, because the
///         flat weight without the capacity limit would reward usage with no stake behind it.
/// @dev Starts disabled. Every external read fails open (points returned unchanged): a reverting
///      modifier would otherwise zero rewards for the whole network.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, IAntseedPoolWeightPolicy, Ownable2Step {
    uint256 public constant BPS = 10_000;
    /// @notice The capacity multiple is bounded to [1x, 100x].
    uint256 public constant MIN_MULTIPLE_BPS = 10_000;
    uint256 public constant MAX_MULTIPLE_BPS = 1_000_000;
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: no lock runs this far past the current epoch.
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    /// @notice Weight returned for every pool while the policy is enabled.
    uint256 public constant FLAT_WEIGHT = 1e18;
    uint256 internal constant ONE_ANTS = 1e18;

    struct Config {
        bool enabled;
        /// @dev Capacity per ANTS = network points per committed ANTS last epoch x this / BPS.
        uint32 capacityMultipleBps;
        /// @dev Stake counts only if it stays locked at least this many epochs from now.
        uint16 commitmentEpochs;
        /// @dev Lowest capacity, in points per whole committed ANTS per epoch (1 point = 1
        ///      micro-USDC settled). Bootstraps an empty network and keeps a large idle stake from
        ///      diluting the network ratio.
        uint256 minCapacityPointsPerAnts;
    }

    IStakeBackedAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and this policy has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    Config public config;
    /// @notice Capacity per ANTS stored for an epoch by `checkpointCapacity`, plus one (0 = none).
    mapping(uint256 epoch => uint256 capacityPlusOne) public capacityCheckpoint;

    event ConfigSet(
        bool enabled, uint32 capacityMultipleBps, uint16 commitmentEpochs, uint256 minCapacityPointsPerAnts
    );
    event CapacityCheckpointed(uint256 indexed epoch, uint256 capacityPointsPerAnts);

    error InvalidAddress();
    error InvalidValue();
    error NotRegisteredAsPointsModifier();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IStakeBackedAccounting(usageAccounting_);
        firstRewardedEpoch = IStakeBackedAccounting(usageAccounting_).firstRewardedEpoch();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    function setConfig(Config calldata c) external onlyOwner {
        if (c.capacityMultipleBps < MIN_MULTIPLE_BPS || c.capacityMultipleBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (c.commitmentEpochs >= MAX_STAKE_EPOCHS) revert InvalidValue();
        if (c.enabled) {
            // With no minimum, an empty network would have zero capacity and never leave it.
            if (c.minCapacityPointsPerAnts == 0) revert InvalidValue();
            address registry = usageAccounting.pointsPolicy();
            if (registry.code.length == 0 || !IStakeBackedPolicyRegistry(registry).isPolicyRegistered(address(this))) {
                revert NotRegisteredAsPointsModifier();
            }
        }
        config = c;
        // A capacity stored for this epoch was computed with the old parameters.
        delete capacityCheckpoint[_epoch(usageAccounting)];
        emit ConfigSet(c.enabled, c.capacityMultipleBps, c.commitmentEpochs, c.minCapacityPointsPerAnts);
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
        if (!config.enabled) return (sellerPoints, buyerPoints);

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
        IStakeBackedAccounting accounting = usageAccounting;
        IStakeBackedPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        uint256 epoch = _epoch(accounting);
        Config memory c = config;

        used = accounting.agentEpochUsage(epoch, agentId).points;
        limit = Math.mulDiv(
            _committedStake(pools.poolActiveStakeAtEpoch(agentId, epoch), c.commitmentEpochs, pools, agentId, epoch),
            _capacity(accounting, pools, epoch, c),
            ONE_ANTS
        );
    }

    /// @notice Capacity for `epoch`, in points per whole committed ANTS.
    function capacityPointsPerAnts(uint256 epoch) external view returns (uint256) {
        IStakeBackedAccounting accounting = usageAccounting;
        return _capacity(accounting, accounting.sellerPools(), epoch, config);
    }

    /// @notice Committed stake of a pool in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        IStakeBackedPools pools = usageAccounting.sellerPools();
        return _committedStake(
            pools.poolActiveStakeAtEpoch(agentId, epoch), config.commitmentEpochs, pools, agentId, epoch
        );
    }

    /// @notice Store the current epoch's capacity so settlements read one slot instead of
    ///         recomputing it. Anyone can call this. `setConfig` clears the stored figure.
    function checkpointCapacity() external returns (uint256 capacity) {
        IStakeBackedAccounting accounting = usageAccounting;
        uint256 epoch = _epoch(accounting);
        capacity = _computeCapacity(accounting, accounting.sellerPools(), epoch, config);
        capacityCheckpoint[epoch] = capacity + 1;
        emit CapacityCheckpointed(epoch, capacity);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                             POOL WEIGHT
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256, uint256 poolPower) external view returns (uint256) {
        if (!config.enabled || poolPower == 0) return poolPower;
        return FLAT_WEIGHT;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                              INTERNALS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The epoch the accounting contract books usage under.
    function _epoch(IStakeBackedAccounting accounting) private view returns (uint256 epoch) {
        epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
    }

    function _capacity(IStakeBackedAccounting accounting, IStakeBackedPools pools, uint256 epoch, Config memory c)
        private
        view
        returns (uint256)
    {
        uint256 stored = capacityCheckpoint[epoch];
        if (stored != 0) return stored - 1;
        return _computeCapacity(accounting, pools, epoch, c);
    }

    /// @dev capacityMultiple x (network points last epoch / network committed stake last epoch),
    ///      floored at the configured minimum.
    function _computeCapacity(
        IStakeBackedAccounting accounting,
        IStakeBackedPools pools,
        uint256 epoch,
        Config memory c
    ) private view returns (uint256 capacity) {
        if (epoch != 0) {
            uint256 networkStake = pools.totalActiveStakeAtEpoch(epoch - 1);
            if (c.commitmentEpochs != 0) {
                uint256 later = pools.totalActiveStakeAtEpoch(epoch - 1 + c.commitmentEpochs);
                if (later < networkStake) networkStake = later;
            }
            if (networkStake != 0) {
                capacity = Math.mulDiv(
                    Math.mulDiv(accounting.totalSellerPointsByEpoch(epoch - 1), ONE_ANTS, networkStake),
                    c.capacityMultipleBps,
                    BPS
                );
            }
        }
        if (capacity < c.minCapacityPointsPerAnts) capacity = c.minCapacityPointsPerAnts;
    }

    /// @dev min(active now, active at epoch + commitmentEpochs). SellerPools answers the second
    ///      read from the lock schedule of today's positions, so it is the stake whose lock runs
    ///      at least that far. Both terms can only rise when stake is added, which keeps a third
    ///      party from lowering a pool's figure. The minimum with "active now" keeps stake that
    ///      has not activated yet from counting early.
    function _committedStake(
        uint256 activeNow,
        uint256 commitmentEpochs,
        IStakeBackedPools pools,
        uint256 agentId,
        uint256 epoch
    ) private view returns (uint256) {
        if (commitmentEpochs == 0 || activeNow == 0) return activeNow;
        uint256 later = pools.poolActiveStakeAtEpoch(agentId, epoch + commitmentEpochs);
        return later < activeNow ? later : activeNow;
    }
}
