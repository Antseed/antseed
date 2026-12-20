// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";

/// @notice The verification emission controller: one shared credit pool per epoch that every approved
///         audit feeds, the claims that pay it and the settlement of what nobody earned. See
///         `IAntseedVerificationRewards`.
///
///         Settings: a rewards start epoch (default off); a per-recipient credit cap per epoch across
///         all audits (default 100); and a per-recipient share cap (default 20%), checkpointed from the
///         next epoch, so every claimant of one epoch sees the same cap.
///
///         Claims follow `AntseedVerificationResults`: `gross = epochBudget * credits / totalCredits`,
///         the recipient receives up to the share cap and the rest is minted to the emissions reserve
///         in the same claim.
///
///         Timing: credits for epoch `e` arrive only while `e` is the gate's current epoch. `e` closes
///         the second `e + 1` starts and turns claimable `claimDelayEpochs` (0 to 8) whole epochs
///         after that (`e + 1 + claimDelayEpochs <= currentEpoch()`). With the default delay of 0, `e`
///         is claimable at `e + 1`; a longer delay gives the owner time to forfeit misconduct first.
///         Raising the delay never locks an epoch that was claimable.
///
///         Nothing before `firstEpoch` (the epoch after the one it was deployed in) is ever credited
///         or settled here, so a gate minter id that paid another controller before never lets anyone
///         sweep that controller's unpaid epochs. Nor is the budget of an epoch before the rewards
///         start: a minter share that arrives before rewards do is kept, not burned.
///
/// @dev The gate identifies the controller by `msg.sender` (`claim`, `claimRemainder` and
///      `controllerEpochBudget(address(this), epoch)`); `minterId` records the gate minter this
///      contract was deployed for, for indexers and deployment checks.
contract AntseedVerificationRewards is IAntseedVerificationRewards, Ownable2Step, Pausable, ReentrancyGuard {
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint8 public constant MIN_CLAIM_DELAY_EPOCHS = 0;
    uint8 public constant MAX_CLAIM_DELAY_EPOCHS = 8;
    uint16 public constant DEFAULT_MAX_AUDITOR_SHARE_BPS = 2_000;
    uint32 public constant DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH = 100;
    uint64 public constant REWARDS_OFF = type(uint64).max;

    IAntseedEmissionsGate public immutable emissionsGate;
    bytes32 public immutable minterId;
    /// @notice The first epoch this contract credits or settles: the one after its deployment.
    uint256 public immutable firstEpoch;

    uint8 public override claimDelayEpochs = 0;
    uint32 public override maxCreditsPerAuditorPerEpoch = DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH;
    /// @notice Credits for audited epochs before this one are not granted; `REWARDS_OFF` grants none.
    uint64 public override rewardsStartEpoch = REWARDS_OFF;
    /// @notice Every epoch below this stays claimable, whatever `claimDelayEpochs` becomes.
    uint256 public highestClaimableEpochPlusOne;

    Checkpoints.Trace208 private _maxAuditorShareBps;
    /// @dev Per epoch a `setRewardsStartEpoch` took place: `rewardsStartEpoch + 1`, or `0` for `REWARDS_OFF` / unset.
    Checkpoints.Trace208 private _rewardsStartHistory;

    mapping(address audit => bool allowed) public override isAudit;
    mapping(uint256 epoch => mapping(address recipient => uint256 credits)) public override recipientCredits;
    mapping(uint256 epoch => uint256 credits) public override epochTotalCredits;
    mapping(uint256 epoch => mapping(address recipient => bool done)) public override claimed;
    mapping(uint256 epoch => bool settled) public epochRemainderSettled;

    error InvalidAddress();
    error InvalidValue();
    error NotAudit();
    error EpochClosed();
    error EpochNotClaimable();
    error ForfeitWindowClosed();
    error AlreadyClaimed();
    error NothingToClaim();

    constructor(address emissionsGate_, bytes32 minterId_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        if (minterId_ == bytes32(0)) revert InvalidValue();
        emissionsGate = IAntseedEmissionsGate(emissionsGate_);
        minterId = minterId_;
        firstEpoch = IAntseedEmissionsGate(emissionsGate_).currentEpoch() + 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Allows or stops an audit. A stopped audit grants no new credits; what it granted stays
    ///         in the pool and claimable.
    function setAudit(address audit, bool allowed) external onlyOwner {
        if (audit.code.length == 0) revert InvalidAddress();
        isAudit[audit] = allowed;
        emit AuditSet(audit, allowed);
    }

    /// @notice Credits for audited epochs before this one are not granted; `REWARDS_OFF` stops new
    ///         ones. Never an epoch before `firstEpoch` or the current one, so the kept budget of an
    ///         epoch before the start cannot be released later. Completed epochs that were active keep
    ///         their remainder eligibility even if rewards are later turned off or moved forward.
    function setRewardsStartEpoch(uint64 epoch) external onlyOwner {
        uint256 nowEpoch = emissionsGate.currentEpoch();
        if (epoch != REWARDS_OFF) {
            uint256 minStart = nowEpoch < firstEpoch ? firstEpoch : nowEpoch;
            if (epoch < minStart) revert InvalidValue();
        }
        if (nowEpoch > type(uint48).max) revert InvalidValue();
        rewardsStartEpoch = epoch;
        _rewardsStartHistory.push(uint48(nowEpoch), epoch == REWARDS_OFF ? 0 : uint208(epoch) + 1);
        emit RewardsStartEpochSet(epoch);
    }

    /// @notice Most of an epoch's budget one recipient receives, from the next epoch on.
    function setMaxAuditorShareBps(uint16 shareBps) external onlyOwner {
        if (shareBps == 0 || shareBps > BPS) revert InvalidValue();
        uint256 fromEpoch = _nextEpochKey();
        _maxAuditorShareBps.push(uint48(fromEpoch), shareBps);
        emit MaxAuditorShareBpsSet(shareBps, fromEpoch);
    }

    /// @notice Most credits one recipient collects in one epoch, across all audits.
    function setMaxCreditsPerAuditorPerEpoch(uint32 maxCredits) external onlyOwner {
        if (maxCredits == 0) revert InvalidValue();
        maxCreditsPerAuditorPerEpoch = maxCredits;
        emit MaxCreditsPerAuditorPerEpochSet(maxCredits);
    }

    /// @notice Whole epochs of holdback after an epoch ends, 0 to 8. Raising it never locks an epoch that
    ///         is already claimable.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs > MAX_CLAIM_DELAY_EPOCHS) revert InvalidValue();
        _raiseClaimableFloor();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice Misconduct brake: drops `recipient`'s credits for `epoch` while the epoch is not yet
    ///         claimable. Claims need a claimable epoch and an epoch never stops being claimable, so
    ///         nobody has claimed it yet and no claim is ever over-paid.
    function forfeitAuditorEpochCredits(uint256 epoch, address recipient) external onlyOwner {
        if (isClaimable(epoch)) revert ForfeitWindowClosed();
        uint256 credits = recipientCredits[epoch][recipient];
        if (credits == 0) revert NothingToClaim();
        recipientCredits[epoch][recipient] = 0;
        epochTotalCredits[epoch] -= credits;
        emit CreditsForfeited(epoch, recipient, credits);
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
        if (!isAudit[msg.sender]) revert NotAudit();
        if (recipient == address(0)) revert InvalidAddress();
        if (credits == 0) revert InvalidValue();
        if (auditedEpoch != emissionsGate.currentEpoch() || auditedEpoch < firstEpoch || isClaimable(auditedEpoch)) {
            revert EpochClosed();
        }
        if (auditedEpoch < rewardsStartEpoch || epochBudget(auditedEpoch) == 0) return 0;

        uint256 have = recipientCredits[auditedEpoch][recipient];
        uint256 cap = maxCreditsPerAuditorPerEpoch;
        if (have < cap) {
            uint256 room = cap - have;
            credited = credits > room ? room : credits;
            recipientCredits[auditedEpoch][recipient] = have + credited;
            epochTotalCredits[auditedEpoch] += credited;
        }
        emit CreditsRecorded(msg.sender, auditedEpoch, recipient, credits, credited);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIMS
    // ═══════════════════════════════════════════════════════════════════

    function claimAuditorReward(uint256 epoch)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 claimedAmount)
    {
        return _claim(epoch, msg.sender);
    }

    function claimAuditorRewardFor(uint256 epoch, address recipient)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 claimedAmount)
    {
        return _claim(epoch, recipient);
    }

    /// @notice Settles `epoch`'s budget through the emissions gate, once, when nobody earned credits in
    ///         it; nothing before `firstEpoch` or the rewards start.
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

    function epochBudget(uint256 epoch) public view override returns (uint256) {
        return emissionsGate.controllerEpochBudget(address(this), epoch);
    }

    function maxAuditorShareBpsAt(uint256 epoch) public view override returns (uint16) {
        uint256 cap = _maxAuditorShareBps.upperLookupRecent(_key(epoch));
        return cap == 0 ? DEFAULT_MAX_AUDITOR_SHARE_BPS : uint16(cap);
    }

    function isClaimable(uint256 epoch) public view override returns (bool) {
        return epoch < _claimableBound();
    }

    function pendingAuditorReward(address recipient, uint256 epoch)
        external
        view
        override
        returns (uint256 reward, uint256 overflowToReserve)
    {
        if (!isClaimable(epoch) || claimed[epoch][recipient]) return (0, 0);
        (, reward, overflowToReserve) = _amounts(epoch, recipient);
    }

    /// @notice `epoch`'s budget when nobody earned credits in it; 0 once settled, before `firstEpoch`
    ///         and for epochs where rewards were not enabled.
    function pendingEpochRemainder(uint256 epoch) public view returns (uint256) {
        if (
            epochRemainderSettled[epoch] || epoch < firstEpoch || !_rewardsEnabledAt(epoch)
                || epochTotalCredits[epoch] != 0
        ) return 0;
        return epochBudget(epoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The first epoch that is not claimable: `claimDelayEpochs` behind the current epoch, the first
    ///      that has not ended; never below the recorded floor.
    function _claimableBound() private view returns (uint256) {
        uint256 finalized = emissionsGate.currentEpoch();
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

    /// @dev Marks the claim, then mints the recipient's part and the part above the cap to the reserve.
    function _claim(uint256 epoch, address recipient) private returns (uint256) {
        if (recipient == address(0)) revert InvalidAddress();
        if (!isClaimable(epoch)) revert EpochNotClaimable();
        if (claimed[epoch][recipient]) revert AlreadyClaimed();
        (uint256 gross, uint256 claimable, uint256 reserve) = _amounts(epoch, recipient);
        if (gross == 0) revert NothingToClaim();
        claimed[epoch][recipient] = true;
        if (claimable != 0) emissionsGate.claim(epoch, recipient, claimable);
        if (reserve != 0) {
            address reserveRecipient = emissionsGate.emissionsReserve();
            if (reserveRecipient == address(0)) revert InvalidAddress();
            emissionsGate.claim(epoch, reserveRecipient, reserve);
        }
        emit AuditorRewardClaimed(
            epoch, recipient, recipientCredits[epoch][recipient], epochTotalCredits[epoch], gross, claimable, reserve
        );
        return claimable;
    }

    function _amounts(uint256 epoch, address recipient)
        private
        view
        returns (uint256 gross, uint256 reward, uint256 reserve)
    {
        uint256 credits = recipientCredits[epoch][recipient];
        uint256 totalCredits = epochTotalCredits[epoch];
        if (credits == 0 || totalCredits == 0) return (0, 0, 0);
        uint256 budget = epochBudget(epoch);
        gross = (budget * credits) / totalCredits;
        uint256 cap = (budget * maxAuditorShareBpsAt(epoch)) / BPS;
        reward = gross < cap ? gross : cap;
        reserve = gross - reward;
    }

    function _nextEpochKey() private view returns (uint256 fromEpoch) {
        fromEpoch = emissionsGate.currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
    }

    function _rewardsEnabledAt(uint256 epoch) private view returns (bool) {
        uint256 startPlusOne = _rewardsStartHistory.upperLookupRecent(_key(epoch));
        return startPlusOne != 0 && epoch >= startPlusOne - 1;
    }

    function _key(uint256 epoch) private pure returns (uint48) {
        return epoch > type(uint48).max ? type(uint48).max : uint48(epoch);
    }
}
