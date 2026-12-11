// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEpochClaimGate } from "../interfaces/IAntseedEpochClaimGate.sol";
import { IAntseedEmissionsGateSource } from "../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedVerificationPolicy } from "../interfaces/IAntseedVerificationPolicy.sol";
import { IBuyerTrustModule } from "../interfaces/IBuyerTrustModule.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice The one points modifier of every verification method. It holds no verdicts: each
///         method is an `IVerificationModule` in one of 16 slots and owns its verdicts. This
///         contract combines their effects within per-slot guardrails, and holds good standing, the
///         shared probation and the epoch claim gate for reward controllers.
///
///         Settlement: an agent no module ever marked costs one storage read of this contract and no
///         module call. Otherwise every enabled module that marked it is asked for its live effect
///         with a fixed gas stipend; a module that reverts, runs out of that stipend or returns too
///         little data is skipped (fail open), and every effect is clamped to its slot's guardrails,
///         with each slot's buyer cap at least its seller cap. Caps multiply; seller and buyer bonuses
///         add up separately, each to `maxTotalBonusBps`; an allowed fault turns every bonus off.
///         Anyone may clear a slot's mark once its module's live effect is neutral again
///         (`pruneInactive`).
///
///         Buyers: the `buyerTrustModule` (`IBuyerTrustModule`) scores how far the buyer is trusted
///         for this settlement (0..10,000 bps). With trust `t`, bonuses scale by `t`, and the buyer's
///         cap blends from the seller's cap (untrusted) to the buyer cap (fully trusted): the seller
///         gets `sellerCap * (1 + t * sellerBonus)` and the buyer `(sellerCap * (1 - t) + buyerCap *
///         t) * (1 + t * buyerBonus)`, so more trust never earns less. The trust module is asked only
///         when some effect applies, with the module stipend; one that fails counts as untrusted, so
///         a failure never drops a penalty, never grants a bonus and never blocks settlement.
///
///         `policyActive` gates `points()` only, and starts off (shadow mode): points pass unchanged
///         while `agentMultipliers` already shows what would apply, and modules keep recording
///         verdicts, marks, probation and claim cuts either way. It turns on only with a buyer trust
///         module set, which then cannot be unset while it is on (with none, views count every buyer
///         as fully trusted).
///
///         Claim gate: an epoch is final (claimable) once it is `claimDelayEpochs` behind, and stays
///         final when the delay is raised. Each slot's claim-cut configuration (module, enabled,
///         `minSellerCapBps`) is kept per epoch and changes from the next epoch on, so a module
///         change never moves `agentClaimBps` of the running epoch or of any earlier one. A slot whose
///         historical module reverts can be voided for an epoch (`voidClaimSlot`), so its claims
///         are not blocked for good.
contract AntseedVerificationPolicy is IAntseedPointsModifier, IAntseedVerificationPolicy, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_LOOKBACK_EPOCHS = 16;
    uint16 public constant MAX_GOOD_BONUS_BPS = 5_000;
    uint32 public constant MIN_MODULE_CALL_GAS = 25_000;
    uint32 public constant MAX_MODULE_CALL_GAS = 1_000_000;
    /// @dev Bytes of an ABI-encoded `Effect`: five words.
    uint256 private constant EFFECT_BYTES = 160;
    uint256 private constant CLAIM_ENABLED_BIT = 1 << 160;

    /// @notice The guardrails a slot's effects are clamped to.
    /// @param minSellerCapBps Floor on the seller cap (10,000: the module can never cut the seller).
    /// @param maxSellerBonusBps, maxBuyerBonusBps Ceilings on each bonus (0..5,000).
    /// @param canSetFault Whether the module's fault flag turns off bonuses, and whether it may put
    ///        agents on probation.
    /// @param canDisqualifyStanding Whether `isInGoodStanding` asks the module.
    struct ModuleGuardrails {
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxSellerBonusBps;
        uint16 maxBuyerBonusBps;
        bool canSetFault;
        bool canDisqualifyStanding;
    }

    /// @dev One storage slot (31 bytes): everything the settlement path reads of a slot.
    struct ModuleSlot {
        address module;
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxSellerBonusBps;
        uint16 maxBuyerBonusBps;
        bool canSetFault;
        bool canDisqualifyStanding;
    }

    /// @dev The combined live effect of an agent's modules, before the buyer split.
    struct Aggregate {
        uint256 sellerCap;
        uint256 buyerCap;
        uint256 sellerBonus;
        uint256 buyerBonus;
        bool fault;
    }

    /// @dev The current probation and the one before it, in one storage slot, so a new probation
    ///      never erases one that audits of its last epochs still need to see.
    struct Probation {
        uint64 prevFrom;
        uint64 prevUntil;
        uint64 fromEpoch;
        uint64 untilEpoch;
    }

    IAntseedEpochSchedule private immutable _gate;
    IAntseedUsageAccounting public immutable usageAccounting;
    IAntseedSellerPools public immutable sellerPools;
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;

    bool public policyActive;
    uint16 public maxTotalBonusBps = 5_000;
    uint32 public moduleCallGasLimit = 100_000;
    uint8 public claimDelayEpochs = 1;
    uint8 public standingLookbackEpochs = 4;
    uint8 public standingMinActiveEpochs = 3;
    /// @dev Every slot ever configured, with its claim-cut history: (module, enabled,
    ///      minSellerCapBps) packed per epoch. Removed slots stay, disabled.
    uint16 private _claimSlots;
    uint256 public minStandingStake = 25_000e18;
    uint256 public standingMinEpochPoints = 100e6;
    /// @notice Every epoch below this stays final, whatever `claimDelayEpochs` becomes.
    uint256 public highestFinalizedEpochPlusOne;
    /// @notice Scores buyers' trust (`IBuyerTrustModule`); none trusts every buyer fully.
    address public buyerTrustModule;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;
    mapping(uint256 agentId => uint16 mask) private _agentActiveMask;
    mapping(uint8 slotIdx => Checkpoints.Trace208 config) private _claimConfig;
    mapping(uint256 agentId => Probation probation) private _probation;
    /// @notice Slots whose module `agentClaimBps` skips for an epoch (`voidClaimSlot`).
    mapping(uint256 epoch => uint16 slots) public voidedClaimSlots;

    event PolicyActiveSet(bool active);
    event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps);
    event BuyerTrustModuleSet(address indexed module);
    event ModuleCallGasLimitSet(uint32 gasLimit);
    event StandingParamsSet(
        uint256 minStandingStake, uint8 lookbackEpochs, uint8 minActiveEpochs, uint256 minEpochPoints
    );
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, ModuleSlot slot);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module);
    event ClaimSlotVoided(uint8 indexed slotIdx, uint256 indexed epoch);
    event AgentMarkedActive(uint256 indexed agentId, uint8 indexed slotIdx);
    event AgentPrunedInactive(uint256 indexed agentId, uint8 indexed slotIdx);
    event ProbationSet(uint256 indexed agentId, uint64 fromEpoch, uint64 untilEpoch, uint64 prevFrom, uint64 prevUntil);
    event FinalizedEpochFloorSet(uint256 highestFinalizedEpochPlusOne);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSlot();
    error ModuleInOtherSlot();
    error NotModule();
    error InsufficientGas();
    error GateMismatch();
    error BuyerTrustNotSet();

    constructor(address emissionsGate_, address usageAccounting_, address sellerPools_, address initialOwner)
        Ownable(initialOwner)
    {
        if (emissionsGate_.code.length == 0 || usageAccounting_.code.length == 0 || sellerPools_.code.length == 0) {
            revert InvalidAddress();
        }
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        if (IAntseedEmissionsGateSource(usageAccounting_).emissionsGate() != emissionsGate_) revert GateMismatch();
        _gate = IAntseedEpochSchedule(emissionsGate_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Turns `points()` adjustments on or off; on needs a buyer trust module.
    function setPolicyActive(bool active) external onlyOwner {
        if (active && buyerTrustModule == address(0)) revert BuyerTrustNotSet();
        policyActive = active;
        emit PolicyActiveSet(active);
    }

    /// @notice Ceiling on each side's summed bonus.
    function setMaxTotalBonusBps(uint16 maxTotalBonusBps_) external onlyOwner {
        if (maxTotalBonusBps_ > MAX_GOOD_BONUS_BPS) revert InvalidValue();
        maxTotalBonusBps = maxTotalBonusBps_;
        emit MaxTotalBonusBpsSet(maxTotalBonusBps_);
    }

    /// @notice Sets the buyer trust module. Zero (views then trust every buyer fully) only while the
    ///         policy is off.
    function setBuyerTrustModule(address module) external onlyOwner {
        if (module == address(0)) {
            if (policyActive) revert BuyerTrustNotSet();
        } else if (module.code.length == 0) {
            revert InvalidAddress();
        }
        buyerTrustModule = module;
        emit BuyerTrustModuleSet(module);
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
    ///         old one marked; it returns neutral for them. Claim cuts follow from the next epoch.
    function setModule(uint8 slotIdx, address module, ModuleGuardrails calldata guardrails) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        if (module.code.length == 0) revert InvalidAddress();
        if (
            guardrails.minSellerCapBps > BPS || guardrails.minBuyerCapBps > BPS
                || guardrails.maxSellerBonusBps > MAX_GOOD_BONUS_BPS || guardrails.maxBuyerBonusBps > MAX_GOOD_BONUS_BPS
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
        slot.minBuyerCapBps = guardrails.minBuyerCapBps;
        slot.maxSellerBonusBps = guardrails.maxSellerBonusBps;
        slot.maxBuyerBonusBps = guardrails.maxBuyerBonusBps;
        slot.canSetFault = guardrails.canSetFault;
        slot.canDisqualifyStanding = guardrails.canDisqualifyStanding;
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleConfigured(slotIdx, module, slot);
    }

    /// @notice Detaches the module in `slotIdx`. Its claim cuts stop from the next epoch on.
    function removeModule(uint8 slotIdx) external onlyOwner {
        ModuleSlot storage slot = _usedSlot(slotIdx);
        address module = slot.module;
        delete moduleSlotPlusOne[module];
        delete _slots[slotIdx];
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleRemoved(slotIdx, module);
    }

    function setModuleEnabled(uint8 slotIdx, bool enabled) external onlyOwner {
        ModuleSlot storage slot = _usedSlot(slotIdx);
        slot.enabled = enabled;
        _checkpointClaimConfig(slotIdx, slot);
        emit ModuleConfigured(slotIdx, slot.module, slot);
    }

    function clearProbation(uint256 agentId) external onlyOwner {
        delete _probation[agentId];
        emit ProbationSet(agentId, 0, 0, 0, 0);
    }

    /// @notice Emergency escape hatch: `agentClaimBps` of `epoch` skips slot `slotIdx`, for a
    ///         historical module whose `epochEffect` reverts and would block every claim of the epoch.
    function voidClaimSlot(uint8 slotIdx, uint256 epoch) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        voidedClaimSlots[epoch] |= uint16(1) << slotIdx;
        emit ClaimSlotVoided(slotIdx, epoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        MODULE CALLBACKS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedVerificationPolicy
    /// @dev Any registered module, enabled or not, so a module in shadow mode marks its agents
    ///      before it is switched on.
    function markActive(uint256 agentId) external override {
        uint8 slotIdx = _callerSlot();
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit != 0) return;
        _agentActiveMask[agentId] = mask | bit;
        emit AgentMarkedActive(agentId, slotIdx);
    }

    /// @inheritdoc IAntseedVerificationPolicy
    /// @dev A probation the new one overlaps or touches is extended. A later, disjoint one becomes
    ///      current and the current one becomes the previous one, so audits of its last epochs (the
    ///      captive-base escalation of the epoch before) still see it. An older, disjoint backfill
    ///      goes into the previous interval and never bridges the gap to the current one.
    function extendProbation(uint256 agentId, uint64 fromEpoch, uint64 untilEpoch) external override {
        ModuleSlot storage slot = _slots[_callerSlot()];
        if (agentId == 0 || untilEpoch <= fromEpoch) revert InvalidValue();
        if (!slot.enabled || !slot.canSetFault) return;
        Probation memory p = _probation[agentId];
        if (p.untilEpoch == 0) {
            (p.fromEpoch, p.untilEpoch) = (fromEpoch, untilEpoch);
        } else if (fromEpoch > p.untilEpoch) {
            (p.prevFrom, p.prevUntil) = (p.fromEpoch, p.untilEpoch);
            (p.fromEpoch, p.untilEpoch) = (fromEpoch, untilEpoch);
        } else if (untilEpoch >= p.fromEpoch) {
            if (fromEpoch < p.fromEpoch) p.fromEpoch = fromEpoch;
            if (untilEpoch > p.untilEpoch) p.untilEpoch = untilEpoch;
        } else if (p.prevUntil == 0 || fromEpoch > p.prevUntil) {
            (p.prevFrom, p.prevUntil) = (fromEpoch, untilEpoch);
        } else if (untilEpoch >= p.prevFrom) {
            if (fromEpoch < p.prevFrom) p.prevFrom = fromEpoch;
            if (untilEpoch > p.prevUntil) p.prevUntil = untilEpoch;
        } else {
            return;
        }
        _probation[agentId] = p;
        emit ProbationSet(agentId, p.fromEpoch, p.untilEpoch, p.prevFrom, p.prevUntil);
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
        if (mask == 0 || !policyActive) return (sellerPoints, buyerPoints);

        Aggregate memory a = _aggregateLive(agentId, mask, true);
        if (a.sellerCap == BPS && a.buyerCap == BPS && a.sellerBonus == 0 && a.buyerBonus == 0) {
            return (sellerPoints, buyerPoints);
        }
        (uint256 sellerBps, uint256 buyerBps) = _multipliers(a, _buyerTrust(buyer, agentId, buyerPoints, true));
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

    function agentActiveMask(uint256 agentId) external view returns (uint16) {
        return _agentActiveMask[agentId];
    }

    /// @inheritdoc IAntseedVerificationPolicy
    function isOnProbation(uint256 epoch, uint256 agentId) external view override returns (bool) {
        Probation memory p = _probation[agentId];
        return (p.fromEpoch <= epoch && epoch < p.untilEpoch) || (p.prevFrom <= epoch && epoch < p.prevUntil);
    }

    /// @notice The current probation interval and the one before it.
    function probationOf(uint256 agentId) external view returns (Probation memory) {
        return _probation[agentId];
    }

    /// @notice The multipliers settlements of `agentId` would get now, in bps, whether or not the
    ///         policy is active: seller and buyer with a fully trusted buyer, then with an untrusted one.
    function agentMultipliers(uint256 agentId)
        external
        view
        returns (
            uint16 sellerTrustedBps,
            uint16 buyerTrustedBps,
            uint16 sellerUntrustedBps,
            uint16 buyerUntrustedBps,
            bool anyFault
        )
    {
        Aggregate memory a = _aggregateLive(agentId, _agentActiveMask[agentId], false);
        (uint256 seller, uint256 buyer) = _multipliers(a, BPS);
        sellerTrustedBps = uint16(seller);
        buyerTrustedBps = uint16(buyer);
        (seller, buyer) = _multipliers(a, 0);
        sellerUntrustedBps = uint16(seller);
        buyerUntrustedBps = uint16(buyer);
        anyFault = a.fault;
    }

    /// @notice How far `buyer` is trusted settling `settlementPoints` with `agentId`, in bps.
    function buyerTrustOf(address buyer, uint256 agentId, uint256 settlementPoints) external view returns (uint16) {
        return uint16(_buyerTrust(buyer, agentId, settlementPoints, false));
    }

    /// @notice Sets `agentId`'s active bit for `slotIdx` when the slot's module has a live effect on
    ///         it, for agents a module marked before it moved slots. Anyone may call it.
    function syncActive(uint8 slotIdx, uint256 agentId) external returns (bool marked) {
        address module = _usedSlot(slotIdx).module;
        (bool ok, uint256[5] memory e) = _liveEffect(module, agentId, false);
        if (!ok || _isNeutral(e)) return false;
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit == 0) {
            _agentActiveMask[agentId] = mask | bit;
            emit AgentMarkedActive(agentId, slotIdx);
        }
        return true;
    }

    /// @notice Clears `agentId`'s active bit for `slotIdx` once the slot is empty or its module's live
    ///         effect is neutral, so settlements stop calling it. Anyone may call it. The module call
    ///         gets its full stipend (or this reverts), and a module that fails keeps its bit.
    function pruneInactive(uint8 slotIdx, uint256 agentId) external returns (bool pruned) {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit == 0) return false;
        address module = _slots[slotIdx].module;
        if (module != address(0)) {
            (bool ok, uint256[5] memory e) = _liveEffect(module, agentId, true);
            if (!ok || !_isNeutral(e)) return false;
        }
        _agentActiveMask[agentId] = mask & ~bit;
        emit AgentPrunedInactive(agentId, slotIdx);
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

        uint256 slots = _claimSlots;
        for (uint8 i; slots != 0; ++i) {
            if (slots & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (
                    slot.enabled && slot.canDisqualifyStanding
                        && IVerificationModule(slot.module).disqualifiesStandingAt(agentId, epoch)
                ) return false;
            }
            slots >>= 1;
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
    ///      seller in `epoch`, as configured for that epoch, except slots voided for it. Module calls
    ///      are not wrapped: a claim must never pass because a module call was starved of gas.
    function agentClaimBps(uint256 agentId, uint256 epoch) external view override returns (uint16) {
        uint256 bps = BPS;
        uint256 slots = _claimSlots & ~uint256(voidedClaimSlots[epoch]);
        uint48 key = _key(epoch);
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
        uint256 config = _claimConfig[slotIdx].upperLookupRecent(_key(epoch));
        return (address(uint160(config)), config & CLAIM_ENABLED_BIT != 0, uint16(config >> 161));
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

    /// @dev Records the slot's claim-cut configuration from the next epoch on, so the running epoch
    ///      and every earlier one keep theirs; the key never decreases, so the history stays ordered.
    function _checkpointClaimConfig(uint8 slotIdx, ModuleSlot storage slot) private {
        uint256 fromEpoch = currentEpoch() + 1;
        if (fromEpoch > type(uint48).max) revert InvalidValue();
        uint256 config = uint256(uint160(slot.module)) | (slot.enabled ? CLAIM_ENABLED_BIT : 0)
            | (uint256(slot.minSellerCapBps) << 161);
        _claimConfig[slotIdx].push(uint48(fromEpoch), uint208(config));
        _claimSlots |= uint16(1) << slotIdx;
    }

    function _usedSlot(uint8 slotIdx) private view returns (ModuleSlot storage slot) {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        slot = _slots[slotIdx];
        if (slot.module == address(0)) revert InvalidSlot();
    }

    function _callerSlot() private view returns (uint8) {
        uint8 slotPlusOne = moduleSlotPlusOne[msg.sender];
        if (slotPlusOne == 0) revert NotModule();
        return slotPlusOne - 1;
    }

    /// @param settling True on the settlement path (see `_boundedCall`).
    function _aggregateLive(uint256 agentId, uint256 mask, bool settling) private view returns (Aggregate memory a) {
        a.sellerCap = BPS;
        a.buyerCap = BPS;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (slot.enabled) {
                    (bool ok, uint256[5] memory e) = _liveEffect(slot.module, agentId, settling);
                    if (ok) _fold(a, slot, e);
                }
            }
            mask >>= 1;
        }
        // Bonuses were summed raw; a fault turns them all off.
        uint256 maxTotal = a.fault ? 0 : maxTotalBonusBps;
        a.sellerBonus = _min(a.sellerBonus, maxTotal);
        a.buyerBonus = _min(a.buyerBonus, maxTotal);
    }

    /// @dev Folds one slot's effect into `a`, clamped to the slot's guardrails; a trusted buyer's cap
    ///      is never below the seller's, so more trust never earns less.
    function _fold(Aggregate memory a, ModuleSlot storage slot, uint256[5] memory e) private view {
        uint256 sellerCap = _clampCap(e[0], slot.minSellerCapBps);
        uint256 buyerCap = _clampCap(e[1], slot.minBuyerCapBps);
        if (buyerCap < sellerCap) buyerCap = sellerCap;
        a.sellerCap = (a.sellerCap * sellerCap) / BPS;
        a.buyerCap = (a.buyerCap * buyerCap) / BPS;
        a.sellerBonus += _min(e[2], slot.maxSellerBonusBps);
        a.buyerBonus += _min(e[3], slot.maxBuyerBonusBps);
        if (slot.canSetFault && e[4] & VerificationEffects.FLAG_FAULT != 0) a.fault = true;
    }

    function _liveEffect(address module, uint256 agentId, bool settling)
        private
        view
        returns (bool ok, uint256[5] memory e)
    {
        ok = _boundedCall(module, abi.encodeCall(IVerificationModule.liveEffect, (agentId)), e, EFFECT_BYTES, settling);
    }

    /// @dev One staticcall with the module stipend into a fixed `outBytes` buffer at `out`, so
    ///      neither a gas-hungry callee nor an oversized or malformed return can revert the caller;
    ///      `ok` only with at least `outBytes` returned. The words are read raw and clamped by the
    ///      caller, never ABI-validated. With `settling` (the settlement path) a call that cannot get
    ///      its full stipend reverts (accounting then records zero points), so a settler cannot
    ///      starve a module of gas to skip its penalty.
    function _boundedCall(address target, bytes memory data, uint256[5] memory out, uint256 outBytes, bool settling)
        private
        view
        returns (bool ok)
    {
        uint256 gasLimit = moduleCallGasLimit;
        // The callee gets at most 63/64 of the gas left; demand enough that it gets its full stipend.
        if (settling && gasleft() < gasLimit + gasLimit / 63 + 10_000) revert InsufficientGas();
        bool success;
        uint256 size;
        assembly ("memory-safe") {
            success := staticcall(gasLimit, target, add(data, 0x20), mload(data), out, outBytes)
            size := returndatasize()
        }
        ok = success && size >= outBytes;
    }

    function _isNeutral(uint256[5] memory e) private pure returns (bool) {
        return e[0] >= BPS && e[1] >= BPS && e[2] == 0 && e[3] == 0 && e[4] & VerificationEffects.FLAG_FAULT == 0;
    }

    /// @dev Seller and buyer multipliers for a buyer trusted `trust` bps: bonuses scale by the trust,
    ///      and the buyer's cap blends from the seller's cap to the buyer cap.
    function _multipliers(Aggregate memory a, uint256 trust) private pure returns (uint256 seller, uint256 buyer) {
        uint256 buyerCap = (a.sellerCap * (BPS - trust) + a.buyerCap * trust) / BPS;
        seller = (a.sellerCap * (BPS + (a.sellerBonus * trust) / BPS)) / BPS;
        buyer = (buyerCap * (BPS + (a.buyerBonus * trust) / BPS)) / BPS;
    }

    /// @dev The trust module's score, clamped to 10,000; full trust with no module, none when it
    ///      fails.
    function _buyerTrust(address buyer, uint256 agentId, uint256 settlementPoints, bool settling)
        private
        view
        returns (uint256)
    {
        address module = buyerTrustModule;
        if (module == address(0)) return BPS;
        uint256[5] memory out;
        bytes memory data = abi.encodeCall(IBuyerTrustModule.buyerTrustBps, (buyer, agentId, settlementPoints));
        if (!_boundedCall(module, data, out, 32, settling)) return 0;
        return out[0] > BPS ? BPS : out[0];
    }

    function _clampCap(uint256 cap, uint256 minCap) private pure returns (uint256) {
        if (cap > BPS) return BPS;
        return cap < minCap ? minCap : cap;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    function _key(uint256 epoch) private pure returns (uint48) {
        return epoch > type(uint48).max ? type(uint48).max : uint48(epoch);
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
