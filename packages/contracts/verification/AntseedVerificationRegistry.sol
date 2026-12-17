// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice The hub of every verification method. It holds no verdicts: each method is an
///         `IVerificationModule` in one of 16 slots and owns its verdicts. This contract combines
///         their effects within per-slot guardrails into seller and buyer multipliers and runs the
///         audit window every module shares. It reads only the epoch clock and its modules, and never adjusts
///         points itself: `AntseedVerificationPointsPolicyV2` reads `settlementMultipliers`.
///         Verdicts act only on settlements from the moment they land: points already recorded
///         and rewards already earned never change.
///
///         Settlement: an agent no module ever marked costs one storage read of this contract and no
///         module call. Otherwise every enabled module that marked it is asked for its live effect
///         with a fixed gas stipend; a module that reverts, runs out of that stipend or returns too
///         little data is skipped (fail open), and every effect is clamped to its slot's guardrails.
///         Seller caps and buyer caps multiply separately; seller and buyer bonuses add up
///         separately, each to `maxTotalBonusBps`; an allowed fault turns every bonus off. The seller
///         gets `sellerCap * (1 + sellerBonus)` and the buyer `buyerCap * (1 + buyerBonus)`. Anyone
///         may clear a slot's mark once its module's live effect is neutral again and no unexpired
///         verdict is behind it (`pruneInactive`).
///
///         Audit window: by default (no grace) epoch `e` is audited only during `e` and is final
///         (`claimableAt`) from the first second of `e + 1`, after which no module records anything
///         about it. `graceSeconds` keeps `e` open for audits for that long into `e + 1` and holds its
///         finality back until the window closes. Raising it never reopens a final epoch.
contract AntseedVerificationRegistry is IAntseedVerificationRegistry, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint8 public constant MAX_VALIDITY_EPOCHS = 52;
    uint16 public constant MAX_GOOD_BONUS_BPS = 10_000;
    uint32 public constant MIN_MODULE_CALL_GAS = 25_000;
    uint32 public constant MAX_MODULE_CALL_GAS = 250_000;
    /// @dev Bytes of an ABI-encoded `Effect`: five words.
    uint256 private constant EFFECT_BYTES = 160;

    /// @dev Gas enforcement mode for `_liveEffect`:
    ///      `VIEW`: no stipend check (views and `syncActive`).
    ///      `STRICT_REVERT`: clean `InsufficientGas()` revert (`pruneInactive`).
    ///      `STRICT_CONSUME`: burn all frame gas via `invalid()` (`settlementMultipliers`) so
    ///      `AntseedUsageAccounting`'s `try/catch` cannot catch a clean revert and silently zero
    ///      points while letting `AntseedChannels.settle()` succeed in a gas-starvation poison band.
    enum GasMode {
        VIEW,
        STRICT_REVERT,
        STRICT_CONSUME
    }

    /// @notice The guardrails a slot's effects are clamped to.
    /// @param minSellerCapBps Floor on the seller cap (10,000: the module can never cut the seller).
    /// @param minBuyerCapBps Floor on the buyer cap (10,000: the module can never cut the buyer).
    /// @param maxSellerBonusBps, maxBuyerBonusBps Ceilings on each bonus (0..10,000).
    /// @param canRevokeBonuses Whether the module's fault flag revokes every module's bonuses (caps still apply).
    struct ModuleGuardrails {
        bool enabled;
        uint16 minSellerCapBps;
        uint16 minBuyerCapBps;
        uint16 maxSellerBonusBps;
        uint16 maxBuyerBonusBps;
        bool canRevokeBonuses;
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

    uint16 public maxTotalBonusBps = 10_000;
    uint32 public moduleCallGasLimit = 50_000;
    /// @notice How long into epoch `e + 1` audits of `e` may still land (0 to `epochDuration`).
    uint32 public override graceSeconds;
    /// @notice Every epoch below this stays final, whatever `graceSeconds` becomes.
    uint256 public highestFinalizedEpochPlusOne;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;
    mapping(uint256 agentId => uint16 mask) private _agentActiveMask;

    event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps);
    event ModuleCallGasLimitSet(uint32 gasLimit);
    event GraceSecondsSet(uint32 graceSeconds);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, ModuleSlot slot);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module);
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

    /// @notice The audit window into the next epoch, 0 to `epochDuration` seconds. Raising it never
    ///         reopens an epoch that is already final.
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
    ///         old one marked; it returns neutral for them.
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
        emit ModuleConfigured(slotIdx, module, slot);
    }

    /// @notice Detaches the module in `slotIdx`.
    function removeModule(uint8 slotIdx) external onlyOwner {
        address module = _usedSlot(slotIdx).module;
        delete moduleSlotPlusOne[module];
        delete _slots[slotIdx];
        emit ModuleRemoved(slotIdx, module);
    }

    function setModuleEnabled(uint8 slotIdx, bool enabled) external onlyOwner {
        ModuleSlot storage slot = _usedSlot(slotIdx);
        slot.enabled = enabled;
        emit ModuleConfigured(slotIdx, slot.module, slot);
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

    /// @notice Sets `agentId`'s active bit for `slotIdx` when the slot's module has a live effect or
    ///         an unexpired verdict (`FLAG_LIVE`) on it, for agents a module marked before it moved
    ///         slots. Anyone may call it.
    function syncActive(uint8 slotIdx, uint256 agentId) external returns (bool marked) {
        address module = _usedSlot(slotIdx).module;
        (bool ok, uint256[5] memory e) = _liveEffect(module, agentId, GasMode.VIEW);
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
    ///         effect is neutral, so settlements stop calling it. Anyone may call it. A module that
    ///         reports `FLAG_LIVE` keeps its bit, so an unexpired verdict counts at once when its bonus
    ///         is raised from 0. The module call gets its full stipend (or this reverts), and a module
    ///         that fails keeps its bit.
    function pruneInactive(uint8 slotIdx, uint256 agentId) external returns (bool pruned) {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        uint16 bit = uint16(1) << slotIdx;
        uint16 mask = _agentActiveMask[agentId];
        if (mask & bit == 0) return false;
        address module = _slots[slotIdx].module;
        if (module != address(0)) {
            (bool ok, uint256[5] memory e) = _liveEffect(module, agentId, GasMode.STRICT_REVERT);
            if (!ok || !_isNeutral(e)) return false;
        }
        _agentActiveMask[agentId] = mask & ~bit;
        emit AgentPrunedInactive(agentId, slotIdx);
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDIT WINDOW
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedVerificationRegistry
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

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev The first epoch that is not final: the previous epoch stays open while its audit window
    ///      runs; never below the recorded floor.
    function _finalityBound() private view returns (uint256) {
        uint256 nowEpoch = currentEpoch();
        uint256 grace = graceSeconds;
        uint256 bound = grace != 0 && nowEpoch != 0 && block.timestamp < epochStartTime(nowEpoch) + grace
            ? nowEpoch - 1
            : nowEpoch;
        uint256 floor = highestFinalizedEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @dev Records what is final now, so a longer window never reopens it.
    function _raiseFinalizedFloor() private {
        uint256 bound = _finalityBound();
        if (bound > highestFinalizedEpochPlusOne) {
            highestFinalizedEpochPlusOne = bound;
            emit FinalizedEpochFloorSet(bound);
        }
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
        GasMode gasMode = settling ? GasMode.STRICT_CONSUME : GasMode.VIEW;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                ModuleSlot storage slot = _slots[i];
                if (slot.enabled) {
                    (bool ok, uint256[5] memory e) = _liveEffect(slot.module, agentId, gasMode);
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
    ///      clamped by the caller, never ABI-validated. On `STRICT_CONSUME` (the settlement path), a
    ///      call that cannot get its full stipend executes `invalid()` to consume all remaining frame
    ///      gas so outer `try/catch` blocks cannot succeed with zeroed points in an `eth_estimateGas`
    ///      poison band. On `STRICT_REVERT` (`pruneInactive`), it reverts with `InsufficientGas()`.
    function _liveEffect(address module, uint256 agentId, GasMode gasMode)
        private
        view
        returns (bool ok, uint256[5] memory e)
    {
        bytes memory data = abi.encodeCall(IVerificationModule.liveEffect, (agentId));
        uint256 gasLimit = moduleCallGasLimit;
        // The callee gets at most 63/64 of the gas left; demand enough that it gets its full stipend.
        if (gasMode != GasMode.VIEW && gasleft() < gasLimit + gasLimit / 63 + 10_000) {
            if (gasMode == GasMode.STRICT_CONSUME) {
                assembly ("memory-safe") {
                    invalid()
                }
            }
            revert InsufficientGas();
        }
        bool success;
        uint256 size;
        assembly ("memory-safe") {
            success := staticcall(gasLimit, module, add(data, 0x20), mload(data), e, EFFECT_BYTES)
            size := returndatasize()
        }
        ok = success && size >= EFFECT_BYTES;
    }

    /// @dev Whether the active bit may go: no cap, bonus or fault, and no unexpired verdict either.
    function _isNeutral(uint256[5] memory e) private pure returns (bool) {
        return e[0] >= BPS && e[1] >= BPS && e[2] == 0 && e[3] == 0
            && e[4] & (VerificationEffects.FLAG_FAULT | VerificationEffects.FLAG_LIVE) == 0;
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
}
