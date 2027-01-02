// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {AntseedWorkers} from "../../workers/AntseedWorkers.sol";
import {IEvidenceVerifier} from "../../workers/IEvidenceVerifier.sol";
import {SelfStatedEvidence} from "../../workers/SelfStatedEvidence.sol";

/// @dev Grants whatever level and machine its evidence names, so the handler can register at levels 2 and 3,
///      and voids a machine when the handler asks.
contract NamedLevelEvidence is IEvidenceVerifier {
    function check(address, address, bytes32, bytes calldata evidence)
        external
        pure
        returns (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil)
    {
        (deviceClass, deviceId, level, validUntil) = abi.decode(evidence, (bytes32, bytes32, uint8, uint48));
        measurement = keccak256("image");
    }

    function voidAt(AntseedWorkers registry, bytes32 deviceId) external {
        registry.voidDevice(deviceId);
    }
}

/// @dev Drives the registry with random registrations, departures by call and by signature, time jumps, voided
///      machines and the retirement and distrust of a verifier, and keeps a plain model of what each worker's
///      standing should be.
contract WorkersHandler is Test {
    AntseedWorkers public workers;
    SelfStatedEvidence public weak;
    NamedLevelEvidence public strong;

    uint256 internal constant WORKERS = 4;
    uint256 internal constant MACHINES = 3;
    uint256[2] internal operatorKeys = [uint256(0xA1), uint256(0xA2)];

    struct Model {
        bool registered;
        address operator;
        address verifier;
        uint8 level;
        uint48 until;
        bytes32 deviceId;
    }

    mapping(address => Model) public model;
    mapping(address => uint256) public expectedCount;
    mapping(bytes32 => bool) public voided;
    bool public strongRetired;
    bool public strongDistrusted;
    uint256 public registrations;
    uint256 public revocations;
    uint256 public refusals;
    uint256 public calls;
    /// @dev Calls that had to be refused and went through. Counted, not reverted: a revert in a handler is
    ///      rolled back and would hide it.
    uint256 public forbidden;

    constructor() {
        workers = new AntseedWorkers(address(0xC4A7)); // no channel is read in this test
        weak = new SelfStatedEvidence();
        strong = new NamedLevelEvidence();
        workers.approveVerifier(address(weak), 1);
        workers.approveVerifier(address(strong), 3);
    }

    function workerAt(uint256 index) public pure returns (address) {
        return vm.addr(_key(index));
    }

    function workerCount() external pure returns (uint256) {
        return WORKERS;
    }

    function machineAt(uint256 index) public pure returns (bytes32) {
        return keccak256(abi.encode("machine", index % MACHINES));
    }

    function _key(uint256 index) internal pure returns (uint256) {
        return 0x1000 + (index % WORKERS);
    }

    function _sign(uint256 pk, bytes32 structHash) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", workers.domainSeparator(), structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _registerSig(uint256 workerSeed, address operator, address verifier, bytes memory evidence, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        address worker = workerAt(workerSeed);
        return _sign(
            _key(workerSeed),
            keccak256(
                abi.encode(
                    workers.REGISTER_TYPEHASH(),
                    worker,
                    operator,
                    verifier,
                    keccak256(evidence),
                    workers.periodCount(worker),
                    deadline
                )
            )
        );
    }

    function register(uint256 workerSeed, uint256 operatorSeed, uint8 levelSeed, uint256 machineSeed, uint32 validity)
        external
    {
        address worker = workerAt(workerSeed);
        address operator = vm.addr(operatorKeys[operatorSeed % 2]);
        uint8 level = 1 + levelSeed % 3;
        bytes32 machine = machineAt(machineSeed);
        bool useStrong = level > 1 && !strongRetired && !strongDistrusted && !voided[machine];
        if (!useStrong) (level, machine) = (1, bytes32(0));
        address verifier = useStrong ? address(strong) : address(weak);
        uint48 until = uint48(vm.getBlockTimestamp() + bound(validity, 1, 200 days));
        bytes memory evidence = useStrong
            ? abi.encode(keccak256("class"), machine, level, until)
            : abi.encode(keccak256("class"), until, bytes32(0));

        uint256 deadline = vm.getBlockTimestamp() + 1;
        bytes memory workerSig = _registerSig(workerSeed, operator, verifier, evidence, deadline);
        vm.prank(operator);
        workers.register(worker, operator, verifier, evidence, deadline, workerSig, "");

        uint48 cap = uint48(vm.getBlockTimestamp()) + workers.MAX_VALIDITY();
        model[worker] = Model(true, operator, verifier, level, until > cap ? cap : until, machine);
        expectedCount[worker]++;
        registrations++;
        calls++;
    }

    /// @dev A machine that was voided, or a verifier that no longer registers, must be refused.
    function refusedRegistration(uint256 workerSeed, uint256 machineSeed) external {
        bytes32 machine = machineAt(machineSeed);
        if (!voided[machine] && !strongRetired && !strongDistrusted) {
            calls++;
            return;
        }
        address worker = workerAt(workerSeed);
        address operator = vm.addr(operatorKeys[0]);
        uint48 until = uint48(vm.getBlockTimestamp() + 1 days);
        bytes memory evidence = abi.encode(keccak256("class"), machine, uint8(2), until);
        uint256 deadline = vm.getBlockTimestamp() + 1;
        bytes memory workerSig = _registerSig(workerSeed, operator, address(strong), evidence, deadline);
        vm.prank(operator);
        try workers.register(worker, operator, address(strong), evidence, deadline, workerSig, "") {
            forbidden++; // a voided machine or a retired verifier registered a worker
        } catch {}
        refusals++;
        calls++;
    }

    function revokeByOperator(uint256 workerSeed) external {
        address worker = workerAt(workerSeed);
        Model storage m = model[worker];
        if (!m.registered || vm.getBlockTimestamp() >= m.until) {
            calls++;
            return;
        }
        vm.prank(m.operator);
        workers.revoke(worker);
        m.until = uint48(vm.getBlockTimestamp());
        revocations++;
        calls++;
    }

    function revokeByWorker(uint256 workerSeed) external {
        address worker = workerAt(workerSeed);
        Model storage m = model[worker];
        if (!m.registered || vm.getBlockTimestamp() >= m.until) {
            calls++;
            return;
        }
        vm.prank(worker);
        workers.revoke(worker);
        m.until = uint48(vm.getBlockTimestamp());
        revocations++;
        calls++;
    }

    /// @dev By signature: the worker's own, or its operator's.
    function revokeBySignature(uint256 workerSeed, bool byOperator) external {
        address worker = workerAt(workerSeed);
        Model storage m = model[worker];
        if (!m.registered || vm.getBlockTimestamp() >= m.until) {
            calls++;
            return;
        }
        uint256 signer = _key(workerSeed);
        if (byOperator) signer = m.operator == vm.addr(operatorKeys[0]) ? operatorKeys[0] : operatorKeys[1];
        uint256 deadline = vm.getBlockTimestamp() + 1;
        uint256 number = workers.periodCount(worker) - 1;
        uint256 registeredAt = workers.periodOf(worker, number).from;
        bytes memory signature = _sign(
            signer, keccak256(abi.encode(workers.REVOKE_TYPEHASH(), worker, number, registeredAt, deadline))
        );
        workers.revokeBySig(worker, deadline, signature);
        m.until = uint48(vm.getBlockTimestamp());
        revocations++;
        calls++;
    }

    function strangerCannotRevoke(uint256 workerSeed, address stranger) external {
        address worker = workerAt(workerSeed);
        Model storage m = model[worker];
        if (!m.registered || vm.getBlockTimestamp() >= m.until || stranger == m.operator || stranger == worker) {
            calls++;
            return;
        }
        vm.prank(stranger);
        try workers.revoke(worker) {
            forbidden++; // a stranger revoked a worker
        } catch {}
        calls++;
    }

    function warp(uint32 jump) external {
        vm.warp(vm.getBlockTimestamp() + bound(jump, 1, 40 days));
        calls++;
    }

    function voidMachine(uint256 machineSeed) external {
        bytes32 machine = machineAt(machineSeed);
        if (strongDistrusted) {
            // A distrusted verifier records nothing more.
            try strong.voidAt(workers, machine) {
                forbidden++; // a distrusted verifier voided a machine
            } catch {}
            calls++;
            return;
        }
        strong.voidAt(workers, machine);
        voided[machine] = true;
        calls++;
    }

    function retireStrong() external {
        if (strongRetired || strongDistrusted) {
            calls++;
            return;
        }
        workers.retireVerifier(address(strong));
        strongRetired = true;
        calls++;
    }

    function distrustStrong() external {
        if (strongDistrusted) {
            calls++;
            return;
        }
        workers.distrustVerifier(address(strong));
        strongDistrusted = true;
        calls++;
    }
}

/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: deep-fuzz.invariant.fail-on-revert = true
/// forge-config: snapshot.invariant.fail-on-revert = true
contract AntseedWorkersInvariant is Test {
    WorkersHandler handler;
    AntseedWorkers workers;

    function setUp() public {
        vm.warp(1_800_000_000);
        handler = new WorkersHandler();
        workers = handler.workers();
        targetContract(address(handler));
    }

    /// @notice Whose worker a key is follows only from its last registration, departure and expiry. Its level
    ///         follows from that and from the trust in its verifier and machine. No other path changes either.
    function invariant_standingMatchesTheModel() public view {
        uint48 nowTime = uint48(vm.getBlockTimestamp());
        for (uint256 i = 0; i < handler.workerCount(); ++i) {
            address worker = handler.workerAt(i);
            (bool registered, address operator, address verifier, uint8 level, uint48 until, bytes32 machine) =
                handler.model(worker);
            bool member = registered && nowTime < until;
            bool trusted =
                !(verifier == address(handler.strong()) && (handler.strongDistrusted() || handler.voided(machine)));

            (address gotOperator, uint8 gotLevel, uint48 gotUntil) = workers.status(worker);
            assertEq(gotOperator, member ? operator : address(0), "operator");
            assertEq(gotLevel, member && trusted ? level : 0, "level");
            assertEq(gotUntil, member ? until : 0, "until");

            for (uint8 minLevel = 1; minLevel <= 3; ++minLevel) {
                assertEq(workers.isLive(worker, operator, minLevel), member && trusted && level >= minLevel, "isLive");
            }
            assertEq(workers.wasWorkerOf(worker, operator, nowTime), member, "whose worker it is ignores trust");
            assertEq(workers.periodCount(worker), handler.expectedCount(worker), "registration number");
        }
    }

    /// @notice History is append-only, ordered and never overlaps, and no registration outlives the cap.
    function invariant_historyIsOrderedAndBounded() public view {
        for (uint256 i = 0; i < handler.workerCount(); ++i) {
            address worker = handler.workerAt(i);
            uint256 count = workers.periodCount(worker);
            for (uint256 p = 0; p < count; ++p) {
                AntseedWorkers.Period memory period = workers.periodOf(worker, p);
                assertLe(period.from, period.until, "a period never ends before it starts");
                assertLe(period.until - period.from, workers.MAX_VALIDITY(), "validity cap");
                assertTrue(period.level >= 1 && period.level <= 3, "level range");
                assertTrue(period.level == 1 || period.deviceId != bytes32(0), "from level 2 the machine is named");
                assertTrue(period.level < 3 || period.measurement != bytes32(0), "level 3 names its software");
                if (p != 0) assertLe(workers.periodOf(worker, p - 1).until, period.from, "no overlap");
            }
        }
    }

    /// @notice A voided machine has no level at any time, under any worker.
    function invariant_aVoidedMachineHasNoLevelAnywhere() public view {
        for (uint256 i = 0; i < handler.workerCount(); ++i) {
            address worker = handler.workerAt(i);
            uint256 count = workers.periodCount(worker);
            for (uint256 p = 0; p < count; ++p) {
                AntseedWorkers.Period memory period = workers.periodOf(worker, p);
                if (period.from == period.until || !workers.deviceVoided(period.verifier, period.deviceId)) continue;
                (, uint8 level,) = workers.statusAt(worker, period.from);
                assertEq(level, 0, "a voided machine kept a level");
                assertTrue(workers.wasWorkerOf(worker, period.operator, period.from), "but the worker was registered");
            }
        }
    }

    /// @notice Nothing the handler expected to be refused ever went through.
    function invariant_nothingForbiddenWentThrough() public view {
        assertEq(handler.forbidden(), 0, "a call that had to be refused went through");
    }

    /// @notice Confirm every invariant sequence actually drove handler actions without reverting.
    function afterInvariant() public view {
        assertGt(handler.calls(), 0, "invariant campaign executed no calls");
    }
}
