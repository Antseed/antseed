// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {AntseedColonyPool} from "../../staking/AntseedColonyPool.sol";
import {AntseedWorkers} from "../../workers/AntseedWorkers.sol";
import {SelfStatedEvidence} from "../../workers/SelfStatedEvidence.sol";
import {AttestorQuorumEvidence} from "../../workers/AttestorQuorumEvidence.sol";
import {ZkQuoteEvidence} from "../../workers/ZkQuoteEvidence.sol";
import {WorkersFixture, MockSP1Verifier, PoolSeller} from "./WorkersFixture.sol";

/// @dev Mock verifier that reports a zero VERIFIER_HASH (must still be rejected by ZkQuoteEvidence).
contract ZeroHashSP1Verifier {
    function VERIFIER_HASH() external pure returns (bytes32) {
        return bytes32(0);
    }
}

/// @dev Mock verifier that returns a truncated payload from VERIFIER_HASH (must be rejected).
contract ShortReturnSP1Verifier {
    fallback() external {
        assembly {
            mstore(0, 0x1234)
            return(0, 16)
        }
    }
}

/// @dev Non-conforming operator contract that reverts on every call (`isOperator` and `isValidSignature`).
contract RevertingOperatorContract {
    fallback() external {
        revert("boom");
    }
}

/// @dev Non-conforming operator contract returning malformed payloads (dirty bool word, truncated, or oversized).
contract GarbageOperatorContract {
    uint8 public immutable mode;

    constructor(uint8 mode_) {
        mode = mode_;
    }

    fallback() external {
        uint8 m = mode;
        assembly {
            if eq(m, 0) {
                // Dirty bool word: 2 != 1, would panic on `abi.decode(..., (bool))`.
                mstore(0, 2)
                return(0, 32)
            }
            if eq(m, 1) {
                // Truncated 16-byte return payload.
                mstore(0, 1)
                return(0, 16)
            }
            // Oversized 64-byte return payload.
            mstore(0, 1)
            mstore(32, 1)
            return(0, 64)
        }
    }
}

/**
 * @notice Registering, leaving and being dropped, and each kind of evidence: any machine goes through the
 *         same call, and nobody gets a worker registered, kept or ended that should not.
 */
contract AntseedWorkersTest is WorkersFixture {
    // ═══ one call registers any machine ═════════════════════════════════════════

    function test_anyMachineRegistersThroughTheSameCall() public {
        _registerAllThree(seller);

        uint48 nowTime = uint48(vm.getBlockTimestamp());
        (address operator, uint8 level, uint48 until) = workers.status(mac);
        assertEq(operator, seller);
        assertEq(level, workers.LEVEL_DEVICE());
        assertEq(until, _until());
        (bool found, bool trusted, AntseedWorkers.Period memory period) = workers.periodAt(mac, nowTime);
        assertTrue(found && trusted);
        assertEq(period.deviceClass, _labelHash(MAC));
        assertEq(period.measurement, APP);
        assertEq(period.deviceId, _deviceId(mac));
        assertEq(period.verifier, address(quorum));

        (, level,) = workers.status(cuda);
        assertEq(level, workers.LEVEL_MEASURED());
        (,, period) = workers.periodAt(cuda, nowTime);
        assertEq(period.deviceClass, _labelHash(CUDA));
        assertEq(period.deviceId, _deviceId(cuda));

        (, level,) = workers.status(spark);
        assertEq(level, workers.LEVEL_SELF());
        (,, period) = workers.periodAt(spark, nowTime);
        assertEq(period.deviceClass, _labelHash(SPARK));
        assertEq(period.deviceId, bytes32(0), "its own word names no machine");
        (found,,) = workers.periodAt(vm.addr(STRANGER_PK), nowTime);
        assertFalse(found);

        // A buyer or pool picks the weakest proof it accepts; the contract never asks which machine it is.
        assertTrue(workers.isLive(spark, seller, 1));
        assertFalse(workers.isLive(spark, seller, 2));
        assertTrue(workers.isLive(mac, seller, 2));
        assertFalse(workers.isLive(mac, seller, 3));
        assertTrue(workers.isLive(cuda, seller, 3));
        assertFalse(workers.isLive(cuda, seller2, 1), "registered for another seller");
        assertFalse(workers.isLive(vm.addr(STRANGER_PK), seller, 1));
    }

    function test_register_needsTheWorkersOwnSignature() public {
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory forged = _sig(STRANGER_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));

        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.InvalidWorkerSignature.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, forged, "");

        // An operator cannot enlist a key that never signed.
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.InvalidWorkerSignature.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, "", "");
    }

    function test_register_needsTheOperatorsConsent() public {
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = _registerDigest(spark, seller, address(selfStated), evidence, deadline);
        bytes memory workerSig = _sig(SPARK_PK, digest);

        // A worker cannot attach itself to a seller that did not agree.
        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, workerSig);

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, _sig(SELLER2_PK, digest));
    }

    /// @notice Neither the worker nor the operator sends the transaction, so neither device needs gas.
    function test_register_relayedWithBothSignatures() public {
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = _registerDigest(spark, seller, address(selfStated), evidence, deadline);

        vm.prank(relayer);
        workers.register(
            spark, seller, address(selfStated), evidence, deadline, _sig(SPARK_PK, digest), _sig(SELLER_PK, digest)
        );
        assertTrue(workers.isLive(spark, seller, 1));
    }

    function test_register_contractOperatorConsentsThroughErc1271() public {
        uint256 poolKey = 0x9001;
        PoolSeller pool = new PoolSeller(vm.addr(poolKey), channels);
        bytes memory evidence = _quorumEvidence(mac, address(pool), MAC, 2);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = _registerDigest(mac, address(pool), address(quorum), evidence, deadline);
        bytes memory workerSig = _sig(MAC_PK, digest);

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(mac, address(pool), address(quorum), evidence, deadline, workerSig, _sig(STRANGER_PK, digest));

        vm.prank(relayer);
        workers.register(mac, address(pool), address(quorum), evidence, deadline, workerSig, _sig(poolKey, digest));
        assertTrue(workers.isLive(mac, address(pool), 2));
    }

    function test_register_selfOperatedWorkerNeedsOnlyItsOwnSignature() public {
        // A one-machine seller is its own worker and its own operator.
        bytes memory evidence = _selfEvidence(CUDA, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SELLER_PK, _registerDigest(seller, seller, address(selfStated), evidence, deadline));

        vm.prank(relayer);
        workers.register(seller, seller, address(selfStated), evidence, deadline, workerSig, "");
        assertTrue(workers.isLive(seller, seller, 1));
    }

    function test_register_replayIsRejected() public {
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));

        vm.prank(seller);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");
        vm.prank(seller);
        workers.revoke(spark);

        // The operator dropped the worker. Its old signature does not bring it back.
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.InvalidWorkerSignature.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");
    }

    function test_register_expiredSignatureRejected() public {
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));

        vm.warp(deadline + 1);
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.SignatureExpired.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");
    }

    function test_register_rejectsZeroAddresses() public {
        vm.expectRevert(AntseedWorkers.InvalidAddress.selector);
        workers.register(address(0), seller, address(selfStated), "", vm.getBlockTimestamp(), "", "");
        vm.expectRevert(AntseedWorkers.InvalidAddress.selector);
        workers.register(spark, address(0), address(selfStated), "", vm.getBlockTimestamp(), "", "");
    }

    function test_register_levelAboveTheVerifiersCapRejected() public {
        // The quorum adapter was approved for level 2. Even a full quorum cannot grant level 3 through it.
        bytes memory evidence = _quorumEvidence(mac, seller, MAC, 3);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(MAC_PK, _registerDigest(mac, seller, address(quorum), evidence, deadline));

        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.LevelNotAllowed.selector);
        workers.register(mac, seller, address(quorum), evidence, deadline, workerSig, "");
    }

    function test_register_expiredEvidenceRejected() public {
        bytes memory evidence = _selfEvidence(SPARK, uint48(vm.getBlockTimestamp()));
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));

        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.EvidenceExpired.selector);
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");
    }

    function test_register_validityIsCappedAndThenExpires() public {
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, type(uint48).max));
        (,, uint48 until) = workers.status(spark);
        assertEq(until, vm.getBlockTimestamp() + workers.MAX_VALIDITY());

        vm.warp(until - 1);
        assertTrue(workers.isLive(spark, seller, 1));
        vm.warp(until);
        assertFalse(workers.isLive(spark, seller, 1), "evidence goes stale");
    }

    // ═══ leaving and being dropped ══════════════════════════════════════════════

    function test_revoke_onlyTheOperator() public {
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));

        vm.prank(seller2);
        vm.expectRevert(AntseedWorkers.NotAuthorized.selector);
        workers.revoke(spark);
        vm.expectRevert(AntseedWorkers.NotAuthorized.selector);
        workers.revoke(spark); // the owner of the contract cannot drop a worker either

        vm.prank(seller);
        workers.revoke(spark);
        assertFalse(workers.isLive(spark, seller, 1));

        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.NotRegistered.selector);
        workers.revoke(spark);
    }

    function test_revokeBySig_theWorkerLeavesWithoutGas() public {
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = _revokeDigest(spark, deadline);
        assertEq(digest, workers.revokeDigest(spark, deadline), "the contract hands out the same message to sign");

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, _sig(STRANGER_PK, digest));

        vm.prank(relayer);
        workers.revokeBySig(spark, deadline, _sig(SPARK_PK, digest));
        assertFalse(workers.isLive(spark, seller, 1));

        // A signature is good once: the same one cannot end a later registration.
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, _sig(SPARK_PK, digest));
    }

    /// @dev The leave message for the worker's registration in force, built here without the contract's help.
    function _revokeDigest(address worker, uint256 deadline) internal view returns (bytes32) {
        uint256 number = workers.periodCount(worker) - 1;
        uint256 registeredAt = workers.periodOf(worker, number).from;
        return _typed(
            workers.domainSeparator(),
            keccak256(abi.encode(workers.REVOKE_TYPEHASH(), worker, number, registeredAt, deadline))
        );
    }

    function test_signedMessagesAreGoodUpToTheirDeadlineAndNotAfter() public {
        // Registration and leaving, both submitted at the last second their deadline allows.
        bytes memory evidence = _selfEvidence(MAC, _until());
        uint256 deadline = vm.getBlockTimestamp();
        bytes memory workerSig = _sig(MAC_PK, _registerDigest(mac, seller, address(selfStated), evidence, deadline));
        vm.prank(seller);
        workers.register(mac, seller, address(selfStated), evidence, deadline, workerSig, "");
        bytes memory leave = _sig(MAC_PK, _revokeDigest(mac, deadline));
        workers.revokeBySig(mac, deadline, leave);
        assertFalse(workers.isLive(mac, seller, 1));

        // One second late, neither the worker's nor the operator's signature ends a registration.
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory byWorker = _sig(SPARK_PK, _revokeDigest(spark, deadline));
        bytes memory byOperator = _sig(SELLER_PK, _revokeDigest(spark, deadline));
        vm.warp(deadline + 1);
        vm.expectRevert(AntseedWorkers.SignatureExpired.selector);
        workers.revokeBySig(spark, deadline, byWorker);
        vm.expectRevert(AntseedWorkers.SignatureExpired.selector);
        workers.revokeBySig(spark, deadline, byOperator);
        assertTrue(workers.isLive(spark, seller, 1));
    }

    function test_endingARegistrationTwiceNeverMovesItsEnd() public {
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));
        uint48 registered = uint48(vm.getBlockTimestamp());

        vm.warp(registered + 1 hours);
        vm.prank(seller);
        workers.revoke(mac);
        assertEq(workers.periodOf(mac, 0).until, registered + 1 hours);

        // A day later nobody can end it again, and voiding its machine does not move the end either.
        vm.warp(registered + 1 days);
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.NotRegistered.selector);
        workers.revoke(mac);
        (uint256 deadline, bytes[] memory sigs) = _voidSigs(_deviceId(mac), 2);
        quorum.voidDevice(address(workers), _deviceId(mac), deadline, sigs);
        assertEq(workers.periodOf(mac, 0).until, registered + 1 hours);
        assertFalse(workers.wasWorkerOf(mac, seller, registered + 2 hours));
        assertTrue(workers.wasWorkerOf(mac, seller, registered + 30 minutes));

        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.NotRegistered.selector);
        workers.revoke(cuda); // never registered at all
    }

    function test_aStrayLeaveMessageNeverEndsALaterRegistration() public {
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        uint256 deadline = vm.getBlockTimestamp() + 30 days;

        // A client gets the number wrong and signs for the worker's next registration, not this one. The
        // call fails, and the signature is now public.
        uint256 registeredAt = workers.periodOf(spark, 0).from;
        bytes memory ahead = _sig(
            SPARK_PK,
            _typed(
                workers.domainSeparator(),
                keccak256(abi.encode(workers.REVOKE_TYPEHASH(), spark, uint256(1), registeredAt, deadline))
            )
        );
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, ahead);

        // The worker moves to another seller, which is registration number 1. The stray signature does not end it.
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _register(SPARK_PK, seller2, address(selfStated), _selfEvidence(SPARK, _until()));
        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, ahead);
        assertTrue(workers.isLive(spark, seller2, 1));

        // There is no message to sign for a worker that has no registration.
        vm.expectRevert(AntseedWorkers.NotRegistered.selector);
        workers.revokeDigest(mac, deadline);

        // A worker can make one out ahead of time for itself, if it names the very second its next
        // registration begins. Nobody else can, and it ends no other registration.
        uint256 begins = vm.getBlockTimestamp() + 1 days;
        bytes memory planned = _sig(
            SPARK_PK,
            _typed(
                workers.domainSeparator(),
                keccak256(abi.encode(workers.REVOKE_TYPEHASH(), spark, uint256(2), begins, deadline))
            )
        );
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, planned);
        vm.warp(begins);
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        workers.revokeBySig(spark, deadline, planned);
        assertFalse(workers.isLive(spark, seller, 1));
        assertEq(workers.periodCount(spark), 3);
    }

    function test_eventsCarryWhatAnIndexerNeeds() public {
        bytes memory evidence = _quorumEvidence(mac, seller, MAC, 2);
        uint48 nowTime = uint48(vm.getBlockTimestamp());
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRegistered(
            mac, seller, address(quorum), 0, _labelHash(MAC), APP, _deviceId(mac), 2, nowTime, _until(), keccak256(evidence)
        );
        _register(MAC_PK, seller, address(quorum), evidence);

        // Moving to another seller tells the old seller that its worker left, and who ended it.
        vm.warp(nowTime + 1 days);
        bytes memory next = _selfEvidence(MAC, _until());
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(mac, seller, mac, 0);
        _register(MAC_PK, seller2, address(selfStated), next);

        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(mac, seller2, seller2, 1);
        vm.prank(seller2);
        workers.revoke(mac);

        // A machine is voided once, however often that is delivered.
        (uint256 voidDeadline, bytes[] memory sigs) = _voidSigs(_deviceId(mac), 2);
        vm.recordLogs();
        quorum.voidDevice(address(workers), _deviceId(mac), voidDeadline, sigs);
        quorum.voidDevice(address(workers), _deviceId(mac), voidDeadline, sigs);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(workers));
        assertEq(logs[0].topics[0], AntseedWorkers.DeviceVoided.selector);
        assertEq(logs[0].topics[1], bytes32(uint256(uint160(address(quorum)))));
        assertEq(logs[0].topics[2], _deviceId(mac));

        // Registering after a registration has ended cuts nothing short, so it announces no departure.
        bytes memory again = _selfEvidence(MAC, _until());
        vm.recordLogs();
        _register(MAC_PK, seller, address(selfStated), again);
        logs = vm.getRecordedLogs();
        assertGt(logs.length, 0);
        for (uint256 i = 0; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != AntseedWorkers.WorkerRevoked.selector);
        }

        // Registering again within the same second does cut one short, and says so.
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(mac, seller, mac, 2);
        _register(MAC_PK, seller2, address(selfStated), again);
    }

    function test_leavingNeverSpoilsEvidencePreparedForTheNextRegistration() public {
        // The Mac serves seller and prepares its move to seller2: hardware evidence bound to its next
        // registration, and its signature over it.
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));
        bytes memory nextEvidence = _quorumEvidence(mac, seller2, MAC, 2);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory moveSig = _sig(MAC_PK, _registerDigest(mac, seller2, address(quorum), nextEvidence, deadline));
        bytes32 prepared = workers.bindingOf(mac, seller2);

        // The outgoing seller sees it coming and drops the worker by signature first.
        bytes memory drop = _sig(SELLER_PK, _revokeDigest(mac, deadline));
        vm.prank(relayer);
        workers.revokeBySig(mac, deadline, drop);
        assertEq(workers.bindingOf(mac, seller2), prepared, "ending a registration changes no binding");

        // The move goes through on the evidence the machine had already produced.
        vm.prank(seller2);
        workers.register(mac, seller2, address(quorum), nextEvidence, deadline, moveSig, "");
        assertTrue(workers.isLive(mac, seller2, 2));

        // The same holds when the worker leaves by its own signature.
        nextEvidence = _quorumEvidence(mac, seller, MAC, 2);
        moveSig = _sig(MAC_PK, _registerDigest(mac, seller, address(quorum), nextEvidence, deadline));
        bytes memory leave = _sig(MAC_PK, _revokeDigest(mac, deadline));
        workers.revokeBySig(mac, deadline, leave);
        vm.prank(seller);
        workers.register(mac, seller, address(quorum), nextEvidence, deadline, moveSig, "");
        assertTrue(workers.isLive(mac, seller, 2));

        // A signature that ended one registration never ends a later one.
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(mac, deadline, leave);
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(mac, deadline, drop);
    }

    function test_everyOwnerOnlyCallRefusesEveryoneElse() public {
        bytes memory notOwner = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer);
        bytes memory evidence = _zkEvidence(cuda, seller, CUDA);
        _register(CUDA_PK, seller, address(zk), evidence);

        vm.startPrank(relayer);
        vm.expectRevert(notOwner);
        workers.retireVerifier(address(zk));
        vm.expectRevert(notOwner);
        workers.distrustVerifier(address(zk));
        vm.expectRevert(notOwner);
        quorum.setAttestor(relayer, true);
        vm.expectRevert(notOwner);
        quorum.setThreshold(3);
        vm.expectRevert(notOwner);
        zk.setProgram(keccak256("a program of the relayer"), 3, keccak256("its own root"));
        vm.expectRevert(notOwner);
        zk.voidDevice(address(workers), _deviceId(cuda));
        vm.stopPrank();

        assertTrue(workers.isLive(cuda, seller, 3), "nothing changed");
    }

    function test_renounceOwnershipIsDisabledOnAllThreeContracts() public {
        address initialOwner = workers.owner();
        assertEq(quorum.owner(), initialOwner);
        assertEq(zk.owner(), initialOwner);

        vm.expectRevert(AntseedWorkers.OwnershipRenounceDisabled.selector);
        workers.renounceOwnership();
        vm.expectRevert(AttestorQuorumEvidence.OwnershipRenounceDisabled.selector);
        quorum.renounceOwnership();
        vm.expectRevert(ZkQuoteEvidence.OwnershipRenounceDisabled.selector);
        zk.renounceOwnership();

        // Also reverts for non-owners.
        vm.startPrank(relayer);
        vm.expectRevert(AntseedWorkers.OwnershipRenounceDisabled.selector);
        workers.renounceOwnership();
        vm.expectRevert(AttestorQuorumEvidence.OwnershipRenounceDisabled.selector);
        quorum.renounceOwnership();
        vm.expectRevert(ZkQuoteEvidence.OwnershipRenounceDisabled.selector);
        zk.renounceOwnership();
        vm.stopPrank();

        assertEq(workers.owner(), initialOwner);
        assertEq(quorum.owner(), initialOwner);
        assertEq(zk.owner(), initialOwner);
    }

    function _assertOwnable2Step(Ownable2Step target, address nextOwner) internal {
        address initialOwner = target.owner();
        assertEq(target.pendingOwner(), address(0));

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        target.transferOwnership(nextOwner);

        vm.expectEmit(true, true, false, false, address(target));
        emit Ownable2Step.OwnershipTransferStarted(initialOwner, nextOwner);
        target.transferOwnership(nextOwner);
        assertEq(target.owner(), initialOwner, "owner unchanged until accepted");
        assertEq(target.pendingOwner(), nextOwner);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        target.acceptOwnership();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, initialOwner));
        target.acceptOwnership();
        assertEq(target.owner(), initialOwner);
        assertEq(target.pendingOwner(), nextOwner);

        vm.prank(nextOwner);
        vm.expectEmit(true, true, false, false, address(target));
        emit Ownable.OwnershipTransferred(initialOwner, nextOwner);
        target.acceptOwnership();
        assertEq(target.owner(), nextOwner);
        assertEq(target.pendingOwner(), address(0));

        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, initialOwner));
        target.transferOwnership(initialOwner);
    }

    function test_ownable2Step_requiresAcceptanceToTransferOwnership() public {
        address nextOwner = address(0xA11CE2);
        _assertOwnable2Step(workers, nextOwner);
        _assertOwnable2Step(quorum, nextOwner);
        _assertOwnable2Step(zk, nextOwner);
    }

    function test_revokeBySig_theOperatorDropsAWorkerBySignature() public {
        // An operator key signs; anyone submits.
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory byAnotherOperator = _sig(SELLER2_PK, _revokeDigest(spark, deadline));
        bytes memory byItsOperator = _sig(SELLER_PK, _revokeDigest(spark, deadline));
        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, byAnotherOperator);
        vm.prank(relayer);
        workers.revokeBySig(spark, deadline, byItsOperator);
        assertFalse(workers.isLive(spark, seller, 1));

        // A pool that is a contract and cannot make this call itself: it signs through ERC-1271.
        uint256 poolKey = 0x9001;
        PoolSeller pool = new PoolSeller(vm.addr(poolKey), channels);
        bytes memory evidence = _selfEvidence(CUDA, _until());
        bytes32 digest = _registerDigest(cuda, address(pool), address(selfStated), evidence, deadline);
        workers.register(cuda, address(pool), address(selfStated), evidence, deadline, _sig(CUDA_PK, digest), _sig(poolKey, digest));
        assertTrue(workers.isLive(cuda, address(pool), 1));

        byAnotherOperator = _sig(SELLER_PK, _revokeDigest(cuda, deadline));
        byItsOperator = _sig(poolKey, _revokeDigest(cuda, deadline));
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(cuda, deadline, byAnotherOperator);
        workers.revokeBySig(cuda, deadline, byItsOperator);
        assertFalse(workers.isLive(cuda, address(pool), 1));
    }

    function test_delegatedSellerOperator_registerAndRevokeDirectAndRelayed() public {
        address poolOwner = address(0xC001);
        uint256 poolOperatorPk = 0xC010;
        address poolOperator = vm.addr(poolOperatorPk);
        uint256 poolOperator2Pk = 0xC020;
        address poolOperator2 = vm.addr(poolOperator2Pk);

        vm.prank(poolOwner);
        AntseedColonyPool pool = new AntseedColonyPool(address(registry), poolOperator);

        uint256 deadline = vm.getBlockTimestamp() + 1 hours;

        // Unauthorized callers and signers fail with OperatorDidNotConsent.
        bytes memory macEv = _quorumEvidence(mac, address(pool), MAC, 2);
        bytes32 macDigest = _registerDigest(mac, address(pool), address(quorum), macEv, deadline);
        bytes memory macSig = _sig(MAC_PK, macDigest);

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(mac, address(pool), address(quorum), macEv, deadline, macSig, "");

        vm.prank(poolOwner);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(mac, address(pool), address(quorum), macEv, deadline, macSig, "");

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(mac, address(pool), address(quorum), macEv, deadline, macSig, _sig(STRANGER_PK, macDigest));

        // Authorized poolOperator registers mac directly with empty operatorSig.
        vm.prank(poolOperator);
        workers.register(mac, address(pool), address(quorum), macEv, deadline, macSig, "");
        assertTrue(workers.isLive(mac, address(pool), 2));

        // Authorized poolOperator registers cuda via gasless relay with EIP-712 operatorSig.
        bytes memory cudaEv = _zkEvidence(cuda, address(pool), CUDA);
        bytes32 cudaDigest = _registerDigest(cuda, address(pool), address(zk), cudaEv, deadline);
        vm.prank(relayer);
        workers.register(
            cuda, address(pool), address(zk), cudaEv, deadline, _sig(CUDA_PK, cudaDigest), _sig(poolOperatorPk, cudaDigest)
        );
        assertTrue(workers.isLive(cuda, address(pool), 3));

        // Authorized poolOperator revokes mac directly; WorkerRevoked reports by == poolOperator.
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(mac, address(pool), poolOperator, 0);
        vm.prank(poolOperator);
        workers.revoke(mac);
        assertFalse(workers.isLive(mac, address(pool), 1));

        // Authorized poolOperator revokes cuda via revokeBySig; WorkerRevoked reports by == poolOperator.
        bytes memory cudaRevokeSig = _sig(poolOperatorPk, workers.revokeDigest(cuda, deadline));
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(cuda, address(pool), poolOperator, 0);
        vm.prank(relayer);
        workers.revokeBySig(cuda, deadline, cudaRevokeSig);
        assertFalse(workers.isLive(cuda, address(pool), 1));

        // Rotate operators: enable poolOperator2 and revoke poolOperator.
        vm.startPrank(poolOwner);
        pool.setOperator(poolOperator2, true);
        pool.setOperator(poolOperator, false);
        vm.stopPrank();

        // Register spark using active poolOperator2.
        bytes memory sparkEv = _selfEvidence(SPARK, _until());
        bytes32 sparkDigest = _registerDigest(spark, address(pool), address(selfStated), sparkEv, deadline);
        bytes memory sparkSig = _sig(SPARK_PK, sparkDigest);

        // Revoked poolOperator fails to register both directly and via relayed operatorSig.
        vm.prank(poolOperator);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(spark, address(pool), address(selfStated), sparkEv, deadline, sparkSig, "");

        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
        workers.register(
            spark, address(pool), address(selfStated), sparkEv, deadline, sparkSig, _sig(poolOperatorPk, sparkDigest)
        );

        vm.prank(poolOperator2);
        workers.register(spark, address(pool), address(selfStated), sparkEv, deadline, sparkSig, "");
        assertTrue(workers.isLive(spark, address(pool), 1));

        // Revoked poolOperator fails to revoke spark both directly and via revokeBySig.
        vm.prank(poolOperator);
        vm.expectRevert(AntseedWorkers.NotAuthorized.selector);
        workers.revoke(spark);

        bytes memory staleRevokeSig = _sig(poolOperatorPk, workers.revokeDigest(spark, deadline));
        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
        workers.revokeBySig(spark, deadline, staleRevokeSig);
        assertTrue(workers.isLive(spark, address(pool), 1));

        // Active poolOperator2 can still revoke spark via signature.
        bytes memory activeRevokeSig = _sig(poolOperator2Pk, workers.revokeDigest(spark, deadline));
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.WorkerRevoked(spark, address(pool), poolOperator2, 0);
        vm.prank(relayer);
        workers.revokeBySig(spark, deadline, activeRevokeSig);
        assertFalse(workers.isLive(spark, address(pool), 1));
    }

    function test_nonConformingOperatorContract_returnsFalseAndDoesNotBlockWorkerSelfRevocation() public {
        address[4] memory badOperators = [
            address(new RevertingOperatorContract()),
            address(new GarbageOperatorContract(0)),
            address(new GarbageOperatorContract(1)),
            address(new GarbageOperatorContract(2))
        ];

        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        for (uint256 i = 0; i < badOperators.length; ++i) {
            address badOp = badOperators[i];
            bytes memory ev = _selfEvidence(SPARK, _until());
            bytes32 digest = _registerDigest(spark, badOp, address(selfStated), ev, deadline);
            bytes memory workerSig = _sig(SPARK_PK, digest);

            // Non-conforming isOperator cleanly yields OperatorDidNotConsent (no raw revert/panic).
            vm.prank(relayer);
            vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
            workers.register(spark, badOp, address(selfStated), ev, deadline, workerSig, "");

            vm.prank(relayer);
            vm.expectRevert(AntseedWorkers.OperatorDidNotConsent.selector);
            workers.register(spark, badOp, address(selfStated), ev, deadline, workerSig, _sig(STRANGER_PK, digest));

            // Register directly from badOp so the worker has an active period under it.
            vm.prank(badOp);
            workers.register(spark, badOp, address(selfStated), ev, deadline, workerSig, "");
            assertTrue(workers.isLive(spark, badOp, 1));

            // Unauthorized direct revoke and revokeBySig revert cleanly with NotAuthorized / InvalidSignature.
            vm.prank(relayer);
            vm.expectRevert(AntseedWorkers.NotAuthorized.selector);
            workers.revoke(spark);

            bytes32 revDigest = workers.revokeDigest(spark, deadline);
            vm.prank(relayer);
            vm.expectRevert(AntseedWorkers.InvalidSignature.selector);
            workers.revokeBySig(spark, deadline, _sig(STRANGER_PK, revDigest));

            // Worker self-revocation works directly without invoking the broken operator contract.
            vm.expectEmit(true, true, true, true, address(workers));
            emit AntseedWorkers.WorkerRevoked(spark, badOp, spark, workers.periodCount(spark) - 1);
            vm.prank(spark);
            workers.revoke(spark);
            assertFalse(workers.isLive(spark, badOp, 1));

            // Worker self-revocation also works via revokeBySig without invoking the broken operator contract.
            ev = _selfEvidence(SPARK, _until());
            digest = _registerDigest(spark, badOp, address(selfStated), ev, deadline);
            workerSig = _sig(SPARK_PK, digest);
            vm.prank(badOp);
            workers.register(spark, badOp, address(selfStated), ev, deadline, workerSig, "");
            revDigest = workers.revokeDigest(spark, deadline);
            vm.expectEmit(true, true, true, true, address(workers));
            emit AntseedWorkers.WorkerRevoked(spark, badOp, spark, workers.periodCount(spark) - 1);
            vm.prank(relayer);
            workers.revokeBySig(spark, deadline, _sig(SPARK_PK, revDigest));
            assertFalse(workers.isLive(spark, badOp, 1));
        }
    }

    function test_reRegistrationKeepsTheWholeHistory() public {
        uint48 t0 = uint48(vm.getBlockTimestamp());
        _register(MAC_PK, seller, address(selfStated), _selfEvidence(MAC, _until()));

        vm.warp(t0 + 10 days);
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));

        vm.warp(t0 + 20 days);
        _register(MAC_PK, seller2, address(selfStated), _selfEvidence(MAC, _until()));

        assertEq(workers.periodCount(mac), 3);
        assertFalse(workers.wasLiveAt(mac, seller2, 1, t0 + 25 days), "nothing is known about the future");
        vm.warp(t0 + 30 days);
        assertFalse(workers.wasLiveAt(mac, seller, 1, t0 - 1), "before it ever registered");
        assertTrue(workers.wasLiveAt(mac, seller, 1, t0 + 5 days));
        assertFalse(workers.wasLiveAt(mac, seller, 2, t0 + 5 days), "self-stated at the time");
        assertTrue(workers.wasLiveAt(mac, seller, 2, t0 + 15 days), "vendor-vouched at the time");
        assertFalse(workers.wasLiveAt(mac, seller, 1, t0 + 25 days), "had moved to another seller");
        assertTrue(workers.wasLiveAt(mac, seller2, 1, t0 + 25 days));

        // Periods are ordered and never overlap.
        AntseedWorkers.Period memory first = workers.periodOf(mac, 0);
        AntseedWorkers.Period memory second = workers.periodOf(mac, 1);
        assertEq(first.until, second.from);
        assertEq(second.until, workers.periodOf(mac, 2).from);
    }

    // ═══ which evidence counts ══════════════════════════════════════════════════

    function test_onlyTheOwnerDecidesWhichEvidenceCounts() public {
        SelfStatedEvidence another = new SelfStatedEvidence();
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        workers.approveVerifier(address(another), 1);

        vm.expectRevert(AntseedWorkers.InvalidAddress.selector);
        workers.approveVerifier(address(0xE0A), 1); // not a contract
        vm.expectRevert(AntseedWorkers.InvalidLevel.selector);
        workers.approveVerifier(address(another), 0);
        vm.expectRevert(AntseedWorkers.InvalidLevel.selector);
        workers.approveVerifier(address(another), 4);
        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.approveVerifier(address(selfStated), 3); // a cap is set once and never raised

        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(another), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
        workers.register(spark, seller, address(another), evidence, deadline, workerSig, "");
    }

    function test_retiredVerifierKeepsItsWorkersButRegistersNoMore() public {
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));
        workers.retireVerifier(address(quorum));
        assertTrue(workers.isLive(mac, seller, 2));

        bytes memory evidence = _quorumEvidence(cuda, seller, CUDA, 2);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(quorum), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
        workers.register(cuda, seller, address(quorum), evidence, deadline, workerSig, "");
    }

    function test_distrustedVerifierVoidsEverythingItRegisteredForGood() public {
        uint48 t0 = uint48(vm.getBlockTimestamp());
        _registerAllThree(seller);
        vm.warp(t0 + 1 days);

        workers.distrustVerifier(address(zk));
        assertFalse(workers.isLive(cuda, seller, 1), "nothing it registered counts now");
        assertFalse(workers.wasLiveAt(cuda, seller, 1, t0), "nor in the past");
        assertTrue(workers.isLive(mac, seller, 2), "other evidence is untouched");
        assertTrue(workers.isLive(spark, seller, 1));

        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.approveVerifier(address(zk), 3);
        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.retireVerifier(address(zk));

        // The worker re-registers on evidence that still counts.
        _register(CUDA_PK, seller, address(selfStated), _selfEvidence(CUDA, _until()));
        assertTrue(workers.isLive(cuda, seller, 1));
        assertFalse(workers.isLive(cuda, seller, 3));
    }

    // ═══ attestor quorum ════════════════════════════════════════════════════════

    function _expectQuorumRejects(bytes memory evidence, bytes4 reason) internal {
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(MAC_PK, _registerDigest(mac, seller, address(quorum), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(reason);
        workers.register(mac, seller, address(quorum), evidence, deadline, workerSig, "");
    }

    function test_quorum_oneAttestorIsNotEnough() public {
        bytes memory evidence =
            _quorumEvidenceAt(address(workers), mac, seller, MAC, 2, _until(), keccak256("report"), 1);
        _expectQuorumRejects(evidence, AttestorQuorumEvidence.QuorumNotMet.selector);
    }

    function test_quorum_sameAttestorTwiceOrOutOfOrderRejected() public {
        bytes32 digest = _endorsementDigest(quorum, address(workers), mac, seller, MAC, 2, _until(), keccak256("report"));
        bytes[] memory sigs = new bytes[](2);

        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digest), _sig(attestorPks[0], digest));
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), APP, _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );

        (sigs[0], sigs[1]) = (_sig(attestorPks[1], digest), _sig(attestorPks[0], digest));
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), APP, _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );
    }

    function test_quorum_outsiderOrRemovedAttestorRejected() public {
        bytes32 digest = _endorsementDigest(quorum, address(workers), mac, seller, MAC, 2, _until(), keccak256("report"));
        uint256[] memory pks = _sortedByAddress(attestorPks[0], STRANGER_PK, STRANGER_PK + 1);
        bytes[] memory sigs = new bytes[](3);
        for (uint256 i = 0; i < 3; ++i) {
            sigs[i] = _sig(pks[i], digest);
        }
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), APP, _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );

        // Removing an attestor that the threshold depends on is refused; with a spare one it works.
        bytes memory evidence = _quorumEvidence(mac, seller, MAC, 2);
        quorum.setAttestor(vm.addr(attestorPks[0]), false);
        _expectQuorumRejects(evidence, AttestorQuorumEvidence.InvalidEndorsement.selector);
        vm.expectRevert(AttestorQuorumEvidence.InvalidThreshold.selector);
        quorum.setAttestor(vm.addr(attestorPks[1]), false);
    }

    function test_quorum_endorsementIsOnlyGoodForItsWorkerOperatorLabelAndRegistry() public {
        // Endorsed for the Mac under `seller`; tried for the Mac under `seller2`.
        bytes memory evidence = _quorumEvidence(mac, seller, MAC, 2);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(MAC_PK, _registerDigest(mac, seller2, address(quorum), evidence, deadline));
        vm.prank(seller2);
        vm.expectRevert(AttestorQuorumEvidence.InvalidEndorsement.selector);
        workers.register(mac, seller2, address(quorum), evidence, deadline, workerSig, "");

        // Tried for another worker.
        workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(quorum), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(AttestorQuorumEvidence.InvalidEndorsement.selector);
        workers.register(cuda, seller, address(quorum), evidence, deadline, workerSig, "");

        // Endorsed for another registry.
        _expectQuorumRejects(
            _quorumEvidenceAt(address(0xDEAD), mac, seller, MAC, 2, _until(), keccak256("report"), 2),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );

        // The endorsed label, level and expiry cannot be edited afterwards.
        bytes32 digest = _endorsementDigest(quorum, address(workers), mac, seller, MAC, 1, _until(), keccak256("report"));
        bytes[] memory sigs = new bytes[](2);
        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digest), _sig(attestorPks[1], digest));
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), APP, _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );
        _expectQuorumRejects(
            abi.encode(_labelHash(CUDA), APP, _deviceId(mac), uint8(1), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), APP, _deviceId(mac), uint8(1), _until() + 1, keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );
    }

    function test_quorum_voidedMachineLosesItsLevelForGoodAndCannotComeBack() public {
        uint48 t0 = uint48(vm.getBlockTimestamp());
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));
        _register(CUDA_PK, seller, address(quorum), _quorumEvidence(cuda, seller, CUDA, 2));
        bytes32 machine = _deviceId(mac);
        vm.warp(t0 + 1 days);

        // It takes the quorum, for this machine.
        (uint256 deadline, bytes[] memory oneSig) = _voidSigs(machine, 1);
        bytes[] memory twoSigs = _voidSigsFor(address(workers), machine, deadline, 2);
        vm.expectRevert(AttestorQuorumEvidence.QuorumNotMet.selector);
        quorum.voidDevice(address(workers), machine, deadline, oneSig);
        vm.expectRevert(AttestorQuorumEvidence.InvalidEndorsement.selector);
        quorum.voidDevice(address(workers), _deviceId(cuda), deadline, twoSigs);

        // Anyone delivers it. The machine has no level from then on, and none for the past either.
        vm.prank(relayer);
        quorum.voidDevice(address(workers), machine, deadline, twoSigs);
        assertTrue(workers.deviceVoided(address(quorum), machine));
        assertFalse(workers.isLive(mac, seller, 1));
        assertFalse(workers.wasLiveAt(mac, seller, 1, t0));
        (address operator, uint8 level,) = workers.status(mac);
        assertEq(level, 0);
        assertEq(operator, seller, "it is still the seller's worker, until the seller drops it");
        assertTrue(workers.wasWorkerOf(mac, seller, t0));
        (bool found, bool trusted,) = workers.periodAt(mac, t0);
        assertTrue(found && !trusted);
        assertTrue(workers.isLive(cuda, seller, 2), "another machine of the same verifier is untouched");

        // Delivered again it changes nothing, and fresh endorsements do not bring the machine back.
        quorum.voidDevice(address(workers), machine, deadline, twoSigs);
        _expectQuorumRejects(_quorumEvidence(mac, seller, MAC, 2), AntseedWorkers.DeviceWasVoided.selector);

        // The worker itself is not banned: on another machine, or on its own word, it registers again.
        _register(MAC_PK, seller, address(selfStated), _selfEvidence(MAC, _until()));
        assertTrue(workers.isLive(mac, seller, 1));
        _register(MAC_PK, seller, address(quorum), _quorumEvidenceOn(keccak256("a replacement machine"), mac, seller, MAC, 2));
        assertTrue(workers.isLive(mac, seller, 2));
        assertFalse(workers.wasLiveAt(mac, seller, 1, t0), "what the voided machine vouched for stays void");
    }

    function test_quorum_voidDevice_revertsOnExpiredSignatureAndCrossRegistryReplay() public {
        _register(MAC_PK, seller, address(quorum), _quorumEvidence(mac, seller, MAC, 2));
        AntseedWorkers otherRegistry = new AntseedWorkers(address(channels));
        otherRegistry.approveVerifier(address(quorum), 2);
        bytes32 machine = _deviceId(mac);

        // Signatures signed for `workers` cannot be replayed on `otherRegistry`, and vice versa.
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes[] memory forWorkers = _voidSigsFor(address(workers), machine, deadline, 2);
        bytes[] memory forOther = _voidSigsFor(address(otherRegistry), machine, deadline, 2);

        vm.expectRevert(AttestorQuorumEvidence.InvalidEndorsement.selector);
        quorum.voidDevice(address(otherRegistry), machine, deadline, forWorkers);
        assertFalse(otherRegistry.deviceVoided(address(quorum), machine));

        vm.expectRevert(AttestorQuorumEvidence.InvalidEndorsement.selector);
        quorum.voidDevice(address(workers), machine, deadline, forOther);
        assertFalse(workers.deviceVoided(address(quorum), machine));

        // Stale partial-quorum scenario: attestor 0 signs before deadline, not enough on its own.
        bytes[] memory partialSig = _voidSigsFor(address(workers), machine, deadline, 1);
        vm.expectRevert(AttestorQuorumEvidence.QuorumNotMet.selector);
        quorum.voidDevice(address(workers), machine, deadline, partialSig);

        // Once the deadline passes, even a full quorum over that deadline reverts with SignatureExpired.
        vm.warp(deadline + 1);
        vm.expectRevert(AttestorQuorumEvidence.SignatureExpired.selector);
        quorum.voidDevice(address(workers), machine, deadline, forWorkers);
        vm.expectRevert(AttestorQuorumEvidence.SignatureExpired.selector);
        quorum.voidDevice(address(otherRegistry), machine, deadline, forOther);
        assertTrue(workers.isLive(mac, seller, 2), "expired void left machine untouched");

        // A fresh signature submitted at the exact deadline second still succeeds.
        uint256 exactDeadline = vm.getBlockTimestamp();
        bytes[] memory fresh = _voidSigsFor(address(workers), machine, exactDeadline, 2);
        quorum.voidDevice(address(workers), machine, exactDeadline, fresh);
        assertTrue(workers.deviceVoided(address(quorum), machine));
        assertFalse(otherRegistry.deviceVoided(address(quorum), machine));
    }

    function test_voidingAMachineCannotBeOutrunByRegisteringAgain() public {
        // A seller that operates its own compromised machine sees the void coming and registers the machine
        // again first, on fresh evidence and under a second worker key as well.
        bytes32 machine = keccak256("a machine with a leaked device key");
        _register(CUDA_PK, seller, address(quorum), _quorumEvidenceOn(machine, cuda, seller, CUDA, 2));
        (uint256 voidDeadline, bytes[] memory sigs) = _voidSigs(machine, 2);

        _register(CUDA_PK, seller, address(quorum), _quorumEvidenceOn(machine, cuda, seller, CUDA, 2));
        _register(SPARK_PK, seller, address(quorum), _quorumEvidenceOn(machine, spark, seller, CUDA, 2));
        assertTrue(workers.isLive(cuda, seller, 2));
        assertTrue(workers.isLive(spark, seller, 2));

        // One call voids the machine under every worker and every registration, old and new.
        quorum.voidDevice(address(workers), machine, voidDeadline, sigs);
        assertFalse(workers.isLive(cuda, seller, 1));
        assertFalse(workers.isLive(spark, seller, 1));

        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory again = _quorumEvidenceOn(machine, cuda, seller, CUDA, 2);
        bytes memory workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(quorum), again, deadline));
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.DeviceWasVoided.selector);
        workers.register(cuda, seller, address(quorum), again, deadline, workerSig, "");
    }

    function test_onlyAVerifierVoidsAndOnlyWhatItVouchedFor() public {
        _registerAllThree(seller);

        // Nobody but a verifier this contract knows can void, and never the machine that is no machine.
        vm.prank(relayer);
        vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
        workers.voidDevice(_deviceId(mac));
        vm.prank(address(quorum));
        vm.expectRevert(AntseedWorkers.InvalidDevice.selector);
        workers.voidDevice(bytes32(0));

        // A verifier voids only its own word: the same machine id under another verifier is another matter.
        vm.prank(address(zk));
        workers.voidDevice(_deviceId(mac));
        assertTrue(workers.isLive(mac, seller, 2), "the quorum vouched for this one, not the proof verifier");
        assertFalse(workers.deviceVoided(address(quorum), _deviceId(mac)));
        assertFalse(workers.machineVoided(address(quorum), _deviceId(mac)));
    }

    function test_aReplacementVerifierStartsWithItsPredecessorsVoidedMachines() public {
        // The proof verifier vouches for two machines and voids one. Then a new deployment replaces it.
        _register(CUDA_PK, seller, address(zk), _zkEvidence(cuda, seller, CUDA));
        _register(MAC_PK, seller, address(zk), _zkEvidence(mac, seller, MAC));
        zk.voidDevice(address(workers), _deviceId(cuda));
        ZkQuoteEvidence successor = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        successor.setProgram(QUOTE_PROGRAM, 3, QUOTE_ROOTS);

        // Before the owner approves it, it can record nothing: nobody plants a void and hands the verifier over.
        vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
        successor.voidDevice(address(workers), _deviceId(spark));

        // Only the owner names a predecessor, only one this contract knows, and only for a new verifier.
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        workers.approveSuccessor(address(successor), 3, address(zk), 1);
        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.approveSuccessor(address(successor), 3, address(0xE0A), 0);
        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.approveSuccessor(address(successor), 3, address(0), 0);
        vm.expectRevert(AntseedWorkers.InvalidVerifierStatus.selector);
        workers.approveSuccessor(address(zk), 3, address(quorum), 0);

        // The owner has read one voided machine. Whoever holds the old verifier's keys slips a second void in
        // ahead of the approval. The replacement does not take it over: the owner states how many it read,
        // and it cannot state more than there are.
        bytes32 planted = keccak256("a machine voided while the approval was on its way");
        zk.voidDevice(address(workers), planted);
        vm.expectRevert(AntseedWorkers.InvalidInheritance.selector);
        workers.approveSuccessor(address(successor), 3, address(zk), 3);
        vm.expectEmit(true, true, true, true, address(workers));
        emit AntseedWorkers.VerifierReplaces(address(successor), address(zk), 1);
        workers.approveSuccessor(address(successor), 3, address(zk), 1);
        assertFalse(workers.machineVoided(address(successor), planted));
        workers.retireVerifier(address(zk));
        (,, address predecessor, uint32 inherited, uint32 voids) = workers.verifiers(address(successor));
        assertEq(predecessor, address(zk));
        assertEq(inherited, 1);
        assertEq(voids, 0);
        assertTrue(workers.machineVoided(address(successor), _deviceId(cuda)));
        assertFalse(workers.deviceVoided(address(successor), _deviceId(cuda)), "it starts with it, it did not void it");

        // The voided machine does not come back through the replacement. There was no moment when it could.
        bytes memory evidence = _zkEvidence(cuda, seller, CUDA);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(successor), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.DeviceWasVoided.selector);
        workers.register(cuda, seller, address(successor), evidence, deadline, workerSig, "");

        // From here on each verifier voids for itself. The old one voids a machine that the new one has
        // registered: whoever holds the old one's keys by now, that takes nothing from the new one's workers.
        _register(SPARK_PK, seller, address(successor), _zkEvidence(spark, seller, SPARK));
        zk.voidDevice(address(workers), _deviceId(spark));
        assertTrue(workers.deviceVoided(address(zk), _deviceId(spark)));
        assertFalse(workers.machineVoided(address(successor), _deviceId(spark)));
        assertTrue(workers.isLive(spark, seller, 3));

        // Nor the other way round: a void at the replacement leaves what the old one granted.
        successor.voidDevice(address(workers), _deviceId(mac));
        assertTrue(workers.machineVoided(address(successor), _deviceId(mac)));
        assertFalse(workers.machineVoided(address(zk), _deviceId(mac)));
        assertTrue(workers.isLive(mac, seller, 3));

        // A replacement of the replacement starts with what that one had: its own voids and what it started with.
        ZkQuoteEvidence third = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        workers.approveSuccessor(address(third), 3, address(successor), 1);
        assertFalse(workers.machineVoided(address(third), planted));
        assertTrue(workers.machineVoided(address(third), _deviceId(cuda)), "from two verifiers back");
        assertTrue(workers.machineVoided(address(third), _deviceId(mac)), "from one verifier back");
        assertFalse(workers.machineVoided(address(third), _deviceId(spark)), "voided at the first one too late");
        assertFalse(workers.machineVoided(address(quorum), _deviceId(cuda)), "a verifier outside the line");
        assertFalse(workers.machineVoided(address(third), bytes32(0)), "the machine that is no machine");

        // A verifier the owner has distrusted records nothing more. What it voided before stays as it was.
        workers.distrustVerifier(address(zk));
        vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
        zk.voidDevice(address(workers), keccak256("one more machine"));
        assertTrue(workers.machineVoided(address(successor), _deviceId(cuda)));
        assertTrue(workers.isLive(spark, seller, 3));
    }

    function _zkEvidenceOn(bytes32 deviceId, address worker, address operator, string memory label)
        internal
        view
        returns (bytes memory)
    {
        ZkQuoteEvidence.Journal memory journal = _journal(worker, operator, label);
        journal.deviceId = deviceId;
        return _zkEvidenceFrom(QUOTE_PROGRAM, journal);
    }

    function _assertTrustConsistent(address worker, AntseedWorkers.Receipt memory receipt) internal view {
        (bool found, bool periodTrusted, AntseedWorkers.Period memory period) = workers.periodAt(worker, receipt.servedAt);
        assertTrue(found, "period must exist at receipt time");
        (AntseedWorkers.VerifierStatus vStatus,,,,) = workers.verifiers(period.verifier);
        bool expectedTrusted = vStatus != AntseedWorkers.VerifierStatus.Distrusted
            && !workers.machineVoided(period.verifier, period.deviceId);
        uint8 expectedLevel = expectedTrusted ? period.level : 0;

        assertEq(periodTrusted, expectedTrusted, "periodAt trusted matches !machineVoided");
        (address op, uint8 statusLevel,) = workers.statusAt(worker, receipt.servedAt);
        assertEq(op, seller);
        assertEq(statusLevel, expectedLevel, "statusAt level matches !machineVoided");
        assertEq(workers.isLive(worker, seller, period.level), expectedTrusted, "isLive matches !machineVoided");
        (uint8 devLevel,,,,) = workers.deviceBehind(receipt);
        assertEq(devLevel, expectedLevel, "deviceBehind level matches !machineVoided");
    }

    function test_multiHopSuccessorTrustMatchesMachineVoidedAcrossAllTransitions() public {
        bytes32 channelId = _reserve(keccak256("multi-hop"));
        uint256 w4Pk = 0x4004;
        uint256 w5Pk = 0x5005;
        uint256 w6Pk = 0x6006;
        address w4 = vm.addr(w4Pk);
        address w5 = vm.addr(w5Pk);
        address w6 = vm.addr(w6Pk);

        bytes32 mA = keccak256("hop-machine-A");
        bytes32 mB = keccak256("hop-machine-B");
        bytes32 mC = keccak256("hop-machine-C");
        bytes32 mD = keccak256("hop-machine-D");
        bytes32 mE = keccak256("hop-machine-E");
        bytes32 mLate1 = keccak256("hop-machine-late-1");

        // Hop 1 (zk): registers mac on mA and cuda on mB, then voids mA (#1) and mLate1 (#2).
        _register(MAC_PK, seller, address(zk), _zkEvidenceOn(mA, mac, seller, MAC));
        _register(CUDA_PK, seller, address(zk), _zkEvidenceOn(mB, cuda, seller, CUDA));
        AntseedWorkers.Receipt[] memory rHop1 = _serve(channelId, _one(mac));
        AntseedWorkers.Receipt memory recMac = rHop1[0];
        AntseedWorkers.Receipt memory recCuda = _serve(channelId, _one(cuda))[0];

        zk.voidDevice(address(workers), mA); // void #1
        zk.voidDevice(address(workers), mLate1); // void #2
        _assertTrustConsistent(mac, recMac);
        _assertTrustConsistent(cuda, recCuda);

        // Hop 2 (v2): inherits only void #1 (mA), not #2 (mLate1).
        ZkQuoteEvidence v2 = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        v2.setProgram(QUOTE_PROGRAM, 3, QUOTE_ROOTS);
        workers.approveSuccessor(address(v2), 3, address(zk), 1);

        // mA is inherited-voided and cannot register on v2; mLate1 (> inherited) and mC can.
        {
            bytes memory blocked = _zkEvidenceOn(mA, spark, seller, SPARK);
            uint256 deadline = vm.getBlockTimestamp() + 1 hours;
            bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(v2), blocked, deadline));
            vm.prank(seller);
            vm.expectRevert(AntseedWorkers.DeviceWasVoided.selector);
            workers.register(spark, seller, address(v2), blocked, deadline, workerSig, "");
        }
        _register(SPARK_PK, seller, address(v2), _zkEvidenceOn(mLate1, spark, seller, SPARK));
        _register(w4Pk, seller, address(v2), _zkEvidenceOn(mC, w4, seller, CUDA));
        AntseedWorkers.Receipt memory recSpark = _serve(channelId, _one(spark))[0];
        AntseedWorkers.Receipt memory recW4 = _serve(channelId, _one(w4))[0];

        // Predecessor (zk) voids mC after v2 was approved (#3 > inherited 1): must NOT affect v2's w4.
        zk.voidDevice(address(workers), mC);
        assertFalse(workers.machineVoided(address(v2), mC));
        _assertTrustConsistent(mac, recMac);
        _assertTrustConsistent(cuda, recCuda);
        _assertTrustConsistent(spark, recSpark);
        _assertTrustConsistent(w4, recW4);

        // v2 voids mD (#1) and mC (#2): w4 loses trust on v2; cuda on zk is unaffected.
        v2.voidDevice(address(workers), mD); // void #1
        v2.voidDevice(address(workers), mC); // void #2
        _assertTrustConsistent(mac, recMac);
        _assertTrustConsistent(cuda, recCuda);
        _assertTrustConsistent(spark, recSpark);
        _assertTrustConsistent(w4, recW4);

        // Hop 3 (v3): inherits 1 void from v2 (mD) plus what v2 inherited from zk (mA), not v2's void #2 (mC).
        ZkQuoteEvidence v3 = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        v3.setProgram(QUOTE_PROGRAM, 3, QUOTE_ROOTS);
        workers.approveSuccessor(address(v3), 3, address(v2), 1);
        assertTrue(workers.machineVoided(address(v3), mA));
        assertTrue(workers.machineVoided(address(v3), mD));
        assertFalse(workers.machineVoided(address(v3), mC));

        _register(w5Pk, seller, address(v3), _zkEvidenceOn(mC, w5, seller, CUDA));
        AntseedWorkers.Receipt memory recW5 = _serve(channelId, _one(w5))[0];

        // Hop 4 (v4): inherits 0 of v3's own voids, still inheriting mD (from v2) and mA (from zk).
        ZkQuoteEvidence v4 = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        v4.setProgram(QUOTE_PROGRAM, 3, QUOTE_ROOTS);
        workers.approveSuccessor(address(v4), 3, address(v3), 0);
        assertTrue(workers.machineVoided(address(v4), mA));
        assertTrue(workers.machineVoided(address(v4), mD));
        assertFalse(workers.machineVoided(address(v4), mC));
        assertFalse(workers.machineVoided(address(v4), mLate1));

        _register(w6Pk, seller, address(v4), _zkEvidenceOn(mE, w6, seller, MAC));
        AntseedWorkers.Receipt memory recW6 = _serve(channelId, _one(w6))[0];

        // Check consistency across all 6 workers before and after v3 own void and predecessor distrusts.
        _assertTrustConsistent(mac, recMac);
        _assertTrustConsistent(cuda, recCuda);
        _assertTrustConsistent(spark, recSpark);
        _assertTrustConsistent(w4, recW4);
        _assertTrustConsistent(w5, recW5);
        _assertTrustConsistent(w6, recW6);

        // Successor v3 voids mC itself: w5 loses trust, w6 on v4 (which inherited 0 from v3) stays trusted.
        v3.voidDevice(address(workers), mC);
        _assertTrustConsistent(w5, recW5);
        _assertTrustConsistent(w6, recW6);
        assertTrue(workers.isLive(w6, seller, 3));

        // Predecessor distrusts: distrusting zk drops cuda (on zk), never drops spark (on v2) or w6 (on v4).
        workers.distrustVerifier(address(zk));
        _assertTrustConsistent(mac, recMac);
        _assertTrustConsistent(cuda, recCuda);
        _assertTrustConsistent(spark, recSpark);
        _assertTrustConsistent(w4, recW4);
        _assertTrustConsistent(w5, recW5);
        _assertTrustConsistent(w6, recW6);
        assertFalse(workers.isLive(cuda, seller, 1));
        assertTrue(workers.isLive(spark, seller, 3));
        assertTrue(workers.isLive(w6, seller, 3));

        // Distrusting v2 drops spark (on v2), leaves w6 (on v4) untouched.
        workers.distrustVerifier(address(v2));
        _assertTrustConsistent(spark, recSpark);
        _assertTrustConsistent(w4, recW4);
        _assertTrustConsistent(w5, recW5);
        _assertTrustConsistent(w6, recW6);
        assertFalse(workers.isLive(spark, seller, 1));
        assertTrue(workers.isLive(w6, seller, 3));
    }

    function _machine(uint256 number) internal pure returns (bytes32) {
        return keccak256(abi.encode("machine", number));
    }

    /// @dev A replacement starts out with exactly the first so-many machines its predecessor had voided, as
    ///      the owner states, and with what that one had started out with. Nothing a verifier does afterwards
    ///      reaches another verifier, and a distrusted one records nothing more.
    function testFuzz_voidsFollowTheLineOfReplacementsExactly(uint8[24] memory moves, uint8[24] memory picks) public {
        address[6] memory line;
        uint256[6][6] memory order; // order[v][m]: machine m was the n-th that verifier v voided, 0 if it did not
        uint256[6] memory voidsOf; // how many machines verifier v has voided itself
        bool[6][6] memory started; // started[v][m]: verifier v started out with machine m voided
        bool[6] memory distrusted;
        line[0] = address(new SelfStatedEvidence());
        workers.approveVerifier(line[0], 3);
        uint256 count = 1;

        for (uint256 step = 0; step < moves.length; ++step) {
            uint256 kind = moves[step] % 8;
            uint256 v = picks[step] % count;
            uint256 m = (picks[step] / 8) % 6;
            if (kind <= 4) {
                vm.startPrank(line[v]);
                if (distrusted[v]) {
                    vm.expectRevert(AntseedWorkers.VerifierNotApproved.selector);
                    workers.voidDevice(_machine(m));
                } else {
                    workers.voidDevice(_machine(m));
                    if (order[v][m] == 0) order[v][m] = ++voidsOf[v];
                }
                vm.stopPrank();
            } else if (kind <= 6) {
                if (count < 6) {
                    // The owner takes over the first `take` of them: anything from none to all, never more.
                    uint256 take = (moves[step] / 8) % (voidsOf[v] + 1);
                    line[count] = address(new SelfStatedEvidence());
                    vm.expectRevert(AntseedWorkers.InvalidInheritance.selector);
                    workers.approveSuccessor(line[count], 3, line[v], uint32(voidsOf[v] + 1));
                    workers.approveSuccessor(line[count], 3, line[v], uint32(take));
                    for (uint256 k = 0; k < 6; ++k) {
                        started[count][k] = (order[v][k] != 0 && order[v][k] <= take) || started[v][k];
                    }
                    ++count;
                }
            } else if (!distrusted[v]) {
                workers.distrustVerifier(line[v]);
                distrusted[v] = true;
            }

            for (uint256 a = 0; a < count; ++a) {
                for (uint256 k = 0; k < 6; ++k) {
                    bool own = order[a][k] != 0;
                    assertEq(workers.machineVoided(line[a], _machine(k)), own || started[a][k], "void for it");
                    assertEq(workers.deviceVoided(line[a], _machine(k)), own, "voided by it");
                }
            }
        }
    }

    function test_fromLevelTwoTheEvidenceMustNameTheMachine() public {
        // Endorsed by the quorum at level 2, but for no machine in particular: nothing could ever void it.
        _expectQuorumRejects(_quorumEvidenceOn(bytes32(0), mac, seller, MAC, 2), AntseedWorkers.InvalidDevice.selector);

        // At level 1 a machine id is optional.
        _register(MAC_PK, seller, address(quorum), _quorumEvidenceOn(bytes32(0), mac, seller, MAC, 1));
        assertTrue(workers.isLive(mac, seller, 1));
    }

    function test_levelThreeRequiresNonZeroMeasurement() public {
        // Level 3 via ZkQuoteEvidence with zero measurement reverts.
        ZkQuoteEvidence.Journal memory journal = _journal(cuda, seller, CUDA);
        journal.measurement = bytes32(0);
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), AntseedWorkers.InvalidMeasurement.selector);

        // Level 3 via a level-3-approved AttestorQuorumEvidence with zero measurement also reverts.
        address[] memory attestors = new address[](3);
        for (uint256 i = 0; i < 3; ++i) {
            attestors[i] = vm.addr(attestorPks[i]);
        }
        AttestorQuorumEvidence quorumL3 = new AttestorQuorumEvidence(attestors, 2);
        workers.approveVerifier(address(quorumL3), 3);

        bytes32 digestL3 = _endorsementDigestFull(
            _deviceId(mac), bytes32(0), quorumL3, address(workers), mac, seller, MAC, 3, _until(), keccak256("report")
        );
        bytes[] memory sigs = new bytes[](2);
        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digestL3), _sig(attestorPks[1], digestL3));
        bytes memory evL3 = abi.encode(_labelHash(MAC), bytes32(0), _deviceId(mac), uint8(3), _until(), keccak256("report"), sigs);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(MAC_PK, _registerDigest(mac, seller, address(quorumL3), evL3, deadline));
        vm.prank(seller);
        vm.expectRevert(AntseedWorkers.InvalidMeasurement.selector);
        workers.register(mac, seller, address(quorumL3), evL3, deadline, workerSig, "");

        // Level 2 with zero measurement is allowed (only level 3 requires measured software).
        bytes32 digestL2 = _endorsementDigestFull(
            _deviceId(mac), bytes32(0), quorum, address(workers), mac, seller, MAC, 2, _until(), keccak256("report")
        );
        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digestL2), _sig(attestorPks[1], digestL2));
        bytes memory evL2 = abi.encode(_labelHash(MAC), bytes32(0), _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs);
        _register(MAC_PK, seller, address(quorum), evL2);
        assertTrue(workers.isLive(mac, seller, 2));
    }

    function test_quorum_neverOneAttestorAlone() public {
        vm.expectRevert(AttestorQuorumEvidence.InvalidThreshold.selector);
        quorum.setThreshold(1);
        vm.expectRevert(AttestorQuorumEvidence.InvalidThreshold.selector);
        quorum.setThreshold(4);

        address[] memory two = new address[](2);
        (two[0], two[1]) = (vm.addr(attestorPks[0]), vm.addr(attestorPks[1]));
        vm.expectRevert(AttestorQuorumEvidence.InvalidThreshold.selector);
        new AttestorQuorumEvidence(two, 1);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        quorum.setThreshold(3);

        // Every listed attestor may be required. Two of the three are then not enough, and all three are.
        quorum.setThreshold(3);
        assertEq(quorum.threshold(), 3);
        _expectQuorumRejects(_quorumEvidence(mac, seller, MAC, 2), AttestorQuorumEvidence.QuorumNotMet.selector);
        bytes memory byAllThree =
            _quorumEvidenceAt(address(workers), mac, seller, MAC, 2, _until(), keccak256("report"), 3);
        _register(MAC_PK, seller, address(quorum), byAllThree);
        assertTrue(workers.isLive(mac, seller, 2));
    }

    // ═══ zero-knowledge quote ═══════════════════════════════════════════════════

    function _expectZkRejects(bytes memory evidence, bytes4 reason) internal {
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(zk), evidence, deadline));
        vm.prank(seller);
        vm.expectRevert(reason);
        workers.register(cuda, seller, address(zk), evidence, deadline, workerSig, "");
    }

    function test_zk_proofIsOnlyGoodForItsWorkerOperatorRegistryAndChain() public {
        ZkQuoteEvidence.Journal memory journal = _journal(mac, seller, CUDA);
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), ZkQuoteEvidence.JournalMismatch.selector);

        journal = _journal(cuda, seller2, CUDA);
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), ZkQuoteEvidence.JournalMismatch.selector);

        // Bound to another registry, or to another chain.
        journal = _journal(cuda, seller, CUDA);
        journal.binding = _bindingAt(address(0xDEAD), cuda, seller);
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), ZkQuoteEvidence.JournalMismatch.selector);

        journal.binding = keccak256(
            abi.encode(workers.BINDING_TYPEHASH(), block.chainid + 1, address(workers), cuda, seller, workers.periodCount(cuda))
        );
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), ZkQuoteEvidence.JournalMismatch.selector);

        // Verified against other root certificates than the ones listed for the program.
        journal = _journal(cuda, seller, CUDA);
        journal.trustRoot = keccak256("made-up roots");
        _expectZkRejects(_zkEvidenceFrom(QUOTE_PROGRAM, journal), ZkQuoteEvidence.JournalMismatch.selector);
    }

    function test_zk_unlistedProgramOrBadProofRejected() public {
        bytes32 other = keccak256("another program");
        _expectZkRejects(_zkEvidenceFrom(other, _journal(cuda, seller, CUDA)), ZkQuoteEvidence.ProgramNotListed.selector);

        // A proof for one set of public values does not carry over to another.
        bytes memory honest = abi.encode(_journal(cuda, seller, CUDA));
        ZkQuoteEvidence.Journal memory edited = _journal(cuda, seller, CUDA);
        edited.validUntil = type(uint48).max;
        bytes memory evidence = abi.encode(QUOTE_PROGRAM, abi.encode(edited), sp1.proofFor(QUOTE_PROGRAM, honest));
        _expectZkRejects(evidence, MockSP1Verifier.InvalidProof.selector);

        zk.setProgram(QUOTE_PROGRAM, 0, bytes32(0));
        _expectZkRejects(_zkEvidence(cuda, seller, CUDA), ZkQuoteEvidence.ProgramNotListed.selector);
    }

    function test_zk_setProgram_enforcesMaxLevelAndClearsTrustRootOnDelist() public {
        assertEq(zk.MAX_LEVEL(), 3);

        vm.expectRevert(ZkQuoteEvidence.InvalidProgram.selector);
        zk.setProgram(bytes32(0), 1, QUOTE_ROOTS);
        vm.expectRevert(ZkQuoteEvidence.InvalidProgram.selector);
        zk.setProgram(QUOTE_PROGRAM, 1, bytes32(0));
        vm.expectRevert(ZkQuoteEvidence.InvalidProgram.selector);
        zk.setProgram(QUOTE_PROGRAM, 4, QUOTE_ROOTS);
        vm.expectRevert(ZkQuoteEvidence.InvalidProgram.selector);
        zk.setProgram(QUOTE_PROGRAM, type(uint8).max, QUOTE_ROOTS);

        // Delisting (level 0) clears trustRoot to zero in storage and in the emitted event even if non-zero passed.
        vm.expectEmit(true, true, true, true, address(zk));
        emit ZkQuoteEvidence.ProgramSet(QUOTE_PROGRAM, 0, bytes32(0));
        zk.setProgram(QUOTE_PROGRAM, 0, keccak256("stale-root-must-be-cleared"));

        (uint8 storedLevel, bytes32 storedRoot) = zk.programs(QUOTE_PROGRAM);
        assertEq(storedLevel, 0);
        assertEq(storedRoot, bytes32(0));
    }

    function test_zk_refusesAnUnexpectedProofVerifier() public {
        bytes32 release = sp1.VERIFIER_HASH();
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(sp1), keccak256("another release"));
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(0xE0A), release);
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(0), release);

        // Zero expectedVerifierHash is rejected even when a contract returns bytes32(0).
        ZeroHashSP1Verifier zeroHash = new ZeroHashSP1Verifier();
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(zeroHash), bytes32(0));

        // A contract that does not implement VERIFIER_HASH (such as SP1VerifierGateway) or returns wrong length
        // reverts cleanly with InvalidVerifier.
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(selfStated), release);
        ShortReturnSP1Verifier shortRet = new ShortReturnSP1Verifier();
        vm.expectRevert(ZkQuoteEvidence.InvalidVerifier.selector);
        new ZkQuoteEvidence(address(shortRet), release);
    }

    function test_zk_oneMachineIsVoidedWithoutTouchingAnyOtherWorker() public {
        uint48 t0 = uint48(vm.getBlockTimestamp());
        _register(CUDA_PK, seller, address(zk), _zkEvidence(cuda, seller, CUDA));
        _register(SPARK_PK, seller, address(zk), _zkEvidence(spark, seller, SPARK));
        vm.warp(t0 + 1 days);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        zk.voidDevice(address(workers), _deviceId(cuda));

        zk.voidDevice(address(workers), _deviceId(cuda));
        assertFalse(workers.isLive(cuda, seller, 1));
        assertFalse(workers.wasLiveAt(cuda, seller, 1, t0));
        assertTrue(workers.isLive(spark, seller, 3), "the other worker of this verifier is untouched");

        // A fresh quote from the same machine, proven for the next registration, is refused.
        _expectZkRejects(_zkEvidence(cuda, seller, CUDA), AntseedWorkers.DeviceWasVoided.selector);
    }

    // ═══ evidence is single-use and cannot be edited ════════════════════════════

    function test_evidenceIsGoodForOneRegistrationOnly() public {
        // The machine proved itself for its first registration. After the seller drops it, the same evidence,
        // freshly signed by the worker, does not bring it back: it has to prove itself again.
        bytes memory endorsed = _quorumEvidence(mac, seller, MAC, 2);
        _register(MAC_PK, seller, address(quorum), endorsed);
        vm.prank(seller);
        workers.revoke(mac);
        _expectQuorumRejects(endorsed, AttestorQuorumEvidence.InvalidEndorsement.selector);
        _register(MAC_PK, seller, address(quorum), _quorumEvidenceAt(address(workers), mac, seller, MAC, 2, _until(), keccak256("report 2"), 2));

        bytes memory proven = _zkEvidence(cuda, seller, CUDA);
        _register(CUDA_PK, seller, address(zk), proven);
        _expectZkRejects(proven, ZkQuoteEvidence.JournalMismatch.selector);
        _register(CUDA_PK, seller, address(zk), _zkEvidence(cuda, seller, CUDA));
    }

    function test_endorsedSoftwareCannotBeEdited() public {
        bytes32 digest = _endorsementDigest(quorum, address(workers), mac, seller, MAC, 2, _until(), keccak256("report"));
        bytes[] memory sigs = new bytes[](2);
        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digest), _sig(attestorPks[1], digest));
        _expectQuorumRejects(
            abi.encode(_labelHash(MAC), IMAGE, _deviceId(mac), uint8(2), _until(), keccak256("report"), sigs),
            AttestorQuorumEvidence.InvalidEndorsement.selector
        );

        // A proof's stated software is part of what was proven.
        ZkQuoteEvidence.Journal memory honest = _journal(cuda, seller, CUDA);
        ZkQuoteEvidence.Journal memory edited = _journal(cuda, seller, CUDA);
        edited.measurement = APP;
        _expectZkRejects(
            abi.encode(QUOTE_PROGRAM, abi.encode(edited), sp1.proofFor(QUOTE_PROGRAM, abi.encode(honest))),
            MockSP1Verifier.InvalidProof.selector
        );
    }

    // ═══ fuzz ═══════════════════════════════════════════════════════════════════

    function testFuzz_anyChangedRegistrationFieldBreaksTheSignature(uint8 field, uint64 noise) public {
        vm.assume(noise != 0);
        bytes memory evidence = _selfEvidence(SPARK, _until());
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));

        address operator = seller;
        address verifier = address(selfStated);
        uint8 which = field % 4;
        if (which == 0) operator = address(uint160(seller) ^ noise);
        if (which == 1) {
            // Another approved verifier: the signature named the first one.
            verifier = address(new SelfStatedEvidence());
            workers.approveVerifier(verifier, 1);
        }
        if (which == 2) evidence = _selfEvidence(SPARK, _until() + uint48(noise % 1000) + 1);
        if (which == 3) deadline += noise;

        vm.prank(operator);
        vm.expectRevert(AntseedWorkers.InvalidWorkerSignature.selector);
        workers.register(spark, operator, verifier, evidence, deadline, workerSig, "");
    }

    function _assertStatusMatchesPlainScan(address worker, uint48 at) internal view {
        address expectedOperator;
        uint8 expectedLevel;
        uint256 count = workers.periodCount(worker);
        for (uint256 i = 0; i < count; ++i) {
            AntseedWorkers.Period memory period = workers.periodOf(worker, i);
            if (period.from <= at && at < period.until && at <= vm.getBlockTimestamp()) {
                (expectedOperator, expectedLevel) = (period.operator, period.level);
            }
        }
        (address gotOperator, uint8 gotLevel,) = workers.statusAt(worker, at);
        assertEq(gotOperator, expectedOperator);
        assertEq(gotLevel, expectedLevel);
    }

    /// @notice The binary search over a worker's history agrees with a plain scan, at any moment,
    ///         including zero-second deltas that create same-second empty `[T, T)` intervals.
    function testFuzz_statusAtAgreesWithAPlainScan(uint8[8] memory actions, uint8[8] memory deltas, uint32 probe) public {
        uint48 start = uint48(vm.getBlockTimestamp());
        for (uint256 i = 0; i < actions.length; ++i) {
            uint256 delta = deltas[i] % 4 == 0 ? 0 : uint256(deltas[i]) * 1 days;
            vm.warp(vm.getBlockTimestamp() + delta);
            uint8 action = actions[i] % 4;
            (, uint8 liveLevel,) = workers.status(mac);
            if (action == 0 && liveLevel != 0) {
                (address operator,,) = workers.status(mac);
                vm.prank(operator);
                workers.revoke(mac);
            } else if (action == 1) {
                _register(MAC_PK, seller2, address(quorum), _quorumEvidence(mac, seller2, MAC, 2));
            } else {
                _register(MAC_PK, seller, address(selfStated), _selfEvidence(MAC, _until()));
            }
        }

        uint256 count = workers.periodCount(mac);
        for (uint256 i = 0; i < count; ++i) {
            AntseedWorkers.Period memory period = workers.periodOf(mac, i);
            if (i != 0) assertLe(workers.periodOf(mac, i - 1).until, period.from, "periods never overlap");
            _assertStatusMatchesPlainScan(mac, period.from);
            if (period.until <= vm.getBlockTimestamp()) _assertStatusMatchesPlainScan(mac, period.until);
        }

        uint48 at = start + uint48(bound(probe, 0, 2500 days));
        _assertStatusMatchesPlainScan(mac, at);

        // Nothing is known about the future, even for a registration that stands now.
        (, uint8 futureLevel,) = workers.statusAt(mac, uint48(vm.getBlockTimestamp()) + 1);
        assertEq(futureLevel, 0);
    }

    // ═══ cost ═══════════════════════════════════════════════════════════════════

    function test_gas_registerEachKindOfEvidence() public {
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory evidence = _selfEvidence(SPARK, _until());
        bytes memory workerSig = _sig(SPARK_PK, _registerDigest(spark, seller, address(selfStated), evidence, deadline));
        vm.prank(seller);
        uint256 before = gasleft();
        workers.register(spark, seller, address(selfStated), evidence, deadline, workerSig, "");
        emit log_named_uint("register gas, self-stated", before - gasleft());

        evidence = _quorumEvidence(mac, seller, MAC, 2);
        workerSig = _sig(MAC_PK, _registerDigest(mac, seller, address(quorum), evidence, deadline));
        vm.prank(seller);
        before = gasleft();
        workers.register(mac, seller, address(quorum), evidence, deadline, workerSig, "");
        emit log_named_uint("register gas, 2-of-3 attestors", before - gasleft());

        evidence = _zkEvidence(cuda, seller, CUDA);
        workerSig = _sig(CUDA_PK, _registerDigest(cuda, seller, address(zk), evidence, deadline));
        vm.prank(seller);
        before = gasleft();
        workers.register(cuda, seller, address(zk), evidence, deadline, workerSig, "");
        emit log_named_uint("register gas, proof (mock verifier, excludes the real proof check)", before - gasleft());
    }
}
