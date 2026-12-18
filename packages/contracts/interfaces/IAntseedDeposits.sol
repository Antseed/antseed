// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IAntseedDeposits {
    function usdc() external view returns (address);
    function deposit(address buyer, uint256 amount) external;
    function MIN_BUYER_DEPOSIT() external view returns (uint256);
    function getBuyerCreditLimit(address buyer) external view returns (uint256);
    function buyers(address buyer)
        external
        view
        returns (
            uint256 balance,
            uint256 reserved,
            uint256 lastActivityAt,
            uint256 firstChannelAt,
            address operator,
            uint256 operatorNonce
        );
    function getBuyerBalance(address buyer)
        external
        view
        returns (uint256 available, uint256 reserved, uint256 lastActivity);
    function lockForChannel(address buyer, uint256 amount) external;
    function chargeAndCreditPayouts(address buyer, address seller, uint256 amount, uint256 platformFee) external;
    function releaseLock(address buyer, uint256 amount) external;
    function getOperator(address buyer) external view returns (address);
    function getOperatorNonce(address buyer) external view returns (uint256);
    function setOperator(address buyer, address operator, uint256 nonce, bytes calldata buyerSig) external;
    function transferOperator(address buyer, address newOperator) external;
    function uniqueSellersCharged(address buyer) external view returns (uint256);
    function withdraw(address buyer, uint256 amount) external;
}
