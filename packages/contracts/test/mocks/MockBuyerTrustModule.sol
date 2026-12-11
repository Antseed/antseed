// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A buyer trust module that returns a set score, or misbehaves on purpose.
contract MockBuyerTrustModule {
    enum Mode {
        NORMAL,
        REVERT,
        BURN_GAS,
        SHORT_RETURN
    }

    Mode public mode;
    uint256 public trust = 10_000;
    /// @notice Settlements above this many points get no trust, so tests see what the policy passes.
    uint256 public maxSettlementPoints = type(uint256).max;

    function setTrust(uint256 trust_) external {
        trust = trust_;
    }

    function setMaxSettlementPoints(uint256 points) external {
        maxSettlementPoints = points;
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function buyerTrustBps(address, uint256, uint256 settlementPoints) external view returns (uint256) {
        Mode m = mode;
        if (m == Mode.REVERT) revert("trust down");
        if (m == Mode.BURN_GAS) {
            assembly {
                for { } 1 { } { mstore(0, keccak256(0, 32)) }
            }
        }
        if (m == Mode.SHORT_RETURN) {
            assembly {
                mstore(0, 0)
                return(0, 16)
            }
        }
        return settlementPoints > maxSettlementPoints ? 0 : trust;
    }
}
