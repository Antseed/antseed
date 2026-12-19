// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";

/// @notice A verification module with settable effects and failure modes for tests.
contract MockVerificationModule is IVerificationModule {
    enum Mode {
        NORMAL,
        REVERT,
        SHORT_RETURN
    }

    Mode public mode;
    Effect private _live;

    constructor() {
        _live = Effect(10_000, 10_000, 0, 0, 0);
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    /// @notice A symmetric bonus: the seller and buyers get `bonus`.
    function setLive(uint16 sellerCap, uint16 buyerCap, uint16 bonus, uint8 flags) external {
        _live = Effect(sellerCap, buyerCap, bonus, bonus, flags);
    }

    function setLiveSplit(uint16 sellerCap, uint16 buyerCap, uint16 sellerBonus, uint16 buyerBonus, uint8 flags)
        external
    {
        _live = Effect(sellerCap, buyerCap, sellerBonus, buyerBonus, flags);
    }

    function liveEffect(uint256) external view override returns (Effect memory) {
        Mode m = mode;
        if (m == Mode.REVERT) revert("module down");
        if (m == Mode.SHORT_RETURN) {
            assembly {
                mstore(0, 0)
                return(0, 64)
            }
        }
        return _live;
    }
}
