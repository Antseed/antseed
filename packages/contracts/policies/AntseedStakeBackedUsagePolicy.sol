// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

/// @dev The accounting getters this policy reads that the shared interface does not declare.
interface IStakeBackedAccounting is IAntseedUsageAccounting {
    function sellerPools() external view returns (IAntseedSellerPools);
    function pointsPolicy() external view returns (address);
    function firstRewardedEpoch() external view returns (uint256);
}

interface IStakeBackedPolicyRegistry {
    function policyCount() external view returns (uint256);
    function policyAt(uint256 index) external view returns (address);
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
///            - Committed stake is the smallest of three pool totals: the stake active now, the
///              stake active `commitmentEpochs` from now, and the lock time behind the stake
///              active now (its power above one epoch per ANTS, divided by `commitmentEpochs`).
///              A pool whose every position is active and locked that far gets exactly its
///              stake. The third total keeps stake that has not activated yet from being counted
///              next to short stake that is about to expire. Adding stake to a pool can never
///              lower the figure.
///            - Modifiers that run before this one (verification, wash trading) keep their
///              effect at the limit: the limit is scaled by the multiplier they apply to the
///              seller, so a bonus raises it, a penalty lowers it and a zero stays zero.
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
///         then enable it. The flat weight without the capacity limit would reward usage with no
///         stake behind it, so enabling reverts unless this contract is the last modifier. If it
///         stops being the last modifier while the policy is on, `poolWeight` reverts and
///         accounting skips the usage record: that usage earns no points until the list is
///         fixed. To change the modifier list while the policy is on, do it in one transaction
///         that leaves this contract last.
///
///         Turning the policy on or off takes effect at the start of the next epoch. Flat
///         weights and pool-power weights are on different scales, and an epoch's rewards are
///         split by the sum of both, so one epoch must not hold a mix. The other three settings
///         apply at once.
/// @dev Starts disabled. If the usage-limit lookup reverts, `points` returns the incoming points
///      unchanged, so a failing read cannot zero rewards for the network. Direct calls to the
///      read helpers can still revert.
///
///      Known limits, all following from reading pool totals of the existing seller pools:
///      - Stake figures are position weights. A restaked reward carries a weight bonus (5% at
///        the longest lock today, 20% at most), so it backs that much more usage than the same
///        ANTS staked directly. The network figure includes the same bonus.
///      - Positions are not matched one by one, so spare lock time on a long position can stand
///        behind a shorter one, in a pool and in the network total. The figure never exceeds
///        the stake active now.
///      - The limit is measured on seller points. Every current modifier scales buyer and seller
///        points together; a modifier that zeroed only the seller side would leave that usage
///        uncounted against the limit.
///      - The earlier modifiers' multiplier is read at each settlement and applied to the whole
///        epoch's limit, so a multiplier that changes mid-epoch applies to usage already booked.
///        Capacity follows the network's points after those modifiers, and a seller whose
///        multiplier is above the network's average gets that much more than the bound above.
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
    /// @dev Points sent through the earlier modifiers to measure the multiplier they apply.
    uint256 internal constant PROBE_POINTS = 1e18;

    struct Config {
        /// @dev Applies from the next epoch when it differs from the current state.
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

    /// @dev `Config` plus the epoch its `enabled` flag applies from, in one slot with the flag.
    ///      Before `enabledFromEpoch` the policy is in the opposite state.
    struct Settings {
        bool enabled;
        uint64 enabledFromEpoch;
        uint32 capacityMultipleBps;
        uint16 commitmentEpochs;
        uint256 minCapacityPointsPerAnts;
    }

    IStakeBackedAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and this policy has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    Settings private _settings;
    /// @notice Capacity per ANTS stored for an epoch by `checkpointCapacity`, plus one (0 = none).
    mapping(uint256 epoch => uint256 capacityPlusOne) public capacityCheckpoint;

    event ConfigSet(
        bool enabled,
        uint256 enabledFromEpoch,
        uint32 capacityMultipleBps,
        uint16 commitmentEpochs,
        uint256 minCapacityPointsPerAnts
    );
    event CapacityCheckpointed(uint256 indexed epoch, uint256 capacityPointsPerAnts);

    error InvalidAddress();
    error InvalidValue();
    error NotLastPointsModifier();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IStakeBackedAccounting(usageAccounting_);
        firstRewardedEpoch = IStakeBackedAccounting(usageAccounting_).firstRewardedEpoch();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Set the four settings. A change to `enabled` applies from the next epoch; setting
    ///         it back within the same epoch cancels the change. The other three apply at once.
    function setConfig(Config calldata c) external onlyOwner {
        if (c.capacityMultipleBps < MIN_MULTIPLE_BPS || c.capacityMultipleBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (c.commitmentEpochs >= MAX_STAKE_EPOCHS) revert InvalidValue();
        uint256 epoch = _epoch(usageAccounting);
        bool enabledNow = enabledAt(epoch);
        // With no minimum, an empty network would have zero capacity and never leave it. The
        // minimum applies at once, so it is also needed while a turn-off is still pending.
        if ((c.enabled || enabledNow) && c.minCapacityPointsPerAnts == 0) revert InvalidValue();
        if (c.enabled && !isLastPointsModifier()) revert NotLastPointsModifier();
        uint256 fromEpoch = c.enabled == enabledNow ? epoch : epoch + 1;
        _settings = Settings({
            enabled: c.enabled,
            enabledFromEpoch: uint64(fromEpoch),
            capacityMultipleBps: c.capacityMultipleBps,
            commitmentEpochs: c.commitmentEpochs,
            minCapacityPointsPerAnts: c.minCapacityPointsPerAnts
        });
        // A capacity stored for this epoch was computed with the old parameters.
        delete capacityCheckpoint[epoch];
        emit ConfigSet(c.enabled, fromEpoch, c.capacityMultipleBps, c.commitmentEpochs, c.minCapacityPointsPerAnts);
    }

    /// @notice The settings as last set. `enabled` is the state from `enabledFromEpoch` on.
    function config() external view returns (Config memory) {
        Settings storage s = _settings;
        return Config(s.enabled, s.capacityMultipleBps, s.commitmentEpochs, s.minCapacityPointsPerAnts);
    }

    /// @notice The epoch from which `config().enabled` applies.
    function enabledFromEpoch() external view returns (uint256) {
        return _settings.enabledFromEpoch;
    }

    /// @notice Whether the policy is on for usage booked under `epoch`.
    function enabledAt(uint256 epoch) public view returns (bool) {
        Settings storage s = _settings;
        return epoch >= s.enabledFromEpoch ? s.enabled : !s.enabled;
    }

    /// @notice Whether this contract is the last modifier in the accounting contract's points
    ///         registry, so nothing runs after the capacity limit.
    function isLastPointsModifier() public view returns (bool) {
        address registry = usageAccounting.pointsPolicy();
        if (registry.code.length == 0) return false;
        uint256 count = IStakeBackedPolicyRegistry(registry).policyCount();
        return count != 0 && IStakeBackedPolicyRegistry(registry).policyAt(count - 1) == address(this);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                               POINTS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32 channelId, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (0, 0);

        uint256 limit;
        uint256 used;
        try this.usageLimit(seller) returns (uint256 limit_, uint256 used_) {
            (limit, used) = (limit_, used_);
        } catch {
            return (sellerPoints, buyerPoints);
        }
        if (limit == type(uint256).max) return (sellerPoints, buyerPoints);

        // The incoming points and `used` already carry the earlier modifiers' multiplier, so the
        // limit has to carry it too. Otherwise a pool at its limit would lose a bonus and
        // shrug off a penalty.
        try this.earlierModifiersMultiplier(channelId, buyer, seller) returns (uint256 multiplier) {
            limit = Math.mulDiv(limit, multiplier, PROBE_POINTS);
        } catch { }
        uint256 remaining = Math.saturatingSub(limit, used);

        // Both sides shrink by the same ratio, sized on the larger side so neither exceeds the room left.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis <= remaining) return (sellerPoints, buyerPoints);
        if (remaining == 0) return (0, 0);
        return (Math.mulDiv(sellerPoints, remaining, basis), Math.mulDiv(buyerPoints, remaining, basis));
    }

    /// @notice A seller pool's rewarded-points limit for the current epoch, before the earlier
    ///         modifiers' multiplier, and the seller points it has used. The limit is
    ///         `type(uint256).max` while the policy is off.
    ///         Reverts if an underlying read reverts; `points` treats that as "no limit".
    function usageLimit(address seller) external view returns (uint256 limit, uint256 used) {
        IStakeBackedAccounting accounting = usageAccounting;
        uint256 epoch = _epoch(accounting);
        if (!enabledAt(epoch)) return (type(uint256).max, 0);

        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        used = accounting.agentPoolPointsByEpoch(epoch, agentId);
        limit = Math.mulDiv(
            _committedStake(pools, agentId, epoch, _settings.commitmentEpochs),
            _capacity(accounting, pools, epoch),
            ONE_ANTS
        );
    }

    /// @notice The multiplier the points modifiers registered before this one apply to `seller`
    ///         on this settlement, scaled by 1e18. 1e18 when this contract is first or the
    ///         accounting contract has no registry.
    function earlierModifiersMultiplier(bytes32 channelId, address buyer, address seller)
        external
        view
        returns (uint256 sellerPoints)
    {
        sellerPoints = PROBE_POINTS;
        address registry = usageAccounting.pointsPolicy();
        if (registry.code.length == 0) return sellerPoints;

        // Same walk as the registry's own, stopping at this contract.
        uint256 buyerPoints = PROBE_POINTS;
        uint256 count = IStakeBackedPolicyRegistry(registry).policyCount();
        for (uint256 index = 0; index < count; ++index) {
            address modifier_ = IStakeBackedPolicyRegistry(registry).policyAt(index);
            if (modifier_ == address(this)) break;
            (uint256 nextSellerPoints, uint256 nextBuyerPoints) =
                IAntseedPointsModifier(modifier_).points(channelId, buyer, seller, sellerPoints, buyerPoints);
            if (buyerPoints != 0) buyerPoints = nextBuyerPoints;
            sellerPoints = nextSellerPoints;
            if (sellerPoints == 0) return 0;
        }
    }

    /// @notice Capacity for `epoch`, in points per whole committed ANTS.
    function capacityPointsPerAnts(uint256 epoch) external view returns (uint256) {
        IStakeBackedAccounting accounting = usageAccounting;
        return _capacity(accounting, accounting.sellerPools(), epoch);
    }

    /// @notice Committed stake of a pool in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch, _settings.commitmentEpochs);
    }

    /// @notice Store the capacity for the epoch accounting books usage under, so settlements
    ///         read one slot instead of recomputing it and every settlement after this call uses
    ///         the same figure. Anyone can call this. The first call in an epoch sets the figure
    ///         and later calls return it unchanged; only `setConfig` clears it.
    function checkpointCapacity() external returns (uint256 capacity) {
        IStakeBackedAccounting accounting = usageAccounting;
        uint256 epoch = _epoch(accounting);
        uint256 stored = capacityCheckpoint[epoch];
        if (stored != 0) return stored - 1;
        capacity = _computeCapacity(accounting, accounting.sellerPools(), epoch);
        capacityCheckpoint[epoch] = capacity + 1;
        emit CapacityCheckpointed(epoch, capacity);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                             POOL WEIGHT
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPoolWeightPolicy
    /// @dev Reverts while the policy is on and is not the last points modifier. Accounting then
    ///      skips the usage record, which keeps the epoch on one weight scale and never pays the
    ///      flat weight without the capacity limit behind it.
    function poolWeight(uint256, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        if (poolPower == 0 || !enabledAt(epoch)) return poolPower;
        if (!isLastPointsModifier()) revert NotLastPointsModifier();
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

    function _capacity(IStakeBackedAccounting accounting, IAntseedSellerPools pools, uint256 epoch)
        private
        view
        returns (uint256)
    {
        uint256 stored = capacityCheckpoint[epoch];
        if (stored != 0) return stored - 1;
        return _computeCapacity(accounting, pools, epoch);
    }

    /// @dev capacityMultiple x (network points last epoch / network committed stake last epoch),
    ///      floored at the configured minimum.
    ///
    ///      Network committed stake is the same three-total figure as a pool's, read from the
    ///      network totals for last epoch. The stake active `commitmentEpochs` later moves during
    ///      the epoch as stake is added or withdrawn, which is why `checkpointCapacity` stores
    ///      the result once.
    function _computeCapacity(IStakeBackedAccounting accounting, IAntseedSellerPools pools, uint256 epoch)
        private
        view
        returns (uint256)
    {
        Settings storage s = _settings;
        uint256 minCapacity = s.minCapacityPointsPerAnts;
        if (epoch == 0) return minCapacity;

        uint256 previousEpoch = epoch - 1;
        uint256 commitmentEpochs = s.commitmentEpochs;
        uint256 networkStake = pools.totalActiveStakeAtEpoch(previousEpoch);
        if (commitmentEpochs != 0 && networkStake != 0) {
            networkStake = _lockBacked(
                networkStake,
                pools.totalActiveStakeAtEpoch(previousEpoch + commitmentEpochs),
                pools.totalPowerWeightAtEpoch(previousEpoch),
                commitmentEpochs
            );
        }
        if (networkStake == 0) return minCapacity;

        // Points per ANTS round down before the multiple is applied.
        uint256 pointsPerAnts = Math.mulDiv(accounting.totalSellerPointsByEpoch(previousEpoch), ONE_ANTS, networkStake);
        return Math.max(Math.mulDiv(pointsPerAnts, s.capacityMultipleBps, BPS), minCapacity);
    }

    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch, uint256 commitmentEpochs)
        private
        view
        returns (uint256)
    {
        uint256 activeNow = pools.poolActiveStakeAtEpoch(agentId, epoch);
        if (commitmentEpochs == 0 || activeNow == 0) return activeNow;
        uint256 activeLater = pools.poolActiveStakeAtEpoch(agentId, epoch + commitmentEpochs);
        if (activeLater == 0) return 0;
        return _lockBacked(activeNow, activeLater, pools.poolWeightAtEpoch(agentId, epoch), commitmentEpochs);
    }

    /// @dev The smallest of three totals, each an upper bound on the stake that is both active
    ///      now and still locked `commitmentEpochs` from now:
    ///      - the stake active now;
    ///      - the stake active `commitmentEpochs` later, which also counts positions that have
    ///        not activated yet;
    ///      - (power now - stake now) / commitmentEpochs. Power is stake x lock epochs remaining
    ///        over the positions active now, and a committed position has more than
    ///        `commitmentEpochs` remaining, so it contributes at least its own amount here.
    ///        Positions that have not activated yet contribute nothing.
    ///      All three can only rise when stake is added, which keeps a third party from lowering
    ///      a pool's figure. The inputs are totals; individual positions are not matched.
    function _lockBacked(uint256 activeNow, uint256 activeLater, uint256 power, uint256 commitmentEpochs)
        private
        pure
        returns (uint256)
    {
        return Math.min(Math.min(activeNow, activeLater), Math.saturatingSub(power, activeNow) / commitmentEpochs);
    }
}
