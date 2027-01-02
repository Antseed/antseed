/**
 * Algorithm A (SPEC section 7.3): turns an attestation bundle into five claims
 * and, only if all pass, a pinned `EnclaveSession`.
 *
 * Every claim is evaluated on its own and any exception fails it, because the
 * bundle is untrusted JSON.
 */
import {
  HOST_ABI_VERSION,
  QUOTE_PURPOSE,
  SESSION_TTL_MS,
  claimResult,
  policyManifestViolation,
  upstreamAuthPolicyViolation,
  type AntseedTeeTrustManifest,
  type ApprovedRuntimeImage,
  type AttestationBundleV1,
  type ClaimResult,
  type EnclaveConfigDocumentV1,
  type EnclaveSession,
  type Hex32,
  type PeerIdHex,
  type SessionClaimId,
  type TdMeasurements,
  type VerifyQuoteFn,
} from '../types.js';
import {
  base64ToBytes,
  bytesToHex,
  canonicalJcs,
  constantTimeEqual,
  hexToBytes,
  sha256JcsHex,
} from '../crypto/canonical.js';
import { createSimulatedVerifyQuoteFn } from '../crypto/hardware-quote.js';
import {
  computeEgressPolicyHash,
  computeEnclaveInstanceId,
  computeExpectedRtmr3,
  computeWorkloadId,
  enclaveSignAlgId,
  recoverPeerIdFromSecp256k1,
} from '../crypto/keys.js';
import { buildAntseedRdV2, computeBundleDigest, sellerBoundSigningBytes } from '../crypto/report-data.js';
import { computeManifestDigest, verifyTrustManifest, type TrustManifestStore } from './trust-manifest.js';

const MAX_KEY_LIFETIME_MS = 86_400_000;
const CLOCK_SKEW_MS = 60_000;

/** A failed check. `reason` is stable and machine-readable. */
class CheckFailed extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
function check(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new CheckFailed(reason);
}

export interface TrustAnchors {
  trustManifest: AntseedTeeTrustManifest;
  /** Compressed secp256k1 public keys of the manifest signers. */
  trustedRootSigners: readonly string[];
  /** Remembers the newest manifest seen, so that an older one is refused. Its root signers apply as well. */
  manifestStore?: TrustManifestStore;
  /** Defaults to the simulated TDX verifier pinned to the manifest's hardware root. */
  verifyQuoteFn?: VerifyQuoteFn;
  /** The buyer's own clock. */
  nowMs?: number;
}

export interface VerifyEnclaveSessionOptions extends TrustAnchors {
  bundle: AttestationBundleV1;
  challengeNonce32: Uint8Array;
  /** The peer the buyer means to talk to. */
  peerId: PeerIdHex;
}

export interface SessionVerificationResult {
  ok: boolean;
  claims: ClaimResult[];
  /** Set iff every claim passed. */
  session?: EnclaveSession;
  failureReason?: string;
  /**
   * The quote answers this very challenge for this very peer. Without it a
   * genuine quote may have been relayed from someone else's machine.
   */
  quoteBoundToChallenge: boolean;
}

/** Manifest, quote chain, TCB status and debug flag; shared by both quote purposes. */
async function verifyGenuineTd(anchors: TrustAnchors, quote: Uint8Array, nowMs: number): Promise<TdMeasurements> {
  const { trustManifest } = anchors;
  const verdict = verifyTrustManifest(trustManifest, anchors.trustedRootSigners, nowMs);
  if (!verdict.ok) throw new CheckFailed(verdict.reason);
  const stored = anchors.manifestStore?.accept(trustManifest, nowMs);
  if (stored && !stored.ok) throw new CheckFailed(stored.reason);
  const verifyQuote = anchors.verifyQuoteFn ?? createSimulatedVerifyQuoteFn(trustManifest.hardwareRootCaPem);
  let result;
  try {
    result = await verifyQuote(quote, undefined, Math.floor(nowMs / 1000));
  } catch {
    throw new CheckFailed('quote_invalid');
  }
  check(result.status === 'UpToDate' || result.status === 'SWHardeningNeeded', `tcb_status_${result.status}`);
  check(result.td !== null, 'quote_without_td_report');
  check(result.td.debug === false, 'td_debug_enabled');
  return result.td;
}

function matchingImages(td: TdMeasurements, manifest: AntseedTeeTrustManifest): ApprovedRuntimeImage[] {
  const [mrtd, rtmr0, rtmr1, rtmr2] = [td.mrTd, td.rtMr0, td.rtMr1, td.rtMr2].map(bytesToHex);
  return manifest.approvedRuntimeImages.filter(
    (i) => i.mrtd === mrtd && i.rtmr0 === rtmr0 && i.rtmr1 === rtmr1 && i.rtmr2 === rtmr2,
  );
}

function findApprovedImage(td: TdMeasurements, manifest: AntseedTeeTrustManifest): ApprovedRuntimeImage {
  const matches = matchingImages(td, manifest);
  // Known to be bad is worse than unknown, so it gets its own reason.
  check(!matches.some((i) => i.status !== 'active'), 'runtime_image_revoked');
  check(matches[0] !== undefined, 'runtime_image_not_approved');
  return matches[0];
}

export async function verifyEnclaveSession(opts: VerifyEnclaveSessionOptions): Promise<SessionVerificationResult> {
  const { bundle, challengeNonce32, peerId, trustManifest: manifest } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const claims: ClaimResult[] = [];
  let failureReason: string | undefined;
  const claim = async <T>(id: SessionClaimId, evaluate: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      const value = await evaluate();
      claims.push(claimResult(id, true));
      return value;
    } catch (error) {
      const reason = error instanceof CheckFailed ? error.reason : 'malformed_evidence';
      failureReason ??= reason;
      claims.push(claimResult(id, false, reason));
      return undefined;
    }
  };

  const td = await claim('seller-node-tee-genuine', () =>
    verifyGenuineTd(opts, base64ToBytes(bundle.quoteB64), nowMs));

  await claim('seller-node-measured-runtime', () => {
    check(td !== undefined, 'no_genuine_quote');
    const { configDoc, policyManifest } = bundle;
    check(configDoc.version === 1 && configDoc.hostAbiVersion === HOST_ABI_VERSION, 'config_version');
    check(sha256JcsHex(policyManifest) === configDoc.policyManifestHash, 'policy_manifest_hash_mismatch');
    const workloadId = computeWorkloadId(configDoc);
    check(configDoc.workloadId === workloadId, 'workload_id_mismatch');
    check(constantTimeEqual(td.rtMr3, computeExpectedRtmr3(workloadId)), 'rtmr3_mismatch');
    // Last, so that `runtime_image_not_approved` means that nothing else is wrong.
    findApprovedImage(td, manifest);
  });

  const reportDataMatches = (): boolean => {
    const { enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey } = bundle.configDoc;
    const want = buildAntseedRdV2(QUOTE_PURPOSE.INTERACTIVE, challengeNonce32, {
      peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey, runtimeConfigHash: sha256JcsHex(bundle.configDoc),
    });
    return td !== undefined && constantTimeEqual(td.reportData, want);
  };

  await claim('seller-enclave-key-bound', () => {
    check(td !== undefined, 'no_genuine_quote');
    const { configDoc } = bundle;
    check(configDoc.peerId === peerId, 'peer_id_mismatch');
    // Another purpose (0x02, 0x03) or an old nonce gives different report_data.
    check(reportDataMatches(), 'report_data_mismatch');
    const buildFloorTs = matchingImages(td, manifest)[0]?.buildFloorTs;
    const { bootedAtMs, keyExpiresAtMs } = configDoc;
    check(Number.isSafeInteger(bootedAtMs) && Number.isSafeInteger(keyExpiresAtMs), 'key_validity_malformed');
    check(buildFloorTs === undefined || bootedAtMs >= buildFloorTs, 'booted_before_build_floor');
    check(bootedAtMs <= nowMs + CLOCK_SKEW_MS, 'booted_in_the_future');
    check(nowMs < keyExpiresAtMs, 'enclave_key_expired');
    check(keyExpiresAtMs <= bootedAtMs + MAX_KEY_LIFETIME_MS, 'enclave_key_lifetime_too_long');
    check(!manifest.revokedEnclaveKeys.includes(configDoc.enclaveSignPubKey), 'enclave_key_revoked');
    // Last, for the same reason as above.
    const image = findApprovedImage(td, manifest);
    check(configDoc.tlsTrustBundleHash === image.tlsTrustBundleHash, 'tls_trust_bundle_mismatch');
  });

  await claim('seller-wasm-policy', () => checkWorkloadPolicy(bundle, manifest));

  await claim('seller-bound', () => {
    let signer: string;
    try {
      signer = recoverPeerIdFromSecp256k1(
        sellerBoundSigningBytes(challengeNonce32, computeBundleDigest(bundle), peerId),
        bundle.sellerBoundSignature,
      );
    } catch {
      throw new CheckFailed('seller_signature_invalid');
    }
    check(signer === peerId, 'seller_signature_wrong_signer');
  });

  const ok = claims.every((c) => c.ok);
  let quoteBoundToChallenge = false;
  try {
    quoteBoundToChallenge = reportDataMatches();
  } catch {
    // Malformed config document: not bound.
  }
  return {
    ok,
    claims,
    quoteBoundToChallenge,
    ...(ok ? { session: pinSession(opts, td!, nowMs) } : {}),
    ...(failureReason === undefined ? {} : { failureReason }),
  };
}

function checkWorkloadPolicy({ configDoc, policyManifest: policy }: AttestationBundleV1, manifest: AntseedTeeTrustManifest): void {
  const violation = policyManifestViolation(policy);
  check(violation === undefined, `policy_violation: ${violation}`);
  check(policy.executionMode === configDoc.executionMode, 'execution_mode_mismatch');
  check(policy.egressClass === configDoc.egressClass, 'egress_class_mismatch');
  const sorted = [...policy.allowedUpstreams].sort();
  check(canonicalJcs(sorted) === canonicalJcs([...configDoc.allowedUpstreams].sort()), 'allowed_upstreams_mismatch');
  check(configDoc.egressPolicyHash === computeEgressPolicyHash(sorted), 'egress_policy_hash_mismatch');
  for (const id of sorted) {
    const entries = manifest.approvedUpstreams.filter((u) => u.upstreamId === id && u.status === 'active');
    check(entries.length > 0, 'upstream_not_approved');
    for (const entry of entries) {
      const authViolation = upstreamAuthPolicyViolation(entry);
      check(authViolation === undefined, authViolation!);
    }
  }
  if (policy.executionMode === 'mode_a_open_reseller' || policy.executionMode === 'mode_a_open_logic') {
    check(manifest.approvedModeAWasmModules.some((m) => m.status === 'active'
      && m.wasmModuleHash === configDoc.wasmModuleHash && m.executionMode === policy.executionMode), 'wasm_module_not_approved');
  }
}

/** Copies everything, so later changes to the caller's objects cannot reach Algorithm B. */
function pinSession(opts: VerifyEnclaveSessionOptions, td: TdMeasurements, nowMs: number): EnclaveSession {
  const { bundle } = opts;
  const manifest = structuredClone(opts.trustManifest);
  const doc: EnclaveConfigDocumentV1 = structuredClone(bundle.configDoc);
  const { mrtd, rtmr0, rtmr1, rtmr2, tlsTrustBundleHash } = findApprovedImage(td, manifest);
  return {
    peerId: doc.peerId,
    enclaveInstanceId: computeEnclaveInstanceId(enclaveSignAlgId(doc.enclaveSignAlg), hexToBytes(doc.enclaveSignPubKey)),
    enclaveSignAlg: doc.enclaveSignAlg,
    enclaveSignPubKey: doc.enclaveSignPubKey,
    enclaveEncPubKey: doc.enclaveEncPubKey,
    runtimeConfigHash: sha256JcsHex(doc),
    workloadId: doc.workloadId,
    wasmModuleHash: doc.wasmModuleHash,
    egressPolicyHash: doc.egressPolicyHash,
    executionMode: doc.executionMode,
    egressClass: doc.egressClass,
    allowedUpstreams: doc.allowedUpstreams,
    keyExpiresAtMs: doc.keyExpiresAtMs,
    sessionExpiresAtMs: Math.min(nowMs + SESSION_TTL_MS, doc.keyExpiresAtMs, manifest.validUntilMs),
    runtimeImage: { mrtd, rtmr0, rtmr1, rtmr2, tlsTrustBundleHash },
    manifestDigest: computeManifestDigest(manifest),
    manifestGeneration: manifest.manifestGeneration,
    manifestValidUntilMs: manifest.validUntilMs,
    pinnedManifest: manifest,
    trustedRootSigners: [...opts.trustedRootSigners],
    policyManifest: structuredClone(bundle.policyManifest),
    approvedUpstreams: manifest.approvedUpstreams.filter(
      (u) => u.status === 'active' && doc.allowedUpstreams.includes(u.upstreamId),
    ),
    seenRequestIds: new Set(),
    seenSeqToDigest: new Map(),
  };
}

/**
 * Seller side of stage 1 (SPEC 3.5): before sealing any secret, proves that
 * `enclaveEncPubKey` belongs to an approved, still empty enclave. Throws otherwise.
 */
export async function verifyProvisioningQuote(opts: TrustAnchors & {
  quote: Uint8Array;
  nonce32: Uint8Array;
  peerId: PeerIdHex;
  enclaveEncPubKey: Hex32;
  tlsTrustBundleHash: Hex32;
}): Promise<void> {
  const { peerId, enclaveEncPubKey, tlsTrustBundleHash } = opts;
  const td = await verifyGenuineTd(opts, opts.quote, opts.nowMs ?? Date.now());
  const image = findApprovedImage(td, opts.trustManifest);
  check(image.tlsTrustBundleHash === tlsTrustBundleHash, 'tls_trust_bundle_mismatch');
  check(constantTimeEqual(td.rtMr3, Buffer.alloc(48)), 'workload_already_loaded');
  const want = buildAntseedRdV2(QUOTE_PURPOSE.PROVISION, opts.nonce32, { peerId, enclaveEncPubKey, tlsTrustBundleHash });
  check(constantTimeEqual(td.reportData, want), 'report_data_mismatch');
}
