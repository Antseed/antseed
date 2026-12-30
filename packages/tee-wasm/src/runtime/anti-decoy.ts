/**
 * Primary-model anti-decoy and billing audits (SPEC section 6.2). Pure
 * functions, used by the enclave to produce the audits and by the buyer to
 * recompute them.
 */
import type {
  AntiDecoyAuditV1,
  BillingAuditV1,
  ExecutionMode,
  OutputDisposition,
  UpstreamCallProvenanceV1,
  WorkloadPolicyManifestV1,
} from '../types.js';
import { parseJsonBytesStrict, utf8Bytes } from '../crypto/canonical.js';

/** advertised service -> model ids accepted as serving it. */
export type ModelAliasMap = Readonly<Record<string, readonly string[]>>;

export function matchesAdvertisedModel(
  servedModel: string,
  advertisedService: string,
  aliasMap: ModelAliasMap = {},
): boolean {
  if (servedModel === '') return false;
  if (servedModel === advertisedService) return true;
  return Object.hasOwn(aliasMap, advertisedService) && aliasMap[advertisedService]!.includes(servedModel);
}

export function estimateBuyerVisibleTokens(utf8ByteLength: number): number {
  return Math.max(1, Math.ceil(utf8ByteLength / 4));
}

// ---------------------------------------------------------------------------
// Delivered text
// ---------------------------------------------------------------------------

/** Response fields that hold protocol identifiers rather than text for the buyer. */
const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  'type', 'role', 'id', 'model', 'object', 'status', 'stop_reason', 'finish_reason',
]);
const IDENTIFIER_RE = /^[\w.:/-]{1,128}$/;
/** Beyond this, "identifiers" count as text too, so they cannot carry an answer. */
const MAX_PROTOCOL_BYTES = 512;

/**
 * The text a synthesized response shows the buyer. For JSON this is every
 * string value except a small budget of protocol identifiers, wherever the
 * guest put it; anything else counts in full.
 */
export function extractDeliveredText(body: Uint8Array): string {
  let document: unknown;
  try {
    document = parseJsonBytesStrict(body);
  } catch {
    return Buffer.from(body).toString('utf8');
  }
  if (typeof document !== 'object' || document === null) return Buffer.from(body).toString('utf8');

  const parts: string[] = [];
  let protocolBytes = 0;
  const visit = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (PROTOCOL_KEYS.has(key) && IDENTIFIER_RE.test(value) && protocolBytes + value.length <= MAX_PROTOCOL_BYTES) {
        protocolBytes += value.length;
      } else {
        parts.push(value);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, '');
    } else if (typeof value === 'object' && value !== null) {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(document, '');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Shingle overlap
// ---------------------------------------------------------------------------

const SHINGLE_CHARS = 4;

const normalize = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Share of `deliveredText`'s character 4-grams that occur in the corpus, in basis points. */
export function computeShingleOverlapBps(deliveredText: string, primaryCorpusText: string): number {
  const delivered = normalize(deliveredText);
  const corpus = normalize(primaryCorpusText);
  if (delivered.length < SHINGLE_CHARS) return corpus.includes(delivered) ? 10_000 : 0;

  const shingles = new Set<string>();
  for (let i = 0; i + SHINGLE_CHARS <= corpus.length; i++) shingles.add(corpus.slice(i, i + SHINGLE_CHARS));
  const total = delivered.length - SHINGLE_CHARS + 1;
  let contained = 0;
  for (let i = 0; i < total; i++) {
    if (shingles.has(delivered.slice(i, i + SHINGLE_CHARS))) contained++;
  }
  return Math.floor((contained * 10_000) / total);
}

// ---------------------------------------------------------------------------
// Anti-decoy
// ---------------------------------------------------------------------------

/** The facts about the primary calls that a buyer can recompute from the receipt alone. */
export function summarizePrimaryCalls<C extends UpstreamCallProvenanceV1>(
  upstreamCalls: readonly C[],
  advertisedService: string,
  aliasMapFor: (upstreamId: string) => ModelAliasMap,
) {
  const completed = upstreamCalls.filter((c) => c.httpStatus === 200 && c.streamCompletedCleanly);
  const primaryCalls = completed.filter(
    (c) => matchesAdvertisedModel(c.servedModel, advertisedService, aliasMapFor(c.upstreamId)),
  );
  return {
    primaryCalls,
    primaryCallCount: primaryCalls.length,
    primaryCalledWithBuyerInput: primaryCalls.some((c) => c.promptBinding.buyerPayloadPreserved),
    primaryOutputTokens: primaryCalls.reduce((sum, c) => sum + c.usage.outputTokens, 0),
    mixedModelUsed: primaryCalls.length < completed.length,
  };
}

export function outputLengthRatioBps(deliveredTextBytes: number, primaryResponseTextBytes: number): number {
  return Math.round((deliveredTextBytes * 10_000) / Math.max(1, primaryResponseTextBytes));
}

export type AntiDecoyThresholds = Pick<WorkloadPolicyManifestV1, 'maxOutputLengthRatioBps' | 'minShingleOverlapBps'>;

/** The exact SPEC 6.2 pass condition over the recorded numbers. */
export function antiDecoyPasses(a: Omit<AntiDecoyAuditV1, 'passed'>, policy: AntiDecoyThresholds): boolean {
  return a.primaryCallCount >= 1
    && a.primaryCalledWithBuyerInput
    && a.primaryOutputTokens >= (a.deliveredTextBytes > 64 ? 4 : 1)
    && a.primaryOutputLengthRatioBps <= policy.maxOutputLengthRatioBps
    && a.primaryShingleOverlapBps >= policy.minShingleOverlapBps;
}

export function evaluateAntiDecoy(input: {
  upstreamCalls: readonly UpstreamCallProvenanceV1[];
  /** Extracted response text of each upstream call, by position. */
  responseTexts: readonly string[];
  deliveredText: string;
  advertisedService: string;
  aliasMapFor: (upstreamId: string) => ModelAliasMap;
  policy: AntiDecoyThresholds;
}): AntiDecoyAuditV1 {
  const { primaryCalls, ...summary } = summarizePrimaryCalls(
    input.upstreamCalls, input.advertisedService, input.aliasMapFor,
  );
  const primaryTexts = primaryCalls.map((c) => input.responseTexts[input.upstreamCalls.indexOf(c)] ?? '');
  const primaryResponseTextBytes = primaryTexts.reduce((sum, text) => sum + utf8Bytes(text).length, 0);
  const deliveredTextBytes = utf8Bytes(input.deliveredText).length;
  const audit = {
    claimedPrimaryModel: input.advertisedService,
    ...summary,
    primaryResponseTextBytes,
    deliveredTextBytes,
    primaryOutputLengthRatioBps: outputLengthRatioBps(deliveredTextBytes, primaryResponseTextBytes),
    // NUL never survives in a shingle match, so no shingle spans two responses.
    primaryShingleOverlapBps: computeShingleOverlapBps(input.deliveredText, primaryTexts.join('\0')),
  };
  return { ...audit, passed: antiDecoyPasses(audit, input.policy) };
}

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

/**
 * The calls a buyer can be billed for. In Mode B the buyer cannot see why a
 * private module called another model, so only calls that served the advertised
 * model count, and the delivered one. Otherwise cheap side calls could raise the
 * ceilings of a request priced at the primary model's rate.
 */
export function selectBillableCalls<C extends UpstreamCallProvenanceV1>(input: {
  executionMode: ExecutionMode;
  upstreamCalls: readonly C[];
  deliveredCall?: C | undefined;
  advertisedService: string;
  aliasMapFor: (upstreamId: string) => ModelAliasMap;
}): C[] {
  const completed = input.upstreamCalls.filter((c) => c.httpStatus === 200 && c.streamCompletedCleanly);
  if (!input.executionMode.startsWith('mode_b_')) return completed;
  return completed.filter((c) => c === input.deliveredCall
    || matchesAdvertisedModel(c.servedModel, input.advertisedService, input.aliasMapFor(c.upstreamId)));
}

/** The enclave signs the result; Algorithm B computes it again and requires the same numbers. */
export function computeBillingAudit(input: {
  policy: Pick<WorkloadPolicyManifestV1, 'executionMode' | 'billingContract' | 'maxOverheadTokens'>;
  advertisedService: string;
  aliasMapFor: (upstreamId: string) => ModelAliasMap;
  outputDisposition: OutputDisposition;
  statusCode: number;
  upstreamCalls: readonly UpstreamCallProvenanceV1[];
  /** The call whose response was delivered, for verbatim and transform dispositions. */
  deliveredCall?: UpstreamCallProvenanceV1;
  deliveredTextBytes: number;
  buyerVisibleFreshInputTokens: number;
  /** Whether the upstream itself reported this call's usage. */
  isUsageAuthoritative: (call: UpstreamCallProvenanceV1) => boolean;
}): BillingAuditV1 {
  const { billingContract, executionMode, maxOverheadTokens } = input.policy;
  const billableCalls = selectBillableCalls({ ...input, executionMode });
  const sum = (field: 'freshInputTokens' | 'cachedInputTokens' | 'outputTokens'): number =>
    billableCalls.reduce((total, c) => total + c.usage[field], 0);
  const upstreamFresh = sum('freshInputTokens');
  const upstreamCached = sum('cachedInputTokens');
  const upstreamOutput = sum('outputTokens');

  const { deliveredCall, buyerVisibleFreshInputTokens: visibleFresh } = input;
  const visibleCached = deliveredCall?.promptBinding.exactPassthrough ? deliveredCall.usage.cachedInputTokens : 0;
  const deliveredOutput = deliveredCall?.usage.outputTokens ?? estimateBuyerVisibleTokens(input.deliveredTextBytes);

  const billable = { fresh: 0, cached: 0, output: 0 };
  const succeeded = input.outputDisposition !== 'error_sanitized' && input.statusCode >= 200 && input.statusCode <= 299;
  if (succeeded) {
    switch (billingContract) {
      case 'exact_upstream_usage':
        billable.fresh = upstreamFresh;
        billable.cached = upstreamCached;
        billable.output = upstreamOutput;
        break;
      case 'margin_in_rate':
        billable.fresh = Math.min(upstreamFresh, visibleFresh);
        billable.cached = Math.min(upstreamCached, visibleCached);
        billable.output = Math.min(upstreamOutput, deliveredOutput);
        break;
      case 'capped_pass_through':
        billable.fresh = Math.min(upstreamFresh, visibleFresh + maxOverheadTokens);
        billable.cached = Math.min(upstreamCached, visibleCached + maxOverheadTokens);
        billable.output = Math.min(upstreamOutput, deliveredOutput);
        break;
    }
  }
  return {
    billingContract,
    upstreamFreshInputTokens: upstreamFresh,
    upstreamCachedInputTokens: upstreamCached,
    upstreamOutputTokens: upstreamOutput,
    buyerVisibleFreshInputTokens: visibleFresh,
    buyerVisibleCachedInputTokens: visibleCached,
    deliveredOutputTokens: input.outputDisposition === 'error_sanitized' ? 0 : deliveredOutput,
    maxBillableFreshInputTokens: billable.fresh,
    maxBillableCachedInputTokens: billable.cached,
    maxBillableOutputTokens: billable.output,
    // Says something about a bill, so it is always false for an error, which has none.
    upstreamAuthoritative: succeeded && billableCalls.length > 0 && billableCalls.every(input.isUsageAuthoritative),
  };
}
