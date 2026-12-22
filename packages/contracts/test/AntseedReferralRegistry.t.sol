// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedDeposits } from "../payments/AntseedDeposits.sol";
import { AntseedReferralRegistry } from "../rewards/AntseedReferralRegistry.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { MockUSDC } from "./mocks/MockUSDC.sol";
import { AllowlistReferrerGate, MockERC1271Wallet } from "./mocks/MockReferralDeps.sol";
import { TypedDataSigner } from "./mocks/TypedDataSigner.sol";

contract AntseedReferralRegistryTest is TypedDataSigner {
    uint256 constant GATE_GENESIS = 1_775_728_461;
    uint256 constant EPOCH = 7 days;
    bytes32 constant TERMS = keccak256("referral-terms-v1");
    bytes32 constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");
    bytes32 constant BIND_OPERATOR_TYPEHASH = keccak256(
        "BindOperator(address buyer,address operator,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)"
    );

    MockUSDC usdc;
    AntseedRegistry antseedRegistry;
    AntseedDeposits deposits;
    AntseedEmissionsGate gate;
    AntseedReferralRegistry registry;

    uint256 constant BUYER_PK = 0xB0B1;
    uint256 constant OPERATOR_PK = 0x0F1;
    uint256 constant REFERRER_PK = 0x4EF;
    address buyer;
    address operator;
    address referrer;
    address relayer = address(0x4E1A7);

    function setUp() public {
        vm.warp(GATE_GENESIS + EPOCH * 4 + 1);
        buyer = vm.addr(BUYER_PK);
        operator = vm.addr(OPERATOR_PK);
        referrer = vm.addr(REFERRER_PK);

        usdc = new MockUSDC();
        antseedRegistry = new AntseedRegistry();
        deposits = new AntseedDeposits(address(usdc));
        deposits.setRegistry(address(antseedRegistry));
        // This test stands in for Channels, so it can open a buyer's first channel.
        antseedRegistry.setChannels(address(this));
        antseedRegistry.setProtocolReserve(address(0xFEE));

        gate = new AntseedEmissionsGate(address(0x7EA3), address(0x5E5E), 15_000, 15_000);
        registry = new AntseedReferralRegistry(address(deposits), address(gate));
    }

    // ─── Helpers ─────────────────────────────────────────────────────

    function _buyerSig(uint256 pk, address referrer_, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, vm.addr(pk), referrer_, nonce, deadline, TERMS));
        return _sign(pk, registry.domainSeparator(), structHash);
    }

    function _operatorSig(uint256 pk, address buyer_, address referrer_, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash =
            keccak256(abi.encode(BIND_OPERATOR_TYPEHASH, buyer_, vm.addr(pk), referrer_, nonce, deadline, TERMS));
        return _sign(pk, registry.domainSeparator(), structHash);
    }

    function _domainSeparator(uint256 chainId, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AntseedReferralRegistry"),
                keccak256("1"),
                chainId,
                verifyingContract
            )
        );
    }

    function _setOperator(uint256 buyerPk, address operator_) internal {
        address buyer_ = vm.addr(buyerPk);
        uint256 nonce = deposits.getOperatorNonce(buyer_);
        bytes32 structHash = keccak256(abi.encode(deposits.SET_OPERATOR_TYPEHASH(), operator_, nonce));
        deposits.setOperator(buyer_, operator_, nonce, _sign(buyerPk, deposits.domainSeparator(), structHash));
    }

    function _deposit(address buyer_, uint256 amount) internal {
        usdc.mint(address(this), amount);
        usdc.approve(address(deposits), amount);
        deposits.deposit(buyer_, amount);
    }

    function _deadline() internal view returns (uint256) {
        return block.timestamp + 1 hours;
    }

    function _bindPre(uint256 buyerPk, address referrer_) internal {
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(buyerPk, referrer_, registry.buyerNonces(vm.addr(buyerPk)), deadline);
        vm.prank(relayer);
        registry.bindPreOperator(vm.addr(buyerPk), referrer_, deadline, TERMS, sig);
    }

    function _warpEpoch(uint256 epoch) internal {
        vm.warp(GATE_GENESIS + EPOCH * epoch + 1);
    }

    // ─── Constructor & domain ────────────────────────────────────────

    function test_constructor_rejectsZeroOrCodelessCollaborators() public {
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        new AntseedReferralRegistry(address(0), address(gate));
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        new AntseedReferralRegistry(address(deposits), address(0));
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        new AntseedReferralRegistry(address(0xDEAD), address(gate));
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        new AntseedReferralRegistry(address(deposits), address(0xDEAD));
    }

    function test_domainSeparator_matchesEip712Domain() public view {
        assertEq(registry.domainSeparator(), _domainSeparator(block.chainid, address(registry)));
        assertEq(registry.BIND_BUYER_TYPEHASH(), BIND_BUYER_TYPEHASH);
        assertEq(registry.BIND_OPERATOR_TYPEHASH(), BIND_OPERATOR_TYPEHASH);
        assertEq(registry.maxNewBuyersPerEpoch(), 0);
        assertEq(address(registry.referrerGate()), address(0));
    }

    // ─── bindByOperator ──────────────────────────────────────────────

    function test_bindByOperator_bindsAndRecordsEverything() public {
        _setOperator(BUYER_PK, operator);
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());

        vm.expectEmit(true, true, true, true, address(registry));
        emit IAntseedReferralRegistry.ReferralBound(buyer, operator, referrer, 4, TERMS);
        vm.prank(operator);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);

        IAntseedReferralRegistry.Binding memory b = registry.getBinding(buyer);
        assertEq(b.referrer, referrer);
        assertEq(b.boundAtEpoch, 4);
        assertFalse(b.disqualified);
        assertEq(b.disqualifyReason, 0);
        assertEq(registry.referrerOf(buyer), referrer);
        assertEq(registry.boundOperator(buyer), operator);
        assertEq(registry.buyerNonces(buyer), 1);
        assertEq(registry.operatorNonces(operator), 0);
        // The velocity cap is off by default, so nothing is counted.
        assertEq(registry.referrerEpochBindCount(4, referrer), 0);
        assertEq(registry.boundBuyerCount(), 1);
        assertEq(registry.boundBuyerAt(0), buyer);
    }

    function test_bindByOperator_onlyTheBuyersOperator() public {
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        // No operator yet.
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);

        _setOperator(BUYER_PK, operator);
        vm.prank(relayer);
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    function test_bindByOperator_rejectsWrongSigner() public {
        _setOperator(BUYER_PK, operator);
        bytes memory sig = _buyerSig(OPERATOR_PK, referrer, 0, _deadline()); // operator signs as "buyer"
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    // ─── bindWithSignatures ──────────────────────────────────────────

    function test_bindWithSignatures_relayerSubmitsBothSignatures() public {
        _setOperator(BUYER_PK, operator);
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, deadline);

        vm.prank(relayer);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, opSig);

        assertEq(registry.referrerOf(buyer), referrer);
        assertEq(registry.boundOperator(buyer), operator);
        assertEq(registry.operatorNonces(operator), 1);
        assertEq(registry.buyerNonces(buyer), 1);
    }

    function test_bindWithSignatures_requiresOperator() public {
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.OperatorNotSet.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, opSig);
    }

    function test_bindWithSignatures_rejectsWrongOperatorSignerAndNonce() public {
        _setOperator(BUYER_PK, operator);
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);

        bytes memory strangerSig = _operatorSig(0x57A, buyer, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, strangerSig);

        bytes memory staleNonceSig = _operatorSig(OPERATOR_PK, buyer, referrer, 1, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, staleNonceSig);
    }

    function test_bindWithSignatures_buyerSignatureIsNotAnOperatorSignature() public {
        // Even when the buyer is its own operator, a BindBuyer signature does not
        // pass as BindOperator: the typehashes differ.
        _setOperator(BUYER_PK, buyer);
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, buyerSig);
    }

    function test_bindWithSignatures_operatorSignatureCannotBeReplayedForAnotherBuyer() public {
        uint256 otherPk = 0xB0B2;
        address other = vm.addr(otherPk);
        _setOperator(BUYER_PK, operator);
        _setOperator(otherPk, operator);
        uint256 deadline = _deadline();
        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, deadline);
        bytes memory otherSig = _buyerSig(otherPk, referrer, 0, deadline);

        // The operator nonce is still current, so only the buyer field can reject it.
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(other, referrer, deadline, TERMS, otherSig, opSig);

        // The same signature binds the buyer it names.
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, _buyerSig(BUYER_PK, referrer, 0, deadline), opSig);
        assertEq(registry.referrerOf(buyer), referrer);
    }

    // ─── bindWithSignatures: ERC-1271 smart-wallet operators ─────────

    function _smartWalletOperator() internal returns (MockERC1271Wallet wallet) {
        wallet = new MockERC1271Wallet(vm.addr(OPERATOR_PK));
        _setOperator(BUYER_PK, address(wallet));
        assertEq(deposits.getOperator(buyer), address(wallet));
    }

    /// @dev A BindOperator signature naming `wallet` as the operator, by `signerPk`.
    function _walletOperatorSig(uint256 signerPk, address wallet, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash =
            keccak256(abi.encode(BIND_OPERATOR_TYPEHASH, buyer, wallet, referrer, nonce, deadline, TERMS));
        return _sign(signerPk, registry.domainSeparator(), structHash);
    }

    function test_bindWithSignatures_acceptsErc1271SmartWalletOperator() public {
        MockERC1271Wallet wallet = _smartWalletOperator();
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        bytes memory walletSig = _walletOperatorSig(OPERATOR_PK, address(wallet), 0, deadline);

        vm.expectEmit(true, true, true, true, address(registry));
        emit IAntseedReferralRegistry.ReferralBound(buyer, address(wallet), referrer, 4, TERMS);
        vm.prank(relayer);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, walletSig);

        assertEq(registry.referrerOf(buyer), referrer);
        assertEq(registry.boundOperator(buyer), address(wallet));
        assertEq(registry.operatorNonces(address(wallet)), 1);
        assertEq(registry.buyerNonces(buyer), 1);
    }

    function test_bindWithSignatures_rejectsInvalidErc1271Signature() public {
        MockERC1271Wallet wallet = _smartWalletOperator();
        uint256 deadline = _deadline();
        bytes memory buyerSig = _buyerSig(BUYER_PK, referrer, 0, deadline);

        // A key that does not own the wallet.
        bytes memory strangerSig = _walletOperatorSig(0x57A, address(wallet), 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, strangerSig);

        // The owner key, but over a stale nonce.
        bytes memory staleSig = _walletOperatorSig(OPERATOR_PK, address(wallet), 1, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, staleSig);

        // Garbage bytes the wallet cannot parse.
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, buyerSig, hex"1234");

        // Nothing bound and no nonce used.
        assertEq(registry.operatorNonces(address(wallet)), 0);
        assertEq(registry.referrerOf(buyer), address(0));
    }

    function test_bindByOperator_smartWalletOperatorSubmitsDirectly() public {
        MockERC1271Wallet wallet = _smartWalletOperator();
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.prank(address(wallet));
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);
        assertEq(registry.boundOperator(buyer), address(wallet));
    }

    // ─── bindPreOperator ─────────────────────────────────────────────

    function test_bindPreOperator_bindsWithoutOperator() public {
        _bindPre(BUYER_PK, referrer);
        assertEq(registry.referrerOf(buyer), referrer);
        assertEq(registry.boundOperator(buyer), address(0));
    }

    function test_bindPreOperator_refusesOnceAnOperatorExists() public {
        _setOperator(BUYER_PK, operator);
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.OperatorAlreadySet.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    // ─── Signature checks (all paths) ────────────────────────────────

    function test_rejectsExpiredDeadline() public {
        uint256 deadline = block.timestamp - 1;
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.SignatureExpired.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig);

        _setOperator(BUYER_PK, operator);
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.SignatureExpired.selector);
        registry.bindByOperator(buyer, referrer, deadline, TERMS, sig);

        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.SignatureExpired.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, sig, opSig);
    }

    function test_expiredDeadlineFailsBeforeSignatureRecovery() public {
        // A malformed signature with an expired deadline reports the expiry:
        // the deadline is checked before any recovery.
        uint256 deadline = block.timestamp - 1;
        vm.expectRevert(IAntseedReferralRegistry.SignatureExpired.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, hex"1234");

        _setOperator(BUYER_PK, operator);
        vm.expectRevert(IAntseedReferralRegistry.SignatureExpired.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, hex"1234", hex"5678");

        // At the deadline itself the bind still goes through.
        uint256 atNow = block.timestamp;
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, atNow);
        vm.prank(operator);
        registry.bindByOperator(buyer, referrer, atNow, TERMS, sig);
        assertEq(registry.referrerOf(buyer), referrer);
    }

    function test_rejectsBadBuyerNonce() public {
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 1, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    function test_rejectsEditedFields() public {
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, address(0xBAD), deadline, TERMS, sig);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline + 1, TERMS, sig);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline, keccak256("other terms"), sig);
    }

    function test_rejectsSignatureForAnotherChainOrRegistry() public {
        uint256 deadline = _deadline();
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, 0, deadline, TERMS));

        bytes memory otherChain = _sign(BUYER_PK, _domainSeparator(1, address(registry)), structHash);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, otherChain);

        bytes memory otherContract = _sign(BUYER_PK, _domainSeparator(block.chainid, address(0xC0FFEE)), structHash);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, otherContract);

        // A Deposits-domain signature over the same struct is not valid here either.
        bytes memory depositsDomain = _sign(BUYER_PK, deposits.domainSeparator(), structHash);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, depositsDomain);
    }

    function test_rejectsMalformedSignature() public {
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, hex"1234");
    }

    function testFuzz_onlyTheBuyerKeyBinds(uint256 signerPk) public {
        signerPk = bound(signerPk, 1, 1e60);
        vm.assume(signerPk != BUYER_PK);
        uint256 deadline = _deadline();
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer, 0, deadline, TERMS));
        bytes memory sig = _sign(signerPk, registry.domainSeparator(), structHash);
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig);
    }

    function testFuzz_bindStoresWhatTheBuyerSigned(address referrer_, bytes32 terms) public {
        vm.assume(referrer_ != address(0) && referrer_ != buyer);
        uint256 deadline = _deadline();
        bytes32 structHash = keccak256(abi.encode(BIND_BUYER_TYPEHASH, buyer, referrer_, 0, deadline, terms));
        bytes memory sig = _sign(BUYER_PK, registry.domainSeparator(), structHash);
        vm.expectEmit(true, true, true, true, address(registry));
        emit IAntseedReferralRegistry.ReferralBound(buyer, address(0), referrer_, 4, terms);
        registry.bindPreOperator(buyer, referrer_, deadline, terms, sig);
        assertEq(registry.referrerOf(buyer), referrer_);
    }

    // ─── New-buyer guard ─────────────────────────────────────────────

    function test_depositAloneStillAllowsBinding() public {
        _deposit(buyer, 5_000_000);
        (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
        assertEq(firstChannelAt, 0);
        _bindPre(BUYER_PK, referrer);
        assertEq(registry.referrerOf(buyer), referrer);
    }

    function test_firstChannelBlocksEveryBindPath() public {
        _deposit(buyer, 5_000_000);
        deposits.lockForChannel(buyer, 1_000_000); // first channel opens
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, deadline);

        vm.expectRevert(IAntseedReferralRegistry.BuyerAlreadyActive.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig);

        _setOperator(BUYER_PK, operator);
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.BuyerAlreadyActive.selector);
        registry.bindByOperator(buyer, referrer, deadline, TERMS, sig);

        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.BuyerAlreadyActive.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, sig, opSig);

        // Releasing the lock does not reset the first-channel mark.
        deposits.releaseLock(buyer, 1_000_000);
        vm.expectRevert(IAntseedReferralRegistry.BuyerAlreadyActive.selector);
        vm.prank(operator);
        registry.bindByOperator(buyer, referrer, deadline, TERMS, sig);
    }

    // ─── Self-referral and bind-once ─────────────────────────────────

    function test_rejectsReferrerEqualToBuyer() public {
        bytes memory sig = _buyerSig(BUYER_PK, buyer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.SelfReferral.selector);
        registry.bindPreOperator(buyer, buyer, _deadline(), TERMS, sig);
    }

    function test_rejectsReferrerEqualToOperator() public {
        _setOperator(BUYER_PK, operator);
        bytes memory sig = _buyerSig(BUYER_PK, operator, 0, _deadline());
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.SelfReferral.selector);
        registry.bindByOperator(buyer, operator, _deadline(), TERMS, sig);
    }

    function test_rejectsReferrerSharingTheBuyersOperator() public {
        _setOperator(BUYER_PK, operator);
        _setOperator(REFERRER_PK, operator);
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    function test_rejectsReferrerWhoseOperatorIsTheBuyer() public {
        // The referrer's own Deposits account is operated by the buyer wallet.
        _setOperator(REFERRER_PK, buyer);
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, sig);

        _setOperator(BUYER_PK, operator);
        vm.prank(operator);
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindByOperator(buyer, referrer, _deadline(), TERMS, sig);

        bytes memory opSig = _operatorSig(OPERATOR_PK, buyer, referrer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindWithSignatures(buyer, referrer, _deadline(), TERMS, sig, opSig);
    }

    /// @notice A referrer that is itself a buyer hot wallet (it has an operator
    ///         or opened a channel) is refused: rewards never go to a hot wallet.
    function test_rejectsReferrerThatIsABuyerHotWallet() public {
        // Anyone can deposit to an address, so a balance alone proves nothing.
        _deposit(referrer, 10e6);
        _bindPre(0xB0B3, referrer);

        uint256 snapshot = vm.snapshotState();
        _setOperator(REFERRER_PK, address(0x0A0A)); // unrelated to the buyer
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, sig);

        // A first channel without any operator counts too.
        vm.revertToState(snapshot);
        deposits.lockForChannel(referrer, 1e6);
        assertEq(deposits.getOperator(referrer), address(0));
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindPreOperator(buyer, referrer, _deadline(), TERMS, sig);
    }

    function test_rejectsZeroReferrer() public {
        bytes memory sig = _buyerSig(BUYER_PK, address(0), 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        registry.bindPreOperator(buyer, address(0), _deadline(), TERMS, sig);
    }

    function test_rejectsZeroBuyer() public {
        // No key signs for the zero address, so the signature check fails first.
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, _deadline());
        vm.expectRevert(IAntseedReferralRegistry.InvalidSignature.selector);
        registry.bindPreOperator(address(0), referrer, _deadline(), TERMS, sig);
    }

    function test_bindOnceForever() public {
        _bindPre(BUYER_PK, referrer);
        // A fresh signature at the new nonce for another referrer still fails.
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(BUYER_PK, address(0xA2), 1, deadline);
        vm.expectRevert(IAntseedReferralRegistry.AlreadyBound.selector);
        registry.bindPreOperator(buyer, address(0xA2), deadline, TERMS, sig);

        registry.disqualify(buyer, 7);
        vm.expectRevert(IAntseedReferralRegistry.AlreadyBound.selector);
        registry.bindPreOperator(buyer, address(0xA2), deadline, TERMS, sig);
        assertEq(registry.referrerOf(buyer), referrer);
    }

    // ─── Velocity cap ────────────────────────────────────────────────

    function test_maxNewBuyersPerEpoch_capsEachReferrerPerEpoch() public {
        registry.setMaxNewBuyersPerEpoch(2);
        _bindPre(0x1001, referrer);
        _bindPre(0x1002, referrer);

        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(0x1003, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.ReferrerEpochCapExceeded.selector);
        registry.bindPreOperator(vm.addr(0x1003), referrer, deadline, TERMS, sig);

        // Another referrer is not affected.
        _bindPre(0x1004, address(0xA2));
        assertEq(registry.referrerEpochBindCount(4, referrer), 2);

        // The count resets next epoch.
        _warpEpoch(5);
        _bindPre(0x1003, referrer);
        assertEq(registry.referrerEpochBindCount(5, referrer), 1);
        assertEq(registry.getBinding(vm.addr(0x1003)).boundAtEpoch, 5);
    }

    function test_maxNewBuyersPerEpoch_zeroDisablesTheCap() public {
        registry.setMaxNewBuyersPerEpoch(3);
        registry.setMaxNewBuyersPerEpoch(0);
        for (uint256 pk = 0x2001; pk < 0x2001 + 25; ++pk) {
            _bindPre(pk, referrer);
        }
        // With the cap off, binds are not counted at all.
        assertEq(registry.referrerEpochBindCount(4, referrer), 0);
        assertEq(registry.boundBuyerCount(), 25);
        assertEq(registry.boundBuyerAt(24), vm.addr(0x2001 + 24));
    }

    /// @notice P1-1: the default is off, so a griefer who binds throwaway
    ///         buyers to a public referral link cannot lock real buyers out.
    function test_maxNewBuyersPerEpoch_defaultOffSurvivesBindSpam() public {
        assertEq(registry.maxNewBuyersPerEpoch(), 0);
        // Throwaway keys, no deposit, submitted by anyone: past the old cap of 20.
        for (uint256 pk = 0x3001; pk < 0x3001 + 40; ++pk) {
            _bindPre(pk, referrer);
        }
        assertEq(registry.referrerEpochBindCount(4, referrer), 0);

        // A real buyer following the same link still binds, in the same epoch.
        _bindPre(BUYER_PK, referrer);
        assertEq(registry.referrerOf(buyer), referrer);
        assertEq(registry.getBinding(buyer).boundAtEpoch, 4);
        assertEq(registry.boundBuyerCount(), 41);
    }

    function test_maxNewBuyersPerEpoch_countsFromZeroWhenEnabledMidEpoch() public {
        for (uint256 pk = 0x7001; pk < 0x7001 + 5; ++pk) {
            _bindPre(pk, referrer);
        }
        vm.expectEmit(false, false, false, true, address(registry));
        emit IAntseedReferralRegistry.MaxNewBuyersPerEpochSet(2);
        registry.setMaxNewBuyersPerEpoch(2);
        // The five uncounted binds do not use up the new quota.
        _bindPre(0x7101, referrer);
        _bindPre(0x7102, referrer);
        assertEq(registry.referrerEpochBindCount(4, referrer), 2);
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(0x7103, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.ReferrerEpochCapExceeded.selector);
        registry.bindPreOperator(vm.addr(0x7103), referrer, deadline, TERMS, sig);
    }

    // ─── Referrer gate ───────────────────────────────────────────────

    function test_referrerGate_swapsEligibilityPolicy() public {
        // Unset: anyone may refer.
        _bindPre(0x5001, referrer);

        AllowlistReferrerGate allowlist = new AllowlistReferrerGate();
        vm.expectEmit(true, false, false, false, address(registry));
        emit IAntseedReferralRegistry.ReferrerGateSet(address(allowlist));
        registry.setReferrerGate(address(allowlist));

        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(0x5002, referrer, 0, deadline);
        vm.expectRevert(IAntseedReferralRegistry.ReferrerNotEligible.selector);
        registry.bindPreOperator(vm.addr(0x5002), referrer, deadline, TERMS, sig);

        allowlist.setAllowed(referrer, true);
        registry.bindPreOperator(vm.addr(0x5002), referrer, deadline, TERMS, sig);

        // Back to open.
        registry.setReferrerGate(address(0));
        _bindPre(0x5003, address(0xA2));
        assertEq(registry.referrerOf(vm.addr(0x5003)), address(0xA2));
    }

    function test_referrerGate_mustBeAContract() public {
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        registry.setReferrerGate(address(0xBEEF));
    }

    // ─── Disqualification ────────────────────────────────────────────

    function test_disqualify_onlyDisqualifierOrOwner() public {
        _bindPre(BUYER_PK, referrer);
        address disqualifier = address(0xD15);

        vm.prank(disqualifier);
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        registry.disqualify(buyer, 1);

        registry.setDisqualifier(disqualifier, true);
        vm.expectEmit(true, true, true, true, address(registry));
        emit IAntseedReferralRegistry.BindingDisqualified(buyer, referrer, 3, disqualifier);
        vm.prank(disqualifier);
        registry.disqualify(buyer, 3);
        assertTrue(registry.isDisqualified(buyer));
        assertEq(registry.getBinding(buyer).disqualifyReason, 3);

        registry.setDisqualifier(disqualifier, false);
        _bindPre(0x6001, referrer);
        vm.prank(disqualifier);
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        registry.disqualify(vm.addr(0x6001), 1);
    }

    function test_disqualify_validatesInput() public {
        vm.expectRevert(IAntseedReferralRegistry.InvalidAddress.selector);
        registry.setDisqualifier(address(0), true);

        vm.expectRevert(IAntseedReferralRegistry.NotBound.selector);
        registry.disqualify(buyer, 1);

        _bindPre(BUYER_PK, referrer);
        vm.expectRevert(IAntseedReferralRegistry.InvalidValue.selector);
        registry.disqualify(buyer, 0);
    }

    function test_disqualify_idempotentStickyAndWorksWhilePaused() public {
        _bindPre(BUYER_PK, referrer);
        registry.pause();
        registry.disqualify(buyer, 2);

        vm.recordLogs();
        registry.disqualify(buyer, 9); // no-op: keeps the first reason, emits nothing
        assertEq(vm.getRecordedLogs().length, 0);

        IAntseedReferralRegistry.Binding memory b = registry.getBinding(buyer);
        assertTrue(b.disqualified);
        assertEq(b.disqualifyReason, 2);
        assertEq(b.referrer, referrer);
        assertEq(b.boundAtEpoch, 4);
    }

    // ─── Ownable2Step & Pausable ─────────────────────────────────────

    function test_pauseBlocksEveryBindPath() public {
        registry.pause();
        uint256 deadline = _deadline();
        bytes memory sig = _buyerSig(BUYER_PK, referrer, 0, deadline);

        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.bindByOperator(buyer, referrer, deadline, TERMS, sig);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.bindWithSignatures(buyer, referrer, deadline, TERMS, sig, sig);

        registry.unpause();
        registry.bindPreOperator(buyer, referrer, deadline, TERMS, sig);
    }

    function test_adminFunctionsAreOwnerOnly() public {
        vm.startPrank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        registry.setDisqualifier(relayer, true);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        registry.setReferrerGate(address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        registry.setMaxNewBuyersPerEpoch(1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        registry.pause();
        vm.stopPrank();
    }

    function test_ownershipTransferIsTwoStep() public {
        address newOwner = address(0x0E1);
        registry.transferOwnership(newOwner);
        assertEq(registry.owner(), address(this));
        assertEq(registry.pendingOwner(), newOwner);

        vm.prank(newOwner);
        registry.acceptOwnership();
        assertEq(registry.owner(), newOwner);

        // The new owner can disqualify; the old one no longer can.
        _bindPre(BUYER_PK, referrer);
        vm.expectRevert(IAntseedReferralRegistry.NotAuthorized.selector);
        registry.disqualify(buyer, 1);
        vm.prank(newOwner);
        registry.disqualify(buyer, 1);
    }

    function test_boundBuyerAt_outOfRangeReverts() public {
        vm.expectRevert();
        registry.boundBuyerAt(0);
    }
}
