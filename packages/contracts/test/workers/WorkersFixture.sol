// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AntseedChannels} from "../../payments/AntseedChannels.sol";
import {AntseedDeposits} from "../../payments/AntseedDeposits.sol";
import {AntseedStaking} from "../../staking/AntseedStaking.sol";
import {AntseedRegistry} from "../../core/AntseedRegistry.sol";
import {AntseedStats} from "../../stats/AntseedStats.sol";
import {MockUSDC} from "../mocks/MockUSDC.sol";
import {MockERC8004Registry} from "../mocks/MockERC8004Registry.sol";
import {AntseedWorkers} from "../../workers/AntseedWorkers.sol";
import {SelfStatedEvidence} from "../../workers/SelfStatedEvidence.sol";
import {AttestorQuorumEvidence} from "../../workers/AttestorQuorumEvidence.sol";
import {ZkQuoteEvidence} from "../../workers/ZkQuoteEvidence.sol";

/// @dev Stands in for a concrete SP1 verifier. A "proof" is valid only for the exact program and public values.
contract MockSP1Verifier {
    bytes32 public constant VERIFIER_HASH = keccak256("mock-sp1-release");

    error InvalidProof();

    function proofFor(bytes32 programVKey, bytes memory publicValues) public pure returns (bytes memory) {
        return abi.encode("mock-proof", programVKey, keccak256(publicValues));
    }

    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external pure {
        if (keccak256(proofBytes) != keccak256(proofFor(programVKey, publicValues))) revert InvalidProof();
    }
}

/// @dev A seller that is a contract, like a pool: it consents by ERC-1271 through its operator key and forwards
///      the seller-only calls to AntseedChannels.
contract PoolSeller {
    address public immutable operatorKey;
    AntseedChannels public immutable channels;

    constructor(address operatorKey_, AntseedChannels channels_) {
        operatorKey = operatorKey_;
        channels = channels_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && signer == operatorKey ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function reserve(address buyer, bytes32 salt, uint128 amount, uint256 deadline, bytes calldata sig) external {
        channels.reserve(buyer, salt, amount, deadline, sig);
    }

    function settle(bytes32 id, uint128 amount, bytes calldata metadata, bytes calldata sig) external {
        channels.settle(id, amount, metadata, sig);
    }
}

/**
 * @notice Shared setup: AntseedWorkers and its three evidence adapters beside AntseedChannels, AntseedDeposits,
 *         AntseedStaking and AntseedStats.
 */
abstract contract WorkersFixture is Test {
    MockUSDC usdc;
    MockERC8004Registry identity;
    AntseedRegistry registry;
    AntseedStaking staking;
    AntseedDeposits deposits;
    AntseedChannels channels;
    AntseedStats stats;

    AntseedWorkers workers;
    SelfStatedEvidence selfStated;
    AttestorQuorumEvidence quorum;
    ZkQuoteEvidence zk;
    MockSP1Verifier sp1;

    uint256 constant BUYER_PK = 0xA11CE;
    uint256 constant SELLER_PK = 0xB0B;
    uint256 constant SELLER2_PK = 0xB0B2;
    uint256 constant MAC_PK = 0x3AC;
    uint256 constant CUDA_PK = 0xC0DA;
    uint256 constant SPARK_PK = 0x5BA2C;
    uint256 constant STRANGER_PK = 0xBAD;

    string constant MAC = "mlx/macos-arm64/apple-m4-max-64gb";
    string constant CUDA = "cuda/linux-x86_64/nvidia-h100-80gb";
    string constant SPARK = "cuda/linux-aarch64/nvidia-dgx-spark-gb10-128gb";

    bytes32 constant QUOTE_PROGRAM = keccak256("confidential-vm-quote-program-v1");
    bytes32 constant QUOTE_ROOTS = keccak256("vendor-root-certificates");

    bytes32 constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");
    bytes32 constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");

    address buyer;
    address seller;
    address seller2;
    address mac;
    address cuda;
    address spark;
    address relayer = address(0x4E1A);
    uint256[] attestorPks; // ascending by address
    uint256 sellerAgentId;

    uint128 constant RESERVE_AMT = 1_000_000;

    function setUp() public {
        vm.warp(1_800_000_000);
        buyer = vm.addr(BUYER_PK);
        seller = vm.addr(SELLER_PK);
        seller2 = vm.addr(SELLER2_PK);
        mac = vm.addr(MAC_PK);
        cuda = vm.addr(CUDA_PK);
        spark = vm.addr(SPARK_PK);

        usdc = new MockUSDC();
        identity = new MockERC8004Registry();
        registry = new AntseedRegistry();
        staking = new AntseedStaking(address(usdc), address(registry));
        deposits = new AntseedDeposits(address(usdc));
        channels = new AntseedChannels(address(registry));
        stats = new AntseedStats();

        registry.setChannels(address(channels));
        registry.setDeposits(address(deposits));
        registry.setStaking(address(staking));
        registry.setStats(address(stats));
        registry.setIdentityRegistry(address(identity));
        registry.setProtocolReserve(address(0xFEE));
        deposits.setRegistry(address(registry));
        stats.setWriter(address(channels), true);

        sellerAgentId = _stake(seller);
        _stake(seller2);
        _fundBuyer();

        attestorPks = _sortedByAddress(0xA771, 0xA772, 0xA773);
        address[] memory attestors = new address[](3);
        for (uint256 i = 0; i < 3; ++i) {
            attestors[i] = vm.addr(attestorPks[i]);
        }

        workers = new AntseedWorkers(address(channels));
        selfStated = new SelfStatedEvidence();
        quorum = new AttestorQuorumEvidence(attestors, 2);
        sp1 = new MockSP1Verifier();
        zk = new ZkQuoteEvidence(address(sp1), sp1.VERIFIER_HASH());
        zk.setProgram(QUOTE_PROGRAM, 3, QUOTE_ROOTS);

        workers.approveVerifier(address(selfStated), 1);
        workers.approveVerifier(address(quorum), 2);
        workers.approveVerifier(address(zk), 3);
    }

    // ── setup helpers ──────────────────────────────────────────────────────────

    function _stake(address who) internal returns (uint256 agentId) {
        vm.prank(who);
        agentId = identity.register();
        usdc.mint(who, 10_000_000);
        vm.startPrank(who);
        usdc.approve(address(staking), 10_000_000);
        staking.stake(agentId, 10_000_000);
        vm.stopPrank();
    }

    function _fundBuyer() internal {
        vm.prank(buyer);
        identity.register();
        deposits.setCreditLimitOverride(buyer, type(uint256).max);
        address operator = address(0x0B0B0B);
        uint256 nonce = deposits.getOperatorNonce(buyer);
        bytes32 sh = keccak256(abi.encode(deposits.SET_OPERATOR_TYPEHASH(), operator, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", deposits.domainSeparator(), sh));
        deposits.setOperator(buyer, operator, nonce, _sig(BUYER_PK, digest));
        usdc.mint(address(this), 50_000_000);
        usdc.approve(address(deposits), 50_000_000);
        deposits.deposit(buyer, 50_000_000);
    }

    function _sortedByAddress(uint256 a, uint256 b, uint256 c) internal pure returns (uint256[] memory pks) {
        pks = new uint256[](3);
        (pks[0], pks[1], pks[2]) = (a, b, c);
        for (uint256 i = 0; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (vm.addr(pks[j]) < vm.addr(pks[i])) (pks[i], pks[j]) = (pks[j], pks[i]);
            }
        }
    }

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _typed(bytes32 domain, bytes32 structHash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    // ── evidence builders ──────────────────────────────────────────────────────

    /// @dev What the evidence says about software: the app a vendor vouched for, or a measured image.
    bytes32 constant APP = keccak256("TEAMID.example.worker-app");
    bytes32 constant IMAGE = keccak256("measured guest image");

    /// @dev The machine behind a worker, as its verifier names it. One machine per worker unless a test says otherwise.
    function _deviceId(address worker) internal pure returns (bytes32) {
        return keccak256(abi.encode("the machine of", worker));
    }

    /// @dev The binding `registryAt` would require from `worker` right now.
    function _bindingAt(address registryAt, address worker, address operator) internal view returns (bytes32) {
        return keccak256(
            abi.encode(workers.BINDING_TYPEHASH(), block.chainid, registryAt, worker, operator, workers.periodCount(worker))
        );
    }

    function _until() internal view returns (uint48) {
        return uint48(vm.getBlockTimestamp() + 30 days);
    }

    function _selfEvidence(string memory label, uint48 until) internal pure returns (bytes memory) {
        return abi.encode(keccak256(bytes(label)), until, keccak256("the worker's off-chain statement"));
    }

    function _endorsementDigest(
        AttestorQuorumEvidence adapter,
        address registryAt,
        address worker,
        address operator,
        string memory label,
        uint8 level,
        uint48 until,
        bytes32 reportHash
    ) internal view returns (bytes32) {
        return _endorsementDigestOn(_deviceId(worker), adapter, registryAt, worker, operator, label, level, until, reportHash);
    }

    function _endorsementDigestOn(
        bytes32 deviceId,
        AttestorQuorumEvidence adapter,
        address registryAt,
        address worker,
        address operator,
        string memory label,
        uint8 level,
        uint48 until,
        bytes32 reportHash
    ) internal view returns (bytes32) {
        return _endorsementDigestFull(deviceId, APP, adapter, registryAt, worker, operator, label, level, until, reportHash);
    }

    function _endorsementDigestFull(
        bytes32 deviceId,
        bytes32 measurement,
        AttestorQuorumEvidence adapter,
        address registryAt,
        address worker,
        address operator,
        string memory label,
        uint8 level,
        uint48 until,
        bytes32 reportHash
    ) internal view returns (bytes32) {
        return _typed(
            adapter.domainSeparator(),
            keccak256(
                abi.encode(
                    adapter.ENDORSEMENT_TYPEHASH(),
                    _bindingAt(registryAt, worker, operator),
                    keccak256(bytes(label)),
                    measurement,
                    deviceId,
                    level,
                    until,
                    reportHash
                )
            )
        );
    }

    function _quorumEvidenceAt(
        address registryAt,
        address worker,
        address operator,
        string memory label,
        uint8 level,
        uint48 until,
        bytes32 reportHash,
        uint256 signers
    ) internal view returns (bytes memory) {
        bytes32 digest = _endorsementDigest(quorum, registryAt, worker, operator, label, level, until, reportHash);
        bytes[] memory sigs = new bytes[](signers);
        for (uint256 i = 0; i < signers; ++i) {
            sigs[i] = _sig(attestorPks[i], digest);
        }
        return abi.encode(keccak256(bytes(label)), APP, _deviceId(worker), level, until, reportHash, sigs);
    }

    /// @dev Evidence two attestors endorsed for `worker` on a machine the test names.
    function _quorumEvidenceOn(bytes32 deviceId, address worker, address operator, string memory label, uint8 level)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = _endorsementDigestOn(
            deviceId, quorum, address(workers), worker, operator, label, level, _until(), keccak256("report")
        );
        bytes[] memory sigs = new bytes[](2);
        (sigs[0], sigs[1]) = (_sig(attestorPks[0], digest), _sig(attestorPks[1], digest));
        return abi.encode(keccak256(bytes(label)), APP, deviceId, level, _until(), keccak256("report"), sigs);
    }

    /// @dev Signatures of the first `signers` attestors for voiding a machine at `registryAt` before `deadline`.
    function _voidSigsFor(address registryAt, bytes32 deviceId, uint256 deadline, uint256 signers)
        internal
        view
        returns (bytes[] memory sigs)
    {
        bytes32 digest = _typed(
            quorum.domainSeparator(),
            keccak256(abi.encode(quorum.VOID_TYPEHASH(), registryAt, deviceId, deadline))
        );
        sigs = new bytes[](signers);
        for (uint256 i = 0; i < signers; ++i) {
            sigs[i] = _sig(attestorPks[i], digest);
        }
    }

    /// @dev Signatures of the first `signers` attestors for voiding a machine at `address(workers)`.
    function _voidSigs(bytes32 deviceId, uint256 signers)
        internal
        view
        returns (uint256 deadline, bytes[] memory sigs)
    {
        deadline = vm.getBlockTimestamp() + 1 hours;
        sigs = _voidSigsFor(address(workers), deviceId, deadline, signers);
    }

    function _quorumEvidence(address worker, address operator, string memory label, uint8 level)
        internal
        view
        returns (bytes memory)
    {
        return _quorumEvidenceAt(address(workers), worker, operator, label, level, _until(), keccak256("report"), 2);
    }

    function _journal(address worker, address operator, string memory label)
        internal
        view
        returns (ZkQuoteEvidence.Journal memory)
    {
        return ZkQuoteEvidence.Journal({
            binding: workers.bindingOf(worker, operator),
            deviceClass: keccak256(bytes(label)),
            measurement: IMAGE,
            deviceId: _deviceId(worker),
            validUntil: _until(),
            trustRoot: QUOTE_ROOTS
        });
    }

    function _zkEvidenceFrom(bytes32 program, ZkQuoteEvidence.Journal memory journal)
        internal
        view
        returns (bytes memory)
    {
        bytes memory publicValues = abi.encode(journal);
        return abi.encode(program, publicValues, sp1.proofFor(program, publicValues));
    }

    function _zkEvidence(address worker, address operator, string memory label) internal view returns (bytes memory) {
        return _zkEvidenceFrom(QUOTE_PROGRAM, _journal(worker, operator, label));
    }

    // ── registration helpers ───────────────────────────────────────────────────

    function _registerDigest(address worker, address operator, address verifier, bytes memory evidence, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return _typed(
            workers.domainSeparator(),
            keccak256(
                abi.encode(
                    workers.REGISTER_TYPEHASH(), worker, operator, verifier, keccak256(evidence), workers.periodCount(worker), deadline
                )
            )
        );
    }

    /// @dev The worker signs; the operator submits.
    function _register(uint256 workerPk, address operator, address verifier, bytes memory evidence) internal {
        address worker = vm.addr(workerPk);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory workerSig = _sig(workerPk, _registerDigest(worker, operator, verifier, evidence, deadline));
        vm.prank(operator);
        workers.register(worker, operator, verifier, evidence, deadline, workerSig, "");
    }

    function _registerAllThree(address operator) internal {
        _register(MAC_PK, operator, address(quorum), _quorumEvidence(mac, operator, MAC, 2));
        _register(CUDA_PK, operator, address(zk), _zkEvidence(cuda, operator, CUDA));
        _register(SPARK_PK, operator, address(selfStated), _selfEvidence(SPARK, _until()));
    }

    // ── channel and receipt helpers ────────────────────────────────────────────

    function _spendingDigest(bytes32 id, uint256 cumulative, bytes memory metadata) internal view returns (bytes32) {
        return _typed(
            channels.domainSeparator(),
            keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, id, cumulative, keccak256(metadata)))
        );
    }

    function _reserveSig(bytes32 id, uint256 deadline) internal view returns (bytes memory) {
        return _sig(
            BUYER_PK,
            _typed(channels.domainSeparator(), keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, id, RESERVE_AMT, deadline)))
        );
    }

    function _reserve(bytes32 salt) internal returns (bytes32 id) {
        return _reserveFor(seller, salt);
    }

    function _reserveFor(address who, bytes32 salt) internal returns (bytes32 id) {
        id = channels.computeChannelId(buyer, who, salt);
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes memory sig = _reserveSig(id, deadline);
        vm.prank(who);
        channels.reserve(buyer, salt, RESERVE_AMT, deadline, sig);
    }

    /// @dev Metadata v5's head with the receipt root appended as one word (v6).
    function _metadata(uint256 requests, bytes32 root) internal pure returns (bytes memory) {
        return abi.encode(
            uint256(6), 100 * requests, 200 * requests, requests, uint256(0), uint256(0), uint256(0), uint256(0), new bytes32[](0), root
        );
    }

    /// @dev One receipt per entry of `served`, all dated now. Inference i costs 1000 * i.
    function _receipts(bytes32 id, address[] memory served) internal view returns (AntseedWorkers.Receipt[] memory receipts) {
        receipts = new AntseedWorkers.Receipt[](served.length);
        uint128 total;
        for (uint256 i = 1; i <= served.length; ++i) {
            uint128 cost = uint128(1000 * i);
            total += cost;
            receipts[i - 1] = AntseedWorkers.Receipt({
                channelId: id,
                index: uint64(i),
                worker: served[i - 1],
                requestHash: keccak256(bytes(string.concat("request ", vm.toString(i)))),
                responseHash: keccak256(bytes(string.concat("response ", vm.toString(i)))),
                cost: cost,
                cumulativeAmount: total,
                servedAt: uint48(vm.getBlockTimestamp())
            });
        }
    }

    /// @dev The same, and then a second passes: a receipt is proven only for a second that is over.
    function _serve(bytes32 id, address[] memory served) internal returns (AntseedWorkers.Receipt[] memory receipts) {
        receipts = _receipts(id, served);
        vm.warp(vm.getBlockTimestamp() + 1);
    }

    function _three() internal view returns (address[] memory served) {
        served = new address[](3);
        (served[0], served[1], served[2]) = (mac, cuda, spark);
    }

    function _one(address worker) internal pure returns (address[] memory served) {
        served = new address[](1);
        served[0] = worker;
    }

    /// @dev The receipt tree over the first `count` receipts, as a client builds it: its root, and the proof of
    ///      receipt number `number` (from 1). Empty leaves are zero.
    function _tree(AntseedWorkers.Receipt[] memory receipts, uint256 count, uint256 number)
        internal
        view
        returns (bytes32 root, bytes32[] memory siblings)
    {
        uint256 depth = workers.RECEIPT_TREE_DEPTH();
        siblings = new bytes32[](depth);
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i = 0; i < count; ++i) {
            level[i] = workers.leafOf(receipts[i]);
        }
        uint256 size = count;
        uint256 position = number - 1;
        bytes32 empty; // the root of an empty subtree at this height
        for (uint256 d = 0; d < depth; ++d) {
            siblings[d] = (position ^ 1) < size ? level[position ^ 1] : empty;
            uint256 next = (size + 1) / 2;
            for (uint256 i = 0; i < next; ++i) {
                level[i] = keccak256(abi.encode(level[2 * i], 2 * i + 1 < size ? level[2 * i + 1] : empty));
            }
            (size, position) = (next, position >> 1);
            empty = keccak256(abi.encode(empty, empty));
        }
        root = level[0];
    }

    function _root(AntseedWorkers.Receipt[] memory receipts, uint256 count) internal view returns (bytes32 root) {
        (root,) = _tree(receipts, count, 1);
    }

    function _proof(AntseedWorkers.Receipt[] memory receipts, uint256 count, uint256 number)
        internal
        view
        returns (bytes32[] memory siblings)
    {
        (, siblings) = _tree(receipts, count, number);
    }

    /// @dev The worker signs the receipt itself, as typed data of AntseedWorkers.
    function _receiptSig(uint256 workerPk, AntseedWorkers.Receipt memory receipt) internal view returns (bytes memory) {
        return _sig(workerPk, workers.receiptDigest(receipt));
    }

    function _labelHash(string memory label) internal pure returns (bytes32) {
        return keccak256(bytes(label));
    }
}
