// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";

/// @title AntseedPoolPowerCapPolicy
/// @notice Caps how much pool power counts toward rewards.
///
///         A seller pool's reward weight for an epoch is its usage multiplied by its pool power,
///         and pool power is staked ANTS multiplied by lock epochs remaining. This policy counts
///         a pool's power up to `maxPoolPower` and no further:
///
///             counted power = min(pool power, maxPoolPower)
///             maxPoolPower  = maxPoolStake x MAX_STAKE_EPOCHS
///
///         So the strongest a pool can be is `maxPoolStake` ANTS at the longest lock. Past that,
///         more stake does not make the pool's usage worth more. Stakers share a pool's reward in
///         proportion to their raw position power, so stake above the cap splits the same reward
///         across more ANTS: it dilutes the pool's stakers instead of adding to it. Buyers of a
///         capped pool earn on the counted power too.
///
///         The cap is fixed at deployment. Changing it means deploying a new instance and pointing
///         `AntseedUsageAccounting.setPoolWeightPolicy` at it, which is visible on chain.
///
/// @dev    Called by `AntseedUsageAccounting` on every recorded settlement with the pool's power
///         for that epoch. One comparison against an immutable: no storage reads, no external
///         calls, cannot revert. `minimumAccountedPoolPower` is still checked by the accounting
///         contract on the uncapped power.
///
///         A per-pool cap can be sidestepped by splitting stake and usage across more than one
///         pool. It bounds what a single pool can be worth; it does not tie pools to operators.
contract AntseedPoolPowerCapPolicy is IAntseedPoolWeightPolicy {
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`: the longest lock, and the power per ANTS of a
    ///         max-locked position.
    uint256 public constant MAX_STAKE_EPOCHS = 104;

    /// @notice The stake, in ANTS wei, whose power at the longest lock is the cap.
    uint256 public immutable maxPoolStake;
    /// @notice The most pool power that counts: `maxPoolStake x MAX_STAKE_EPOCHS`.
    uint256 public immutable maxPoolPower;

    error InvalidValue();

    /// @param maxPoolStake_ Stake in ANTS wei. Must be non-zero and fit in 128 bits, which keeps
    ///        `usage points x maxPoolPower` far from overflowing in the accounting contract.
    constructor(uint256 maxPoolStake_) {
        if (maxPoolStake_ == 0 || maxPoolStake_ > type(uint128).max) revert InvalidValue();
        maxPoolStake = maxPoolStake_;
        maxPoolPower = maxPoolStake_ * MAX_STAKE_EPOCHS;
    }

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256, uint256 poolPower) external view returns (uint256) {
        return poolPower < maxPoolPower ? poolPower : maxPoolPower;
    }
}
