// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationRegistry } from "../../interfaces/IAntseedVerificationRegistry.sol";

/// @notice A verification module with settable raw effects and failure modes. `liveEffect` returns
///         six raw words, so it can return values no honest `Effect` could hold.
contract MockVerificationModule {
    enum Mode {
        NORMAL,
        REVERT,
        BURN_GAS,
        SHORT_RETURN,
        HUGE_RETURN
    }

    Mode public mode;
    uint256[5] private _live;
    uint256[5] private _epoch;
    bool public disqualifies;
    mapping(uint256 epoch => bool disqualified) public disqualifiedAt;
    bool public epochReverts;
    uint256 public liveCalls;

    constructor() {
        _live = [uint256(10_000), 10_000, 0, 0, 0];
        _epoch = [uint256(10_000), 10_000, 0, 0, 0];
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    /// @notice A symmetric bonus: the seller and buyers get `bonus`.
    function setLive(uint256 sellerCap, uint256 buyerCap, uint256 bonus, uint256 flags) external {
        _live = [sellerCap, buyerCap, bonus, bonus, flags];
    }

    function setLiveSplit(uint256 sellerCap, uint256 buyerCap, uint256 sellerBonus, uint256 buyerBonus, uint256 flags)
        external
    {
        _live = [sellerCap, buyerCap, sellerBonus, buyerBonus, flags];
    }

    function setEpoch(uint256 sellerCap) external {
        _epoch[0] = sellerCap;
    }

    function setEpochReverts(bool value) external {
        epochReverts = value;
    }

    function setDisqualifies(bool value) external {
        disqualifies = value;
    }

    function mark(IAntseedVerificationRegistry verificationRegistry, uint256 agentId) external {
        verificationRegistry.markActive(agentId);
    }

    /// @notice Disqualifies standing in `epoch` only (for every agent).
    function setDisqualifiedAt(uint256 epoch, bool value) external {
        disqualifiedAt[epoch] = value;
    }

    function liveEffect(uint256) external view returns (uint256, uint256, uint256, uint256, uint256) {
        Mode m = mode;
        if (m == Mode.REVERT) revert("module down");
        if (m == Mode.BURN_GAS) {
            // Runs until the call is out of gas.
            assembly {
                for { } 1 { } { mstore(0, keccak256(0, 32)) }
            }
        }
        if (m == Mode.SHORT_RETURN) {
            assembly {
                mstore(0, 0)
                return(0, 64)
            }
        }
        if (m == Mode.HUGE_RETURN) {
            // A neutral effect followed by about 100 kB of padding.
            assembly {
                mstore(0, 10000)
                mstore(32, 10000)
                mstore(64, 0)
                mstore(96, 0)
                mstore(128, 0)
                return(0, 100000)
            }
        }
        return (_live[0], _live[1], _live[2], _live[3], _live[4]);
    }

    function epochEffect(uint256, uint256) external view returns (uint256, uint256, uint256, uint256, uint256) {
        if (epochReverts) revert("history down");
        return (_epoch[0], _epoch[1], _epoch[2], _epoch[3], _epoch[4]);
    }

    function disqualifiesStandingAt(uint256, uint256 epoch) external view returns (bool) {
        return disqualifies || disqualifiedAt[epoch];
    }
}
