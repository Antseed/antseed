// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IBuyerTrustModule } from "../interfaces/IBuyerTrustModule.sol";

/// @notice Trusts a buyer by the share of its points (raw, never stake-weighted, so a whale pool
///         cannot buy diversity) spent with agents other than the one it settles with, counting the
///         settlement itself as spend with that agent: a fresh wallet with dust spent elsewhere is
///         not trusted on a large first settlement. Below `minExternalBps` of outside spend a buyer is
///         untrusted, from `fullExternalBps` on fully trusted, and in between trusted linearly. Equal
///         bounds make it binary; both 0 trust any buyer with outside spend. A buyer with no outside
///         spend is never trusted, and one whose history cannot be read reverts, which the policy
///         counts as untrusted.
contract AntseedBuyerDiversificationModule is IBuyerTrustModule, Ownable2Step {
    uint16 private constant BPS = 10_000;

    IAntseedUsageAccounting public immutable usageAccounting;

    uint16 public minExternalBps = 1_000;
    uint16 public fullExternalBps = 1_000;

    event ParamsSet(uint16 minExternalBps, uint16 fullExternalBps);

    error InvalidAddress();
    error InvalidValue();

    constructor(address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (usageAccounting_.code.length == 0) revert InvalidAddress();
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
    }

    function setParams(uint16 minExternalBps_, uint16 fullExternalBps_) external onlyOwner {
        if (minExternalBps_ > fullExternalBps_ || fullExternalBps_ > BPS) revert InvalidValue();
        minExternalBps = minExternalBps_;
        fullExternalBps = fullExternalBps_;
        emit ParamsSet(minExternalBps_, fullExternalBps_);
    }

    /// @inheritdoc IBuyerTrustModule
    function buyerTrustBps(address buyer, uint256 agentId, uint256 settlementPoints) external view returns (uint16) {
        uint256 total = usageAccounting.buyerUsageTotal(buyer).points;
        uint256 withAgent = usageAccounting.buyerAgentUsageTotal(buyer, agentId).points;
        if (total == 0 || withAgent >= total || settlementPoints > type(uint256).max - total) return 0;
        uint256 externalBps = Math.mulDiv(total - withAgent, BPS, total + settlementPoints);
        uint256 low = minExternalBps;
        uint256 full = fullExternalBps;
        if (externalBps >= full) return BPS;
        if (externalBps < low) return 0;
        return uint16(((externalBps - low) * BPS) / (full - low));
    }
}
