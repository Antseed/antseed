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
 *         referrer's payout recipient, one half to the buyer's Deposits
 *         operator (never a buyer hot wallet).
 *
 *         Budget. The gate gives this controller `maxBudget` per epoch. Once
 *         the epoch has ended its numbers never change: the gate's shares and
 *         this contract's config only change from the next epoch on, and usage
 *         accounting only books points in the current or a later epoch. So they
 *         are computed when needed:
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
 *         at the bind epoch. An epoch in which a sale by the bound referrer
 *         earned usage points, under any agent and to anyone, counts for
 *         nothing: neither side is paid, so a referrer cannot fund its own
 *         sales through the buyer's half either. A sale that earned no points
 *         (such as one from a pool below accounting's minimum) adds nothing to
 *         any reward, so it does not cost the epoch.
 *         When the referrer is an Antseed buyer wallet routed to its Deposits
 *         operator, a sale by that operator in `epoch` blocks the referrer's
 *         half for `epoch` without mutating finalized buyer points or the
 *         referee's half.
 *         A finalized epoch never changes: selling later takes nothing back.
 *         Nothing pays until the buyer has earned `activationMinSpend` points
 *         over at least `activationMinWeeks` counted epochs of the window; then
 *         every counted epoch pays, earlier ones included. The lifetime cap
 *         counts only earlier counted epochs, so the result does not depend on
 *         claim order. The bind epoch's config sets the window, the activation
 *         thresholds and the lifetime cap; the reward epoch's config sets the
 *         claim delay, the budget curve, the rate and the referrer cap.
 *
 *         Hot wallets and payout routing. A known buyer wallet (the registry's
 *         `isBuyerWallet`: it was bound as a buyer, ever had a Deposits
 *         operator or opened a channel) never receives rewards directly, as a
 *         referrer or as a buyer's operator:
 *           - For a non-buyer referrer wallet, the referrer claims and is paid
 *             directly.
 *           - For a buyer-wallet referrer, its current Deposits operator claims
 *             and is paid, provided that operator is non-zero and not itself a
 *             buyer wallet; otherwise the referrer half waits unclaimed until a
 *             valid operator is set (never falling back to the hot wallet).
 *           - For the referee half, the buyer's Deposits operator claims and is
 *             paid, provided it is not a buyer wallet.
 *
 *         Self-referral at claim time:
 *           - Direct buyer-side self-referral (the buyer's operator equals the
 *             bound referrer): makes the registry permanently disqualify the
 *             binding and pays neither side, without reverting so the
 *             disqualification persists.
 *           - Shared operator (a buyer-wallet referrer's current operator
 *             equals the buyer's current operator): blocks only the referrer's
 *             half while the match lasts, leaving the referrer claim unused and
 *             never disqualifying or blocking the buyer's half.
 *
 *         The referrer's half is capped per epoch at `maxReferrerShareBps` of
 *         maxBudget on both the bound referrer and the payout recipient; the
 *         excess goes to the emissions reserve. Claims never expire.
 *
 *         Controller replacement. Pass the previous controller as `predecessor`
 *         in the constructor when deploying a replacement under a new minter
 *         ID: `configAt` delegates every epoch before `cutoverEpoch`
 *         (`currentEpoch() + 1` at deploy) to the predecessor, preserving
 *         non-default bind-epoch rules for buyers whose windows span the
 *         cutover, and initializes this controller's checkpoint at
 *         `cutoverEpoch` from the predecessor's scheduled config. Later changes
 *         on the predecessor are not carried over, so switch the minter in the
 *         epoch the replacement is deployed in: a buyer that binds while the
 *         predecessor still earns past `cutoverEpoch` could otherwise get
 *         different rules from the two controllers.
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
 *             buyers, spend past the cap or window, epochs dropped for a sale
 *             by the referrer, disqualified or never-activated bindings) and
 *             referrer halves past the cap that nobody submits are never
 *             minted: they stay unminted in AntseedEmissionsGate, outside
 *             settleEpochRemainder, which releases only
 *             maxBudget - allocatedMax.
 *
 *         Known limits.
 *           - The seller rule and the referrer cap are per address: a referrer
 *             that sells or refers from another unrelated address (or rotates a
 *             buyer-wallet referrer's operator to a fresh non-seller address,
 *             since Deposits does not snapshot historical operators per epoch)
 *             is not recognized on-chain. The epoch budget, the per-point rate,
 *             the cap on the bound referrer and the buyer's lifetime cap
 *             still bound what it can earn.
 *           - Claim records live here, while the gate only tracks what a minter
 *             id minted. So only the first controller of an id that pays from an
 *             epoch can pay from it, and a replacement should get a new id:
 *             removing the old id from the gate leaves this contract able to pay
 *             its past epochs, while a replacement under the same id strands
 *             what is still unclaimed in them.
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

    // ─── Collaborators ───────────────────────────────────────────────
    IAntseedEmissionsGate public immutable emissionsGate;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedDeposits public immutable deposits;
    IAntseedReferralRegistry public immutable referralRegistry;
    /// @notice Previous controller whose config checkpoints cover epochs `< cutoverEpoch` (0 on initial deploy).
    IAntseedReferrals public immutable predecessor;
    /// @notice First epoch governed by this controller's own `_configs` array (0 on initial deploy).
    uint256 public immutable cutoverEpoch;
    /// @notice Pools the stake entrypoints stake into. Never read for reward math.
    IAntseedSellerPools public sellerPools;

    // ─── Config Checkpoints ──────────────────────────────────────────
    /// @dev Sorted by `fromEpoch`; the first starts at `cutoverEpoch` (0 when no predecessor).
    ///      A change applies from the next epoch, so no running or past epoch ever changes.
    struct ConfigCheckpoint {
        uint256 fromEpoch;
        ReferralConfig config;
    }

    ConfigCheckpoint[] private _configs;

    // ─── Epoch Budgets ───────────────────────────────────────────────
    struct EpochBudget {
        uint256 maxBudget;
        uint256 totalBuyerPoints;
        uint256 effectiveBudget;
        uint256 allocatedMax;
        uint256 maxAntsPerPoint;
        uint256 maxReferrerCap;
    }

    // ─── Claim State ─────────────────────────────────────────────────
    mapping(address buyer => mapping(uint256 epoch => bool)) public referrerClaimed;
    mapping(address buyer => mapping(uint256 epoch => bool)) public refereeClaimed;
    /// @notice Claimable ANTS already paid/staked per epoch against a bound referrer address.
    mapping(uint256 epoch => mapping(address referrer => uint256 amount)) public referrerEpochClaimed;
    /// @notice Claimable ANTS already paid/staked per epoch against a payout recipient address.
    mapping(uint256 epoch => mapping(address recipient => uint256 amount)) public recipientEpochClaimed;
    mapping(uint256 epoch => bool) public epochRemainderSettled;
    /// @dev Everything this contract minted per epoch: claims, stakes, reserve and remainder.
    mapping(uint256 epoch => uint256 amount) private _epochMinted;

    /// @dev Deposits and the gate are the registry's, so self-referral checks, epochs and
    ///      budgets read the same contracts. Accounting must share that gate's epochs.
    ///      Pass `_predecessor = address(0)` on initial deployment, or the replaced controller
    ///      to inherit its historical config checkpoints before `currentEpoch() + 1`.
    constructor(address _usageAccounting, address _referralRegistry, address _sellerPools, address _predecessor)
        Ownable(msg.sender)
    {
        if (_usageAccounting.code.length == 0 || _referralRegistry.code.length == 0) revert InvalidAddress();
        if (_sellerPools != address(0) && _sellerPools.code.length == 0) revert InvalidAddress();
        usageAccounting = IAntseedUsageAccounting(_usageAccounting);
        referralRegistry = IAntseedReferralRegistry(_referralRegistry);
        deposits = IAntseedReferralRegistry(_referralRegistry).deposits();
        emissionsGate = IAntseedReferralRegistry(_referralRegistry).emissionsGate();
        if (IAntseedUsageAccounting(_usageAccounting).emissionsGate() != emissionsGate) revert InvalidAddress();
        if (_sellerPools != address(0)) {
            sellerPools = IAntseedSellerPools(_sellerPools);
            emit SellerPoolsSet(_sellerPools);
        }

        if (_predecessor != address(0)) {
            if (_predecessor.code.length == 0) revert InvalidAddress();
            IAntseedReferrals prev = IAntseedReferrals(_predecessor);
            if (prev.referralRegistry() != referralRegistry || prev.emissionsGate() != emissionsGate) {
                revert InvalidAddress();
            }
            predecessor = prev;
            uint256 cutover = emissionsGate.currentEpoch() + 1;
            cutoverEpoch = cutover;
            ReferralConfig memory carried = prev.configAt(cutover);
            _validateConfig(carried);
            _configs.push(ConfigCheckpoint({ fromEpoch: cutover, config: carried }));
            emit ReferralConfigSet(carried, cutover);
        } else {
            ReferralConfig memory initial = ReferralConfig({
                windowEpochs: 12,
                activationMinWeeks: 2,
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
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        REFERRER
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Claim the referrer's half for several buyers whose referrer resolves to `msg.sender` in one epoch.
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

    /// @notice Stake the referrer's half for several buyers whose referrer resolves to `msg.sender` into `stakeAgentId`.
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

    /// @notice Release the part of an ended epoch's budget no claim can reach.
    function settleEpochRemainder(uint256 epoch)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 burnedAmount, uint256 reserveAmount)
    {
        if (epoch >= emissionsGate.currentEpoch()) revert EpochNotFinalized();
        if (epochRemainderSettled[epoch]) revert AlreadySettled();

        EpochBudget memory eb = _epochBudget(epoch);
        uint256 unallocated = eb.maxBudget - eb.allocatedMax;
        if (unallocated == 0) revert NothingToClaim();

        epochRemainderSettled[epoch] = true;
        _epochMinted[epoch] += unallocated;
        (burnedAmount, reserveAmount) =
            emissionsGate.claimRemainder(epoch, emissionsGate.emissionsReserve(), unallocated);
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

    /// @notice The payout recipient for `referrer`: `referrer` itself when it is
    ///         not a known buyer wallet, or its non-buyer Deposits operator when
    ///         it is. Returns `address(0)` when the referrer is a buyer wallet
    ///         without a valid non-buyer operator (rewards wait unclaimed).
    function referrerRecipientOf(address referrer) public view returns (address) {
        if (referrer == address(0)) return address(0);
        if (!referralRegistry.isBuyerWallet(referrer)) return referrer;
        address op = deposits.getOperator(referrer);
        if (op == address(0) || referralRegistry.isBuyerWallet(op)) return address(0);
        return op;
    }

    function configAt(uint256 epoch) public view returns (ReferralConfig memory) {
        // `cutoverEpoch` is 0 without a predecessor.
        if (epoch < cutoverEpoch) return predecessor.configAt(epoch);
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

    function qualifyingPoints(address buyer, uint256 epoch) public view returns (uint256) {
        return _qualifyingPoints(buyer, epoch, referralRegistry.getBinding(buyer), emissionsGate.currentEpoch());
    }

    /// @notice What `recipient` would get for `buyer` in `epoch` from its claim,
    ///         given the caps already used by both the bound referrer and
    ///         `recipient`. An estimate, not a promise that a claim succeeds now:
    ///         it is non-zero before the claim delay has passed (the claim
    ///         reverts `EpochNotClaimable`). Zero when `recipient` is not the
    ///         resolved payout recipient, for a direct or shared-operator
    ///         self-referral, or when `recipient` earned seller points in `epoch`.
    function pendingReferrerReward(address recipient, address buyer, uint256 epoch)
        external
        view
        returns (uint256 claimable, uint256 reserve)
    {
        if (recipient == address(0)) return (0, 0);
        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || referrerClaimed[buyer][epoch]) return (0, 0);
        if (referrerRecipientOf(binding.referrer) != recipient) return (0, 0);
        address buyerOp = deposits.getOperator(buyer);
        if (buyerOp == binding.referrer || buyerOp == recipient) return (0, 0);
        if (usageAccounting.sellerAgentIdByEpoch(epoch, recipient) != 0) return (0, 0);

        EpochBudget memory eb = _epochBudget(epoch);
        uint256 half = _halfAmount(eb, _qualifyingPoints(buyer, epoch, binding, emissionsGate.currentEpoch()));
        return _splitReferrerHalf(
            half,
            eb.maxReferrerCap,
            referrerEpochClaimed[epoch][binding.referrer],
            recipientEpochClaimed[epoch][recipient]
        );
    }

    /// @notice What the buyer's operator would get for `buyer` in `epoch` from
    ///         its claim. An estimate, not a promise that a claim succeeds now:
    ///         it is non-zero before the claim delay has passed (the claim
    ///         reverts `EpochNotClaimable`) and while the buyer has no operator
    ///         yet (the claim reverts `NotRewardRecipient`). Zero for a live
    ///         direct self-referral, which a claim would disqualify instead, and
    ///         while the operator is a known buyer wallet.
    function pendingRefereeReward(address buyer, uint256 epoch) external view returns (uint256) {
        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || refereeClaimed[buyer][epoch]) return 0;
        address op = deposits.getOperator(buyer);
        if (op == binding.referrer || referralRegistry.isBuyerWallet(op)) return 0;
        return _halfAmount(_epochBudget(epoch), _qualifyingPoints(buyer, epoch, binding, emissionsGate.currentEpoch()));
    }

    /// @notice All zero, so nothing can be claimed or settled, when another controller of
    ///         the same minter id already paid from `epoch`.
    function epochBudgets(uint256 epoch)
        external
        view
        returns (uint256 maxBudget, uint256 effectiveBudget, uint256 allocatedMax, uint256 maxReferrerCap)
    {
        EpochBudget memory eb = _epochBudget(epoch);
        return (eb.maxBudget, eb.effectiveBudget, eb.allocatedMax, eb.maxReferrerCap);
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
        // A known buyer wallet never receives rewards directly.
        if (referralRegistry.isBuyerWallet(msg.sender)) revert NotRewardRecipient();
        uint256 current = _requireClaimable(epoch);
        EpochBudget memory eb = _epochBudget(epoch);
        uint256 recipientClaimed = recipientEpochClaimed[epoch][msg.sender];
        bool recipientSold = usageAccounting.sellerAgentIdByEpoch(epoch, msg.sender) != 0;

        for (uint256 i; i < count; ++i) {
            address buyer = buyers[i];
            IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
            if (referrerRecipientOf(binding.referrer) != msg.sender) revert NotReferrer();
            if (referrerClaimed[buyer][epoch] || binding.disqualified) continue;
            if (referralRegistry.enforceSelfReferral(buyer)) {
                sawSelfReferral = true;
                continue;
            }
            // Shared operator with a buyer-wallet referrer pauses only the referrer's half.
            if (deposits.getOperator(buyer) == msg.sender) continue;
            if (recipientSold) continue;

            uint256 points = _qualifyingPoints(buyer, epoch, binding, current);
            uint256 half = _halfAmount(eb, points);
            if (half == 0) continue;

            uint256 refClaimed = referrerEpochClaimed[epoch][binding.referrer];
            (uint256 claimable, uint256 reserve) =
                _splitReferrerHalf(half, eb.maxReferrerCap, refClaimed, recipientClaimed);
            if (claimable != 0) {
                referrerEpochClaimed[epoch][binding.referrer] = refClaimed + claimable;
                recipientClaimed += claimable;
            }
            referrerClaimed[buyer][epoch] = true;
            totalClaimable += claimable;
            totalReserve += reserve;
            emit ReferrerRewardClaimed(binding.referrer, buyer, epoch, msg.sender, points, claimable, reserve);
        }

        recipientEpochClaimed[epoch][msg.sender] = recipientClaimed;
        _epochMinted[epoch] += totalClaimable + totalReserve;
    }

    function _prepareRefereeReward(address buyer, uint256 epoch)
        internal
        returns (address op, uint256 points, uint256 half, bool selfReferral)
    {
        // Only the operator is paid, and never a known buyer wallet: a buyer that is its
        // own operator is one too.
        op = deposits.getOperator(buyer);
        if (msg.sender != op || referralRegistry.isBuyerWallet(op)) revert NotRewardRecipient();
        if (refereeClaimed[buyer][epoch]) revert AlreadyClaimed();
        uint256 current = _requireClaimable(epoch);

        IAntseedReferralRegistry.Binding memory binding = referralRegistry.getBinding(buyer);
        if (binding.referrer == address(0) || binding.disqualified) revert NothingToClaim();
        if (referralRegistry.enforceSelfReferral(buyer)) return (op, 0, 0, true);

        EpochBudget memory eb = _epochBudget(epoch);
        points = _qualifyingPoints(buyer, epoch, binding, current);
        half = _halfAmount(eb, points);
        if (half == 0) revert NothingToClaim();
        refereeClaimed[buyer][epoch] = true;
        _epochMinted[epoch] += half;
    }

    /// @dev Never adds to `epoch`, so a huge epoch reverts EpochNotClaimable, not Panic.
    function _requireClaimable(uint256 epoch) internal view returns (uint256 current) {
        current = emissionsGate.currentEpoch();
        if (epoch >= current) revert EpochNotClaimable();
        if (current - epoch < 1 + uint256(configAt(epoch).claimDelayEpochs)) revert EpochNotClaimable();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL — MATH
    // ═══════════════════════════════════════════════════════════════════

    function _qualifyingPoints(
        address buyer,
        uint256 epoch,
        IAntseedReferralRegistry.Binding memory binding,
        uint256 current
    ) internal view returns (uint256) {
        if (binding.referrer == address(0) || binding.disqualified) {
            return 0;
        }

        uint256 boundAt = binding.boundAtEpoch;
        // The bind epoch's rules apply for the whole window.
        ReferralConfig memory cfg = configAt(boundAt);
        uint256 lastWindowEpoch = boundAt + cfg.windowEpochs - 1;
        if (epoch < boundAt || epoch > lastWindowEpoch) return 0;
        if (epoch >= current) return 0;

        uint256 scanEnd = current - 1 < lastWindowEpoch ? current - 1 : lastWindowEpoch;
        uint256 windowTotal;
        uint256 activeEpochs;
        uint256 prior;
        uint256 atEpoch;
        for (uint256 e = boundAt; e <= scanEnd; ++e) {
            // Accounting records a seller only when, and always when, its sale earns points.
            if (usageAccounting.sellerAgentIdByEpoch(e, binding.referrer) != 0) continue;
            uint256 points = usageAccounting.buyerPointsByEpoch(e, buyer);
            if (points == 0) continue;
            windowTotal += points;
            ++activeEpochs;
            if (e < epoch) prior += points;
            else if (e == epoch) atEpoch = points;
        }

        if (windowTotal < cfg.activationMinSpend || activeEpochs < cfg.activationMinWeeks) return 0;
        if (atEpoch == 0 || prior >= cfg.lifetimeSpendCap) return 0;
        uint256 remaining = uint256(cfg.lifetimeSpendCap) - prior;
        return atEpoch < remaining ? atEpoch : remaining;
    }

    /// @dev The part of a referrer's half still under both the bound-referrer and recipient epoch caps,
    ///      and the excess for the reserve.
    function _splitReferrerHalf(uint256 half, uint256 cap, uint256 referrerClaimed_, uint256 recipientClaimed_)
        internal
        pure
        returns (uint256 claimable, uint256 reserve)
    {
        uint256 capRemaining =
            Math.min(Math.saturatingSub(cap, referrerClaimed_), Math.saturatingSub(cap, recipientClaimed_));
        claimable = Math.min(half, capRemaining);
        reserve = half - claimable;
    }

    function _halfAmount(EpochBudget memory eb, uint256 points) internal pure returns (uint256) {
        if (points == 0 || eb.totalBuyerPoints == 0) return 0;
        uint256 shareGross = Math.mulDiv(eb.effectiveBudget, points, eb.totalBuyerPoints);
        uint256 rateGross = Math.mulDiv(points, eb.maxAntsPerPoint, POINT_SCALE);
        return (shareGross < rateGross ? shareGross : rateGross) / 2;
    }

    /// @dev Empty when the gate minted more for this minter id than this contract did: another
    ///      controller paid from the epoch, and its claim records are not here.
    function _epochBudget(uint256 epoch) internal view returns (EpochBudget memory eb) {
        bytes32 id = emissionsGate.controllerMinterIds(address(this));
        if (emissionsGate.minterEpochMinted(id, epoch) != _epochMinted[epoch]) return eb;
        ReferralConfig memory cfg = configAt(epoch);
        eb.maxBudget = emissionsGate.minterEpochBudget(id, epoch);
        eb.totalBuyerPoints = usageAccounting.totalBuyerPointsByEpoch(epoch);
        eb.maxAntsPerPoint = cfg.maxAntsPerPoint;
        eb.maxReferrerCap = Math.mulDiv(eb.maxBudget, cfg.maxReferrerShareBps, BPS_DENOMINATOR);
        if (eb.maxBudget == 0 || eb.totalBuyerPoints == 0) return eb;

        eb.effectiveBudget = Math.mulDiv(eb.maxBudget, eb.totalBuyerPoints, eb.totalBuyerPoints + cfg.volumeTarget);
        uint256 rateCapTotal = Math.mulDiv(eb.totalBuyerPoints, cfg.maxAntsPerPoint, POINT_SCALE);
        eb.allocatedMax = eb.effectiveBudget < rateCapTotal ? eb.effectiveBudget : rateCapTotal;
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
