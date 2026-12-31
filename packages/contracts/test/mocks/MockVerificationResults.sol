// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationResults } from "../../interfaces/IAntseedVerificationResults.sol";

/// @dev Stand-in for the verification results layer: verified and DIFF service counts per agent,
///      with a switch to make `agentStatus` revert.
contract MockVerificationResults {
    mapping(uint256 => IAntseedVerificationResults.AgentStatus) private _status;
    bool public reverts;

    function set(uint256 agentId, uint16 verifiedCount, uint16 diffCount) external {
        _status[agentId] = IAntseedVerificationResults.AgentStatus(verifiedCount, diffCount);
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function agentStatus(uint256 agentId) external view returns (IAntseedVerificationResults.AgentStatus memory) {
        if (reverts) revert("score source down");
        return _status[agentId];
    }
}
