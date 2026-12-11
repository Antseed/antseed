// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedUsageAccounting } from "../../interfaces/IAntseedUsageAccounting.sol";

/// @notice Usage accounting reads used by activity audits, with settable values.
contract MockActivityAccounting {
    address public sellerPools;
    address public emissionsGate;
    bool public reverts;

    mapping(uint256 epoch => mapping(uint256 agentId => uint256 points)) private _agentEpochPoints;
    /// @dev Lifetime raw points, and stake-weighted points, per buyer and per (buyer, agent).
    mapping(address buyer => uint256 points) private _buyerTotal;
    mapping(address buyer => mapping(uint256 agentId => uint256 points)) private _buyerAgentTotal;
    mapping(address buyer => uint256 weighted) private _buyerWeightedTotal;
    mapping(address buyer => mapping(uint256 agentId => uint256 weighted)) private _buyerAgentWeightedTotal;
    mapping(uint256 epoch => mapping(address buyer => mapping(uint256 agentId => uint256 points))) private
        _buyerAgentEpoch;

    function setSellerPools(address pools) external {
        sellerPools = pools;
    }

    function setEmissionsGate(address gate) external {
        emissionsGate = gate;
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function setAgentEpochPoints(uint256 epoch, uint256 agentId, uint256 points) external {
        _agentEpochPoints[epoch][agentId] = points;
    }

    function addAgentEpochPoints(uint256 epoch, uint256 agentId, uint256 points) external {
        _agentEpochPoints[epoch][agentId] += points;
    }

    /// @notice Adds lifetime usage of `buyer` with `agentId` (and to the buyer's total), with raw and
    ///         weighted points alike: a seller whose pool weighs 1x.
    function addBuyerWeighted(address buyer, uint256 agentId, uint256 weighted) external {
        _addBuyerUsage(buyer, agentId, weighted, weighted);
    }

    /// @notice Adds lifetime usage of `buyer` with `agentId`: `points` raw (the spend) and `weighted`
    ///         after the seller's pool weight, which grows with its stake.
    function addBuyerUsage(address buyer, uint256 agentId, uint256 points, uint256 weighted) external {
        _addBuyerUsage(buyer, agentId, points, weighted);
    }

    function _addBuyerUsage(address buyer, uint256 agentId, uint256 points, uint256 weighted) private {
        _buyerTotal[buyer] += points;
        _buyerAgentTotal[buyer][agentId] += points;
        _buyerWeightedTotal[buyer] += weighted;
        _buyerAgentWeightedTotal[buyer][agentId] += weighted;
    }

    function setBuyerEpochPoints(uint256 epoch, address buyer, uint256 agentId, uint256 points) external {
        _buyerAgentEpoch[epoch][buyer][agentId] = points;
    }

    function agentEpochUsage(uint256 epoch, uint256 agentId)
        external
        view
        returns (IAntseedUsageAccounting.SellerUsage memory usage)
    {
        if (reverts) revert("accounting down");
        usage.points = _agentEpochPoints[epoch][agentId];
        usage.weightedPoints = usage.points;
    }

    function buyerUsageTotal(address buyer) external view returns (IAntseedUsageAccounting.BuyerUsage memory usage) {
        if (reverts) revert("accounting down");
        usage.points = _buyerTotal[buyer];
        usage.weightedPoints = _buyerWeightedTotal[buyer];
    }

    function buyerAgentUsageTotal(address buyer, uint256 agentId)
        external
        view
        returns (IAntseedUsageAccounting.BuyerUsage memory usage)
    {
        if (reverts) revert("accounting down");
        usage.points = _buyerAgentTotal[buyer][agentId];
        usage.weightedPoints = _buyerAgentWeightedTotal[buyer][agentId];
    }

    function buyerAgentEpochUsage(uint256 epoch, address buyer, uint256 agentId)
        external
        view
        returns (IAntseedUsageAccounting.BuyerUsage memory usage)
    {
        usage.points = _buyerAgentEpoch[epoch][buyer][agentId];
        usage.weightedPoints = usage.points;
    }
}

/// @notice Seller pools reads used by activity audits: active stake per agent and epoch, and the
///         seller-to-agent binding.
contract MockActivitySellerPools {
    mapping(uint256 agentId => mapping(uint256 epoch => uint256 stake)) private _stake;
    mapping(uint256 agentId => uint256 stake) private _flatStake;
    mapping(address seller => uint256 agentId) public agentIdForSeller;
    bool public reverts;

    function setStake(uint256 agentId, uint256 epoch, uint256 stake) external {
        _stake[agentId][epoch] = stake;
    }

    /// @notice Stake for every epoch without an explicit value.
    function setFlatStake(uint256 agentId, uint256 stake) external {
        _flatStake[agentId] = stake;
    }

    function setSeller(address seller, uint256 agentId) external {
        agentIdForSeller[seller] = agentId;
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) external view returns (uint256) {
        if (reverts) revert("pools down");
        uint256 stake = _stake[agentId][epoch];
        return stake != 0 ? stake : _flatStake[agentId];
    }
}

/// @notice `AntseedDeposits.buyers` with a settable first-channel time.
contract MockActivityDeposits {
    mapping(address buyer => uint256 firstChannelAt) public firstChannelAt;

    function setFirstChannelAt(address buyer, uint256 timestamp) external {
        firstChannelAt[buyer] = timestamp;
    }

    function buyers(address buyer) external view returns (uint256, uint256, uint256, uint256, address, uint256) {
        return (0, 0, 0, firstChannelAt[buyer], address(0), 0);
    }

    function uniqueSellersCharged(address) external pure returns (uint256) {
        return 0;
    }
}

/// @notice `AntseedChannels.channels` with settable channels.
contract MockActivityChannels {
    struct Channel {
        address buyer;
        address seller;
        uint128 settled;
        uint256 settledAt;
    }

    mapping(bytes32 channelId => Channel channel) private _channels;
    /// @dev 0 means the default: `Settled` (2) for a known channel.
    mapping(bytes32 channelId => uint8 status) private _status;

    function setStatus(bytes32 channelId, uint8 status) external {
        _status[channelId] = status;
    }

    function setChannel(bytes32 channelId, address buyer, address seller, uint128 settled, uint256 settledAt) external {
        _channels[channelId] = Channel(buyer, seller, settled, settledAt);
    }

    function channels(bytes32 channelId)
        external
        view
        returns (address, address, uint128, uint128, bytes32, uint256, uint256, uint256, uint8)
    {
        Channel memory c = _channels[channelId];
        uint8 status = _status[channelId] != 0 ? _status[channelId] : (c.buyer == address(0) ? 0 : 2);
        return (c.buyer, c.seller, c.settled, c.settled, bytes32(0), 0, c.settledAt, 0, status);
    }
}

/// @notice Chainlink-style block hash store: reverts for unknown blocks.
contract MockActivityBlockhashStore {
    mapping(uint256 blockNumber => bytes32 hash) private _hashes;

    function set(uint256 blockNumber, bytes32 hash) external {
        _hashes[blockNumber] = hash;
    }

    function getBlockhash(uint256 blockNumber) external view returns (bytes32) {
        bytes32 hash = _hashes[blockNumber];
        require(hash != bytes32(0), "blockhash not found in store");
        return hash;
    }

    function storeVerifyHeader(uint256, bytes calldata) external pure { }
}

/// @notice Stands in for the EIP-2935 history contract when etched at its address: 32-byte block
///         number in, 32-byte hash out, revert when unknown.
contract MockHistoryStorage {
    mapping(uint256 blockNumber => bytes32 hash) private _hashes;

    function set(uint256 blockNumber, bytes32 hash) external {
        _hashes[blockNumber] = hash;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length != 32) revert();
        bytes32 hash = _hashes[abi.decode(input, (uint256))];
        if (hash == bytes32(0)) revert();
        return abi.encode(hash);
    }
}
