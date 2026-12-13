// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One verification method (KBF, captive base, TEE attestation, billing...). It owns its own
///         verdicts and tells `AntseedVerificationRegistry` what they mean for an agent's points, as
///         one `Effect`. The verification registry clamps every effect to the module's guardrails.
interface IVerificationModule {
    /// @param sellerCapBps Seller multiplier, 10,000 neutral, 0 zeroes the seller.
    /// @param buyerCapBps Buyer multiplier, 10,000 neutral, 0 zeroes the buyer.
    /// @param sellerBonusBps Seller bonus, added across modules.
    /// @param buyerBonusBps Buyer bonus, added across modules.
    /// @param flags `VerificationEffects.FLAG_FAULT` turns off every module's bonus.
    struct Effect {
        uint16 sellerCapBps;
        uint16 buyerCapBps;
        uint16 sellerBonusBps;
        uint16 buyerBonusBps;
        uint8 flags;
    }

    /// @notice The effect on settlements of `agentId` in the current epoch.
    /// @dev Settlements ask a module only about agents whose active bit it holds, and anyone may
    ///      clear that bit (`pruneInactive`) while this returns neutral. So once a module's effect on
    ///      an agent is neutral it must stay neutral until the module calls `markActive(agentId)`
    ///      again. An effect that turns non-neutral later on its own (a penalty with a delayed
    ///      start, say) is skipped by settlements until someone calls `syncActive`.
    function liveEffect(uint256 agentId) external view returns (Effect memory);
}

/// @notice Constants and constructors every verification module uses for its effects.
library VerificationEffects {
    uint16 internal constant BPS = 10_000;
    uint8 internal constant FLAG_FAULT = 1 << 0;

    function neutral() internal pure returns (IVerificationModule.Effect memory) {
        return IVerificationModule.Effect(BPS, BPS, 0, 0, 0);
    }

    function bonus(uint16 sellerBonusBps, uint16 buyerBonusBps)
        internal
        pure
        returns (IVerificationModule.Effect memory)
    {
        return IVerificationModule.Effect(BPS, BPS, sellerBonusBps, buyerBonusBps, 0);
    }

    function symmetricBonus(uint16 bonusBps) internal pure returns (IVerificationModule.Effect memory) {
        return IVerificationModule.Effect(BPS, BPS, bonusBps, bonusBps, 0);
    }

    function fault(uint16 sellerCapBps, uint16 buyerCapBps, uint8 flags)
        internal
        pure
        returns (IVerificationModule.Effect memory)
    {
        return IVerificationModule.Effect(sellerCapBps, buyerCapBps, 0, 0, flags | FLAG_FAULT);
    }
}
