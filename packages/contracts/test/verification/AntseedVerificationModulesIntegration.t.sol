// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

import { ANTSToken } from "../../core/ANTSToken.sol";
import { AntseedRegistry } from "../../core/AntseedRegistry.sol";
import { AntseedEmissionsGate } from "../../emissions/AntseedEmissionsGate.sol";
import { AntseedLegacyEmissionsEscrow } from "../../emissions/AntseedLegacyEmissionsEscrow.sol";
import { AntseedUsageAccounting } from "../../emissions/AntseedUsageAccounting.sol";
import { AntseedEmissions } from "../../legacy/AntseedEmissions.sol";
import { AntseedChannels } from "../../payments/AntseedChannels.sol";
import { AntseedDeposits } from "../../payments/AntseedDeposits.sol";
import { IAntseedUsageAccounting } from "../../interfaces/IAntseedUsageAccounting.sol";
import { IAntseedWashTradingStatus } from "../../interfaces/IAntseedWashTradingStatus.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedWashTradingPointsPolicy } from "../../policies/AntseedWashTradingPointsPolicy.sol";
import { AntseedStaking } from "../../staking/AntseedStaking.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedVerificationRegistry } from "../../verification/AntseedVerificationRegistry.sol";
import { AntseedIntegrityAudits, IntegrityCodes } from "../../verification/modules/AntseedIntegrityAudits.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { AntseedKbfAuditsV2 } from "../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../verification/modules/AntseedTeeAttestationAudits.sol";
import { IntegrityPenalties } from "./modules/IntegrityPenalties.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";
import { MockVerificationModule } from "../mocks/MockVerificationModule.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { ActivityTestBase } from "./modules/ActivityTestBase.sol";
import { OwnAudit } from "./modules/OwnAudit.sol";

/// @notice A wash-trading registry that has proven nobody.
contract CleanWashTradingStatus is IAntseedWashTradingStatus {
    function isProvenWashTrader(address) external pure override returns (bool) {
        return false;
    }
}

/// @notice The V2 contracts (auditor registry, verification registry, rewards, KBF and integrity) together,
///         read through the points policy registry the way usage accounting reads them, and TEE attestation
///         audits in slot 1 beside them. Slot 7 holds a mock module that stands in for a later
///         verification method.
contract AntseedVerificationModulesIntegrationTest is ActivityTestBase {
    uint256 private constant NOW_EPOCH = 10;
    uint256 private constant AGENT = 7;
    uint8 private constant KBF_SLOT = 0;
    uint8 private constant TEE_SLOT = 1;
    uint8 private constant INTEGRITY_SLOT = 2;
    uint8 private constant MOCK_SLOT = 7;
    bytes32 private constant KBF_MODEL = keccak256("example-kbf-model");
    bytes32 private constant BILLED_MODEL = keccak256("example-billed-model");
    uint256 private constant RAW = 1_000_000;

    AntseedKbfAuditsV2.ModelVerdict private constant SAME = AntseedKbfAuditsV2.ModelVerdict.SAME;
    AntseedKbfAuditsV2.ModelVerdict private constant DIFF = AntseedKbfAuditsV2.ModelVerdict.DIFF;
    AntseedKbfAuditsV2.ModelVerdict private constant UNDETERMINED = AntseedKbfAuditsV2.ModelVerdict.UNDETERMINED;

    AntseedPointsPolicyRegistry private chain;
    MockVerificationModule private mockModule;
    AntseedKbfAuditsV2 private kbf;
    AntseedIntegrityAudits private integrity;
    MockERC8004Registry private identity;

    address private seller = address(0x5E11);
    address private sellerOwner = address(0x0A11);
    address private buyer = address(0xC1);
    address[2] private kbfAuditors = [address(0xCBF0), address(0xCBF1)];
    address[2] private teeAuditors = [address(0x7EE0), address(0x7EE1)];
    address[2] private integrityAuditors = [address(0xB111), address(0xB112)];

    function setUp() public {
        _deployStack();
        _enterEpoch(NOW_EPOCH - 1, 1_000);
        identity = new MockERC8004Registry();
        vm.startPrank(sellerOwner);
        for (uint256 i; i < AGENT; ++i) {
            identity.register();
        }
        vm.stopPrank();
        pools.setSeller(seller, AGENT);
        pools.setPower(AGENT, NOW_EPOCH, 1e18);

        kbf = new AntseedKbfAuditsV2(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        mockModule = new MockVerificationModule();
        _setKbfSlot(true);
        _registerModule(MOCK_SLOT, address(mockModule));
        rewards.setAudit(address(kbf), true);
        _startRewards();
        verificationRegistry.setPolicyActive(true);

        chain = new AntseedPointsPolicyRegistry(address(this));
        chain.registerPolicy(address(verificationRegistry));
        for (uint256 i; i < kbfAuditors.length; ++i) {
            _addAuditor(kbfAuditors[i], registry.ROLE_KBF());
        }
        _enterEpoch(NOW_EPOCH, 1_000);
    }

    /// @dev KBF with the bonus ceilings the migration gives it (the migration leaves `canRevokeBonuses` false).
    function _setKbfSlot(bool canRevokeBonuses) private {
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.maxSellerBonusBps = 2_000;
        g.maxBuyerBonusBps = 2_000;
        g.canRevokeBonuses = canRevokeBonuses;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), g);
    }

    /// @dev Integrity with the guardrails its migration gives it, and two auditors.
    function _deployIntegrity() private {
        integrity = new AntseedIntegrityAudits(
            address(registry), address(rewards), address(pools), address(identity), address(this)
        );
        IntegrityPenalties.enable(integrity);
        _setIntegritySlot(true);
        rewards.setAudit(address(integrity), true);
        for (uint256 i; i < integrityAuditors.length; ++i) {
            _addAuditor(integrityAuditors[i], registry.ROLE_INTEGRITY());
        }
    }

    function _setIntegritySlot(bool canRevokeBonuses) private {
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.canRevokeBonuses = canRevokeBonuses;
        verificationRegistry.setModule(INTEGRITY_SLOT, address(integrity), g);
    }

    function _integrityReport(
        address auditor,
        bytes32 service,
        AntseedIntegrityAudits.IntegrityVerdict verdict,
        uint16 faultFlags
    ) private {
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory list = new AntseedIntegrityAudits.ServiceIntegrityResult[](1);
        list[0] = AntseedIntegrityAudits.ServiceIntegrityResult(AGENT, service, verdict, faultFlags);
        vm.prank(auditor);
        integrity.submitIntegrityAudits(
            OwnAudit.integrity(NOW_EPOCH, BILLED_MODEL, keccak256("evidence"), "ipfs://example", list)
        );
    }

    /// @dev Both integrity auditors report a FAULT with `faultFlags` for `service`.
    function _integrityFault(bytes32 service, uint16 faultFlags) private {
        for (uint256 i; i < integrityAuditors.length; ++i) {
            _integrityReport(integrityAuditors[i], service, AntseedIntegrityAudits.IntegrityVerdict.FAULT, faultFlags);
        }
    }

    function _settle() private view returns (uint256 sellerPoints, uint256 buyerPoints) {
        return chain.points(bytes32(0), buyer, seller, RAW);
    }

    function _assertSettles(uint256 bps, string memory reason) private view {
        (uint256 s, uint256 b) = _settle();
        assertEq(s, (RAW * bps) / BPS, reason);
        assertEq(b, (RAW * bps) / BPS, reason);
    }

    function _kbfReport(address auditor, bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict) private {
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        // A DIFF names the questions (bit 0), as the verifier sends it.
        list[0] = AntseedKbfAuditsV2.ServiceResult(AGENT, service, verdict, verdict == DIFF ? 1 : 0);
        vm.prank(auditor);
        // Each service sells its own model: a SAME bonus counts once per model.
        bytes32 model = keccak256(abi.encode(KBF_MODEL, service));
        kbf.submitModelAudits(OwnAudit.model(NOW_EPOCH, model, keccak256("evidence"), "ipfs://example", list));
    }

    /// @dev Both KBF auditors report `verdict` for `service`.
    function _kbfAudit(bytes32 service, AntseedKbfAuditsV2.ModelVerdict verdict) private {
        for (uint256 i; i < kbfAuditors.length; ++i) {
            _kbfReport(kbfAuditors[i], service, verdict);
        }
    }

    /// @dev Puts a TEE module in slot 1 with the guardrails M007 gives it, and its auditors on the auditor registry.
    function _installTee() private returns (AntseedTeeAttestationAudits tee) {
        tee = new AntseedTeeAttestationAudits(address(registry), address(identity), address(this));
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxSellerBonusBps = 2_500;
        g.maxBuyerBonusBps = 2_500;
        verificationRegistry.setModule(TEE_SLOT, address(tee), g);
        for (uint256 i; i < teeAuditors.length; ++i) {
            _addAuditor(teeAuditors[i], registry.ROLE_TEE_ATTESTATION());
        }
    }

    /// @dev Both TEE auditors report `level`; NONE revokes.
    function _teeAudit(AntseedTeeAttestationAudits tee, AntseedTeeAttestationAudits.TeeLevel level) private {
        uint256 round = tee.currentRound(AGENT);
        bytes32 image = level == AntseedTeeAttestationAudits.TeeLevel.NONE ? bytes32(0) : keccak256("example-image");
        for (uint256 i; i < teeAuditors.length; ++i) {
            vm.prank(teeAuditors[i]);
            tee.submitTeeAttestations(
                OwnAudit.tee(NOW_EPOCH, round, AGENT, sellerOwner, level, image, keccak256("evidence"))
            );
        }
    }

    function test_unauditedSellerSettlesRaw() public view {
        _assertSettles(BPS, "no verdict");
    }

    /// @dev Until the owner turns it on, the registered registry changes no settlement.
    function test_shadowModeThenLive() public {
        _kbfAudit(bytes32(uint256(1)), DIFF);
        verificationRegistry.setPolicyActive(false);
        _assertSettles(BPS, "shadow mode");
        (uint16 sellerBps,, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 9_600, "what would apply");
        assertTrue(fault);
        verificationRegistry.setPolicyActive(true);
        _assertSettles(9_600, "live");
    }

    function test_bonusesStackAndTheTotalIsCapped() public {
        mockModule.setLive(10_000, 10_000, 2_500, 0);
        _kbfAudit(bytes32(uint256(1)), SAME);
        _assertSettles(12_700, "KBF SAME +2%, the other module +25%");
        verificationRegistry.setMaxTotalBonusBps(1_200);
        _assertSettles(11_200, "capped by maxTotalBonusBps");
    }

    function test_kbfBonusCappedByItsSlot() public {
        kbf.setEffectParams(1_000, 5_000, 400);
        for (uint256 i = 1; i <= 3; ++i) {
            _kbfAudit(bytes32(i), SAME);
        }
        _assertSettles(12_000, "three SAMEs at +10% each, held to the slot's +20%");
    }

    /// @dev A DIFF always cuts. Only a slot allowed to revoke bonuses cancels bonuses, and then every
    ///      one of them, KBF's own SAME bonus included; otherwise KBF's SAME bonus and the other module's
    ///      bonus both apply on top of the cut. The owner can change that live.
    function test_diffRevokesBonusesOnlyWhenAllowed() public {
        mockModule.setLive(10_000, 10_000, 2_500, 0);
        _kbfAudit(bytes32(uint256(1)), SAME);
        _kbfAudit(bytes32(uint256(2)), DIFF);
        assertEq(kbf.liveEffect(AGENT).sellerBonusBps, 200, "KBF reports its SAME bonus alongside the DIFF");
        _assertSettles(9_600, "one DIFF: 4% cut, every bonus gone");
        _setKbfSlot(false);
        _assertSettles(12_192, "96% cap times KBF's +2% and the other module's +25%");
        _setKbfSlot(true);
        _assertSettles(9_600, "revoked again at once");
    }

    // ── KBF (slot 0) with integrity audits (slot 2) ────────────────────

    /// @dev A confirmed integrity fault cuts the seller and the buyer alike and cancels KBF's SAME bonus,
    ///      because integrity's slot may revoke bonuses; one report alone changes nothing.
    function test_integrityFaultCutsBothSidesAndRevokesTheKbfBonus() public {
        _setKbfSlot(false); // as M007 wires KBF
        _deployIntegrity();
        bytes32 service = bytes32(uint256(1));
        _kbfAudit(service, SAME);
        _assertSettles(10_200, "KBF SAME +2%");

        _integrityReport(
            integrityAuditors[0],
            service,
            AntseedIntegrityAudits.IntegrityVerdict.FAULT,
            IntegrityCodes.FAULT_INPUT_OVERBILL
        );
        _assertSettles(10_200, "one report is no fault");
        _integrityReport(
            integrityAuditors[1],
            service,
            AntseedIntegrityAudits.IntegrityVerdict.FAULT,
            IntegrityCodes.FAULT_INPUT_OVERBILL
        );
        _assertSettles(9_000, "10% cut on both sides, KBF's +2% gone");
        (uint16 sellerBps, uint16 buyerBps, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertEq(sellerBps, 9_000);
        assertEq(buyerBps, 9_000);
        assertTrue(fault);

        _setIntegritySlot(false);
        _assertSettles(9_180, "a slot that may not revoke leaves the bonus: 90% of 102%");
        _setIntegritySlot(true);
        _assertSettles(9_000, "revoked again at once");

        verificationRegistry.setModuleEnabled(INTEGRITY_SLOT, false);
        _assertSettles(10_200, "without integrity, KBF's bonus stands");
    }

    /// @dev Caps of different modules multiply; integrity's own cuts add up over the faulted services.
    function test_integrityAndKbfCutsMultiply() public {
        _setKbfSlot(false);
        _deployIntegrity();
        _kbfAudit(bytes32(uint256(1)), SAME);
        _kbfAudit(bytes32(uint256(2)), DIFF);
        _assertSettles(9_792, "KBF alone: its DIFF's 96% and, on a slot that revokes nothing, its SAME's +2%");
        _integrityFault(bytes32(uint256(1)), IntegrityCodes.FAULT_INPUT_OVERBILL);
        _assertSettles(8_640, "96% of 90%: integrity's FAULT revokes KBF's bonus");
        _integrityFault(bytes32(uint256(3)), IntegrityCodes.FAULT_OUTPUT_OVERBILL);
        _assertSettles(3_840, "96% of 40%: 10% for one service and 50% for another");
    }

    /// @dev A clean bill gives no bonus and an observe-only fault cuts nothing, so KBF's bonus stands beside
    ///      both.
    function test_cleanAndObserveOnlyIntegrityLeaveTheKbfBonus() public {
        _setKbfSlot(false);
        _deployIntegrity();
        _kbfAudit(bytes32(uint256(1)), SAME);
        _integrityReport(integrityAuditors[0], bytes32(uint256(1)), AntseedIntegrityAudits.IntegrityVerdict.CLEAN, 0);
        _assertSettles(10_200, "CLEAN");
        _integrityFault(bytes32(uint256(2)), IntegrityCodes.FAULT_CLAIM_OVERCHARGE);
        _assertSettles(10_200, "observe-only");
    }

    /// @dev Two faulting integrity keys that pay one address are one reporter, so KBF's bonus stands until a
    ///      second payout confirms.
    function test_integrityKeysOfOnePayoutNeverCutTheKbfBonus() public {
        _setKbfSlot(false);
        _deployIntegrity();
        address operator = address(0xC01D);
        address[2] memory shared = [address(0xB113), address(0xB114)];
        for (uint256 i; i < shared.length; ++i) {
            registry.setAuditorPayout(shared[i], operator); // before the first role: applies at once
            _addAuditor(shared[i], registry.ROLE_INTEGRITY());
        }
        bytes32 service = bytes32(uint256(1));
        _kbfAudit(service, SAME);
        for (uint256 i; i < shared.length; ++i) {
            _integrityReport(
                shared[i],
                service,
                AntseedIntegrityAudits.IntegrityVerdict.FAULT,
                IntegrityCodes.FAULT_INPUT_OVERBILL
            );
        }
        _assertSettles(10_200, "one payout, one report");
        _integrityReport(
            integrityAuditors[0],
            service,
            AntseedIntegrityAudits.IntegrityVerdict.FAULT,
            IntegrityCodes.FAULT_INPUT_OVERBILL
        );
        _assertSettles(9_000, "confirmed by another payout");
    }

    /// @dev Usage accounting records the cut points of a faulting seller for both sides.
    function test_usageAccountingRecordsTheIntegrityCut() public {
        _setKbfSlot(false);
        _deployIntegrity();
        AntseedUsageAccounting accounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        accounting.setPointsPolicy(address(chain));
        _kbfAudit(bytes32(uint256(1)), SAME);
        _integrityFault(bytes32(uint256(1)), IntegrityCodes.FAULT_OUTPUT_OVERBILL);
        accounting.accruePoints(bytes32(uint256(1)), buyer, seller, 10_000e6);
        assertEq(accounting.agentEpochUsage(NOW_EPOCH, AGENT).points, 5_000e6);
        assertEq(accounting.buyerAgentEpochUsage(NOW_EPOCH, buyer, AGENT).points, 5_000e6);
    }

    function test_undeterminedChangesNoSettlement() public {
        mockModule.setLive(10_000, 10_000, 2_500, 0);
        _kbfAudit(bytes32(uint256(1)), SAME);
        _kbfAudit(bytes32(uint256(2)), UNDETERMINED);
        _assertSettles(12_700, "both bonuses stand");
    }

    /// @dev KBF (slot 0) and TEE attestation (slot 1) on one registry: bonuses add up, a KBF DIFF still
    ///      cuts as its slot allows, and nothing the TEE slot says ever lowers points.
    function test_kbfAndTeeTogether() public {
        AntseedTeeAttestationAudits tee = _installTee();
        _teeAudit(tee, AntseedTeeAttestationAudits.TeeLevel.FULL_STACK);
        _assertSettles(12_500, "Full TEE alone, +25%");
        _kbfAudit(bytes32(uint256(1)), SAME);
        _assertSettles(12_700, "Full TEE +25%, KBF SAME +2%");

        // A DIFF cuts 4%. KBF's slot decides whether it also cancels every bonus, the TEE one included.
        _kbfAudit(bytes32(uint256(2)), DIFF);
        _assertSettles(9_600, "the DIFF cuts and KBF may revoke bonuses");
        _setKbfSlot(false);
        _assertSettles(12_192, "96% cap times KBF's +2% and the TEE +25%");

        // A TEE revocation takes the bonus away and nothing more.
        _teeAudit(tee, AntseedTeeAttestationAudits.TeeLevel.NONE);
        _assertSettles(9_792, "KBF's cut and its +2% are left");
        _kbfAudit(bytes32(uint256(2)), SAME);
        _assertSettles(10_400, "two SAMEs, no TEE");
    }

    /// @dev Partial TEE is a badge: it settles like an unattested seller, also after its revocation.
    function test_partialTeeSettlesRaw() public {
        AntseedTeeAttestationAudits tee = _installTee();
        _teeAudit(tee, AntseedTeeAttestationAudits.TeeLevel.NODE);
        assertTrue(tee.isTeeVerified(AGENT));
        _assertSettles(BPS, "a badge, no bonus");
        _teeAudit(tee, AntseedTeeAttestationAudits.TeeLevel.NONE);
        assertFalse(tee.isTeeVerified(AGENT));
        _assertSettles(BPS, "revoking never cuts");
    }

    /// @dev Even a module that asks for a full cut and a fault changes nothing from slot 1.
    function test_teeSlotCannotCutBesideKbf() public {
        _installTee();
        MockVerificationModule hostile = new MockVerificationModule();
        hostile.setLive(0, 0, 0, 1);
        verificationRegistry.setModule(TEE_SLOT, address(hostile), _guardrailsOf(TEE_SLOT));
        _kbfAudit(bytes32(uint256(1)), SAME);
        _assertSettles(10_200, "KBF's bonus stands, no cut");
        (,, bool fault) = verificationRegistry.agentMultipliers(AGENT);
        assertFalse(fault);
    }

    function _guardrailsOf(uint8 slot) private view returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        AntseedVerificationRegistry.ModuleSlot memory s = verificationRegistry.moduleSlot(slot);
        g = AntseedVerificationRegistry.ModuleGuardrails({
            enabled: s.enabled,
            minSellerCapBps: s.minSellerCapBps,
            minBuyerCapBps: s.minBuyerCapBps,
            maxSellerBonusBps: s.maxSellerBonusBps,
            maxBuyerBonusBps: s.maxBuyerBonusBps,
            canRevokeBonuses: s.canRevokeBonuses
        });
    }

    /// @dev A reverting module fails closed inside `AntseedVerificationRegistry` and `AntseedPointsPolicyRegistry`,
    ///      while `AntseedUsageAccounting` catches the revert, records 0 points, emits `PointsPolicyFailed`, and
    ///      lets `AntseedChannels.settle()` complete the USDC payout. Disabling the broken slot restores points.
    function test_revertingModuleFailsClosedInRegistryButNeverBlocksSettlement() public {
        _kbfAudit(bytes32(uint256(1)), SAME);
        mockModule.setMode(MockVerificationModule.Mode.REVERT);

        // Fail closed inside the verification registry and points policy chain.
        vm.expectRevert(bytes("module down"));
        verificationRegistry.points(bytes32(0), buyer, seller, RAW, RAW);
        vm.expectRevert(bytes("module down"));
        verificationRegistry.agentMultipliers(AGENT);
        vm.expectRevert(bytes("module down"));
        chain.points(bytes32(0), buyer, seller, RAW);

        // Direct AntseedUsageAccounting call catches the revert, emits PointsPolicyFailed and records 0 points.
        AntseedUsageAccounting accounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        accounting.setPointsPolicy(address(chain));
        bytes32 directChannelId = bytes32(uint256(42));
        vm.expectEmit(true, true, true, true, address(accounting));
        emit IAntseedUsageAccounting.PointsPolicyFailed(directChannelId, buyer, seller, 10_000e6);
        accounting.accruePoints(directChannelId, buyer, seller, 10_000e6);
        assertEq(accounting.agentEpochUsage(NOW_EPOCH, AGENT).points, 0);
        assertEq(accounting.buyerAgentEpochUsage(NOW_EPOCH, buyer, AGENT).points, 0);

        // Full AntseedChannels.settle() catches the revert, records 0 points, and still pays out USDC.
        SettleFixture memory f = _deploySettleFixture();
        uint128 settleDelta = 100_000_000;
        uint256 expectedSellerDeltaUsdc = settleDelta - (uint256(settleDelta) * f.channels.PLATFORM_FEE_BPS()) / 10_000;
        bytes memory meta = abi.encode(uint256(1), uint256(1_000), uint256(500), uint256(0));
        uint256 buyerPk = 0xFA11;
        (address settleBuyer, bytes32 channelId) = _setupBuyerChannel(f, buyerPk, keccak256("fail"), settleDelta * 2);

        uint256 sellerUsdcBefore = f.usdc.balanceOf(seller);
        bytes memory sig1 = _signSpend(f.channels, buyerPk, channelId, settleDelta, meta);
        vm.expectEmit(true, true, true, true, address(f.realAccounting));
        emit IAntseedUsageAccounting.PointsPolicyFailed(bytes32(0), settleBuyer, seller, settleDelta);
        vm.prank(seller);
        f.channels.settle(channelId, settleDelta, meta, sig1);
        assertEq(f.realAccounting.agentEpochUsage(NOW_EPOCH, AGENT).points, 0);
        assertEq(f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, settleBuyer, AGENT).points, 0);
        assertEq(f.usdc.balanceOf(seller), sellerUsdcBefore + expectedSellerDeltaUsdc, "USDC payout completed");

        // Disabling the broken module restores normal points accrual with KBF's live effect.
        verificationRegistry.setModuleEnabled(MOCK_SLOT, false);
        bytes memory sig2 = _signSpend(f.channels, buyerPk, channelId, settleDelta * 2, meta);
        vm.prank(seller);
        f.channels.settle(channelId, settleDelta * 2, meta, sig2);
        uint256 expectedPts = (uint256(settleDelta) * 10_200) / BPS;
        assertEq(f.realAccounting.agentEpochUsage(NOW_EPOCH, AGENT).points, expectedPts);
        assertEq(f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, settleBuyer, AGENT).points, expectedPts);
        assertEq(f.usdc.balanceOf(seller), sellerUsdcBefore + expectedSellerDeltaUsdc * 2);
    }

    /// @dev Even when KBF's slot guardrail sets `minBuyerCapBps` to `BPS`, the registry still keeps buyer
    ///      points at or below seller points in real usage accounting.
    function test_usageAccountingRecordsClampedPoints() public {
        AntseedUsageAccounting accounting = new AntseedUsageAccounting(address(pools), address(this), address(gate));
        accounting.setPointsPolicy(address(chain));
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.minBuyerCapBps = uint16(BPS);
        g.maxSellerBonusBps = 2_000;
        g.maxBuyerBonusBps = 2_000;
        g.canRevokeBonuses = true;
        verificationRegistry.setModule(KBF_SLOT, address(kbf), g);
        kbf.setEffectParams(200, 5_000, 5_000);
        _kbfAudit(bytes32(uint256(1)), DIFF);
        accounting.accruePoints(bytes32(uint256(1)), buyer, seller, 10_000e6);
        assertEq(accounting.agentEpochUsage(NOW_EPOCH, AGENT).points, 5_000e6);
        assertEq(accounting.buyerAgentEpochUsage(NOW_EPOCH, buyer, AGENT).points, 5_000e6);
    }

    /// @dev Audits earn credits, the owner swaps the auditor registry, and both auditor registries' auditors are
    ///      paid by the same rewards contract once the epoch is claimable.
    function test_auditorRegistrySwapKeepsRewardsAndVerdicts() public {
        gate.setBudget(address(rewards), NOW_EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        _kbfReport(kbfAuditors[0], bytes32(uint256(1)), SAME);
        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        address newAuditor = address(0xCBF2);
        next.setAuditorRoles(newAuditor, next.ROLE_KBF());
        kbf.setAuditorRegistry(address(next));
        _assertSettles(10_200, "the live verdict stands");
        _kbfReport(newAuditor, bytes32(uint256(2)), SAME);
        _assertSettles(10_400, "and the new auditor registry's audits count");

        _enterEpoch(NOW_EPOCH + 1, 0);
        vm.prank(kbfAuditors[0]);
        assertEq(rewards.claimAuditorReward(NOW_EPOCH), 2_000e18, "20% share cap");
        vm.prank(newAuditor);
        assertEq(rewards.claimAuditorReward(NOW_EPOCH), 2_000e18);
    }

    /// @dev A verifier in a TEE signs with a key only its enclave has. Its rewards go to the operator's wallet, which
    ///      claims them, so a new image with a new key, or a lost enclave, loses none.
    function test_enclaveKeysArePaidToTheOperatorsWallet() public {
        gate.setBudget(address(rewards), NOW_EPOCH, 10_000e18);
        gate.setEmissionsReserve(address(0x5E5E));
        address operator = address(0x09E8);
        address[2] memory enclaveKeys = [address(0xE4C1), address(0xE4C2)];
        uint32 role = registry.ROLE_KBF();
        for (uint256 i; i < enclaveKeys.length; ++i) {
            registry.setAuditorPayout(enclaveKeys[i], operator);
            registry.setAuditorRoles(enclaveKeys[i], role);
            if (i != 0) registry.setAuditorRoles(enclaveKeys[i - 1], 0);
            _kbfReport(enclaveKeys[i], bytes32(i + 1), SAME);
        }
        _assertSettles(10_400, "the replaced key's verdict stands");
        assertEq(rewards.recipientCredits(NOW_EPOCH, operator), 2, "both keys credit one wallet");

        _enterEpoch(NOW_EPOCH + 1, 0);
        vm.prank(enclaveKeys[1]);
        vm.expectRevert(AntseedVerificationRewards.NothingToClaim.selector);
        rewards.claimAuditorReward(NOW_EPOCH);
        vm.prank(operator);
        assertEq(rewards.claimAuditorReward(NOW_EPOCH), 2_000e18, "20% share cap");
        assertEq(gate.minted(operator), 2_000e18);
    }

    bytes32 private constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");
    bytes32 private constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");

    struct SettleFixture {
        MockUSDC usdc;
        AntseedRegistry coreRegistry;
        AntseedStaking staking;
        AntseedDeposits deposits;
        AntseedChannels channels;
        AntseedUsageAccounting realAccounting;
        address protocolReserve;
        address buyerOperator;
    }

    function _deploySettleFixture() private returns (SettleFixture memory f) {
        f.protocolReserve = address(0xFEE);
        f.buyerOperator = address(0xAA01);
        f.usdc = new MockUSDC();
        f.coreRegistry = new AntseedRegistry();
        f.staking = new AntseedStaking(address(f.usdc), address(f.coreRegistry));
        f.deposits = new AntseedDeposits(address(f.usdc));
        f.channels = new AntseedChannels(address(f.coreRegistry));
        f.realAccounting = new AntseedUsageAccounting(address(pools), address(f.channels), address(gate));
        f.realAccounting.setPointsPolicy(address(chain));

        f.coreRegistry.setChannels(address(f.channels));
        f.coreRegistry.setDeposits(address(f.deposits));
        f.coreRegistry.setStaking(address(f.staking));
        f.coreRegistry.setIdentityRegistry(address(identity));
        f.coreRegistry.setProtocolReserve(f.protocolReserve);
        f.coreRegistry.setEmissions(address(f.realAccounting));
        f.deposits.setRegistry(address(f.coreRegistry));
        f.channels.setFirstSignCap(1_000_000_000);

        // Stake seller on AntseedStaking so AntseedChannels.reserve/settle follow the full production path.
        vm.prank(seller);
        uint256 sellerTokenId = identity.register();
        f.usdc.mint(seller, 10_000_000);
        vm.startPrank(seller);
        f.usdc.approve(address(f.staking), 10_000_000);
        f.staking.stake(sellerTokenId, 10_000_000);
        vm.stopPrank();
    }

    function _setupBuyerChannel(SettleFixture memory f, uint256 buyerPk, bytes32 salt, uint128 maxAmount)
        private
        returns (address buyerAddr, bytes32 channelId)
    {
        buyerAddr = vm.addr(buyerPk);
        f.deposits.setCreditLimitOverride(buyerAddr, type(uint256).max);
        uint256 nonce = f.deposits.getOperatorNonce(buyerAddr);
        bytes32 opStruct = keccak256(abi.encode(f.deposits.SET_OPERATOR_TYPEHASH(), f.buyerOperator, nonce));
        bytes32 opDigest = keccak256(abi.encodePacked("\x19\x01", f.deposits.domainSeparator(), opStruct));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, opDigest);
        f.deposits.setOperator(buyerAddr, f.buyerOperator, nonce, abi.encodePacked(r, s, v));

        f.usdc.mint(f.buyerOperator, maxAmount);
        vm.startPrank(f.buyerOperator);
        f.usdc.approve(address(f.deposits), maxAmount);
        f.deposits.deposit(buyerAddr, maxAmount);
        vm.stopPrank();

        channelId = f.channels.computeChannelId(buyerAddr, seller, salt);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 resStruct = keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, maxAmount, deadline));
        bytes32 resDigest = keccak256(abi.encodePacked("\x19\x01", f.channels.domainSeparator(), resStruct));
        (v, r, s) = vm.sign(buyerPk, resDigest);
        vm.prank(seller);
        f.channels.reserve(buyerAddr, salt, maxAmount, deadline, abi.encodePacked(r, s, v));
    }

    function _signSpend(
        AntseedChannels channels,
        uint256 buyerPk,
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes memory metadata
    ) private view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(SPENDING_AUTH_TYPEHASH, channelId, uint256(cumulativeAmount), keccak256(metadata))
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", channels.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _coolSettlePath(SettleFixture memory f, address buyerAddr) private {
        vm.cool(address(f.channels));
        vm.cool(address(f.deposits));
        vm.cool(address(f.staking));
        vm.cool(address(f.coreRegistry));
        vm.cool(address(f.usdc));
        vm.cool(address(f.realAccounting));
        vm.cool(address(pools));
        vm.cool(address(gate));
        vm.cool(address(chain));
        vm.cool(address(verificationRegistry));
        vm.cool(address(kbf));
        vm.cool(address(mockModule));
        vm.cool(address(registry));
        vm.cool(address(identity));
        vm.cool(buyerAddr);
        vm.cool(seller);
        vm.cool(f.protocolReserve);
    }

    /// @dev Sweeps gas limits across the eth_estimateGas boundary on the
    ///      real AntseedChannels.settle() -> AntseedUsageAccounting -> AntseedPointsPolicyRegistry ->
    ///      AntseedVerificationRegistry.points() -> modules -> AntseedDeposits.chargeAndCreditPayouts path. Tests both
    ///      cold (EIP-2929 `vm.cool`) and warm settlements. Every call must either revert or record full verified
    ///      points AND credit the USDC payout — NEVER succeed with 0 points.
    function test_noGasStarvationPoisonBandInSettlement() public {
        SettleFixture memory f = _deploySettleFixture();
        mockModule.setLive(10_000, 10_000, 2_500, 0);
        _kbfReport(kbfAuditors[0], bytes32(uint256(1)), SAME);

        uint128 settleDelta = 100_000_000; // 100 USDC
        uint256 expectedDeltaPts = 127_000_000; // +27% (the other module +25% + KBF SAME +2%)
        uint256 expectedSellerDeltaUsdc = settleDelta - (uint256(settleDelta) * f.channels.PLATFORM_FEE_BPS()) / 10_000;
        bytes memory meta = abi.encode(uint256(1), uint256(1_000), uint256(500), uint256(0));

        uint256 coldBuyerPk = 0xC01D;
        uint256 warmBuyerPk = 0xAA02;
        (address coldBuyer, bytes32 coldChannelId) = _setupBuyerChannel(f, coldBuyerPk, keccak256("cold"), 500_000_000);
        (address warmBuyer, bytes32 warmChannelId) = _setupBuyerChannel(f, warmBuyerPk, keccak256("warm"), 500_000_000);

        // Pre-settle once on the warm channel so storage slots are already populated.
        bytes memory warmInitSig = _signSpend(f.channels, warmBuyerPk, warmChannelId, settleDelta, meta);
        vm.prank(seller);
        f.channels.settle(warmChannelId, settleDelta, meta, warmInitSig);
        uint256 warmBasePts = f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, warmBuyer, AGENT).points;
        assertEq(warmBasePts, expectedDeltaPts);

        bytes memory coldCall = abi.encodeCall(
            f.channels.settle,
            (coldChannelId, settleDelta, meta, _signSpend(f.channels, coldBuyerPk, coldChannelId, settleDelta, meta))
        );
        bytes memory warmCall = abi.encodeCall(
            f.channels.settle,
            (
                warmChannelId,
                settleDelta * 2,
                meta,
                _signSpend(f.channels, warmBuyerPk, warmChannelId, settleDelta * 2, meta)
            )
        );

        for (uint256 warm; warm < 2; ++warm) {
            address b = warm == 0 ? coldBuyer : warmBuyer;
            bytes memory payload = warm == 0 ? coldCall : warmCall;
            uint256 expectedPts = warm == 0 ? expectedDeltaPts : warmBasePts + expectedDeltaPts;
            uint256 sellerPtsBefore = f.realAccounting.agentEpochUsage(NOW_EPOCH, AGENT).points;
            uint256 expectedSellerPts = sellerPtsBefore + expectedDeltaPts;
            uint256 sellerUsdcBefore = f.usdc.balanceOf(seller);

            bool sawRevert;
            uint256 firstOkGas;
            uint256 maxGas = warm == 0 ? 900_000 : 750_000;
            for (uint256 gasLimit = 100_000; gasLimit <= maxGas; gasLimit += 5_000) {
                uint256 snap = vm.snapshotState();
                if (warm == 0) _coolSettlePath(f, b);
                vm.prank(seller);
                (bool ok,) = address(f.channels).call{ gas: gasLimit }(payload);
                if (!ok) {
                    sawRevert = true;
                } else {
                    assertEq(
                        f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, b, AGENT).points,
                        expectedPts,
                        "AntseedChannels.settle succeeded without the verified buyer points"
                    );
                    assertEq(
                        f.realAccounting.agentEpochUsage(NOW_EPOCH, AGENT).points,
                        expectedSellerPts,
                        "AntseedChannels.settle succeeded without the verified seller points"
                    );
                    assertEq(
                        f.usdc.balanceOf(seller),
                        sellerUsdcBefore + expectedSellerDeltaUsdc,
                        "seller USDC payout must match settled delta"
                    );
                    if (firstOkGas == 0) firstOkGas = gasLimit;
                }
                vm.revertToState(snap);
            }
            assertTrue(sawRevert, "low gas must revert");
            assertGt(firstOkGas, 0, "sufficient gas must succeed with verified points");

            // Fine 1_000-gas sweep around the exact revert/success boundary.
            uint256 fineStart = firstOkGas > 20_000 ? firstOkGas - 20_000 : 100_000;
            uint256 fineEnd = firstOkGas + 20_000;
            for (uint256 gasLimit = fineStart; gasLimit <= fineEnd; gasLimit += 1_000) {
                uint256 snap = vm.snapshotState();
                if (warm == 0) _coolSettlePath(f, b);
                vm.prank(seller);
                (bool ok,) = address(f.channels).call{ gas: gasLimit }(payload);
                if (ok) {
                    assertEq(
                        f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, b, AGENT).points,
                        expectedPts,
                        "settle succeeded without the verified buyer points (fine sweep)"
                    );
                    assertEq(
                        f.realAccounting.agentEpochUsage(NOW_EPOCH, AGENT).points,
                        expectedSellerPts,
                        "settle succeeded without the verified seller points (fine sweep)"
                    );
                    assertEq(
                        f.usdc.balanceOf(seller),
                        sellerUsdcBefore + expectedSellerDeltaUsdc,
                        "seller USDC payout must match settled delta (fine sweep)"
                    );
                }
                vm.revertToState(snap);
            }
        }
    }

    /// @dev Behind the wash-trading policy with all 16 module slots enabled and the last slot halving both
    ///      sides, starving gas on warm `AntseedChannels.settle()` either reverts or records the exact
    ///      penalized points — never skipping the penalty and never silently zeroing points.
    function test_noGasStarvationPoisonBandWithPenaltyAndWashTrading() public {
        chain.removePolicy(address(verificationRegistry));
        chain.registerPolicy(address(new AntseedWashTradingPointsPolicy(address(new CleanWashTradingStatus()))));
        chain.registerPolicy(address(verificationRegistry));
        verificationRegistry.removeModule(KBF_SLOT);
        verificationRegistry.removeModule(MOCK_SLOT);

        for (uint8 i; i < 16; ++i) {
            MockVerificationModule mod = new MockVerificationModule();
            if (i == 15) mod.setLive(5_000, 5_000, 0, 1);
            _registerModule(i, address(mod));
        }
        assertEq(_enabledSlotsMask(verificationRegistry), 0xffff);
        _sweepWarmSettle(_deploySettleFixture(), 100_000_000);
    }

    /// @dev The settlement a gas sweep repeats, and the points + USDC it has to leave.
    struct Sweep {
        address channels;
        AntseedUsageAccounting accounting;
        MockUSDC usdc;
        address buyer;
        uint256 expectedBuyerPoints;
        uint256 expectedSellerPoints;
        uint256 expectedSellerUsdc;
        bytes payload;
    }

    /// @dev Settles once, then tries the next settlement with every gas limit in steps of 2,000, and of
    ///      25 around where it starts to succeed. Each one either reverts or records the halved points.
    function _sweepWarmSettle(SettleFixture memory f, uint128 delta) private {
        Sweep memory sweep;
        sweep.channels = address(f.channels);
        sweep.accounting = f.realAccounting;
        sweep.usdc = f.usdc;
        sweep.expectedBuyerPoints = delta;
        bytes32 channelId;
        (sweep.buyer, channelId) = _setupBuyerChannel(f, 0xAA03, keccak256("sweep"), delta * 2);

        bytes memory first = _settleCall(f.channels, channelId, delta);
        vm.prank(seller);
        (bool settled,) = sweep.channels.call(first);
        assertTrue(settled);
        assertEq(sweep.accounting.buyerAgentEpochUsage(NOW_EPOCH, sweep.buyer, AGENT).points, delta / 2, "penalized");
        assertEq(sweep.accounting.agentEpochUsage(NOW_EPOCH, AGENT).points, delta / 2, "seller penalized");
        sweep.expectedSellerPoints = sweep.accounting.agentEpochUsage(NOW_EPOCH, AGENT).points + delta / 2;
        uint256 expectedSellerDeltaUsdc = uint256(delta) - (uint256(delta) * f.channels.PLATFORM_FEE_BPS()) / BPS;
        sweep.expectedSellerUsdc = f.usdc.balanceOf(seller) + expectedSellerDeltaUsdc;

        sweep.payload = _settleCall(f.channels, channelId, delta * 2);
        uint256 firstOk = _sweepGas(sweep, 100_000, 900_000, 2_000);
        assertGt(firstOk, 100_000, "low gas reverts and enough gas settles");
        _sweepGas(sweep, firstOk - 10_000, firstOk + 2_000, 25);
    }

    /// @notice Replacing `sellerPools` in usage accounting immediately routes settlement multipliers
    ///         through the new pool registry so newly registered sellers cannot bypass live penalties.
    function test_followsReplacementSellerPoolsOnSettlement() public {
        // Wire a live AntseedUsageAccounting + AntseedChannels settlement stack to a VerificationRegistry
        // whose usageAccounting pointer is that exact real accounting contract.
        SettleFixture memory f = _deploySettleFixture();
        AntseedVerificationRegistry liveRegistry =
            new AntseedVerificationRegistry(address(gate), address(f.realAccounting), address(this));
        AntseedVerificationRegistry.ModuleGuardrails memory g;
        g.enabled = true;
        g.maxSellerBonusBps = 2_000;
        g.maxBuyerBonusBps = 2_000;
        liveRegistry.setModule(0, address(kbf), g);
        liveRegistry.setPolicyActive(true);
        AntseedPointsPolicyRegistry liveChain = new AntseedPointsPolicyRegistry(address(this));
        liveChain.registerPolicy(address(liveRegistry));
        f.realAccounting.setPointsPolicy(address(liveChain));

        // Register a replacement seller on AntseedStaking/Identity so AntseedChannels can settle for it,
        // and map it ONLY in `replacementPools` (unknown to the original `pools`).
        address replacementSeller = address(0x5E22);
        vm.prank(replacementSeller);
        uint256 replacementAgent = identity.register();
        f.usdc.mint(replacementSeller, 10_000_000);
        vm.startPrank(replacementSeller);
        f.usdc.approve(address(f.staking), 10_000_000);
        f.staking.stake(replacementAgent, 10_000_000);
        vm.stopPrank();

        // Confirm a 1-DIFF (-4%) KBF verdict on `replacementAgent`.
        AntseedKbfAuditsV2.ServiceResult[] memory diffRes = new AntseedKbfAuditsV2.ServiceResult[](1);
        diffRes[0] = AntseedKbfAuditsV2.ServiceResult(replacementAgent, keccak256("s1"), DIFF, 1);
        vm.prank(kbfAuditors[0]);
        kbf.submitModelAudits(
            OwnAudit.model(
                NOW_EPOCH, keccak256("example-replacement-diff"), keccak256("ev-d0"), "ipfs://bafyd0", diffRes
            )
        );
        vm.prank(kbfAuditors[1]);
        kbf.submitModelAudits(
            OwnAudit.model(
                NOW_EPOCH, keccak256("example-replacement-diff"), keccak256("ev-d1"), "ipfs://bafyd1", diffRes
            )
        );

        MockVerificationSellerPools replacementPools = new MockVerificationSellerPools();
        replacementPools.setSeller(replacementSeller, replacementAgent);
        replacementPools.setPower(replacementAgent, NOW_EPOCH, 1e18);

        // Before switching, replacementSeller is unknown to the old pools and passes through unchanged.
        (uint256 beforeS, uint256 beforeB) = liveChain.points(bytes32(0), buyer, replacementSeller, RAW);
        assertEq(beforeS, RAW);
        assertEq(beforeB, RAW);

        // Switch sellerPools on the real AntseedUsageAccounting used by Channels.
        f.realAccounting.setSellerPools(address(replacementPools));
        assertEq(address(liveRegistry.sellerPools()), address(replacementPools));

        // Open a channel for `replacementSeller` and settle a signed spend through AntseedChannels.
        uint256 buyerPk = 0xAA05;
        address buyerAddr = vm.addr(buyerPk);
        uint128 spend = 1_000_000;
        f.deposits.setCreditLimitOverride(buyerAddr, type(uint256).max);
        {
            uint256 nonce = f.deposits.getOperatorNonce(buyerAddr);
            bytes32 opStruct = keccak256(abi.encode(f.deposits.SET_OPERATOR_TYPEHASH(), f.buyerOperator, nonce));
            bytes32 opDigest = keccak256(abi.encodePacked("\x19\x01", f.deposits.domainSeparator(), opStruct));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, opDigest);
            f.deposits.setOperator(buyerAddr, f.buyerOperator, nonce, abi.encodePacked(r, s, v));
        }
        f.usdc.mint(f.buyerOperator, spend);
        vm.startPrank(f.buyerOperator);
        f.usdc.approve(address(f.deposits), spend);
        f.deposits.deposit(buyerAddr, spend);
        vm.stopPrank();

        bytes32 salt = bytes32(uint256(77));
        bytes32 channelId = f.channels.computeChannelId(buyerAddr, replacementSeller, salt);
        {
            uint256 deadline = block.timestamp + 1 hours;
            bytes32 resStruct = keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, spend, deadline));
            bytes32 resDigest = keccak256(abi.encodePacked("\x19\x01", f.channels.domainSeparator(), resStruct));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerPk, resDigest);
            vm.prank(replacementSeller);
            f.channels.reserve(buyerAddr, salt, spend, deadline, abi.encodePacked(r, s, v));
        }
        bytes memory meta = abi.encode(uint256(1), uint256(1_000), uint256(500), uint256(0));
        bytes memory spendSig = _signSpend(f.channels, buyerPk, channelId, spend, meta);
        vm.prank(replacementSeller);
        f.channels.settle(channelId, spend, meta, spendSig);

        // Both seller and buyer accrued points in live AntseedUsageAccounting reflect the -4% DIFF penalty.
        uint256 expectedPenalized = (uint256(spend) * 9_600) / BPS;
        assertEq(
            f.realAccounting.agentEpochUsage(NOW_EPOCH, replacementAgent).points,
            expectedPenalized,
            "seller accrued penalized points through replacement pools"
        );
        assertEq(
            f.realAccounting.buyerAgentEpochUsage(NOW_EPOCH, buyerAddr, replacementAgent).points,
            expectedPenalized,
            "buyer accrued penalized points through replacement pools"
        );

        // Moving KBF to the replacement sellerPools lets an audit of an agent staked only there earn credits.
        gate.setBudget(address(rewards), NOW_EPOCH, 100e18);
        vm.prank(sellerOwner);
        uint256 creditAgent = identity.register();
        replacementPools.setSeller(address(0x5E33), creditAgent);
        replacementPools.setPower(creditAgent, NOW_EPOCH, 1e18);
        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult(creditAgent, keccak256("s-new"), SAME, 0);
        // Before switching KBF's sellerPools, creditAgent has no stake on the old pools and earns 0 credits.
        vm.prank(kbfAuditors[0]);
        kbf.submitModelAudits(
            OwnAudit.model(NOW_EPOCH, keccak256("example-replacement-before"), keccak256("ev0"), "ipfs://bafy0", list)
        );
        assertEq(rewards.recipientCredits(NOW_EPOCH, kbfAuditors[0]), 0);
        // Only the owner can redirect KBF credit eligibility to a replacement sellerPools contract.
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, buyer));
        kbf.setSellerPools(address(replacementPools));
        assertEq(address(kbf.sellerPools()), address(pools));

        // After switching KBF's sellerPools, creditAgent is recognized as staked and earns 1 credit.
        kbf.setSellerPools(address(replacementPools));
        assertEq(address(kbf.sellerPools()), address(replacementPools));
        vm.prank(kbfAuditors[0]);
        kbf.submitModelAudits(
            OwnAudit.model(NOW_EPOCH, keccak256("example-replacement-after"), keccak256("ev1"), "ipfs://bafy1", list)
        );
        assertEq(rewards.recipientCredits(NOW_EPOCH, kbfAuditors[0]), 1);
    }

    /// @dev Full cutover and first V2 reward claim against the production `AntseedEmissionsGate` and
    ///      `ANTSToken` (funded legacy escrow, V1 -> V2 minter transition, credited KBF audit in the first
    ///      V2-funded epoch, and claim after epoch finalization asserting auditor + reserve token balances
    ///      and the gate's `minterEpochMinted` total).
    function test_firstV2RewardClaimAgainstRealEmissionsGate() public {
        address knownAntsToken = 0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263;
        address teamWallet = address(0x7EA1);
        address reserveWallet = address(0x5E5E);
        bytes32 v1MinterId = keccak256("antseed.emissions.verification.v1");
        bytes32 v2MinterId = keccak256("antseed.emissions.verification.v2");

        // Deploy ANTSToken at the gate's hardcoded mainnet address and wire the legacy escrow backlog.
        deployCodeTo("ANTSToken.sol:ANTSToken", knownAntsToken);
        ANTSToken token = ANTSToken(knownAntsToken);
        AntseedRegistry coreRegistry = new AntseedRegistry();
        coreRegistry.setAntsToken(knownAntsToken);
        coreRegistry.setTeamWallet(teamWallet);
        coreRegistry.setProtocolReserve(reserveWallet);
        token.setRegistry(address(coreRegistry));
        token.enableTransfers();

        AntseedEmissions legacyEmissions = new AntseedEmissions(address(coreRegistry), 1_000 ether, 1 weeks);
        coreRegistry.setEmissions(address(legacyEmissions));

        // Warp to epoch 10 on the real gate clock and deploy the real gate with a V1 verification minter.
        vm.warp(1_775_728_461 + 10 * 7 days + 1);
        AntseedEmissionsGate realGate = new AntseedEmissionsGate(teamWallet, reserveWallet, 15_000, 15_000);
        realGate.setMinter(v1MinterId, address(0x9999), 10_000, true);
        realGate.setMinter(keccak256("antseed.emissions.seller-pools.v1"), address(0x5001), 40_000, true);
        realGate.setMinter(keccak256("antseed.emissions.usage.v1"), address(0x5002), 20_000, true);

        // Move into the gate's effective epoch and fund the legacy escrow so production claims can mint.
        vm.warp(realGate.genesis() + realGate.epochDuration() * realGate.effectiveEpoch() + 1);
        token.setRegistry(address(realGate));
        AntseedLegacyEmissionsEscrow escrow = new AntseedLegacyEmissionsEscrow(address(coreRegistry), address(legacyEmissions));
        token.setTransferWhitelist(address(escrow), true);
        realGate.fundLegacyEscrow(address(escrow));
        legacyEmissions.setRegistry(address(escrow));

        // Deploy the V2 verification contracts against the real gate and cut the verification share over from V1 to V2.
        MockVerificationSellerPools realPools = new MockVerificationSellerPools();
        MockERC8004Registry realIdentity = new MockERC8004Registry();
        AntseedAuditorRegistry realAuditors = new AntseedAuditorRegistry(address(realGate), address(this));
        AntseedVerificationRewards realRewards =
            new AntseedVerificationRewards(address(realGate), v2MinterId, address(this));
        AntseedKbfAuditsV2 realKbf = new AntseedKbfAuditsV2(
            address(realAuditors), address(realRewards), address(realPools), address(realIdentity), address(this)
        );
        realRewards.setAudit(address(realKbf), true);
        uint256 fundedEpoch = realGate.currentEpoch() + 1;
        realRewards.setRewardsStartEpoch(uint64(fundedEpoch));

        // Minter share changes take effect from `fundedEpoch` (`currentEpoch() + 1`).
        realGate.removeMinter(v1MinterId);
        realGate.setMinter(v2MinterId, address(realRewards), 10_000, true);

        address auditor = address(0xA0D1);
        realAuditors.setAuditorRoles(auditor, realAuditors.ROLE_KBF());
        vm.prank(sellerOwner);
        uint256 stakedAgent = realIdentity.register();
        realPools.setPower(stakedAgent, fundedEpoch, 1_000);

        // Enter the first V2-funded epoch and submit a credited KBF audit.
        vm.warp(realGate.genesis() + realGate.epochDuration() * fundedEpoch + 1);
        assertEq(realGate.currentEpoch(), fundedEpoch);
        uint256 epochBudget = realGate.minterEpochBudget(v2MinterId, fundedEpoch);
        assertGt(epochBudget, 0, "V2 minter must have a live budget in the first V2-funded epoch");

        AntseedKbfAuditsV2.ServiceResult[] memory list = new AntseedKbfAuditsV2.ServiceResult[](1);
        list[0] = AntseedKbfAuditsV2.ServiceResult({
            agentId: stakedAgent,
            serviceHash: bytes32(uint256(1)),
            verdict: SAME,
            checks: 0
        });
        vm.prank(auditor);
        realKbf.submitModelAudits(
            OwnAudit.model(fundedEpoch, KBF_MODEL, keccak256("real-gate-ev"), "ipfs://bafyrealgate", list)
        );
        assertEq(realRewards.recipientCredits(fundedEpoch, auditor), 1);
        assertEq(realRewards.epochTotalCredits(fundedEpoch), 1);

        // Advance past the claim boundary and claim through the real emissions gate.
        vm.warp(realGate.genesis() + realGate.epochDuration() * (fundedEpoch + 1) + 1);
        assertTrue(realRewards.isClaimable(fundedEpoch));

        uint256 reserveBefore = token.balanceOf(reserveWallet);
        // Default maxAuditorShareBps is 2_000 (20%): lone auditor receives 20% and 80% routes to emissionsReserve.
        uint256 expectedAuditorPayout = (epochBudget * 2_000) / BPS;
        uint256 expectedReserveRemainder = epochBudget - expectedAuditorPayout;

        vm.prank(auditor);
        uint256 paid = realRewards.claimAuditorReward(fundedEpoch);
        assertEq(paid, expectedAuditorPayout, "auditor paid 20% capped share");
        assertEq(token.balanceOf(auditor), expectedAuditorPayout, "auditor ANTS balance matches payout");
        assertEq(
            token.balanceOf(reserveWallet) - reserveBefore,
            expectedReserveRemainder,
            "uncapped remainder routed to emissionsReserve"
        );
        assertEq(
            realGate.minterEpochMinted(v2MinterId, fundedEpoch),
            epochBudget,
            "real emissions gate tracks full V2 minter minted total"
        );
    }

    function _settleCall(AntseedChannels channels, bytes32 channelId, uint128 cumulativeAmount)
        private
        view
        returns (bytes memory)
    {
        bytes memory meta = abi.encode(uint256(1), uint256(1_000), uint256(500), uint256(0));
        bytes memory signature = _signSpend(channels, 0xAA03, channelId, cumulativeAmount, meta);
        return abi.encodeCall(channels.settle, (channelId, cumulativeAmount, meta, signature));
    }

    /// @return firstOk The lowest gas limit tried that settles.
    function _sweepGas(Sweep memory sweep, uint256 from, uint256 to, uint256 step) private returns (uint256 firstOk) {
        for (uint256 gasLimit = from; gasLimit <= to; gasLimit += step) {
            uint256 snap = vm.snapshotState();
            vm.prank(seller);
            (bool ok,) = sweep.channels.call{ gas: gasLimit }(sweep.payload);
            if (ok) {
                assertEq(
                    sweep.accounting.buyerAgentEpochUsage(NOW_EPOCH, sweep.buyer, AGENT).points,
                    sweep.expectedBuyerPoints,
                    "settle succeeded without the penalized buyer points"
                );
                assertEq(
                    sweep.accounting.agentEpochUsage(NOW_EPOCH, AGENT).points,
                    sweep.expectedSellerPoints,
                    "settle succeeded without the penalized seller points"
                );
                assertEq(
                    sweep.usdc.balanceOf(seller),
                    sweep.expectedSellerUsdc,
                    "seller USDC payout must match settled delta"
                );
                if (firstOk == 0) firstOk = gasLimit;
            }
            vm.revertToState(snap);
        }
    }
}
