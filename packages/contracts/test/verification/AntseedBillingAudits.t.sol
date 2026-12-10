// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";
import { AntseedVerificationPolicy } from "../../policies/AntseedVerificationPolicy.sol";
import { AntseedAuditorRegistry } from "../../verification/AntseedAuditorRegistry.sol";
import { AntseedBillingAudits, BillingCodes } from "../../verification/AntseedBillingAudits.sol";
import { AntseedVerificationRewards } from "../../verification/AntseedVerificationRewards.sol";
import { MockERC8004Registry } from "../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationSellerPools } from "../mocks/MockVerificationSellerPools.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";

contract AntseedBillingAuditsTest is ActivityTestBase {
    uint256 private constant EPOCH = 5;
    uint8 private constant BILLING_SLOT = 5;
    bytes32 private constant MODEL_A = keccak256("example-model-a");
    bytes32 private constant MODEL_B = keccak256("example-model-b");
    bytes32 private constant SERVICE_A = bytes32(uint256(1));
    bytes32 private constant SERVICE_B = bytes32(uint256(2));
    bytes32 private constant EVIDENCE = keccak256("evidence");
    string private constant EVIDENCE_URI = "ipfs://example-evidence";
    uint16 private constant UNMEASURED = type(uint16).max;

    uint16 private constant INPUT = BillingCodes.FAULT_INPUT_OVERBILL;
    uint16 private constant OUTPUT = BillingCodes.FAULT_OUTPUT_OVERBILL;
    uint16 private constant IMPOSSIBLE = BillingCodes.FAULT_IMPOSSIBLE_CACHE;

    AntseedBillingAudits.BillingVerdict private constant NONE = AntseedBillingAudits.BillingVerdict.NONE;
    AntseedBillingAudits.BillingVerdict private constant CLEAN = AntseedBillingAudits.BillingVerdict.CLEAN;
    AntseedBillingAudits.BillingVerdict private constant FAULT = AntseedBillingAudits.BillingVerdict.FAULT;
    AntseedBillingAudits.BillingVerdict private constant UNDETERMINED =
        AntseedBillingAudits.BillingVerdict.UNDETERMINED;

    MockERC8004Registry private identity;
    MockVerificationSellerPools private billPools;
    AntseedBillingAudits private billing;

    address private sellerOwner = address(0x0A11);
    address private auditorA = address(0xA1);
    address private auditorB = address(0xB2);
    address private auditorC = address(0xC3);
    address private auditorD = address(0xD4);
    uint256 private agentId;
    uint256 private agentId2;
    uint32 private roleBilling;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        billPools = new MockVerificationSellerPools();
        _enterEpoch(EPOCH - 1, 1_000);

        roleBilling = registry.ROLE_BILLING();
        billing = new AntseedBillingAudits(
            address(registry),
            address(policy),
            address(rewards),
            address(billPools),
            address(identity),
            roleBilling,
            address(this)
        );
        policy.setModule(BILLING_SLOT, address(billing), _slot5Guardrails());
        bytes32[] memory models = new bytes32[](2);
        models[0] = MODEL_A;
        models[1] = MODEL_B;
        billing.setCreditableModels(models, true);
        rewards.setAudit(address(billing), true);
        rewards.setAuditShareBps(address(billing), 4_000);
        rewards.setRewardsStartEpoch(address(billing), 0);

        _addAuditor(auditorA, roleBilling);
        _addAuditor(auditorB, roleBilling);
        _addAuditor(auditorC, roleBilling);
        _addAuditor(auditorD, roleBilling);

        vm.startPrank(sellerOwner);
        agentId = identity.register();
        agentId2 = identity.register();
        vm.stopPrank();

        _enterEpoch(EPOCH, 1_000);
        for (uint256 e = EPOCH - 1; e <= EPOCH + 8; ++e) {
            billPools.setPower(agentId, e, 1e18);
            billPools.setPower(agentId2, e, 1e18);
        }
    }

    // ── helpers ──────────────────────────────────────────────────────

    /// @dev Slot 5 as deployed: may cut sellers and captive buyers and set faults, never diversified
    ///      buyers or standing, and gives at most 500 bps.
    function _slot5Guardrails() private pure returns (AntseedVerificationPolicy.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minBuyerCapBps = 10_000;
        g.maxBonusBps = 500;
        g.canSetFault = true;
    }

    function _noCache() private pure returns (AntseedBillingAudits.CacheSample memory s) { }

    function _sample(uint16 h, uint16 hLow, uint16 discount, uint16 warm, uint8 flags)
        private
        pure
        returns (AntseedBillingAudits.CacheSample memory s)
    {
        s = AntseedBillingAudits.CacheSample({
            probeVariant: BillingCodes.VARIANT_MESSAGES_CC,
            sessions: 3,
            warmCalls: warm,
            hBps: h,
            hLowBps: hLow,
            discountBps: discount,
            editShareBps: 2_000,
            retained7mBps: UNMEASURED,
            cacheFlags: flags
        });
    }

    /// @dev Cached input at 10% of the input price, 80% hits, a 60% lower bound: VERIFIED.
    function _verified() private pure returns (AntseedBillingAudits.CacheSample memory) {
        return _sample(8_000, 6_000, 1_000, 20, 0);
    }

    function _res(uint256 agent, bytes32 service, AntseedBillingAudits.BillingVerdict verdict, uint16 flags)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult memory r)
    {
        r.agentId = agent;
        r.serviceHash = service;
        r.verdict = verdict;
        r.faultFlags = flags;
    }

    function _one(AntseedBillingAudits.ServiceBillingResult memory r)
        private
        pure
        returns (AntseedBillingAudits.ServiceBillingResult[] memory list)
    {
        list = new AntseedBillingAudits.ServiceBillingResult[](1);
        list[0] = r;
    }

    function _cached(
        uint256 agent,
        bytes32 service,
        AntseedBillingAudits.BillingVerdict verdict,
        AntseedBillingAudits.CacheSample memory s
    ) private pure returns (AntseedBillingAudits.ServiceBillingResult[] memory list) {
        AntseedBillingAudits.ServiceBillingResult memory r = _res(agent, service, verdict, 0);
        r.cache = s;
        return _one(r);
    }

    function _submitAt(
        address auditor,
        uint256 epoch,
        bytes32 model,
        AntseedBillingAudits.ServiceBillingResult[] memory list
    ) private {
        vm.prank(auditor);
        billing.submitBillingAudit(epoch, model, EVIDENCE, EVIDENCE_URI, list);
    }

    function _submit(address auditor, AntseedBillingAudits.ServiceBillingResult[] memory list) private {
        _submitAt(auditor, gate.currentEpoch(), MODEL_A, list);
    }

    function _fault(address auditor, uint256 agent, bytes32 service, uint16 flags) private {
        _submit(auditor, _one(_res(agent, service, FAULT, flags)));
    }

    function _clean(address auditor, uint256 agent, bytes32 service) private {
        _submit(auditor, _one(_res(agent, service, CLEAN, 0)));
    }

    function _verdict(uint256 agent, bytes32 service) private view returns (AntseedBillingAudits.BillingVerdict) {
        return billing.liveBillingVerdict(agent, service);
    }

    function _credits(address auditor) private view returns (uint256) {
        return rewards.recipientCredits(address(billing), EPOCH, registry.payoutOf(auditor));
    }

    function _key(uint256 agent, bytes32 service) private view returns (bytes32) {
        return billing.reportKey(gate.currentEpoch(), agent, service, MODEL_A, billing.reportRound(agent, service));
    }

    function _assertEffect(
        IVerificationModule.Effect memory e,
        uint16 seller,
        uint16 captive,
        uint16 buyer,
        uint16 bonus,
        uint8 flags
    ) private pure {
        assertEq(e.sellerCapBps, seller, "seller cap");
        assertEq(e.captiveBuyerCapBps, captive, "captive buyer cap");
        assertEq(e.buyerCapBps, buyer, "buyer cap");
        assertEq(e.bonusBps, bonus, "bonus");
        assertEq(e.flags, flags, "flags");
    }

    function _assertNeutral(IVerificationModule.Effect memory e) private pure {
        _assertEffect(e, 10_000, 10_000, 10_000, 0, 0);
    }

    function _status(uint256 agent, bytes32 service) private view returns (AntseedBillingAudits.CacheStatus) {
        return billing.liveCacheStatus(agent, service);
    }

    // ── 4.1 admission, identity and security invariants ──────────────

    /// @dev 1
    function test_f12_constructorRejectsMismatchedGate() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = new AntseedAuditorRegistry(address(otherGate), address(this));
        AntseedVerificationRewards otherRewards =
            new AntseedVerificationRewards(address(otherGate), MINTER_ID, address(otherRegistry), address(this));
        vm.expectRevert(AntseedBillingAudits.GateMismatch.selector);
        new AntseedBillingAudits(
            address(otherRegistry),
            address(policy),
            address(rewards),
            address(billPools),
            address(identity),
            roleBilling,
            address(this)
        );
        vm.expectRevert(AntseedBillingAudits.GateMismatch.selector);
        new AntseedBillingAudits(
            address(registry),
            address(policy),
            address(otherRewards),
            address(billPools),
            address(identity),
            roleBilling,
            address(this)
        );
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        new AntseedBillingAudits(
            address(registry), address(policy), address(rewards), address(billPools), address(identity), 0, address(this)
        );
        vm.expectRevert(AntseedBillingAudits.InvalidAddress.selector);
        new AntseedBillingAudits(
            address(registry),
            address(policy),
            address(rewards),
            address(0xDEAD),
            address(identity),
            roleBilling,
            address(this)
        );
        assertEq(billing.emissionsGate(), address(gate));
        assertEq(billing.requiredRole(), roleBilling);
    }

    /// @dev 2
    function test_admission_needsBillingRole() public {
        vm.prank(address(0xE0A));
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));

        address kbfOnly = address(0x0904);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        vm.prank(kbfOnly);
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));

        registry.setSuspended(auditorA, true);
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
    }

    /// @dev 3
    function test_admission_acceptsCurrentAndGraceEpochOnly() public {
        _submitAt(auditorA, EPOCH, MODEL_A, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        _submitAt(auditorA, EPOCH - 1, MODEL_A, _one(_res(agentId, SERVICE_B, CLEAN, 0)));

        vm.startPrank(auditorA);
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH + 1, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH - 2, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        vm.stopPrank();
    }

    /// @dev 4
    function test_selfAudit_rejectedForKeyAndPayoutRecipient() public {
        _addAuditor(sellerOwner, roleBilling);
        vm.prank(sellerOwner);
        vm.expectRevert(AntseedBillingAudits.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));

        _payoutNow(auditorA, sellerOwner);
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.SelfAudit.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
    }

    /// @dev 5
    function test_f1_payoutRotationAndMultiKeyCannotConfirmFaultAlone() public {
        address operator = address(0x0FE7);
        _payoutNow(auditorA, operator);
        _payoutNow(auditorB, operator);
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(NONE), "two keys of one operator are one reporter");
        assertEq(billing.faultBitCount(_key(agentId, SERVICE_A), 0), 1);
        assertEq(billing.faultReporters(_key(agentId, SERVICE_A)).length, 1);

        // A key that rotates its payout recipient still reports as the audited epoch's recipient.
        _fault(auditorC, agentId, SERVICE_B, INPUT);
        registry.setPayoutRecipient(auditorC, address(0x0FE8));
        _fault(auditorC, agentId, SERVICE_B, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_B)), uint8(NONE), "a rotated key is still one reporter");
        assertEq(billing.reporterOf(EPOCH, auditorC), auditorC);

        _fault(auditorD, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT), "a second operator confirms");
    }

    /// @dev 6
    function test_m02_suspensionStartsNewRoundAndWithholdsBonus() public {
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        uint256 round = billing.reportRound(agentId, SERVICE_A);
        registry.setSuspended(auditorA, true);
        assertEq(billing.reportRound(agentId, SERVICE_A), round + 1);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(NONE), "the suspended auditor's report no longer counts");

        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.NotAuditor.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_A, FAULT, INPUT)));

        _fault(auditorC, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(_credits(auditorA), 1, "routine credit only: no bonus for the suspended reporter");
        assertEq(_credits(auditorB), 2);
        assertEq(_credits(auditorC), 2);
    }

    /// @dev 7
    function test_f10_evidenceUriSanitization() public {
        string[12] memory rejected = [
            "javascript:alert(1)",
            "ipfs://",
            "https://",
            "http://example.com/e",
            "ipfs://a b",
            "https://example.com/\"x",
            "https://example.com/<x",
            "https://example.com/>x",
            "https://example.com/\\x",
            "https://example.com/`x",
            string(abi.encodePacked("ipfs://a", bytes1(0x0a))),
            string(abi.encodePacked("ipfs://", new bytes(250)))
        ];
        vm.startPrank(auditorA);
        for (uint256 i; i < rejected.length; ++i) {
            vm.expectRevert(AntseedBillingAudits.InvalidEvidenceUri.selector);
            billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, rejected[i], _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        }
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, "", _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, "ipfs://example-cid", _one(_res(agentId, SERVICE_A, CLEAN, 0))
        );
        billing.submitBillingAudit(
            EPOCH, MODEL_A, EVIDENCE, "https://example.com/evidence.json", _one(_res(agentId, SERVICE_A, CLEAN, 0))
        );
        vm.stopPrank();
    }

    /// @dev 8
    function test_f11_validityEpochsMinTwoAndGraceEpochStaysLive() public {
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setValidityEpochs(1);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setValidityEpochs(5);
        billing.setValidityEpochs(4);
        billing.setValidityEpochs(2);

        _enterEpoch(EPOCH + 1, 1_000);
        _submitAt(auditorA, EPOCH, MODEL_A, _one(_res(agentId, SERVICE_A, CLEAN, 0)));
        assertEq(billing.serviceStatus(agentId, SERVICE_A).validUntilEpoch, EPOCH + 2);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN), "live as soon as it lands");
        assertTrue(billing.isBillingClean(agentId));
    }

    /// @dev 9
    function test_i02_unknownAndBurnedAgentsSkippedCleanly() public {
        vm.prank(auditorA);
        vm.expectRevert(AntseedBillingAudits.UnknownAgent.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(0, SERVICE_A, CLEAN, 0)));

        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _res(agentId, SERVICE_A, CLEAN, 0);
        list[1] = _res(999, SERVICE_A, FAULT, INPUT);
        vm.expectEmit(true, true, false, false, address(billing));
        emit AntseedBillingAudits.UnknownAgentSkipped(999, MODEL_A);
        _submit(auditorA, list);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN), "the batch went on");
        assertEq(uint8(_verdict(999, SERVICE_A)), uint8(NONE));
        assertEq(billing.faultReporters(_key(999, SERVICE_A)).length, 0);
    }

    /// @dev 10
    function test_batchValidation_sortedUniqueAndFaultFlagsConsistency() public {
        vm.startPrank(auditorA);
        AntseedBillingAudits.ServiceBillingResult[] memory list = new AntseedBillingAudits.ServiceBillingResult[](2);
        list[0] = _res(agentId, SERVICE_B, CLEAN, 0);
        list[1] = _res(agentId, SERVICE_A, CLEAN, 0);
        _expectInvalid(list);
        list[1] = _res(agentId, SERVICE_B, CLEAN, 0);
        _expectInvalid(list);
        list[0] = _res(agentId2, SERVICE_A, CLEAN, 0);
        list[1] = _res(agentId, SERVICE_A, CLEAN, 0);
        _expectInvalid(list);

        _expectInvalid(_one(_res(agentId, SERVICE_A, FAULT, 0)));
        _expectInvalid(_one(_res(agentId, SERVICE_A, FAULT, 1 << 4)));
        _expectInvalid(_one(_res(agentId, SERVICE_A, CLEAN, INPUT)));
        _expectInvalid(_one(_res(agentId, SERVICE_A, UNDETERMINED, INPUT)));
        _expectInvalid(_one(_res(agentId, SERVICE_A, NONE, 0)));
        _expectInvalid(_one(_res(agentId, bytes32(0), CLEAN, 0)));
        _expectInvalid(_cached(agentId, SERVICE_A, CLEAN, _sample(5_000, 6_000, 1_000, 20, 0)));
        _expectInvalid(_cached(agentId, SERVICE_A, CLEAN, _sample(10_001, 6_000, 1_000, 20, 0)));
        _expectInvalid(_cached(agentId, SERVICE_A, CLEAN, _sample(8_000, 6_000, 10_001, 20, 0)));
        AntseedBillingAudits.CacheSample memory s = _verified();
        s.probeVariant = 5;
        _expectInvalid(_cached(agentId, SERVICE_A, CLEAN, s));
        s = _noCache();
        s.hBps = 1;
        _expectInvalid(_cached(agentId, SERVICE_A, CLEAN, s));
        _expectInvalid(new AntseedBillingAudits.ServiceBillingResult[](0));
        _expectInvalid(new AntseedBillingAudits.ServiceBillingResult[](257));
        vm.stopPrank();

        billing.setAllowedFaultFlags(INPUT | (1 << 4));
        _fault(auditorA, agentId, SERVICE_A, 1 << 4);
        assertEq(billing.faultBitCount(_key(agentId, SERVICE_A), 4), 1, "a new check needs no redeployment");
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setAllowedFaultFlags(0);
    }

    function _expectInvalid(AntseedBillingAudits.ServiceBillingResult[] memory list) private {
        vm.expectRevert(AntseedBillingAudits.InvalidResults.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, list);
    }

    // ── 4.2 fault quorum, confirmation, finality and effects ─────────

    /// @dev 11
    function test_faultQuorum_requiresSameFaultBit() public {
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, IMPOSSIBLE);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(NONE), "two FAULTs on different checks");
        _fault(auditorC, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT));
        assertEq(billing.serviceStatus(agentId, SERVICE_A).faultFlags, INPUT, "only the backed check");
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED));
        assertEq(_credits(auditorA), 1 + 2);
        assertEq(_credits(auditorB), 0, "backed no confirmed check");
        assertEq(_credits(auditorC), 2);
    }

    /// @dev 12
    function test_faultQuorum_mergesMultipleConfirmedFaultBits() public {
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(billing.serviceStatus(agentId, SERVICE_A).faultFlags, INPUT);
        uint256 creditsB = _credits(auditorB);

        _fault(auditorA, agentId, SERVICE_A, INPUT | IMPOSSIBLE);
        _fault(auditorB, agentId, SERVICE_A, INPUT | IMPOSSIBLE);
        AntseedBillingAudits.BillingServiceStatus memory status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.faultFlags, INPUT | IMPOSSIBLE, "merged");
        assertEq(billing.epochFault(EPOCH, agentId).count, 1, "one service, one claim cut");
        (, uint32 faults,) = billing.agentBillingStatus(agentId);
        assertEq(faults, 1);
        assertEq(_credits(auditorB), creditsB, "no second confirmation bonus");
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.IMPOSSIBLE));
    }

    /// @dev 13
    function test_faultEffect_quadraticScalingAndDiversifiedBuyerProtected() public {
        _assertNeutral(billing.liveEffect(agentId));
        uint16[4] memory caps = [uint16(9_000), 6_000, 1_000, 0];
        for (uint256 i; i < 4; ++i) {
            bytes32 service = bytes32(uint256(100 + i));
            _fault(auditorA, agentId, service, OUTPUT);
            _fault(auditorB, agentId, service, OUTPUT);
            _assertEffect(billing.liveEffect(agentId), caps[i], caps[i], 10_000, 0, 1);
            _assertEffect(billing.epochEffect(agentId, EPOCH), caps[i], caps[i], 10_000, 0, 1);
        }
        assertFalse(billing.disqualifiesStandingAt(agentId, EPOCH));
        assertFalse(billing.disqualifiesStandingAt(agentId, EPOCH + 1));
        assertEq(policy.penalizedAgents(EPOCH)[0], agentId);
        assertEq(policy.agentActiveMask(agentId), uint16(1) << BILLING_SLOT);
    }

    /// @dev 14
    function test_f6_claimFinality_epochEffectFrozenAfterClaimable() public {
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        billing.setEffectParams(2_000, 0, 500);
        _assertEffect(billing.liveEffect(agentId), 8_000, 8_000, 10_000, 0, 1);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 9_000, "recorded caps never move");

        _fault(auditorA, agentId2, SERVICE_A, INPUT);
        _fault(auditorB, agentId2, SERVICE_A, INPUT);
        _enterEpoch(EPOCH + 1, 1_000);
        assertFalse(policy.claimableAt(EPOCH));
        billing.clearEpochFault(EPOCH, agentId2, SERVICE_A);
        _assertNeutral(billing.epochEffect(agentId2, EPOCH));
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.clearEpochFault(EPOCH, agentId2, SERVICE_A);

        _enterEpoch(EPOCH + 2, 1_000);
        assertTrue(policy.claimableAt(EPOCH));
        vm.expectRevert(AntseedBillingAudits.EpochFinal.selector);
        billing.clearEpochFault(EPOCH, agentId, SERVICE_A);
        vm.prank(auditorC);
        vm.expectRevert(AntseedBillingAudits.EpochClosed.selector);
        billing.submitBillingAudit(EPOCH, MODEL_A, EVIDENCE, EVIDENCE_URI, _one(_res(agentId, SERVICE_B, FAULT, INPUT)));
        billing.setEffectParams(5_000, 0, 500);
        assertEq(billing.epochEffect(agentId, EPOCH).sellerCapBps, 9_000);
        assertEq(policy.agentClaimBps(agentId, EPOCH), 9_000);
    }

    /// @dev 15
    function test_h03_unstakedAgentGetsLiveVerdictAndCacheButNoClaimCutOrBonus() public {
        billPools.setPower(agentId2, EPOCH, 0);
        _fault(auditorA, agentId2, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, agentId2, SERVICE_A, IMPOSSIBLE);
        _submit(auditorC, _cached(agentId2, SERVICE_B, CLEAN, _verified()));

        assertEq(uint8(_verdict(agentId2, SERVICE_A)), uint8(FAULT), "live verdict");
        assertEq(uint8(_status(agentId2, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.IMPOSSIBLE));
        assertEq(uint8(_status(agentId2, SERVICE_B)), uint8(AntseedBillingAudits.CacheStatus.VERIFIED));
        _assertEffect(billing.liveEffect(agentId2), 9_000, 9_000, 10_000, 0, 1);
        _assertNeutral(billing.epochEffect(agentId2, EPOCH));
        assertFalse(billing.epochFaultRecorded(EPOCH, agentId2, SERVICE_A));
        assertEq(policy.penalizedAgents(EPOCH).length, 0);
        assertEq(_credits(auditorA), 0);
        assertEq(_credits(auditorB), 0);
        assertEq(_credits(auditorC), 0);
    }

    /// @dev 16, and the repeat-refresh edge case: a repeat about the epoch before never touches the
    ///      newer status's cache metrics or counts.
    function test_l02_graceEpochReportNeverClobbersNewerEpochLiveStatus() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        _enterEpoch(EPOCH + 1, 1_000);
        AntseedBillingAudits.CacheSample memory measured = _sample(6_000, 3_000, 1_000, 20, 0);
        _submitAt(auditorB, EPOCH + 1, MODEL_A, _cached(agentId, SERVICE_A, CLEAN, measured));
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.MEASURED));

        _submitAt(auditorA, EPOCH, MODEL_A, _cached(agentId, SERVICE_A, CLEAN, _sample(9_000, 8_000, 1_000, 20, 0)));
        _submitAt(auditorC, EPOCH, MODEL_A, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        AntseedBillingAudits.CacheMetrics memory cm = billing.cacheMetrics(agentId, SERVICE_A);
        assertEq(cm.measuredEpoch, EPOCH + 1);
        assertEq(cm.hLowBps, 3_000);
        AntseedBillingAudits.BillingServiceStatus memory status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.epoch, EPOCH + 1);
        assertFalse(status.cacheVerified);
        (uint32 clean,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(verified, 0);

        _submitAt(auditorA, EPOCH, MODEL_A, _one(_res(agentId, SERVICE_A, FAULT, INPUT)));
        _submitAt(auditorC, EPOCH, MODEL_A, _one(_res(agentId, SERVICE_A, FAULT, INPUT)));
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN), "the newer epoch's status stays");
        assertEq(billing.cacheMetrics(agentId, SERVICE_A).measuredEpoch, EPOCH + 1);
        assertEq(billing.epochFault(EPOCH, agentId).count, 1, "the grace-epoch FAULT still cuts its own epoch");
        assertEq(policy.agentClaimBps(agentId, EPOCH), 9_000);
        assertEq(billing.epochFault(EPOCH + 1, agentId).count, 0);
    }

    /// @dev 17
    function test_i04_loweredQuorumConfirmsOnRepeatWithoutFlipFlop() public {
        billing.setRequiredReports(FAULT, 3);
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(NONE));

        billing.setRequiredReports(FAULT, 2);
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT), "a repeat confirms once");
        assertEq(billing.faultChanges(agentId, SERVICE_A), 1);

        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        assertEq(billing.faultChanges(agentId, SERVICE_A), 1, "repeats change nothing");
        assertEq(billing.epochFault(EPOCH, agentId).count, 1);

        billing.setFaultReplacementReports(2);
        _clean(auditorA, agentId, SERVICE_A);
        _clean(auditorA, agentId, SERVICE_A);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT), "one reporter cannot clear it by repeating");
    }

    /// @dev 18
    function test_faultReplacement_requiresReplacementQuorumAndResetsRound() public {
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        (uint32 clean, uint32 faults,) = billing.agentBillingStatus(agentId);
        assertEq(faults, 1);
        assertEq(billing.faultChanges(agentId, SERVICE_A), 1);

        _clean(auditorC, agentId, SERVICE_A);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN), "replacement quorum 1");
        (clean, faults,) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(billing.faultChanges(agentId, SERVICE_A), 2, "new round");

        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT));
        billing.setFaultReplacementReports(2);
        _clean(auditorC, agentId, SERVICE_A);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(FAULT), "replacement quorum 2");
        _clean(auditorD, agentId, SERVICE_A);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN));
        (clean, faults,) = billing.agentBillingStatus(agentId);
        assertEq(clean, 1);
        assertEq(faults, 0);
        assertEq(billing.faultChanges(agentId, SERVICE_A), 4);
    }

    // ── 4.3 cache recognition ────────────────────────────────────────

    /// @dev 19
    function test_neutrality_noDiscountAndLowAndNoneDeliveredNeverPenalize() public {
        billing.setEffectParams(1_000, 100, 500);
        AntseedBillingAudits.CacheSample[5] memory samples = [
            _sample(9_000, 8_000, 10_000, 20, 0),
            _sample(4_000, 2_000, 1_000, 20, BillingCodes.CACHE_FLAG_LOW_RECOGNITION),
            _sample(500, 0, 1_000, 20, BillingCodes.CACHE_FLAG_NO_WARM_HITS),
            _sample(8_000, 6_000, 1_000, 8, 0),
            _sample(4_000, 3_000, 1_000, 20, BillingCodes.CACHE_FLAG_BREAKPOINTS_DROPPED)
        ];
        AntseedBillingAudits.CacheStatus[5] memory expected = [
            AntseedBillingAudits.CacheStatus.NO_DISCOUNT,
            AntseedBillingAudits.CacheStatus.LOW,
            AntseedBillingAudits.CacheStatus.NONE_DELIVERED,
            AntseedBillingAudits.CacheStatus.INCONCLUSIVE,
            AntseedBillingAudits.CacheStatus.INCONCLUSIVE
        ];
        for (uint256 i; i < 5; ++i) {
            bytes32 service = bytes32(uint256(200 + i));
            _submit(auditorA, _cached(agentId, service, CLEAN, samples[i]));
            assertEq(uint8(_status(agentId, service)), uint8(expected[i]));
            assertFalse(billing.isCacheVerified(agentId, service));
            assertEq(uint8(_verdict(agentId, service)), uint8(CLEAN));
        }
        _assertNeutral(billing.liveEffect(agentId));
        _assertNeutral(billing.epochEffect(agentId, EPOCH));
        assertEq(policy.agentActiveMask(agentId), 0, "nothing to apply at settlement");
        assertTrue(billing.isBillingClean(agentId));
    }

    /// @dev 20
    function test_cacheVerified_badgeAndOptionalBonusAndMarkActiveOptimization() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        assertTrue(billing.isCacheVerified(agentId, SERVICE_A));
        assertEq(policy.agentActiveMask(agentId), 0, "no bonus, no settlement work");
        _assertNeutral(billing.liveEffect(agentId));

        billing.setEffectParams(1_000, 100, 150);
        _assertEffect(billing.liveEffect(agentId), 10_000, 10_000, 10_000, 100, 0);
        assertTrue(policy.syncActive(BILLING_SLOT, agentId), "anyone marks it once the bonus is on");

        _submit(auditorA, _cached(agentId2, SERVICE_A, CLEAN, _verified()));
        assertEq(policy.agentActiveMask(agentId2), uint16(1) << BILLING_SLOT, "marked when it earns a bonus");
        _submit(auditorA, _cached(agentId2, SERVICE_B, CLEAN, _verified()));
        _assertEffect(billing.liveEffect(agentId2), 10_000, 10_000, 10_000, 150, 0);
        (,, uint32 verified) = billing.agentBillingStatus(agentId2);
        assertEq(verified, 2);

        bytes32 other = bytes32(uint256(3));
        _fault(auditorA, agentId2, other, INPUT);
        _fault(auditorB, agentId2, other, INPUT);
        _assertEffect(billing.liveEffect(agentId2), 9_000, 9_000, 10_000, 0, 1);
        assertTrue(billing.isCacheVerified(agentId2, SERVICE_A), "the other services keep their badge");
    }

    /// @dev 21
    function test_effectiveCacheRecognition_discountRatioBinding() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        (uint16 hLow, bool usable, AntseedBillingAudits.CacheStatus status) =
            billing.effectiveCacheRecognition(agentId, SERVICE_A, 1_050);
        assertEq(hLow, 6_000);
        assertTrue(usable);
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.VERIFIED));
        (hLow, usable,) = billing.effectiveCacheRecognition(agentId, SERVICE_A, 900);
        assertTrue(usable, "within 10% relative");
        (hLow, usable, status) = billing.effectiveCacheRecognition(agentId, SERVICE_A, 1_200);
        assertEq(hLow, 0);
        assertFalse(usable, "the discount moved: measure again");
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED));

        _submit(auditorA, _cached(agentId, SERVICE_B, CLEAN, _sample(500, 100, 1_000, 20, BillingCodes.CACHE_FLAG_NO_WARM_HITS)));
        (hLow, usable, status) = billing.effectiveCacheRecognition(agentId, SERVICE_B, 1_000);
        assertEq(hLow, 0);
        assertTrue(usable);
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.NONE_DELIVERED));

        _fault(auditorA, agentId, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, agentId, SERVICE_A, IMPOSSIBLE);
        AntseedBillingAudits.CacheMetrics memory cm = billing.cacheMetrics(agentId, SERVICE_A);
        assertEq(cm.hBps, 0);
        assertEq(cm.hLowBps, 0);
        (hLow, usable, status) = billing.effectiveCacheRecognition(agentId, SERVICE_A, 1_000);
        assertEq(hLow, 0);
        assertTrue(usable);
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.IMPOSSIBLE));

        _submit(auditorA, _cached(agentId2, SERVICE_A, CLEAN, _sample(9_000, 8_000, 10_000, 20, 0)));
        (, usable, status) = billing.effectiveCacheRecognition(agentId2, SERVICE_A, 10_000);
        assertFalse(usable, "no discount offered");
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.NO_DISCOUNT));
        _enterEpoch(EPOCH + 2, 0);
        (, usable, status) = billing.effectiveCacheRecognition(agentId, SERVICE_B, 1_000);
        assertFalse(usable, "expired");
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED));
    }

    /// @dev 22
    function test_cacheAggregation_multiReporterAveragingAndSelfUpdate() public {
        billing.setRequiredCacheReports(2);
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _sample(8_000, 6_000, 1_000, 20, BillingCodes.CACHE_FLAG_STEADY_MISSES)));
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED), "one sample");

        _submit(auditorB, _cached(agentId, SERVICE_A, CLEAN, _sample(6_000, 4_000, 2_000, 30, 0)));
        AntseedBillingAudits.CacheMetrics memory cm = billing.cacheMetrics(agentId, SERVICE_A);
        assertEq(cm.hBps, 7_000);
        assertEq(cm.hLowBps, 5_000);
        assertEq(cm.discountBps, 1_500);
        assertEq(cm.warmCalls, 25);
        assertEq(cm.cacheFlags, 0, "a flag one of two reporters set is no majority");
        assertEq(uint8(cm.status), uint8(AntseedBillingAudits.CacheStatus.VERIFIED));
        assertTrue(billing.isCacheVerified(agentId, SERVICE_A));

        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _sample(9_000, 8_000, 1_000, 20, 0)));
        cm = billing.cacheMetrics(agentId, SERVICE_A);
        assertEq(cm.hBps, 7_500, "replaced, not added");
        assertEq(cm.hLowBps, 6_000);

        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _sample(2_000, 1_000, 1_000, 20, BillingCodes.CACHE_FLAG_LOW_RECOGNITION)));
        _submit(auditorB, _cached(agentId, SERVICE_A, CLEAN, _sample(2_000, 1_000, 1_000, 20, BillingCodes.CACHE_FLAG_LOW_RECOGNITION)));
        cm = billing.cacheMetrics(agentId, SERVICE_A);
        assertEq(cm.cacheFlags, BillingCodes.CACHE_FLAG_LOW_RECOGNITION, "both reporters set it");
        assertEq(uint8(cm.status), uint8(AntseedBillingAudits.CacheStatus.LOW));
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        (,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 0, "a repeat recounts the badge");
    }

    /// @dev 23
    function test_undeterminedBillingStillPublishesRoutingCacheAsMeasuredNotVerified() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, UNDETERMINED, _verified()));
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(UNDETERMINED));
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.MEASURED));
        (uint16 hLow, bool usable,) = billing.effectiveCacheRecognition(agentId, SERVICE_A, 1_000);
        assertEq(hLow, 6_000);
        assertTrue(usable);
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
        (uint32 clean, uint32 faults, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean + faults + verified, 0);
    }

    /// @dev Coordinator edge case 2: a CLEAN audit without a cache probe never extends an older
    ///      verified measurement into its own longer expiry.
    function test_inputOverheadOnlyCleanNeverExtendsOlderCacheBadge() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        (,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 1);
        _enterEpoch(EPOCH + 1, 1_000);
        _clean(auditorB, agentId, SERVICE_A);
        AntseedBillingAudits.BillingServiceStatus memory status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.validUntilEpoch, EPOCH + 3);
        assertFalse(status.cacheVerified, "the measurement ends at EPOCH + 2");
        (,, verified) = billing.agentBillingStatus(agentId);
        assertEq(verified, 0);
        assertTrue(billing.isCacheVerified(agentId, SERVICE_A), "the badge view still holds until it expires");
        _enterEpoch(EPOCH + 2, 1_000);
        assertFalse(billing.isCacheVerified(agentId, SERVICE_A));
    }

    /// @dev 24: the per-expiry counters always equal the sums over the live service statuses.
    function testFuzz_expiryCounts_fuzzAllTransitionsNeverUnderflowOrDrift(uint256 seed) public {
        bytes32[3] memory services = [bytes32(uint256(31)), bytes32(uint256(32)), bytes32(uint256(33))];
        billing.setEffectParams(1_000, 100, 500);
        for (uint256 step; step < 14; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            bytes32 service = services[r % 3];
            uint256 action = (r >> 8) % 8;
            uint256 epoch = gate.currentEpoch();
            if (action == 0) {
                _clean(auditorA, agentId, service);
            } else if (action == 1) {
                _submit(auditorB, _cached(agentId, service, CLEAN, _verified()));
            } else if (action == 2) {
                _fault(auditorA, agentId, service, INPUT);
                _fault(auditorC, agentId, service, INPUT);
            } else if (action == 3) {
                _submit(auditorD, _one(_res(agentId, service, UNDETERMINED, 0)));
            } else if (action == 4) {
                _submitAt(auditorA, epoch, MODEL_B, _cached(agentId, service, CLEAN, _verified()));
            } else if (action == 5) {
                bytes32[] memory list = new bytes32[](1);
                list[0] = service;
                billing.clearBillingServiceStatuses(agentId, list);
            } else if (action == 6) {
                _submitAt(auditorC, epoch - 1, MODEL_A, _cached(agentId, service, CLEAN, _verified()));
            } else {
                _enterEpoch(epoch + 1, 1_000);
            }
            _assertCountsMatch(services);
        }
    }

    function _assertCountsMatch(bytes32[3] memory services) private view {
        uint256 nowEpoch = gate.currentEpoch();
        uint32 clean;
        uint32 faults;
        uint32 verified;
        for (uint256 i; i < 3; ++i) {
            AntseedBillingAudits.BillingServiceStatus memory s = billing.serviceStatus(agentId, services[i]);
            if (s.validUntilEpoch <= nowEpoch) continue;
            if (s.verdict == CLEAN) {
                ++clean;
                if (s.cacheVerified) ++verified;
            } else if (s.verdict == FAULT) {
                ++faults;
            }
            assertTrue(!s.cacheVerified || s.verdict == CLEAN, "only CLEAN services are cache-verified");
        }
        (uint32 c, uint32 f, uint32 v) = billing.agentBillingStatus(agentId);
        assertEq(c, clean, "clean");
        assertEq(f, faults, "fault");
        assertEq(v, verified, "cache verified");
    }

    // ── 4.4 rewards, credits and gas ─────────────────────────────────

    /// @dev 25
    function test_f9_creditsRequireAllowlistedModelAndCapPerModelPerEpoch() public {
        _clean(auditorA, agentId, SERVICE_A);
        assertEq(_credits(auditorA), 1, "routine credit");
        _clean(auditorB, agentId, SERVICE_B);
        assertEq(_credits(auditorB), 0, "one credited audit per model and epoch");

        bytes32 unlisted = keccak256("example-unlisted-model");
        _submitAt(auditorC, EPOCH, unlisted, _one(_res(agentId2, SERVICE_A, CLEAN, 0)));
        assertEq(_credits(auditorC), 0, "not allowlisted");
        billing.setModelCreditsPerAudit(unlisted, 3);
        _submitAt(auditorC, EPOCH, unlisted, _one(_res(agentId2, SERVICE_B, CLEAN, 0)));
        assertEq(_credits(auditorC), 3, "its own rate makes it creditable");

        _submitAt(auditorD, EPOCH, MODEL_B, _one(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        assertEq(_credits(auditorD), 0, "no CLEAN or FAULT among staked results");

        _fault(auditorC, agentId2, SERVICE_A, INPUT);
        _fault(auditorD, agentId2, SERVICE_A, INPUT);
        assertEq(_credits(auditorC), 3 + 2, "confirmation bonus");
        assertEq(_credits(auditorD), 2);
        _fault(auditorB, agentId2, SERVICE_A, INPUT);
        _fault(auditorA, agentId2, SERVICE_A, INPUT);
        assertEq(_credits(auditorB), 0, "no pile-on after the confirmation");

        rewards.pause();
        _fault(auditorA, agentId2, SERVICE_B, OUTPUT);
        _fault(auditorB, agentId2, SERVICE_B, OUTPUT);
        assertEq(uint8(_verdict(agentId2, SERVICE_B)), uint8(FAULT), "refused credits never block verdicts");
        policy.pause();
        _clean(auditorC, agentId, bytes32(uint256(9)));
        assertEq(uint8(_verdict(agentId, bytes32(uint256(9)))), uint8(CLEAN), "nor does a paused policy");
    }

    /// @dev 26
    function test_liveEffect_gasBoundedUnderStipend() public {
        billing.setValidityEpochs(4);
        for (uint256 i; i < 4; ++i) {
            if (i != 0) _enterEpoch(EPOCH + i, 1_000);
            _fault(auditorA, agentId, bytes32(uint256(300 + i)), INPUT);
            _fault(auditorB, agentId, bytes32(uint256(300 + i)), INPUT);
        }
        assertEq(billing.lastBillingExpiry(agentId), EPOCH + 3 + 4);
        (, uint32 faults,) = billing.agentBillingStatus(agentId);
        assertEq(faults, 4, "four expiry buckets live");

        assertEq(billing.liveEffect(agentId).sellerCapBps, 0);

        // The policy reads the effect through a staticcall capped at its module gas limit; at the
        // smallest limit allowed, with every slot cold, the read still succeeds.
        policy.setModuleCallGasLimit(policy.MIN_MODULE_CALL_GAS());
        vm.cool(address(billing));
        vm.cool(address(gate));
        assertTrue(policy.syncActive(BILLING_SLOT, agentId), "fits the smallest module call budget, cold");
    }

    // ── params ───────────────────────────────────────────────────────

    function test_params() public {
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setRequiredReports(NONE, 1);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setRequiredReports(FAULT, 6);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setFaultReplacementReports(0);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setRequiredCacheReports(6);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setCacheThresholds(5_000, 6_000, 9_000, 1_000, 12);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setCacheThresholds(5_000, 1_000, 9_000, 1_000, 0);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setEffectParams(1_000, 501, 500);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setEffectParams(1_000, 100, 1_001);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setCreditParams(0, 2, 1, 2_000);
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.setModelCreditsPerAudit(bytes32(0), 1);
        vm.prank(auditorA);
        vm.expectRevert();
        billing.setEffectParams(1_000, 100, 500);

        assertEq(billing.requiredReports(CLEAN), 1);
        assertEq(billing.requiredReports(FAULT), 2);
        assertEq(billing.requiredReports(UNDETERMINED), 1);
        assertEq(billing.allowedFaultFlags(), BillingCodes.INITIAL_ALLOWED_FAULT_FLAGS);
        billing.setCacheThresholds(7_000, 1_000, 9_000, 1_000, 12);
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.MEASURED), "stricter bar");
    }

    function test_clearServiceStartsOverAndDropsCache() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        _fault(auditorA, agentId, SERVICE_B, INPUT);
        _fault(auditorB, agentId, SERVICE_B, INPUT);
        bytes32[] memory list = new bytes32[](2);
        list[0] = SERVICE_A;
        list[1] = SERVICE_B;
        billing.clearBillingServiceStatuses(agentId, list);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(NONE));
        assertEq(uint8(_verdict(agentId, SERVICE_B)), uint8(NONE));
        assertEq(uint8(billing.cacheMetrics(agentId, SERVICE_A).status), 0);
        (uint32 clean, uint32 faults, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean + faults + verified, 0);
        assertEq(billing.epochFault(EPOCH, agentId).count, 1, "claim cuts stay until cleared on their own");
        vm.expectRevert(AntseedBillingAudits.InvalidValue.selector);
        billing.clearBillingServiceStatuses(agentId, new bytes32[](0));
    }

    function test_modelChangeResetsTheService() public {
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        _submitAt(auditorB, EPOCH, MODEL_B, _one(_res(agentId, SERVICE_A, UNDETERMINED, 0)));
        AntseedBillingAudits.BillingServiceStatus memory status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.modelHash, MODEL_B);
        assertEq(uint8(status.verdict), uint8(UNDETERMINED));
        assertEq(uint8(billing.cacheMetrics(agentId, SERVICE_A).status), 0, "the old model's cache data goes");
        (uint32 clean,, uint32 verified) = billing.agentBillingStatus(agentId);
        assertEq(clean + verified, 0);
    }

    // ── audit round 2 cleanups ───────────────────────────────────────

    /// @dev L-01: a live IMPOSSIBLE measurement stays usable (a zero prior) after a FAULT on another
    ///      check lands in the next epoch.
    function test_l01_impossibleCacheStaysUsableUnderLaterOtherFault() public {
        _fault(auditorA, agentId, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, agentId, SERVICE_A, IMPOSSIBLE);
        _enterEpoch(EPOCH + 1, 1_000);
        _fault(auditorA, agentId, SERVICE_A, INPUT);
        _fault(auditorB, agentId, SERVICE_A, INPUT);
        assertEq(billing.serviceStatus(agentId, SERVICE_A).faultFlags, INPUT, "a new epoch's FAULT, not merged");
        (uint16 hLow, bool usable, AntseedBillingAudits.CacheStatus status) =
            billing.effectiveCacheRecognition(agentId, SERVICE_A, 1_000);
        assertEq(hLow, 0);
        assertTrue(usable, "still a usable zero prior");
        assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.IMPOSSIBLE));
    }

    /// @dev L-02: a live discount outside 0..10,000 never matches, even at a 100% tolerance.
    function test_l02_outOfRangeLiveDiscountNeverMatches() public {
        billing.setCacheThresholds(5_000, 1_000, 9_000, 10_000, 12);
        _submit(auditorA, _cached(agentId, SERVICE_A, CLEAN, _verified()));
        (uint16 hLow, bool usable,) = billing.effectiveCacheRecognition(agentId, SERVICE_A, 9_000);
        assertEq(hLow, 6_000);
        assertTrue(usable, "any in-range discount matches at a 100% tolerance");
        uint16[2] memory bad = [UNMEASURED, uint16(10_001)];
        for (uint256 i; i < 2; ++i) {
            AntseedBillingAudits.CacheStatus status;
            (hLow, usable, status) = billing.effectiveCacheRecognition(agentId, SERVICE_A, bad[i]);
            assertEq(hLow, 0);
            assertFalse(usable);
            assertEq(uint8(status), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED));
        }
    }

    /// @dev I-01: merging a second confirmed check into the same epoch's FAULT keeps the largest
    ///      input and output excess.
    function test_i01_mergedFaultKeepsLargestExcess() public {
        AntseedBillingAudits.ServiceBillingResult memory r = _res(agentId, SERVICE_A, FAULT, INPUT);
        r.inputExcessBps = 500;
        r.outputExcessBps = 40;
        _submit(auditorA, _one(r));
        _submit(auditorB, _one(r));
        r = _res(agentId, SERVICE_A, FAULT, OUTPUT);
        r.outputExcessBps = 300;
        _submit(auditorA, _one(r));
        _submit(auditorB, _one(r));
        AntseedBillingAudits.BillingServiceStatus memory status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.faultFlags, INPUT | OUTPUT);
        assertEq(status.inputExcessBps, 500, "kept");
        assertEq(status.outputExcessBps, 300, "raised");

        _enterEpoch(EPOCH + 1, 1_000);
        r = _res(agentId, SERVICE_A, FAULT, OUTPUT);
        r.outputExcessBps = 100;
        _submit(auditorA, _one(r));
        _submit(auditorB, _one(r));
        status = billing.serviceStatus(agentId, SERVICE_A);
        assertEq(status.faultFlags, OUTPUT, "a new epoch starts over");
        assertEq(status.inputExcessBps, 0);
        assertEq(status.outputExcessBps, 100);
    }

    function test_cleanReplacingImpossibleFaultDropsImpossibleCache() public {
        _fault(auditorA, agentId, SERVICE_A, IMPOSSIBLE);
        _fault(auditorB, agentId, SERVICE_A, IMPOSSIBLE);
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.IMPOSSIBLE));
        _clean(auditorC, agentId, SERVICE_A);
        assertEq(uint8(_verdict(agentId, SERVICE_A)), uint8(CLEAN));
        assertEq(uint8(_status(agentId, SERVICE_A)), uint8(AntseedBillingAudits.CacheStatus.UNMEASURED));
    }
}
