// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import { MockUSDC } from "./mocks/MockUSDC.sol";
import { MockERC8004Registry } from "./mocks/MockERC8004Registry.sol";
import { ANTSToken } from "../core/ANTSToken.sol";
import { AntseedRegistry } from "../core/AntseedRegistry.sol";
import { AntseedDeposits } from "../payments/AntseedDeposits.sol";
import { AntseedStaking } from "../staking/AntseedStaking.sol";
import { AntseedChannels } from "../payments/AntseedChannels.sol";
import { AntseedEmissions } from "../legacy/AntseedEmissions.sol";
import { AntseedColonyPool } from "../staking/AntseedColonyPool.sol";
import { AntseedSellerDelegation } from "../staking/AntseedSellerDelegation.sol";
import { AntseedEmissionsGate } from "../emissions/AntseedEmissionsGate.sol";
import { AntseedUsageAccounting } from "../emissions/AntseedUsageAccounting.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

/// @dev Exposes the tail reader the pool only uses while settling.
contract TailReader is AntseedColonyPool {
    constructor(address _registry, address initialOperator) AntseedColonyPool(_registry, initialOperator) { }

    function parseWorkerTail(bytes calldata metadata)
        external
        pure
        returns (address[] memory workers, uint128[] memory amounts)
    {
        uint256 n = _validTailCount(metadata);
        workers = new address[](n);
        amounts = new uint128[](n);
        if (n == 0) return (workers, amounts);
        uint256 base = metadata.length - _TAIL_TRAILER_BYTES - _ENTRY_BYTES * n;
        for (uint256 i = 0; i < n; i++) {
            (workers[i], amounts[i]) = _readEntry(metadata, base + _ENTRY_BYTES * i);
        }
    }
}

/// @dev Channels stand-in that re-enters the pool while the pool is inside
///      its `settle` override.
contract ReentrantChannels {
    AntseedColonyPool public pool;
    uint8 public mode; // 0 = claimUsdc, 1 = settle, 2 = claimEpochEmissions

    function configure(AntseedColonyPool _pool, uint8 _mode) external {
        pool = _pool;
        mode = _mode;
    }

    function settle(bytes32 channelId, uint128 cumulativeAmount, bytes calldata metadata, bytes calldata sig) external {
        if (mode == 0) {
            pool.claimUsdc();
        } else if (mode == 1) {
            pool.settle(channelId, cumulativeAmount, metadata, sig);
        } else {
            uint256[] memory epochs = new uint256[](1);
            pool.claimEpochEmissions(address(0), epochs);
        }
    }
}

/// @dev An emissions contract the registry has replaced that still pays a
///      seller's earlier epochs by caller, as legacy EmissionsV2 does through
///      its escrow after the cutover.
contract MockLegacySource {
    address public immutable token;
    uint256 public immutable rewardPerEpoch;
    uint256 public epoch = 7;
    /// @dev While set, claims pay nothing and leave the reward pending.
    bool public holdBack;
    mapping(uint256 => mapping(address => bool)) public claimed;

    constructor(address token_, uint256 rewardPerEpoch_) {
        token = token_;
        rewardPerEpoch = rewardPerEpoch_;
    }

    function currentEpoch() external view returns (uint256) {
        return epoch;
    }

    function advance() external {
        epoch += 1;
    }

    function setHoldBack(bool holdBack_) external {
        holdBack = holdBack_;
    }

    function pendingEmissions(address account, uint256[] calldata epochs)
        external
        view
        returns (uint256 totalSeller, uint256 totalBuyer)
    {
        for (uint256 i = 0; i < epochs.length; i++) {
            if (epochs[i] < epoch && !claimed[epochs[i]][account]) totalSeller += rewardPerEpoch;
        }
        return (totalSeller, 0);
    }

    function accrueSellerPoints(address, uint256) external { }
    function accrueBuyerPoints(address, uint256) external { }

    function claimSellerEmissions(uint256[] calldata epochs) external {
        if (holdBack) return;
        for (uint256 i = 0; i < epochs.length; i++) {
            if (claimed[epochs[i]][msg.sender]) continue;
            claimed[epochs[i]][msg.sender] = true;
            require(IERC20Like(token).transfer(msg.sender, rewardPerEpoch), "transfer");
        }
    }
}

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
}

contract AntseedColonyPoolTest is Test {
    uint256 constant OWNER_PK = 0x0A;
    uint256 constant OPERATOR_PK = 0x0B;
    uint256 constant BUYER_PK = 0xA11CE;

    uint256 constant POOL_STAKE = 10_000_000; // MIN_SELLER_STAKE
    uint256 constant INITIAL_EMISSION = 1000 ether;
    uint256 constant EPOCH_DURATION = 1 weeks;

    bytes32 constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");
    bytes32 constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");
    bytes32 constant MAGIC = keccak256("antseed:worker-attribution:v1");

    address owner;
    address operator;
    address buyer;
    address buyerOperator = address(0xAA);
    address protocolReserve = address(0xFEE);
    address teamWallet = address(0xBEEF);
    address remainderSink = address(0x5EED);

    // Ascending worker addresses.
    address workerA = address(0x1000);
    address workerB = address(0x2000);
    address workerC = address(0x3000);

    MockUSDC usdc;
    ANTSToken ants;
    MockERC8004Registry identityRegistry;
    AntseedRegistry antseedRegistry;
    AntseedDeposits deposits;
    AntseedStaking staking;
    AntseedChannels channels;
    AntseedEmissions emissions;

    AntseedColonyPool pool;
    TailReader tails;
    uint256 poolAgentId;
    bool buyerReady;

    struct Entry {
        address worker;
        uint128 amount;
    }

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        operator = vm.addr(OPERATOR_PK);
        buyer = vm.addr(BUYER_PK);

        vm.warp(1_700_000_000);

        usdc = new MockUSDC();
        ants = new ANTSToken();
        identityRegistry = new MockERC8004Registry();
        antseedRegistry = new AntseedRegistry();
        deposits = new AntseedDeposits(address(usdc));
        staking = new AntseedStaking(address(usdc), address(antseedRegistry));
        channels = new AntseedChannels(address(antseedRegistry));
        emissions = new AntseedEmissions(address(antseedRegistry), INITIAL_EMISSION, EPOCH_DURATION);

        antseedRegistry.setChannels(address(channels));
        antseedRegistry.setDeposits(address(deposits));
        antseedRegistry.setStaking(address(staking));
        antseedRegistry.setEmissions(address(emissions));
        antseedRegistry.setAntsToken(address(ants));
        antseedRegistry.setIdentityRegistry(address(identityRegistry));
        antseedRegistry.setProtocolReserve(protocolReserve);
        antseedRegistry.setTeamWallet(teamWallet);

        deposits.setRegistry(address(antseedRegistry));
        ants.setRegistry(address(antseedRegistry));
        channels.setFirstSignCap(10_000_000_000);

        vm.prank(owner);
        pool = new AntseedColonyPool(address(antseedRegistry), operator);
        tails = new TailReader(address(antseedRegistry), operator);

        vm.prank(owner);
        poolAgentId = pool.registerAgent("ipfs://colony-pool");

        usdc.mint(address(this), POOL_STAKE);
        usdc.approve(address(staking), POOL_STAKE);
        staking.stakeFor(address(pool), poolAgentId, POOL_STAKE);

        ants.setTransferWhitelist(address(pool), true);

        vm.prank(owner);
        pool.setRemainderRecipient(remainderSink);
    }

    // ─── Helpers ────────────────────────────────────────────────────

    /// @dev What the pool paid `worker` on `ch` so far (channel units).
    function _paid(bytes32 ch, address worker) internal view returns (uint256 credited) {
        (, credited) = pool.workerCredit(ch, worker);
    }

    /// @dev What the pool settled on `ch` so far.
    function _settled(bytes32 ch) internal view returns (uint256 settled) {
        (settled,) = pool.workerCredit(ch, address(0));
    }

    function _setupBuyer(uint256 depositAmount) internal {
        if (!buyerReady) {
            vm.prank(buyer);
            identityRegistry.register();
            deposits.setCreditLimitOverride(buyer, type(uint256).max);
            uint256 nonce = deposits.getOperatorNonce(buyer);
            bytes32 structHash = keccak256(abi.encode(deposits.SET_OPERATOR_TYPEHASH(), buyerOperator, nonce));
            bytes32 digest = keccak256(abi.encodePacked("\x19\x01", deposits.domainSeparator(), structHash));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(BUYER_PK, digest);
            deposits.setOperator(buyer, buyerOperator, nonce, abi.encodePacked(r, s, v));
            buyerReady = true;
        }
        usdc.mint(buyerOperator, depositAmount);
        vm.startPrank(buyerOperator);
        usdc.approve(address(deposits), depositAmount);
        deposits.deposit(buyer, depositAmount);
        vm.stopPrank();
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", channels.domainSeparator(), structHash));
    }

    function _signReserve(bytes32 channelId, uint128 maxAmount, uint256 deadline) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(BUYER_PK, _digest(keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, maxAmount, deadline))));
        return abi.encodePacked(r, s, v);
    }

    function _signSpend(bytes32 channelId, uint256 cumulative, bytes memory metadata)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            BUYER_PK, _digest(keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, channelId, cumulative, keccak256(metadata))))
        );
        return abi.encodePacked(r, s, v);
    }

    function _reserve(bytes32 salt, uint128 maxAmount) internal returns (bytes32 channelId) {
        _setupBuyer(maxAmount);
        channelId = channels.computeChannelId(buyer, address(pool), salt);
        bytes memory sig = _signReserve(channelId, maxAmount, block.timestamp + 1 days);
        vm.prank(operator);
        pool.reserve(buyer, salt, maxAmount, block.timestamp + 1 days, sig);
    }

    /// @dev ABI v4 head: 8 words.
    function _head(uint256 cumulative) internal pure returns (bytes memory) {
        return abi.encode(
            uint256(4), cumulative, cumulative / 2, uint256(1), uint256(0), uint256(0), uint256(0), uint256(0)
        );
    }

    function _entries(Entry[] memory es) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < es.length; i++) {
            out = abi.encodePacked(out, es[i].worker, es[i].amount);
        }
    }

    function _tail(Entry[] memory es) internal pure returns (bytes memory) {
        return abi.encodePacked(_entries(es), uint8(es.length), MAGIC);
    }

    function _meta(uint256 cumulative, Entry[] memory es) internal pure returns (bytes memory) {
        return abi.encodePacked(_head(cumulative), _tail(es));
    }

    function _e1(address w, uint128 a) internal pure returns (Entry[] memory es) {
        es = new Entry[](1);
        es[0] = Entry(w, a);
    }

    function _e2(address w1, uint128 a1, address w2, uint128 a2) internal pure returns (Entry[] memory es) {
        es = new Entry[](2);
        es[0] = Entry(w1, a1);
        es[1] = Entry(w2, a2);
    }

    function _settleRaw(bytes32 channelId, uint128 cumulative, bytes memory metadata) internal returns (uint256 net) {
        bytes memory sig = _signSpend(channelId, cumulative, metadata);
        vm.prank(operator);
        net = pool.settle(channelId, cumulative, metadata, sig);
    }

    function _settle(bytes32 channelId, uint128 cumulative, Entry[] memory es) internal returns (uint256) {
        return _settleRaw(channelId, cumulative, _meta(cumulative, es));
    }

    function _epochs1(uint256 e) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = e;
    }

    function _epochs2(uint256 e0, uint256 e1) internal pure returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = e0;
        a[1] = e1;
    }

    function _assertSolvent() internal view {
        assertEq(usdc.balanceOf(address(pool)), pool.totalUsdcOwed() + pool.totalUsdcHeld(), "pool usdc == owed + held");
    }

    /// @dev Let a closed channel's claim window pass and release what it still holds.
    function _releaseAfterWindow(bytes32 ch) internal {
        vm.warp(block.timestamp + pool.HELD_CLAIM_WINDOW());
        pool.releaseHeld(ch);
    }

    /// @dev The remainder's credit plus what `ch` holds for a later tail, which
    ///      goes to the remainder unless a later tail claims it.
    function _rem(bytes32 ch) internal view returns (uint256) {
        (, uint256 held) = pool.heldUnattributed(ch);
        return pool.usdcBalance(remainderSink) + held;
    }

    /// @dev Malformed tails must attribute nothing: the full net goes to the
    ///      remainder recipient and no worker cumulative moves.
    function _assertAllToRemainder(bytes memory metadata, address probe) internal {
        bytes32 ch = _reserve(keccak256(metadata), 100e6);
        uint256 remBefore = _rem(ch);
        uint256 net = _settleRaw(ch, 100e6, metadata);
        assertGt(net, 0);
        assertEq(_rem(ch) - remBefore, net, "all net to remainder");
        assertEq(pool.usdcBalance(probe), 0, "probe worker not credited");
        assertEq(_paid(ch, probe), 0, "probe cumulative untouched");
        assertEq(_settled(ch), 100e6);
        _assertSolvent();
    }

    // ─── Pro-rata split ─────────────────────────────────────────────

    function test_twoWorkers_proRata_acrossSettles() public {
        bytes32 ch = _reserve(bytes32(uint256(1)), 1000e6);

        uint256 net1 = _settle(ch, 100e6, _e2(workerA, 60e6, workerB, 30e6));
        assertEq(pool.usdcBalance(workerA), (net1 * 60e6) / 100e6);
        assertEq(pool.usdcBalance(workerB), (net1 * 30e6) / 100e6);
        assertEq(_rem(ch), net1 - (net1 * 60e6) / 100e6 - (net1 * 30e6) / 100e6, "unattributed 10% + dust");

        // Second settle: channel delta 100, A delta 40, B delta 60.
        uint256 a1 = pool.usdcBalance(workerA);
        uint256 b1 = pool.usdcBalance(workerB);
        uint256 r1 = _rem(ch);
        uint256 net2 = _settle(ch, 200e6, _e2(workerA, 100e6, workerB, 90e6));
        assertEq(pool.usdcBalance(workerA) - a1, (net2 * 40e6) / 100e6);
        assertEq(pool.usdcBalance(workerB) - b1, (net2 * 60e6) / 100e6);
        assertEq(_rem(ch) - r1, net2 - (net2 * 40e6) / 100e6 - (net2 * 60e6) / 100e6);

        assertEq(_paid(ch, workerA), 100e6);
        assertEq(_paid(ch, workerB), 90e6);
        assertEq(_settled(ch), 200e6);
        assertEq(pool.totalUsdcOwed() + pool.totalUsdcHeld(), net1 + net2);
        _assertSolvent();
    }

    function test_remainder_roundingDust() public {
        bytes32 ch = _reserve(bytes32(uint256(2)), 1000e6);
        Entry[] memory es = new Entry[](3);
        es[0] = Entry(workerA, 1);
        es[1] = Entry(workerB, 1);
        es[2] = Entry(workerC, 1);
        uint256 net = _settle(ch, 3, es);
        // delta 3 → platform fee 0 (floor), gross 3, operator fee 0 → net 3.
        assertEq(net, 3);
        assertEq(pool.usdcBalance(workerA), 1);
        assertEq(pool.usdcBalance(workerB), 1);
        assertEq(pool.usdcBalance(workerC), 1);
        assertEq(pool.usdcBalance(remainderSink), 0);

        // 7 units, A worth 1 of 3 → floor dust lands in remainder.
        uint256 net2 = _settle(ch, 1000, _e2(workerA, 333, workerB, 334));
        uint256 aGot = pool.usdcBalance(workerA) - 1;
        uint256 bGot = pool.usdcBalance(workerB) - 1;
        assertEq(aGot, (net2 * 332) / 997);
        assertEq(bGot, (net2 * 333) / 997);
        assertEq(_rem(ch), net2 - aGot - bGot);
        assertGt(_rem(ch), 0);
        _assertSolvent();
    }

    function test_noTail_allToRemainder() public {
        bytes32 ch = _reserve(bytes32(uint256(3)), 100e6);
        uint256 net = _settleRaw(ch, 50e6, _head(50e6));
        assertEq(_rem(ch), net);
        _assertSolvent();
    }

    function test_operatorFee_appliedBeforeSplit() public {
        bytes32 ch = _reserve(bytes32(uint256(4)), 100e6);
        uint256 feeBefore = usdc.balanceOf(operator);
        uint256 net = _settle(ch, 100e6, _e1(workerA, 100e6));
        uint256 gross = 100e6 - (100e6 * channels.PLATFORM_FEE_BPS()) / 10_000;
        uint256 fee = (gross * pool.operatorFeeBps()) / 10_000;
        assertEq(usdc.balanceOf(operator) - feeBefore, fee, "operator fee paid out");
        assertEq(net, gross - fee);
        assertEq(pool.usdcBalance(workerA), net, "worker gets 100% of net");
        assertEq(pool.usdcBalance(remainderSink), 0);
        _assertSolvent();
    }

    function test_operatorFeeZero_workerGetsFullGross() public {
        vm.prank(owner);
        pool.setOperatorFee(0, address(0));
        bytes32 ch = _reserve(bytes32(uint256(5)), 100e6);
        uint256 net = _settle(ch, 100e6, _e1(workerA, 100e6));
        assertEq(net, 100e6 - (100e6 * channels.PLATFORM_FEE_BPS()) / 10_000);
        assertEq(pool.usdcBalance(workerA), net);
    }

    // ─── Clamping and monotonicity ──────────────────────────────────

    function test_sumExceedsDelta_clamped() public {
        bytes32 ch = _reserve(bytes32(uint256(6)), 1000e6);
        uint256 net = _settle(ch, 100e6, _e2(workerA, 80e6, workerB, 80e6));
        assertEq(pool.usdcBalance(workerA), (net * 80e6) / 100e6, "A full");
        assertEq(pool.usdcBalance(workerB), (net * 20e6) / 100e6, "B clamped to remaining 20");
        assertEq(_rem(ch), net - (net * 80e6) / 100e6 - (net * 20e6) / 100e6);
        // B's stored value is what was paid, so the clamped 60 stays owed.
        assertEq(_paid(ch, workerB), 20e6);

        // The next settlement pays B's carried-over 60 from its delta of 100.
        uint256 b1 = pool.usdcBalance(workerB);
        uint256 net2 = _settle(ch, 200e6, _e2(workerA, 80e6, workerB, 80e6));
        assertEq(pool.usdcBalance(workerB) - b1, (net2 * 60e6) / 100e6, "carried over");
        assertEq(_paid(ch, workerB), 80e6);
        (uint128 settled, uint128 credited) = pool.workerCredit(ch, workerB);
        assertEq(settled, 200e6);
        assertEq(credited, 80e6);
        _assertSolvent();
    }

    function test_clampedAttributionNeverPaysTwice() public {
        bytes32 ch = _reserve(bytes32(uint256(61)), 1000e6);
        // A's 150 lands in a delta of 100 with nothing held: 100 is paid now.
        _settle(ch, 100e6, _e1(workerA, 150e6));
        assertEq(_paid(ch, workerA), 100e6);
        // Later deltas pay the remaining 50 and no more.
        uint256 a1 = pool.usdcBalance(workerA);
        uint256 net = _settle(ch, 300e6, _e1(workerA, 150e6));
        assertEq(pool.usdcBalance(workerA) - a1, (net * 50e6) / 200e6);
        assertEq(_paid(ch, workerA), 150e6);
        uint256 a2 = pool.usdcBalance(workerA);
        _settle(ch, 400e6, _e1(workerA, 150e6));
        assertEq(pool.usdcBalance(workerA), a2, "nothing paid twice");
        _assertSolvent();
    }

    /// Headroom settled before the buyer attributed it: the buyer signs ahead
    /// (unattributed), the pool settles that, then the buyer re-signs one unit
    /// higher with the worker's tail. The worker is paid in full from what the
    /// earlier settlement held, even when that auth is the channel's last.
    function test_attributionAfterItsHeadroomSettledIsPaidFromWhatItHeld() public {
        bytes32 ch = _reserve(bytes32(uint256(62)), 1000e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        (uint256 heldGross, uint256 heldNet) = pool.heldUnattributed(ch);
        assertEq(heldGross, 500e6);
        assertEq(heldNet, net1);
        assertEq(pool.usdcBalance(remainderSink), 0, "held, not yet the remainder's");

        bytes memory metadata = _meta(500e6 + 1, _e1(workerA, 100e6));
        bytes memory sig = _signSpend(ch, 500e6 + 1, metadata);
        vm.prank(operator);
        uint256 net2 = pool.close(ch, 500e6 + 1, metadata, sig);
        assertEq(_paid(ch, workerA), 100e6);
        // 1 unit from the close's own delta, 99,999,999 from what the first settlement held.
        assertEq(pool.usdcBalance(workerA), net2 + (net1 * (100e6 - 1)) / 500e6);
        // Closed: once the claim window passes, the rest of what was held is the remainder's.
        _releaseAfterWindow(ch);
        (heldGross, heldNet) = pool.heldUnattributed(ch);
        assertEq(heldGross + heldNet, 0);
        assertEq(pool.usdcBalance(remainderSink), net1 - (net1 * (100e6 - 1)) / 500e6);
        _assertSolvent();
    }

    /// Prepaid headroom keeps backing worker answers across advancing settlements,
    /// not just the first one after it.
    function test_heldHeadroomPaysSuccessiveWorkerAnswers() public {
        bytes32 ch = _reserve(bytes32(uint256(63)), 1000e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        // Two answers of 100 each, each signed one unit higher.
        uint256 net2 = _settle(ch, 500e6 + 1, _e1(workerA, 100e6));
        uint256 net3 = _settle(ch, 500e6 + 2, _e1(workerA, 200e6));
        assertEq(_paid(ch, workerA), 200e6, "both answers paid in full");
        uint256 fromHeld = (net1 * (100e6 - 1)) / 500e6;
        fromHeld += ((net1 - fromHeld) * (100e6 - 1)) / (400e6 + 1);
        assertEq(pool.usdcBalance(workerA), net2 + net3 + fromHeld);
        assertEq(pool.usdcBalance(remainderSink), 0, "the rest stays held while the channel is open");
        (uint256 heldGross,) = pool.heldUnattributed(ch);
        assertEq(heldGross, 300e6 + 2);
        _assertSolvent();
    }

    /// Held USDC keeps the reward epoch it settled in: its weight is reserved
    /// there at settlement, so pulling and claiming that epoch's ANTS before
    /// the attribution arrives never gives its share to anyone else.
    function test_heldValueKeepsTheEpochItSettledIn() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(65)), 1000e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        assertEq(pool.epochHeldWeight(address(emissions), e0), net1);
        assertEq(pool.epochTotalWeight(address(emissions), e0), net1);

        vm.warp(block.timestamp + EPOCH_DURATION);
        uint256 e1 = emissions.currentEpoch();
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        uint256 pot0 = pool.epochAnts(address(emissions), e0);
        assertGt(pot0, 0);
        // Nobody holds e0's weight yet, so nobody can claim its ANTS.
        assertEq(pool.pendingAnts(remainderSink, address(emissions), _epochs1(e0)), 0);

        // In e1, the buyer attributes 100 of that headroom to A.
        _settle(ch, 500e6 + 1, _e1(workerA, 100e6));
        uint256 fromHeld = (net1 * (100e6 - 1)) / 500e6;
        assertEq(pool.epochWeight(address(emissions), e0, workerA), fromHeld, "A's held credit weighs in e0");
        assertEq(pool.epochHeldWeight(address(emissions), e0), net1 - fromHeld);
        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs1(e0));
        assertEq(ants.balanceOf(workerA), (pot0 * fromHeld) / net1);
        assertGt(pool.epochWeight(address(emissions), e1, workerA), 0, "the fresh unit weighs in e1");

        // Closing gives the rest, and its share of e0, to the remainder.
        bytes memory metadata = _meta(500e6 + 2, _e1(workerA, 100e6));
        bytes memory sig = _signSpend(ch, 500e6 + 2, metadata);
        vm.prank(operator);
        pool.close(ch, 500e6 + 2, metadata, sig);
        _releaseAfterWindow(ch);
        assertEq(pool.epochHeldWeight(address(emissions), e0), 0);
        assertEq(pool.epochWeight(address(emissions), e0, remainderSink), net1 - fromHeld);
        assertEq(pool.pendingAnts(remainderSink, address(emissions), _epochs1(e0)), (pot0 * (net1 - fromHeld)) / net1);
        _assertSolvent();
    }

    /// Headroom held and used up over and over, all in one epoch, leaves
    /// nothing behind: closing costs the same however often that happened.
    function test_closeCostDoesNotGrowWithUsedUpHolds() public {
        // The first close also pays for the accounts and contracts every close reads.
        _closeGasAfterHoldCycles(bytes32(uint256(66)), 1);
        uint256 few = _closeGasAfterHoldCycles(bytes32(uint256(67)), 5);
        uint256 many = _closeGasAfterHoldCycles(bytes32(uint256(68)), 400);
        assertApproxEqAbs(many, few, 5_000, "close cost grew with used-up holds");
        _assertSolvent();
    }

    /// Hold 2 USDC and attribute them all to a worker, `cycles` times, then
    /// hold once more and close: the gas that close used.
    function _closeGasAfterHoldCycles(bytes32 salt, uint256 cycles) internal returns (uint256 used) {
        bytes32 ch = _reserve(salt, 1000e6);
        uint128 cumulative;
        uint128 attributed;
        for (uint256 i = 0; i < cycles; i++) {
            cumulative += 2e6;
            _settle(ch, cumulative, _e1(workerA, attributed));
            cumulative += 1;
            attributed += 2e6 + 1;
            _settle(ch, cumulative, _e1(workerA, attributed));
            (uint256 heldGross,) = pool.heldUnattributed(ch);
            assertEq(heldGross, 0, "the hold was used up");
        }
        cumulative += 10e6;
        _settle(ch, cumulative, _e1(workerA, attributed));
        bytes memory metadata = _meta(cumulative, _e1(workerA, attributed));
        bytes memory sig = _signSpend(ch, cumulative, metadata);
        vm.prank(operator);
        uint256 before = gasleft();
        pool.close(ch, cumulative, metadata, sig);
        used = before - gasleft();
        assertEq(_paid(ch, workerA), attributed);
    }

    /// A channel holds from at most MAX_HELD_CHUNKS reward epochs: holding from
    /// one more gives the oldest epoch's hold to the remainder, with its weight.
    function test_holdingFromOneEpochTooManyReleasesTheOldest() public {
        uint256 max = pool.MAX_HELD_CHUNKS();
        bytes32 ch = _reserve(bytes32(uint256(69)), 1000e6);
        uint256 e0 = emissions.currentEpoch();
        uint128 cumulative;
        uint256 firstNet;
        uint256 total;
        for (uint256 i = 0; i < max; i++) {
            cumulative += 10e6;
            uint256 net = _settle(ch, cumulative, new Entry[](0));
            if (i == 0) firstNet = net;
            total += net;
            vm.warp(block.timestamp + EPOCH_DURATION);
        }
        assertEq(pool.usdcBalance(remainderSink), 0, "all still held");
        assertEq(pool.totalUsdcHeld(), total);

        cumulative += 10e6;
        total += _settle(ch, cumulative, new Entry[](0));
        assertEq(pool.usdcBalance(remainderSink), firstNet, "the oldest epoch's hold is the remainder's");
        assertEq(pool.epochHeldWeight(address(emissions), e0), 0);
        assertEq(pool.epochWeight(address(emissions), e0, remainderSink), firstNet);
        (uint256 heldGross, uint256 heldNet) = pool.heldUnattributed(ch);
        assertEq(heldGross, max * 10e6);
        assertEq(heldNet, total - firstNet);
        assertEq(pool.totalUsdcHeld(), total - firstNet);

        // A tail is paid from what is still held, oldest first, and close releases the rest.
        cumulative += 1;
        bytes memory metadata = _meta(cumulative, _e1(workerA, 15e6));
        bytes memory sig = _signSpend(ch, cumulative, metadata);
        vm.prank(operator);
        total += pool.close(ch, cumulative, metadata, sig);
        _releaseAfterWindow(ch);
        assertEq(_paid(ch, workerA), 15e6);
        assertEq(pool.totalUsdcHeld(), 0);
        assertEq(pool.usdcBalance(workerA) + pool.usdcBalance(remainderSink), total);
        _assertSolvent();
    }

    function test_releaseHeld_onlyOnceTheChannelIsNoLongerActive() public {
        bytes32 ch = _reserve(bytes32(uint256(64)), 1000e6);
        uint256 net = _settle(ch, 100e6, new Entry[](0));
        vm.expectRevert(AntseedColonyPool.ChannelStillActive.selector);
        pool.releaseHeld(ch);
        // The buyer times the channel out and withdraws: no settlement will come.
        vm.prank(buyerOperator);
        channels.requestClose(ch);
        vm.warp(block.timestamp + channels.TIMEOUT_GRACE_PERIOD() + 1);
        vm.prank(buyerOperator);
        channels.withdraw(ch);
        // The pool did not close it, so the first release starts the claim window.
        pool.releaseHeld(ch);
        uint256 releaseAt = block.timestamp + pool.HELD_CLAIM_WINDOW();
        assertEq(pool.heldReleaseAt(ch), releaseAt);
        assertEq(pool.totalUsdcHeld(), net, "still claimable by a buyer-signed tail");
        vm.warp(releaseAt - 1);
        vm.expectRevert(abi.encodeWithSelector(AntseedColonyPool.HeldStillClaimable.selector, releaseAt));
        pool.releaseHeld(ch);
        vm.warp(releaseAt);
        pool.releaseHeld(ch);
        assertEq(pool.usdcBalance(remainderSink), net);
        assertEq(pool.totalUsdcHeld(), 0);
        _assertSolvent();
    }

    function test_releaseHeldFrom_aChannelsContractTheRegistryReplaced() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(66)), 1000e6);
        uint256 net = _settle(ch, 100e6, new Entry[](0));
        vm.prank(buyerOperator);
        channels.requestClose(ch);
        vm.warp(block.timestamp + channels.TIMEOUT_GRACE_PERIOD() + 1);
        vm.prank(buyerOperator);
        channels.withdraw(ch);
        // The registry moves to new Channels before anyone released the old channel's hold.
        AntseedChannels replacement = new AntseedChannels(address(antseedRegistry));
        antseedRegistry.setChannels(address(replacement));
        pool.releaseHeld(ch);
        assertEq(pool.totalUsdcHeld(), net, "the current contract has nothing held for it");
        (uint256 heldNow,) = pool.heldUnattributed(ch);
        assertEq(heldNow, 0);
        (uint256 heldGross, uint256 heldNet) = pool.heldUnattributedFrom(address(channels), ch);
        assertEq(heldGross, 100e6);
        assertEq(heldNet, net);
        pool.releaseHeldFrom(address(channels), ch);
        vm.warp(block.timestamp + pool.HELD_CLAIM_WINDOW());
        pool.releaseHeldFrom(address(channels), ch);
        assertEq(pool.usdcBalance(remainderSink), net);
        assertEq(pool.totalUsdcHeld(), 0);
        assertEq(pool.epochHeldWeight(address(emissions), e0), 0);
        assertEq(pool.epochWeight(address(emissions), e0, remainderSink), net);
        _assertSolvent();
    }

    function test_clampZeroesTrailingEntries() public {
        bytes32 ch = _reserve(bytes32(uint256(7)), 1000e6);
        Entry[] memory es = new Entry[](3);
        es[0] = Entry(workerA, 100e6);
        es[1] = Entry(workerB, 50e6);
        es[2] = Entry(workerC, 50e6);
        uint256 net = _settle(ch, 100e6, es);
        assertEq(pool.usdcBalance(workerA), net);
        assertEq(pool.usdcBalance(workerB), 0);
        assertEq(pool.usdcBalance(workerC), 0);
    }

    function test_decreasingWorkerCumulative_ignored() public {
        bytes32 ch = _reserve(bytes32(uint256(8)), 1000e6);
        _settle(ch, 100e6, _e2(workerA, 60e6, workerB, 40e6));
        uint256 a1 = pool.usdcBalance(workerA);
        uint256 b1 = pool.usdcBalance(workerB);

        // A goes "down" to 10 (ignored), B grows by 50.
        uint256 net = _settle(ch, 200e6, _e2(workerA, 10e6, workerB, 90e6));
        assertEq(pool.usdcBalance(workerA), a1, "A unchanged");
        assertEq(_paid(ch, workerA), 60e6, "A stored value never decreases");
        assertEq(pool.usdcBalance(workerB) - b1, (net * 50e6) / 100e6);
        assertEq(_paid(ch, workerB), 90e6);

        // A returns to 70: only the 10 above its high-water mark counts.
        uint256 a2 = pool.usdcBalance(workerA);
        uint256 net3 = _settle(ch, 300e6, _e2(workerA, 70e6, workerB, 90e6));
        assertEq(pool.usdcBalance(workerA) - a2, (net3 * 10e6) / 100e6);
        _assertSolvent();
    }

    function test_workerCumulativesArePerChannel() public {
        bytes32 ch1 = _reserve(bytes32(uint256(9)), 1000e6);
        bytes32 ch2 = _reserve(bytes32(uint256(10)), 1000e6);
        _settle(ch1, 100e6, _e1(workerA, 100e6));
        uint256 a1 = pool.usdcBalance(workerA);
        uint256 net = _settle(ch2, 50e6, _e1(workerA, 50e6));
        assertEq(pool.usdcBalance(workerA) - a1, net, "fresh channel starts from zero");
    }

    // ─── Malformed tails never revert ───────────────────────────────

    function test_malformed_badMagic() public {
        bytes memory m = abi.encodePacked(_head(100e6), _entries(_e1(workerA, 100e6)), uint8(1), keccak256("nope"));
        _assertAllToRemainder(m, workerA);
    }

    function test_malformed_countZero() public {
        bytes memory m = abi.encodePacked(_head(100e6), _entries(_e1(workerA, 100e6)), uint8(0), MAGIC);
        _assertAllToRemainder(m, workerA);
    }

    function test_malformed_countAboveMax() public {
        Entry[] memory es = new Entry[](9);
        for (uint256 i = 0; i < 9; i++) {
            es[i] = Entry(address(uint160(0x1000 + i)), 1e6);
        }
        _assertAllToRemainder(_meta(100e6, es), address(0x1000));
    }

    function test_malformed_countLargerThanEntries() public {
        // Claims 8 entries but only 1 present, and the head is too short to
        // hide the other 7 → length check fails.
        bytes memory m = abi.encodePacked(
            abi.encode(uint256(4), uint256(1), uint256(1), uint256(1)), _entries(_e1(workerA, 100e6)), uint8(8), MAGIC
        );
        _assertAllToRemainder(m, workerA);
    }

    function test_malformed_unsorted() public {
        _assertAllToRemainder(_meta(100e6, _e2(workerB, 50e6, workerA, 50e6)), workerA);
    }

    function test_malformed_duplicate() public {
        _assertAllToRemainder(_meta(100e6, _e2(workerA, 50e6, workerA, 50e6)), workerA);
    }

    function test_malformed_zeroAddress() public {
        _assertAllToRemainder(_meta(100e6, _e2(address(0), 50e6, workerA, 50e6)), workerA);
    }

    function test_malformed_headTooShort() public {
        // 4-word (legacy v1) head + valid-looking tail: below 256 + 33 + 36.
        bytes memory m =
            abi.encodePacked(abi.encode(uint256(1), uint256(1), uint256(1), uint256(1)), _tail(_e1(workerA, 100e6)));
        _assertAllToRemainder(m, workerA);
    }

    function test_malformed_tinyMetadata() public {
        _assertAllToRemainder(hex"01", workerA);
        _assertAllToRemainder(abi.encodePacked(MAGIC), workerA);
        _assertAllToRemainder("", workerA);
    }

    function test_parseWorkerTail_shortMetadataIsEmpty() public view {
        uint256[3] memory lengths = [uint256(0), 1, 32];
        for (uint256 i = 0; i < lengths.length; i++) {
            (address[] memory ws, uint128[] memory as_) = tails.parseWorkerTail(new bytes(lengths[i]));
            assertEq(ws.length, 0);
            assertEq(as_.length, 0);
        }
    }

    function test_parseWorkerTail() public view {
        (address[] memory ws, uint128[] memory as_) = tails.parseWorkerTail(_meta(1, _e2(workerA, 5, workerB, 7)));
        assertEq(ws.length, 2);
        assertEq(ws[0], workerA);
        assertEq(as_[1], 7);
        (ws,) = tails.parseWorkerTail(_meta(1, _e2(workerB, 5, workerA, 7)));
        assertEq(ws.length, 0);
    }

    // ─── close / topUp paths ────────────────────────────────────────

    function test_close_attributesFinalDelta() public {
        bytes32 ch = _reserve(bytes32(uint256(20)), 1000e6);
        _settle(ch, 100e6, _e2(workerA, 50e6, workerB, 50e6));
        uint256 a1 = pool.usdcBalance(workerA);
        uint256 b1 = pool.usdcBalance(workerB);

        bytes memory m = _meta(160e6, _e2(workerA, 110e6, workerB, 50e6));
        bytes memory sig = _signSpend(ch, 160e6, m);
        vm.prank(operator);
        uint256 net = pool.close(ch, 160e6, m, sig);
        assertEq(pool.usdcBalance(workerA) - a1, net, "A served all 60 of the final delta");
        assertEq(pool.usdcBalance(workerB), b1);
        _assertSolvent();
    }

    function test_close_atSettled_ignoresUnsignedTail() public {
        bytes32 ch = _reserve(bytes32(uint256(21)), 1000e6);
        _settle(ch, 100e6, _e1(workerA, 100e6));
        // finalAmount == settled: AntseedChannels verifies no signature, so the
        // operator could pass any metadata. It must not move worker cursors.
        bytes memory forged = _meta(100e6, _e2(workerA, 100e6, workerB, type(uint128).max));
        vm.prank(operator);
        uint256 net = pool.close(ch, 100e6, forged, "");
        assertEq(net, 0);
        assertEq(_paid(ch, workerB), 0);
        assertEq(pool.usdcBalance(workerB), 0);
    }

    function test_topUp_attributes() public {
        bytes32 ch = _reserve(bytes32(uint256(22)), 100e6);
        _setupBuyer(100e6);
        bytes memory m = _meta(90e6, _e2(workerA, 30e6, workerB, 60e6));
        bytes memory spendSig = _signSpend(ch, 90e6, m);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory reserveSig = _signReserve(ch, 200e6, deadline);
        vm.prank(operator);
        uint256 net = pool.topUp(ch, 90e6, m, spendSig, 200e6, deadline, reserveSig);
        assertGt(net, 0);
        assertEq(pool.usdcBalance(workerA), (net * 30e6) / 90e6);
        assertEq(pool.usdcBalance(workerB), (net * 60e6) / 90e6);
        assertEq(_settled(ch), 90e6);
        _assertSolvent();
    }

    function test_topUp_withoutNewSpend_ignoresTail() public {
        bytes32 ch = _reserve(bytes32(uint256(23)), 100e6);
        _settle(ch, 90e6, _e1(workerA, 90e6));
        _setupBuyer(100e6);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory reserveSig = _signReserve(ch, 200e6, deadline);
        // cumulativeAmount <= settled → spendingSig is ignored by channels.
        bytes memory forged = _meta(90e6, _e2(workerA, 90e6, workerB, 1e30));
        vm.prank(operator);
        uint256 net = pool.topUp(ch, 90e6, forged, "", 200e6, deadline, reserveSig);
        assertEq(net, 0);
        assertEq(_paid(ch, workerB), 0);
    }

    /// At the reserve ceiling the buyer cannot advance, so it signs the worker's
    /// tail at the settled amount. AntseedChannels checks no signature there;
    /// the pool checks it and pays the tail from what the channel held.
    function test_close_atSettled_paysABuyerSignedTailFromWhatItHeld() public {
        bytes32 ch = _reserve(bytes32(uint256(24)), 500e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        bytes memory m = _meta(500e6, _e1(workerA, 100e6));
        bytes memory sig = _signSpend(ch, 500e6, m);
        vm.prank(operator);
        uint256 net = pool.close(ch, 500e6, m, sig);
        assertEq(net, 0);
        assertEq(_paid(ch, workerA), 100e6);
        assertEq(pool.usdcBalance(workerA), (net1 * 100e6) / 500e6);
        // Closed: once the claim window passes, the rest of what was held is the remainder's.
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(remainderSink), net1 - (net1 * 100e6) / 500e6);
        _assertSolvent();
    }

    function test_atSettled_ignoresATailSignedByAnyoneButTheBuyer() public {
        bytes32 ch = _reserve(bytes32(uint256(25)), 500e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        bytes memory m = _meta(500e6, _e1(workerA, 100e6));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            OPERATOR_PK, _digest(keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, ch, uint256(500e6), keccak256(m))))
        );
        vm.prank(operator);
        pool.close(ch, 500e6, m, abi.encodePacked(r, s, v));
        assertEq(_paid(ch, workerA), 0);
        assertEq(pool.usdcBalance(workerA), 0);
        // Nor can the same signature pay from the hold afterwards.
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.attributeHeld(ch, 500e6, m, abi.encodePacked(r, s, v));
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(remainderSink), net1);
        _assertSolvent();
    }

    function test_topUp_atSettled_paysABuyerSignedTailFromWhatItHeld() public {
        bytes32 ch = _reserve(bytes32(uint256(26)), 100e6);
        uint256 net1 = _settle(ch, 90e6, new Entry[](0));
        _setupBuyer(100e6);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory reserveSig = _signReserve(ch, 200e6, deadline);
        bytes memory m = _meta(90e6, _e1(workerA, 45e6));
        bytes memory spendSig = _signSpend(ch, 90e6, m);
        vm.prank(operator);
        pool.topUp(ch, 90e6, m, spendSig, 200e6, deadline, reserveSig);
        assertEq(_paid(ch, workerA), 45e6);
        assertEq(pool.usdcBalance(workerA), net1 / 2);
        (uint256 heldGross,) = pool.heldUnattributed(ch);
        assertEq(heldGross, 45e6, "the rest stays held while the channel is open");
        // The same tail again (on close) pays nothing more.
        uint256 paidA = pool.usdcBalance(workerA);
        vm.prank(operator);
        pool.close(ch, 90e6, m, spendSig);
        assertEq(pool.usdcBalance(workerA), paidA);
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(remainderSink), net1 - paidA);
        _assertSolvent();
    }

    // ─── Late tails (attributeHeld) ─────────────────────────────────

    uint128 constant HEADROOM = 500_000; // $0.50, the node's default maxPerRequestUsdc

    /// The operator settles the buyer's older headroom auth (no new tail)
    /// instead of the newer one crediting the worker, then closes at the
    /// settled amount, which needs no signature. Closing releases nothing: the
    /// seller still pays the newer auth's tail from what the channel held
    /// during the claim window. The worker cannot submit it itself.
    function test_staleSettleThenCloseAtDefaultHeadroom_workerStillPaid() public {
        bytes32 ch = _reserve(bytes32(uint256(7003)), 10e6);
        uint128 base = 1e6; // $1 already counted and attributed
        _settleRaw(ch, base, _meta(base, _e1(workerA, base)));
        uint256 paidBefore = pool.usdcBalance(workerA);
        // Seller prompt: the buyer signs headroom, no new tail.
        bytes memory hMeta = _meta(base + HEADROOM, _e1(workerA, base));
        bytes memory hSig = _signSpend(ch, base + HEADROOM, hMeta);
        // The worker's answers worth $0.45 verify; the buyer re-signs +1 crediting them.
        bytes memory aMeta = _meta(base + HEADROOM + 1, _e1(workerA, base + 450_000));
        bytes memory aSig = _signSpend(ch, base + HEADROOM + 1, aMeta);

        vm.prank(operator);
        uint256 net = pool.settle(ch, base + HEADROOM, hMeta, hSig);
        vm.prank(operator);
        pool.close(ch, base + HEADROOM, "", "");
        assertEq(pool.usdcBalance(remainderSink), 0, "nothing released at close");
        assertEq(pool.heldReleaseAt(ch), block.timestamp + pool.HELD_CLAIM_WINDOW());

        vm.prank(workerA);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeld(ch, base + HEADROOM + 1, aMeta, aSig);
        // Late in the window, before anyone can release the hold.
        vm.warp(block.timestamp + pool.HELD_CLAIM_WINDOW() - 1);
        vm.expectRevert();
        pool.releaseHeld(ch);
        vm.prank(operator);
        pool.attributeHeld(ch, base + HEADROOM + 1, aMeta, aSig);
        uint256 owed = (net * 450_000) / HEADROOM;
        assertEq(pool.usdcBalance(workerA) - paidBefore, owed, "worker paid for the headroom answers");
        assertEq(_paid(ch, workerA), base + 450_000);

        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(remainderSink), net - owed, "only the unattributed rest");
        _assertSolvent();
    }

    /// The same at a large headroom: the honest auth can no longer settle once
    /// the channel closed, but the seller still pays its tail from the hold.
    function test_staleSettleThenClose_largeHeadroom_workerStillPaid() public {
        bytes32 ch = _reserve(bytes32(uint256(9001)), 1000e6);
        bytes memory headroomMeta = _meta(500e6, new Entry[](0));
        bytes memory headroomSig = _signSpend(ch, 500e6, headroomMeta);
        bytes memory goodMeta = _meta(500e6 + 1, _e1(workerA, 400e6));
        bytes memory goodSig = _signSpend(ch, 500e6 + 1, goodMeta);

        vm.prank(operator);
        uint256 net = pool.settle(ch, 500e6, headroomMeta, headroomSig);
        vm.prank(operator);
        pool.close(ch, 500e6, "", "");
        vm.prank(operator);
        vm.expectRevert();
        pool.close(ch, 500e6 + 1, goodMeta, goodSig);

        vm.prank(operator);
        pool.attributeHeld(ch, 500e6 + 1, goodMeta, goodSig);
        assertEq(pool.usdcBalance(workerA), (net * 400e6) / 500e6);
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(workerA) + pool.usdcBalance(remainderSink), net);
        _assertSolvent();
    }

    /// The same without a close: the operator settles the stale auth and lets
    /// the buyer time the channel out. Releasing first only starts the window.
    function test_staleSettleThenTimeout_workerStillPaid() public {
        bytes32 ch = _reserve(bytes32(uint256(9003)), 1000e6);
        bytes memory headroomMeta = _meta(500e6, new Entry[](0));
        uint256 net = _settleRaw(ch, 500e6, headroomMeta);
        bytes memory goodMeta = _meta(500e6 + 1, _e1(workerA, 400e6));
        bytes memory goodSig = _signSpend(ch, 500e6 + 1, goodMeta);
        vm.prank(buyerOperator);
        channels.requestClose(ch);
        vm.warp(block.timestamp + channels.TIMEOUT_GRACE_PERIOD() + 1);
        vm.prank(buyerOperator);
        channels.withdraw(ch);
        pool.releaseHeld(ch);
        assertEq(pool.usdcBalance(remainderSink), 0);

        vm.prank(operator);
        pool.attributeHeld(ch, 500e6 + 1, goodMeta, goodSig);
        assertEq(pool.usdcBalance(workerA), (net * 400e6) / 500e6);
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(workerA) + pool.usdcBalance(remainderSink), net);
        _assertSolvent();
    }

    /// At the reserve ceiling no auth can advance, so the buyer signs the
    /// worker's tail at the settled amount, and the seller closes with no
    /// authorization at all. The worker's answer is still paid from the hold.
    function test_reserveCeiling_closeWithNoAdvancePossible_workerStillPaid() public {
        bytes32 ch = _reserve(bytes32(uint256(9005)), 100e6);
        uint256 net = _settle(ch, 100e6, new Entry[](0));
        bytes memory m = _meta(100e6, _e1(workerA, 30e6));
        bytes memory sig = _signSpend(ch, 100e6, m);
        // An advance is impossible: Channels refuses any amount above the deposit.
        bytes memory over = _meta(100e6 + 1, _e1(workerA, 30e6));
        bytes memory overSig = _signSpend(ch, 100e6 + 1, over);
        vm.prank(operator);
        vm.expectRevert();
        pool.close(ch, 100e6 + 1, over, overSig);

        vm.prank(operator);
        pool.close(ch, 100e6, "", "");
        vm.prank(operator);
        pool.attributeHeld(ch, 100e6, m, sig);
        assertEq(_paid(ch, workerA), 30e6);
        assertEq(pool.usdcBalance(workerA), (net * 30e6) / 100e6);
        _releaseAfterWindow(ch);
        assertEq(pool.usdcBalance(remainderSink), net - (net * 30e6) / 100e6);
        _assertSolvent();
    }

    /// The seller need not settle to pay a tail: it can pay it from the hold
    /// while the channel is open, and settling that auth later pays nothing twice.
    function test_attributeHeld_whileOpen_thenSettlingTheSameAuthPaysNothingTwice() public {
        bytes32 ch = _reserve(bytes32(uint256(9006)), 1000e6);
        uint256 net1 = _settle(ch, 500e6, new Entry[](0));
        bytes memory m = _meta(500e6 + 1, _e1(workerA, 100e6));
        bytes memory sig = _signSpend(ch, 500e6 + 1, m);
        vm.prank(operator);
        pool.attributeHeld(ch, 500e6 + 1, m, sig);
        uint256 paid = (net1 * 100e6) / 500e6;
        assertEq(pool.usdcBalance(workerA), paid);
        assertEq(_settled(ch), 500e6, "nothing settled");

        vm.prank(operator);
        uint256 net2 = pool.settle(ch, 500e6 + 1, m, sig);
        assertEq(pool.usdcBalance(workerA), paid, "the tail was already paid");
        (uint256 heldGross, uint256 heldNet) = pool.heldUnattributed(ch);
        assertEq(heldGross, 400e6 + 1);
        assertEq(heldNet, net1 - paid + net2);
        _assertSolvent();
    }

    function test_attributeHeld_refusals() public {
        // Nothing held.
        bytes32 paidUp = _reserve(bytes32(uint256(9007)), 100e6);
        bytes memory full = _meta(100e6, _e1(workerA, 100e6));
        _settleRaw(paidUp, 100e6, full);
        bytes memory fullSig = _signSpend(paidUp, 100e6, full);
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeld(paidUp, 100e6, full, fullSig);

        bytes32 ch = _reserve(bytes32(uint256(9008)), 100e6);
        _settle(ch, 50e6, new Entry[](0));
        // No tail, or a malformed one.
        bytes memory bare = _head(60e6);
        bytes memory bareSig = _signSpend(ch, 60e6, bare);
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeld(ch, 60e6, bare, bareSig);
        // Signed by anyone but the buyer, or for another amount.
        bytes memory m = _meta(60e6, _e1(workerA, 20e6));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            OPERATOR_PK, _digest(keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, ch, uint256(60e6), keccak256(m))))
        );
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.attributeHeld(ch, 60e6, m, abi.encodePacked(r, s, v));
        bytes memory sig = _signSpend(ch, 60e6, m);
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.attributeHeld(ch, 61e6, m, sig);
        // A made-up channels contract has nothing held under it.
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeldFrom(address(0xBAD), ch, 60e6, m, sig);
        // Anyone but an operator, even with the buyer's valid auth.
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeld(ch, 60e6, m, sig);

        vm.prank(operator);
        pool.attributeHeld(ch, 60e6, m, sig);
        assertEq(_paid(ch, workerA), 20e6);
        // The same tail again pays nothing more.
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeld(ch, 60e6, m, sig);

        // Once released, a late tail finds nothing.
        vm.prank(operator);
        pool.close(ch, 50e6, "", "");
        _releaseAfterWindow(ch);
        bytes memory late = _meta(70e6, _e1(workerA, 40e6));
        bytes memory lateSig = _signSpend(ch, 70e6, late);
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeld(ch, 70e6, late, lateSig);
        _assertSolvent();
    }

    function test_attributeHeldFrom_aChannelsContractTheRegistryReplaced() public {
        bytes32 ch = _reserve(bytes32(uint256(9009)), 100e6);
        uint256 net = _settle(ch, 100e6, new Entry[](0));
        bytes memory m = _meta(100e6, _e1(workerA, 50e6));
        bytes memory sig = _signSpend(ch, 100e6, m);
        antseedRegistry.setChannels(address(new AntseedChannels(address(antseedRegistry))));
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.attributeHeld(ch, 100e6, m, sig);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeldFrom(address(channels), ch, 100e6, m, sig);
        vm.prank(operator);
        pool.attributeHeldFrom(address(channels), ch, 100e6, m, sig);
        assertEq(pool.usdcBalance(workerA), net / 2);
        _assertSolvent();
    }

    /// A buyer cannot take back what its workers earned by signing a tail that
    /// credits an address of its own and submitting it: only the seller pays
    /// tails from the hold, and it pays the one its admission accepted.
    function test_attributeHeld_buyerCannotPayASockpuppetTail() public {
        bytes32 ch = _reserve(bytes32(uint256(9010)), 1000e6);
        uint256 net = _settle(ch, 500e6, new Entry[](0));
        address sockpuppet = address(0x500C);
        // The tail the seller admitted, and one at the same amount crediting the buyer's own address.
        bytes memory honest = _meta(500e6, _e1(workerA, 400e6));
        bytes memory honestSig = _signSpend(ch, 500e6, honest);
        bytes memory redirect = _meta(500e6, _e1(sockpuppet, 500e6));
        bytes memory redirectSig = _signSpend(ch, 500e6, redirect);

        vm.prank(buyer);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeld(ch, 500e6, redirect, redirectSig);
        vm.prank(buyerOperator);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeldFrom(address(channels), ch, 500e6, redirect, redirectSig);
        vm.prank(sockpuppet);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.attributeHeld(ch, 500e6, redirect, redirectSig);
        (uint256 heldGross,) = pool.heldUnattributed(ch);
        assertEq(heldGross, 500e6, "nothing drawn");

        vm.prank(operator);
        pool.attributeHeld(ch, 500e6, honest, honestSig);
        assertEq(pool.usdcBalance(workerA), (net * 400e6) / 500e6);
        assertEq(pool.usdcBalance(sockpuppet), 0);
        assertEq(_paid(ch, sockpuppet), 0);
        _assertSolvent();
    }

    /// The pool pays the tail the buyer signed in the auth that settles; it
    /// cannot know which auth a worker was shown. A buyer that shows a worker
    /// one tail and sends the seller another is refused by the seller, which
    /// keeps the auth its worker accepted (seller-payment-manager). What the
    /// contract guarantees is that credit is monotonic per worker: a later
    /// tail that lowers or drops a worker never takes back what it was paid.
    function test_laterTailNeverTakesBackAWorkersCredit() public {
        address sybil = address(0x0BAD);
        bytes32 ch = _reserve(bytes32(uint256(9004)), 1000e6);
        uint256 net1 = _settle(ch, 100e6, _e1(workerA, 100e6));
        assertEq(pool.usdcBalance(workerA), net1);

        // Drops workerA for the buyer's own address.
        uint256 net2 = _settle(ch, 200e6, _e1(sybil, 200e6));
        assertEq(pool.usdcBalance(workerA), net1, "workerA keeps its credit");
        assertEq(_paid(ch, workerA), 100e6);
        assertEq(pool.usdcBalance(sybil), net2, "only the new delta");

        // Lowers workerA.
        _settle(ch, 300e6, _e2(workerA, 50e6, workerB, 100e6));
        assertEq(pool.usdcBalance(workerA), net1);
        assertEq(_paid(ch, workerA), 100e6);
        _assertSolvent();
    }

    // ─── Access control ─────────────────────────────────────────────

    function test_nonOperator_cannotSettle() public {
        bytes32 ch = _reserve(bytes32(uint256(30)), 100e6);
        bytes memory m = _meta(10e6, _e1(workerA, 10e6));
        bytes memory sig = _signSpend(ch, 10e6, m);
        vm.prank(workerA);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.settle(ch, 10e6, m, sig);
        vm.prank(workerA);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        pool.close(ch, 10e6, m, sig);
    }

    function test_forgedTail_rejectedByChannelsSignature() public {
        bytes32 ch = _reserve(bytes32(uint256(31)), 100e6);
        bytes memory signedMeta = _meta(10e6, _e1(workerA, 10e6));
        bytes memory sig = _signSpend(ch, 10e6, signedMeta);
        bytes memory forged = _meta(10e6, _e1(workerB, 10e6));
        vm.prank(operator);
        vm.expectRevert();
        pool.settle(ch, 10e6, forged, sig);
    }

    function test_onlyOwner_admin() public {
        vm.prank(operator);
        vm.expectRevert();
        pool.setRemainderRecipient(operator);
        vm.prank(owner);
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        pool.setRemainderRecipient(address(0));
    }

    // ─── USDC claims ────────────────────────────────────────────────

    function test_claimUsdc() public {
        bytes32 ch = _reserve(bytes32(uint256(40)), 100e6);
        uint256 net = _settle(ch, 100e6, _e2(workerA, 70e6, workerB, 30e6));
        uint256 owedA = pool.usdcBalance(workerA);
        assertEq(owedA, (net * 70e6) / 100e6);

        vm.prank(workerA);
        pool.claimUsdc();
        assertEq(usdc.balanceOf(workerA), owedA);
        assertEq(pool.usdcBalance(workerA), 0);
        _assertSolvent();

        vm.prank(workerA);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimUsdc();

        if (pool.usdcBalance(remainderSink) > 0) {
            vm.prank(remainderSink);
            pool.claimUsdc();
        }
        vm.prank(workerB);
        pool.claimUsdc();
        assertEq(pool.totalUsdcOwed(), 0);
        assertEq(usdc.balanceOf(address(pool)), 0);
    }

    function test_sweepOrphanUsdc_onlyExcess() public {
        bytes32 ch = _reserve(bytes32(uint256(41)), 100e6);
        _settle(ch, 100e6, _e1(workerA, 100e6));
        usdc.mint(address(pool), 5e6);
        vm.prank(owner);
        pool.sweepOrphanUsdc(owner);
        assertEq(usdc.balanceOf(owner), 5e6);
        _assertSolvent();
    }

    // ─── Emissions ──────────────────────────────────────────────────

    function test_emissions_splitAcrossEpochs_andDoubleClaim() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(50)), 1000e6);
        // Epoch e0: A 75%, B 25% of net (no remainder: amounts divide evenly).
        _settle(ch, 100e6, _e2(workerA, 75e6, workerB, 25e6));
        uint256 wA0 = pool.epochWeight(address(emissions), e0, workerA);
        uint256 wB0 = pool.epochWeight(address(emissions), e0, workerB);
        uint256 t0 = pool.epochTotalWeight(address(emissions), e0);
        assertEq(wA0 + wB0 + pool.epochWeight(address(emissions), e0, remainderSink), t0);

        // Cannot pull the current epoch.
        vm.expectRevert(AntseedColonyPool.EpochNotFinalized.selector);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));

        vm.warp(block.timestamp + EPOCH_DURATION);
        uint256 e1 = emissions.currentEpoch();
        assertEq(e1, e0 + 1);
        // Epoch e1: only B.
        _settle(ch, 200e6, _e2(workerA, 75e6, workerB, 125e6));
        assertEq(pool.epochWeight(address(emissions), e1, workerA), 0);

        vm.warp(block.timestamp + EPOCH_DURATION);

        uint256 antsBefore = ants.balanceOf(address(pool));
        vm.prank(address(0xCAFE)); // anyone
        pool.claimEpochEmissions(address(emissions), _epochs2(e0, e1));
        uint256 pot0 = pool.epochAnts(address(emissions), e0);
        uint256 pot1 = pool.epochAnts(address(emissions), e1);
        assertGt(pot0, 0);
        assertGt(pot1, 0);
        // The pool also keeps the operator fee's ANTS, credited for claimOwedAnts.
        assertEq(ants.balanceOf(address(pool)) - antsBefore, pot0 + pot1 + pool.antsOwed(operator));

        // Calling again pulls nothing new and doesn't revert.
        pool.claimEpochEmissions(address(emissions), _epochs2(e0, e1));
        assertEq(pool.epochAnts(address(emissions), e0), pot0);

        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs2(e0, e1));
        assertEq(ants.balanceOf(workerA), (pot0 * wA0) / t0);

        uint256 t1 = pool.epochTotalWeight(address(emissions), e1);
        uint256 wB1 = pool.epochWeight(address(emissions), e1, workerB);
        uint256[] memory both = _epochs2(e0, e1);
        assertEq(pool.pendingAnts(workerB, address(emissions), both), (pot0 * wB0) / t0 + (pot1 * wB1) / t1);
        vm.prank(workerB);
        pool.claimAnts(address(emissions), both);
        assertEq(ants.balanceOf(workerB), (pot0 * wB0) / t0 + (pot1 * wB1) / t1);

        // Double claim.
        vm.prank(workerA);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAnts(address(emissions), _epochs2(e0, e1));

        // Pool never pays out more than it received.
        assertLe(ants.balanceOf(workerA) + ants.balanceOf(workerB), pot0 + pot1);
    }

    function test_emissions_duplicateEpochInOneClaimPaysOnce() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(52)), 100e6);
        _settle(ch, 100e6, _e2(workerA, 60e6, workerB, 40e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));

        uint256 expected = pool.pendingAnts(workerA, address(emissions), _epochs1(e0));
        assertGt(expected, 0, "worker has an unclaimed share");
        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs2(e0, e0));
        assertEq(ants.balanceOf(workerA), expected, "paid exactly one epoch share");
        assertEq(pool.pendingAnts(workerA, address(emissions), _epochs1(e0)), 0);
    }

    /// @dev AntseedUsageAccounting rewards usage settled before the gate's
    ///      effective epoch under that epoch; worker weights must land there.
    function test_emissions_gateCutover_weightsUnderFirstRewardedEpoch() public {
        bytes32 ch = _reserve(bytes32(uint256(53)), 200e6);
        AntseedEmissionsGate gate = new AntseedEmissionsGate(teamWallet, protocolReserve, 15_000, 15_000);
        vm.warp(gate.GENESIS() + 2 * gate.EPOCH_DURATION() + 1);
        gate = new AntseedEmissionsGate(teamWallet, protocolReserve, 15_000, 15_000);
        AntseedUsageAccounting accounting = new AntseedUsageAccounting(address(0), address(channels), address(gate));
        antseedRegistry.setEmissions(address(accounting));
        uint256 cutover = accounting.currentEpoch();
        uint256 rewarded = accounting.firstRewardedEpoch();
        assertEq(rewarded, cutover + 1);

        address mac = vm.addr(MAC_PK);
        _settle(ch, 100e6, _e1(mac, 100e6));
        assertGt(pool.epochWeight(address(accounting), rewarded, mac), 0, "weight in the rewarded epoch");
        assertEq(pool.epochWeight(address(accounting), cutover, mac), 0, "nothing in the cutover epoch");
        assertEq(pool.epochTotalWeight(address(accounting), cutover), 0);

        // A payout change during the cutover moves that weight too.
        address wallet = address(0x9A1);
        _setPayout(wallet, block.timestamp + 1 days);
        assertEq(pool.epochWeight(address(accounting), rewarded, mac), 0);
        assertGt(pool.epochWeight(address(accounting), rewarded, wallet), 0);

        // The rewarded epoch can't be pulled before it ends.
        vm.expectRevert(AntseedColonyPool.EpochNotFinalized.selector);
        pool.claimEpochEmissions(address(accounting), _epochs1(rewarded));
    }

    /// Rewards the pool earned under an emissions contract the registry has
    /// since replaced can still be pulled from it, and only from a contract
    /// the pool settled under.
    function test_emissions_pulledFromAReplacedSourceItEarnedUnder() public {
        MockLegacySource legacy = new MockLegacySource(address(ants), 100 ether);
        deal(address(ants), address(legacy), 100 ether);
        ants.setTransferWhitelist(address(legacy), true);
        antseedRegistry.setEmissions(address(legacy));
        uint256 e0 = legacy.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(54)), 100e6);
        _settle(ch, 100e6, _e1(workerA, 100e6));
        assertTrue(pool.emissionsSource(address(legacy)));

        // The registry moves on before the pool pulled e0.
        antseedRegistry.setEmissions(address(emissions));
        legacy.advance();

        vm.expectRevert(AntseedColonyPool.UnknownEmissionsSource.selector);
        pool.claimEpochEmissions(address(0xBAD), _epochs1(e0));

        pool.claimEpochEmissions(address(legacy), _epochs1(e0));
        assertGt(pool.epochAnts(address(legacy), e0), 0);
        vm.prank(workerA);
        pool.claimAnts(address(legacy), _epochs1(e0));
        assertGt(ants.balanceOf(workerA), 0);
    }

    /// Epoch N of one emissions contract has nothing to do with epoch N of
    /// another: weight credited under each shares only the ANTS pulled from
    /// that contract, and a pull from a contract the pool credited nothing
    /// under in that epoch goes to the remainder.
    function test_emissions_sameEpochOfTwoSourcesStaysSeparate() public {
        MockLegacySource first = new MockLegacySource(address(ants), 100 ether);
        MockLegacySource second = new MockLegacySource(address(ants), 40 ether);
        MockLegacySource unweighted = new MockLegacySource(address(ants), 10 ether);
        deal(address(ants), address(first), 100 ether);
        deal(address(ants), address(second), 40 ether);
        deal(address(ants), address(unweighted), 10 ether);
        ants.setTransferWhitelist(address(first), true);
        ants.setTransferWhitelist(address(second), true);
        ants.setTransferWhitelist(address(unweighted), true);
        uint256 epoch = first.currentEpoch();
        assertEq(second.currentEpoch(), epoch);
        assertEq(unweighted.currentEpoch(), epoch);

        bytes32 ch = _reserve(bytes32(uint256(58)), 100e6);
        antseedRegistry.setEmissions(address(first));
        uint256 netA = _settle(ch, 30e6, _e1(workerA, 30e6));
        antseedRegistry.setEmissions(address(second));
        uint256 netB = _settle(ch, 50e6, _e2(workerA, 30e6, workerB, 20e6));
        assertEq(pool.epochWeight(address(first), epoch, workerA), netA);
        assertEq(pool.epochWeight(address(second), epoch, workerA), 0);
        assertEq(pool.epochWeight(address(second), epoch, workerB), netB);
        assertEq(pool.epochTotalWeight(address(first), epoch), netA);
        assertEq(pool.epochTotalWeight(address(second), epoch), netB);
        assertTrue(pool.epochUnpulled(address(first), epoch));
        assertTrue(pool.epochUnpulled(address(second), epoch));
        first.advance();
        second.advance();
        unweighted.advance();

        uint256 fee = (100 ether * pool.operatorFeeBps()) / 10_000;
        pool.claimEpochEmissions(address(first), _epochs1(epoch));
        assertEq(pool.epochAnts(address(first), epoch), 100 ether - fee);
        assertEq(pool.epochAnts(address(second), epoch), 0);
        // B weighs only in the second contract's epoch, which pulled nothing yet.
        assertEq(pool.pendingAnts(workerB, address(first), _epochs1(epoch)), 0);
        assertEq(pool.pendingAnts(workerB, address(second), _epochs1(epoch)), 0);
        vm.prank(workerB);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAnts(address(second), _epochs1(epoch));
        vm.prank(workerA);
        pool.claimAnts(address(first), _epochs1(epoch));
        assertEq(ants.balanceOf(workerA), 100 ether - fee, "A takes all of the first contract's epoch");

        // The second contract is the registry's current one; naming it pins the pull.
        uint256 fee2 = (40 ether * pool.operatorFeeBps()) / 10_000;
        pool.claimEpochEmissions(address(second), _epochs1(epoch));
        assertEq(pool.epochAnts(address(second), epoch), 40 ether - fee2);
        vm.prank(workerB);
        pool.claimAnts(address(second), _epochs1(epoch));
        assertEq(ants.balanceOf(workerB), 40 ether - fee2, "B takes all of the second contract's epoch");
        assertEq(ants.balanceOf(workerA), 100 ether - fee, "and A none of it");

        // A contract the pool never settled under is refused while not current,
        // and once current, what it pays for an epoch the pool credited nothing
        // in goes to the remainder.
        vm.expectRevert(AntseedColonyPool.UnknownEmissionsSource.selector);
        pool.claimEpochEmissions(address(unweighted), _epochs1(epoch));
        antseedRegistry.setEmissions(address(unweighted));
        uint256 owedBefore = pool.antsOwed(remainderSink);
        pool.claimEpochEmissions(address(unweighted), _epochs1(epoch));
        assertEq(pool.antsOwed(remainderSink) - owedBefore, 10 ether - (10 ether * pool.operatorFeeBps()) / 10_000);
        assertEq(pool.epochAnts(address(unweighted), epoch), 0);
        assertEq(ants.balanceOf(address(pool)), pool.antsOwed(remainderSink) + pool.antsOwed(operator));
    }

    /// An epoch an earlier source rewarded stays findable once its pull
    /// unlists it: the pool lists every source it settled under, once each
    /// and oldest first, so a reader scans below each one's clock.
    function test_emissionsSources_keepAPulledEarlierEpochFindable() public {
        bytes32 ch = _reserve(bytes32(uint256(56)), 100e6);
        _settle(ch, 10e6, _e1(workerA, 10e6));
        MockLegacySource legacy = new MockLegacySource(address(ants), 100 ether);
        deal(address(ants), address(legacy), 100 ether);
        ants.setTransferWhitelist(address(legacy), true);
        antseedRegistry.setEmissions(address(legacy));
        uint256 e7 = legacy.currentEpoch();
        _settle(ch, 50e6, _e1(workerA, 50e6));
        antseedRegistry.setEmissions(address(emissions));
        _settle(ch, 70e6, _e1(workerA, 70e6));
        legacy.advance();

        assertEq(pool.emissionsSourceCount(), 2);
        assertEq(pool.emissionsSourceAt(0), address(emissions));
        assertEq(pool.emissionsSourceAt(1), address(legacy));
        assertGt(e7, emissions.currentEpoch());

        pool.claimEpochEmissions(address(legacy), _epochs1(e7));
        assertFalse(pool.epochUnpulled(address(legacy), e7));
        assertEq(pool.emissionsSourceCount(), 2);
        assertGt(legacy.currentEpoch(), e7);
        assertGt(pool.pendingAnts(workerA, address(legacy), _epochs1(e7)), 0);
    }

    // ─── Agent custody ──────────────────────────────────────────────

    function test_refusesNftsFromAnyContractButTheIdentityRegistry() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(AntseedColonyPool.UnexpectedToken.selector);
        pool.onERC721Received(address(this), address(this), 1, "");
        vm.prank(address(identityRegistry));
        assertEq(pool.onERC721Received(address(this), address(this), 1, ""), pool.onERC721Received.selector);
    }

    function test_migrateAgent_onlyOnceNothingDependsOnIt() public {
        address successor = address(0x5CC);
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(55)), 100e6);
        _settle(ch, 50e6, _e1(workerA, 25e6));

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        pool.migrateAgent(poolAgentId, successor);

        // An open channel, then USDC held for a later tail, keep it.
        vm.startPrank(owner);
        vm.expectRevert(AntseedColonyPool.AgentStillInUse.selector);
        pool.migrateAgent(poolAgentId, successor);
        vm.stopPrank();
        vm.prank(operator);
        pool.close(ch, 50e6, "", "");
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.AgentStillInUse.selector);
        pool.migrateAgent(poolAgentId, successor);
        _releaseAfterWindow(ch);

        // The epoch it credited must be over and pulled.
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AntseedColonyPool.EmissionsNotPulled.selector, address(emissions), e0));
        pool.migrateAgent(poolAgentId, successor);
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));

        uint256 credited = pool.usdcBalance(workerA);
        vm.prank(owner);
        pool.migrateAgent(poolAgentId, successor);
        assertEq(identityRegistry.ownerOf(poolAgentId), successor);
        // What was credited stays claimable here.
        vm.prank(workerA);
        pool.claimUsdc();
        assertEq(usdc.balanceOf(workerA), credited);
    }

    /// Pulling only the newest weighted epoch is not enough: an older one left
    /// unpulled would pay the agent's next owner, so migration waits for it,
    /// and both stay claimable by the old pool's workers afterwards.
    function test_migrateAgent_waitsForEveryWeightedEpoch() public {
        address successor = address(0x5CC);
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(56)), 100e6);
        _settle(ch, 40e6, _e1(workerA, 40e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        uint256 e1 = emissions.currentEpoch();
        _settle(ch, 80e6, _e1(workerA, 80e6));
        vm.prank(operator);
        pool.close(ch, 80e6, "", "");
        assertEq(pool.unpulledEpochCount(), 2);
        assertTrue(pool.epochUnpulled(address(emissions), e0));
        assertTrue(pool.epochUnpulled(address(emissions), e1));

        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e1));
        assertEq(pool.unpulledEpochCount(), 1);
        (address source, uint256 epoch) = pool.unpulledEpochAt(0);
        assertEq(source, address(emissions));
        assertEq(epoch, e0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AntseedColonyPool.EmissionsNotPulled.selector, address(emissions), e0));
        pool.migrateAgent(poolAgentId, successor);

        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        assertEq(pool.unpulledEpochCount(), 0);
        vm.prank(owner);
        pool.migrateAgent(poolAgentId, successor);
        assertEq(identityRegistry.ownerOf(poolAgentId), successor);

        uint256 pot = pool.epochAnts(address(emissions), e0) + pool.epochAnts(address(emissions), e1);
        assertGt(pool.epochAnts(address(emissions), e0), 0);
        assertGt(pool.epochAnts(address(emissions), e1), 0);
        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs2(e0, e1));
        assertEq(ants.balanceOf(workerA), pot, "the only weighted worker takes both epochs");
    }

    /// An epoch earned under an emissions contract the registry has since
    /// replaced also holds the agent until it is pulled from that contract.
    function test_migrateAgent_waitsForAReplacedSourcesEpoch() public {
        address successor = address(0x5CC);
        MockLegacySource legacy = new MockLegacySource(address(ants), 100 ether);
        deal(address(ants), address(legacy), 100 ether);
        ants.setTransferWhitelist(address(legacy), true);
        antseedRegistry.setEmissions(address(legacy));
        uint256 legacyEpoch = legacy.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(57)), 100e6);
        _settle(ch, 40e6, _e1(workerA, 40e6));

        antseedRegistry.setEmissions(address(emissions));
        legacy.advance();
        uint256 e0 = emissions.currentEpoch();
        _settle(ch, 80e6, _e1(workerA, 80e6));
        vm.prank(operator);
        pool.close(ch, 80e6, "", "");
        vm.warp(block.timestamp + EPOCH_DURATION);

        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(AntseedColonyPool.EmissionsNotPulled.selector, address(legacy), legacyEpoch)
        );
        pool.migrateAgent(poolAgentId, successor);

        // A pull the source skips leaves the reward pending there: still listed.
        legacy.setHoldBack(true);
        pool.claimEpochEmissions(address(legacy), _epochs1(legacyEpoch));
        assertTrue(pool.epochUnpulled(address(legacy), legacyEpoch));
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(AntseedColonyPool.EmissionsNotPulled.selector, address(legacy), legacyEpoch)
        );
        pool.migrateAgent(poolAgentId, successor);

        legacy.setHoldBack(false);
        pool.claimEpochEmissions(address(legacy), _epochs1(legacyEpoch));
        assertFalse(pool.epochUnpulled(address(legacy), legacyEpoch));
        vm.prank(owner);
        pool.migrateAgent(poolAgentId, successor);

        uint256 pot = pool.epochAnts(address(legacy), legacyEpoch) + pool.epochAnts(address(emissions), e0);
        assertGt(pool.epochAnts(address(legacy), legacyEpoch), 0);
        vm.startPrank(workerA);
        pool.claimAnts(address(legacy), _epochs1(legacyEpoch));
        pool.claimAnts(address(emissions), _epochs1(e0));
        vm.stopPrank();
        assertEq(ants.balanceOf(workerA), pot);
    }

    // ─── Seller registration ────────────────────────────────────────

    function test_registerSeller_onlyOwnerAndOwnedAgent() public {
        uint256 foreign = identityRegistry.register();
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.NotAgentOwner.selector);
        pool.registerSeller(foreign);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        pool.registerSeller(poolAgentId);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        pool.registerAgent("ipfs://pool");

        vm.prank(owner);
        uint256 minted = pool.registerAgent("ipfs://pool");
        assertEq(identityRegistry.ownerOf(minted), address(pool));
    }

    function test_emissions_operatorFeeTakenOnAnts() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(51)), 100e6);
        _settle(ch, 100e6, _e1(workerA, 100e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        uint256[] memory ids = _epochs1(e0);
        (uint256 gross,) = emissions.pendingEmissions(address(pool), ids);
        uint256 opBefore = ants.balanceOf(operator);
        pool.claimEpochEmissions(address(emissions), ids);
        uint256 fee = (gross * pool.operatorFeeBps()) / 10_000;
        // Credited, not sent: a pull never needs ANTS to be transferable.
        assertEq(ants.balanceOf(operator), opBefore);
        assertEq(pool.antsOwed(operator), fee);
        assertEq(pool.epochAnts(address(emissions), e0), gross - fee);
        vm.prank(operator);
        pool.claimOwedAnts();
        assertEq(ants.balanceOf(operator) - opBefore, fee);
        assertEq(pool.antsOwed(operator), 0);
    }

    /// While ANTS transfers are closed and the token owner never whitelisted the
    /// pool, emissions still pull and stay recorded; claims say why they wait,
    /// and pay in full once transfers open.
    function test_emissions_waitForTransfersWithoutAWhitelist() public {
        ants.setTransferWhitelist(address(pool), false);
        assertFalse(pool.antsTransferable());
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(53)), 100e6);
        _settle(ch, 100e6, _e1(workerA, 100e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        uint256 owed = pool.pendingAnts(workerA, address(emissions), _epochs1(e0));
        assertGt(owed, 0);
        vm.prank(workerA);
        vm.expectRevert(AntseedColonyPool.AntsNotTransferableYet.selector);
        pool.claimAnts(address(emissions), _epochs1(e0));
        vm.prank(operator);
        vm.expectRevert(AntseedColonyPool.AntsNotTransferableYet.selector);
        pool.claimOwedAnts();

        ants.enableTransfers();
        assertTrue(pool.antsTransferable());
        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs1(e0));
        assertEq(ants.balanceOf(workerA), owed);
        vm.prank(operator);
        pool.claimOwedAnts();
    }

    /// Emissions of an epoch the pool credited no USDC in have no shareholder,
    /// so they are owed to the remainder recipient outright.
    function test_emissions_ofAnEpochWithNoCreditedUsdc_goToRemainder() public {
        // The pool earns seller points in an epoch it credited nothing in.
        uint256 e0 = emissions.currentEpoch();
        vm.prank(address(channels));
        emissions.accrueSellerPoints(address(pool), 100e6);
        assertEq(pool.epochTotalWeight(address(emissions), e0), 0);

        vm.warp(block.timestamp + EPOCH_DURATION);
        uint256[] memory ids = _epochs1(e0);
        (uint256 gross,) = emissions.pendingEmissions(address(pool), ids);
        assertGt(gross, 0);
        pool.claimEpochEmissions(address(emissions), ids);
        uint256 fee = (gross * pool.operatorFeeBps()) / 10_000;
        assertEq(pool.epochAnts(address(emissions), e0), 0);
        assertEq(pool.antsOwed(remainderSink), gross - fee);
        assertEq(pool.pendingAnts(workerA, address(emissions), ids), 0);

        vm.prank(remainderSink);
        pool.claimOwedAnts();
        assertEq(ants.balanceOf(remainderSink), gross - fee);
        vm.prank(remainderSink);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimOwedAnts();
    }

    function test_emissions_invalidInputs() public {
        vm.expectRevert(AntseedColonyPool.InvalidEpochs.selector);
        pool.claimEpochEmissions(address(emissions), new uint256[](0));
        vm.expectRevert(AntseedColonyPool.InvalidEpochs.selector);
        pool.claimAnts(address(emissions), new uint256[](33));
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAnts(address(emissions), _epochs1(0));
    }

    // ─── Reentrancy ─────────────────────────────────────────────────

    function test_reentrancy_fromChannelsDuringSettle_blocked() public {
        ReentrantChannels evil = new ReentrantChannels();
        antseedRegistry.setChannels(address(evil));
        vm.prank(owner);
        pool.setOperator(address(evil), true);

        for (uint8 mode = 0; mode < 3; mode++) {
            evil.configure(pool, mode);
            vm.prank(operator);
            vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
            pool.settle(bytes32(uint256(1)), 1, "", "");
        }
    }

    function test_creditsAfterSuper_noPartialStateOnRevert() public {
        bytes32 ch = _reserve(bytes32(uint256(60)), 100e6);
        bytes memory m = _meta(200e6, _e1(workerA, 200e6)); // exceeds deposit
        bytes memory sig = _signSpend(ch, 200e6, m);
        vm.prank(operator);
        vm.expectRevert();
        pool.settle(ch, 200e6, m, sig);
        assertEq(_settled(ch), 0);
        assertEq(_paid(ch, workerA), 0);
        assertEq(pool.totalUsdcOwed(), 0);
    }

    // ─── Worker payout addresses ────────────────────────────────────

    uint256 constant MAC_PK = 0x3AC;
    uint256 constant OTHER_PK = 0x0DD;

    function _signPayout(uint256 pk, address worker, address payout, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = keccak256(
            abi.encode(
                keccak256("antseed-worker-payout/v1"), block.chainid, address(pool), worker, payout, nonce, deadline
            )
        );
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ethHash);
        return abi.encodePacked(r, s, v);
    }

    function _setPayout(address payout, uint256 deadline) internal {
        address mac = vm.addr(MAC_PK);
        bytes memory sig = _signPayout(MAC_PK, mac, payout, pool.payoutNonce(mac), deadline);
        vm.prank(address(0xD00D)); // any third party may submit
        pool.setPayout(mac, payout, deadline, sig);
    }

    function test_payoutDigest_matchesEncoding() public view {
        address mac = vm.addr(MAC_PK);
        bytes32 expected = keccak256(
            abi.encode(keccak256("antseed-worker-payout/v1"), block.chainid, address(pool), mac, owner, uint256(0), 123)
        );
        assertEq(pool.payoutDigest(mac, owner, 123), expected);
    }

    function test_setPayout_thirdPartySubmits_redirectsUsdcAndWeight() public {
        address mac = vm.addr(MAC_PK);
        address wallet = address(0xAB0);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(MAC_PK, mac, wallet, 0, deadline);

        vm.expectEmit(true, true, false, true, address(pool));
        emit AntseedColonyPool.PayoutSet(mac, wallet, 0);
        vm.prank(address(0xD00D));
        pool.setPayout(mac, wallet, deadline, sig);
        assertEq(pool.payoutOf(mac), wallet);
        assertEq(pool.payoutNonce(mac), 1);

        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(70)), 100e6);
        uint256 net = _settle(ch, 100e6, _e1(mac, 100e6));
        assertEq(pool.usdcBalance(wallet), net, "credit goes to payout");
        assertEq(pool.usdcBalance(mac), 0);
        assertEq(_paid(ch, mac), 100e6, "cursor keyed by worker");
        assertEq(pool.epochWeight(address(emissions), e0, wallet), net, "weight goes to payout");
        assertEq(pool.epochWeight(address(emissions), e0, mac), 0);

        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        vm.prank(wallet);
        pool.claimAnts(address(emissions), _epochs1(e0));
        assertEq(ants.balanceOf(wallet), pool.epochAnts(address(emissions), e0));
        vm.prank(wallet);
        pool.claimUsdc();
        assertEq(usdc.balanceOf(wallet), net);
    }

    function test_setPayout_movesEarlierEarnings() public {
        address mac = vm.addr(MAC_PK);
        address wallet = address(0xAB0);
        bytes32 ch = _reserve(bytes32(uint256(71)), 1000e6);
        uint256 e0 = emissions.currentEpoch();
        uint256 net1 = _settle(ch, 100e6, _e1(mac, 100e6));

        // e0 is funded and the Mac already claimed its ANTS for it.
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        vm.prank(mac);
        pool.claimAnts(address(emissions), _epochs1(e0));
        uint256 macAnts = ants.balanceOf(mac);
        uint256 e1 = emissions.currentEpoch();
        uint256 net2 = _settle(ch, 200e6, _e1(mac, 200e6));

        vm.expectEmit(true, true, false, true, address(pool));
        emit AntseedColonyPool.EarningsMoved(mac, wallet, net1 + net2);
        _setPayout(wallet, block.timestamp + 1 hours);
        assertEq(pool.usdcBalance(mac), 0);
        assertEq(pool.usdcBalance(wallet), net1 + net2, "unclaimed USDC moves");
        assertEq(pool.epochWeight(address(emissions), e1, wallet), net2, "current epoch share moves");
        assertEq(pool.epochWeight(address(emissions), e0, mac), 0);
        assertEq(pool.pendingAnts(wallet, address(emissions), _epochs1(e0)), 0, "claimed ANTS is not paid twice");

        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e1));
        vm.prank(wallet);
        pool.claimAnts(address(emissions), _epochs1(e1));
        assertEq(ants.balanceOf(wallet), pool.epochAnts(address(emissions), e1));
        assertEq(ants.balanceOf(mac), macAnts);
        vm.prank(wallet);
        pool.claimUsdc();
        assertEq(usdc.balanceOf(wallet), net1 + net2);
        _assertSolvent();
    }

    function test_setPayout_olderEpochSharesStayWithWorker() public {
        address mac = vm.addr(MAC_PK);
        address wallet = address(0xAB0);
        bytes32 ch = _reserve(bytes32(uint256(72)), 1000e6);
        uint256 e0 = emissions.currentEpoch();
        uint256 net = _settle(ch, 100e6, _e1(mac, 100e6));
        vm.warp(block.timestamp + (pool.MAX_EPOCHS_PER_CLAIM() + 2) * EPOCH_DURATION);

        _setPayout(wallet, block.timestamp + 1 hours);
        assertEq(pool.usdcBalance(wallet), net, "USDC always moves");
        assertEq(
            pool.epochWeight(address(emissions), e0, mac), net, "share outside the window stays claimable by the worker"
        );
        assertEq(pool.epochWeight(address(emissions), e0, wallet), 0);
    }

    function test_claimAntsFor_paysOlderWorkerSharesToPayout() public {
        address mac = vm.addr(MAC_PK);
        address wallet = address(0xAB0);
        bytes32 ch = _reserve(bytes32(uint256(73)), 1000e6);
        uint256 e0 = emissions.currentEpoch();
        _settle(ch, 100e6, _e1(mac, 100e6));
        vm.warp(block.timestamp + (pool.MAX_EPOCHS_PER_CLAIM() + 2) * EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        _setPayout(wallet, block.timestamp + 1 hours);
        uint256 owed = pool.pendingAnts(mac, address(emissions), _epochs1(e0));
        assertGt(owed, 0, "the share outside the window stays with the worker");

        vm.expectEmit(true, true, false, true, address(pool));
        emit AntseedColonyPool.AntsClaimed(mac, wallet, address(emissions), _epochs1(e0), owed);
        vm.prank(address(0xD00D));
        pool.claimAntsFor(mac, address(emissions), _epochs1(e0));
        assertEq(ants.balanceOf(wallet), owed, "paid to the linked wallet");
        assertEq(ants.balanceOf(address(0xD00D)), 0);
        assertEq(ants.balanceOf(mac), 0);
        assertEq(pool.pendingAnts(mac, address(emissions), _epochs1(e0)), 0);

        // Paid once: neither path pays it again.
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAntsFor(mac, address(emissions), _epochs1(e0));
        vm.prank(mac);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAnts(address(emissions), _epochs1(e0));
    }

    function test_claimAntsFor_requiresALinkedPayout() public {
        address mac = vm.addr(MAC_PK);
        bytes32 ch = _reserve(bytes32(uint256(74)), 1000e6);
        uint256 e0 = emissions.currentEpoch();
        _settle(ch, 100e6, _e1(mac, 100e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        vm.expectRevert(AntseedColonyPool.NoPayout.selector);
        pool.claimAntsFor(mac, address(emissions), _epochs1(e0));
    }

    function test_setPayout_replayFails() public {
        address mac = vm.addr(MAC_PK);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(MAC_PK, mac, owner, 0, deadline);
        pool.setPayout(mac, owner, deadline, sig);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.setPayout(mac, owner, deadline, sig);
    }

    function test_setPayout_expiredFails() public {
        address mac = vm.addr(MAC_PK);
        uint256 deadline = block.timestamp - 1;
        bytes memory sig = _signPayout(MAC_PK, mac, owner, 0, deadline);
        vm.expectRevert(AntseedColonyPool.SignatureExpired.selector);
        pool.setPayout(mac, owner, deadline, sig);
        // deadline == now is still valid
        sig = _signPayout(MAC_PK, mac, owner, 0, block.timestamp);
        pool.setPayout(mac, owner, block.timestamp, sig);
    }

    function test_setPayout_wrongSignerFails() public {
        address mac = vm.addr(MAC_PK);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(OTHER_PK, mac, owner, 0, deadline);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.setPayout(mac, owner, deadline, sig);
        // Signature for a different payout doesn't transfer.
        sig = _signPayout(MAC_PK, mac, owner, 0, deadline);
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.setPayout(mac, operator, deadline, sig);
        // Garbage signature.
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.setPayout(mac, owner, deadline, hex"1234");
    }

    function test_setPayout_malleableSigRejected() public {
        address mac = vm.addr(MAC_PK);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(MAC_PK, mac, owner, 0, deadline);
        bytes32 r;
        bytes32 s_;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s_ := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s_)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(AntseedColonyPool.InvalidSignature.selector);
        pool.setPayout(mac, owner, deadline, flipped);
    }

    function test_setPayout_zeroPayoutFails() public {
        address mac = vm.addr(MAC_PK);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(MAC_PK, mac, address(0), 0, deadline);
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        pool.setPayout(mac, address(0), deadline, sig);
    }

    function test_setPayout_changeAgainWithNewNonce() public {
        address mac = vm.addr(MAC_PK);
        _setPayout(address(0xAB0), block.timestamp + 1 hours);
        _setPayout(address(0xAB1), block.timestamp + 1 hours);
        assertEq(pool.payoutOf(mac), address(0xAB1));
        assertEq(pool.payoutNonce(mac), 2);

        bytes32 ch = _reserve(bytes32(uint256(72)), 100e6);
        uint256 net = _settle(ch, 100e6, _e1(mac, 100e6));
        assertEq(pool.usdcBalance(address(0xAB1)), net);
        assertEq(pool.usdcBalance(address(0xAB0)), 0);
    }

    // ─── ANTS rounding dust ─────────────────────────────────────────

    /// Shares round down, so a fully claimed epoch leaves a few units behind;
    /// the owner credits them to the remainder recipient once provably no one
    /// can claim them.
    function test_sweepAntsDust_onlyOnceTheEpochIsFullyClaimed() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(59)), 1000e6);
        _settle(ch, 300e6, _e2(workerA, 100e6, workerB, 200e6));
        bytes32 ch2 = _reserve(bytes32(uint256(60)), 1000e6);
        _settle(ch2, 7e6, _e1(workerC, 7e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        uint256 pot = pool.epochAnts(address(emissions), e0);

        address[] memory all = new address[](3);
        all[0] = workerA;
        all[1] = workerB;
        all[2] = workerC;
        assertEq(
            pool.epochWeight(address(emissions), e0, workerA) + pool.epochWeight(address(emissions), e0, workerB)
                + pool.epochWeight(address(emissions), e0, workerC),
            pool.epochTotalWeight(address(emissions), e0),
            "these three carry the epoch"
        );

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        pool.sweepAntsDust(address(emissions), e0, all);
        // Shares still unclaimed.
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.EpochNotFullyClaimed.selector);
        pool.sweepAntsDust(address(emissions), e0, all);

        for (uint256 i = 0; i < all.length; i++) {
            vm.prank(all[i]);
            pool.claimAnts(address(emissions), _epochs1(e0));
        }
        uint256 claimed = ants.balanceOf(workerA) + ants.balanceOf(workerB) + ants.balanceOf(workerC);
        uint256 dust = pot - claimed;
        assertGt(dust, 0, "rounding left something");

        // Every weighted account must be listed, in ascending order.
        address[] memory some = new address[](2);
        some[0] = workerA;
        some[1] = workerB;
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.EpochNotFullyClaimed.selector);
        pool.sweepAntsDust(address(emissions), e0, some);
        address[] memory unsorted = new address[](3);
        unsorted[0] = workerB;
        unsorted[1] = workerA;
        unsorted[2] = workerC;
        vm.prank(owner);
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        pool.sweepAntsDust(address(emissions), e0, unsorted);

        uint256 owedBefore = pool.antsOwed(remainderSink);
        vm.prank(owner);
        pool.sweepAntsDust(address(emissions), e0, all);
        assertEq(pool.antsOwed(remainderSink) - owedBefore, dust);
        assertEq(pool.epochAnts(address(emissions), e0), claimed);
        for (uint256 i = 0; i < all.length; i++) {
            assertEq(pool.pendingAnts(all[i], address(emissions), _epochs1(e0)), 0);
        }
        // Nothing left to sweep.
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.sweepAntsDust(address(emissions), e0, all);
        assertEq(ants.balanceOf(address(pool)), pool.antsOwed(remainderSink) + pool.antsOwed(operator));
    }

    function test_sweepAntsDust_notWhileWeightIsHeld() public {
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(61)), 1000e6);
        _settle(ch, 300e6, _e1(workerA, 100e6));
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        vm.prank(workerA);
        pool.claimAnts(address(emissions), _epochs1(e0));
        vm.prank(owner);
        vm.expectRevert(AntseedColonyPool.EpochNotFullyClaimed.selector);
        pool.sweepAntsDust(address(emissions), e0, _accounts1(workerA));
    }

    /// After a sweep, an epoch holds exactly what its accounts claimed, each
    /// rounded down; a payout change merging two of them would round their
    /// share up past that. A swept epoch's shares therefore stay where they
    /// are: the merge claims nothing more, and later epochs still move.
    function test_sweepAntsDust_payoutMergeAfterwardsClaimsNothingMore() public {
        address mac = vm.addr(MAC_PK);
        assertGt(uint160(mac), uint160(workerB));
        uint256 e0 = emissions.currentEpoch();
        bytes32 ch = _reserve(bytes32(uint256(62)), 1000e6);
        Entry[] memory es = new Entry[](3);
        // Amounts whose rounding lets a merge of A's and the Mac's shares round up.
        es[0] = Entry(workerA, 10_000);
        es[1] = Entry(workerB, 980_001);
        es[2] = Entry(mac, 10_000);
        _settle(ch, 1_000_001, es);
        vm.warp(block.timestamp + EPOCH_DURATION);
        pool.claimEpochEmissions(address(emissions), _epochs1(e0));
        // Rounding residue weighs for the remainder recipient.
        address[] memory all = new address[](4);
        all[0] = workerA;
        all[1] = workerB;
        all[2] = remainderSink;
        all[3] = mac;
        for (uint256 i = 0; i < all.length; i++) {
            if (pool.pendingAnts(all[i], address(emissions), _epochs1(e0)) == 0) continue;
            vm.prank(all[i]);
            pool.claimAnts(address(emissions), _epochs1(e0));
        }
        vm.prank(owner);
        pool.sweepAntsDust(address(emissions), e0, all);
        assertTrue(pool.antsDustSwept(address(emissions), e0));

        uint256 left = pool.epochAnts(address(emissions), e0);
        uint256 wA = pool.epochWeight(address(emissions), e0, workerA);
        uint256 wMac = pool.epochWeight(address(emissions), e0, mac);
        uint256 claimedA = pool.antsClaimed(address(emissions), e0, workerA);
        uint256 claimedMac = pool.antsClaimed(address(emissions), e0, mac);
        uint256 merged = (left * (wA + wMac)) / pool.epochTotalWeight(address(emissions), e0);
        assertGt(merged, claimedA + claimedMac, "merging the two would round up past what they claimed");

        // A current-epoch share, which still moves.
        uint256 e1 = emissions.currentEpoch();
        _settle(ch, 2_000_001, _e1(mac, 1_010_000));
        uint256 wMac1 = pool.epochWeight(address(emissions), e1, mac);
        assertGt(wMac1, 0);

        _setPayout(workerA, block.timestamp + 1 hours);
        assertEq(pool.epochWeight(address(emissions), e0, mac), wMac, "the swept epoch's share stays");
        assertEq(pool.epochWeight(address(emissions), e0, workerA), wA);
        assertEq(pool.pendingAnts(workerA, address(emissions), _epochs1(e0)), 0);
        vm.prank(workerA);
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAnts(address(emissions), _epochs1(e0));
        vm.expectRevert(AntseedColonyPool.NothingToClaim.selector);
        pool.claimAntsFor(mac, address(emissions), _epochs1(e0));
        assertEq(pool.epochWeight(address(emissions), e1, workerA), wMac1, "the current epoch's share moves");
        assertEq(pool.epochWeight(address(emissions), e1, mac), 0);
    }

    function _accounts1(address a) internal pure returns (address[] memory out) {
        out = new address[](1);
        out[0] = a;
    }

    // ─── Fuzz ───────────────────────────────────────────────────────

    function testFuzz_totalCreditedEqualsNet(
        uint8 rawCount,
        uint256 seed,
        uint8 corruption,
        uint64 firstCum,
        uint64 secondCum
    ) public {
        uint256 count = bound(rawCount, 0, 10);
        uint128 cum1 = uint128(bound(firstCum, 1, 400e6));
        uint128 cum2 = uint128(bound(secondCum, cum1 + 1, 1000e6));

        bytes32 ch = _reserve(bytes32(seed), 1000e6);
        address[] memory accounts = new address[](count + 1);
        accounts[count] = remainderSink;

        for (uint256 round = 0; round < 2; round++) {
            uint128 cum = round == 0 ? cum1 : cum2;
            Entry[] memory es = new Entry[](count);
            for (uint256 i = 0; i < count; i++) {
                // Ascending, non-zero by construction; amounts arbitrary
                // (may exceed delta, decrease, etc.).
                address w = address(uint160(0x10000 + i * 0x100 + (uint256(keccak256(abi.encode(seed, i))) % 0x100)));
                accounts[i] = w;
                es[i] = Entry(w, uint128(uint256(keccak256(abi.encode(seed, i, round))) % (uint256(cum) * 2 + 1)));
            }
            bytes memory tail = _tail(es);
            uint8 c = corruption % 6;
            if (c == 1 && tail.length > 0) tail[tail.length - 1] ^= 0x01; // bad magic
            if (c == 2 && count >= 2) {
                // swap first two addresses → unsorted
                (es[0].worker, es[1].worker) = (es[1].worker, es[0].worker);
                tail = _tail(es);
            }
            if (c == 3 && count >= 1) {
                es[0].worker = address(0);
                tail = _tail(es);
            }
            bytes memory m = abi.encodePacked(_head(cum), tail);

            uint256 owedBefore = pool.totalUsdcOwed() + pool.totalUsdcHeld();
            (, uint256 sumBefore) = pool.heldUnattributed(ch);
            for (uint256 i = 0; i < accounts.length; i++) {
                sumBefore += pool.usdcBalance(accounts[i]);
            }
            uint256 net = _settleRaw(ch, cum, m);
            (, uint256 sumAfter) = pool.heldUnattributed(ch);
            for (uint256 i = 0; i < accounts.length; i++) {
                sumAfter += pool.usdcBalance(accounts[i]);
            }
            // Duplicate addresses are impossible (distinct high bytes), so
            // the per-account sum is exact.
            if (c != 3) assertEq(sumAfter - sumBefore, net, "sum of credits == net");
            assertEq(pool.totalUsdcOwed() + pool.totalUsdcHeld() - owedBefore, net, "owed and held grow by net");
            _assertSolvent();
        }
    }

    /// The inputs of a fuzz failure once recorded for this invariant (a stale
    /// local artifact, no longer tracked), replayed so the case stays covered.
    function test_totalCreditedEqualsNet_recordedCase() public {
        testFuzz_totalCreditedEqualsNet(175, 23681, 132, 299, 392000000);
    }

    /// A channel closed at the settled amount, with whatever it held then
    /// paid to a late buyer-signed tail by the seller and the rest released: every unit
    /// of net is credited exactly once.
    function testFuzz_lateTailAfterCloseConserves(uint64 settledRaw, uint64 attributedRaw, uint64 lateRaw) public {
        uint128 settled = uint128(bound(settledRaw, 1, 1000e6));
        uint128 attributed = uint128(bound(attributedRaw, 0, settled));
        uint128 late = uint128(bound(lateRaw, 0, uint256(settled) * 2));
        bytes32 ch = _reserve(bytes32(uint256(settledRaw) ^ attributedRaw), 1000e6);
        uint256 net = _settle(ch, settled, _e1(workerA, attributed));
        vm.prank(operator);
        pool.close(ch, settled, "", "");

        bytes memory m = _meta(settled + 1, _e1(workerB, late));
        bytes memory sig = _signSpend(ch, settled + 1, m);
        (uint256 heldGross,) = pool.heldUnattributed(ch);
        if (heldGross > 0 && late > 0) {
            vm.prank(operator);
            pool.attributeHeld(ch, settled + 1, m, sig);
        }
        if (heldGross > 0) _releaseAfterWindow(ch);

        assertEq(pool.totalUsdcHeld(), 0);
        assertEq(
            pool.usdcBalance(workerA) + pool.usdcBalance(workerB) + pool.usdcBalance(remainderSink),
            net,
            "net credited once"
        );
        assertLe(_paid(ch, workerB), late);
        _assertSolvent();
    }

    // Metadata produced by the TypeScript encoder (protocol package encodeMetadata
    // with two workers given out of order); the contract must read the same block.
    function test_parsesTypeScriptEncodedMetadata() public view {
        bytes memory metadata =
            hex"000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000003e800000000000000000000000000000000000000000000000000000000000001f4000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000100000000000000000000000000000bb8200000000000000000000000000000000000000200000000000000000000000000001b58028648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0";
        (address[] memory workers, uint128[] memory amounts) = tails.parseWorkerTail(metadata);
        assertEq(workers.length, 2);
        assertEq(workers[0], 0x1000000000000000000000000000000000000001);
        assertEq(amounts[0], 3000);
        assertEq(workers[1], 0x2000000000000000000000000000000000000002);
        assertEq(amounts[1], 7000);
    }
}
