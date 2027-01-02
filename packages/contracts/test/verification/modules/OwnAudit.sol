// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Vm } from "forge-std/Vm.sol";

import { AntseedIntegrityAudits } from "../../../verification/modules/AntseedIntegrityAudits.sol";
import { AntseedKbfAuditsV2 } from "../../../verification/modules/AntseedKbfAuditsV2.sol";
import { AntseedTeeAttestationAudits } from "../../../verification/modules/AntseedTeeAttestationAudits.sol";

/// @notice Builds a batch with one audit by the pranked sender, which needs no signature.
library OwnAudit {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function model(
        uint256 epoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string memory evidenceUri,
        AntseedKbfAuditsV2.ServiceResult[] memory results
    ) internal view returns (AntseedKbfAuditsV2.ModelAudit[] memory audits) {
        audits = new AntseedKbfAuditsV2.ModelAudit[](1);
        audits[0] = AntseedKbfAuditsV2.ModelAudit(_sender(), epoch, modelHash, evidenceHash, evidenceUri, results, "");
    }

    function integrity(
        uint256 epoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string memory evidenceUri,
        AntseedIntegrityAudits.ServiceIntegrityResult[] memory results
    ) internal view returns (AntseedIntegrityAudits.IntegrityAudit[] memory audits) {
        audits = new AntseedIntegrityAudits.IntegrityAudit[](1);
        audits[0] =
            AntseedIntegrityAudits.IntegrityAudit(_sender(), epoch, modelHash, evidenceHash, evidenceUri, results, "");
    }

    function tee(
        uint256 epoch,
        uint256 round,
        uint256 agentId,
        address owner,
        AntseedTeeAttestationAudits.TeeLevel level,
        bytes32 imageDigest,
        bytes32 evidenceHash
    ) internal view returns (AntseedTeeAttestationAudits.TeeAudit[] memory audits) {
        audits = new AntseedTeeAttestationAudits.TeeAudit[](1);
        audits[0] = AntseedTeeAttestationAudits.TeeAudit(
            _sender(), epoch, round, agentId, owner, level, imageDigest, evidenceHash, ""
        );
    }

    /// @dev The sender of the next call, as `vm.prank` or `vm.startPrank` set it.
    function _sender() private view returns (address sender) {
        (, sender,) = vm.readCallers();
    }
}
