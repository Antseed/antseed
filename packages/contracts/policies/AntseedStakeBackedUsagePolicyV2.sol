// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedPointsPolicyRegistry } from "../interfaces/IAntseedPointsPolicyRegistry.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

/// @title AntseedStakeBackedUsagePolicyV2
/// @notice `AntseedStakeBackedUsagePolicy` with a flat buyer weight. It replaces that policy in
///         the points policy registry: register one of the two, never both.
///
///         The cap is the first version's. Each settlement earns seller points up to the room left
///         under the pool's cap, `pointsPerAnts x` its committed stake, scaled by what the
///         modifiers before this one do to the seller's points. Usage above the cap still settles
///         in USDC; it earns no seller points, and its buyer points are scaled by
///         `buyerBpsAboveCap`. Committed stake is the stake active in the pool in the current
///         epoch with more than `commitmentEpochs` epochs of lock left, as far as the pool's
///         totals can show it: from the pool's power P (stake x epochs left) and active stake S,
///         at least (P - S x commitmentEpochs) / (MAX_STAKE_EPOCHS - commitmentEpochs).
///
///         The flat buyer weight is new. The accounting multiplies both sides of a settlement by
///         one pool weight, so a buyer earns more for the same usage at a pool with more power.
///         With `buyerReferenceWeight` set to R, the cap is worked out first, on the points as
///         they arrive, exactly as the first version does. The buyer points B it leaves are then
///         lowered at a pool whose weight w is above R:
///
///             buyer points = floor(B x R / w)
///
///         The accounting books them with `w`, so the buyer's weight is `B x R` less a remainder
///         smaller than `w`: the same at every pool above the reference, up to that rounding. A
///         pool at or below the reference keeps its own weight. A buyer therefore keeps the flat
///         weight in full on usage under the pool's cap and `buyerBpsAboveCap` of it above,
///         whatever the pool's power. Seller points, the cap and pool weight do not depend on
///         the reference. With no reference set, the policy returns what the first version
///         returns for the same settings.
///
///         The cap is compared with the pool's booked points, which are the points after every
///         modifier, so the policy applies only while it is the LAST modifier in the
///         accounting's points policy registry, or the accounting has no points policy.
///         Anywhere else, or with `pointsPerAnts` at 0, it passes points through unchanged, flat
///         weight included; a wrong order never stops points.
///
/// @dev    Settings. `pointsPerAnts`, `buyerBpsAboveCap` and `commitmentEpochs` apply to the next
///         settlement; lowering a cap does not remove points already booked.
///         `buyerReferenceWeight` applies from the next settlement epoch. Usage settled before
///         the accounting's first rewarded epoch is all booked under that one epoch, so
///         settlements made under different references can share it; from then on an epoch's
///         buyers are weighted by one reference. The settings share one storage slot, which
///         limits `pointsPerAnts` to 64 bits, `commitmentEpochs` to 16 and a reference to a
///         whole number of ANTS x epochs in 48 bits; the first version accepts wider values.
///
///         Rounding. Each settlement rounds down on its own and no remainder is carried. Buyer
///         points are zero when `B x R < w`.
///
///         Epoch volume. Lowering buyer points lowers the epoch's total buyer points, which a
///         reward controller may read as usage volume. The total can still exceed the seller
///         total when buyers keep points above a cap; the reference puts no bound on it.
///
///         Pool weight. `w` is worked out again here from the accounting's pool weight policy,
///         when one is set, and the pool's power for the epoch the usage is booked under. That
///         policy must return the same weight to the accounting and to this contract for the
///         same pool, epoch and power: check it before registering this policy or setting a pool
///         weight policy beside it. It is not called when no buyer points are left to scale or
///         no reference is set. If it reverts for this contract, the pool's raw power is used in
///         its place, so the settlement keeps its seller points and its buyers are scaled by a
///         weight the accounting may not have booked with.
///
///         Stake. Stake figures are position weights, so a restaked reward's weight bonus
///         counts. Committed stake can still be withdrawn early, at the seller pools' early-exit
///         slash. Anyone staking a short lock in a pool can lower its figure, by at most
///         `commitmentEpochs / (MAX_STAKE_EPOCHS - commitmentEpochs)` of that stake. If an
///         earlier modifier's factor for a seller changes within an epoch, the cap follows it
///         for the rest of the epoch.
contract AntseedStakeBackedUsagePolicyV2 is IAntseedPointsModifier, Ownable2Step {
    /// @notice `commitmentEpochs` when the policy is deployed.
    uint256 public constant DEFAULT_COMMITMENT_EPOCHS = 10;
    uint256 internal constant ONE_ANTS = 1e18;
    uint256 internal constant BPS = 10_000;
    /// @dev The seller points run through the earlier modifiers to read their factor.
    uint256 internal constant FACTOR_UNIT = 1e18;

    IAntseedUsageAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    /// @dev Every setting, in one storage slot of its own. The buyer reference weight is kept in
    ///      whole ANTS x epochs, with a change that takes effect at `nextFromEpoch`.
    struct Settings {
        uint64 pointsPerAnts;
        uint16 buyerBpsAboveCap;
        uint16 commitmentEpochs;
        uint48 buyerReferenceAntsEpochs;
        uint48 nextBuyerReferenceAntsEpochs;
        uint32 nextFromEpoch;
    }

    Settings private _settings;

    event PointsPerAntsSet(uint256 pointsPerAnts);
    event BuyerBpsAboveCapSet(uint256 buyerBpsAboveCap);
    event CommitmentEpochsSet(uint256 commitmentEpochs);
    event BuyerReferenceWeightSet(uint256 buyerReferenceWeight, uint256 fromEpoch);

    error InvalidAddress();
    error InvalidPointsPerAnts();
    error InvalidBps();
    error InvalidCommitmentEpochs();
    error InvalidBuyerReferenceWeight();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        firstRewardedEpoch = IAntseedUsageAccounting(usageAccounting_).firstRewardedEpoch();
        _settings.commitmentEpochs = SafeCast.toUint16(DEFAULT_COMMITMENT_EPOCHS);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        SETTINGS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Points a pool can earn per whole committed ANTS per epoch. 0 turns the policy off.
    function pointsPerAnts() external view returns (uint256) {
        return _settings.pointsPerAnts;
    }

    /// @notice Share of buyer points kept above the pool's cap, in basis points. Seller points
    ///         above the cap are always 0.
    function buyerBpsAboveCap() external view returns (uint256) {
        return _settings.buyerBpsAboveCap;
    }

    /// @notice Stake must have more than this many epochs of lock left to count; 0 counts every
    ///         active stake by its lock. `setCommitmentEpochs` keeps it below the seller pools'
    ///         `MAX_STAKE_EPOCHS`; the default, and seller pools the accounting moves to later,
    ///         are not checked, and nothing counts while it is not below.
    function commitmentEpochs() external view returns (uint256) {
        return _settings.commitmentEpochs;
    }

    /// @notice The pool weight above which buyers are booked alike in `epoch`, in the units of
    ///         pool power (ANTS wei x epochs of lock left): the reference in effect, or the
    ///         scheduled one from the epoch it applies. 0 books buyers with each pool's own
    ///         weight.
    /// @dev    Only two references are kept, so this is not a historical lookup: once a later
    ///         change replaces a reference, earlier epochs read the newer one.
    ///         `BuyerReferenceWeightSet` events record every setting.
    function buyerReferenceWeight(uint256 epoch) external view returns (uint256) {
        return _referenceWeight(_settings, epoch);
    }

    /// @notice Set the rate, at most 64 bits. 0 turns the policy off, flat buyer weight included.
    ///         Applies to the next settlement.
    function setPointsPerAnts(uint256 pointsPerAnts_) external onlyOwner {
        if (pointsPerAnts_ > type(uint64).max) revert InvalidPointsPerAnts();
        _settings.pointsPerAnts = uint64(pointsPerAnts_);
        emit PointsPerAntsSet(pointsPerAnts_);
    }

    /// @notice Set the share of buyer points kept above the cap, at most 10,000 bps. Applies to
    ///         the next settlement.
    function setBuyerBpsAboveCap(uint256 buyerBpsAboveCap_) external onlyOwner {
        if (buyerBpsAboveCap_ > BPS) revert InvalidBps();
        _settings.buyerBpsAboveCap = uint16(buyerBpsAboveCap_);
        emit BuyerBpsAboveCapSet(buyerBpsAboveCap_);
    }

    /// @notice Set how many epochs of lock stake must have beyond to count, below the seller
    ///         pools' `MAX_STAKE_EPOCHS` and at most 16 bits. Applies to the next settlement.
    function setCommitmentEpochs(uint256 commitmentEpochs_) external onlyOwner {
        if (
            commitmentEpochs_ > type(uint16).max
                || commitmentEpochs_ >= usageAccounting.sellerPools().MAX_STAKE_EPOCHS()
        ) revert InvalidCommitmentEpochs();
        _settings.commitmentEpochs = uint16(commitmentEpochs_);
        emit CommitmentEpochsSet(commitmentEpochs_);
    }

    /// @notice Set the buyer reference weight, in the units of pool power: a whole number of
    ///         ANTS x epochs, such as the power of 5,000 ANTS at the longest lock. 0 books buyers
    ///         with each pool's own weight. It applies from the next settlement epoch; a second
    ///         change in the same epoch replaces the first.
    function setBuyerReferenceWeight(uint256 buyerReferenceWeight_) external onlyOwner {
        uint256 antsEpochs = buyerReferenceWeight_ / ONE_ANTS;
        if (buyerReferenceWeight_ % ONE_ANTS != 0 || antsEpochs > type(uint48).max) {
            revert InvalidBuyerReferenceWeight();
        }
        uint256 fromEpoch = usageAccounting.currentEpoch() + 1;
        // A change already in effect becomes the current reference; one still pending is replaced.
        Settings memory settings = _settings;
        if (fromEpoch > settings.nextFromEpoch) {
            settings.buyerReferenceAntsEpochs = settings.nextBuyerReferenceAntsEpochs;
        }
        settings.nextBuyerReferenceAntsEpochs = uint48(antsEpochs);
        settings.nextFromEpoch = SafeCast.toUint32(fromEpoch);
        _settings = settings;
        emit BuyerReferenceWeightSet(buyerReferenceWeight_, fromEpoch);
    }

    function _referenceWeight(Settings memory settings, uint256 epoch) private pure returns (uint256) {
        return uint256(
            epoch >= settings.nextFromEpoch ? settings.nextBuyerReferenceAntsEpochs : settings.buyerReferenceAntsEpochs
        ) * ONE_ANTS;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POINTS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32 channelId, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        Settings memory settings = _settings;
        if (settings.pointsPerAnts == 0) return (sellerPoints, buyerPoints);
        (uint256 earlierFactor, bool last) = _earlierFactor(channelId, buyer, seller);
        if (!last) return (sellerPoints, buyerPoints);
        // The probe uses invented amounts; if it zeroes what the real settlement did not, ignore it.
        if (earlierFactor == 0 && sellerPoints != 0) earlierFactor = FACTOR_UNIT;
        PoolSnapshot memory pool = _poolSnapshot(seller, settings, earlierFactor);

        // A buyer earns on at most the settlement's seller points, in full up to the cap.
        uint256 eligibleBuyerPoints = Math.min(buyerPoints, sellerPoints);
        uint256 cappedSellerPoints = Math.min(sellerPoints, Math.saturatingSub(pool.cap, pool.used));
        uint256 cappedBuyerPoints = eligibleBuyerPoints;
        if (eligibleBuyerPoints > cappedSellerPoints) {
            uint256 keptAboveCap = Math.mulDiv(eligibleBuyerPoints - cappedSellerPoints, settings.buyerBpsAboveCap, BPS);
            cappedBuyerPoints = cappedSellerPoints + keptAboveCap;
        }
        // The first version returns `cappedBuyerPoints`; the reference scales them after the cap.
        return (cappedSellerPoints, _flatBuyerPoints(pool, settings, cappedBuyerPoints));
    }

    /// @notice A quote of a seller pool's points cap for the current epoch, and the seller points
    ///         it has booked in it as the accounting records them. Before the first rewarded epoch,
    ///         usage is booked under that epoch, and the booked figure is read there. The quote
    ///         reads the earlier modifiers' factor for a settlement with no channel or buyer; the
    ///         cap enforced on a settlement uses that settlement's channel and buyer. While the
    ///         policy is off, or not the last modifier, it returns `(type(uint256).max, 0)`
    ///         without reading the ledger.
    function pointsCap(address seller) external view returns (uint256 cap, uint256 used) {
        Settings memory settings = _settings;
        if (settings.pointsPerAnts == 0) return (type(uint256).max, 0);
        (uint256 earlierFactor, bool last) = _earlierFactor(bytes32(0), address(0), seller);
        if (!last) return (type(uint256).max, 0);
        PoolSnapshot memory pool = _poolSnapshot(seller, settings, earlierFactor);
        return (pool.cap, pool.used);
    }

    /// @notice A pool's committed stake in `epoch`, in ANTS wei: the pool-wide lower bound the
    ///         cap is worked out from.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256 committed) {
        (committed,,) = _committedStake(usageAccounting.sellerPools(), agentId, epoch, _settings.commitmentEpochs);
    }

    /// @dev What one settlement reads about the seller's pool, so each figure is read once.
    struct PoolSnapshot {
        IAntseedUsageAccounting accounting;
        IAntseedSellerPools pools;
        uint256 agentId;
        /// The epoch the settlement happens in, and the one its usage is booked under.
        uint256 settlementEpoch;
        uint256 bookingEpoch;
        /// The pool's power in the settlement epoch, when the cap read it.
        uint256 settlementPower;
        bool settlementPowerRead;
        uint256 cap;
        uint256 used;
    }

    function _poolSnapshot(address seller, Settings memory settings, uint256 earlierFactor)
        private
        view
        returns (PoolSnapshot memory pool)
    {
        pool.accounting = usageAccounting;
        pool.pools = pool.accounting.sellerPools();
        pool.agentId = pool.pools.agentIdForSeller(seller);
        pool.settlementEpoch = pool.accounting.currentEpoch();
        pool.bookingEpoch = Math.max(pool.settlementEpoch, firstRewardedEpoch);
        uint256 committed;
        (committed, pool.settlementPower, pool.settlementPowerRead) =
            _committedStake(pool.pools, pool.agentId, pool.settlementEpoch, settings.commitmentEpochs);
        pool.cap = Math.mulDiv(committed, settings.pointsPerAnts, ONE_ANTS);
        pool.cap = Math.mulDiv(pool.cap, earlierFactor, FACTOR_UNIT);
        pool.used = pool.accounting.agentPoolPointsByEpoch(pool.bookingEpoch, pool.agentId);
    }

    /// @dev `buyerPoints` lowered so the accounting books them with at most the buyer reference
    ///      weight. The reference is the settlement epoch's; the pool weight is the one the
    ///      accounting books with, for the booking epoch.
    function _flatBuyerPoints(PoolSnapshot memory pool, Settings memory settings, uint256 buyerPoints)
        private
        view
        returns (uint256)
    {
        if (buyerPoints == 0) return 0;
        uint256 referenceWeight = _referenceWeight(settings, pool.settlementEpoch);
        if (referenceWeight == 0) return buyerPoints;
        uint256 poolWeight = pool.settlementPowerRead && pool.bookingEpoch == pool.settlementEpoch
            ? pool.settlementPower
            : pool.pools.poolWeightAtEpoch(pool.agentId, pool.bookingEpoch);
        IAntseedPoolWeightPolicy poolWeightPolicy = pool.accounting.poolWeightPolicy();
        if (address(poolWeightPolicy) != address(0)) {
            // The accounting has already read this weight and would have skipped the settlement had
            // the read failed there. A policy that fails for this caller only must not void the
            // seller's points too, so the pool's raw power stands in.
            try poolWeightPolicy.poolWeight(pool.agentId, pool.bookingEpoch, poolWeight) returns (
                uint256 countedWeight
            ) {
                poolWeight = countedWeight;
            } catch { }
        }
        if (poolWeight <= referenceWeight) return buyerPoints;
        return Math.mulDiv(buyerPoints, referenceWeight, poolWeight);
    }

    /// @dev Whether this policy is the last modifier in the accounting's points policy registry,
    ///      and the seller-side factor of the modifiers before it. The factor is a seller-only
    ///      probe, apart from the registry's real two-sided calculation: `FACTOR_UNIT` goes into
    ///      the first modifier as both seller and buyer points, and each later one receives the
    ///      previous seller output as both, with this settlement's channel, buyer and seller. A
    ///      modifier that reverts on these amounts counts as a factor of one, so it cannot void the
    ///      settlement. The earlier modifiers must scale points in proportion, as the verification
    ///      and wash-trading policies do: one that adds or removes a fixed amount is read as the
    ///      factor it applies to `FACTOR_UNIT`. With no points policy installed, this policy counts
    ///      as last with a factor of one.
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

    /// @dev The pool's committed stake in `epoch`, and its power there when it was read. The
    ///      power is at most `window` x the stake with that many epochs left or fewer, plus
    ///      MAX_STAKE_EPOCHS x the rest, which gives the bound. If the accounting moves to seller
    ///      pools whose MAX_STAKE_EPOCHS is not above the window, nothing counts and the power
    ///      is not read.
    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch, uint256 window)
        private
        view
        returns (uint256 committed, uint256 power, bool powerRead)
    {
        uint256 maxEpochs = pools.MAX_STAKE_EPOCHS();
        if (window >= maxEpochs) return (0, 0, false);
        power = pools.poolWeightAtEpoch(agentId, epoch);
        uint256 stake = pools.poolActiveStakeAtEpoch(agentId, epoch);
        committed = Math.saturatingSub(power, stake * window) / (maxEpochs - window);
        powerRead = true;
    }
}
