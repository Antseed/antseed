// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IERC721Errors } from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";

import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { AntseedChannels } from "../payments/AntseedChannels.sol";
import { AntseedDeposits } from "../payments/AntseedDeposits.sol";
import { AntseedPointsPolicyRegistry } from "../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../policies/AntseedStakeBackedUsagePolicy.sol";
import { AntseedVerificationPointsPolicy } from "../policies/AntseedVerificationPointsPolicy.sol";
import { AntseedSellerPools } from "../sellers/AntseedSellerPools.sol";
import { AntseedSellerRegistry } from "../sellers/AntseedSellerRegistry.sol";
import { AntseedReferralRegistry } from "../rewards/AntseedReferralRegistry.sol";
import { AntseedReferrals } from "../rewards/AntseedReferrals.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { IAntseedReferrals } from "../interfaces/IAntseedReferrals.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { MockERC1271Wallet } from "./mocks/MockReferralDeps.sol";
import { MockUSDC } from "./mocks/MockUSDC.sol";
import { MockVerificationResults } from "./mocks/MockVerificationResults.sol";
import { TypedDataSigner } from "./mocks/TypedDataSigner.sol";

/// @notice The whole referral path on the contracts Base runs today: Deposits,
///         Channels, AntseedSellerRegistry as `registry.staking()` (agent
///         identity from ERC-8004 ownership), seller pools, usage accounting
///         with the points policy registry and the verification policy (1.5x
///         at a verified seller), the emissions gate and ANTS. Covers buyer-only
///         binds, app-wallet referrers routed to their operator, smart-wallet
///         operators, real settlements, every claim and stake entrypoint, and
///         remainder settlement.
contract AntseedReferralsIntegrationTest is TypedDataSigner {
    address constant KNOWN_ANTS_TOKEN = 0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263;
    uint256 constant GATE_GENESIS = 1_775_728_461;
    uint256 constant EPOCH = 7 days;
    bytes32 constant REFERRALS_ID = keccak256("antseed.emissions.referrals.v1");
    bytes32 constant TERMS = keccak256("referral-terms-v1");
    bytes32 constant BIND_BUYER_TYPEHASH =
        keccak256("BindBuyer(address buyer,address referrer,uint256 nonce,uint256 deadline,bytes32 termsHash)");
    bytes32 constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");
    bytes32 constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");
    uint256 constant VERIFIED_BONUS_BPS = 5_000; // the policy's MAX_BONUS_BPS: 1.5x

    ANTSToken token;
    MockUSDC usdc;
    MockERC8004Registry identity;
    AntseedRegistry antseedRegistry;
    AntseedSellerRegistry sellerRegistry;
    AntseedDeposits deposits;
    AntseedChannels channels;
    AntseedEmissionsGate gate;
    AntseedSellerPools pools;
    AntseedUsageAccounting accounting;
    AntseedPointsPolicyRegistry pointsPolicies;
    AntseedVerificationPointsPolicy verificationPolicy;
    MockVerificationResults verificationResults;
    AntseedReferralRegistry referralRegistry;
    AntseedReferrals referrals;

    uint256 constant BUYER_PK = 0xB0B;
    uint256 constant SELLER1_PK = 0x5E1;
    uint256 constant SELLER2_PK = 0x5E2;
    uint256 constant OPERATOR_PK = 0x0BE4;
    uint256 constant WALLET_OWNER_PK = 0x5AFE;
    uint256 constant REFERRER_PK = 0x4EFE44E4;
    uint256 constant REFERRER_OP_PK = 0x4EF0F;
    address buyer;
    address seller1;
    address seller2;
    /// @dev Verified: buyer points are 1.5x the USDC spent.
    uint256 agent1;
    /// @dev Unverified: buyer points equal the USDC spent.
    uint256 agent2;
    address referrer = vm.addr(REFERRER_PK);
    address referrerOp = vm.addr(REFERRER_OP_PK);
    address operator;
    address funder = address(0xF0D);
    address relayer = address(0x4E1A7);
    address team = address(0x7EA3);
    address emissionsReserve = address(0x5E5E);
    address protocolReserve = address(0xFEE);

    function setUp() public {
        buyer = vm.addr(BUYER_PK);
        seller1 = vm.addr(SELLER1_PK);
        seller2 = vm.addr(SELLER2_PK);
        operator = vm.addr(OPERATOR_PK);

        vm.warp(1_700_000_000);
        deployCodeTo("ANTSToken.sol:ANTSToken", KNOWN_ANTS_TOKEN);
        token = ANTSToken(KNOWN_ANTS_TOKEN);
        usdc = new MockUSDC();
        identity = new MockERC8004Registry();

        // Epoch 4: deploy and wire everything; minters go live from epoch 5.
        vm.warp(GATE_GENESIS + EPOCH * 4 + 1);
        gate = new AntseedEmissionsGate(team, emissionsReserve, 15_000, 15_000);
        token.setRegistry(address(gate));
        gate.fundLegacyEscrow(address(0xE5C0));

        // Seller pools and the seller registry, as `registry.staking()`.
        pools = new AntseedSellerPools(address(token), address(gate), address(identity), address(0));
        token.setTransferWhitelist(address(pools), true);
        sellerRegistry = new AntseedSellerRegistry(address(identity), address(pools), address(0));
        pools.setStakingSource(address(sellerRegistry));

        antseedRegistry = new AntseedRegistry();
        deposits = new AntseedDeposits(address(usdc));
        channels = new AntseedChannels(address(antseedRegistry));
        antseedRegistry.setChannels(address(channels));
        antseedRegistry.setDeposits(address(deposits));
        antseedRegistry.setStaking(address(sellerRegistry));
        antseedRegistry.setIdentityRegistry(address(identity));
        antseedRegistry.setProtocolReserve(protocolReserve);
        antseedRegistry.setAntsToken(address(token));
        deposits.setRegistry(address(antseedRegistry));
        channels.setFirstSignCap(500_000_000);

        // Usage accounting with the points policy chain and the verification policy.
        accounting = new AntseedUsageAccounting(address(pools), address(channels), address(gate));
        antseedRegistry.setEmissions(address(accounting));
        verificationResults = new MockVerificationResults();
        verificationPolicy = new AntseedVerificationPointsPolicy(
            address(verificationResults), address(accounting), VERIFIED_BONUS_BPS, address(this)
        );
        pointsPolicies = new AntseedPointsPolicyRegistry(address(this));
        pointsPolicies.registerPolicy(address(verificationPolicy));
        accounting.setPointsPolicy(address(pointsPolicies));

        referralRegistry = new AntseedReferralRegistry(address(deposits), address(gate));
        referrals = new AntseedReferrals(address(accounting), address(referralRegistry), address(pools), address(0));
        gate.setMinter(REFERRALS_ID, address(referrals), 2_000, true);
        token.setTransferWhitelist(address(referrals), true);

        agent1 = _createSeller(SELLER1_PK);
        agent2 = _createSeller(SELLER2_PK);
        verificationResults.set(agent1, 1, 0);
    }

    // ─── Helpers ─────────────────────────────────────────────────────

    function _warpEpoch(uint256 epoch) internal {
        vm.warp(GATE_GENESIS + EPOCH * epoch + 1);
    }

    /// @dev An ERC-8004 agent registered in the seller registry, plus ANTS
    ///      stake so its pool carries weight (and the seller is eligible) from epoch 5.
    function _createSeller(uint256 pk) internal returns (uint256 agentId) {
        address seller = vm.addr(pk);
        vm.startPrank(seller);
        agentId = identity.register();
        sellerRegistry.registerSeller(agentId);
        vm.stopPrank();

        deal(address(token), seller, 1_000 ether);
        token.setTransferWhitelist(seller, true);
        vm.startPrank(seller);
        token.approve(address(pools), 1_000 ether);
        pools.stake(agentId, 1_000 ether, 20);
        vm.stopPrank();
    }

    /// @dev A card-style deposit: someone else funds the buyer, no operator yet.
    function _fund(address buyer_, uint256 amount) internal {
        deposits.setCreditLimitOverride(buyer_, 2_000e6);
        usdc.mint(funder, amount);
        vm.startPrank(funder);
        usdc.approve(address(deposits), amount);
        deposits.deposit(buyer_, amount);
        vm.stopPrank();
    }

    function _buyerBindSig(uint256 buyerPk, address referrer_, uint256 deadline) internal view returns (bytes memory) {
        return _sign(
            buyerPk,
            referralRegistry.domainSeparator(),
            keccak256(abi.encode(BIND_BUYER_TYPEHASH, vm.addr(buyerPk), referrer_, 0, deadline, TERMS))
        );
    }

    function _bind(uint256 buyerPk) internal {
        _bindTo(buyerPk, referrer);
    }

    function _bindTo(uint256 buyerPk, address referrer_) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _buyerBindSig(buyerPk, referrer_, deadline);
        vm.prank(relayer);
        referralRegistry.bind(vm.addr(buyerPk), referrer_, deadline, TERMS, sig);
    }

    function _setOperator(uint256 buyerPk, address operator_) internal {
        address buyer_ = vm.addr(buyerPk);
        uint256 nonce = deposits.getOperatorNonce(buyer_);
        bytes memory sig = _sign(
            buyerPk,
            deposits.domainSeparator(),
            keccak256(abi.encode(deposits.SET_OPERATOR_TYPEHASH(), operator_, nonce))
        );
        deposits.setOperator(buyer_, operator_, nonce, sig);
    }

    function _spend(uint256 buyerPk, uint256 sellerPk, bytes32 salt, uint128 amount) internal {
        address buyer_ = vm.addr(buyerPk);
        address seller = vm.addr(sellerPk);
        bytes32 channelId = channels.computeChannelId(buyer_, seller, salt);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory reserveSig = _sign(
            buyerPk,
            channels.domainSeparator(),
            keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, amount, deadline))
        );
        vm.prank(seller);
        channels.reserve(buyer_, salt, amount, deadline, reserveSig);

        bytes memory metadata = abi.encode(uint256(1), uint256(1_000), uint256(2_000), uint256(1));
        bytes memory spendSig = _sign(
            buyerPk,
            channels.domainSeparator(),
            keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, channelId, uint256(amount), keccak256(metadata)))
        );
        vm.prank(seller);
        channels.settle(channelId, amount, metadata, spendSig);
    }

    function _one(address account) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = account;
    }

    // ─── End to end ──────────────────────────────────────────────────

    function test_endToEnd_bindSpendClaimStakeAndSettle() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        assertEq(deposits.getOperator(buyer), address(0));

        // A relayer submits the buyer's signed bind.
        _bind(BUYER_PK);
        assertEq(referralRegistry.getBinding(buyer).boundAtEpoch, 5);

        // Epoch 5: $6 at the verified seller 1 (9 points). Epoch 6: $7 at seller 2.
        _spend(BUYER_PK, SELLER1_PK, keccak256("s1"), 6e6);
        assertEq(accounting.buyerPointsByEpoch(5, buyer), 9e6);
        assertEq(accounting.sellerAgentIdByEpoch(5, seller1), agent1);
        // The first channel closes the bind window.
        (,,, uint256 firstChannelAt,,) = deposits.buyers(buyer);
        assertGt(firstChannelAt, 0);

        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("s2"), 7e6);
        assertEq(accounting.buyerPointsByEpoch(6, buyer), 7e6);

        // The buyer sets its operator after spending.
        _setOperator(BUYER_PK, operator);

        // The remainder of epoch 5 can go out at epoch 6, before any claim.
        (uint256 maxBudget5,, uint256 allocated5,) = referrals.epochBudgets(5);
        assertEq(maxBudget5, 100_000e18);
        (uint256 burned5, uint256 reserved5) = referrals.settleEpochRemainder(5);
        assertEq(burned5 + reserved5, maxBudget5 - allocated5);

        _warpEpoch(8);
        assertEq(referrals.qualifyingPoints(buyer, 5), 9e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 7e6);

        // Epoch 5: both sides claim.
        uint256 half5 = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half5, 0);
        vm.prank(referrer);
        (uint256 referrerClaimed, uint256 referrerReserve) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(referrerClaimed, half5);
        assertEq(referrerReserve, 0);
        assertEq(token.balanceOf(referrer), half5);

        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half5);
        assertEq(token.balanceOf(operator), half5);
        assertEq(token.balanceOf(buyer), 0);

        // Epoch 6: both sides stake.
        uint256 half6 = referrals.pendingRefereeReward(buyer, 6);
        assertGt(half6, 0);
        vm.prank(referrer);
        (uint256 referrerPosition, uint256 referrerStaked,) = referrals.stakeReferrerRewards(6, _one(buyer), agent1, 4);
        assertEq(referrerStaked, half6);
        assertEq(pools.ownerOf(referrerPosition), referrer);

        vm.prank(operator);
        (uint256 operatorPosition, uint256 operatorStaked) = referrals.stakeRefereeRewards(buyer, 6, agent2, 4);
        assertEq(operatorStaked, half6);
        assertEq(pools.ownerOf(operatorPosition), operator);
        (, uint256 positionAgent, uint256 positionAmount,,,,,) = pools.positions(operatorPosition);
        assertEq(positionAgent, agent2);
        assertEq(positionAmount, half6);
        assertEq(token.balanceOf(address(referrals)), 0);

        // Epoch 6's remainder after the claims.
        (uint256 maxBudget6,, uint256 allocated6,) = referrals.epochBudgets(6);
        (uint256 burned6, uint256 reserved6) = referrals.settleEpochRemainder(6);
        assertEq(burned6 + reserved6, maxBudget6 - allocated6);

        // Everything minted for each epoch fits the controller's share.
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 5), maxBudget5 - allocated5 + 2 * half5);
        assertEq(gate.minterEpochMinted(REFERRALS_ID, 6), maxBudget6 - allocated6 + 2 * half6);
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 5), gate.controllerEpochBudget(address(referrals), 5));
        assertLe(gate.minterEpochMinted(REFERRALS_ID, 6), gate.controllerEpochBudget(address(referrals), 6));

        // Nothing is left to claim twice.
        vm.prank(operator);
        vm.expectRevert(IAntseedReferrals.AlreadyClaimed.selector);
        referrals.claimRefereeRewards(buyer, 6);
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        assertEq(token.balanceOf(buyer), 0);
    }

    /// @notice An active buyer app wallet refers a new buyer; the referrer hot
    ///         wallet never receives ANTS, and its Deposits operator claims and
    ///         stakes the referrer half instead.
    function test_endToEnd_buyerAppWalletRefersAndOperatorClaimsAndStakes() public {
        _warpEpoch(5);
        // Existing buyer opens a channel (so it is a buyer wallet) and binds a friend.
        _fund(referrer, 20e6);
        _spend(REFERRER_PK, SELLER2_PK, keccak256("ref-use"), 2e6);
        assertTrue(referralRegistry.isBuyerWallet(referrer));

        _fund(buyer, 40e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);
        _spend(BUYER_PK, SELLER1_PK, keccak256("b1"), 6e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("b2"), 7e6);
        _warpEpoch(8);

        // Referrer hot wallet has no operator yet: direct claim is refused, rewards wait.
        assertEq(referrals.referrerRecipientOf(referrer), address(0));
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimReferrerRewards(5, _one(buyer));

        // Once the referrer sets its main wallet as operator, that operator claims & stakes.
        _setOperator(REFERRER_PK, referrerOp);
        assertEq(referrals.referrerRecipientOf(referrer), referrerOp);
        uint256 half5 = referrals.pendingRefereeReward(buyer, 5);
        uint256 half6 = referrals.pendingRefereeReward(buyer, 6);
        assertGt(half5, 0);
        assertGt(half6, 0);

        vm.prank(referrerOp);
        (uint256 claimed5, uint256 reserve5) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed5, half5);
        assertEq(reserve5, 0);
        assertEq(token.balanceOf(referrerOp), half5);
        assertEq(token.balanceOf(referrer), 0);

        vm.prank(referrerOp);
        (uint256 posId, uint256 staked6,) = referrals.stakeReferrerRewards(6, _one(buyer), agent1, 4);
        assertEq(staked6, half6);
        assertEq(pools.ownerOf(posId), referrerOp);
        assertEq(pools.stakerPositionCount(referrer), 0);

        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half5);
        assertEq(token.balanceOf(buyer), 0);
    }

    /// @notice The verification bonus applies to referral points too: a buyer
    ///         at a verified seller activates and reaches the lifetime cap
    ///         after 1/1.5 of the USDC an unverified seller would take.
    function test_verificationBonus_scalesActivationAndLifetimeCap() public {
        _warpEpoch(5);
        uint256 smallPk = 0xB0C;
        address small = vm.addr(smallPk);
        _fund(buyer, 400e6);
        _fund(small, 20e6);
        _bind(BUYER_PK);
        _bind(smallPk);

        // Whale: $340 at the verified seller is 510 points, past the 500 cap.
        _spend(BUYER_PK, SELLER1_PK, keccak256("w1"), 340e6);
        assertEq(accounting.buyerPointsByEpoch(5, buyer), 510e6);
        // Small buyer: $4 at the verified seller is 6 points.
        _spend(smallPk, SELLER1_PK, keccak256("m1"), 4e6);
        assertEq(accounting.buyerPointsByEpoch(5, small), 6e6);

        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("w2"), 1e6);
        // $8 raw in total, but 10 points: enough to activate.
        _spend(smallPk, SELLER2_PK, keccak256("m2"), 4e6);
        _warpEpoch(8);

        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(small, 5), 6e6);
        assertEq(referrals.qualifyingPoints(small, 6), 4e6);
    }

    /// @notice With the stake-backed usage policy (AIP-7) registered last, spend
    ///         above a pool's cap earns no buyer points, so it counts neither for
    ///         activation nor for the reward: a buyer needs points, not dollars.
    function test_stakeBackedCap_countsPointsNotDollars() public {
        AntseedStakeBackedUsagePolicy capPolicy = new AntseedStakeBackedUsagePolicy(address(accounting), address(this));
        capPolicy.setPointsPerAnts(60_000);
        pointsPolicies.registerPolicy(address(capPolicy));

        _warpEpoch(5);
        _fund(buyer, 60e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);

        // Epoch 5: $20 at seller 2, above its cap.
        (uint256 cap5,) = capPolicy.pointsCap(seller2);
        assertGt(cap5, 0);
        assertLt(cap5, 10e6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("c1"), 20e6);
        assertEq(accounting.buyerPointsByEpoch(5, buyer), cap5);

        // Epoch 6: $1 more at seller 1. $21 over two weeks at two sellers is past
        // the $10 activation in dollars, but not in points.
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER1_PK, keccak256("c2"), 1e6);
        uint256 points6 = accounting.buyerPointsByEpoch(6, buyer);
        assertEq(points6, 1.5e6);
        _warpEpoch(7);
        assertLt(cap5 + points6, 10e6);
        assertEq(referrals.qualifyingPoints(buyer, 5), 0);

        // Epoch 7: $20 at seller 2, again above the cap, activates the binding.
        (uint256 cap7,) = capPolicy.pointsCap(seller2);
        _spend(BUYER_PK, SELLER2_PK, keccak256("c3"), 20e6);
        _warpEpoch(9);
        assertGe(cap5 + points6 + cap7, 10e6);
        assertEq(referrals.qualifyingPoints(buyer, 5), cap5);
        assertEq(referrals.qualifyingPoints(buyer, 7), cap7);

        // The buyer is the epoch's only usage, so the two halves are the whole allocation.
        (,, uint256 allocated5,) = referrals.epochBudgets(5);
        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), allocated5 / 2);
        vm.prank(referrer);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, allocated5 / 2);
    }

    /// @notice P1-2 regression on the real seller registry. After epoch 5 is
    ///         claimed, seller 2 transfers its ERC-8004 agent (where the buyer
    ///         spent $500 in epoch 5) to the referrer, who registers it. The
    ///         referrer's live agent is now that agent, but finalized epochs
    ///         keep their points: epoch 6 still pays nothing past the $500
    ///         cap, and the operator's unclaimed epoch 5 half is unchanged.
    function test_agentTransferToReferrerCannotRewriteFinalizedEpochs() public {
        _warpEpoch(5);
        _fund(buyer, 700e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);

        _spend(BUYER_PK, SELLER2_PK, keccak256("a1"), 250e6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("a2"), 250e6);
        assertEq(accounting.buyerPointsByEpoch(5, buyer), 500e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER1_PK, keccak256("b1"), 100e6);
        _warpEpoch(7);
        _spend(BUYER_PK, SELLER1_PK, keccak256("b2"), 1e6);
        _warpEpoch(9);

        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 0);
        uint256 half5 = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half5, 0);

        vm.prank(referrer);
        (uint256 referrerClaimed5,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(referrerClaimed5, half5);

        // Agent 2 moves to the referrer, who registers it.
        vm.prank(seller2);
        identity.transferAgent(agent2, referrer);
        vm.prank(referrer);
        sellerRegistry.registerSeller(agent2);
        assertEq(sellerRegistry.getAgentId(referrer), agent2);
        assertEq(pools.agentIdForSeller(referrer), agent2);
        assertEq(sellerRegistry.getAgentId(seller2), 0);

        assertEq(referrals.qualifyingPoints(buyer, 5), 500e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 0);
        assertEq(referrals.pendingRefereeReward(buyer, 5), half5);

        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half5);
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        vm.prank(operator);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
        assertEq(token.balanceOf(referrer), half5);
        assertEq(token.balanceOf(operator), half5);
    }

    /// @notice A buyer loyal to one seller earns the reward like any other.
    function test_oneSellerIsEnough() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);
        _spend(BUYER_PK, SELLER2_PK, keccak256("o1"), 6e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("o2"), 7e6);
        _warpEpoch(8);
        assertEq(deposits.uniqueSellersCharged(buyer), 1);
        assertEq(referrals.qualifyingPoints(buyer, 5), 6e6);
        uint256 half = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half, 0);
        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
    }

    /// @notice The referrer sells to its buyer under one agent, hands that agent over and
    ///         sells on under a second one in the same epoch. The epoch pays neither side,
    ///         other epochs pay in full.
    function test_referrerThatSoldUnderTwoAgentsLosesTheEpoch() public {
        _warpEpoch(5);
        uint256 referrerAgent = _createSeller(REFERRER_PK);
        _fund(buyer, 60e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);
        _spend(BUYER_PK, SELLER1_PK, keccak256("t1"), 6e6);

        _warpEpoch(6);
        _spend(BUYER_PK, REFERRER_PK, keccak256("t2"), 1e6);
        vm.prank(referrer);
        identity.transferAgent(referrerAgent, relayer);
        vm.prank(seller2);
        identity.transferAgent(agent2, referrer);
        vm.prank(referrer);
        sellerRegistry.registerSeller(agent2);
        _spend(BUYER_PK, REFERRER_PK, keccak256("t3"), 6e6);
        assertEq(accounting.sellerAgentIdByEpoch(6, referrer), referrerAgent);
        assertEq(accounting.buyerAgentEpochUsage(6, buyer, agent2).points, 6e6);

        _warpEpoch(7);
        _spend(BUYER_PK, SELLER1_PK, keccak256("t4"), 6e6);
        _warpEpoch(9);
        assertEq(referrals.qualifyingPoints(buyer, 5), 9e6);
        assertEq(referrals.qualifyingPoints(buyer, 6), 0);
        assertEq(referrals.qualifyingPoints(buyer, 7), 9e6);
        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimReferrerRewards(6, _one(buyer));
        vm.prank(operator);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
    }

    /// @notice A paid sale by the referrer that earns no points adds nothing to any reward,
    ///         so the epoch still counts, with only the points from other sellers.
    function test_referrerSaleWithoutPointsKeepsTheEpoch() public {
        _warpEpoch(5);
        _createSeller(REFERRER_PK);
        _fund(buyer, 60e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);
        _spend(BUYER_PK, SELLER1_PK, keccak256("z1"), 6e6);

        _warpEpoch(6);
        _spend(BUYER_PK, SELLER1_PK, keccak256("z2"), 6e6);
        accounting.setMinimumAccountedPoolPower(type(uint256).max); // every pool is too small now
        _spend(BUYER_PK, REFERRER_PK, keccak256("z3"), 7e6);
        assertEq(deposits.uniqueSellersCharged(buyer), 2); // the sale was paid
        assertEq(accounting.sellerAgentIdByEpoch(6, referrer), 0);
        assertEq(accounting.totalBuyerPointsByEpoch(6), 9e6);

        _warpEpoch(8);
        assertEq(referrals.qualifyingPoints(buyer, 6), 9e6);
        uint256 half = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half, 0);
        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 6), half); // the same as epoch 5, without the sale
    }

    /// @notice A buyer whose operator is already a Safe or Coinbase Smart Wallet
    ///         binds with only the buyer signature, and the smart wallet claims.
    function test_endToEnd_bindWithExistingErc1271Operator() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        MockERC1271Wallet wallet = new MockERC1271Wallet(vm.addr(WALLET_OWNER_PK));
        _setOperator(BUYER_PK, address(wallet));

        _bind(BUYER_PK);
        assertEq(referralRegistry.referrerOf(buyer), referrer);

        _spend(BUYER_PK, SELLER2_PK, keccak256("s1"), 6e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER1_PK, keccak256("s2"), 4e6);
        _warpEpoch(8);

        uint256 half = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half, 0);
        vm.prank(address(wallet));
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        assertEq(token.balanceOf(address(wallet)), half);
        assertEq(token.balanceOf(buyer), 0);

        // Staking mints a position NFT to the operator, so a wallet without
        // IERC721Receiver must claim instead.
        vm.prank(address(wallet));
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidReceiver.selector, address(wallet)));
        referrals.stakeRefereeRewards(buyer, 6, agent1, 4);
    }

    function test_endToEnd_buyerAfterFirstChannelCannotBind() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        _spend(BUYER_PK, SELLER1_PK, keccak256("s1"), 6e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory bindSig = _buyerBindSig(BUYER_PK, referrer, deadline);
        vm.expectRevert(IAntseedReferralRegistry.BuyerAlreadyActive.selector);
        referralRegistry.bind(buyer, referrer, deadline, TERMS, bindSig);
    }

    /// @notice The referrer opens its own channel after the bind and never takes an
    ///         operator: it is a buyer wallet now, so direct payout stops until it
    ///         names an operator, while the buyer's half is unaffected.
    function test_endToEnd_referrerThatStartsBuyingRoutesToOperator() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        _bind(BUYER_PK);
        _setOperator(BUYER_PK, operator);
        _spend(BUYER_PK, SELLER1_PK, keccak256("s1"), 6e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("s2"), 7e6);
        _fund(referrer, 5e6);
        _spend(REFERRER_PK, SELLER2_PK, keccak256("r1"), 1e6);
        assertEq(deposits.getOperator(referrer), address(0));
        _warpEpoch(8);

        vm.startPrank(referrer);
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.claimReferrerRewards(5, _one(buyer));
        vm.expectRevert(IAntseedReferrals.NotRewardRecipient.selector);
        referrals.stakeReferrerRewards(5, _one(buyer), agent1, 4);
        vm.stopPrank();

        uint256 half = referrals.pendingRefereeReward(buyer, 5);
        assertGt(half, 0);
        vm.prank(operator);
        assertEq(referrals.claimRefereeRewards(buyer, 5), half);
        assertEq(token.balanceOf(referrer), 0);

        // Setting an operator unlocks the waiting referrer half for that operator.
        _setOperator(REFERRER_PK, referrerOp);
        vm.prank(referrerOp);
        (uint256 claimed,) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed, half);
        assertEq(token.balanceOf(referrerOp), half);
        assertEq(token.balanceOf(referrer), 0);
    }

    function test_endToEnd_selfReferralFoundAtClaimPersists() public {
        _warpEpoch(5);
        _fund(buyer, 40e6);
        _bind(BUYER_PK);
        _spend(BUYER_PK, SELLER1_PK, keccak256("s1"), 6e6);
        _warpEpoch(6);
        _spend(BUYER_PK, SELLER2_PK, keccak256("s2"), 7e6);

        // The buyer later names the referrer as its operator.
        _setOperator(BUYER_PK, referrer);

        _warpEpoch(8);
        vm.prank(referrer);
        (uint256 claimed, uint256 reserved) = referrals.claimReferrerRewards(5, _one(buyer));
        assertEq(claimed + reserved, 0);
        assertTrue(referralRegistry.isDisqualified(buyer));

        vm.prank(referrer);
        vm.expectRevert(IAntseedReferrals.NothingToClaim.selector);
        referrals.claimRefereeRewards(buyer, 6);
        assertEq(token.balanceOf(referrer), 0);
    }
}
