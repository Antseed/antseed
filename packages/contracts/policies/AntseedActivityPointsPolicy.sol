// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedActivityStore } from "../interfaces/IAntseedActivityStore.sol";
import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";

interface IAntseedActivitySellerPoolsSource {
    function sellerPools() external view returns (IAntseedSellerPools);
}

/// @notice Activity points policy: scales seller and buyer points separately by the seller agent's
///         activity verdicts in `store` (an `AntseedActivityStore`).
///
///         Whether the buyer also spends at other sellers decides which buyer multiplier applies.
///         It is read from `usageAccounting` before the current settlement is accounted (the
///         registry runs before accounting writes), so it reflects only earlier settlements: the
///         buyer's lifetime weighted points exceed those it earned with this agent.
///
///         Starts inactive (shadow mode): points pass through unchanged until the owner calls
///         `setActive(true)`.
/// @dev A reverting points modifier zeroes every settlement in the registry chain, so every
///      external read falls back to returning points unchanged.
contract AntseedActivityPointsPolicy is IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;

    IAntseedActivityStore public immutable store;
    address public immutable usageAccounting;
    bool public active;

    event ActiveSet(bool active);

    error InvalidAddress();

    constructor(address store_, address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (store_.code.length == 0 || usageAccounting_.code.length == 0) revert InvalidAddress();
        store = IAntseedActivityStore(store_);
        usageAccounting = usageAccounting_;
    }

    function setActive(bool active_) external onlyOwner {
        active = active_;
        emit ActiveSet(active_);
    }

    function points(bytes32, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256 adjustedSellerPoints, uint256 adjustedBuyerPoints)
    {
        if (!active || (sellerPoints == 0 && buyerPoints == 0)) return (sellerPoints, buyerPoints);
        uint256 agentId = _agentId(seller);
        if (agentId == 0) return (sellerPoints, buyerPoints);
        // Clean sellers (no live GOOD or BAD module) skip the buyer usage reads.
        try store.agentModuleMask(agentId) returns (uint16 mask) {
            if (mask == 0) return (sellerPoints, buyerPoints);
        } catch {
            return (sellerPoints, buyerPoints);
        }
        (bool ok, bool external_) = _buyerHasExternalSpend(buyer, agentId);
        if (!ok) return (sellerPoints, buyerPoints);
        try store.activityMultiplierBps(agentId, external_) returns (uint16 sellerBps, uint16 buyerBps) {
            return (Math.mulDiv(sellerPoints, sellerBps, BPS), Math.mulDiv(buyerPoints, buyerBps, BPS));
        } catch {
            return (sellerPoints, buyerPoints);
        }
    }

    /// @notice Whether `buyer` has earlier weighted points with agents other than `agentId`.
    function buyerHasExternalSpend(address buyer, uint256 agentId) external view returns (bool) {
        (, bool external_) = _buyerHasExternalSpend(buyer, agentId);
        return external_;
    }

    function _buyerHasExternalSpend(address buyer, uint256 agentId) private view returns (bool ok, bool external_) {
        IAntseedUsageAccounting accounting = IAntseedUsageAccounting(usageAccounting);
        try accounting.buyerUsageTotal(buyer) returns (IAntseedUsageAccounting.BuyerUsage memory total) {
            try accounting.buyerAgentUsageTotal(buyer, agentId) returns (
                IAntseedUsageAccounting.BuyerUsage memory withAgent
            ) {
                return (true, total.weightedPoints > withAgent.weightedPoints);
            } catch {
                return (false, false);
            }
        } catch {
            return (false, false);
        }
    }

    /// @dev The seller's agent id; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try IAntseedActivitySellerPoolsSource(usageAccounting).sellerPools() returns (IAntseedSellerPools pools) {
            if (address(pools).code.length == 0) return 0;
            try pools.agentIdForSeller(seller) returns (uint256 agentId) {
                return agentId;
            } catch {
                return 0;
            }
        } catch {
            return 0;
        }
    }
}
