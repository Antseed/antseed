import { keccak256, toUtf8Bytes } from 'ethers';
import type { V2AuditorProfile } from './auditor-registry-client.js';
import { KBF_V2_MAX_RESULTS, KBF_V2_VERDICT, sortByAgentAndService, type KbfV2Verdict, type V2ModelAuditedEvent } from './kbf-audits-v2-client.js';
import { V2_REWARDS_OFF } from './verification-rewards-client.js';

/** The verdict of a model audit, whichever tool reads or prepares it. */
export const VERIFIER_VERDICT = KBF_V2_VERDICT;
export type VerifierVerdict = KbfV2Verdict;
export type VerifierVerdictName = Exclude<keyof typeof VERIFIER_VERDICT, 'NONE'>;

export function verifierVerdict(name: VerifierVerdictName): VerifierVerdict {
  return VERIFIER_VERDICT[name];
}

/** Most service results one model audit submission may carry. */
export const MAX_RESULTS_PER_MODEL_AUDIT = KBF_V2_MAX_RESULTS;

/** An audit's rewards start epoch while its rewards are off. */
export const VERIFICATION_REWARDS_OFF = V2_REWARDS_OFF;

/** One seller service's verdict in a model audit, before the module's own fields are added. */
export interface ServiceResultInput {
  agentId: bigint;
  serviceHash: string;
  verdict: VerifierVerdict;
}

/** The part of a module's `ServiceAudited` event every verdict reader shares. */
export interface ServiceAuditedEvent {
  agentId: bigint;
  serviceHash: string;
  auditor: string;
  modelHash: string;
  verdict: VerifierVerdict;
  /** The service's report round; only reports of the current round count. */
  round: number;
  /** Distinct auditors reporting `verdict` for this service and model in the epoch and round, this report included. */
  reports: number;
  /** Reports `verdict` needs to be recorded; it is recorded once `reports` reaches it. */
  required: number;
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

export type ModelAuditedEvent = V2ModelAuditedEvent;

/** Identifies a service on chain: the hash of its trimmed lowercase name. */
export function serviceHash(service: string): string {
  return keccak256(toUtf8Bytes(service.trim().toLowerCase()));
}

/** Identifies the model a service was audited as. */
export function modelHash(model: string): string {
  return keccak256(toUtf8Bytes(model.trim().toLowerCase()));
}

/** Orders results the way the contracts require: strictly ascending (agentId, serviceHash). */
export function sortServiceResults(results: readonly ServiceResultInput[]): ServiceResultInput[] {
  return sortByAgentAndService(results);
}

/** How an auditor shows itself in UIs: `iconUri` and `url` are `https://` or `ipfs://` links, empty when unset. */
export type AuditorProfile = V2AuditorProfile;

/** The auditor roster's profile limits. */
export const MAX_AUDITOR_PROFILE_NAME_BYTES = 64;
export const MAX_AUDITOR_PROFILE_URI_BYTES = 256;

/**
 * Throws, with the reason, when `setAuditorProfile` would reject the profile. Same rules as the roster:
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
