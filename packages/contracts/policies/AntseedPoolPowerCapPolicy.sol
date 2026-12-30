// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { IAntseedPoolWeightPolicy } from "../interfaces/IAntseedPoolWeightPolicy.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";

/// @title AntseedPoolPowerCapPolicy
/// @notice Caps how much pool power counts toward a pool's reward weight, as a share of the
///         network's total pool power.
///
///         A pool's reward weight is its usage multiplied by its pool power. This policy counts
///         a pool's power up to the point where it would be `maxPoolShareBps` of the total:
///
///             others        = total pool power - this pool's power
///             counted power = min(pool power, others x share / (1 - share))
///
///         The ceiling depends only on the other pools' power, so stake added to a pool at the
///         ceiling does not raise it: it no longer raises the pool's reward weight, and stakers,
///         who split the pool's share by raw position power, are diluted. The ceiling moves with
///         the network, so it needs no retuning as total stake grows.
///
///         A share of 10,000 (100%) caps nothing. Deploy with it, install the policy at any time,
///         then switch the cap on with `setMaxPoolShareBps`, which applies from the next epoch, so
///         no epoch is weighted partly with and partly without the cap. Switch it off the same way.
///
/// @dev    Set as `AntseedUsageAccounting.poolWeightPolicy`. Pool power and total power for an
///         epoch are fixed when it starts, except that an early withdrawal removes its power in
///         the current epoch. A change to the share applies from the next epoch, so one epoch is
///         never weighted by two shares. A per-pool cap can be sidestepped by splitting stake and
///         usage across pools. `sellerPools` is fixed: if the accounting moves to other seller
///         pools, deploy a new policy for them.
contract AntseedPoolPowerCapPolicy is IAntseedPoolWeightPolicy, Ownable2Step {
    uint256 internal constant BPS = 10_000;

    IAntseedSellerPools public immutable sellerPools;

    /// @dev One storage slot: the share in effect, and a change that takes effect at `nextFromEpoch`.
    uint16 private _shareBps;
    uint16 private _nextShareBps;
    uint64 private _nextFromEpoch;

    event MaxPoolShareSet(uint256 maxPoolShareBps, uint256 fromEpoch);

    error InvalidAddress();
    error InvalidValue();

    constructor(address sellerPools_, uint256 maxPoolShareBps_, address initialOwner) Ownable(initialOwner) {
        if (sellerPools_.code.length == 0) revert InvalidAddress();
        _checkShare(maxPoolShareBps_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        _shareBps = uint16(maxPoolShareBps_);
        _nextShareBps = uint16(maxPoolShareBps_);
        emit MaxPoolShareSet(maxPoolShareBps_, 0);
    }

    /// @notice Set the share, from 1 to 10,000 basis points; 10,000 caps nothing. It applies from
    ///         the next epoch.
    function setMaxPoolShareBps(uint256 maxPoolShareBps_) external onlyOwner {
        _checkShare(maxPoolShareBps_);
        uint256 fromEpoch = sellerPools.currentEpoch() + 1;
        // A change already in effect becomes the current share; one still pending is replaced.
        if (fromEpoch > _nextFromEpoch) _shareBps = _nextShareBps;
        _nextShareBps = uint16(maxPoolShareBps_);
        _nextFromEpoch = uint64(fromEpoch);
        emit MaxPoolShareSet(maxPoolShareBps_, fromEpoch);
    }

    /// @notice The share for `epoch`, in basis points: the share in effect, or the scheduled one
    ///         from the epoch it applies.
    /// @dev    Only two shares are kept, so this is not a historical lookup: once a later change
    ///         replaces a share, earlier epochs read the newer one. `MaxPoolShareSet` events record
    ///         every setting.
    function maxPoolShareBps(uint256 epoch) public view returns (uint256) {
        return epoch >= _nextFromEpoch ? _nextShareBps : _shareBps;
    }

    /// @notice The ceiling on counted power for a pool with `poolPower` in `epoch`, before it is
    ///         clamped to `poolPower`, so it can exceed it. `poolWeight` returns the power that
    ///         actually counts.
    /// @dev    Returns `type(uint256).max` when the share is 10,000 or there is no other pool
    ///         power, so a pool alone is not capped. The result rounds down.
    function maxPoolPower(uint256 epoch, uint256 poolPower) public view returns (uint256) {
        uint256 share = maxPoolShareBps(epoch);
        if (share == BPS) return type(uint256).max;
        uint256 others = Math.saturatingSub(sellerPools.totalPowerWeightAtEpoch(epoch), poolPower);
        if (others == 0) return type(uint256).max;
        return Math.mulDiv(others, share, BPS - share);
    }

    /// @inheritdoc IAntseedPoolWeightPolicy
    function poolWeight(uint256, uint256 epoch, uint256 poolPower) external view returns (uint256) {
        return Math.min(poolPower, maxPoolPower(epoch, poolPower));
    }

    function _checkShare(uint256 shareBps) private pure {
        if (shareBps == 0 || shareBps > BPS) revert InvalidValue();
    }
}
