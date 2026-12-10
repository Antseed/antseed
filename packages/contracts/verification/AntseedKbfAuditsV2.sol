// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";

import { IAntseedAuditorRegistry } from "../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedSellerPools } from "../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationResultsV2 } from "../interfaces/IAntseedVerificationResultsV2.sol";
import { IAntseedVerificationRewards } from "../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../interfaces/IERC8004Registry.sol";

/// @notice KBF (Knowledge Boundary Fingerprinting) model audits on the unified verification stack.
///
///         Admission is loose: any auditor that `auditorRegistry.canActAt(epoch, ROLE_KBF)` may submit
///         for the current epoch; who audits which model is decided off chain. Reports are counted per
///         payout recipient, so several keys of one operator are one reporter, and an auditor never
///         audits an agent owned by itself or by its payout recipient.
///
///         Verdicts (as `AntseedKbfAudits`): a verdict is recorded in the results ledger once
///         `requiredReports[verdict]` distinct reporters report it for the same (agent, service, model)
///         in the same epoch and report round (defaults: SAME 1, DIFF 2, UNDETERMINED 1); replacing a
///         live DIFF needs `diffReplacementReports`. A round moves on whenever the service's DIFF
///         state moves, the owner clears it, or any auditor is suspended (`revocationNonce`).
///
///         Credits:
///         - Routine: a submission covering staked agents earns `creditsFor(modelHash)` when at least
///           `minRealResultsBps` of its staked agents' results are SAME or DIFF, for the first
///           `maxCreditedAuditsPerModelPerEpoch` such submissions per (epoch, model) across all
///           auditors, so extra auditors cannot pile onto one model.
///         - DIFF confirmation: the reports that first confirm a DIFF for (epoch, agent, service,
///           model) each earn `confirmedDiffBonusCredits`; DIFF reports after that earn nothing.
///         Credits go to `rewards.credit`, which never blocks a verdict.
contract AntseedKbfAuditsV2 is Ownable2Step {
    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_RESULTS_PER_AUDIT = 256;
    uint256 public constant MAX_EVIDENCE_URI_BYTES = 200;
    /// @notice Most epochs a KBF verdict can count for, including the one it was given in.
    uint8 public constant MAX_VALIDITY_EPOCHS = 4;

    struct ServiceResult {
        uint256 agentId;
        bytes32 serviceHash;
        IAntseedVerificationResultsV2.ModelVerdict verdict;
    }

    IAntseedAuditorRegistry public immutable auditorRegistry;
    IAntseedVerificationResultsV2 public immutable results;
    IAntseedVerificationRewards public immutable rewards;
    IAntseedSellerPools public immutable sellerPools;
    IERC8004Registry public immutable identityRegistry;
    uint32 private immutable _roleKbf;

    mapping(IAntseedVerificationResultsV2.ModelVerdict verdict => uint8 reports) public requiredReports;
    uint8 public diffReplacementReports = 1;
    uint8 public validityEpochs = 2;
    uint16 public minRealResultsBps = 2_000;
    uint8 public maxCreditedAuditsPerModelPerEpoch = 1;
    uint32 public creditsPerAudit = 1;
    uint32 public confirmedDiffBonusCredits = 2;
    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    /// @notice Submissions of `modelHash` that earned routine credits in `epoch`, across all auditors.
    mapping(uint256 epoch => mapping(bytes32 modelHash => uint256 audits)) public creditedAudits;
    /// @notice Whether a DIFF was confirmed for (epoch, agent, service, model); see `confirmationKey`.
    mapping(bytes32 confirmationKey => bool confirmed) public diffConfirmed;

    // Per report key (epoch, agent, service, model, round): reports per verdict, each reporter's report,
    // and the auditors that reported DIFF in that round (one per reporter), in order.
    mapping(bytes32 reportKey => mapping(IAntseedVerificationResultsV2.ModelVerdict verdict => uint256 reports))
        private _reportCounts;
    mapping(bytes32 reportKey => mapping(address reporter => IAntseedVerificationResultsV2.ModelVerdict verdict))
        private _reports;
    mapping(bytes32 reportKey => address[] auditors) private _diffReporters;
    mapping(bytes32 reportKey => mapping(address reporter => bool listed)) private _diffListed;

    event RequiredReportsSet(IAntseedVerificationResultsV2.ModelVerdict indexed verdict, uint8 reports);
    event DiffReplacementReportsSet(uint8 reports);
    event ValidityEpochsSet(uint8 validityEpochs);
    event CreditParamsSet(
        uint32 creditsPerAudit,
        uint32 confirmedDiffBonusCredits,
        uint8 maxCreditedAuditsPerModelPerEpoch,
        uint16 minRealResultsBps
    );
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event ModelAudited(
        bytes32 indexed modelHash,
        address indexed auditor,
        uint256 indexed epoch,
        bytes32 evidenceHash,
        string evidenceUri,
        uint256 resultCount,
        uint256 stakedResults,
        uint256 realResults
    );
    /// @param round The service's report round. @param reports Distinct reporters of `verdict` this
    ///        epoch and round. @param required Reports `verdict` needs to be recorded.
    event ServiceAudited(
        uint256 indexed agentId,
        bytes32 indexed serviceHash,
        address indexed auditor,
        bytes32 modelHash,
        IAntseedVerificationResultsV2.ModelVerdict verdict,
        uint256 round,
        uint256 reports,
        uint256 required
    );
    event DiffConfirmed(
        uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint256 reporters
    );
    /// @param bonus True for a DIFF confirmation bonus, false for a routine audit credit.
    event AuditCredited(
        uint256 indexed epoch,
        address indexed auditor,
        bytes32 indexed modelHash,
        bool bonus,
        uint256 requested,
        uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);

    error InvalidAddress();
    error InvalidValue();
    error NotAuditor();
    error InvalidEvidenceUri();
    error InvalidResults();
    error UnknownAgent();
    error SelfAudit();
    error EpochChanged();

    constructor(
        address auditorRegistry_,
        address results_,
        address rewards_,
        address sellerPools_,
        address identityRegistry_,
        address initialOwner
    ) Ownable(initialOwner) {
        if (
            auditorRegistry_.code.length == 0 || results_.code.length == 0 || rewards_.code.length == 0
                || sellerPools_.code.length == 0 || identityRegistry_.code.length == 0
        ) revert InvalidAddress();
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        results = IAntseedVerificationResultsV2(results_);
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        _roleKbf = IAntseedAuditorRegistry(auditorRegistry_).ROLE_KBF();
        requiredReports[IAntseedVerificationResultsV2.ModelVerdict.SAME] = 1;
        requiredReports[IAntseedVerificationResultsV2.ModelVerdict.DIFF] = 2;
        requiredReports[IAntseedVerificationResultsV2.ModelVerdict.UNDETERMINED] = 1;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    function setRequiredReports(IAntseedVerificationResultsV2.ModelVerdict verdict, uint8 reports) external onlyOwner {
        if (verdict == IAntseedVerificationResultsV2.ModelVerdict.NONE || reports == 0) revert InvalidValue();
        requiredReports[verdict] = reports;
        emit RequiredReportsSet(verdict, reports);
    }

    function setDiffReplacementReports(uint8 reports) external onlyOwner {
        if (reports == 0) revert InvalidValue();
        diffReplacementReports = reports;
        emit DiffReplacementReportsSet(reports);
    }

    function setValidityEpochs(uint8 epochs) external onlyOwner {
        if (epochs == 0 || epochs > MAX_VALIDITY_EPOCHS) revert InvalidValue();
        validityEpochs = epochs;
        emit ValidityEpochsSet(epochs);
    }

    function setCreditParams(
        uint32 creditsPerAudit_,
        uint32 confirmedDiffBonusCredits_,
        uint8 maxCreditedAuditsPerModelPerEpoch_,
        uint16 minRealResultsBps_
    ) external onlyOwner {
        if (creditsPerAudit_ == 0 || maxCreditedAuditsPerModelPerEpoch_ == 0 || minRealResultsBps_ > BPS) {
            revert InvalidValue();
        }
        creditsPerAudit = creditsPerAudit_;
        confirmedDiffBonusCredits = confirmedDiffBonusCredits_;
        maxCreditedAuditsPerModelPerEpoch = maxCreditedAuditsPerModelPerEpoch_;
        minRealResultsBps = minRealResultsBps_;
        emit CreditParamsSet(
            creditsPerAudit_, confirmedDiffBonusCredits_, maxCreditedAuditsPerModelPerEpoch_, minRealResultsBps_
        );
    }

    /// @notice Routine credits for an audit of `modelHash`; 0 falls back to `creditsPerAudit`.
    function setModelCreditsPerAudit(bytes32 modelHash, uint32 credits) external onlyOwner {
        if (modelHash == bytes32(0)) revert InvalidValue();
        modelCreditsPerAudit[modelHash] = credits;
        emit ModelCreditsPerAuditSet(modelHash, credits);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        AUDITS
    // ═══════════════════════════════════════════════════════════════════

    function submitModelAudit(
        uint256 expectedEpoch,
        bytes32 modelHash,
        bytes32 evidenceHash,
        string calldata evidenceUri,
        ServiceResult[] calldata serviceResults
    ) external {
        uint256 epoch = results.currentEpoch();
        if (epoch != expectedEpoch) revert EpochChanged();
        if (!auditorRegistry.canActAt(msg.sender, epoch, _roleKbf)) revert NotAuditor();
        if (modelHash == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidValue();
        _validateEvidenceUri(evidenceUri);
        uint256 count = serviceResults.length;
        if (count == 0 || count > MAX_RESULTS_PER_AUDIT) revert InvalidResults();

        address reporter = auditorRegistry.payoutOf(msg.sender);
        uint256 staked;
        uint256 real;
        bool skipAgent;
        bool stakedAgent;
        uint256 previousAgent;
        bytes32 previousService;
        for (uint256 i; i < count; ++i) {
            ServiceResult calldata result = serviceResults[i];
            if (
                result.serviceHash == bytes32(0) || result.verdict == IAntseedVerificationResultsV2.ModelVerdict.NONE
                    || result.agentId < previousAgent
                    || (result.agentId == previousAgent && result.serviceHash <= previousService)
            ) revert InvalidResults();
            if (i == 0 || result.agentId != previousAgent) {
                if (result.agentId == 0) revert UnknownAgent();
                (bool known, address owner) = _agentOwner(result.agentId);
                if (known && (owner == msg.sender || owner == reporter)) revert SelfAudit();
                skipAgent = !known;
                if (skipAgent) emit UnknownAgentSkipped(result.agentId, modelHash);
                stakedAgent = !skipAgent && _hasPoolPower(result.agentId, epoch);
                previousAgent = result.agentId;
            }
            previousService = result.serviceHash;
            if (skipAgent) continue;
            if (stakedAgent) {
                ++staked;
                if (
                    result.verdict == IAntseedVerificationResultsV2.ModelVerdict.SAME
                        || result.verdict == IAntseedVerificationResultsV2.ModelVerdict.DIFF
                ) ++real;
            }
            _report(result.agentId, result.serviceHash, modelHash, result.verdict, epoch, reporter);
        }

        emit ModelAudited(modelHash, msg.sender, epoch, evidenceHash, evidenceUri, count, staked, real);
        if (staked != 0 && real * BPS >= uint256(minRealResultsBps) * staked) _creditRoutine(epoch, modelHash);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function creditsFor(bytes32 modelHash) public view returns (uint256) {
        uint32 credits = modelCreditsPerAudit[modelHash];
        return credits == 0 ? creditsPerAudit : credits;
    }

    /// @notice The service's report round: only reports made in it count. It moves when the
    ///         service's DIFF state moves, when the owner clears it and when any auditor is suspended.
    function reportRound(uint256 agentId, bytes32 serviceHash) public view returns (uint256) {
        return results.diffChanges(agentId, serviceHash) + results.serviceClears(agentId, serviceHash)
            + auditorRegistry.revocationNonce();
    }

    function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash, round));
    }

    function confirmationKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, agentId, serviceHash, modelHash));
    }

    /// @notice The report of `reporter` (a payout recipient) under `key`.
    function reportOf(bytes32 key, address reporter) external view returns (IAntseedVerificationResultsV2.ModelVerdict) {
        return _reports[key][reporter];
    }

    function reportCount(bytes32 key, IAntseedVerificationResultsV2.ModelVerdict verdict)
        external
        view
        returns (uint256)
    {
        return _reportCounts[key][verdict];
    }

    function diffReporters(bytes32 key) external view returns (address[] memory) {
        return _diffReporters[key];
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    function _report(
        uint256 agentId,
        bytes32 serviceHash,
        bytes32 modelHash,
        IAntseedVerificationResultsV2.ModelVerdict verdict,
        uint256 epoch,
        address reporter
    ) private {
        uint256 round = reportRound(agentId, serviceHash);
        bytes32 key = reportKey(epoch, agentId, serviceHash, modelHash, round);
        IAntseedVerificationResultsV2.ModelVerdict previous = _reports[key][reporter];
        bool addsSupport = previous != verdict;
        if (addsSupport) {
            if (previous != IAntseedVerificationResultsV2.ModelVerdict.NONE) _reportCounts[key][previous] -= 1;
            _reportCounts[key][verdict] += 1;
            _reports[key][reporter] = verdict;
        }
        bool diff = verdict == IAntseedVerificationResultsV2.ModelVerdict.DIFF;
        if (diff && !_diffListed[key][reporter]) {
            _diffListed[key][reporter] = true;
            _diffReporters[key].push(msg.sender);
        }
        uint256 reports = _reportCounts[key][verdict];
        uint256 required = requiredReports[verdict];
        // Replacing a live DIFF takes at least `diffReplacementReports` reporters.
        if (
            !diff && diffReplacementReports > required
                && results.liveModelVerdict(agentId, serviceHash) == IAntseedVerificationResultsV2.ModelVerdict.DIFF
        ) {
            required = diffReplacementReports;
        }
        emit ServiceAudited(agentId, serviceHash, msg.sender, modelHash, verdict, round, reports, required);
        if (reports < required || (!addsSupport && required != 1)) return;

        results.recordModelVerdict(agentId, serviceHash, modelHash, verdict, uint64(epoch + validityEpochs));
        if (diff) _confirmDiff(key, epoch, agentId, serviceHash, modelHash);
    }

    /// @dev The first confirmation of a DIFF for (epoch, agent, service, model) pays every auditor
    ///      whose reporter still reports DIFF in the confirming round.
    function _confirmDiff(bytes32 key, uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash)
        private
    {
        bytes32 confirmation = confirmationKey(epoch, agentId, serviceHash, modelHash);
        if (diffConfirmed[confirmation]) return;
        diffConfirmed[confirmation] = true;
        address[] storage auditors = _diffReporters[key];
        uint256 count = auditors.length;
        uint256 bonus = confirmedDiffBonusCredits;
        uint256 paid;
        for (uint256 i; i < count; ++i) {
            address auditor = auditors[i];
            if (_reports[key][auditorRegistry.payoutOf(auditor)] != IAntseedVerificationResultsV2.ModelVerdict.DIFF) {
                continue;
            }
            ++paid;
            if (bonus != 0) _credit(epoch, auditor, modelHash, true, bonus);
        }
        emit DiffConfirmed(epoch, agentId, serviceHash, modelHash, paid);
    }

    function _creditRoutine(uint256 epoch, bytes32 modelHash) private {
        if (creditedAudits[epoch][modelHash] >= maxCreditedAuditsPerModelPerEpoch) return;
        if (_credit(epoch, msg.sender, modelHash, false, creditsFor(modelHash)) != 0) {
            creditedAudits[epoch][modelHash] += 1;
        }
    }

    /// @dev A rewards contract that refuses (paused, not approved, unfunded) never blocks a verdict.
    function _credit(uint256 epoch, address auditor, bytes32 modelHash, bool bonus, uint256 credits)
        private
        returns (uint256 credited)
    {
        try rewards.credit(epoch, auditor, credits) returns (uint256 granted) {
            credited = granted;
        } catch { }
        emit AuditCredited(epoch, auditor, modelHash, bonus, credits, credited);
    }

    /// @dev Failing pools never block an audit; they only withhold credits.
    function _hasPoolPower(uint256 agentId, uint256 epoch) private view returns (bool) {
        try sellerPools.poolWeightAtEpoch(agentId, epoch) returns (uint256 weight) {
            return weight != 0;
        } catch {
            return false;
        }
    }

    /// @dev `known` is false for agents the identity registry cannot resolve, e.g. burned ones.
    function _agentOwner(uint256 agentId) private view returns (bool known, address owner) {
        try identityRegistry.ownerOf(agentId) returns (address agentOwner) {
            return (agentOwner != address(0), agentOwner);
        } catch {
            return (false, address(0));
        }
    }

    function _validateEvidenceUri(string calldata evidenceUri) private pure {
        uint256 length = bytes(evidenceUri).length;
        if (length == 0) return;
        if (length <= 7 || length > MAX_EVIDENCE_URI_BYTES || bytes7(bytes(evidenceUri)[:7]) != bytes7("ipfs://")) {
            revert InvalidEvidenceUri();
        }
    }
}
