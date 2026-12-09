// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import { AntseedEpochWashTradingRegistry } from "../integrity/AntseedEpochWashTradingRegistry.sol";
import { IAntseedEpochWashTradingRegistry } from "../interfaces/IAntseedEpochWashTradingRegistry.sol";
import { ISP1Verifier } from "../interfaces/ISP1Verifier.sol";
import { AntseedWashTradingPointsPolicy } from "../policies/AntseedWashTradingPointsPolicy.sol";

contract MockEpochSP1Verifier is ISP1Verifier {
    bytes32 public constant VERIFIER_HASH = keccak256("mock-sp1-verifier");
    bytes32 public expectedVKey;
    bytes32 public expectedValuesHash;
    bytes32 public expectedProofHash;

    function expect(bytes32 vKey, bytes memory values, bytes memory proof) external {
        expectedVKey = vKey;
        expectedValuesHash = keccak256(values);
        expectedProofHash = keccak256(proof);
    }

    function verifyProof(bytes32 vKey, bytes calldata values, bytes calldata proof) external view {
        require(
            vKey == expectedVKey && keccak256(values) == expectedValuesHash && keccak256(proof) == expectedProofHash,
            "unexpected proof"
        );
    }
}

/// @dev Shaped like the SP1VerifierGateway: verifies but has no VERIFIER_HASH().
contract MockEpochSP1Gateway is ISP1Verifier {
    function verifyProof(bytes32, bytes calldata, bytes calldata) external view { }
}

/// @dev Mirrors Chainlink's BlockhashStore: unknown blocks revert with a string reason.
contract MockEpochBlockhashStore {
    mapping(uint256 blockNumber => bytes32 blockHash) internal blockHashes;

    function set(uint64 blockNumber, bytes32 blockHash) external {
        blockHashes[blockNumber] = blockHash;
    }

    function getBlockhash(uint256 blockNumber) external view returns (bytes32 blockHash) {
        blockHash = blockHashes[blockNumber];
        require(blockHash != bytes32(0), "blockhash not found in store");
    }

    function storeVerifyHeader(uint256, bytes calldata) external { }
}

contract MockEpochSchedule {
    uint256 public immutable genesis;
    uint256 public immutable epochDuration;

    constructor(uint256 genesis_, uint256 epochDuration_) {
        genesis = genesis_;
        epochDuration = epochDuration_;
    }
}

contract AntseedEpochWashTradingRegistryTest is Test {
    bytes32 internal constant SELLER_VKEY = bytes32(uint256(11));
    uint256 internal constant GENESIS = 1_000_000;
    uint256 internal constant EPOCH_DURATION = 1_000;
    uint256 internal constant EPOCH_1_START = GENESIS + EPOCH_DURATION;
    uint256 internal constant EPOCH_2_START = GENESIS + 2 * EPOCH_DURATION;
    uint256 internal constant EPOCH_3_START = GENESIS + 3 * EPOCH_DURATION;
    uint256 internal constant THRESHOLD_BPS = 2_500;
    uint128 internal constant MIN_VOLUME = 200;
    address internal constant SELLER_A = address(0xA11CE);
    address internal constant SELLER_B = address(0xB0B);

    MockEpochSP1Verifier internal verifier;
    MockEpochBlockhashStore internal blockhashStore;
    MockEpochSchedule internal schedule;
    AntseedEpochWashTradingRegistry internal registry;

    /// @dev RLP headers of the mock chain, keyed by block number.
    mapping(uint64 blockNumber => bytes header) internal headers;

    event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, address submitter);
    event SellerResultUpdated(
        bytes32 indexed proofId,
        address indexed seller,
        uint256 indexed epoch,
        uint128 previousProvenWashVolume,
        uint128 provenWashVolume,
        uint128 totalSellerVolume,
        bytes32 evidenceDigest,
        uint64 periodStartBlock,
        uint64 periodEndBlock,
        address submitter
    );

    /// @dev Mock chain: epoch 0 is blocks 100..199, epoch 1 is 200..299,
    ///      epoch 2 is 300..399. Blocks 200 and 201 share the epoch 1 start
    ///      timestamp. Epochs 0 and 1 start blocks are recorded here, so
    ///      only epoch 0 has a complete period after setup.
    function setUp() public {
        verifier = new MockEpochSP1Verifier();
        blockhashStore = new MockEpochBlockhashStore();
        schedule = new MockEpochSchedule(GENESIS, EPOCH_DURATION);

        _mine(99, GENESIS - 2);
        _mine(100, GENESIS);
        _mine(199, EPOCH_1_START - 2);
        _mine(200, EPOCH_1_START);
        _mine(201, EPOCH_1_START);
        _mine(299, EPOCH_2_START - 1);
        _mine(300, EPOCH_2_START + 1);
        _mine(399, EPOCH_3_START - 1);
        _mine(400, EPOCH_3_START);
        blockhashStore.set(120, bytes32(uint256(44)));
        blockhashStore.set(150, bytes32(uint256(55)));
        blockhashStore.set(220, bytes32(uint256(66)));
        blockhashStore.set(320, bytes32(uint256(77)));

        registry = _deploy(THRESHOLD_BPS, MIN_VOLUME);
        _record(0, 100);
        _record(1, 200);
    }

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    function test_exposesConfiguration() public view {
        assertEq(registry.SCHEMA_VERSION(), 1);
        assertEq(address(registry.verifier()), address(verifier));
        assertEq(registry.verifierHash(), verifier.VERIFIER_HASH());
        assertEq(address(registry.blockhashStore()), address(blockhashStore));
        assertEq(registry.sellerProgramVKey(), SELLER_VKEY);
        assertEq(registry.emissionsGate(), address(schedule));
        assertEq(registry.genesis(), GENESIS);
        assertEq(registry.epochDuration(), EPOCH_DURATION);
        assertEq(registry.washTradingThresholdBps(), THRESHOLD_BPS);
        assertEq(registry.minProvenWashVolume(), MIN_VOLUME);
        assertEq(registry.epochStartTime(0), GENESIS);
        assertEq(registry.epochStartTime(3), EPOCH_3_START);
    }

    function test_rejectsZeroAddresses() public {
        bytes32 expectedHash = verifier.VERIFIER_HASH();
        vm.expectRevert(AntseedEpochWashTradingRegistry.ZeroAddress.selector);
        new AntseedEpochWashTradingRegistry(
            address(0), expectedHash, address(blockhashStore), SELLER_VKEY, address(schedule), THRESHOLD_BPS, MIN_VOLUME
        );

        vm.expectRevert(AntseedEpochWashTradingRegistry.ZeroAddress.selector);
        new AntseedEpochWashTradingRegistry(
            address(verifier), expectedHash, address(0), SELLER_VKEY, address(schedule), THRESHOLD_BPS, MIN_VOLUME
        );

        vm.expectRevert(AntseedEpochWashTradingRegistry.ZeroAddress.selector);
        new AntseedEpochWashTradingRegistry(
            address(verifier), expectedHash, address(blockhashStore), SELLER_VKEY, address(0), THRESHOLD_BPS, MIN_VOLUME
        );
    }

    function test_rejectsInvalidConfiguration() public {
        _expectDeployRevert(
            bytes32(0),
            address(schedule),
            THRESHOLD_BPS,
            MIN_VOLUME,
            AntseedEpochWashTradingRegistry.InvalidConfiguration.selector
        );
        _expectDeployRevert(
            SELLER_VKEY,
            address(schedule),
            10_001,
            MIN_VOLUME,
            AntseedEpochWashTradingRegistry.InvalidConfiguration.selector
        );
    }

    function test_rejectsBothThresholdsDisabled() public {
        _expectDeployRevert(
            SELLER_VKEY, address(schedule), 0, 0, AntseedEpochWashTradingRegistry.InvalidConfiguration.selector
        );
    }

    function test_acceptsEitherThresholdDisabledAndBoundaryShare() public {
        assertEq(_deploy(0, 1).washTradingThresholdBps(), 0);
        assertEq(_deploy(1, 0).minProvenWashVolume(), 0);
        assertEq(_deploy(10_000, 0).washTradingThresholdBps(), 10_000);
    }

    function test_rejectsInvalidEmissionsGate() public {
        bytes4 selector = AntseedEpochWashTradingRegistry.InvalidEmissionsGate.selector;
        // No code.
        _expectDeployRevert(SELLER_VKEY, address(0xE0A), THRESHOLD_BPS, MIN_VOLUME, selector);
        // Code without the epoch schedule functions.
        _expectDeployRevert(SELLER_VKEY, address(blockhashStore), THRESHOLD_BPS, MIN_VOLUME, selector);
        // Zero epoch duration.
        _expectDeployRevert(
            SELLER_VKEY, address(new MockEpochSchedule(GENESIS, 0)), THRESHOLD_BPS, MIN_VOLUME, selector
        );
    }

    function test_rejectsGatewayAndMismatchedVerifierHash() public {
        MockEpochSP1Gateway gateway = new MockEpochSP1Gateway();
        bytes32 expectedHash = verifier.VERIFIER_HASH();
        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidVerifier.selector);
        new AntseedEpochWashTradingRegistry(
            address(gateway),
            expectedHash,
            address(blockhashStore),
            SELLER_VKEY,
            address(schedule),
            THRESHOLD_BPS,
            MIN_VOLUME
        );

        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidVerifier.selector);
        new AntseedEpochWashTradingRegistry(
            address(verifier),
            keccak256("other-release"),
            address(blockhashStore),
            SELLER_VKEY,
            address(schedule),
            THRESHOLD_BPS,
            MIN_VOLUME
        );

        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidVerifier.selector);
        new AntseedEpochWashTradingRegistry(
            address(verifier),
            bytes32(0),
            address(blockhashStore),
            SELLER_VKEY,
            address(schedule),
            THRESHOLD_BPS,
            MIN_VOLUME
        );
    }

    // ---------------------------------------------------------------------
    // Epoch boundaries
    // ---------------------------------------------------------------------

    function test_recordsEpochStartBlockFromHeaders() public {
        assertEq(registry.epochStartBlock(2), 0);
        bytes memory first = headers[300];
        bytes memory previous = headers[299];

        vm.expectEmit(true, false, false, true, address(registry));
        emit EpochStartBlockRecorded(2, 300, address(0xC0FFEE));
        vm.prank(address(0xC0FFEE));
        uint256 gasBefore = gasleft();
        registry.recordEpochStartBlock(2, first, previous);
        emit log_named_uint("recordEpochStartBlock gas", gasBefore - gasleft());

        assertEq(registry.epochStartBlock(2), 300);
        assertEq(registry.epochStartBlock(0), 100);
        assertEq(registry.epochStartBlock(1), 200);
    }

    function test_rejectsWrongParentLink() public {
        // Previous header is not the parent of the first header.
        vm.expectRevert(AntseedEpochWashTradingRegistry.HeaderParentMismatch.selector);
        registry.recordEpochStartBlock(2, headers[300], headers[199]);

        // Parent hash links, but the numbers are not consecutive.
        bytes memory previous = _header(bytes32(uint256(1)), 297, EPOCH_2_START - 1);
        bytes memory first = _header(keccak256(previous), 300, EPOCH_2_START + 1);
        blockhashStore.set(300, keccak256(first));
        vm.expectRevert(AntseedEpochWashTradingRegistry.HeaderParentMismatch.selector);
        registry.recordEpochStartBlock(2, first, previous);
    }

    function test_rejectsNonCanonicalFirstHeader() public {
        bytes memory first = _header(keccak256(headers[299]), 300, EPOCH_2_START + 2);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NonCanonicalBlock.selector, 300));
        registry.recordEpochStartBlock(2, first, headers[299]);

        // A block the store does not hold reverts inside the store; the registry maps it to its own error.
        bytes memory previous = _header(bytes32(uint256(1)), 499, EPOCH_2_START - 1);
        first = _header(keccak256(previous), 500, EPOCH_2_START);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NonCanonicalBlock.selector, 500));
        registry.recordEpochStartBlock(2, first, previous);
    }

    function test_rejectsFirstHeaderBeforeEpochStart() public {
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NotEpochBoundary.selector, 2));
        registry.recordEpochStartBlock(2, headers[200], headers[199]);
    }

    function test_rejectsPreviousHeaderNotBeforeEpochStart() public {
        // Block 400 starts epoch 3; its predecessor is already inside epoch 2.
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NotEpochBoundary.selector, 2));
        registry.recordEpochStartBlock(2, headers[400], headers[399]);
    }

    function test_blocksSharingBoundaryTimestampOnlyFirstIsAccepted() public {
        AntseedEpochWashTradingRegistry fresh = _deploy(THRESHOLD_BPS, MIN_VOLUME);
        // Block 201 has the epoch start timestamp, but so does its predecessor.
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NotEpochBoundary.selector, 1));
        fresh.recordEpochStartBlock(1, headers[201], headers[200]);
        assertEq(fresh.epochStartBlock(1), 0);

        fresh.recordEpochStartBlock(1, headers[200], headers[199]);
        assertEq(fresh.epochStartBlock(1), 200);
    }

    function test_rejectsMalformedHeaders() public {
        bytes memory valid = headers[300];
        bytes memory previous = headers[299];
        bytes32 parent = keccak256(previous);

        _expectInvalidHeader(hex"", previous);
        // A byte string instead of a list.
        _expectInvalidHeader(hex"83010203", previous);
        // A list with too few items.
        _expectInvalidHeader(hex"c3010203", previous);
        // Truncated input and trailing data.
        bytes memory truncated = new bytes(valid.length - 1);
        for (uint256 index; index < truncated.length; ++index) {
            truncated[index] = valid[index];
        }
        _expectInvalidHeader(truncated, previous);
        _expectInvalidHeader(abi.encodePacked(valid, hex"00"), previous);
        // List length prefix with a leading zero byte.
        _expectInvalidHeader(abi.encodePacked(hex"fa00", uint16(valid.length - 3), _tail(valid, 3)), previous);
        // Parent hash that is not 32 bytes.
        _expectInvalidHeader(_headerRaw(hex"80", _rlpUint(300), _rlpUint(EPOCH_2_START + 1)), previous);
        // Number with a leading zero byte, wider than 64 bits, a nested list, a non-canonical single byte.
        _expectInvalidHeader(_headerRaw(_rlpBytes32(parent), hex"8200ff", _rlpUint(EPOCH_2_START + 1)), previous);
        _expectInvalidHeader(
            _headerRaw(_rlpBytes32(parent), hex"89010000000000000000", _rlpUint(EPOCH_2_START + 1)), previous
        );
        _expectInvalidHeader(_headerRaw(_rlpBytes32(parent), hex"c0", _rlpUint(EPOCH_2_START + 1)), previous);
        _expectInvalidHeader(_headerRaw(_rlpBytes32(parent), hex"8105", _rlpUint(EPOCH_2_START + 1)), previous);
        // Timestamp wider than 32 bytes, and one with a leading zero byte.
        _expectInvalidHeader(
            _headerRaw(_rlpBytes32(parent), _rlpUint(300), abi.encodePacked(hex"a1", bytes32(uint256(1)), hex"01")),
            previous
        );
        _expectInvalidHeader(_headerRaw(_rlpBytes32(parent), _rlpUint(300), hex"83000f42"), previous);
        // A long-form string that fits the short form.
        _expectInvalidHeader(_headerRaw(_rlpBytes32(parent), hex"b80201ff", _rlpUint(EPOCH_2_START + 1)), previous);
        // A string running past the end of the header.
        _expectInvalidHeader(hex"c2a001", previous);

        // The previous header is parsed with the same rules.
        _expectInvalidHeader(valid, hex"83010203");
        _expectInvalidHeader(valid, abi.encodePacked(previous, hex"00"));
    }

    function test_rerecordingSameBoundaryIsNoOpAndConflictReverts() public {
        _record(2, 300);

        vm.recordLogs();
        registry.recordEpochStartBlock(2, headers[300], headers[299]);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(registry.epochStartBlock(2), 300);

        // Only reachable with an inconsistent blockhash store: another pair of
        // headers that also straddles the epoch start.
        bytes memory previous = _header(bytes32(uint256(1)), 309, EPOCH_2_START - 1);
        bytes memory first = _header(keccak256(previous), 310, EPOCH_2_START + 5);
        blockhashStore.set(310, keccak256(first));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedEpochWashTradingRegistry.EpochStartBlockConflict.selector, 2, 300)
        );
        registry.recordEpochStartBlock(2, first, previous);
        assertEq(registry.epochStartBlock(2), 300);
    }

    function test_epochPeriodRequiresBothBoundaries() public {
        (uint64 start, uint64 end) = registry.epochPeriod(0);
        assertEq(start, 100);
        assertEq(end, 199);

        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.EpochBoundaryNotRecorded.selector, 2));
        registry.epochPeriod(1);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.EpochBoundaryNotRecorded.selector, 5));
        registry.epochPeriod(5);

        _record(2, 300);
        (start, end) = registry.epochPeriod(1);
        assertEq(start, 200);
        assertEq(end, 299);
    }

    function test_epochPeriodRejectsEpochWithoutBlocks() public {
        // One block whose timestamp passes two epoch starts is the first block of both.
        uint256 epoch5Start = GENESIS + 5 * EPOCH_DURATION;
        _mine(599, epoch5Start - 1);
        _mine(600, epoch5Start + EPOCH_DURATION + 1);
        _record(5, 600);
        _record(6, 600);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.EmptyEpoch.selector, 5));
        registry.epochPeriod(5);
    }

    // ---------------------------------------------------------------------
    // Staging
    // ---------------------------------------------------------------------

    function test_acceptsOnlySchemaVersionOne() public {
        AntseedEpochWashTradingRegistry.SellerJournal memory journal = _journal(300, bytes32(uint256(71)));
        journal.schemaVersion = 0;
        _expectStageRevert(0, journal, AntseedEpochWashTradingRegistry.InvalidSellerProof.selector);

        journal.schemaVersion = 2;
        _expectStageRevert(0, journal, AntseedEpochWashTradingRegistry.InvalidSellerProof.selector);

        journal.schemaVersion = 1;
        assertTrue(registry.proofStaged(_stage(0, journal)));
    }

    function test_rejectsWrongChainAndEmptyFields() public {
        bytes4 selector = AntseedEpochWashTradingRegistry.InvalidSellerProof.selector;
        AntseedEpochWashTradingRegistry.SellerJournal memory journal = _journal(300, bytes32(uint256(71)));
        journal.chainId = 1;
        _expectStageRevert(0, journal, selector);

        journal = _journal(300, bytes32(uint256(71)));
        journal.seller = address(0);
        _expectStageRevert(0, journal, selector);

        _expectStageRevert(0, _journal(0, bytes32(uint256(71))), selector);
        _expectStageRevert(0, _journal(300, bytes32(0)), selector);

        journal = _journal(300, bytes32(uint256(71)));
        journal.totalSellerVolume = 0;
        _expectStageRevert(0, journal, selector);

        journal = _journal(300, bytes32(uint256(71)));
        journal.blockReferenceCount = 3;
        _expectStageRevert(0, journal, selector);
    }

    function test_rejectsUnverifiedProof() public {
        (bytes memory values, bytes memory proof) = _submission(_journal(300, bytes32(uint256(71))));
        vm.expectRevert(bytes("unexpected proof"));
        registry.stageSellerProof(0, values, proof);
    }

    function test_rejectsSameProofReplay() public {
        AntseedEpochWashTradingRegistry.SellerJournal memory journal = _journal(300, bytes32(uint256(71)));
        bytes32 proofId = _stage(0, journal);
        (bytes memory values, bytes memory proof) = _submission(journal);
        vm.expectRevert(
            abi.encodeWithSelector(AntseedEpochWashTradingRegistry.SellerProofAlreadyStaged.selector, proofId)
        );
        registry.stageSellerProof(0, values, proof);
    }

    function test_rejectsPeriodThatIsNotTheEpochs() public {
        bytes memory expected = abi.encodeWithSelector(AntseedEpochWashTradingRegistry.PeriodNotEpoch.selector, 0);
        AntseedEpochWashTradingRegistry.SellerJournal memory journal = _journal(300, bytes32(uint256(71)));
        journal.periodStartBlock = 101;
        _expectStageRevert(0, journal, expected);

        journal = _journal(300, bytes32(uint256(71)));
        journal.periodEndBlock = 198;
        _expectStageRevert(0, journal, expected);

        journal = _journal(300, bytes32(uint256(71)));
        journal.periodEndBlock = 200;
        _expectStageRevert(0, journal, expected);

        // A valid epoch 0 journal staged under another epoch.
        _record(2, 300);
        _expectStageRevert(
            1,
            _journal(300, bytes32(uint256(71))),
            abi.encodeWithSelector(AntseedEpochWashTradingRegistry.PeriodNotEpoch.selector, 1)
        );
    }

    function test_rejectsProofForEpochWithoutNextBoundary() public {
        AntseedEpochWashTradingRegistry.SellerJournal memory journal =
            _journalWith(SELLER_A, 200, 299, 220, 299, 300, 1000, bytes32(uint256(71)));
        _expectStageRevert(
            1, journal, abi.encodeWithSelector(AntseedEpochWashTradingRegistry.EpochBoundaryNotRecorded.selector, 2)
        );

        _record(2, 300);
        bytes32 proofId = _stage(1, journal);
        assertEq(registry.proofEpoch(proofId), 1);
        (uint64 start, uint64 end) = registry.proofPeriod(proofId);
        assertEq(start, 200);
        assertEq(end, 299);
    }

    // ---------------------------------------------------------------------
    // Thresholds
    // ---------------------------------------------------------------------

    function test_shareBelowThresholdCannotFinalize() public {
        bytes32 proofId = _stage(0, _journal(249, bytes32(uint256(71))));
        _authenticateAll(proofId);
        vm.expectRevert(AntseedEpochWashTradingRegistry.ThresholdNotMet.selector);
        registry.finalizeSellerProof(proofId);

        assertFalse(registry.proofFinalized(proofId));
        assertFalse(registry.isProvenWashTrader(SELLER_A));
        assertFalse(registry.isProvenWashTraderInEpoch(SELLER_A, 0));
        assertEq(registry.provenWashVolume(SELLER_A, 0), 0);
        assertEq(registry.totalSellerVolume(SELLER_A, 0), 0);
    }

    function test_shareThresholdDoesNotRoundRequiredVolumeDown() public {
        bytes32 proofId = _stage(0, _journalFor(SELLER_A, 0, 250, 1001, bytes32(uint256(71))));
        _authenticateAll(proofId);
        vm.expectRevert(AntseedEpochWashTradingRegistry.ThresholdNotMet.selector);
        registry.finalizeSellerProof(proofId);

        _finalize(0, _journalFor(SELLER_A, 0, 251, 1001, bytes32(uint256(71))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
    }

    function test_volumeBelowMinimumCannotFinalize() public {
        // 199 of 400 is well above the share threshold but below the minimum volume.
        bytes32 proofId = _stage(0, _journalFor(SELLER_A, 0, MIN_VOLUME - 1, 400, bytes32(uint256(71))));
        _authenticateAll(proofId);
        vm.expectRevert(AntseedEpochWashTradingRegistry.MinimumVolumeNotMet.selector);
        registry.finalizeSellerProof(proofId);
        assertFalse(registry.isProvenWashTrader(SELLER_A));

        _finalize(0, _journalFor(SELLER_A, 0, MIN_VOLUME, 400, bytes32(uint256(72))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
    }

    function test_disabledShareThresholdLeavesOnlyMinimumVolume() public {
        registry = _deploy(0, MIN_VOLUME);
        _record(0, 100);
        _record(1, 200);

        // A negligible share of the epoch volume still qualifies.
        bytes32 below = _stage(0, _journalFor(SELLER_A, 0, MIN_VOLUME - 1, 1_000_000_000, bytes32(uint256(71))));
        _authenticateAll(below);
        vm.expectRevert(AntseedEpochWashTradingRegistry.MinimumVolumeNotMet.selector);
        registry.finalizeSellerProof(below);

        _finalize(0, _journalFor(SELLER_A, 0, MIN_VOLUME, 1_000_000_000, bytes32(uint256(72))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
        assertEq(registry.provenWashShareBps(SELLER_A, 0), 0);
    }

    function test_disabledMinimumVolumeLeavesOnlyShareThreshold() public {
        registry = _deploy(THRESHOLD_BPS, 0);
        _record(0, 100);
        _record(1, 200);

        _finalize(0, _journalFor(SELLER_A, 0, 1, 4, bytes32(uint256(71))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
    }

    function test_thresholdHandlesMaximumVolumes() public {
        _finalize(0, _journalFor(SELLER_A, 0, type(uint128).max, type(uint128).max, bytes32(uint256(71))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
        assertEq(registry.provenWashShareBps(SELLER_A, 0), 10_000);
    }

    function testFuzz_finalizesOnlyWhenBothThresholdsHold(uint128 washVolume, uint128 totalVolume) public {
        washVolume = uint128(bound(washVolume, 1, type(uint128).max));
        totalVolume = uint128(bound(totalVolume, 1, type(uint128).max));
        bytes32 proofId = _stage(0, _journalFor(SELLER_A, 0, washVolume, totalVolume, bytes32(uint256(71))));
        _authenticateAll(proofId);

        bool shareMet = uint256(washVolume) * 10_000 >= uint256(totalVolume) * THRESHOLD_BPS;
        bool volumeMet = washVolume >= MIN_VOLUME;
        if (!shareMet) {
            vm.expectRevert(AntseedEpochWashTradingRegistry.ThresholdNotMet.selector);
        } else if (!volumeMet) {
            vm.expectRevert(AntseedEpochWashTradingRegistry.MinimumVolumeNotMet.selector);
        }
        registry.finalizeSellerProof(proofId);
        assertEq(registry.isProvenWashTrader(SELLER_A), shareMet && volumeMet);
        assertEq(registry.isProvenWashTraderInEpoch(SELLER_A, 0), shareMet && volumeMet);
        assertEq(registry.proofFinalized(proofId), shareMet && volumeMet);
    }

    // ---------------------------------------------------------------------
    // Results
    // ---------------------------------------------------------------------

    function test_unprovenSellerIsNotWashTrader() public {
        assertFalse(registry.isProvenWashTrader(SELLER_A));
        assertFalse(registry.isProvenWashTraderInEpoch(SELLER_A, 0));
        assertEq(registry.provenWashShareBps(SELLER_A, 0), 0);
        assertEq(registry.provenEpochCount(SELLER_A), 0);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NoProvenEpoch.selector, SELLER_A));
        registry.firstProvenEpoch(SELLER_A);
    }

    function test_qualifyingProofMarksSellerInItsEpoch() public {
        bytes32 proofId = _stage(0, _journal(300, bytes32(uint256(71))));
        _authenticateAll(proofId);
        assertFalse(registry.isProvenWashTrader(SELLER_A));

        vm.expectEmit(true, true, true, true, address(registry));
        emit SellerResultUpdated(proofId, SELLER_A, 0, 0, 300, 1000, bytes32(uint256(71)), 100, 199, address(this));
        registry.finalizeSellerProof(proofId);

        assertTrue(registry.proofFinalized(proofId));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
        assertTrue(registry.isProvenWashTraderInEpoch(SELLER_A, 0));
        assertFalse(registry.isProvenWashTraderInEpoch(SELLER_A, 1));
        assertEq(registry.provenWashVolume(SELLER_A, 0), 300);
        assertEq(registry.totalSellerVolume(SELLER_A, 0), 1000);
        assertEq(registry.provenWashShareBps(SELLER_A, 0), 3000);
        assertEq(registry.sellerEvidenceDigest(SELLER_A, 0), bytes32(uint256(71)));
        assertEq(registry.provenEpochCount(SELLER_A), 1);
        assertEq(registry.firstProvenEpoch(SELLER_A), 0);
        assertFalse(registry.isProvenWashTrader(SELLER_B));

        vm.expectRevert(
            abi.encodeWithSelector(AntseedEpochWashTradingRegistry.SellerProofAlreadyFinalized.selector, proofId)
        );
        registry.finalizeSellerProof(proofId);
    }

    function test_exactThresholdQualifies() public {
        _finalize(0, _journal(250, bytes32(uint256(71))));
        assertTrue(registry.isProvenWashTrader(SELLER_A));
        assertEq(registry.provenWashShareBps(SELLER_A, 0), THRESHOLD_BPS);
    }

    function test_onlyStrictlyStrongerVolumeReplacesWithinEpoch() public {
        _finalize(0, _journal(300, bytes32(uint256(71))));

        bytes32 weaker = _stage(0, _journal(299, bytes32(uint256(72))));
        _authenticateAll(weaker);
        vm.expectRevert(AntseedEpochWashTradingRegistry.StrongerResultRequired.selector);
        registry.finalizeSellerProof(weaker);

        bytes32 equal = _stage(0, _journal(300, bytes32(uint256(73))));
        _authenticateAll(equal);
        vm.expectRevert(AntseedEpochWashTradingRegistry.StrongerResultRequired.selector);
        registry.finalizeSellerProof(equal);
        assertEq(registry.sellerEvidenceDigest(SELLER_A, 0), bytes32(uint256(71)));

        bytes32 stronger = _stage(0, _journal(450, bytes32(uint256(74))));
        _authenticateAll(stronger);
        vm.expectEmit(true, true, true, true, address(registry));
        emit SellerResultUpdated(stronger, SELLER_A, 0, 300, 450, 1000, bytes32(uint256(74)), 100, 199, address(this));
        registry.finalizeSellerProof(stronger);

        assertEq(registry.provenWashVolume(SELLER_A, 0), 450);
        assertEq(registry.sellerEvidenceDigest(SELLER_A, 0), bytes32(uint256(74)));
        assertEq(registry.provenEpochCount(SELLER_A), 1);
    }

    function test_sameEpochProofsMustAgreeOnTotalSellerVolume() public {
        _finalize(0, _journal(300, bytes32(uint256(71))));

        bytes32 conflicting = _stage(0, _journalFor(SELLER_A, 0, 450, 999, bytes32(uint256(72))));
        _authenticateAll(conflicting);
        vm.expectRevert(AntseedEpochWashTradingRegistry.TotalVolumeMismatch.selector);
        registry.finalizeSellerProof(conflicting);

        _finalize(0, _journal(450, bytes32(uint256(72))));
        assertEq(registry.provenWashVolume(SELLER_A, 0), 450);
    }

    function test_recordsAreKeptPerEpochForOneSeller() public {
        _record(2, 300);
        // Epoch 1 is finalized first with a smaller volume and another total
        // than epoch 0: epochs do not compete with each other.
        _finalize(1, _journalFor(SELLER_A, 1, 250, 500, bytes32(uint256(81))));
        _finalize(0, _journal(300, bytes32(uint256(71))));

        assertTrue(registry.isProvenWashTraderInEpoch(SELLER_A, 0));
        assertTrue(registry.isProvenWashTraderInEpoch(SELLER_A, 1));
        assertFalse(registry.isProvenWashTraderInEpoch(SELLER_A, 2));
        assertEq(registry.provenWashVolume(SELLER_A, 0), 300);
        assertEq(registry.totalSellerVolume(SELLER_A, 0), 1000);
        assertEq(registry.sellerEvidenceDigest(SELLER_A, 0), bytes32(uint256(71)));
        assertEq(registry.provenWashVolume(SELLER_A, 1), 250);
        assertEq(registry.totalSellerVolume(SELLER_A, 1), 500);
        assertEq(registry.provenWashShareBps(SELLER_A, 1), 5000);
        assertEq(registry.sellerEvidenceDigest(SELLER_A, 1), bytes32(uint256(81)));

        assertEq(registry.provenEpochCount(SELLER_A), 2);
        assertEq(registry.provenEpochAt(SELLER_A, 0), 1);
        assertEq(registry.provenEpochAt(SELLER_A, 1), 0);
        assertEq(registry.firstProvenEpoch(SELLER_A), 1);
    }

    function test_provenStatusIsStickyAcrossEpochs() public {
        _record(2, 300);
        _finalize(0, _journal(300, bytes32(uint256(71))));

        // A later epoch that misses the thresholds neither records nor clears anything.
        bytes32 below = _stage(1, _journalFor(SELLER_A, 1, 240, 1000, bytes32(uint256(81))));
        _authenticateAll(below);
        vm.expectRevert(AntseedEpochWashTradingRegistry.ThresholdNotMet.selector);
        registry.finalizeSellerProof(below);

        assertTrue(registry.isProvenWashTrader(SELLER_A));
        assertTrue(registry.isProvenWashTraderInEpoch(SELLER_A, 0));
        assertFalse(registry.isProvenWashTraderInEpoch(SELLER_A, 1));
        assertEq(registry.provenEpochCount(SELLER_A), 1);
    }

    function test_sellersAreTrackedIndependently() public {
        _finalize(0, _journal(300, bytes32(uint256(71))));
        _finalize(0, _journalFor(SELLER_B, 0, 600, 800, bytes32(uint256(72))));

        assertEq(registry.provenWashVolume(SELLER_A, 0), 300);
        assertEq(registry.provenWashVolume(SELLER_B, 0), 600);
        assertEq(registry.totalSellerVolume(SELLER_B, 0), 800);
    }

    // ---------------------------------------------------------------------
    // Points policy
    // ---------------------------------------------------------------------

    function test_pointsPolicyZeroesProvenSellerAndPassesOthersThrough() public {
        AntseedWashTradingPointsPolicy policy = new AntseedWashTradingPointsPolicy(address(registry));
        assertEq(address(policy.washTradingRegistry()), address(registry));

        (uint256 sellerPoints, uint256 buyerPoints) = policy.points(bytes32(0), address(0xB1), SELLER_A, 700, 300);
        assertEq(sellerPoints, 700);
        assertEq(buyerPoints, 300);

        _finalize(0, _journal(300, bytes32(uint256(71))));

        (sellerPoints, buyerPoints) = policy.points(bytes32(0), address(0xB1), SELLER_A, 700, 300);
        assertEq(sellerPoints, 0);
        assertEq(buyerPoints, 0);

        (sellerPoints, buyerPoints) = policy.points(bytes32(0), address(0xB1), SELLER_B, 700, 300);
        assertEq(sellerPoints, 700);
        assertEq(buyerPoints, 300);
    }

    function test_pointsPolicyIgnoresProofThatMissesThresholds() public {
        AntseedWashTradingPointsPolicy policy = new AntseedWashTradingPointsPolicy(address(registry));
        bytes32 proofId = _stage(0, _journal(249, bytes32(uint256(71))));
        _authenticateAll(proofId);
        vm.expectRevert(AntseedEpochWashTradingRegistry.ThresholdNotMet.selector);
        registry.finalizeSellerProof(proofId);

        (uint256 sellerPoints, uint256 buyerPoints) = policy.points(bytes32(0), address(0xB1), SELLER_A, 700, 300);
        assertEq(sellerPoints, 700);
        assertEq(buyerPoints, 300);
    }

    // ---------------------------------------------------------------------
    // Block authentication
    // ---------------------------------------------------------------------

    function test_blockAuthenticationLeafMatchesV1Encoding() public pure {
        IAntseedEpochWashTradingRegistry.BlockRef[] memory refs = new IAntseedEpochWashTradingRegistry.BlockRef[](1);
        refs[0] = IAntseedEpochWashTradingRegistry.BlockRef(123, bytes32(uint256(type(uint256).max / 0xff * 0xaa)));
        assertEq(
            keccak256(abi.encode(uint32(0), refs)), 0x30527e2a947e958d4041ae91f69cf216b960961be3a4610a31d765da7989b11a
        );
    }

    function test_permissionlessSellerProofStagesAuthenticatesAndFinalizes() public {
        bytes32 proofId = _stage(0, _journal(300, bytes32(uint256(71))));
        assertTrue(registry.proofStaged(proofId));
        assertFalse(registry.proofFinalized(proofId));
        assertEq(registry.proofEpoch(proofId), 0);

        vm.expectRevert(AntseedEpochWashTradingRegistry.IncompleteBlockAuthentication.selector);
        registry.finalizeSellerProof(proofId);

        // Chunk 1 holds the period-end block.
        vm.prank(address(0xC0FFEE));
        registry.authenticateBlockReferences(proofId, 1, _refs(199), _proof(_leaf(0, 120)));
        assertTrue(registry.proofBlockChunkAuthenticated(proofId, 1));
        assertFalse(registry.proofBlockChunkAuthenticated(proofId, 0));
        assertTrue(registry.proofPeriodEndBlockAuthenticated(proofId));
        vm.expectRevert(AntseedEpochWashTradingRegistry.IncompleteBlockAuthentication.selector);
        registry.finalizeSellerProof(proofId);

        registry.authenticateBlockReferences(proofId, 0, _refs(120), _proof(_leaf(1, 199)));
        vm.prank(address(0xD00D));
        registry.finalizeSellerProof(proofId);

        assertTrue(registry.proofFinalized(proofId));
        assertEq(registry.proofAuthenticatedBlockReferenceCount(proofId), 2);
        assertEq(registry.proofAuthenticatedBlockChunkCount(proofId), 2);
        assertEq(registry.provenWashVolume(SELLER_A, 0), 300);
        assertTrue(registry.isProvenWashTrader(SELLER_A));
    }

    function test_cannotFinalizeWithoutAuthenticatedPeriodEndBlock() public {
        // All references are canonical, but none of them is block 199.
        bytes32 proofId = _stage(0, _journalWith(SELLER_A, 100, 199, 120, 150, 300, 1000, bytes32(uint256(71))));
        registry.authenticateBlockReferences(proofId, 0, _refs(120), _proof(_leaf(1, 150)));
        registry.authenticateBlockReferences(proofId, 1, _refs(150), _proof(_leaf(0, 120)));
        assertEq(registry.proofAuthenticatedBlockChunkCount(proofId), 2);
        assertFalse(registry.proofPeriodEndBlockAuthenticated(proofId));

        vm.expectRevert(AntseedEpochWashTradingRegistry.PeriodEndBlockNotAuthenticated.selector);
        registry.finalizeSellerProof(proofId);
        assertFalse(registry.proofFinalized(proofId));
        assertFalse(registry.isProvenWashTrader(SELLER_A));
    }

    function test_rejectsNonCanonicalWrongChunkAndReplay() public {
        bytes32 proofId = _stage(0, _journal(300, bytes32(uint256(71))));
        bytes32[] memory proof = _proof(_leaf(1, 199));
        IAntseedEpochWashTradingRegistry.BlockRef[] memory refs = _refs(120);
        refs[0].blockHash = bytes32(uint256(999));
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NonCanonicalBlock.selector, 120));
        registry.authenticateBlockReferences(proofId, 0, refs, proof);

        // A block the store does not hold reverts inside the store; the registry maps it to its own error.
        refs[0].number = 121;
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.NonCanonicalBlock.selector, 121));
        registry.authenticateBlockReferences(proofId, 0, refs, proof);

        refs = _refs(120);
        proof[0] = bytes32(uint256(999));
        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidBlockAuthenticationChunk.selector);
        registry.authenticateBlockReferences(proofId, 0, refs, proof);

        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidBlockAuthenticationChunk.selector);
        registry.authenticateBlockReferences(proofId, 2, refs, proof);

        vm.expectRevert(AntseedEpochWashTradingRegistry.EmptyBlockReferenceChunk.selector);
        registry.authenticateBlockReferences(proofId, 0, new IAntseedEpochWashTradingRegistry.BlockRef[](0), proof);

        proof = _proof(_leaf(1, 199));
        registry.authenticateBlockReferences(proofId, 0, refs, proof);
        vm.expectRevert(
            abi.encodeWithSelector(
                AntseedEpochWashTradingRegistry.BlockAuthenticationChunkAlreadySubmitted.selector, proofId, 0
            )
        );
        registry.authenticateBlockReferences(proofId, 0, refs, proof);
    }

    function test_rejectsAuthenticationAndFinalizationOfUnknownOrFinalizedProof() public {
        bytes32 unknown = bytes32(uint256(1234));
        IAntseedEpochWashTradingRegistry.BlockRef[] memory refs = _refs(120);
        bytes32[] memory proof = _proof(_leaf(1, 199));
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.SellerProofNotStaged.selector, unknown));
        registry.finalizeSellerProof(unknown);
        vm.expectRevert(abi.encodeWithSelector(AntseedEpochWashTradingRegistry.SellerProofNotStaged.selector, unknown));
        registry.authenticateBlockReferences(unknown, 0, refs, proof);

        bytes32 proofId = _finalize(0, _journal(300, bytes32(uint256(71))));
        vm.expectRevert(
            abi.encodeWithSelector(AntseedEpochWashTradingRegistry.SellerProofAlreadyFinalized.selector, proofId)
        );
        registry.authenticateBlockReferences(proofId, 0, refs, proof);
    }

    // ---------------------------------------------------------------------
    // Helpers: deployment and epochs
    // ---------------------------------------------------------------------

    function _deploy(uint256 thresholdBps, uint128 minVolume) internal returns (AntseedEpochWashTradingRegistry) {
        return new AntseedEpochWashTradingRegistry(
            address(verifier),
            verifier.VERIFIER_HASH(),
            address(blockhashStore),
            SELLER_VKEY,
            address(schedule),
            thresholdBps,
            minVolume
        );
    }

    function _expectDeployRevert(bytes32 vKey, address gate, uint256 thresholdBps, uint128 minVolume, bytes4 selector)
        internal
    {
        bytes32 expectedHash = verifier.VERIFIER_HASH();
        vm.expectRevert(selector);
        new AntseedEpochWashTradingRegistry(
            address(verifier), expectedHash, address(blockhashStore), vKey, gate, thresholdBps, minVolume
        );
    }

    /// @dev Records `firstNumber` as the first block of `epoch` on the current registry.
    function _record(uint256 epoch, uint64 firstNumber) internal {
        registry.recordEpochStartBlock(epoch, headers[firstNumber], headers[firstNumber - 1]);
    }

    function _expectInvalidHeader(bytes memory first, bytes memory previous) internal {
        vm.expectRevert(AntseedEpochWashTradingRegistry.InvalidHeader.selector);
        registry.recordEpochStartBlock(2, first, previous);
    }

    // ---------------------------------------------------------------------
    // Helpers: RLP headers
    // ---------------------------------------------------------------------

    /// @dev Adds a block to the mock chain, linked to the previous block when it exists.
    function _mine(uint64 number, uint256 timestamp) internal {
        bytes memory parent = headers[number - 1];
        bytes32 parentHash = parent.length == 0 ? keccak256(abi.encode("parent", number)) : keccak256(parent);
        bytes memory header = _header(parentHash, number, timestamp);
        headers[number] = header;
        blockhashStore.set(number, keccak256(header));
    }

    function _header(bytes32 parentHash, uint64 number, uint256 timestamp) internal pure returns (bytes memory) {
        return _headerRaw(_rlpBytes32(parentHash), _rlpUint(number), _rlpUint(timestamp));
    }

    /// @dev Sixteen-field block header with caller-encoded parent hash,
    ///      number and timestamp items; the other fields are arbitrary.
    function _headerRaw(bytes memory parentHashItem, bytes memory numberItem, bytes memory timestampItem)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory payload = abi.encodePacked(
            parentHashItem,
            _rlpBytes32(keccak256("ommers")),
            hex"94",
            bytes20(address(0xFEE)),
            _rlpBytes32(keccak256("state")),
            _rlpBytes32(keccak256("transactions")),
            _rlpBytes32(keccak256("receipts")),
            hex"b90100",
            new bytes(256)
        );
        payload = abi.encodePacked(
            payload,
            hex"80",
            numberItem,
            _rlpUint(30_000_000),
            _rlpUint(12_345_678),
            timestampItem,
            hex"80",
            _rlpBytes32(keccak256("mix")),
            hex"880000000000000000",
            _rlpUint(1_000_000_000)
        );
        return abi.encodePacked(hex"f9", uint16(payload.length), payload);
    }

    function _rlpBytes32(bytes32 value) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"a0", value);
    }

    function _rlpUint(uint256 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"80";
        if (value < 0x80) return abi.encodePacked(uint8(value));
        uint256 length;
        for (uint256 rest = value; rest != 0; rest >>= 8) {
            ++length;
        }
        bytes memory encoded = new bytes(length + 1);
        encoded[0] = bytes1(uint8(0x80 + length));
        for (uint256 index; index < length; ++index) {
            encoded[length - index] = bytes1(uint8(value >> (8 * index)));
        }
        return encoded;
    }

    function _tail(bytes memory data, uint256 from) internal pure returns (bytes memory tail) {
        tail = new bytes(data.length - from);
        for (uint256 index; index < tail.length; ++index) {
            tail[index] = data[from + index];
        }
    }

    // ---------------------------------------------------------------------
    // Helpers: proofs
    // ---------------------------------------------------------------------

    function _finalize(uint256 epoch, AntseedEpochWashTradingRegistry.SellerJournal memory journal)
        internal
        returns (bytes32 proofId)
    {
        proofId = _stage(epoch, journal);
        _authenticateAll(proofId);
        registry.finalizeSellerProof(proofId);
    }

    function _stage(uint256 epoch, AntseedEpochWashTradingRegistry.SellerJournal memory journal)
        internal
        returns (bytes32 proofId)
    {
        (bytes memory values, bytes memory proof) = _submission(journal);
        verifier.expect(SELLER_VKEY, values, proof);
        proofId = registry.stageSellerProof(epoch, values, proof);
        assertEq(proofId, keccak256(values));
    }

    function _expectStageRevert(
        uint256 epoch,
        AntseedEpochWashTradingRegistry.SellerJournal memory journal,
        bytes4 selector
    ) internal {
        _expectStageRevert(epoch, journal, abi.encodeWithSelector(selector));
    }

    function _expectStageRevert(
        uint256 epoch,
        AntseedEpochWashTradingRegistry.SellerJournal memory journal,
        bytes memory expected
    ) internal {
        (bytes memory values, bytes memory proof) = _submission(journal);
        verifier.expect(SELLER_VKEY, values, proof);
        vm.expectRevert(expected);
        registry.stageSellerProof(epoch, values, proof);
    }

    function _submission(AntseedEpochWashTradingRegistry.SellerJournal memory journal)
        internal
        pure
        returns (bytes memory values, bytes memory proof)
    {
        values = abi.encode(journal);
        proof = hex"1234";
    }

    /// @dev Epoch 0 journal for the default seller with a total volume of 1000.
    function _journal(uint128 washVolume, bytes32 evidenceDigest)
        internal
        view
        returns (AntseedEpochWashTradingRegistry.SellerJournal memory)
    {
        return _journalFor(SELLER_A, 0, washVolume, 1000, evidenceDigest);
    }

    /// @dev Journal covering exactly `epoch`, referencing a block inside the
    ///      epoch and the period-end block.
    function _journalFor(address seller, uint256 epoch, uint128 washVolume, uint128 totalVolume, bytes32 evidenceDigest)
        internal
        view
        returns (AntseedEpochWashTradingRegistry.SellerJournal memory)
    {
        (uint64 start, uint64 end) = registry.epochPeriod(epoch);
        return _journalWith(seller, start, end, start + 20, end, washVolume, totalVolume, evidenceDigest);
    }

    function _journalWith(
        address seller,
        uint64 periodStartBlock,
        uint64 periodEndBlock,
        uint64 firstReference,
        uint64 secondReference,
        uint128 washVolume,
        uint128 totalVolume,
        bytes32 evidenceDigest
    ) internal view returns (AntseedEpochWashTradingRegistry.SellerJournal memory journal) {
        journal = AntseedEpochWashTradingRegistry.SellerJournal({
            schemaVersion: 1,
            chainId: 8453,
            periodStartBlock: periodStartBlock,
            periodEndBlock: periodEndBlock,
            seller: seller,
            provenWashVolume: washVolume,
            totalSellerVolume: totalVolume,
            evidenceDigest: evidenceDigest,
            blockReferenceCount: 2,
            blockAuthenticationChunkSize: 1,
            blockAuthenticationChunkCount: 2,
            blockAuthenticationRoot: keccak256(abi.encode(_leaf(0, firstReference), _leaf(1, secondReference)))
        });
    }

    /// @dev Authenticates the two references `_journalFor` commits to.
    function _authenticateAll(bytes32 proofId) internal {
        (uint64 start, uint64 end) = registry.proofPeriod(proofId);
        registry.authenticateBlockReferences(proofId, 0, _refs(start + 20), _proof(_leaf(1, end)));
        registry.authenticateBlockReferences(proofId, 1, _refs(end), _proof(_leaf(0, start + 20)));
    }

    /// @dev Single canonical reference, with the hash the mock store holds.
    function _refs(uint64 number) internal view returns (IAntseedEpochWashTradingRegistry.BlockRef[] memory refs) {
        refs = new IAntseedEpochWashTradingRegistry.BlockRef[](1);
        refs[0] = IAntseedEpochWashTradingRegistry.BlockRef(number, blockhashStore.getBlockhash(number));
    }

    function _proof(bytes32 sibling) internal pure returns (bytes32[] memory proof) {
        proof = new bytes32[](1);
        proof[0] = sibling;
    }

    function _leaf(uint32 index, uint64 number) internal view returns (bytes32) {
        return keccak256(abi.encode(index, _refs(number)));
    }
}
