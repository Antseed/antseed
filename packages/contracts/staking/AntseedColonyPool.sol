// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { MessageHashUtils } from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import { AntseedColonyPoolDelegation } from "./AntseedColonyPoolDelegation.sol";
import { IAntseedEmissions } from "../interfaces/IAntseedEmissions.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";

/// @dev The ERC-8004 IdentityRegistry's minting entry point.
interface IERC8004AgentRegistration {
    function register(string calldata agentURI) external returns (uint256 agentId);
}

/// @dev AntseedSellerRegistry (registry.staking() in the seller-pool era).
interface IAntseedSellerRegistration {
    function registerSeller(uint256 agentId) external;
}

/// @dev AntseedUsageAccounting accounts settlements made before the gate's
///      effective epoch under that epoch.
interface IAntseedRewardedEpochFloor {
    function firstRewardedEpoch() external view returns (uint256);
}

/// @dev AntseedChannels' public `channels` getter, for a channel's buyer and
///      status, and its EIP-712 domain, to check a buyer's SpendingAuth.
interface IAntseedChannelState {
    function channels(bytes32 channelId)
        external
        view
        returns (address, address, uint128, uint128, bytes32, uint256, uint256, uint256, uint8);
    function domainSeparator() external view returns (bytes32);
}

/// @dev AntseedEmissions and AntseedEmissionsV2 recorded seller points.
interface IAntseedRecordedSellerPoints {
    function userSellerPoints(address seller, uint256 epoch) external view returns (uint256);
}

/// @dev The ERC-8004 IdentityRegistry's ERC-721 transfer, to move the pool's agent.
interface IERC8004AgentTransfer {
    function safeTransferFrom(address from, address to, uint256 agentId) external;
}

/// @dev ANTSToken's transfer gate: before `transfersEnabled`, only whitelisted senders may transfer.
interface IAntsTransferGate {
    function transfersEnabled() external view returns (bool);
    function transferWhitelist(address account) external view returns (bool);
}

/// @dev AntseedEmissionsV2 mints a seller's reward into a rewards pool,
///      locked, unless its unlock policy lets the seller claim directly.
interface IAntseedLockingEmissions {
    function sellerRewardsPool() external view returns (address);
}

interface IAntseedLockedSellerRewards {
    function lockedRewards(address seller) external view returns (uint256);
}

/**
 * @title AntseedColonyPool
 * @notice Seller façade for a colony pool: one staked Antseed seller that
 *         serves buyers from many worker machines. The pool settles through
 *         the same `settle` / `close` / `topUp` surface as any seller
 *         delegation, then splits each payout between workers using the
 *         per-worker cumulative amounts the buyer appends to the metadata it
 *         signs in every SpendingAuth (see docs/protocol/colony-pool.md).
 *
 *         Worker tail, read from the END of `metadata`:
 *
 *             abi.encode(v4 fields…) ‖ entries ‖ uint8 count ‖ bytes32 WORKER_TAIL_MAGIC
 *             entry = address worker (20 bytes) ‖ uint128 cumulativeAmount (16 bytes, big-endian)
 *
 *         The tail is trusted when AntseedChannels settled a new amount in
 *         this call, i.e. when it verified the buyer's EIP-712 signature over
 *         `keccak256(metadata)`, or, on `close` and `topUp` at the amount
 *         already settled (which AntseedChannels does not check), when this
 *         contract verifies that signature itself. Any malformation attributes
 *         nothing; tail contents never revert settlement. Only an operator
 *         submits a tail (`settle`, `close`, `topUp`, `attributeHeld`): a
 *         buyer's signature alone pays no one, so a buyer cannot name workers
 *         the seller did not admit. Workers rely on the seller to pass their
 *         tails on.
 *
 *         USDC: a settlement first pays worker attribution from its own
 *         proceeds (`net × workerDelta / delta`), then from earlier held
 *         proceeds if needed. Unattributed proceeds are held for later tails
 *         (a buyer may sign headroom first and name the worker once it
 *         answered). An operator can also pay a buyer-signed tail from what a
 *         channel holds with `attributeHeld`, while it is open and, once it
 *         ended, until what it holds is released, so a tail it could not
 *         settle (closed on an older auth, or at the reserve ceiling) is
 *         still paid. `HELD_CLAIM_WINDOW` after a channel ends, anyone may
 *         release its leftovers to `remainderRecipient` (`releaseHeld`);
 *         nothing moves until someone does. Holding from more than
 *         `MAX_HELD_CHUNKS` reward epochs also releases the oldest chunk.
 *         Rounding residue with no unattributed units left is credited to it
 *         immediately. Everything is pull-based (`claimUsdc`).
 *
 *         ANTS: a settlement's weight is the points the emissions contract
 *         recorded for the pool during it (none when it recorded none),
 *         split between its credits in the same proportions as its USDC. It
 *         weighs in the emissions epoch that rewards the settlement, under the
 *         emissions contract the registry names then: the current epoch, or
 *         the emissions contract's `firstRewardedEpoch` when settling before
 *         it (the gate cutover). Weights, pulled ANTS and claims are kept per emissions
 *         contract and epoch, since epoch N of one emissions contract has
 *         nothing to do with epoch N of another. Once an epoch is finalized,
 *         anyone can pull the pool's seller emissions for it from that
 *         contract (`claimEpochEmissions`) and each account claims its
 *         weight-proportional share (`claimAnts`).
 *
 *         Operator fee: fixed per reward epoch at the pool's first settlement
 *         of new spend in it, for that epoch's USDC and ANTS. A higher fee applies only to
 *         epochs fixed `FEE_INCREASE_DELAY` or more after it was set; a lower
 *         one to epochs fixed from then on.
 *
 *         Setup on the seller-pool stack: the owner mints the pool's agent
 *         (`registerAgent`, or transfers one to the pool) and binds it
 *         (`registerSeller`); ANTS stake for that agent then makes the pool
 *         channel-eligible.
 */
contract AntseedColonyPool is AntseedColonyPoolDelegation {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    // ─── Constants ──────────────────────────────────────────────────
    /// @notice Marker closing a worker-attribution tail.
    bytes32 public constant WORKER_TAIL_MAGIC = keccak256("antseed:worker-attribution:v1");

    /// @notice Maximum worker entries in a tail (bounds settlement gas).
    uint256 public constant MAX_WORKERS_PER_CHANNEL = 8;

    /// @dev AntseedChannels' SpendingAuth type, to check a tail signed at the settled amount.
    bytes32 private constant _SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");

    /// @notice Domain tag of the worker payout authorization digest.
    bytes32 public constant PAYOUT_TAG = keccak256("antseed-worker-payout/v1");

    /// @notice Maximum epochs per `claimEpochEmissions` / `claimAnts` call.
    uint256 public constant MAX_EPOCHS_PER_CLAIM = 32;
    /// @notice Chunks of unattributed settlements one channel holds at a time.
    ///         A full queue merges chunks of one reward epoch; holding from
    ///         more than this many epochs releases the oldest to
    ///         `remainderRecipient`, so settling, closing and releasing a
    ///         channel cost a bounded amount however long it stays open.
    uint256 public constant MAX_HELD_CHUNKS = 16;
    /// @notice How long after a channel ended `releaseHeld` refuses to give
    ///         what it holds to `remainderRecipient`. Its end only makes the
    ///         hold releasable: until someone releases it, an operator can
    ///         still pay buyer-signed tails from it (`attributeHeld`).
    uint256 public constant HELD_CLAIM_WINDOW = 7 days;
    /// @notice How long after it was set a higher operator fee starts to apply.
    uint256 public constant FEE_INCREASE_DELAY = 7 days;

    /// @notice Epoch of a credit made while no emissions epoch could be read
    ///         (it adds no ANTS weight); appears as the epoch of `UsdcCredited`.
    uint256 public constant NO_EPOCH = type(uint256).max;

    /// @dev AntseedChannels.ChannelStatus.Active.
    uint8 private constant _CHANNEL_ACTIVE = 1;
    /// @dev ABI v4 metadata head is at least 8 words.
    uint256 private constant _MIN_HEAD_BYTES = 256;
    /// @dev Fixed-point scale of a held chunk's weight per channel unit.
    uint256 private constant _RATE_SCALE = 1e18;
    /// @dev The rate of a chunk a full queue merged settlements of several rates into.
    uint256 private constant _MIXED_RATE = type(uint256).max;
    /// @dev uint8 count + bytes32 magic.
    uint256 internal constant _TAIL_TRAILER_BYTES = 33;
    /// @dev address (20) + uint128 (16).
    uint256 internal constant _ENTRY_BYTES = 36;

    /// @dev Where a settlement's points are recorded, read before it.
    struct Recorded {
        address emissions;
        uint256 epoch;
        uint256 agentId;
        uint256 points;
    }

    // ─── Attribution state ──────────────────────────────────────────
    /// @dev Keyed by `keccak256(abi.encode(channelsContract, channelId))`:
    ///      channel IDs do not include the channels address, so a swapped
    ///      channels contract must not inherit a previous contract's cursor.
    mapping(bytes32 => uint128) internal _channelCumulative;
    mapping(bytes32 => mapping(address => uint128)) internal _workerCumulative;

    /// @dev Settled value no worker was attributed yet: `gross` channel units
    ///      and the `net` USDC they paid, with their ANTS `weight`, from
    ///      settlements in reward `epoch` of `emissions` (`NO_EPOCH` if there
    ///      was none).
    struct HeldChunk {
        uint128 gross;
        uint128 net;
        address emissions;
        uint256 epoch;
        uint256 weight;
        uint256 rate;
    }

    /// @dev What a channel settled unattributed, a queue oldest first: chunks
    ///      `head` to `tail - 1` are held (at most `MAX_HELD_CHUNKS`),
    ///      settlements sharing a chunk only when made in the same reward epoch
    ///      at the same recorded weight per channel unit (a full queue also
    ///      merges rates within an epoch), a used-up chunk is deleted as `head` passes it, and
    ///      `units` is the gross still held.
    struct Held {
        mapping(uint256 => HeldChunk) chunks;
        uint256 head;
        uint256 tail;
        uint256 units;
    }

    /// @dev One settlement being split: `delta` channel units paid `net` USDC,
    ///      with ANTS `weight`, in
    ///      reward `epoch` of `emissions`. `fresh` (of its own delta) and `held`
    ///      (from earlier settlements) are the units still unattributed;
    ///      `creditedFresh` is the net credited from its own delta so far.
    struct Settlement {
        bytes32 channelId;
        bytes32 key;
        address emissions;
        uint256 epoch;
        uint256 delta;
        uint256 net;
        uint256 fresh;
        uint256 held;
        uint256 creditedFresh;
        uint256 weight;
        uint256 creditedWeight;
    }

    /// @dev Per channel, what settled unattributed: a buyer may sign headroom
    ///      first and attribute it to a worker only after that headroom
    ///      settled, and later tails are paid from it. `releaseHeld` gives what
    ///      is left to `remainderRecipient` once the channel has ended and
    ///      `HELD_CLAIM_WINDOW` has passed, as does holding from more than
    ///      `MAX_HELD_CHUNKS` reward epochs for the oldest of them.
    mapping(bytes32 => Held) internal _held;
    /// @dev When `releaseHeld` may release a channel's hold (0: the channel had
    ///      not ended when the pool last looked).
    mapping(bytes32 => uint256) internal _heldReleaseAt;
    /// @notice Net USDC held for channels' later tails (never swept as orphaned).
    uint256 public totalUsdcHeld;
    /// @notice Per emissions contract and epoch, the weight of held USDC
    ///         settled in it (in the units of `epochWeight`). It counts in `epochTotalWeight` from the
    ///         settlement on, so that epoch's ANTS are reserved for it, and
    ///         moves to whoever the USDC is credited to; nobody can claim it
    ///         while it is held.
    mapping(address => mapping(uint256 => uint256)) public epochHeldWeight;

    /// @notice ANTS owed outright, not by epoch weight: the operator fee, and
    ///         the emissions of an epoch in which no USDC was credited (to the
    ///         remainder recipient). Kept here rather than sent when emissions
    ///         are pulled, so a pull never needs ANTS to be transferable; the
    ///         account takes them with `claimOwedAnts`.
    mapping(address => uint256) public antsOwed;

    // ─── Worker payout addresses ────────────────────────────────────
    /// @notice Where a worker's credits go (zero = the worker itself).
    mapping(address => address) public payoutOf;

    /// @notice Next nonce a worker's payout authorization must carry.
    mapping(address => uint256) public payoutNonce;

    // ─── USDC balances ──────────────────────────────────────────────
    /// @notice Recipient of unattributed USDC and rounding dust.
    address public remainderRecipient;

    /// @notice Claimable USDC per account.
    mapping(address => uint256) public usdcBalance;

    /// @notice Sum of all claimable USDC balances.
    uint256 public totalUsdcOwed;

    // ─── Operator fee ───────────────────────────────────────────────
    /// @dev A higher fee waiting for `_pendingFeeAt` (0: none).
    uint256 private _pendingFee;
    uint256 private _pendingFeeAt;
    /// @dev The fee fixed for each reward epoch, plus one (0: not fixed).
    mapping(address => mapping(uint256 => uint256)) private _epochFee;

    // ─── ANTS emissions ─────────────────────────────────────────────
    // Keyed by emissions contract, then epoch: weight credited under one
    // contract only ever shares the ANTS pulled from that contract.
    mapping(address => mapping(uint256 => mapping(address => uint256))) public epochWeight;
    mapping(address => mapping(uint256 => uint256)) public epochTotalWeight;
    /// @notice Net ANTS (after operator fee) pulled into the pool per emissions contract and epoch.
    mapping(address => mapping(uint256 => uint256)) public epochAnts;
    mapping(address => mapping(uint256 => mapping(address => uint256))) public antsClaimed;

    /// @notice Emissions contracts the registry named while this pool settled:
    ///         with the registry's current one, the only ones it pulls seller
    ///         emissions from (`claimEpochEmissions`), so an epoch earned
    ///         before the registry switched emissions contracts can still be
    ///         pulled.
    mapping(address => bool) public emissionsSource;
    /// @dev Every `emissionsSource`, in the order the pool first settled
    ///      under it: an epoch it earned in stays findable after its pull
    ///      unlists it, below that source's own clock.
    address[] internal _sources;

    /// @dev An epoch the pool credited weight in, under the emissions source
    ///      the registry named when it did.
    struct SourceEpoch {
        address source;
        uint256 epoch;
    }

    /// @dev Weighted epochs whose emissions were not pulled from their source
    ///      yet, in no particular order: one entry per source and epoch, added
    ///      by the first credit and removed by the pull that leaves the source
    ///      owing the pool nothing for it. `migrateAgent` waits for it to empty.
    SourceEpoch[] internal _unpulled;
    /// @dev Position in `_unpulled` plus one (0: not listed), per source and epoch.
    mapping(address => mapping(uint256 => uint256)) internal _unpulledIndex;

    // ─── Events ─────────────────────────────────────────────────────
    event RemainderRecipientSet(address indexed recipient);
    event ChannelAttributed(
        bytes32 indexed channelId, uint256 delta, uint256 netPayout, uint256 workerCount, bool tailValid
    );
    event WorkerCumulativeUpdated(bytes32 indexed channelId, address indexed worker, uint128 cumulativeAmount);
    /// @dev The credit weighs in `epoch` of `emissions` (none when `epoch` is `NO_EPOCH`).
    event UsdcCredited(
        address indexed account, bytes32 indexed channelId, uint256 indexed epoch, address emissions, uint256 amount
    );
    event UsdcClaimed(address indexed account, uint256 amount);
    event EpochEmissionsClaimed(address indexed emissions, uint256 indexed epoch, uint256 antsAmount);
    /// @dev `to` is `account` itself, or its payout wallet (`claimAntsFor`).
    event AntsClaimed(
        address indexed account, address indexed to, address indexed emissions, uint256[] epochs, uint256 amount
    );
    event OwedAntsClaimed(address indexed account, uint256 amount);
    event OrphanUsdcSwept(address indexed recipient, uint256 amount);
    event UnattributedHeld(bytes32 indexed channelId, uint256 gross, uint256 net);
    event HeldReleased(bytes32 indexed channelId, uint256 net);
    event HeldReleaseScheduled(bytes32 indexed channelId, uint256 releaseAt);
    /// @dev A higher fee applies to epochs fixed from `effectiveAt` on.
    event OperatorFeeIncreaseScheduled(uint256 feeBps, uint256 effectiveAt);
    event EpochFeeFixed(address indexed emissions, uint256 indexed epoch, uint256 feeBps);
    event PayoutSet(address indexed worker, address indexed payout, uint256 nonce);
    event EarningsMoved(address indexed from, address indexed to, uint256 usdcAmount);
    event AgentRegistered(uint256 indexed agentId);
    event SellerRegistered(uint256 indexed agentId);
    event AgentMigrated(uint256 indexed agentId, address indexed to);
    event EmissionsSourceRecorded(address indexed emissions);
    event EpochUnpulled(address indexed emissions, uint256 indexed epoch);
    event EpochPulled(address indexed emissions, uint256 indexed epoch);

    // ─── Errors ─────────────────────────────────────────────────────
    error NothingToClaim();
    error InvalidEpochs();
    error EpochNotFinalized();
    error SignatureExpired();
    error InvalidSignature();
    error NotAgentOwner();
    error EmissionsLocked();
    error NoPayout();
    error ChannelStillActive();
    error AntsNotTransferableYet();
    error UnknownEmissionsSource();
    error UnexpectedToken();
    error AgentStillInUse();
    error HeldStillClaimable(uint256 releaseAt);
    error EmissionsNotPulled(address emissions, uint256 epoch);

    /// @param _registry AntSeed address book.
    /// @param initialOperator First operator; also the initial operator-fee
    ///        recipient and `remainderRecipient`.
    constructor(address _registry, address initialOperator) AntseedColonyPoolDelegation(_registry, initialOperator) {
        remainderRecipient = initialOperator;
        emit RemainderRecipientSet(initialOperator);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CHANNEL OVERRIDES
    // ═══════════════════════════════════════════════════════════════════

    function topUp(
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes calldata metadata,
        bytes calldata spendingSig,
        uint128 newMaxAmount,
        uint256 deadline,
        bytes calldata reserveSig
    ) public override nonReentrant returns (uint256 netPayout) {
        Recorded memory before = _recordedBefore();
        netPayout = super.topUp(channelId, cumulativeAmount, metadata, spendingSig, newMaxAmount, deadline, reserveSig);
        uint256 weight = _recordedSince(before);
        _attribute(channelId, cumulativeAmount, metadata, spendingSig, netPayout, weight);
    }

    function settle(bytes32 channelId, uint128 cumulativeAmount, bytes calldata metadata, bytes calldata buyerSig)
        public
        override
        nonReentrant
        returns (uint256 netPayout)
    {
        Recorded memory before = _recordedBefore();
        netPayout = super.settle(channelId, cumulativeAmount, metadata, buyerSig);
        uint256 weight = _recordedSince(before);
        _attribute(channelId, cumulativeAmount, metadata, buyerSig, netPayout, weight);
    }

    function close(bytes32 channelId, uint128 finalAmount, bytes calldata metadata, bytes calldata buyerSig)
        public
        override
        nonReentrant
        returns (uint256 netPayout)
    {
        Recorded memory before = _recordedBefore();
        netPayout = super.close(channelId, finalAmount, metadata, buyerSig);
        uint256 weight = _recordedSince(before);
        _attribute(channelId, finalAmount, metadata, buyerSig, netPayout, weight);
        // Closed, but the operator may have closed on an older auth than the
        // buyer's latest: it can still pay that tail from what the channel holds.
        _scheduleRelease(channelId, _channelKey(channelId));
    }

    /// @notice Pay a buyer-signed worker tail on `channelId` from what the
    ///         channel holds (settled, not yet attributed). Operator only, like
    ///         `settle` and `close`: the buyer signs the tail, so the seller
    ///         submits only tails its own worker admission accepted. For an
    ///         auth that cannot settle: the operator closed on an older one, or
    ///         at the reserve ceiling no auth can advance. Works while the
    ///         channel is open and, once it ended, until its hold is released.
    ///         Draws only on held USDC, so the auth's amount need not be
    ///         settleable; reverts if it pays nothing.
    function attributeHeld(
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes calldata metadata,
        bytes calldata buyerSig
    ) external nonReentrant onlyOperator {
        _attributeHeldFrom(address(_channels()), channelId, cumulativeAmount, metadata, buyerSig);
    }

    /// @notice `attributeHeld` for a channel of `channelsContract`, which may be
    ///         a Channels contract the registry has since replaced.
    function attributeHeldFrom(
        address channelsContract,
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes calldata metadata,
        bytes calldata buyerSig
    ) external nonReentrant onlyOperator {
        _attributeHeldFrom(channelsContract, channelId, cumulativeAmount, metadata, buyerSig);
    }

    function _attributeHeldFrom(
        address channelsContract,
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes calldata metadata,
        bytes calldata buyerSig
    ) internal {
        // Only a contract this pool settled through ever holds anything, so a
        // made-up `channelsContract` (and the buyer it names) finds nothing here.
        bytes32 key = _keyOf(channelsContract, channelId);
        uint256 heldBefore = _held[key].units;
        uint256 n = _validTailCount(metadata);
        if (heldBefore == 0 || n == 0) revert NothingToClaim();
        if (!_buyerSigned(channelsContract, channelId, cumulativeAmount, metadata, buyerSig)) {
            revert InvalidSignature();
        }
        _payHeldTail(channelId, key, metadata, n);
        if (_held[key].units == heldBefore) revert NothingToClaim();
        emit ChannelAttributed(channelId, 0, 0, n, true);
    }

    /// @notice Release what a channel that ended still holds to
    ///         `remainderRecipient`, once `HELD_CLAIM_WINDOW` has passed since
    ///         it closed through this pool. For a channel that ended otherwise
    ///         (timed out and withdrawn by its buyer, say), the first call
    ///         starts that window and a later one releases. Callable by anyone.
    function releaseHeld(bytes32 channelId) external nonReentrant {
        _releaseHeldFrom(address(_channels()), channelId);
    }

    /// @notice `releaseHeld` for a channel of `channelsContract`, which may be a
    ///         Channels contract the registry has since replaced. Only a contract
    ///         this pool settled through ever has anything held under it.
    function releaseHeldFrom(address channelsContract, bytes32 channelId) external nonReentrant {
        _releaseHeldFrom(channelsContract, channelId);
    }

    function _releaseHeldFrom(address channelsContract, bytes32 channelId) internal {
        bytes32 key = _keyOf(channelsContract, channelId);
        if (_held[key].units == 0) return;
        uint256 releaseAt = _heldReleaseAt[key];
        if (releaseAt == 0) {
            (,,,,,,,, uint8 status) = IAntseedChannelState(channelsContract).channels(channelId);
            if (status == _CHANNEL_ACTIVE) revert ChannelStillActive();
            _scheduleRelease(channelId, key);
            return;
        }
        if (block.timestamp < releaseAt) revert HeldStillClaimable(releaseAt);
        delete _heldReleaseAt[key];
        _releaseHeld(channelId, key);
    }

    /// @dev Start the window in which an operator can still pay tails from an ended channel's hold.
    function _scheduleRelease(bytes32 channelId, bytes32 key) internal {
        if (_held[key].units == 0) return;
        uint256 releaseAt = block.timestamp + HELD_CLAIM_WINDOW;
        _heldReleaseAt[key] = releaseAt;
        emit HeldReleaseScheduled(channelId, releaseAt);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIMS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Transfer the caller's claimable USDC.
    /// @dev Never blocked by the owner: credited funds cannot be frozen.
    function claimUsdc() external nonReentrant {
        uint256 amount = usdcBalance[msg.sender];
        if (amount == 0) revert NothingToClaim();
        usdcBalance[msg.sender] = 0;
        totalUsdcOwed -= amount;
        _sellerPayoutToken().safeTransfer(msg.sender, amount);
        emit UsdcClaimed(msg.sender, amount);
    }

    /// @notice Pull the pool's seller emissions for finalized `epochs` of
    ///         `emissions` into this contract: the registry's current
    ///         emissions contract, or one it named while this pool settled
    ///         (`emissionsSource`) and may since have replaced, since rewards
    ///         the pool earned there, by its own address, can only be pulled
    ///         by the pool. Naming the contract pins the pull to it, whatever
    ///         the registry points at when the call lands. Callable by anyone,
    ///         and more than once per epoch (later pulls accumulate).
    function claimEpochEmissions(address emissions, uint256[] calldata epochs) external nonReentrant {
        if (emissions == address(0) || (emissions != registry.emissions() && !emissionsSource[emissions])) {
            revert UnknownEmissionsSource();
        }
        uint256 len = epochs.length;
        if (len == 0 || len > MAX_EPOCHS_PER_CLAIM) revert InvalidEpochs();
        uint256 current = IAntseedEmissions(emissions).currentEpoch();
        uint256[] memory single = new uint256[](1);
        for (uint256 i = 0; i < len; i++) {
            uint256 epoch = epochs[i];
            // Weights for an epoch are only final once it has ended, and every
            // emissions implementation refuses the current epoch anyway.
            if (epoch >= current) revert EpochNotFinalized();
            single[0] = epoch;
            uint256 antsAmount = _claimUnlockedSellerEmissions(emissions, single);
            _notePulled(emissions, epoch, single);
            if (antsAmount == 0) continue;
            if (epochTotalWeight[emissions][epoch] == 0) {
                // Nobody has recorded points weight for this epoch (USDC may
                // still have been credited in it), so nobody holds a share of
                // its ANTS: they go to the remainder recipient.
                antsOwed[remainderRecipient] += antsAmount;
            } else {
                epochAnts[emissions][epoch] += antsAmount;
            }
            emit EpochEmissionsClaimed(emissions, epoch, antsAmount);
        }
    }

    /// @notice Whether this pool can send ANTS now: once the token enables
    ///         transfers (or whitelists the pool). Until then, ANTS claims revert
    ///         with `AntsNotTransferableYet` and what is owed stays recorded.
    function antsTransferable() public view returns (bool) {
        address token = registry.antsToken();
        try IAntsTransferGate(token).transfersEnabled() returns (bool enabled) {
            if (enabled) return true;
        } catch {
            return true; // a token with no transfer gate
        }
        try IAntsTransferGate(token).transferWhitelist(address(this)) returns (bool whitelisted) {
            return whitelisted;
        } catch {
            return false;
        }
    }

    /// @notice Claim the ANTS owed to the caller outright (`antsOwed`).
    function claimOwedAnts() external nonReentrant {
        uint256 amount = antsOwed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        if (!antsTransferable()) revert AntsNotTransferableYet();
        antsOwed[msg.sender] = 0;
        IERC20(registry.antsToken()).safeTransfer(msg.sender, amount);
        emit OwedAntsClaimed(msg.sender, amount);
    }

    /// @notice Claim the caller's ANTS share of funded `epochs` of `emissions`.
    /// @dev Never blocked by the owner: credited funds cannot be frozen.
    function claimAnts(address emissions, uint256[] calldata epochs) external nonReentrant {
        _claimAnts(msg.sender, msg.sender, emissions, epochs);
    }

    /// @notice Pay a linked `worker`'s own ANTS share of funded `epochs` of
    ///         `emissions` to its payout wallet: the shares `setPayout` left
    ///         with the worker key (epochs outside its migration window, or
    ///         a replaced emissions contract's). Callable by anyone, since the
    ///         ANTS only ever go where the worker itself linked.
    function claimAntsFor(address worker, address emissions, uint256[] calldata epochs) external nonReentrant {
        address payout = payoutOf[worker];
        if (payout == address(0) || payout == worker) revert NoPayout();
        _claimAnts(worker, payout, emissions, epochs);
    }

    /// @dev Sends `account`'s pending ANTS for `epochs` of `emissions` to `to`.
    function _claimAnts(address account, address to, address emissions, uint256[] calldata epochs) internal {
        if (!antsTransferable()) revert AntsNotTransferableYet();
        uint256 len = epochs.length;
        if (len == 0 || len > MAX_EPOCHS_PER_CLAIM) revert InvalidEpochs();
        uint256 total;
        for (uint256 i = 0; i < len; i++) {
            uint256 epoch = epochs[i];
            uint256 owed = _pendingAnts(account, emissions, epoch);
            if (owed == 0) continue;
            antsClaimed[emissions][epoch][account] += owed;
            total += owed;
        }
        if (total == 0) revert NothingToClaim();
        IERC20(registry.antsToken()).safeTransfer(to, total);
        emit AntsClaimed(account, to, emissions, epochs, total);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        WORKER PAYOUT
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Route `worker`'s credits to `payout`. Callable by anyone;
    ///         authorized solely by the worker's EIP-191 (personal_sign)
    ///         signature over `payoutDigest(worker, payout, deadline)`, which
    ///         binds chain id, this contract, and the worker's current nonce.
    ///         What the worker earned before the change moves to `payout`
    ///         too: its unclaimed USDC, and its ANTS share of the current
    ///         emissions contract's current epoch and the
    ///         `MAX_EPOCHS_PER_CLAIM` before it. Other ANTS shares (older
    ///         epochs, or a replaced emissions contract's) stay with the
    ///         worker key: it claims them itself, or anyone sends them to
    ///         `payout` with `claimAntsFor`.
    function setPayout(address worker, address payout, uint256 deadline, bytes calldata signature) external {
        if (worker == address(0) || payout == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired();

        uint256 nonce = payoutNonce[worker];
        bytes32 ethHash = MessageHashUtils.toEthSignedMessageHash(_payoutDigest(worker, payout, nonce, deadline));
        // tryRecover rejects malleable (high-s) and malformed signatures.
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(ethHash, signature);
        if (err != ECDSA.RecoverError.NoError || signer != worker) revert InvalidSignature();

        payoutNonce[worker] = nonce + 1;
        payoutOf[worker] = payout;
        emit PayoutSet(worker, payout, nonce);
        _moveEarnings(worker, payout);
    }

    /// @dev Moves unclaimed USDC and recent epoch shares. Moving weight and
    ///      claimed amounts together keeps pending ANTS non-negative, and the
    ///      merged floor never exceeds the two exact shares, so totals hold.
    function _moveEarnings(address from, address to) internal {
        if (from == to) return;
        uint256 usdc = usdcBalance[from];
        if (usdc > 0) {
            usdcBalance[from] = 0;
            usdcBalance[to] += usdc;
            emit EarningsMoved(from, to, usdc);
        }
        address emissions = registry.emissions();
        uint256 current = _tryCurrentEpoch(emissions);
        if (current == NO_EPOCH) return;
        uint256 oldest = current > MAX_EPOCHS_PER_CLAIM ? current - MAX_EPOCHS_PER_CLAIM : 0;
        for (uint256 epoch = oldest; epoch <= current; epoch++) {
            _moveEpochShare(emissions, epoch, from, to);
        }
        // Weight recorded during the gate cutover sits in the first rewarded
        // epoch, ahead of the current one; move that too.
        uint256 reward = _rewardEpochAt(emissions, current);
        if (reward > current) _moveEpochShare(emissions, reward, from, to);
    }

    function _moveEpochShare(address emissions, uint256 epoch, address from, address to) internal {
        mapping(address => uint256) storage weights = epochWeight[emissions][epoch];
        uint256 weight = weights[from];
        if (weight == 0) return;
        weights[from] = 0;
        weights[to] += weight;
        mapping(address => uint256) storage claims = antsClaimed[emissions][epoch];
        uint256 claimed = claims[from];
        if (claimed > 0) {
            claims[from] = 0;
            claims[to] += claimed;
        }
    }

    /// @notice Raw (pre-EIP-191-prefix) digest the worker signs to set
    ///         `payout`, using the worker's current nonce.
    function payoutDigest(address worker, address payout, uint256 deadline) external view returns (bytes32) {
        return _payoutDigest(worker, payout, payoutNonce[worker], deadline);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Mint an ERC-8004 agent owned by this pool, for `registerSeller`.
    function registerAgent(string calldata agentURI) external onlyOwner returns (uint256 agentId) {
        agentId = IERC8004AgentRegistration(registry.identityRegistry()).register(agentURI);
        emit AgentRegistered(agentId);
    }

    /// @notice Bind this pool to `agentId` in the seller registry
    ///         (registry.staking()), which only the seller itself can do. The
    ///         pool must own the agent.
    function registerSeller(uint256 agentId) external onlyOwner {
        if (IERC8004Registry(registry.identityRegistry()).ownerOf(agentId) != address(this)) revert NotAgentOwner();
        IAntseedSellerRegistration(registry.staking()).registerSeller(agentId);
        emit SellerRegistered(agentId);
    }

    /// @notice Accept ERC-8004 agents minted with `_safeMint` or transferred
    ///         in; any other ERC-721 is refused rather than stranded here.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != registry.identityRegistry()) revert UnexpectedToken();
        return this.onERC721Received.selector;
    }

    /// @notice Move the pool's ERC-8004 agent to `to` (a replacement pool, say)
    ///         when retiring this one. Only once nothing still depends on it:
    ///         no channel of the current channels contract is open with the
    ///         pool, none holds USDC for a later tail, and every epoch the pool
    ///         credited weight in is finalized and its emissions were pulled from
    ///         each source it earned them under (`unpulledEpochAt`): an emissions
    ///         contract that pays by agent pays its current owner, so an epoch
    ///         left behind would pay the new owner, not this pool's workers.
    ///         Credited USDC and ANTS stay claimable here.
    function migrateAgent(uint256 agentId, address to) external nonReentrant onlyOwner {
        if (to == address(0)) revert InvalidAddress();
        address identity = registry.identityRegistry();
        if (IERC8004Registry(identity).ownerOf(agentId) != address(this)) revert NotAgentOwner();
        if (_channels().activeChannelCount(address(this)) != 0 || totalUsdcHeld != 0) revert AgentStillInUse();
        if (_unpulled.length != 0) revert EmissionsNotPulled(_unpulled[0].source, _unpulled[0].epoch);
        IERC8004AgentTransfer(identity).safeTransferFrom(address(this), to, agentId);
        emit AgentMigrated(agentId, to);
    }

    /// @notice Set the operator fee and its recipient. A fee higher than the one
    ///         set now applies after `FEE_INCREASE_DELAY`; a lower one at once.
    ///         Neither changes an epoch whose fee is already fixed. The
    ///         recipient changes at once and is required even for a zero fee,
    ///         since earlier epochs may still owe one.
    function setOperatorFee(uint256 feeBps, address recipient) public override onlyOwner {
        uint256 standing = _standingFee();
        _configureFee(feeBps, recipient);
        _operatorFeeRate = feeBps > standing ? standing : feeBps;
        if (feeBps > standing) {
            _pendingFee = feeBps;
            _pendingFeeAt = block.timestamp + FEE_INCREASE_DELAY;
            emit OperatorFeeIncreaseScheduled(feeBps, _pendingFeeAt);
        } else {
            _pendingFeeAt = 0;
        }
    }

    function setRemainderRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert InvalidAddress();
        remainderRecipient = recipient;
        emit RemainderRecipientSet(recipient);
    }

    /// @notice Recover USDC held above the sum of claimable balances (e.g.
    ///         a stray transfer). Never touches credited funds.
    function sweepOrphanUsdc(address recipient) external nonReentrant onlyOwner {
        if (recipient == address(0)) revert InvalidAddress();
        IERC20 usdc = _sellerPayoutToken();
        uint256 balance = usdc.balanceOf(address(this));
        uint256 owed = totalUsdcOwed + totalUsdcHeld;
        if (balance <= owed) return;
        uint256 amount = balance - owed;
        usdc.safeTransfer(recipient, amount);
        emit OrphanUsdcSwept(recipient, amount);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The operator fee a settlement made now pays: the one fixed for
    ///         the current reward epoch, or the one that would be fixed for it.
    function operatorFeeBps() public view override returns (uint256) {
        address emissions = registry.emissions();
        return epochOperatorFeeBps(emissions, _currentRewardEpoch(emissions));
    }

    /// @notice The operator fee of `epoch` of `emissions`, for its USDC and
    ///         ANTS. Until the epoch's fee is fixed, the one set now.
    function epochOperatorFeeBps(address emissions, uint256 epoch) public view returns (uint256) {
        uint256 fixedFee = _epochFee[emissions][epoch];
        return fixedFee == 0 ? _standingFee() : fixedFee - 1;
    }

    /// @notice A scheduled fee increase and when it starts to apply (0, 0: none).
    function pendingOperatorFee() external view returns (uint256 feeBps, uint256 effectiveAt) {
        if (_pendingFeeAt <= block.timestamp) return (0, 0);
        return (_pendingFee, _pendingFeeAt);
    }

    /// @notice What `channelId` settled unattributed and still holds for later
    ///         tails (channel units, and the net USDC they paid).
    function heldUnattributed(bytes32 channelId) external view returns (uint256 gross, uint256 net) {
        return _heldUnattributed(_channelKey(channelId));
    }

    /// @notice `heldUnattributed` for a channel of `channelsContract`, which may
    ///         be a Channels contract the registry has since replaced.
    function heldUnattributedFrom(address channelsContract, bytes32 channelId)
        external
        view
        returns (uint256 gross, uint256 net)
    {
        return _heldUnattributed(_keyOf(channelsContract, channelId));
    }

    /// @notice When `releaseHeld` may give what `channelId` still holds to the
    ///         remainder recipient; until then an operator can pay tails from it
    ///         (`attributeHeld`).
    ///         0 while the channel is open (or the pool has not seen it end).
    function heldReleaseAt(bytes32 channelId) external view returns (uint256) {
        return _heldReleaseAt[_channelKey(channelId)];
    }

    /// @notice What this pool settled on `channelId` (current channels contract)
    ///         and paid `worker` there, read together so a worker never compares
    ///         the two across a settlement. `credited` trails the buyer-signed
    ///         amount only while a settlement's delta could not cover it; the
    ///         next settlement pays the rest first.
    function workerCredit(bytes32 channelId, address worker) external view returns (uint128 settled, uint128 credited) {
        bytes32 key = _channelKey(channelId);
        return (_channelCumulative[key], _workerCumulative[key][worker]);
    }

    /// @notice How many (emissions source, epoch) pairs the pool credited
    ///         weight in and has not pulled the emissions of yet, including
    ///         the current, unfinished epoch.
    function unpulledEpochCount() external view returns (uint256) {
        return _unpulled.length;
    }

    /// @notice The `index`th unpulled pair (in no particular order): pull it
    ///         with `claimEpochEmissions(source, [epoch])` once `epoch` is
    ///         before `source`'s current epoch.
    function unpulledEpochAt(uint256 index) external view returns (address source, uint256 epoch) {
        SourceEpoch storage entry = _unpulled[index];
        return (entry.source, entry.epoch);
    }

    /// @notice How many emissions contracts the pool settled under
    ///         (`emissionsSource`). Every epoch it earned weight in is before
    ///         the current epoch of one of them, pulled or not.
    function emissionsSourceCount() external view returns (uint256) {
        return _sources.length;
    }

    /// @notice The `index`th emissions contract the pool settled under, oldest first.
    function emissionsSourceAt(uint256 index) external view returns (address) {
        return _sources[index];
    }

    /// @notice Whether the pool credited weight in `epoch` under `source` and
    ///         has not pulled its emissions from there yet.
    function epochUnpulled(address source, uint256 epoch) external view returns (bool) {
        return _unpulledIndex[source][epoch] != 0;
    }

    /// @notice ANTS `account` can claim now for funded `epochs` of `emissions`.
    function pendingAnts(address account, address emissions, uint256[] calldata epochs)
        external
        view
        returns (uint256 total)
    {
        for (uint256 i = 0; i < epochs.length; i++) {
            total += _pendingAnts(account, emissions, epochs[i]);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The fee set now, with a scheduled increase once it is due.
    function _standingFee() internal view returns (uint256) {
        return _pendingFeeAt != 0 && block.timestamp >= _pendingFeeAt ? _pendingFee : _operatorFeeRate;
    }

    function _fixEpochFee(address emissions, uint256 epoch) internal {
        if (epoch == NO_EPOCH || _epochFee[emissions][epoch] != 0) return;
        uint256 fee = _standingFee();
        _epochFee[emissions][epoch] = fee + 1;
        emit EpochFeeFixed(emissions, epoch, fee);
    }

    /// @dev The reward epoch of a settlement made now under `emissions`.
    function _currentRewardEpoch(address emissions) internal view returns (uint256) {
        return _rewardEpochAt(emissions, _tryCurrentEpoch(emissions));
    }

    /// @dev The reward slot a settlement made now falls in, and the points recorded for the pool there.
    function _recordedBefore() internal view returns (Recorded memory before) {
        before.emissions = registry.emissions();
        before.epoch = _currentRewardEpoch(before.emissions);
        before.agentId = _recordingAgent(before.emissions);
        before.points = _recordedPoints(before);
    }

    function _recordedSince(Recorded memory before) internal view returns (uint256) {
        uint256 points = _recordedPoints(before);
        return points > before.points ? points - before.points : 0;
    }

    /// @dev The agent AntseedUsageAccounting records this pool's usage under now
    ///      (0: `emissions` is not one, or the pool has no agent).
    function _recordingAgent(address emissions) internal view returns (uint256) {
        if (emissions == address(0)) return 0;
        try IAntseedUsageAccounting(emissions).sellerPools() returns (IAntseedSellerPools pools) {
            if (address(pools) == address(0)) return 0;
            try pools.agentIdForSeller(address(this)) returns (uint256 agentId) {
                return agentId;
            } catch { }
        } catch { }
        return 0;
    }

    /// @dev The seller points `slot.emissions` has recorded in `slot.epoch` for
    ///      `slot.agentId`, as its rewards weigh them, or else for this pool's
    ///      address; 0 when it reports neither. Never reverts settlement.
    function _recordedPoints(Recorded memory slot) internal view returns (uint256) {
        if (slot.epoch == NO_EPOCH) return 0;
        // By agent, not by this address: an agent's total includes what it earned before it was the
        // pool's, and the by-address view starts reporting that total only at the first record.
        if (slot.agentId != 0) {
            try IAntseedUsageAccounting(slot.emissions).weightedPoolPointsByEpoch(slot.epoch, slot.agentId) returns (
                uint256 points
            ) {
                return points;
            } catch {
                return 0;
            }
        }
        try IAntseedRecordedSellerPoints(slot.emissions).userSellerPoints(address(this), slot.epoch) returns (
            uint256 points
        ) {
            return points;
        } catch {
            return 0;
        }
    }

    function _attribute(
        bytes32 channelId,
        uint128 newCumulative,
        bytes calldata metadata,
        bytes calldata buyerSig,
        uint256 net,
        uint256 weight
    ) internal {
        bytes32 key = _channelKey(channelId);
        uint128 last = _channelCumulative[key];
        address emissions = _recordEmissionsSource();
        uint256 epoch = _currentRewardEpoch(emissions);
        // The fee `super` just took is now this epoch's. A call that settled no
        // new spend took none and leaves it open.
        if (net > 0) _fixEpochFee(emissions, epoch);
        // Everything below credits or holds all of `net`, and `weight` with it, in `epoch` of `emissions`.
        if (net > 0 && epoch != NO_EPOCH) _noteUnpulled(emissions, epoch);

        if (newCumulative <= last) {
            // AntseedChannels settled nothing new, so it did not verify the
            // buyer's signature over `metadata`. A tail at the settled amount
            // (signed at the reserve ceiling, when no auth can advance) is
            // paid from what the channel holds only if this contract verifies
            // that signature itself; otherwise the tail is ignored.
            uint256 paid;
            if (newCumulative == last && _held[key].units > 0) {
                paid = _validTailCount(metadata);
                if (paid > 0 && _buyerSigned(address(_channels()), channelId, newCumulative, metadata, buyerSig)) {
                    _payHeldTail(channelId, key, metadata, paid);
                } else {
                    paid = 0;
                }
            }
            if (net > 0) _credit(remainderRecipient, channelId, net, weight, emissions, epoch);
            emit ChannelAttributed(channelId, 0, net, paid, paid > 0);
            return;
        }

        _channelCumulative[key] = newCumulative;
        uint256 delta = uint256(newCumulative) - uint256(last);

        // Attribution is paid from this settlement's delta first, then from what
        // earlier settlements on the channel left unattributed.
        Settlement memory s = Settlement({
            channelId: channelId,
            key: key,
            emissions: emissions,
            epoch: epoch,
            delta: delta,
            net: net,
            fresh: delta,
            held: _held[key].units,
            creditedFresh: 0,
            weight: weight,
            creditedWeight: 0
        });
        uint256 n = _validTailCount(metadata);
        _payTail(s, metadata, n);

        // This settlement's unattributed part is held for later tails (rounding
        // with no unattributed part left goes to the remainder now).
        uint256 freshLeft = net - s.creditedFresh;
        if (freshLeft > 0) {
            uint256 weightLeft = weight - s.creditedWeight;
            if (s.fresh > 0) {
                uint256 rate = Math.mulDiv(weight, _RATE_SCALE, delta);
                _hold(channelId, key, s.fresh, freshLeft, weightLeft, rate, emissions, epoch);
            }
            else _credit(remainderRecipient, channelId, freshLeft, weightLeft, emissions, epoch);
        }

        emit ChannelAttributed(channelId, delta, net, n, n > 0);
    }

    /// @dev Pay a buyer-verified tail of `n` entries only from what the channel
    ///      holds: there is no fresh delta, so held value is drawn oldest first,
    ///      each part with the epoch it settled in.
    function _payHeldTail(bytes32 channelId, bytes32 key, bytes calldata metadata, uint256 n) internal {
        Settlement memory s = Settlement({
            channelId: channelId,
            key: key,
            emissions: address(0),
            epoch: NO_EPOCH,
            delta: 0,
            net: 0,
            fresh: 0,
            held: _held[key].units,
            creditedFresh: 0,
            weight: 0,
            creditedWeight: 0
        });
        _payTail(s, metadata, n);
    }

    /// @dev Pay the `n` entries of a validated tail in order, from `s`.
    function _payTail(Settlement memory s, bytes calldata metadata, uint256 n) internal {
        if (n == 0) return;
        uint256 base = metadata.length - _TAIL_TRAILER_BYTES - _ENTRY_BYTES * n;
        for (uint256 i = 0; i < n; i++) {
            (address worker, uint128 cumulative) = _readEntry(metadata, base + _ENTRY_BYTES * i);
            _payWorker(s, worker, cumulative);
        }
    }

    /// @dev Whether the buyer of `channelId` on `channelsContract` signed a
    ///      SpendingAuth for `amount` over `metadata`, checked as AntseedChannels
    ///      checks one.
    function _buyerSigned(
        address channelsContract,
        bytes32 channelId,
        uint128 amount,
        bytes calldata metadata,
        bytes calldata signature
    ) internal view returns (bool) {
        IAntseedChannelState channelsState = IAntseedChannelState(channelsContract);
        (address buyer,,,,,,,,) = channelsState.channels(channelId);
        if (buyer == address(0)) return false;
        bytes32 domain;
        try channelsState.domainSeparator() returns (bytes32 d) {
            domain = d;
        } catch {
            return false;
        }
        bytes32 structHash =
            keccak256(abi.encode(_SPENDING_AUTH_TYPEHASH, channelId, uint256(amount), keccak256(metadata)));
        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(MessageHashUtils.toTypedDataHash(domain, structHash), signature);
        return err == ECDSA.RecoverError.NoError && signer == buyer;
    }

    /// @dev Remember the registry's emissions contract as one this pool earns under; returns it.
    function _recordEmissionsSource() internal returns (address emissions) {
        emissions = registry.emissions();
        if (emissions == address(0) || emissionsSource[emissions]) return emissions;
        emissionsSource[emissions] = true;
        _sources.push(emissions);
        emit EmissionsSourceRecorded(emissions);
    }

    /// @dev List `epoch` under `emissions` as weighted and not pulled yet.
    function _noteUnpulled(address emissions, uint256 epoch) internal {
        if (_unpulledIndex[emissions][epoch] != 0) return;
        _unpulled.push(SourceEpoch({ source: emissions, epoch: epoch }));
        _unpulledIndex[emissions][epoch] = _unpulled.length;
        emit EpochUnpulled(emissions, epoch);
    }

    /// @dev Unlist `epoch` under `emissions` after a pull, unless the source
    ///      still reports seller emissions pending for the pool there (`single`
    ///      is `[epoch]`). A source without the view is taken at its pull.
    function _notePulled(address emissions, uint256 epoch, uint256[] memory single) internal {
        uint256 index = _unpulledIndex[emissions][epoch];
        if (index == 0) return;
        try IAntseedEmissions(emissions).pendingEmissions(address(this), single) returns (uint256 seller, uint256) {
            if (seller != 0) return;
        } catch { }
        uint256 lastIndex = _unpulled.length;
        if (index != lastIndex) {
            SourceEpoch memory moved = _unpulled[lastIndex - 1];
            _unpulled[index - 1] = moved;
            _unpulledIndex[moved.source][moved.epoch] = index;
        }
        _unpulled.pop();
        delete _unpulledIndex[emissions][epoch];
        emit EpochPulled(emissions, epoch);
    }

    function _payWorker(Settlement memory s, address worker, uint128 cumulative) internal {
        uint128 prev = _workerCumulative[s.key][worker];
        if (cumulative <= prev) return;
        uint256 workerDelta = uint256(cumulative) - uint256(prev);
        uint256 fromFresh = workerDelta < s.fresh ? workerDelta : s.fresh;
        uint256 rest = workerDelta - fromFresh;
        uint256 fromHeld = rest < s.held ? rest : s.held;
        if (fromFresh + fromHeld == 0) return;
        s.fresh -= fromFresh;
        s.held -= fromHeld;
        // Only what this settlement covered: attribution beyond it stays owed
        // and counts at the next settlement.
        uint128 paidCumulative = prev + uint128(fromFresh + fromHeld);
        _workerCumulative[s.key][worker] = paidCumulative;
        emit WorkerCumulativeUpdated(s.channelId, worker, paidCumulative);

        address payout = payoutOf[worker];
        address account = payout == address(0) ? worker : payout;
        // Σ floor(net·fᵢ/delta) ≤ net. A tail paid only from held value has no delta.
        uint256 amount = fromFresh > 0 ? (s.net * fromFresh) / s.delta : 0;
        s.creditedFresh += amount;
        if (amount > 0) {
            // The difference between successive cumulative shares, so that once all of `net` is
            // credited all of the weight is too, whatever each share rounds to.
            uint256 weight = Math.mulDiv(s.weight, s.creditedFresh, s.net) - s.creditedWeight;
            s.creditedWeight += weight;
            _credit(account, s.channelId, amount, weight, s.emissions, s.epoch);
        }
        if (fromHeld > 0) _drawHeld(s.channelId, s.key, account, fromHeld);
    }

    /// @dev Hold `gross` units settled unattributed (paid `net`) on a channel,
    ///      reserving their weight in the epoch of `emissions` they settled in.
    function _hold(
        bytes32 channelId,
        bytes32 key,
        uint256 gross,
        uint256 net,
        uint256 weight,
        uint256 rate,
        address emissions,
        uint256 epoch
    ) internal {
        Held storage held = _held[key];
        uint256 tail = held.tail;
        bool full = tail - held.head == MAX_HELD_CHUNKS;
        // A full queue takes another rate of the same epoch into its newest chunk.
        HeldChunk storage newest = held.chunks[tail > held.head ? tail - 1 : tail];
        if (tail > held.head && newest.epoch == epoch && newest.emissions == emissions && (full || newest.rate == rate))
        {
            _mergeInto(newest, gross.toUint128(), net.toUint128(), weight, rate);
        } else {
            // Full, and no two chunks share an epoch: the oldest waited longest for a tail, and goes to the remainder.
            if (full && !_mergeSameEpoch(held)) {
                uint256 released = _releaseChunk(held, channelId, held.head);
                held.head += 1;
                if (released > 0) emit HeldReleased(channelId, released);
            }
            held.chunks[tail] = HeldChunk({
                gross: gross.toUint128(),
                net: net.toUint128(),
                emissions: emissions,
                epoch: epoch,
                weight: weight,
                rate: rate
            });
            held.tail = tail + 1;
        }
        held.units += gross;
        totalUsdcHeld += net;
        if (epoch != NO_EPOCH) {
            epochHeldWeight[emissions][epoch] += weight;
            epochTotalWeight[emissions][epoch] += weight;
        }
        emit UnattributedHeld(channelId, gross, net);
    }

    /// @dev Add a settlement's, or another chunk's, held amounts to `target`.
    function _mergeInto(HeldChunk storage target, uint128 gross, uint128 net, uint256 weight, uint256 rate) internal {
        if (target.rate != rate) target.rate = _MIXED_RATE;
        target.gross += gross;
        target.net += net;
        target.weight += weight;
    }

    /// @dev Free a chunk of a full queue by merging the oldest two neighbours
    ///      of one epoch and emissions contract, moving the chunks before them
    ///      up one place. Returns false when no two neighbours share an epoch.
    function _mergeSameEpoch(Held storage held) internal returns (bool) {
        uint256 head = held.head;
        uint256 tail = held.tail;
        for (uint256 i = head; i + 1 < tail; i++) {
            HeldChunk storage older = held.chunks[i];
            HeldChunk storage newer = held.chunks[i + 1];
            if (older.epoch != newer.epoch || older.emissions != newer.emissions) continue;
            _mergeInto(newer, older.gross, older.net, older.weight, older.rate);
            for (uint256 j = i; j > head; j--) {
                held.chunks[j] = held.chunks[j - 1];
            }
            delete held.chunks[head];
            held.head = head + 1;
            return true;
        }
        return false;
    }

    /// @dev Credit `account` for `units` of a channel's held value, oldest first,
    ///      each part with the weight of the epoch it settled in.
    function _drawHeld(bytes32 channelId, bytes32 key, address account, uint256 units) internal {
        Held storage held = _held[key];
        uint256 head = held.head;
        uint256 tail = held.tail;
        held.units -= units;
        while (units > 0 && head < tail) {
            HeldChunk storage chunk = held.chunks[head];
            uint256 take = units < chunk.gross ? units : chunk.gross;
            units -= take;
            if (take == chunk.gross) {
                // A chunk taken whole gives all its net, so no rounding dust stays behind.
                _creditHeld(account, channelId, chunk.net, chunk.weight, chunk.emissions, chunk.epoch);
                delete held.chunks[head];
                head++;
            } else {
                uint256 amount = (uint256(chunk.net) * take) / chunk.gross;
                // As fresh attribution: weight follows the USDC credited, the rest stays with the chunk.
                uint256 weight = Math.mulDiv(chunk.weight, amount, chunk.net);
                chunk.gross -= uint128(take);
                chunk.net -= uint128(amount);
                chunk.weight -= weight;
                _creditHeld(account, channelId, amount, weight, chunk.emissions, chunk.epoch);
            }
        }
        held.head = head;
    }

    /// @dev Give what a channel still holds to the remainder: it can no longer get a tail.
    function _releaseHeld(bytes32 channelId, bytes32 key) internal {
        Held storage held = _held[key];
        uint256 tail = held.tail;
        uint256 released;
        for (uint256 i = held.head; i < tail; i++) {
            released += _releaseChunk(held, channelId, i);
        }
        held.head = tail;
        if (released > 0) emit HeldReleased(channelId, released);
    }

    /// @dev Give held chunk `index` to the remainder and delete it; the caller moves `head` past it.
    function _releaseChunk(Held storage held, bytes32 channelId, uint256 index) internal returns (uint256 amount) {
        HeldChunk storage chunk = held.chunks[index];
        amount = chunk.net;
        held.units -= chunk.gross;
        _creditHeld(remainderRecipient, channelId, amount, chunk.weight, chunk.emissions, chunk.epoch);
        delete held.chunks[index];
    }

    function _heldUnattributed(bytes32 key) internal view returns (uint256 gross, uint256 net) {
        Held storage held = _held[key];
        uint256 tail = held.tail;
        for (uint256 i = held.head; i < tail; i++) {
            net += held.chunks[i].net;
        }
        return (held.units, net);
    }

    /// @dev Credit held USDC: its weight, reserved in the epoch it settled in, moves to `account`.
    function _creditHeld(
        address account,
        bytes32 channelId,
        uint256 amount,
        uint256 weight,
        address emissions,
        uint256 epoch
    ) internal {
        if (amount == 0 && weight == 0) return;
        _creditWorker(account, channelId, amount, weight, emissions, epoch, true);
    }

    /// @dev Credit USDC a settlement just paid, adding its weight to `epoch`.
    function _credit(
        address account,
        bytes32 channelId,
        uint256 amount,
        uint256 weight,
        address emissions,
        uint256 epoch
    ) internal {
        _creditWorker(account, channelId, amount, weight, emissions, epoch, false);
    }

    function _creditWorker(
        address account,
        bytes32 channelId,
        uint256 amount,
        uint256 weight,
        address emissions,
        uint256 epoch,
        bool fromHeld
    ) private {
        usdcBalance[account] += amount;
        totalUsdcOwed += amount;
        if (fromHeld) totalUsdcHeld -= amount;
        if (epoch != NO_EPOCH) {
            // Held weight is in the epoch's total already.
            if (fromHeld) epochHeldWeight[emissions][epoch] -= weight;
            else epochTotalWeight[emissions][epoch] += weight;
            epochWeight[emissions][epoch][account] += weight;
        }
        emit UsdcCredited(account, channelId, epoch, emissions, amount);
    }

    /// @dev Number of entries in a well-formed tail, or 0 if absent/malformed.
    ///      Never reverts.
    function _validTailCount(bytes calldata metadata) internal pure returns (uint256 n) {
        uint256 len = metadata.length;
        if (len < _MIN_HEAD_BYTES + _TAIL_TRAILER_BYTES + _ENTRY_BYTES) return 0;
        if (bytes32(metadata[len - 32:len]) != WORKER_TAIL_MAGIC) return 0;
        n = uint8(metadata[len - _TAIL_TRAILER_BYTES]);
        if (n == 0 || n > MAX_WORKERS_PER_CHANNEL) return 0;
        if (len < _MIN_HEAD_BYTES + _TAIL_TRAILER_BYTES + _ENTRY_BYTES * n) return 0;

        uint256 base = len - _TAIL_TRAILER_BYTES - _ENTRY_BYTES * n;
        address prevWorker;
        for (uint256 i = 0; i < n; i++) {
            (address worker,) = _readEntry(metadata, base + _ENTRY_BYTES * i);
            // Strictly ascending also rejects duplicates; prevWorker starts at
            // 0, so the first comparison rejects the zero address.
            if (worker <= prevWorker) return 0;
            prevWorker = worker;
        }
    }

    function _readEntry(bytes calldata metadata, uint256 offset)
        internal
        pure
        returns (address worker, uint128 cumulative)
    {
        worker = address(bytes20(metadata[offset:offset + 20]));
        cumulative = uint128(bytes16(metadata[offset + 20:offset + _ENTRY_BYTES]));
    }

    function _pendingAnts(address account, address emissions, uint256 epoch) internal view returns (uint256) {
        uint256 totalWeight = epochTotalWeight[emissions][epoch];
        if (totalWeight == 0) return 0;
        uint256 weight = epochWeight[emissions][epoch][account];
        if (weight == 0) return 0;
        uint256 entitled = (epochAnts[emissions][epoch] * weight) / totalWeight;
        uint256 claimed = antsClaimed[emissions][epoch][account];
        return entitled > claimed ? entitled - claimed : 0;
    }

    function _payoutDigest(address worker, address payout, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(PAYOUT_TAG, block.chainid, address(this), worker, payout, nonce, deadline));
    }

    function _channelKey(bytes32 channelId) internal view returns (bytes32) {
        return _keyOf(address(_channels()), channelId);
    }

    function _keyOf(address channelsContract, bytes32 channelId) internal pure returns (bytes32) {
        return keccak256(abi.encode(channelsContract, channelId));
    }

    /// @dev The current epoch of `emissions` (the registry's), or `NO_EPOCH`:
    ///      settlement must not revert if the registry has no emissions
    ///      contract (AntseedChannels tolerates that too); weights are then
    ///      simply not recorded.
    function _tryCurrentEpoch(address emissions) internal view returns (uint256) {
        if (emissions == address(0)) return NO_EPOCH;
        try IAntseedEmissions(emissions).currentEpoch() returns (uint256 epoch) {
            return epoch;
        } catch {
            return NO_EPOCH;
        }
    }

    /// @dev The epoch whose emissions reward a settlement made in `current`.
    ///      Matches AntseedUsageAccounting, which accounts usage settled before
    ///      its `firstRewardedEpoch` under that epoch; other emissions contracts
    ///      reward the current epoch.
    function _rewardEpochAt(address emissions, uint256 current) internal view returns (uint256) {
        if (current == NO_EPOCH) return current;
        try IAntseedRewardedEpochFloor(emissions).firstRewardedEpoch() returns (uint256 first) {
            return current < first ? first : current;
        } catch {
            return current;
        }
    }

    /// @dev Claim seller emissions, refusing a claim that AntseedEmissionsV2
    ///      would lock in its seller rewards pool: the epoch would be marked
    ///      claimed with nothing reaching this contract, and only the seller
    ///      itself could later release it. Reverting leaves the epoch
    ///      unclaimed upstream until the pool may claim it unlocked.
    function _claimUnlockedSellerEmissions(address emissions, uint256[] memory single)
        internal
        returns (uint256 antsAmount)
    {
        (address lockPool, uint256 lockedBefore) = _lockedSellerRewards(emissions);
        // Credit the epoch's operator fee instead of transferring it, so the pull
        // works while ANTS transfers are closed.
        uint256 gross = _pullSellerEmissions(emissions, single);
        uint256 fee = (gross * epochOperatorFeeBps(emissions, single[0])) / _BPS;
        if (fee > 0) antsOwed[operatorFeeRecipient] += fee;
        antsAmount = gross - fee;
        if (lockPool != address(0) && IAntseedLockedSellerRewards(lockPool).lockedRewards(address(this)) > lockedBefore)
        {
            revert EmissionsLocked();
        }
    }

    function _lockedSellerRewards(address emissions) internal view returns (address lockPool, uint256 locked) {
        try IAntseedLockingEmissions(emissions).sellerRewardsPool() returns (address p) {
            if (p == address(0)) return (address(0), 0);
            try IAntseedLockedSellerRewards(p).lockedRewards(address(this)) returns (uint256 l) {
                return (p, l);
            } catch { }
        } catch { }
    }
}
