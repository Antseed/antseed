// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice The hub of every verification method. It holds no verdicts: each method is an
///         `IVerificationModule` in one of 16 slots and owns its verdicts. This contract combines
///         their effects within per-slot guardrails into seller and buyer multipliers, applies them to
///         settlements as a points modifier, and runs the audit window every module and the rewards
///         contract share. Verdicts act only on settlements from the moment they land: points already
///         recorded and rewards already earned never change.
///
///         Points: registered on `AntseedPointsPolicyRegistry`, `points` scales each settlement's
///         seller and buyer points by the agent's multipliers. It starts off (`policyActive`, shadow
///         mode): points pass unchanged while `agentMultipliers` already shows what would apply.
///
///         Multipliers: every enabled module is asked for its live effect on the agent with a fixed gas
///         stipend; a module that reverts, runs out of that stipend or returns too little data is
///         skipped (fail open), and every effect is clamped to its slot's guardrails. The stipends of all
///         enabled modules together never exceed `MAX_TOTAL_MODULE_GAS`. With no enabled
///         module this costs one storage read. Seller caps and buyer caps multiply separately; seller
///         and buyer bonuses add up separately, each to `maxTotalBonusBps`; an allowed fault turns every
///         bonus off. The seller gets `sellerCap * (1 + sellerBonus)` and the buyer
///         `buyerCap * (1 + buyerBonus)`, never more than the seller.
///
///         Audit window: by default (no grace) epoch `e` is audited only during `e` and is final
///         (`claimableAt`) from the first second of `e + 1`, after which no module records anything
///         about it. `graceSeconds` keeps `e` open for audits for that long into `e + 1` and holds its
///         finality back until the window closes. Raising it never reopens a final epoch.
contract AntseedVerificationRegistry is IAntseedVerificationRegistry, IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint16 public constant MAX_GOOD_BONUS_BPS = 10_000;
    uint32 public constant MIN_MODULE_CALL_GAS = 25_000;
    uint32 public constant MAX_MODULE_CALL_GAS = 250_000;
    /// @notice Most gas the stipends of all enabled modules may add up to. A settlement whose points read
    ///         runs out of gas keeps 1/64 of it in each caller; this bounds what is kept below what the rest
    ///         of the settlement costs, so it fails instead of recording zero points.
    uint32 public constant MAX_TOTAL_MODULE_GAS = 400_000;
    /// @dev Bytes of an ABI-encoded `Effect`: five words.
    uint256 private constant EFFECT_BYTES = 160;

    /// @dev Gas enforcement mode for `_liveEffect`:
    ///      `VIEW`: no stipend check (off-chain views).
    ///      `STRICT_CONSUME`: burn all frame gas via `invalid()` (the settlement path) so
    ///      `AntseedUsageAccounting`'s `try/catch` cannot catch a clean revert and silently zero
    ///      points while letting `AntseedChannels.settle()` succeed in a gas-starvation poison band.
    enum GasMode {
        VIEW,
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

    /// @dev One storage slot (30 bytes): everything the settlement path reads of a slot.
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
    /// @notice Maps sellers to agent ids.
    IAntseedSellerPools public immutable sellerPools;

    /// @notice Every epoch below this stays final, whatever `graceSeconds` becomes.
    /// @dev Declared before the packed slot below so `_pendingOwner` never shares it.
    uint256 public highestFinalizedEpochPlusOne;

    // One storage slot: every setting the settlement path reads.
    bool public override policyActive;
    /// @dev Bit `i` is set while slot `i` holds an enabled module.
    uint16 private _enabledSlotsMask;
    uint16 public maxTotalBonusBps = 10_000;
    uint32 public moduleCallGasLimit = 50_000;
    /// @notice How long into epoch `e + 1` audits of `e` may still land (0 to `epochDuration`).
    uint32 public override graceSeconds;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;

    event PolicyActiveSet(bool active);
    event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps);
    event ModuleCallGasLimitSet(uint32 gasLimit);
    event GraceSecondsSet(uint32 graceSeconds);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, ModuleSlot slot);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module);
    event FinalizedEpochFloorSet(uint256 highestFinalizedEpochPlusOne);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSlot();
    error ModuleInOtherSlot();

    constructor(address emissionsGate_, address sellerPools_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0 || sellerPools_.code.length == 0) revert InvalidAddress();
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        _gate = IAntseedEpochSchedule(emissionsGate_);
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
        sellerPools = IAntseedSellerPools(sellerPools_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Turns the points adjustment on, or back off (shadow mode).
    function setPolicyActive(bool active) external onlyOwner {
        policyActive = active;
        emit PolicyActiveSet(active);
    }

    /// @notice Ceiling on each side's summed bonus.
    function setMaxTotalBonusBps(uint16 maxTotalBonusBps_) external onlyOwner {
        if (maxTotalBonusBps_ > MAX_GOOD_BONUS_BPS) revert InvalidValue();
        maxTotalBonusBps = maxTotalBonusBps_;
        emit MaxTotalBonusBpsSet(maxTotalBonusBps_);
    }

    /// @notice The gas each module call gets, within `MAX_TOTAL_MODULE_GAS` for the modules enabled now.
    function setModuleCallGasLimit(uint32 gasLimit) external onlyOwner {
        if (gasLimit < MIN_MODULE_CALL_GAS || gasLimit > MAX_MODULE_CALL_GAS) revert InvalidValue();
        _checkModuleGasBudget(_enabledSlotsMask, gasLimit);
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
    function setModule(uint8 slotIdx, address module, ModuleGuardrails calldata guardrails) external onlyOwner {
        if (slotIdx >= MAX_MODULES) revert InvalidSlot();
        if (module.code.length == 0) revert InvalidAddress();
        if (
            guardrails.minSellerCapBps > BPS || guardrails.minBuyerCapBps > BPS
                || guardrails.maxSellerBonusBps > MAX_GOOD_BONUS_BPS || guardrails.maxBuyerBonusBps > MAX_GOOD_BONUS_BPS
        ) revert InvalidValue();
        uint8 held = moduleSlotPlusOne[module];
        if (held != 0 && held != slotIdx + 1) revert ModuleInOtherSlot();
        uint16 nextMask = _maskWith(slotIdx, guardrails.enabled);
        _checkModuleGasBudget(nextMask, moduleCallGasLimit);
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
        _enabledSlotsMask = nextMask;
        emit ModuleConfigured(slotIdx, module, slot);
    }

    /// @notice Detaches the module in `slotIdx`.
    function removeModule(uint8 slotIdx) external onlyOwner {
        address module = _usedSlot(slotIdx).module;
        delete moduleSlotPlusOne[module];
        delete _slots[slotIdx];
        _enabledSlotsMask = _maskWith(slotIdx, false);
        emit ModuleRemoved(slotIdx, module);
    }

    function setModuleEnabled(uint8 slotIdx, bool enabled) external onlyOwner {
        ModuleSlot storage slot = _usedSlot(slotIdx);
        uint16 nextMask = _maskWith(slotIdx, enabled);
        _checkModuleGasBudget(nextMask, moduleCallGasLimit);
        slot.enabled = enabled;
        _enabledSlotsMask = nextMask;
        emit ModuleConfigured(slotIdx, slot.module, slot);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POINTS AND MULTIPLIERS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    /// @dev A failing module is already skipped in `_settlementMultipliers`; a settler that starves it
    ///      of gas fails the settlement, never skips a penalty.
    function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        override
        returns (uint256, uint256)
    {
        if (!policyActive || (sellerPoints == 0 && buyerPoints == 0)) return (sellerPoints, buyerPoints);
        uint256 agentId = _agentId(seller);
        if (agentId == 0) return (sellerPoints, buyerPoints);
        (uint16 sellerBps, uint16 buyerBps) = _settlementMultipliers(agentId);
        return ((sellerPoints * sellerBps) / BPS, (buyerPoints * buyerBps) / BPS);
    }

    /// @inheritdoc IAntseedVerificationRegistry
    function settlementMultipliers(uint256 agentId) external view override returns (uint16, uint16) {
        return _settlementMultipliers(agentId);
    }

    /// @inheritdoc IAntseedVerificationRegistry
    function agentMultipliers(uint256 agentId)
        external
        view
        override
        returns (uint16 sellerBps, uint16 buyerBps, bool anyFault)
    {
        Aggregate memory a = _aggregateLive(agentId, _enabledSlotsMask, GasMode.VIEW);
        (sellerBps, buyerBps) = _multipliers(a);
        anyFault = a.fault;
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

    /// @notice Bit `i` is set while slot `i` holds an enabled module, the ones a settlement asks.
    function enabledSlotsMask() external view returns (uint16) {
        return _enabledSlotsMask;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDIT WINDOW
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedVerificationRegistry
    function claimableAt(uint256 epoch) public view override returns (bool) {
        return epoch < finalizedEpochBound();
    }

    /// @inheritdoc IAntseedVerificationRegistry
    /// @dev The previous epoch stays open while its audit window runs; never below the recorded floor.
    function finalizedEpochBound() public view override returns (uint256) {
        uint256 nowEpoch = currentEpoch();
        uint256 grace = graceSeconds;
        uint256 bound =
            grace != 0 && nowEpoch != 0 && block.timestamp < epochStartTime(nowEpoch) + grace ? nowEpoch - 1 : nowEpoch;
        uint256 floor = highestFinalizedEpochPlusOne;
        return floor > bound ? floor : bound;
    }

    /// @inheritdoc IAntseedVerificationRegistry
    function isAuditWindowOpen(uint256 auditedEpoch) external view override returns (bool) {
        uint256 nowEpoch = currentEpoch();
        if (auditedEpoch == nowEpoch) return true;
        uint256 grace = graceSeconds;
        return grace != 0 && nowEpoch != 0 && auditedEpoch == nowEpoch - 1
            && block.timestamp < epochStartTime(nowEpoch) + grace && !claimableAt(auditedEpoch);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Records what is final now, so a longer window never reopens it.
    function _raiseFinalizedFloor() private {
        uint256 bound = finalizedEpochBound();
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

    /// @dev The enabled-slots mask with `slotIdx` enabled or not.
    function _maskWith(uint8 slotIdx, bool enabled) private view returns (uint16) {
        uint16 bit = uint16(1) << slotIdx;
        return enabled ? _enabledSlotsMask | bit : _enabledSlotsMask & ~bit;
    }

    /// @dev Reverts when the stipends of the slots in `mask` add up to more than `MAX_TOTAL_MODULE_GAS`.
    function _checkModuleGasBudget(uint16 mask, uint32 gasLimit) private pure {
        uint256 enabledCount;
        for (uint256 m = mask; m != 0; m &= m - 1) {
            ++enabledCount;
        }
        if (enabledCount * uint256(gasLimit) > MAX_TOTAL_MODULE_GAS) revert InvalidValue();
    }

    /// @dev The seller's agent id; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try sellerPools.agentIdForSeller(seller) returns (uint256 agentId) {
            return agentId;
        } catch {
            return 0;
        }
    }

    function _settlementMultipliers(uint256 agentId) private view returns (uint16, uint16) {
        uint256 mask = _enabledSlotsMask;
        if (mask == 0) return (uint16(BPS), uint16(BPS));
        return _multipliers(_aggregateLive(agentId, mask, GasMode.STRICT_CONSUME));
    }

    /// @param mask The slots to ask, every one of them enabled.
    function _aggregateLive(uint256 agentId, uint256 mask, GasMode gasMode) private view returns (Aggregate memory a) {
        a.sellerCap = BPS;
        a.buyerCap = BPS;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                ModuleSlot memory slot = _slots[i];
                (bool ok, uint256[5] memory e) = _liveEffect(slot.module, agentId, gasMode);
                if (ok) _fold(a, slot, e);
            }
            mask >>= 1;
        }
        // Bonuses were summed raw; a fault turns them all off.
        uint256 maxTotal = a.fault ? 0 : maxTotalBonusBps;
        a.sellerBonus = _min(a.sellerBonus, maxTotal);
        a.buyerBonus = _min(a.buyerBonus, maxTotal);
    }

    /// @dev Folds one slot's effect into `a`, clamped to the slot's guardrails.
    function _fold(Aggregate memory a, ModuleSlot memory slot, uint256[5] memory e) private pure {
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
    ///      poison band.
    function _liveEffect(address module, uint256 agentId, GasMode gasMode)
        private
        view
        returns (bool ok, uint256[5] memory e)
    {
        bytes memory data = abi.encodeCall(IVerificationModule.liveEffect, (agentId));
        uint256 gasLimit = moduleCallGasLimit;
        // The callee gets at most 63/64 of the gas left; demand enough that it gets its full stipend.
        if (gasMode == GasMode.STRICT_CONSUME && gasleft() < gasLimit + gasLimit / 63 + 10_000) {
            assembly ("memory-safe") {
                invalid()
            }
        }
        bool success;
        uint256 size;
        assembly ("memory-safe") {
            success := staticcall(gasLimit, module, add(data, 0x20), mload(data), e, EFFECT_BYTES)
            size := returndatasize()
        }
        ok = success && size >= EFFECT_BYTES;
    }

    /// @dev Enforces `buyer <= seller` so no combination of module guardrails or asymmetric penalty
    ///      shares can inflate buyer points above seller points on a settlement.
    function _multipliers(Aggregate memory a) private pure returns (uint16, uint16) {
        uint256 seller = (a.sellerCap * (BPS + a.sellerBonus)) / BPS;
        uint256 buyer = (a.buyerCap * (BPS + a.buyerBonus)) / BPS;
        if (buyer > seller) buyer = seller;
        return (uint16(seller), uint16(buyer));
    }

    function _clampCap(uint256 cap, uint256 minCap) private pure returns (uint256) {
        if (cap > BPS) return BPS;
        return cap < minCap ? minCap : cap;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
