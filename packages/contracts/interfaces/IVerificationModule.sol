// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One verification method (KBF, canary probes, captive base, established buyers...). It
///         owns its own verdicts and tells `AntseedVerificationPolicy` what they mean for an agent's
///         points, as one `Effect`. The policy clamps every effect to the module's guardrails.
interface IVerificationModule {
    /// @param sellerCapBps Seller multiplier, 10,000 neutral, 0 zeroes the seller. An untrusted
    ///        (captive) buyer shares it.
    /// @param buyerCapBps Multiplier of a fully trusted buyer; a partly trusted one gets a blend of
    ///        the two caps (see `IBuyerTrustModule`).
    /// @param sellerBonusBps Seller bonus on trusted traffic, added across modules.
    /// @param buyerBonusBps Trusted buyer bonus, added across modules.
    /// @param flags `VerificationEffects.FLAG_FAULT` turns off every module's bonus;
    ///        `FLAG_NO_STANDING` says the verdict also costs good standing and `FLAG_PROBATION` that it
    ///        put the agent on the policy's shared probation (both informational).
    struct Effect {
        uint16 sellerCapBps;
        uint16 buyerCapBps;
        uint16 sellerBonusBps;
        uint16 buyerBonusBps;
        uint8 flags;
    }

    /// @notice The effect on settlements of `agentId` in the current epoch.
    function liveEffect(uint256 agentId) external view returns (Effect memory);

    /// @notice The effect on `agentId`'s reward for `epoch`, from verdicts about `epoch` itself. It
    ///         never changes once `policy.claimableAt(epoch)` is true.
    function epochEffect(uint256 agentId, uint256 epoch) external view returns (Effect memory);

    /// @notice Whether this module costs `agentId` good standing in `epoch`. Reads only verdicts
    ///         about epochs before `epoch`.
    function disqualifiesStandingAt(uint256 agentId, uint256 epoch) external view returns (bool);
}

/// @notice Constants and constructors every verification module uses for its effects.
library VerificationEffects {
    uint16 internal constant BPS = 10_000;
    uint8 internal constant FLAG_FAULT = 1 << 0;
    uint8 internal constant FLAG_NO_STANDING = 1 << 1;
    uint8 internal constant FLAG_PROBATION = 1 << 2;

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
