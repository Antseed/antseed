// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedPointsModifier } from "../../interfaces/IAntseedPointsModifier.sol";

/// Returns set shares of the points it receives, in basis points, or reverts.
contract MockPointsModifier is IAntseedPointsModifier {
    uint256 internal immutable _sellerMultiplierBps;
    uint256 internal immutable _buyerMultiplierBps;
    bool internal immutable _reverts;

    constructor(uint256 sellerMultiplierBps, uint256 buyerMultiplierBps, bool reverts_) {
        _sellerMultiplierBps = sellerMultiplierBps;
        _buyerMultiplierBps = buyerMultiplierBps;
        _reverts = reverts_;
    }

    function points(bytes32, address, address, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256, uint256)
    {
        if (_reverts) revert("policy failure");
        return (sellerPoints * _sellerMultiplierBps / 10_000, buyerPoints * _buyerMultiplierBps / 10_000);
    }
}
