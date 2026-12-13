// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Checkpoints } from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";

import { IAntseedEpochClaimGate } from "../interfaces/IAntseedEpochClaimGate.sol";
import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice The hub of every verification method. It holds no verdicts: each method is an
///         `IVerificationModule` in one of 16 slots and owns its verdicts. This contract combines
///         their effects within per-slot guardrails into seller and buyer multipliers, says whether a
///         module disqualifies an agent's standing (`isDisqualifiedAt`), and holds the epoch claim
///         gate for reward controllers. It reads only the epoch clock and its modules, and never
///         adjusts points itself: `AntseedVerificationPointsPolicyV2` reads `settlementMultipliers`.
///
///         Settlement: an agent no module ever marked costs one storage read of this contract and no
///         module call. Otherwise every enabled module that marked it is asked for its live effect
///         with a fixed gas stipend; a module that reverts, runs out of that stipend or returns too
///         little data is skipped (fail open), and every effect is clamped to its slot's guardrails.
///         Seller caps and buyer caps multiply separately; seller and buyer bonuses add up
///         separately, each to `maxTotalBonusBps`; an allowed fault turns every bonus off. The seller
///         gets `sellerCap * (1 + sellerBonus)` and the buyer `buyerCap * (1 + buyerBonus)`. Anyone
///         may clear a slot's mark once its module's live effect is neutral again (`pruneInactive`).
///
///         Claim gate and audit window: by default (no grace, no delay) epoch `e` is audited only
///         during `e` and is final (claimable) from the first second of `e + 1`. `graceSeconds` keeps
///         `e` open for audits for that long into `e + 1` and holds its finality back until the
///         window closes; `claimDelayEpochs` holds it back that many more epochs. Raising either never
///         reopens a final epoch. Each slot's claim-cut configuration (module, enabled,
///         `minSellerCapBps`) is kept per epoch and changes from the next epoch on, so a module
///         change never moves `agentClaimBps` of the running epoch or of any earlier one. A slot whose
///         historical module reverts can be voided for an epoch (`voidClaimSlot`), so its claims
///         are not blocked for good.
contract AntseedVerificationRegistry is IAntseedVerificationRegistry, Ownable2Step {
    using Checkpoints for Checkpoints.Trace208;

    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint8 public constant MAX_CLAIM_DELAY_EPOCHS = 8;
    uint16 public constant MAX_GOOD_BONUS_BPS = 5_000;
    uint32 public constant MIN_MODULE_CALL_GAS = 25_000;
    uint32 public constant MAX_MODULE_CALL_GAS = 1_000_000;
    /// @dev Bytes of an ABI-encoded `Effect`: five words.
    uint256 private constant EFFECT_BYTES = 160;
    uint256 private constant CLAIM_ENABLED_BIT = 1 << 160;

    /// @notice The guardrails a slot's effects are clamped to.
    /// @param minSellerCapBps Floor on the seller cap (10,000: the module can never cut the seller).
    /// @param minBuyerCapBps Floor on the buyer cap (10,000: the module can never cut the buyer).
    /// @param maxSellerBonusBps, maxBuyerBonusBps Ceilings on each bonus (0..5,000).
    /// @param canRevokeBonuses Whether the module's fault flag revokes every module's bonuses (caps still apply).
    /// @param canDisqualifyStanding Whether `isDisqualifiedAt` asks the module.
    struct ModuleGuardrails {
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxSellerBonusBps;
        uint16 maxBuyerBonusBps;
        bool canRevokeBonuses;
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
        bool canRevokeBonuses;
        bool canDisqualifyStanding;
    }

    /// @dev The combined live effect of an agent's modules.
    struct Aggregate {
        uint256 sellerCap;
        uint256 buyerCap;
        uint256 sellerBonus;
        uint256 buyerBonus;
        bool fault;
    }

    IAntseedEpochSchedule private immutable _gate;
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;

    uint16 public maxTotalBonusBps = 5_000;
    uint32 public moduleCallGasLimit = 100_000;
    uint8 public claimDelayEpochs;
    /// @notice How long into epoch `e + 1` audits of `e` may still land (0 to `epochDuration`).
    uint32 public override graceSeconds;
    /// @dev Every slot ever configured, with its claim-cut history: (module, enabled,
    ///      minSellerCapBps) packed per epoch. Removed slots stay, disabled.
    uint16 private _claimSlots;
    /// @notice Every epoch below this stays final, whatever `claimDelayEpochs` becomes.
    uint256 public highestFinalizedEpochPlusOne;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;
    mapping(uint256 agentId => uint16 mask) private _agentActiveMask;
    mapping(uint8 slotIdx => Checkpoints.Trace208 config) private _claimConfig;
    /// @notice Slots whose module `agentClaimBps` skips for an epoch (`voidClaimSlot`).
    mapping(uint256 epoch => uint16 slots) public voidedClaimSlots;

    event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps);
    event ModuleCallGasLimitSet(uint32 gasLimit);
    event ClaimDelayEpochsSet(uint8 claimDelayEpochs);
    event GraceSecondsSet(uint32 graceSeconds);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, ModuleSlot slot);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module);
    event ClaimSlotVoided(uint8 indexed slotIdx, uint256 indexed epoch);
    event AgentMarkedActive(uint256 indexed agentId, uint8 indexed slotIdx);
    event AgentPrunedInactive(uint256 indexed agentId, uint8 indexed slotIdx);
    event FinalizedEpochFloorSet(uint256 highestFinalizedEpochPlusOne);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSlot();
    error ModuleInOtherSlot();
    error NotModule();
    error InsufficientGas();

    constructor(address emissionsGate_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0) revert InvalidAddress();
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        _gate = IAntseedEpochSchedule(emissionsGate_);
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Ceiling on each side's summed bonus.
    function setMaxTotalBonusBps(uint16 maxTotalBonusBps_) external onlyOwner {
        if (maxTotalBonusBps_ > MAX_GOOD_BONUS_BPS) revert InvalidValue();
        maxTotalBonusBps = maxTotalBonusBps_;
        emit MaxTotalBonusBpsSet(maxTotalBonusBps_);
    }

    function setModuleCallGasLimit(uint32 gasLimit) external onlyOwner {
        if (gasLimit < MIN_MODULE_CALL_GAS || gasLimit > MAX_MODULE_CALL_GAS) revert InvalidValue();
        moduleCallGasLimit = gasLimit;
        emit ModuleCallGasLimitSet(gasLimit);
    }

    /// @notice Whole epochs of holdback after the audit window, 0 to 8. Raising it never reopens an
    ///         epoch that is already final.
    function setClaimDelayEpochs(uint8 epochs) external onlyOwner {
        if (epochs > MAX_CLAIM_DELAY_EPOCHS) revert InvalidValue();
        _raiseFinalizedFloor();
        claimDelayEpochs = epochs;
        emit ClaimDelayEpochsSet(epochs);
    }

    /// @notice The audit window into the next epoch, 0 to `epochDuration` seconds. Raising it never
    ///         reopens an epoch that is already final, for claims or for audits.
    function setGraceSeconds(uint32 seconds_) external onlyOwner {
        if (seconds_ > epochDuration) revert InvalidValue();
        _raiseFinalizedFloor();
        graceSeconds = seconds_;
        emit GraceSecondsSet(seconds_);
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
        slot.canRevokeBonuses = guardrails.canRevokeBonuses;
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

    /// @inheritdoc IAntseedVerificationRegistry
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

    // ═══════════════════════════════════════════════════════════════════
    //                        MULTIPLIERS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedVerificationRegistry
    /// @dev Reads the agent's mask before any other state, so an agent no module marked costs one
    ///      storage read of this contract.
    function settlementMultipliers(uint256 agentId) external view override returns (uint16, uint16) {
        uint16 mask = _agentActiveMask[agentId];
        if (mask == 0) return (uint16(BPS), uint16(BPS));
        (uint256 seller, uint256 buyer) = _multipliers(_aggregateLive(agentId, mask, true));
        return (uint16(seller), uint16(buyer));
    }

    /// @inheritdoc IAntseedVerificationRegistry
    function agentMultipliers(uint256 agentId)
        external
        view
        override
        returns (uint16 sellerBps, uint16 buyerBps, bool anyFault)
    {
        Aggregate memory a = _aggregateLive(agentId, _agentActiveMask[agentId], false);
        (uint256 seller, uint256 buyer) = _multipliers(a);
        return (uint16(seller), uint16(buyer), a.fault);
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

    /// @inheritdoc IAntseedVerificationRegistry
    function isDisqualifiedAt(uint256 epoch, uint256 agentId) public view override returns (bool) {
        uint256 slots = _claimSlots;
        for (uint8 i; slots != 0; ++i) {
            if (slots & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (
                    slot.enabled && slot.canDisqualifyStanding
                        && IVerificationModule(slot.module).disqualifiesStandingAt(agentId, epoch)
                ) return true;
            }
            slots >>= 1;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        CLAIM GATE
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedEpochClaimGate
    function claimableAt(uint256 epoch) public view override returns (bool) {
        return epoch < _finalityBound();
    }

    /// @inheritdoc IAntseedVerificationRegistry
    function isAuditWindowOpen(uint256 auditedEpoch) external view override returns (bool) {
        uint256 nowEpoch = currentEpoch();
        if (auditedEpoch == nowEpoch) return true;
        uint256 grace = graceSeconds;
        return grace != 0 && auditedEpoch + 1 == nowEpoch && block.timestamp < epochStartTime(nowEpoch) + grace
            && !claimableAt(auditedEpoch);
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

    /// @dev The first epoch that is not final: the previous epoch stays open while its audit window
    ///      runs, then `claimDelayEpochs` more; never below the recorded floor.
    function _finalityBound() private view returns (uint256) {
        uint256 nowEpoch = currentEpoch();
        uint256 lag = claimDelayEpochs;
        uint256 grace = graceSeconds;
        if (grace != 0 && block.timestamp < epochStartTime(nowEpoch) + grace) lag += 1;
        uint256 bound = nowEpoch > lag ? nowEpoch - lag : 0;
        uint256 floor = highestFinalizedEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @dev Records what is final now, so a longer window or delay never reopens it.
    function _raiseFinalizedFloor() private {
        uint256 bound = _finalityBound();
        if (bound > highestFinalizedEpochPlusOne) {
            highestFinalizedEpochPlusOne = bound;
            emit FinalizedEpochFloorSet(bound);
        }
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

    /// @param settling True on the settlement path (see `_liveEffect`).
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

    /// @dev Folds one slot's effect into `a`, clamped to the slot's guardrails.
    function _fold(Aggregate memory a, ModuleSlot storage slot, uint256[5] memory e) private view {
        a.sellerCap = (a.sellerCap * _clampCap(e[0], slot.minSellerCapBps)) / BPS;
        a.buyerCap = (a.buyerCap * _clampCap(e[1], slot.minBuyerCapBps)) / BPS;
        a.sellerBonus += _min(e[2], slot.maxSellerBonusBps);
        a.buyerBonus += _min(e[3], slot.maxBuyerBonusBps);
        if (slot.canRevokeBonuses && e[4] & VerificationEffects.FLAG_FAULT != 0) a.fault = true;
    }

    /// @dev `module.liveEffect(agentId)` as one staticcall with the module stipend into a fixed
    ///      five-word buffer, so neither a gas-hungry module nor an oversized or malformed return can
    ///      revert the caller; `ok` only with a full `Effect` returned. The words are read raw and
    ///      clamped by the caller, never ABI-validated. With `settling` (the settlement path) a call
    ///      that cannot get its full stipend reverts (accounting then records zero points), so a
    ///      settler cannot starve a module of gas to skip its penalty.
    function _liveEffect(address module, uint256 agentId, bool settling)
        private
        view
        returns (bool ok, uint256[5] memory e)
    {
        bytes memory data = abi.encodeCall(IVerificationModule.liveEffect, (agentId));
        uint256 gasLimit = moduleCallGasLimit;
        // The callee gets at most 63/64 of the gas left; demand enough that it gets its full stipend.
        if (settling && gasleft() < gasLimit + gasLimit / 63 + 10_000) revert InsufficientGas();
        bool success;
        uint256 size;
        assembly ("memory-safe") {
            success := staticcall(gasLimit, module, add(data, 0x20), mload(data), e, EFFECT_BYTES)
            size := returndatasize()
        }
        ok = success && size >= EFFECT_BYTES;
    }

    function _isNeutral(uint256[5] memory e) private pure returns (bool) {
        return e[0] >= BPS && e[1] >= BPS && e[2] == 0 && e[3] == 0 && e[4] & VerificationEffects.FLAG_FAULT == 0;
    }

    /// @dev Enforces `buyer <= seller` so no combination of module guardrails or asymmetric penalty
    ///      shares can inflate buyer points above seller points on a settlement.
    function _multipliers(Aggregate memory a) private pure returns (uint256 seller, uint256 buyer) {
        seller = (a.sellerCap * (BPS + a.sellerBonus)) / BPS;
        buyer = (a.buyerCap * (BPS + a.buyerBonus)) / BPS;
        if (buyer > seller) buyer = seller;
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
}
