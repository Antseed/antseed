// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import { IAntseedUsageAccounting } from "../../interfaces/IAntseedUsageAccounting.sol";
import { IReferrerGate } from "../../interfaces/IReferrerGate.sol";

/// @notice The slice of AntseedDeposits the referral contracts read, with setters.
contract MockReferralDeposits {
    mapping(address => address) private _operators;
    mapping(address => uint256) private _firstChannelAt;
    mapping(address => uint256) public uniqueSellersCharged;

    function setOperator(address buyer, address operator) external {
        _operators[buyer] = operator;
    }

    function setFirstChannelAt(address buyer, uint256 timestamp) external {
        _firstChannelAt[buyer] = timestamp;
    }

    function setUniqueSellersCharged(address buyer, uint256 count) external {
        uniqueSellersCharged[buyer] = count;
    }

    function getOperator(address buyer) external view returns (address) {
        return _operators[buyer];
    }

    function buyers(address buyer)
        external
        view
        returns (uint256, uint256, uint256, uint256 firstChannelAt, address operator, uint256)
    {
        return (0, 0, 0, _firstChannelAt[buyer], _operators[buyer], 0);
    }
}

/// @notice The slice of AntseedUsageAccounting the referral controller reads.
///         `addUsage` keeps buyer points summing to the epoch total, as the real
///         ledger does.
contract MockReferralAccounting {
    mapping(uint256 => uint256) public totalBuyerPointsByEpoch;
    mapping(uint256 => mapping(address => uint256)) public buyerPointsByEpoch;
    mapping(uint256 => mapping(address => uint256)) public sellerAgentIdByEpoch;
    mapping(uint256 => mapping(address => mapping(uint256 => uint256))) private _buyerAgentPoints;

    function addUsage(uint256 epoch, address buyer, uint256 agentId, uint256 points) external {
        totalBuyerPointsByEpoch[epoch] += points;
        buyerPointsByEpoch[epoch][buyer] += points;
        _buyerAgentPoints[epoch][buyer][agentId] += points;
    }

    /// @dev Usage by buyers that are not bound to anyone: only the total moves.
    function addOtherUsage(uint256 epoch, uint256 points) external {
        totalBuyerPointsByEpoch[epoch] += points;
    }

    function setSellerAgent(uint256 epoch, address seller, uint256 agentId) external {
        sellerAgentIdByEpoch[epoch][seller] = agentId;
    }

    function buyerAgentEpochUsage(uint256 epoch, address buyer, uint256 agentId)
        external
        view
        returns (IAntseedUsageAccounting.BuyerUsage memory usage)
    {
        usage.points = _buyerAgentPoints[epoch][buyer][agentId];
        usage.weightedPoints = usage.points;
    }
}

/// @notice Seller -> agent lookup standing in for the staking source.
contract MockReferralAgentLookup {
    mapping(address => uint256) public agentIdBySeller;

    function setAgent(address seller, uint256 agentId) external {
        agentIdBySeller[seller] = agentId;
    }

    function getAgentId(address seller) external view returns (uint256) {
        return agentIdBySeller[seller];
    }
}

contract AllowlistReferrerGate is IReferrerGate {
    mapping(address => bool) public allowed;

    function setAllowed(address referrer, bool value) external {
        allowed[referrer] = value;
    }

    function isEligibleReferrer(address referrer) external view returns (bool) {
        return allowed[referrer];
    }
}

/// @notice A minimal ERC-1271 smart wallet (a Safe or Coinbase Smart Wallet
///         stand-in): a signature is valid when its single owner key signed the hash.
contract MockERC1271Wallet is IERC1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == owner) return IERC1271.isValidSignature.selector;
        return 0xffffffff;
    }
}
