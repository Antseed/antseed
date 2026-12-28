// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ISP1VerifierWithHash} from "../interfaces/ISP1Verifier.sol";
import {IEvidenceVerifier, IDeviceVoiding} from "./IEvidenceVerifier.sol";

/**
 * @notice Evidence checked inside a zero-knowledge program, with no attestor in between: the program verifies
 *         a vendor's report against that vendor's root certificates and this contract verifies the proof.
 *
 *         One listed program per kind of report (a confidential-VM quote with a GPU report, a managed-device
 *         attestation, …). The chain sees the same proof type for all of them.
 *
 *         The owner lists the programs, with their levels and trust roots, and can void a single machine,
 *         so it is trusted for what this verifier vouches for. All listed programs must derive a machine's
 *         id the same way, or voiding one id would leave the machine registrable under another.
 */
contract ZkQuoteEvidence is IEvidenceVerifier, Ownable2Step {
    uint8 public constant MAX_LEVEL = 3;

    /// @dev What a program commits to. `binding` is the 32-byte caller value it found inside the vendor report
    ///      (the report data or nonce), so the program needs to know nothing about workers or operators.
    struct Journal {
        bytes32 binding;
        bytes32 deviceClass;
        bytes32 measurement; // the measured software, as the report states it
        bytes32 deviceId; // hash of the device identity the report was signed under (its certificate or key)
        uint48 validUntil; // the earliest expiry among the vendor certificates and revocation data it used
        bytes32 trustRoot; // hash of the vendor root certificates the program verified against
    }

    struct Program {
        uint8 level; // 0 = not listed
        bytes32 trustRoot;
    }

    ISP1VerifierWithHash public immutable verifier;
    bytes32 public immutable verifierHash;
    mapping(bytes32 programVKey => Program) public programs;

    event ProgramSet(bytes32 indexed programVKey, uint8 level, bytes32 trustRoot);

    error InvalidVerifier();
    error InvalidProgram();
    error ProgramNotListed();
    error JournalMismatch();
    error OwnershipRenounceDisabled();

    /// @param expectedVerifierHash The release the verifier must report, so a gateway or another build is refused.
    ///        Any contract can report a hash: whoever approves this verifier still checks `verifier` itself.
    constructor(address verifier_, bytes32 expectedVerifierHash) Ownable(msg.sender) {
        if (verifier_.code.length == 0 || expectedVerifierHash == bytes32(0)) revert InvalidVerifier();
        (bool ok, bytes memory data) = verifier_.staticcall(abi.encodeCall(ISP1VerifierWithHash.VERIFIER_HASH, ()));
        if (!ok || data.length != 32 || abi.decode(data, (bytes32)) != expectedVerifierHash) {
            revert InvalidVerifier();
        }
        verifier = ISP1VerifierWithHash(verifier_);
        verifierHash = expectedVerifierHash;
    }

    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }

    /// @notice Lists a program at a level (`1..MAX_LEVEL`), or removes it with level 0.
    function setProgram(bytes32 programVKey, uint8 level, bytes32 trustRoot) external onlyOwner {
        if (programVKey == bytes32(0) || level > MAX_LEVEL || (level != 0 && trustRoot == bytes32(0))) {
            revert InvalidProgram();
        }
        bytes32 storedRoot = level == 0 ? bytes32(0) : trustRoot;
        programs[programVKey] = Program({level: level, trustRoot: storedRoot});
        emit ProgramSet(programVKey, level, storedRoot);
    }

    /// @dev `evidence` = abi.encode(programVKey, publicValues, proof), with publicValues = abi.encode(Journal).
    function check(address, address, bytes32 binding, bytes calldata evidence)
        external
        view
        returns (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil)
    {
        (bytes32 programVKey, bytes memory publicValues, bytes memory proof) = abi.decode(evidence, (bytes32, bytes, bytes));
        Program memory program = programs[programVKey];
        if (program.level == 0) revert ProgramNotListed();

        Journal memory journal = abi.decode(publicValues, (Journal));
        if (journal.binding != binding || journal.trustRoot != program.trustRoot) revert JournalMismatch();

        verifier.verifyProof(programVKey, publicValues, proof);

        return (journal.deviceClass, journal.measurement, journal.deviceId, program.level, journal.validUntil);
    }

    /**
     * @notice Voids one machine (a quote found compromised) at a registry, without touching any other worker:
     *         the registry gives that machine no level from then on, for the past as well, and refuses to
     *         register it through this verifier again.
     */
    function voidDevice(address registry, bytes32 deviceId) external onlyOwner {
        IDeviceVoiding(registry).voidDevice(deviceId);
    }
}
