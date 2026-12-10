// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IAntseedVerificationPolicy } from "../../interfaces/IAntseedVerificationPolicy.sol";

/// @notice A verification module with settable raw effects and failure modes. `liveEffect` returns
///         five raw words, so it can return values no honest `Effect` could hold.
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
    uint256 public liveCalls;

    constructor() {
        _live = [uint256(10_000), 10_000, 10_000, 0, 0];
        _epoch = [uint256(10_000), 10_000, 10_000, 0, 0];
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setLive(uint256 sellerCap, uint256 captiveCap, uint256 buyerCap, uint256 bonus, uint256 flags) external {
        _live = [sellerCap, captiveCap, buyerCap, bonus, flags];
    }

    function setEpoch(uint256 sellerCap) external {
        _epoch[0] = sellerCap;
    }

    function setDisqualifies(bool value) external {
        disqualifies = value;
    }

    function mark(IAntseedVerificationPolicy policy, uint256 agentId) external {
        policy.markActive(agentId);
    }

    function penalize(IAntseedVerificationPolicy policy, uint256 epoch, uint256 agentId) external {
        policy.markPenalized(epoch, agentId);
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
                mstore(64, 10000)
                mstore(96, 0)
                mstore(128, 0)
                return(0, 100000)
            }
        }
        return (_live[0], _live[1], _live[2], _live[3], _live[4]);
    }

    function epochEffect(uint256, uint256) external view returns (uint256, uint256, uint256, uint256, uint256) {
        return (_epoch[0], _epoch[1], _epoch[2], _epoch[3], _epoch[4]);
    }

    function disqualifiesStandingAt(uint256, uint256) external view returns (bool) {
        return disqualifies;
    }
}
