// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { AntseedCaptiveBaseAudits } from "../../verification/AntseedCaptiveBaseAudits.sol";
import { AntseedEstablishedBuyersAudits } from "../../verification/AntseedEstablishedBuyersAudits.sol";
import { AntseedTeeAttestationAudits } from "../../verification/AntseedTeeAttestationAudits.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { StateAuditTestBase } from "./StateAuditTestBase.sol";

/// @notice The real captive-base, established-buyers and TEE modules behind the verification policy,
///         read through the points policy registry the way usage accounting reads it. Slot 0 stands in
///         for a model-audit DIFF (a fault with a seller cap).
contract AntseedVerificationModulesIntegrationTest is StateAuditTestBase {
    uint8 private constant FAULT_SLOT = 0;
    uint8 private constant CAPTIVE_SLOT = 2;
    uint8 private constant ESTABLISHED_SLOT = 3;
    uint8 private constant TEE_SLOT = 4;
    uint256 private constant RAW = 1_000_000;
    bytes32 private constant IMAGE = keccak256("example-seller-image");

    AntseedPointsPolicyRegistry private chain;
    AntseedCaptiveBaseAudits private captive;
    AntseedEstablishedBuyersAudits private established;
    AntseedTeeAttestationAudits private tee;
    MockVerificationModule private diffModule;
    MockERC8004Registry private identity;

    address private seller = address(0x5E11);
    address private sellerOwner = address(0x0A11);
    address private anyone = address(0xA11CE);
    address private diversifiedBuyer;
    address private captiveBuyer = address(0xC1);
    address[2] private teeAuditors = [address(0x7EE0), address(0x7EE1)];

    function setUp() public {
        _setUpStateAudits();
        identity = new MockERC8004Registry();
        vm.startPrank(sellerOwner);
        for (uint256 i; i < AGENT; ++i) {
            identity.register();
        }
        vm.stopPrank();
        pools.setSeller(seller, AGENT);

        captive = new AntseedCaptiveBaseAudits(
            address(registry), address(policy), address(accounting), address(deposits), address(this)
        );
        established = new AntseedEstablishedBuyersAudits(
            address(registry), address(policy), address(accounting), address(deposits), address(this)
        );
        tee = new AntseedTeeAttestationAudits(address(registry), address(policy), address(identity), address(this));
        diffModule = new MockVerificationModule();
        _registerModule(FAULT_SLOT, address(diffModule));
        _registerModule(CAPTIVE_SLOT, address(captive));
        _registerModule(ESTABLISHED_SLOT, address(established));
        AntseedVerificationPolicy.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minCaptiveBuyerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxBonusBps = 1_500;
        policy.setModule(TEE_SLOT, address(tee), g);
        policy.setPolicyActive(true);

        chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(policy));
        accounting.addBuyerWeighted(captiveBuyer, AGENT, 100);
        for (uint256 i; i < teeAuditors.length; ++i) {
            _addAuditor(teeAuditors[i], registry.ROLE_TEE_ATTESTATION());
        }
    }

    function _settle(address buyer) private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return chain.points(bytes32(0), buyer, seller, RAW);
    }

    function _attestFullStack() private {
        for (uint256 i; i < teeAuditors.length; ++i) {
            vm.prank(teeAuditors[i]);
            tee.submitTeeAttestation(
                NOW_EPOCH, AGENT, AntseedTeeAttestationAudits.TeeLevel.FULL_STACK, IMAGE, keccak256("bundle"), ""
            );
        }
    }

    /// @dev An established-buyers audit of AUDITED with one buyer at 80%: a 600 bps bonus.
    function _establishedAudit() private {
        accounting.setAgentEpochPoints(AUDITED, AGENT, 10_000e6);
        diversifiedBuyer =
            _diversifiedBuyer(AUDITED, AGENT, 8_000e6, 100, 50, 50, policy.epochStartTime(AUDITED) - 28 days);
        uint256[][] memory others = new uint256[][](1);
        others[0] = _othersAB();
        bytes32 subId = _stageAndWitness(established, anyone, AUDITED, AGENT, _one(diversifiedBuyer), others, 1);
        vm.prank(anyone);
        established.finalizeAudit(subId);
    }

    /// @dev Two fully captive audited epochs in a row: a moderate captive-base penalty on AUDITED.
    function _captivePenalty() private {
        for (uint256 e = AUDITED - 1; e <= AUDITED; ++e) {
            accounting.setAgentEpochPoints(e, AGENT, 1_200e6);
            address[] memory buyers = new address[](2);
            buyers[0] = _captiveBuyer(e, AGENT, 600e6, 0);
            buyers[1] = _captiveBuyer(e, AGENT, 600e6, 0);
            bytes32 subId = _stageAndWitness(captive, anyone, e, AGENT, buyers, _noOthers(2), 2);
            vm.prank(anyone);
            captive.finalizeAudit(subId);
        }
    }

    function test_cleanSellerSettlesRaw() public view {
        (uint256 s, uint256 b) = _settle(captiveBuyer);
        assertEq(s, RAW);
        assertEq(b, RAW);
    }

    function test_teeAndEstablishedBonusesStackForDiversifiedBuyersOnly() public {
        _establishedAudit();
        _attestFullStack();
        (uint256 s, uint256 b) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 11_600) / BPS, "TEE +10% and established +6%");
        assertEq(b, (RAW * 11_600) / BPS);
        (s, b) = _settle(captiveBuyer);
        assertEq(s, RAW, "no TEE bonus on a captive buyer's spend");
        assertEq(b, RAW);

        policy.setBonusParams(1_200, 1_000);
        (s,) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 11_200) / BPS, "capped by maxTotalBonusBps");

        tee.setBonusParams(500, 5_000);
        policy.setBonusParams(5_000, 1_000);
        (s,) = _settle(diversifiedBuyer);
        assertEq(s, (RAW * 12_100) / BPS, "the TEE slot's guardrail caps it at 15%");
    }

    function test_diffFaultWipesTeeBonus() public {
        _attestFullStack();
        diffModule.setLive(9_600, 9_600, 10_000, 0, 1);
        diffModule.mark(policy, AGENT);
        (uint256 s, uint256 b) = _settle(_establishedBuyerOnly());
        assertEq(s, (RAW * 9_600) / BPS);
        assertEq(b, RAW);
    }

    function test_captivePenaltyWipesTeeBonusAndCutsTheClaim() public {
        _attestFullStack();
        _captivePenalty();
        address buyer = _establishedBuyerOnly();
        (uint256 s, uint256 b) = _settle(buyer);
        assertEq(s, (RAW * 6_400) / BPS, "seller cap, no TEE bonus");
        assertEq(b, RAW, "a diversified buyer keeps its points");
        (s, b) = _settle(captiveBuyer);
        assertEq(s, (RAW * 6_400) / BPS);
        assertEq(b, (RAW * 6_400) / BPS);
        assertEq(policy.agentClaimBps(AGENT, AUDITED), 6_400, "the TEE slot never touches claims");
        assertEq(policy.penalizedAgents(AUDITED)[0], AGENT);
    }

    function test_brokenModuleNeverBlocksTheOthers() public {
        _attestFullStack();
        diffModule.mark(policy, AGENT);
        diffModule.setMode(MockVerificationModule.Mode.BURN_GAS);
        (uint256 s,) = _settle(_establishedBuyerOnly());
        assertEq(s, (RAW * 11_000) / BPS);
    }

    /// @dev A buyer with half its lifetime spend at other agents.
    function _establishedBuyerOnly() private returns (address buyer) {
        buyer = _nextBuyer();
        accounting.addBuyerWeighted(buyer, AGENT, 100);
        accounting.addBuyerWeighted(buyer, OTHER_A, 100);
    }
}
