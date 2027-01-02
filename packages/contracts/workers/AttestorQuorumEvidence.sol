// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IEvidenceVerifier, IDeviceVoiding} from "./IEvidenceVerifier.sol";

/**
 * @notice Evidence that is too heavy to check on chain (vendor certificate chains, quotes), checked off chain
 *         by independent attestors. It counts when at least `threshold` of them signed the same endorsement.
 *
 *         An endorsement names the binding the attestors found in the vendor report (which commits to the
 *         chain, the registry, the worker, the operator and the registration number), the label, the measured
 *         software, the machine, the level, the expiry and the hash of that report. The threshold is at
 *         least two, so no single attestor can register a worker. The owner of this contract chooses the
 *         attestors: it is trusted as much as they are.
 *
 *         The same quorum can void a machine later (a leaked device key) at a specific registry before a
 *         deadline. Anyone holding their signatures can deliver that to the named registry. This contract
 *         keeps no record of it: the registry does, and from then on gives that machine no level and refuses
 *         to register it through this verifier.
 */
contract AttestorQuorumEvidence is IEvidenceVerifier, EIP712, Ownable2Step {
    bytes32 public constant ENDORSEMENT_TYPEHASH = keccak256(
        "Endorsement(bytes32 binding,bytes32 deviceClass,bytes32 measurement,bytes32 deviceId,uint8 level,uint48 validUntil,bytes32 reportHash)"
    );

    bytes32 public constant VOID_TYPEHASH = keccak256("VoidDevice(address registry,bytes32 deviceId,uint256 deadline)");

    mapping(address => bool) public isAttestor;
    uint256 public attestorCount;
    uint256 public threshold;

    event AttestorSet(address indexed attestor, bool listed);
    event ThresholdSet(uint256 threshold);

    error InvalidAddress();
    error InvalidThreshold();
    error QuorumNotMet();
    error InvalidEndorsement();
    error SignatureExpired();
    error OwnershipRenounceDisabled();

    constructor(address[] memory attestors, uint256 threshold_) EIP712("AntseedAttestorQuorum", "1") Ownable(msg.sender) {
        for (uint256 i = 0; i < attestors.length; ++i) {
            _setAttestor(attestors[i], true);
        }
        _setThreshold(threshold_);
    }

    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function setAttestor(address attestor, bool listed) external onlyOwner {
        _setAttestor(attestor, listed);
        if (threshold > attestorCount) revert InvalidThreshold();
    }

    function setThreshold(uint256 threshold_) external onlyOwner {
        _setThreshold(threshold_);
    }

    /// @dev `evidence` = abi.encode(deviceClass, measurement, deviceId, level, validUntil, reportHash, signatures).
    ///      The signatures are ordered by signer address, ascending, which also rules out counting one
    ///      attestor twice.
    function check(address, address, bytes32 binding, bytes calldata evidence)
        external
        view
        returns (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil)
    {
        bytes32 reportHash;
        bytes[] memory signatures;
        (deviceClass, measurement, deviceId, level, validUntil, reportHash, signatures) =
            abi.decode(evidence, (bytes32, bytes32, bytes32, uint8, uint48, bytes32, bytes[]));
        _requireQuorum(
            keccak256(
                abi.encode(ENDORSEMENT_TYPEHASH, binding, deviceClass, measurement, deviceId, level, validUntil, reportHash)
            ),
            signatures
        );
    }

    /**
     * @notice Delivers a quorum's decision to void one machine at `registry` before `deadline`. Anyone may
     *         submit it while valid; voiding a machine twice changes nothing.
     *
     *         The signatures commit to `registry`, `deviceId` and `deadline`, preventing cross-registry
     *         replay and stale execution. A registry that does not know this contract as a verifier, or has
     *         distrusted it, refuses the call. A registry's own `DeviceVoided` event is the record of a void.
     */
    function voidDevice(address registry, bytes32 deviceId, uint256 deadline, bytes[] calldata signatures) external {
        if (block.timestamp > deadline) revert SignatureExpired();
        _requireQuorum(keccak256(abi.encode(VOID_TYPEHASH, registry, deviceId, deadline)), signatures);
        IDeviceVoiding(registry).voidDevice(deviceId);
    }

    /// @dev Every signature must come from a listed attestor, in ascending signer order, at least `threshold` of them.
    function _requireQuorum(bytes32 structHash, bytes[] memory signatures) internal view {
        if (signatures.length < threshold) revert QuorumNotMet();
        bytes32 digest = _hashTypedDataV4(structHash);
        address previous;
        for (uint256 i = 0; i < signatures.length; ++i) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || signer <= previous || !isAttestor[signer]) {
                revert InvalidEndorsement();
            }
            previous = signer;
        }
    }

    function _setAttestor(address attestor, bool listed) internal {
        if (attestor == address(0)) revert InvalidAddress();
        if (isAttestor[attestor] == listed) return;
        isAttestor[attestor] = listed;
        attestorCount = listed ? attestorCount + 1 : attestorCount - 1;
        emit AttestorSet(attestor, listed);
    }

    function _setThreshold(uint256 threshold_) internal {
        if (threshold_ < 2 || threshold_ > attestorCount) revert InvalidThreshold();
        threshold = threshold_;
        emit ThresholdSet(threshold_);
    }
}
