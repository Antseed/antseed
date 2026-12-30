/**
 * M-of-N signed trust manifest (SPEC section 7.3): the buyer's only source for
 * approved images, modules, upstreams and revocations.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import type { AntseedTeeTrustManifest, EnclaveSession, Hex32 } from '../types.js';
import { canonicalJcs, hexToBytes, sha256JcsHex, utf8Bytes } from '../crypto/canonical.js';
import { signSecp256k1, verifySecp256k1, type Secp256k1KeyPair } from '../crypto/keys.js';

export type UnsignedTrustManifest = Omit<AntseedTeeTrustManifest, 'signatures'>;

export const TRUST_MANIFEST_THRESHOLD = 2;

function withoutSignatures(manifest: UnsignedTrustManifest): UnsignedTrustManifest {
  const { signatures: _signatures, ...unsigned } = manifest as AntseedTeeTrustManifest;
  return unsigned;
}

function manifestSigningBytes(manifest: UnsignedTrustManifest): Buffer {
  return utf8Bytes(`antseed-trust-manifest-v1\0${canonicalJcs(withoutSignatures(manifest))}`);
}

/** Identifies the content. Two signer subsets may sign the same manifest, so signatures are left out. */
export function computeManifestDigest(manifest: UnsignedTrustManifest): Hex32 {
  return sha256JcsHex(withoutSignatures(manifest));
}

export function signTrustManifest(
  manifest: UnsignedTrustManifest,
  signers: ReadonlyArray<Pick<Secp256k1KeyPair, 'privateKey' | 'publicKeyHex'>>,
): AntseedTeeTrustManifest {
  const signingBytes = manifestSigningBytes(manifest);
  return {
    ...manifest,
    signatures: signers.map((s) => ({
      signerPubKey: s.publicKeyHex,
      signature: signSecp256k1(signingBytes, s.privateKey),
    })),
  };
}

export class TrustRootConfigError extends Error {
  override readonly name = 'TrustRootConfigError';
}

function isCompressedPubKey(key: unknown): boolean {
  try {
    secp256k1.ProjectivePoint.fromHex(hexToBytes(key as string, 33)).assertValidity();
    return true;
  } catch {
    return false;
  }
}

/**
 * Run once, where a buyer is configured. With fewer distinct signers than the
 * threshold no manifest could ever verify, and a repeated key hides that.
 */
export function validateTrustedRootSigners(signers: readonly string[]): void {
  if (!Array.isArray(signers) || !signers.every(isCompressedPubKey)) {
    throw new TrustRootConfigError('trusted root signers must be 33-byte compressed secp256k1 public keys in lowercase hex');
  }
  if (new Set(signers).size !== signers.length || signers.length < TRUST_MANIFEST_THRESHOLD) {
    throw new TrustRootConfigError(`at least ${TRUST_MANIFEST_THRESHOLD} distinct trusted root signers are required`);
  }
}

export type TrustManifestVerdict = { ok: true } | { ok: false; reason: string };
const refuse = (reason: string): TrustManifestVerdict => ({ ok: false, reason });

const isInWindow = (window: Pick<AntseedTeeTrustManifest, 'validFromMs' | 'validUntilMs'>, nowMs: number): boolean =>
  window.validFromMs <= nowMs && nowMs <= window.validUntilMs;

/** Needs two distinct root signers with valid low-S signatures; others are ignored. */
export function verifyTrustManifest(
  manifest: AntseedTeeTrustManifest,
  trustedRootSigners: readonly string[],
  nowMs: number,
): TrustManifestVerdict {
  try {
    validateTrustedRootSigners(trustedRootSigners);
  } catch {
    return refuse('trusted_root_signers_invalid');
  }
  try {
    if (manifest.version !== 1) return refuse('manifest_version');
    const signingBytes = manifestSigningBytes(manifest);
    const signers = new Set<string>();
    for (const { signerPubKey, signature } of manifest.signatures) {
      if (trustedRootSigners.includes(signerPubKey) && verifySecp256k1(signingBytes, signature, signerPubKey)) {
        signers.add(signerPubKey);
      }
    }
    if (signers.size < TRUST_MANIFEST_THRESHOLD) return refuse('manifest_signature_threshold');
    if (!Number.isSafeInteger(manifest.manifestGeneration) || manifest.manifestGeneration < 1) {
      return refuse('manifest_generation_malformed');
    }
    if (!isInWindow(manifest, nowMs)) return refuse('manifest_outside_validity_window');
    return { ok: true };
  } catch {
    return refuse('manifest_malformed');
  }
}

/**
 * The newest manifest a buyer has accepted. Signatures alone do not stop a
 * replay of an old manifest from before a revocation; the generation does.
 * A real buyer persists generation and digest across restarts.
 */
export class TrustManifestStore {
  private accepted: { manifest: AntseedTeeTrustManifest; digest: Hex32 } | undefined;

  constructor(private readonly trustedRootSigners: readonly string[]) {
    validateTrustedRootSigners(trustedRootSigners);
  }

  get current(): AntseedTeeTrustManifest | undefined { return this.accepted?.manifest; }
  /** 0 before the first manifest. */
  get highestSeenGeneration(): number { return this.accepted?.manifest.manifestGeneration ?? 0; }
  get manifestDigest(): Hex32 | undefined { return this.accepted?.digest; }

  accept(manifest: AntseedTeeTrustManifest, nowMs: number): TrustManifestVerdict {
    let copy: AntseedTeeTrustManifest;
    try {
      copy = structuredClone(manifest);
    } catch {
      return refuse('manifest_malformed');
    }
    const verdict = verifyTrustManifest(copy, this.trustedRootSigners, nowMs);
    if (!verdict.ok) return verdict;
    const digest = computeManifestDigest(copy);
    if (copy.manifestGeneration < this.highestSeenGeneration) return refuse('manifest_rollback');
    if (copy.manifestGeneration === this.highestSeenGeneration && digest !== this.manifestDigest) {
      return refuse('manifest_generation_conflict');
    }
    this.accepted = { manifest: copy, digest };
    return verdict;
  }
}

/**
 * Whether a session that once verified may still be used. Run before every send
 * and for every receipt. `current` must already be verified, as a
 * `TrustManifestStore` guarantees. Returns the first violation, or undefined.
 */
export function sessionTrustViolation(
  session: EnclaveSession, current: AntseedTeeTrustManifest | undefined, nowMs: number,
): string | undefined {
  // Written so that a missing or malformed number counts as expired.
  if (!(nowMs < session.sessionExpiresAtMs)) return 'session_expired';
  if (current === undefined) return 'manifest_missing';
  if (!isInWindow(current, nowMs)) return 'manifest_outside_validity_window';
  if (!(current.manifestGeneration >= session.manifestGeneration)) return 'manifest_rollback';
  if (current.manifestGeneration === session.manifestGeneration && computeManifestDigest(current) !== session.manifestDigest) {
    return 'manifest_generation_conflict';
  }
  if (current.revokedEnclaveKeys.includes(session.enclaveSignPubKey)) return 'enclave_key_revoked';
  const { mrtd, rtmr0, rtmr1, rtmr2, tlsTrustBundleHash } = session.runtimeImage;
  if (!current.approvedRuntimeImages.some((i) => i.status === 'active' && i.mrtd === mrtd && i.rtmr0 === rtmr0
    && i.rtmr1 === rtmr1 && i.rtmr2 === rtmr2 && i.tlsTrustBundleHash === tlsTrustBundleHash)) return 'runtime_image_revoked';
  if (session.executionMode.startsWith('mode_a_') && !current.approvedModeAWasmModules.some((m) => m.status === 'active'
    && m.wasmModuleHash === session.wasmModuleHash && m.executionMode === session.executionMode)) return 'wasm_module_revoked';
  if (!session.allowedUpstreams.every((id) =>
    current.approvedUpstreams.some((u) => u.upstreamId === id && u.status === 'active'))) return 'upstream_revoked';
  return undefined;
}
