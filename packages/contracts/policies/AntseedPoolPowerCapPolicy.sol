// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

/// @title AntseedPoolPowerCapPolicy
/// @notice Caps how much pool power counts toward a pool's reward weight.
///
///         A seller pool's reward weight for an epoch is its usage multiplied by its pool power,
///         the sum of its positions' weights (weight amount x lock epochs remaining). This policy
///         counts a pool's power up to a ceiling and no further:
///
///             counted power = min(pool power, maxPoolStake x MAX_STAKE_EPOCHS)
///
///         So the strongest a pool can be is `maxPoolStake` of position weight at the longest lock.
///         Past that, more stake does not raise the pool's reward weight, so for a given usage mix
///         it does not raise the pool's share of the staker budget. Stakers share a pool's reward in
///         proportion to their raw position power, so stake above the cap splits the pool's share
///         across more ANTS and dilutes the pool's stakers. The staker budget itself still follows
///         total active stake, so above-cap stake can raise every pool's payout a little by raising
///         that budget. Buyers of a capped pool earn on the counted power too.
///
///         The owner can change the cap. A change applies from the next epoch, so every settlement
///         in an epoch is weighted against the same cap.
///
/// @dev    Called by `AntseedUsageAccounting` on every recorded settlement with the pool's power
///         for that epoch. One storage read, no external calls, cannot revert.
///         `minimumAccountedPoolPower` is still checked by the accounting contract on the uncapped
///         power. Only the current and next epochs are answered correctly: weights are booked at
///         settlement, so earlier epochs are never asked again.
///
///         A per-pool cap can be sidestepped by splitting stake and usage across more than one
///         pool. It bounds what a single pool can be worth; it does not tie pools to operators.
contract AntseedPoolPowerCapPolicy is IAntseedPoolWeightPolicy, Ownable2Step {
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: the longest lock, and the power per unit of
    ///         weight of a max-locked position. The integration tests check the two match.
    uint256 public constant MAX_STAKE_EPOCHS = 104;
    /// @notice Largest accepted cap. Keeps `usage points x cap power` far from overflowing.
    uint256 public constant MAX_POOL_STAKE_LIMIT = type(uint112).max;

    /// @notice Source of the current epoch, so a change is scheduled for the next one.
    IAntseedUsageAccounting public immutable usageAccounting;

    /// @dev One slot: the cap in force, a scheduled cap and the epoch it starts.
    struct Cap {
        uint112 maxPoolStake;
        uint112 nextMaxPoolStake;
        uint32 nextFromEpoch;
    }

    Cap private _cap;

    event MaxPoolStakeSet(uint256 maxPoolStake, uint256 fromEpoch);

    error InvalidValue();
    error InvalidAddress();

    /// @param usageAccounting_ The accounting contract that calls this policy.
    /// @param maxPoolStake_ Cap in force from deployment, in ANTS wei of position weight.
    /// @param initialOwner Can change the cap.
    constructor(address usageAccounting_, uint256 maxPoolStake_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_ == address(0)) revert InvalidAddress();
        _checkStake(maxPoolStake_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        _cap.maxPoolStake = uint112(maxPoolStake_);
        emit MaxPoolStakeSet(maxPoolStake_, IAntseedUsageAccounting(usageAccounting_).currentEpoch());
    }

    /// @notice Sets the cap from the next epoch. A second call in the same epoch replaces the first.
    function setMaxPoolStake(uint256 maxPoolStake_) external onlyOwner {
        _checkStake(maxPoolStake_);
        uint256 epoch = usageAccounting.currentEpoch();
        Cap memory cap = _cap;
        if (cap.nextFromEpoch != 0 && epoch >= cap.nextFromEpoch) cap.maxPoolStake = cap.nextMaxPoolStake;
        cap.nextMaxPoolStake = uint112(maxPoolStake_);
        cap.nextFromEpoch = uint32(epoch + 1);
        _cap = cap;
        emit MaxPoolStakeSet(maxPoolStake_, epoch + 1);
    }

    /// @notice The cap, in position weight at the longest lock, for `epoch`.
    function maxPoolStakeAt(uint256 epoch) public view returns (uint256) {
        Cap memory cap = _cap;
        return cap.nextFromEpoch != 0 && epoch >= cap.nextFromEpoch ? cap.nextMaxPoolStake : cap.maxPoolStake;
    }

    /// @notice The most pool power that counts in `epoch`.
    function maxPoolPowerAt(uint256 epoch) public view returns (uint256) {
        return maxPoolStakeAt(epoch) * MAX_STAKE_EPOCHS;
    }

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        uint256 maxPoolPower = maxPoolPowerAt(epoch);
        return poolPower < maxPoolPower ? poolPower : maxPoolPower;
    }

    function _checkStake(uint256 maxPoolStake_) private pure {
        if (maxPoolStake_ == 0 || maxPoolStake_ > MAX_POOL_STAKE_LIMIT) revert InvalidValue();
    }
}
