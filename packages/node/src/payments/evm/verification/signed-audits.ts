import { TypedDataEncoder, type AbstractSigner, type BigNumberish, type TypedDataDomain } from 'ethers';
import { RESULTS_PER_AUDIT_TRANSACTION, sortServiceResults } from './common.js';
import type { IntegrityServiceResult } from './integrity-audits-client.js';
import type { KbfV2ServiceResult } from './kbf-audits-v2-client.js';
import type { TeeAuditSubmission } from './tee-attestation-audits-client.js';

/**
 * EIP-712 data of the audits one auditor signs and another may send, per module. Kept equal to the contracts by
 * `tests/eip712-contract-compat.test.ts`.
 */

/** `AntseedKbfAuditsV2.MODEL_AUDIT_TYPEHASH`. */
export const MODEL_AUDIT_TYPES = {
  ModelAudit: [
    { name: 'auditor', type: 'address' },
    { name: 'epoch', type: 'uint256' },
    { name: 'modelHash', type: 'bytes32' },
    { name: 'evidenceHash', type: 'bytes32' },
    { name: 'serviceResults', type: 'ServiceResult[]' },
  ],
  ServiceResult: [
    { name: 'agentId', type: 'uint256' },
    { name: 'serviceHash', type: 'bytes32' },
    { name: 'verdict', type: 'uint8' },
    { name: 'checks', type: 'uint16' },
  ],
};

/** `AntseedIntegrityAudits.INTEGRITY_AUDIT_TYPEHASH`. */
export const INTEGRITY_AUDIT_TYPES = {
  IntegrityAudit: [
    { name: 'auditor', type: 'address' },
    { name: 'epoch', type: 'uint256' },
    { name: 'modelHash', type: 'bytes32' },
    { name: 'evidenceHash', type: 'bytes32' },
    { name: 'serviceResults', type: 'ServiceIntegrityResult[]' },
  ],
  ServiceIntegrityResult: [
    { name: 'agentId', type: 'uint256' },
    { name: 'serviceHash', type: 'bytes32' },
    { name: 'verdict', type: 'uint8' },
    { name: 'faultFlags', type: 'uint16' },
  ],
};

/** `AntseedTeeAttestationAudits.TEE_AUDIT_TYPEHASH`. */
export const TEE_AUDIT_TYPES = {
  TeeAudit: [
    { name: 'auditor', type: 'address' },
    { name: 'epoch', type: 'uint256' },
    { name: 'round', type: 'uint256' },
    { name: 'agentId', type: 'uint256' },
    { name: 'owner', type: 'address' },
    { name: 'level', type: 'uint8' },
    { name: 'imageDigest', type: 'bytes32' },
    { name: 'evidenceHash', type: 'bytes32' },
  ],
};

/** What a KBF auditor reports, and signs for another to send. Ids may be decimal strings, as in an audit read from JSON. */
export interface ModelAuditMessage {
  auditor: string;
  epoch: BigNumberish;
  modelHash: string;
  evidenceHash: string;
  /** In contract order (`sortServiceResults`). The order is signed, so nobody may change it afterwards. */
  serviceResults: ReadonlyArray<{ agentId: BigNumberish; serviceHash: string; verdict: number; checks: number }>;
}

/** What an integrity auditor reports, and signs for another to send. */
export interface IntegrityAuditMessage extends Omit<ModelAuditMessage, 'serviceResults'> {
  /** In contract order (`sortServiceResults`). The order is signed, so nobody may change it afterwards. */
  serviceResults: ReadonlyArray<{ agentId: BigNumberish; serviceHash: string; verdict: number; faultFlags: number }>;
}

/** What a TEE auditor reports, and signs for another to send. It counts only in this epoch and this round of the agent. */
export interface TeeAuditMessage {
  auditor: string;
  epoch: BigNumberish;
  round: BigNumberish;
  agentId: BigNumberish;
  /** The agent's owner; for a NONE, the owner its unexpired attestation was confirmed for. */
  owner: string;
  /** `TEE_LEVEL`. */
  level: number;
  /** The zero hash for a NONE. */
  imageDigest: string;
  evidenceHash: string;
}

export interface SignedModelAudit extends ModelAuditMessage {
  signature: string;
}

export interface SignedIntegrityAudit extends IntegrityAuditMessage {
  signature: string;
}

/** The digest `auditor` signs, for a module at `domain` (`VerificationContractClient.signingDomain`). */
export function hashModelAudit(domain: TypedDataDomain, audit: ModelAuditMessage): string {
  return TypedDataEncoder.hash(domain, MODEL_AUDIT_TYPES, audit);
}

/** As `hashModelAudit`, for a billing audit. */
export function hashIntegrityAudit(domain: TypedDataDomain, audit: IntegrityAuditMessage): string {
  return TypedDataEncoder.hash(domain, INTEGRITY_AUDIT_TYPES, audit);
}

/** As `hashModelAudit`, for a TEE report. */
export function hashTeeAudit(domain: TypedDataDomain, audit: TeeAuditMessage): string {
  return TypedDataEncoder.hash(domain, TEE_AUDIT_TYPES, audit);
}

/** Signs `input` as an audit of `signer`. The evidence link is not signed: whoever sends the audit adds it. */
export async function signModelAudit(
  signer: AbstractSigner,
  domain: TypedDataDomain,
  input: { expectedEpoch: bigint; modelHash: string; evidenceHash: string; results: readonly KbfV2ServiceResult[] },
): Promise<SignedModelAudit> {
  const message = {
    auditor: await signer.getAddress(),
    epoch: input.expectedEpoch,
    modelHash: input.modelHash,
    evidenceHash: input.evidenceHash,
    serviceResults: sortServiceResults(input.results).map(({ agentId, serviceHash, verdict, checks }) => ({ agentId, serviceHash, verdict, checks })),
  };
  return { ...message, signature: await signer.signTypedData(domain, MODEL_AUDIT_TYPES, message) };
}

/** As `signModelAudit`, for a billing audit. */
export async function signIntegrityAudit(
  signer: AbstractSigner,
  domain: TypedDataDomain,
  input: { expectedEpoch: bigint; modelHash: string; evidenceHash: string; results: readonly IntegrityServiceResult[] },
): Promise<SignedIntegrityAudit> {
  const message = {
    auditor: await signer.getAddress(),
    epoch: input.expectedEpoch,
    modelHash: input.modelHash,
    evidenceHash: input.evidenceHash,
    serviceResults: sortServiceResults(input.results).map(({ agentId, serviceHash, verdict, faultFlags }) => ({ agentId, serviceHash, verdict, faultFlags })),
  };
  return { ...message, signature: await signer.signTypedData(domain, INTEGRITY_AUDIT_TYPES, message) };
}

/** Signs `input` as a TEE report of `signer`. Nothing in it can be filled in later: it has no evidence link. */
export async function signTeeAudit(
  signer: AbstractSigner,
  domain: TypedDataDomain,
  input: Omit<TeeAuditMessage, 'auditor'>,
): Promise<TeeAuditSubmission> {
  const { epoch, round, agentId, owner, level, imageDigest, evidenceHash } = input;
  const message = { auditor: await signer.getAddress(), epoch, round, agentId, owner, level, imageDigest, evidenceHash };
  return { ...message, signature: await signer.signTypedData(domain, TEE_AUDIT_TYPES, message) };
}

/**
 * `audits` split into the transactions that carry them, each within `RESULTS_PER_AUDIT_TRANSACTION` results. Audits of
 * the same seller go together, so that a DIFF is never on-chain without its confirmation; only those that don't fit into
 * one transaction are split. A signed audit can't be split, so a larger one goes alone. Otherwise the order stays.
 */
export function signedAuditBatches<T extends { serviceResults: ReadonlyArray<{ agentId: BigNumberish; serviceHash: string }> }>(audits: readonly T[]): T[][] {
  const batches: T[][] = [];
  let free = 0;
  for (const group of auditsBySharedSeller(audits)) {
    const fits = resultsOf(group) <= RESULTS_PER_AUDIT_TRANSACTION;
    for (const together of fits ? [group] : group.map((audit) => [audit])) {
      const results = resultsOf(together);
      if (batches.length === 0 || results > free) {
        batches.push([]);
        free = RESULTS_PER_AUDIT_TRANSACTION;
      }
      batches.at(-1)!.push(...together);
      free -= results;
    }
  }
  return batches;
}

function resultsOf(audits: ReadonlyArray<{ serviceResults: readonly unknown[] }>): number {
  return audits.reduce((sum, audit) => sum + audit.serviceResults.length, 0);
}

/** The audits in groups that share no seller with each other, each in order and by its first audit. */
function auditsBySharedSeller<T extends { serviceResults: ReadonlyArray<{ agentId: BigNumberish; serviceHash: string }> }>(audits: readonly T[]): T[][] {
  let groups: Array<{ first: number; sellers: Set<string>; audits: Array<[number, T]> }> = [];
  for (const [index, audit] of audits.entries()) {
    const sellers = new Set(audit.serviceResults.map((row) => `${BigInt(row.agentId)}:${row.serviceHash.toLowerCase()}`));
    const joined = groups.filter((group) => [...sellers].some((seller) => group.sellers.has(seller)));
    groups = groups.filter((group) => !joined.includes(group));
    groups.push({
      first: joined[0] ? Math.min(...joined.map((group) => group.first)) : index,
      sellers: new Set([...joined.flatMap((group) => [...group.sellers]), ...sellers]),
      audits: [...joined.flatMap((group) => group.audits), [index, audit]],
    });
  }
  return groups.sort((left, right) => left.first - right.first)
    .map((group) => group.audits.sort(([left], [right]) => left - right).map(([, audit]) => audit));
}
