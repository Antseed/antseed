/**
 * Algorithm B (SPEC section 7.3): checks one execution receipt against the
 * pinned session and against what the buyer itself sent and received.
 *
 * The receipt is untrusted JSON until its signature verifies, and even then
 * every number the buyer can recompute is recomputed. Any failure is final and
 * produces a fraud exhibit.
 */
import {
  MODE_CAPABILITIES,
  claimResult,
  isRetryableUpstreamResult,
  isSingleDeliveryMode,
  resolveUpstreamAuthPolicy,
  type AntseedTeeTrustManifest,
  type ApprovedUpstreamConfig,
  type ClaimResult,
  type EnclaveSession,
  type EquivocationFraudProof,
  type FraudExhibit,
  type Hex32,
  type NeedAuthClaim,
  type PeerIdHex,
  type TeeExecutionReceiptV1,
  type UpstreamCallProvenanceV1,
} from '../types.js';
import { canonicalJcs, constantTimeEqual, parseJsonBytesStrict, sha256Hex, utf8Bytes } from '../crypto/canonical.js';
import { hashRequest, hashResponse, verifyEnclaveMessage, type PlainHttpRequest } from '../crypto/keys.js';
import { computeReceiptDigest, receiptSigningBytes } from '../crypto/report-data.js';
import {
  antiDecoyPasses,
  computeBillingAudit,
  extractDeliveredText,
  matchesAdvertisedModel,
  outputLengthRatioBps,
  summarizePrimaryCalls,
  type ModelAliasMap,
} from '../runtime/anti-decoy.js';
import { isEnvelopeWrapMeta } from '../runtime/host-transforms.js';
import { evaluateParamPreservation, parseBuyerRequest, type ParsedBuyerRequest } from '../runtime/prompt-envelope.js';
import { sessionTrustViolation, verifyTrustManifest, type TrustManifestStore } from './trust-manifest.js';

const CLOCK_SKEW_MS = 60_000;

/** The buyer's own record of the exchange. */
export interface ReceiptContext {
  requestId: string;
  channelId: string;
  buyerPeerId: PeerIdHex;
  sellerPeerId: PeerIdHex;
  advertisedService: string;
  request: PlainHttpRequest;
  /** Plaintext response body, exactly as reconstructed by the buyer. */
  responseBytes: Uint8Array;
  statusCode: number;
  usedE2e: boolean;
  buyerEphPub?: Uint8Array;
  /** Required with E2E: every chunk authenticated, in order, up to the final one. */
  e2eStreamComplete?: boolean;
  /** Tokens the seller asks to be paid for. */
  needAuth?: NeedAuthClaim;
  /**
   * Default: the buyer needs a successful answer, so an error receipt is refused.
   * Only an explicit `false` accepts one, and then only as an authentic, unbilled error.
   */
  expectSuccess2xx?: boolean;
}

export interface VerifyExecutionReceiptOptions {
  /** `undefined` when the seller delivered none (RT-16a). */
  receipt: TeeExecutionReceiptV1 | undefined;
  session: EnclaveSession;
  ctx: ReceiptContext;
  /** The buyer's own clock. */
  nowMs?: number;
  /** The newest manifest the buyer knows; every receipt is checked against it again. */
  manifestStore?: TrustManifestStore;
  /** The same, for a buyer without a store: verified here against the session's root signers. */
  currentManifest?: AntseedTeeTrustManifest;
}

/** An error response proves nothing about an upstream delivery, however authentic its receipt is. */
const NO_DELIVERY = 'error_sanitized_no_delivery_provenance';

export interface ReceiptVerificationResult {
  ok: boolean;
  claims: ClaimResult[];
  /** Set iff `ok`. */
  verifiedReceipt?: TeeExecutionReceiptV1;
  fraudExhibit?: FraudExhibit;
  equivocationFraudProof?: EquivocationFraudProof;
  failureReason?: string;
}

class CheckFailed extends Error {
  constructor(readonly reason: string, readonly detail?: string, readonly proof?: EquivocationFraudProof) {
    super(reason);
  }
}
function check(condition: boolean, reason: string, detail?: string): asserts condition {
  if (!condition) throw new CheckFailed(reason, detail);
}

/** Authentic receipts by session and sequence number: a fraud proof needs both signed sides. */
const authenticReceipts = new WeakMap<EnclaveSession, Map<number, TeeExecutionReceiptV1>>();

export function verifyExecutionReceipt(opts: VerifyExecutionReceiptOptions): ReceiptVerificationResult {
  const { session, ctx } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  // A private copy: the caller's object could otherwise change after the checks.
  let receipt: TeeExecutionReceiptV1 | undefined;
  try {
    receipt = structuredClone(opts.receipt);
    check(typeof receipt === 'object' && receipt !== null, 'receipt_missing');
    checkSessionTrust(opts, nowMs); // 0
    checkSessionBinding(receipt, session); // 1
    check(verifyEnclaveMessage(
      session.enclaveSignAlg, receiptSigningBytes(receipt), receipt.enclaveSignature, session.enclaveSignPubKey,
    ), 'enclave_signature_invalid'); // 2
    checkReplayAndEquivocation(receipt, session, ctx); // 3
    checkExchange(receipt, ctx); // 4
    checkTransport(receipt, ctx); // 5
    receipt.upstreamCalls.forEach((call, i) => checkUpstreamCall(call, i, session, nowMs)); // 6
    checkDisposition(receipt, session, ctx); // 7
    checkBilling(receipt, session, ctx); // 8
  } catch (error) {
    return reject(receipt, error); // 9
  }
  session.seenRequestIds.add(receipt.requestId);
  return {
    ok: true,
    claims: [
      claimResult('seller-receipt-authentic', true),
      receipt.outputDisposition === 'error_sanitized'
        ? claimResult('seller-upstream-provenance', false, NO_DELIVERY)
        : claimResult('seller-upstream-provenance', true),
      receipt.e2eEncrypted
        ? claimResult('seller-e2e-transport', true)
        : claimResult('seller-e2e-transport', false, 'plaintext_transport'),
    ],
    verifiedReceipt: receipt,
  };
}

function reject(receipt: TeeExecutionReceiptV1 | undefined, error: unknown): ReceiptVerificationResult {
  const { reason, detail, proof } = error instanceof CheckFailed
    ? error
    : { reason: 'receipt_malformed', detail: undefined, proof: undefined };
  let receiptDigest: Hex32 | undefined;
  try {
    receiptDigest = receipt && computeReceiptDigest(receipt);
  } catch {
    // Not canonicalisable, so there is no digest to report.
  }
  return {
    ok: false,
    claims: [
      claimResult('seller-receipt-authentic', false, reason),
      claimResult('seller-upstream-provenance', false, reason === 'error_response_without_provenance' ? NO_DELIVERY : reason),
      claimResult('seller-e2e-transport', false, reason),
    ],
    failureReason: reason,
    fraudExhibit: {
      reason,
      ...(detail === undefined ? {} : { detail }),
      ...(receiptDigest === undefined ? {} : { receiptDigest }),
      ...(receipt ? { receipt } : {}),
      ...(proof ? { equivocationFraudProof: proof } : {}),
    },
    ...(proof ? { equivocationFraudProof: proof } : {}),
  };
}

// ---------------------------------------------------------------------------
// Checks 0-5
// ---------------------------------------------------------------------------

/** The session may have expired, or something it relies on been revoked, since it was attested. */
function checkSessionTrust(opts: VerifyExecutionReceiptOptions, nowMs: number): void {
  const { session, currentManifest, manifestStore } = opts;
  if (currentManifest) {
    const verdict = verifyTrustManifest(currentManifest, session.trustedRootSigners, nowMs);
    if (!verdict.ok) throw new CheckFailed(verdict.reason);
    const violation = sessionTrustViolation(session, currentManifest, nowMs);
    check(violation === undefined, violation!);
  }
  if (manifestStore || !currentManifest) {
    const violation = sessionTrustViolation(session, manifestStore ? manifestStore.current : session.pinnedManifest, nowMs);
    check(violation === undefined, violation!);
  }
}

function checkSessionBinding(receipt: TeeExecutionReceiptV1, session: EnclaveSession): void {
  check(receipt.version === 1, 'receipt_version');
  const pinned = [
    'enclaveInstanceId', 'enclaveSignAlg', 'runtimeConfigHash', 'workloadId', 'executionMode', 'egressClass',
    'wasmModuleHash', 'egressPolicyHash',
  ] as const;
  for (const field of pinned) check(receipt[field] === session[field], 'session_binding_mismatch', field);
}

function checkReplayAndEquivocation(receipt: TeeExecutionReceiptV1, session: EnclaveSession, ctx: ReceiptContext): void {
  const { receiptSeq } = receipt;
  check(Number.isSafeInteger(receiptSeq) && receiptSeq >= 0, 'receipt_seq_malformed');
  const digest = computeReceiptDigest(receipt);
  const known = session.seenSeqToDigest.get(receiptSeq);
  let receipts = authenticReceipts.get(session);
  if (!receipts) authenticReceipts.set(session, (receipts = new Map()));
  if (known !== undefined && known !== digest) {
    const firstReceipt = receipts.get(receiptSeq);
    throw new CheckFailed('receipt_equivocation', `receiptSeq ${receiptSeq}`, {
      kind: 'equivocation',
      enclaveInstanceId: session.enclaveInstanceId,
      enclaveSignPubKey: session.enclaveSignPubKey,
      receiptSeq,
      firstReceiptDigest: known,
      conflictingReceiptDigest: digest,
      ...(firstReceipt ? { firstReceipt } : {}),
      conflictingReceipt: receipt,
    });
  }
  // Recorded for every authentic receipt, also one that fails a later check. Order does
  // not matter: concurrent requests finish in any order.
  session.seenSeqToDigest.set(receiptSeq, digest);
  receipts.set(receiptSeq, receipt);
  check(receipt.requestId === ctx.requestId, 'request_id_mismatch');
  check(!session.seenRequestIds.has(receipt.requestId), 'request_id_replayed');
}

function checkExchange(receipt: TeeExecutionReceiptV1, ctx: ReceiptContext): void {
  check(receipt.buyerPeerId === ctx.buyerPeerId, 'buyer_peer_id_mismatch');
  check(receipt.sellerPeerId === ctx.sellerPeerId, 'seller_peer_id_mismatch');
  check(receipt.channelId === ctx.channelId, 'channel_id_mismatch');
  check(receipt.advertisedService === ctx.advertisedService, 'advertised_service_mismatch');
  check(receipt.buyerRequestHash === hashRequest(ctx.request), 'request_hash_mismatch');
  check(receipt.buyerResponseHash === hashResponse(ctx.responseBytes), 'response_hash_mismatch');
  check(receipt.statusCode === ctx.statusCode, 'status_code_mismatch');
}

function checkTransport(receipt: TeeExecutionReceiptV1, ctx: ReceiptContext): void {
  check(receipt.e2eEncrypted === ctx.usedE2e, 'e2e_transport_mismatch');
  if (!ctx.usedE2e) return;
  check(ctx.e2eStreamComplete === true, 'e2e_stream_incomplete');
  check(
    ctx.buyerEphPub !== undefined && receipt.buyerEphPubHash === sha256Hex(ctx.buyerEphPub),
    'e2e_buyer_key_mismatch',
  );
}

// ---------------------------------------------------------------------------
// Check 6: every upstream call
// ---------------------------------------------------------------------------

function approvedUpstream(session: EnclaveSession, upstreamId: string): ApprovedUpstreamConfig | undefined {
  return session.allowedUpstreams.includes(upstreamId)
    ? session.approvedUpstreams.find((u) => u.upstreamId === upstreamId)
    : undefined;
}

const aliasMapsOf = (session: EnclaveSession) => (upstreamId: string): ModelAliasMap =>
  approvedUpstream(session, upstreamId)?.modelAliasMap ?? {};

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function checkUpstreamCall(c: UpstreamCallProvenanceV1, index: number, session: EnclaveSession, nowMs: number): void {
  const u = approvedUpstream(session, c.upstreamId);
  check(u !== undefined, 'upstream_not_allowed');
  check(c.callIndex === index, 'call_index_mismatch');
  check(c.upstreamHost === u.host && u.allowedPaths.includes(c.upstreamPath), 'upstream_endpoint_mismatch');
  check(c.httpMethod === 'POST', 'upstream_method_not_post');
  check(c.tlsVersion === 'TLSv1.3', 'tls_version');
  check(u.issuerSpkiPins.includes(c.issuerSpkiSha256), 'issuer_spki_not_pinned');
  check(c.sctCount >= u.minSctCount && new Set(c.ctLogIds).size >= u.minSctCount, 'insufficient_scts');
  check(c.ctLogIds.every((id) => u.allowedCtLogIds.includes(id)), 'ct_log_not_allowed');
  // Judged by the buyer's clock: the host controls the enclave's.
  check(
    c.leafCertNotBeforeMs <= nowMs + CLOCK_SKEW_MS && nowMs - CLOCK_SKEW_MS <= c.leafCertNotAfterMs,
    'upstream_cert_outside_validity',
    `leaf valid ${c.leafCertNotBeforeMs}..${c.leafCertNotAfterMs}, buyer clock ${nowMs}`,
  );
  const { executionMode } = session;
  check(MODE_CAPABILITIES[executionMode].allowedEnvelopeModes.includes(c.promptBinding.envelopeMode), 'envelope_mode_not_allowed');
  checkUpstreamAuth(c, u);
  const { inputTokens, outputTokens, cachedInputTokens, freshInputTokens } = c.usage;
  check(
    [inputTokens, outputTokens, cachedInputTokens, freshInputTokens].every(isCount)
      && inputTokens === freshInputTokens + cachedInputTokens,
    'upstream_usage_inconsistent',
  );
  check(!c.inspectable || session.policyManifest.allowInspectableIntermediate, 'inspectable_call_not_allowed');
  if (executionMode.startsWith('mode_b_')) {
    check(c.sanitizedUpstreamReqHash === undefined, 'private_prompt_hash_leaked');
  }
}

/** Judged by the signed manifest alone: the seller cannot present one kind of account as another. */
function checkUpstreamAuth(c: UpstreamCallProvenanceV1, u: ApprovedUpstreamConfig): void {
  const { allowedAuthSchemes, credentialClass, enforcesStateless } = resolveUpstreamAuthPolicy(u);
  check(allowedAuthSchemes.includes(c.authScheme), 'auth_scheme_not_allowed');
  check(c.credentialClass === credentialClass, 'credential_class_mismatch');
  check(c.authScheme !== 'oauth2_bearer' || u.oauthTokenEndpoint !== undefined, 'oauth_endpoint_not_pinned');
  const { storeDisabled } = c.promptBinding.effectiveParams;
  if (enforcesStateless) check(storeDisabled === true, 'upstream_storage_not_disabled');
  else check(storeDisabled === false, 'upstream_stateless_claim_invalid');
}

// ---------------------------------------------------------------------------
// Check 7: mode and disposition
// ---------------------------------------------------------------------------

function checkDisposition(receipt: TeeExecutionReceiptV1, session: EnclaveSession, ctx: ReceiptContext): void {
  const { outputDisposition: disposition, statusCode, billingAudit } = receipt;
  const { executionMode, policyManifest } = session;
  check(receipt.upstreamCalls.length <= policyManifest.maxUpstreamCalls, 'too_many_upstream_calls');
  if (isSingleDeliveryMode(executionMode)) {
    for (const call of receipt.upstreamCalls.slice(0, -1)) {
      check(
        isRetryableUpstreamResult(call.httpStatus, call.streamCompletedCleanly),
        'retry_after_final_result',
        `call ${call.callIndex} ended with HTTP ${call.httpStatus}`,
      );
    }
  }
  check(billingAudit.billingContract === policyManifest.billingContract, 'billing_contract_mismatch');

  if (disposition === 'error_sanitized') {
    check(statusCode < 200 || statusCode > 299, 'error_with_success_status');
    check(
      billingAudit.maxBillableFreshInputTokens === 0 && billingAudit.maxBillableCachedInputTokens === 0
        && billingAudit.maxBillableOutputTokens === 0,
      'error_response_billed',
    );
    const code = receipt.upstreamCalls.findLast((c) => c.scrubbedErrorCode !== undefined)?.scrubbedErrorCode;
    check(ctx.expectSuccess2xx === false, 'error_response_without_provenance', code);
    return;
  }

  check(statusCode >= 200 && statusCode <= 299, 'success_with_error_status');
  check(MODE_CAPABILITIES[executionMode].allowedSuccessDispositions.includes(disposition), 'disposition_not_allowed');
  if (disposition === 'wasm_synthesized') checkSynthesized(receipt, session, ctx);
  else checkSourceCall(receipt, session, ctx);
}

/** The untouched or host-transformed response of exactly one sealed upstream call. */
function checkSourceCall(receipt: TeeExecutionReceiptV1, session: EnclaveSession, ctx: ReceiptContext): void {
  const { outputDisposition: disposition, transformAudit } = receipt;
  const vc = receipt.upstreamCalls[receipt.verbatimCallIndex ?? -1];
  check(vc !== undefined, 'verbatim_call_missing');
  check(vc.inspectable === false, 'verbatim_call_not_sealed');
  check(receipt.statusCode === 200 && vc.httpStatus === 200, 'verbatim_call_status');
  check(vc.streamCompletedCleanly === true, 'verbatim_call_incomplete');
  check(vc.usage.outputTokens > 0, 'verbatim_call_without_output');
  check(
    matchesAdvertisedModel(vc.servedModel, ctx.advertisedService, aliasMapsOf(session)(vc.upstreamId)),
    'model_mismatch',
    `advertised ${ctx.advertisedService}, served ${vc.servedModel}`,
  );
  const { promptBinding } = vc;
  check(promptBinding.buyerPayloadPreserved === true, 'buyer_payload_not_preserved');
  check(promptBinding.paramsDowngraded === false, 'params_downgraded');
  checkEffectiveParams(promptBinding.effectiveParams, parseBuyer(ctx));
  if (session.executionMode === 'mode_a_open_reseller') {
    check(
      promptBinding.exactPassthrough === true && promptBinding.buyerPayloadExactMatch === true
        && promptBinding.injectedBytesBucket === '0',
      'not_exact_passthrough',
    );
  }

  if (disposition === 'host_audited_transform') {
    check(
      receipt.hostTransformId !== undefined && transformAudit?.op === receipt.hostTransformId,
      'transform_audit_mismatch',
    );
    if (transformAudit.op === 'envelope-wrap-v1') {
      check(isCount(transformAudit.metaBytes) && transformAudit.metaBytes <= 1024, 'transform_audit_mismatch');
      checkWrappedResponse(ctx.responseBytes, vc.upstreamRespHash);
    } else {
      check(transformAudit.op === 'pii-redact-v1', 'transform_audit_mismatch');
      const { redactionCount, redactedBytes } = transformAudit;
      check(isCount(redactionCount) && isCount(redactedBytes), 'transform_audit_mismatch');
      check((redactionCount === 0) === (redactedBytes === 0), 'transform_audit_mismatch');
      // Nothing redacted means nothing changed, which the buyer can check itself.
      check(redactionCount > 0 || sha256Hex(ctx.responseBytes) === vc.upstreamRespHash, 'verbatim_bytes_mismatch');
    }
  } else {
    // "Verbatim" is checked by the buyer itself: these are the bytes the upstream sent.
    check(sha256Hex(ctx.responseBytes) === vc.upstreamRespHash, 'verbatim_bytes_mismatch');
  }
}

/** The scalars the receipt states in full are compared with the buyer's own request, not taken on trust. */
function checkEffectiveParams(sent: UpstreamCallProvenanceV1['promptBinding']['effectiveParams'], buyer: ParsedBuyerRequest): void {
  const { maxTokens, temperature, topP, stop } = buyer;
  const weakened = evaluateParamPreservation(
    { maxTokens, temperature, topP, stop },
    { maxTokens: sent.maxTokens, temperature: sent.temperature, topP: sent.topP, stop: sent.stop },
  );
  check(weakened.length === 0, 'params_downgraded', weakened.join(', '));
}

/**
 * The measured transform writes one canonical document. Comparing the whole of
 * it leaves no place for extra fields, spacing or free text.
 */
function checkWrappedResponse(responseBytes: Uint8Array, upstreamRespHash: Hex32): void {
  const { antseedEnvelopeVersion, providerMeta, upstreamContent } = parseJsonBytesStrict<Record<string, unknown>>(responseBytes);
  check(antseedEnvelopeVersion === 1, 'transform_envelope_malformed', 'antseedEnvelopeVersion');
  check(isEnvelopeWrapMeta(providerMeta), 'transform_envelope_malformed', 'providerMeta');
  check(
    typeof upstreamContent === 'string' && sha256Hex(utf8Bytes(upstreamContent)) === upstreamRespHash,
    'verbatim_bytes_mismatch',
  );
  const expected = utf8Bytes(canonicalJcs({ antseedEnvelopeVersion, providerMeta, upstreamContent }));
  check(constantTimeEqual(expected, responseBytes), 'transform_envelope_malformed', 'unexpected content');
}

function checkSynthesized(receipt: TeeExecutionReceiptV1, session: EnclaveSession, ctx: ReceiptContext): void {
  const audit = receipt.antiDecoy;
  check(audit !== undefined, 'anti_decoy_missing');
  const { primaryCalls: _calls, ...recomputed } = summarizePrimaryCalls(
    receipt.upstreamCalls, ctx.advertisedService, aliasMapsOf(session),
  );
  check(audit.claimedPrimaryModel === ctx.advertisedService, 'anti_decoy_inconsistent');
  for (const field of Object.keys(recomputed) as Array<keyof typeof recomputed>) {
    check(audit[field] === recomputed[field], 'anti_decoy_inconsistent', field);
  }
  const deliveredTextBytes = utf8Bytes(extractDeliveredText(ctx.responseBytes)).length;
  check(audit.deliveredTextBytes === deliveredTextBytes, 'anti_decoy_inconsistent', 'deliveredTextBytes');
  check(
    audit.primaryOutputLengthRatioBps === outputLengthRatioBps(deliveredTextBytes, audit.primaryResponseTextBytes),
    'anti_decoy_inconsistent', 'primaryOutputLengthRatioBps',
  );
  check(
    audit.passed === true && antiDecoyPasses(audit, session.policyManifest),
    'anti_decoy_failed',
    `overlap ${audit.primaryShingleOverlapBps} bps, length ratio ${audit.primaryOutputLengthRatioBps} bps, `
      + `primary output ${audit.primaryOutputTokens} tokens`,
  );
}

// ---------------------------------------------------------------------------
// Check 8: billing gate
// ---------------------------------------------------------------------------

const parseBuyer = (ctx: ReceiptContext): ParsedBuyerRequest => parseBuyerRequest(ctx.request.bodyBytes, ctx.request.path);

/**
 * Computes the whole audit again from the per-call usage, the pinned policy and
 * the buyer's own bytes. What remains to trust is each call's usage, as the
 * upstream reported it to the measured runtime.
 */
function checkBilling(receipt: TeeExecutionReceiptV1, session: EnclaveSession, ctx: ReceiptContext): void {
  const { billingAudit, outputDisposition, statusCode, upstreamCalls, verbatimCallIndex } = receipt;
  const succeeded = outputDisposition !== 'error_sanitized';
  const synthesized = outputDisposition === 'wasm_synthesized';
  const { buyerVisibleFreshInputTokens } = parseBuyer(ctx);
  check(billingAudit.buyerVisibleFreshInputTokens === buyerVisibleFreshInputTokens, 'visible_tokens_mismatch');
  check(!succeeded || billingAudit.upstreamAuthoritative === true, 'usage_not_authoritative');
  const deliveredCall = succeeded && !synthesized ? upstreamCalls[verbatimCallIndex ?? -1] : undefined;
  const expected = computeBillingAudit({
    policy: session.policyManifest,
    advertisedService: ctx.advertisedService,
    aliasMapFor: aliasMapsOf(session),
    outputDisposition,
    statusCode,
    upstreamCalls,
    ...(deliveredCall ? { deliveredCall } : {}),
    deliveredTextBytes: synthesized ? utf8Bytes(extractDeliveredText(ctx.responseBytes)).length : 0,
    buyerVisibleFreshInputTokens,
    isUsageAuthoritative: () => true, // required of the receipt just above
  });
  for (const field of Object.keys(expected) as Array<keyof typeof expected>) {
    check(
      billingAudit[field] === expected[field], 'billing_audit_mismatch',
      `${field}: receipt says ${billingAudit[field]}, recomputed ${expected[field]}`,
    );
  }
  check(Object.keys(billingAudit).length === Object.keys(expected).length, 'billing_audit_mismatch', 'unknown field');
  const { needAuth } = ctx;
  if (!needAuth) return;
  // Fresh, cached and output are compared separately: cached tokens are never payable as fresh ones.
  const gates = [
    ['fresh', needAuth.freshInputTokens, billingAudit.maxBillableFreshInputTokens],
    ['cached', needAuth.cachedInputTokens, billingAudit.maxBillableCachedInputTokens],
    ['output', needAuth.outputTokens, billingAudit.maxBillableOutputTokens],
  ] as const;
  for (const [kind, asked, limit] of gates) {
    check(Number.isSafeInteger(asked) && asked >= 0 && asked <= limit, 'billing_gate_exceeded', `${kind}: asked ${asked}, limit ${limit}`);
  }
}
