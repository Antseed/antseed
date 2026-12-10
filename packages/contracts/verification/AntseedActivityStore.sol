// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";

import { IAntseedActivityStore } from "../interfaces/IAntseedActivityStore.sol";
import { IAntseedEpochClaimGate } from "../interfaces/IAntseedEpochClaimGate.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { EpochBoundaryLib } from "./EpochBoundaryLib.sol";

/// @notice Seller activity verdicts and the settlement multiplier they imply. See `IAntseedActivityStore`.
///
///         Model verification stays in `AntseedVerificationResults`; nothing here reads or writes it.
///         Audit contracts write verdicts through owner-configured module slots, and
///         `AntseedActivityPointsPolicy` reads `activityMultiplierBps` on every settlement.
///
///         Hot path: an agent without any GOOD or BAD verdict costs one storage read
///         (`_agentModuleMask`). Each set bit adds the module's packed config and the agent's
///         latest verdict for that module.
///
///         Multiplier rules, over the agent's live verdicts (enabled module, same config version,
///         `currentEpoch < validUntilEpoch`):
///         - a severe BAD (`zeroesSellerOnBad`, or tier at or above `escalateTier`) zeroes seller
///           points, and buyer points of buyers without spend at other sellers when the module
///           zeroes captive buyers or the tier escalated;
///         - a moderate BAD subtracts `badPenaltyBps` from the seller and from captive buyers;
///         - buyers with spend at other sellers are never cut;
///         - with no live BAD, GOOD tiers add `tier * goodBpsPerTier` (capped at `maxGoodBonusBps`)
///           to both sides, but only when the buyer also spends at other sellers.
contract AntseedActivityStore is IAntseedActivityStore, Ownable2Step, Pausable {
    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_TIER = 7;
    uint8 public constant MAX_LOOKBACK_EPOCHS = 16;
    uint16 public constant MAX_GOOD_BONUS_BPS = 5_000;
    uint256 public constant MAX_PENALIZED_PER_EPOCH = 32;

    IAntseedEpochSchedule public immutable emissionsGate;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedSellerPools public immutable sellerPools;
    /// @notice Tier-3 block hash source for epoch boundaries; zero when there is none.
    address public immutable blockhashStore;
    uint256 public immutable override genesis;
    uint256 public immutable override epochDuration;

    // ── standing and penalty parameters ──
    uint256 public minStandingStake = 25_000e18;
    uint8 public standingLookbackEpochs = 4;
    uint8 public standingMinActiveEpochs = 3;
    uint256 public standingMinEpochPoints = 100e6;
    /// @notice Epochs after a severe BAD stops counting during which the agent stays on probation.
    uint8 public probationEpochs = 4;
    uint16 public maxGoodBonusBps = 2_000;
    /// @notice Epochs after an epoch ends before its claim shares are final.
    uint8 public claimDelayEpochs = 1;

    struct Probation {
        uint64 fromEpoch;
        uint64 untilEpoch;
    }

    ModuleConfig[16] private _modules;
    /// @dev Hot path only: modules with the agent's latest GOOD or BAD. History reads use `_configuredModules`.
    mapping(uint256 agentId => uint16 mask) private _agentModuleMask;
    /// @dev Every module slot ever configured; history reads iterate it so clearing one verdict never
    ///      hides an agent's other verdicts.
    uint16 private _configuredModules;
    mapping(uint256 agentId => mapping(uint8 moduleIdx => StoredVerdict verdict)) private _latest;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(uint8 moduleIdx => StoredVerdict verdict))) private
        _verdicts;
    mapping(uint256 epoch => mapping(uint256 agentId => mapping(uint8 moduleIdx => bytes32 evidenceHash))) private
        _evidence;
    mapping(uint256 agentId => Probation probation) private _probation;
    mapping(uint256 epoch => EpochBoundaryLib.EpochBoundary boundary) private _boundaries;
    mapping(uint256 epoch => uint256[] agentIds) private _penalized;
    mapping(uint256 epoch => mapping(uint256 agentId => bool listed)) private _isPenalized;

    event StandingParamsSet(
        uint256 minStandingStake, uint8 lookbackEpochs, uint8 minActiveEpochs, uint256 minEpochPoints
    );
    event ProbationEpochsSet(uint8 probationEpochs);
    event MaxGoodBonusBpsSet(uint16 maxGoodBonusBps);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);

    error InvalidAddress();
    error InvalidValue();
    error InvalidModule();
    error InvalidTier();
    error NotSubmitter();
    error ModuleDisabled();
    error FutureEpoch();
    error EpochStartBlockConflict(uint256 epoch, uint64 recorded);

    constructor(
        address emissionsGate_,
        address usageAccounting_,
        address sellerPools_,
        address blockhashStore_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0 || usageAccounting_.code.length == 0 || sellerPools_.code.length == 0) {
            revert InvalidAddress();
        }
        if (blockhashStore_ != address(0) && blockhashStore_.code.length == 0) revert InvalidAddress();
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        emissionsGate = IAntseedEpochSchedule(emissionsGate_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        blockhashStore = blockhashStore_;
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Configures module `moduleIdx`. Its `configVersion` is bumped (the passed value is
    ///         ignored), so every verdict recorded under the old config stops counting at once.
    function setModule(uint8 moduleIdx, ModuleConfig calldata config) external onlyOwner {
        if (moduleIdx >= MAX_MODULES) revert InvalidModule();
        if (config.submitter == address(0)) revert InvalidAddress();
        if (config.validityEpochs == 0 || config.validityEpochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        // A state audit judges a finished epoch, so a 1-epoch verdict would expire as it is recorded.
        if (config.kind == AuditKind.STATE && config.validityEpochs < 2) revert InvalidValue();
        if (config.maxTier == 0 || config.maxTier > MAX_TIER) revert InvalidValue();
        if (config.escalateTier > config.maxTier) revert InvalidValue();
        if (config.badPenaltyBps > BPS) revert InvalidValue();
        if (uint256(config.goodBpsPerTier) * config.maxTier > MAX_GOOD_BONUS_BPS) revert InvalidValue();
        ModuleConfig storage stored = _modules[moduleIdx];
        uint32 version = stored.configVersion + 1;
        _modules[moduleIdx] = config;
        stored.configVersion = version;
        _configuredModules |= (uint16(1) << moduleIdx);
        emit ModuleConfigured(moduleIdx, version, stored);
    }

    /// @notice Turns a configured module on or off; bumps its config version either way.
    function setModuleEnabled(uint8 moduleIdx, bool enabled) external onlyOwner {
        if (moduleIdx >= MAX_MODULES) revert InvalidModule();
        ModuleConfig storage stored = _modules[moduleIdx];
        if (stored.submitter == address(0)) revert InvalidModule();
        stored.enabled = enabled;
        stored.configVersion += 1;
        emit ModuleConfigured(moduleIdx, stored.configVersion, stored);
    }

    function setStandingParams(
        uint256 minStandingStake_,
        uint8 lookbackEpochs,
        uint8 minActiveEpochs,
        uint256 minEpochPoints
    ) external onlyOwner {
        if (lookbackEpochs == 0 || lookbackEpochs > MAX_LOOKBACK_EPOCHS || minActiveEpochs > lookbackEpochs) {
            revert InvalidValue();
        }
        minStandingStake = minStandingStake_;
        standingLookbackEpochs = lookbackEpochs;
        standingMinActiveEpochs = minActiveEpochs;
        standingMinEpochPoints = minEpochPoints;
        emit StandingParamsSet(minStandingStake_, lookbackEpochs, minActiveEpochs, minEpochPoints);
    }

    function setProbationEpochs(uint8 epochs) external onlyOwner {
        if (epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        probationEpochs = epochs;
        emit ProbationEpochsSet(epochs);
    }

    function setMaxGoodBonusBps(uint16 bonusBps) external onlyOwner {
        if (bonusBps > MAX_GOOD_BONUS_BPS) revert InvalidValue();
        maxGoodBonusBps = bonusBps;
        emit MaxGoodBonusBpsSet(bonusBps);
    }

    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice Emergency removal of a wrong verdict. Also drops it as the agent's latest verdict
    ///         for the module when it is that one. Probation it caused stays until `clearProbation`.
    function clearVerdict(uint256 epoch, uint256 agentId, uint8 moduleIdx) external onlyOwner {
        if (moduleIdx >= MAX_MODULES) revert InvalidModule();
        delete _verdicts[epoch][agentId][moduleIdx];
        delete _evidence[epoch][agentId][moduleIdx];
        StoredVerdict storage latest = _latest[agentId][moduleIdx];
        if (latest.verdict != VerdictKind.NONE && latest.auditedEpoch == epoch) {
            delete _latest[agentId][moduleIdx];
            _agentModuleMask[agentId] &= ~(uint16(1) << moduleIdx);
        }
        emit VerdictCleared(epoch, agentId, moduleIdx);
    }

    function clearProbation(uint256 agentId) external onlyOwner {
        delete _probation[agentId];
        emit ProbationSet(agentId, 0, 0);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        EPOCH BOUNDARIES
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() public view override returns (uint256) {
        return emissionsGate.currentEpoch();
    }

    function epochStartTime(uint256 epoch) public view override returns (uint256) {
        return genesis + epoch * epochDuration;
    }

    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader)
        external
        override
    {
        EpochBoundaryLib.EpochBoundary memory boundary =
            EpochBoundaryLib.verify(firstHeader, previousHeader, epochStartTime(epoch), blockhashStore);
        EpochBoundaryLib.EpochBoundary storage recorded = _boundaries[epoch];
        if (recorded.blockNumber != 0) {
            if (recorded.blockNumber != boundary.blockNumber || recorded.blockHash != boundary.blockHash) {
                revert EpochStartBlockConflict(epoch, recorded.blockNumber);
            }
            return;
        }
        _boundaries[epoch] = boundary;
        emit EpochStartBlockRecorded(epoch, boundary.blockNumber, boundary.blockHash, msg.sender);
    }

    function epochStartBlock(uint256 epoch) external view override returns (uint64) {
        return _boundaries[epoch].blockNumber;
    }

    function epochStartBlockHash(uint256 epoch) external view override returns (bytes32) {
        return _boundaries[epoch].blockHash;
    }

    function epochPeriod(uint256 epoch) external view override returns (uint64 startBlock, uint64 endBlock) {
        startBlock = _boundaries[epoch].blockNumber;
        uint64 nextStart = _boundaries[epoch + 1].blockNumber;
        if (startBlock != 0 && nextStart > startBlock) endBlock = nextStart - 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VERDICTS
    // ═══════════════════════════════════════════════════════════════════

    function moduleConfig(uint8 moduleIdx) external view override returns (ModuleConfig memory) {
        if (moduleIdx >= MAX_MODULES) revert InvalidModule();
        return _modules[moduleIdx];
    }

    function recordVerdict(
        uint256 epoch,
        uint256 agentId,
        uint8 moduleIdx,
        VerdictKind verdict,
        uint8 tier,
        bytes32 evidenceHash
    ) external override whenNotPaused returns (bool written) {
        if (moduleIdx >= MAX_MODULES) revert InvalidModule();
        ModuleConfig storage config = _modules[moduleIdx];
        if (msg.sender != config.submitter) revert NotSubmitter();
        if (!config.enabled) revert ModuleDisabled();
        if (verdict == VerdictKind.NONE || agentId == 0) revert InvalidValue();
        if (verdict == VerdictKind.EVIDENCE ? tier > config.maxTier : (tier == 0 || tier > config.maxTier)) {
            revert InvalidTier();
        }
        if (epoch > currentEpoch()) revert FutureEpoch();

        uint32 version = config.configVersion;
        if (!_replaces(_verdicts[epoch][agentId][moduleIdx], verdict, tier, version)) return false;

        StoredVerdict memory stored = StoredVerdict({
            verdict: verdict,
            tier: tier,
            configVersion: version,
            auditedEpoch: uint64(epoch),
            validUntilEpoch: uint64(epoch + config.validityEpochs)
        });
        _verdicts[epoch][agentId][moduleIdx] = stored;
        _evidence[epoch][agentId][moduleIdx] = evidenceHash;

        if (verdict != VerdictKind.EVIDENCE) {
            StoredVerdict storage latest = _latest[agentId][moduleIdx];
            if (latest.verdict == VerdictKind.NONE || latest.configVersion != version || epoch >= latest.auditedEpoch) {
                _latest[agentId][moduleIdx] = stored;
                _agentModuleMask[agentId] |= (uint16(1) << moduleIdx);
            }
        }
        if (verdict == VerdictKind.BAD) {
            _markPenalized(epoch, agentId);
            if (config.zeroesSellerOnBad || _escalated(config, tier)) {
                _extendProbation(agentId, uint64(epoch + 1), stored.validUntilEpoch + probationEpochs);
            }
        }
        emit VerdictRecorded(epoch, agentId, moduleIdx, verdict, tier, version, stored.validUntilEpoch, evidenceHash);
        return true;
    }

    function verdictAt(uint256 epoch, uint256 agentId, uint8 moduleIdx)
        external
        view
        override
        returns (StoredVerdict memory)
    {
        return _verdicts[epoch][agentId][moduleIdx];
    }

    function evidenceHashAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) external view override returns (bytes32) {
        return _evidence[epoch][agentId][moduleIdx];
    }

    function latestVerdict(uint256 agentId, uint8 moduleIdx) external view override returns (StoredVerdict memory) {
        return _latest[agentId][moduleIdx];
    }

    function agentModuleMask(uint256 agentId) external view override returns (uint16) {
        return _agentModuleMask[agentId];
    }

    function activityMultiplierBps(uint256 agentId, bool buyerHasExternalSpend)
        external
        view
        override
        returns (uint16 sellerBps, uint16 buyerBps)
    {
        uint256 mask = _agentModuleMask[agentId];
        if (mask == 0) return (uint16(BPS), uint16(BPS));

        uint256 epoch = currentEpoch();
        uint256 seller = BPS;
        uint256 captiveBuyer = BPS;
        uint256 goodBonus;
        bool anyBad;
        for (uint8 moduleIdx; mask != 0; ++moduleIdx) {
            if (mask & 1 != 0) {
                ModuleConfig storage config = _modules[moduleIdx];
                StoredVerdict memory latest = _latest[agentId][moduleIdx];
                if (config.enabled && latest.configVersion == config.configVersion && epoch < latest.validUntilEpoch) {
                    if (latest.verdict == VerdictKind.BAD) {
                        anyBad = true;
                        uint256 penalty = config.badPenaltyBps;
                        bool escalated = _escalated(config, latest.tier);
                        if (config.zeroesSellerOnBad || escalated) {
                            seller = 0;
                            captiveBuyer =
                                (config.zeroesCaptiveBuyerOnBad || escalated) ? 0 : _sub(captiveBuyer, penalty);
                        } else {
                            seller = _sub(seller, penalty);
                            captiveBuyer = _sub(captiveBuyer, penalty);
                        }
                    } else if (latest.verdict == VerdictKind.GOOD) {
                        goodBonus += uint256(latest.tier) * config.goodBpsPerTier;
                    }
                }
            }
            mask >>= 1;
        }
        if (anyBad) return (uint16(seller), buyerHasExternalSpend ? uint16(BPS) : uint16(captiveBuyer));
        if (!buyerHasExternalSpend || goodBonus == 0) return (uint16(BPS), uint16(BPS));
        if (goodBonus > maxGoodBonusBps) goodBonus = maxGoodBonusBps;
        return (uint16(BPS + goodBonus), uint16(BPS + goodBonus));
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        STANDING AND WINDOWS
    // ═══════════════════════════════════════════════════════════════════

    function isInGoodStanding(uint256 epoch, uint256 agentId) external view override returns (bool) {
        if (agentId == 0) return false;
        try sellerPools.poolActiveStakeAtEpoch(agentId, epoch) returns (uint256 stake) {
            if (stake < minStandingStake) return false;
        } catch {
            return false;
        }

        uint256 lookback = standingLookbackEpochs;
        uint256 first = epoch + 1 >= lookback ? epoch + 1 - lookback : 0;
        uint256 needed = standingMinActiveEpochs;
        uint256 minPoints = standingMinEpochPoints;
        uint256 active;
        for (uint256 e = first; e <= epoch && active < needed; ++e) {
            if (usageAccounting.agentEpochUsage(e, agentId).points >= minPoints) ++active;
        }
        if (active < needed) return false;

        uint256 mask = _configuredModules;
        for (uint8 moduleIdx; mask != 0; ++moduleIdx) {
            if (mask & 1 != 0 && _disqualifies(epoch, agentId, moduleIdx)) return false;
            mask >>= 1;
        }
        return true;
    }

    function badEpochCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window)
        external
        view
        override
        returns (uint8)
    {
        return _countInWindow(endEpoch, agentId, moduleIdx, window, false);
    }

    function badOrEvidenceCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window)
        external
        view
        override
        returns (uint8)
    {
        return _countInWindow(endEpoch, agentId, moduleIdx, window, true);
    }

    function isOnProbation(uint256 epoch, uint256 agentId) external view override returns (bool) {
        Probation memory probation = _probation[agentId];
        return probation.fromEpoch <= epoch && epoch < probation.untilEpoch;
    }

    function probationOf(uint256 agentId) external view returns (uint64 fromEpoch, uint64 untilEpoch) {
        Probation memory probation = _probation[agentId];
        return (probation.fromEpoch, probation.untilEpoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIM GATE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedEpochClaimGate
    function claimableAt(uint256 epoch) external view override returns (bool) {
        uint256 nowEpoch = currentEpoch();
        uint256 delay = claimDelayEpochs;
        return nowEpoch > delay && epoch < nowEpoch - delay;
    }

    /// @inheritdoc IAntseedEpochClaimGate
    /// @dev Uses the verdicts about `epoch` itself, so later verdicts never change an earlier
    ///      epoch's share. Only BAD verdicts of enabled, current-config modules cut it.
    function agentClaimBps(uint256 agentId, uint256 epoch) external view override returns (uint16) {
        uint256 mask = _configuredModules;
        uint256 bps = BPS;
        for (uint8 moduleIdx; mask != 0 && bps != 0; ++moduleIdx) {
            if (mask & 1 != 0) {
                ModuleConfig storage config = _modules[moduleIdx];
                StoredVerdict memory stored = _verdicts[epoch][agentId][moduleIdx];
                if (config.enabled && stored.verdict == VerdictKind.BAD && stored.configVersion == config.configVersion)
                {
                    bps = (config.zeroesSellerOnBad || _escalated(config, stored.tier))
                        ? 0
                        : _sub(bps, config.badPenaltyBps);
                }
            }
            mask >>= 1;
        }
        return uint16(bps);
    }

    /// @inheritdoc IAntseedEpochClaimGate
    function penalizedAgents(uint256 epoch) external view override returns (uint256[] memory) {
        return _penalized[epoch];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Whether a new verdict replaces the stored one for the same epoch.
    function _replaces(StoredVerdict storage current, VerdictKind verdict, uint8 tier, uint32 version)
        private
        view
        returns (bool)
    {
        VerdictKind existing = current.verdict;
        if (existing == VerdictKind.NONE || current.configVersion != version) return true;
        if (existing == VerdictKind.EVIDENCE) return verdict != VerdictKind.EVIDENCE || tier > current.tier;
        if (existing == VerdictKind.GOOD) {
            return verdict == VerdictKind.BAD || (verdict == VerdictKind.GOOD && tier > current.tier);
        }
        return verdict == VerdictKind.BAD && tier > current.tier;
    }

    function _escalated(ModuleConfig storage config, uint8 tier) private view returns (bool) {
        uint8 escalateTier = config.escalateTier;
        return escalateTier != 0 && tier >= escalateTier;
    }

    /// @dev A current-config BAD of a standing-disqualifying module that audits `epoch - 1` or is
    ///      still live in `epoch` from an earlier epoch. Reads the per-epoch history only, so a later verdict
    ///      never changes an earlier epoch's standing.
    function _disqualifies(uint256 epoch, uint256 agentId, uint8 moduleIdx) private view returns (bool) {
        ModuleConfig storage config = _modules[moduleIdx];
        if (epoch == 0 || !config.disqualifiesStanding || !config.enabled) return false;
        uint32 version = config.configVersion;
        uint256 validity = config.validityEpochs;
        uint256 first = epoch > validity ? epoch - validity : 0;
        for (uint256 e = first; e < epoch; ++e) {
            StoredVerdict memory stored = _verdicts[e][agentId][moduleIdx];
            if (
                stored.verdict == VerdictKind.BAD && stored.configVersion == version
                    && (e + 1 == epoch || epoch < stored.validUntilEpoch)
            ) return true;
        }
        return false;
    }

    function _countInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window, bool withEvidence)
        private
        view
        returns (uint8 count)
    {
        if (moduleIdx >= MAX_MODULES || window == 0) return 0;
        uint32 version = _modules[moduleIdx].configVersion;
        uint256 first = endEpoch + 1 >= window ? endEpoch + 1 - window : 0;
        for (uint256 e = first; e <= endEpoch; ++e) {
            StoredVerdict memory stored = _verdicts[e][agentId][moduleIdx];
            if (stored.configVersion != version) continue;
            if (stored.verdict == VerdictKind.BAD || (withEvidence && stored.verdict == VerdictKind.EVIDENCE)) {
                ++count;
            }
        }
    }

    function _markPenalized(uint256 epoch, uint256 agentId) private {
        if (_isPenalized[epoch][agentId]) return;
        if (_penalized[epoch].length >= MAX_PENALIZED_PER_EPOCH) {
            emit PenalizedListFull(epoch, agentId);
            return;
        }
        _isPenalized[epoch][agentId] = true;
        _penalized[epoch].push(agentId);
    }

    function _extendProbation(uint256 agentId, uint64 fromEpoch, uint64 untilEpoch) private {
        Probation storage probation = _probation[agentId];
        uint64 currentFrom = probation.fromEpoch;
        uint64 currentUntil = probation.untilEpoch;
        if (currentUntil == 0 || fromEpoch > currentUntil) {
            // None yet, or the new probation starts after the current one ended.
            probation.fromEpoch = fromEpoch;
            probation.untilEpoch = untilEpoch;
        } else if (untilEpoch < currentFrom) {
            // A backfilled probation that ended before the current one began: never bridge the gap.
            return;
        } else {
            if (fromEpoch < currentFrom) probation.fromEpoch = fromEpoch;
            if (untilEpoch > currentUntil) probation.untilEpoch = untilEpoch;
        }
        emit ProbationSet(agentId, probation.fromEpoch, probation.untilEpoch);
    }

    function _sub(uint256 value, uint256 amount) private pure returns (uint256) {
        return value > amount ? value - amount : 0;
    }
}
