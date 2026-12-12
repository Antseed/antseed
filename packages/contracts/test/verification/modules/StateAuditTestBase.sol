// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedStateAuditBase } from "../../../verification/base/AntseedStateAuditBase.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

/// @notice Fixtures for state audits: three other agents in good standing, buyers that spend only
///         at the audited agent or also at those others, and a staged, chunked, witnessed audit run.
abstract contract StateAuditTestBase is ActivityTestBase {
    uint256 internal constant NOW_EPOCH = 20;
    uint256 internal constant AUDITED = NOW_EPOCH - 1;
    uint256 internal constant AGENT = 7;
    uint256 internal constant OTHER_A = 101;
    uint256 internal constant OTHER_B = 102;
    uint256 internal constant OTHER_C = 103;

    address internal operator = address(0x0FE8);
    uint256 private _buyerSeq;

    function _setUpStateAudits() internal {
        _deployStack();
        _enterEpoch(NOW_EPOCH, 1_000);
        _addAuditor(operator, registry.ROLE_STATE_WITNESS());
        pools.setFlatStake(OTHER_A, 25_000e18);
        pools.setFlatStake(OTHER_B, 25_000e18);
        pools.setFlatStake(OTHER_C, 25_000e18);
        for (uint256 e; e <= NOW_EPOCH; ++e) {
            accounting.setAgentEpochPoints(e, OTHER_A, 1_000e6);
            accounting.setAgentEpochPoints(e, OTHER_B, 1_000e6);
            accounting.setAgentEpochPoints(e, OTHER_C, 1_000e6);
        }
    }

    /// @dev Fresh ascending buyer addresses.
    function _nextBuyer() internal returns (address) {
        return address(uint160(0x100000 + ++_buyerSeq));
    }

    /// @dev A buyer that spends only with `agentId`.
    function _captiveBuyer(uint256 epoch, uint256 agentId, uint256 points) internal returns (address buyer) {
        buyer = _nextBuyer();
        accounting.setBuyerEpochPoints(epoch, buyer, agentId, points);
        accounting.addBuyerWeighted(buyer, agentId, points);
    }

    /// @dev A buyer with `agentId` and the established others A and B, at the given per-epoch points.
    function _diversifiedBuyer(
        uint256 epoch,
        uint256 agentId,
        uint256 points,
        uint256 agentEpochPts,
        uint256 otherAPts,
        uint256 otherBPts
    ) internal returns (address buyer) {
        buyer = _nextBuyer();
        uint256 atAgent = agentEpochPts != 0 ? agentEpochPts : points;
        accounting.setBuyerEpochPoints(epoch, buyer, agentId, atAgent);
        if (otherAPts != 0) accounting.setBuyerEpochPoints(epoch, buyer, OTHER_A, otherAPts);
        if (otherBPts != 0) accounting.setBuyerEpochPoints(epoch, buyer, OTHER_B, otherBPts);
        accounting.addBuyerWeighted(buyer, agentId, atAgent);
        if (otherAPts != 0) accounting.addBuyerWeighted(buyer, OTHER_A, otherAPts);
        if (otherBPts != 0) accounting.addBuyerWeighted(buyer, OTHER_B, otherBPts);
    }

    function _noOthers(uint256 count) internal pure returns (uint256[][] memory) {
        return new uint256[][](count);
    }

    function _one(address buyer) internal pure returns (address[] memory buyers) {
        buyers = new address[](1);
        buyers[0] = buyer;
    }

    /// @dev Stages `epoch` for `agentId` as `stager` and adds `buyers` in chunks of `chunkSize`.
    function _stageAndWitness(
        AntseedStateAuditBase audits,
        address stager,
        uint256 epoch,
        uint256 agentId,
        address[] memory buyers,
        uint256[][] memory others,
        uint256 chunkSize
    ) internal returns (bytes32 subId) {
        vm.startPrank(stager);
        subId = audits.stageAudit(epoch, agentId);
        for (uint256 offset; offset < buyers.length; offset += chunkSize) {
            uint256 size = buyers.length - offset < chunkSize ? buyers.length - offset : chunkSize;
            address[] memory chunk = new address[](size);
            uint256[][] memory chunkOthers = new uint256[][](size);
            for (uint256 i; i < size; ++i) {
                chunk[i] = buyers[offset + i];
                chunkOthers[i] = others[offset + i];
            }
            audits.addWitnessChunk(subId, chunk, chunkOthers);
        }
        vm.stopPrank();
    }
}
