// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IAntseedChannelState} from "../interfaces/IAntseedChannelState.sol";
import {IEvidenceVerifier} from "./IEvidenceVerifier.sol";

/// @dev Delegated seller contracts (such as AntseedColonyPool / AntseedSellerDelegation) expose
///      `isOperator(address)` so their authorized operators can manage workers for the seller contract.
interface ISellerOperatorRegistry {
    function isOperator(address candidate) external view returns (bool);
}

/**
 * @title AntseedWorkers
 * @notice Hardware-agnostic worker registry and per-inference receipt verifier.
 *
 *         It never learns what a machine is. A worker is an address. What the worker proved about its
 *         hardware is a level and an opaque label, written here by an evidence verifier the owner approved.
 *         A new kind of machine is a new verifier, never a change to this contract.
 *
 *         From chain state it answers three questions about one inference: did the buyer and the worker both
 *         sign it (`inferenceSigned`), is it included in the channel's latest settled receipt tree
 *         (`inferenceSettled`), and what had the worker proved about its machine at that time
 *         (`deviceBehind`). `inferenceSettled` is a latest-settlement inclusion check: it does not certify
 *         individual receipt costs or prevent two distinct leaves in the same signed tree from claiming
 *         overlapping shares of `settled`.
 *
 *         It holds no funds, and AntseedChannels is not changed: each inference is a receipt, the worker signs
 *         the receipt, receipts are the leaves of one tree, and both signatures commit to the same receipt
 *         hash. Metadata v6 adds the receipt root as the tenth ABI head word, immediately after the services
 *         offset. It is not appended after the services data or the optional worker-attribution tail.
 *
 *         The owner decides which verifiers count. It can distrust a verifier, which voids the level of every
 *         worker that verifier registered, but it cannot add or change a worker or end a registration. A
 *         verifier can void its word for one machine. Neither undoes the fact that a worker was registered for
 *         its operator: that rests on the worker's signature and the operator's consent alone.
 *         `deviceBehind`, `periodAt` and `periodOf` name the verifier, so a buyer can apply a stricter list.
 */
contract AntseedWorkers is EIP712, Ownable2Step {
    // ─── Evidence levels ────────────────────────────────────────────────────────
    // A level says how strong the proof is, never which hardware it is.

    uint8 public constant LEVEL_SELF = 1; // the worker's own signed statement
    uint8 public constant LEVEL_DEVICE = 2; // a hardware vendor vouches for the machine
    uint8 public constant LEVEL_MEASURED = 3; // a hardware quote covers the running code and names the worker's key

    /// @notice Evidence goes stale (firmware and revocation lists move on), so no registration outlives this.
    uint48 public constant MAX_VALIDITY = 90 days;

    bytes32 public constant REGISTER_TYPEHASH = keccak256(
        "Register(address worker,address operator,address verifier,bytes32 evidenceHash,uint256 period,uint256 deadline)"
    );
    bytes32 public constant REVOKE_TYPEHASH = keccak256("Revoke(address worker,uint256 period,uint256 registeredAt,uint256 deadline)");
    bytes32 public constant BINDING_TYPEHASH =
        keccak256("WorkerBinding(uint256 chainId,address registry,address worker,address operator,uint256 period)");

    bytes32 public constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");
    bytes32 public constant RECEIPT_TYPEHASH = keccak256(
        "InferenceReceipt(bytes32 channelId,uint64 index,address worker,bytes32 requestHash,bytes32 responseHash,uint128 cost,uint128 cumulativeAmount,uint48 servedAt)"
    );

    /// @dev Metadata version that carries a receipt root, and the byte range of that root. The root follows
    ///      metadata v5's head (the version word, seven counters and the services offset), so the first four
    ///      words still decode as AntseedStats reads them, and a worker-attribution tail after the encoding is
    ///      unaffected.
    uint256 public constant RECEIPT_METADATA_VERSION = 6;
    uint256 internal constant ROOT_START = 9 * 32;
    uint256 internal constant ROOT_END = 10 * 32;

    /// @notice Receipts are the leaves of a tree of this depth, empty leaves being zero. A proof is this many
    ///         hashes however long a channel runs, and an inference number has exactly one place in the tree.
    uint256 public constant RECEIPT_TREE_DEPTH = 32;

    // ─── Verifiers ──────────────────────────────────────────────────────────────

    /// @dev Approved: registers workers. Retired: registers no more, what it registered still counts.
    ///      Distrusted: no level it granted counts, past or present, and it voids no more machines.
    ///      Distrust is final.
    enum VerifierStatus {
        None,
        Approved,
        Retired,
        Distrusted
    }

    struct Verifier {
        VerifierStatus status;
        uint8 maxLevel; // the strongest level this verifier may grant
        address predecessor; // the verifier it replaced. Zero when none
        uint32 inherited; // how many of the predecessor's voided machines it started out with
        uint32 voids; // how many machines it has voided itself
    }

    mapping(address => Verifier) public verifiers;

    // ─── Workers ────────────────────────────────────────────────────────────────

    /// @dev One registration. A worker's periods are append-only, ordered and never overlap.
    struct Period {
        address operator; // the seller or pool the worker serves
        uint48 from;
        uint48 until;
        address verifier;
        uint8 level;
        bytes32 deviceClass;
        bytes32 measurement; // the software the evidence covers, zero when it covers none
        bytes32 deviceId; // the machine, as its verifier names it; zero when the evidence names none
    }

    mapping(address worker => Period[]) internal _periods;

    /// @dev The machines a verifier has voided itself, numbered from 1 in the order it voided them. Zero when
    ///      it has not voided the machine. Final.
    mapping(address verifier => mapping(bytes32 deviceId => uint32)) internal _voidNumber;

    // ─── Receipts ───────────────────────────────────────────────────────────────

    struct Receipt {
        bytes32 channelId;
        uint64 index; // position in the channel, from 1
        address worker; // the key that served it
        bytes32 requestHash; // what was asked
        bytes32 responseHash; // what was answered
        uint128 cost; // USDC base units charged for this inference
        uint128 cumulativeAmount; // channel total after it
        uint48 servedAt; // the timestamp of the newest block the worker had seen when it served, never its own clock
    }

    // ─── Events and errors ──────────────────────────────────────────────────────

    event VerifierApproved(address indexed verifier, uint8 maxLevel);
    event VerifierReplaces(address indexed verifier, address indexed predecessor, uint32 inherited);
    event VerifierRetired(address indexed verifier);
    event VerifierDistrusted(address indexed verifier);
    /// @param period The number of this registration in the worker's history, from 0. A registration that
    ///               was still running ends at `from`.
    event WorkerRegistered(
        address indexed worker,
        address indexed operator,
        address indexed verifier,
        uint256 period,
        bytes32 deviceClass,
        bytes32 measurement,
        bytes32 deviceId,
        uint8 level,
        uint48 from,
        uint48 until,
        bytes32 evidenceHash
    );
    /// @param by The party that ended it: the operator, a delegated operator (`isOperator`) of a contract
    ///           operator, or the worker itself (by revoking directly, by signature, or by registering again).
    ///           A registration that expires ends without this event.
    event WorkerRevoked(address indexed worker, address indexed operator, address indexed by, uint256 period);
    event DeviceVoided(address indexed verifier, bytes32 indexed deviceId);

    error InvalidAddress();
    error InvalidLevel();
    error InvalidVerifierStatus();
    error SignatureExpired();
    error VerifierNotApproved();
    error InvalidWorkerSignature();
    error InvalidSignature();
    error OperatorDidNotConsent();
    error LevelNotAllowed();
    error EvidenceExpired();
    error NotRegistered();
    error NotAuthorized();
    error InvalidDevice();
    error InvalidMeasurement();
    error DeviceWasVoided();
    error InvalidInheritance();
    error OwnershipRenounceDisabled();

    /// @notice The payment channels this contract answers about. Fixed, so no caller can point a proof at a
    ///         look-alike contract.
    IAntseedChannelState public immutable channels;

    constructor(address channels_) EIP712("AntseedWorkers", "1") Ownable(msg.sender) {
        if (channels_ == address(0)) revert InvalidAddress();
        channels = IAntseedChannelState(channels_);
    }

    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ─── Owner: which kinds of evidence count ───────────────────────────────────

    function approveVerifier(address verifier, uint8 maxLevel) external onlyOwner {
        _approve(verifier, maxLevel, address(0), 0);
    }

    /**
     * @notice Approves a verifier that replaces another one: a new deployment, a new set of attestors. It
     *         starts out with the first `inherited` machines its predecessor voided, in the order the
     *         predecessor voided them, and with whatever the predecessor started out with itself. Such a
     *         machine cannot register through it and gets no level from it, and there is no gap in which
     *         it could.
     *
     *         The owner states the number it has read from the predecessor's `DeviceVoided` events, so a
     *         void slipped in while the approval is on its way is not taken over unseen. What is taken over
     *         stays for good. From then on each verifier voids for itself: what the predecessor voids later
     *         does not reach the replacement, so holding an old verifier's keys gives no hold over the new
     *         one's workers, and what the replacement voids does not reach back. The predecessor is not
     *         retired by this. Use it only when both name a machine the same way.
     */
    function approveSuccessor(address verifier, uint8 maxLevel, address predecessor, uint32 inherited)
        external
        onlyOwner
    {
        Verifier storage replaced = verifiers[predecessor];
        if (replaced.status == VerifierStatus.None) revert InvalidVerifierStatus();
        if (inherited > replaced.voids) revert InvalidInheritance();
        _approve(verifier, maxLevel, predecessor, inherited);
        emit VerifierReplaces(verifier, predecessor, inherited);
    }

    /// @dev A verifier is approved once, and only then is its predecessor set. The predecessor was known
    ///      before it, so the links never form a loop.
    function _approve(address verifier, uint8 maxLevel, address predecessor, uint32 inherited) internal {
        if (verifier.code.length == 0) revert InvalidAddress();
        if (maxLevel < LEVEL_SELF || maxLevel > LEVEL_MEASURED) revert InvalidLevel();
        if (verifiers[verifier].status != VerifierStatus.None) revert InvalidVerifierStatus();
        verifiers[verifier] = Verifier({
            status: VerifierStatus.Approved,
            maxLevel: maxLevel,
            predecessor: predecessor,
            inherited: inherited,
            voids: 0
        });
        emit VerifierApproved(verifier, maxLevel);
    }

    function retireVerifier(address verifier) external onlyOwner {
        if (verifiers[verifier].status != VerifierStatus.Approved) revert InvalidVerifierStatus();
        verifiers[verifier].status = VerifierStatus.Retired;
        emit VerifierRetired(verifier);
    }

    function distrustVerifier(address verifier) external onlyOwner {
        VerifierStatus current = verifiers[verifier].status;
        if (current != VerifierStatus.Approved && current != VerifierStatus.Retired) revert InvalidVerifierStatus();
        verifiers[verifier].status = VerifierStatus.Distrusted;
        emit VerifierDistrusted(verifier);
    }

    // ─── Registration ───────────────────────────────────────────────────────────

    /**
     * @notice The one 32-byte value every machine puts into its hardware evidence, whatever the format: a
     *         quote's report data, a GPU report's nonce, an attestation's client-data hash. It names this
     *         chain, this registry, the worker, the operator and how many times the worker has registered, so
     *         evidence is good for one registration: the machine proves itself again each time it registers.
     *         Nothing but a registration of this worker changes it.
     */
    function bindingOf(address worker, address operator) public view returns (bytes32) {
        return keccak256(
            abi.encode(BINDING_TYPEHASH, block.chainid, address(this), worker, operator, _periods[worker].length)
        );
    }

    /**
     * @notice Registers a worker for an operator. Anyone may submit it, so a worker never needs gas.
     * @param worker       The worker's signing address. It signs the Register message.
     * @param operator     The seller or pool it serves. It consents by being the caller, by a delegated
     *                     operator (`isOperator(msg.sender)` on a contract operator) calling directly, or by
     *                     `operatorSig` (an EOA key signature, ERC-1271 on a contract operator, or an EOA
     *                     signature by a delegated operator exposing `isOperator(signer)`).
     * @param verifier     The approved verifier for this kind of evidence.
     * @param evidence     What that verifier checks.
     * @param deadline     Last second the worker's signature may be used.
     * @param operatorSig  Empty when the caller is the operator, a delegated operator of a contract operator,
     *                     or when the worker operates itself.
     */
    function register(
        address worker,
        address operator,
        address verifier,
        bytes calldata evidence,
        uint256 deadline,
        bytes calldata workerSig,
        bytes calldata operatorSig
    ) external {
        if (worker == address(0) || operator == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired();
        Verifier memory approved = verifiers[verifier];
        if (approved.status != VerifierStatus.Approved) revert VerifierNotApproved();

        Period[] storage periods = _periods[worker];
        uint256 number = periods.length; // this registration's number: used up when the period is added below
        bytes32 evidenceHash = keccak256(evidence);
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(REGISTER_TYPEHASH, worker, operator, verifier, evidenceHash, number, deadline))
        );
        if (!_signedBy(digest, workerSig, worker)) revert InvalidWorkerSignature();
        if (!_operatorConsented(worker, operator, digest, operatorSig)) revert OperatorDidNotConsent();

        (bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, uint8 level, uint48 validUntil) =
            IEvidenceVerifier(verifier).check(worker, operator, bindingOf(worker, operator), evidence);
        if (level == 0 || level > approved.maxLevel) revert LevelNotAllowed();
        // From level 2 up the evidence is about one machine. The verifier names it, so it can be voided later.
        if (level >= LEVEL_DEVICE && deviceId == bytes32(0)) revert InvalidDevice();
        // At level 3 the hardware quote measures the running software, so measurement must be non-zero.
        if (level >= LEVEL_MEASURED && measurement == bytes32(0)) revert InvalidMeasurement();
        if (machineVoided(verifier, deviceId)) revert DeviceWasVoided();
        if (validUntil <= block.timestamp) revert EvidenceExpired();

        uint48 nowTime = uint48(block.timestamp);
        if (validUntil > nowTime + MAX_VALIDITY) validUntil = nowTime + MAX_VALIDITY;

        if (number != 0 && periods[number - 1].until > nowTime) {
            // Registering again ends the registration that was running. The worker signed for that.
            _end(worker, periods[number - 1], number - 1, worker);
        }
        periods.push(
            Period({
                operator: operator,
                from: nowTime,
                until: validUntil,
                verifier: verifier,
                level: level,
                deviceClass: deviceClass,
                measurement: measurement,
                deviceId: deviceId
            })
        );
        emit WorkerRegistered(
            worker, operator, verifier, number, deviceClass, measurement, deviceId, level, nowTime, validUntil, evidenceHash
        );
    }

    /// @notice Ends an active registration: callable by the worker, its operator, or an authorized delegated
    ///         operator (`isOperator(msg.sender)`) of a contract operator.
    function revoke(address worker) external {
        (Period storage period, uint256 index) = _currentPeriod(worker);
        if (
            msg.sender != worker && msg.sender != period.operator && !_isDelegatedOperator(period.operator, msg.sender)
        ) revert NotAuthorized();
        _end(worker, period, index, msg.sender);
    }

    /**
     * @notice Ends a registration by signature, so neither side needs gas or a way to make calls: signed by
     *         the worker, by its operator (an EOA key or ERC-1271 when the operator is a contract), or by an
     *         authorized delegated operator (`isOperator(signer)`) of a contract operator.
     *
     *         The signature names the registration it ends by its number and its start, so it works once
     *         and never ends another one. One made out for a later number ends that registration only if it
     *         begins in exactly the second the signature names, so a stray signature for the wrong number
     *         does no harm. It uses up nothing else: evidence the worker has prepared for its next
     *         registration stays good, whoever ends this one.
     */
    function revokeBySig(address worker, uint256 deadline, bytes calldata signature) external {
        if (block.timestamp > deadline) revert SignatureExpired();
        (Period storage period, uint256 index) = _currentPeriod(worker);
        bytes32 digest = _revokeDigest(worker, index, period.from, deadline);
        if (_signedBy(digest, signature, worker)) {
            _end(worker, period, index, worker);
        } else if (SignatureChecker.isValidSignatureNowCalldata(period.operator, digest, signature)) {
            _end(worker, period, index, period.operator);
        } else if (period.operator.code.length != 0) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
            if (err != ECDSA.RecoverError.NoError || !_isDelegatedOperator(period.operator, signer)) {
                revert InvalidSignature();
            }
            _end(worker, period, index, signer);
        } else {
            revert InvalidSignature();
        }
    }

    /// @notice What the worker or its operator signs to end the registration in force now. Reverts when the
    ///         worker has none.
    function revokeDigest(address worker, uint256 deadline) external view returns (bytes32) {
        (Period storage period, uint256 index) = _currentPeriod(worker);
        return _revokeDigest(worker, index, period.from, deadline);
    }

    /**
     * @notice A verifier takes back its word for one machine: a leaked device key, a report that should never
     *         have passed. The caller is the verifier, approved or retired. Nothing is recorded for an
     *         address the owner has not approved yet, or for a verifier the owner has distrusted.
     *
     *         Every level it granted on that machine stops counting, past and present, for every worker
     *         registered on it, and the machine cannot register through this verifier again, or through a
     *         verifier that replaces it from now on (see approveSuccessor). It is final and takes one call
     *         for the machine, not one per worker, so registering again does not outrun it. It ends no
     *         registration: a worker stays its operator's worker, at no level.
     */
    function voidDevice(bytes32 deviceId) external {
        if (deviceId == bytes32(0)) revert InvalidDevice();
        Verifier storage verifier = verifiers[msg.sender];
        if (verifier.status != VerifierStatus.Approved && verifier.status != VerifierStatus.Retired) {
            revert VerifierNotApproved();
        }
        if (_voidNumber[msg.sender][deviceId] != 0) return;
        _voidNumber[msg.sender][deviceId] = ++verifier.voids;
        emit DeviceVoided(msg.sender, deviceId);
    }

    /// @notice True when `verifier` itself has voided the machine.
    function deviceVoided(address verifier, bytes32 deviceId) public view returns (bool) {
        return _voidNumber[verifier][deviceId] != 0;
    }

    /// @notice True when the machine is void for `verifier`: it voided the machine itself, or it started out
    ///         with the machine voided (see approveSuccessor). At most two reads for each verifier it descends from.
    function machineVoided(address verifier, bytes32 deviceId) public view returns (bool) {
        if (deviceId == bytes32(0)) return false;
        if (_voidNumber[verifier][deviceId] != 0) return true;
        // What a verifier started out with: the first so-many machines its predecessor voided, and what
        // that predecessor had started out with in turn.
        Verifier storage link = verifiers[verifier];
        while (link.predecessor != address(0)) {
            if (link.inherited != 0) {
                uint32 number = _voidNumber[link.predecessor][deviceId];
                if (number != 0 && number <= link.inherited) return true;
            }
            link = verifiers[link.predecessor];
        }
        return false;
    }

    // ─── What a worker has proven ───────────────────────────────────────────────

    /// @notice How many times the worker has registered. Its next registration carries this number.
    function periodCount(address worker) external view returns (uint256) {
        return _periods[worker].length;
    }

    /// @notice One registration as recorded: its level as granted, its end as it stands now. Whether the
    ///         level still counts is not in the record: use `periodAt`, or check `verifiers` and
    ///         `machineVoided` for its verifier and machine.
    function periodOf(address worker, uint256 index) external view returns (Period memory) {
        return _periods[worker][index];
    }

    /// @notice The full record of the registration in force at time `at`, and whether its level still counts.
    ///         `found` is false when the worker had none then. `period.level` is the level as granted: it
    ///         counts only while `trusted` is true. Nothing is known about the future.
    function periodAt(address worker, uint48 at) external view returns (bool found, bool trusted, Period memory period) {
        uint256 index;
        (found, index) = _periodAt(worker, at);
        if (found) {
            period = _periods[worker][index];
            trusted = _trusted(_periods[worker][index]);
        }
    }

    /// @notice Who the worker was registered for at time `at`, and at which level. `operator` is zero when it
    ///         had no registration then. `level` is zero when it had none, or when what vouched for it has
    ///         since lost trust: its verifier was distrusted, or the machine is void for that verifier.
    ///
    ///         `operator` is final for any second that has passed. For the current second it is not: a
    ///         registration that ends now ends for this second too. This holds for `periodAt`, `wasLiveAt`
    ///         and `wasWorkerOf` as well, which is why the receipt proofs wait for the second to pass.
    function statusAt(address worker, uint48 at) public view returns (address operator, uint8 level, uint48 until) {
        (bool found, uint256 index) = _periodAt(worker, at);
        if (!found) return (address(0), 0, 0);
        Period storage period = _periods[worker][index];
        return (period.operator, _trusted(period) ? period.level : 0, period.until);
    }

    function status(address worker) external view returns (address operator, uint8 level, uint48 until) {
        return statusAt(worker, uint48(block.timestamp));
    }

    /// @notice True when `worker` is registered for `operator` with at least `minLevel` right now.
    function isLive(address worker, address operator, uint8 minLevel) external view returns (bool) {
        return wasLiveAt(worker, operator, minLevel, uint48(block.timestamp));
    }

    function wasLiveAt(address worker, address operator, uint8 minLevel, uint48 at) public view returns (bool) {
        (address registeredFor, uint8 level,) = statusAt(worker, at);
        return level != 0 && level >= minLevel && registeredFor == operator;
    }

    /// @notice True when `worker` was registered for `operator` at time `at`, whatever became of its evidence
    ///         since. The worker signed for it and the operator consented, and no later loss of trust in a
    ///         verifier or a machine changes that. Final once the second `at` has passed (see statusAt).
    function wasWorkerOf(address worker, address operator, uint48 at) public view returns (bool) {
        // Read from the record alone, so nothing about trust is on the path of a receipt proof.
        (bool found, uint256 index) = _periodAt(worker, at);
        return found && _periods[worker][index].operator == operator;
    }

    // ─── Receipts: one hash for each inference ──────────────────────────────────

    /// @notice The receipt hash. It is a leaf of the channel's receipt tree, and the EIP-712 struct hash of
    ///         what the worker signs.
    function leafOf(Receipt memory r) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                RECEIPT_TYPEHASH,
                r.channelId,
                r.index,
                r.worker,
                r.requestHash,
                r.responseHash,
                r.cost,
                r.cumulativeAmount,
                r.servedAt
            )
        );
    }

    /// @notice What the worker signs for an inference: the receipt, as typed data of this contract. It is not
    ///         a payment authorization and is worth nothing at AntseedChannels.
    function receiptDigest(Receipt memory r) public view returns (bytes32) {
        return _hashTypedDataV4(leafOf(r));
    }

    /// @notice What the buyer signs: the SpendingAuth of AntseedChannels, unchanged.
    function spendingDigest(bytes32 channelId, uint256 cumulativeAmount, bytes32 metadataHash) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, channelId, cumulativeAmount, metadataHash));
        return MessageHashUtils.toTypedDataHash(channels.domainSeparator(), structHash);
    }

    /// @notice The root of the receipt tree that holds `leaf` as inference number `index` (from 1), given the
    ///         sibling hashes from the leaf up. Zero when the proof is malformed.
    function rootFrom(bytes32 leaf, uint64 index, bytes32[] calldata siblings) public pure returns (bytes32 root) {
        if (index == 0 || index > 2 ** RECEIPT_TREE_DEPTH || siblings.length != RECEIPT_TREE_DEPTH) return bytes32(0);
        uint256 position = index - 1;
        root = leaf;
        for (uint256 i = 0; i < RECEIPT_TREE_DEPTH; ++i) {
            root = (position >> i) & 1 == 0
                ? keccak256(abi.encode(root, siblings[i]))
                : keccak256(abi.encode(siblings[i], root));
        }
    }

    /// @notice The receipt root inside `metadata`, or zero when the metadata carries none.
    function rootIn(bytes calldata metadata) public pure returns (bytes32) {
        if (metadata.length < ROOT_END) return bytes32(0);
        if (uint256(bytes32(metadata[0:32])) != RECEIPT_METADATA_VERSION) return bytes32(0);
        return bytes32(metadata[ROOT_START:ROOT_END]);
    }

    // ─── The three questions ────────────────────────────────────────────────────

    /**
     * @notice Did both sides sign for exactly this inference? It needs no settlement: whoever holds the
     *         channel's receipts and the two signatures can show it. True when:
     *         - the channel's buyer signed a SpendingAuth of `cumulativeAmount` over `metadata`,
     *         - the receipt is inference number `receipt.index` of the history that metadata commits to,
     *         - the worker named in the receipt signed the receipt, and
     *         - that worker was the channel's seller, or registered for it, at the time the receipt states.
     *
     *         Once true it stays true. Nothing that happens later undoes it: not the end of the registration,
     *         and not a loss of trust in the worker's verifier or machine (that changes `deviceBehind`, not
     *         who signed). For that reason it is given only for a second that has passed: a registration
     *         that ends now ends for the current second too, so a receipt dated now is not proven yet.
     *
     *         `receipt.servedAt` is what the worker and the buyer state. A worker dates a receipt by the
     *         newest block it has seen, never by its own clock: a receipt dated at a time its worker was not
     *         registered for the seller is never proven, unless the worker's key is the seller's own. A
     *         worker and a buyer who collude can sign a receipt dated back to any time the worker was
     *         registered, so a process that holds a seller to an unsettled proof should accept it only
     *         while the worker is still registered, or shortly after.
     * @param siblings The receipt's proof in the tree (see rootFrom).
     */
    function inferenceSigned(
        bytes calldata metadata,
        uint256 cumulativeAmount,
        Receipt calldata receipt,
        bytes32[] calldata siblings,
        bytes calldata buyerSig,
        bytes calldata workerSig
    ) external view returns (bool) {
        (address buyer, address seller,,,,,,,) = channels.channels(receipt.channelId);
        if (buyer == address(0)) return false;
        if (receipt.servedAt >= block.timestamp || receipt.cumulativeAmount > cumulativeAmount) return false;
        if (!_signedReceiptInHistory(metadata, receipt, siblings, seller, workerSig)) return false;
        return _signedBy(spendingDigest(receipt.channelId, cumulativeAmount, keccak256(metadata)), buyerSig, buyer);
    }

    /**
     * @notice Latest-settlement inclusion check for one inference receipt. True when:
     *         - `metadata` hashes to the channel's latest `settledMetadataHash`,
     *         - the receipt is included at `receipt.index` in the Merkle receipt tree committed by `metadata`,
     *         - `receipt.worker` signed the receipt and was the channel's seller, or registered for it, at
     *           `receipt.servedAt`,
     *         - `receipt.servedAt <= settledAt` and `receipt.servedAt < block.timestamp`, and
     *         - `receipt.cost <= receipt.cumulativeAmount <= settled`.
     *
     *         This check verifies inclusion in the latest settled tree only. It does not certify individual
     *         receipt costs or prevent two distinct leaves in the same signed tree from claiming overlapping
     *         shares of `settled`. Monotonic cumulative accounting is checked off-chain by the buyer before
     *         signing the tree root. Downstream payout contracts must cap total per-channel payouts at
     *         `settled`, pay each `receipt.index` at most once, and must not treat `receipt.cost` alone as a
     *         certified non-overlapping share of `settled`.
     *
     *         It answers for the latest settlement only. Each settlement replaces `settledMetadataHash`, and
     *         this contract cannot see whether the new tree extends the old one: the seller checks that before
     *         it settles. Like `inferenceSigned`, it is given only for a second that has passed, and a receipt
     *         dated after the block that settles it is rejected, so a seller settles or closes only once the
     *         chain has reached the newest receipt it wants included.
     * @param metadata The metadata of the latest settlement (it is in the ChannelSettled event).
     */
    function inferenceSettled(
        bytes calldata metadata,
        Receipt calldata receipt,
        bytes32[] calldata siblings,
        bytes calldata workerSig
    ) external view returns (bool) {
        (, address seller,, uint128 settled, bytes32 settledMetadataHash,, uint256 settledAt,,) =
            channels.channels(receipt.channelId);
        if (settledMetadataHash == bytes32(0) || keccak256(metadata) != settledMetadataHash) return false;
        // Reject receipts dated after the settlement block or claiming a cumulative total above `settled`.
        if (receipt.servedAt > settledAt || receipt.cumulativeAmount > settled) return false;
        if (receipt.servedAt >= block.timestamp) return false; // not final yet, see inferenceSigned
        return _signedReceiptInHistory(metadata, receipt, siblings, seller, workerSig);
    }

    /**
     * @notice What had the receipt's worker proved about its machine when it served, as a worker of the
     *         channel's seller? `level` is 0 when it was not registered for that seller then, or when what
     *         vouched for it has since lost trust.
     *
     *         It answers for the time the receipt states, and it does not check the receipt. Prove the receipt
     *         first with one of the two functions above. `verifier` is the contract that vouched, for callers
     *         that trust fewer verifiers than this contract's owner does. `deviceId` is the machine as that
     *         verifier names it: the same value from the same verifier behind two workers is one machine.
     */
    function deviceBehind(Receipt calldata receipt)
        external
        view
        returns (uint8 level, bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, address verifier)
    {
        (, address seller,,,,,,,) = channels.channels(receipt.channelId);
        (bool found, uint256 index) = _periodAt(receipt.worker, receipt.servedAt);
        if (!found) return (0, bytes32(0), bytes32(0), bytes32(0), address(0));
        Period storage period = _periods[receipt.worker][index];
        if (period.operator != seller || !_trusted(period)) return (0, bytes32(0), bytes32(0), bytes32(0), address(0));
        return (period.level, period.deviceClass, period.measurement, period.deviceId, period.verifier);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────

    /// @dev The registration in force at `at`, if any. The future is not known yet: a registration that
    ///      stands now may end before then.
    function _periodAt(address worker, uint48 at) internal view returns (bool found, uint256 index) {
        Period[] storage periods = _periods[worker];
        uint256 low = 0;
        uint256 high = periods.length;
        while (low < high) {
            uint256 mid = (low + high) / 2;
            if (periods[mid].from <= at) low = mid + 1;
            else high = mid;
        }
        if (low == 0) return (false, 0);
        index = low - 1;
        found = at <= block.timestamp && at < periods[index].until;
    }

    /// @dev A registration's level counts while its verifier is not distrusted and has not voided the machine.
    ///      Only the verifier's own voids can apply to a registration: a machine it started out with voided
    ///      (see approveSuccessor) was never able to register through it, and that set never grows.
    function _trusted(Period storage period) internal view returns (bool) {
        return verifiers[period.verifier].status != VerifierStatus.Distrusted
            && _voidNumber[period.verifier][period.deviceId] == 0;
    }

    /// @dev Verifies inclusion of `receipt` at `receipt.index` in the Merkle tree committed by `metadata`,
    ///      `receipt.cost <= receipt.cumulativeAmount`, seller membership at `receipt.servedAt`, and the
    ///      worker's EIP-712 signature over the same receipt leaf hash.
    function _signedReceiptInHistory(
        bytes calldata metadata,
        Receipt calldata receipt,
        bytes32[] calldata siblings,
        address seller,
        bytes calldata workerSig
    ) internal view returns (bool) {
        bytes32 committed = rootIn(metadata);
        if (committed == bytes32(0) || receipt.cost > receipt.cumulativeAmount) return false;
        if (receipt.worker != seller && !wasWorkerOf(receipt.worker, seller, receipt.servedAt)) return false;
        bytes32 leaf = leafOf(receipt);
        if (rootFrom(leaf, receipt.index, siblings) != committed) return false;
        return _signedBy(_hashTypedDataV4(leaf), workerSig, receipt.worker);
    }

    /// @dev Operator consent for registration: direct operator/self-operator call, direct delegated operator
    ///      call (empty `operatorSig`), EOA or ERC-1271 signature by `operator`, or relayed ECDSA signature by
    ///      an authorized delegated operator of contract `operator`.
    function _operatorConsented(address worker, address operator, bytes32 digest, bytes calldata operatorSig)
        internal
        view
        returns (bool)
    {
        if (msg.sender == operator || operator == worker) return true;
        if (operatorSig.length == 0) return _isDelegatedOperator(operator, msg.sender);
        if (SignatureChecker.isValidSignatureNowCalldata(operator, digest, operatorSig)) return true;
        if (operator.code.length != 0) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, operatorSig);
            return err == ECDSA.RecoverError.NoError && _isDelegatedOperator(operator, signer);
        }
        return false;
    }

    /// @dev Non-reverting probe for delegated seller contracts exposing `isOperator(address)`.
    function _isDelegatedOperator(address operator, address candidate) internal view returns (bool) {
        if (operator.code.length == 0 || candidate == address(0)) return false;
        (bool ok, bytes memory data) = operator.staticcall(abi.encodeCall(ISellerOperatorRegistry.isOperator, (candidate)));
        if (!ok || data.length != 32) return false;
        return abi.decode(data, (uint256)) == 1;
    }

    function _currentPeriod(address worker) internal view returns (Period storage period, uint256 index) {
        Period[] storage periods = _periods[worker];
        if (periods.length == 0) revert NotRegistered();
        index = periods.length - 1;
        period = periods[index];
        if (period.until <= block.timestamp) revert NotRegistered();
    }

    function _revokeDigest(address worker, uint256 index, uint48 from, uint256 deadline) internal view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(REVOKE_TYPEHASH, worker, index, uint256(from), deadline)));
    }

    function _end(address worker, Period storage period, uint256 index, address by) internal {
        period.until = uint48(block.timestamp);
        emit WorkerRevoked(worker, period.operator, by, index);
    }

    function _signedBy(bytes32 digest, bytes calldata signature, address signer) internal pure returns (bool) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == signer;
    }
}
