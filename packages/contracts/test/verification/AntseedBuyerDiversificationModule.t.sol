// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { AntseedBuyerDiversificationModule } from "../../verification/AntseedBuyerDiversificationModule.sol";
import { MockActivityAccounting } from "../mocks/MockActivity.sol";

contract AntseedBuyerDiversificationModuleTest is Test {
    uint256 private constant BPS = 10_000;
    uint256 private constant AGENT = 7;
    uint256 private constant OTHER = 99;
    uint256 private constant WHALE = 4_242;

    MockActivityAccounting private accounting;
    AntseedBuyerDiversificationModule private trust;
    uint160 private nextBuyer = 0xB000;

    function setUp() public {
        accounting = new MockActivityAccounting();
        trust = new AntseedBuyerDiversificationModule(address(accounting), address(this));
    }

    /// @dev A buyer with `withAgent` raw points at the agent and `outside` at another one.
    function _buyer(uint256 withAgent, uint256 outside) private returns (address buyer) {
        buyer = address(++nextBuyer);
        if (withAgent != 0) accounting.addBuyerUsage(buyer, AGENT, withAgent, withAgent);
        if (outside != 0) accounting.addBuyerUsage(buyer, OTHER, outside, outside);
    }

    function _trust(address buyer) private view returns (uint256) {
        return trust.buyerTrustBps(buyer, AGENT, 0);
    }

    function test_defaultsAndParams() public {
        assertEq(trust.minExternalBps(), 1_000);
        assertEq(trust.fullExternalBps(), 1_000);
        assertEq(address(trust.usageAccounting()), address(accounting));
        vm.expectRevert(AntseedBuyerDiversificationModule.InvalidValue.selector);
        trust.setParams(2_000, 1_000);
        vm.expectRevert(AntseedBuyerDiversificationModule.InvalidValue.selector);
        trust.setParams(0, 10_001);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        trust.setParams(0, 2_000);
        trust.setParams(0, 2_000);
        assertEq(trust.minExternalBps(), 0);
        assertEq(trust.fullExternalBps(), 2_000);
        vm.expectRevert(AntseedBuyerDiversificationModule.InvalidAddress.selector);
        new AntseedBuyerDiversificationModule(address(0x1234), address(this));
    }

    function test_binary() public {
        assertEq(_trust(_buyer(900, 100)), BPS, "exactly 10% outside");
        assertEq(_trust(_buyer(901, 100)), 0, "just under 10%");
        assertEq(_trust(_buyer(1e18, 1)), 0, "dust outside");
    }

    function test_smoothRamp() public {
        trust.setParams(0, 2_000);
        assertEq(_trust(_buyer(1_000, 0)), 0);
        assertEq(_trust(_buyer(900, 100)), 5_000, "10% of a 0..20% ramp");
        assertEq(_trust(_buyer(800, 200)), BPS);
        assertEq(_trust(_buyer(500, 500)), BPS);
        trust.setParams(1_000, 3_000);
        assertEq(_trust(_buyer(900, 100)), 0, "at the low end");
        assertEq(_trust(_buyer(800, 200)), 5_000);
        assertEq(_trust(_buyer(750, 250)), 7_500);
    }

    function test_zeroBoundsTrustAnyOutsideSpend() public {
        trust.setParams(0, 0);
        assertEq(_trust(_buyer(1e18, 1)), BPS, "any outside spend");
        assertEq(_trust(_buyer(1_000, 0)), 0, "none outside");
    }

    function test_noHistoryAndOnlyThisAgent() public {
        assertEq(_trust(address(0x4E3)), 0, "no history");
        assertEq(_trust(_buyer(1_000, 0)), 0, "every point with this agent");
    }

    /// @dev Option 3.5 (whale bypass): $3 at a whale pool (10M stake) beside $1,000 at a 25k seller is
    ///      ~54% outside in weighted points, but 0.3% in raw ones: untrusted. An indie buyer with
    ///      $1,000 across small sellers and $200 at a whale pool is trusted.
    function test_whaleBypass_rawPointsOnly() public {
        address bypass = address(0xB1A5);
        accounting.addBuyerUsage(bypass, AGENT, 1_000e6, 1_000e6);
        accounting.addBuyerUsage(bypass, WHALE, 3e6, 1_200e6);
        assertEq(_trust(bypass), 0);

        address indie = address(0x1D1E);
        accounting.addBuyerUsage(indie, AGENT, 400e6, 400e6);
        accounting.addBuyerUsage(indie, OTHER, 600e6, 600e6);
        accounting.addBuyerUsage(indie, WHALE, 200e6, 80_000e6);
        assertEq(_trust(indie), BPS);
    }

    function test_unreadableHistoryReverts() public {
        address buyer = _buyer(900, 100);
        accounting.setReverts(true);
        vm.expectRevert();
        trust.buyerTrustBps(buyer, AGENT, 0);
    }

    /// @dev N1: the settlement counts as spend with the agent. A fresh wallet with one raw point
    ///      elsewhere is trusted on its history alone, but not on a large first settlement.
    function test_n1_freshWalletWithDustOutsideIsNotTrustedOnALargeSettlement() public {
        address fresh = _buyer(0, 1);
        assertEq(trust.buyerTrustBps(fresh, AGENT, 0), BPS);
        assertEq(trust.buyerTrustBps(fresh, AGENT, 1_000_000e6), 0);
        address diversified = _buyer(900, 100);
        assertEq(trust.buyerTrustBps(diversified, AGENT, 0), BPS);
        assertEq(trust.buyerTrustBps(diversified, AGENT, 1), 0, "one more point here drops it under 10%");
        assertEq(trust.buyerTrustBps(diversified, AGENT, type(uint256).max), 0, "no overflow");
    }

    /// @dev T1: trust never exceeds 10,000 and never grows with the settlement's size.
    function testFuzz_trustNonIncreasingInSettlementPoints(
        uint256 withAgent,
        uint256 outside,
        uint256 smaller,
        uint256 larger,
        uint16 minBps,
        uint16 fullBps
    ) public {
        withAgent = bound(withAgent, 0, 1e30);
        outside = bound(outside, 0, 1e30);
        larger = bound(larger, 0, type(uint256).max);
        smaller = bound(smaller, 0, larger);
        fullBps = uint16(bound(fullBps, 0, BPS));
        minBps = uint16(bound(minBps, 0, fullBps));
        trust.setParams(minBps, fullBps);
        address buyer = _buyer(withAgent, outside);
        uint256 atSmaller = trust.buyerTrustBps(buyer, AGENT, smaller);
        uint256 atLarger = trust.buyerTrustBps(buyer, AGENT, larger);
        assertLe(atSmaller, BPS);
        assertLe(atLarger, atSmaller);
    }

    function testFuzz_trustIsMonotoneInOutsideShare(uint256 withAgent, uint256 outsideA, uint256 outsideB) public {
        withAgent = bound(withAgent, 1, 1e24);
        outsideA = bound(outsideA, 0, 1e24);
        outsideB = bound(outsideB, outsideA, 1e24);
        trust.setParams(500, 2_500);
        uint256 low = _trust(_buyer(withAgent, outsideA));
        uint256 high = _trust(_buyer(withAgent, outsideB));
        assertLe(low, high);
        assertLe(high, BPS);
    }
}
