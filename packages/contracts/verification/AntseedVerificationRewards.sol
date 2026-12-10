// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEmissionsGate } from "../interfaces/IAntseedEmissionsGate.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";

/// @notice The verification emission controller: credits per audit, epoch and payout recipient, and
///         the claims that pay them. See `IAntseedVerificationRewards`.
///
///         Per audit (at most `MAX_AUDITS` ever listed): a share of the controller's epoch budget,
///         checkpointed from the next epoch so a running or finished epoch's split never changes
///         (shares sum to at most 100%); a rewards start epoch (default off); a per-recipient credit
///         cap per epoch (default 100); and a per-recipient share cap (default 20%) applied at claim.
///
///         Claims follow `AntseedVerificationResults`: `gross = auditBudget * credits / totalCredits`,
///         the recipient receives up to the share cap and the rest is minted to the emissions reserve
///         in the same claim. Credits for epoch `e` may arrive until the end of `e + 1` (a grace epoch
///         for late reports), so `e` becomes claimable at `currentEpoch >= e + 1 + claimDelayEpochs`
///         and `claimDelayEpochs` is at least 1: every grace credit lands before anyone can claim.
///
/// @dev The gate identifies the controller by `msg.sender` (`claim(epoch, recipient, amount)` and
///      `controllerEpochBudget(address(this), epoch)`); `minterId` records the gate minter this
///      contract was deployed for, for indexers and deployment checks.
contract AntseedVerificationRewards is IAntseedVerificationRewards, Ownable2Step, Pausable, ReentrancyGuard {
    using Checkpoints for Checkpoints.Trace256;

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
        uint16 maxAuditorShareBps;
        uint32 maxCreditsPerAuditorPerEpoch;
        uint64 rewardsStartEpoch;
    }

    IAntseedEmissionsGate public immutable emissionsGate;
    bytes32 public immutable minterId;
    IAntseedAuditorRegistry public immutable auditorRegistry;

    uint8 public override claimDelayEpochs = 1;
    /// @notice Sum of every audit's latest share (what applies from the next epoch); never above BPS.
    uint256 public totalShareBps;
    /// @notice Every audit ever listed, in order.
    address[] public auditList;

    mapping(address audit => AuditConfig config) private _audits;
    mapping(address audit => Checkpoints.Trace256 shares) private _shares;
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => uint256 credits))) public
        override recipientCredits;
    mapping(address audit => mapping(uint256 epoch => uint256 credits)) public override epochTotalCredits;
    mapping(address audit => mapping(uint256 epoch => mapping(address recipient => bool done))) public override
        claimed;
    /// @notice Whether anyone has claimed `audit`'s rewards for `epoch`: its credits are final from then on.
    mapping(address audit => mapping(uint256 epoch => bool any)) public claimStarted;

    error InvalidAddress();
    error InvalidValue();
    error NotAudit();
    error UnknownAudit();
    error TooManyAudits();
    error SharesExceedBps();
    error EpochClosed();
    error EpochNotClaimable();
    error ForfeitWindowClosed();
    error AlreadyClaimed();
    error NothingToClaim();
    error GateMismatch();

    constructor(address emissionsGate_, bytes32 minterId_, address auditorRegistry_, address initialOwner)
        Ownable(initialOwner)
    {
        if (emissionsGate_.code.length == 0 || auditorRegistry_.code.length == 0) revert InvalidAddress();
        if (minterId_ == bytes32(0)) revert InvalidValue();
        // Credits are keyed by the registry's epochs and paid by this gate's: they must be one schedule.
        if (IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate() != emissionsGate_) revert GateMismatch();
        emissionsGate = IAntseedEmissionsGate(emissionsGate_);
        minterId = minterId_;
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Allows or stops an audit's credits. The first approval lists it with the default caps
    ///         and its rewards off. A stopped audit keeps its settings, so credits it granted stay claimable.
    function setAudit(address audit, bool allowed) external onlyOwner {
        if (audit.code.length == 0) revert InvalidAddress();
        AuditConfig storage config = _audits[audit];
        if (allowed && !config.listed) {
            if (auditList.length >= MAX_AUDITS) revert TooManyAudits();
            auditList.push(audit);
            config.listed = true;
            config.maxAuditorShareBps = DEFAULT_MAX_AUDITOR_SHARE_BPS;
            config.maxCreditsPerAuditorPerEpoch = DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH;
            config.rewardsStartEpoch = REWARDS_OFF;
        }
        config.allowed = allowed;
        emit AuditSet(audit, allowed);
    }

    /// @notice Sets a listed audit's share of the budget from the next epoch on.
    function setAuditShareBps(address audit, uint16 shareBps) external onlyOwner {
        _listed(audit);
        Checkpoints.Trace256 storage shares = _shares[audit];
        uint256 total = totalShareBps - shares.latest() + shareBps;
        if (total > BPS) revert SharesExceedBps();
        totalShareBps = total;
        uint256 fromEpoch = emissionsGate.currentEpoch() + 1;
        shares.push(fromEpoch, shareBps);
        emit AuditShareBpsSet(audit, shareBps, fromEpoch);
    }

    /// @notice Credits for audited epochs before this one are not granted; `REWARDS_OFF` stops new credits.
    function setRewardsStartEpoch(address audit, uint64 epoch) external onlyOwner {
        _listed(audit).rewardsStartEpoch = epoch;
        emit RewardsStartEpochSet(audit, epoch);
    }

    /// @notice Most of an audit's epoch budget one recipient receives; applies to every later claim.
    function setMaxAuditorShareBps(address audit, uint16 shareBps) external onlyOwner {
        if (shareBps == 0 || shareBps > BPS) revert InvalidValue();
        _listed(audit).maxAuditorShareBps = shareBps;
        emit MaxAuditorShareBpsSet(audit, shareBps);
    }

    function setMaxCreditsPerAuditorPerEpoch(address audit, uint32 maxCredits) external onlyOwner {
        if (maxCredits == 0) revert InvalidValue();
        _listed(audit).maxCreditsPerAuditorPerEpoch = maxCredits;
        emit MaxCreditsPerAuditorPerEpochSet(audit, maxCredits);
    }

    /// @notice Epochs of holdback after the grace epoch, 1 to 8.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs < MIN_CLAIM_DELAY_EPOCHS || epochs > MAX_CLAIM_DELAY_EPOCHS) revert InvalidValue();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice Misconduct brake: drops `recipient`'s credits of `audit` for `epoch` while the epoch is
    ///         still held back, so they never pay out. The other recipients' shares grow accordingly.
    function forfeitAuditorEpochCredits(address audit, uint256 epoch, address recipient) external onlyOwner {
        // Once anyone claimed, the epoch's total is spent against: a forfeit would over-pay the rest.
        if (isClaimable(epoch) || claimStarted[audit][epoch]) revert ForfeitWindowClosed();
        uint256 forfeited = recipientCredits[audit][epoch][recipient];
        if (forfeited == 0) revert NothingToClaim();
        recipientCredits[audit][epoch][recipient] = 0;
        epochTotalCredits[audit][epoch] -= forfeited;
        emit CreditsForfeited(audit, epoch, recipient, forfeited);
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

    function credit(uint256 auditedEpoch, address auditor, uint256 credits)
        external
        override
        whenNotPaused
        returns (uint256 credited)
    {
        AuditConfig storage config = _audits[msg.sender];
        if (!config.allowed) revert NotAudit();
        if (auditor == address(0)) revert InvalidAddress();
        if (credits == 0) revert InvalidValue();
        uint256 nowEpoch = emissionsGate.currentEpoch();
        if (auditedEpoch != nowEpoch && auditedEpoch + 1 != nowEpoch) revert EpochClosed();
        // No share of the epoch's budget means nothing could ever pay these credits: grant none.
        if (auditedEpoch < config.rewardsStartEpoch || auditShareBpsAt(msg.sender, auditedEpoch) == 0) return 0;

        // The audited epoch's recipient: one key maps to one recipient, and one cap, per epoch.
        address recipient = auditorRegistry.payoutOfAt(auditor, auditedEpoch);
        uint256 have = recipientCredits[msg.sender][auditedEpoch][recipient];
        uint256 cap = config.maxCreditsPerAuditorPerEpoch;
        if (have < cap) {
            credited = have + credits > cap ? cap - have : credits;
            recipientCredits[msg.sender][auditedEpoch][recipient] = have + credited;
            epochTotalCredits[msg.sender][auditedEpoch] += credited;
        }
        emit CreditsRecorded(msg.sender, auditedEpoch, auditor, recipient, credits, credited);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIMS
    // ═══════════════════════════════════════════════════════════════════

    function claimAuditorReward(address audit, uint256 epoch)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 claimedAmount)
    {
        if (!isClaimable(epoch)) revert EpochNotClaimable();
        // Credits sit with the recipient of the audited epoch, so resolve it at that epoch.
        address recipient = auditorRegistry.payoutOfAt(msg.sender, epoch);
        if (claimed[audit][epoch][recipient]) revert AlreadyClaimed();
        claimedAmount = _claim(audit, epoch, recipient);
    }

    function claimAuditorRewardsBatch(address[] calldata audits, uint256[] calldata epochs)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 totalClaimed)
    {
        uint256 count = audits.length;
        if (count == 0 || count > MAX_BATCH_CLAIMS || count != epochs.length) revert InvalidValue();
        bool any;
        for (uint256 i; i < count; ++i) {
            address audit = audits[i];
            uint256 epoch = epochs[i];
            address recipient = auditorRegistry.payoutOfAt(msg.sender, epoch);
            if (!isClaimable(epoch) || claimed[audit][epoch][recipient]) continue;
            (uint256 gross,,) = _amounts(audit, epoch, recipient);
            if (gross == 0) continue;
            totalClaimed += _claim(audit, epoch, recipient);
            any = true;
        }
        if (!any) revert NothingToClaim();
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
        return uint16(_shares[audit].upperLookupRecent(epoch));
    }

    function auditBudget(address audit, uint256 epoch) public view override returns (uint256) {
        return (emissionsGate.controllerEpochBudget(address(this), epoch) * auditShareBpsAt(audit, epoch)) / BPS;
    }

    function isClaimable(uint256 epoch) public view override returns (bool) {
        uint256 nowEpoch = emissionsGate.currentEpoch();
        uint256 lag = 1 + uint256(claimDelayEpochs);
        return nowEpoch >= lag && epoch <= nowEpoch - lag;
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

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Marks the claim, then mints the recipient's part and the part above the cap to the reserve.
    function _claim(address audit, uint256 epoch, address recipient) private returns (uint256 claimable) {
        (uint256 gross, uint256 reward, uint256 reserve) = _amounts(audit, epoch, recipient);
        if (gross == 0) revert NothingToClaim();
        claimed[audit][epoch][recipient] = true;
        claimStarted[audit][epoch] = true;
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
        return reward;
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
        uint256 cap = (budget * _audits[audit].maxAuditorShareBps) / BPS;
        reward = gross < cap ? gross : cap;
        reserve = gross - reward;
    }

    function _listed(address audit) private view returns (AuditConfig storage config) {
        config = _audits[audit];
        if (!config.listed) revert UnknownAudit();
    }
}
