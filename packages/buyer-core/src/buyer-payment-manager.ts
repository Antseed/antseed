import { hexlify, randomBytes, verifyTypedData } from 'ethers';
import { type AbstractSigner } from 'ethers';
import type { BuyerIdentity } from './interfaces.js';
import type { PaymentMux } from './payment-mux.js';
import type {
  SpendingAuthPayload,
  AuthAckPayload,
  NeedAuthPayload,
  CloseChannelRequestPayload,
  OneOffChannelPlan,
} from '@antseed/protocol/messages';
import { DepositsClient } from './deposits-client.js';
import {
  signSpendingAuth,
  signReserveAuth,
  makeChannelsDomain,
  RESERVE_AUTH_TYPES,
  computeMetadataHash,
  decodeSpendingAuthMetadata,
  encodeMetadata,
  OUTPUT_IMAGE_TOKEN_EQUIVALENT,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
  computeChannelId,
  boundServiceMetadata,
  withOtherServicesAmount,
  withOtherServicesDelta,
} from '@antseed/protocol/signatures';
import type { ServiceMetadataDelta, SpendingAuthMessage, SpendingAuthMetadata } from '@antseed/protocol/signatures';
import { decodeWorkerTail, MAX_WORKERS_PER_CHANNEL, withWorkerAttribution } from '@antseed/protocol/worker-attribution';
import { debugLog, debugWarn } from './debug.js';
import { peerIdToAddress, type PeerId } from '@antseed/protocol/peer-id';
import type { SellerAddressResolver } from './seller-address-resolver.js';
import { mergeProviderAnnouncements, type PeerMetadata } from '@antseed/protocol/peer-metadata';
import type { ServiceApiProtocol } from '@antseed/protocol/service-api';
import { BuyerChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from './channel-store-types.js';
import {
  advanceUsageMetadata,
  amountOnlyUsageDelta,
  normalizeRequestUsageDelta,
  RequestServiceTracker,
} from './channel-usage-accounting.js';
import {
  compactDeferredPendingUsage,
  compactDeferredServiceAttribution,
  decodeDeferredServiceAttribution,
  encodeDeferredServiceAttribution,
  type DecodedDeferredServiceAttribution,
  type DeferredAttributionState,
  type DeferredPendingUsageQueue,
  type DeferredServiceAttributionEntry,
  type DeferredServiceAttributionQueue,
  type DeferredServiceUsageEntry,
  type DeferredUsageDelta,
} from './deferred-service-attribution.js';
import {
  buildProviderPricingMaps,
  clampPricingToCeiling,
  estimateCostFromBytes,
  freshInputTokens,
  hasPricedTokens,
  isPricingWithinCeiling,
  MAX_SAFE_TOKEN_COUNT,
  normalizeProvider,
  priceUsageUsdc,
  sameEffectiveServicePricing,
  sameServicePricing,
  type PricedUsage,
  type ServicePricing,
} from './pricing.js';
import type {
  UnitBillingContext,
  UnitBillingModelV1,
  UnitBillingUnitV1,
  UnitBillingUsage,
  UnitBillingUsageReportV1,
} from '@antseed/protocol/billing';
import type { BillingRequestFacts } from './unit-billing.js';
import {
  evaluateUnitBillingDetails,
  maxAcceptableClaim,
  unitUsageFromReport,
  validateUnitBillingUsageDetails,
  verifyUnitBillingUsage,
} from '@antseed/protocol/billing';
import { isUnitBilledProtocol, nativeVideoUnitUsage } from './unit-billing.js';
import { buyerFault, faultCodeOf } from './errors.js';
import type { WorkerPaymentProof, WorkerUsage } from './worker-e2e.js';
import { WorkerDeliveryTracker, type WorkerDelivery } from './worker-delivery-tracker.js';

/**
 * Default tolerance: a seller's claim counts up to the buyer's own cost plus
 * rounding, and no more. Both sides price the same usage by the same function:
 * the usage the response reported, or for a reply billed without a unit model
 * that carried no token usage, the same estimate from the same request and
 * answer bytes. An honest seller
 * claims the buyer's cost.
 */
const DEFAULT_COST_TOLERANCE = 1;
/**
 * Tolerance for signPerRequestAuth called with no token counts at all, which
 * estimates them from raw request and response bytes, including JSON and SSE
 * framing a seller never bills (tokenizer and framing uncertainty is real).
 */
const BYTE_COUNT_FALLBACK_COST_TOLERANCE = 1.4;
/** Remaining headroom that triggers the first top-up (35% of the initial reserve). */
const INITIAL_TOPUP_HEADROOM_PERCENT = 35n;
/** Fixed remaining headroom that triggers every later top-up ($0.50). */
const SUBSEQUENT_TOPUP_HEADROOM_USDC = 500_000n;
const PERCENT_DENOMINATOR = 100n;
/**
 * Paid requests still in flight cost about the channel's average request
 * each, and are charged after they finish: keep twice that much headroom so
 * a top-up lands before the work in flight passes the locked reserve.
 */
const IN_FLIGHT_HEADROOM_FACTOR = 2n;
/** Largest load-sized top-up, in multiples of the configured reserve step. */
const MAX_LOAD_TOPUP_MULTIPLE = 10n;
/** Default max price of one video generation ($5.00). */
export const DEFAULT_MAX_VIDEO_REQUEST_USDC = 5_000_000n;
const REQUEST_BILLING_TTL_MS = 5 * 60_000;
/** How long and how many allowance-covered requests are remembered, so a late NeedAuth for one is still refused. */
const COVERED_REQUEST_TTL_MS = 60 * 60_000;
const MAX_COVERED_REQUESTS = 10_000;
const coveredRequestKey = (sellerPeerId: string, requestId: string): string => `${sellerPeerId.toLowerCase()}\n${requestId}`;
/** Accepted video jobs awaiting delivery are remembered this long (matches job routes). */
const VIDEO_JOB_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_VIDEO_JOBS = 1_000;
const MAX_REQUEST_BILLING_ENTRIES = 512;
/** How long NeedAuth validation waits for the buyer's own response processing
 *  to record delivered unit usage before rejecting a positive claim. */
const OBSERVED_UNIT_USAGE_WAIT_MS = 5_000;
/** How long a NeedAuth for a colony-pool request waits for the buyer to verify the worker's sealed answer. */
const WORKER_DELIVERY_WAIT_MS = 15_000;

/**
 * Whole units of `unit` in `usage`, never negative. Speech billing reports no
 * `input_characters` for undelivered audio.
 */
function countUnits(usage: UnitBillingUsage | undefined, unit: UnitBillingUnitV1): bigint {
  return BigInt(Math.max(0, Math.floor(usage?.units[unit] ?? 0)));
}

function responseUsageDelta(
  usage: NonNullable<DeliveredResponse['usage']>,
  imagePromptFallback?: number,
): DeferredUsageDelta {
  const outputImages = countUnits(usage.unitUsage, 'output_images');
  const inputTokens = outputImages > 0n && usage.inputTokens <= 0n && imagePromptFallback !== undefined
    ? BigInt(imagePromptFallback)
    : usage.inputTokens;
  return {
    inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens + outputImages * OUTPUT_IMAGE_TOKEN_EQUIVALENT,
    requests: 1n,
    outputImages,
    videoGenerations: countUnits(usage.unitUsage, 'video_generations'),
    videoSeconds: countUnits(usage.unitUsage, 'video_seconds'),
    inputCharacters: countUnits(usage.unitUsage, 'input_characters'),
  };
}

function readDeferredCheckpoint(
  channel: StoredChannel,
  persistedCumulative: bigint,
): DecodedDeferredServiceAttribution | null {
  const state = decodeDeferredServiceAttribution(channel.deferredServiceAttribution);
  return state?.cumulative === persistedCumulative ? state : null;
}

function decodePersistedSignedMetadata(encoded: string | null | undefined): SpendingAuthMetadata | null {
  if (!encoded) return null;
  try {
    const decoded = decodeSpendingAuthMetadata(encoded);
    return {
      cumulativeInputTokens: decoded.cumulativeInputTokens,
      cumulativeOutputTokens: decoded.cumulativeOutputTokens,
      cumulativeRequestCount: decoded.cumulativeRequestCount,
      cumulativeOutputImages: decoded.cumulativeOutputImages,
      cumulativeVideoGenerations: decoded.cumulativeVideoGenerations,
      cumulativeVideoSeconds: decoded.cumulativeVideoSeconds,
      cumulativeInputCharacters: decoded.cumulativeInputCharacters,
      services: decoded.services,
      ...(decoded.workers && decoded.workers.length > 0 ? { workers: decoded.workers } : {}),
    };
  } catch {
    return null;
  }
}

export interface BuyerPaymentConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  depositsContractAddress: string;
  channelsContractAddress: string;
  usdcAddress: string;
  identityRegistryAddress: string;
  chainId: number;
  defaultAuthDurationSecs: number;
  /**
   * Max unverified exposure (overdraft limit) in USDC base units.
   * The buyer will never sign more than verifiedCost + maxPerRequestUsdc.
   * Default: 500000 ($0.50).
   */
  maxPerRequestUsdc: bigint;
  /** Max USDC to reserve per ReserveAuth signature (base units). Default: 1000000 ($1.00). */
  maxReserveAmountUsdc: bigint;
  /**
   * Max price of one video generation the buyer will pay for (base units).
   * Default: 5000000 ($5.00).
   */
  maxVideoRequestUsdc?: bigint;
  /** Max ratio of a seller's claimed cost to the buyer's own cost of the response (before rounding). Default: 1 (1.4 only when signPerRequestAuth gets no token counts and estimates from raw bytes). Video usage validation always uses a multiplier of 1, and one-off videos sign the exact agreed price. */
  costToleranceMultiplier?: number;
  /** Disable per-service attribution in metadata v2. Default: false. */
  disableMetadataV2Services?: boolean;
  dataDir: string;
}

/** Per-provider -> per-service -> per-protocol accepted unit billing models from discovery metadata. */
export type AcceptedUnitBillingModels = Record<
  string,
  Record<string, Partial<Record<ServiceApiProtocol, UnitBillingModelV1>>>
>;

/**
 * Latest accepted discovery pricing snapshot for a seller (outlives session
 * retirement so channel replacement and stale cached peer views cannot
 * downgrade token rates or unit billing models).
 */
export interface AcceptedDiscoverySnapshot {
  pricingMap: SessionPricingMap;
  unitBilledServices: ReadonlySet<string>;
  unitModels: AcceptedUnitBillingModels;
  metadataTimestamp: number | null;
}

/** Route-scoped view of an accepted discovery pricing snapshot (avoids cloning the full map). */
export interface AcceptedAnnouncedRoutePricing {
  tokenPricing: ServicePricing;
  unitModel?: UnitBillingModelV1;
  metadataTimestamp: number | null;
}

/** Why a NeedAuth for a colony-pool request must not be signed, or null when it may be judged as usual. */
function workerDeliveryProblem(
  delivery: WorkerDelivery,
  payload: NeedAuthPayload,
  pricing: ServicePricing | null | undefined,
  unitBilled: boolean,
  readTokens: () => ParsedNeedAuthTokensResult = () => parseValidatedNeedAuthTokens(payload),
): string | null {
  // Before anything is priced: a request sent free owes nothing, whatever the session's paid pricing says.
  if (delivery.free && (hasPositiveCost(payload.lastRequestCost) || payload.billingUsage != null)) {
    return 'it was sent as a free request, so its answer owes nothing';
  }
  if (delivery.state === 'pending') return 'the worker\'s answer was not verified in time';
  if (delivery.state === 'failed' || !delivery.usage) return 'the worker\'s answer did not verify';
  const usage = delivery.usage;
  const parsedTokens = readTokens();
  if (!parsedTokens.ok) {
    return `billed ${parsedTokens.reason}`;
  }
  const { inputTokens: input, cachedInputTokens: cached, outputTokens: output } = parsedTokens.tokens;
  // The fresh count the cost checks below price, derived by the same rule (freshInputTokens).
  const fresh = freshInputTokens(parsedTokens.tokens);
  // The worker's counts are read as the seller bills them, where fresh is the input less its cache hits.
  const authenticatedFresh = freshInputTokens(usage);
  // Each priced component on its own: moving cached input to fresh (or
  // inflating either) would raise the price without raising the total.
  if (
    input > usage.inputTokens || fresh > authenticatedFresh
    || cached > usage.cachedInputTokens || output > usage.outputTokens
  ) {
    return `billed tokens (in=${input} fresh=${fresh} cached=${cached} out=${output}) exceed the worker's authenticated usage `
      + `(in=${usage.inputTokens} fresh=${authenticatedFresh} cached=${usage.cachedInputTokens} out=${usage.outputTokens})`;
  }
  // A token-billed request's cost is capped by the authenticated usage itself, priced as the
  // seller bills it, without the tolerance an estimate gets. Unit-billed costs are judged as usual.
  if (pricing && !unitBilled && payload.lastRequestCost != null) {
    let billedCost: bigint;
    try {
      billedCost = BigInt(payload.lastRequestCost);
    } catch {
      return `billed cost ${payload.lastRequestCost} is invalid`;
    }
    if (billedCost < 0n) {
      return `billed cost ${payload.lastRequestCost} is negative`;
    }
    const priced = priceUsageUsdc(usage, pricing);
    if (!priced.valid) {
      return `worker authenticated usage could not be priced (${priced.reason})`;
    }
    if (billedCost > priced.costUsdc) {
      return `billed cost ${payload.lastRequestCost} exceeds ${priced.costUsdc} for the worker's authenticated usage`;
    }
  }
  return null;
}

/** A wire cost that is a positive integer; malformed values are judged later, where they are caught. */
function hasPositiveCost(cost: string | undefined): boolean {
  try {
    return BigInt(cost ?? '0') > 0n;
  } catch {
    return false;
  }
}

/**
 * Run `run` after everything queued under `key` has finished, whether it
 * succeeded or not. The queue entry removes itself once it is the last.
 */
function runQueued<T>(queues: Map<string, Promise<unknown>>, key: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

/** What the buyer saw of a served response, for signPerRequestAuth. */
export type PerRequestResponseStats = {
  inputBytes: Uint8Array;
  outputBytes: Uint8Array;
  sellerClaimedCost?: bigint;
  reportedInputTokens?: bigint;
  reportedOutputTokens?: bigint;
  reportedCachedInputTokens?: bigint;
  unitUsage?: UnitBillingUsage;
  service?: string;
  requestId?: string;
};

/** What the buyer made of a seller's answer to a paid request. */
export interface DeliveredResponse {
  /**
   * The buyer's own cost for the response: the usage in the response it
   * received, at the pricing it agreed to. For an attempt the caller aborted,
   * the most the seller may bill for it instead: its prompt plus the output it
   * allows. 0 when nothing verifies what the seller bills: the attempt timed
   * out, its connection closed, or the buyer cannot price it.
   */
  costUsdc: bigint;
  /**
   * The priced parts of `costUsdc`, by kind. A present key (`!== undefined`)
   * says that part met a positive rate on the buyer's inputs, even when the
   * announced decimal (quantized through 32-bit float metadata) rounds its
   * buyer cost to `0n`: a seller pricing with higher-precision configured
   * values may round it to one base unit.
   * Set whenever at least one part (tokens, units or both) is priced; absent
   * for a free, unpriced or cut-off response.
   */
  pricedParts?: { tokenUsdc?: bigint; unitUsdc?: bigint };
  /**
   * True when the buyer observed a completed response with valid usage that
   * priced to `0n` at the captured rates (e.g. cached-only input with explicit
   * `cachedInputUsdPerMillion: 0`). Distinguishes a known zero-priced
   * completion from an unknown, unpriceable, or cut-off attempt.
   */
  pricedZero?: boolean;
  /** The attempt ended after it was sent, with no answer. */
  cutOff?: boolean;
  /** Its cost is counted already (no claim can count it again); only its usage is still to be attributed. */
  costCounted?: boolean;
  /** A received response's service and usage, attributed to it if the buyer's signing before a close pays it. */
  service?: string;
  /** Service API protocol observed on the request (used as a backstop against unverified unit-billed claims). */
  serviceApiProtocol?: string;
  usage?: { inputTokens: bigint; cachedInputTokens: bigint; outputTokens: bigint; unitUsage?: UnitBillingUsage };
}

/**
 * The record's priced parts, when they are well formed: at least one part,
 * none negative, adding up to the recorded cost. Undefined otherwise.
 */
function reconciledPricedParts(record: DeliveredResponse | undefined): DeliveredResponse['pricedParts'] {
  const parts = record?.pricedParts;
  if (!record || !parts) return undefined;
  const { tokenUsdc, unitUsdc } = parts;
  if (tokenUsdc === undefined && unitUsdc === undefined) return undefined;
  if ((tokenUsdc !== undefined && tokenUsdc < 0n) || (unitUsdc !== undefined && unitUsdc < 0n)) return undefined;
  return (tokenUsdc ?? 0n) + (unitUsdc ?? 0n) === record.costUsdc ? parts : undefined;
}

/**
 * Maximum verified claim for a delivered response: its priced cost plus
 * rounding. Each priced part that reconciles to the recorded total gets its own
 * allowance, including a part the buyer rounds to zero; any other record gets
 * one allowance on its total, and nothing at zero.
 */
function maxClaimForDeliveredResponse(record: DeliveredResponse | undefined, tolerance: number): bigint {
  if (!record) return 0n;
  const parts = reconciledPricedParts(record);
  if (!parts) return maxAcceptableClaim(record.costUsdc, tolerance);
  let total = 0n;
  for (const partCost of [parts.tokenUsdc, parts.unitUsdc]) {
    if (partCost === undefined) continue;
    const partMax = maxAcceptableClaim(partCost, tolerance, { pricedBeforeRounding: true });
    // Zero only for an invalid or overflowing tolerance: fail closed.
    if (partMax === 0n) return 0n;
    total += partMax;
  }
  return total;
}

/** Result of signPerRequestAuth — includes the payload and whether a reserve top-up is needed. */
export interface PerRequestAuthResult {
  payload: SpendingAuthPayload;
  topUpNeeded: boolean;
}

export interface BuyerRequestBillingEntry {
  context: UnitBillingContext;
  /** Absent for requests tracked only for attribution (no unit billing). */
  requestFacts?: BillingRequestFacts;
  unitModel?: UnitBillingModelV1;
  tokenPricing?: ServicePricing;
  observedUnitUsage?: UnitBillingUsage;
  /** Buyer-computed price of a video create, from the seller's advertised unit pricing. */
  estimatedCostUsdc?: bigint;
}

interface StoredBuyerRequestBillingEntry extends BuyerRequestBillingEntry {
  createdAtMs: number;
  /** Video jobs only: the one-off channel that pays for the job. */
  oneOffChannelId?: string;
  /** A video retrieve the buyer did not take as the job's delivery: no NeedAuth for it waits for one. */
  notDelivered?: boolean;
}

/** Identity of a not-yet-opened buyer channel: fresh salt, derived channelId, auth deadline. */
interface NewChannelTerms {
  sellerPeerId: string;
  sellerEvmAddr: string;
  buyerEvmAddr: string;
  salt: string;
  channelId: string;
  deadline: number;
}

/** In-memory state of a buyer one-off channel (one video). */
/** An accepted video job as stored on its one-off channel row. */
interface PersistedVideoJob {
  protocol: string;
  jobId: string;
  createdAtMs: number;
  entry: BuyerRequestBillingEntry;
}

interface OneOffChannelState {
  sellerPeerId: string;
  requestId: string;
  /** The video price: the only amount this channel will ever be asked for. */
  price: bigint;
  cumulative: bigint;
  /**
   * What this channel has been reported as spent so far, in memory only. The
   * serious fee is reported once the seller has taken it, or may have: when
   * the create is accepted, when it was sent and got no answer, or, for a
   * refused create, as far as the chain shows it settled. A seller may hold
   * the fee until its upstream accepts the create and release a refused one
   * at 0.
   */
  reported: bigint;
  confirmed: boolean;
  ackWaiters: Array<(confirmed: boolean) => void>;
}

interface PendingReserveAuthorization {
  signature: string;
  salt: string;
  maxAmount: bigint;
  deadline: number;
  confirmedAmount: bigint;
}

/**
 * How committing a signed SpendingAuth ended. `superseded`: a concurrent write
 * committed a higher cumulative while this one was signed, so nothing was
 * written and its target is already met. `retired`: the channel stopped being
 * live, before the write or during it.
 */
type CommitOutcome = 'committed' | 'superseded' | 'retired';
type DroppedCommit = Exclude<CommitOutcome, 'committed'>;

/** requestId -> a verified worker answer's counted cost not yet credited to its worker, oldest first. */
type WorkerCreditDue = Map<string, { worker: string; owed: bigint }>;
/** Session pricing snapshot for a seller (defaults, per-service, provider-scoped overrides, and unit-billed services). */
export interface SessionPricingMap {
  defaults: ServicePricing;
  services: Record<string, ServicePricing>;
  /** Provider-scoped default pricing keyed by normalized (lowercased) provider name. */
  providerDefaults?: Record<string, ServicePricing>;
  /** Provider-scoped service pricing keyed by normalized (lowercased) provider name -> service -> pricing. */
  providerServices?: Record<string, Record<string, ServicePricing>>;
  /** Services announced on a unit-billed protocol or with a unit billing model. */
  unitBilledServices?: readonly string[];
  /** Accepted live 402 token quote (at or below announced) scoped to the triggering route. */
  liveQuote?: LiveTokenQuoteBinding;
}

/**
 * Live token quote accepted from a seller's 402 PaymentRequired, scoped to the
 * provider + service route that triggered negotiation until discovery metadata
 * refreshes or the session ends.
 */
export interface LiveTokenQuoteBinding {
  provider?: string;
  service: string;
  pricing: ServicePricing;
  /** PeerMetadata.timestamp observed when accepted, or null when metadata carried no timestamp. */
  metadataTimestamp: number | null;
  /** Announced pricing snapshot for (provider, service) when accepted (used to detect refresh without timestamps). */
  announcedSnapshot: ServicePricing | null;
}

/** Worker credit a signing step leaves owed, and the verified cost it was counted against: stored with the SpendingAuth. */
type WorkerCreditState = { due: WorkerCreditDue; verifiedCost: bigint };

/** Unified persistence checkpoint written alongside a SpendingAuth so verifiedCost stays consistent across encoders. */
type SpendingAuthCheckpoint = {
  verifiedCost: bigint;
  workerDue?: WorkerCreditDue;
  deferred?: Omit<DeferredAttributionState, 'verifiedCost'>;
};

/**
 * StoredChannel.workerCreditDue for `state`, stored with the authorization
 * signing `cumulative`. Kept for a colony pool (`workerSeller`) even when no
 * worker is owed anything: a restart then still knows how much of the signed
 * amount no verified cost has used. Null otherwise when nothing is owed.
 */
function encodeWorkerCredit({ due, verifiedCost }: WorkerCreditState, cumulative: bigint, workerSeller: boolean): string | null {
  if (due.size === 0 && !workerSeller) return null;
  return JSON.stringify({
    verifiedCost: verifiedCost.toString(),
    cumulative: cumulative.toString(),
    due: [...due].map(([requestId, { worker, owed }]) => [requestId, worker, owed.toString()]),
  });
}

/** Validated token count fields carried by a NeedAuth frame. */
type NeedAuthTokenCounts = {
  inputTokens: bigint;
  cachedInputTokens: bigint;
  outputTokens: bigint;
  freshInputTokens?: bigint;
};

type ParsedNeedAuthTokensResult =
  | { ok: true; tokens: NeedAuthTokenCounts }
  | { ok: false; reason: string };

/**
 * Parse and validate the wire token counts of a NeedAuth frame (non-negative,
 * within safe integer precision, and `freshInputTokens <= inputTokens` when
 * explicit). Shared by worker delivery checks and NeedAuth claim validation.
 */
function parseValidatedNeedAuthTokens(payload: NeedAuthPayload): ParsedNeedAuthTokensResult {
  let tokens: NeedAuthTokenCounts;
  let explicitFresh: bigint | undefined;
  try {
    tokens = {
      inputTokens: BigInt(payload.inputTokens ?? '0'),
      cachedInputTokens: BigInt(payload.cachedInputTokens ?? '0'),
      outputTokens: BigInt(payload.outputTokens ?? '0'),
    };
    if (payload.freshInputTokens != null) {
      explicitFresh = BigInt(payload.freshInputTokens);
    }
  } catch {
    return { ok: false, reason: 'invalid token counts' };
  }
  if (
    tokens.inputTokens < 0n
    || tokens.cachedInputTokens < 0n
    || tokens.outputTokens < 0n
    || (explicitFresh !== undefined && explicitFresh < 0n)
  ) {
    return { ok: false, reason: 'negative token counts' };
  }
  if (
    tokens.inputTokens > MAX_SAFE_TOKEN_COUNT
    || tokens.cachedInputTokens > MAX_SAFE_TOKEN_COUNT
    || tokens.outputTokens > MAX_SAFE_TOKEN_COUNT
    || (explicitFresh !== undefined && explicitFresh > MAX_SAFE_TOKEN_COUNT)
  ) {
    return { ok: false, reason: 'token counts exceed safe integer range' };
  }
  if (explicitFresh !== undefined && explicitFresh > tokens.inputTokens) {
    return {
      ok: false,
      reason: `freshInputTokens (${explicitFresh}) exceeds inputTokens (${tokens.inputTokens})`,
    };
  }
  if (explicitFresh !== undefined) {
    tokens.freshInputTokens = explicitFresh;
  }
  return { ok: true, tokens };
}

/**
 * Price validated NeedAuth token counts at `pricing`, throwing on any invalid
 * count, invalid rate, or arithmetic overflow so callers never mistake
 * overflow for valid zero-cost usage.
 */
function priceNeedAuthTokens(
  counts: NeedAuthTokenCounts,
  pricing: ServicePricing | null | undefined,
): { costUsdc: bigint; priced: boolean } {
  if (!pricing) return { costUsdc: 0n, priced: false };
  const priced = priceUsageUsdc(counts, pricing);
  if (!priced.valid) {
    throw new Error(`Invalid or overflowing token pricing (${priced.reason})`);
  }
  return { costUsdc: priced.costUsdc, priced: priced.priced };
}

/** The worker credit stored with a channel's SpendingAuth, with the amount it signed; null when there is none or it does not parse. */
function decodeWorkerCredit(stored: string | null | undefined): (WorkerCreditState & { cumulative: bigint }) | null {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as { verifiedCost: string; cumulative: string; due: Array<[string, string, string]> };
    const due: WorkerCreditDue = new Map();
    for (const [requestId, worker, owed] of parsed.due) {
      if (typeof requestId === 'string' && typeof worker === 'string' && BigInt(owed) > 0n) due.set(requestId, { worker, owed: BigInt(owed) });
    }
    return { due, verifiedCost: BigInt(parsed.verifiedCost), cumulative: BigInt(parsed.cumulative) };
  } catch {
    return null;
  }
}

/**
 * One request's newly authorized spend, reported as it is signed.
 *
 * Both the buyer-initiated (signPerRequestAuth) and seller-initiated
 * (handleNeedAuth) paths can observe the same request. Only the first path to
 * account for a delivered response reports its service amount and tokens; a
 * racing duplicate reports zero usage. Headroom-only authorizations may still
 * produce an event for the newly signed channel delta without claiming that a
 * response was delivered.
 */
export interface BuyerSpendEvent {
  sellerPeerId: string;
  /** Proxy request id, when the caller threaded one through. */
  requestId: string | null;
  /** USDC base units newly authorized by this signature. */
  amountUsdc: string;
  inputTokens: string;
  cachedInputTokens: string;
  /** Includes OUTPUT_IMAGE_TOKEN_EQUIVALENT credits for generated images. */
  outputTokens: string;
  outputImages: string;
}

export type BuyerSpendListener = (event: BuyerSpendEvent) => void;

/**
 * Manages buyer-side payment sessions using EIP-712 SpendingAuth
 * with cumulative authorization, bytes/4 cost verification, and overdraft control.
 */
export class BuyerPaymentManager {
  private readonly _identity: BuyerIdentity;
  private _signer: AbstractSigner;
  private readonly _depositsClient: DepositsClient;
  private readonly _config: BuyerPaymentConfig;
  private readonly _channelStore: BuyerChannelStore;
  /** In-memory map of active confirmed sessions by seller peerId for fast lookups. */
  private readonly _confirmedPeers = new Set<string>();
  /** Peers that explicitly rejected our spending auth. */
  private readonly _rejectedPeers = new Set<string>();

  private readonly _sellerAddressResolver?: SellerAddressResolver;

  /** sellerPeerId -> cumulative USDC amount in the latest SpendingAuth */
  private readonly _cumulativeAmount = new Map<string, bigint>();

  /** sellerPeerId -> the highest cumulative the seller reported accepting on the active channel */
  private readonly _sellerAccepted = new Map<string, { channelId: string; amount: bigint }>();

  /** sellerPeerId -> cumulative metadata for SpendingAuth */
  private readonly _metadata = new Map<string, SpendingAuthMetadata>();

  /** sellerPeerId -> buyer-verified cumulative cost from bytes/4 */
  private readonly _verifiedCost = new Map<string, bigint>();
  /** sellerPeerId -> paid requests dispatched and not yet answered */
  private readonly _inFlightPaidRequests = new Map<string, number>();
  /** Per seller: the tail of the queue of reserve top-ups (see topUpReserve). */
  private readonly _topUpLocks = new Map<string, Promise<unknown>>();
  /** Per seller: top-ups queued or running, so one that waited can tell. */
  private readonly _topUpsQueued = new Map<string, number>();
  /** Reads a channel's locked deposit on-chain (set by the negotiator when it has a channels client). */
  private _readChannelDeposit: ((channelId: string) => Promise<bigint>) | null = null;
  /**
   * Per seller: the tail of the queue of signing steps. Reading the signed
   * amount and verified cost, signing and committing happen one at a time
   * per seller, so concurrent requests can neither lose a cost nor commit a
   * lower cumulative after a higher one.
   */
  private readonly _sellerLocks = new Map<string, Promise<unknown>>();

  /** requestId -> service/model the buyer requested (from its own request body).
   *  Used in handleNeedAuth to validate cost with the correct pricing tier
   *  without trusting the seller's claim of which service was used. */
  private readonly _requestService = new RequestServiceTracker();
  /** Colony-pool requests and their worker deliveries, for the node's lifetime (see WorkerDeliveryTracker). */
  // A verified worker request is kept while it is still owed: recorded at a
  // cost not counted yet, or counted with credit its worker has not been
  // signed yet. An answer priced at zero owes nothing.
  private readonly _workerDeliveries: WorkerDeliveryTracker = new WorkerDeliveryTracker((sellerPeerId: string, requestId: string): boolean =>
    (this._requestLedgers.get(sellerPeerId)?.get(requestId)?.costUsdc ?? 0n) > 0n
    || this._workerCreditDue.get(sellerPeerId)?.has(requestId) === true);
  /**
   * requestId -> trusted buyer-owned billing identity, request facts, and mode.
   *
   * Used by NeedAuth validation so seller-reported billingUsage cannot choose
   * the provider, protocol, service, billing model, or size/quality tier after
   * the fact.
   */
  private readonly _requestBillingEntries = new Map<string, StoredBuyerRequestBillingEntry>();
  /**
   * Requests a seller served from a priced service's free allowance, with when
   * they were marked. Nothing is owed for them, so a NeedAuth naming one is refused.
   */
  private readonly _coveredRequests = new Map<string, number>();
  /**
   * sellerPeerId -> requestId -> what the seller can still be paid for on the
   * active channel: a response the buyer received and priced, or an attempt it
   * cut off. Counting a request toward verified cost removes it, and a request
   * with no entry is owed nothing. Only the buyer's own request path adds
   * entries, and the map is dropped with the seller's verified cost.
   */
  private readonly _requestLedgers = new Map<string, Map<string, DeliveredResponse>>();
  /**
   * sellerPeerId -> requestId -> the part of a verified worker answer's
   * counted cost not yet credited to its worker in a signed SpendingAuth,
   * oldest first. Every signed advance pays these down (_creditWorkers), so a
   * worker is credited even when its answer's cost was counted without being
   * signed at once (the reserve ceiling, a 402 reopen). Stored with each
   * SpendingAuth that changes it, so a restart still pays it; dropped with
   * the request records otherwise.
   */
  private readonly _workerCreditDue = new Map<string, WorkerCreditDue>();
  /**
   * sellerPeerId -> FIFO queue of per-service spend amounts clipped when a
   * response was counted/retired above the signed cumulative (e.g. at a reserve
   * ceiling). Drained (amount only, zero request/token/unit counts) whenever a
   * later SpendingAuth opens unattributed signed room. Local-only state,
   * persisted alongside the channel row and cleared on session end/replacement;
   * never placed in signed SpendingAuthMetadata.
   */
  private readonly _deferredServiceAttribution = new Map<string, DeferredServiceAttributionQueue>();
  /**
   * sellerPeerId -> bounded per-service pending usage deltas for responses
   * counted without advancing signed metadata (e.g. inside signed headroom or
   * at a reserve ceiling). Persisted inside `deferredServiceAttribution` and
   * drained into signed metadata on the next signing or close authorization.
   */
  private readonly _deferredPendingUsage = new Map<string, DeferredPendingUsageQueue>();
  /**
   * Per-channel cumulative pure price-mismatch excess already stripped from
   * seller claims on this channel (token or non-video session-channel unit/hybrid
   * claims whose reported usage priced below the seller's claim at the buyer's
   * prices for the request). Subtracted from subsequent seller cumulative targets
   * on the same channel (prompts, later NeedAuths, 402 catch-ups) so stripped
   * excess never leaks into the overdraft window on a follow-on frame. Local-only,
   * persisted alongside the channel row and cleared on session end/replacement.
   */
  private readonly _priceMismatchExcess = new Map<string, bigint>();
  private readonly _observedUsageWaiters = new Map<string, Array<(usage: UnitBillingUsage | undefined) => void>>();

  /** sellerPeerId -> full pricing map (defaults + per-service/provider overrides from peer metadata / 402) */
  private readonly _sessionPricing = new Map<string, SessionPricingMap>();
  /** sellerPeerId -> latest accepted discovery pricing snapshot (outlives session retirement for replacement ordering) */
  private readonly _acceptedDiscoverySnapshots = new Map<string, AcceptedDiscoverySnapshot>();
  /** sellerPeerId -> accepted downward live 402 token quote binding until discovery refreshes or session ends */
  private readonly _liveTokenQuotes = new Map<string, LiveTokenQuoteBinding>();
  /** sellerPeerId -> service names announced on a unit-billed protocol or with a unit billing model */
  private readonly _sessionUnitBilledServices = new Map<string, Set<string>>();

  /** Cumulative response token totals per seller, tracked independently of signing metadata. */
  private readonly _responseTokenTotals = new Map<string, { input: number; output: number; requests: number }>();

  /** sellerPeerId -> current on-chain reserve ceiling (can grow with top-ups) */
  private readonly _currentReserveCeiling = new Map<string, bigint>();

  /** sellerPeerId -> original first-reserve amount for replaying reserve() safely. */
  private readonly _initialReserveAmount = new Map<string, bigint>();

  /** sellerPeerId -> salt used in the current reserve */
  private readonly _reserveSalt = new Map<string, string>();

  /** Latest ReserveAuth awaiting seller acknowledgement, including top-ups. */
  private readonly _pendingReserveAuth = new Map<string, PendingReserveAuthorization>();
  /**
   * `${sellerPeerId}\n${protocol}\n${jobId}` -> billing of an accepted video
   * that has not been delivered yet. Its price is signed only after the buyer
   * receives the finished video.
   */
  private readonly _videoJobs = new Map<string, StoredBuyerRequestBillingEntry>();
  /** Delivered jobs whose stored copy could not be cleared yet, by job key: their one-off channel. */
  private readonly _unsavedVideoDeliveries = new Map<string, string>();
  /** One-off channels keyed by channelId. Never a seller's session channel. */
  private readonly _oneOffChannels = new Map<string, OneOffChannelState>();

  /** Cached EIP-712 domain — static for the lifetime of this manager. */
  private readonly _channelsDomain: ReturnType<typeof makeChannelsDomain>;

  constructor(identity: BuyerIdentity, config: BuyerPaymentConfig, channelStore: BuyerChannelStore, sellerAddressResolver?: SellerAddressResolver) {
    this._identity = identity;
    this._config = config;
    this._sellerAddressResolver = sellerAddressResolver;
    this._signer = identity.wallet;
    this._depositsClient = new DepositsClient({
      rpcUrl: config.rpcUrl,
      ...(config.fallbackRpcUrls ? { fallbackRpcUrls: config.fallbackRpcUrls } : {}),
      contractAddress: config.depositsContractAddress,
      usdcAddress: config.usdcAddress,
      evmChainId: config.chainId,
    });
    this._channelStore = channelStore;
    this._channelsDomain = makeChannelsDomain(config.chainId, config.channelsContractAddress);

    // Hydrate cumulative maps from persisted active sessions
    this._hydrateFromStore();
  }

  /** Hydrate cumulative tracking maps from persisted active buyer sessions. */
  private _hydrateFromStore(): void {
    this._repairInterruptedMismatchReplacements();
    const activeChannels = this._channelStore.getActiveChannelsByBuyer(
      CHANNEL_ROLE.BUYER,
      this._identity.wallet.address,
    );
    const latestByPeer = new Map<string, StoredChannel>();
    for (const channel of activeChannels) {
      const existing = latestByPeer.get(channel.peerId);
      if (
        !existing
        || channel.createdAt > existing.createdAt
        || (channel.createdAt === existing.createdAt && channel.updatedAt > existing.updatedAt)
      ) {
        latestByPeer.set(channel.peerId, channel);
      }
    }

    for (const channel of latestByPeer.values()) {
      this._hydrateChannel(channel, true);
    }

    for (const channel of this._channelStore.getActiveChannelsByBuyer(
      CHANNEL_ROLE.BUYER,
      this._identity.wallet.address,
      CHANNEL_KIND.ONE_OFF,
    )) {
      if (!channel.oneOffRequestId) continue;
      const confirmed = channel.reserveAuthPending !== true;
      const cumulative = BigInt(channel.authMax || '0');
      this._oneOffChannels.set(channel.sessionId, {
        sellerPeerId: channel.peerId,
        requestId: channel.oneOffRequestId,
        price: BigInt(channel.reserveMaxAmount ?? '0'),
        cumulative,
        // A confirmed channel counts as reported up to what it signed: nothing
        // stored says otherwise, so a restart never reports it again.
        reported: confirmed ? cumulative : 0n,
        confirmed,
        ackWaiters: [],
      });
      this._restoreVideoJob(channel);
    }
  }

  /**
   * Repair any channel row left ghosted mid-replacement without a reserved
   * replacement back to `ACTIVE`, and clear stale `supersededCommittedFloor`
   * checkpoints that have no pending replacement above them.
   */
  private _repairInterruptedMismatchReplacements(): void {
    if (!this._channelStore.getAllChannelsByBuyer) return;
    const channels = this._channelStore.getAllChannelsByBuyer(
      CHANNEL_ROLE.BUYER,
      this._identity.wallet.address,
    );
    const byPeer = new Map<string, StoredChannel[]>();
    for (const channel of channels) {
      const list = byPeer.get(channel.peerId) ?? [];
      list.push(channel);
      byPeer.set(channel.peerId, list);
    }
    const now = Date.now();
    for (const peerChannels of byPeer.values()) {
      peerChannels.sort((a, b) => (b.createdAt - a.createdAt) || (b.updatedAt - a.updatedAt));
      let hasNewerReservedReplacement = false;
      let hasNewerPendingReplacement = false;
      for (const channel of peerChannels) {
        if (channel.supersededCommittedFloor != null) {
          if (hasNewerReservedReplacement) {
            this._channelStore.upsertChannel({
              ...channel,
              ...(channel.status === CHANNEL_STATUS.ACTIVE ? { status: CHANNEL_STATUS.GHOST } : {}),
              supersededCommittedFloor: null,
              updatedAt: now,
            });
          } else if (channel.status === CHANNEL_STATUS.GHOST) {
            this._channelStore.upsertChannel({
              ...channel,
              status: CHANNEL_STATUS.ACTIVE,
              supersededCommittedFloor: hasNewerPendingReplacement ? channel.supersededCommittedFloor : null,
              updatedAt: now,
            });
          } else if (channel.status === CHANNEL_STATUS.ACTIVE && !hasNewerPendingReplacement) {
            this._channelStore.upsertChannel({
              ...channel,
              supersededCommittedFloor: null,
              updatedAt: now,
            });
          }
        }
        if (
          channel.status === CHANNEL_STATUS.SETTLED
          || channel.status === CHANNEL_STATUS.TIMEOUT
          || (channel.status === CHANNEL_STATUS.ACTIVE && channel.reserveAuthPending !== true)
        ) {
          hasNewerReservedReplacement = true;
        } else if (channel.status === CHANNEL_STATUS.ACTIVE && channel.reserveAuthPending === true) {
          hasNewerPendingReplacement = true;
        }
      }
    }
  }

  /** Adopt an authorization durably written outside this manager. */
  adoptPersistedAuthorization(channel: StoredChannel): void {
    if (
      channel.role !== CHANNEL_ROLE.BUYER
      || channel.buyerEvmAddr.toLowerCase() !== this._identity.wallet.address.toLowerCase()
    ) {
      throw buyerFault('Cannot adopt an authorization owned by another buyer', 'buyer-session-state');
    }
    this._hydrateChannel(channel, false);
  }

  private _hydrateChannel(channel: StoredChannel, persistServiceMetadata: boolean): void {
    const peerId = channel.peerId;
    const persistedCumulative = BigInt(channel.authMax);
    this._cumulativeAmount.set(peerId, persistedCumulative);
    this._sellerAccepted.delete(peerId);
    this._pendingReserveAuth.delete(peerId);
    this._confirmedPeers.delete(peerId);
    this._rejectedPeers.delete(peerId);
    this._currentReserveCeiling.delete(peerId);
    this._initialReserveAmount.delete(peerId);
    this._reserveSalt.delete(peerId);
    const stored = this._channelStore.getChannelMetadata(channel);
    const decodedSignedMetadata = decodePersistedSignedMetadata(channel.latestMetadata);
    // Prefer decoded latestMetadata for the signed baseline so non-signing raw
    // counter updates (recordAndPersistTokens) never inflate signed counters
    // before deferred usage drains. Fall back to store columns for legacy rows
    // lacking decodable metadata or carrying persisted service totals not yet
    // reflected in latestMetadata.
    const useDecodedSignedMetadata = decodedSignedMetadata !== null
      && (
        this._disableMetadataV2Services
        || (stored.services?.length ?? 0) === 0
        || (decodedSignedMetadata.services?.length ?? 0) > 0
      );
    let rawMetadata: SpendingAuthMetadata;
    if (useDecodedSignedMetadata) {
      rawMetadata = decodedSignedMetadata;
    } else {
      // Worker attribution lives only in the signed metadata bytes, not in store columns.
      const workers = channel.latestMetadata ? decodeWorkerTail(channel.latestMetadata) : null;
      rawMetadata = workers ? { ...stored, workers } : stored;
    }
    const metadata = this._sanitizeMetadata(rawMetadata);
    this._metadata.set(peerId, metadata);
    if (persistServiceMetadata && !this._disableMetadataV2Services) {
      this._persistServiceMetadata(channel.sessionId, metadata);
    }
    // Hydrate verifiedCost to authMax so _maxSignable can grow beyond maxPerRequestUsdc.
    // Without this, maxSignable = 0 + maxPerRequestUsdc after restart, permanently capping
    // the cumulative and causing non-monotonic SpendingAuth rejections on the seller.
    this._verifiedCost.set(peerId, persistedCumulative);
    this._dropRequestRecords(peerId);
    // Worker credit still owed survives the restart with the verified cost it
    // was counted against: a later signing pays it from what is signed past that.
    // Stored with this authorization, that cost is restored even below it: the
    // headroom signed ahead then still covers the next worker answer, instead
    // of reading as used (the signed amount stays the floor of what is signed).
    const credit = decodeWorkerCredit(channel.workerCreditDue);
    let restoredVerifiedCost: bigint | undefined;
    if (credit) {
      if (credit.due.size > 0) this._workerCreditDue.set(peerId, credit.due);
      if (credit.cumulative === persistedCumulative || credit.verifiedCost > persistedCumulative) {
        restoredVerifiedCost = credit.verifiedCost;
      }
    }
    const deferred = readDeferredCheckpoint(channel, persistedCumulative);
    if (deferred) {
      if (!this._disableMetadataV2Services && deferred.entries.length > 0) {
        this._deferredServiceAttribution.set(peerId, deferred.entries);
      }
      if (deferred.pendingUsage.length > 0) {
        this._deferredPendingUsage.set(peerId, deferred.pendingUsage);
      }
      if (deferred.verifiedCost !== undefined) {
        restoredVerifiedCost = restoredVerifiedCost !== undefined
          ? (deferred.verifiedCost > restoredVerifiedCost ? deferred.verifiedCost : restoredVerifiedCost)
          : deferred.verifiedCost;
      }
      if (deferred.priceMismatchExcess !== undefined && deferred.priceMismatchExcess > 0n) {
        this._priceMismatchExcess.set(peerId, deferred.priceMismatchExcess);
      }
    }
    if (restoredVerifiedCost !== undefined) {
      this._verifiedCost.set(peerId, restoredVerifiedCost);
    }
    // Stores predating browser recovery (including the current sqlite node
    // store) omit these optional fields. Preserve their historical default
    // ceiling instead of interpreting missing recovery state as a confirmed
    // zero reserve.
    const hasReserveRecoveryState = channel.confirmedReserveAmount != null
      || channel.reserveMaxAmount != null
      || channel.reserveAuthPending != null;
    if (hasReserveRecoveryState) {
      let confirmedReserve = 0n;
      if (channel.confirmedReserveAmount != null) {
        confirmedReserve = BigInt(channel.confirmedReserveAmount);
      } else if (channel.reserveMaxAmount != null && channel.reserveAuthPending !== true) {
        confirmedReserve = BigInt(channel.reserveMaxAmount);
      }
      this._currentReserveCeiling.set(peerId, confirmedReserve);
      if (confirmedReserve > 0n) this._confirmedPeers.add(peerId);
      if (
        channel.reserveAuthPending === true
        && channel.latestReserveAuthSig
        && channel.reserveSalt
        && channel.reserveMaxAmount != null
        && channel.latestReserveDeadline != null
      ) {
        this._pendingReserveAuth.set(peerId, {
          signature: channel.latestReserveAuthSig,
          salt: channel.reserveSalt,
          maxAmount: BigInt(channel.reserveMaxAmount),
          deadline: channel.latestReserveDeadline,
          confirmedAmount: confirmedReserve,
        });
      }
    }
    if (channel.initialReserveAmount != null) {
      this._initialReserveAmount.set(peerId, BigInt(channel.initialReserveAmount));
    }
    if (channel.reserveSalt) {
      this._reserveSalt.set(peerId, channel.reserveSalt);
    }
    this._responseTokenTotals.set(peerId, {
      input: Number(channel.tokensDelivered),
      output: Number(channel.previousConsumption),
      requests: channel.requestCount,
    });
  }

  get signer(): AbstractSigner {
    return this._signer;
  }

  setSigner(signer: AbstractSigner): void {
    this._signer = signer;
  }

  get depositsClient(): DepositsClient {
    return this._depositsClient;
  }

  /**
   * How far above the buyer's own cost a seller's claim may go (before
   * rounding, see maxAcceptableClaim). Video usage validation uses a
   * multiplier of 1 (standard rounding still applies). One-off signing
   * separately requires the claimed and cumulative amounts to equal the
   * agreed price. Otherwise both sides price the same usage, so an honest
   * claim matches the buyer's cost; only signPerRequestAuth's raw byte count
   * (`byteCountFallback`, no token counts at all) gets a wider tolerance.
   */
  private _costToleranceFor(
    billing: BuyerRequestBillingEntry | undefined | null,
    byteCountFallback = false,
  ): number {
    if (billing?.requestFacts?.kind === 'video') return 1;
    if (this._config.costToleranceMultiplier !== undefined) return this._config.costToleranceMultiplier;
    return byteCountFallback ? BYTE_COUNT_FALLBACK_COST_TOLERANCE : DEFAULT_COST_TOLERANCE;
  }

  private get _disableMetadataV2Services(): boolean {
    return this._config.disableMetadataV2Services === true;
  }

  private _sanitizeMetadata(metadata: SpendingAuthMetadata | undefined): SpendingAuthMetadata {
    const current = metadata ?? ZERO_METADATA;
    // Bounds service lists persisted before MAX_METADATA_SERVICES existed, so a
    // channel whose SpendingAuth outgrew the payment frame can be signed again.
    if (!this._disableMetadataV2Services) return boundServiceMetadata(current);
    return {
      cumulativeInputTokens: current.cumulativeInputTokens,
      cumulativeOutputTokens: current.cumulativeOutputTokens,
      cumulativeRequestCount: current.cumulativeRequestCount,
      cumulativeOutputImages: current.cumulativeOutputImages ?? 0n,
      cumulativeVideoGenerations: current.cumulativeVideoGenerations ?? 0n,
      cumulativeVideoSeconds: current.cumulativeVideoSeconds ?? 0n,
      cumulativeInputCharacters: current.cumulativeInputCharacters ?? 0n,
      services: [],
      ...(current.workers ? { workers: current.workers } : {}),
    };
  }

  private _advanceUsageMetadata(
    previous: SpendingAuthMetadata | undefined,
    service: string | undefined,
    delta: Parameters<typeof advanceUsageMetadata>[2],
  ): SpendingAuthMetadata {
    return advanceUsageMetadata(
      this._sanitizeMetadata(previous),
      this._disableMetadataV2Services ? undefined : service,
      delta,
    );
  }

  /**
   * Cap `desiredAmount` to remaining unattributed room under `signedCumulative`
   * and, when `deferred` is supplied, enqueue any clipped remainder
   * (`desiredAmount - amount`) FIFO.
   */
  private _capAndDeferServiceAmount(
    metadata: SpendingAuthMetadata | undefined,
    service: string | undefined,
    signedCumulative: bigint,
    desiredAmount: bigint,
    deferred?: DeferredServiceAttributionQueue,
  ): bigint {
    const amount = this._capServiceAttribution(metadata, signedCumulative, desiredAmount);
    if (deferred && desiredAmount > amount) {
      this._appendDeferredServiceAttribution(deferred, service, desiredAmount - amount);
    }
    return amount;
  }

  /**
   * `metadata` with one counted response's service and usage, capping its
   * attributed amount to remaining unattributed room under `signedCumulative`.
   * When `deferred` is provided, any clipped remainder (`desiredAmount - amount`)
   * is appended FIFO so a later authorization that opens signed room can
   * attribute it without double-counting usage or verified cost.
   */
  private _advanceByResponse(
    metadata: SpendingAuthMetadata | undefined,
    service: string | undefined,
    usage: NonNullable<DeliveredResponse['usage']>,
    desiredAmount: bigint,
    signedCumulative: bigint,
    deferred?: DeferredServiceAttributionQueue,
  ): SpendingAuthMetadata {
    const amount = this._capAndDeferServiceAmount(
      metadata,
      service,
      signedCumulative,
      desiredAmount,
      deferred,
    );
    return this._advanceUsageMetadata(metadata, service, {
      amount,
      ...responseUsageDelta(usage),
    });
  }

  /** Signed spend on this channel not yet attributed to any service. */
  private _unattributedSigned(metadata: SpendingAuthMetadata | undefined, signedCumulative: bigint): bigint {
    let attributed = 0n;
    for (const service of this._sanitizeMetadata(metadata).services ?? []) {
      attributed += service.cumulativeAmount;
    }
    return signedCumulative > attributed ? signedCumulative - attributed : 0n;
  }

  /** Cap a service's attributed amount so total service spend never exceeds `signedCumulative`. */
  private _capServiceAttribution(
    metadata: SpendingAuthMetadata | undefined,
    signedCumulative: bigint,
    desired: bigint,
  ): bigint {
    if (desired <= 0n) return 0n;
    const unattributed = this._unattributedSigned(metadata, signedCumulative);
    return desired < unattributed ? desired : unattributed;
  }

  /**
   * Append a clipped service amount to a working FIFO deferred queue (merging
   * adjacent same-service entries and compacting/capping at MAX_METADATA_SERVICES
   * so repeated alternating services at a stuck ceiling stay bounded). Returns
   * true when `queue` was modified.
   */
  private _appendDeferredServiceAttribution(
    queue: DeferredServiceAttributionQueue,
    service: string | undefined,
    amount: bigint,
  ): boolean {
    if (this._disableMetadataV2Services || amount <= 0n || !service) return false;
    const trimmed = service.trim();
    if (trimmed.length === 0) return false;
    const last = queue[queue.length - 1];
    if (last && last.service === trimmed) {
      last.amount += amount;
      return true;
    }
    queue.push({ service: trimmed, amount });
    compactDeferredServiceAttribution(queue);
    return true;
  }

  /**
   * Append a response's pending usage delta for responses counted without
   * advancing signed metadata. Respects `disableMetadataV2Services` so no
   * service names are persisted when per-service metadata is disabled.
   */
  private _appendDeferredPendingUsage(
    pendingUsage: DeferredPendingUsageQueue,
    service: string | undefined,
    delta: DeferredUsageDelta,
  ): boolean {
    const trimmed = !this._disableMetadataV2Services && service ? service.trim() : '';
    pendingUsage.push({
      service: trimmed.length > 0 ? trimmed : null,
      ...delta,
    });
    compactDeferredPendingUsage(pendingUsage);
    return pendingUsage.length > 0;
  }

  /**
   * Drain queued deferred service amounts (FIFO, bounded by unattributed signed
   * spend under `signedCumulative`) and any persisted pending usage deltas into
   * `metadata`. Pending usage deltas record requests, tokens, and units for
   * responses previously counted without advancing signed metadata; deferred
   * spend entries add ONLY `amount` (`0n` requests/tokens/units) so nothing is
   * double-counted. Returns fresh queue objects without mutating in-memory maps;
   * commit the returned queues only after persistence succeeds.
   */
  private _drainDeferredServiceAttribution(
    metadata: SpendingAuthMetadata | undefined,
    queue: readonly DeferredServiceAttributionEntry[],
    signedCumulative: bigint,
    pendingUsage: readonly DeferredServiceUsageEntry[] = [],
  ): {
    metadata: SpendingAuthMetadata;
    queue: DeferredServiceAttributionQueue;
    drained: bigint;
    drainedUsage: boolean;
  } {
    let nextMeta = this._sanitizeMetadata(metadata);
    let drainedUsage = false;
    if (pendingUsage.length > 0) {
      for (const entry of pendingUsage) {
        const delta: ServiceMetadataDelta = {
          amount: 0n,
          inputTokens: entry.inputTokens,
          cachedInputTokens: entry.cachedInputTokens,
          outputTokens: entry.outputTokens,
          requests: entry.requests,
          outputImages: entry.outputImages,
          videoGenerations: entry.videoGenerations,
          videoSeconds: entry.videoSeconds,
          inputCharacters: entry.inputCharacters,
        };
        if (entry.service === null && entry.overflow && !this._disableMetadataV2Services) {
          const withTotals = advanceUsageMetadata(nextMeta, undefined, delta);
          nextMeta = withOtherServicesDelta(withTotals, delta);
        } else {
          nextMeta = this._advanceUsageMetadata(nextMeta, entry.service ?? undefined, delta);
        }
        drainedUsage = true;
      }
    }
    if (this._disableMetadataV2Services || queue.length === 0) {
      return { metadata: nextMeta, queue: [], drained: 0n, drainedUsage };
    }
    let room = this._unattributedSigned(nextMeta, signedCumulative);
    if (room <= 0n) {
      return { metadata: nextMeta, queue: queue.map((entry) => ({ ...entry })), drained: 0n, drainedUsage };
    }
    const remaining: DeferredServiceAttributionQueue = [];
    let drained = 0n;
    for (const entry of queue) {
      if (entry.amount <= 0n) continue;
      if (room <= 0n) {
        remaining.push({ ...entry });
        continue;
      }
      const applied = entry.amount < room ? entry.amount : room;
      nextMeta = entry.service === null
        ? withOtherServicesAmount(nextMeta, applied)
        : this._advanceUsageMetadata(nextMeta, entry.service, amountOnlyUsageDelta(applied));
      room -= applied;
      drained += applied;
      if (entry.amount > applied) {
        remaining.push({ service: entry.service, amount: entry.amount - applied });
      }
    }
    return { metadata: nextMeta, queue: remaining, drained, drainedUsage };
  }

  /** Commit a seller's updated deferred service attribution and pending usage queues after persistence succeeds. */
  private _commitDeferredServiceAttribution(
    sellerPeerId: string,
    queue: DeferredServiceAttributionQueue,
    pendingUsage: DeferredPendingUsageQueue = [],
  ): void {
    if (queue.length > 0 && !this._disableMetadataV2Services) {
      this._deferredServiceAttribution.set(sellerPeerId, queue);
    } else {
      this._deferredServiceAttribution.delete(sellerPeerId);
    }
    if (pendingUsage.length > 0) {
      this._deferredPendingUsage.set(sellerPeerId, pendingUsage);
    } else {
      this._deferredPendingUsage.delete(sellerPeerId);
    }
  }

  /**
   * `metadata` with the worker credit a SpendingAuth signing `signedDelta`
   * more pays, once the verified worker answers it counts (`counted`, with
   * their cost) join what the seller's workers are still owed; oldest first.
   * The advance may also pay the seller's own requests, so a worker is
   * credited at most its answers' counted cost, and never more than is signed.
   *
   * With `signedCumulative` (the amount the SpendingAuth signs), signed money
   * no counted cost has used yet (headroom a seller prompt or a top-up signed
   * ahead) pays workers too, even when the amount does not grow: the auth is
   * re-signed at the same amount with the worker in its tail. What is
   * allocated is every cost counted before this auth, less what workers are
   * still owed, so attribution never exceeds the signed amount.
   *
   * Commit the returned `due` (_commitWorkerCredit) once the SpendingAuth is.
   */
  private _creditWorkers(
    sellerPeerId: string,
    metadata: SpendingAuthMetadata,
    signedDelta: bigint,
    counted: Iterable<readonly [string, bigint]> = [],
    signedCumulative?: bigint,
  ): { metadata: SpendingAuthMetadata; due: WorkerCreditDue } {
    const owedBefore = [...this._workerCreditDue.get(sellerPeerId)?.values() ?? []].reduce((sum, { owed }) => sum + owed, 0n);
    const allocated = (this._verifiedCost.get(sellerPeerId) ?? 0n) - owedBefore;
    const headroom = signedCumulative !== undefined ? signedCumulative - allocated : 0n;
    const due: WorkerCreditDue = new Map(this._workerCreditDue.get(sellerPeerId));
    for (const [requestId, cost] of counted) {
      // Only the seller the request went to, and only for an answer that verified.
      const worker = cost > 0n ? this._workerDeliveries.verifiedWorker(requestId, sellerPeerId) : undefined;
      if (worker) due.set(requestId, { worker, owed: (due.get(requestId)?.owed ?? 0n) + cost });
    }
    let workers = metadata.workers;
    let left = headroom > signedDelta ? headroom : signedDelta;
    for (const [requestId, { worker, owed }] of due) {
      if (left <= 0n) break;
      const paid = owed < left ? owed : left;
      workers = withWorkerAttribution(workers, worker, paid);
      left -= paid;
      if (paid === owed) due.delete(requestId);
      else due.set(requestId, { worker, owed: owed - paid });
    }
    return { metadata: workers === metadata.workers ? metadata : { ...metadata, workers }, due };
  }

  /**
   * The amount to sign for `proposed` when the auth carries new worker credit
   * (`hasNewCredit`) but would not advance past `previous`: one base unit
   * higher while the reserve allows, so the pool can settle the credit
   * mid-channel even when it already settled that headroom (AntseedChannels
   * never re-settles an amount already settled). At the reserve ceiling the
   * auth is re-signed at the same amount: the pool pays a tail signed at the
   * settled amount from what it holds when the seller closes or tops up with
   * it (AntseedColonyPool._attribute).
   */
  private _amountWithWorkerCredit(sellerPeerId: string, previous: bigint, proposed: bigint, hasNewCredit: boolean): bigint {
    return hasNewCredit && proposed === previous && proposed < this._settleableCeiling(sellerPeerId) ? proposed + 1n : proposed;
  }

  /** Keep `due` as the seller's worker credit still owed, and retire the worker requests now paid. */
  private _commitWorkerCredit(sellerPeerId: string, due: WorkerCreditDue, counted: Iterable<readonly [string, bigint]> = []): void {
    const before = [...this._workerCreditDue.get(sellerPeerId)?.keys() ?? []];
    if (due.size > 0) this._workerCreditDue.set(sellerPeerId, due);
    else this._workerCreditDue.delete(sellerPeerId);
    for (const requestId of before) this._retireWorkerDeliveryIfPaid(sellerPeerId, requestId);
    for (const [requestId] of counted) this._retireWorkerDeliveryIfPaid(sellerPeerId, requestId);
  }

  /** StoredChannel.workerCreditDue for `state` on the authorization signing `cumulative` (see encodeWorkerCredit). */
  private _encodeWorkerCredit(sellerPeerId: string, state: WorkerCreditState, cumulative: bigint): string | null {
    return encodeWorkerCredit(state, cumulative, this.isWorkerSeller(sellerPeerId));
  }

  /**
   * Sum of open delivered responses in the buyer's ledger that are payable on
   * this channel.
   */
  private _payableOpenLedgerCost(sellerPeerId: string): bigint {
    let total = 0n;
    for (const [requestId, record] of this._requestLedgers.get(sellerPeerId) ?? []) {
      if (record.costUsdc <= 0n || !this._ledgerRecordPayable(sellerPeerId, requestId, record)) continue;
      total += record.costUsdc;
    }
    return total;
  }

  /**
   * Strip cumulative pure price-mismatch excess from a seller cumulative target
   * while never underpaying verified spend (e.g. if a seller already forgave an
   * earlier mismatch) and never exceeding what the seller asked for.
   */
  private _stripPriceMismatchTarget(
    requiredTarget: bigint,
    priceMismatchExcess: bigint,
    verifiedFloor: bigint,
  ): bigint {
    if (priceMismatchExcess <= 0n) return requiredTarget;
    const stripped = requiredTarget > priceMismatchExcess ? requiredTarget - priceMismatchExcess : 0n;
    const floored = stripped > verifiedFloor ? stripped : verifiedFloor;
    return floored < requiredTarget ? floored : requiredTarget;
  }

  /** Forget what the seller can still charge for, its workers' credit still owed, deferred service attribution, and stripped price-mismatch excess: its verified cost was reset. */
  private _dropRequestRecords(sellerPeerId: string): void {
    this._requestLedgers.delete(sellerPeerId);
    this._workerCreditDue.delete(sellerPeerId);
    this._deferredServiceAttribution.delete(sellerPeerId);
    this._deferredPendingUsage.delete(sellerPeerId);
    this._priceMismatchExcess.delete(sellerPeerId);
  }

  /**
   * The latest SpendingAuth signed on the seller's active channel, with its
   * metadata (worker attribution included): a colony-pool request carries it
   * so its worker can check its earlier answers were paid. Null before any.
   */
  latestSpendingAuth(sellerPeerId: string): (WorkerPaymentProof & { channelId: string }) | null {
    const session = this.getActiveSession(sellerPeerId);
    if (!session?.latestSpendingAuthSig || !session.latestMetadata) return null;
    return { channelId: session.sessionId, cumulativeAmount: session.authMax, metadata: session.latestMetadata, signature: session.latestSpendingAuthSig };
  }

  /**
   * Which of `assigned` (in order) a new paid request to the seller may be
   * encrypted for, so every worker that could answer it can be credited: a
   * channel's attribution names at most MAX_WORKERS_PER_CHANNEL workers.
   * Workers it already credits, or that requests still outstanding may
   * credit, take no new slot; new ones fill what is left. Callers record the
   * request (recordWorkerAttribution) before anything else runs, so
   * concurrent requests see each other's reservations.
   */
  creditableWorkers(sellerPeerId: string, assigned: readonly string[]): string[] {
    const known = this._workerDeliveries.reservedWorkers(sellerPeerId);
    if (this.getActiveSession(sellerPeerId)) {
      for (const entry of this._metadata.get(sellerPeerId)?.workers ?? []) known.add(entry.worker.toLowerCase());
      // Credit still owed (kept across a restart, where no delivery record names its worker).
      for (const { worker } of this._workerCreditDue.get(sellerPeerId)?.values() ?? []) known.add(worker.toLowerCase());
    }
    let slots = MAX_WORKERS_PER_CHANNEL - known.size;
    return assigned.filter((worker) => {
      if (known.has(worker.toLowerCase())) return true;
      if (slots <= 0) return false;
      slots--;
      return true;
    });
  }

  /**
   * Whether the live channel already credits as many workers as one channel
   * can, with no request on it still outstanding: then no other worker can be
   * paid on it, and only a new channel can take one (the old one is closed
   * first, so the workers it credits are settled with it).
   */
  workerSlotsFull(sellerPeerId: string): boolean {
    if (!this.getActiveSession(sellerPeerId)) return false;
    // A request still running, or a verified answer not yet counted or credited, is paid on this
    // channel first. With none, no reservation holds a slot, so creditableWorkers sees the same slots.
    if (this._workerDeliveries.hasOutstanding(sellerPeerId) || this._workerCreditDue.get(sellerPeerId)?.size) return false;
    return (this._metadata.get(sellerPeerId)?.workers?.length ?? 0) >= MAX_WORKERS_PER_CHANNEL;
  }

  /**
   * A request was encrypted for these pool workers. Its signed amount is
   * attributed to the one whose sealed answer verifies (recordWorkerDelivery):
   * only a recipient can decrypt it, and each answers under its own key.
   */
  recordWorkerAttribution(sellerPeerId: string, requestId: string, workers: string | readonly string[], free = false): void {
    this._workerDeliveries.recordAttribution(sellerPeerId, requestId, workers, free);
  }

  /** Retire a verified worker request once it is counted and its worker credited in full. */
  private _retireWorkerDeliveryIfPaid(sellerPeerId: string, requestId: string | undefined): void {
    if (requestId == null) return;
    if (
      this._workerDeliveries.verifiedWorker(requestId, sellerPeerId)
      && !this._requestLedgers.get(sellerPeerId)?.has(requestId)
      && !this._workerCreditDue.get(sellerPeerId)?.has(requestId)
    ) {
      this._workerDeliveries.retire(sellerPeerId, requestId);
    }
  }

  /**
   * The seller announces colony-pool workers. From now on a delivered cost it
   * claims is paid only for a request the buyer sent it: a worker request
   * (judged by its verified answer) or one tracked with trackPoolSellerRequest.
   * A claim naming no request, or one the buyer never sent, is refused, so a
   * pool cannot turn a failed worker answer into an ordinary claim by
   * changing or dropping its request ID.
   */
  markWorkerSeller(sellerPeerId: string): void {
    this._workerDeliveries.markSeller(sellerPeerId);
  }

  /** Whether the seller announced colony-pool workers to this node: it stays subject to the pool payment checks. */
  isWorkerSeller(sellerPeerId: string): boolean {
    return this._workerDeliveries.isWorkerSeller(sellerPeerId);
  }

  /** The buyer sent a pool seller a request that is not encrypted to a worker (an ordinary provider of that seller). */
  trackPoolSellerRequest(sellerPeerId: string, requestId: string): void {
    this._workerDeliveries.trackPoolSellerRequest(sellerPeerId, requestId);
  }

  /**
   * The buyer checked the worker's sealed answer to a pool request: `usage` is
   * what the answering `worker` authenticated, or null when the answer did not
   * verify (or never came). A NeedAuth for the request is signed only after a
   * verified answer, only for the tokens that worker reported, and only that
   * worker is credited. An answer from a worker the request was not encrypted
   * for (or, with several recipients, an unnamed one) counts as failed.
   */
  recordWorkerDelivery(sellerPeerId: string, requestId: string, usage: WorkerUsage | null, worker?: string | null): void {
    this._workerDeliveries.recordDelivery(sellerPeerId, requestId, usage, worker);
    this._priceFromWorkerUsage(sellerPeerId, requestId);
  }

  /**
   * Whether an open ledger record may be paid through another request's
   * signing (post-response or catch-up). A worker request is paid only once
   * its answer verified, so one still pending, failed, sent free or evicted
   * unpaid (forgotten) is not: its cost would reach the pool without the
   * worker's authenticated usage or attribution.
   */
  private _ledgerRecordPayable(sellerPeerId: string, requestId: string, record: DeliveredResponse): boolean {
    if (record.cutOff) return false;
    if (this._workerDeliveries.isForgotten(sellerPeerId, requestId)) return false;
    const delivery = this._workerDeliveries.get(sellerPeerId, requestId);
    if (!delivery) return true;
    return delivery.state === 'verified' && !delivery.free && Boolean(delivery.usage);
  }

  /**
   * A verified worker answer is owed what the worker authenticated, never the
   * buyer's estimate from the response it parsed: its ledger record is priced
   * (and its usage set) from the authenticated usage, at the request's own
   * pricing and by the rule its seller bills by (computeUsageCostUsdc), cached
   * input included. An answer that authenticated no usage owes nothing.
   */
  private _priceFromWorkerUsage(sellerPeerId: string, requestId: string): void {
    const record = this._requestLedgers.get(sellerPeerId)?.get(requestId);
    const delivery = this._workerDeliveries.get(sellerPeerId, requestId);
    // Unit-billed answers are judged by their unit usage, as any other.
    if (!record || record.cutOff || record.costCounted || record.usage?.unitUsage || !delivery?.usage
      || delivery.state !== 'verified') return;
    const usage = delivery.usage;
    const billing = this.getRequestBilling(requestId);
    const pricing = billing?.tokenPricing ?? this.getSessionPricing(sellerPeerId, record.service, billing?.context.provider);
    const priced = pricing ? priceUsageUsdc(usage, pricing) : null;
    const authenticated = priced
      ? (priced.valid ? priced.costUsdc : 0n)
      : usage.inputTokens + usage.outputTokens + usage.cachedInputTokens > 0n ? record.costUsdc : 0n;
    record.costUsdc = authenticated < record.costUsdc ? authenticated : record.costUsdc;
    // A verified worker answer's cost is bounded directly by the worker's authenticated usage
    // (zero-priced worker answers owe nothing); clear pre-worker pricedParts so it cannot go
    // stale or grant a rounding unit on a zero-priced worker answer.
    delete record.pricedParts;
    delete record.pricedZero;
    record.usage = { inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens };
  }

  private _getCeiling(sellerPeerId: string): bigint {
    return this._currentReserveCeiling.get(sellerPeerId) ?? this._config.maxReserveAmountUsdc;
  }

  /** The most the pool can settle on the channel now: while a top-up is pending, only the deposit already locked. */
  private _settleableCeiling(sellerPeerId: string): bigint {
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    return pending ? pending.confirmedAmount : this._getCeiling(sellerPeerId);
  }

  /** Clean up all per-session in-memory state for a seller when the session ends. */
  cleanupSession(sellerPeerId: string): void {
    this._cumulativeAmount.delete(sellerPeerId);
    this._sellerAccepted.delete(sellerPeerId);
    this._metadata.delete(sellerPeerId);
    this._verifiedCost.delete(sellerPeerId);
    this._dropRequestRecords(sellerPeerId);
    this._sessionPricing.delete(sellerPeerId);
    this._liveTokenQuotes.delete(sellerPeerId);
    this._sessionUnitBilledServices.delete(sellerPeerId);
    this._currentReserveCeiling.delete(sellerPeerId);
    this._initialReserveAmount.delete(sellerPeerId);
    this._reserveSalt.delete(sellerPeerId);
    this._pendingReserveAuth.delete(sellerPeerId);
    this._confirmedPeers.delete(sellerPeerId);
    this._rejectedPeers.delete(sellerPeerId);
    this._responseTokenTotals.delete(sellerPeerId);
    this._clearRequestBillingForSeller(sellerPeerId);
    // Accepted discovery metadata (_acceptedDiscoverySnapshots) and worker
    // delivery state outlive the session so channel replacement cannot
    // downgrade token or unit pricing from a retained older peer view and
    // forgotten worker requests stay refused on the next channel too.
    this._workerDeliveries.retireAnswered(sellerPeerId);
  }

  getActiveSession(sellerPeerId: string): StoredChannel | null {
    return this._channelStore.getActiveChannelByPeerAndBuyer(sellerPeerId, CHANNEL_ROLE.BUYER, this._identity.wallet.address);
  }

  /**
   * Whether `channel` is still where its writer started: the seller's active
   * session, or a one-off channel not yet retired. Payment work reads the
   * channel, awaits, then writes per-seller state; once the session is retired
   * and replaced during that await, those writes would land on the new channel.
   */
  private _isLive(channel: StoredChannel): boolean {
    return channel.channelKind === CHANNEL_KIND.ONE_OFF
      ? this._oneOffChannels.has(channel.sessionId)
      : this.getActiveSession(channel.peerId)?.sessionId === channel.sessionId;
  }

  /** Commit a SpendingAuth to a live channel, unless a higher one was committed while it was signed. */
  private async _commitLive(channel: StoredChannel, metadata: SpendingAuthMetadata): Promise<CommitOutcome> {
    if (!this._isLive(channel)) return 'retired';
    if (BigInt(channel.authMax) < this.getHighestSignedAmount(channel)) return 'superseded';
    await this._commitAuthorization(channel, metadata);
    return this._isLive(channel) ? 'committed' : 'retired';
  }

  /** The highest cumulative signed on a live channel: in memory, or committed to the store. */
  getHighestSignedAmount(channel: StoredChannel): bigint {
    const committed = BigInt(this._channelStore.getChannel(channel.sessionId)?.authMax ?? '0');
    const inMemory = (channel.channelKind === CHANNEL_KIND.ONE_OFF
      ? this._oneOffChannels.get(channel.sessionId)?.cumulative
      : this._cumulativeAmount.get(channel.peerId)) ?? 0n;
    return committed > inMemory ? committed : inMemory;
  }

  retireSession(
    sellerPeerId: string,
    status: typeof CHANNEL_STATUS.SETTLED | typeof CHANNEL_STATUS.TIMEOUT | typeof CHANNEL_STATUS.GHOST,
    settledAmount?: bigint,
  ): void {
    const session = this.getActiveSession(sellerPeerId);
    if (session) {
      this._channelStore.updateChannelStatus(
        session.sessionId,
        status,
        settledAmount !== undefined ? settledAmount.toString() : undefined,
      );
    }
    this.cleanupSession(sellerPeerId);
  }

  canReplayReserveAuth(sellerPeerId: string): boolean {
    return this._reserveSalt.has(sellerPeerId);
  }

  hasPendingReserveAuth(sellerPeerId: string): boolean {
    return this._pendingReserveAuth.has(sellerPeerId);
  }

  /** Whether the live channel's opening reserve is still unconfirmed: no AuthAck and no on-chain read has shown it. */
  isOpeningReservePending(sellerPeerId: string): boolean {
    return this._pendingReserveAuth.get(sellerPeerId)?.confirmedAmount === 0n;
  }

  clearLockConfirmation(sellerPeerId: string): void {
    this._confirmedPeers.delete(sellerPeerId);
    this._rejectedPeers.delete(sellerPeerId);
  }

  resendCurrentSpendingAuth(sellerPeerId: string, paymentMux: PaymentMux): Promise<string> {
    return this._withSellerLock(sellerPeerId, () => this._resendCurrentSpendingAuth(sellerPeerId, paymentMux));
  }

  private async _resendCurrentSpendingAuth(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<string> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    const cumulativeAmount = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    const currentMeta = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    const spendingAuth = await this._signAndCommitSpendingAuth(session, cumulativeAmount, currentMeta);
    if (spendingAuth === 'retired') throw writeDropped(sellerPeerId);
    // The higher authorization committed meanwhile was sent by its own writer.
    if (spendingAuth === 'superseded') return session.sessionId;

    paymentMux.sendSpendingAuth(spendingAuth);

    return session.sessionId;
  }

  /**
   * Whether `sellerPeerId`'s channel has tracked or persisted stripped pure
   * price-mismatch excess (`_priceMismatchExcess > 0n` in memory or in the
   * channel row's persisted `deferredServiceAttribution`).
   */
  hasPriceMismatchExcess(sellerPeerId: string, channelId?: string): boolean {
    const active = this.getActiveSession(sellerPeerId);
    const matchesActive = active != null
      && (channelId === undefined || active.sessionId.toLowerCase() === channelId.toLowerCase());
    if (matchesActive && (this._priceMismatchExcess.get(sellerPeerId) ?? 0n) > 0n) {
      return true;
    }
    const channel = matchesActive
      ? active
      : (channelId !== undefined ? this._channelStore.getChannel(channelId) : null);
    if (!channel || channel.peerId !== sellerPeerId) return false;
    let persistedCumulative: bigint;
    try {
      persistedCumulative = BigInt(channel.authMax || '0');
    } catch {
      return false;
    }
    const deferred = readDeferredCheckpoint(channel, persistedCumulative);
    return Boolean(
      deferred
      && deferred.priceMismatchExcess !== undefined
      && deferred.priceMismatchExcess > 0n,
    );
  }

  /**
   * Whether a seller's cooperative-close `pending_auth` rejection is blocked
   * specifically because the buyer refuses stripped pure price-mismatch excess.
   *
   * Returns `true` ONLY when ALL hold:
   * - `requiredCumulativeAmount` is known (valid non-negative integer);
   * - it is strictly above the buyer's highest settleable signed cumulative
   *   for that channel (an existing signature covering the target — e.g. after
   *   `--no-auth` — can still close cooperatively on retry);
   * - the channel has recorded/persisted stripped price-mismatch excess
   *   (`> 0n`), and the buyer's capped/verified spend is strictly below
   *   `requiredCumulativeAmount` so stripping that excess prevents reaching it.
   */
  closeBlockedByPriceMismatch(
    sellerPeerId: string,
    channelId: string | undefined,
    requiredCumulativeAmount: string | bigint | undefined | null,
  ): boolean {
    let required: bigint;
    if (typeof requiredCumulativeAmount === 'bigint') {
      if (requiredCumulativeAmount < 0n) return false;
      required = requiredCumulativeAmount;
    } else if (typeof requiredCumulativeAmount === 'string') {
      const trimmed = requiredCumulativeAmount.trim();
      if (!/^\d+$/.test(trimmed)) return false;
      try {
        required = BigInt(trimmed);
      } catch {
        return false;
      }
    } else {
      return false;
    }

    const active = this.getActiveSession(sellerPeerId);
    const matchesActive = active != null
      && (channelId === undefined || active.sessionId.toLowerCase() === channelId.toLowerCase());
    const channel = matchesActive
      ? active
      : (channelId !== undefined ? this._channelStore.getChannel(channelId) : null);
    if (!channel || channel.peerId !== sellerPeerId) return false;

    let persistedCumulative: bigint;
    try {
      persistedCumulative = BigInt(channel.authMax || '0');
    } catch {
      return false;
    }

    let highestSettleableSigned = matchesActive
      ? this.getHighestSignedAmount(channel)
      : persistedCumulative;
    if (matchesActive) {
      const pending = this._pendingReserveAuth.get(sellerPeerId);
      if (pending && pending.confirmedAmount > 0n && highestSettleableSigned > pending.confirmedAmount) {
        highestSettleableSigned = pending.confirmedAmount;
      }
    }
    if (required <= highestSettleableSigned) return false;

    const deferred = readDeferredCheckpoint(channel, persistedCumulative);
    const memExcess = matchesActive ? (this._priceMismatchExcess.get(sellerPeerId) ?? 0n) : 0n;
    const persistedExcess = deferred?.priceMismatchExcess ?? 0n;
    const excess = memExcess > persistedExcess ? memExcess : persistedExcess;
    if (excess <= 0n) return false;

    const verifiedFloor = matchesActive
      ? (this._verifiedCost.get(sellerPeerId) ?? 0n) + this._payableOpenLedgerCost(sellerPeerId)
      : (deferred?.verifiedCost !== undefined ? deferred.verifiedCost : persistedCumulative);
    const strippedTarget = this._stripPriceMismatchTarget(required, excess, verifiedFloor);
    return strippedTarget < required;
  }

  /**
   * Whether stripping cumulative pure price-mismatch excess already covers
   * `targetCumulative` at or below the active channel's signed cumulative.
   */
  isCatchUpCoveredAfterPriceMismatchStrip(sellerPeerId: string, targetCumulative: bigint): boolean {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return false;
    const priorPriceMismatchExcess = this._priceMismatchExcess.get(sellerPeerId) ?? 0n;
    if (priorPriceMismatchExcess <= 0n) return false;
    const currentCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    const verifiedFloor = (this._verifiedCost.get(sellerPeerId) ?? 0n) + this._payableOpenLedgerCost(sellerPeerId);
    const adjustedTarget = this._stripPriceMismatchTarget(targetCumulative, priorPriceMismatchExcess, verifiedFloor);
    return adjustedTarget <= currentCumulative;
  }

  async extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative?: bigint,
    requestId?: string,
    inFlightRequests = 1,
  ): Promise<string> {
    const { sessionId, topUp } = await this._withSellerLock(sellerPeerId, () => this._extendCurrentSpendingAuth(
      sellerPeerId, minBudgetPerRequest, paymentMux, targetCumulative, requestId, inFlightRequests,
    ));
    // Sent after the SpendingAuth so the seller processes the higher cumulative
    // first, meeting the on-chain settle threshold for topUp.
    if (topUp) await this._topUpAfterSpendAuthBestEffort(sellerPeerId, paymentMux, 'extendCurrentSpendingAuth');
    return sessionId;
  }

  private async _extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative: bigint | undefined,
    requestId: string | undefined,
    inFlightRequests: number,
  ): Promise<{ sessionId: string; topUp: boolean }> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    const currentCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    const priorPriceMismatchExcess = this._priceMismatchExcess.get(sellerPeerId) ?? 0n;
    const initialVerified = this._verifiedCost.get(sellerPeerId) ?? 0n;
    const initialOpenPayable = priorPriceMismatchExcess > 0n ? this._payableOpenLedgerCost(sellerPeerId) : 0n;
    // Reopening counts open payable ledger records whole into verifiedCost without
    // changing the ledger itself, so verifiedCost + remainingOpenPayable is invariant
    // across _reopenOverdraftWindowIfCollapsed.
    const adjustedTargetCumulative = targetCumulative != null
      ? this._stripPriceMismatchTarget(targetCumulative, priorPriceMismatchExcess, initialVerified + initialOpenPayable)
      : undefined;
    let maxSignable = this._maxSignable(sellerPeerId);
    const reopened = this._reopenOverdraftWindowIfCollapsed(
      sellerPeerId,
      currentCumulative,
      maxSignable,
      'extendCurrentSpendingAuth',
      adjustedTargetCumulative,
    );
    maxSignable = reopened.maxSignable;

    const ceiling = this._getCeiling(sellerPeerId);
    // A seller catch-up target covers every request served on the channel, so
    // with several requests in flight allow one per-request window for each,
    // still capped at the reserve ceiling.
    if (adjustedTargetCumulative != null && inFlightRequests > 1) {
      const catchUpMax = reopened.verifiedCost
        + this._config.maxPerRequestUsdc * BigInt(Math.floor(inFlightRequests));
      maxSignable = catchUpMax < ceiling ? catchUpMax : ceiling;
    }
    // The seller's target is what it has delivered. Signing more would make
    // undelivered work claimable on-chain, and signing less than the target
    // would leave the seller rejecting us in a 402 loop.
    const minAdvance = currentCumulative + minBudgetPerRequest;
    const requestedAmount = adjustedTargetCumulative ?? minAdvance;

    const nextCumulative = requestedAmount < maxSignable ? requestedAmount : maxSignable;
    // The top-up still asks for room for the next request: a target at the
    // ceiling fills the reserve, and the seller closes a full channel as
    // exhausted. A top-up locks more deposit but makes nothing claimable.
    // When stripping pure price-mismatch excess already covers the seller's
    // target (adjustedTargetCumulative <= currentCumulative), do not trigger a
    // spurious top-up: let the negotiator retire the channel for a new agreement.
    const strippedTargetAlreadyCovered = priorPriceMismatchExcess > 0n
      && adjustedTargetCumulative != null
      && adjustedTargetCumulative <= currentCumulative;
    const extendNeedsTopUp = !strippedTargetAlreadyCovered && this._needsCeilingAdvance(
      requestedAmount > minAdvance ? requestedAmount : minAdvance,
      maxSignable,
      ceiling,
    );
    if (nextCumulative <= currentCumulative) {
      // Nothing to sign at current ceiling; a top-up still extends it for the next round.
      debugWarn(
        `[BuyerPayment] Cannot extend active session for ${sellerPeerId.slice(0, 12)}... ` +
        `(current=${currentCumulative} maxSignable=${maxSignable} target=${adjustedTargetCumulative ?? 'n/a'})`,
      );
      return { sessionId: session.sessionId, topUp: extendNeedsTopUp };
    }

    // The responses reopening counted are paid by this advance, and their
    // workers are credited from it and from headroom signed before it (as
    // every other signing step does): the catch-up target can count answers
    // whose NeedAuths were missed, which that headroom already covers. Their
    // records leave the ledger below, so their usage is signed here, each under
    // its own service, as post-response signing does: nothing signs it later.
    const counted = reopened.counted.map(([id, record]) => [id, record.costUsdc] as const);
    const drained = this._drainDeferredServiceAttribution(
      this._metadata.get(sellerPeerId),
      this._deferredServiceAttribution.get(sellerPeerId) ?? [],
      nextCumulative,
      this._deferredPendingUsage.get(sellerPeerId) ?? [],
    );
    let usageMeta = drained.metadata;
    const deferredQueue = drained.queue;
    for (const [, { costUsdc, service, usage }] of reopened.counted) {
      if (!usage) continue;
      usageMeta = this._advanceByResponse(usageMeta, service, usage, costUsdc, nextCumulative, deferredQueue);
    }
    const credit = this._creditWorkers(sellerPeerId, usageMeta, nextCumulative - currentCumulative, counted, nextCumulative);
    const spendingAuth = await this._commitUpdatedSpendingAuth(
      session,
      sellerPeerId,
      nextCumulative,
      credit.metadata,
      {
        verifiedCost: reopened.verifiedCost,
        workerDue: credit.due,
        deferred: { queue: deferredQueue, pendingUsage: [], priceMismatchExcess: priorPriceMismatchExcess },
      },
    );
    if (spendingAuth === 'retired') throw writeDropped(sellerPeerId);
    // A SpendingAuth committed while this one was signed already signed past the target.
    if (spendingAuth === 'superseded') return { sessionId: session.sessionId, topUp: extendNeedsTopUp };
    this._metadata.set(sellerPeerId, credit.metadata);
    this._commitDeferredServiceAttribution(sellerPeerId, deferredQueue, []);
    // Reopening counted these responses toward verified cost, each whole:
    // counting one again later would count it twice. A response recorded
    // while this was signed was not counted, and stays owed.
    const ledger = this._requestLedgers.get(sellerPeerId);
    for (const [countedId, record] of reopened.counted) if (ledger?.get(countedId) === record) ledger.delete(countedId);
    this._commitWorkerCredit(sellerPeerId, credit.due, counted);
    this._verifiedCost.set(sellerPeerId, reopened.verifiedCost);
    this._reportSpend({
      sellerPeerId,
      requestId: requestId ?? null,
      amountUsdc: (nextCumulative - currentCumulative).toString(),
      inputTokens: '0',
      cachedInputTokens: '0',
      outputTokens: '0',
      outputImages: '0',
    });
    paymentMux.sendSpendingAuth(spendingAuth);
    return { sessionId: session.sessionId, topUp: extendNeedsTopUp };
  }

  /**
   * Build a CloseChannelRequest for an active session.
   *
   * With `includeAuth` (the default) the buyer signs its current cumulative so
   * a seller that lost the last SpendingAuth can still close at the full
   * amount owed. Signing costs nothing extra: the cumulative is unchanged, so
   * this authorizes no more than the seller could already claim. Pass
   * `includeAuth: false` to send a bare request and let the seller close using
   * whatever auth it already holds.
   */
  buildCloseChannelRequest(
    sellerPeerId: string,
    options: { includeAuth?: boolean; maxCumulative?: bigint } = {},
  ): Promise<CloseChannelRequestPayload> {
    // Under the seller lock, like every other signing step: a worker credit committed while the
    // close is signed (at the same amount, at the reserve ceiling) would otherwise be overwritten
    // by this older tail, and a declined close would leave that older proof as the latest.
    return this._withSellerLock(sellerPeerId, () => this._buildCloseChannelRequest(sellerPeerId, options));
  }

  /**
   * Re-sign and send a same-amount `SpendingAuth` for the active channel when
   * deferred service attribution, pending usage, or worker credit is waiting to
   * be drained before settlement (for example automatic channel replacement).
   * Never increases `cumulativeAmount`. Returns true when an updated
   * authorization was committed and sent.
   */
  refreshDeferredAuthForSettlement(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    options: { maxCumulative?: bigint } = {},
  ): Promise<boolean> {
    return this._withSellerLock(sellerPeerId, async () => {
      const signed = await this._signSameAmountMetadataRefresh(sellerPeerId, {
        ...options,
        onlyIfDrained: true,
      });
      if (!signed) return false;
      paymentMux.sendSpendingAuth(signed);
      return true;
    });
  }

  private async _signSameAmountMetadataRefresh(
    sellerPeerId: string,
    { maxCumulative, onlyIfDrained }: { maxCumulative?: bigint; onlyIfDrained: boolean },
  ): Promise<SpendingAuthPayload | null> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      if (onlyIfDrained) return null;
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    const signedCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    // The contract rejects a close above the channel's deposit, so a close
    // authorization above it could never settle. Capping it there still covers
    // everything the seller could claim.
    const capped = maxCumulative != null && signedCumulative > maxCumulative;
    const cumulativeAmount = capped ? maxCumulative : signedCumulative;
    if (cumulativeAmount <= 0n || (onlyIfDrained && capped)) {
      return null;
    }

    // Worker credit still owed and any deferred service spend/usage ride at the
    // same cumulative amount from signed headroom when not capped.
    const baseMeta = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    const drained = capped
      ? { metadata: baseMeta, queue: [] as DeferredServiceAttributionQueue, drained: 0n, drainedUsage: false }
      : this._drainDeferredServiceAttribution(
        baseMeta,
        this._deferredServiceAttribution.get(sellerPeerId) ?? [],
        cumulativeAmount,
        this._deferredPendingUsage.get(sellerPeerId) ?? [],
      );
    const credit = this._creditWorkers(sellerPeerId, drained.metadata, 0n, [], cumulativeAmount);
    const metadataChanged = credit.metadata.workers !== baseMeta.workers || drained.drained > 0n || drained.drainedUsage;
    if (onlyIfDrained && !metadataChanged) {
      return null;
    }

    const currentMeta = credit.metadata;
    const metadataHash = computeMetadataHash(currentMeta);
    const metadataMsg: SpendingAuthMessage = {
      channelId: session.sessionId,
      cumulativeAmount,
      metadataHash,
    };

    const spendingAuthSig = await signSpendingAuth(
      this._signer,
      this._channelsDomain,
      metadataMsg,
    );
    const encodedMetadata = encodeMetadata(currentMeta);
    // A capped close authorization is below the signed high-water mark; keep
    // the persisted latest authorization consistent with authMax.
    const verifiedCost = this._verifiedCost.get(sellerPeerId) ?? 0n;
    const priceMismatchExcess = this._priceMismatchExcess.get(sellerPeerId) ?? 0n;
    const commitOutcome = capped
      ? (this._isLive(session) ? 'committed' : 'retired')
      : await this._commitLive({
        ...session,
        authMax: cumulativeAmount.toString(),
        requestCount: Number(currentMeta.cumulativeRequestCount),
        latestBuyerSig: spendingAuthSig,
        latestSpendingAuthSig: spendingAuthSig,
        latestMetadata: encodedMetadata,
        ...this._checkpointFields(sellerPeerId, cumulativeAmount, {
          verifiedCost,
          workerDue: credit.due,
          deferred: { queue: drained.queue, pendingUsage: [], priceMismatchExcess },
        }),
        updatedAt: Date.now(),
      }, currentMeta);
    if (commitOutcome !== 'committed') {
      if (onlyIfDrained) return null;
      throw writeDropped(sellerPeerId);
    }
    if (!capped && metadataChanged) {
      this._metadata.set(sellerPeerId, currentMeta);
      this._commitWorkerCredit(sellerPeerId, credit.due);
      this._commitDeferredServiceAttribution(sellerPeerId, drained.queue, []);
    }

    return {
      channelId: session.sessionId,
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash,
      metadata: encodedMetadata,
      spendingAuthSig,
    };
  }

  private async _buildCloseChannelRequest(
    sellerPeerId: string,
    { includeAuth = true, maxCumulative }: { includeAuth?: boolean; maxCumulative?: bigint },
  ): Promise<CloseChannelRequestPayload> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    if (!includeAuth) {
      return { version: 1, channelId: session.sessionId };
    }
    const signed = await this._signSameAmountMetadataRefresh(sellerPeerId, {
      maxCumulative,
      onlyIfDrained: false,
    });
    if (!signed) {
      return { version: 1, channelId: session.sessionId };
    }

    return {
      version: 1,
      channelId: signed.channelId,
      cumulativeAmount: signed.cumulativeAmount,
      metadataHash: signed.metadataHash,
      metadata: signed.metadata,
      spendingAuthSig: signed.spendingAuthSig,
    };
  }

  /**
   * Whether `signature` is this buyer's ReserveAuth over these terms: the check
   * a seller makes before it reserves or tops up. Anything that does not parse
   * or verify is not a reserve.
   */
  isOwnReserveAuth(channelId: string, maxAmount: string, deadline: number, signature: string): boolean {
    try {
      const recovered = verifyTypedData(
        this._channelsDomain,
        RESERVE_AUTH_TYPES,
        { channelId, maxAmount: BigInt(maxAmount), deadline: BigInt(deadline) },
        signature,
      );
      return recovered.toLowerCase() === this._identity.wallet.address.toLowerCase();
    } catch {
      return false;
    }
  }

  /** The reserve ceiling `resendReserveAuth` would sign for this seller: what the seller's reserve() then locks. */
  replayReserveAmount(sellerPeerId: string): bigint {
    const replayAmount = this._initialReserveAmount.get(sellerPeerId)
      ?? this._currentReserveCeiling.get(sellerPeerId)
      ?? this._config.maxReserveAmountUsdc;
    return replayAmount > this._config.maxReserveAmountUsdc
      ? this._config.maxReserveAmountUsdc
      : replayAmount;
  }

  async resendReserveAuth(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<string> {
    const session = this.getActiveSession(sellerPeerId);
    const salt = this._reserveSalt.get(sellerPeerId);
    if (!session || !salt) {
      throw buyerFault(`[BuyerPayment] No replayable reserve for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    // Force a fresh AuthAck after replaying the reserve path.
    this._confirmedPeers.delete(sellerPeerId);

    const maxAmount = this.replayReserveAmount(sellerPeerId);
    const deadline = this._authDeadline();
    const reserveAuthSig = await this._signReserveAuth(session.sessionId, maxAmount, deadline);

    const pending: PendingReserveAuthorization = {
      signature: reserveAuthSig,
      salt,
      maxAmount,
      deadline,
      confirmedAmount: 0n,
    };
    const live = await this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, {
      initialReserveAmount: maxAmount.toString(),
    });
    if (!live) throw writeDropped(sellerPeerId);

    return session.sessionId;
  }

  /** Replay the latest unacknowledged initial reserve or top-up authorization. */
  async resendPendingReserveAuth(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<string> {
    const session = this.getActiveSession(sellerPeerId);
    const existing = this._pendingReserveAuth.get(sellerPeerId);
    if (!session || !existing) {
      throw new Error(`[BuyerPayment] No pending reserve for seller ${sellerPeerId.slice(0, 12)}...`);
    }

    // Replaying an initial reserve requires a fresh AuthAck. A top-up does not:
    // current sellers only acknowledge the initial/recovered channel, while
    // top-up confirmation comes from the authoritative on-chain read.
    if (existing.confirmedAmount === 0n) {
      this._confirmedPeers.delete(sellerPeerId);
    }
    let pending = existing;
    const now = Math.floor(Date.now() / 1000);
    if (pending.deadline <= now + 30) {
      const deadline = now + this._config.defaultAuthDurationSecs;
      const signature = await this._signReserveAuth(session.sessionId, pending.maxAmount, deadline);
      pending = { ...pending, signature, deadline };
    }

    if (!await this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux)) throw writeDropped(sellerPeerId);
    return session.sessionId;
  }

  /** Reconcile the locally usable ceiling with an authoritative on-chain read. */
  async reconcileReserveAmount(sellerPeerId: string, onChainAmount: bigint): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;

    const pending = this._pendingReserveAuth.get(sellerPeerId);
    // A channel's deposit only grows: a read below the deposit already
    // confirmed comes from an RPC behind the chain, not from the chain.
    const confirmed = BigInt(session.confirmedReserveAmount ?? '0');
    const deposit = onChainAmount > confirmed ? onChainAmount : confirmed;
    const applied = pending != null && deposit >= pending.maxAmount;
    // The chain is authoritative even when it is ahead of our latest locally
    // persisted authorization (for example after recovery on another device).
    // A pending top-up the read has not seen yet keeps the ceiling
    // topUpReserve gave it; the read only says what is confirmed so far.
    // Dropping the ceiling below it left the buyer unable to sign for work
    // already served past the old deposit, once the top-up had landed.
    const ceiling = this._getCeiling(sellerPeerId);
    this._currentReserveCeiling.set(sellerPeerId, pending != null && !applied && ceiling > deposit ? ceiling : deposit);
    if (applied) {
      this._pendingReserveAuth.delete(sellerPeerId);
      // An initial ReserveAuth can land on-chain immediately before the browser
      // crashes and lose its AuthAck. The authoritative channel read is an
      // equivalent confirmation and must reopen signing before the first
      // post-reload request is allowed through.
      if (pending.confirmedAmount === 0n) this._confirmedPeers.add(sellerPeerId);
    }

    const metadata = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    await this._commitAuthorization({
      ...session,
      reserveAuthPending: pending != null && !applied,
      confirmedReserveAmount: deposit.toString(),
      updatedAt: Date.now(),
    }, metadata);
  }

  private _reopenOverdraftWindowIfCollapsed(
    sellerPeerId: string,
    currentCumulative: bigint,
    maxSignable: bigint,
    context: 'extendCurrentSpendingAuth' | 'handleNeedAuth',
    targetCumulative?: bigint,
    verifiedCost = this._verifiedCost.get(sellerPeerId) ?? 0n,
  ): { maxSignable: bigint; verifiedCost: bigint; counted: Array<[string, DeliveredResponse]> } {
    // A catch-up 402 on a used-up overdraft window (the buyer has signed up to
    // `verified + maxPerRequest`) reopens it only for responses the buyer
    // received and priced and has not paid for yet: its open ledger records,
    // oldest first, each counted whole at the buyer's own price, until verified
    // cost reaches the seller's target or, if higher, what is already signed.
    // An attempt cut off is paid only through its NeedAuth. No tolerance applies
    // here, since the 402 names a total, not a response. Records not reached
    // stay owed. With nothing counted the window stays used up and nothing
    // more is signed. The records counted are returned for the caller to
    // settle in the ledger once it signs.
    //
    // SECURITY: the trust anchor here is the buyer's own ledger. Everything
    // added to verified cost comes from the buyer's own priced records; the
    // seller's target only decides how far down the list the buyer goes. The
    // last record counted may carry verified cost past that point by part of
    // its price.
    const counted: Array<[string, DeliveredResponse]> = [];
    if (maxSignable > currentCumulative) return { maxSignable, verifiedCost, counted };

    if (currentCumulative <= verifiedCost) return { maxSignable, verifiedCost, counted };

    const cap = targetCumulative != null && targetCumulative > currentCumulative ? targetCumulative : currentCumulative;
    let nextVerifiedCost = verifiedCost;
    for (const [requestId, record] of this._requestLedgers.get(sellerPeerId) ?? []) {
      if (nextVerifiedCost >= cap) break;
      if (record.costUsdc <= 0n || !this._ledgerRecordPayable(sellerPeerId, requestId, record)) continue;
      nextVerifiedCost += record.costUsdc;
      counted.push([requestId, record]);
    }
    if (counted.length === 0) return { maxSignable, verifiedCost, counted };
    const reopened = this._maxSignableForVerified(sellerPeerId, nextVerifiedCost);
    debugLog(
      `[BuyerPayment] ${context}: will advance verifiedCost ${verifiedCost} → ${nextVerifiedCost} ` +
      `for received responses to reopen the overdraft window for ${sellerPeerId.slice(0, 12)}...`,
    );
    return { maxSignable: reopened, verifiedCost: nextVerifiedCost, counted };
  }

  private _needsCeilingAdvance(requestedAmount: bigint, maxSignable: bigint, ceiling: bigint): boolean {
    return requestedAmount > maxSignable && maxSignable >= ceiling;
  }

  private _spendListener: BuyerSpendListener | null = null;

  /**
   * Observe per-request spend as it is signed. Used to attribute cost to the
   * caller's own unit of work (a tool conversation, say), which only the layer
   * that issued the request can know.
   */
  setSpendListener(listener: BuyerSpendListener | null): void {
    this._spendListener = listener;
  }

  private _reportSpend(event: BuyerSpendEvent): void {
    if (!this._spendListener) return;
    try {
      this._spendListener(event);
    } catch (err) {
      // Accounting is a bystander here — never let it break the payment path.
      debugWarn(`[BuyerPayment] spend listener threw: ${err instanceof Error ? err.message : err}`);
    }
  }

  private _cleanupRequestBillingCache(now = Date.now()): void {
    for (const [requestId, entry] of this._requestBillingEntries) {
      if (now - entry.createdAtMs > REQUEST_BILLING_TTL_MS) {
        this.clearRequestBilling(requestId);
      }
    }
  }

  private _trimRequestBillingCache(): void {
    while (this._requestBillingEntries.size > MAX_REQUEST_BILLING_ENTRIES) {
      const oldest = this._requestBillingEntries.keys().next().value;
      if (oldest === undefined) break;
      this.clearRequestBilling(oldest);
    }
  }

  private _clearRequestBillingForSeller(sellerPeerId: string): void {
    // A video paid from its own one-off channel outlives the session channel:
    // keep its job and in-flight retrieve so its delivery can still be signed.
    for (const [key, job] of this._videoJobs) {
      if (job.context.sellerPeerId === sellerPeerId && !job.oneOffChannelId) this._videoJobs.delete(key);
    }
    for (const [requestId, entry] of this._requestBillingEntries) {
      if (entry.context.sellerPeerId === sellerPeerId && !entry.oneOffChannelId) {
        this.clearRequestBilling(requestId);
      }
    }
  }

  private _persistServiceMetadata(sessionId: string, metadata: SpendingAuthMetadata): void {
    this._channelStore.replaceMetadataServiceTotals(sessionId, this._sanitizeMetadata(metadata).services);
  }

  private async _commitAuthorization(
    channel: StoredChannel,
    metadata: SpendingAuthMetadata,
  ): Promise<void> {
    const sanitized = this._sanitizeMetadata(metadata);
    const services = sanitized.services;
    const snapshot: StoredChannel = {
      ...channel,
      tokensDelivered: sanitized.cumulativeInputTokens.toString(),
      previousConsumption: sanitized.cumulativeOutputTokens.toString(),
      requestCount: Number(sanitized.cumulativeRequestCount),
      latestMetadata: channel.latestMetadata ?? encodeMetadata(sanitized),
    };
    if (this._channelStore.commitAuthorization) {
      await this._channelStore.commitAuthorization(snapshot, services);
      return;
    }
    this._channelStore.replaceMetadataServiceTotals(snapshot.sessionId, services);
    this._channelStore.upsertChannel(snapshot);
    await this._channelStore.flush?.();
  }

  /**
   * Durably persist a pending ReserveAuth, then transmit it and adopt the new
   * ceiling in memory. Shared by reserve replay, pending-reserve replay, and
   * reserve top-ups. The reserve fields go over the stored row, not `session`:
   * a SpendingAuth committed while the ReserveAuth was signed keeps its higher
   * cumulative, which is also the one sent. False, with nothing sent or
   * adopted, once the session is no longer live.
   */
  private async _commitAndSendReserveAuth(
    session: StoredChannel,
    sellerPeerId: string,
    pending: PendingReserveAuthorization,
    paymentMux: PaymentMux,
    options: { initialReserveAmount?: string } = {},
  ): Promise<boolean> {
    const current = this._isLive(session) ? this._channelStore.getChannel(session.sessionId) : null;
    if (!current) return false;
    const metadata = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    const encodedMetadata = encodeMetadata(metadata);
    await this._commitAuthorization({
      ...current,
      deadline: pending.deadline,
      latestBuyerSig: pending.signature,
      latestMetadata: encodedMetadata,
      reserveSalt: pending.salt,
      ...(options.initialReserveAmount !== undefined
        ? { initialReserveAmount: options.initialReserveAmount }
        : {}),
      reserveMaxAmount: pending.maxAmount.toString(),
      latestReserveAuthSig: pending.signature,
      latestReserveDeadline: pending.deadline,
      reserveAuthPending: true,
      confirmedReserveAmount: pending.confirmedAmount.toString(),
      updatedAt: Date.now(),
    }, metadata);
    if (!this._isLive(session)) return false;
    this._pendingReserveAuth.set(sellerPeerId, pending);

    paymentMux.sendSpendingAuth({
      channelId: session.sessionId,
      cumulativeAmount: current.authMax,
      metadataHash: computeMetadataHash(metadata),
      metadata: encodedMetadata,
      spendingAuthSig: pending.signature,
      reserveSalt: pending.salt,
      reserveMaxAmount: pending.maxAmount.toString(),
      reserveDeadline: pending.deadline,
    });
    this._currentReserveCeiling.set(sellerPeerId, pending.maxAmount);
    return true;
  }

  /** A dropped commit leaves the per-seller cumulative as it was; see `_commitLive`. */
  private async _commitUpdatedSpendingAuth(
    session: StoredChannel,
    sellerPeerId: string,
    cumulativeAmount: bigint,
    metadata: SpendingAuthMetadata,
    checkpoint?: SpendingAuthCheckpoint,
  ): Promise<SpendingAuthPayload | DroppedCommit> {
    const sanitizedMetadata = this._sanitizeMetadata(metadata);
    const spendingAuth = await this._signAndCommitSpendingAuth(
      session,
      cumulativeAmount,
      sanitizedMetadata,
      checkpoint,
    );
    if (typeof spendingAuth === 'string') return spendingAuth;

    this._cumulativeAmount.set(sellerPeerId, cumulativeAmount);
    return spendingAuth;
  }

  /**
   * Encode supplied checkpoint sections (`workerDue`, `deferred`) against one
   * shared `verifiedCost` and `cumulative`. Omitted sections remain absent from
   * the returned patch, while supplied sections preserve an encoder's `null`
   * result when clearing persisted state.
   */
  private _checkpointFields(
    peerId: string,
    cumulative: bigint,
    checkpoint?: SpendingAuthCheckpoint,
  ): Pick<StoredChannel, 'workerCreditDue' | 'deferredServiceAttribution'> {
    return {
      ...(checkpoint?.workerDue !== undefined
        ? {
            workerCreditDue: this._encodeWorkerCredit(
              peerId,
              { due: checkpoint.workerDue, verifiedCost: checkpoint.verifiedCost },
              cumulative,
            ),
          }
        : {}),
      ...(checkpoint?.deferred !== undefined
        ? {
            deferredServiceAttribution: encodeDeferredServiceAttribution(
              { ...checkpoint.deferred, verifiedCost: checkpoint.verifiedCost },
              cumulative,
            ),
          }
        : {}),
    };
  }

  /**
   * See `_commitLive` for a dropped commit. `checkpoint`, when supplied, stores
   * updated worker-credit and/or deferred-attribution state in the same write
   * as the authorization against one shared `verifiedCost`.
   */
  private async _signAndCommitSpendingAuth(
    channel: StoredChannel,
    cumulativeAmount: bigint,
    metadata: SpendingAuthMetadata,
    checkpoint?: SpendingAuthCheckpoint,
  ): Promise<SpendingAuthPayload | DroppedCommit> {
    const sanitizedMetadata = this._sanitizeMetadata(metadata);
    const metadataHash = computeMetadataHash(sanitizedMetadata);
    const encodedMetadata = encodeMetadata(sanitizedMetadata);
    const spendingAuthSig = await signSpendingAuth(this._signer, this._channelsDomain, {
      channelId: channel.sessionId,
      cumulativeAmount,
      metadataHash,
    });

    const outcome = await this._commitLive({
      ...channel,
      authMax: cumulativeAmount.toString(),
      latestBuyerSig: spendingAuthSig,
      latestSpendingAuthSig: spendingAuthSig,
      latestMetadata: encodedMetadata,
      ...this._checkpointFields(channel.peerId, cumulativeAmount, checkpoint),
      updatedAt: Date.now(),
    }, sanitizedMetadata);
    if (outcome !== 'committed') return outcome;

    return {
      channelId: channel.sessionId,
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash,
      metadata: encodedMetadata,
      spendingAuthSig,
    };
  }

  private async _topUpAfterSpendAuthBestEffort(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    context: 'extendCurrentSpendingAuth' | 'handleNeedAuth',
  ): Promise<void> {
    try {
      await this.topUpReserve(sellerPeerId, paymentMux);
    } catch (err) {
      debugWarn(`[BuyerPayment] ${context}: topUpReserve failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ── Spending Authorization ────────────────────────────────────

  /**
   * Sign and send an initial EIP-712 SpendingAuth to a seller.
   * The initial cumulativeAmount is set to the seller's minBudgetPerRequest.
   *
   * @param pricing Token pricing from the seller's 402 / peer metadata.
   * @param pricingMap Full pricing map (defaults + per-service) from peer metadata. If provided,
   *   merges with existing session pricing. The `pricing` arg is used as the service-specific
   *   override for the service that triggered the 402.
   */
  async authorizeSpending(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    minBudgetPerRequest: bigint,
    reserveAmountOrPricing?: bigint | ServicePricing,
    pricingArg?: ServicePricing,
    pricingMap?: SessionPricingMap,
    metadataArg?: PeerMetadata,
  ): Promise<string> {
    const terms = await this._newChannelTerms(sellerPeerId, metadataArg);
    const reserveAmount = typeof reserveAmountOrPricing === 'bigint'
      ? reserveAmountOrPricing
      : this._config.maxReserveAmountUsdc;
    const pricing = typeof reserveAmountOrPricing === 'bigint'
      ? pricingArg
      : reserveAmountOrPricing;

    // Budget validation: reject if seller demands more than buyer's overdraft limit
    if (minBudgetPerRequest > this._config.maxPerRequestUsdc) {
      debugWarn(
        `[BuyerPayment] Seller ${sellerPeerId.slice(0, 12)}... minBudgetPerRequest=${minBudgetPerRequest} exceeds maxPerRequestUsdc=${this._config.maxPerRequestUsdc} — not authorizing`,
      );
      return '';
    }

    // Clear confirmation state so we wait for a fresh AuthAck on the new session
    this.clearLockConfirmation(sellerPeerId);

    // Store full pricing map (defaults + per-service/provider overrides).
    // Live 402 token quotes are accepted only when at or below announced rates:
    // route-scoped quotes bind strictly to that provider + service, and the
    // unbound defaults merge is clamped to at most the announced defaults.
    this._liveTokenQuotes.delete(sellerPeerId);
    const incomingTimestamp = metadataTimestampOf(metadataArg);
    const installedSnapshot = this._acceptedDiscoverySnapshots.get(sellerPeerId);
    const installedTimestamp = installedSnapshot?.metadataTimestamp ?? null;
    const preserveInstalledMetadata = isOlderMetadataTimestamp(incomingTimestamp, installedTimestamp);
    const effectiveTimestamp = preserveInstalledMetadata ? installedTimestamp : incomingTimestamp;
    if (pricingMap) {
      const installedAnnounced = preserveInstalledMetadata
        ? installedSnapshot?.pricingMap
        : undefined;
      const announcedMap = cloneSessionPricingMap(installedAnnounced ?? pricingMap);
      const liveQuote = pricingMap.liveQuote;
      const liveQuoteCeiling = liveQuote
        ? (preserveInstalledMetadata
          ? announcedPricingFor(announcedMap, liveQuote.provider, liveQuote.service)
          : (liveQuote.announcedSnapshot ?? announcedPricingFor(announcedMap, liveQuote.provider, liveQuote.service)))
        : null;
      const validLiveQuote = liveQuote
        && liveQuoteCeiling
        && isPricingWithinCeiling(liveQuote.pricing, liveQuoteCeiling)
        && !sameEffectiveServicePricing(liveQuote.pricing, liveQuoteCeiling)
        ? liveQuote
        : undefined;
      const defaults = (!validLiveQuote && pricing)
        ? clampPricingToCeiling({ ...announcedMap.defaults, ...pricing }, announcedMap.defaults)
        : announcedMap.defaults;
      this._sessionPricing.set(sellerPeerId, {
        ...announcedMap,
        defaults,
      });
      const unitBilledServices = preserveInstalledMetadata && installedSnapshot
        ? new Set(installedSnapshot.unitBilledServices)
        : collectUnitBilledServices(pricingMap, metadataArg);
      const unitModels = preserveInstalledMetadata && installedSnapshot
        ? cloneAcceptedUnitModels(installedSnapshot.unitModels)
        : collectAcceptedUnitModels(metadataArg);
      this._acceptedDiscoverySnapshots.set(sellerPeerId, {
        pricingMap: cloneSessionPricingMap(announcedMap),
        unitBilledServices: new Set(unitBilledServices),
        unitModels,
        metadataTimestamp: effectiveTimestamp,
      });
      if (unitBilledServices.size > 0) {
        this._sessionUnitBilledServices.set(sellerPeerId, unitBilledServices);
      } else {
        this._sessionUnitBilledServices.delete(sellerPeerId);
      }
      if (validLiveQuote) {
        this._liveTokenQuotes.set(sellerPeerId, {
          ...(validLiveQuote.provider ? { provider: normalizeProvider(validLiveQuote.provider) } : {}),
          service: validLiveQuote.service,
          pricing: { ...validLiveQuote.pricing },
          metadataTimestamp: preserveInstalledMetadata ? effectiveTimestamp : validLiveQuote.metadataTimestamp,
          announcedSnapshot: liveQuoteCeiling ? { ...liveQuoteCeiling } : null,
        });
      }
    } else if (pricing) {
      // Legacy: single pricing, store as defaults
      const existing = this._sessionPricing.get(sellerPeerId);
      this._sessionPricing.set(sellerPeerId, {
        defaults: { ...pricing },
        services: existing?.services ? cloneServicePricingRecord(existing.services) : {},
        ...(existing?.providerDefaults ? { providerDefaults: cloneServicePricingRecord(existing.providerDefaults) } : {}),
        ...(existing?.providerServices ? { providerServices: cloneProviderServices(existing.providerServices) } : {}),
      });
      this._acceptedDiscoverySnapshots.delete(sellerPeerId);
      const unitBilledServices = collectUnitBilledServices(undefined, metadataArg);
      if (unitBilledServices.size > 0) {
        this._sessionUnitBilledServices.set(sellerPeerId, unitBilledServices);
      } else {
        this._sessionUnitBilledServices.delete(sellerPeerId);
      }
    } else {
      const unitBilledServices = preserveInstalledMetadata && installedSnapshot
        ? new Set(installedSnapshot.unitBilledServices)
        : collectUnitBilledServices(undefined, metadataArg);
      if (unitBilledServices.size > 0) {
        this._sessionUnitBilledServices.set(sellerPeerId, unitBilledServices);
      } else {
        this._sessionUnitBilledServices.delete(sellerPeerId);
      }
    }

    const { channelId, salt, deadline } = terms;
    debugLog(`[BuyerPayment] authorizeSpending: channel=${channelId.slice(0, 18)}... seller=${sellerPeerId.slice(0, 12)}... amount=${minBudgetPerRequest}`);

    const maxAmount = reserveAmount;
    const reserveAuthSig = await this._signReserveAuth(channelId, maxAmount, deadline);
    const initialMetadata = this._sanitizeMetadata({ ...ZERO_METADATA });

    this._cumulativeAmount.set(sellerPeerId, 0n);
    this._metadata.set(sellerPeerId, initialMetadata);
    this._verifiedCost.set(sellerPeerId, 0n);
    this._dropRequestRecords(sellerPeerId);
    this._currentReserveCeiling.set(sellerPeerId, 0n);
    this._initialReserveAmount.set(sellerPeerId, maxAmount);
    this._reserveSalt.set(sellerPeerId, salt);
    this._pendingReserveAuth.set(sellerPeerId, {
      signature: reserveAuthSig,
      salt,
      maxAmount,
      deadline,
      confirmedAmount: 0n,
    });

    await this._commitAuthorization(this._newBuyerChannel(terms, maxAmount, reserveAuthSig, initialMetadata), initialMetadata);
    this._sendOpeningReserveAuth(paymentMux, terms, maxAmount, reserveAuthSig, initialMetadata);
    this._currentReserveCeiling.set(sellerPeerId, maxAmount);

    return channelId;
  }

  private async _newChannelTerms(sellerPeerId: string, metadata?: PeerMetadata): Promise<NewChannelTerms> {
    const sellerEvmAddr = this._sellerAddressResolver
      ? await this._sellerAddressResolver.resolveSellerAddress(sellerPeerId as PeerId, metadata)
      : peerIdToAddress(sellerPeerId);
    const buyerEvmAddr = this._identity.wallet.address;
    const salt = hexlify(randomBytes(32));
    return {
      sellerPeerId,
      sellerEvmAddr,
      buyerEvmAddr,
      salt,
      channelId: computeChannelId(buyerEvmAddr, sellerEvmAddr, salt),
      deadline: this._authDeadline(),
    };
  }

  private _newBuyerChannel(
    terms: NewChannelTerms,
    openingReserve: bigint,
    openingReserveSig: string,
    metadata: SpendingAuthMetadata,
    overrides: Partial<StoredChannel> = {},
  ): StoredChannel {
    const existingActive = overrides.channelKind === CHANNEL_KIND.ONE_OFF
      ? null
      : this.getActiveSession(terms.sellerPeerId);
    const rawNow = Date.now();
    // Ensure a replacement channel opened while the prior channel stays ACTIVE
    // until confirmation always sorts strictly newer in store queries.
    const now = existingActive && rawNow <= existingActive.createdAt
      ? existingActive.createdAt + 1
      : rawNow;
    return {
      sessionId: terms.channelId,
      peerId: terms.sellerPeerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: terms.sellerEvmAddr,
      buyerEvmAddr: terms.buyerEvmAddr,
      nonce: 0,
      authMax: '0',
      deadline: terms.deadline,
      previousSessionId: '0x' + '0'.repeat(64),
      previousConsumption: '0',
      tokensDelivered: '0',
      requestCount: 0,
      reservedAt: now,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: openingReserveSig,
      latestSpendingAuthSig: null,
      latestMetadata: encodeMetadata(metadata),
      reserveSalt: terms.salt,
      initialReserveAmount: openingReserve.toString(),
      reserveMaxAmount: openingReserve.toString(),
      latestReserveAuthSig: openingReserveSig,
      latestReserveDeadline: terms.deadline,
      reserveAuthPending: true,
      confirmedReserveAmount: '0',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  private _sendOpeningReserveAuth(
    paymentMux: PaymentMux,
    terms: NewChannelTerms,
    openingReserve: bigint,
    openingReserveSig: string,
    metadata: SpendingAuthMetadata,
    extra: Partial<SpendingAuthPayload> = {},
  ): void {
    paymentMux.sendSpendingAuth({
      channelId: terms.channelId,
      cumulativeAmount: '0',
      metadataHash: ZERO_METADATA_HASH,
      metadata: encodeMetadata(metadata),
      spendingAuthSig: openingReserveSig,
      reserveSalt: terms.salt,
      reserveMaxAmount: openingReserve.toString(),
      reserveDeadline: terms.deadline,
      ...extra,
    });
  }

  /** Sign the threshold SpendingAuth and the final ReserveAuth that let the seller run topUp() right after reserve(). */
  private async _signReserveBatch(
    channelId: string,
    cumulativeAmount: bigint,
    metadata: SpendingAuthMetadata,
    maxAmount: bigint,
    deadline: number,
  ): Promise<NonNullable<SpendingAuthPayload['reserveBatch']>> {
    const metadataHash = computeMetadataHash(metadata);
    const spendingAuthSig = await signSpendingAuth(this._signer, this._channelsDomain, { channelId, cumulativeAmount, metadataHash });
    return {
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash,
      metadata: encodeMetadata(metadata),
      spendingAuthSig,
      maxAmount: maxAmount.toString(),
      deadline,
      reserveAuthSig: await this._signReserveAuth(channelId, maxAmount, deadline),
    };
  }

  private _authDeadline(): number {
    return Math.floor(Date.now() / 1000) + this._config.defaultAuthDurationSecs;
  }

  private _signReserveAuth(channelId: string, maxAmount: bigint, deadline: number): Promise<string> {
    return signReserveAuth(this._signer, this._channelsDomain, { channelId, maxAmount, deadline: BigInt(deadline) });
  }

  /** Report a unit-billed charge that carries no token usage. */
  private _reportUnitSpend(sellerPeerId: string, requestId: string | null, amount: bigint): void {
    this._reportSpend({
      sellerPeerId,
      requestId,
      amountUsdc: amount.toString(),
      inputTokens: '0',
      cachedInputTokens: '0',
      outputTokens: '0',
      outputImages: '0',
    });
  }

  // ── AuthAck handler ───────────────────────────────────────────

  async handleAuthAck(sellerPeerId: string, payload: AuthAckPayload): Promise<void> {
    const oneOff = this._oneOffChannels.get(payload.channelId);
    if (oneOff) {
      if (oneOff.sellerPeerId !== sellerPeerId) return;
      await this._confirmOneOffChannel(payload.channelId, oneOff);
      return;
    }
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      debugWarn(`[BuyerPayment] AuthAck for unknown seller: ${sellerPeerId.slice(0, 12)}...`);
      return;
    }
    if (session.sessionId !== payload.channelId) {
      debugWarn(`[BuyerPayment] AuthAck channel mismatch: expected=${session.sessionId.slice(0, 18)}... got=${payload.channelId.slice(0, 18)}...`);
      return;
    }

    this._confirmedPeers.add(sellerPeerId);
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    // Existing sellers acknowledge initial reserve/recovery, but top-ups have
    // no dedicated acknowledgement. Top-ups remain pending until an on-chain
    // session read observes their ceiling.
    if (pending?.confirmedAmount === 0n) {
      this._currentReserveCeiling.set(sellerPeerId, pending.maxAmount);
      this._pendingReserveAuth.delete(sellerPeerId);
      const metadata = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
      await this._commitAuthorization({
        ...session,
        reserveAuthPending: false,
        confirmedReserveAmount: pending.maxAmount.toString(),
        updatedAt: Date.now(),
      }, metadata);
    }
    debugLog(`[BuyerPayment] AuthAck confirmed: channel=${session.sessionId.slice(0, 18)}...`);
  }

  // ── Buyer-side cost verification ──────────────────────────────

  /**
   * Estimate tokens and cost from response content without updating state,
   * and whether the estimate meets a positive rate even if its cost rounds to
   * zero. Null when the buyer has no pricing for the seller.
   */
  private _estimateResponseCost(
    sellerPeerId: string,
    inputBytes: Uint8Array,
    outputBytes: Uint8Array,
    service?: string,
  ): { cost: bigint; inputTokens: number; outputTokens: number; priced: boolean } | null {
    const pricing = this.getSessionPricing(sellerPeerId, service);
    if (!pricing) return null;
    const estimate = estimateCostFromBytes(inputBytes, outputBytes, pricing);
    return { ...estimate, priced: hasPricedTokens(estimate.inputTokens, estimate.outputTokens, pricing) };
  }

  /**
   * Accumulate a cost estimate into verifiedCost.
   */
  private _accumulateVerifiedCost(
    sellerPeerId: string,
    estimate: { cost: bigint; inputTokens: number; outputTokens: number },
  ): bigint {
    const prev = this._verifiedCost.get(sellerPeerId) ?? 0n;
    const newVerified = prev + estimate.cost;
    this._verifiedCost.set(sellerPeerId, newVerified);
    return newVerified;
  }

  /**
   * Record response content and update the buyer's verified cost.
   * Call this after receiving each response from the seller.
   *
   * NOTE: Do not call this AND signPerRequestAuth for the same response —
   * signPerRequestAuth already updates verifiedCost internally.
   *
   * @returns The updated verified cost and estimated tokens, or null if no pricing is available.
   */
  recordResponseBytes(
    sellerPeerId: string,
    inputBytes: Uint8Array,
    outputBytes: Uint8Array,
  ): { verifiedCost: bigint; inputTokens: number; outputTokens: number } | null {
    const estimate = this._estimateResponseCost(sellerPeerId, inputBytes, outputBytes);
    if (!estimate) return null;

    const newVerified = this._accumulateVerifiedCost(sellerPeerId, estimate);

    const inSize = inputBytes.length;
    const outSize = outputBytes.length;
    debugLog(
      `[BuyerPayment] recordResponseBytes: seller=${sellerPeerId.slice(0, 12)}... ` +
      `in=${inSize}B→${estimate.inputTokens}tok out=${outSize}B→${estimate.outputTokens}tok ` +
      `requestCost=${estimate.cost} verifiedCost=${newVerified}`,
    );

    return { verifiedCost: newVerified, inputTokens: estimate.inputTokens, outputTokens: estimate.outputTokens };
  }

  // ── Per-request authorization (overdraft model) ─────────────

  /**
   * Compute the max signable cumulative amount based on the overdraft model:
   * maxSignable = verifiedCost + maxPerRequestUsdc, capped at reserve ceiling.
   */
  private _maxSignable(sellerPeerId: string): bigint {
    const verified = this._verifiedCost.get(sellerPeerId) ?? 0n;
    return this._maxSignableForVerified(sellerPeerId, verified);
  }

  private _maxSignableForVerified(sellerPeerId: string, verified: bigint): bigint {
    const ceiling = this._getCeiling(sellerPeerId);
    const maxSignable = verified + this._config.maxPerRequestUsdc;
    return maxSignable < ceiling ? maxSignable : ceiling;
  }

  /** Check whether the channel has reached its absolute remaining-headroom threshold. */
  private _needsTopUp(sellerPeerId: string): boolean {
    const ceiling = this._getCeiling(sellerPeerId);
    const current = this._cumulativeAmount.get(sellerPeerId) ?? 0n;
    const initialReserve = this._initialReserveAmount.get(sellerPeerId)
      ?? this._config.maxReserveAmountUsdc;
    const fixedThreshold = ceiling <= initialReserve
      ? initialReserve * INITIAL_TOPUP_HEADROOM_PERCENT / PERCENT_DENOMINATOR
      : SUBSEQUENT_TOPUP_HEADROOM_USDC;
    const loadThreshold = this._inFlightHeadroom(sellerPeerId);
    const threshold = loadThreshold > fixedThreshold ? loadThreshold : fixedThreshold;
    const remaining = ceiling > current ? ceiling - current : 0n;
    return remaining <= threshold;
  }

  setChannelDepositReader(reader: (channelId: string) => Promise<bigint>): void {
    this._readChannelDeposit = reader;
  }

  /**
   * Whether this seller has a paid request running or a reserve top-up queued
   * or running. The channel reconcile pass leaves such a seller's session alone.
   */
  hasPaymentInFlight(sellerPeerId: string): boolean {
    return (this._inFlightPaidRequests.get(sellerPeerId) ?? 0) > 0 || (this._topUpsQueued.get(sellerPeerId) ?? 0) > 0;
  }

  /** Count a paid request to this seller as in flight until endPaidRequest. */
  beginPaidRequest(sellerPeerId: string): void {
    this._inFlightPaidRequests.set(sellerPeerId, (this._inFlightPaidRequests.get(sellerPeerId) ?? 0) + 1);
  }

  /**
   * The attempt is over. Record what arrived (recordDeliveredResponse) before
   * this: an attempt that ends with nothing recorded owes nothing when the
   * seller `answered` it (an error answer, a 402 the buyer retries). When it
   * did not, the attempt was cut off with nothing the buyer can price: the
   * seller may still bill it, and only the overdraft window pays for that.
   * `sent` says the attempt reached the wire: only a video create that was
   * sent and got no answer may have been accepted (and its fee taken).
   */
  endPaidRequest(sellerPeerId: string, requestId?: string, answered = false, sent = false): void {
    if (requestId && !answered && !this._requestLedgers.get(sellerPeerId)?.has(requestId)) {
      this.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 0n, cutOff: true });
    }
    if (requestId && !answered && sent) this._oneOffCreateUnanswered(sellerPeerId, requestId);
    const remaining = (this._inFlightPaidRequests.get(sellerPeerId) ?? 0) - 1;
    if (remaining > 0) this._inFlightPaidRequests.set(sellerPeerId, remaining);
    else this._inFlightPaidRequests.delete(sellerPeerId);
  }

  /**
   * The buyer received `sellerPeerId`'s response to paid request `requestId`
   * and priced it itself, or cut the attempt off (`cutOff`). The seller may
   * charge for it once, up to that cost, on the channel live now (the ledger
   * is dropped when a channel starts or ends).
   */
  recordDeliveredResponse(sellerPeerId: string, requestId: string, delivered: DeliveredResponse): void {
    let ledger = this._requestLedgers.get(sellerPeerId);
    if (!ledger) this._requestLedgers.set(sellerPeerId, ledger = new Map());
    // Bounded like request billing: forgetting a request only ever pays the seller less.
    // A verified worker answer not yet counted is kept, since forgetting it would
    // also lose its worker's credit; those are bounded by the delivery tracker,
    // which refuses new worker requests to a seller with too many unpaid.
    if (ledger.size >= MAX_REQUEST_BILLING_ENTRIES && !ledger.has(requestId)) {
      for (const [id, record] of ledger) {
        if (record.cutOff || record.costUsdc <= 0n || !this._workerDeliveries.verifiedWorker(id, sellerPeerId)) {
          ledger.delete(id);
          break;
        }
      }
    }
    // A worker request evicted unpaid is never paid: its late answer owes nothing.
    ledger.set(
      requestId,
      this._workerDeliveries.isForgotten(sellerPeerId, requestId)
        ? { ...delivered, costUsdc: 0n, pricedParts: undefined, pricedZero: undefined }
        : { ...delivered },
    );
    this._priceFromWorkerUsage(sellerPeerId, requestId);
  }

  /**
   * How much of the current ceiling is a top-up not yet locked on-chain. A
   * landed top-up the buyer has not heard about is reconciled first, so it is
   * not counted against the available balance twice. Without a chain read,
   * the whole pending increase counts. Null when the channel was replaced
   * during the read.
   */
  private async _outstandingTopUp(sellerPeerId: string, channelId: string, ceiling: bigint): Promise<bigint | null> {
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    if (!pending || pending.confirmedAmount <= 0n || ceiling <= pending.confirmedAmount) return 0n;
    let locked = pending.confirmedAmount;
    if (this._readChannelDeposit) {
      try {
        const deposit = await this._readChannelDeposit(channelId);
        // Only act on the read if nothing replaced the channel or the authorization meanwhile.
        if (this.getActiveSession(sellerPeerId)?.sessionId !== channelId) return null;
        if (this._pendingReserveAuth.get(sellerPeerId) !== pending) {
          return this._outstandingTopUp(sellerPeerId, channelId, this._getCeiling(sellerPeerId));
        }
        if (deposit >= pending.maxAmount) {
          await this.reconcileReserveAmount(sellerPeerId, deposit);
          return 0n;
        }
        if (deposit > locked) locked = deposit;
      } catch (err) {
        debugWarn(`[BuyerPayment] topUpReserve: could not read the channel deposit: ${err instanceof Error ? err.message : err}`);
      }
    }
    return ceiling > locked ? ceiling - locked : 0n;
  }

  /**
   * Headroom the paid requests in flight to this seller need: their count
   * times the channel's average verified cost per request, doubled. Zero until
   * the channel has served a request, so a fresh channel keeps the fixed rules.
   */
  private _inFlightHeadroom(sellerPeerId: string): bigint {
    const inFlight = BigInt(this._inFlightPaidRequests.get(sellerPeerId) ?? 0);
    const requests = this._metadata.get(sellerPeerId)?.cumulativeRequestCount ?? 0n;
    if (inFlight <= 0n || requests <= 0n) return 0n;
    const averageCost = (this._verifiedCost.get(sellerPeerId) ?? 0n) / requests;
    return inFlight * averageCost * IN_FLIGHT_HEADROOM_FACTOR;
  }

  /**
   * Sign an updated SpendingAuth after receiving a response.
   *
   * The buyer uses the seller's claimed cost to advance the cumulative amount,
   * but validates it against the buyer's own cost of the response: priced from
   * the token counts passed in, or from a raw byte count when none are. A count
   * passed as `0n` is a reported count: when the buyer has pricing for the
   * seller, it prices to zero and never falls back to the byte count. For a
   * claim without a request ID, when local pricing is available, the cap comes
   * from `maxAcceptableClaim`: the estimate multiplied by the applicable
   * tolerance and rounded up, plus its rounding allowance. An estimate that met
   * a positive rate but rounds to zero (`pricedBeforeRounding`) still allows one
   * base unit; free or empty usage allows nothing. With a request ID, this
   * signing path uses the recorded response costs instead.
   * The cumulative is also capped at the overdraft limit
   * (verifiedCost + maxPerRequestUsdc) and the reserve ceiling.
   *
   * @param sellerPeerId Seller peer ID.
   * @param responseStats Byte counts from the last response and seller's claimed cost.
   * @returns The signed payload and whether a reserve top-up is needed.
   */
  signPerRequestAuth(
    sellerPeerId: string,
    responseStats: PerRequestResponseStats,
  ): Promise<PerRequestAuthResult> {
    return this._withSellerLock(sellerPeerId, () => this._signPerRequestAuth(sellerPeerId, responseStats));
  }

  /**
   * Estimate tokens and USDC cost for a `signPerRequestAuth` call across its
   * three pricing branches (hybrid unit+token, reported token counts, or raw
   * byte fallback), returning only the pricing facts the signer uses.
   */
  private _estimatePerRequestUsage(
    sellerPeerId: string,
    responseStats: PerRequestResponseStats,
    requestBilling: BuyerRequestBillingEntry | undefined,
    workerUsage: WorkerUsage | undefined,
  ): {
    tokens: { input: bigint; cached: bigint; output: bigint };
    costUsdc: bigint;
    hasLocalPrice: boolean;
    pricedBeforeRounding: boolean;
    byteCountFallback: boolean;
  } {
    const reportedTokens = {
      input: responseStats.reportedInputTokens ?? 0n,
      cached: responseStats.reportedCachedInputTokens ?? 0n,
      output: responseStats.reportedOutputTokens ?? 0n,
    };
    const priceTokens = (pricing: ServicePricing | null | undefined): PricedUsage | null => (
      pricing
        ? priceUsageUsdc({
          inputTokens: reportedTokens.input,
          cachedInputTokens: reportedTokens.cached,
          outputTokens: reportedTokens.output,
        }, pricing)
        : null
    );
    const invalidTokenEstimate = (reason: string) => {
      debugWarn(`[BuyerPayment] Ignoring invalid/overflowing token pricing (${reason}) in signPerRequestAuth`);
      return {
        tokens: reportedTokens,
        costUsdc: 0n,
        hasLocalPrice: true,
        pricedBeforeRounding: false,
        byteCountFallback: false,
      };
    };
    const unitBillingModel = requestBilling?.unitModel;
    if (responseStats.unitUsage && unitBillingModel && requestBilling) {
      // Hybrid image path: token cost is still computed from the token
      // counts; unit billing only validates non-token unit cost.
      const pricing = requestBilling.tokenPricing ?? this.getSessionPricing(sellerPeerId, responseStats.service, requestBilling.context.provider);
      const tokenPrice = priceTokens(pricing);
      if (tokenPrice && !tokenPrice.valid) {
        return invalidTokenEstimate(tokenPrice.reason);
      }
      const tokenCost = tokenPrice?.costUsdc ?? 0n;
      const tokenPriced = tokenPrice?.priced ?? false;
      const { costUsdc: unitCost, priced: unitPriced } = evaluateUnitBillingDetails(
        unitBillingModel,
        requestBilling.context,
        responseStats.unitUsage,
      );
      const costUsdc = tokenCost + unitCost;
      debugLog(
        `[BuyerPayment] Hybrid billing-estimated cost=${costUsdc} service=${responseStats.service ?? 'unknown'}`,
      );
      return {
        tokens: reportedTokens,
        costUsdc,
        hasLocalPrice: true,
        pricedBeforeRounding: tokenPriced || unitPriced,
        byteCountFallback: false,
      };
    }

    // Prefer reported token counts (from seller headers or buyer's parsed response usage)
    // over byte-based estimation. Byte estimation inflates tokens due to JSON/SSE overhead.
    // Any reported count is the count, even when it is zero: when the buyer has
    // pricing for the seller, explicit zero counts price to zero and never fall
    // back to the bytes. So does a worker's authenticated usage, and a
    // seller-claimed cost of 0 is authoritative too. Only a call that omits
    // every count estimates from bytes.
    const hasReportedTokens = workerUsage != null
      || responseStats.reportedInputTokens != null
      || responseStats.reportedOutputTokens != null
      || responseStats.reportedCachedInputTokens != null
      || (responseStats.sellerClaimedCost != null && responseStats.sellerClaimedCost === 0n);

    if (hasReportedTokens) {
      // Compute cost from reported tokens using service-specific pricing
      // (a worker's at the request's own pricing, as NeedAuth checks it).
      const pricing = (workerUsage ? requestBilling?.tokenPricing : undefined)
        ?? this.getSessionPricing(sellerPeerId, responseStats.service, requestBilling?.context.provider);
      const localPrice = priceTokens(pricing);
      if (localPrice && !localPrice.valid) {
        return invalidTokenEstimate(localPrice.reason);
      }
      // Without local pricing (e.g. after buyer restart before session pricing is restored),
      // use seller's claimed cost for verifiedCost accumulation so _maxSignable can grow.
      // The seller's claim is still validated against tolerance below (and bounded by the reserve ceiling).
      const costUsdc = localPrice !== null
        ? localPrice.costUsdc
        : (responseStats.sellerClaimedCost != null && responseStats.sellerClaimedCost > 0n
          ? responseStats.sellerClaimedCost
          : 0n);
      debugLog(
        `[BuyerPayment] Using reported tokens: in=${reportedTokens.input} cached=${reportedTokens.cached} out=${reportedTokens.output} cost=${costUsdc}`,
      );
      return {
        tokens: reportedTokens,
        costUsdc,
        hasLocalPrice: localPrice !== null,
        pricedBeforeRounding: localPrice?.priced ?? false,
        byteCountFallback: false,
      };
    }

    // Fall back to byte-based estimation
    const estimate = this._estimateResponseCost(sellerPeerId, responseStats.inputBytes, responseStats.outputBytes, responseStats.service);
    const tokens = {
      input: estimate ? BigInt(estimate.inputTokens) : 0n,
      cached: 0n,
      output: estimate ? BigInt(estimate.outputTokens) : 0n,
    };
    const costUsdc = estimate?.cost ?? 0n;
    debugLog(
      `[BuyerPayment] Byte-estimated tokens (no reported): in=${tokens.input} out=${tokens.output} cost=${costUsdc}`,
    );
    return {
      tokens,
      costUsdc,
      hasLocalPrice: estimate !== null,
      pricedBeforeRounding: estimate?.priced ?? false,
      byteCountFallback: true,
    };
  }

  private async _signPerRequestAuth(
    sellerPeerId: string,
    stats: PerRequestResponseStats,
  ): Promise<PerRequestAuthResult> {
    const workerDelivery = this._workerDeliveries.get(sellerPeerId, stats.requestId);
    if (
      this._workerDeliveries.isForgotten(sellerPeerId, stats.requestId)
      || this._workerDeliveries.isUntrackedPoolSellerClaim(sellerPeerId, stats.requestId, workerDelivery)
      || (workerDelivery && (workerDelivery.state !== 'verified' || !workerDelivery.usage))
    ) {
      throw buyerFault(
        `[BuyerPayment] Request ${stats.requestId} to a colony-pool worker has no verified answer to pay for`,
        'buyer-session-state',
      );
    }
    if (workerDelivery?.free) {
      throw buyerFault(
        `[BuyerPayment] Request ${stats.requestId} to a colony-pool worker was sent free: its answer owes nothing`,
        'buyer-session-state',
      );
    }
    // A colony-pool request is priced from the usage the worker authenticated, not reported counts.
    const responseStats: PerRequestResponseStats = workerDelivery?.usage
      ? {
        ...stats,
        reportedInputTokens: workerDelivery.usage.inputTokens,
        reportedCachedInputTokens: workerDelivery.usage.cachedInputTokens,
        reportedOutputTokens: workerDelivery.usage.outputTokens,
      }
      : stats;
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(
        `[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}... — call authorizeSpending() first`,
        'buyer-session-state',
      );
    }

    const requestBilling = responseStats.requestId != null
      ? this.getRequestBilling(responseStats.requestId)
      : undefined;
    const estimate = this._estimatePerRequestUsage(sellerPeerId, responseStats, requestBilling, workerDelivery?.usage);
    let estimatedInputTokens = estimate.tokens.input;
    let estimatedCachedInputTokens = estimate.tokens.cached;
    let estimatedOutputTokens = estimate.tokens.output;
    const buyerEstimatedRequestCost = estimate.costUsdc;

    // Image attribution (metadata/stats only — never cost). The count is the
    // buyer's own observation of the delivered response, so it survives a
    // headroom NeedAuth having already consumed the request-billing entry.
    const estimatedOutputImages = countUnits(responseStats.unitUsage, 'output_images');
    const estimatedVideoGenerations = countUnits(responseStats.unitUsage, 'video_generations');
    const estimatedVideoSeconds = countUnits(responseStats.unitUsage, 'video_seconds');
    const estimatedInputCharacters = countUnits(responseStats.unitUsage, 'input_characters');
    if (estimatedOutputImages > 0n) {
      if (estimate.byteCountFallback) {
        // Byte estimates of an image response are base64 noise, not tokens.
        estimatedOutputTokens = 0n;
        estimatedInputTokens = 0n;
        estimatedCachedInputTokens = 0n;
      }
      estimatedOutputTokens += estimatedOutputImages * OUTPUT_IMAGE_TOKEN_EQUIVALENT;
      if (estimatedInputTokens <= 0n) {
        estimatedInputTokens = BigInt(imagePromptTokens(requestBilling));
      }
    }

    // Determine the accepted cost for this request:
    // A claim within rounding (and the tolerance) of the buyer's own estimate is
    // accepted as it is, so the buyer never underpays by a rounding difference.
    // Only a claim above that is capped.
    const claim = responseStats.sellerClaimedCost ?? 0n;
    let acceptedCost = claim > 0n ? claim : buyerEstimatedRequestCost;
    if (claim > 0n && (estimate.hasLocalPrice || estimate.costUsdc > 0n)) {
      const tolerance = this._costToleranceFor(requestBilling, estimate.byteCountFallback);
      const maxAcceptable = maxAcceptableClaim(buyerEstimatedRequestCost, tolerance, {
        pricedBeforeRounding: estimate.pricedBeforeRounding,
      });
      if (claim > maxAcceptable) {
        debugWarn(
          `[BuyerPayment] Seller claimed ${claim} exceeds ${tolerance}x buyer estimate ${buyerEstimatedRequestCost} (max ${maxAcceptable}) — capping at ${maxAcceptable}`,
        );
        acceptedCost = maxAcceptable;
      }
    }
    // If cost is 0, the cumulative amount stays the same — no spending auth needed
    // but we still sign one to keep the seller's session alive.

    // A response with a request ID is owed only while the ledger holds it: with
    // no open record it was counted already or nothing is owed for it. What is
    // owed is every response the buyer received whose cost frame never
    // arrived, each at the buyer's own cost; an attempt the buyer cut off is
    // paid only through its NeedAuth. A response with no request ID cannot be
    // recorded, and is paid as reported.
    const ledger = this._requestLedgers.get(sellerPeerId);
    const counted = [...ledger ?? []].filter(([requestId, record]) => this._ledgerRecordPayable(sellerPeerId, requestId, record));
    const alreadyCounted = responseStats.requestId != null && !counted.some(([requestId]) => requestId === responseStats.requestId);
    const reportedCost = responseStats.requestId != null ? 0n : acceptedCost;
    acceptedCost = reportedCost;
    for (const [, record] of counted) acceptedCost += record.costUsdc;

    // Sign up to the verified cost once these are counted. A cost a NeedAuth
    // counted but could not sign (reserve ceiling, pending top-up) is signed
    // here; what a seller prompt or a 402 retry already signed past verified
    // cost is not signed again.
    // maxSignable already caps at reserve ceiling, so one cap is sufficient
    const prevAmount = this._cumulativeAmount.get(sellerPeerId) ?? 0n;
    const nextVerifiedCost = (this._verifiedCost.get(sellerPeerId) ?? 0n) + acceptedCost;
    const maxSignable = this._maxSignableForVerified(sellerPeerId, nextVerifiedCost);
    let newAmount = prevAmount + reportedCost;
    if (newAmount < nextVerifiedCost) newAmount = nextVerifiedCost;
    if (newAmount > maxSignable) newAmount = maxSignable;
    // A conservative recovery ceiling may temporarily be below an amount we
    // already signed. SpendingAuth is cumulative and must never move backward.
    if (newAmount < prevAmount) newAmount = prevAmount;
    const signedDelta = newAmount - prevAmount;

    // Update cumulative metadata, draining older deferred service attribution
    // first (FIFO) and deduplicating usage for a response NeedAuth already counted.
    // Each other response counted here goes to its own service, with its own usage.
    const drained = this._drainDeferredServiceAttribution(
      this._metadata.get(sellerPeerId),
      this._deferredServiceAttribution.get(sellerPeerId) ?? [],
      newAmount,
      this._deferredPendingUsage.get(sellerPeerId) ?? [],
    );
    let otherMeta = drained.metadata;
    let deferredQueue = drained.queue;
    let othersAmount = 0n;
    for (const [requestId, { costUsdc, service, usage }] of counted) {
      if (requestId === responseStats.requestId || !usage) continue;
      otherMeta = this._advanceByResponse(otherMeta, service, usage, costUsdc, newAmount, deferredQueue);
      othersAmount += costUsdc;
    }
    const remainingDelta = signedDelta > drained.drained ? signedDelta - drained.drained : 0n;
    const totalDesired = remainingDelta > acceptedCost ? remainingDelta : acceptedCost;
    const thisRequestDesired = totalDesired > othersAmount ? totalDesired - othersAmount : 0n;
    const thisRequestAmount = this._capAndDeferServiceAmount(
      otherMeta,
      responseStats.service,
      newAmount,
      thisRequestDesired,
      alreadyCounted ? undefined : deferredQueue,
    );
    const usageMeta = this._advanceUsageMetadata(
      otherMeta,
      responseStats.service,
      {
        ...normalizeRequestUsageDelta({
          amount: signedDelta,
          inputTokens: estimatedInputTokens,
          cachedInputTokens: estimatedCachedInputTokens,
          outputTokens: estimatedOutputTokens,
          requests: 1n,
          outputImages: estimatedOutputImages,
          videoGenerations: estimatedVideoGenerations,
          videoSeconds: estimatedVideoSeconds,
          inputCharacters: estimatedInputCharacters,
        }, { deliveredResponse: true, alreadyCounted }),
        // Any remainder of a NeedAuth-counted request is still this service's amount,
        // as is a cost counted here that a seller prompt had already signed for,
        // bounded by unattributed signed spend so service totals never exceed newAmount.
        amount: thisRequestAmount,
      },
    );
    // The verified worker answers counted here are credited to their workers,
    // from headroom already signed too (see _amountWithWorkerCredit).
    const countedCosts = counted.map(([requestId, record]) => [requestId, record.costUsdc] as const);
    const credit = this._creditWorkers(sellerPeerId, usageMeta, signedDelta, countedCosts, newAmount);
    const finalAmount = this._amountWithWorkerCredit(sellerPeerId, prevAmount, newAmount, credit.metadata !== usageMeta);
    let newMeta = credit.metadata;
    if (finalAmount > newAmount && deferredQueue.length > 0) {
      const extra = this._drainDeferredServiceAttribution(newMeta, deferredQueue, finalAmount);
      newMeta = extra.metadata;
      deferredQueue = extra.queue;
    }
    newAmount = finalAmount;
    debugLog(
      `[BuyerPayment] signPerRequestAuth #${newMeta.cumulativeRequestCount}: ` +
      `thisReq in=${estimatedInputTokens} out=${estimatedOutputTokens} | ` +
      `cumulative in=${newMeta.cumulativeInputTokens} out=${newMeta.cumulativeOutputTokens} | ` +
      `acceptedCost=${acceptedCost} cumulativeAmount=${newAmount}`,
    );

    // Compute metadata hash and encode metadata
    const metadataHashHex = computeMetadataHash(newMeta);
    const encodedMetadata = encodeMetadata(newMeta);

    // Sign EIP-712 SpendingAuth
    const channelsDomain = this._channelsDomain;
    const metadataMsg: SpendingAuthMessage = {
      channelId: session.sessionId,
      cumulativeAmount: newAmount,
      metadataHash: metadataHashHex,
    };
    const spendingAuthSig = await signSpendingAuth(this._signer, channelsDomain, metadataMsg);

    // Persist updated cumulative values to BuyerChannelStore
    const outcome = await this._commitLive({
      ...session,
      authMax: newAmount.toString(),
      requestCount: Number(newMeta.cumulativeRequestCount),
      latestBuyerSig: spendingAuthSig,
      latestSpendingAuthSig: spendingAuthSig,
      latestMetadata: encodedMetadata,
      ...this._checkpointFields(sellerPeerId, newAmount, {
        verifiedCost: nextVerifiedCost,
        workerDue: credit.due,
        deferred: {
          queue: deferredQueue,
          pendingUsage: [],
          priceMismatchExcess: this._priceMismatchExcess.get(sellerPeerId) ?? 0n,
        },
      }),
      updatedAt: Date.now(),
    }, newMeta);
    if (outcome !== 'committed') throw writeDropped(sellerPeerId);

    this._cumulativeAmount.set(sellerPeerId, newAmount);
    this._verifiedCost.set(sellerPeerId, nextVerifiedCost);
    this._metadata.set(sellerPeerId, newMeta);
    this._commitDeferredServiceAttribution(sellerPeerId, deferredQueue, []);
    // Counted: no later NeedAuth may claim a cost for them.
    for (const [requestId] of counted) ledger!.delete(requestId);
    this._commitWorkerCredit(sellerPeerId, credit.due, countedCosts);
    this._reportSpend({
      sellerPeerId,
      requestId: responseStats.requestId ?? null,
      // What was actually committed, with any base unit added to carry worker credit.
      amountUsdc: (newAmount - prevAmount).toString(),
      inputTokens: (alreadyCounted ? 0n : estimatedInputTokens).toString(),
      cachedInputTokens: (alreadyCounted ? 0n : estimatedCachedInputTokens).toString(),
      outputTokens: (alreadyCounted ? 0n : estimatedOutputTokens).toString(),
      outputImages: (alreadyCounted ? 0n : estimatedOutputImages).toString(),
    });

    const payload: SpendingAuthPayload = {
      channelId: session.sessionId,
      cumulativeAmount: newAmount.toString(),
      metadataHash: metadataHashHex,
      metadata: encodedMetadata,
      spendingAuthSig,
    };

    const topUpNeeded = this._needsTopUp(sellerPeerId);

    return { payload, topUpNeeded };
  }

  // ── NeedAuth handler ───────────────────────────────────────────

  /**
   * Handle seller-initiated NeedAuth messages sent after every served request.
   * The seller includes the cost of the last request; the buyer validates it
   * against its own token count and signs a new SpendingAuth for the required
   * cumulative amount, capped at the reserve ceiling.
   */
  private _withSellerLock<T>(sellerPeerId: string, run: () => Promise<T>): Promise<T> {
    return runQueued(this._sellerLocks, sellerPeerId, run);
  }

  async handleNeedAuth(
    sellerPeerId: string,
    payload: NeedAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<void> {
    if (this._oneOffChannels.has(payload.channelId)) {
      await this._handleOneOffNeedAuth(sellerPeerId, payload, paymentMux);
      return;
    }
    const topUp = await this._withSellerLock(sellerPeerId, () => this._signForNeedAuth(sellerPeerId, payload, paymentMux));
    if (topUp) await this._topUpAfterSpendAuthBestEffort(sellerPeerId, paymentMux, 'handleNeedAuth');
  }

  /**
   * Check a NeedAuth's claimed total for a reply that carries a unit usage
   * report: its token part at the buyer's prices for the request, and its unit
   * part against the request's unit model and what the buyer observed of the
   * delivery. Throws when the claim is malformed, unverifiable, fails usage
   * evidence validation, has an invalid/overflowing tolerance, or is a video
   * claim above its advertised price. For non-video session-channel unit/hybrid
   * claims whose usage evidence is valid but priced above the buyer's snapshot,
   * returns `priceCappedCost` set to the buyer's price plus rounding so the
   * caller authorizes at most that cap without refusing the frame or spending
   * the overdraft window on the price excess.
   */
  private _validateHybridNeedAuthClaim(
    report: UnitBillingUsageReportV1,
    sellerTotalCost: bigint,
    counts: NeedAuthTokenCounts,
    requestBilling: BuyerRequestBillingEntry | undefined,
    pricing: ServicePricing | null | undefined,
    tolerance: number,
  ): {
    claimedCost: bigint;
    priceCappedCost?: bigint;
    buyerPricedCost?: bigint;
    unitUsage?: UnitBillingUsage;
  } {
    if (sellerTotalCost < 0n) {
      throw new Error(`Seller unit billing cost ${sellerTotalCost} must not be negative`);
    }
    const { costUsdc: tokenEstimate, priced: tokenPriced } = priceNeedAuthTokens(counts, pricing);
    const maxTokenAcceptable = tokenPriced
      ? maxAcceptableClaim(tokenEstimate, tolerance, { pricedBeforeRounding: true })
      : 0n;
    if ((tokenEstimate > 0n || tokenPriced) && maxTokenAcceptable <= 0n && sellerTotalCost > 0n) {
      throw new Error(`Invalid cost tolerance ${tolerance} for token billing portion`);
    }
    const unitBillingModel = requestBilling?.unitModel;
    let acceptedUnitCost = 0n;
    let unitUsage: UnitBillingUsage | undefined;
    let priceCappedCost: bigint | undefined;
    let buyerPricedCost: bigint | undefined;
    if (!requestBilling || !unitBillingModel) {
      if (sellerTotalCost > 0n) {
        throw new Error(
          "Positive unit billing cost is unverifiable without a unit billing model",
        );
      }
      debugLog(`[BuyerPayment] NeedAuth zero unit billing accepted without unit model`);
    } else {
      // The seller's NeedAuth can legitimately race ahead of the buyer's own
      // response processing (different muxes). _signForNeedAuth waits at its
      // top for the response path to record what was actually delivered; a
      // seller claiming delivery that never happens is rejected here.
      const observedUnitUsage = requestBilling.observedUnitUsage;
      // The seller rounds token and unit costs independently before adding
      // them, so the token part can legitimately take up to maxTokenAcceptable.
      // The unit validator checks max(sellerTotalCost - maxTokenAcceptable, 0),
      // so a validated total cannot exceed the token cap plus the unit cap.
      const claimedUnitCost = sellerTotalCost > maxTokenAcceptable
        ? sellerTotalCost - maxTokenAcceptable
        : 0n;
      const verifiedUnits = verifyUnitBillingUsage(
        unitBillingModel,
        requestBilling.context,
        report,
        claimedUnitCost,
        tolerance,
        observedUnitUsage,
      );
      if (verifiedUnits.priceExceeded) {
        // Video claims keep strict refusal at their exact advertised price.
        if (requestBilling.requestFacts?.kind === 'video') {
          throw new Error(
            verifiedUnits.costUsdc <= 0n && !verifiedUnits.priced
              ? 'Positive unit billing cost recomputed to zero'
              : `Seller unit billing cost ${claimedUnitCost} exceeds buyer estimate ${verifiedUnits.costUsdc}`,
          );
        }
        priceCappedCost = maxTokenAcceptable + verifiedUnits.maxAcceptable;
        buyerPricedCost = tokenEstimate + verifiedUnits.costUsdc;
      }
      acceptedUnitCost = verifiedUnits.costUsdc;
      unitUsage = verifiedUnits.usage;
    }

    debugLog(
      `[BuyerPayment] NeedAuth hybrid billing: token=${tokenEstimate} unit=${acceptedUnitCost} sellerTotal=${sellerTotalCost}` +
      (priceCappedCost !== undefined ? ` — capped at ${priceCappedCost}` : ' — validated'),
    );
    return {
      claimedCost: sellerTotalCost,
      ...(priceCappedCost !== undefined ? { priceCappedCost, buyerPricedCost } : {}),
      ...(unitUsage ? { unitUsage } : {}),
    };
  }

  /**
   * Parse and validate a NeedAuth claim against the buyer's pricing, unit model,
   * and delivered-response record. Returns `null` when the frame must be refused.
   * When the seller's own reported usage prices below its claim at the buyer's
   * prices (`priceCappedCost` set), callers cap both verified cost and the
   * signing target at `priceCappedCost` rather than drawing on the overdraft
   * window. When the seller's reported tokens themselves exceed the buyer's
   * delivered record (`priceCappedCost` absent, `verifiedCostDelta` capped at
   * `verifiableCost`), only verified cost is capped and any excess remains
   * bounded by the channel's overdraft window.
   */
  private _validateNeedAuthClaim(
    sellerPeerId: string,
    payload: NeedAuthPayload,
    parsedLastRequestCost: bigint | undefined,
    record: DeliveredResponse | undefined,
    requestBilling: BuyerRequestBillingEntry | undefined,
    buyerService: string | undefined,
    readTokens: () => ParsedNeedAuthTokensResult = () => parseValidatedNeedAuthTokens(payload),
  ): {
    claimedCost: bigint;
    verifiedCostDelta: bigint;
    priceCappedCost?: bigint;
    tokens: NeedAuthTokenCounts;
    unitUsage?: UnitBillingUsage;
  } | null {
    const parsedTokens = readTokens();
    if (!parsedTokens.ok) {
      debugWarn(`[BuyerPayment] NeedAuth rejected: ${parsedTokens.reason}`);
      return null;
    }
    const { tokens } = parsedTokens;

    const unitBillingModel = requestBilling?.unitModel;
    const buyerBillingContext = requestBilling?.context;
    const tolerance = this._costToleranceFor(requestBilling);

    let unitUsage: UnitBillingUsage | undefined;
    let verifiedCostDelta = 0n;
    let claimedCost = 0n;
    let priceCappedCost: bigint | undefined;
    let pricedReason: string | null = null;

    if (payload.billingUsage) {
      // Image/speech billingUsage is surcharge evidence only. Token cost is
      // still recomputed from the token fields and service pricing.
      try {
        const validated = this._validateHybridNeedAuthClaim(
          payload.billingUsage,
          parsedLastRequestCost ?? 0n,
          tokens,
          requestBilling,
          requestBilling?.tokenPricing ?? this.getSessionPricing(sellerPeerId, buyerService, buyerBillingContext?.provider),
          tolerance,
        );
        claimedCost = validated.claimedCost;
        priceCappedCost = validated.priceCappedCost;
        verifiedCostDelta = validated.priceCappedCost ?? validated.claimedCost;
        unitUsage = validated.unitUsage;
        if (validated.priceCappedCost !== undefined) {
          pricedReason = `; its usage prices to ${validated.buyerPricedCost} at the buyer's prices for the request`;
        }
      } catch (err) {
        debugWarn(`[BuyerPayment] NeedAuth billingUsage rejected: ${err instanceof Error ? err.message : err}`);
        return null;
      }
    } else if (payload.lastRequestCost) {
      const sellerCost = parsedLastRequestCost ?? 0n;
      if (sellerCost > 0n && unitBillingModel && isUnitBilledProtocol(buyerBillingContext?.serviceApiProtocol)) {
        debugWarn(
          `[BuyerPayment] NeedAuth rejected: positive unit cost omitted verifiable billingUsage`,
        );
        return null;
      }
      let countedCost = sellerCost;
      claimedCost = sellerCost;
      const hasReportedTokenCounts = payload.inputTokens != null
        || payload.cachedInputTokens != null
        || payload.freshInputTokens != null
        || payload.outputTokens != null;
      const isCompletedPricedRecord = record !== undefined
        && !record.cutOff
        && (
          record.costUsdc > 0n
          || reconciledPricedParts(record) !== undefined
          || record.pricedZero === true
        );
      // Use the buyer's own knowledge of which service it requested, not the seller's claim.
      // A malicious seller could set service to a more expensive model to inflate the ceiling.
      const pricing = requestBilling?.tokenPricing
        ?? this.getSessionPricing(sellerPeerId, buyerService, buyerBillingContext?.provider);
      if (pricing && sellerCost > 0n) {
        // Prefer seller-supplied freshInputTokens to avoid OpenAI-vs-Anthropic
        // cached-semantics ambiguity (OpenAI: prompt_tokens includes cached;
        // Anthropic: input_tokens excludes cached). Fall back to OpenAI-style
        // subtraction via priceUsageUsdc for older sellers that don't emit the field.
        let tokenPricedUsage: { costUsdc: bigint; priced: boolean };
        try {
          tokenPricedUsage = priceNeedAuthTokens(tokens, pricing);
        } catch (err) {
          debugWarn(`[BuyerPayment] NeedAuth rejected: invalid or overflowing token pricing: ${err instanceof Error ? err.message : err}`);
          return null;
        }
        const { costUsdc: buyerEstimate, priced: tokenPriced } = tokenPricedUsage;
        // Tokens that meet a positive rate but round to zero on the buyer keep
        // one base unit of rounding.
        const maxAcceptable = maxAcceptableClaim(buyerEstimate, tolerance, { pricedBeforeRounding: tokenPriced });
        if (buyerEstimate <= 0n && !tokenPriced && sellerCost > 0n && isUnitBilledProtocol(buyerBillingContext?.serviceApiProtocol)) {
          debugWarn(
            `[BuyerPayment] NeedAuth rejected: positive unit cost recomputed to zero`,
          );
          return null;
        }
        if (hasReportedTokenCounts && sellerCost > maxAcceptable) {
          // Pure price mismatch: seller's own reported tokens price below its
          // claim at the buyer's prices for the request (including zero-priced
          // usage such as cached-only tokens with cachedInputUsdPerMillion: 0).
          // Cap verified cost, service attribution, and this channel's signing
          // target at maxAcceptable without drawing on overdraft for the
          // stripped excess; a seller insisting on the higher price triggers
          // 402 channel replacement.
          priceCappedCost = maxAcceptable;
          pricedReason = `; its tokens price to ${buyerEstimate} at the buyer's prices for the request`;
          countedCost = maxAcceptable;
        } else {
          debugLog(
            `[BuyerPayment] NeedAuth: seller cost=${sellerCost} buyer estimate=${buyerEstimate} (in=${tokens.inputTokens} cached=${tokens.cachedInputTokens} out=${tokens.outputTokens}) — validated`,
          );
        }
      } else {
        debugLog(
          `[BuyerPayment] NeedAuth: seller cost=${sellerCost} (no local pricing, accepting)`,
        );
      }

      // Cost-only claim (all optional token counts omitted) on a completed,
      // buyer-priced ledger record: cap BOTH verified cost and signing target at
      // the delivered-response ceiling so any excess is stripped rather than
      // funded from overdraft. Cut-off and unknown records keep today's path.
      if (!hasReportedTokenCounts && sellerCost > 0n && isCompletedPricedRecord) {
        const deliveredCeiling = maxClaimForDeliveredResponse(record, tolerance);
        if (sellerCost > deliveredCeiling) {
          priceCappedCost = deliveredCeiling;
          pricedReason = `; cost-only claim exceeds the delivered-response ceiling of ${deliveredCeiling}`;
          countedCost = deliveredCeiling;
        }
      }

      verifiedCostDelta = countedCost;
    }

    // The most of the claim that counts as verified: the buyer's own cost of
    // the response, plus rounding (one rounding allowance per priced token or
    // unit part, even one the buyer rounds to zero). That holds for a reply
    // billed without a unit model that carried no token usage too: the buyer
    // priced it by the estimate a current seller bills by, from the same
    // bytes. When the seller's reported tokens themselves exceed the delivered
    // response (e.g. an agent's internal tool turns or a different estimator)
    // while its claim matches those tokens at agreed prices, verified cost is
    // capped here and any excess stays bounded by the overdraft window.
    const verifiableCost = maxClaimForDeliveredResponse(record, tolerance);
    const recordCapped = verifiedCostDelta > verifiableCost;
    if (recordCapped) {
      verifiedCostDelta = verifiableCost;
    }
    if (recordCapped || pricedReason !== null) {
      debugWarn(
        `[BuyerPayment] NeedAuth from ${sellerPeerId.slice(0, 12)}... claims ${claimedCost} for request ${payload.requestId ?? '(none)'}` +
        (pricedReason ?? '') +
        `; the buyer's own cost for it is ${record?.costUsdc ?? 0n}: counting ${verifiedCostDelta}`,
      );
    }

    return {
      claimedCost,
      verifiedCostDelta,
      ...(priceCappedCost !== undefined ? { priceCappedCost } : {}),
      tokens,
      ...(unitUsage ? { unitUsage } : {}),
    };
  }

  /**
   * Validates a NeedAuth and signs the next cumulative authorization. Runs
   * under the seller lock, so it reads the latest signed amount and verified
   * cost. Returns whether a reserve top-up should follow.
   */
  private async _signForNeedAuth(
    sellerPeerId: string,
    payload: NeedAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<boolean> {
    // The seller's NeedAuth can legitimately race ahead of the buyer's own
    // response processing (different muxes). Give the response path a moment
    // to record a unit-billed delivery before judging the claim. This waits
    // inside the lock on purpose: NeedAuths must be judged in arrival order,
    // or a later one signs past this request's cost and this one is dropped
    // as stale, never counted, and charged again at close.
    if (
      payload.billingUsage && payload.requestId && hasPositiveCost(payload.lastRequestCost)
      && this.getRequestBilling(payload.requestId)?.unitModel
    ) {
      await this._waitForObservedUnitUsage(payload.requestId, OBSERVED_UNIT_USAGE_WAIT_MS);
    }
    // A colony-pool request is paid only once the buyer has verified the
    // worker's sealed answer, and only for the tokens the worker authenticated:
    // the pool could otherwise bill for an answer that was tampered with,
    // truncated or never came. Waits inside the lock for the same reason as
    // above; the response path records the result without taking the lock.
    // Any frame reporting a delivered response is judged, a zero-cost one too:
    // it would otherwise count (and so retire) a request whose answer failed.
    const reportsDelivery = payload.lastRequestCost != null || payload.billingUsage != null;
    const workerDelivery = payload.requestId && reportsDelivery
      ? await this._workerDeliveries.awaitDelivery(sellerPeerId, payload.requestId, WORKER_DELIVERY_WAIT_MS)
      : undefined;
    let session = this.getActiveSession(sellerPeerId);
    if (!session) {
      debugWarn(`[BuyerPayment] NeedAuth for unknown seller: ${sellerPeerId.slice(0, 12)}...`);
      return false;
    }
    if (session.sessionId !== payload.channelId) {
      debugWarn(`[BuyerPayment] NeedAuth for unknown channel ${payload.channelId.slice(0, 18)}... — ignoring`);
      return false;
    }
    const sellerAcceptedCumulative = payload.currentAcceptedCumulative != null
      ? BigInt(payload.currentAcceptedCumulative)
      : null;
    if (sellerAcceptedCumulative !== null) {
      this._recordSellerAccepted(sellerPeerId, session.sessionId, sellerAcceptedCumulative);
    }

    if (this.isRequestCovered(sellerPeerId, payload.requestId)) {
      debugWarn(
        `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for request ${payload.requestId} it served from a free allowance`,
      );
      return false;
    }

    const requestBilling = payload.requestId ? this.getRequestBilling(payload.requestId) : undefined;
    const buyerService = requestBilling?.context.service
      ?? this._requestService.get(payload.requestId);
    if (reportsDelivery && this._workerDeliveries.isForgotten(sellerPeerId, payload.requestId)) {
      debugWarn(`[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for colony-pool request ${payload.requestId}: its delivery was never verified`);
      return false;
    }
    if (reportsDelivery && this._workerDeliveries.isCompleted(sellerPeerId, payload.requestId)) {
      debugWarn(`[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for colony-pool request ${payload.requestId}: it is already paid`);
      return false;
    }
    if (reportsDelivery && this._workerDeliveries.isUntrackedPoolSellerClaim(sellerPeerId, payload.requestId, workerDelivery)) {
      debugWarn(`[BuyerPayment] Refusing NeedAuth from colony-pool seller ${sellerPeerId.slice(0, 12)}... for request ${payload.requestId ?? '(none)'} it was never sent`);
      return false;
    }
    let parsedNeedAuthTokens: ParsedNeedAuthTokensResult | undefined;
    const readTokens = (): ParsedNeedAuthTokensResult => parsedNeedAuthTokens ??= parseValidatedNeedAuthTokens(payload);
    if (workerDelivery) {
      const pricing = requestBilling?.tokenPricing ?? this.getSessionPricing(sellerPeerId, buyerService, requestBilling?.context.provider);
      const problem = workerDeliveryProblem(workerDelivery, payload, pricing, Boolean(requestBilling?.unitModel), readTokens);
      if (problem) {
        debugWarn(`[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for request ${payload.requestId}: ${problem}`);
        return false;
      }
    }

    const requiredCumulativeAmount = BigInt(payload.requiredCumulativeAmount);
    const currentCumulative = this._cumulativeAmount.get(sellerPeerId) ?? 0n;

    // A cost counts toward verified cost only for a request the buyer holds an
    // open record of, and only up to the buyer's own cost in that record. The
    // token counts in the frame are the seller's own, so they prove nothing:
    // without this any claimed cost would count as verified, for a request
    // that failed, was never sent, or was already paid.
    const ledger = this._requestLedgers.get(sellerPeerId);
    let record = payload.lastRequestCost != null && payload.requestId ? ledger?.get(payload.requestId) : undefined;
    if (record?.costCounted) record = undefined;
    let parsedLastRequestCost: bigint | undefined;
    if (payload.lastRequestCost != null) {
      try {
        parsedLastRequestCost = BigInt(payload.lastRequestCost);
      } catch {
        debugWarn(`[BuyerPayment] NeedAuth rejected: invalid lastRequestCost`);
        return false;
      }
      if (parsedLastRequestCost < 0n) {
        debugWarn(`[BuyerPayment] NeedAuth rejected: negative lastRequestCost ${parsedLastRequestCost}`);
        return false;
      }
    }
    const sellerPositive = (parsedLastRequestCost ?? 0n) > 0n;
    if (sellerPositive && !record) {
      debugWarn(
        `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... claiming a cost for request ` +
        `${payload.requestId ?? '(none)'}: nothing is owed for it`,
      );
      return false;
    }
    // Backstop for unit-billed protocols: never convert a positive NeedAuth on
    // a unit-billed protocol (or with unit billingUsage) into a generic prompt
    // drawing on overdraft when the buyer holds no matching unit billing entry.
    // When the request or delivered record already names a protocol, trust it
    // directly rather than matching by service name across protocols.
    const knownProtocol = requestBilling?.context.serviceApiProtocol ?? record?.serviceApiProtocol;
    const unitBilledSessionService = knownProtocol !== undefined
      ? isUnitBilledProtocol(knownProtocol)
      : this._isSessionUnitBilledService(sellerPeerId, buyerService ?? record?.service);
    if (sellerPositive && (
      (payload.billingUsage != null && !requestBilling?.unitModel)
      || (!requestBilling && unitBilledSessionService)
    )) {
      debugWarn(
        `[BuyerPayment] Refusing positive NeedAuth from ${sellerPeerId.slice(0, 12)}... for unit-billed request ` +
        `${payload.requestId ?? '(none)'}: missing buyer unit billing entry`,
      );
      return false;
    }
    // A response whose priced parts all round to zero on the buyer still
    // allows one base unit per priced part, so a positive claim for it is not
    // a mismatch: the checks below judge it. A completed response whose valid
    // usage priced to 0n at the captured rates (`pricedZero: true`, e.g.
    // cached-only tokens with explicit cachedInputUsdPerMillion: 0) is also
    // judged as a normal response claim so any positive repricing claim is
    // stripped into _priceMismatchExcess rather than signed from overdraft.
    // A zero claim for either is retired below.
    const buyerHasJudgableDelivery = record !== undefined && (
      record.costUsdc > 0n
      || (record.costUsdc === 0n && reconciledPricedParts(record) !== undefined)
      || (record.costUsdc === 0n && record.pricedZero === true && !record.cutOff)
    );
    if (record && (sellerPositive ? !buyerHasJudgableDelivery : record.costUsdc > 0n)) {
      // One side puts a cost on the request and the other none: the buyer cut
      // the attempt off with nothing it can price, or the frame is for an
      // earlier attempt (a retry keeps the request ID). Nothing counts as
      // verified and the record stays: the frame is answered as a prompt,
      // signed only while it fits the overdraft window.
      payload = { ...payload, lastRequestCost: undefined, billingUsage: undefined };
      parsedLastRequestCost = undefined;
      record = undefined;
    } else if (record?.costUsdc === 0n && !sellerPositive) {
      // Both sides put no cost on it: nothing is owed for it, and a worker
      // answer priced at zero is done (it holds no worker slot).
      ledger!.delete(payload.requestId!);
      this._retireWorkerDeliveryIfPaid(sellerPeerId, payload.requestId);
      record = undefined;
    }

    // A catch-up prompt (no response cost/usage) for what is already signed but
    // not accepted (lost on the wire, or the seller restarted) resends the
    // current authorization unchanged. Post-response NeedAuths are not resent
    // this way: their authorization is usually still in flight.
    const shouldResendCurrentAuth = payload.lastRequestCost == null
      && payload.billingUsage == null
      && sellerAcceptedCumulative !== null
      && sellerAcceptedCumulative < currentCumulative;

    // A fresh claim with an open, uncounted delivery record whose raw cumulative
    // target is already covered by signed headroom: nothing new to sign, but it
    // must still be validated and accounted once (verifiedCost, priceMismatchExcess,
    // deferred service attribution, and any worker credit) so skipped price
    // mismatches cannot leak into later cumulative authorizations. A non-worker
    // frame whose cumulative target is below lastRequestCost itself cannot
    // include that response and stays a stale no-op (leaving the record and
    // request service mapping intact for the real claim).
    const coveredByHeadroom = requiredCumulativeAmount <= currentCumulative
      && record !== undefined
      && (workerDelivery !== undefined || requiredCumulativeAmount >= (parsedLastRequestCost ?? 0n));
    // Reject stale/lower NeedAuth (monotonicity guard)
    if (requiredCumulativeAmount <= currentCumulative && !coveredByHeadroom) {
      if (shouldResendCurrentAuth) {
        debugLog(
          `[BuyerPayment] NeedAuth stale but seller accepted ${payload.currentAcceptedCumulative} < signed ${currentCumulative} — resending`,
        );
        await this._resendCurrentSpendingAuth(sellerPeerId, paymentMux);
        return false;
      }
      debugLog(
        `[BuyerPayment] NeedAuth stale: required=${requiredCumulativeAmount} <= current=${currentCumulative} — ignoring`,
      );
      return false;
    }
    const claim = this._validateNeedAuthClaim(
      sellerPeerId,
      payload,
      parsedLastRequestCost,
      record,
      requestBilling,
      buyerService,
      readTokens,
    );
    if (!claim) return false;
    const {
      claimedCost,
      verifiedCostDelta,
      priceCappedCost,
      tokens: reportedTokens,
      unitUsage: acceptedUnitUsage,
    } = claim;
    // Strip cumulative pure price-mismatch excess from the seller's cumulative
    // target (and cap attributed claim at priceCappedCost) so prior unpaid
    // verified spend and honest responses still sign while repricing above the
    // buyer's agreed prices never draws on the overdraft window — neither on
    // this response nor on subsequent prompts, NeedAuths, or 402 catch-ups.
    const effectiveClaimedCost = priceCappedCost ?? claimedCost;
    const framePriceMismatchExcess = claimedCost > effectiveClaimedCost ? claimedCost - effectiveClaimedCost : 0n;
    const priorPriceMismatchExcess = this._priceMismatchExcess.get(sellerPeerId) ?? 0n;
    const nextPriceMismatchExcess = priorPriceMismatchExcess + framePriceMismatchExcess;

    // Cap at overdraft limit: verifiedCost + maxPerRequestUsdc, then at reserve ceiling.
    // This prevents a malicious seller from claiming a small cost but requesting the full reserve.
    const previousVerifiedCost = this._verifiedCost.get(sellerPeerId) ?? 0n;
    const nextVerifiedCost = previousVerifiedCost + verifiedCostDelta;
    const signingTarget = this._stripPriceMismatchTarget(
      requiredCumulativeAmount,
      nextPriceMismatchExcess,
      nextVerifiedCost,
    );
    if (signingTarget <= currentCumulative && !coveredByHeadroom && !record) {
      if (shouldResendCurrentAuth) {
        debugLog(
          `[BuyerPayment] NeedAuth covered after stripping price-mismatch excess but seller accepted ${payload.currentAcceptedCumulative} < signed ${currentCumulative} — resending`,
        );
        await this._resendCurrentSpendingAuth(sellerPeerId, paymentMux);
        return false;
      }
      debugLog(
        `[BuyerPayment] NeedAuth covered after stripping price-mismatch excess: required=${requiredCumulativeAmount} stripped=${signingTarget} <= current=${currentCumulative} — ignoring`,
      );
      return false;
    }
    const maxSignable = this._maxSignableForVerified(sellerPeerId, nextVerifiedCost);
    const ceiling = this._getCeiling(sellerPeerId);
    const needsTopUp = this._needsCeilingAdvance(signingTarget, maxSignable, ceiling);
    // A cost the buyer cannot sign for in this frame (the overdraft window is
    // used up, or the reserve ceiling is reached and a top-up is pending)
    // still counts, once, toward verified cost. The seller's next prompt, or
    // the buyer's own signing before a close, signs up to it. The record stays,
    // counted at no cost, so that close still attributes the response's usage.
    // Its worker is credited from signed headroom when there is some (the auth
    // is re-signed with the worker in its tail, and with the response's usage,
    // so a settlement with it records both), otherwise from a later signed
    // advance. The re-signed auth is one base unit higher whenever the reserve
    // allows (see _amountWithWorkerCredit): the pool contract trusts a tail
    // only from a settlement that advances the channel (it pays it from what
    // the earlier one held), and AntseedChannels never re-settles, or checks
    // the signature of a close at, an amount already settled.
    // Counted, attributed and credited as soon as an authorization is committed, before it is
    // sent: a send that fails leaves nothing to count again when the seller asks once more.
    const recordCommittedNeedAuth = (
      due: WorkerCreditDue,
      countedCosts: Iterable<readonly [string, bigint]>,
      deferredQueue: DeferredServiceAttributionQueue,
      pendingUsage: DeferredPendingUsageQueue = [],
      signedMetadata?: SpendingAuthMetadata,
    ): void => {
      if (signedMetadata !== undefined) this._metadata.set(sellerPeerId, signedMetadata);
      this._verifiedCost.set(sellerPeerId, nextVerifiedCost);
      if (nextPriceMismatchExcess > 0n) this._priceMismatchExcess.set(sellerPeerId, nextPriceMismatchExcess);
      if (record) ledger!.delete(payload.requestId!);
      this._commitWorkerCredit(sellerPeerId, due, countedCosts);
      this._commitDeferredServiceAttribution(sellerPeerId, deferredQueue, pendingUsage);
    };
    const accountForResponseWithoutFullAdvance = async (): Promise<void> => {
      if (!record) return;
      const counted = [[payload.requestId!, verifiedCostDelta] as const];
      const service = record.service ?? buyerService;
      const usage = record.usage ?? {
        inputTokens: reportedTokens.inputTokens,
        cachedInputTokens: reportedTokens.cachedInputTokens,
        outputTokens: reportedTokens.outputTokens,
        ...(payload.billingUsage ? { unitUsage: acceptedUnitUsage ?? unitUsageFromReport(payload.billingUsage) } : {}),
      };
      const baseMeta = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
      const workerCheck = this._creditWorkers(sellerPeerId, baseMeta, 0n, counted, currentCumulative);
      if (workerCheck.metadata === baseMeta) {
        // No worker to credit now: nothing is signed, and both any verified
        // service spend and the response's usage counters are persisted in the
        // local deferred checkpoint so a later signing or close (including after
        // restart) settles amounts, requests, tokens, and units without
        // double-counting.
        const usageDelta = responseUsageDelta(usage, imagePromptTokens(requestBilling));
        const deferredQueue = (this._deferredServiceAttribution.get(sellerPeerId) ?? []).map((entry) => ({ ...entry }));
        const appendedDeferred = this._appendDeferredServiceAttribution(deferredQueue, service, verifiedCostDelta);
        const pendingUsage = (this._deferredPendingUsage.get(sellerPeerId) ?? []).map((entry) => ({ ...entry }));
        const appendedUsage = this._appendDeferredPendingUsage(pendingUsage, service, usageDelta);
        const persistDeferred = appendedDeferred
          || appendedUsage
          || nextVerifiedCost > previousVerifiedCost
          || nextPriceMismatchExcess > priorPriceMismatchExcess;
        const persistWorker = workerCheck.due.size > 0 || this._workerCreditDue.has(sellerPeerId) || this.isWorkerSeller(sellerPeerId);
        if (persistWorker || persistDeferred) {
          const stored = this._isLive(session!) ? this._channelStore.getChannel(session!.sessionId) : null;
          if (!stored) return;
          const storedAuthMax = BigInt(stored.authMax);
          await this._commitAuthorization(
            {
              ...stored,
              ...this._checkpointFields(sellerPeerId, storedAuthMax, {
                verifiedCost: nextVerifiedCost,
                workerDue: persistWorker ? workerCheck.due : undefined,
                deferred: persistDeferred
                  ? { queue: deferredQueue, pendingUsage, priceMismatchExcess: nextPriceMismatchExcess }
                  : undefined,
              }),
              updatedAt: Date.now(),
            },
            baseMeta,
          );
          if (!this._isLive(session!)) return;
        }
        recordCommittedNeedAuth(workerCheck.due, counted, deferredQueue, pendingUsage);
        return;
      }
      const signedAmount = this._amountWithWorkerCredit(sellerPeerId, currentCumulative, currentCumulative, true);
      const drained = this._drainDeferredServiceAttribution(
        baseMeta,
        this._deferredServiceAttribution.get(sellerPeerId) ?? [],
        signedAmount,
        this._deferredPendingUsage.get(sellerPeerId) ?? [],
      );
      const deferredQueue = drained.queue;
      const usageMeta = this._advanceByResponse(
        drained.metadata,
        service,
        usage,
        verifiedCostDelta,
        signedAmount,
        deferredQueue,
      );
      const creditMeta: SpendingAuthMetadata = workerCheck.metadata.workers === usageMeta.workers
        ? usageMeta
        : { ...usageMeta, workers: workerCheck.metadata.workers };
      // The session as it is when this runs (a deposit read may have replaced it with a non-null one).
      await this._signWorkerCredit(
        session!,
        sellerPeerId,
        currentCumulative,
        signedAmount,
        creditMeta,
        {
          verifiedCost: nextVerifiedCost,
          workerDue: workerCheck.due,
          deferred: { queue: deferredQueue, pendingUsage: [], priceMismatchExcess: nextPriceMismatchExcess },
        },
        {
          requestId: payload.requestId ?? null,
          usage,
          paymentMux,
          onCommitted: () => {
            recordCommittedNeedAuth(workerCheck.due, counted, deferredQueue, [], creditMeta);
          },
        },
      );
    };
    if (coveredByHeadroom) {
      await accountForResponseWithoutFullAdvance();
      debugLog(`[BuyerPayment] NeedAuth: request ${payload.requestId} is covered by signed headroom (required=${requiredCumulativeAmount} <= current=${currentCumulative})`);
      return false;
    }
    // A NeedAuth never reopens a used-up overdraft window: the seller could
    // repeat the frame and have the buyer sign one more window each time,
    // with no work to show for it. Only the buyer's own 402 retry reopens it
    // (extendCurrentSpendingAuth), and only for responses the buyer received.
    if (maxSignable <= currentCumulative && !needsTopUp) {
      await accountForResponseWithoutFullAdvance();
      debugWarn(
        `[BuyerPayment] NeedAuth: maxSignable=${maxSignable} <= currentCumulative=${currentCumulative} — overdraft limit reached`,
      );
      return false;
    }

    // When a topUp is needed, first sign at the current ceiling so the seller
    // has a high-enough settled amount to pass the on-chain TopUpThresholdNotMet
    // check (contract requires TOP_UP_SETTLED_THRESHOLD_BPS of deposit to be settleable before topUp).
    // We cap at the old ceiling here; the topUp is sent AFTER so the seller
    // processes the SpendingAuth first, then the topUp with adequate settle amount.
    let effectiveAmount = needsTopUp
      ? (maxSignable > currentCumulative ? maxSignable : currentCumulative)
      : (signingTarget < maxSignable ? signingTarget : maxSignable);
    // While a top-up is pending, the seller can only accept up to the deposit
    // locked on-chain, and the contract runs topUp() only once enough of that
    // deposit is settled. Crossing it in one jump (from below the settle
    // threshold to above the deposit) leaves the seller with no auth it can
    // use: it rejects the new one, can never submit the top-up, and the
    // channel strands work above the deposit. Sign exactly the confirmed
    // deposit first; the next prompt signs the rest.
    let confirmedDeposit = this._pendingReserveAuth.get(sellerPeerId)?.confirmedAmount ?? 0n;
    if (confirmedDeposit > 0n && currentCumulative < confirmedDeposit && effectiveAmount > confirmedDeposit) {
      // A top-up may have landed already, with the seller's catch-up prompt
      // for it answered before this request crossed the old deposit: no prompt
      // would come for the rest. Read the deposit first and cap at what is
      // locked on-chain now; a top-up that fully landed leaves no cap.
      const ceiling = this._getCeiling(sellerPeerId);
      const outstanding = await this._outstandingTopUp(sellerPeerId, session.sessionId, ceiling);
      if (outstanding === null) return false;
      // A landed top-up was reconciled and stored during the read: sign onto
      // that row, or the commit below writes the pending reserve back.
      const current = this.getActiveSession(sellerPeerId);
      if (current?.sessionId !== session.sessionId) return false;
      session = current;
      if (!this._pendingReserveAuth.has(sellerPeerId)) confirmedDeposit = 0n;
      else if (ceiling - outstanding > confirmedDeposit) confirmedDeposit = ceiling - outstanding;
    }
    if (confirmedDeposit > 0n && currentCumulative < confirmedDeposit && effectiveAmount > confirmedDeposit) {
      debugLog(`[BuyerPayment] NeedAuth: signing the confirmed deposit ${confirmedDeposit} first (target ${effectiveAmount}) while a top-up is pending`);
      effectiveAmount = confirmedDeposit;
    }
    if (effectiveAmount <= currentCumulative) {
      // Nothing to sign; a top-up still extends the ceiling for the next round.
      await accountForResponseWithoutFullAdvance();
      debugWarn(
        `[BuyerPayment] NeedAuth: effectiveAmount=${effectiveAmount} <= currentCumulative=${currentCumulative} — cannot advance`,
      );
      return needsTopUp;
    }

    debugLog(`[BuyerPayment] NeedAuth: channel=${session.sessionId.slice(0, 18)}... required=${requiredCumulativeAmount} effective=${effectiveAmount}`);

    // Only NeedAuth frames with response cost/usage evidence represent a
    // completed request. Budget-exhausted/headroom frames can advance the
    // channel authorization, but must not increment request or token usage.
    const deliveredResponse = payload.lastRequestCost != null || payload.billingUsage != null;
    const signedDelta = effectiveAmount - currentCumulative;
    const drained = this._drainDeferredServiceAttribution(
      this._metadata.get(sellerPeerId),
      this._deferredServiceAttribution.get(sellerPeerId) ?? [],
      effectiveAmount,
      this._deferredPendingUsage.get(sellerPeerId) ?? [],
    );
    const deferredQueue = drained.queue;
    // Cap named-service attribution AND deferral for a response at
    // verifiedCostDelta (including record-capped and reserve-capped paths).
    // Extra signed headroom (e.g. overdraft window or catch-up advance) never
    // goes to a named service and stays unattributed. Any clipped portion of
    // verifiedCostDelta (e.g. at a reserve ceiling or behind older FIFO
    // deferred entries) is deferred so a later SpendingAuth drains it once
    // signed room opens.
    const desiredServiceAmount = deliveredResponse ? verifiedCostDelta : 0n;
    const serviceAmountDelta = this._capAndDeferServiceAmount(
      drained.metadata,
      buyerService,
      effectiveAmount,
      desiredServiceAmount,
      deferredQueue,
    );
    // Attribution only — never cost; mirrors signPerRequestAuth.
    const attributedUsage = responseUsageDelta({
      inputTokens: reportedTokens.inputTokens,
      cachedInputTokens: reportedTokens.cachedInputTokens,
      outputTokens: reportedTokens.outputTokens,
      ...(acceptedUnitUsage ? { unitUsage: acceptedUnitUsage } : {}),
    }, imagePromptTokens(requestBilling));
    const usageMeta = this._advanceUsageMetadata(
      drained.metadata,
      buyerService,
      normalizeRequestUsageDelta({
        amount: serviceAmountDelta,
        ...attributedUsage,
      }, { deliveredResponse, alreadyCounted: false }),
    );
    // A verified worker answer counted here is credited to its worker.
    const countedCosts = record ? [[payload.requestId!, verifiedCostDelta] as const] : [];
    const credit = this._creditWorkers(sellerPeerId, usageMeta, signedDelta, countedCosts, effectiveAmount);
    const newMeta = credit.metadata;
    // Persistence and transport failures must propagate to the connection
    // owner. In particular, swallowing an IndexedDB failure leaves the browser
    // connected with advanced in-memory counters but no durable signature.
    const spendingAuth = await this._commitUpdatedSpendingAuth(
      session,
      sellerPeerId,
      effectiveAmount,
      newMeta,
      {
        verifiedCost: nextVerifiedCost,
        workerDue: credit.due,
        deferred: { queue: deferredQueue, pendingUsage: [], priceMismatchExcess: nextPriceMismatchExcess },
      },
    );
    if (typeof spendingAuth === 'string') return false;
    recordCommittedNeedAuth(credit.due, countedCosts, deferredQueue, [], credit.metadata);
    this._reportSpend({
      sellerPeerId,
      requestId: payload.requestId ?? null,
      amountUsdc: signedDelta.toString(),
      inputTokens: (deliveredResponse ? attributedUsage.inputTokens : 0n).toString(),
      cachedInputTokens: (deliveredResponse ? attributedUsage.cachedInputTokens : 0n).toString(),
      outputTokens: (deliveredResponse ? attributedUsage.outputTokens : 0n).toString(),
      outputImages: (deliveredResponse ? attributedUsage.outputImages : 0n).toString(),
    });
    paymentMux.sendSpendingAuth(spendingAuth);
    debugLog(`[BuyerPayment] NeedAuth responded: new cumulativeAmount=${effectiveAmount}`);

    // Send topUp AFTER the SpendingAuth so the seller processes the higher
    // cumulative first — this ensures the on-chain settle amount meets the
    // contract's TopUpThresholdNotMet requirement (TOP_UP_SETTLED_THRESHOLD_BPS of deposit must be
    // settleable before topUp is allowed). Also proactively send the top-up
    // once the signed cumulative reaches the buyer's remaining-headroom
    // threshold; the seller may defer it until the contract gate is satisfied.
    // Only a NeedAuth that reports a request's delivered cost is done with its
    // billing context; a catch-up or headroom prompt may name a request that is
    // still being served.
    if (payload.requestId && deliveredResponse) this.clearRequestBilling(payload.requestId);
    return needsTopUp || this._needsTopUp(sellerPeerId);
  }

  /**
   * Re-sign the channel's current authorization with worker credit in its tail, for a response counted
   * without a full advance (see handleNeedAuth): one base unit higher when the reserve allows. Commits
   * the authorization, updates accounting (`onCommitted`), reports the spend, then sends it.
   */
  private async _signWorkerCredit(
    session: StoredChannel,
    sellerPeerId: string,
    currentCumulative: bigint,
    amount: bigint,
    metadata: SpendingAuthMetadata,
    checkpoint: SpendingAuthCheckpoint,
    response: { requestId: string | null; usage: NonNullable<DeliveredResponse['usage']>; paymentMux: PaymentMux; onCommitted: () => void },
  ): Promise<void> {
    const signed = await this._commitUpdatedSpendingAuth(
      session,
      sellerPeerId,
      amount,
      metadata,
      checkpoint,
    );
    if (typeof signed === 'string') return;
    response.onCommitted();
    // The base unit that carries the credit is spent like any other, with the usage now signed.
    const { usage } = response;
    const images = countUnits(usage.unitUsage, 'output_images');
    this._reportSpend({
      sellerPeerId,
      requestId: response.requestId,
      amountUsdc: (amount - currentCumulative).toString(),
      inputTokens: usage.inputTokens.toString(),
      cachedInputTokens: usage.cachedInputTokens.toString(),
      outputTokens: (usage.outputTokens + images * OUTPUT_IMAGE_TOKEN_EQUIVALENT).toString(),
      outputImages: images.toString(),
    });
    response.paymentMux.sendSpendingAuth(signed);
  }

  // ── Reserve top-up ─────────────────────────────────────────────

  /**
   * Sign a new ReserveAuth with a higher maxAmount to extend the session's reserve ceiling.
   * The seller must call reserve() on-chain again with the new signature.
   * Note: requires contract support for top-up (increaseDeposit on existing channelId).
   */
  /**
   * Top-ups for one seller run one at a time: each reads the chain and the
   * pending authorization before signing, and a parallel one would budget or
   * reconcile against state the other is about to replace. Kept apart from the
   * signing lock so authorizations never wait on these chain reads.
   */
  topUpReserve(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<void> {
    // A top-up that waited behind another is asked for again only if the
    // channel still needs one: the earlier top-up usually restored headroom.
    const ahead = this._topUpsQueued.get(sellerPeerId) ?? 0;
    this._topUpsQueued.set(sellerPeerId, ahead + 1);
    return runQueued(this._topUpLocks, sellerPeerId, async () => {
      try {
        if (ahead > 0 && !this._needsTopUp(sellerPeerId)) return;
        await this._topUpReserve(sellerPeerId, paymentMux);
      } finally {
        const left = (this._topUpsQueued.get(sellerPeerId) ?? 1) - 1;
        if (left > 0) this._topUpsQueued.set(sellerPeerId, left);
        else this._topUpsQueued.delete(sellerPeerId);
      }
    });
  }

  private async _topUpReserve(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      debugWarn(`[BuyerPayment] topUpReserve: no active session for ${sellerPeerId.slice(0, 12)}...`);
      return;
    }

    // A top-up still waiting on-chain will lock its increase from the same
    // deposits: budget only what is left after it, so stacked top-ups never
    // authorize more than the buyer holds. One that already landed is out of
    // the available balance already, so read the deposit before counting it.
    const firstOutstanding = await this._outstandingTopUp(sellerPeerId, session.sessionId, this._getCeiling(sellerPeerId));
    if (firstOutstanding === null) {
      debugWarn(`[BuyerPayment] topUpReserve: channel for ${sellerPeerId.slice(0, 12)}... was replaced; skipping the top-up`);
      return;
    }
    let outstanding = firstOutstanding;
    const prevCeiling = this._getCeiling(sellerPeerId);
    // Under parallel load one configured step can be smaller than the work in
    // flight, which then runs past the locked reserve before the next top-up
    // is allowed: grow by enough to cover it, up to a bound.
    const step = this._config.maxReserveAmountUsdc;
    const maxStep = step * MAX_LOAD_TOPUP_MULTIPLE;
    const loadHeadroom = this._inFlightHeadroom(sellerPeerId);
    let additionalReserve = step;
    if (loadHeadroom > step) additionalReserve = loadHeadroom < maxStep ? loadHeadroom : maxStep;
    const deadline = this._authDeadline();

    try {
      let balance = await this.getBalance();
      let budget = balance.available > outstanding ? balance.available - outstanding : 0n;
      // The pending top-up may have landed between the two reads, which counts
      // it twice: read both again before calling the budget short.
      if (outstanding > 0n && budget < additionalReserve) {
        const reread = await this._outstandingTopUp(sellerPeerId, session.sessionId, this._getCeiling(sellerPeerId));
        if (reread === null) return;
        outstanding = reread;
        balance = await this.getBalance();
        budget = balance.available > outstanding ? balance.available - outstanding : 0n;
      }
      // A load-sized step shrinks to the budget; the configured step is the floor.
      if (additionalReserve > step && budget < additionalReserve) {
        additionalReserve = budget > step ? budget : step;
      }
      if (budget < additionalReserve) {
        throw buyerFault(
          `Insufficient buyer deposits for reserve top-up: available=${balance.available} pending=${outstanding} required=${additionalReserve}`,
          'buyer-deposits-insufficient',
        );
      }
    } catch (err) {
      if (faultCodeOf(err) === 'buyer-deposits-insufficient') {
        throw err;
      }
      debugWarn(
        `[BuyerPayment] topUpReserve: unable to verify buyer deposits before signing top-up: ` +
        `${err instanceof Error ? err.message : err}`,
      );
    }

    const newCeiling = prevCeiling + additionalReserve;
    debugLog(`[BuyerPayment] topUpReserve: channel=${session.sessionId.slice(0, 18)}... ceiling ${prevCeiling} → ${newCeiling}`);

    const reserveAuthSig = await this._signReserveAuth(session.sessionId, newCeiling, deadline);

    const salt = this._reserveSalt.get(sellerPeerId) ?? '0x' + '00'.repeat(32);
    const pending: PendingReserveAuthorization = {
      signature: reserveAuthSig,
      salt,
      maxAmount: newCeiling,
      deadline,
      // Stacked on a top-up still pending: the chain has confirmed only what that one had.
      confirmedAmount: prevCeiling - outstanding,
    };

    // Send ReserveAuth sig with reserve fields (same pattern as initial authorizeSpending).
    // The seller uses this to call topUp() on-chain with the new maxAmount.
    const sent = await this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, {
      initialReserveAmount: session.initialReserveAmount ?? prevCeiling.toString(),
    });
    if (sent) debugLog(`[BuyerPayment] topUpReserve sent: newCeiling=${newCeiling}`);
  }

  // ── Queries ───────────────────────────────────────────────────

  /** Max USDC overdraft (unverified exposure) from buyer config. */
  get maxPerRequestUsdc(): bigint {
    return this._config.maxPerRequestUsdc;
  }

  /** Max USDC per ReserveAuth signature from buyer config. */
  get maxReserveAmountUsdc(): bigint {
    return this._config.maxReserveAmountUsdc;
  }

  /** Max price of one video generation from buyer config. */
  get maxVideoRequestUsdc(): bigint {
    return this._config.maxVideoRequestUsdc ?? DEFAULT_MAX_VIDEO_REQUEST_USDC;
  }

  // ── One-off channels ─────────────────────────────────────────

  /**
   * Open a one-off channel that pays for exactly one video. It is a fresh
   * on-chain channel (new salt), never this seller's session channel: chat
   * and image spending cannot touch it, and the seller closes it once the
   * video is paid or abandoned.
   *
   * For a price above the opening reserve, signs the opening ReserveAuth, the
   * contract-required threshold SpendingAuth (the serious fee, credited toward
   * the price) and the final ReserveAuth together. The seller runs reserve()
   * before acknowledging; a seller on an older release also runs topUp()
   * then, a newer one only once its upstream accepts the create. Returns the channelId once persisted
   * and sent; await `waitForOneOffAck` for the seller's confirmation.
   */
  async openOneOffChannel(
    sellerPeerId: string,
    requestId: string,
    plan: OneOffChannelPlan,
    paymentMux: PaymentMux,
    metadataArg?: PeerMetadata,
  ): Promise<string> {
    const price = BigInt(plan.requestCost);
    const openingReserve = BigInt(plan.openingReserveAmount);
    const requiredCumulative = BigInt(plan.requiredCumulativeAmount);
    const billing = this.getRequestBilling(requestId);
    const facts = billing?.requestFacts;
    if (
      !billing || facts?.kind !== 'video' || facts.video.action !== 'create'
      || billing.context.sellerPeerId !== sellerPeerId || billing.estimatedCostUsdc !== price
    ) {
      throw buyerFault(`[BuyerPayment] One-off channel requires a tracked video create (${requestId})`, 'buyer-session-state');
    }
    if (price > this.maxVideoRequestUsdc || requiredCumulative >= price) {
      throw buyerFault(`[BuyerPayment] Refusing one-off channel: price=${price} fee=${requiredCumulative}`, 'buyer-session-state');
    }
    const existing = this.getOneOffChannelForRequest(sellerPeerId, requestId);
    if (existing) return existing;
    if (metadataArg?.providers?.length) {
      const incomingTimestamp = metadataTimestampOf(metadataArg);
      const installedSnapshot = this._acceptedDiscoverySnapshots.get(sellerPeerId);
      if (!isOlderMetadataTimestamp(incomingTimestamp, installedSnapshot?.metadataTimestamp ?? null)) {
        const matrices = mergeProviderAnnouncements(metadataArg.providers);
        const resolvedPricingMap = pricingMapFromMergedProviders(matrices.providerPricing, metadataArg);
        const unitBilledServices = collectUnitBilledServices(resolvedPricingMap, metadataArg);
        this._acceptedDiscoverySnapshots.set(sellerPeerId, {
          pricingMap: cloneSessionPricingMap(resolvedPricingMap),
          unitBilledServices,
          unitModels: collectAcceptedUnitModelsFromMerged(matrices.providerServiceUnitBillingModels),
          metadataTimestamp: incomingTimestamp,
        });
      }
    }
    const terms = await this._newChannelTerms(sellerPeerId, metadataArg);
    const { channelId, deadline } = terms;
    const metadata = this._sanitizeMetadata({ ...ZERO_METADATA });
    const openingReserveSig = await this._signReserveAuth(channelId, openingReserve, deadline);
    const reserveBatch = requiredCumulative > 0n
      ? await this._signReserveBatch(channelId, requiredCumulative, metadata, price, deadline)
      : undefined;

    await this._commitAuthorization(this._newBuyerChannel(terms, openingReserve, openingReserveSig, metadata, {
      channelKind: CHANNEL_KIND.ONE_OFF,
      oneOffRequestId: requestId,
      reserveMaxAmount: price.toString(),
      ...(reserveBatch ? {
        authMax: reserveBatch.cumulativeAmount,
        latestBuyerSig: reserveBatch.spendingAuthSig,
        latestSpendingAuthSig: reserveBatch.spendingAuthSig,
        latestReserveAuthSig: reserveBatch.reserveAuthSig,
      } : {}),
    }), metadata);
    this._oneOffChannels.set(channelId, {
      sellerPeerId,
      requestId,
      price,
      cumulative: requiredCumulative,
      reported: 0n,
      confirmed: false,
      ackWaiters: [],
    });

    this._sendOpeningReserveAuth(paymentMux, terms, openingReserve, openingReserveSig, metadata, {
      ...(reserveBatch ? { reserveBatch } : {}),
      oneOffRequestId: requestId,
    });
    debugLog(`[BuyerPayment] One-off channel ${channelId.slice(0, 18)}... sent for request ${requestId} (price=${price}, fee=${requiredCumulative})`);
    return channelId;
  }

  /** The active one-off channel opened for this request, or null. */
  getOneOffChannelForRequest(sellerPeerId: string, requestId: string): string | null {
    for (const [channelId, state] of this._oneOffChannels) {
      if (state.sellerPeerId === sellerPeerId && state.requestId === requestId) return channelId;
    }
    return null;
  }

  isOneOffChannelConfirmed(channelId: string): boolean {
    return this._oneOffChannels.get(channelId)?.confirmed === true;
  }

  /** Resolve true once the seller acknowledges the channel, false on timeout. */
  waitForOneOffAck(channelId: string, timeoutMs: number): Promise<boolean> {
    const state = this._oneOffChannels.get(channelId);
    if (!state) return Promise.resolve(false);
    if (state.confirmed) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (confirmed: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(confirmed);
      };
      const timer = setTimeout(() => {
        state.ackWaiters = state.ackWaiters.filter((waiter) => waiter !== finish);
        finish(false);
      }, timeoutMs);
      timer.unref?.();
      state.ackWaiters.push(finish);
    });
  }

  /**
   * Mark the one-off channel confirmed once the chain shows the seller
   * reserved it: by default its full reserve, or `required` (the opening
   * reserve, which a seller that tops up only after its upstream accepts the
   * create shows alone until then).
   */
  async confirmOneOffChannelOnChain(channelId: string, onChainDeposit: bigint, required?: bigint): Promise<void> {
    const state = this._oneOffChannels.get(channelId);
    if (!state) return;
    const needed = required != null && required > 0n && required < state.price ? required : state.price;
    if (onChainDeposit >= needed) await this._confirmOneOffChannel(channelId, state);
  }

  /**
   * Forget a one-off channel locally once it is closed or abandoned. If it is
   * still open on-chain, the buyer can still requestClose() it. With the
   * amount the chain shows settled, whatever of it was not reported yet is
   * reported as spent, and the amount is stored on the row.
   */
  retireOneOffChannel(
    channelId: string,
    status: typeof CHANNEL_STATUS[keyof typeof CHANNEL_STATUS] = CHANNEL_STATUS.SETTLED,
    settledOnChain?: bigint,
  ): void {
    const state = this._oneOffChannels.get(channelId);
    if (!state) return;
    if (settledOnChain !== undefined) this._reportOneOffSpendUpTo(state, settledOnChain);
    this.forgetOneOffChannel(channelId);
    this._channelStore.updateChannelStatus(channelId, status, settledOnChain?.toString());
  }

  /** Drop a one-off channel's in-memory state, failing anyone still waiting for its AuthAck. The store is not touched. */
  forgetOneOffChannel(channelId: string): void {
    const state = this._oneOffChannels.get(channelId);
    if (!state) return;
    this._oneOffChannels.delete(channelId);
    for (const waiter of state.ackWaiters.splice(0)) waiter(false);
  }

  /**
   * Retire the one-off channel of a create the seller answered without a job.
   * A seller that holds the serious fee until its upstream accepts releases
   * the channel at 0; an older one took the fee before the create was sent.
   * The channel is retired at once; then `readSettled` (one chain read) says
   * what was settled, which is reported and stored on the row. Without a
   * read, or when it fails, the fee is reported in full.
   */
  async retireRefusedOneOffChannel(channelId: string, readSettled: (() => Promise<bigint>) | null): Promise<void> {
    const state = this._oneOffChannels.get(channelId);
    if (!state) return;
    this.retireOneOffChannel(channelId);
    let settled: bigint | undefined;
    if (readSettled) {
      try {
        settled = await readSettled();
      } catch (err) {
        debugWarn(`[BuyerPayment] Could not read refused one-off channel ${channelId.slice(0, 18)}...; reporting its fee: ${err instanceof Error ? err.message : err}`);
      }
    }
    this._reportOneOffSpendUpTo(state, settled ?? state.cumulative);
    if (settled !== undefined) this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.SETTLED, settled.toString());
  }

  /**
   * A create sent on its one-off channel ended with no answer (aborted, timed
   * out, connection lost). The seller may still have had it accepted and
   * taken the serious fee, and no later answer will say so: report the fee
   * now, while the request can still be attributed.
   */
  private _oneOffCreateUnanswered(sellerPeerId: string, requestId: string): void {
    const channelId = this.getOneOffChannelForRequest(sellerPeerId, requestId);
    const state = channelId ? this._oneOffChannels.get(channelId) : undefined;
    if (!state?.confirmed) return;
    this._reportOneOffSpendUpTo(state, state.cumulative);
  }

  /** Report a one-off channel's spend up to `amount` (never past what the buyer signed), once. */
  private _reportOneOffSpendUpTo(state: OneOffChannelState, amount: bigint): void {
    const target = amount < state.cumulative ? amount : state.cumulative;
    if (target <= state.reported) return;
    const delta = target - state.reported;
    state.reported = target;
    this._reportUnitSpend(state.sellerPeerId, state.requestId, delta);
  }

  /**
   * Record that a tracked video job ended without a video (the seller
   * answered FAILED). The seller
   * closes the job's one-off channel at what the buyer signed so far (the
   * serious fee, if any); the buyer forgets the job and the channel, but keeps
   * it stored as active until the close is seen, so it can still be
   * request-closed if the seller never closes it. True when a tracked job was
   * ended.
   */
  recordVideoFailed(sellerPeerId: string, protocol: string, jobId: string): boolean {
    const key = videoJobKey(sellerPeerId, protocol, jobId);
    const job = this._videoJobs.get(key);
    if (!job) return false;
    this._videoJobs.delete(key);
    if (job.oneOffChannelId) {
      this._persistVideoJob(job.oneOffChannelId, null);
      this.retireOneOffChannel(job.oneOffChannelId, CHANNEL_STATUS.ACTIVE);
    }
    debugLog(`[BuyerPayment] Video job ${jobId} failed; its one-off channel is retired`);
    return true;
  }

  private async _confirmOneOffChannel(channelId: string, state: OneOffChannelState): Promise<void> {
    if (!state.confirmed) {
      const channel = this._channelStore.getChannel(channelId);
      if (channel) {
        this._channelStore.upsertChannel({
          ...channel,
          reserveAuthPending: false,
          confirmedReserveAmount: channel.reserveMaxAmount ?? state.price.toString(),
          updatedAt: Date.now(),
        });
        await this._channelStore.flush?.();
      }
      // Re-checked after the flush: an AuthAck and an on-chain confirmation
      // can both get here.
      if (!state.confirmed) {
        state.confirmed = true;
        // The serious fee is not reported here: the seller may hold it until
        // its upstream accepts the create, and release the channel at 0 if not.
        debugLog(`[BuyerPayment] One-off channel confirmed: ${channelId.slice(0, 18)}...`);
      }
    }
    for (const waiter of state.ackWaiters.splice(0)) waiter(true);
  }

  /**
   * Sign a one-off channel's only charge: the video price, after the buyer
   * received the finished video. Anything else is refused: the channel never
   * pays for more than its video, and never before delivery.
   */
  private async _handleOneOffNeedAuth(
    sellerPeerId: string,
    payload: NeedAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<void> {
    const { channelId, requestId } = payload;
    const state = this._oneOffChannels.get(channelId);
    const channel = this._channelStore.getChannel(channelId);
    if (!state || !channel || state.sellerPeerId !== sellerPeerId) return;
    const required = BigInt(payload.requiredCumulativeAmount);
    if (required <= state.cumulative) return;
    const billing = requestId ? this._requestBillingEntries.get(requestId) : undefined;
    if (
      required !== state.price || BigInt(payload.lastRequestCost ?? '0') !== state.price
      || !requestId || !billing?.unitModel || billing.oneOffChannelId !== channelId || !payload.billingUsage
    ) {
      debugWarn(`[BuyerPayment] One-off NeedAuth rejected: request ${requestId ?? 'n/a'} required=${required} price=${state.price}`);
      return;
    }
    let usage: UnitBillingUsage;
    try {
      const observed = billing.observedUnitUsage ?? await this._waitForObservedUnitUsage(requestId, OBSERVED_UNIT_USAGE_WAIT_MS);
      const validated = validateUnitBillingUsageDetails(
        billing.unitModel,
        billing.context,
        payload.billingUsage,
        state.price,
        this._costToleranceFor(billing),
        observed,
      );
      usage = observed ?? validated.usage;
    } catch (err) {
      debugWarn(`[BuyerPayment] One-off NeedAuth billingUsage rejected: ${err instanceof Error ? err.message : err}`);
      return;
    }

    const metadata = this._advanceUsageMetadata(this._channelStore.getChannelMetadata(channel), billing.context.service, {
      amount: state.price,
      inputTokens: 0n,
      cachedInputTokens: 0n,
      outputTokens: 0n,
      requests: 1n,
      outputImages: 0n,
      videoGenerations: countUnits(usage, 'video_generations'),
      videoSeconds: countUnits(usage, 'video_seconds'),
      inputCharacters: countUnits(usage, 'input_characters'),
    });
    const spendingAuth = await this._signAndCommitSpendingAuth(channel, state.price, metadata);
    if (typeof spendingAuth === 'string') return;
    const delivered = state.price - state.reported;
    state.cumulative = state.price;
    state.reported = state.price;
    if (delivered > 0n) this._reportUnitSpend(sellerPeerId, requestId, delivered);
    paymentMux.sendSpendingAuth(spendingAuth);
    this.clearRequestBilling(requestId);
    // The seller closes the channel on receiving this; it pays for nothing else.
    this.retireOneOffChannel(channelId);
  }

  getVerifiedCost(sellerPeerId: string): bigint {
    return this._verifiedCost.get(sellerPeerId) ?? 0n;
  }

  /** Current reserve ceiling for a seller (may be higher than initial after top-ups). */
  getReserveCeiling(sellerPeerId: string): bigint {
    return this._currentReserveCeiling.get(sellerPeerId) ?? this._config.maxReserveAmountUsdc;
  }

  /** Current cumulative signed amount for a seller. */
  getCumulativeAmount(sellerPeerId: string): bigint {
    return this._cumulativeAmount.get(sellerPeerId) ?? 0n;
  }

  /** The highest cumulative the seller has reported accepting on the active channel (0 if none yet). */
  getSellerAcceptedCumulative(sellerPeerId: string): bigint {
    const accepted = this._sellerAccepted.get(sellerPeerId);
    return accepted && accepted.channelId === this.getActiveSession(sellerPeerId)?.sessionId ? accepted.amount : 0n;
  }

  private _recordSellerAccepted(sellerPeerId: string, channelId: string, amount: bigint): void {
    const known = this._sellerAccepted.get(sellerPeerId);
    if (known?.channelId === channelId && known.amount >= amount) return;
    this._sellerAccepted.set(sellerPeerId, { channelId, amount });
  }

  /** Live cumulative token counts for a seller (in-memory, always up-to-date). */
  getCumulativeTokens(sellerPeerId: string): { inputTokens: bigint; outputTokens: bigint } {
    const meta = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    return { inputTokens: meta.cumulativeInputTokens, outputTokens: meta.cumulativeOutputTokens };
  }

  /**
   * Accumulate response token counts and persist to the channel store.
   * Tracks its own running totals independently of signPerRequestAuth metadata,
   * so the persisted data is always up-to-date after each response.
   */
  recordAndPersistTokens(sellerPeerId: string, inputTokens: number, outputTokens: number): void {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;

    const prev = this._responseTokenTotals.get(sellerPeerId) ?? {
      input: Number(session.tokensDelivered),
      output: Number(session.previousConsumption),
      requests: session.requestCount,
    };
    debugLog(
      `[BuyerPayment] recordTokens: thisReq in=${inputTokens} out=${outputTokens} | ` +
      `prevTotal in=${prev.input} out=${prev.output} reqs=${prev.requests}`,
    );
    const totals = {
      input: prev.input + inputTokens,
      output: prev.output + outputTokens,
      requests: prev.requests + 1,
    };
    this._responseTokenTotals.set(sellerPeerId, totals);

    this._channelStore.upsertChannel({
      ...session,
      tokensDelivered: String(totals.input),
      previousConsumption: String(totals.output),
      requestCount: totals.requests,
      updatedAt: Date.now(),
    });
  }

  /** Register which service the buyer requested for a given requestId. */
  trackRequestService(requestId: string, service: string): void {
    this._requestService.track(requestId, service);
  }

  /** Retrieve the tracked service name for a requestId, if any. */
  getTrackedRequestService(requestId: string | undefined): string | undefined {
    return this._requestService.get(requestId);
  }

  trackRequestBilling(requestId: string, entry: BuyerRequestBillingEntry): void {
    this._cleanupRequestBillingCache();
    this._requestService.track(requestId, entry.context.service);
    this._requestBillingEntries.set(requestId, {
      ...entry,
      createdAtMs: Date.now(),
    });
    this._trimRequestBillingCache();
  }

  /** Record unit usage extracted from the response the buyer received, so
   *  NeedAuth validation can cap seller claims at what was actually delivered. */
  recordObservedUnitUsage(requestId: string, usage: UnitBillingUsage): void {
    const entry = this._requestBillingEntries.get(requestId);
    if (entry) entry.observedUnitUsage = usage;
    const waiters = this._observedUsageWaiters.get(requestId);
    if (waiters) {
      this._observedUsageWaiters.delete(requestId);
      for (const waiter of waiters) waiter(usage);
    }
  }

  /** Nothing was delivered for the request: a NeedAuth waiting for it is judged now, as after the wait. */
  private _noObservedUnitUsage(requestId: string): void {
    const entry = this._requestBillingEntries.get(requestId);
    if (entry) entry.notDelivered = true;
    const waiters = this._observedUsageWaiters.get(requestId);
    if (!waiters) return;
    this._observedUsageWaiters.delete(requestId);
    for (const waiter of waiters) waiter(undefined);
  }

  /** Wait for observed unit usage while the buyer's response path catches up. */
  private _waitForObservedUnitUsage(
    requestId: string,
    timeoutMs: number,
  ): Promise<UnitBillingUsage | undefined> {
    const entry = this._requestBillingEntries.get(requestId);
    if (entry?.observedUnitUsage) return Promise.resolve(entry.observedUnitUsage);
    if (entry?.notDelivered) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const onUsage = (usage: UnitBillingUsage | undefined): void => {
        clearTimeout(timer);
        resolve(usage);
      };
      const timer = setTimeout(() => {
        const waiters = this._observedUsageWaiters.get(requestId);
        if (waiters) {
          const index = waiters.indexOf(onUsage);
          if (index >= 0) waiters.splice(index, 1);
          if (waiters.length === 0) this._observedUsageWaiters.delete(requestId);
        }
        resolve(this._requestBillingEntries.get(requestId)?.observedUnitUsage);
      }, timeoutMs);
      timer.unref?.();
      const waiters = this._observedUsageWaiters.get(requestId) ?? [];
      waiters.push(onUsage);
      this._observedUsageWaiters.set(requestId, waiters);
    });
  }

  getRequestBilling(requestId: string): BuyerRequestBillingEntry | undefined {
    this._cleanupRequestBillingCache();
    const entry = this._requestBillingEntries.get(requestId);
    if (!entry) return undefined;
    const { createdAtMs: _createdAtMs, ...publicEntry } = entry;
    return publicEntry;
  }

  /**
   * The one-off channel a video create was paid from, for ResponseAuth
   * verification. Only the create itself is signed with that channel; the
   * seller signs retrieves of the same job with the session channel, so they
   * return null and fall back to it.
   */
  getResponseAuthChannelId(sellerPeerId: string, requestId: string): string | null {
    return this.getOneOffChannelForRequest(sellerPeerId, requestId);
  }

  /** Remember an accepted video job; its price is charged on delivery. */
  trackVideoJob(
    sellerPeerId: string,
    protocol: string,
    jobId: string,
    entry: BuyerRequestBillingEntry,
    requestId?: string,
  ): void {
    const now = Date.now();
    for (const [key, job] of this._videoJobs) {
      if (now - job.createdAtMs > VIDEO_JOB_TTL_MS) this._videoJobs.delete(key);
    }
    const oneOffChannelId = requestId ? this.getOneOffChannelForRequest(sellerPeerId, requestId) ?? undefined : undefined;
    this._videoJobs.set(videoJobKey(sellerPeerId, protocol, jobId), {
      ...entry,
      createdAtMs: now,
      ...(oneOffChannelId ? { oneOffChannelId } : {}),
    });
    if (oneOffChannelId) {
      this._persistVideoJob(oneOffChannelId, { protocol, jobId, createdAtMs: now, entry });
      // The seller accepted the create, so it keeps the serious fee whatever happens to the job.
      const state = this._oneOffChannels.get(oneOffChannelId);
      if (state) this._reportOneOffSpendUpTo(state, state.cumulative);
    }
    while (this._videoJobs.size > MAX_VIDEO_JOBS) {
      const oldest = this._videoJobs.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this._videoJobs.get(oldest);
      this._videoJobs.delete(oldest);
      // Gone for good, also after a restart: a job this buyer stopped tracking is never charged, and a later
      // download of it may already have been taken as delivered.
      if (evicted?.oneOffChannelId) this._persistVideoJob(evicted.oneOffChannelId, null);
    }
  }

  /**
   * Bind a retrieve request to its accepted job so the seller's delivery
   * NeedAuth is validated against the job's own billing facts.
   */
  trackVideoRetrieve(sellerPeerId: string, protocol: string, jobId: string, requestId: string): boolean {
    const job = this._videoJobs.get(videoJobKey(sellerPeerId, protocol, jobId));
    if (!job) return false;
    const { createdAtMs: _createdAtMs, observedUnitUsage: _observed, oneOffChannelId, ...entry } = job;
    this.trackRequestBilling(requestId, entry);
    const tracked = this._requestBillingEntries.get(requestId);
    if (tracked && oneOffChannelId) tracked.oneOffChannelId = oneOffChannelId;
    return true;
  }

  /**
   * Record that the buyer received the finished video. Only now may the
   * seller's NeedAuth for the job's price be signed, and only once.
   * `untracked`: the buyer no longer has the job (it can never be charged).
   * `unsaved`: the delivery is recorded (the seller's charge is signed, so it
   * is paid for what it delivered) but the job could not be removed from
   * storage yet, where a restart would find it again; until that is saved
   * (see `videoDeliveryUnsaved`) the download is not reported as delivered,
   * so a gateway keeps the price held until the charge reaches it.
   */
  recordVideoDelivered(sellerPeerId: string, protocol: string, jobId: string, requestId: string): 'recorded' | 'unsaved' | 'untracked' {
    const key = videoJobKey(sellerPeerId, protocol, jobId);
    const job = this._videoJobs.get(key);
    // The job's own facts, not the request's cache entry, which other requests may have evicted meanwhile.
    const facts = job?.requestFacts;
    if (!job || facts?.kind !== 'video') {
      this._noObservedUnitUsage(requestId);
      return 'untracked';
    }
    const saved = !job.oneOffChannelId || this._persistVideoJob(job.oneOffChannelId, null);
    if (!this._requestBillingEntries.has(requestId)) this.trackVideoRetrieve(sellerPeerId, protocol, jobId, requestId);
    this._videoJobs.delete(key);
    if (!saved) this._unsavedVideoDeliveries.set(key, job.oneOffChannelId!);
    this.recordObservedUnitUsage(requestId, nativeVideoUnitUsage(facts.video));
    return saved ? 'recorded' : 'unsaved';
  }

  /**
   * Whether a delivered job's stored copy is still to be cleared (retried
   * now). While it is, a restart could restore the job, so another download
   * of it is not reported as delivered either; its one-off channel never pays
   * more than the price already signed.
   */
  videoDeliveryUnsaved(sellerPeerId: string, protocol: string, jobId: string): boolean {
    const key = videoJobKey(sellerPeerId, protocol, jobId);
    const channelId = this._unsavedVideoDeliveries.get(key);
    if (channelId === undefined) return false;
    if (!this._persistVideoJob(channelId, null)) return true;
    this._unsavedVideoDeliveries.delete(key);
    return false;
  }

  /** The duration a tracked video job asked for, if it is tracked. */
  videoJobDuration(sellerPeerId: string, protocol: string, jobId: string): number | undefined {
    const facts = this._videoJobs.get(videoJobKey(sellerPeerId, protocol, jobId))?.requestFacts;
    return facts?.kind === 'video' ? facts.video.duration : undefined;
  }

  /** Store (or clear) the undelivered job on its one-off channel row. */
  /** Whether the job is stored as given (true too when its channel is gone: nothing can restore the job). */
  private _persistVideoJob(channelId: string, job: PersistedVideoJob | null): boolean {
    try {
      const channel = this._channelStore.getChannel(channelId);
      if (!channel) return true;
      this._channelStore.upsertChannel({
        ...channel,
        oneOffVideoJob: job ? JSON.stringify(job, (_key, value) => typeof value === 'bigint' ? { $bigint: value.toString() } : value) : null,
        updatedAt: Date.now(),
      });
      return true;
    } catch (err) {
      debugWarn(`[BuyerPayment] Failed to persist video job for ${channelId.slice(0, 18)}...: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private _restoreVideoJob(channel: StoredChannel): void {
    if (!channel.oneOffVideoJob) return;
    try {
      const job = JSON.parse(channel.oneOffVideoJob, (_key, value) => (
        value && typeof value === 'object' && typeof value.$bigint === 'string' ? BigInt(value.$bigint) : value
      )) as PersistedVideoJob;
      if (Date.now() - job.createdAtMs > VIDEO_JOB_TTL_MS) return;
      this._videoJobs.set(videoJobKey(channel.peerId, job.protocol, job.jobId), {
        ...job.entry,
        createdAtMs: job.createdAtMs,
        oneOffChannelId: channel.sessionId,
      });
    } catch (err) {
      debugWarn(`[BuyerPayment] Ignoring unreadable video job on ${channel.sessionId.slice(0, 18)}...: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  clearRequestBilling(requestId: string): void {
    this._requestBillingEntries.delete(requestId);
    this._requestService.take(requestId);
  }

  /**
   * `sellerPeerId` marked `requestId` as covered by a free allowance: forget its
   * billing and refuse any later NeedAuth from that seller claiming a charge for it.
   */
  markRequestCovered(sellerPeerId: string, requestId: string): void {
    this.clearRequestBilling(requestId);
    // A covered worker answer is never signed for: it must not stay owed.
    this._workerDeliveries.markFree(sellerPeerId, requestId);
    // Nothing is owed for it, even once the covered record below expires.
    this._requestLedgers.get(sellerPeerId)?.delete(requestId);
    const key = coveredRequestKey(sellerPeerId, requestId);
    const now = Date.now();
    for (const [id, markedAt] of this._coveredRequests) {
      if (this._coveredRequests.size < MAX_COVERED_REQUESTS && now - markedAt < COVERED_REQUEST_TTL_MS) break;
      this._coveredRequests.delete(id);
    }
    this._coveredRequests.delete(key);
    this._coveredRequests.set(key, now);
  }

  /**
   * A new attempt of `requestId` is going to `sellerPeerId`: a retry keeps the
   * request ID, and if this attempt is paid its NeedAuth is legitimate even when
   * an earlier attempt was covered.
   */
  releaseRequestCoverage(sellerPeerId: string, requestId: string): void {
    this._coveredRequests.delete(coveredRequestKey(sellerPeerId, requestId));
  }

  /** Whether `sellerPeerId` served the current attempt of `requestId` from a free allowance. */
  isRequestCovered(sellerPeerId: string, requestId: string | undefined): boolean {
    return requestId !== undefined && this._coveredRequests.has(coveredRequestKey(sellerPeerId, requestId));
  }

  trackRequestBillingContext(requestId: string, context: UnitBillingContext): void {
    this.trackRequestBilling(requestId, { context });
  }

  /** Get the live response token totals for a seller, or null if none recorded this session. */
  getResponseTokenTotals(sellerPeerId: string): { input: number; output: number; requests: number } | null {
    return this._responseTokenTotals.get(sellerPeerId) ?? null;
  }

  /**
   * Look up an active downward live 402 token quote bound to `(sellerPeerId, provider, service)`.
   * When `provider` is omitted, returns a provider-scoped binding only if unambiguous.
   */
  getLiveTokenQuote(sellerPeerId: string, provider: string | undefined, service: string | undefined): ServicePricing | null {
    if (!service) return null;
    const binding = this._liveTokenQuotes.get(sellerPeerId);
    if (!binding || binding.service !== service) return null;
    if (provider) {
      if (binding.provider !== undefined && binding.provider !== normalizeProvider(provider)) {
        return null;
      }
      return binding.pricing;
    }
    if (binding.provider !== undefined) {
      // Do not guess across providers if the seller announces the same service under multiple providers.
      const providerServices = this._sessionPricing.get(sellerPeerId)?.providerServices;
      if (providerServices) {
        const providersOfferingService = Object.entries(providerServices)
          .filter(([, services]) => Object.prototype.hasOwnProperty.call(services, service));
        if (providersOfferingService.length > 1) return null;
      }
    }
    return binding.pricing;
  }

  /**
   * Return the latest accepted discovery pricing snapshot for `sellerPeerId`
   * when `incomingTimestamp` is strictly older than what is already installed
   * (same timestamp ordering as `syncPeerMetadataPricing`). Returns `null` when
   * the incoming peer view has an equal or newer timestamp or nothing is
   * installed yet.
   */
  getAcceptedAnnouncedPricing(
    sellerPeerId: string,
    incomingTimestamp: number | null,
  ): AcceptedDiscoverySnapshot | null {
    const installed = this._acceptedDiscoverySnapshots.get(sellerPeerId);
    if (!installed || !isOlderMetadataTimestamp(incomingTimestamp, installed.metadataTimestamp)) {
      return null;
    }
    return {
      pricingMap: cloneSessionPricingMap(installed.pricingMap),
      unitBilledServices: new Set(installed.unitBilledServices),
      unitModels: cloneAcceptedUnitModels(installed.unitModels),
      metadataTimestamp: installed.metadataTimestamp,
    };
  }

  /**
   * Return copies of only the selected route's accepted token pricing and unit
   * billing model (plus accepted timestamp) when `incomingTimestamp` is
   * strictly older than the installed discovery snapshot; returns `null` when
   * no newer snapshot replaces the incoming peer view.
   */
  getAcceptedAnnouncedRoutePricing(
    sellerPeerId: string,
    incomingTimestamp: number | null,
    provider: string,
    service: string,
    protocol: ServiceApiProtocol,
  ): AcceptedAnnouncedRoutePricing | null {
    const installed = this._acceptedDiscoverySnapshots.get(sellerPeerId);
    if (!installed || !isOlderMetadataTimestamp(incomingTimestamp, installed.metadataTimestamp)) {
      return null;
    }
    const tokenPricing = announcedPricingFor(installed.pricingMap, provider, service);
    const unitModel = announcedUnitModelFor(installed.unitModels, provider, service, protocol);
    return {
      tokenPricing: { ...tokenPricing },
      ...(unitModel ? { unitModel: cloneUnitBillingModel(unitModel) } : {}),
      metadataTimestamp: installed.metadataTimestamp,
    };
  }

  /**
   * Synchronize freshly discovered peer metadata pricing for a seller.
   * Ignores stale or non-newer peer views before evaluating a lazy pricing-map
   * builder or cloning, clears any live 402 token quote superseded by fresh
   * discovery metadata (newer `metadata.timestamp`, or changed announced
   * pricing/unit models when timestamps are absent), and refreshes the accepted
   * snapshot and active session's announced pricing map and unit-billed service set.
   */
  syncPeerMetadataPricing(
    sellerPeerId: string,
    pricingMapOrBuilder: SessionPricingMap | (() => SessionPricingMap | undefined) | undefined,
    metadataTimestamp: number | null,
    metadataArg?: PeerMetadata,
  ): void {
    if (!pricingMapOrBuilder) return;
    const hasSessionState = this._sessionPricing.has(sellerPeerId)
      || this._liveTokenQuotes.has(sellerPeerId)
      || this.getActiveSession(sellerPeerId) != null;
    const installedSnapshot = this._acceptedDiscoverySnapshots.get(sellerPeerId);
    if (!hasSessionState && !installedSnapshot) return;

    const installedTimestamp = installedSnapshot?.metadataTimestamp ?? null;
    if (metadataTimestamp != null) {
      if (installedTimestamp != null && metadataTimestamp <= installedTimestamp) {
        return;
      }
    } else if (installedTimestamp != null) {
      return;
    }

    const pricingMap = typeof pricingMapOrBuilder === 'function'
      ? pricingMapOrBuilder()
      : pricingMapOrBuilder;
    if (!pricingMap) return;

    const nextUnitBilledServices = collectUnitBilledServices(pricingMap, metadataArg);
    const nextUnitModels = collectAcceptedUnitModels(metadataArg);
    const nextMap = cloneSessionPricingMap(pricingMap);
    if (metadataTimestamp == null) {
      const installedAnnounced = installedSnapshot?.pricingMap;
      const installedUnitBilled = hasSessionState
        ? this._sessionUnitBilledServices.get(sellerPeerId)
        : installedSnapshot?.unitBilledServices;
      if (
        installedAnnounced != null
        && sameSessionPricingMap(installedAnnounced, nextMap)
        && sameStringSet(installedUnitBilled, nextUnitBilledServices)
        && sameAcceptedUnitModels(installedSnapshot!.unitModels, nextUnitModels)
      ) {
        return;
      }
    }

    const binding = this._liveTokenQuotes.get(sellerPeerId);
    if (binding) {
      const refreshed = metadataTimestamp != null
        ? (binding.metadataTimestamp === null || metadataTimestamp > binding.metadataTimestamp)
        : (
          binding.metadataTimestamp === null
          && !sameServicePricing(
            announcedPricingFor(nextMap, binding.provider, binding.service),
            binding.announcedSnapshot,
          )
        );
      if (refreshed) {
        this._liveTokenQuotes.delete(sellerPeerId);
      }
    }

    this._acceptedDiscoverySnapshots.set(sellerPeerId, {
      pricingMap: cloneSessionPricingMap(nextMap),
      unitBilledServices: new Set(nextUnitBilledServices),
      unitModels: nextUnitModels,
      metadataTimestamp,
    });
    if (hasSessionState) {
      this._sessionPricing.set(sellerPeerId, nextMap);
      if (nextUnitBilledServices.size > 0) {
        this._sessionUnitBilledServices.set(sellerPeerId, nextUnitBilledServices);
      } else {
        this._sessionUnitBilledServices.delete(sellerPeerId);
      }
    }
  }

  private _isSessionUnitBilledService(sellerPeerId: string, service: string | undefined): boolean {
    if (!service) return false;
    return this._sessionUnitBilledServices.get(sellerPeerId)?.has(normalizeServiceName(service)) === true;
  }

  /**
   * Get the session pricing for a seller+service (optionally scoped to `provider`).
   * Resolves any active live 402 quote for that route first, then provider-scoped
   * service pricing, provider defaults, service pricing, and session defaults.
   */
  getSessionPricing(sellerPeerId: string, service?: string, provider?: string): ServicePricing | null {
    const liveQuote = this.getLiveTokenQuote(sellerPeerId, provider, service);
    if (liveQuote) return liveQuote;
    const map = this._sessionPricing.get(sellerPeerId);
    return map ? announcedPricingFor(map, provider, service || undefined) : null;
  }

  /** Check if a session has been confirmed via AuthAck. */
  isAuthorized(sellerPeerId: string): boolean {
    return this._confirmedPeers.has(sellerPeerId);
  }

  /** Alias for isAuthorized (used by polling loop). */
  isLockConfirmed(sellerPeerId: string): boolean {
    return this.isAuthorized(sellerPeerId);
  }

  /** Check if the lock was explicitly rejected (not just never-contacted). */
  isLockRejected(sellerPeerId: string): boolean {
    return this._rejectedPeers.has(sellerPeerId);
  }

  /** Mark a peer as having rejected our spending auth. */
  markRejected(sellerPeerId: string): void {
    this._rejectedPeers.add(sellerPeerId);
    debugLog(`[BuyerPayment] Peer ${sellerPeerId.slice(0, 12)}... marked as rejected`);
  }

  getSessionHistory(sellerPeerId: string): StoredChannel[] {
    const session = this._channelStore.getLatestChannelByPeerAndBuyer(
      sellerPeerId,
      'buyer',
      this._identity.wallet.address,
    );
    return session ? [session] : [];
  }

  // ── Deposit operations ──────────────────────────────────────────

  async deposit(amount: bigint): Promise<string> {
    debugLog(`[BuyerPayment] Depositing ${amount} to deposits`);
    const buyer = this._identity.wallet.address;
    return this._depositsClient.deposit(this._signer, buyer, amount);
  }

  async withdraw(amount: bigint): Promise<string> {
    debugLog(`[BuyerPayment] Withdrawing ${amount} from deposits`);
    return this._depositsClient.withdraw(this._signer, this._identity.wallet.address, amount);
  }

  async getBalance(): Promise<{ available: bigint; reserved: bigint }> {
    const buyerAddr = this._identity.wallet.address;
    const info = await this._depositsClient.getBuyerBalance(buyerAddr);
    return { available: info.available, reserved: info.reserved };
  }

  // parseResponseCost removed — cost data now flows through NeedAuth on PaymentMux.
}

function writeDropped(sellerPeerId: string): Error {
  return buyerFault(
    `[BuyerPayment] Authorization for seller ${sellerPeerId.slice(0, 12)}... was dropped: its session was retired, or signed higher, while it was being signed`,
    'buyer-session-state',
  );
}

function videoJobKey(sellerPeerId: string, protocol: string, jobId: string): string {
  return `${sellerPeerId.toLowerCase()}\n${protocol}\n${jobId}`;
}

function imagePromptTokens(billing: BuyerRequestBillingEntry | undefined): number {
  const facts = billing?.requestFacts;
  return facts?.kind === 'image' ? facts.image.promptTokens ?? 0 : 0;
}

export function metadataTimestampOf(metadata: PeerMetadata | undefined): number | null {
  return typeof metadata?.timestamp === 'number' && Number.isFinite(metadata.timestamp)
    ? metadata.timestamp
    : null;
}

function normalizeServiceName(service: string): string {
  return service.trim().toLowerCase();
}

function cloneServicePricingRecord(
  record: Record<string, ServicePricing>,
): Record<string, ServicePricing> {
  const out: Record<string, ServicePricing> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = { ...value };
  }
  return out;
}

function cloneProviderDefaults(
  providerDefaults: Record<string, ServicePricing>,
): Record<string, ServicePricing> {
  const out: Record<string, ServicePricing> = {};
  for (const [provider, value] of Object.entries(providerDefaults)) {
    out[normalizeProvider(provider)] = { ...value };
  }
  return out;
}

function cloneProviderServices(
  providerServices: Record<string, Record<string, ServicePricing>>,
): Record<string, Record<string, ServicePricing>> {
  const out: Record<string, Record<string, ServicePricing>> = {};
  for (const [provider, services] of Object.entries(providerServices)) {
    out[normalizeProvider(provider)] = cloneServicePricingRecord(services);
  }
  return out;
}

function cloneSessionPricingMap(pricingMap: SessionPricingMap): SessionPricingMap {
  return {
    defaults: { ...pricingMap.defaults },
    services: cloneServicePricingRecord(pricingMap.services),
    ...(pricingMap.providerDefaults ? { providerDefaults: cloneProviderDefaults(pricingMap.providerDefaults) } : {}),
    ...(pricingMap.providerServices ? { providerServices: cloneProviderServices(pricingMap.providerServices) } : {}),
  };
}

/**
 * Whether an incoming peer view timestamp is strictly older than an already
 * accepted metadata timestamp (a timestamp-less view is older than a
 * timestamped snapshot; equal or newer timestamps are not older).
 */
function isOlderMetadataTimestamp(
  incomingTimestamp: number | null,
  installedTimestamp: number | null,
): boolean {
  if (installedTimestamp === null) return false;
  return incomingTimestamp === null || incomingTimestamp < installedTimestamp;
}

export function announcedPricingFor(
  pricingMap: SessionPricingMap,
  provider: string | undefined,
  service: string | undefined,
): ServicePricing {
  if (provider) {
    const normalized = normalizeProvider(provider);
    if (service !== undefined) {
      const scoped = pricingMap.providerServices?.[normalized]?.[service];
      if (scoped) return scoped;
    }
    const providerDefault = pricingMap.providerDefaults?.[normalized];
    if (providerDefault) return providerDefault;
  }
  if (service !== undefined) {
    const servicePricing = pricingMap.services[service];
    if (servicePricing) return servicePricing;
  }
  return pricingMap.defaults;
}

function sameServicePricingRecord(
  a: Record<string, ServicePricing> | undefined,
  b: Record<string, ServicePricing> | undefined,
): boolean {
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!b || !Object.prototype.hasOwnProperty.call(b, key) || !sameServicePricing(a![key], b[key])) {
      return false;
    }
  }
  return true;
}

function sameSessionPricingMap(a: SessionPricingMap, b: SessionPricingMap): boolean {
  if (!sameServicePricing(a.defaults, b.defaults)) return false;
  if (!sameServicePricingRecord(a.services, b.services)) return false;
  if (!sameServicePricingRecord(a.providerDefaults, b.providerDefaults)) return false;
  const aProviders = a.providerServices ? Object.keys(a.providerServices) : [];
  const bProviders = b.providerServices ? Object.keys(b.providerServices) : [];
  if (aProviders.length !== bProviders.length) return false;
  for (const provider of aProviders) {
    const normalized = normalizeProvider(provider);
    if (!b.providerServices || !sameServicePricingRecord(a.providerServices![provider], b.providerServices[normalized])) {
      return false;
    }
  }
  return true;
}

function sameStringSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  const aSize = a?.size ?? 0;
  if (aSize !== b.size) return false;
  if (aSize === 0) return true;
  for (const item of b) {
    if (!a!.has(item)) return false;
  }
  return true;
}

function collectUnitBilledServices(
  pricingMap: SessionPricingMap | undefined,
  metadata: PeerMetadata | undefined,
): Set<string> {
  const services = new Set<string>();
  const addService = (service: string): void => {
    const normalized = normalizeServiceName(service);
    if (normalized.length > 0) services.add(normalized);
  };
  for (const service of pricingMap?.unitBilledServices ?? []) {
    addService(service);
  }
  for (const provider of metadata?.providers ?? []) {
    for (const [service, protocols] of Object.entries(provider.serviceApiProtocols ?? {})) {
      if (protocols.some((proto) => isUnitBilledProtocol(proto))) {
        addService(service);
      }
    }
    for (const service of Object.keys(provider.serviceUnitBillingModels ?? {})) {
      addService(service);
    }
  }
  return services;
}

function cloneUnitBillingModel(model: UnitBillingModelV1): UnitBillingModelV1 {
  return {
    version: model.version,
    components: model.components.map((component) => ({
      unit: component.unit,
      priceUsd: component.priceUsd,
      ...(component.match ? { match: { ...component.match } } : {}),
    })),
  };
}

function cloneAcceptedUnitModels(unitModels: AcceptedUnitBillingModels): AcceptedUnitBillingModels {
  const out: AcceptedUnitBillingModels = Object.create(null) as AcceptedUnitBillingModels;
  for (const [provider, services] of Object.entries(unitModels)) {
    const normalizedProvider = normalizeProvider(provider);
    const targetServices = (out[normalizedProvider] ??=
      Object.create(null) as Record<string, Partial<Record<ServiceApiProtocol, UnitBillingModelV1>>>);
    for (const [service, protocols] of Object.entries(services)) {
      const targetProtocols = (targetServices[service] ??=
        Object.create(null) as Partial<Record<ServiceApiProtocol, UnitBillingModelV1>>);
      for (const [protocol, model] of Object.entries(protocols)) {
        if (model) {
          targetProtocols[protocol as ServiceApiProtocol] = cloneUnitBillingModel(model);
        }
      }
    }
  }
  return out;
}

function collectAcceptedUnitModelsFromMerged(
  merged: ReturnType<typeof mergeProviderAnnouncements>['providerServiceUnitBillingModels'],
): AcceptedUnitBillingModels {
  return cloneAcceptedUnitModels(
    Object.fromEntries(Object.entries(merged).map(([provider, { services }]) => [provider, services])),
  );
}

function collectAcceptedUnitModels(metadata: PeerMetadata | undefined): AcceptedUnitBillingModels {
  if (!metadata?.providers?.length) return Object.create(null) as AcceptedUnitBillingModels;
  return collectAcceptedUnitModelsFromMerged(
    mergeProviderAnnouncements(metadata.providers).providerServiceUnitBillingModels,
  );
}

function pricingMapFromMergedProviders(
  merged: ReturnType<typeof mergeProviderAnnouncements>['providerPricing'],
  metadata: PeerMetadata | undefined,
): SessionPricingMap {
  const { services, providerDefaults, providerServices } = buildProviderPricingMaps(merged);
  const firstDefaults = Object.values(providerDefaults)[0];
  const unitBilledServices = [...collectUnitBilledServices(undefined, metadata)];
  return {
    defaults: firstDefaults ? { ...firstDefaults } : { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
    services,
    ...(Object.keys(providerDefaults).length > 0 ? { providerDefaults } : {}),
    ...(Object.keys(providerServices).length > 0 ? { providerServices } : {}),
    ...(unitBilledServices.length > 0 ? { unitBilledServices } : {}),
  };
}

export function announcedUnitModelFor(
  unitModels: AcceptedUnitBillingModels | undefined,
  provider: string,
  service: string,
  protocol: ServiceApiProtocol,
): UnitBillingModelV1 | undefined {
  if (!unitModels) return undefined;
  const normalizedProvider = normalizeProvider(provider);
  if (!Object.prototype.hasOwnProperty.call(unitModels, normalizedProvider)) return undefined;
  const providerModels = unitModels[normalizedProvider];
  if (!providerModels || !Object.prototype.hasOwnProperty.call(providerModels, service)) return undefined;
  const serviceModels = providerModels[service];
  if (!serviceModels || !Object.prototype.hasOwnProperty.call(serviceModels, protocol)) return undefined;
  return serviceModels[protocol];
}

function sameUnitBillingModel(a: UnitBillingModelV1 | undefined, b: UnitBillingModelV1 | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.version !== b.version || a.components.length !== b.components.length) return false;
  for (let i = 0; i < a.components.length; i += 1) {
    const ca = a.components[i]!;
    const cb = b.components[i]!;
    if (ca.unit !== cb.unit || !Object.is(ca.priceUsd, cb.priceUsd)) return false;
    const ma = ca.match;
    const mb = cb.match;
    const aKeys = ma ? Object.keys(ma).filter((k) => ma[k as keyof typeof ma] !== undefined) : [];
    const bKeys = mb ? Object.keys(mb).filter((k) => mb[k as keyof typeof mb] !== undefined) : [];
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!mb || ma![key as keyof typeof ma] !== mb[key as keyof typeof mb]) return false;
    }
  }
  return true;
}

function sameAcceptedUnitModels(a: AcceptedUnitBillingModels, b: AcceptedUnitBillingModels): boolean {
  const aProviders = Object.keys(a);
  const bProviders = Object.keys(b);
  if (aProviders.length !== bProviders.length) return false;
  for (const provider of aProviders) {
    if (!Object.prototype.hasOwnProperty.call(b, provider)) return false;
    const aServices = a[provider]!;
    const bServices = b[provider]!;
    const aServiceKeys = Object.keys(aServices);
    const bServiceKeys = Object.keys(bServices);
    if (aServiceKeys.length !== bServiceKeys.length) return false;
    for (const service of aServiceKeys) {
      if (!Object.prototype.hasOwnProperty.call(bServices, service)) return false;
      const aProtocols = aServices[service]!;
      const bProtocols = bServices[service]!;
      const aProtoKeys = Object.keys(aProtocols);
      const bProtoKeys = Object.keys(bProtocols);
      if (aProtoKeys.length !== bProtoKeys.length) return false;
      for (const proto of aProtoKeys) {
        if (!Object.prototype.hasOwnProperty.call(bProtocols, proto)) return false;
        if (!sameUnitBillingModel(aProtocols[proto as ServiceApiProtocol], bProtocols[proto as ServiceApiProtocol])) {
          return false;
        }
      }
    }
  }
  return true;
}
