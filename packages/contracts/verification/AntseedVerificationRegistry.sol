// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedEpochSchedule } from "../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRegistry } from "../interfaces/IAntseedVerificationRegistry.sol";
import { IVerificationModule, VerificationEffects } from "../interfaces/IVerificationModule.sol";

/// @notice Minimal view of `AntseedUsageAccounting` for following its active `sellerPools` contract.
interface IAntseedSellerPoolsSource {
    function sellerPools() external view returns (IAntseedSellerPools);
}

/// @notice The hub of every verification method. It holds no verdicts: each method is an
///         `IVerificationModule` in one of 16 slots and owns its verdicts. This contract combines
///         their effects within per-slot guardrails into seller and buyer multipliers, applies them to
///         settlements as a points modifier, and gives modules the shared epoch clock. Verdicts act only
///         on settlements from the moment they land: points already recorded and rewards already earned
///         never change.
///
///         Points: registered on `AntseedPointsPolicyRegistry`, `points` scales each settlement's
///         seller and buyer points by the agent's multipliers. It starts off (`policyActive`, shadow
///         mode): points pass unchanged while `agentMultipliers` already shows what would apply.
///
///         Multipliers: every enabled module is asked directly for its live effect on the agent, and
///         every effect is clamped to its slot's guardrails. Modules are owner-registered and trusted;
///         if an enabled module reverts, multiplier reads and `points` revert rather than skipping it
///         (on settlement, `AntseedUsageAccounting` catches policy reverts, records zero points, and
///         lets USDC settlement complete). With no enabled module this costs one storage read. Seller
///         caps and buyer caps multiply separately; seller and buyer bonuses add up separately, each to
///         `maxTotalBonusBps`; an allowed fault turns every bonus off. The seller gets
///         `sellerCap * (1 + sellerBonus)` and the buyer `buyerCap * (1 + buyerBonus)`, never more than
///         the seller.
///
///         Epochs: audits only ever target `currentEpoch()`. An epoch closes the second the next one
///         starts; no module records anything about it after that.
contract AntseedVerificationRegistry is IAntseedVerificationRegistry, IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_MODULES = 16;
    uint16 public constant MAX_GOOD_BONUS_BPS = 10_000;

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
    /// @notice Usage accounting contract whose active `sellerPools()` maps sellers to agent ids.
    IAntseedSellerPoolsSource public immutable usageAccounting;

    // One storage slot: every setting the settlement path reads.
    bool public override policyActive;
    /// @dev Bit `i` is set while slot `i` holds an enabled module.
    uint16 private _enabledSlotsMask;
    uint16 public maxTotalBonusBps = 10_000;

    ModuleSlot[16] private _slots;
    mapping(address module => uint8 slotPlusOne) public moduleSlotPlusOne;

    event PolicyActiveSet(bool active);
    event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps);
    event ModuleConfigured(uint8 indexed slotIdx, address indexed module, ModuleSlot slot);
    event ModuleRemoved(uint8 indexed slotIdx, address indexed module);

    error InvalidAddress();
    error InvalidValue();
    error InvalidSlot();
    error ModuleInOtherSlot();

    constructor(address emissionsGate_, address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (emissionsGate_.code.length == 0 || usageAccounting_.code.length == 0) revert InvalidAddress();
        if (address(IAntseedSellerPoolsSource(usageAccounting_).sellerPools()).code.length == 0) {
            revert InvalidAddress();
        }
        uint256 duration = IAntseedEpochSchedule(emissionsGate_).epochDuration();
        if (duration == 0) revert InvalidValue();
        _gate = IAntseedEpochSchedule(emissionsGate_);
        genesis = IAntseedEpochSchedule(emissionsGate_).genesis();
        epochDuration = duration;
        usageAccounting = IAntseedSellerPoolsSource(usageAccounting_);
    }

    /// @notice The active seller-pools contract from usage accounting.
    function sellerPools() external view returns (IAntseedSellerPools) {
        return usageAccounting.sellerPools();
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
        _enabledSlotsMask = _maskWith(slotIdx, guardrails.enabled);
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
        slot.enabled = enabled;
        _enabledSlotsMask = _maskWith(slotIdx, enabled);
        emit ModuleConfigured(slotIdx, slot.module, slot);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POINTS AND MULTIPLIERS
    // ═══════════════════════════════════════════════════════════════════

    /// @inheritdoc IAntseedPointsModifier
    /// @dev Calls every enabled module directly. If any enabled module reverts, this call reverts;
    ///      `AntseedUsageAccounting` catches policy reverts so USDC settlement still completes with zero
    ///      points recorded.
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
        uint256 mask = _enabledSlotsMask;
        if (mask == 0) return (uint16(BPS), uint16(BPS), false);
        Aggregate memory a = _aggregateLive(agentId, mask);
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
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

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

    /// @dev The seller's agent id from usage accounting's current sellerPools; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try usageAccounting.sellerPools() returns (IAntseedSellerPools pools) {
            if (address(pools).code.length == 0) return 0;
            try pools.agentIdForSeller(seller) returns (uint256 agentId) {
                return agentId;
            } catch {
                return 0;
            }
        } catch {
            return 0;
        }
    }

    function _settlementMultipliers(uint256 agentId) private view returns (uint16, uint16) {
        uint256 mask = _enabledSlotsMask;
        if (mask == 0) return (uint16(BPS), uint16(BPS));
        return _multipliers(_aggregateLive(agentId, mask));
    }

    /// @param mask The slots to ask, every one of them enabled.
    function _aggregateLive(uint256 agentId, uint256 mask) private view returns (Aggregate memory a) {
        a.sellerCap = BPS;
        a.buyerCap = BPS;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                ModuleSlot memory slot = _slots[i];
                _fold(a, slot, IVerificationModule(slot.module).liveEffect(agentId));
            }
            mask >>= 1;
        }
        // Bonuses were summed raw; a fault turns them all off.
        uint256 maxTotal = a.fault ? 0 : maxTotalBonusBps;
        a.sellerBonus = _min(a.sellerBonus, maxTotal);
        a.buyerBonus = _min(a.buyerBonus, maxTotal);
    }

    /// @dev Folds one slot's effect into `a`, clamped to the slot's guardrails.
    function _fold(Aggregate memory a, ModuleSlot memory slot, IVerificationModule.Effect memory e) private pure {
        a.sellerCap = (a.sellerCap * _clampCap(e.sellerCapBps, slot.minSellerCapBps)) / BPS;
        a.buyerCap = (a.buyerCap * _clampCap(e.buyerCapBps, slot.minBuyerCapBps)) / BPS;
        a.sellerBonus += _min(e.sellerBonusBps, slot.maxSellerBonusBps);
        a.buyerBonus += _min(e.buyerBonusBps, slot.maxBuyerBonusBps);
        if (slot.canRevokeBonuses && e.flags & VerificationEffects.FLAG_FAULT != 0) a.fault = true;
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
