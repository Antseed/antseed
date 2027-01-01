/**
 * The one gate a colony worker passes before anything is encrypted to it, used
 * by the pool (to admit the worker) and by the buyer (before it seals), each
 * with trusted values of its own. A proof must answer a challenge the checker
 * just made and be bound to the worker's decryption key. Everything else
 * refuses: no claim, an unknown type, nothing to check it against, or evidence
 * that does not check out. A worker's word about itself is never enough.
 * Spec: docs/protocol/colony-pool.md, "Proof of a locked machine".
 */

import { randomBytes } from 'node:crypto';
import { DEVICE_ATTESTATION_MAX_AGE_S, isDeviceAttestation, verifyDeviceAttestation } from './apple-attestation.js';
import { APPROVED_SPARK_BOOTS, type SealedSparkReference } from './approved-spark-boots.js';
import {
  makeCredential,
  platformChipId,
  verifyPlatformEvidence,
  type PlatformEvidence,
  type PlatformIdentity,
  type PlatformReference,
} from './platform-attestation.js';
import { isWorkerAttestation, verifyWorkerAttestation } from './worker-attestation.js';
import type { WorkerKeyCertificate } from './worker-crypto.js';

export { APPROVED_SPARK_BOOTS, parseSealedSparkReferences, type SealedSparkReference } from './approved-spark-boots.js';

/** A sealed DGX Spark's TPM evidence (github.com/Antseed/spark-seal). */
export const SEALED_SPARK_PROOF = 'sealed-spark';
/** A Mac: Apple's device attestation (SIP on, full Secure Boot) and the app's report that it is hardened. */
export const APPLE_MAC_PROOF = 'apple-mda';

/** How long a verified proof lets a key be encrypted to, from when its challenge was made. */
export const WORKER_PROOF_MAX_AGE_S = 600;
/** How long a challenge may wait for its answer. */
export const WORKER_PROOF_REPLY_S = 120;

/** What a worker says it can prove, and the public identity the challenge is made for. */
export interface WorkerProofClaim {
  type: string;
  identity: Record<string, string>;
}

/** The checker's challenge, as sent to the worker: fresh, and meaningless to anyone else. */
export type WorkerProofChallenge = Record<string, string>;

/**
 * What a checker trusts. It is the checker's own: shipped with this package or
 * set in its configuration, never anything a pool or a worker sent.
 */
export interface WorkerProofTrust {
  /** References of sealed DGX Sparks, beside the shipped ones (APPROVED_SPARK_BOOTS). */
  sealedSparks?: readonly SealedSparkReference[];
  /** Trust anchor of the TPM certificates; Nuvoton's root unless a test overrides it. */
  tpmRootCertificate?: string;
  /** Trust anchors of Apple's device attestations; Apple's root unless a test overrides it. */
  deviceAttestationRoots?: string[];
}

/** The worker being checked: the key its proof must be bound to. */
export type ProvenSubject = Pick<WorkerKeyCertificate, 'worker' | 'key' | 'pool' | 'expires' | 'certificate' | 'attestationKey'>;

export interface VerifiedWorkerProof {
  /** Until when the key may be encrypted to, unix seconds. */
  validUntil: number;
  /**
   * The key the proven machine signs usage receipts with; set for a machine
   * whose worker can't read its answers, which then need a receipt to be paid.
   */
  receiptKey?: string;
}

/** One proof type: how to challenge a claimed identity and check the answer. Both throw to refuse. */
export interface WorkerProofType {
  begin(identity: Record<string, string>, subject: ProvenSubject, trust: WorkerProofTrust): {
    challenge: WorkerProofChallenge;
    verify(evidence: unknown, now: number): { validUntil?: number; receiptKey?: string };
  };
}

/** A challenge awaiting its answer. */
export interface PendingWorkerProof {
  type: string;
  challenge: WorkerProofChallenge;
  /** Checks the answer, once; throws the reason the key may not be encrypted to. */
  verify(evidence: unknown, now?: number): VerifiedWorkerProof;
}

const CHIP_ID = /^[0-9a-f]{64}$/;

/** Every sealed Spark reference a checker has: the shipped ones, then its own. */
function sealedSparkReferences(trust: WorkerProofTrust): SealedSparkReference[] {
  return [...APPROVED_SPARK_BOOTS, ...(trust.sealedSparks ?? [])];
}

/** The TPM chips a checker's references name: the only sealed Sparks whose proof it can accept. */
export function trustedSparkChips(trust: WorkerProofTrust): string[] {
  return [...new Set(sealedSparkReferences(trust).flatMap((reference) => (Array.isArray(reference.chips) ? reference.chips : [])))];
}

const sealedSpark: WorkerProofType = {
  begin(identity, subject, trust) {
    const claimed: PlatformIdentity = { ekCertificate: identity['ekCertificate'] ?? '', akPublic: identity['akPublic'] ?? '' };
    const references = sealedSparkReferences(trust);
    if (references.length === 0) throw new Error('no reference for a sealed DGX Spark is shipped or configured');
    // A TPM certificate shows a genuine chip, not which computer it is in: anyone can write a good
    // boot's values into a TPM module of their own. Only chips a reference names are Sparks.
    const chip = platformChipId(claimed.ekCertificate);
    const forChip: PlatformReference[] = references.filter((reference) =>
      Array.isArray(reference.chips) && reference.chips.some((id) => CHIP_ID.test(id) && id === chip));
    if (forChip.length === 0) throw new Error(`the TPM chip ${chip} is not one a reference names`);
    const made = makeCredential(claimed);
    return {
      challenge: { nonce: made.nonce, credential: made.credential },
      verify(evidence, at) {
        if (typeof evidence !== 'object' || evidence === null) throw new Error('no evidence');
        const answer = evidence as PlatformEvidence;
        if (answer.serviceKey !== subject.key.toLowerCase()) throw new Error('the evidence is for another key than the worker certified');
        let reason = '';
        for (const reference of forChip) {
          const result = verifyPlatformEvidence(answer, {
            challenge: made,
            reference,
            now: at,
            ...(trust.tpmRootCertificate ? { rootCertificate: trust.tpmRootCertificate } : {}),
          });
          if (result.valid) return { receiptKey: result.report.quotedSigningKey };
          reason = result.reason;
        }
        throw new Error(reason);
      },
    };
  },
};

/**
 * Apple vouches for a Mac and its SIP and Secure Boot state, in an answer to a
 * nonce naming the worker and its keys; the app reports that it is hardened.
 * Neither is enough alone. It does not show that the keys are on that Mac, or
 * which app holds them.
 */
const appleMac: WorkerProofType = {
  begin(identity, subject, trust) {
    const attestationKey = subject.attestationKey;
    if (!attestationKey || identity['attestationKey'] !== attestationKey) throw new Error('the worker certified no attestation key');
    const nonce = randomBytes(32).toString('hex');
    return {
      challenge: { nonce },
      verify(evidence, at) {
        const { attestation, device } = (evidence ?? {}) as { attestation?: unknown; device?: unknown };
        if (!isWorkerAttestation(attestation)) throw new Error('no attestation from the app');
        const report = verifyWorkerAttestation(attestation, subject, { nonce, maxAgeS: WORKER_PROOF_REPLY_S, now: at });
        if (!report.valid) throw new Error(report.reason);
        if (!report.hardened) throw new Error('the Mac is not hardened (signed build, hardened runtime, confidential engine, SIP on, app-bound key)');
        if (!isDeviceAttestation(device)) throw new Error('Apple does not attest this Mac');
        const apple = verifyDeviceAttestation(device, {
          worker: subject.worker,
          key: subject.key,
          attestationKey,
          serialNumber: attestation.serial ?? '',
          maxAgeS: DEVICE_ATTESTATION_MAX_AGE_S,
          now: at,
          ...(trust.deviceAttestationRoots ? { roots: trust.deviceAttestationRoots } : {}),
        });
        if (!apple.valid || apple.validUntil === undefined) throw new Error(`Apple does not attest this Mac: ${apple.reason}`);
        return { validUntil: apple.validUntil };
      },
    };
  },
};

/** Every proof a worker can pass. A new kind of machine is a new entry here, checked the same way. */
export const WORKER_PROOF_TYPES: Readonly<Record<string, WorkerProofType>> = {
  [SEALED_SPARK_PROOF]: sealedSpark,
  [APPLE_MAC_PROOF]: appleMac,
};

export function isWorkerProofClaim(value: unknown): value is WorkerProofClaim {
  if (typeof value !== 'object' || value === null) return false;
  const { type, identity } = value as { type?: unknown; identity?: unknown };
  return typeof type === 'string' && typeof identity === 'object' && identity !== null && !Array.isArray(identity)
    && Object.values(identity).every((field) => typeof field === 'string');
}

/**
 * Challenges a worker to prove that its certified encryption key is held on a
 * machine a proof type accepts. Throws when nothing it claims could be.
 */
export function beginWorkerProof(
  claim: unknown,
  subject: ProvenSubject,
  trust: WorkerProofTrust,
  now: number = Math.floor(Date.now() / 1000),
): PendingWorkerProof {
  if (!isWorkerProofClaim(claim)) throw new Error('the worker claims no proof of a locked machine');
  const type = Object.hasOwn(WORKER_PROOF_TYPES, claim.type) ? WORKER_PROOF_TYPES[claim.type] : undefined;
  if (!type) throw new Error(`unknown proof type ${claim.type.slice(0, 32)}`);
  const pending = type.begin(claim.identity, subject, trust);
  let answered = false;
  return {
    type: claim.type,
    challenge: pending.challenge,
    verify(evidence, at = Math.floor(Date.now() / 1000)) {
      if (answered) throw new Error('the challenge was already answered');
      answered = true;
      if (at - now > WORKER_PROOF_REPLY_S) throw new Error('the proof answers a stale challenge');
      const { validUntil, receiptKey } = pending.verify(evidence, at);
      return {
        validUntil: Math.min(now + WORKER_PROOF_MAX_AGE_S, validUntil ?? Infinity),
        ...(receiptKey ? { receiptKey } : {}),
      };
    },
  };
}
