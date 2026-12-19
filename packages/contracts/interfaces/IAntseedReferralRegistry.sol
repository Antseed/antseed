// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedDeposits } from "./IAntseedDeposits.sol";
import { IAntseedEmissionsGate } from "./IAntseedEmissionsGate.sol";
import { IReferrerGate } from "./IReferrerGate.sol";

/// @notice Permanent buyer -> referrer bindings, written once per buyer before its first channel.
interface IAntseedReferralRegistry {
    /// @dev One storage slot: 20 + 8 + 1 + 1 bytes.
    struct Binding {
        address referrer;
        uint64 boundAtEpoch;
        bool disqualified;
        uint8 disqualifyReason;
    }

    event ReferralBound(
        address indexed buyer, address indexed operator, address indexed referrer, uint256 epoch, bytes32 termsHash
    );
    event BindingDisqualified(
        address indexed buyer, address indexed referrer, uint8 reason, address indexed disqualifier
    );
    event DisqualifierSet(address indexed disqualifier, bool allowed);
    event ReferrerGateSet(address indexed referrerGate);
    event MaxNewBuyersPerEpochSet(uint256 cap);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSignature();
    error SignatureExpired();
    error NotAuthorized();
    error OperatorNotSet();
    error OperatorAlreadySet();
    error SelfReferral();
    error AlreadyBound();
    error NotBound();
    error BuyerAlreadyActive();
    error ReferrerNotEligible();
    error ReferrerEpochCapExceeded();

    function deposits() external view returns (IAntseedDeposits);
    function emissionsGate() external view returns (IAntseedEmissionsGate);
    function referrerGate() external view returns (IReferrerGate);
    function maxNewBuyersPerEpoch() external view returns (uint256);
    function disqualifiers(address disqualifier) external view returns (bool);
    function boundOperator(address buyer) external view returns (address);
    function buyerNonces(address buyer) external view returns (uint256);
    function operatorNonces(address operator) external view returns (uint256);
    function referrerEpochBindCount(uint256 epoch, address referrer) external view returns (uint256);

    function bindByOperator(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig
    ) external;
    function bindWithSignatures(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig,
        bytes calldata operatorSig
    ) external;
    function bindPreOperator(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig
    ) external;

    function disqualify(address buyer, uint8 reason) external;

    function domainSeparator() external view returns (bytes32);
    function getBinding(address buyer) external view returns (Binding memory);
    function referrerOf(address buyer) external view returns (address);
    function isDisqualified(address buyer) external view returns (bool);
    function boundBuyerCount() external view returns (uint256);
    function boundBuyerAt(uint256 index) external view returns (address);
}
