// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEpochClaimGate } from "../interfaces/IAntseedEpochClaimGate.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";
import { EpochBoundaryLib } from "../verification/EpochBoundaryLib.sol";

/// @notice The one points modifier of every verification method. It holds no verdicts: each
///         method is an `IVerificationModule` in one of 16 slots and owns its verdicts. This
///         contract combines their effects within per-slot guardrails, and holds good standing, the
///         epoch claim gate for reward controllers and the epoch boundaries.
///
///         Settlement: an agent no module ever marked costs one storage read of this contract and no
///         module call. Otherwise every enabled module that marked it is asked for its live effect
///         with a fixed gas stipend; a module that reverts, runs out of that stipend or returns too
///         little data is skipped (fail open), and every effect is clamped to its slot's guardrails.
///         Caps multiply, bonuses add up to `maxTotalBonusBps`, and an allowed fault turns every
///         bonus off.
///
///         A buyer is diversified when at least `minExternalSpendBps` of its earlier weighted points
///         are with other agents. A diversified buyer gets `buyerCap * (1 + bonus)` and its seller
///         `sellerCap * (1 + bonus)`; a captive buyer gets `captiveBuyerCap` and its seller
///         `sellerCap`, never a bonus.
///
///         A buyer whose history cannot be read counts as captive, so a read failure never drops a
///         penalty and never blocks settlement.
///
///         `policyActive` starts off (shadow mode): points pass unchanged while `agentMultipliers`
///         already shows what would apply. `pause` stops point adjustments only; modules keep
///         recording verdicts.
///
///         Claim gate: an epoch is final (claimable) once it is `claimDelayEpochs` behind, and stays
///         final when the delay is raised. Each slot's claim-cut configuration (module, enabled,
///         `minSellerCapBps`) is kept per epoch from the first epoch that is not final, so module
///         changes never move `agentClaimBps` of a final epoch.
contract AntseedVerificationPolicy is
    IAntseedPointsModifier,
    IAntseedVerificationPolicy,
    Ownable2Step,
    Pausable
{
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_LOOKBACK_EPOCHS = 16;
    uint16 public constant MAX_GOOD_BONUS_BPS = 5_000;
    uint256 public constant MAX_PENALIZED_PER_EPOCH = 32;
    uint32 public constant MIN_MODULE_CALL_GAS = 25_000;
    uint32 public constant MAX_MODULE_CALL_GAS = 1_000_000;
    /// @dev Bytes of an ABI-encoded `Effect`: five words.
    uint256 private constant EFFECT_BYTES = 160;
    uint256 private constant CLAIM_ENABLED_BIT = 1 << 160;

    /// @notice The guardrails a slot's effects are clamped to.
    /// @param minSellerCapBps Floor on the seller cap (10,000: the module can never cut the seller).
    /// @param maxBonusBps Ceiling on the bonus (0..5,000).
    /// @param canSetFault Whether the module's fault flag turns off bonuses.
    /// @param canDisqualifyStanding Whether `isInGoodStanding` asks the module.
    struct ModuleGuardrails {
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minCaptiveBuyerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxBonusBps;
        bool canSetFault;
        bool canDisqualifyStanding;
    }

    /// @dev Everything the settlement path reads sits in the first storage slot.
    struct ModuleSlot {
        address module;
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minCaptiveBuyerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxBonusBps;
        bool canSetFault;
        bool canDisqualifyStanding;
        uint32 configVersion;
    }

    /// @dev The combined live effect of an agent's modules, before the buyer split.
    struct Aggregate {
        uint256 sellerCap;
        uint256 captiveCap;
        uint256 buyerCap;
        uint256 bonus;
        bool fault;
    }

    IAntseedEpochSchedule private immutable _gate;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedSellerPools public immutable sellerPools;
    /// @notice Tier-3 block hash source for epoch boundaries; zero when there is none.
    address public immutable blockhashStore;
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;

    bool public policyActive;
    uint16 public maxTotalBonusBps = 5_000;
    uint16 public minExternalSpendBps = 1_000;
    uint32 public moduleCallGasLimit = 100_000;
    uint8 public claimDelayEpochs = 1;
    uint8 public standingLookbackEpochs = 4;
    uint8 public standingMinActiveEpochs = 3;
    /// @dev Every slot ever configured, so standing and the claim gate see all of them.
    uint16 private _configuredSlots;
    uint256 public minStandingStake = 25_000e18;
    uint256 public standingMinEpochPoints = 100e6;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;
    mapping(uint256 agentId => uint16 mask) private _agentActiveMask;
    mapping(uint256 epoch => EpochBoundaryLib.EpochBoundary boundary) private _boundaries;
    mapping(uint256 epoch => uint256[] agentIds) private _penalized;
    mapping(uint256 epoch => mapping(uint256 agentId => bool listed)) private _isPenalized;
    /// @notice Every epoch below this stays final, whatever `claimDelayEpochs` becomes.
    uint256 public highestFinalizedEpochPlusOne;
    /// @dev Slots with claim-cut history: (module, enabled, minSellerCapBps) packed per epoch.
    uint16 private _claimSlots;
    mapping(uint8 slotIdx => Checkpoints.Trace208 config) private _claimConfig;

    event PolicyActiveSet(bool active);
    event BonusParamsSet(uint16 maxTotalBonusBps, uint16 minExternalSpendBps);
    event ModuleCallGasLimitSet(uint32 gasLimit);
    event StandingParamsSet(
        uint256 minStandingStake, uint8 lookbackEpochs, uint8 minActiveEpochs, uint256 minEpochPoints
    );
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, uint32 configVersion, ModuleSlot slot);
    event AgentMarkedActive(uint256 indexed agentId, uint8 indexed slotIdx);
    event AgentPenalized(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed slotIdx);
    event PenalizedListFull(uint256 indexed epoch, uint256 indexed agentId);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module, uint32 configVersion);
    event FinalizedEpochFloorSet(uint256 highestFinalizedEpochPlusOne);
    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSlot();
    error ModuleInOtherSlot();
    error NotModule();
    error InsufficientGas();
    error EpochStartBlockConflict(uint256 epoch, uint64 recorded);
    error GateMismatch();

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
        if (IAntseedEmissionsGateSource(usageAccounting_).emissionsGate() != emissionsGate_) revert GateMismatch();
        _gate = IAntseedEpochSchedule(emissionsGate_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        blockhashStore = blockhashStore_;
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setPolicyActive(bool active) external onlyOwner {
        policyActive = active;
        emit PolicyActiveSet(active);
    }

    function setBonusParams(uint16 maxTotalBonusBps_, uint16 minExternalSpendBps_) external onlyOwner {
        if (maxTotalBonusBps_ > MAX_GOOD_BONUS_BPS || minExternalSpendBps_ > BPS) revert InvalidValue();
        maxTotalBonusBps = maxTotalBonusBps_;
        minExternalSpendBps = minExternalSpendBps_;
        emit BonusParamsSet(maxTotalBonusBps_, minExternalSpendBps_);
    }

    function setModuleCallGasLimit(uint32 gasLimit) external onlyOwner {
        if (gasLimit < MIN_MODULE_CALL_GAS || gasLimit > MAX_MODULE_CALL_GAS) revert InvalidValue();
        moduleCallGasLimit = gasLimit;
        emit ModuleCallGasLimitSet(gasLimit);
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

    /// @notice At least one epoch, so audits of a finished epoch land before it is claimable. Raising
    ///         it never reopens an epoch that is already final.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs == 0 || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        uint256 bound = _finalityBound();
        if (bound > highestFinalizedEpochPlusOne) {
            highestFinalizedEpochPlusOne = bound;
            emit FinalizedEpochFloorSet(bound);
        }
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice Puts `module` in slot `slotIdx` with `guardrails`. A module holds at most one slot.
    ///         Agents' active bits are kept per slot index, so a stateful module keeps its slot for
    ///         life: moving it means `removeModule`, `setModule` elsewhere and `syncActive` for every
    ///         agent it has a live effect on. A new module in a used slot may be asked about agents the
    ///         old one marked; it returns neutral for them.
    function setModule(uint8 slotIdx, address module, ModuleGuardrails calldata guardrails) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        if (module.code.length == 0) revert InvalidAddress();
        if (
            guardrails.minSellerCapBps > BPS || guardrails.minCaptiveBuyerCapBps > BPS
                || guardrails.minBuyerCapBps > BPS || guardrails.maxBonusBps > MAX_GOOD_BONUS_BPS
        ) revert InvalidValue();
        uint8 held = moduleSlotPlusOne[module];
        if (held != 0 && held != slotIdx + 1) revert ModuleInOtherSlot();
        ModuleSlot storage slot = _slots[slotIdx];
        address previous = slot.module;
        if (previous != address(0) && previous != module) delete moduleSlotPlusOne[previous];
        moduleSlotPlusOne[module] = slotIdx + 1;
        slot.module = module;
        slot.enabled = guardrails.enabled;
        slot.minSellerCapBps = guardrails.minSellerCapBps;
        slot.minCaptiveBuyerCapBps = guardrails.minCaptiveBuyerCapBps;
        slot.minBuyerCapBps = guardrails.minBuyerCapBps;
        slot.maxBonusBps = guardrails.maxBonusBps;
        slot.canSetFault = guardrails.canSetFault;
        slot.canDisqualifyStanding = guardrails.canDisqualifyStanding;
        slot.configVersion += 1;
        _configuredSlots |= uint16(1) << slotIdx;
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleConfigured(slotIdx, module, slot.configVersion, slot);
    }

    /// @notice Detaches the module in `slotIdx`. Final epochs keep the claim cut they had.
    function removeModule(uint8 slotIdx) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        ModuleSlot storage slot = _slots[slotIdx];
        address module = slot.module;
        if (module == address(0)) revert InvalidSlot();
        uint32 version = slot.configVersion + 1;
        delete moduleSlotPlusOne[module];
        delete _slots[slotIdx];
        slot.configVersion = version;
        _configuredSlots &= ~(uint16(1) << slotIdx);
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleRemoved(slotIdx, module, version);
    }

    function setModuleEnabled(uint8 slotIdx, bool enabled) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        ModuleSlot storage slot = _slots[slotIdx];
        if (slot.module == address(0)) revert InvalidSlot();
        slot.enabled = enabled;
        slot.configVersion += 1;
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleConfigured(slotIdx, slot.module, slot.configVersion, slot);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE CALLBACKS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedVerificationPolicy
    /// @dev Any registered module, enabled or not, so a module in shadow mode marks its agents
    ///      before it is switched on. Open while paused, so audits keep landing.
    function markActive(uint256 agentId) external override {
        uint8 slotIdx = _callerSlot();
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit != 0) return;
        _agentActiveMask[agentId] = mask | bit;
        emit AgentMarkedActive(agentId, slotIdx);
    }

    /// @inheritdoc IAntseedVerificationPolicy
    /// @dev Ignored from a slot that is disabled or cannot cut the seller, so a shadow or bonus-only
    ///      module never fills the list. Open while paused.
    function markPenalized(uint256 epoch, uint256 agentId) external override {
        uint8 slotIdx = _callerSlot();
        ModuleSlot storage slot = _slots[slotIdx];
        if (!slot.enabled || slot.minSellerCapBps >= BPS) return;
        if (claimableAt(epoch) || _isPenalized[epoch][agentId]) return;
        if (_penalized[epoch].length >= MAX_PENALIZED_PER_EPOCH) {
            emit PenalizedListFull(epoch, agentId);
            return;
        }
        _isPenalized[epoch][agentId] = true;
        _penalized[epoch].push(agentId);
        emit AgentPenalized(epoch, agentId, slotIdx);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POINTS
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Reads the agent's mask before any other state, so an agent no module marked costs one
    ///      storage read of this contract.
    function points(bytes32, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        override
        returns (uint256 adjustedSellerPoints, uint256 adjustedBuyerPoints)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (sellerPoints, buyerPoints);
        uint256 agentId = _agentId(seller);
        if (agentId == 0) return (sellerPoints, buyerPoints);
        uint16 mask = _agentActiveMask[agentId];
        if (mask == 0 || !policyActive || paused()) return (sellerPoints, buyerPoints);

        Aggregate memory a = _aggregateLive(agentId, mask, true);
        if (a.sellerCap == BPS && a.captiveCap == BPS && a.buyerCap == BPS && a.bonus == 0) {
            return (sellerPoints, buyerPoints);
        }
        bool diversified = _buyerIsDiversified(buyer, agentId);
        uint256 sellerBps;
        uint256 buyerBps;
        if (diversified) {
            sellerBps = (a.sellerCap * (BPS + a.bonus)) / BPS;
            buyerBps = (a.buyerCap * (BPS + a.bonus)) / BPS;
        } else {
            sellerBps = a.sellerCap;
            buyerBps = a.captiveCap;
        }
        return ((sellerPoints * sellerBps) / BPS, (buyerPoints * buyerBps) / BPS);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function emissionsGate() external view override returns (address) {
        return address(_gate);
    }

    function currentEpoch() public view override returns (uint256) {
        return _gate.currentEpoch();
    }

    function epochStartTime(uint256 epoch) public view override returns (uint256) {
        return genesis + epoch * epochDuration;
    }

    function moduleSlot(uint8 slotIdx) external view returns (ModuleSlot memory) {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        return _slots[slotIdx];
    }

    function configuredSlots() external view returns (uint16) {
        return _configuredSlots;
    }

    function agentActiveMask(uint256 agentId) external view returns (uint16) {
        return _agentActiveMask[agentId];
    }

    /// @notice The multipliers settlements of `agentId` would get now, in bps, whether or not the
    ///         policy is active: seller and buyer with a diversified buyer, then with a captive one.
    function agentMultipliers(uint256 agentId)
        external
        view
        returns (
            uint16 sellerDiversifiedBps,
            uint16 buyerDiversifiedBps,
            uint16 sellerCaptiveBps,
            uint16 buyerCaptiveBps,
            bool anyFault
        )
    {
        Aggregate memory a = _aggregateLive(agentId, _agentActiveMask[agentId], false);
        sellerDiversifiedBps = uint16((a.sellerCap * (BPS + a.bonus)) / BPS);
        buyerDiversifiedBps = uint16((a.buyerCap * (BPS + a.bonus)) / BPS);
        sellerCaptiveBps = uint16(a.sellerCap);
        buyerCaptiveBps = uint16(a.captiveCap);
        anyFault = a.fault;
    }

    /// @notice Whether `buyer` holds at least `minExternalSpendBps` of its earlier weighted points
    ///         with agents other than `agentId`.
    function buyerIsDiversified(address buyer, uint256 agentId) external view returns (bool) {
        return _buyerIsDiversified(buyer, agentId);
    }

    /// @notice Sets `agentId`'s active bit for `slotIdx` when the slot's module has a live effect on
    ///         it, for agents a module marked before it moved slots. Anyone may call it.
    function syncActive(uint8 slotIdx, uint256 agentId) external returns (bool marked) {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        address module = _slots[slotIdx].module;
        if (module == address(0)) revert InvalidSlot();
        (bool ok, uint256[5] memory e) = _liveEffect(module, agentId, moduleCallGasLimit, false);
        if (!ok || (e[0] >= BPS && e[1] >= BPS && e[2] >= BPS && e[3] == 0 && e[4] == 0)) return false;
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit == 0) {
            _agentActiveMask[agentId] = mask | bit;
            emit AgentMarkedActive(agentId, slotIdx);
        }
        return true;
    }

    /// @notice Good standing in `epoch`: enough stake, enough active epochs in the lookback, and no
    ///         standing-disqualifying module verdict about an earlier epoch.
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

        uint256 configured = _configuredSlots;
        for (uint8 i; configured != 0; ++i) {
            if (configured & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (
                    slot.enabled && slot.canDisqualifyStanding
                        && IVerificationModule(slot.module).disqualifiesStandingAt(agentId, epoch)
                ) return false;
            }
            configured >>= 1;
        }
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIM GATE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedEpochClaimGate
    function claimableAt(uint256 epoch) public view override returns (bool) {
        return epoch < _finalityBound();
    }

    /// @inheritdoc IAntseedEpochClaimGate
    /// @dev Multiplies the clamped seller caps of every slot that was enabled and could cut the
    ///      seller in `epoch`, as configured for that epoch. Module calls are not wrapped: a claim
    ///      must never pass because a module call was starved of gas.
    function agentClaimBps(uint256 agentId, uint256 epoch) external view override returns (uint16) {
        uint256 bps = BPS;
        uint256 slots = _claimSlots;
        uint48 key = epoch > type(uint48).max ? type(uint48).max : uint48(epoch);
        for (uint8 i; slots != 0 && bps != 0; ++i) {
            if (slots & 1 != 0) {
                uint256 config = _claimConfig[i].upperLookupRecent(key);
                uint256 minCap = config >> 161;
                if (config & CLAIM_ENABLED_BIT != 0 && minCap < BPS) {
                    IVerificationModule.Effect memory e =
                        IVerificationModule(address(uint160(config))).epochEffect(agentId, epoch);
                    bps = (bps * _clampCap(e.sellerCapBps, minCap)) / BPS;
                }
            }
            slots >>= 1;
        }
        return uint16(bps);
    }

    /// @notice A slot's claim-cut configuration in `epoch`.
    function claimConfigAt(uint8 slotIdx, uint256 epoch)
        external
        view
        returns (address module, bool enabled, uint16 minSellerCapBps)
    {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        uint256 config =
            _claimConfig[slotIdx].upperLookupRecent(epoch > type(uint48).max ? type(uint48).max : uint48(epoch));
        return (address(uint160(config)), config & CLAIM_ENABLED_BIT != 0, uint16(config >> 161));
    }

    /// @inheritdoc IAntseedEpochClaimGate
    function penalizedAgents(uint256 epoch) external view override returns (uint256[] memory) {
        return _penalized[epoch];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        EPOCH BOUNDARIES
    // ═══════════════════════════════════════════════════════════════════

    function recordEpochStartBlock(uint256 epoch, bytes calldata firstHeader, bytes calldata previousHeader) external {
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

    function epochStartBlock(uint256 epoch) external view returns (uint64) {
        return _boundaries[epoch].blockNumber;
    }

    function epochStartBlockHash(uint256 epoch) external view returns (bytes32) {
        return _boundaries[epoch].blockHash;
    }

    function epochPeriod(uint256 epoch) external view returns (uint64 startBlock, uint64 endBlock) {
        startBlock = _boundaries[epoch].blockNumber;
        uint64 nextStart = _boundaries[epoch + 1].blockNumber;
        if (startBlock != 0 && nextStart > startBlock) endBlock = nextStart - 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The first epoch that is not final.
    function _finalityBound() private view returns (uint256) {
        uint256 nowEpoch = currentEpoch();
        uint256 delay = claimDelayEpochs;
        uint256 bound = nowEpoch > delay ? nowEpoch - delay : 0;
        uint256 floor = highestFinalizedEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @dev Records the slot's claim-cut configuration from the first epoch that is not final on;
    ///      that bound never decreases, so the history stays ordered.
    function _checkpointClaimConfig(uint8 slotIdx, ModuleSlot storage slot) private {
        uint256 fromEpoch = _finalityBound();
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        uint256 config = uint256(uint160(slot.module)) | (slot.enabled ? CLAIM_ENABLED_BIT : 0)
            | (uint256(slot.minSellerCapBps) << 161);
        _claimConfig[slotIdx].push(uint48(fromEpoch), uint208(config));
        _claimSlots |= uint16(1) << slotIdx;
    }

    function _callerSlot() private view returns (uint8) {
        uint8 slotPlusOne = moduleSlotPlusOne[msg.sender];
        if (slotPlusOne == 0) revert NotModule();
        return slotPlusOne - 1;
    }

    /// @param settling True on the settlement path, where a module call that cannot get its full
    ///        stipend reverts (accounting then records zero points), so a settler cannot starve a
    ///        module of gas to skip its penalty.
    function _aggregateLive(uint256 agentId, uint256 mask, bool settling) private view returns (Aggregate memory a) {
        a.sellerCap = BPS;
        a.captiveCap = BPS;
        a.buyerCap = BPS;
        if (mask == 0) return a;
        uint256 gasLimit = moduleCallGasLimit;
        uint256 totalBonus;
        for (uint8 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (slot.enabled) {
                    (bool ok, uint256[5] memory e) = _liveEffect(slot.module, agentId, gasLimit, settling);
                    if (ok) {
                        a.sellerCap = (a.sellerCap * _clampCap(e[0], slot.minSellerCapBps)) / BPS;
                        a.captiveCap = (a.captiveCap * _clampCap(e[1], slot.minCaptiveBuyerCapBps)) / BPS;
                        a.buyerCap = (a.buyerCap * _clampCap(e[2], slot.minBuyerCapBps)) / BPS;
                        uint256 maxBonus = slot.maxBonusBps;
                        totalBonus += e[3] > maxBonus ? maxBonus : e[3];
                        if (slot.canSetFault && e[4] & VerificationEffects.FLAG_FAULT != 0) a.fault = true;
                    }
                }
            }
            mask >>= 1;
        }
        uint256 maxTotal = maxTotalBonusBps;
        a.bonus = a.fault ? 0 : (totalBonus > maxTotal ? maxTotal : totalBonus);
    }

    /// @dev One `liveEffect` staticcall with a fixed stipend and a fixed 160-byte return buffer, so
    ///      neither a gas-hungry module nor an oversized or malformed return can revert the caller.
    ///      The words are read raw and clamped by the caller, never ABI-validated.
    function _liveEffect(address module, uint256 agentId, uint256 gasLimit, bool settling)
        private
        view
        returns (bool ok, uint256[5] memory e)
    {
        // The callee gets at most 63/64 of the gas left; demand enough that it gets its full stipend.
        if (settling && gasleft() < gasLimit + gasLimit / 63 + 10_000) revert InsufficientGas();
        bytes memory data = abi.encodeCall(IVerificationModule.liveEffect, (agentId));
        bool success;
        uint256 size;
        assembly ("memory-safe") {
            success := staticcall(gasLimit, module, add(data, 0x20), mload(data), e, EFFECT_BYTES)
            size := returndatasize()
        }
        ok = success && size >= EFFECT_BYTES;
    }

    function _clampCap(uint256 cap, uint256 minCap) private pure returns (uint256) {
        if (cap > BPS) return BPS;
        return cap < minCap ? minCap : cap;
    }

    /// @dev False (captive) when usage accounting cannot be read.
    function _buyerIsDiversified(address buyer, uint256 agentId) private view returns (bool) {
        uint256 total;
        uint256 withAgent;
        try usageAccounting.buyerUsageTotal(buyer) returns (IAntseedUsageAccounting.BuyerUsage memory usage) {
            total = usage.weightedPoints;
        } catch {
            return false;
        }
        try usageAccounting.buyerAgentUsageTotal(buyer, agentId) returns (
            IAntseedUsageAccounting.BuyerUsage memory usage
        ) {
            withAgent = usage.weightedPoints;
        } catch {
            return false;
        }
        if (total == 0 || withAgent >= total) return false;
        uint256 minBps = minExternalSpendBps;
        if (minBps == 0) return true;
        return (total - withAgent) * BPS >= minBps * total;
    }

    /// @dev The seller's agent id; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try sellerPools.agentIdForSeller(seller) returns (uint256 agentId) {
            return agentId;
        } catch {
            return 0;
        }
    }
}
