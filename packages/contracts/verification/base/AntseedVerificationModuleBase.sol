// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { SignatureChecker } from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import { IAntseedAuditorRegistry } from "../../interfaces/IAntseedAuditorRegistry.sol";
import { IAntseedEmissionsGateSource } from "../../interfaces/IAntseedEmissionsGateSource.sol";
import { IAntseedEpochSchedule } from "../../interfaces/IAntseedEpochSchedule.sol";
import { IAntseedSellerPools } from "../../interfaces/IAntseedSellerPools.sol";
import { IAntseedVerificationRewards } from "../../interfaces/IAntseedVerificationRewards.sol";
import { IERC8004Registry } from "../../interfaces/IERC8004Registry.sol";
import { IVerificationModule } from "../../interfaces/IVerificationModule.sol";
import { VerificationLib } from "../lib/VerificationLib.sol";

/// @notice Shared base for verification modules: ownership, auditor registry and role checks, identity
///         lookup, epoch clock, optional audit credits through `IAntseedVerificationRewards`, and the
///         signature check of audits that one auditor submits for another.
abstract contract AntseedVerificationModuleBase is IVerificationModule, Ownable2Step, EIP712 {
    uint256 internal constant BPS = 10_000;

    /// @notice The auditor registry this module asks.
    IAntseedAuditorRegistry public auditorRegistry;
    /// @notice The epoch clock the auditor registry and every contract this module reads share.
    address public immutable emissionsGate;
    IERC8004Registry public immutable identityRegistry;
    IAntseedVerificationRewards public immutable rewards;
    /// @notice Active seller-pools contract checked when deciding if an audited agent is staked.
    IAntseedSellerPools public sellerPools;

    /// @dev Carries report rounds across auditor registry swaps (`_auditorRoundNonce`).
    uint256 private _auditorRegistryRoundOffset;

    // ── credits (active iff `address(rewards) != address(0)`) ──
    uint32 public maxCreditsPerModelPerEpoch;
    uint32 public creditsPerAudit;
    mapping(bytes32 modelHash => uint32 credits) public modelCreditsPerAudit;
    mapping(uint256 epoch => mapping(address reporter => mapping(bytes32 modelHash => uint256 audits))) public
        creditedAudits;

    event AuditorRegistrySet(address indexed auditorRegistry);
    event SellerPoolsSet(address indexed sellerPools);
    event CreditsPerAuditSet(uint32 credits);
    /// @param credits Credits an audit of `modelHash` earns; 0 means it earns `creditsPerAudit`.
    event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits);
    event MaxCreditsPerModelPerEpochSet(uint32 maxCredits);
    event AuditCredited(
        uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited
    );
    event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash);
    event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash);

    error NotAuditor();
    error RewardsDisabled();
    error InvalidAddress();
    error InvalidValue();
    error GateMismatch();
    error InvalidSignature();

    constructor(
        address auditorRegistry_,
        address identityRegistry_,
        address rewards_,
        address sellerPools_,
        address initialOwner
    ) Ownable(initialOwner) EIP712("AntseedVerification", "1") {
        if (auditorRegistry_.code.length == 0 || identityRegistry_.code.length == 0) revert InvalidAddress();
        emissionsGate = IAntseedEmissionsGateSource(auditorRegistry_).emissionsGate();
        if (emissionsGate.code.length == 0) revert InvalidAddress();
        _checkAuditorRegistry(auditorRegistry_);
        auditorRegistry = IAntseedAuditorRegistry(auditorRegistry_);
        identityRegistry = IERC8004Registry(identityRegistry_);
        if (rewards_ != address(0)) {
            if (rewards_.code.length == 0 || sellerPools_.code.length == 0) revert InvalidAddress();
            _checkGate(rewards_);
            creditsPerAudit = 1;
            maxCreditsPerModelPerEpoch = 1;
        } else if (sellerPools_ != address(0)) {
            revert InvalidAddress();
        }
        rewards = IAntseedVerificationRewards(rewards_);
        sellerPools = IAntseedSellerPools(sellerPools_);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        ADMIN
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Moves this module to another auditor registry on the same epoch clock. Reports waiting on
    ///         the old auditor registry stop counting, whatever the new auditor registry's `revocationNonce` is.
    function setAuditorRegistry(address newRegistry) external onlyOwner {
        _checkAuditorRegistry(newRegistry);
        _auditorRegistryRoundOffset += auditorRegistry.revocationNonce() + 1;
        auditorRegistry = IAntseedAuditorRegistry(newRegistry);
        emit AuditorRegistrySet(newRegistry);
    }

    /// @notice Moves credit eligibility checks to a replacement seller-pools contract.
    function setSellerPools(address newSellerPools) external onlyOwner {
        if (address(rewards) == address(0)) revert RewardsDisabled();
        if (newSellerPools.code.length == 0) revert InvalidAddress();
        sellerPools = IAntseedSellerPools(newSellerPools);
        emit SellerPoolsSet(newSellerPools);
    }

    /// @notice Default credits per audit when `modelCreditsPerAudit[modelHash]` is 0. Setting 0
    ///         limits credits to explicitly configured `modelCreditsPerAudit` entries.
    function setCreditsPerAudit(uint32 credits) external onlyOwner {
        if (address(rewards) == address(0)) revert RewardsDisabled();
        creditsPerAudit = credits;
        emit CreditsPerAuditSet(credits);
    }

    /// @notice Credits an audit of `modelHash` earns; 0 removes the override so it earns
    ///         `creditsPerAudit` again.
    function setModelCreditsPerAudit(bytes32 modelHash, uint32 credits) external onlyOwner {
        if (address(rewards) == address(0)) revert RewardsDisabled();
        if (modelHash == bytes32(0)) revert InvalidValue();
        modelCreditsPerAudit[modelHash] = credits;
        emit ModelCreditsPerAuditSet(modelHash, credits);
    }

    /// @notice Safety limit on credited audits of one model per reporter and epoch.
    function setMaxCreditsPerModelPerEpoch(uint32 maxCredits) external onlyOwner {
        if (address(rewards) == address(0)) revert RewardsDisabled();
        if (maxCredits == 0) revert InvalidValue();
        maxCreditsPerModelPerEpoch = maxCredits;
        emit MaxCreditsPerModelPerEpochSet(maxCredits);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        VIEWS
    // ═══════════════════════════════════════════════════════════════════

    function currentEpoch() public view returns (uint256) {
        return IAntseedEpochSchedule(emissionsGate).currentEpoch();
    }

    /// @notice Role bitmask required from the current `auditorRegistry`.
    function requiredRole() public view returns (uint32) {
        return _requiredRole(auditorRegistry);
    }

    function creditsFor(bytes32 modelHash) public view returns (uint256) {
        if (address(rewards) == address(0)) return 0;
        uint32 credits = modelCreditsPerAudit[modelHash];
        return credits == 0 ? creditsPerAudit : credits;
    }

    // ═══════════════════════════════════════════════════════════════════
    //                        INTERNAL
    // ═══════════════════════════════════════════════════════════════════

    /// @dev Role bitmask this module requires from `registry`. Called during base construction and
    ///      `setAuditorRegistry`, so subclasses read the bitmask from `registry` rather than derived state.
    function _requiredRole(IAntseedAuditorRegistry registry) internal view virtual returns (uint32);

    /// @dev Checks that `auditor` may act in `epoch` under `_requiredRole`, and resolves its payout
    ///      address (`reporter`), falling back to `auditor` when none is set.
    function _requireAuditor(address auditor, uint256 epoch) internal view returns (address reporter) {
        IAntseedAuditorRegistry registry = auditorRegistry;
        if (!registry.canActAt(auditor, epoch, _requiredRole(registry))) revert NotAuditor();
        reporter = registry.payoutOfAt(auditor, epoch);
        if (reporter == address(0)) reporter = auditor;
    }

    /// @dev Whether an agent of `owner` is the auditor's own: `owner` is `auditor`, `reporter`, or another address
    ///      whose payout in `epoch` is `reporter`, so keys that share a payout cannot audit each other's agents.
    ///      Every module that takes reports on an agent must ask this.
    function _isOwnAgent(address auditor, address owner, uint256 epoch, address reporter) internal view returns (bool) {
        return owner == auditor || owner == reporter || auditorRegistry.payoutOfAt(owner, epoch) == reporter;
    }

    /// @dev Validates one agent in an audit batch: reverts on `agentId == 0`, skips unknown agents and
    ///      self-audits (`_isOwnAgent`), and checks whether the agent has active stake.
    function _checkBatchAgent(address auditor, uint256 agentId, uint256 epoch, bytes32 modelHash, address reporter)
        internal
        returns (bool skip, bool staked)
    {
        if (agentId == 0) revert VerificationLib.UnknownAgent();
        (bool known, address owner) = VerificationLib.agentOwner(identityRegistry, agentId);
        if (!known) {
            emit UnknownAgentSkipped(agentId, modelHash);
            return (true, false);
        }
        if (_isOwnAgent(auditor, owner, epoch, reporter)) {
            emit SelfAuditSkipped(agentId, modelHash);
            return (true, false);
        }
        staked = address(sellerPools) != address(0) && VerificationLib.poolWeight(sellerPools, agentId, epoch) != 0;
    }

    /// @dev Checks a batch of `count` signed audits before any is taken. The sender needs the role itself: a signed
    ///      audit can be sent more than once and its evidence link is not signed, so nobody else may send one.
    function _checkSignedBatch(uint256 count) internal view {
        if (count == 0) revert InvalidValue();
        _requireAuditor(msg.sender, currentEpoch());
    }

    /// @dev Reverts unless `signature` is `auditor`'s over `structHash` in this module's EIP-712 domain
    ///      (ERC-1271 for a contract wallet).
    function _checkSignature(address auditor, bytes32 structHash, bytes calldata signature) internal view {
        if (!SignatureChecker.isValidSignatureNowCalldata(auditor, _hashTypedDataV4(structHash), signature)) {
            revert InvalidSignature();
        }
    }

    /// @dev Grants `creditsFor(modelHash)` credits for `epoch` to `reporter`, for at most
    ///      `maxCreditsPerModelPerEpoch` credited audits per reporter, model and epoch. No-op when
    ///      rewards are disabled (`rewards == address(0)`). A rewards contract that refuses never
    ///      blocks a verdict.
    function _creditAudit(uint256 epoch, bytes32 modelHash, address reporter) internal {
        if (address(rewards) == address(0)) return;
        if (creditedAudits[epoch][reporter][modelHash] >= maxCreditsPerModelPerEpoch) return;
        uint256 requested = creditsFor(modelHash);
        if (requested == 0) return;
        uint256 credited;
        try rewards.credit(epoch, reporter, requested) returns (uint256 granted) {
            credited = granted;
        } catch { }
        if (credited != 0) creditedAudits[epoch][reporter][modelHash] += 1;
        emit AuditCredited(epoch, reporter, modelHash, requested, credited);
    }

    /// @dev The auditor part of every report round: moves when an auditor loses a role or the auditor registry is
    ///      swapped, and only ever grows, so a round is never reused.
    function _auditorRoundNonce() internal view returns (uint256) {
        return _auditorRegistryRoundOffset + auditorRegistry.revocationNonce();
    }

    /// @dev Reverts unless `candidate` answers what this module asks an auditor registry. Every V2 contract
    ///      answers `emissionsGate()`, and a stored contract without `revocationNonce()` would also block
    ///      the swap away from it.
    function _checkAuditorRegistry(address candidate) internal view {
        if (candidate.code.length == 0) revert InvalidAddress();
        _checkGate(candidate);
        IAntseedAuditorRegistry registry = IAntseedAuditorRegistry(candidate);
        registry.revocationNonce();
        if (_requiredRole(registry) == 0) revert InvalidAddress();
        registry.payoutOfAt(address(0), 0);
    }

    /// @dev Reverts unless `source` runs on this module's epoch clock.
    function _checkGate(address source) internal view {
        if (IAntseedEmissionsGateSource(source).emissionsGate() != emissionsGate) revert GateMismatch();
    }
}
