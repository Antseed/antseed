import { getAddress, type AbstractSigner } from 'ethers';
import type { TeeAuditMessage } from './signed-audits.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedTeeAttestationAudits`: auditors with the TEE role report the attestation level they verified
 * for an agent. `quorum` matching reports of one (epoch, agent, owner, level, image digest, round)
 * confirm it, one per payout address: its next attestation in the round replaces the last one, and the same one again
 * reverts (`AlreadyReported`). A NONE is a vote of its own, and a NONE quorum revokes a live attestation.
 * The epoch, round and owner are compare-and-set guards read right before sending (`StaleEpoch`,
 * `StaleRound`, `StaleOwner`). The module only gives a bonus, never a cut, and audits earn no credits.
 */
export const TEE_ATTESTATION_AUDITS_ABI = [
  'function auditorRegistry() view returns (address)',
  'function confirmed(bytes32 reportKey) view returns (bool confirmed)',
  'function creditsFor(bytes32 modelHash) view returns (uint256)',
  'function currentEpoch() view returns (uint256)',
  'function currentRound(uint256 agentId) view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function fullStackSellerBonusBps() view returns (uint16)',
  'function hasReported(uint256 agentId, bool revoke, address reporter) view returns (bool)',
  'function identityRegistry() view returns (address)',
  'function isTeeVerified(uint256 agentId) view returns (bool)',
  'function latestAttestation(uint256 agentId) view returns ((address owner, uint8 level, uint40 auditedEpoch, uint40 validUntilEpoch))',
  'function liveEffect(uint256 agentId) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function MAX_BONUS_BPS() view returns (uint16)',
  'function MAX_QUORUM() view returns (uint8)',
  'function MAX_VALIDITY_EPOCHS() view returns (uint8)',
  'function nodeSellerBonusBps() view returns (uint16)',
  'function quorum() view returns (uint8)',
  'function quorumRound() view returns (uint48)',
  'function reportCount(bytes32 reportKey) view returns (uint256 reports)',
  'function reportKey(uint256 epoch, uint256 agentId, address owner, uint8 level, bytes32 imageDigest, uint256 round) pure returns (bytes32)',
  'function requiredRole() view returns (uint32)',
  'function revocationRound(uint256 agentId) view returns (uint256 round)',
  'function rewards() view returns (address)',
  'function sellerPools() view returns (address)',
  'function setAuditorRegistry(address newRegistry)',
  'function submitTeeAttestations((address auditor, uint256 epoch, uint256 round, uint256 agentId, address owner, uint8 level, bytes32 imageDigest, bytes32 evidenceHash, bytes signature)[] audits)',
  'function validityEpochs() view returns (uint8)',
  'event AuditorRegistrySet(address indexed auditorRegistry)',
  'event ParamsSet(uint16 nodeSellerBonusBps, uint16 fullStackSellerBonusBps, uint8 validityEpochs, uint8 quorum)',
  'event TeeAttestationCleared(uint256 indexed agentId, uint256 revocationRound)',
  'event TeeAttestationConfirmed(uint256 indexed epoch, uint256 indexed agentId, address indexed owner, uint8 level, bytes32 imageDigest, uint40 validUntilEpoch, bytes32 evidenceHash)',
  'event TeeAttestationRevoked(uint256 indexed epoch, uint256 indexed agentId, bytes32 evidenceHash)',
  'event TeeAttestationSubmitted(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, address reporter, uint256 round, uint8 level, bytes32 imageDigest, bytes32 evidenceHash, uint256 reports)',
  'error AlreadyReported()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidSignature()',
  'error InvalidValue()',
  'error NotAuditor()',
  'error RewardsDisabled()',
  'error SelfAudit()',
  'error StaleEpoch()',
  'error StaleOwner()',
  'error StaleRound()',
  'error UnknownAgent()',
] as const;

/** `AntseedTeeAttestationAudits.TeeLevel`. */
export const TEE_LEVEL = { NONE: 0, NODE: 1, FULL_STACK: 2 } as const;
export type TeeLevelValue = (typeof TEE_LEVEL)[keyof typeof TEE_LEVEL];

/** One report as `submitTeeAttestations` takes it. */
export interface TeeAuditSubmission extends TeeAuditMessage {
  /** Its auditor's (`signTeeAudit`), or `0x` when the auditor itself sends it. */
  signature: string;
}

export interface TeeLatestAttestation {
  owner: string;
  level: TeeLevelValue;
  auditedEpoch: bigint;
  validUntilEpoch: bigint;
}

export class TeeAttestationAuditsClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, TEE_ATTESTATION_AUDITS_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async identityRegistry(): Promise<string> { return getAddress(await this.readOne<string>('identityRegistry')); }
  async requiredRole(): Promise<number> { return Number(await this.readOne('requiredRole')); }
  /** The agent's report round: it grows with every revocation, clear, quorum change, lost auditor role and auditor registry swap. */
  async currentRound(agentId: number | bigint): Promise<bigint> { return this.readOne<bigint>('currentRound', big(agentId)); }
  /** Whether `reporter` (an auditor's payout address) already reported for the agent's round, as a revocation or not. Another level or image can still follow. */
  async hasReported(agentId: number | bigint, revoke: boolean, reporter: string): Promise<boolean> {
    return Boolean(await this.readOne('hasReported', big(agentId), revoke, reporter));
  }
  async reportKey(epoch: bigint, agentId: bigint, owner: string, level: TeeLevelValue, imageDigest: string, round: bigint): Promise<string> {
    return this.readOne<string>('reportKey', epoch, agentId, owner, level, imageDigest, round);
  }
  async reportCount(key: string): Promise<number> { return Number(await this.readOne('reportCount', key)); }
  async confirmed(key: string): Promise<boolean> { return Boolean(await this.readOne('confirmed', key)); }
  /** The stored attestation, live or not: `isTeeVerified` says whether it counts now. */
  async latestAttestation(agentId: number | bigint): Promise<TeeLatestAttestation> {
    const [a] = await this.read('latestAttestation', big(agentId));
    return { owner: getAddress(String(a[0])), level: Number(a[1]) as TeeLevelValue, auditedEpoch: BigInt(a[2]), validUntilEpoch: BigInt(a[3]) };
  }
  async isTeeVerified(agentId: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isTeeVerified', big(agentId))); }
  async quorum(): Promise<number> { return Number(await this.readOne('quorum')); }
  async validityEpochs(): Promise<number> { return Number(await this.readOne('validityEpochs')); }
  /** The NODE bonus, the same for seller and buyer points (0 by default: a badge only). */
  async nodeSellerBonusBps(): Promise<number> { return Number(await this.readOne('nodeSellerBonusBps')); }
  /** The FULL_STACK bonus, the same for seller and buyer points. */
  async fullStackSellerBonusBps(): Promise<number> { return Number(await this.readOne('fullStackSellerBonusBps')); }

  /** `eth_call` of `submitTeeAttestations` as `from`: throws the revert a send would hit. */
  async simulateSubmit(from: string, audits: readonly TeeAuditSubmission[]): Promise<void> {
    await this.simulate(from, 'submitTeeAttestations', audits);
  }
  /**
   * Sends reports in one transaction, all or none: the signer's own, and others that their auditors signed. The signer
   * must be a TEE auditor itself.
   */
  submitTeeAttestations(signer: AbstractSigner, audits: readonly TeeAuditSubmission[]): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitTeeAttestations', audits);
  }
}
