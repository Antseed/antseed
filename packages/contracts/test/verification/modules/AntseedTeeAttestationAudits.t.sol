// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Vm } from "forge-std/Vm.sol";
import { console2 } from "forge-std/console2.sol";
import { ERC721 } from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import { ERC1967Proxy } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import { IERC8004Registry } from "../../../interfaces/IERC8004Registry.sol";
import { IVerificationModule, VerificationEffects } from "../../../interfaces/IVerificationModule.sol";
import { AntseedVerificationRegistry } from "../../../verification/AntseedVerificationRegistry.sol";
import { AntseedAuditorRegistry } from "../../../verification/AntseedAuditorRegistry.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { MockVerificationModule } from "../../mocks/MockVerificationModule.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { OwnAudit } from "./OwnAudit.sol";

/// @dev A plain OpenZeppelin ERC721 standing in for the ERC-8004 identity registry; the module only
///      calls `ownerOf`.
contract OzAgentRegistry is ERC721 {
    constructor() ERC721("Example Agents", "AGENT") { }

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

contract MockCustomTeeRoleAuditorRegistry {
    address public immutable emissionsGate;
    uint32 public immutable ROLE_TEE_ATTESTATION;
    uint256 public revocationNonce;
    mapping(address => uint32) public roles;

    constructor(address gate_, uint32 roleTee_) {
        emissionsGate = gate_;
        ROLE_TEE_ATTESTATION = roleTee_;
    }

    function setRoles(address auditor, uint32 mask) external {
        roles[auditor] = mask;
    }

    function payoutOfAt(address auditor, uint256) external pure returns (address) {
        return auditor;
    }

    function canActAt(address auditor, uint256, uint32 requiredRole_) external view returns (bool) {
        return requiredRole_ != 0 && (roles[auditor] & requiredRole_) == requiredRole_;
    }
}

contract AntseedTeeAttestationAuditsTest is ActivityTestBase {
    /// @dev The slot and guardrails M007 gives the module.
    uint8 private constant SLOT = 2;
    uint8 private constant SHADOW_SLOT = 5;
    uint256 private constant EPOCH = 5;
    bytes32 private constant IMAGE = keccak256("example-seller-image");
    bytes32 private constant OTHER_IMAGE = keccak256("example-other-image");
    bytes32 private constant EVIDENCE = keccak256("example-attestation-bundle");
    bytes32 private constant OTHER_EVIDENCE = keccak256("example-other-attestation-bundle");

    AntseedTeeAttestationAudits.TeeLevel private constant NONE = AntseedTeeAttestationAudits.TeeLevel.NONE;
    AntseedTeeAttestationAudits.TeeLevel private constant NODE = AntseedTeeAttestationAudits.TeeLevel.NODE;
    AntseedTeeAttestationAudits.TeeLevel private constant FULL = AntseedTeeAttestationAudits.TeeLevel.FULL_STACK;

    MockERC8004Registry private identity;
    AntseedTeeAttestationAudits private tee;
    address private sellerOwner = address(0x0A11);
    address private newOwner = address(0x0A22);
    address[] private auditors;
    uint256 private agentId;
    uint32 private roleTee;

    function setUp() public {
        _deployStack();
        identity = new MockERC8004Registry();
        _enterEpoch(EPOCH - 1, 1_000);
        tee = new AntseedTeeAttestationAudits(address(registry), address(identity), address(this));
        verificationRegistry.setModule(SLOT, address(tee), _teeGuardrails());
        roleTee = registry.ROLE_TEE_ATTESTATION();
        _moreAuditors(4);
        vm.prank(sellerOwner);
        agentId = identity.register();
        _enterEpoch(EPOCH, 1_000);
    }

    /// @dev As M007 sets them: never a cut, at most +25% on each side, no bonus revocation.
    function _teeGuardrails() private pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxSellerBonusBps = 2_500;
        g.maxBuyerBonusBps = 2_500;
    }

    function _moreAuditors(uint256 count) private {
        for (uint256 i; i < count; ++i) {
            auditors.push(address(uint160(0x7EE0 + auditors.length)));
            _addAuditor(auditors[auditors.length - 1], roleTee);
        }
    }

    function _attestOn(
        AntseedTeeAttestationAudits module,
        address auditor,
        AntseedTeeAttestationAudits.TeeLevel level,
        bytes32 image,
        bytes32 evidence
    ) private {
        uint256 epoch = module.currentEpoch();
        uint256 round = module.currentRound(agentId);
        address owner = _ownerIn(module.identityRegistry());
        vm.prank(auditor);
        module.submitTeeAttestations(OwnAudit.tee(epoch, round, agentId, owner, level, image, evidence));
    }

    /// @dev `agentId`'s owner in `identityRegistry`, or zero when `ownerOf` reverts.
    function _ownerIn(IERC8004Registry identityRegistry) private view returns (address) {
        try identityRegistry.ownerOf(agentId) returns (address owner) {
            return owner;
        } catch {
            return address(0);
        }
    }

    function _attest(address auditor, AntseedTeeAttestationAudits.TeeLevel level, bytes32 image) private {
        _attestOn(tee, auditor, level, image, EVIDENCE);
    }

    function _revoke(address auditor) private {
        _attest(auditor, NONE, bytes32(0));
    }

    /// @dev Submits at the current epoch and round and expects `selector`.
    function _attestReverts(address auditor, AntseedTeeAttestationAudits.TeeLevel level, bytes32 image, bytes4 selector)
        private
    {
        uint256 epoch = tee.currentEpoch();
        uint256 round = tee.currentRound(agentId);
        address owner = _ownerIn(identity);
        vm.prank(auditor);
        vm.expectRevert(selector);
        tee.submitTeeAttestations(OwnAudit.tee(epoch, round, agentId, owner, level, image, EVIDENCE));
    }

    function _submitAt(address auditor, uint256 epoch, uint256 round, bytes4 selector) private {
        _submitFor(auditor, epoch, round, sellerOwner, FULL, IMAGE, selector);
    }

    /// @dev Submits a report prepared for `epoch`, `round` and `owner` and expects `selector`.
    function _submitFor(
        address auditor,
        uint256 epoch,
        uint256 round,
        address owner,
        AntseedTeeAttestationAudits.TeeLevel level,
        bytes32 image,
        bytes4 selector
    ) private {
        vm.prank(auditor);
        vm.expectRevert(selector);
        tee.submitTeeAttestations(OwnAudit.tee(epoch, round, agentId, owner, level, image, EVIDENCE));
    }

    function _confirm(AntseedTeeAttestationAudits.TeeLevel level) private {
        _attest(auditors[0], level, IMAGE);
        _attest(auditors[1], level, IMAGE);
    }

    function _bonus() private view returns (uint16) {
        return tee.liveEffect(agentId).sellerBonusBps;
    }

    function _settledSellerBps() private view returns (uint16 s) {
        (s,,) = verificationRegistry.agentMultipliers(agentId);
    }

    function _key(AntseedTeeAttestationAudits.TeeLevel level, bytes32 image) private view returns (bytes32) {
        return tee.reportKey(EPOCH, agentId, sellerOwner, level, image, tee.currentRound(agentId));
    }

    /// @dev Whether a report key reached its quorum: `confirmed` (slot 13).
    function _confirmed(bytes32 key) private view returns (bool) {
        return uint256(vm.load(address(tee), keccak256(abi.encode(key, uint256(13))))) != 0;
    }

    /// @dev `agentId`'s confirmed revocations and owner clears: `revocationRound` (slot 11).
    function _revocationRound() private view returns (uint256) {
        return uint256(vm.load(address(tee), keccak256(abi.encode(agentId, uint256(11)))));
    }

    /// @dev Quorum changes so far: `quorumRound`, packed into slot 10 (`test_storageLayoutIsPacked`).
    function _quorumRound() private view returns (uint256) {
        return uint48(uint256(vm.load(address(tee), bytes32(uint256(10)))) >> 48);
    }

    // ── quorum ───────────────────────────────────────────────────────

    function test_nodeNeedsQuorum() public {
        _attest(auditors[0], NODE, IMAGE);
        assertEq(_bonus(), 0, "one report is not a quorum");
        assertFalse(tee.isTeeVerified(agentId));

        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 0, "Partial TEE (NODE) defaults to 0% bonus (badge only)");
        assertTrue(tee.isTeeVerified(agentId));
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(a.owner, sellerOwner);
        assertEq(uint8(a.level), uint8(NODE));
        assertEq(a.auditedEpoch, EPOCH);
        assertEq(a.validUntilEpoch, EPOCH + 2);
        assertTrue(_confirmed(_key(NODE, IMAGE)));

        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.flags, 0);
        assertEq(_settledSellerBps(), BPS);
    }

    function test_fullStackDefaultGivesTwentyFivePercentSymmetricBonus() public {
        _confirm(FULL);
        assertTrue(tee.isTeeVerified(agentId));
        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 2_500, "Full TEE gives +25% seller bonus");
        assertEq(e.buyerBonusBps, 2_500, "Full TEE gives +25% buyer bonus symmetrically");
        assertEq(e.flags, 0);
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(sellerBps, 12_500);
        assertEq(buyerBps, 12_500);
    }

    function test_quorumOfOneAndThree() public {
        tee.setParams(500, 1_000, 2, 1);
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 1_000, "a quorum of one confirms at once");

        tee.clearAttestation(agentId);
        tee.setParams(500, 1_000, 2, 3);
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 0);
        _attest(auditors[2], NODE, IMAGE);
        assertEq(_bonus(), 500);
    }

    function test_maxQuorumAndMaxValidity() public {
        _moreAuditors(1);
        tee.setParams(500, 1_000, 52, 5);
        for (uint256 i; i < 4; ++i) {
            _attest(auditors[i], FULL, IMAGE);
        }
        assertEq(_bonus(), 0, "four of five");
        _attest(auditors[4], FULL, IMAGE);
        assertEq(_bonus(), 1_000);
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 52);
        _enterEpoch(EPOCH + 51, 9_999);
        assertEq(_bonus(), 1_000, "the 52nd epoch");
        _enterEpoch(EPOCH + 52, 0);
        assertEq(_bonus(), 0, "expired");
    }

    function test_reportersMustAgreeOnLevelAndImage() public {
        _attest(auditors[0], NODE, IMAGE);
        _attest(auditors[1], NODE, OTHER_IMAGE);
        assertFalse(tee.isTeeVerified(agentId), "other image");
        _attest(auditors[2], FULL, IMAGE);
        assertFalse(tee.isTeeVerified(agentId), "other level");
        assertEq(tee.reportCount(_key(NODE, IMAGE)), 1);
        assertEq(tee.reportCount(_key(NODE, OTHER_IMAGE)), 1);
        assertEq(tee.reportCount(_key(FULL, IMAGE)), 1);
        _attest(auditors[3], NODE, IMAGE);
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NODE));
        assertEq(_bonus(), 0, "Partial TEE has no bonus by default");
    }

    function test_differentEvidenceReachesQuorum() public {
        _attestOn(tee, auditors[0], FULL, IMAGE, EVIDENCE);
        uint256 epoch = tee.currentEpoch();
        uint256 round = tee.currentRound(agentId);
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationConfirmed(
            EPOCH, agentId, sellerOwner, FULL, IMAGE, uint40(EPOCH + 2), OTHER_EVIDENCE
        );
        vm.prank(auditors[1]);
        tee.submitTeeAttestations(OwnAudit.tee(epoch, round, agentId, sellerOwner, FULL, IMAGE, OTHER_EVIDENCE));
        assertEq(_bonus(), 2_500, "evidence bundles may differ; level and image agree");
    }

    function test_fullStackUpgradesNodeInTheSameEpoch() public {
        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(_bonus(), 0);

        // The same two auditors follow the upgrade.
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 0, "one of two");
        assertTrue(tee.isTeeVerified(agentId), "the confirmed level stays meanwhile");
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(FULL));
        assertEq(tee.reportCount(_key(NODE, IMAGE)), 0);
        assertEq(tee.reportCount(_key(FULL, IMAGE)), 2);
        assertTrue(_confirmed(_key(NODE, IMAGE)));
    }

    function test_reporterCorrectsItsReport() public {
        _attest(auditors[0], FULL, OTHER_IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "they disagree on the image");
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
        assertEq(tee.reportCount(_key(FULL, OTHER_IMAGE)), 0);
        _attestReverts(auditors[0], FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);
    }

    function test_replacedReportNoLongerCounts() public {
        _attest(auditors[0], FULL, IMAGE);
        _attest(auditors[0], FULL, OTHER_IMAGE);
        _attest(auditors[1], FULL, IMAGE);
        assertFalse(tee.isTeeVerified(agentId), "one reporter behind each image");

        // A second key of the same operator moves that operator's one vote.
        address cold = address(0x0FE7);
        _payoutNow(auditors[2], cold);
        _payoutNow(auditors[3], cold);
        _attest(auditors[2], NODE, IMAGE);
        _attest(auditors[3], NODE, OTHER_IMAGE);
        assertEq(tee.reportCount(_key(NODE, IMAGE)), 0);
        assertEq(tee.reportCount(_key(NODE, OTHER_IMAGE)), 1);
        assertFalse(tee.isTeeVerified(agentId));
    }

    /// @dev An attestation replaces only an attestation: the reporter's revocation still counts.
    function test_attestationLeavesTheRevocationStanding() public {
        _confirm(FULL);
        _attest(auditors[0], NONE, bytes32(0));
        _attest(auditors[0], NODE, IMAGE);
        assertEq(_bonus(), 2_500);
        _attest(auditors[1], NONE, bytes32(0));
        assertEq(_bonus(), 0, "two reporters revoked");
        assertEq(_revocationRound(), 1);
    }

    function test_reportsEndWithTheirEpoch() public {
        _attest(auditors[0], FULL, IMAGE);
        _enterEpoch(EPOCH + 1, 0);
        assertFalse(tee.hasReported(agentId, false, auditors[0]));
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "one reporter in each epoch");
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
    }

    /// @dev Any order of reports: each count is the reporters who stand behind that report now, and a level is
    ///      confirmed only when two of them stood behind the same report at once.
    function testFuzz_countsMatchTheCurrentReports(uint256 seed) public {
        AntseedTeeAttestationAudits.TeeLevel[3] memory levels = [NODE, FULL, FULL];
        bytes32[3] memory images = [IMAGE, IMAGE, OTHER_IMAGE];
        uint256[4] memory current; // 1 + the report a reporter stands behind; 0 for none
        uint8 expectedLevel;
        for (uint256 step; step < 24; ++step) {
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 who = seed % 4;
            uint256 what = (seed >> 8) % 3;
            if (current[who] == what + 1) {
                _attestReverts(
                    auditors[who], levels[what], images[what], AntseedTeeAttestationAudits.AlreadyReported.selector
                );
                continue;
            }
            _attest(auditors[who], levels[what], images[what]);
            current[who] = what + 1;
            for (uint256 k; k < 3; ++k) {
                uint256 behind;
                for (uint256 a; a < 4; ++a) {
                    if (current[a] == k + 1) ++behind;
                }
                assertEq(tee.reportCount(_key(levels[k], images[k])), behind);
                if (behind >= 2 && uint8(levels[k]) > expectedLevel) expectedLevel = uint8(levels[k]);
            }
            assertEq(uint8(tee.latestAttestation(agentId).level), expectedLevel);
        }
    }

    function test_nextEpochDowngradesFullStackToNode() public {
        _confirm(FULL);
        _enterEpoch(EPOCH + 1, 0);
        assertEq(_bonus(), 2_500);
        _confirm(NODE);
        assertEq(_bonus(), 0, "a later epoch replaces the level, even with a lower one");
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(uint8(a.level), uint8(NODE));
        assertEq(a.auditedEpoch, EPOCH + 1);
        assertEq(a.validUntilEpoch, EPOCH + 3);
    }

    function test_twoKeysSharingOnePayoutAreOneReporter() public {
        address cold = address(0x0FE7);
        _payoutNow(auditors[0], cold);
        _payoutNow(auditors[1], cold);
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationSubmitted(
            EPOCH, agentId, auditors[0], cold, 0, FULL, IMAGE, EVIDENCE, 1
        );
        _attest(auditors[0], FULL, IMAGE);
        assertTrue(tee.hasReported(agentId, false, cold));
        assertFalse(tee.hasReported(agentId, false, auditors[0]), "deduplicated by payout address");

        _attestReverts(auditors[1], FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);
        assertEq(_bonus(), 0);

        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500, "a second operator completes the quorum");
    }

    /// @dev A payout change applies from the next epoch: two keys are two reporters in the
    ///      epoch they route to one cold wallet, and one reporter from the next epoch on.
    function test_payoutChangeAppliesFromTheNextEpoch() public {
        address cold = address(0x0FE7);
        registry.setAuditorPayout(auditors[0], cold);
        registry.setAuditorPayout(auditors[1], cold);
        registry.setAuditorPayout(auditors[3], sellerOwner);

        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId), "still two reporters in this epoch");
        assertTrue(tee.hasReported(agentId, false, auditors[0]));
        _attest(auditors[3], NODE, IMAGE);

        _enterEpoch(EPOCH + 1, 0);
        _attest(auditors[0], FULL, IMAGE);
        assertTrue(tee.hasReported(agentId, false, cold));
        _attestReverts(auditors[1], FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);
        _attestReverts(auditors[3], FULL, IMAGE, AntseedTeeAttestationAudits.SelfAudit.selector);
        assertEq(_bonus(), 0);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
    }

    /// @dev An auditor registry that pays nobody in particular (0) counts each key as its own reporter.
    function test_zeroPayoutFallsBackToTheAuditor() public {
        _payoutNow(auditors[0], address(0));
        _payoutNow(auditors[1], address(0));
        _attest(auditors[0], FULL, IMAGE);
        assertTrue(tee.hasReported(agentId, false, auditors[0]));
        assertFalse(tee.hasReported(agentId, false, address(0)));
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 2_500, "two reporters, not one shared zero address");
    }

    // ── auditor registry swap ──────────────────────────────────────────────────

    /// @dev A swap to a fresh auditor registry, whose own `revocationNonce` is 0, still moves the round: a report
    ///      made under the old auditor registry never completes a quorum under the new one, also when the same
    ///      auditors hold the role there. The same holds for swapping back.
    function test_auditorRegistrySwapDropsPendingReportsAndOnlyRaisesTheRound() public {
        registry.setAuditorRoles(auditors[3], 0);
        registry.setAuditorRoles(auditors[3], roleTee);
        uint256 round = tee.currentRound(agentId);
        assertEq(round, 1, "one role was removed");
        _attest(auditors[0], FULL, IMAGE);

        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        address newAuditor = address(0x7EF0);
        next.setAuditorRoles(auditors[0], roleTee);
        next.setAuditorRoles(auditors[1], roleTee);
        next.setAuditorRoles(newAuditor, roleTee);
        assertEq(next.revocationNonce(), 0);
        tee.setAuditorRegistry(address(next));
        uint256 swapped = tee.currentRound(agentId);
        assertEq(swapped, round + 1, "past every round of the old auditor registry");
        assertFalse(tee.hasReported(agentId, false, auditors[0]), "the pending report is dropped");

        _submitAt(auditors[1], EPOCH, round, AntseedTeeAttestationAudits.StaleRound.selector);
        _attestReverts(auditors[2], FULL, IMAGE, AntseedVerificationModuleBase.NotAuditor.selector);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "one report in the new round");
        assertFalse(tee.isTeeVerified(agentId));

        tee.setAuditorRegistry(address(registry));
        uint256 back = tee.currentRound(agentId);
        assertEq(back, swapped + 2, "back on the first auditor registry, in a round never used before");
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 0, "no report of an earlier round counts");
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 2_500);

        tee.setAuditorRegistry(address(next));
        assertGt(tee.currentRound(agentId), back);
        assertEq(_bonus(), 2_500, "a confirmed attestation outlives the swap");
    }

    function test_auditorRegistrySwapDropsPendingRevocations() public {
        _confirm(FULL);
        _revoke(auditors[2]);
        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        next.setAuditorRoles(auditors[2], roleTee);
        next.setAuditorRoles(auditors[3], roleTee);
        tee.setAuditorRegistry(address(next));
        _revoke(auditors[3]);
        assertEq(_bonus(), 2_500, "one revocation of this round");
        _revoke(auditors[2]);
        assertEq(_bonus(), 0);
    }

    function test_selfAttestationRejected() public {
        _addAuditor(sellerOwner, roleTee);
        _attestReverts(sellerOwner, FULL, IMAGE, AntseedTeeAttestationAudits.SelfAudit.selector);

        _payoutNow(auditors[0], sellerOwner);
        _attestReverts(auditors[0], FULL, IMAGE, AntseedTeeAttestationAudits.SelfAudit.selector);
    }

    /// @dev The seller's owner is another key with the auditor's payout: one operator, which neither attests
    ///      nor revokes its own seller.
    function test_selfAudit_anotherKeyWithTheSamePayout() public {
        address cold = address(0xC01D);
        bytes4 selfAudit = AntseedTeeAttestationAudits.SelfAudit.selector;
        _payoutNow(auditors[0], cold);
        registry.setAuditorPayout(sellerOwner, cold);

        _attestReverts(auditors[0], FULL, IMAGE, selfAudit);
        assertEq(tee.reportCount(_key(FULL, IMAGE)), 0, "no vote");
        _attest(auditors[1], FULL, IMAGE);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500, "two other operators");
        _attestReverts(auditors[0], NONE, bytes32(0), selfAudit);

        // Moved to a stranger, the attestation is still the operator's; an attestation of the stranger is not.
        uint256 round = tee.currentRound(agentId);
        identity.setOwner(agentId, newOwner);
        _submitFor(auditors[0], EPOCH, round, sellerOwner, NONE, bytes32(0), selfAudit);
        _attest(auditors[0], FULL, IMAGE);

        identity.setOwner(agentId, sellerOwner);
        _revoke(auditors[1]);
        _revoke(auditors[2]);
        assertEq(_bonus(), 0, "other operators revoke it");
    }

    /// @dev The other way round: a stranger's attestation, on an agent the operator holds now.
    function test_selfAudit_revocationOnAnAgentNowOwnedByTheSamePayout() public {
        _confirm(FULL);
        uint256 round = tee.currentRound(agentId);
        registry.setAuditorPayout(newOwner, auditors[0]);
        identity.setOwner(agentId, newOwner);
        _submitFor(
            auditors[0], EPOCH, round, sellerOwner, NONE, bytes32(0), AntseedTeeAttestationAudits.SelfAudit.selector
        );
        vm.prank(auditors[1]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE));
    }

    /// @dev Two operators attest a seller that is one operator's own from the next epoch on. Its revocation then
    ///      lacks a reporter; the owner's clear ends it, or its expiry.
    function test_selfAudit_payoutChangeCountsFromTheNextEpoch() public {
        address cold = address(0xC01D);
        registry.setAuditorPayout(sellerOwner, cold);
        registry.setAuditorPayout(auditors[0], cold);
        _confirm(FULL);
        assertEq(_bonus(), 2_500, "two operators in this epoch");

        _enterEpoch(EPOCH + 1, 0);
        _attestReverts(auditors[0], FULL, IMAGE, AntseedTeeAttestationAudits.SelfAudit.selector);
        _attestReverts(auditors[0], NONE, bytes32(0), AntseedTeeAttestationAudits.SelfAudit.selector);
        _revoke(auditors[1]);
        assertEq(_bonus(), 2_500, "one operator is below the quorum");
        tee.clearAttestation(agentId);
        assertEq(_bonus(), 0);
    }

    // ── ownership ────────────────────────────────────────────────────

    function test_ownerTransferDropsPendingReports() public {
        _attest(auditors[0], NODE, IMAGE);
        identity.setOwner(agentId, newOwner);
        assertFalse(tee.hasReported(agentId, false, auditors[0]), "a new owner is a new position");

        _attest(auditors[1], NODE, IMAGE);
        assertFalse(tee.isTeeVerified(agentId), "the old owner's report does not combine with the new owner's");
        uint256 round = tee.currentRound(agentId);
        assertEq(tee.reportCount(tee.reportKey(EPOCH, agentId, sellerOwner, NODE, IMAGE, round)), 1);
        assertEq(tee.reportCount(tee.reportKey(EPOCH, agentId, newOwner, NODE, IMAGE, round)), 1);

        _attest(auditors[0], NODE, IMAGE);
        assertTrue(tee.isTeeVerified(agentId), "the same auditor may report on the new owner");
        assertEq(tee.latestAttestation(agentId).owner, newOwner);
    }

    function test_ownerTransferVoidsConfirmedAttestation() public {
        _confirm(FULL);
        assertEq(_bonus(), 2_500);
        identity.setOwner(agentId, newOwner);

        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerBonusBps, 0, "the old owner's attestation gives the new owner nothing");
        assertEq(e.sellerCapBps, BPS);
        assertFalse(tee.isTeeVerified(agentId));
        assertEq(_settledSellerBps(), BPS);

        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId), "the new owner attests NODE in the same epoch over the old FULL_STACK");
        assertEq(_bonus(), 0, "Partial TEE gives 0% bonus by default");
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(a.owner, newOwner);
        assertEq(uint8(a.level), uint8(NODE));
        assertEq(_settledSellerBps(), BPS);

        // Full TEE gives the new owner the +25% bonus.
        _attest(auditors[2], FULL, IMAGE);
        _attest(auditors[3], FULL, IMAGE);
        assertEq(_settledSellerBps(), 12_500);
    }

    /// @dev Attestations prepared for the old owner revert once the agent changed hands, while
    ///      revocations target the unexpired stored attestation's owner (`sellerOwner`) until a new
    ///      owner replaces it (H-3), after which stale revocations for `sellerOwner` revert `StaleOwner`.
    function test_inFlightReportsForTheOldOwnerRevert() public {
        _confirm(FULL);
        uint256 round = tee.currentRound(agentId);
        identity.setOwner(agentId, newOwner);

        _submitFor(auditors[2], EPOCH, round, sellerOwner, NODE, IMAGE, AntseedTeeAttestationAudits.StaleOwner.selector);
        assertFalse(tee.hasReported(agentId, false, auditors[2]));
        assertEq(tee.reportCount(tee.reportKey(EPOCH, agentId, sellerOwner, NODE, IMAGE, round)), 0);

        // Before newOwner replaces _latest, a revocation targeting sellerOwner's unexpired attestation succeeds (1/2).
        vm.prank(auditors[2]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE));
        assertTrue(tee.hasReported(agentId, true, auditors[2]));
        assertEq(tee.reportCount(tee.reportKey(EPOCH, agentId, sellerOwner, NONE, bytes32(0), round)), 1);
        assertEq(_revocationRound(), 0);

        // New owner confirms its own NODE attestation -> replaces _latest.owner with newOwner.
        vm.prank(auditors[2]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, newOwner, NODE, IMAGE, EVIDENCE));
        vm.prank(auditors[3]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, newOwner, NODE, IMAGE, EVIDENCE));
        assertTrue(tee.isTeeVerified(agentId), "reports naming the new owner confirm");
        assertEq(tee.latestAttestation(agentId).owner, newOwner);

        // A stale revocation naming sellerOwner now reverts StaleOwner and cannot combine with auditors[2]'s old vote!
        _submitFor(
            auditors[3], EPOCH, round, sellerOwner, NONE, bytes32(0), AntseedTeeAttestationAudits.StaleOwner.selector
        );
        assertTrue(tee.isTeeVerified(agentId), "stale revocation for old owner cannot revoke new owner");

        vm.prank(auditors[0]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, newOwner, NONE, bytes32(0), EVIDENCE));
        vm.prank(auditors[1]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, newOwner, NONE, bytes32(0), EVIDENCE));
        assertFalse(tee.isTeeVerified(agentId), "revocations naming the new owner confirm");
        assertEq(_revocationRound(), 1);
    }

    function test_h3_nftHoppingCannotDefeatRevocation() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);
        uint256 round = tee.currentRound(agentId);

        // Seller shuts down TEE and hops NFT to wallet B1.
        address hop1 = address(0xB001);
        address hop2 = address(0xB002);
        identity.setOwner(agentId, hop1);

        // Auditor 0 submits revocation targeting sellerOwner's unexpired attestation.
        vm.prank(auditors[0]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE));
        assertTrue(tee.hasReported(agentId, true, auditors[0]));

        // Seller hops NFT B1 -> B2 before Auditor 1 lands.
        identity.setOwner(agentId, hop2);
        assertTrue(tee.hasReported(agentId, true, auditors[0]), "revocation position survives NFT hop");

        // Auditor 1 completes revocation quorum despite the NFT hop!
        vm.prank(auditors[1]);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE));
        assertEq(_revocationRound(), 1);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NONE));

        // The seller takes the NFT back, B2 -> sellerOwner: the bonus is gone for good.
        identity.setOwner(agentId, sellerOwner);
        assertEq(_bonus(), 0);
        assertEq(_settledSellerBps(), BPS);
    }

    function test_staleOwnerForAStrangerReverts() public {
        _attest(auditors[0], FULL, IMAGE);
        _submitFor(auditors[1], EPOCH, 0, newOwner, FULL, IMAGE, AntseedTeeAttestationAudits.StaleOwner.selector);
        _submitFor(auditors[1], EPOCH, 0, address(0), FULL, IMAGE, AntseedTeeAttestationAudits.StaleOwner.selector);
        assertEq(_bonus(), 0);
    }

    /// @dev `A -> B` voids the bonus; `B -> A` before expiry gives `A`'s attestation, and its
    ///      settlements, the bonus back at once.
    function test_transferAwayAndBackRestoresTheBonus() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);

        identity.setOwner(agentId, newOwner);
        assertEq(_settledSellerBps(), BPS, "raw under B");

        _enterEpoch(EPOCH + 1, 0);
        identity.setOwner(agentId, sellerOwner);
        assertEq(_bonus(), 2_500, "A's attestation is live again");
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(_settledSellerBps(), 12_500);

        identity.setOwner(agentId, newOwner);
        _enterEpoch(EPOCH + 2, 0);
        identity.setOwner(agentId, sellerOwner);
        assertEq(_settledSellerBps(), BPS, "not after it expired");
    }

    function test_transferToAuditorInheritsNoBonus() public {
        _confirm(FULL);
        identity.setOwner(agentId, auditors[2]);
        assertEq(_bonus(), 0);
        assertFalse(tee.isTeeVerified(agentId));
        _attestReverts(auditors[2], FULL, IMAGE, AntseedTeeAttestationAudits.SelfAudit.selector);

        identity.setOwner(agentId, sellerOwner);
        assertEq(_bonus(), 2_500, "the owner it was confirmed for gets it back while unexpired");
    }

    function test_unknownAgentIsNeverLive() public {
        _confirm(FULL);
        vm.mockCallRevert(address(identity), abi.encodeCall(identity.ownerOf, (agentId)), "burned");
        assertEq(_bonus(), 0);
        assertFalse(tee.isTeeVerified(agentId));
        assertFalse(tee.hasReported(agentId, false, auditors[0]));
        _attestReverts(auditors[2], FULL, IMAGE, VerificationLib.UnknownAgent.selector);
    }

    // ── stale epoch and round ────────────────────────────────────────

    function test_staleEpoch() public {
        uint256 round = tee.currentRound(agentId);
        _submitAt(auditors[0], EPOCH - 1, round, AntseedTeeAttestationAudits.StaleEpoch.selector);
        _submitAt(auditors[0], EPOCH + 1, round, AntseedTeeAttestationAudits.StaleEpoch.selector);
        _enterEpoch(EPOCH + 1, 0);
        _submitAt(auditors[0], EPOCH, round, AntseedTeeAttestationAudits.StaleEpoch.selector);
    }

    function test_staleRoundAfterClear() public {
        uint256 round = tee.currentRound(agentId);
        tee.clearAttestation(agentId);
        _submitAt(auditors[0], EPOCH, round, AntseedTeeAttestationAudits.StaleRound.selector);
        _submitAt(auditors[0], EPOCH, round + 2, AntseedTeeAttestationAudits.StaleRound.selector);
    }

    function test_staleRoundAfterRevocation() public {
        uint256 round = tee.currentRound(agentId);
        _revoke(auditors[0]);
        _revoke(auditors[1]);
        _submitAt(auditors[2], EPOCH, round, AntseedTeeAttestationAudits.StaleRound.selector);
    }

    function test_staleRoundAfterRoleSuspension() public {
        uint256 round = tee.currentRound(agentId);
        registry.setAuditorRoles(auditors[3], 0);
        _submitAt(auditors[0], EPOCH, round, AntseedTeeAttestationAudits.StaleRound.selector);
    }

    function test_staleRoundAfterQuorumChange() public {
        uint256 round = tee.currentRound(agentId);
        tee.setParams(500, 1_000, 2, 3);
        _submitAt(auditors[0], EPOCH, round, AntseedTeeAttestationAudits.StaleRound.selector);
    }

    // ── revocation ───────────────────────────────────────────────────

    function test_revocationZeroesAndANewRoundCanReattest() public {
        _confirm(FULL);
        assertEq(_bonus(), 2_500);

        _revoke(auditors[0]);
        assertEq(_bonus(), 2_500, "one revocation is not a quorum");
        assertTrue(tee.hasReported(agentId, true, auditors[0]));
        _attestReverts(auditors[0], NONE, bytes32(0), AntseedTeeAttestationAudits.AlreadyReported.selector);

        _revoke(auditors[1]);
        assertEq(_bonus(), 0);
        assertFalse(tee.isTeeVerified(agentId));
        assertEq(_revocationRound(), 1);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NONE));

        assertFalse(tee.hasReported(agentId, false, auditors[0]), "a new round");
        _confirm(FULL);
        assertEq(_bonus(), 2_500, "re-attested after the TEE came back");
    }

    function test_revocationWithoutAttestationStillBumpsTheRound() public {
        _attest(auditors[0], FULL, IMAGE);
        _revoke(auditors[1]);
        _revoke(auditors[2]);
        assertEq(_revocationRound(), 1);
        _attest(auditors[3], FULL, IMAGE);
        assertEq(_bonus(), 0, "the pre-revocation report is in the old round");
        _attest(auditors[0], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
    }

    function test_twoKeysSharingOnePayoutCannotRevokeAlone() public {
        _attest(auditors[2], FULL, IMAGE);
        _attest(auditors[3], FULL, IMAGE);
        address cold = address(0x0FE7);
        _payoutNow(auditors[0], cold);
        _payoutNow(auditors[1], cold);

        _revoke(auditors[0]);
        _attestReverts(auditors[1], NONE, bytes32(0), AntseedTeeAttestationAudits.AlreadyReported.selector);
        assertEq(_bonus(), 2_500, "one operator is one revocation");
        _revoke(auditors[2]);
        assertEq(_bonus(), 0);
    }

    function test_clearAttestation() public {
        _confirm(FULL);
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationCleared(agentId, 1);
        tee.clearAttestation(agentId);
        assertEq(_bonus(), 0);
        assertFalse(tee.isTeeVerified(agentId));
        assertEq(_revocationRound(), 1);

        _confirm(FULL);
        assertEq(_bonus(), 2_500, "the new round can attest again");

        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.clearAttestation(agentId);
    }

    function test_roleSuspensionStartsANewRound() public {
        _attest(auditors[0], FULL, IMAGE);
        registry.setAuditorRoles(auditors[0], 0);
        assertEq(tee.currentRound(agentId), 1);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "the suspended key's report is in the old round");
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500);

        _attestReverts(auditors[0], FULL, IMAGE, AntseedVerificationModuleBase.NotAuditor.selector);
    }

    // ── expiry ───────────────────────────────────────────────────────

    function test_expiresAfterValidityEpochs() public {
        _confirm(FULL);
        _enterEpoch(EPOCH + 1, 9_999);
        assertEq(_bonus(), 2_500);
        _enterEpoch(EPOCH + 2, 0);
        assertEq(_bonus(), 0, "expired");
        assertFalse(tee.isTeeVerified(agentId));

        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId), "a later epoch attests again, at any level");
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 4);
    }

    function test_validityOfOneEpoch() public {
        tee.setParams(500, 1_000, 1, 2);
        _confirm(NODE);
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 1);
        assertEq(_bonus(), 500);
        _enterEpoch(EPOCH + 1, 0);
        assertEq(_bonus(), 0, "only the audited epoch");
    }

    function test_attestInEpochZero() public {
        _enterEpoch(0, 0);
        _confirm(FULL);
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(uint8(a.level), uint8(FULL));
        assertEq(a.auditedEpoch, 0);
        assertEq(a.validUntilEpoch, 2);
        assertEq(_bonus(), 2_500);
        _enterEpoch(1, 0);
        _attest(auditors[2], FULL, IMAGE);
        _attest(auditors[3], FULL, IMAGE);
        assertEq(tee.latestAttestation(agentId).auditedEpoch, 1, "a later epoch refreshes the same level");
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, 3);
    }

    // ── settlement lifecycle ─────────────────────────────────────────

    function test_settlementsFollowTheAttestation() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);

        _enterEpoch(EPOCH + 2, 0);
        assertEq(_settledSellerBps(), BPS, "expired");
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500, "attested again");

        tee.clearAttestation(agentId);
        assertEq(_settledSellerBps(), BPS, "cleared");
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);

        _revoke(auditors[2]);
        _revoke(auditors[3]);
        assertEq(_settledSellerBps(), BPS, "revoked");
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);
    }

    /// @dev A live NODE attestation at a 0 bonus gets a raised bonus at once, until it expires, is
    ///      revoked or its agent changes hands.
    function test_zeroBonusNodeFollowsItsBonusWhileLive() public {
        assertEq(tee.nodeSellerBonusBps(), 0);
        _confirm(NODE);
        assertEq(_settledSellerBps(), BPS);

        tee.setParams(500, 2_500, 2, 2);
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(sellerBps, 10_500);
        assertEq(buyerBps, 10_500);
        uint256 live = vm.snapshotState();

        _enterEpoch(EPOCH + 2, 0);
        assertEq(_settledSellerBps(), BPS, "expired");
        vm.revertToState(live);
        identity.setOwner(agentId, newOwner);
        assertEq(_settledSellerBps(), BPS, "transferred");
        vm.revertToState(live);
        _revoke(auditors[2]);
        _revoke(auditors[3]);
        assertEq(_settledSellerBps(), BPS, "revoked");
        vm.revertToState(live);
        tee.setParams(0, 2_500, 2, 2);
        assertEq(_settledSellerBps(), BPS, "lowered to 0 again");
        assertTrue(tee.isTeeVerified(agentId));
    }

    // ── registry wiring ──────────────────────────────────────────────

    function test_disabledSlotPausesTheBonus() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);
        verificationRegistry.setModuleEnabled(SLOT, false);
        assertEq(_settledSellerBps(), BPS, "no settlement bonus while disabled");
        verificationRegistry.setModuleEnabled(SLOT, true);
        assertEq(_settledSellerBps(), 12_500, "re-enabling restores it at once");
    }

    /// @dev The module may allow more than its slot does: the slot's ceiling holds.
    function test_slotCapsTheBonus() public {
        _confirm(FULL);
        tee.setParams(0, 5_000, 2, 2);
        assertEq(_bonus(), 5_000);
        (uint16 sellerBps, uint16 buyerBps,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(sellerBps, 12_500);
        assertEq(buyerBps, 12_500);
    }

    /// @dev Whatever a module in slot 1 returns (a full cut, a fault, both), these guardrails never let
    ///      it lower a multiplier below raw or turn off another module's bonus.
    function testFuzz_teeSlotNeverCutsPoints(uint16 sellerCap, uint16 buyerCap, uint16 bonus, uint8 flags) public {
        MockVerificationModule hostile = new MockVerificationModule();
        hostile.setLive(sellerCap, buyerCap, bonus, flags);
        verificationRegistry.setModule(SLOT, address(hostile), _teeGuardrails());
        (uint16 sellerBps, uint16 buyerBps, bool fault) = verificationRegistry.agentMultipliers(agentId);
        assertGe(sellerBps, BPS);
        assertGe(buyerBps, BPS);
        assertLe(sellerBps, 12_500);
        assertFalse(fault, "the slot may not revoke bonuses");

        MockVerificationModule other = new MockVerificationModule();
        other.setLive(10_000, 10_000, 200, 0);
        _registerModule(SHADOW_SLOT, address(other));
        (uint16 withOther, uint16 buyerWithOther,) = verificationRegistry.agentMultipliers(agentId);
        assertEq(withOther, sellerBps + 200, "another module's bonus stands");
        assertGe(buyerWithOther, buyerBps);
    }

    /// @dev Reports and confirmations need no slot; only the bonus does.
    function test_unregisteredModuleConfirmsWithoutABonus() public {
        AntseedTeeAttestationAudits loose =
            new AntseedTeeAttestationAudits(address(registry), address(identity), address(this));
        _attestOn(loose, auditors[0], FULL, IMAGE, EVIDENCE);
        _attestOn(loose, auditors[1], FULL, IMAGE, EVIDENCE);
        assertTrue(loose.isTeeVerified(agentId));
        assertEq(_settledSellerBps(), BPS);
    }

    function test_shadowModeRecordsWithoutBonus() public {
        AntseedTeeAttestationAudits shadow =
            new AntseedTeeAttestationAudits(address(registry), address(identity), address(this));
        AntseedVerificationRegistry.ModuleGuardrails memory g = _teeGuardrails();
        g.enabled = false;
        verificationRegistry.setModule(SHADOW_SLOT, address(shadow), g);

        _attestOn(shadow, auditors[0], FULL, IMAGE, EVIDENCE);
        _attestOn(shadow, auditors[1], FULL, IMAGE, EVIDENCE);
        assertEq(uint8(shadow.latestAttestation(agentId).level), uint8(FULL));
        assertTrue(shadow.isTeeVerified(agentId));
        assertEq(_settledSellerBps(), BPS, "no bonus until enabled");

        verificationRegistry.setModuleEnabled(SHADOW_SLOT, true);
        assertEq(_settledSellerBps(), 12_500);
    }

    /// @dev A level without a bonus is neutral live or not, so it reads neither the epoch nor the owner.
    function test_zeroBonusLiveEffectMakesNoExternalCall() public {
        _confirm(NODE);
        vm.expectCall(tee.emissionsGate(), bytes(""), 0);
        vm.expectCall(address(identity), bytes(""), 0);
        assertEq(tee.liveEffect(agentId).sellerBonusBps, 0);
    }

    /// @dev A cold `liveEffect` (module, identity registry and gate untouched) returns the bonus and
    ///      settles directly through the registry.
    function test_coldLiveEffectAndSettlement() public {
        uint256 used = _coldLiveEffectGas(address(identity), new address[](0));
        console2.log("cold liveEffect gas, mock registry:", used);
    }

    /// @dev The same against a plain OpenZeppelin ERC721.
    function test_coldLiveEffectAndSettlementWithOzErc721() public {
        OzAgentRegistry nft = new OzAgentRegistry();
        nft.mint(sellerOwner, agentId);
        uint256 used = _coldLiveEffectGas(address(nft), new address[](0));
        console2.log("cold liveEffect gas, OZ ERC721:", used);
    }

    /// @dev The same against an OpenZeppelin ERC721 behind an ERC-1967 proxy, the shape of the
    ///      upgradeable ERC-8004 registry on Base: one more cold account and one more cold slot.
    function test_coldLiveEffectAndSettlementWithOzErc721Proxy() public {
        OzAgentRegistry implementation = new OzAgentRegistry();
        ERC1967Proxy proxy =
            new ERC1967Proxy(address(implementation), abi.encodeCall(OzAgentRegistry.mint, (sellerOwner, agentId)));
        address[] memory extraCold = new address[](1);
        extraCold[0] = address(implementation);
        uint256 used = _coldLiveEffectGas(address(proxy), extraCold);
        console2.log("cold liveEffect gas, OZ ERC721 behind ERC1967Proxy:", used);
    }

    /// @dev Confirms FULL_STACK on a fresh module reading `identityRegistry`, then, with every account
    ///      `liveEffect` touches cooled, calls it directly and settles through the registry. Returns
    ///      the gas the module's frame used.
    function _coldLiveEffectGas(address identityRegistry, address[] memory extraCold) private returns (uint256 used) {
        AntseedTeeAttestationAudits module =
            new AntseedTeeAttestationAudits(address(registry), identityRegistry, address(this));
        verificationRegistry.setModule(SHADOW_SLOT, address(module), _teeGuardrails());
        _attestOn(module, auditors[0], FULL, IMAGE, EVIDENCE);
        _attestOn(module, auditors[1], FULL, IMAGE, EVIDENCE);

        _coolAll(address(module), identityRegistry, extraCold);
        IVerificationModule.Effect memory e = module.liveEffect(agentId);
        used = vm.lastCallGas().gasTotalUsed;
        assertEq(e.sellerBonusBps, 2_500, "a cold call returns the bonus");

        _coolAll(address(module), identityRegistry, extraCold);
        assertEq(_settledSellerBps(), 12_500, "a cold settlement gets the bonus");
    }

    function _coolAll(address module, address identityRegistry, address[] memory extraCold) private {
        vm.cool(module);
        vm.cool(identityRegistry);
        for (uint256 i; i < extraCold.length; ++i) {
            vm.cool(extraCold[i]);
        }
        vm.cool(address(gate));
        vm.cool(address(registry));
        vm.cool(address(verificationRegistry));
    }

    // ── no-op confirmations ──────────────────────────────────────────

    function test_lowerOrSameLevelConfirmationIsSilent() public {
        _moreAuditors(2);
        _confirm(FULL);
        assertEq(_bonus(), 2_500);

        _attest(auditors[2], NODE, IMAGE);
        vm.recordLogs();
        _attest(auditors[3], NODE, IMAGE);
        _attest(auditors[4], FULL, OTHER_IMAGE);
        _attest(auditors[5], FULL, OTHER_IMAGE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(
                logs[i].topics[0] != AntseedTeeAttestationAudits.TeeAttestationConfirmed.selector, "no confirmation"
            );
        }
        assertTrue(_confirmed(_key(NODE, IMAGE)), "quorum is recorded");
        assertTrue(_confirmed(_key(FULL, OTHER_IMAGE)));
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(FULL));
        assertEq(_bonus(), 2_500);
    }

    function test_noOpConfirmationKeepsValidityAfterParamsChange() public {
        _confirm(FULL);
        tee.setParams(500, 1_000, 5, 2);
        _attest(auditors[2], NODE, IMAGE);
        _attest(auditors[3], NODE, IMAGE);
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(uint8(a.level), uint8(FULL));
        assertEq(a.validUntilEpoch, EPOCH + 2, "a no-op confirmation leaves validity alone");
    }

    function test_confirmationEmitsOnce() public {
        _attest(auditors[0], NODE, IMAGE);
        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.TeeAttestationConfirmed(
            EPOCH, agentId, sellerOwner, NODE, IMAGE, uint40(EPOCH + 2), EVIDENCE
        );
        _attest(auditors[1], NODE, IMAGE);

        vm.recordLogs();
        _attest(auditors[2], NODE, IMAGE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1, "only the submission");
        assertEq(logs[0].topics[0], AntseedTeeAttestationAudits.TeeAttestationSubmitted.selector);
        assertEq(tee.reportCount(_key(NODE, IMAGE)), 3);
    }

    // ── validation ───────────────────────────────────────────────────

    function test_validation() public {
        vm.startPrank(auditors[0]);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, 0, agentId, sellerOwner, NODE, bytes32(0), EVIDENCE));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, 0, agentId, sellerOwner, NONE, IMAGE, EVIDENCE));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, 0, agentId, sellerOwner, NODE, IMAGE, bytes32(0)));
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, 0, 0, sellerOwner, NODE, IMAGE, EVIDENCE));
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestations(OwnAudit.tee(EPOCH, 0, 999, sellerOwner, NODE, IMAGE, EVIDENCE));
        vm.stopPrank();
        assertFalse(tee.hasReported(999, false, auditors[0]));

        _attestReverts(address(0xE0A), NODE, IMAGE, AntseedVerificationModuleBase.NotAuditor.selector);
        address kbfOnly = address(0xCBF);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        _attestReverts(kbfOnly, NODE, IMAGE, AntseedVerificationModuleBase.NotAuditor.selector);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_setParams() public {
        assertEq(tee.nodeSellerBonusBps(), 0);
        assertEq(tee.fullStackSellerBonusBps(), 2_500);
        assertEq(tee.validityEpochs(), 2);
        assertEq(tee.quorum(), 2);
        assertEq(_quorumRound(), 0);

        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(1_001, 1_000, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(500, 5_001, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(0, 0, 2, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(500, 1_000, 0, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(500, 1_000, 53, 2);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(500, 1_000, 2, 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.setParams(500, 1_000, 2, 6);

        // Partial TEE (NODE) may be set to 0 while FULL_STACK is positive.
        tee.setParams(0, 5_000, 52, 5);
        assertEq(_quorumRound(), 1);
        tee.setParams(1, 1, 1, 1);
        assertEq(_quorumRound(), 2);

        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.ParamsSet(300, 800, 4, 2);
        tee.setParams(300, 800, 4, 2);
        assertEq(_quorumRound(), 3);
        tee.setParams(300, 800, 4, 2);
        assertEq(_quorumRound(), 3, "an unchanged quorum keeps the round");
        _confirm(NODE);
        assertEq(_bonus(), 300);
        assertEq(tee.liveEffect(agentId).buyerBonusBps, 300, "symmetric bonus");
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 4);
        tee.setParams(400, 800, 4, 2);
        assertEq(_bonus(), 400, "bonuses apply at once to live attestations");

        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.setParams(500, 1_000, 2, 2);
    }

    /// @dev A quorum change drops pending reports and keeps the live attestation.
    function test_quorumChangeStartsAFreshRound() public {
        _confirm(FULL);
        _enterEpoch(EPOCH + 1, 0);
        _attest(auditors[0], FULL, IMAGE);
        uint256 round = tee.currentRound(agentId);

        tee.setParams(0, 2_500, 2, 3);
        assertEq(tee.currentRound(agentId), round + 1);
        assertEq(_bonus(), 2_500, "the live attestation stays");
        assertFalse(tee.hasReported(agentId, false, auditors[0]), "the pending report is dropped");

        _attest(auditors[1], FULL, IMAGE);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(tee.latestAttestation(agentId).auditedEpoch, EPOCH, "two of the new three");
        _attest(auditors[0], FULL, IMAGE);
        assertEq(tee.latestAttestation(agentId).auditedEpoch, EPOCH + 1);
        assertEq(tee.latestAttestation(agentId).validUntilEpoch, EPOCH + 3);
    }

    function test_storageLayoutIsPacked() public {
        // Slot 10, after the base's two owners, two EIP-712 name fallbacks, auditor registry, seller pools, round
        // offset, credit caps and two credit mappings:
        // bonuses (2 + 2), validity, quorum, quorumRound (6).
        tee.setParams(1_234, 4_321, 7, 3);
        uint256 word = uint256(vm.load(address(tee), bytes32(uint256(10))));
        assertEq(uint16(word), 1_234);
        assertEq(uint16(word >> 16), 4_321);
        assertEq(uint8(word >> 32), 7);
        assertEq(uint8(word >> 40), 3);
        assertEq(uint48(word >> 48), 1);
        assertEq(word >> 96, 0);
    }

    function test_rewardsDisabled() public {
        assertEq(address(tee.rewards()), address(0));
        assertEq(address(tee.sellerPools()), address(0));
        assertEq(tee.requiredRole(), registry.ROLE_TEE_ATTESTATION());
        assertEq(tee.creditsPerAudit(), 0);
        assertEq(tee.maxCreditsPerModelPerEpoch(), 0);
        assertEq(tee.creditsFor(IMAGE), 0);

        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        tee.setCreditsPerAudit(1);
        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        tee.setModelCreditsPerAudit(IMAGE, 1);
        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        tee.setMaxCreditsPerModelPerEpoch(1);
        vm.expectRevert(AntseedVerificationModuleBase.RewardsDisabled.selector);
        tee.setSellerPools(address(gate));
    }

    function test_setAuditorRegistryChecksAndDynamicRole() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        tee.setAuditorRegistry(address(0x1234));

        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry foreign = new AntseedAuditorRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        tee.setAuditorRegistry(address(foreign));

        MockCustomTeeRoleAuditorRegistry zeroRole = new MockCustomTeeRoleAuditorRegistry(address(gate), 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        tee.setAuditorRegistry(address(zeroRole));

        AntseedAuditorRegistry next = new AntseedAuditorRegistry(address(gate), address(this));
        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.setAuditorRegistry(address(next));

        uint32 shiftedBit = uint32(1 << 7);
        MockCustomTeeRoleAuditorRegistry shifted = new MockCustomTeeRoleAuditorRegistry(address(gate), shiftedBit);
        shifted.setRoles(auditors[0], roleTee); // old bit only
        shifted.setRoles(auditors[1], shiftedBit);
        shifted.setRoles(auditors[2], shiftedBit);
        tee.setAuditorRegistry(address(shifted));
        assertEq(tee.requiredRole(), shiftedBit, "requiredRole reflects the new registry");

        _attestReverts(auditors[0], FULL, IMAGE, AntseedVerificationModuleBase.NotAuditor.selector);
        _attest(auditors[1], FULL, IMAGE);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500, "auditors holding the new registry's role bit confirm");
    }

    function test_constructorChecks() public {
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(address(registry), address(0x1234), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(address(0x1234), address(identity), address(this));
        MockCustomTeeRoleAuditorRegistry zeroRole = new MockCustomTeeRoleAuditorRegistry(address(gate), 0);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(address(zeroRole), address(identity), address(this));
        vm.expectRevert();
        new AntseedTeeAttestationAudits(address(identity), address(identity), address(this));
    }
}
