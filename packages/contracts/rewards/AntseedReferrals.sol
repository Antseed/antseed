// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedDeposits } from "../interfaces/IAntseedDeposits.sol";
import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedReferralRegistry } from "../interfaces/IAntseedReferralRegistry.sol";
import { IAntseedReferrals } from "../interfaces/IAntseedReferrals.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { AntseedRewardPayout } from "./AntseedRewardPayout.sol";

/**
 * @title AntseedReferrals
 * @notice Emissions controller for referral rewards. For each buyer bound in
 *         `AntseedReferralRegistry`, the buyer's finalized usage points in an
 *         epoch earn a gross reward that is split 50/50: one half to the
 *         referrer, one half to the buyer's Deposits operator (never the buyer
 *         hot wallet).
 *
 *         Budget. The gate gives this controller `maxBudget` per epoch. Once
 *         the epoch has ended its numbers are frozen:
 *           effectiveBudget = maxBudget * V / (V + volumeTarget)
 *           allocatedMax    = min(effectiveBudget, V * maxAntsPerPoint / POINT_SCALE)
 *         where V is the epoch's total buyer points. A buyer with qualifying
 *         points q <= its own epoch points earns
 *           gross = min(effectiveBudget * q / V, q * maxAntsPerPoint / POINT_SCALE)
 *         and each side gets floor(gross / 2). Buyer points sum to V, so the two
 *         halves over every buyer never exceed allocatedMax, whatever the claim
 *         order. `settleEpochRemainder` can therefore release
 *         maxBudget - allocatedMax as soon as the epoch ends without ever
 *         starving a later claim.
 *
 *         Qualifying points. Usage counts only inside the window that starts
 *         at the bind epoch, net of spend at the referrer's own seller agent
 *         as usage accounting froze it for that epoch
 *         (`sellerAgentIdByEpoch`). A finalized epoch's points never change:
 *         an agent the referrer acquires later cannot rewrite earlier epochs,
 *         reopen the lifetime cap or shrink a side that has not claimed yet.
 *         Accounting keeps one agent per seller and epoch, the first, so spend
 *         at an agent the referrer switches to within an epoch is not netted.
 *         Nothing pays until the buyer has earned `activationMinSpend` points
 *         over at least `activationMinWeeks` active epochs of the window, and
 *         `activationMinSellers` distinct sellers have charged it; then every
 *         window epoch pays, earlier ones included. The lifetime cap counts
 *         only earlier window epochs, so the result does not depend on claim
 *         order. The bind epoch's config sets the window, the activation
 *         thresholds and the lifetime cap; the reward epoch's config sets the
 *         claim delay, the budget curve, the rate and the referrer cap.
 *
 *         The seller count is the one live input: Deposits' lifetime count of
 *         sellers that ever charged the buyer, whatever the amount or epoch. One
 *         tiny payment to a second seller meets it, even after the window has
 *         closed. It is light friction, not proof of independent usage. It only
 *         ever grows, so it can unlock a reward but never take one back, and it
 *         does not affect the budget.
 *
 *         Hot wallets. The buyer's half waits while the buyer is its own
 *         operator. The registry binds no buyer hot wallet as a referrer; one
 *         that takes a Deposits operator later cannot claim while it has it.
 *         That never touches the buyer's half, because a referrer names its
 *         operator without anyone's consent. A referrer that later opens a
 *         channel but takes no operator is not caught here.
 *
 *         Self-referral found at claim time (the buyer's operator is the
 *         referrer) disqualifies the binding in the registry and pays neither
 *         side, without reverting so the disqualification persists.
 *
 *         The referrer's half is capped per epoch at `maxReferrerShareBps` of
 *         maxBudget across all its buyers; the excess goes to the emissions
 *         reserve. Claims never expire.
 *
 *         Calibration.
 *           - The referrer cap is a share of maxBudget, not of effectiveBudget.
 *             effectiveBudget has no floor (it tends to 0 with V), so a share
 *             of it would cut early, low-volume referrers to pennies. Early
 *             payouts are already bounded per buyer by maxAntsPerPoint and
 *             lifetimeSpendCap, so the cap only has to stop one referrer from
 *             taking the epoch at scale.
 *           - Points are the buyer points usage accounting records, after its
 *             points modifiers. AntseedVerificationPointsPolicy can scale them
 *             by up to 1.5x (MAX_BONUS_BPS) at verified sellers, or down to 0
 *             on DIFFs. maxAntsPerPoint is therefore per point, not per raw
 *             USDC: a buyer at fully verified sellers can earn up to
 *             1.5 * maxAntsPerPoint per USDC spent, and reaches
 *             activationMinSpend and lifetimeSpendCap after 1/1.5 of the raw
 *             USDC. Set maxAntsPerPoint with that bonus in mind.
 *           - AntseedStakeBackedUsagePolicy (AIP-7), once registered, cuts the
 *             buyer points of spend above a pool's cap, to 0 unless its owner
 *             keeps a share. Such a buyer activates later in USDC terms, or never.
 *           - allocatedMax is sized over every buyer's points in the epoch,
 *             bound or not, while only bound, qualifying buyers can claim. The
 *             part of allocatedMax no qualifying claim reaches (unbound
 *             buyers, spend past the cap or window, self-seller spend,
 *             disqualified or never-activated bindings) and referrer halves
 *             past the cap that nobody submits are never minted: they stay
 *             unminted in AntseedEmissionsGate, outside settleEpochRemainder,
 *             which releases only maxBudget - allocatedMax.
 *
 *         Replacement. Claim records live here, while the gate only tracks what
 *         the bucket minted. A controller that takes over this minter id must
 *         never pay an epoch this one served, or it would pay claims twice.
 */
contract AntseedReferrals is IAntseedReferrals, Ownable2Step, Pausable, ReentrancyGuard {
    // ─── Constants ───────────────────────────────────────────────────
    bytes32 public constant ANTSEED_REFERRALS_MINTER_ID = keccak256("antseed.emissions.referrals.v1");
    uint256 public constant BPS_DENOMINATOR = 10_000;
    /// @notice One point per USDC base unit (6 decimals).
    uint256 public constant POINT_SCALE = 1e6;
    uint256 public constant MAX_WINDOW_EPOCHS = 26;
    uint256 public constant MIN_CLAIM_DELAY_EPOCHS = 1;
    uint256 public constant MAX_CLAIM_DELAY_EPOCHS = 8;
    uint256 public constant MAX_BATCH_SIZE = 100;
    uint8 public constant REASON_SELF_REFERRAL = 1;

    // ─── Collaborators ───────────────────────────────────────────────
    IAntseedEmissionsGate public immutable emissionsGate;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedDeposits public immutable deposits;
    IAntseedReferralRegistry public immutable referralRegistry;
    /// @notice Pools the stake entrypoints stake into. Never read for reward math.
    IAntseedSellerPools public sellerPools;

    // ─── Config Checkpoints ──────────────────────────────────────────
    /// @dev Sorted by `fromEpoch`; the first starts at epoch 0. A change applies
    ///      from the next epoch, so no running or past epoch ever changes.
    struct ConfigCheckpoint {
        uint256 fromEpoch;
        ReferralConfig config;
    }

    ConfigCheckpoint[] private _configs;

    // ─── Epoch Budgets ───────────────────────────────────────────────
    struct FrozenEpoch {
        bool frozen;
        uint256 maxBudget;
        uint256 totalBuyerPoints;
        uint256 effectiveBudget;
        uint256 allocatedMax;
        uint256 maxAntsPerPoint;
        uint256 maxReferrerCap;
    }

    mapping(uint256 epoch => FrozenEpoch) private _frozenEpochs;

    // ─── Claim State ─────────────────────────────────────────────────
    mapping(address buyer => mapping(uint256 epoch => bool)) public referrerClaimed;
    mapping(address buyer => mapping(uint256 epoch => bool)) public refereeClaimed;
    mapping(uint256 epoch => mapping(address referrer => uint256 amount)) public referrerEpochClaimed;
    mapping(uint256 epoch => bool) public epochRemainderSettled;

    constructor(
        address _emissionsGate,
        address _usageAccounting,
        address _deposits,
        address _referralRegistry,
        address _sellerPools
    ) Ownable(msg.sender) {
        if (
            _emissionsGate.code.length == 0 || _usageAccounting.code.length == 0 || _deposits.code.length == 0
                || _referralRegistry.code.length == 0
        ) revert InvalidAddress();
        if (_sellerPools != address(0) && _sellerPools.code.length == 0) revert InvalidAddress();
        IAntseedReferralRegistry registry = IAntseedReferralRegistry(_referralRegistry);
        // The registry's self-referral checks must read the same Deposits and epochs.
        if (address(registry.deposits()) != _deposits || address(registry.emissionsGate()) != _emissionsGate) {
            revert InvalidAddress();
        }

        emissionsGate = IAntseedEmissionsGate(_emissionsGate);
        usageAccounting = IAntseedUsageAccounting(_usageAccounting);
        deposits = IAntseedDeposits(_deposits);
        referralRegistry = registry;
        if (_sellerPools != address(0)) {
            sellerPools = IAntseedSellerPools(_sellerPools);
            emit SellerPoolsSet(_sellerPools);
        }

        ReferralConfig memory initial = ReferralConfig({
            windowEpochs: 12,
            activationMinWeeks: 2,
            activationMinSellers: 2,
            maxReferrerShareBps: 500,
            claimDelayEpochs: 1,
            lifetimeSpendCap: 500e6,
            activationMinSpend: 10e6,
            volumeTarget: 1_000_000e6,
            maxAntsPerPoint: 1e17
        });
        _validateConfig(initial);
        _configs.push(ConfigCheckpoint({ fromEpoch: 0, config: initial }));
        emit ReferralConfigSet(initial, 0);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REFERRER
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Claim the referrer's half for several of the caller's buyers in one epoch.
    function claimReferrerRewards(uint256 epoch, address[] calldata buyers)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 totalClaimed, uint256 totalReserve)
    {
        bool sawSelfReferral;
        (totalClaimed, totalReserve, sawSelfReferral) = _collectReferrerRewards(epoch, buyers);
        if (totalClaimed == 0 && totalReserve == 0) {
            // Returning keeps any disqualification this call recorded.
            if (!sawSelfReferral) revert NothingToClaim();
            return (0, 0);
        }
        AntseedRewardPayout.mint(emissionsGate, epoch, msg.sender, totalClaimed, totalReserve);
    }

    /// @notice Stake the referrer's half for several of the caller's buyers into `stakeAgentId`'s pool.
    function stakeReferrerRewards(uint256 epoch, address[] calldata buyers, uint256 stakeAgentId, uint256 stakeEpochs)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 newPositionId, uint256 totalStaked, uint256 totalReserve)
    {
        if (stakeAgentId == 0) revert InvalidAddress();
        bool sawSelfReferral;
        (totalStaked, totalReserve, sawSelfReferral) = _collectReferrerRewards(epoch, buyers);
        if (totalStaked == 0) {
            // Nothing to stake. Without a self-referral to record, refuse so the
            // claims are not used up; `claimReferrerRewards` flushes a reserve-only claim.
            if (!sawSelfReferral) revert NothingToClaim();
            if (totalReserve != 0) AntseedRewardPayout.mint(emissionsGate, epoch, msg.sender, 0, totalReserve);
            return (0, 0, totalReserve);
        }
        newPositionId = AntseedRewardPayout.stake(
            emissionsGate, sellerPools, msg.sender, stakeAgentId, stakeEpochs, epoch, totalStaked, totalReserve
        );
        emit ReferrerRewardsStaked(msg.sender, epoch, stakeAgentId, newPositionId, totalStaked, totalReserve);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REFEREE
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Claim the buyer's half; only the buyer's Deposits operator may call, and is paid.
    function claimRefereeRewards(address buyer, uint256 epoch)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 claimed)
    {
        (address op, uint256 points, uint256 half, bool selfReferral) = _prepareRefereeReward(buyer, epoch);
        if (selfReferral) return 0;
        AntseedRewardPayout.mint(emissionsGate, epoch, op, half, 0);
        emit RefereeRewardClaimed(buyer, op, epoch, points, half);
        return half;
    }

    /// @notice Stake the buyer's half for its operator into `stakeAgentId`'s pool.
    function stakeRefereeRewards(address buyer, uint256 epoch, uint256 stakeAgentId, uint256 stakeEpochs)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 newPositionId, uint256 staked)
    {
        if (stakeAgentId == 0) revert InvalidAddress();
        (address op, uint256 points, uint256 half, bool selfReferral) = _prepareRefereeReward(buyer, epoch);
        if (selfReferral) return (0, 0);
        newPositionId =
            AntseedRewardPayout.stake(emissionsGate, sellerPools, op, stakeAgentId, stakeEpochs, epoch, half, 0);
        emit RefereeRewardStaked(buyer, op, epoch, stakeAgentId, newPositionId, points, half);
        return (newPositionId, half);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        PERMISSIONLESS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Disqualify `buyer`'s binding if it is a self-referral right now. Anyone may call.
    function enforceSelfReferral(address buyer) external nonReentrant returns (bool disqualified) {
        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || binding.disqualified) return false;
        if (!_isLiveSelfReferral(buyer, binding.referrer)) return false;
        referralRegistry.disqualify(buyer, REASON_SELF_REFERRAL);
        emit SelfReferralEnforced(buyer, binding.referrer, true);
        return true;
    }

    /// @notice Release the part of an ended epoch's budget no claim can reach.
    function settleEpochRemainder(uint256 epoch)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 burnedAmount, uint256 reserveAmount)
    {
        if (epoch >= emissionsGate.currentEpoch()) revert EpochNotFinalized();
        if (epochRemainderSettled[epoch]) revert AlreadySettled();

        FrozenEpoch memory fe = _freezeEpoch(epoch);
        uint256 unallocated = fe.maxBudget - fe.allocatedMax;
        if (unallocated == 0) revert NothingToClaim();

        epochRemainderSettled[epoch] = true;
        (burnedAmount, reserveAmount) =
            emissionsGate.claimRemainder(epoch, AntseedRewardPayout.emissionsReserve(emissionsGate), unallocated);
        emit ReferralRemainderSettled(epoch, unallocated, burnedAmount, reserveAmount);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setSellerPools(address _sellerPools) external onlyOwner {
        if (_sellerPools.code.length == 0) revert InvalidAddress();
        sellerPools = IAntseedSellerPools(_sellerPools);
        emit SellerPoolsSet(_sellerPools);
    }

    /// @notice Schedule `cfg` from the next epoch on. A second call in the same
    ///         epoch replaces the scheduled config.
    function setConfig(ReferralConfig calldata cfg) external onlyOwner {
        _validateConfig(cfg);
        uint256 fromEpoch = emissionsGate.currentEpoch() + 1;
        uint256 last = _configs.length - 1;
        if (_configs[last].fromEpoch == fromEpoch) {
            _configs[last].config = cfg;
        } else {
            _configs.push(ConfigCheckpoint({ fromEpoch: fromEpoch, config: cfg }));
        }
        emit ReferralConfigSet(cfg, fromEpoch);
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

    function configAt(uint256 epoch) public view returns (ReferralConfig memory) {
        uint256 low = 1;
        uint256 high = _configs.length;
        // Find the first checkpoint starting after `epoch`; the one before it applies.
        while (low < high) {
            uint256 mid = (low + high) / 2;
            if (_configs[mid].fromEpoch <= epoch) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        return _configs[low - 1].config;
    }

    function configCheckpointCount() external view returns (uint256) {
        return _configs.length;
    }

    function qualifyingPoints(address buyer, uint256 epoch) public view returns (uint256) {
        return _qualifyingPoints(buyer, epoch, referralRegistry.getBinding(buyer));
    }

    /// @notice What `referrer` would get for `buyer` in `epoch` from its claim,
    ///         given the cap it has used so far. An estimate, not a promise that
    ///         a claim succeeds now: it is non-zero before the claim delay has
    ///         passed (the claim reverts `EpochNotClaimable`), and while the
    ///         epoch is not frozen its budget can still move. Zero for a live
    ///         self-referral, which a claim would disqualify instead, and while
    ///         the referrer has an operator (the claim reverts `NotRewardRecipient`).
    function pendingReferrerReward(address referrer, address buyer, uint256 epoch)
        external
        view
        returns (uint256 claimable, uint256 reserve)
    {
        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || binding.referrer != referrer) return (0, 0);
        if (referrerClaimed[buyer][epoch] || _isLiveSelfReferral(buyer, referrer)) return (0, 0);
        if (deposits.getOperator(referrer) != address(0)) return (0, 0);

        FrozenEpoch memory fe = _epochView(epoch);
        uint256 half = _grossAmount(fe, _qualifyingPoints(buyer, epoch, binding)) / 2;
        return _splitReferrerHalf(half, fe.maxReferrerCap, referrerEpochClaimed[epoch][referrer]);
    }

    /// @notice What the buyer's operator would get for `buyer` in `epoch` from
    ///         its claim. An estimate, not a promise that a claim succeeds now:
    ///         it is non-zero before the claim delay has passed (the claim
    ///         reverts `EpochNotClaimable`) and while the buyer has no operator
    ///         yet or is its own (the claim reverts `NotRewardRecipient`). Zero
    ///         for a live self-referral, which a claim would disqualify instead.
    function pendingRefereeReward(address buyer, uint256 epoch) external view returns (uint256) {
        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || refereeClaimed[buyer][epoch]) return 0;
        if (_isLiveSelfReferral(buyer, binding.referrer)) return 0;
        return _grossAmount(_epochView(epoch), _qualifyingPoints(buyer, epoch, binding)) / 2;
    }

    function epochBudgets(uint256 epoch)
        external
        view
        returns (uint256 maxBudget, uint256 effectiveBudget, uint256 allocatedMax, uint256 maxReferrerCap)
    {
        FrozenEpoch memory fe = _epochView(epoch);
        return (fe.maxBudget, fe.effectiveBudget, fe.allocatedMax, fe.maxReferrerCap);
    }

    function isEpochFrozen(uint256 epoch) external view returns (bool) {
        return _frozenEpochs[epoch].frozen;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL — CLAIMS
    // ═══════════════════════════════════════════════════════════════════

    function _collectReferrerRewards(uint256 epoch, address[] calldata buyers)
        internal
        returns (uint256 totalClaimable, uint256 totalReserve, bool sawSelfReferral)
    {
        uint256 count = buyers.length;
        if (count == 0 || count > MAX_BATCH_SIZE) revert InvalidBatch();
        // A referrer with an operator is a buyer hot wallet, which never receives rewards.
        // Only its own payout stops: it can name any operator without that operator's consent.
        if (deposits.getOperator(msg.sender) != address(0)) revert NotRewardRecipient();
        _requireClaimable(epoch);
        FrozenEpoch memory fe = _freezeEpoch(epoch);
        uint256 alreadyClaimed = referrerEpochClaimed[epoch][msg.sender];

        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
            if (binding.referrer != msg.sender) revert NotReferrer();
            if (referrerClaimed[buyer][epoch] || binding.disqualified) continue;
            if (_enforceIfSelfReferral(buyer, binding.referrer)) {
                sawSelfReferral = true;
                continue;
            }

            uint256 points = _qualifyingPoints(buyer, epoch, binding);
            uint256 half = _grossAmount(fe, points) / 2;
            if (half == 0) continue;

            (uint256 claimable, uint256 reserve) = _splitReferrerHalf(half, fe.maxReferrerCap, alreadyClaimed);
            alreadyClaimed += claimable;
            referrerClaimed[buyer][epoch] = true;
            totalClaimable += claimable;
            totalReserve += reserve;
            emit ReferrerRewardClaimed(msg.sender, buyer, epoch, points, claimable, reserve);
        }

        referrerEpochClaimed[epoch][msg.sender] = alreadyClaimed;
    }

    function _prepareRefereeReward(address buyer, uint256 epoch)
        internal
        returns (address op, uint256 points, uint256 half, bool selfReferral)
    {
        // The buyer hot wallet never receives rewards, even as its own operator.
        op = deposits.getOperator(buyer);
        if (op == address(0) || op == buyer || msg.sender != op) revert NotRewardRecipient();
        if (refereeClaimed[buyer][epoch]) revert AlreadyClaimed();
        _requireClaimable(epoch);

        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || binding.disqualified) revert NothingToClaim();
        if (_enforceIfSelfReferral(buyer, binding.referrer)) return (op, 0, 0, true);

        FrozenEpoch memory fe = _freezeEpoch(epoch);
        points = _qualifyingPoints(buyer, epoch, binding);
        half = _grossAmount(fe, points) / 2;
        if (half == 0) revert NothingToClaim();
        refereeClaimed[buyer][epoch] = true;
    }

    /// @dev Never adds to `epoch`, so a huge epoch reverts EpochNotClaimable, not Panic.
    function _requireClaimable(uint256 epoch) internal view {
        uint256 current = emissionsGate.currentEpoch();
        if (epoch >= current) revert EpochNotClaimable();
        if (current - epoch < 1 + uint256(configAt(epoch).claimDelayEpochs)) revert EpochNotClaimable();
    }

    /// @dev True when the binding is a self-referral now. Disqualifies it in the
    ///      registry when this contract is a disqualifier; either way the caller
    ///      pays nothing for it.
    function _enforceIfSelfReferral(address buyer, address referrer) internal returns (bool) {
        if (!_isLiveSelfReferral(buyer, referrer)) return false;
        bool recorded;
        try referralRegistry.disqualify(buyer, REASON_SELF_REFERRAL) {
            recorded = true;
        } catch { }
        emit SelfReferralEnforced(buyer, referrer, recorded);
        return true;
    }

    /// @dev The buyer's operator is the referrer. Only the buyer's side can set that, so
    ///      it is safe to disqualify on. The referrer's own operator is not evidence: the
    ///      referrer alone names it, and could void the buyer's half with it.
    function _isLiveSelfReferral(address buyer, address referrer) internal view returns (bool) {
        return deposits.getOperator(buyer) == referrer;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL — MATH
    // ═══════════════════════════════════════════════════════════════════

    function _qualifyingPoints(address buyer, uint256 epoch, IAntseedReferralRegistry.Binding memory binding)
        internal
        view
        returns (uint256)
    {
        if (binding.referrer == address(0) || binding.disqualified) return 0;

        uint256 boundAt = binding.boundAtEpoch;
        // The bind epoch's rules apply for the whole window.
        ReferralConfig memory cfg = configAt(boundAt);
        uint256 lastWindowEpoch = boundAt + cfg.windowEpochs - 1;
        if (epoch < boundAt || epoch > lastWindowEpoch) return 0;
        uint256 current = emissionsGate.currentEpoch();
        if (epoch >= current) return 0;
        if (deposits.uniqueSellersCharged(buyer) < cfg.activationMinSellers) return 0;

        uint256 scanEnd = current - 1 < lastWindowEpoch ? current - 1 : lastWindowEpoch;
        uint256 windowTotal;
        uint256 activeEpochs;
        uint256 prior;
        uint256 atEpoch;
        for (uint256 e = boundAt; e <= scanEnd; ++e) {
            uint256 net = _netBuyerEpochPoints(e, buyer, binding.referrer);
            if (net == 0) continue;
            windowTotal += net;
            ++activeEpochs;
            if (e < epoch) prior += net;
            else if (e == epoch) atEpoch = net;
        }

        if (windowTotal < cfg.activationMinSpend || activeEpochs < cfg.activationMinWeeks) return 0;
        if (atEpoch == 0 || prior >= cfg.lifetimeSpendCap) return 0;
        uint256 remaining = uint256(cfg.lifetimeSpendCap) - prior;
        return atEpoch < remaining ? atEpoch : remaining;
    }

    /// @dev The buyer's epoch points minus those spent at the agent the
    ///      referrer sold under in that epoch, as usage accounting froze it.
    ///      Reads only finalized, immutable ledger values: never the referrer's
    ///      current agent, which an ERC-8004 transfer can change after the fact.
    function _netBuyerEpochPoints(uint256 epoch, address buyer, address referrer) internal view returns (uint256) {
        IAntseedUsageAccounting accounting = usageAccounting;
        uint256 points = accounting.buyerPointsByEpoch(epoch, buyer);
        if (points == 0) return 0;

        uint256 epochAgentId = accounting.sellerAgentIdByEpoch(epoch, referrer);
        if (epochAgentId == 0) return points;
        uint256 selfPoints = accounting.buyerAgentEpochUsage(epoch, buyer, epochAgentId).points;
        return points > selfPoints ? points - selfPoints : 0;
    }

    /// @dev The part of a referrer's half still under its epoch cap, and the excess for the reserve.
    function _splitReferrerHalf(uint256 half, uint256 cap, uint256 alreadyClaimed)
        internal
        pure
        returns (uint256 claimable, uint256 reserve)
    {
        claimable = Math.min(half, Math.saturatingSub(cap, alreadyClaimed));
        reserve = half - claimable;
    }

    function _grossAmount(FrozenEpoch memory fe, uint256 points) internal pure returns (uint256) {
        if (points == 0 || fe.totalBuyerPoints == 0) return 0;
        uint256 shareGross = Math.mulDiv(fe.effectiveBudget, points, fe.totalBuyerPoints);
        uint256 rateGross = Math.mulDiv(points, fe.maxAntsPerPoint, POINT_SCALE);
        return shareGross < rateGross ? shareGross : rateGross;
    }

    function _freezeEpoch(uint256 epoch) internal returns (FrozenEpoch memory fe) {
        fe = _frozenEpochs[epoch];
        if (fe.frozen) return fe;
        fe = _liveEpoch(epoch);
        fe.frozen = true;
        _frozenEpochs[epoch] = fe;
        emit ReferralEpochFrozen(
            epoch, fe.maxBudget, fe.totalBuyerPoints, fe.effectiveBudget, fe.allocatedMax, fe.maxReferrerCap
        );
    }

    function _epochView(uint256 epoch) internal view returns (FrozenEpoch memory fe) {
        fe = _frozenEpochs[epoch];
        if (!fe.frozen) fe = _liveEpoch(epoch);
    }

    function _liveEpoch(uint256 epoch) internal view returns (FrozenEpoch memory fe) {
        ReferralConfig memory cfg = configAt(epoch);
        fe.maxBudget = emissionsGate.controllerEpochBudget(address(this), epoch);
        fe.totalBuyerPoints = usageAccounting.totalBuyerPointsByEpoch(epoch);
        fe.maxAntsPerPoint = cfg.maxAntsPerPoint;
        fe.maxReferrerCap = Math.mulDiv(fe.maxBudget, cfg.maxReferrerShareBps, BPS_DENOMINATOR);
        if (fe.maxBudget == 0 || fe.totalBuyerPoints == 0) return fe;

        fe.effectiveBudget = Math.mulDiv(fe.maxBudget, fe.totalBuyerPoints, fe.totalBuyerPoints + cfg.volumeTarget);
        uint256 rateCapTotal = Math.mulDiv(fe.totalBuyerPoints, cfg.maxAntsPerPoint, POINT_SCALE);
        fe.allocatedMax = fe.effectiveBudget < rateCapTotal ? fe.effectiveBudget : rateCapTotal;
    }

    function _validateConfig(ReferralConfig memory cfg) internal pure {
        if (
            cfg.windowEpochs == 0 || cfg.windowEpochs > MAX_WINDOW_EPOCHS || cfg.activationMinWeeks > cfg.windowEpochs
                || cfg.maxReferrerShareBps == 0 || cfg.maxReferrerShareBps > BPS_DENOMINATOR
                || cfg.claimDelayEpochs < MIN_CLAIM_DELAY_EPOCHS || cfg.claimDelayEpochs > MAX_CLAIM_DELAY_EPOCHS
                || cfg.lifetimeSpendCap == 0 || cfg.activationMinSpend > cfg.lifetimeSpendCap || cfg.volumeTarget == 0
                || cfg.volumeTarget > type(uint128).max || cfg.maxAntsPerPoint == 0
                || cfg.maxAntsPerPoint > type(uint128).max
        ) revert InvalidValue();
    }
}
