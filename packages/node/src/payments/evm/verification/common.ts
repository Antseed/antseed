import { keccak256, toUtf8Bytes, type EventLog } from 'ethers';
import { compareHex } from './contract-client.js';

/** The verdict of a model audit: `AntseedKbfAuditsV2.ModelVerdict`. */
export const VERIFIER_VERDICT = { NONE: 0, SAME: 1, DIFF: 2, UNDETERMINED: 3 } as const;
export type VerifierVerdict = (typeof VERIFIER_VERDICT)[keyof typeof VERIFIER_VERDICT];
export type VerifierVerdictName = Exclude<keyof typeof VERIFIER_VERDICT, 'NONE'>;

export function verifierVerdict(name: VerifierVerdictName): VerifierVerdict {
  return VERIFIER_VERDICT[name];
}

/** Most service results one model audit submission may carry (`AntseedKbfAuditsV2.MAX_RESULTS_PER_AUDIT`). */
export const MAX_RESULTS_PER_MODEL_AUDIT = 256;

/**
 * Most audit results sent in one transaction, far below the contract's 256: Base rejects a transaction with a gas limit
 * above 16,777,216. Measured on an Anvil fork of Base, the costliest first-time row (a DIFF on a staked seller while one
 * report is enough) takes 269k gas, so 47 of them fit with the 30% gas buffer.
 */
export const RESULTS_PER_AUDIT_TRANSACTION = 40;

/** An audit's rewards start epoch while its rewards are off (`AntseedVerificationRewards.REWARDS_OFF`). */
export const VERIFICATION_REWARDS_OFF = 2n ** 64n - 1n;

/** One seller service's verdict in a model audit, before the module's own fields are added. */
export interface ServiceResultInput {
  agentId: bigint;
  serviceHash: string;
  verdict: VerifierVerdict;
}

/** Where a log was mined. */
export interface EventPosition {
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

export function positionOf(log: EventLog): EventPosition {
  return { blockNumber: log.blockNumber, logIndex: log.index, transactionHash: log.transactionHash };
}

/** `ServiceAudited`: one auditor's report on one seller service. */
export interface ServiceAuditedEvent extends EventPosition {
  agentId: bigint;
  serviceHash: string;
  /** The key that submitted the report. */
  auditor: string;
  /** The auditor's payout address in the epoch. Quorums count reporters, so auditors sharing a payout are one. */
  reporter: string;
  modelHash: string;
  verdict: VerifierVerdict;
  /** The check bits a DIFF names; 0 for any other verdict. */
  checks: number;
  /** The service's report round; only reports of the current round count. */
  round: bigint;
  /** Distinct reporters of `verdict` in the epoch and round, this one included; for a DIFF, behind its best-supported check. */
  reports: number;
  /** Reports `verdict` needs to be recorded (for a DIFF, per check). */
  required: number;
}

/** `ModelAudited`, or the integrity audits' `IntegrityModelAudited`: one per submission, naming its evidence. */
export interface ModelAuditedEvent extends EventPosition {
  modelHash: string;
  auditor: string;
  epoch: bigint;
  evidenceHash: string;
  evidenceUri: string;
  resultCount: number;
}

/** Identifies a service on chain: the hash of its trimmed lowercase name. */
export function serviceHash(service: string): string {
  return keccak256(toUtf8Bytes(service.trim().toLowerCase()));
}

/** Identifies the model a service was audited as. */
export function modelHash(model: string): string {
  return keccak256(toUtf8Bytes(model.trim().toLowerCase()));
}

/** Orders results the way the contracts require: strictly ascending (agentId, serviceHash). */
export function sortServiceResults<T extends { agentId: bigint; serviceHash: string }>(results: readonly T[]): T[] {
  return [...results].sort((a, b) => {
    if (a.agentId !== b.agentId) return a.agentId < b.agentId ? -1 : 1;
    return compareHex(a.serviceHash, b.serviceHash);
  });
}

/** How an auditor shows itself in UIs: `iconUri` and `url` are `https://` or `ipfs://` links, empty when unset. */
export interface AuditorProfile {
  name: string;
  iconUri: string;
  url: string;
}

/** The auditor registry's profile limits. */
export const MAX_AUDITOR_PROFILE_NAME_BYTES = 64;
export const MAX_AUDITOR_PROFILE_URI_BYTES = 256;

/**
 * Throws, with the reason, when `setAuditorProfile` would reject the profile. Same rules as the auditor registry:
 * a name is printable ASCII without quotes, angle brackets, backslashes or backticks (`_isPlainText`), and
 * a link is an `https://` or `ipfs://` URL with the same characters and no spaces (`VerificationLib.validateUri`).
 */
export function validateAuditorProfile(profile: AuditorProfile): void {
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  if (bytes(profile.name) > MAX_AUDITOR_PROFILE_NAME_BYTES) {
    throw new Error(`profile name is longer than ${MAX_AUDITOR_PROFILE_NAME_BYTES} bytes`);
  }
  if (/[^\x20-\x7e]|["'<>\\`]/.test(profile.name)) {
    throw new Error('profile name contains a control or non-ASCII character, quote, angle bracket, backslash or backtick');
  }
  for (const [field, value] of [['icon', profile.iconUri], ['url', profile.url]] as const) {
    if (value === '') continue;
    if (bytes(value) > MAX_AUDITOR_PROFILE_URI_BYTES) {
      throw new Error(`profile ${field} is longer than ${MAX_AUDITOR_PROFILE_URI_BYTES} bytes`);
    }
    if (!/^(https:\/\/|ipfs:\/\/)./.test(value)) throw new Error(`profile ${field} must start with https:// or ipfs://`);
    if (/[^\x21-\x7e]|["'<>\\`]/.test(value)) {
      throw new Error(`profile ${field} contains a space, control or non-ASCII character, quote, angle bracket, backslash or backtick`);
    }
  }
}
