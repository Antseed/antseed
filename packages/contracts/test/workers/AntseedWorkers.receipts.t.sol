// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AntseedChannels} from "../../payments/AntseedChannels.sol";
import {AntseedColonyPool} from "../../staking/AntseedColonyPool.sol";
import {IAntseedStats} from "../../interfaces/IAntseedStats.sol";
import {AntseedWorkers} from "../../workers/AntseedWorkers.sol";
import {SelfStatedEvidence} from "../../workers/SelfStatedEvidence.sol";
import {WorkerTailEntry, WorkerTailHelper} from "../helpers/WorkerTailHelper.sol";
import {WorkersFixture, PoolSeller} from "./WorkersFixture.sol";

/**
 * @notice The three questions about one inference, asked of AntseedChannels: did the buyer and the worker
 *         both sign it, was it paid, and what had the worker proved about its machine.
 */
contract AntseedWorkersReceiptsTest is WorkersFixture {
    /// @dev Per-service totals of SpendingAuth metadata v5/v6 (matches AntseedStats.t.sol and @antseed/protocol).
    struct ServiceTotalV5 {
        bytes32 serviceId;
        uint256 cumulativeAmount;
        uint256 cumulativeInputTokens;
        uint256 cumulativeCachedInputTokens;
        uint256 cumulativeOutputTokens;
        uint256 cumulativeRequestCount;
        uint256 cumulativeOutputImages;
        uint256 cumulativeVideoGenerations;
        uint256 cumulativeVideoSeconds;
        uint256 cumulativeInputCharacters;
    }

    /// @dev The channel state after the first `count` receipts, signed by the buyer as it signs today.
    function _state(bytes32 id, AntseedWorkers.Receipt[] memory receipts, uint256 count)
        internal
        view
        returns (bytes memory metadata, uint256 cumulative, bytes memory buyerSig)
    {
        metadata = _metadata(count, _root(receipts, count));
        cumulative = receipts[count - 1].cumulativeAmount;
        buyerSig = _sig(BUYER_PK, _spendingDigest(id, cumulative, metadata));
    }

    /// @dev Canonical ascending Colony Pool worker-attribution tail for the three fixture workers.
    function _threeWorkerTail(bytes32 magic) internal view returns (bytes memory) {
        WorkerTailEntry[] memory entries = new WorkerTailEntry[](3);
        entries[0] = WorkerTailEntry(mac, 1000);
        entries[1] = WorkerTailEntry(cuda, 2000);
        entries[2] = WorkerTailEntry(spark, 3000);
        for (uint256 i = 0; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (entries[j].worker < entries[i].worker) {
                    (entries[i], entries[j]) = (entries[j], entries[i]);
                }
            }
        }
        return WorkerTailHelper.encodeWorkerTail(entries, magic);
    }

    // ═══ three machines, one channel, one contract ══════════════════════════════

    function test_threeKindsOfMachineServeOneChannel() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        uint256[3] memory workerPks = [MAC_PK, CUDA_PK, SPARK_PK];

        // Each machine signs the receipt for its inference. The buyer signs the channel state that holds it.
        bytes memory metadata;
        uint256 cumulative;
        bytes memory buyerSig;
        for (uint256 i = 0; i < 3; ++i) {
            (metadata, cumulative, buyerSig) = _state(id, receipts, i + 1);
            bytes32[] memory proof = _proof(receipts, i + 1, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            assertTrue(
                workers.inferenceSigned(metadata, cumulative, receipts[i], proof, buyerSig, workerSig),
                "signed by the buyer and the machine"
            );
        }
        // The latest signed state proves the earlier inferences too, before anything is settled.
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], _proof(receipts, 3, 1), buyerSig, macSig));

        // The seller settles the last state through the unchanged contract. That one hash pays for all three.
        vm.prank(seller);
        channels.settle(id, 6000, metadata, buyerSig);
        (,,, uint128 settled, bytes32 settledHash,,,,) = channels.channels(id);
        assertEq(settled, 6000);
        assertEq(settledHash, keccak256(metadata));

        uint8[3] memory levels = [2, 3, 1];
        string[3] memory labels = [MAC, CUDA, SPARK];
        bytes32[3] memory software = [APP, IMAGE, bytes32(0)];
        bytes32[3] memory machines = [_deviceId(mac), _deviceId(cuda), bytes32(0)];
        address[3] memory vouchedBy = [address(quorum), address(zk), address(selfStated)];
        for (uint256 i = 0; i < 3; ++i) {
            bytes32[] memory proof = _proof(receipts, 3, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            assertTrue(workers.inferenceSettled(metadata, receipts[i], proof, workerSig), "paid");
            (uint8 level, bytes32 class, bytes32 measured, bytes32 machine, address verifier) = workers.deviceBehind(receipts[i]);
            assertEq(level, levels[i]);
            assertEq(class, _labelHash(labels[i]));
            assertEq(measured, software[i]);
            assertEq(machine, machines[i]);
            assertEq(verifier, vouchedBy[i], "a buyer can apply its own list of verifiers");
        }

        IAntseedStats.BuyerMetadataStats memory counters = stats.getBuyerMetadataStats(sellerAgentId, buyer);
        assertEq(counters.totalInputTokens, 300);
        assertEq(counters.totalRequestCount, 3);
    }

    function test_poolSellerThatIsAContract() public {
        uint256 poolKey = 0x9001;
        PoolSeller pool = new PoolSeller(vm.addr(poolKey), channels);
        _stake(address(pool));

        // The machine registers for the pool with the pool's ERC-1271 consent.
        bytes memory evidence = _zkEvidence(cuda, address(pool), CUDA);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = _registerDigest(cuda, address(pool), address(zk), evidence, deadline);
        vm.prank(relayer);
        workers.register(cuda, address(pool), address(zk), evidence, deadline, _sig(CUDA_PK, digest), _sig(poolKey, digest));

        bytes32 salt = keccak256("pool");
        bytes32 id = channels.computeChannelId(buyer, address(pool), salt);
        pool.reserve(buyer, salt, RESERVE_AMT, deadline, _reserveSig(id, deadline));

        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(cuda));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory cudaSig = _receiptSig(CUDA_PK, receipts[0]);
        bytes memory poolKeySig = _receiptSig(poolKey, receipts[0]);

        // The pool cannot sign, and does not need to: its registered worker does.
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, cudaSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, poolKeySig));

        pool.settle(id, 1000, metadata, buyerSig);
        assertTrue(workers.inferenceSettled(metadata, receipts[0], proof, cudaSig));
        (uint8 level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 3);
    }

    function test_unregisteredSellerSignsForItself() public {
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(seller));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes memory sellerSig = _receiptSig(SELLER_PK, receipts[0]);

        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], _proof(receipts, 1, 1), buyerSig, sellerSig));
        (uint8 level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 0, "it proved nothing about its machine");

        // A seller that signs for itself cannot date a receipt ahead of time either, or get this second proven.
        for (uint48 ahead = 0; ahead < 2; ++ahead) {
            receipts[0].servedAt = uint48(vm.getBlockTimestamp()) + ahead;
            (metadata, cumulative, buyerSig) = _state(id, receipts, 1);
            sellerSig = _receiptSig(SELLER_PK, receipts[0]);
            assertFalse(
                workers.inferenceSigned(metadata, cumulative, receipts[0], _proof(receipts, 1, 1), buyerSig, sellerSig)
            );
        }
    }

    // ═══ who may sign ═══════════════════════════════════════════════════════════

    function test_inferenceSigned_rejectsEveryoneWhoIsNotTheSellersWorker() public {
        _registerAllThree(seller);
        _register(STRANGER_PK, seller2, address(selfStated), _selfEvidence(CUDA, _until()));
        bytes32 id = _reserve(keccak256("s1"));

        // A buyer and a key of its own cannot make up an inference on this seller's channel.
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(vm.addr(STRANGER_PK)));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory strangerSig = _receiptSig(STRANGER_PK, receipts[0]);
        assertFalse(
            workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, strangerSig),
            "registered, but for another seller"
        );

        // The seller's own worker, with the signatures in the wrong hands.
        receipts = _serve(id, _one(mac));
        (metadata, cumulative, buyerSig) = _state(id, receipts, 1);
        proof = _proof(receipts, 1, 1);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        bytes memory cudaSig = _receiptSig(CUDA_PK, receipts[0]);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, macSig, buyerSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, buyerSig));
        assertFalse(
            workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, cudaSig),
            "another worker of the same seller cannot sign for it"
        );
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, hex"1234"));
        assertFalse(
            workers.inferenceSigned(metadata, cumulative + 1, receipts[0], proof, buyerSig, macSig),
            "not the amount the buyer signed"
        );
        proof[0] = bytes32(uint256(1));
        assertFalse(
            workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig), "not in the signed history"
        );
    }

    function test_droppingAWorkerDoesNotUndoWhatItSigned() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(mac));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);

        // The seller drops the worker an hour later, perhaps because the buyer holds proof of a bad answer.
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        vm.prank(seller);
        workers.revoke(mac);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig), "the proof stands");

        // What the dropped key signs for a later time counts for nothing.
        AntseedWorkers.Receipt[] memory later = _serve(id, _one(mac));
        (metadata, cumulative, buyerSig) = _state(id, later, 1);
        proof = _proof(later, 1, 1);
        macSig = _receiptSig(MAC_PK, later[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, later[0], proof, buyerSig, macSig));
    }

    function test_laterLossOfTrustChangesTheDeviceAnswerNotTheProof() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 3);
        vm.prank(seller);
        channels.settle(id, 6000, metadata, buyerSig);
        vm.warp(vm.getBlockTimestamp() + 1 days);

        // The attestors void the Mac's machine, and the owner distrusts the proof verifier outright.
        (uint256 voidDeadline, bytes[] memory voidSigs) = _voidSigs(_deviceId(mac), 2);
        quorum.voidDevice(address(workers), _deviceId(mac), voidDeadline, voidSigs);
        workers.distrustVerifier(address(zk));

        uint256[3] memory workerPks = [MAC_PK, CUDA_PK, SPARK_PK];
        uint8[3] memory levels = [0, 0, 1];
        for (uint256 i = 0; i < 3; ++i) {
            bytes32[] memory proof = _proof(receipts, 3, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            // Who signed and what was paid are facts about signatures and consent. They stand.
            assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[i], proof, buyerSig, workerSig), "signed");
            assertTrue(workers.inferenceSettled(metadata, receipts[i], proof, workerSig), "paid");
            // What the machine had proved is what lost its backing.
            (uint8 level, bytes32 class, bytes32 measured, bytes32 machine, address verifier) = workers.deviceBehind(receipts[i]);
            assertEq(level, levels[i]);
            if (level == 0) {
                assertEq(class, bytes32(0));
                assertEq(measured, bytes32(0));
                assertEq(machine, bytes32(0));
                assertEq(verifier, address(0));
            }
        }
    }

    function test_aProofIsGivenOnlyOnceItCanNoLongerChange() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        uint256 served = vm.getBlockTimestamp();

        // Three inferences in one second. Within that second nothing is proven: a registration that ends now
        // ends for this second too.
        AntseedWorkers.Receipt[] memory receipts = _receipts(id, _three());
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 3);
        bytes32[][2] memory proofs = [_proof(receipts, 3, 1), _proof(receipts, 3, 2)];
        bytes[2] memory sigs = [_receiptSig(MAC_PK, receipts[0]), _receiptSig(CUDA_PK, receipts[1])];
        for (uint256 i = 0; i < 2; ++i) {
            assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[i], proofs[i], buyerSig, sigs[i]));
        }

        // The seller drops the Mac in that very second, and settles. The Mac's receipt was never proven and
        // never will be. The buyer's client learns that by waiting for the second to pass before it relies on it.
        vm.prank(seller);
        workers.revoke(mac);
        vm.prank(seller);
        channels.settle(id, 6000, metadata, buyerSig);
        for (uint256 i = 0; i < 2; ++i) {
            assertFalse(workers.inferenceSettled(metadata, receipts[i], proofs[i], sigs[i]));
        }

        vm.warp(served + 1);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proofs[0], buyerSig, sigs[0]));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proofs[0], sigs[0]));

        // The CUDA machine's receipt is proven now, and nothing the seller does from here on takes that back.
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[1], proofs[1], buyerSig, sigs[1]));
        assertTrue(workers.inferenceSettled(metadata, receipts[1], proofs[1], sigs[1]));
        vm.prank(seller);
        workers.revoke(cuda);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[1], proofs[1], buyerSig, sigs[1]));
        assertTrue(workers.inferenceSettled(metadata, receipts[1], proofs[1], sigs[1]));
        _register(CUDA_PK, seller2, address(selfStated), _selfEvidence(CUDA, _until()));
        vm.warp(served + 200 days);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[1], proofs[1], buyerSig, sigs[1]));
        assertTrue(workers.inferenceSettled(metadata, receipts[1], proofs[1], sigs[1]));
    }

    function test_receiptSignatureIsNotAPaymentAuthorization() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(mac));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        assertTrue(workers.receiptDigest(receipts[0]) != _spendingDigest(id, cumulative, metadata));

        // A SpendingAuth signed with the worker's key is not a receipt signature...
        bytes memory wrongKind = _sig(MAC_PK, _spendingDigest(id, cumulative, metadata));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, wrongKind));

        // ...and a receipt signed with the buyer's own key moves no money at the payment contract.
        bytes memory receiptByBuyer = _receiptSig(BUYER_PK, receipts[0]);
        vm.prank(seller);
        vm.expectRevert(AntseedChannels.InvalidSignature.selector);
        channels.settle(id, 1000, metadata, receiptByBuyer);
    }

    function test_receiptSignatureIsTypedDataOfThisContract() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(mac));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);

        // What the worker signs is standard typed data: this contract's domain and the receipt's struct hash.
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AntseedWorkers"),
                keccak256("1"),
                block.chainid,
                address(workers)
            )
        );
        bytes32 leaf = workers.leafOf(receipts[0]);
        assertEq(workers.domainSeparator(), domain);
        assertEq(workers.receiptDigest(receipts[0]), _typed(domain, leaf));

        // A signature over the bare receipt hash, or for another deployment of this contract, is refused.
        AntseedWorkers elsewhere = new AntseedWorkers(address(channels));
        bytes memory bare = _sig(MAC_PK, leaf);
        bytes memory forElsewhere = _sig(MAC_PK, elsewhere.receiptDigest(receipts[0]));
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, bare));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, forElsewhere));
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig));

        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, bare));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, forElsewhere));
        assertTrue(workers.inferenceSettled(metadata, receipts[0], proof, macSig));
    }

    function test_settledReceiptCannotNameAWorkerThatDidNotSignIt() public {
        _registerAllThree(seller);
        _register(STRANGER_PK, seller2, address(selfStated), _selfEvidence(CUDA, _until()));
        bytes32 id = _reserve(keccak256("s1"));

        // The seller serves on its self-stated machine and credits its measured one.
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(cuda));
        (bytes memory metadata,, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[0]);
        bytes memory sellerSig = _receiptSig(SELLER_PK, receipts[0]);
        bytes memory cudaSig = _receiptSig(CUDA_PK, receipts[0]);
        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, sparkSig));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, sellerSig));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, hex""));
        assertTrue(workers.inferenceSettled(metadata, receipts[0], proof, cudaSig), "only with the named worker's signature");

        // Naming another seller's worker proves nothing either, even with that worker's real signature.
        id = _reserve(keccak256("s2"));
        receipts = _serve(id, _one(vm.addr(STRANGER_PK)));
        (metadata,, buyerSig) = _state(id, receipts, 1);
        proof = _proof(receipts, 1, 1);
        bytes memory strangerSig = _receiptSig(STRANGER_PK, receipts[0]);
        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, strangerSig));
    }

    // ═══ what the payment contract committed to ═════════════════════════════════

    function test_sellerCannotSettleAHistoryTheBuyerDidNotSign() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        (,, bytes memory buyerSig) = _state(id, receipts, 3);

        // Same amount and counters, but inference 2 is credited to another machine.
        receipts[1].worker = spark;
        bytes memory swapped = _metadata(3, _root(receipts, 3));
        vm.prank(seller);
        vm.expectRevert(AntseedChannels.InvalidSignature.selector);
        channels.settle(id, 6000, swapped, buyerSig);
    }

    function test_unsettledOrForeignMetadataProvesNothing() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        (bytes memory metadata,, bytes memory buyerSig) = _state(id, receipts, 3);
        bytes32[] memory proof = _proof(receipts, 3, 3);
        bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[2]);

        assertFalse(workers.inferenceSettled(metadata, receipts[2], proof, sparkSig), "nothing settled yet");
        vm.prank(seller);
        channels.settle(id, 6000, metadata, buyerSig);
        assertTrue(workers.inferenceSettled(metadata, receipts[2], proof, sparkSig));

        // Other metadata than the settled one, and a proof for another place in the tree.
        assertFalse(workers.inferenceSettled(_metadata(3, _root(receipts, 2)), receipts[2], proof, sparkSig));
        assertFalse(workers.inferenceSettled(metadata, receipts[2], _proof(receipts, 3, 2), sparkSig));

        // A seller and its machine cannot make up a paid inference. Metadata that was not settled proves
        // nothing, even when the receipt, its tree and the machine's signature are all well formed.
        AntseedWorkers.Receipt[] memory invented = _serve(id, _one(spark));
        bytes memory inventedMetadata = _metadata(1, _root(invented, 1));
        bytes memory inventedSig = _receiptSig(SPARK_PK, invented[0]);
        assertFalse(workers.inferenceSettled(inventedMetadata, invented[0], _proof(invented, 1, 1), inventedSig));

        // Metadata without a receipt root (today's v5 shape) proves no inference.
        bytes memory v5 = abi.encode(uint256(5), uint256(1), uint256(1), uint256(1), uint256(0), uint256(0), uint256(0), uint256(0), new bytes32[](0));
        assertEq(workers.rootIn(v5), bytes32(0));
        assertEq(workers.rootIn(hex""), bytes32(0));

        // Nor does v5 metadata whose services array happens to put a non-zero word where v6 keeps its root.
        bytes32[] memory services = new bytes32[](1);
        services[0] = keccak256("service");
        v5 = abi.encode(uint256(5), uint256(1), uint256(1), uint256(1), uint256(0), uint256(0), uint256(0), uint256(0), services);
        assertEq(workers.rootIn(v5), bytes32(0));
    }

    function test_metadataWithAnEmptyRootProvesNoInference() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));

        // A malformed proof gives a zero root. Metadata whose root word is zero must not match it.
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(mac));
        receipts[0].index = 0;
        bytes memory metadata = _metadata(1, bytes32(0));
        bytes memory buyerSig = _sig(BUYER_PK, _spendingDigest(id, 1000, metadata));
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        assertEq(workers.rootIn(metadata), bytes32(0));
        assertFalse(workers.inferenceSigned(metadata, 1000, receipts[0], new bytes32[](32), buyerSig, macSig));
        assertFalse(workers.inferenceSigned(metadata, 1000, receipts[0], new bytes32[](0), buyerSig, macSig));

        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], new bytes32[](32), macSig));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], new bytes32[](0), macSig));

        // Metadata too short to hold a root reads as none.
        bytes memory short = new bytes(319);
        short[31] = 0x06;
        assertEq(workers.rootIn(short), bytes32(0));
    }

    function test_rootSurvivesAWorkerAttributionTail() public view {
        // Pool buyers append a worker block after the ABI encoding. The root is read from the head.
        bytes32 root = keccak256("root");
        bytes memory tail = abi.encodePacked(mac, uint128(4000), uint8(1), keccak256("antseed:worker-attribution:v1"));
        assertEq(workers.rootIn(abi.encodePacked(_metadata(3, root), tail)), root);
    }

    function test_realisticMetadataV6WithServicesAndWorkerAttributionTail() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("realistic-v6"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        bytes32 root = _root(receipts, 3);

        // Build full v6 ABI metadata with non-empty ServiceTotalV5[] (matching AntseedStats & @antseed/protocol).
        ServiceTotalV5[] memory services = new ServiceTotalV5[](2);
        services[0] = ServiceTotalV5({
            serviceId: keccak256("chat-model"),
            cumulativeAmount: 4000,
            cumulativeInputTokens: 900,
            cumulativeCachedInputTokens: 150,
            cumulativeOutputTokens: 2100,
            cumulativeRequestCount: 2,
            cumulativeOutputImages: 1,
            cumulativeVideoGenerations: 0,
            cumulativeVideoSeconds: 0,
            cumulativeInputCharacters: 0
        });
        services[1] = ServiceTotalV5({
            serviceId: keccak256("tts-model"),
            cumulativeAmount: 2000,
            cumulativeInputTokens: 300,
            cumulativeCachedInputTokens: 0,
            cumulativeOutputTokens: 450,
            cumulativeRequestCount: 1,
            cumulativeOutputImages: 0,
            cumulativeVideoGenerations: 1,
            cumulativeVideoSeconds: 12,
            cumulativeInputCharacters: 420
        });
        bytes memory abiMetadata = abi.encode(
            uint256(6),
            uint256(1200),
            uint256(2550),
            uint256(3),
            uint256(1),
            uint256(1),
            uint256(12),
            uint256(420),
            services,
            root
        );

        // Append Colony Pool worker attribution tail sorted strictly ascending by worker address.
        bytes memory workerTail = _threeWorkerTail(keccak256("antseed:worker-attribution:v1"));
        bytes memory metadata = abi.encodePacked(abiMetadata, workerTail);

        assertEq(workers.rootIn(metadata), root, "receipt root read from head despite non-empty services and worker tail");

        uint256 cumulative = 6000;
        bytes memory buyerSig = _sig(BUYER_PK, _spendingDigest(id, cumulative, metadata));
        uint256[3] memory workerPks = [MAC_PK, CUDA_PK, SPARK_PK];
        for (uint256 i = 0; i < 3; ++i) {
            bytes32[] memory proof = _proof(receipts, 3, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[i], proof, buyerSig, workerSig));
        }

        // Settle through unchanged AntseedChannels -> AntseedStats decodes the first four words cleanly.
        vm.prank(seller);
        channels.settle(id, uint128(cumulative), metadata, buyerSig);

        IAntseedStats.BuyerMetadataStats memory counters = stats.getBuyerMetadataStats(sellerAgentId, buyer);
        assertEq(counters.totalInputTokens, 1200);
        assertEq(counters.totalOutputTokens, 2550);
        assertEq(counters.totalRequestCount, 3);

        for (uint256 i = 0; i < 3; ++i) {
            bytes32[] memory proof = _proof(receipts, 3, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            assertTrue(workers.inferenceSettled(metadata, receipts[i], proof, workerSig));
        }
    }

    function test_colonyPoolSettlesAndAttributesMetadataV6WithReceiptRoot() public {
        address poolOwner = address(0xC001);
        uint256 poolOperatorPk = 0xC010;
        address poolOperator = vm.addr(poolOperatorPk);
        address remainderSink = address(0x5EED);

        vm.startPrank(poolOwner);
        AntseedColonyPool pool = new AntseedColonyPool(address(registry), poolOperator);
        uint256 poolAgentId = pool.registerAgent("ipfs://colony-pool");
        pool.setRemainderRecipient(remainderSink);
        vm.stopPrank();

        usdc.mint(address(this), 10_000_000);
        usdc.approve(address(staking), 10_000_000);
        staking.stakeFor(address(pool), poolAgentId, 10_000_000);

        // Register mac and cuda via direct calls from the delegated poolOperator (empty operatorSig).
        uint256 regDeadline = vm.getBlockTimestamp() + 1 hours;
        {
            bytes memory macEv = _quorumEvidence(mac, address(pool), MAC, 2);
            bytes memory macSig = _sig(MAC_PK, _registerDigest(mac, address(pool), address(quorum), macEv, regDeadline));
            vm.prank(poolOperator);
            workers.register(mac, address(pool), address(quorum), macEv, regDeadline, macSig, "");

            bytes memory cudaEv = _zkEvidence(cuda, address(pool), CUDA);
            bytes memory cudaSig = _sig(CUDA_PK, _registerDigest(cuda, address(pool), address(zk), cudaEv, regDeadline));
            vm.prank(poolOperator);
            workers.register(cuda, address(pool), address(zk), cudaEv, regDeadline, cudaSig, "");

            // Register spark via gasless relay with poolOperator's EIP-712 operatorSig.
            bytes memory sparkEv = _selfEvidence(SPARK, _until());
            bytes32 sparkDigest = _registerDigest(spark, address(pool), address(selfStated), sparkEv, regDeadline);
            vm.prank(relayer);
            workers.register(
                spark,
                address(pool),
                address(selfStated),
                sparkEv,
                regDeadline,
                _sig(SPARK_PK, sparkDigest),
                _sig(poolOperatorPk, sparkDigest)
            );
        }

        bytes32 salt = keccak256("colony-pool-v6");
        bytes32 id = channels.computeChannelId(buyer, address(pool), salt);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory reserveSig = _reserveSig(id, deadline);
        vm.prank(poolOperator);
        pool.reserve(buyer, salt, RESERVE_AMT, deadline, reserveSig);

        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        bytes32 root = _root(receipts, 3);

        ServiceTotalV5[] memory services = new ServiceTotalV5[](1);
        services[0] = ServiceTotalV5({
            serviceId: keccak256("chat-model"),
            cumulativeAmount: 6000,
            cumulativeInputTokens: 1200,
            cumulativeCachedInputTokens: 150,
            cumulativeOutputTokens: 2550,
            cumulativeRequestCount: 3,
            cumulativeOutputImages: 0,
            cumulativeVideoGenerations: 0,
            cumulativeVideoSeconds: 0,
            cumulativeInputCharacters: 0
        });
        bytes memory abiMetadata = abi.encode(
            uint256(6),
            uint256(1200),
            uint256(2550),
            uint256(3),
            uint256(0),
            uint256(0),
            uint256(0),
            uint256(0),
            services,
            root
        );

        bytes memory workerTail = _threeWorkerTail(pool.WORKER_TAIL_MAGIC());
        bytes memory metadata = abi.encodePacked(abiMetadata, workerTail);
        assertEq(workers.rootIn(metadata), root);

        uint128 cumulative = 6000;
        bytes memory buyerSig = _sig(BUYER_PK, _spendingDigest(id, cumulative, metadata));
        uint256[3] memory workerPks = [MAC_PK, CUDA_PK, SPARK_PK];
        for (uint256 i = 0; i < 3; ++i) {
            assertTrue(
                workers.inferenceSigned(metadata, cumulative, receipts[i], _proof(receipts, 3, i + 1), buyerSig, _receiptSig(workerPks[i], receipts[i]))
            );
        }

        vm.prank(poolOperator);
        uint256 netPayout = pool.settle(id, cumulative, metadata, buyerSig);
        uint256 gross = cumulative - (uint256(cumulative) * channels.PLATFORM_FEE_BPS()) / 10_000;
        uint256 operatorFee = (gross * pool.operatorFeeBps()) / 10_000;
        assertEq(netPayout, gross - operatorFee);
        assertGt(netPayout, 0);

        // AntseedColonyPool attributed the v6 worker tail pro-rata across all three workers.
        address[3] memory workerAddrs = [mac, cuda, spark];
        uint128[3] memory expectedCredits = [uint128(1000), uint128(2000), uint128(3000)];
        uint256 totalWorkerUsdc;
        for (uint256 i = 0; i < 3; ++i) {
            (uint128 settledAmt, uint128 creditedAmt) = pool.workerCredit(id, workerAddrs[i]);
            assertEq(settledAmt, cumulative);
            assertEq(creditedAmt, expectedCredits[i]);
            uint256 share = (netPayout * expectedCredits[i]) / cumulative;
            assertGt(share, 0);
            assertEq(pool.usdcBalance(workerAddrs[i]), share);
            totalWorkerUsdc += share;
        }
        (uint256 heldGross, uint256 heldNet) = pool.heldUnattributed(id);
        assertEq(heldGross, 0);
        assertEq(heldNet, 0);
        assertEq(pool.usdcBalance(remainderSink), netPayout - totalWorkerUsdc);
        assertEq(usdc.balanceOf(address(pool)), pool.totalUsdcOwed() + pool.totalUsdcHeld());

        // Workers can claim their attributed USDC from the pool.
        uint256 expectedMacUsdc = pool.usdcBalance(mac);
        vm.prank(mac);
        pool.claimUsdc();
        assertEq(usdc.balanceOf(mac), expectedMacUsdc);
        assertEq(pool.usdcBalance(mac), 0);

        // AntseedStats decoded the v6 head counters for the pool's agent.
        IAntseedStats.BuyerMetadataStats memory counters = stats.getBuyerMetadataStats(poolAgentId, buyer);
        assertEq(counters.totalInputTokens, 1200);
        assertEq(counters.totalOutputTokens, 2550);
        assertEq(counters.totalRequestCount, 3);

        // AntseedWorkers verifies every receipt as settled on the same v6 metadata and reports each device.
        uint8[3] memory levels = [2, 3, 1];
        address[3] memory vouchedBy = [address(quorum), address(zk), address(selfStated)];
        for (uint256 i = 0; i < 3; ++i) {
            bytes32[] memory proof = _proof(receipts, 3, i + 1);
            bytes memory workerSig = _receiptSig(workerPks[i], receipts[i]);
            assertTrue(workers.inferenceSettled(metadata, receipts[i], proof, workerSig));
            (uint8 level,,,, address verifier) = workers.deviceBehind(receipts[i]);
            assertEq(level, levels[i]);
            assertEq(verifier, vouchedBy[i]);
        }
    }

    function test_proofsAnswerOnlyForThePinnedPaymentContract() public {
        assertEq(address(workers.channels()), address(channels));
        vm.expectRevert(AntseedWorkers.InvalidAddress.selector);
        new AntseedWorkers(address(0));

        // A channel id that the pinned contract does not know proves nothing, whoever signs.
        _registerAllThree(seller);
        bytes32 unknown = keccak256("a channel of some other contract");
        AntseedWorkers.Receipt[] memory receipts = _serve(unknown, _one(mac));
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(unknown, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, macSig));
        (uint8 level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 0);

        // Nor does a key that was never registered count as a worker of nobody.
        address nobody = vm.addr(STRANGER_PK);
        assertFalse(workers.wasWorkerOf(nobody, address(0), uint48(vm.getBlockTimestamp())));
        receipts = _serve(unknown, _one(nobody));
        (metadata, cumulative, buyerSig) = _state(unknown, receipts, 1);
        bytes memory nobodySig = _receiptSig(STRANGER_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, nobodySig));
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, nobodySig));
    }

    // ═══ the receipt tree ═══════════════════════════════════════════════════════

    function test_proofsStayTheSameSizeAndANumberHasOnePlace() public {
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        bytes32 id = _reserve(keccak256("s1"));
        address[] memory served = new address[](40);
        for (uint256 i = 0; i < 40; ++i) {
            served[i] = spark;
        }
        AntseedWorkers.Receipt[] memory receipts = _serve(id, served);
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 40);

        // The first, a middle one and the last of forty inferences are each proven with the same 32 hashes.
        uint256[3] memory picks = [uint256(1), 17, 40];
        for (uint256 i = 0; i < 3; ++i) {
            uint256 number = picks[i];
            bytes32[] memory proof = _proof(receipts, 40, number);
            bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[number - 1]);
            assertEq(proof.length, 32);
            assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[number - 1], proof, buyerSig, sparkSig));
        }

        // A history with two receipts that both claim to be number 1: only the one in place 1 can be proven.
        receipts[1].index = 1;
        (metadata, cumulative, buyerSig) = _state(id, receipts, 40);
        bytes32[] memory placeOne = _proof(receipts, 40, 1);
        bytes32[] memory placeTwo = _proof(receipts, 40, 2);
        bytes memory firstSig = _receiptSig(SPARK_PK, receipts[0]);
        bytes memory secondSig = _receiptSig(SPARK_PK, receipts[1]);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[0], placeOne, buyerSig, firstSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[1], placeTwo, buyerSig, secondSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[1], placeOne, buyerSig, secondSig));

        // A malformed proof gives no root.
        bytes32 leaf = workers.leafOf(receipts[0]);
        assertEq(workers.rootFrom(leaf, 1, placeOne), _root(receipts, 40));
        assertEq(workers.rootFrom(leaf, 0, placeOne), bytes32(0));
        assertTrue(workers.rootFrom(leaf, uint64(2 ** 32), placeOne) != bytes32(0), "the last place of the tree");
        assertEq(workers.rootFrom(leaf, uint64(2 ** 32) + 1, placeOne), bytes32(0));
        assertEq(workers.rootFrom(leaf, 1, new bytes32[](31)), bytes32(0));
        assertEq(workers.rootFrom(leaf, 1, new bytes32[](33)), bytes32(0));
    }

    // ═══ time and money in a receipt ════════════════════════════════════════════

    function test_deviceBehindAnswersForTheTimeTheReceiptStates() public {
        // The Spark serves with a self-stated registration, and proves more about itself a day later.
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(spark));

        vm.warp(vm.getBlockTimestamp() + 1 days);
        _register(SPARK_PK, seller, address(zk), _zkEvidence(spark, seller, SPARK));
        assertTrue(workers.isLive(spark, seller, 3));

        (uint8 level,, bytes32 measured,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 1, "what it had proved when it served, not what it proved later");
        assertEq(measured, bytes32(0));

        // A receipt dated before the worker registered, in the future, or on another seller's channel names no device.
        receipts[0].servedAt -= 2 days;
        (level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 0);
        receipts[0].servedAt = uint48(vm.getBlockTimestamp() + 1);
        (level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 0);
        receipts[0].servedAt = uint48(vm.getBlockTimestamp());
        (level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 3);
        receipts[0].channelId = channels.computeChannelId(buyer, seller2, keccak256("s1"));
        (level,,,,) = workers.deviceBehind(receipts[0]);
        assertEq(level, 0);
    }

    function test_misdatedOrOverstatedReceiptProvesNothing() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));

        // Dated in the future: not signed-for now, and not paid by a settlement that came before it.
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _one(mac));
        receipts[0].servedAt = uint48(vm.getBlockTimestamp() + 1 hours);
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 1);
        bytes32[] memory proof = _proof(receipts, 1, 1);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig));
        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, macSig));

        // Claims a larger channel total than the buyer signed for, or than was ever settled.
        id = _reserve(keccak256("s2"));
        receipts = _serve(id, _one(mac));
        receipts[0].cumulativeAmount = 5000;
        metadata = _metadata(1, _root(receipts, 1));
        buyerSig = _sig(BUYER_PK, _spendingDigest(id, 1000, metadata));
        proof = _proof(receipts, 1, 1);
        macSig = _receiptSig(MAC_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, 1000, receipts[0], proof, buyerSig, macSig));
        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, macSig));

        // Charges more for one inference than the channel total it states.
        id = _reserve(keccak256("s3"));
        receipts = _serve(id, _one(mac));
        receipts[0].cost = 1001;
        (metadata, cumulative, buyerSig) = _state(id, receipts, 1);
        proof = _proof(receipts, 1, 1);
        macSig = _receiptSig(MAC_PK, receipts[0]);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[0], proof, buyerSig, macSig));
        vm.prank(seller);
        channels.settle(id, 1000, metadata, buyerSig);
        assertFalse(workers.inferenceSettled(metadata, receipts[0], proof, macSig));
    }

    /// @notice Documents and locks in the latest-settlement inclusion-check boundary: `inferenceSettled`
    ///         checks individual leaf inclusion and `cost <= cumulativeAmount <= settled`, and does not
    ///         prevent two distinct leaves in one signed tree from claiming overlapping shares of `settled`.
    function test_inferenceSettled_isInclusionCheckAndAllowsOverlappingLeafCosts() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("overlapping-costs"));

        uint48 servedAt = uint48(vm.getBlockTimestamp());
        AntseedWorkers.Receipt[] memory receipts = new AntseedWorkers.Receipt[](2);
        receipts[0] = AntseedWorkers.Receipt({
            channelId: id,
            index: 1,
            worker: mac,
            requestHash: keccak256("req-overlap-1"),
            responseHash: keccak256("res-overlap-1"),
            cost: 100,
            cumulativeAmount: 100,
            servedAt: servedAt
        });
        receipts[1] = AntseedWorkers.Receipt({
            channelId: id,
            index: 2,
            worker: cuda,
            requestHash: keccak256("req-overlap-2"),
            responseHash: keccak256("res-overlap-2"),
            cost: 100,
            cumulativeAmount: 100,
            servedAt: servedAt
        });
        vm.warp(vm.getBlockTimestamp() + 1);

        bytes memory metadata = _metadata(2, _root(receipts, 2));
        bytes memory buyerSig = _sig(BUYER_PK, _spendingDigest(id, 100, metadata));
        bytes32[] memory proof1 = _proof(receipts, 2, 1);
        bytes32[] memory proof2 = _proof(receipts, 2, 2);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);
        bytes memory cudaSig = _receiptSig(CUDA_PK, receipts[1]);

        vm.prank(seller);
        channels.settle(id, 100, metadata, buyerSig);

        assertTrue(workers.inferenceSettled(metadata, receipts[0], proof1, macSig), "leaf 1 included in latest settled tree");
        assertTrue(workers.inferenceSettled(metadata, receipts[1], proof2, cudaSig), "leaf 2 included in latest settled tree");
    }

    /// @notice Across successive settlements, `inferenceSettled` follows the latest settled root while
    ///         earlier `inferenceSigned` proofs remain valid.
    function test_receiptProofsAcrossSuccessiveSettlements() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("successive-settlements"));

        address[] memory served = new address[](2);
        (served[0], served[1]) = (mac, cuda);
        AntseedWorkers.Receipt[] memory receipts = _serve(id, served);

        // First settlement commits to the 1-receipt tree (cumulative 1000).
        (bytes memory meta1, uint256 cum1, bytes memory buyerSig1) = _state(id, receipts, 1);
        bytes32[] memory proof1InTree1 = _proof(receipts, 1, 1);
        bytes memory macSig = _receiptSig(MAC_PK, receipts[0]);

        vm.prank(seller);
        channels.settle(id, uint128(cum1), meta1, buyerSig1);
        assertTrue(workers.inferenceSettled(meta1, receipts[0], proof1InTree1, macSig), "leaf 1 settled under tree 1");
        assertTrue(workers.inferenceSigned(meta1, cum1, receipts[0], proof1InTree1, buyerSig1, macSig));

        // Second settlement (channel close) commits to the extended 2-receipt tree (cumulative 3000).
        (bytes memory meta2, uint256 cum2, bytes memory buyerSig2) = _state(id, receipts, 2);
        bytes32[] memory proof1InTree2 = _proof(receipts, 2, 1);
        bytes32[] memory proof2InTree2 = _proof(receipts, 2, 2);
        bytes memory cudaSig = _receiptSig(CUDA_PK, receipts[1]);

        vm.prank(seller);
        channels.close(id, uint128(cum2), meta2, buyerSig2);

        assertTrue(workers.inferenceSettled(meta2, receipts[0], proof1InTree2, macSig), "leaf 1 verifies under new settled root");
        assertTrue(workers.inferenceSettled(meta2, receipts[1], proof2InTree2, cudaSig), "leaf 2 verifies under new settled root");
        assertFalse(workers.inferenceSettled(meta1, receipts[0], proof1InTree1, macSig), "old settled metadata no longer passes");
        assertTrue(workers.inferenceSigned(meta1, cum1, receipts[0], proof1InTree1, buyerSig1, macSig), "old signed proof still passes");
    }

    // ═══ fuzz ═══════════════════════════════════════════════════════════════════

    /// @notice Whatever field of a receipt is changed, by whatever amount, neither proof accepts it: with the
    ///         worker's original signature, or with a fresh one over the changed receipt.
    function testFuzz_anyChangedReceiptFieldBreaksBothProofs(uint8 field, uint64 noise, bool resign) public {
        vm.assume(noise != 0);
        _registerAllThree(seller);
        // Advance past registration so subtracting 1..1000 seconds keeps `forged.servedAt` inside the period.
        vm.warp(vm.getBlockTimestamp() + 1005);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 3);
        bytes32[] memory proof = _proof(receipts, 3, 3);
        bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[2]);
        vm.prank(seller);
        channels.settle(id, 6000, metadata, buyerSig);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[2], proof, buyerSig, sparkSig));
        assertTrue(workers.inferenceSettled(metadata, receipts[2], proof, sparkSig));

        AntseedWorkers.Receipt memory forged = receipts[2];
        uint8 which = field % 8;
        if (which == 0) forged.channelId = bytes32(uint256(forged.channelId) ^ noise);
        if (which == 1) forged.index ^= noise;
        if (which == 2) forged.worker = address(uint160(forged.worker) ^ noise);
        if (which == 3) forged.requestHash = bytes32(uint256(forged.requestHash) ^ noise);
        if (which == 4) forged.responseHash = bytes32(uint256(forged.responseHash) ^ noise);
        if (which == 5) forged.cost ^= noise;
        if (which == 6) forged.cumulativeAmount ^= noise;
        if (which == 7) {
            forged.servedAt -= uint48(noise % 1000) + 1;
            assertTrue(workers.wasWorkerOf(forged.worker, seller, forged.servedAt), "forged timestamp stays within registration");
        }
        if (resign) sparkSig = _receiptSig(SPARK_PK, forged);

        assertFalse(workers.inferenceSettled(metadata, forged, proof, sparkSig));
        assertFalse(workers.inferenceSigned(metadata, cumulative, forged, proof, buyerSig, sparkSig));
    }

    struct Proven {
        bytes metadata;
        uint256 cumulative;
        bytes buyerSig;
        AntseedWorkers.Receipt[] receipts;
        bytes32[][] proofs;
        bytes[] sigs;
    }

    function _who(uint256 n) internal view returns (uint256 pk, address worker, string memory label) {
        if (n == 0) return (MAC_PK, mac, MAC);
        if (n == 1) return (CUDA_PK, cuda, CUDA);
        return (SPARK_PK, spark, SPARK);
    }

    function _assertStillProven(Proven memory p) internal view {
        for (uint256 i = 0; i < p.receipts.length; ++i) {
            assertTrue(
                workers.inferenceSigned(p.metadata, p.cumulative, p.receipts[i], p.proofs[i], p.buyerSig, p.sigs[i]),
                "signed"
            );
            assertTrue(workers.inferenceSettled(p.metadata, p.receipts[i], p.proofs[i], p.sigs[i]), "settled");
        }
    }

    /// @dev Approved or retired: the verifier can still void a machine.
    function _stillRecords(address verifier) internal view returns (bool) {
        (AntseedWorkers.VerifierStatus current,,,,) = workers.verifiers(verifier);
        return current == AntseedWorkers.VerifierStatus.Approved || current == AntseedWorkers.VerifierStatus.Retired;
    }

    /// @dev One thing a seller, a worker, a verifier or the owner can do to the registry.
    function _disturb(uint8 move, uint32 gap) internal {
        vm.warp(vm.getBlockTimestamp() + gap % 10 days);
        (uint256 pk, address worker, string memory label) = _who((move / 10) % 3);
        (address operator,,) = workers.status(worker);
        uint256 kind = move % 10;
        if (kind == 0) {
            if (operator != address(0)) {
                vm.prank(operator);
                workers.revoke(worker);
            }
        } else if (kind == 1) {
            if (operator != address(0)) {
                uint256 deadline = vm.getBlockTimestamp() + 1 hours;
                workers.revokeBySig(worker, deadline, _sig(pk, workers.revokeDigest(worker, deadline)));
            }
        } else if (kind == 2) {
            _register(pk, seller, address(selfStated), _selfEvidence(label, _until()));
        } else if (kind == 3) {
            _register(pk, seller2, address(selfStated), _selfEvidence(label, _until()));
        } else if (kind == 4) {
            if (_stillRecords(address(quorum))) {
                (uint256 voidDeadline, bytes[] memory voidSigs) = _voidSigs(_deviceId(mac), 2);
                quorum.voidDevice(address(workers), _deviceId(mac), voidDeadline, voidSigs);
            }
        } else if (kind == 5) {
            if (_stillRecords(address(zk))) zk.voidDevice(address(workers), _deviceId(cuda));
        } else if (kind == 6 || kind == 7) {
            address verifier = kind == 6 ? address(quorum) : address(zk);
            if (_stillRecords(verifier)) workers.distrustVerifier(verifier);
        } else if (kind == 8) {
            (AntseedWorkers.VerifierStatus current,,,,) = workers.verifiers(address(quorum));
            if (current == AntseedWorkers.VerifierStatus.Approved) workers.retireVerifier(address(quorum));
        } else {
            // The proof verifier is replaced, and the replacement takes over its voided machines.
            (,,,, uint32 voids) = workers.verifiers(address(zk));
            workers.approveSuccessor(address(new SelfStatedEvidence()), 3, address(zk), voids);
        }
    }

    /// @dev The claim the whole design rests on: once an inference is proven, nothing a seller, a worker, a
    ///      verifier or the owner does to the registry afterwards takes the proof back. (A newer settlement
    ///      replaces what inferenceSettled answers for. That is the payment contract's and not among the moves.)
    function testFuzz_aProvenReceiptStaysProven(uint8[12] memory moves, uint32[12] memory gaps) public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        Proven memory p;
        p.receipts = _serve(id, _three());
        (p.metadata, p.cumulative, p.buyerSig) = _state(id, p.receipts, 3);
        vm.prank(seller);
        channels.settle(id, 6000, p.metadata, p.buyerSig);
        p.proofs = new bytes32[][](3);
        p.sigs = new bytes[](3);
        for (uint256 i = 0; i < 3; ++i) {
            (uint256 pk,,) = _who(i);
            p.proofs[i] = _proof(p.receipts, 3, i + 1);
            p.sigs[i] = _receiptSig(pk, p.receipts[i]);
        }
        _assertStillProven(p);

        for (uint256 i = 0; i < moves.length; ++i) {
            _disturb(moves[i], gaps[i]);
            _assertStillProven(p);
        }
    }

    /// @notice A proof for one place in the tree never proves the receipt of another place.
    function testFuzz_proofOfOnePlaceNeverProvesAnother(uint8 countSeed, uint8 a, uint8 b) public {
        uint256 count = bound(countSeed, 2, 24);
        uint256 right = bound(a, 1, count);
        uint256 wrong = bound(b, 1, count);
        vm.assume(right != wrong);
        _register(SPARK_PK, seller, address(selfStated), _selfEvidence(SPARK, _until()));
        bytes32 id = _reserve(keccak256("s1"));
        address[] memory served = new address[](count);
        for (uint256 i = 0; i < count; ++i) {
            served[i] = spark;
        }
        AntseedWorkers.Receipt[] memory receipts = _serve(id, served);
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, count);
        bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[right - 1]);

        bytes32[] memory proof = _proof(receipts, count, right);
        assertTrue(workers.inferenceSigned(metadata, cumulative, receipts[right - 1], proof, buyerSig, sparkSig));
        proof = _proof(receipts, count, wrong);
        assertFalse(workers.inferenceSigned(metadata, cumulative, receipts[right - 1], proof, buyerSig, sparkSig));
    }

    // ═══ the off-chain builder and the contract agree ═══════════════════════════

    function _domain(string memory name, address verifyingContract) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256("1"),
                uint256(8453),
                verifyingContract
            )
        );
    }

    /// @notice The constants match an off-chain ethers builder using standard signTypedData for chain id 8453
    ///         and fixed contract addresses.
    function test_offChainBuilderProducesTheSameHashesAndSignatures() public view {
        assertEq(mac, VECTOR_MAC);
        assertEq(seller, VECTOR_SELLER);

        // The value a machine binds into its hardware evidence.
        assertEq(
            keccak256(abi.encode(workers.BINDING_TYPEHASH(), uint256(8453), address(0xC0DE), mac, seller, uint256(0))),
            VECTOR_BINDING
        );
        assertEq(
            workers.bindingOf(mac, seller),
            keccak256(abi.encode(workers.BINDING_TYPEHASH(), block.chainid, address(workers), mac, seller, uint256(0)))
        );

        // Registration, signed by the worker.
        bytes memory evidence = abi.encode(_labelHash(MAC), uint48(1_900_000_000), keccak256("statement"));
        bytes32 registerDigest = _typed(
            _domain("AntseedWorkers", address(0xC0DE)),
            keccak256(
                abi.encode(
                    workers.REGISTER_TYPEHASH(), mac, seller, address(0xE1), keccak256(evidence), uint256(0), uint256(1_900_000_000)
                )
            )
        );
        assertEq(registerDigest, VECTOR_REGISTER_DIGEST);
        assertEq(ECDSA.recover(registerDigest, VECTOR_REGISTER_SIG), mac);

        // Endorsement, signed by an attestor.
        bytes32 endorsementDigest = _typed(
            _domain("AntseedAttestorQuorum", address(0xBEEF)),
            keccak256(
                abi.encode(
                    quorum.ENDORSEMENT_TYPEHASH(),
                    VECTOR_BINDING,
                    _labelHash(MAC),
                    APP,
                    keccak256("device"),
                    uint8(2),
                    uint48(1_900_000_000),
                    keccak256("report")
                )
            )
        );
        assertEq(endorsementDigest, VECTOR_ENDORSEMENT_DIGEST);
        assertEq(ECDSA.recover(endorsementDigest, VECTOR_ENDORSEMENT_SIG), vm.addr(0xA771));

        // Leaving, signed by the worker, and voiding a machine, signed by an attestor.
        bytes32 revokeDigest = _typed(
            _domain("AntseedWorkers", address(0xC0DE)),
            keccak256(abi.encode(workers.REVOKE_TYPEHASH(), mac, uint256(0), uint256(1_800_000_000), uint256(1_900_000_000)))
        );
        assertEq(revokeDigest, VECTOR_REVOKE_DIGEST);
        assertEq(ECDSA.recover(revokeDigest, VECTOR_REVOKE_SIG), mac);
        bytes32 voidDigest = _typed(
            _domain("AntseedAttestorQuorum", address(0xBEEF)),
            keccak256(abi.encode(quorum.VOID_TYPEHASH(), address(0xC0DE), keccak256("device"), uint256(1_900_000_000)))
        );
        assertEq(voidDigest, VECTOR_VOID_DIGEST);
        assertEq(ECDSA.recover(voidDigest, VECTOR_VOID_SIG), vm.addr(0xA771));

        // Three inferences by three machines: the leaves, the tree, a proof, and what each side signs.
        bytes32 id = keccak256(abi.encode(buyer, seller, keccak256("salt")));
        AntseedWorkers.Receipt[] memory receipts = _receipts(id, _three());
        (bytes32 root, bytes32[] memory proof) = _tree(receipts, 3, 3);
        assertEq(workers.leafOf(receipts[0]), VECTOR_LEAF_1);
        assertEq(root, VECTOR_ROOT);
        assertEq(keccak256(abi.encodePacked(proof)), VECTOR_PROOF_3_HASH);

        bytes32 receiptDigest = _typed(_domain("AntseedWorkers", address(0xC0DE)), workers.leafOf(receipts[2]));
        assertEq(receiptDigest, VECTOR_RECEIPT_DIGEST);
        assertEq(ECDSA.recover(receiptDigest, VECTOR_RECEIPT_SIG), spark);

        bytes memory metadata = _metadata(3, root);
        assertEq(keccak256(metadata), VECTOR_METADATA_HASH);
        bytes32 spendingDigest = _typed(
            _domain("AntseedChannels", address(0xC4A7)),
            keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, id, uint256(6000), keccak256(metadata)))
        );
        assertEq(spendingDigest, VECTOR_SPENDING_DIGEST);
        assertEq(ECDSA.recover(spendingDigest, VECTOR_BUYER_SIG), buyer);
    }

    // VECTOR-BEGIN (generated with ethers TypedDataEncoder + signTypedData)
    address constant VECTOR_MAC = 0x42E0D526bf25f0fafaECA8B43da6fB031Cc7A48D;
    address constant VECTOR_SELLER = 0x0376AAc07Ad725E01357B1725B5ceC61aE10473c;
    bytes32 constant VECTOR_BINDING = 0x51c7908a7347c2b5a18cad8084664e5607ef8959950c137c45064e5a7ba202d3;
    bytes32 constant VECTOR_REGISTER_DIGEST = 0xd584223051b6c664539a3a3906ace94c1d27283eb737eb6f9f3fc67b4b9f8f60;
    bytes constant VECTOR_REGISTER_SIG =
        hex"c359e8d82583a47e68a53612def161fc2326e4a7674d07e4426579ed6f0b4a1d7a32b510b2d040e6720905d2eec3fb76cca8ef3720d4e9af03b3c4ebd7fb1df11c";
    bytes32 constant VECTOR_ENDORSEMENT_DIGEST = 0xe3c1a0a3909b631fadd4b86008a47e918b08c3dd378f8f076423996e83875c00;
    bytes constant VECTOR_ENDORSEMENT_SIG =
        hex"34394c1a8f27764924bc1ad4be44d2e621f872e9ba7934c19ff2f0895ff175ea6e474d2168a4fbdeb47ae7ee78ecaf67913eeab662ec19594d13935fffd7cc941c";
    bytes32 constant VECTOR_REVOKE_DIGEST = 0x603fa23a598b908c71f3e2d9c7bd11351427f42b253fd39275bea77ca9e622c3;
    bytes constant VECTOR_REVOKE_SIG =
        hex"8393d75ff206c1486d7b227c4a7e49483eec9b08b277318d3ee4433bfa768c77025474d158929efadeacdfd506ae4b987a55711b2602ecae7f67ba02be3784ce1c";
    bytes32 constant VECTOR_VOID_DIGEST = 0x4df64dde28eeccb49f5bd67f30baf87b58f8e09ed735043c4973abe21c09c148;
    bytes constant VECTOR_VOID_SIG =
        hex"63b2835721ea4917d30e4c9b14150fca6228ecc53b4a47cfab917d215537b0723a79c01b6b4305f0743002b363ef20e83fce6a7ab5ed63a193b68e460dbdc6461c";
    bytes32 constant VECTOR_LEAF_1 = 0x33a6ac37d0172c1daf83b1da47dbdf5d702ffe9e18557202f3a6b7726140af42;
    bytes32 constant VECTOR_ROOT = 0x08543f557dd161f9bf5b875860ff588095867ebe72d3c6f3b0692ed23d8ac2c5;
    bytes32 constant VECTOR_PROOF_3_HASH = 0xef5849324e0871b928089f42be0bb4b578344cb5d9d91e967df80674dd71c8bd;
    bytes32 constant VECTOR_RECEIPT_DIGEST = 0xe73edf91f5485e0a8045a45d6a826c85f00261b32c06379e0bea42f2c866e12e;
    bytes constant VECTOR_RECEIPT_SIG =
        hex"61a047fd52055fcbdab1de160774ba9296c5b268a6c1c1ba438fe3feba29458430436431dbd832d7d191a2764402d1a626fb3246b35e9802f39cca1e9bf09cd51b";
    bytes32 constant VECTOR_METADATA_HASH = 0x263f8d8351e9b9b727332e3ed9b51ad91b0e9774226efe4f14071082ece5165b;
    bytes32 constant VECTOR_SPENDING_DIGEST = 0xe2e1e20bddd5f7dcead272856a279a5c5f2b0f77d5362bb5d948867a4859fbb0;
    bytes constant VECTOR_BUYER_SIG =
        hex"bafdeb8ffe87557e2e231703f2fc1d04b724c07678a8a8856e48ed37979b1a414e44cf6670a59e9ee99a92f809aabe76a1e15e4040674931d4d9b2431ae2db671b";
    // VECTOR-END

    // ═══ cost ═══════════════════════════════════════════════════════════════════

    function test_gas_proofsAndSettle() public {
        _registerAllThree(seller);
        bytes32 id = _reserve(keccak256("s1"));
        AntseedWorkers.Receipt[] memory receipts = _serve(id, _three());
        (bytes memory metadata, uint256 cumulative, bytes memory buyerSig) = _state(id, receipts, 3);
        bytes32[] memory proof = _proof(receipts, 3, 3);
        bytes memory sparkSig = _receiptSig(SPARK_PK, receipts[2]);

        vm.prank(seller);
        uint256 before = gasleft();
        channels.settle(id, 6000, metadata, buyerSig);
        emit log_named_uint("settle gas, metadata with a receipt root", before - gasleft());

        before = gasleft();
        workers.inferenceSigned(metadata, cumulative, receipts[2], proof, buyerSig, sparkSig);
        emit log_named_uint("inferenceSigned gas", before - gasleft());

        before = gasleft();
        workers.inferenceSettled(metadata, receipts[2], proof, sparkSig);
        emit log_named_uint("inferenceSettled gas", before - gasleft());

        before = gasleft();
        workers.deviceBehind(receipts[2]);
        emit log_named_uint("deviceBehind gas", before - gasleft());

        before = gasleft();
        workers.isLive(mac, seller, 2);
        emit log_named_uint("isLive gas", before - gasleft());
    }
}
