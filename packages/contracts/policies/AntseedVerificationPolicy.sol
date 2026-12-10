// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IAntseedPointsModifier } from "../interfaces/IAntseedPointsModifier.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedUsageAccounting } from "../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedVerificationResultsV2 } from "../interfaces/IAntseedVerificationResultsV2.sol";

interface IAntseedVerificationPolicySellerPoolsSource {
    function sellerPools() external view returns (IAntseedSellerPools);
}

/// @notice One points modifier for every verification method: model verdicts (KBF) and seller
///         activity verdicts, read from the results ledger with one call per settlement.
///
///         A buyer is diversified when it has earlier weighted points with other agents (read before
///         this settlement is accounted), captive otherwise.
///
///         Fault (a live KBF DIFF while `kbfActive`, or a live activity BAD while `activityActive`):
///         every bonus is off. The KBF penalty is `min(10,000, diff^2 * kbfPenaltyBps)`. The seller
///         loses it plus the activity penalty (or goes to zero on a severe activity BAD); a captive
///         buyer the same with the captive penalty; a diversified buyer only
///         `diversifiedBuyerKbfPenaltyShareBps` of the KBF penalty and never an activity penalty.
///
///         Clean: the KBF bonus is `min(same * kbfBonusBps, kbfMaxBonusBps)` and the activity bonus
///         the ledger's GOOD bonus; together at most `maxTotalBonusBps`, added (never multiplied). A
///         diversified buyer and its seller both get the combined bonus. A captive buyer gets none,
///         and its seller gets the KBF bonus only when `gateKbfBonusOnExternalBuyer` is off.
///
///         `activityActive` starts off (shadow mode): activity verdicts change nothing until switched on.
/// @dev A reverting points modifier zeroes every settlement in the registry chain, so every external
///      read falls back to returning points unchanged.
contract AntseedVerificationPolicy is IAntseedPointsModifier, Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint16 public constant MAX_BONUS_BPS = 5_000;

    IAntseedVerificationResultsV2 public immutable results;
    IAntseedUsageAccounting public immutable usageAccounting;

    bool public kbfActive = true;
    bool public activityActive;
    uint16 public kbfBonusBps = 200;
    uint16 public kbfMaxBonusBps = 2_000;
    uint16 public maxTotalBonusBps = 3_000;
    uint16 public kbfPenaltyBps = 400;
    bool public gateKbfBonusOnExternalBuyer = true;
    uint16 public diversifiedBuyerKbfPenaltyShareBps;

    event ActiveSet(bool kbfActive, bool activityActive);
    event KbfParamsSet(uint16 bonusBps, uint16 maxBonusBps, uint16 penaltyBps);
    event BonusLimitsSet(uint16 maxTotalBonusBps, bool gateKbfBonusOnExternalBuyer);
    event DiversifiedBuyerKbfPenaltyShareSet(uint16 shareBps);

    error InvalidAddress();
    error InvalidValue();

    constructor(address results_, address usageAccounting_, address initialOwner) Ownable(initialOwner) {
        if (results_.code.length == 0 || usageAccounting_.code.length == 0) revert InvalidAddress();
        results = IAntseedVerificationResultsV2(results_);
        usageAccounting = IAntseedUsageAccounting(usageAccounting_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setActive(bool kbfActive_, bool activityActive_) external onlyOwner {
        kbfActive = kbfActive_;
        activityActive = activityActive_;
        emit ActiveSet(kbfActive_, activityActive_);
    }

    function setKbfParams(uint16 bonusBps, uint16 maxBonusBps, uint16 penaltyBps) external onlyOwner {
        if (maxBonusBps > MAX_BONUS_BPS || bonusBps > maxBonusBps || penaltyBps > BPS) revert InvalidValue();
        kbfBonusBps = bonusBps;
        kbfMaxBonusBps = maxBonusBps;
        kbfPenaltyBps = penaltyBps;
        emit KbfParamsSet(bonusBps, maxBonusBps, penaltyBps);
    }

    function setBonusLimits(uint16 maxTotalBonusBps_, bool gateKbfBonusOnExternalBuyer_) external onlyOwner {
        if (maxTotalBonusBps_ > MAX_BONUS_BPS) revert InvalidValue();
        maxTotalBonusBps = maxTotalBonusBps_;
        gateKbfBonusOnExternalBuyer = gateKbfBonusOnExternalBuyer_;
        emit BonusLimitsSet(maxTotalBonusBps_, gateKbfBonusOnExternalBuyer_);
    }

    function setDiversifiedBuyerKbfPenaltyShareBps(uint16 shareBps) external onlyOwner {
        if (shareBps > BPS) revert InvalidValue();
        diversifiedBuyerKbfPenaltyShareBps = shareBps;
        emit DiversifiedBuyerKbfPenaltyShareSet(shareBps);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        POINTS
    // ═══════════════════════════════════════════════════════════════════

    function points(bytes32, address buyer, address seller, uint256 sellerPoints, uint256 buyerPoints)
        external
        view
        returns (uint256 adjustedSellerPoints, uint256 adjustedBuyerPoints)
    {
        if (sellerPoints == 0 && buyerPoints == 0) return (sellerPoints, buyerPoints);
        bool kbf = kbfActive;
        bool activity = activityActive;
        if (!kbf && !activity) return (sellerPoints, buyerPoints);
        uint256 agentId = _agentId(seller);
        if (agentId == 0) return (sellerPoints, buyerPoints);
        IAntseedVerificationResultsV2.VerificationAssessment memory a;
        try results.verificationAssessment(agentId) returns (
            IAntseedVerificationResultsV2.VerificationAssessment memory assessment
        ) {
            a = assessment;
        } catch {
            return (sellerPoints, buyerPoints);
        }
        if (!_matters(a, kbf, activity)) return (sellerPoints, buyerPoints);
        (bool ok, bool external_) = _buyerHasExternalSpend(buyer, agentId);
        if (!ok) return (sellerPoints, buyerPoints);
        (uint256 sellerBps, uint256 buyerBps) = _multipliers(a, external_, kbf, activity);
        return (Math.mulDiv(sellerPoints, sellerBps, BPS), Math.mulDiv(buyerPoints, buyerBps, BPS));
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    /// @notice The multipliers settlements with `agentId` get now, in bps: for its seller with a
    ///         diversified and with a captive buyer, and for those buyers. 10,000 each when unreadable.
    function agentMultipliers(uint256 agentId)
        external
        view
        returns (uint16 sellerOnDiversifiedBps, uint16 sellerOnCaptiveBps, uint16 diversifiedBuyerBps, uint16 captiveBuyerBps)
    {
        IAntseedVerificationResultsV2.VerificationAssessment memory a;
        try results.verificationAssessment(agentId) returns (
            IAntseedVerificationResultsV2.VerificationAssessment memory assessment
        ) {
            a = assessment;
        } catch { }
        bool kbf = kbfActive;
        bool activity = activityActive;
        (uint256 s1, uint256 b1) = _multipliers(a, true, kbf, activity);
        (uint256 s2, uint256 b2) = _multipliers(a, false, kbf, activity);
        return (uint16(s1), uint16(s2), uint16(b1), uint16(b2));
    }

    /// @notice Whether `buyer` has earlier weighted points with agents other than `agentId`.
    function buyerHasExternalSpend(address buyer, uint256 agentId) external view returns (bool) {
        (, bool external_) = _buyerHasExternalSpend(buyer, agentId);
        return external_;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Whether any field the active scopes read is set.
    function _matters(IAntseedVerificationResultsV2.VerificationAssessment memory a, bool kbf, bool activity)
        private
        pure
        returns (bool)
    {
        if (kbf && (a.modelSame != 0 || a.modelDiff != 0)) return true;
        return activity
            && (a.hasActivityBad || a.zeroesSeller || a.zeroesCaptiveBuyer || a.sellerPenaltyBps != 0
                || a.captivePenaltyBps != 0 || a.activityGoodBonusBps != 0);
    }

    function _multipliers(
        IAntseedVerificationResultsV2.VerificationAssessment memory a,
        bool external_,
        bool kbf,
        bool activity
    ) private view returns (uint256 sellerBps, uint256 buyerBps) {
        bool fault = (kbf && a.modelDiff != 0) || (activity && a.hasActivityBad);
        if (fault) {
            uint256 kbfPenalty = kbf ? Math.min(BPS, uint256(a.modelDiff) * a.modelDiff * kbfPenaltyBps) : 0;
            sellerBps = (activity && a.zeroesSeller)
                ? 0
                : Math.saturatingSub(BPS, kbfPenalty + (activity ? a.sellerPenaltyBps : 0));
            if (external_) {
                buyerBps = Math.saturatingSub(BPS, (kbfPenalty * diversifiedBuyerKbfPenaltyShareBps) / BPS);
            } else {
                buyerBps = (activity && a.zeroesCaptiveBuyer)
                    ? 0
                    : Math.saturatingSub(BPS, kbfPenalty + (activity ? a.captivePenaltyBps : 0));
            }
            return (sellerBps, buyerBps);
        }
        uint256 kbfBonus = kbf ? Math.min(uint256(a.modelSame) * kbfBonusBps, kbfMaxBonusBps) : 0;
        if (!external_) {
            return (gateKbfBonusOnExternalBuyer ? BPS : BPS + Math.min(kbfBonus, maxTotalBonusBps), BPS);
        }
        uint256 activityBonus = activity ? a.activityGoodBonusBps : 0;
        uint256 combined = Math.min(maxTotalBonusBps, kbfBonus + activityBonus);
        return (BPS + combined, BPS + combined);
    }

    function _buyerHasExternalSpend(address buyer, uint256 agentId) private view returns (bool ok, bool external_) {
        try usageAccounting.buyerUsageTotal(buyer) returns (IAntseedUsageAccounting.BuyerUsage memory total) {
            try usageAccounting.buyerAgentUsageTotal(buyer, agentId) returns (
                IAntseedUsageAccounting.BuyerUsage memory withAgent
            ) {
                return (true, total.weightedPoints > withAgent.weightedPoints);
            } catch {
                return (false, false);
            }
        } catch {
            return (false, false);
        }
    }

    /// @dev The seller's agent id; 0 when unknown or unreadable.
    function _agentId(address seller) private view returns (uint256) {
        try IAntseedVerificationPolicySellerPoolsSource(address(usageAccounting)).sellerPools() returns (
            IAntseedSellerPools pools
        ) {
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
}
