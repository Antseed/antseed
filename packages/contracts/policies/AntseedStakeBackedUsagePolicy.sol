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
    function firstRewardedEpoch() external view returns (uint256);
}

/// @title AntseedStakeBackedUsagePolicy
/// @notice Limits the usage a seller pool is rewarded for to what its committed stake backs.
///
///         A pool is rewarded for at most `pointsPerAnts x committed stake` points per epoch
///         (1 point = 1 micro-USDC settled). Usage above that still settles in USDC and earns no
///         points; once a pool reaches its limit, later settlements in the epoch earn nothing.
///
///         - `pointsPerAnts` is set by the owner.
///         - Committed stake is the smaller of the pool's stake active now and its stake active
///           `commitmentEpochs` from now, so short locks do not count.
///         - `maxCommittedStake` optionally caps the committed stake one pool counts, which makes
///           `maxCommittedStake x pointsPerAnts` the most usage any one pool is rewarded for.
///
///         Without the ceiling the limit is linear in stake, so splitting stake across pools gains
///         nothing. The ceiling is per pool, so splitting can get around it.
///
///         Register this contract as the LAST points modifier in `AntseedPointsPolicyRegistry`:
///         the limit is compared with the pool's booked points, which are the points after every
///         modifier, so it has to see the final figure. A bonus from an earlier modifier makes a
///         pool reach its limit on less usage; a penalty, on more.
///
/// @dev    Settings apply to the next settlement. Stake figures are position weights, so a
///         restaked reward's weight bonus counts. The stake active later also includes stake
///         scheduled to arrive, and positions are not matched one by one.
contract AntseedStakeBackedUsagePolicy is IAntseedPointsModifier, Ownable2Step {
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: the commitment must be shorter.
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    uint256 internal constant ONE_ANTS = 1e18;

    /// @dev One storage slot.
    struct Config {
        bool enabled;
        /// @dev Stake counts only if it is still active this many epochs from now.
        uint16 commitmentEpochs;
        /// @dev Most committed stake one pool counts, in ANTS wei. 0 = no ceiling.
        uint128 maxCommittedStake;
        /// @dev Points a pool can be rewarded for per whole committed ANTS per epoch.
        uint64 pointsPerAnts;
    }

    IStakeBackedAccounting public immutable usageAccounting;
    /// @dev Copied from the accounting contract, where it is immutable: usage before this epoch is
    ///      booked under it.
    uint256 public immutable firstRewardedEpoch;

    Config private _config;

    event ConfigSet(bool enabled, uint16 commitmentEpochs, uint128 maxCommittedStake, uint64 pointsPerAnts);

    error InvalidAddress();
    error InvalidValue();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IStakeBackedAccounting(usageAccounting_);
        firstRewardedEpoch = IStakeBackedAccounting(usageAccounting_).firstRewardedEpoch();
    }

    /// @notice Set the settings. They apply to the next settlement.
    function setConfig(Config calldata c) external onlyOwner {
        if (c.commitmentEpochs >= MAX_STAKE_EPOCHS) revert InvalidValue();
        // Enabled with no capacity would zero every pool's rewards.
        if (c.enabled && c.pointsPerAnts == 0) revert InvalidValue();
        _config = c;
        emit ConfigSet(c.enabled, c.commitmentEpochs, c.maxCommittedStake, c.pointsPerAnts);
    }

    function config() external view returns (Config memory) {
        return _config;
    }

    /// @inheritdoc IAntseedPointsModifier
    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (!_config.enabled) return (sellerPoints, buyerPoints);
        (uint256 limit, uint256 used) = usageLimit(seller);
        uint256 room = Math.saturatingSub(limit, used);
        // Both sides shrink by the same ratio, sized on the larger side.
        uint256 basis = sellerPoints > buyerPoints ? sellerPoints : buyerPoints;
        if (basis > room) {
            sellerPoints = Math.mulDiv(sellerPoints, room, basis);
            buyerPoints = Math.mulDiv(buyerPoints, room, basis);
        }
        // The limit is measured on booked seller points, so a settlement that books none would
        // never use up room: it earns no buyer points either.
        if (sellerPoints == 0) buyerPoints = 0;
        return (sellerPoints, buyerPoints);
    }

    /// @notice A seller pool's points limit for the current epoch and the points it has booked.
    ///         The limit is `type(uint256).max` while the policy is off.
    function usageLimit(address seller) public view returns (uint256 limit, uint256 used) {
        Config memory c = _config;
        if (!c.enabled) return (type(uint256).max, 0);
        IStakeBackedAccounting accounting = usageAccounting;
        IAntseedSellerPools pools = accounting.sellerPools();
        uint256 agentId = pools.agentIdForSeller(seller);
        uint256 epoch = accounting.currentEpoch();
        if (epoch < firstRewardedEpoch) epoch = firstRewardedEpoch;
        used = accounting.agentPoolPointsByEpoch(epoch, agentId);
        limit = Math.mulDiv(_committedStake(pools, agentId, epoch, c), c.pointsPerAnts, ONE_ANTS);
    }

    /// @notice Committed stake a pool counts in `epoch`, in ANTS wei.
    function committedStake(uint256 agentId, uint256 epoch) external view returns (uint256) {
        return _committedStake(usageAccounting.sellerPools(), agentId, epoch, _config);
    }

    function _committedStake(IAntseedSellerPools pools, uint256 agentId, uint256 epoch, Config memory c)
        private
        view
        returns (uint256 stake)
    {
        stake = pools.poolActiveStakeAtEpoch(agentId, epoch);
        if (stake != 0 && c.commitmentEpochs != 0) {
            stake = Math.min(stake, pools.poolActiveStakeAtEpoch(agentId, epoch + c.commitmentEpochs));
        }
        if (c.maxCommittedStake != 0 && stake > c.maxCommittedStake) stake = c.maxCommittedStake;
    }
}
