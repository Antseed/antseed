// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";

/// @notice The verification emission controller: credits per audit, epoch and recipient, the claims
///         that pay them and the settlement of what nobody can claim. See
///         `IAntseedVerificationRewards`.
///
///         Per audit (at most `MAX_AUDITS` ever listed): a share of the controller's epoch budget,
///         checkpointed from the next epoch so a running or finished epoch's split never changes
///         (shares sum to at most 100%); a rewards start epoch (default off); a per-recipient credit
///         cap per epoch (default 100); and a per-recipient share cap (default 20%), checkpointed from
///         the next epoch, so every claimant of one epoch sees the same cap.
///
///         Claims follow `AntseedVerificationResults`: `gross = auditBudget * credits / totalCredits`,
///         the recipient receives up to the share cap and the rest is minted to the emissions reserve
///         in the same claim.
///
///         Timing: the audit window lives in `verificationRegistry` alone. Credits for epoch `e` arrive
///         while the registry keeps `e` open, and `e` turns claimable `claimDelayEpochs` (1 to 8)
///         epochs after the registry calls it final, so the owner can forfeit misconduct first. With
///         the defaults (no grace, 1-epoch delay) `e` is claimable at `e + 2`. Raising the delay or the
///         registry's grace never locks an epoch that was claimable.
///
///         Nothing before `firstEpoch` (the epoch after the one it was deployed in, the first with a
///         share) is ever credited or settled here, so a gate minter id that paid another controller
///         before never lets anyone sweep that controller's unpaid epochs. Nor is the remainder of an
///         epoch in which no audit with a share had started its rewards: a minter share that arrives
///         before rewards do is kept, not burned.
///
/// @dev The gate identifies the controller by `msg.sender` (`claim`, `claimRemainder` and
///      `controllerEpochBudget(address(this), epoch)`); `minterId` records the gate minter this
///      contract was deployed for, for indexers and deployment checks.
contract AntseedVerificationRewards is IAntseedVerificationRewards, Ownable2Step, Pausable, ReentrancyGuard {
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_AUDITS = 32;
    uint256 public constant MAX_BATCH_CLAIMS = 64;
    uint8 public constant MIN_CLAIM_DELAY_EPOCHS = 1;
    uint8 public constant MAX_CLAIM_DELAY_EPOCHS = 8;
    uint16 public constant DEFAULT_MAX_AUDITOR_SHARE_BPS = 2_000;
    uint32 public constant DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH = 100;
    uint64 public constant REWARDS_OFF = type(uint64).max;

    struct AuditConfig {
        bool listed;
        bool allowed;
        uint32 maxCreditsPerAuditorPerEpoch;
        uint64 rewardsStartEpoch;
    }

    IAntseedEmissionsGate public immutable emissionsGate;
    bytes32 public immutable minterId;
    /// @notice Runs the audit window; on the same emissions gate.
    IAntseedVerificationRegistry public immutable override verificationRegistry;
    /// @notice The first epoch this contract credits or settles: the one after its deployment, the
    ///         first any audit share can apply to.
    uint256 public immutable firstEpoch;

    uint8 public override claimDelayEpochs = 1;
    /// @notice Every epoch below this stays claimable, whatever `claimDelayEpochs` becomes.
    uint256 public highestClaimableEpochPlusOne;
    /// @notice Sum of every audit's latest share (what applies from the next epoch); never above BPS.
    uint256 public totalShareBps;
    /// @notice Every audit ever listed, in order.
    address[] public auditList;

    mapping(address audit => AuditConfig config) private _audits;
    mapping(address audit => Checkpoints.Trace208 shares) private _shares;
    mapping(address audit => Checkpoints.Trace208 caps) private _maxShares;
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => uint256 credits)))
        public
        override recipientCredits;
    mapping(address audit => mapping(uint256 epoch => uint256 credits)) public override epochTotalCredits;
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => bool done))) public override claimed;
    mapping(uint256 epoch => bool settled) public epochRemainderSettled;

    error InvalidAddress();
    error InvalidValue();
    error NotAudit();
    error GateMismatch();
    error UnknownAudit();
    error TooManyAudits();
    error SharesExceedBps();
    error EpochClosed();
    error EpochNotClaimable();
    error ForfeitWindowClosed();
    error AlreadyClaimed();
    error NothingToClaim();

    constructor(address emissionsGate_, address verificationRegistry_, bytes32 minterId_, address initialOwner)
        Ownable(initialOwner)
    {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        if (verificationRegistry_.code.length == 0) revert InvalidAddress();
        if (IAntseedVerificationRegistry(verificationRegistry_).emissionsGate() != emissionsGate_) {
            revert GateMismatch();
        }
        if (minterId_ == bytes32(0)) revert InvalidValue();
        emissionsGate = IAntseedEmissionsGate(emissionsGate_);
        verificationRegistry = IAntseedVerificationRegistry(verificationRegistry_);
        minterId = minterId_;
        firstEpoch = IAntseedEmissionsGate(emissionsGate_).currentEpoch() + 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Allows or stops an audit. The first approval lists it with the default caps and its
    ///         rewards off. A stopped audit keeps its share and caps, so what it granted stays claimable,
    ///         but its rewards turn off: allowed again, it needs a new `setRewardsStartEpoch`.
    function setAudit(address audit, bool allowed) external onlyOwner {
        if (audit.code.length == 0) revert InvalidAddress();
        AuditConfig storage config = _audits[audit];
        if (!config.listed) {
            if (!allowed) revert UnknownAudit();
            if (auditList.length >= MAX_AUDITS) revert TooManyAudits();
            auditList.push(audit);
            config.listed = true;
            config.maxCreditsPerAuditorPerEpoch = DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH;
            config.rewardsStartEpoch = REWARDS_OFF;
        }
        config.allowed = allowed;
        emit AuditSet(audit, allowed);
        if (!allowed && config.rewardsStartEpoch != REWARDS_OFF) {
            config.rewardsStartEpoch = REWARDS_OFF;
            emit RewardsStartEpochSet(audit, REWARDS_OFF);
        }
    }

    /// @notice Sets a listed audit's share of the budget from the next epoch on.
    function setAuditShareBps(address audit, uint16 shareBps) external onlyOwner {
        _listed(audit);
        Checkpoints.Trace208 storage shares = _shares[audit];
        uint256 total = totalShareBps - shares.latest() + shareBps;
        if (total > BPS) revert SharesExceedBps();
        totalShareBps = total;
        uint256 fromEpoch = _nextEpochKey();
        shares.push(uint48(fromEpoch), shareBps);
        emit AuditShareBpsSet(audit, shareBps, fromEpoch);
    }

    /// @notice Credits for audited epochs before this one are not granted; `REWARDS_OFF` stops new
    ///         ones. Needs an allowed audit and never an epoch before `firstEpoch` or the current one, so
    ///         the kept budget of an epoch without started rewards cannot be released later.
    function setRewardsStartEpoch(address audit, uint64 epoch) external onlyOwner {
        AuditConfig storage config = _listed(audit);
        if (epoch != REWARDS_OFF) {
            if (!config.allowed) revert NotAudit();
            uint256 minStart = emissionsGate.currentEpoch();
            if (minStart < firstEpoch) minStart = firstEpoch;
            if (epoch < minStart) revert InvalidValue();
        }
        config.rewardsStartEpoch = epoch;
        emit RewardsStartEpochSet(audit, epoch);
    }

    /// @notice Most of an audit's epoch budget one recipient receives, from the next epoch on.
    function setMaxAuditorShareBps(address audit, uint16 shareBps) external onlyOwner {
        if (shareBps == 0 || shareBps > BPS) revert InvalidValue();
        _listed(audit);
        uint256 fromEpoch = _nextEpochKey();
        _maxShares[audit].push(uint48(fromEpoch), shareBps);
        emit MaxAuditorShareBpsSet(audit, shareBps, fromEpoch);
    }

    function setMaxCreditsPerAuditorPerEpoch(address audit, uint32 maxCredits) external onlyOwner {
        if (maxCredits == 0) revert InvalidValue();
        _listed(audit).maxCreditsPerAuditorPerEpoch = maxCredits;
        emit MaxCreditsPerAuditorPerEpochSet(audit, maxCredits);
    }

    /// @notice Whole epochs of holdback after the registry calls an epoch final, 1 to 8. Raising it never locks an
    ///         epoch that is already claimable.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs < MIN_CLAIM_DELAY_EPOCHS || epochs > MAX_CLAIM_DELAY_EPOCHS) revert InvalidValue();
        _raiseClaimableFloor();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice Misconduct brake: drops `recipient`'s credits of `audit` for `epoch` while the epoch is
    ///         still held back. Claims need a claimable epoch and an epoch never stops being claimable,
    ///         so nobody has claimed it yet and no claim is ever over-paid.
    function forfeitAuditorEpochCredits(address audit, uint256 epoch, address recipient) external onlyOwner {
        if (isClaimable(epoch)) revert ForfeitWindowClosed();
        uint256 credits = recipientCredits[audit][epoch][recipient];
        if (credits == 0) revert NothingToClaim();
        recipientCredits[audit][epoch][recipient] = 0;
        epochTotalCredits[audit][epoch] -= credits;
        emit CreditsForfeited(audit, epoch, recipient, credits);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CREDITS
    // ═══════════════════════════════════════════════════════════════════

    function credit(uint256 auditedEpoch, address recipient, uint256 credits)
        external
        override
        whenNotPaused
        returns (uint256 credited)
    {
        AuditConfig storage config = _audits[msg.sender];
        if (!config.allowed) revert NotAudit();
        if (recipient == address(0)) revert InvalidAddress();
        if (credits == 0) revert InvalidValue();
        if (
            !verificationRegistry.isAuditWindowOpen(auditedEpoch) || auditedEpoch < firstEpoch
                || isClaimable(auditedEpoch)
        ) revert EpochClosed();
        // No share of the epoch's budget means nothing could ever pay these credits: grant none.
        if (auditedEpoch < config.rewardsStartEpoch || auditShareBpsAt(msg.sender, auditedEpoch) == 0) return 0;

        uint256 have = recipientCredits[msg.sender][auditedEpoch][recipient];
        uint256 cap = config.maxCreditsPerAuditorPerEpoch;
        if (have < cap) {
            uint256 room = cap - have;
            credited = credits > room ? room : credits;
            recipientCredits[msg.sender][auditedEpoch][recipient] = have + credited;
            epochTotalCredits[msg.sender][auditedEpoch] += credited;
        }
        emit CreditsRecorded(msg.sender, auditedEpoch, recipient, credits, credited);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIMS
    // ═══════════════════════════════════════════════════════════════════

    function claimAuditorReward(address audit, uint256 epoch, address recipient)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 claimedAmount)
    {
        if (recipient == address(0)) revert InvalidAddress();
        if (!isClaimable(epoch)) revert EpochNotClaimable();
        if (claimed[audit][epoch][recipient]) revert AlreadyClaimed();
        bool any;
        (claimedAmount, any) = _claim(audit, epoch, recipient);
        if (!any) revert NothingToClaim();
    }

    function claimAuditorRewardsBatch(address[] calldata audits, uint256[] calldata epochs, address recipient)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 totalClaimed)
    {
        if (recipient == address(0)) revert InvalidAddress();
        uint256 count = audits.length;
        if (count == 0 || count > MAX_BATCH_CLAIMS || count != epochs.length) revert InvalidValue();
        bool any;
        for (uint256 i; i < count; ++i) {
            address audit = audits[i];
            uint256 epoch = epochs[i];
            if (!isClaimable(epoch) || claimed[audit][epoch][recipient]) continue;
            (uint256 reward, bool paid) = _claim(audit, epoch, recipient);
            totalClaimed += reward;
            if (paid) any = true;
        }
        if (!any) revert NothingToClaim();
    }

    /// @notice Settles `epoch`'s budget that no audit can pay (no share, or no credits) through the
    ///         emissions gate, once; nothing while no audit's rewards had started by `epoch`.
    function settleEpochRemainder(uint256 epoch)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 burnedAmount, uint256 reserveAmount)
    {
        if (!isClaimable(epoch)) revert EpochNotClaimable();
        if (epochRemainderSettled[epoch]) revert AlreadyClaimed();
        uint256 unallocated = pendingEpochRemainder(epoch);
        if (unallocated == 0) revert NothingToClaim();
        epochRemainderSettled[epoch] = true;
        (burnedAmount, reserveAmount) =
            emissionsGate.claimRemainder(epoch, emissionsGate.emissionsReserve(), unallocated);
        emit VerificationRemainderSettled(epoch, unallocated, burnedAmount, reserveAmount);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Whether the gate pays this contract as the minter it was deployed for.
    function minterIdMatches() external view returns (bool) {
        try emissionsGate.controllerMinterIds(address(this)) returns (bytes32 id) {
            return id == minterId;
        } catch {
            return false;
        }
    }

    function isAudit(address audit) external view override returns (bool) {
        return _audits[audit].allowed;
    }

    function auditConfig(address audit) external view returns (AuditConfig memory) {
        return _audits[audit];
    }

    function auditCount() external view returns (uint256) {
        return auditList.length;
    }

    function auditShareBps(address audit) external view returns (uint16) {
        return uint16(_shares[audit].latest());
    }

    function auditShareBpsAt(address audit, uint256 epoch) public view override returns (uint16) {
        return uint16(_shares[audit].upperLookupRecent(_key(epoch)));
    }

    function maxAuditorShareBpsAt(address audit, uint256 epoch) public view override returns (uint16) {
        uint256 cap = _maxShares[audit].upperLookupRecent(_key(epoch));
        return cap == 0 ? DEFAULT_MAX_AUDITOR_SHARE_BPS : uint16(cap);
    }

    function auditBudget(address audit, uint256 epoch) public view override returns (uint256) {
        return (emissionsGate.controllerEpochBudget(address(this), epoch) * auditShareBpsAt(audit, epoch)) / BPS;
    }

    function isClaimable(uint256 epoch) public view override returns (bool) {
        return epoch < _claimableBound();
    }

    function pendingAuditorReward(address audit, address recipient, uint256 epoch)
        external
        view
        override
        returns (uint256 reward, uint256 overflowToReserve)
    {
        if (!isClaimable(epoch) || claimed[audit][epoch][recipient]) return (0, 0);
        (, reward, overflowToReserve) = _amounts(audit, epoch, recipient);
    }

    /// @notice The part of `epoch`'s budget no audit can pay; 0 once settled, before `firstEpoch` and
    ///         for an epoch in which no audit with a share had started its rewards.
    function pendingEpochRemainder(uint256 epoch) public view returns (uint256) {
        if (epochRemainderSettled[epoch] || epoch < firstEpoch || !_hasStartedRewards(epoch)) return 0;
        uint256 totalBudget = emissionsGate.controllerEpochBudget(address(this), epoch);
        uint256 allocated;
        uint256 count = auditList.length;
        for (uint256 i; i < count; ++i) {
            address audit = auditList[i];
            uint256 share = auditShareBpsAt(audit, epoch);
            if (share != 0 && epochTotalCredits[audit][epoch] != 0) allocated += (totalBudget * share) / BPS;
        }
        return allocated >= totalBudget ? 0 : totalBudget - allocated;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Whether some audit with a share of `epoch` earned credits in it or had its rewards started by
    ///      then. Without one nobody could have earned the epoch's budget, so it must not be settled
    ///      away. Credits count on their own: turning rewards off later never locks an epoch that was earned.
    function _hasStartedRewards(uint256 epoch) private view returns (bool) {
        uint256 count = auditList.length;
        for (uint256 i; i < count; ++i) {
            address audit = auditList[i];
            if (auditShareBpsAt(audit, epoch) == 0) continue;
            if (epochTotalCredits[audit][epoch] != 0) return true;
            AuditConfig storage config = _audits[audit];
            if (config.allowed && config.rewardsStartEpoch <= epoch) return true;
        }
        return false;
    }

    /// @dev The first epoch that is not claimable: `claimDelayEpochs` behind the registry's first epoch
    ///      that is not final; never below the recorded floor.
    function _claimableBound() private view returns (uint256) {
        uint256 finalized = verificationRegistry.finalizedEpochBound();
        uint256 lag = claimDelayEpochs;
        uint256 bound = finalized > lag ? finalized - lag : 0;
        uint256 floor = highestClaimableEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @dev Records what is claimable now, so a longer delay never locks it again.
    function _raiseClaimableFloor() private {
        uint256 bound = _claimableBound();
        if (bound > highestClaimableEpochPlusOne) {
            highestClaimableEpochPlusOne = bound;
            emit ClaimableEpochFloorSet(bound);
        }
    }

    /// @dev Marks the claim, then mints the recipient's part and the part above the cap to the reserve;
    ///      `any` is false, and nothing happens, when the recipient has nothing.
    function _claim(address audit, uint256 epoch, address recipient) private returns (uint256, bool any) {
        (uint256 gross, uint256 reward, uint256 reserve) = _amounts(audit, epoch, recipient);
        if (gross == 0) return (0, false);
        claimed[audit][epoch][recipient] = true;
        if (reward != 0) emissionsGate.claim(epoch, recipient, reward);
        if (reserve != 0) {
            address reserveRecipient = emissionsGate.emissionsReserve();
            if (reserveRecipient == address(0)) revert InvalidAddress();
            emissionsGate.claim(epoch, reserveRecipient, reserve);
        }
        emit AuditorRewardClaimed(
            audit,
            epoch,
            recipient,
            recipientCredits[audit][epoch][recipient],
            epochTotalCredits[audit][epoch],
            gross,
            reward,
            reserve
        );
        return (reward, true);
    }

    function _amounts(address audit, uint256 epoch, address recipient)
        private
        view
        returns (uint256 gross, uint256 reward, uint256 reserve)
    {
        uint256 credits = recipientCredits[audit][epoch][recipient];
        uint256 totalCredits = epochTotalCredits[audit][epoch];
        if (credits == 0 || totalCredits == 0) return (0, 0, 0);
        uint256 budget = auditBudget(audit, epoch);
        gross = (budget * credits) / totalCredits;
        uint256 cap = (budget * maxAuditorShareBpsAt(audit, epoch)) / BPS;
        reward = gross < cap ? gross : cap;
        reserve = gross - reward;
    }

    function _listed(address audit) private view returns (AuditConfig storage config) {
        config = _audits[audit];
        if (!config.listed) revert UnknownAudit();
    }

    function _nextEpochKey() private view returns (uint256 fromEpoch) {
        fromEpoch = emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
    }

    function _key(uint256 epoch) private pure returns (uint48) {
        return epoch > type(uint48).max ? type(uint48).max : uint48(epoch);
    }
}
