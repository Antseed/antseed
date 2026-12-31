// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IAntseedDeposits } from "../interfaces/IAntseedDeposits.sol";
import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";

/**
 * @title AntseedReferralRegistry
 * @notice Binding ledger: each new buyer hot wallet is bound, at most once and
 *         forever, to one referrer address. Reward controllers read the
 *         binding; this contract holds no funds and knows nothing about
 *         channels or SpendingAuth.
 *
 *         Every bind carries the buyer's EIP-712 BindBuyer signature and can
 *         be submitted by anyone (such as a deposit relay), so the buyer never
 *         pays gas and binding can run in the background without an interactive
 *         operator signature.
 *
 *         A buyer can only bind before its first channel opens (Deposits sets
 *         `firstChannelAt` on the first lock and never clears it), so a bound
 *         buyer has no spend before its bind epoch.
 *
 *         Existing Antseed buyer wallets (`isBuyerWallet`) may act as
 *         referrers; the rewards controller routes their payouts to their
 *         Deposits operator rather than to the hot wallet itself. Self-referrals
 *         (buyer == referrer, either side operating the other, or both wallets
 *         sharing a non-zero Deposits operator) are refused at bind time.
 *
 *         Disqualification is sticky and keeps the referrer, so a disqualified
 *         buyer can never be bound again. Anyone can record a direct buyer-side
 *         self-referral (buyer's operator == referrer); other reasons are the
 *         owner's. Disqualification works while paused.
 */
contract AntseedReferralRegistry is IAntseedReferralRegistry, EIP712, Ownable2Step, Pausable {
    // ─── EIP-712 ─────────────────────────────────────────────────────
    bytes32 public constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");

    uint8 public constant REASON_SELF_REFERRAL = 1;

    // ─── Collaborators ───────────────────────────────────────────────
    IAntseedDeposits public immutable deposits;
    /// @notice Only read for `currentEpoch()`.
    IAntseedEmissionsGate public immutable emissionsGate;

    // ─── Bindings ────────────────────────────────────────────────────
    mapping(address buyer => Binding) private _bindings;

    constructor(address _deposits, address _emissionsGate) EIP712("AntseedReferralRegistry", "1") Ownable(msg.sender) {
        if (_deposits == address(0) || _deposits.code.length == 0) revert InvalidAddress();
        if (_emissionsGate == address(0) || _emissionsGate.code.length == 0) revert InvalidAddress();
        deposits = IAntseedDeposits(_deposits);
        emissionsGate = IAntseedEmissionsGate(_emissionsGate);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        BIND
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Permissionlessly submit a buyer's signed referral binding.
    function bind(address buyer, address referrer, uint256 deadline, bytes32 termsHash, bytes calldata buyerSig)
        external
        whenNotPaused
    {
        _verifyBuyer(buyer, referrer, deadline, termsHash, buyerSig);
        _bind(buyer, referrer, termsHash);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        DISQUALIFY
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Disqualify `buyer`'s binding if its operator is its referrer right now.
    ///         Anyone may call. Only the buyer's side can set that operator, so a referrer
    ///         cannot void the buyer's half this way.
    function enforceSelfReferral(address buyer) external returns (bool disqualified) {
        Binding storage binding = _bindings[buyer];
        address referrer = binding.referrer;
        if (referrer == address(0) || binding.disqualified || deposits.getOperator(buyer) != referrer) return false;
        _disqualify(buyer, binding, REASON_SELF_REFERRAL);
        return true;
    }

    /// @notice Mark a binding as disqualified. Sticky, idempotent, and never
    ///         clears the referrer, so the buyer cannot bind again.
    function disqualify(address buyer, uint8 reason) external onlyOwner {
        if (reason == 0) revert InvalidValue();
        Binding storage binding = _bindings[buyer];
        if (binding.referrer == address(0)) revert NotBound();
        if (!binding.disqualified) _disqualify(buyer, binding, reason);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Whether `account` is a known buyer wallet: it was bound here, ever had a
    ///         Deposits operator (setting one bumps the nonce, clearing it does not) or
    ///         opened a channel. Each needs the account's own signature and is permanent.
    ///         Such a wallet never receives rewards directly. A balance alone proves
    ///         nothing, because anyone can deposit for any address.
    function isBuyerWallet(address account) public view returns (bool) {
        (,,, uint256 firstChannelAt,, uint256 operatorNonce) = deposits.buyers(account);
        return _bindings[account].referrer != address(0) || operatorNonce != 0 || firstChannelAt != 0;
    }

    /// @notice The nonce `buyer` signs in BindBuyer: 0 until its one bind, then 1.
    function buyerNonces(address buyer) public view returns (uint256) {
        return _bindings[buyer].referrer == address(0) ? 0 : 1;
    }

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

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Runs first so an expired bind fails before any signature recovery.
    ///      Buyer hot wallets are EOAs, so ECDSA only.
    function _verifyBuyer(address buyer, address referrer, uint256 deadline, bytes32 termsHash, bytes calldata buyerSig)
        internal
        view
    {
        if (block.timestamp > deadline) revert SignatureExpired();
        bytes32 structHash =
            keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, buyerNonces(buyer), deadline, termsHash));
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(_hashTypedDataV4(structHash), buyerSig);
        if (err != ECDSA.RecoverError.NoError || recovered != buyer) revert InvalidSignature();
    }

    function _bind(address buyer, address referrer, bytes32 termsHash) internal {
        if (buyer == address(0) || referrer == address(0)) revert InvalidAddress();

        address buyerOp = deposits.getOperator(buyer);
        address referrerOp = deposits.getOperator(referrer);
        if (
            referrer == buyer || referrer == buyerOp || referrerOp == buyer
                || (buyerOp != address(0) && referrerOp == buyerOp)
        ) {
            revert SelfReferral();
        }
        if (_bindings[buyer].referrer != address(0)) revert AlreadyBound();

        // Only a buyer that never opened a channel can bind, so it has no spend
        // before its bind epoch. A deposit alone does not count.
        (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
        if (firstChannelAt != 0) revert BuyerAlreadyActive();

        uint256 epoch = emissionsGate.currentEpoch();
        _bindings[buyer] = Binding({
            referrer: referrer, boundAtEpoch: SafeCast.toUint64(epoch), disqualified: false, disqualifyReason: 0
        });

        emit ReferralBound(buyer, buyerOp, referrer, epoch, termsHash);
    }

    function _disqualify(address buyer, Binding storage binding, uint8 reason) internal {
        binding.disqualified = true;
        binding.disqualifyReason = reason;
        emit BindingDisqualified(buyer, binding.referrer, reason, msg.sender);
    }
}
