// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IAntseedDeposits } from "../interfaces/IAntseedDeposits.sol";
import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { IReferrerGate } from "../interfaces/IReferrerGate.sol";

/**
 * @title AntseedReferralRegistry
 * @notice Binding ledger: each new buyer hot wallet is bound, at most once and
 *         forever, to one referrer payout address. Reward controllers read the
 *         binding; this contract holds no funds and knows nothing about
 *         channels or SpendingAuth.
 *
 *         Every bind carries the buyer's EIP-712 BindBuyer signature, so the
 *         buyer never pays gas. Who else must consent depends on the buyer's
 *         Deposits operator:
 *           - operator set: the operator submits (`bindByOperator`) or signs
 *             BindOperator (`bindWithSignatures`; an ERC-1271 smart-wallet
 *             operator such as a Safe or a Coinbase Smart Wallet signs too);
 *           - no operator yet (card, exchange or QR deposits swept by the
 *             relay): the buyer signature alone (`bindPreOperator`).
 *
 *         A buyer can only bind before its first channel opens (Deposits sets
 *         `firstChannelAt` on the first lock and never clears it), so a bound
 *         buyer has no spend before its bind epoch.
 *
 *         The referrer is a payout address, never a buyer hot wallet: an address
 *         with a Deposits operator or a first channel is refused.
 *
 *         Disqualification is sticky and keeps the referrer, so a disqualified
 *         buyer can never be bound again. It works while paused.
 */
contract AntseedReferralRegistry is IAntseedReferralRegistry, EIP712, Ownable2Step, Pausable {
    // ─── EIP-712 ─────────────────────────────────────────────────────
    bytes32 public constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");
    bytes32 public constant BIND_OPERATOR_TYPEHASH = keccak256(
        "BindOperator(address buyer,address operator,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)"
    );

    // ─── Collaborators ───────────────────────────────────────────────
    IAntseedDeposits public immutable deposits;
    /// @notice Only read for `currentEpoch()`.
    IAntseedEmissionsGate public immutable emissionsGate;

    // ─── Config ──────────────────────────────────────────────────────
    /// @notice Referrer eligibility policy; unset allows every referrer.
    IReferrerGate public referrerGate;
    /// @notice New buyers one referrer may bind per epoch; 0 (the default) = unlimited.
    /// @dev Off by default because it is griefable. The referrer does not sign a
    ///      bind and `bindPreOperator` needs no deposit, so anyone can fill a
    ///      public referral link's quota each epoch with throwaway buyer keys,
    ///      and a real buyer turned away who then opens a channel can never
    ///      bind. A Sybil referrer, meanwhile, just uses more referrer
    ///      addresses. Enable it only together with a referrer-consented bind
    ///      flow or an `IReferrerGate` that limits who can be named. The
    ///      economic limits live in `AntseedReferrals` (the per-epoch referrer
    ///      cap, the activation hurdles and the lifetime spend cap).
    uint256 public maxNewBuyersPerEpoch;
    mapping(address => bool) public disqualifiers;

    // ─── Bindings ────────────────────────────────────────────────────
    mapping(address buyer => Binding) private _bindings;
    /// @notice The buyer's Deposits operator when it bound (zero for a pre-operator bind).
    mapping(address buyer => address operator) public boundOperator;
    mapping(address buyer => uint256 nonce) public buyerNonces;
    mapping(address operator => uint256 nonce) public operatorNonces;
    /// @notice Binds counted against `maxNewBuyersPerEpoch`; only written while
    ///         the cap is on, so it starts at zero in the epoch the cap is enabled.
    mapping(uint256 epoch => mapping(address referrer => uint256 count)) public referrerEpochBindCount;
    /// @dev Append-only, so an off-chain prover can show it saw every bound buyer.
    address[] private _boundBuyers;

    constructor(address _deposits, address _emissionsGate) EIP712("AntseedReferralRegistry", "1") Ownable(msg.sender) {
        if (_deposits == address(0) || _deposits.code.length == 0) revert InvalidAddress();
        if (_emissionsGate == address(0) || _emissionsGate.code.length == 0) revert InvalidAddress();
        deposits = IAntseedDeposits(_deposits);
        emissionsGate = IAntseedEmissionsGate(_emissionsGate);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        BIND
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The buyer's operator submits the buyer's signed bind.
    function bindByOperator(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig
    ) external whenNotPaused {
        address op = deposits.getOperator(buyer);
        if (op == address(0) || msg.sender != op) revert NotAuthorized();
        _verifyBuyer(buyer, referrer, deadline, termsHash, buyerSig);
        _bind(buyer, op, referrer, termsHash);
    }

    /// @notice Anyone submits a bind signed by both the buyer and its operator.
    ///         The operator may be an EOA or an ERC-1271 contract wallet.
    function bindWithSignatures(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig,
        bytes calldata operatorSig
    ) external whenNotPaused {
        address op = deposits.getOperator(buyer);
        if (op == address(0)) revert OperatorNotSet();
        _verifyBuyer(buyer, referrer, deadline, termsHash, buyerSig);

        uint256 opNonce = operatorNonces[op];
        bytes32 structHash =
            keccak256(abi.encode(BIND_OPERATOR_TYPEHASH, buyer, op, referrer, opNonce, deadline, termsHash));
        if (!SignatureChecker.isValidSignatureNowCalldata(op, _hashTypedDataV4(structHash), operatorSig)) {
            revert InvalidSignature();
        }
        operatorNonces[op] = opNonce + 1;

        _bind(buyer, op, referrer, termsHash);
    }

    /// @notice Anyone submits the signed bind of a buyer that has no operator yet.
    function bindPreOperator(
        address buyer,
        address referrer,
        uint256 deadline,
        bytes32 termsHash,
        bytes calldata buyerSig
    ) external whenNotPaused {
        // Once an operator exists it must consent, through one of the other paths.
        if (deposits.getOperator(buyer) != address(0)) revert OperatorAlreadySet();
        _verifyBuyer(buyer, referrer, deadline, termsHash, buyerSig);
        _bind(buyer, address(0), referrer, termsHash);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        DISQUALIFY
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Mark a binding as disqualified. Sticky, idempotent, and never
    ///         clears the referrer, so the buyer cannot bind again.
    function disqualify(address buyer, uint8 reason) external {
        if (!disqualifiers[msg.sender] && msg.sender != owner()) revert NotAuthorized();
        if (reason == 0) revert InvalidValue();
        Binding storage binding = _bindings[buyer];
        address referrer = binding.referrer;
        if (referrer == address(0)) revert NotBound();
        if (binding.disqualified) return;

        binding.disqualified = true;
        binding.disqualifyReason = reason;
        emit BindingDisqualified(buyer, referrer, reason, msg.sender);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setDisqualifier(address disqualifier, bool allowed) external onlyOwner {
        if (disqualifier == address(0)) revert InvalidAddress();
        disqualifiers[disqualifier] = allowed;
        emit DisqualifierSet(disqualifier, allowed);
    }

    /// @notice Set the referrer eligibility policy; zero allows every referrer.
    function setReferrerGate(address gate) external onlyOwner {
        if (gate != address(0) && gate.code.length == 0) revert InvalidAddress();
        referrerGate = IReferrerGate(gate);
        emit ReferrerGateSet(gate);
    }

    /// @notice Set the per-referrer, per-epoch new buyer cap; 0 = unlimited.
    /// @dev Griefable on public referral links: see `maxNewBuyersPerEpoch`.
    function setMaxNewBuyersPerEpoch(uint256 cap) external onlyOwner {
        maxNewBuyersPerEpoch = cap;
        emit MaxNewBuyersPerEpochSet(cap);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function getBinding(address buyer) external view returns (Binding memory) {
        return _bindings[buyer];
    }

    function referrerOf(address buyer) external view returns (address) {
        return _bindings[buyer].referrer;
    }

    function isDisqualified(address buyer) external view returns (bool) {
        return _bindings[buyer].disqualified;
    }

    function boundBuyerCount() external view returns (uint256) {
        return _boundBuyers.length;
    }

    function boundBuyerAt(uint256 index) external view returns (address) {
        return _boundBuyers[index];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Runs first on every bind path, so an expired bind fails before any
    ///      signature recovery. Buyer hot wallets are EOAs, so ECDSA only.
    function _verifyBuyer(address buyer, address referrer, uint256 deadline, bytes32 termsHash, bytes calldata buyerSig)
        internal
        view
    {
        if (block.timestamp > deadline) revert SignatureExpired();
        bytes32 structHash =
            keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, buyerNonces[buyer], deadline, termsHash));
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(_hashTypedDataV4(structHash), buyerSig);
        if (err != ECDSA.RecoverError.NoError || recovered != buyer) revert InvalidSignature();
    }

    function _bind(address buyer, address op, address referrer, bytes32 termsHash) internal {
        if (buyer == address(0) || referrer == address(0)) revert InvalidAddress();
        if (referrer == buyer || referrer == op) revert SelfReferral();
        // A referrer with an operator or a channel is a buyer hot wallet, which never
        // receives rewards. A balance alone proves nothing: anyone can deposit for it.
        (,,, uint256 referrerFirstChannelAt, address referrerOp,) = deposits.buyers(referrer);
        if (referrerOp != address(0) || referrerFirstChannelAt != 0) revert ReferrerNotEligible();
        if (_bindings[buyer].referrer != address(0)) revert AlreadyBound();

        // Only a buyer that never opened a channel can bind, so it has no spend
        // before its bind epoch. A deposit alone does not count.
        (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
        if (firstChannelAt != 0) revert BuyerAlreadyActive();

        IReferrerGate gate = referrerGate;
        if (address(gate) != address(0) && !gate.isEligibleReferrer(referrer)) revert ReferrerNotEligible();

        uint256 epoch = emissionsGate.currentEpoch();
        uint256 cap = maxNewBuyersPerEpoch;
        if (cap != 0) {
            uint256 count = referrerEpochBindCount[epoch][referrer];
            if (count >= cap) revert ReferrerEpochCapExceeded();
            referrerEpochBindCount[epoch][referrer] = count + 1;
        }

        buyerNonces[buyer] += 1;
        _bindings[buyer] = Binding({
            referrer: referrer, boundAtEpoch: SafeCast.toUint64(epoch), disqualified: false, disqualifyReason: 0
        });
        boundOperator[buyer] = op;
        _boundBuyers.push(buyer);

        emit ReferralBound(buyer, op, referrer, epoch, termsHash);
    }
}
