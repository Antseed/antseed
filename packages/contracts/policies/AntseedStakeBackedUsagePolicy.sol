// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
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
/// @notice Limits the usage a seller pool is rewarded for to what its committed stake can back,
///         and optionally to buyers that also use other sellers.
///
///         A pool's reward weight is `usage x pool power`, and pool power is staked ANTS x lock
///         epochs remaining. This policy leaves that weight as it is. Without a limit the two
///         factors substitute for each other: a lot of usage makes up for little stake. With it:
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
///            - The other points modifiers (verification, wash trading) keep their effect at
///              the limit: the limit is scaled by the multiplier they apply to the seller, so a
///              bonus raises it, a penalty lowers it and a zero stays zero.
///
///         2. Optional, off while `otherSellersMultipleBps` is 0: a buyer's rewarded points with
///            one pool may not exceed `otherSellersMultiple x` its rewarded points with all other
///            pools, plus `buyerFreePoints`. Both figures are lifetime totals from the accounting
///            contract, which counts rewarded points only. A buyer that uses a single seller
///            then earns the free allowance and no more; what it is rewarded for with one
///            seller grows with what it is rewarded for with the others. The free allowance
///            must be positive while the rule is on: it is what lets a new buyer earn its
///            first points.
///
///         Capacity is linear in stake, so splitting a stake across pools gains nothing. The
///         limit is an absolute number of points set from the previous epoch. While the
///         network's usage and stake hold steady and the minimum is not what sets capacity, a
///         pool holding a fraction `f` of the network's committed stake can have at most about
///         `capacityMultiple x f` of the network's usage rewarded, whatever its usage; in an
///         epoch where the rest of the network's usage falls, the same points are a larger
///         share. The estimate stops holding once `capacityMultiple x f` reaches 1. It
///         is a bound on rewarded usage: reward share is still that usage x pool power, so a
///         pool with more stake or a longer lock earns more per rewarded point, as it does
///         without this policy.
///
///         To install: register this contract as the LAST points modifier in
///         `AntseedPointsPolicyRegistry`, then enable it. Enabling reverts unless it is last,
///         and while another instance in the registry is enabled: to replace an instance,
///         disable the old one first.
///         The limit is taken on the points finally booked: it is scaled by every other
///         registered modifier, so one appended after this contract later keeps its effect too
///         and the rewarded total does not depend on how usage is split into settlements.
///         All settings apply at once.
/// @dev Starts disabled. If a lookup reverts, `points` returns the incoming points unchanged, so
///      a failing read cannot zero rewards for the network. Direct calls to the read helpers
///      can still revert.
///
///      Known limits:
///      - Stake figures are position weights. A restaked reward carries a weight bonus (5% at
///        the longest lock today, 20% at most), so it backs that much more usage than the same
///        ANTS staked directly. The network figure includes the same bonus.
///      - Positions are not matched one by one, so spare lock time on a long position can stand
///        behind a shorter one, in a pool and in the network total: a shorter lock counts for
///        nothing on its own and can count next to a longer one. The stake active later is a
///        live read that also includes stake scheduled to arrive, so a position moved between
///        pools can fill that figure in more than one pool in the same epoch. In every case a
///        pool's figure is at most its stake active now and at most the lock time of that
///        stake, so what this buys is a shorter lock on stake that is still staked and active.
///      - The pool limit is measured on seller points and the buyer rule on buyer points; one
///        settlement is cut to the smaller room on its larger side. Every current modifier
///        scales buyer and seller points together.
///      - The other modifiers' multiplier is read at each settlement, by sending a fixed number
///        of points through them, and applied to the whole epoch's limit. A multiplier that
///        changes mid-epoch therefore applies to usage already booked, and a modifier that is
///        not a plain multiplier is only approximated. Capacity follows the network's points
///        after those modifiers, and a seller whose multiplier is above the network's average
///        gets that much more than the estimate above.
///      - The buyer rule counts wallets and pools, not owners. Buyers that alternate between
///        two pools satisfy it, and the free allowance is per wallet per pool. It is a
///        balancing rule, not a proof that usage is independent, and it holds back rewards for
///        a buyer who uses a single seller.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;
    /// @notice The capacity multiple is bounded to [1x, 100x].
    uint256 public constant MIN_MULTIPLE_BPS = 10_000;
    uint256 public constant MAX_MULTIPLE_BPS = 1_000_000;
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: no lock runs this far past the current epoch.
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    /// @notice Upper bound for `minCapacityPointsPerAnts` and `buyerFreePoints`, which keeps the
    ///         limit arithmetic and the checkpoint encoding from overflowing.
    uint256 public constant MAX_POINTS = type(uint128).max;
    uint256 internal constant ONE_ANTS = 1e18;
    /// @dev Points sent through the other modifiers to measure the multiplier they apply.
    uint256 internal constant PROBE_POINTS = 1e18;

    struct Config {
        bool enabled;
        /// @dev Capacity per ANTS = network points per committed ANTS last epoch x this / BPS.
        uint32 capacityMultipleBps;
        /// @dev Stake counts only if it stays locked at least this many epochs from now.
        uint16 commitmentEpochs;
        /// @dev A buyer's rewarded points with one pool may not exceed this multiple (in bps,
        ///      at most 100x) of its rewarded points with all other pools. 0 turns the rule off.
        uint32 otherSellersMultipleBps;
        /// @dev Lowest capacity, in points per whole committed ANTS per epoch (1 point = 1
        ///      micro-USDC settled). Bootstraps an empty network and keeps a large idle stake from
        ///      diluting the network ratio.
        uint256 minCapacityPointsPerAnts;
        /// @dev Points a buyer can be rewarded for with one pool before the other-sellers rule
        ///      applies, over the buyer's lifetime with that pool. Must be positive while the
        ///      rule is on.
        uint256 buyerFreePoints;
    }

    IStakeBackedAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it, and this policy has to look at the same epoch.
    uint256 public immutable firstRewardedEpoch;

    Config private _config;
    /// @notice Capacity per ANTS stored for an epoch by `checkpointCapacity`, plus one (0 = none).
    mapping(uint256 epoch => uint256 capacityPlusOne) public capacityCheckpoint;

    event ConfigSet(
        bool enabled,
        uint32 capacityMultipleBps,
        uint16 commitmentEpochs,
        uint32 otherSellersMultipleBps,
        uint256 minCapacityPointsPerAnts,
        uint256 buyerFreePoints
    );
    event CapacityCheckpointed(uint256 indexed epoch, uint256 capacityPointsPerAnts);

    error InvalidAddress();
    error InvalidValue();
    error NotLastPointsModifier();
    error AnotherInstanceEnabled();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IStakeBackedAccounting(usageAccounting_);
        firstRewardedEpoch = IStakeBackedAccounting(usageAccounting_).firstRewardedEpoch();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                            CONFIGURATION
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Set the settings. They apply to the next settlement.
    function setConfig(Config calldata c) external onlyOwner {
        if (c.capacityMultipleBps < MIN_MULTIPLE_BPS || c.capacityMultipleBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (c.commitmentEpochs >= MAX_STAKE_EPOCHS) revert InvalidValue();
        if (c.otherSellersMultipleBps > MAX_MULTIPLE_BPS) revert InvalidValue();
        if (c.minCapacityPointsPerAnts > MAX_POINTS || c.buyerFreePoints > MAX_POINTS) revert InvalidValue();
        // With no minimum, an empty network would have zero capacity and never leave it.
        if (c.enabled && c.minCapacityPointsPerAnts == 0) revert InvalidValue();
        // Only rewarded points count as usage with other sellers, so with no free allowance a
        // new buyer could never earn its first point anywhere.
        if (c.otherSellersMultipleBps != 0 && c.buyerFreePoints == 0) revert InvalidValue();
        if (c.enabled && !isLastPointsModifier()) revert NotLastPointsModifier();
        // Two enabled instances would each send points through the other to measure it.
        if (c.enabled && _anotherInstanceEnabled()) revert AnotherInstanceEnabled();
        _config = c;
        // A capacity stored for this epoch was computed with the old parameters.
        delete capacityCheckpoint[_epoch(usageAccounting)];
        emit ConfigSet(
            c.enabled,
            c.capacityMultipleBps,
            c.commitmentEpochs,
            c.otherSellersMultipleBps,
            c.minCapacityPointsPerAnts,
            c.buyerFreePoints
        );
    }

    function config() external view returns (Config memory) {
        return _config;
    }

    /// @notice Whether this instance is enabled. Another instance reads it before it enables:
    ///         only one may be enabled in a registry at a time.
    function stakeBackedUsageEnabled() external view returns (bool) {
        return _config.enabled;
    }

    /// @notice Whether this contract is the last modifier in the accounting contract's points
    ///         registry.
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

        uint256 room;
        try this.rewardRoom(channelId, buyer, seller) returns (uint256 room_) {
            room = room_;
        } catch {
            return (sellerPoints, buyerPoints);
        }

        // Both sides shrink by the same ratio, sized on the larger side so neither exceeds the room left.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis <= room) return (sellerPoints, buyerPoints);
        if (room == 0) return (0, 0);
        return (Math.mulDiv(sellerPoints, room, basis), Math.mulDiv(buyerPoints, room, basis));
    }

    /// @notice Points this settlement can still be rewarded for, measured where this contract
    ///         sits in the registry: the smaller of what is left of the pool's limit and what is
    ///         left for this buyer with this pool. `type(uint256).max` while the policy is off.
    ///         Reverts if an underlying read reverts; `points` treats that as "no limit".
    function rewardRoom(bytes32 channelId, address buyer, address seller) external view returns (uint256 room) {
        Config storage c = _config;
        if (!c.enabled) return type(uint256).max;

        IStakeBackedAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        (uint256 limit, uint256 used) = _usageLimit(accounting, pools, agentId);

        // `used` and the buyer's totals are points as finally booked, after every modifier. The
        // limit has to be on that scale too, or a pool at its limit would lose a bonus and
        // shrug off a penalty.
        uint256 before = PROBE_POINTS;
        uint256 all = PROBE_POINTS;
        try this.otherModifiersMultipliers(channelId, buyer, seller) returns (uint256 before_, uint256 all_) {
            (before, all) = (before_, all_);
        } catch {
            // The other modifiers cannot be read: keep the limit unscaled.
        }
        // Zeroed before this contract: nothing arrives. Zeroed after it: nothing is booked.
        if (before == 0) return 0;
        if (all == 0) return type(uint256).max;

        room = Math.saturatingSub(Math.mulDiv(limit, all, PROBE_POINTS), used);
        if (room != 0) room = Math.min(room, _buyerRoom(accounting, buyer, agentId));
        // Back from booked points to the points this contract is handed, which the modifiers
        // after it still scale by `all / before`.
        if (all != before && room != type(uint256).max) room = Math.mulDiv(room, before, all);
    }

    /// @notice A seller pool's rewarded-points limit for the current epoch, before the other
    ///         modifiers' multiplier, and the seller points it has used. The limit is
    ///         `type(uint256).max` while the policy is off.
    function usageLimit(address seller) external view returns (uint256 limit, uint256 used) {
        if (!_config.enabled) return (type(uint256).max, 0);
        IStakeBackedAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        return _usageLimit(accounting, pools, pools.agentIdForSeller(seller));
    }

    /// @notice Points `buyer` can still be rewarded for with `seller`'s pool under the
    ///         other-sellers rule. `type(uint256).max` while the policy or the rule is off.
    function buyerRoom(address buyer, address seller) external view returns (uint256) {
        if (!_config.enabled) return type(uint256).max;
        IStakeBackedAccounting accounting = usageAccounting;
        return _buyerRoom(accounting, buyer, accounting.sellerPools().agentIdForSeller(seller));
    }

    /// @notice The multipliers the other registered points modifiers apply to `seller` on this
    ///         settlement, scaled by 1e18: `before` from the ones registered before this
    ///         contract, `all` from every one of them. Both are 1e18 when this contract is the
    ///         only modifier or the accounting contract has no registry.
    function otherModifiersMultipliers(bytes32 channelId, address buyer, address seller)
        external
        view
        returns (uint256 before, uint256 all)
    {
        before = PROBE_POINTS;
        all = PROBE_POINTS;
        address registry = usageAccounting.pointsPolicy();
        if (registry.code.length == 0) return (before, all);

        // Same walk as the registry's own, skipping this contract.
        uint256 buyerPoints = PROBE_POINTS;
        bool passedSelf;
        uint256 count = IStakeBackedPolicyRegistry(registry).policyCount();
        for (uint256 index = 0; index < count; ++index) {
            address modifier_ = IStakeBackedPolicyRegistry(registry).policyAt(index);
            if (modifier_ == address(this)) {
                passedSelf = true;
                continue;
            }
            (uint256 nextSellerPoints, uint256 nextBuyerPoints) =
                IAntseedPointsModifier(modifier_).points(channelId, buyer, seller, all, buyerPoints);
            if (buyerPoints != 0) buyerPoints = nextBuyerPoints;
            all = nextSellerPoints;
            if (!passedSelf) before = all;
            if (all == 0) break;
        }
    }

    /// @notice Capacity for `epoch`, in points per whole committed ANTS.
    function capacityPointsPerAnts(uint256 epoch) external view returns (uint256) {
        IStakeBackedAccounting accounting = usageAccounting;
        return _capacity(accounting, accounting.sellerPools(), epoch);
    }

    /// @notice Committed stake of a pool in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch, _config.commitmentEpochs);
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
    //                              INTERNALS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The epoch the accounting contract books usage under.
    function _epoch(IStakeBackedAccounting accounting) private view returns (uint256 epoch) {
        epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
    }

    function _usageLimit(IStakeBackedAccounting accounting, IAntseedSellerPools pools, uint256 agentId)
        private
        view
        returns (uint256 limit, uint256 used)
    {
        uint256 epoch = _epoch(accounting);
        used = accounting.agentPoolPointsByEpoch(epoch, agentId);
        limit = Math.mulDiv(
            _committedStake(pools, agentId, epoch, _config.commitmentEpochs),
            _capacity(accounting, pools, epoch),
            ONE_ANTS
        );
    }

    /// @dev otherSellersMultiple x (the buyer's lifetime points with other pools) + the free
    ///      allowance, less its lifetime points with this pool. The accounting contract counts
    ///      rewarded points only, so usage this rule turned away does not count on either side.
    function _buyerRoom(IStakeBackedAccounting accounting, address buyer, uint256 agentId)
        private
        view
        returns (uint256)
    {
        Config storage c = _config;
        uint256 multiple = c.otherSellersMultipleBps;
        if (multiple == 0) return type(uint256).max;

        uint256 withPool = accounting.buyerAgentUsageTotal(buyer, agentId).points;
        uint256 withOthers = Math.saturatingSub(accounting.buyerUsageTotal(buyer).points, withPool);
        (bool fits, uint256 allowed) = Math.tryAdd(Math.mulDiv(withOthers, multiple, BPS), c.buyerFreePoints);
        if (!fits) return type(uint256).max;
        return Math.saturatingSub(allowed, withPool);
    }

    /// @dev Whether another modifier in the registry is an enabled instance of this contract.
    function _anotherInstanceEnabled() private view returns (bool) {
        IStakeBackedPolicyRegistry registry = IStakeBackedPolicyRegistry(usageAccounting.pointsPolicy());
        uint256 count = registry.policyCount();
        for (uint256 index = 0; index < count; ++index) {
            address modifier_ = registry.policyAt(index);
            if (modifier_ == address(this)) continue;
            (bool ok, bytes memory result) = modifier_.staticcall(abi.encodeCall(this.stakeBackedUsageEnabled, ()));
            if (ok && result.length == 32 && abi.decode(result, (uint256)) != 0) return true;
        }
        return false;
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
        Config storage c = _config;
        uint256 minCapacity = c.minCapacityPointsPerAnts;
        if (epoch == 0) return minCapacity;

        uint256 previousEpoch = epoch - 1;
        uint256 commitmentEpochs = c.commitmentEpochs;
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

        // The multiple is applied before the division, so a ratio below one point per ANTS is
        // not rounded away first.
        uint256 scaledPoints = accounting.totalSellerPointsByEpoch(previousEpoch) * c.capacityMultipleBps;
        return Math.max(Math.mulDiv(scaledPoints, ONE_ANTS, networkStake * BPS), minCapacity);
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
