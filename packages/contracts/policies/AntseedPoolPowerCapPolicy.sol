// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";

/// @title AntseedPoolPowerCapPolicy
/// @notice Caps how much pool power counts toward a pool's reward weight.
///
///         A pool's reward weight is its usage multiplied by its pool power (position weight x
///         lock epochs remaining). This policy counts pool power up to a ceiling:
///
///             counted power = min(pool power, maxPoolStake x MAX_STAKE_EPOCHS)
///
///         So the strongest a pool can be is `maxPoolStake` of position weight at the longest
///         lock. Past that, more stake does not raise the pool's reward weight, so for a given
///         usage mix it does not raise the pool's share of rewards. Stakers split the pool's share
///         by their raw position power, so stake above the cap dilutes them. The staker budget
///         still follows total active stake.
///
/// @dev    Set as `AntseedUsageAccounting.poolWeightPolicy`. The owner can change the cap; it
///         applies to the next settlement. A per-pool cap can be sidestepped by splitting stake
///         and usage across pools.
contract AntseedPoolPowerCapPolicy is IAntseedPoolWeightPolicy, Ownable2Step {
    /// @notice `AntseedSellerPools.MAX_STAKE_EPOCHS`, the longest lock.
    uint256 public constant MAX_STAKE_EPOCHS = 104;

    /// @notice The cap, in ANTS wei of position weight at the longest lock.
    uint256 public maxPoolStake;

    event MaxPoolStakeSet(uint256 maxPoolStake);

    error InvalidValue();

    constructor(uint256 maxPoolStake_, address initialOwner) Ownable(initialOwner) {
        _setMaxPoolStake(maxPoolStake_);
    }

    /// @notice Set the cap. It applies to the next settlement.
    function setMaxPoolStake(uint256 maxPoolStake_) external onlyOwner {
        _setMaxPoolStake(maxPoolStake_);
    }

    /// @notice The most pool power that counts.
    function maxPoolPower() public view returns (uint256) {
        return maxPoolStake * MAX_STAKE_EPOCHS;
    }

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256, uint256 poolPower) external view returns (uint256) {
        uint256 cap = maxPoolPower();
        return poolPower < cap ? poolPower : cap;
    }

    function _setMaxPoolStake(uint256 maxPoolStake_) private {
        // 128 bits keeps `usage points x cap` far from overflowing in the accounting contract.
        if (maxPoolStake_ == 0 || maxPoolStake_ > type(uint128).max) revert InvalidValue();
        maxPoolStake = maxPoolStake_;
        emit MaxPoolStakeSet(maxPoolStake_);
    }
}
