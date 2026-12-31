// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract MockLegacySellerStaking {
    mapping(address => uint256) public sellerAgentId;
    mapping(address => bool) public stakedAboveMin;

    function setAgent(address seller, uint256 agentId) external {
        sellerAgentId[seller] = agentId;
    }

    function setStakedAboveMin(address seller, bool value) external {
        stakedAboveMin[seller] = value;
    }

    function getAgentId(address seller) external view returns (uint256) {
        return sellerAgentId[seller];
    }

    function isStakedAboveMin(address seller) external view returns (bool) {
        return stakedAboveMin[seller];
    }
}
