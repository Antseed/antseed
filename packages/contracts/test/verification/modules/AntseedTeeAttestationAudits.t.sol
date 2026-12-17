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
import { VerificationLib } from "../../../verification/lib/VerificationLib.sol";
import { MockAuditorBackend } from "../../mocks/MockAuditorBackend.sol";
import { MockERC8004Registry } from "../../mocks/MockERC8004Registry.sol";
import { MockVerificationEmissionsGate } from "../../mocks/MockVerificationEmissionsGate.sol";
import { ActivityTestBase } from "./ActivityTestBase.sol";
import { AntseedVerificationModuleBase } from "../../../verification/base/AntseedVerificationModuleBase.sol";

/// @dev A plain OpenZeppelin ERC721 standing in for the ERC-8004 identity registry; the module only
///      calls `ownerOf`.
contract OzAgentRegistry is ERC721 {
    constructor() ERC721("Example Agents", "AGENT") { }

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

contract AntseedTeeAttestationAuditsTest is ActivityTestBase {
    uint8 private constant SLOT = 4;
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
        tee = new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), address(identity), address(this)
        );
        verificationRegistry.setModule(SLOT, address(tee), _teeGuardrails());
        roleTee = registry.ROLE_TEE_ATTESTATION();
        _moreAuditors(4);
        vm.prank(sellerOwner);
        agentId = identity.register();
        _enterEpoch(EPOCH, 1_000);
    }

    /// @dev Production-shaped: symmetric bonuses up to +50% (5,000 bps) for Full TEE.
    function _teeGuardrails() private pure returns (AntseedVerificationRegistry.ModuleGuardrails memory g) {
        g.enabled = true;
        g.minSellerCapBps = 10_000;
        g.minBuyerCapBps = 10_000;
        g.maxSellerBonusBps = 5_000;
        g.maxBuyerBonusBps = 5_000;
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
        module.submitTeeAttestation(epoch, round, agentId, owner, level, image, evidence);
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
        tee.submitTeeAttestation(epoch, round, agentId, owner, level, image, EVIDENCE);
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
        tee.submitTeeAttestation(epoch, round, agentId, owner, level, image, EVIDENCE);
    }

    function _confirm(AntseedTeeAttestationAudits.TeeLevel level) private {
        _attest(auditors[0], level, IMAGE);
        _attest(auditors[1], level, IMAGE);
    }

    function _bonus() private view returns (uint16) {
        return tee.liveEffect(agentId).sellerBonusBps;
    }

    function _settledSellerBps() private view returns (uint16 s) {
        (s,) = verificationRegistry.settlementMultipliers(agentId);
    }

    function _activeBit(uint8 slot) private view returns (bool) {
        return verificationRegistry.agentActiveMask(agentId) & (uint16(1) << slot) != 0;
    }

    function _key(AntseedTeeAttestationAudits.TeeLevel level, bytes32 image) private view returns (bytes32) {
        return tee.reportKey(EPOCH, agentId, sellerOwner, level, image, tee.currentRound(agentId));
    }

    // ── quorum ───────────────────────────────────────────────────────

    function test_nodeNeedsQuorum() public {
        _attest(auditors[0], NODE, IMAGE);
        assertEq(_bonus(), 0, "one report is not a quorum");
        assertFalse(tee.isTeeVerified(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), 0);

        _attest(auditors[1], NODE, IMAGE);
        assertEq(_bonus(), 0, "Partial TEE (NODE) defaults to 0% bonus (badge only)");
        assertTrue(tee.isTeeVerified(agentId));
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(a.owner, sellerOwner);
        assertEq(uint8(a.level), uint8(NODE));
        assertEq(a.auditedEpoch, EPOCH);
        assertEq(a.validUntilEpoch, EPOCH + 2);
        assertEq(
            verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT, "a live NODE marks active at 0 bonus"
        );
        assertTrue(tee.confirmed(_key(NODE, IMAGE)));

        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 0);
        assertEq(e.buyerBonusBps, 0);
        assertEq(e.flags, VerificationEffects.FLAG_LIVE);
    }

    function test_fullStackDefaultGivesTwentyFivePercentSymmetricBonus() public {
        _confirm(FULL);
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(verificationRegistry.agentActiveMask(agentId), uint16(1) << SLOT);
        IVerificationModule.Effect memory e = tee.liveEffect(agentId);
        assertEq(e.sellerCapBps, BPS);
        assertEq(e.buyerCapBps, BPS);
        assertEq(e.sellerBonusBps, 2_500, "Full TEE gives +25% seller bonus");
        assertEq(e.buyerBonusBps, 2_500, "Full TEE gives +25% buyer bonus symmetrically");
        assertEq(e.flags, 0);
        assertEq(_settledSellerBps(), 12_500);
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
        tee.submitTeeAttestation(epoch, round, agentId, sellerOwner, FULL, IMAGE, OTHER_EVIDENCE);
        assertEq(_bonus(), 2_500, "evidence bundles may differ; level and image agree");
    }

    function test_fullStackUpgradesNodeInTheSameEpoch() public {
        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(_bonus(), 0);

        _attestReverts(auditors[0], FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);

        _attest(auditors[2], FULL, IMAGE);
        _attest(auditors[3], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(FULL));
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

    /// @dev A real `setAuditorPayout` applies from the next epoch: two keys are two reporters in the
    ///      epoch they route to one cold wallet, and one reporter from the next epoch on.
    function test_payoutChangeAppliesFromTheNextEpoch() public {
        address cold = address(0x0FE7);
        vm.prank(auditors[0]);
        roster.setAuditorPayout(auditors[0], cold);
        vm.prank(auditors[1]);
        roster.setAuditorPayout(auditors[1], cold);
        vm.prank(auditors[3]);
        roster.setAuditorPayout(auditors[3], sellerOwner);

        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId), "still two reporters in this epoch");
        assertTrue(tee.hasReported(agentId, false, auditors[0]));
        _attest(auditors[3], NODE, IMAGE);

        _enterEpoch(EPOCH + 1, 0);
        _attest(auditors[0], FULL, IMAGE);
        assertTrue(tee.hasReported(agentId, false, cold));
        _attestReverts(auditors[1], FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);
        _attestReverts(auditors[3], FULL, IMAGE, VerificationLib.SelfAudit.selector);
        assertEq(_bonus(), 0);
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500);
    }

    /// @dev A backend switch applies from the next epoch, with its own roster, payouts and a round
    ///      that never comes back; switching back to the first roster works the same way.
    function test_backendSwitchAndBack() public {
        address enclaveA = address(0xE1);
        address enclaveB = address(0xE2);
        address otherEnclave = address(0xE3);
        address cold = address(0xC01D);
        MockAuditorBackend v2 = new MockAuditorBackend(address(gate));
        v2.setRoles(enclaveA, roleTee);
        v2.setRoles(enclaveB, roleTee);
        v2.setRoles(otherEnclave, roleTee);
        v2.setPayout(enclaveA, cold);
        v2.setPayout(enclaveB, cold);
        registry.setBackend(address(v2));

        _attestReverts(enclaveA, NODE, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
        _confirm(NODE);
        assertEq(tee.currentRound(agentId), 0);

        _enterEpoch(EPOCH + 1, 0);
        uint256 backendRound = (EPOCH + 1) << 128;
        assertEq(tee.currentRound(agentId), backendRound);
        _attestReverts(auditors[2], FULL, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
        _attest(enclaveA, FULL, IMAGE);
        _attestReverts(enclaveB, FULL, IMAGE, AntseedTeeAttestationAudits.AlreadyReported.selector);
        _attest(otherEnclave, FULL, IMAGE);
        assertEq(_bonus(), 2_500);

        registry.setBackend(address(roster));
        _enterEpoch(EPOCH + 2, 0);
        assertEq(tee.currentRound(agentId), (EPOCH + 2) << 128, "the first roster, in a later round");
        _attestReverts(enclaveA, NODE, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId));
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NODE));
        assertEq(_bonus(), 0);
    }

    function test_selfAttestationRejected() public {
        _addAuditor(sellerOwner, roleTee);
        _attestReverts(sellerOwner, FULL, IMAGE, VerificationLib.SelfAudit.selector);

        _payoutNow(auditors[0], sellerOwner);
        _attestReverts(auditors[0], FULL, IMAGE, VerificationLib.SelfAudit.selector);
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
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId));
        assertFalse(_activeBit(SLOT));

        _confirm(NODE);
        assertTrue(tee.isTeeVerified(agentId), "the new owner attests NODE in the same epoch over the old FULL_STACK");
        assertEq(_bonus(), 0, "Partial TEE gives 0% bonus by default");
        AntseedTeeAttestationAudits.TeeAttestation memory a = tee.latestAttestation(agentId);
        assertEq(a.owner, newOwner);
        assertEq(uint8(a.level), uint8(NODE));
        assertTrue(_activeBit(SLOT), "a live NODE sets the active bit again");
        assertEq(_settledSellerBps(), BPS);

        // Full TEE gives the new owner the +25% bonus.
        _attest(auditors[2], FULL, IMAGE);
        _attest(auditors[3], FULL, IMAGE);
        assertTrue(_activeBit(SLOT));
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
        tee.submitTeeAttestation(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE);
        assertTrue(tee.hasReported(agentId, true, auditors[2]));
        assertEq(tee.reportCount(tee.reportKey(EPOCH, agentId, sellerOwner, NONE, bytes32(0), round)), 1);
        assertEq(tee.revocationRound(agentId), 0);

        // New owner confirms its own NODE attestation -> replaces _latest.owner with newOwner.
        vm.prank(auditors[2]);
        tee.submitTeeAttestation(EPOCH, round, agentId, newOwner, NODE, IMAGE, EVIDENCE);
        vm.prank(auditors[3]);
        tee.submitTeeAttestation(EPOCH, round, agentId, newOwner, NODE, IMAGE, EVIDENCE);
        assertTrue(tee.isTeeVerified(agentId), "reports naming the new owner confirm");
        assertEq(tee.latestAttestation(agentId).owner, newOwner);

        // A stale revocation naming sellerOwner now reverts StaleOwner and cannot combine with auditors[2]'s old vote!
        _submitFor(
            auditors[3], EPOCH, round, sellerOwner, NONE, bytes32(0), AntseedTeeAttestationAudits.StaleOwner.selector
        );
        assertTrue(tee.isTeeVerified(agentId), "stale revocation for old owner cannot revoke new owner");

        vm.prank(auditors[0]);
        tee.submitTeeAttestation(EPOCH, round, agentId, newOwner, NONE, bytes32(0), EVIDENCE);
        vm.prank(auditors[1]);
        tee.submitTeeAttestation(EPOCH, round, agentId, newOwner, NONE, bytes32(0), EVIDENCE);
        assertFalse(tee.isTeeVerified(agentId), "revocations naming the new owner confirm");
        assertEq(tee.revocationRound(agentId), 1);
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
        tee.submitTeeAttestation(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE);
        assertTrue(tee.hasReported(agentId, true, auditors[0]));

        // Seller hops NFT B1 -> B2 before Auditor 1 lands.
        identity.setOwner(agentId, hop2);
        assertTrue(tee.hasReported(agentId, true, auditors[0]), "revocation position survives NFT hop");

        // Auditor 1 completes revocation quorum despite the NFT hop!
        vm.prank(auditors[1]);
        tee.submitTeeAttestation(EPOCH, round, agentId, sellerOwner, NONE, bytes32(0), EVIDENCE);
        assertEq(tee.revocationRound(agentId), 1);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NONE));

        // Seller atomically reclaims B2 -> sellerOwner and calls syncActive -> bonus is permanently gone.
        identity.setOwner(agentId, sellerOwner);
        assertFalse(verificationRegistry.syncActive(SLOT, agentId));
        assertEq(_bonus(), 0);
        assertEq(_settledSellerBps(), BPS);
    }

    function test_staleOwnerForAStrangerReverts() public {
        _attest(auditors[0], FULL, IMAGE);
        _submitFor(auditors[1], EPOCH, 0, newOwner, FULL, IMAGE, AntseedTeeAttestationAudits.StaleOwner.selector);
        _submitFor(auditors[1], EPOCH, 0, address(0), FULL, IMAGE, AntseedTeeAttestationAudits.StaleOwner.selector);
        assertEq(_bonus(), 0);
    }

    /// @dev `A -> B` voids the bonus and lets anyone prune the bit; `B -> A` before expiry makes `A`'s
    ///      attestation live again, and `syncActive` brings it back to settlements.
    function test_transferAwayPruneAndBackNeedsSyncActive() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);

        identity.setOwner(agentId, newOwner);
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId));
        assertFalse(_activeBit(SLOT));
        assertEq(_settledSellerBps(), BPS, "raw under B");

        _enterEpoch(EPOCH + 1, 0);
        identity.setOwner(agentId, sellerOwner);
        assertEq(_bonus(), 2_500, "A's attestation is live again");
        assertTrue(tee.isTeeVerified(agentId));
        assertFalse(_activeBit(SLOT));
        assertEq(_settledSellerBps(), BPS, "settlements skip the pruned slot until synced");

        vm.prank(sellerOwner);
        assertTrue(verificationRegistry.syncActive(SLOT, agentId));
        assertTrue(_activeBit(SLOT));
        assertEq(_settledSellerBps(), 12_500, "syncActive restores the bonus");
    }

    function test_transferToAuditorInheritsNoBonus() public {
        _confirm(FULL);
        identity.setOwner(agentId, auditors[2]);
        assertEq(_bonus(), 0);
        assertFalse(tee.isTeeVerified(agentId));
        _attestReverts(auditors[2], FULL, IMAGE, VerificationLib.SelfAudit.selector);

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
        roster.setAuditorRoles(auditors[3], 0);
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
        assertEq(tee.revocationRound(agentId), 1);
        assertEq(uint8(tee.latestAttestation(agentId).level), uint8(NONE));

        assertFalse(tee.hasReported(agentId, false, auditors[0]), "a new round");
        _confirm(FULL);
        assertEq(_bonus(), 2_500, "re-attested after the TEE came back");
    }

    function test_revocationWithoutAttestationStillBumpsTheRound() public {
        _attest(auditors[0], FULL, IMAGE);
        _revoke(auditors[1]);
        _revoke(auditors[2]);
        assertEq(tee.revocationRound(agentId), 1);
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
        assertEq(tee.revocationRound(agentId), 1);

        _confirm(FULL);
        assertEq(_bonus(), 2_500, "the new round can attest again");

        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.clearAttestation(agentId);
    }

    function test_roleSuspensionStartsANewRound() public {
        _attest(auditors[0], FULL, IMAGE);
        roster.setAuditorRoles(auditors[0], 0);
        assertEq(tee.currentRound(agentId), 1);
        _attest(auditors[1], FULL, IMAGE);
        assertEq(_bonus(), 0, "the suspended key's report is in the old round");
        _attest(auditors[2], FULL, IMAGE);
        assertEq(_bonus(), 2_500);

        _attestReverts(auditors[0], FULL, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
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

    // ── pruning ──────────────────────────────────────────────────────

    function test_pruneLifecycle() public {
        _confirm(FULL);
        assertFalse(verificationRegistry.pruneInactive(SLOT, agentId), "live: keeps its bit");

        _enterEpoch(EPOCH + 2, 0);
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId), "expired");
        assertFalse(_activeBit(SLOT));
        _confirm(FULL);
        assertTrue(_activeBit(SLOT), "re-attestation restores the bit");
        assertEq(_settledSellerBps(), 12_500);

        tee.clearAttestation(agentId);
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId), "cleared");
        _confirm(FULL);
        assertTrue(_activeBit(SLOT));

        _revoke(auditors[2]);
        _revoke(auditors[3]);
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId), "revoked");
        _confirm(FULL);
        assertTrue(_activeBit(SLOT));
        assertEq(_settledSellerBps(), 12_500);
    }

    /// @dev Confirms NODE at a 0 bonus, raises the bonus to 500 and lowers it to 0 again: the live
    ///      attestation keeps its bit throughout, so each change applies without `syncActive`.
    function _confirmNodeAndToggleBonus() private {
        assertEq(tee.nodeSellerBonusBps(), 0);
        _confirm(NODE);
        assertTrue(_activeBit(SLOT));
        assertEq(_settledSellerBps(), 10_000);
        assertFalse(verificationRegistry.pruneInactive(SLOT, agentId), "a live NODE keeps its bit");
        assertTrue(_activeBit(SLOT));

        tee.setParams(500, 2_500, 2, 2);
        (uint16 sellerBps, uint16 buyerBps) = verificationRegistry.settlementMultipliers(agentId);
        assertEq(sellerBps, 10_500, "raised without syncActive");
        assertEq(buyerBps, 10_500);

        tee.setParams(0, 2_500, 2, 2);
        assertFalse(verificationRegistry.pruneInactive(SLOT, agentId));
        assertEq(tee.liveEffect(agentId).flags, VerificationEffects.FLAG_LIVE);
    }

    function _assertPruned() private {
        assertEq(tee.liveEffect(agentId).flags, 0, "plain neutral");
        assertTrue(verificationRegistry.pruneInactive(SLOT, agentId));
        assertFalse(_activeBit(SLOT));
    }

    function test_zeroBonusNodeStaysActiveUntilExpired() public {
        _confirmNodeAndToggleBonus();
        _enterEpoch(EPOCH + 2, 0);
        _assertPruned();
    }

    function test_zeroBonusNodeStaysActiveUntilRevoked() public {
        _confirmNodeAndToggleBonus();
        _revoke(auditors[2]);
        _revoke(auditors[3]);
        _assertPruned();
    }

    function test_zeroBonusNodeStaysActiveUntilTransferred() public {
        _confirmNodeAndToggleBonus();
        identity.setOwner(agentId, newOwner);
        _assertPruned();
    }

    // ── registry wiring ──────────────────────────────────────────────

    /// @dev Disabling the slot pauses the bonus without losing the active bit, since a live
    ///      Full-TEE attestation always has a positive bonus.
    function test_disabledSlotPausesBonusAndKeepsActiveBit() public {
        _confirm(FULL);
        assertEq(_settledSellerBps(), 12_500);
        verificationRegistry.setModuleEnabled(SLOT, false);
        assertEq(_settledSellerBps(), BPS, "no settlement bonus while disabled");
        assertFalse(verificationRegistry.pruneInactive(SLOT, agentId), "the bit stays");
        assertTrue(_activeBit(SLOT));
        verificationRegistry.setModuleEnabled(SLOT, true);
        assertEq(_settledSellerBps(), 12_500, "re-enabling restores it at once");
    }

    function test_unregisteredModuleRollsBackTheConfirmingReport() public {
        AntseedTeeAttestationAudits loose = new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), address(identity), address(this)
        );
        _attestOn(loose, auditors[0], FULL, IMAGE, EVIDENCE);
        uint256 round = loose.currentRound(agentId);
        vm.prank(auditors[1]);
        vm.expectRevert(AntseedVerificationRegistry.NotModule.selector);
        loose.submitTeeAttestation(EPOCH, round, agentId, sellerOwner, FULL, IMAGE, EVIDENCE);

        bytes32 key = loose.reportKey(EPOCH, agentId, sellerOwner, FULL, IMAGE, round);
        assertEq(loose.reportCount(key), 1, "the confirming report rolled back");
        assertFalse(loose.confirmed(key));
        assertFalse(loose.hasReported(agentId, false, auditors[1]));
        assertTrue(loose.hasReported(agentId, false, auditors[0]));
        assertEq(uint8(loose.latestAttestation(agentId).level), uint8(NONE));
    }

    function test_shadowModeRecordsWithoutBonus() public {
        AntseedTeeAttestationAudits shadow = new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), address(identity), address(this)
        );
        AntseedVerificationRegistry.ModuleGuardrails memory g = _teeGuardrails();
        g.enabled = false;
        verificationRegistry.setModule(SHADOW_SLOT, address(shadow), g);

        _attestOn(shadow, auditors[0], FULL, IMAGE, EVIDENCE);
        _attestOn(shadow, auditors[1], FULL, IMAGE, EVIDENCE);
        assertEq(uint8(shadow.latestAttestation(agentId).level), uint8(FULL));
        assertTrue(shadow.isTeeVerified(agentId));
        assertTrue(_activeBit(SHADOW_SLOT), "marked while in shadow mode");
        assertEq(_settledSellerBps(), BPS, "no bonus until enabled");

        verificationRegistry.setModuleEnabled(SHADOW_SLOT, true);
        assertEq(_settledSellerBps(), 12_500);
    }

    /// @dev A cold `liveEffect` (module, identity registry and gate untouched) fits the registry's
    ///      minimum module stipend.
    function test_liveEffectFitsTheMinimumStipend() public {
        uint256 used = _coldLiveEffectGas(address(identity), new address[](0));
        console2.log("cold liveEffect gas, mock registry:", used);
    }

    /// @dev The same against a plain OpenZeppelin ERC721.
    function test_liveEffectFitsTheMinimumStipendWithOzErc721() public {
        OzAgentRegistry nft = new OzAgentRegistry();
        nft.mint(sellerOwner, agentId);
        uint256 used = _coldLiveEffectGas(address(nft), new address[](0));
        console2.log("cold liveEffect gas, OZ ERC721:", used);
    }

    /// @dev The same against an OpenZeppelin ERC721 behind an ERC-1967 proxy, the shape of the
    ///      upgradeable ERC-8004 registry on Base: one more cold account and one more cold slot.
    function test_liveEffectFitsTheMinimumStipendWithOzErc721Proxy() public {
        OzAgentRegistry implementation = new OzAgentRegistry();
        ERC1967Proxy proxy =
            new ERC1967Proxy(address(implementation), abi.encodeCall(OzAgentRegistry.mint, (sellerOwner, agentId)));
        address[] memory extraCold = new address[](1);
        extraCold[0] = address(implementation);
        uint256 used = _coldLiveEffectGas(address(proxy), extraCold);
        console2.log("cold liveEffect gas, OZ ERC721 behind ERC1967Proxy:", used);
    }

    /// @dev Confirms FULL_STACK on a fresh module reading `identityRegistry`, then, with every account
    ///      `liveEffect` touches cooled, calls it directly with the registry's minimum stipend and
    ///      settles through the registry at that stipend. Returns the gas the module's frame used.
    function _coldLiveEffectGas(address identityRegistry, address[] memory extraCold) private returns (uint256 used) {
        AntseedTeeAttestationAudits module = new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), identityRegistry, address(this)
        );
        verificationRegistry.setModule(SHADOW_SLOT, address(module), _teeGuardrails());
        _attestOn(module, auditors[0], FULL, IMAGE, EVIDENCE);
        _attestOn(module, auditors[1], FULL, IMAGE, EVIDENCE);
        uint32 stipend = verificationRegistry.MIN_MODULE_CALL_GAS();
        verificationRegistry.setModuleCallGasLimit(stipend);

        _coolAll(address(module), identityRegistry, extraCold);
        IVerificationModule.Effect memory e = module.liveEffect{ gas: stipend }(agentId);
        used = vm.lastCallGas().gasTotalUsed;
        assertEq(e.sellerBonusBps, 2_500, "a cold call returns the bonus");
        assertLt(used, stipend, "within the minimum stipend");

        _coolAll(address(module), identityRegistry, extraCold);
        assertEq(_settledSellerBps(), 12_500, "a cold settlement gets the bonus at the minimum stipend");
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
        vm.expectCall(address(verificationRegistry), abi.encodeCall(verificationRegistry.markActive, (agentId)), 0);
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
        assertTrue(tee.confirmed(_key(NODE, IMAGE)), "quorum is recorded");
        assertTrue(tee.confirmed(_key(FULL, OTHER_IMAGE)));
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
        tee.submitTeeAttestation(EPOCH, 0, agentId, sellerOwner, NODE, bytes32(0), EVIDENCE);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestation(EPOCH, 0, agentId, sellerOwner, NONE, IMAGE, EVIDENCE);
        vm.expectRevert(AntseedVerificationModuleBase.InvalidValue.selector);
        tee.submitTeeAttestation(EPOCH, 0, agentId, sellerOwner, NODE, IMAGE, bytes32(0));
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestation(EPOCH, 0, 0, sellerOwner, NODE, IMAGE, EVIDENCE);
        vm.expectRevert(VerificationLib.UnknownAgent.selector);
        tee.submitTeeAttestation(EPOCH, 0, 999, sellerOwner, NODE, IMAGE, EVIDENCE);
        vm.stopPrank();
        assertFalse(tee.hasReported(999, false, auditors[0]));

        _attestReverts(address(0xE0A), NODE, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
        address kbfOnly = address(0xCBF);
        _addAuditor(kbfOnly, registry.ROLE_KBF());
        _attestReverts(kbfOnly, NODE, IMAGE, AntseedTeeAttestationAudits.NotAuditor.selector);
    }

    // ── params ───────────────────────────────────────────────────────

    function test_setParams() public {
        assertEq(tee.nodeSellerBonusBps(), 0);
        assertEq(tee.fullStackSellerBonusBps(), 2_500);
        assertEq(tee.validityEpochs(), 2);
        assertEq(tee.quorum(), 2);
        assertEq(tee.quorumRound(), 0);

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
        assertEq(tee.quorumRound(), 1);
        tee.setParams(1, 1, 1, 1);
        assertEq(tee.quorumRound(), 2);

        vm.expectEmit(address(tee));
        emit AntseedTeeAttestationAudits.ParamsSet(300, 800, 4, 2);
        tee.setParams(300, 800, 4, 2);
        assertEq(tee.quorumRound(), 3);
        tee.setParams(300, 800, 4, 2);
        assertEq(tee.quorumRound(), 3, "an unchanged quorum keeps the round");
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
        // Slot 2: verificationRegistry (20 bytes), bonuses (2 + 2), validity, quorum, quorumRound (6).
        tee.setParams(1_234, 4_321, 7, 3);
        uint256 word = uint256(vm.load(address(tee), bytes32(uint256(2))));
        assertEq(address(uint160(word)), address(verificationRegistry));
        assertEq(uint16(word >> 160), 1_234);
        assertEq(uint16(word >> 176), 4_321);
        assertEq(uint8(word >> 192), 7);
        assertEq(uint8(word >> 200), 3);
        assertEq(uint48(word >> 208), 1);
    }

    function test_setVerificationRegistry() public {
        AntseedVerificationRegistry next = new AntseedVerificationRegistry(address(gate), address(this));
        tee.setVerificationRegistry(address(next));
        assertEq(address(tee.verificationRegistry()), address(next));
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        tee.setVerificationRegistry(address(0x1234));
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedVerificationRegistry foreign = new AntseedVerificationRegistry(address(otherGate), address(this));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        tee.setVerificationRegistry(address(foreign));
        vm.prank(auditors[0]);
        vm.expectRevert();
        tee.setVerificationRegistry(address(next));
    }

    function test_constructorChecks() public {
        MockVerificationEmissionsGate otherGate = new MockVerificationEmissionsGate();
        AntseedAuditorRegistry otherRegistry = _newAuditorRegistry(address(otherGate));
        vm.expectRevert(AntseedVerificationModuleBase.GateMismatch.selector);
        new AntseedTeeAttestationAudits(
            address(otherRegistry), address(verificationRegistry), address(identity), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(
            address(registry), address(verificationRegistry), address(0x1234), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(
            address(0x1234), address(verificationRegistry), address(identity), address(this)
        );
        vm.expectRevert(AntseedVerificationModuleBase.InvalidAddress.selector);
        new AntseedTeeAttestationAudits(address(registry), address(0x1234), address(identity), address(this));
    }
}
