// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";

/// @notice The points modifier of the verification registry: scales each settlement's seller and
///         buyer points by the multipliers `AntseedVerificationRegistry` combines from its modules.
///         It starts off (shadow mode): points pass unchanged while the registry's
///         `agentMultipliers` already shows what would apply. The registry call is not wrapped: a
///         failing module is already skipped there, and a settler that starves it of gas must get
///         zero points (the accounting's policy-failure path), never skip a penalty.
contract AntseedVerificationPointsPolicyV2 is IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;

    IAntseedVerificationRegistry public immutable verificationRegistry;
    /// @notice Maps sellers to agent ids.
    IAntseedSellerPools public immutable sellerPools;

    bool public policyActive;

    event PolicyActiveSet(bool active);

    error InvalidAddress();

    constructor(address verificationRegistry_, address sellerPools_, address initialOwner) Ownable(initialOwner) {
        if (verificationRegistry_.code.length == 0 || sellerPools_.code.length == 0) revert InvalidAddress();
        verificationRegistry = IAntseedVerificationRegistry(verificationRegistry_);
        sellerPools = IAntseedSellerPools(sellerPools_);
    }

    function setPolicyActive(bool active) external onlyOwner {
        policyActive = active;
        emit PolicyActiveSet(active);
    }

    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        override
        returns (uint256, uint256)
    {
        if (!policyActive || (sellerPoints == 0 && buyerPoints == 0)) return (sellerPoints, buyerPoints);
        uint256 agentId = _agentId(seller);
        if (agentId == 0) return (sellerPoints, buyerPoints);
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        if (sellerBps == BPS && buyerBps == BPS) return (sellerPoints, buyerPoints);
        return ((sellerPoints * sellerBps) / BPS, (buyerPoints * buyerBps) / BPS);
    }

    /// @dev The seller's agent id; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try sellerPools.agentIdForSeller(seller) returns (uint256 agentId) {
            return agentId;
        } catch {
            return 0;
        }
    }
}
