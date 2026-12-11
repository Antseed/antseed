// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice How far `AntseedVerificationPolicy` trusts a buyer settling with an agent. The policy
///         scales bonuses by the trust and blends the buyer's cap between the seller's cap
///         (untrusted) and the module effects' buyer cap (fully trusted).
interface IBuyerTrustModule {
    /// @notice Trust in `buyer` settling `settlementPoints` (raw) with `agentId`, in bps: 0 is an
    ///         untrusted (captive) buyer, who earns no bonus and shares the seller's cap; 10,000 a fully
    ///         trusted (diversified) one, who earns every bonus and gets the buyer cap. Values above
    ///         10,000 count as 10,000. Views pass 0 for `settlementPoints`.
    function buyerTrustBps(address buyer, uint256 agentId, uint256 settlementPoints) external view returns (uint16);
}
