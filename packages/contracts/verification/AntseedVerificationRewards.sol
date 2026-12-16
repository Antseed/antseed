// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";

/// @notice The verification emission controller: credits and bounties per audit, epoch and
///         recipient, the claims that pay them and the settlement of what nobody can claim. See
///         `IAntseedVerificationRewards`.
///
///         Per audit (at most `MAX_AUDITS` ever listed): a mode fixed when first listed; a share of
///         the controller's epoch budget, checkpointed from the next epoch so a running or finished
///         epoch's split never changes (shares sum to at most 100%); a rewards start epoch (default
///         off); a per-recipient credit cap per epoch (default 100); and a per-recipient share cap
///         (default 20%), checkpointed from the next epoch, so every claimant of one epoch sees the
///         same cap.
///
///         `PRO_RATA` claims follow `AntseedVerificationResults`: `gross = auditBudget * credits /
///         totalCredits`, the recipient receives up to the share cap and the rest is minted to the
///         emissions reserve in the same claim. `BOUNTY` claims pay the awarded amount. By default
///         (no grace, 1-epoch claim delay) credits for epoch `e` arrive only during `e`, and `e` is
///         held back through `e + 1` so the owner can forfeit misconduct before `e` turns claimable
///         at `e + 2`. `graceSeconds` keeps credits for `e` open that long into `e + 1` and holds
///         `e` back until then; `claimDelayEpochs` (1 to 8) holds it back that many more epochs.
///         Bounties arrive until `e` is claimable. Raising either setting never locks an epoch that
///         was claimable.
///
///         Nothing before `firstEpoch` (the epoch after the one it was deployed in, the first with a
///         share) is ever credited, awarded or settled here, so a gate minter id that paid another
///         controller before never lets anyone sweep that controller's unpaid epochs.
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
        AuditMode mode;
        uint32 maxCreditsPerAuditorPerEpoch;
        uint64 rewardsStartEpoch;
    }

    IAntseedEmissionsGate public immutable emissionsGate;
    bytes32 public immutable minterId;
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;
    /// @notice The first epoch this contract credits, awards or settles: the one after its deployment,
    ///         the first any audit share can apply to.
    uint256 public immutable firstEpoch;

    uint8 public override claimDelayEpochs = 1;
    /// @notice How long into epoch `e + 1` credits for `e` may still arrive (0 to `epochDuration`).
    uint32 public override graceSeconds;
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
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => uint256 amount)))
        public
        override recipientBounties;
    mapping(address audit => mapping(uint256 epoch => uint256 amount)) public override epochBountiesTotal;
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => bool done))) public override claimed;
    mapping(uint256 epoch => bool settled) public epochRemainderSettled;

    error InvalidAddress();
    error InvalidValue();
    error NotAudit();
    error WrongMode();
    error UnknownAudit();
    error TooManyAudits();
    error SharesExceedBps();
    error EpochClosed();
    error EpochNotClaimable();
    error ForfeitWindowClosed();
    error AlreadyClaimed();
    error NothingToClaim();
    error BudgetExceeded();

    constructor(address emissionsGate_, bytes32 minterId_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        if (minterId_ == bytes32(0)) revert InvalidValue();
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        emissionsGate = IAntseedEmissionsGate(emissionsGate_);
        minterId = minterId_;
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
        firstEpoch = IAntseedEmissionsGate(emissionsGate_).currentEpoch() + 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Allows or stops an audit. The first approval lists it in `mode` with the default caps
    ///         and its rewards off; a listed audit keeps its mode for life. A stopped audit keeps its
    ///         settings, so what it granted stays claimable.
    function setAudit(address audit, bool allowed, AuditMode mode) external onlyOwner {
        if (audit.code.length == 0) revert InvalidAddress();
        AuditConfig storage config = _audits[audit];
        if (!config.listed) {
            if (!allowed) revert UnknownAudit();
            if (auditList.length >= MAX_AUDITS) revert TooManyAudits();
            auditList.push(audit);
            config.listed = true;
            config.mode = mode;
            config.maxCreditsPerAuditorPerEpoch = DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH;
            config.rewardsStartEpoch = REWARDS_OFF;
        } else if (config.mode != mode) {
            revert WrongMode();
        }
        config.allowed = allowed;
        emit AuditSet(audit, allowed, mode);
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

    /// @notice Credits and bounties for audited epochs before this one are not granted;
    ///         `REWARDS_OFF` stops new ones.
    function setRewardsStartEpoch(address audit, uint64 epoch) external onlyOwner {
        _listed(audit).rewardsStartEpoch = epoch;
        emit RewardsStartEpochSet(audit, epoch);
    }

    /// @notice Most of an audit's epoch budget one `PRO_RATA` recipient receives, from the next epoch on.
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

    /// @notice Whole epochs of holdback after the credit window, 1 to 8. Raising it never locks an
    ///         epoch that is already claimable.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs < MIN_CLAIM_DELAY_EPOCHS || epochs > MAX_CLAIM_DELAY_EPOCHS) revert InvalidValue();
        _raiseClaimableFloor();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice The credit window into the next epoch, 0 to `epochDuration` seconds. Raising it never
    ///         locks an epoch that is already claimable, nor reopens its credits.
    function setGraceSeconds(uint32 seconds_) external onlyOwner {
        if (seconds_ > epochDuration) revert InvalidValue();
        _raiseClaimableFloor();
        graceSeconds = seconds_;
        emit GraceSecondsSet(seconds_);
    }

    /// @notice Misconduct brake: drops `recipient`'s credits or bounties of `audit` for `epoch` while
    ///         the epoch is still held back. Claims need a claimable epoch and an epoch never stops
    ///         being claimable, so nobody has claimed it yet and no claim is ever over-paid.
    function forfeitAuditorEpochCredits(address audit, uint256 epoch, address recipient) external onlyOwner {
        if (isClaimable(epoch)) revert ForfeitWindowClosed();
        uint256 forfeited;
        if (_audits[audit].mode == AuditMode.BOUNTY) {
            forfeited = recipientBounties[audit][epoch][recipient];
            if (forfeited == 0) revert NothingToClaim();
            recipientBounties[audit][epoch][recipient] = 0;
            epochBountiesTotal[audit][epoch] -= forfeited;
        } else {
            forfeited = recipientCredits[audit][epoch][recipient];
            if (forfeited == 0) revert NothingToClaim();
            recipientCredits[audit][epoch][recipient] = 0;
            epochTotalCredits[audit][epoch] -= forfeited;
        }
        emit CreditsForfeited(audit, epoch, recipient, forfeited);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CREDITS AND BOUNTIES
    // ═══════════════════════════════════════════════════════════════════

    function credit(uint256 auditedEpoch, address recipient, uint256 credits)
        external
        override
        whenNotPaused
        returns (uint256 credited)
    {
        AuditConfig storage config = _caller(AuditMode.PRO_RATA, recipient, credits);
        uint256 nowEpoch = emissionsGate.currentEpoch();
        uint256 grace = graceSeconds;
        bool open = auditedEpoch == nowEpoch
            || (grace != 0
                && auditedEpoch + 1 == nowEpoch
                && block.timestamp < genesis + nowEpoch * epochDuration + grace);
        if (!open || auditedEpoch < firstEpoch || isClaimable(auditedEpoch)) revert EpochClosed();
        // No share of the epoch's budget means nothing could ever pay these credits: grant none.
        if (auditedEpoch < config.rewardsStartEpoch || auditShareBpsAt(msg.sender, auditedEpoch) == 0) return 0;

        uint256 have = recipientCredits[msg.sender][auditedEpoch][recipient];
        uint256 cap = config.maxCreditsPerAuditorPerEpoch;
        if (have < cap) {
            credited = have + credits > cap ? cap - have : credits;
            recipientCredits[msg.sender][auditedEpoch][recipient] = have + credited;
            epochTotalCredits[msg.sender][auditedEpoch] += credited;
        }
        emit CreditsRecorded(msg.sender, auditedEpoch, recipient, credits, credited);
    }

    /// @dev Open for the running epoch and every earlier one until it is claimable.
    function awardBounty(uint256 epoch, address recipient, uint256 amount) external override whenNotPaused {
        AuditConfig storage config = _caller(AuditMode.BOUNTY, recipient, amount);
        if (epoch > emissionsGate.currentEpoch() || epoch < firstEpoch || isClaimable(epoch)) revert EpochClosed();
        if (epoch < config.rewardsStartEpoch || auditShareBpsAt(msg.sender, epoch) == 0) revert EpochClosed();
        uint256 total = epochBountiesTotal[msg.sender][epoch] + amount;
        if (total > auditBudget(msg.sender, epoch)) revert BudgetExceeded();
        epochBountiesTotal[msg.sender][epoch] = total;
        recipientBounties[msg.sender][epoch][recipient] += amount;
        emit BountyAwarded(msg.sender, epoch, recipient, amount);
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

    /// @notice Settles `epoch`'s budget that no audit can pay (no share, or a `PRO_RATA` audit with no
    ///         credits, or a `BOUNTY` audit's unawarded budget) through the emissions gate, once.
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

    /// @notice The part of `epoch`'s budget no audit can pay; 0 once settled and before `firstEpoch`.
    function pendingEpochRemainder(uint256 epoch) public view returns (uint256) {
        if (epochRemainderSettled[epoch] || epoch < firstEpoch) return 0;
        uint256 totalBudget = emissionsGate.controllerEpochBudget(address(this), epoch);
        uint256 allocated;
        uint256 count = auditList.length;
        for (uint256 i; i < count; ++i) {
            address audit = auditList[i];
            uint256 share = auditShareBpsAt(audit, epoch);
            if (share == 0) continue;
            if (_audits[audit].mode == AuditMode.BOUNTY) {
                allocated += epochBountiesTotal[audit][epoch];
            } else if (epochTotalCredits[audit][epoch] != 0) {
                allocated += (totalBudget * share) / BPS;
            }
        }
        return allocated >= totalBudget ? 0 : totalBudget - allocated;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The first epoch that is not claimable: the previous epoch stays open while its credit
    ///      window runs, then `claimDelayEpochs` more; never below the recorded floor.
    function _claimableBound() private view returns (uint256) {
        uint256 nowEpoch = emissionsGate.currentEpoch();
        uint256 lag = claimDelayEpochs;
        uint256 grace = graceSeconds;
        if (grace != 0 && block.timestamp < genesis + nowEpoch * epochDuration + grace) lag += 1;
        uint256 bound = nowEpoch > lag ? nowEpoch - lag : 0;
        uint256 floor = highestClaimableEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @dev Records what is claimable now, so a longer window or delay never locks it again.
    function _raiseClaimableFloor() private {
        uint256 bound = _claimableBound();
        if (bound > highestClaimableEpochPlusOne) {
            highestClaimableEpochPlusOne = bound;
            emit ClaimableEpochFloorSet(bound);
        }
    }

    function _caller(AuditMode mode, address recipient, uint256 amount)
        private
        view
        returns (AuditConfig storage config)
    {
        config = _audits[msg.sender];
        if (!config.allowed) revert NotAudit();
        if (config.mode != mode) revert WrongMode();
        if (recipient == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidValue();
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
        bool bounty = _audits[audit].mode == AuditMode.BOUNTY;
        emit AuditorRewardClaimed(
            audit,
            epoch,
            recipient,
            bounty ? 0 : recipientCredits[audit][epoch][recipient],
            bounty ? 0 : epochTotalCredits[audit][epoch],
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
        if (_audits[audit].mode == AuditMode.BOUNTY) {
            gross = recipientBounties[audit][epoch][recipient];
            return (gross, gross, 0);
        }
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
