import { hexlify, keccak256, MaxUint256, randomBytes, verifyTypedData } from 'ethers';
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
import { DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS } from '@antseed/protocol/messages';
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
} from '@antseed/protocol/signatures';
import type { SpendingAuthMessage, SpendingAuthMetadata } from '@antseed/protocol/signatures';
import { decodeWorkerTail, MAX_WORKERS_PER_CHANNEL, withWorkerAttribution, workerTailProblem } from '@antseed/protocol/worker-attribution';
import { debugLog, debugWarn } from './debug.js';
import { peerIdToAddress, type PeerId } from '@antseed/protocol/peer-id';
import type { SellerAddressResolver } from './seller-address-resolver.js';
import type { PeerMetadata } from '@antseed/protocol/peer-metadata';
import { BuyerChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from './channel-store-types.js';
import {
  advanceUsageMetadata,
  normalizeRequestUsageDelta,
  RequestServiceTracker,
} from './channel-usage-accounting.js';
import {
  estimateCostFromBytes,
  computeCostUsdc,
  computeUsageCostUsdc,
  type ServicePricing,
  type UsageCounts,
} from './pricing.js';
import type { UnitBillingContext, UnitBillingModelV1, UnitBillingUnitV1, UnitBillingUsage } from '@antseed/protocol/billing';
import type { BillingRequestFacts } from './unit-billing.js';
import { evaluateUnitBilling, unitUsageFromReport, unitUsageToBillingReport, validateUnitBillingUsage } from '@antseed/protocol/billing';
import { isUnitBilledProtocol, nativeVideoUnitUsage } from './unit-billing.js';
import { AntseedRequestError, buyerFault, faultCodeOf } from './errors.js';
import type { WorkerPaymentProof, WorkerUsage } from './worker-e2e.js';
import { WorkerDeliveryTracker, type WorkerDelivery } from './worker-delivery-tracker.js';

/** Default tolerance: accept seller claims up to 1.4x buyer's estimate. */
const DEFAULT_COST_TOLERANCE = 1.4;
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

function validateUnitNormalizedCost(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  usage: UnitBillingUsage,
): bigint {
  return evaluateUnitBilling(model, context, usage);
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
  /** Max ratio of seller-claimed cost to buyer's bytes/4 estimate. Default: 1.4. */
  costToleranceMultiplier?: number;
  /** Disable per-service attribution in metadata v2. Default: false. */
  disableMetadataV2Services?: boolean;
  dataDir: string;
}

/** A wire cost that is a positive integer; malformed values are judged later, where they are caught. */
/** Why a NeedAuth for a colony-pool request must not be signed, or null when it may be judged as usual. */
function workerDeliveryProblem(
  delivery: WorkerDelivery,
  payload: NeedAuthPayload,
  pricing: ServicePricing | null | undefined,
  unitBilled: boolean,
): string | null {
  // Before anything is priced: a request sent free owes nothing, whatever the session's paid pricing says.
  if (delivery.free && (hasPositiveCost(payload.lastRequestCost) || payload.billingUsage != null)) {
    return 'it was sent as a free request, so its answer owes nothing';
  }
  if (delivery.state === 'pending') return 'the worker\'s answer was not verified in time';
  if (delivery.state === 'failed' || !delivery.usage) return 'the worker\'s answer did not verify';
  const problem = billedPastWorkerUsage(delivery.usage, payload, pricing, unitBilled);
  // A pool seller on an older release bills one usage shape by its older reading: its claim holds when it fits
  // the worker's authenticated usage read that way (never the pool's clear copy).
  const older = delivery.usage.beforeDetailsSubset;
  if (problem && older && billedPastWorkerUsage(older, payload, pricing, unitBilled) === null) return null;
  return problem;
}

/** Why a claim bills past the worker's authenticated `usage` (in one reading of it), or null when it fits. */
function billedPastWorkerUsage(
  usage: { inputTokens: bigint; cachedInputTokens: bigint; outputTokens: bigint },
  payload: NeedAuthPayload,
  pricing: ServicePricing | null | undefined,
  unitBilled: boolean,
): string | null {
  const input = BigInt(payload.inputTokens ?? '0');
  const cached = BigInt(payload.cachedInputTokens ?? '0');
  const output = BigInt(payload.outputTokens ?? '0');
  // The fresh count the cost checks below price, derived the same way they derive it.
  const fresh = payload.freshInputTokens != null
    ? BigInt(payload.freshInputTokens)
    : cached > 0n ? (input > cached ? input - cached : 0n) : input;
  // The worker's counts are read as the seller bills them, where fresh is the input less its cache hits.
  const authenticatedFresh = usage.inputTokens > usage.cachedInputTokens ? usage.inputTokens - usage.cachedInputTokens : 0n;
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
    const allowed = computeUsageCostUsdc(usage, pricing);
    if (BigInt(payload.lastRequestCost) > allowed) {
      return `billed cost ${payload.lastRequestCost} exceeds ${allowed} for the worker's authenticated usage`;
    }
  }
  return null;
}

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
   * Above `costUsdc`, the cost of the same answer as an older seller reads its usage
   * (`extractUsageBeforeDetailsSubset`): the most its NeedAuth claim for the response counts as
   * verified. Set only when that reading costs more, and never on an answer with refused images, which
   * no other reading makes payable. The buyer's own signing still pays `costUsdc`.
   */
  olderSellerCostUsdc?: bigint;
  /** The attempt ended after it was sent, with no answer. */
  cutOff?: boolean;
  /** Its cost is counted already (no claim can count it again); only its usage is still to be attributed. */
  costCounted?: boolean;
  /**
   * The seller sent a zero-cost frame for it (its stream opened with a 200 and failed later, say).
   * The buyer does not pay it on its own signing. A later claim that names it still counts, and a
   * new delivery under the same request ID replaces the record.
   */
  sellerBilledNothing?: boolean;
  /**
   * The answer's images have another size than asked for: `all` of them, so nothing is owed for it, or
   * `some`, so `costUsdc` leaves those out. A seller that charges for them anyway carries that charge in
   * every later total, so the channel is signed only up to verified cost (see `_disputedChannels`).
   */
  refused?: 'all' | 'some';
  /** With `some`: what `costUsdc` holds for the accepted images. It is paid exactly; without it, all of `costUsdc` is. */
  imageCostUsdc?: bigint;
  /** A received response's service and usage, attributed to it if the buyer's signing before a close pays it. */
  service?: string;
  /**
   * The price the request was sent for (null: the buyer knew none). The seller's charge for the
   * response is judged at it, whatever price the session holds by then.
   */
  sentPricing?: ServicePricing | null;
  usage?: { inputTokens: bigint; cachedInputTokens: bigint; outputTokens: bigint; unitUsage?: UnitBillingUsage };
}

/** An open channel a new one is opened to replace, with what was signed on it when its release was counted. */
export interface ReplacedChannel {
  channelId: string;
  signed: bigint;
  /** The paid requests that can still be answered on it: those sent before the seller refused one there. */
  sentBefore?: ReadonlySet<string>;
}

/**
 * The channel to replace is not the live one any more, has more signed, or has an answer still to be paid on it: what it
 * releases has to be counted again.
 */
export class ReplacementOutdatedError extends AntseedRequestError {}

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
 * live, before the write or during it. `refused`: the buyer refused an answer
 * while this one was signed or stored, and it signs more than verified cost.
 * Nothing is left of it: the caller works the amount out again.
 */
type CommitOutcome = 'committed' | 'superseded' | 'retired' | 'refused';
type DroppedCommit = Exclude<CommitOutcome, 'committed'>;

/** The fields of a stored channel that hold its latest signed authorization, and the credit counted against it. */
type SignedFields = Pick<StoredChannel, 'authMax' | 'latestBuyerSig' | 'latestSpendingAuthSig' | 'latestMetadata' | 'workerCreditDue'>;

function signedFields({ authMax, latestBuyerSig, latestSpendingAuthSig, latestMetadata, workerCreditDue }: StoredChannel): SignedFields {
  return { authMax, latestBuyerSig, latestSpendingAuthSig, latestMetadata, workerCreditDue };
}
const NOTHING_SIGNED: SignedFields = {
  authMax: '0', latestBuyerSig: null, latestSpendingAuthSig: null, latestMetadata: null, workerCreditDue: null,
};

/** The fields of a stored channel that hold its reserve: what was authorized last, and what is known to be locked. */
function reserveFields({
  deadline, reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount,
}: StoredChannel): Partial<StoredChannel> {
  return {
    deadline, reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount,
  };
}

/** An authorization that is stored but not decided on yet (see `_unapproved`). */
interface UnapprovedAuth {
  signature: string | null;
  /** What was approved before it. */
  approved: SignedFields;
  /** The buyer refused an answer on its channel since. */
  refused: boolean;
  /** Something else was written to its channel since, with the approved authorization. */
  overwritten: boolean;
}

/** requestId -> a verified worker answer's counted cost not yet credited to its worker, oldest first. */
type WorkerCreditDue = Map<string, { worker: string; owed: bigint }>;
/** Worker credit a signing step leaves owed, and the verified cost it was counted against: stored with the SpendingAuth. */
type WorkerCreditState = { due: WorkerCreditDue; verifiedCost: bigint };

/** StoredChannel.workerCreditDue for `state`, stored with the authorization signing `cumulative`; null when no worker is owed anything. */
function encodeWorkerCredit({ due, verifiedCost }: WorkerCreditState, cumulative: bigint): string | null {
  if (due.size === 0) return null;
  return JSON.stringify({
    verifiedCost: verifiedCost.toString(),
    cumulative: cumulative.toString(),
    due: [...due].map(([requestId, { worker, owed }]) => [requestId, worker, owed.toString()]),
  });
}

/**
 * `channel` with its verified cost and whether it is disputed (see `_disputedChannels`) in its stored credit, whatever
 * wrote that last. The signed amount can be ahead of verified cost: a restart must not take that headroom as verified.
 * Nothing is stored when it is not ahead and nothing else is to remember. A dispute once stored stays.
 */
function withVerifiedCost(channel: StoredChannel, disputed: boolean, verifiedCost: bigint): StoredChannel {
  const stored = parseWorkerCredit(channel.workerCreditDue);
  const refused = disputed || stored?.refused === true ? { refused: true } : {};
  // Worker credit still owed is stored with the verified cost it was counted against: keep that.
  if (stored && workerCreditOf(stored) && stored.due.length > 0) return { ...channel, workerCreditDue: JSON.stringify({ ...stored, ...refused }) };
  if (!refused.refused && verifiedCost === BigInt(channel.authMax)) return { ...channel, workerCreditDue: null };
  return {
    ...channel,
    workerCreditDue: JSON.stringify({ verifiedCost: verifiedCost.toString(), cumulative: channel.authMax, due: [], ...refused }),
  };
}

/** StoredChannel.workerCreditDue as it was written: other than an object only when something else wrote it. */
type StoredWorkerCredit = { verifiedCost: string; cumulative: string; due: Array<[string, string, string]>; refused?: unknown };

function parseWorkerCredit(stored: string | null | undefined): StoredWorkerCredit | null {
  if (!stored) return null;
  try {
    return JSON.parse(stored) as StoredWorkerCredit | null;
  } catch {
    return null;
  }
}

function workerCreditOf(parsed: StoredWorkerCredit | null): (WorkerCreditState & { cumulative: bigint }) | null {
  if (!parsed) return null;
  try {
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
 * What a stored channel's `workerCreditDue` says: the worker credit still owed, whether the buyer refused images on it,
 * and the cost verified on it, which is its signed amount unless another was stored with that (or one past it).
 */
function storedCreditState({ authMax, workerCreditDue }: StoredChannel): WorkerCreditState & { refused: boolean } {
  const signed = BigInt(authMax);
  const parsed = parseWorkerCredit(workerCreditDue);
  const credit = workerCreditOf(parsed);
  return {
    due: credit?.due ?? new Map(),
    verifiedCost: credit && (credit.cumulative === signed || credit.verifiedCost > signed) ? credit.verifiedCost : signed,
    refused: parsed?.refused === true,
  };
}

/** Signed metadata read back; null when it is none, or of a version this buyer does not sign. */
function decodedMetadata(encoded: string | null): SpendingAuthMetadata | null {
  try {
    const { version: _version, workers, ...metadata } = decodeSpendingAuthMetadata(encoded ?? '0x');
    return workers?.length ? { ...metadata, workers } : metadata;
  } catch {
    return null;
  }
}

/** The workers stored metadata credits, whatever its version; null when it credits none, or is no metadata at all. */
function readableWorkerTail(encoded: string | null): SpendingAuthMetadata['workers'] | null {
  try {
    return encoded ? decodeWorkerTail(encoded) : null;
  } catch {
    return null;
  }
}

/** Whether `incoming`, signed for `amount`, credits a worker less than `stored` does, or more in all than it signs: a pool's seller keeps no such authorization. */
function losesWorkerCredit(stored: string | null, incoming: string | null, amount: bigint): boolean {
  try {
    return workerTailProblem(incoming || '0x', amount, stored ? decodeWorkerTail(stored) : null) !== null;
  } catch {
    return true;
  }
}

type UsageCounters = ReturnType<typeof usageCounters>;

/** The usage the metadata of a signed authorization counts; nothing for metadata that cannot be read. */
function usageCounters(encoded: string | null) {
  const metadata = decodedMetadata(encoded);
  return {
    inputTokens: metadata?.cumulativeInputTokens ?? 0n,
    outputTokens: metadata?.cumulativeOutputTokens ?? 0n,
    requests: metadata?.cumulativeRequestCount ?? 0n,
    outputImages: metadata?.cumulativeOutputImages ?? 0n,
    videoGenerations: metadata?.cumulativeVideoGenerations ?? 0n,
    videoSeconds: metadata?.cumulativeVideoSeconds ?? 0n,
    inputCharacters: metadata?.cumulativeInputCharacters ?? 0n,
    cachedInputTokens: (metadata?.services ?? []).reduce((sum, { cumulativeCachedInputTokens }) => sum + cumulativeCachedInputTokens, 0n),
  };
}

/** Whether `stored`, the metadata of a signed authorization, counts more usage than `incoming`, or more credit for any worker. */
function countsMoreThan(stored: string | null, incoming: string | null): boolean {
  const mine = usageCounters(stored);
  const other = usageCounters(incoming);
  return (Object.keys(mine) as Array<keyof UsageCounters>).some((counter) => mine[counter] > other[counter])
    || losesWorkerCredit(stored, incoming, MaxUint256);
}

/** What a frame's reported tokens cost at `pricing`; nothing when the buyer knows no price. */
function reportedTokenCost(payload: NeedAuthPayload, pricing: ServicePricing | null): bigint {
  if (!pricing) return 0n;
  const input = BigInt(payload.inputTokens ?? '0');
  const cached = BigInt(payload.cachedInputTokens ?? '0');
  // Sellers that don't report fresh input count cached tokens as part of the input.
  const fresh = payload.freshInputTokens != null
    ? BigInt(payload.freshInputTokens)
    : cached > 0n ? BigInt(Math.max(0, Number(input) - Number(cached))) : input;
  return computeCostUsdc(Number(fresh), Number(BigInt(payload.outputTokens ?? '0')), pricing, Number(cached));
}

/** The token counts a frame claims, each priced on its own. One that is no count reads as none. */
function claimedTokens(claim: NeedAuthPayload): { fresh: bigint; cached: bigint; output: bigint } {
  const count = (reported: string | undefined): bigint => {
    try {
      const value = BigInt(reported ?? '0');
      return value > 0n ? value : 0n;
    } catch {
      return 0n;
    }
  };
  const input = count(claim.inputTokens);
  const cached = count(claim.cachedInputTokens);
  const fresh = claim.freshInputTokens != null ? count(claim.freshInputTokens) : input > cached ? input - cached : 0n;
  return { fresh, cached, output: count(claim.outputTokens) };
}

/** The token counts of a response, as `claimedTokens` splits them. */
function observedTokens(usage: DeliveredResponse['usage']): { fresh: bigint; cached: bigint; output: bigint } {
  const { inputTokens: input, cachedInputTokens: cached, outputTokens: output } = usage ?? { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n };
  return { fresh: input > cached ? input - cached : 0n, cached, output };
}

/**
 * `claim` for an answer with refused images, without them: the accepted images at their exact price, and the tokens the
 * seller itself reports, up to what the buyer counted. Tokens it reports none of are not added: it bills nothing for them.
 */
function withoutRefusedImages(claim: NeedAuthPayload, record: DeliveredResponse, pricing: ServicePricing | null): NeedAuthPayload {
  const least = (...amounts: bigint[]): bigint => amounts.reduce((a, b) => (b < a ? b : a));
  const claimed = claimedTokens(claim);
  const seen = observedTokens(record.usage);
  // Each priced component on its own: cached input claimed as fresh would raise the price.
  const fresh = least(claimed.fresh, seen.fresh);
  const cached = least(claimed.cached, seen.cached);
  const corrected: NeedAuthPayload = {
    ...claim,
    // The input that is paid for: the counts signed with the charge say no more than it covers.
    inputTokens: (fresh + cached).toString(),
    cachedInputTokens: cached.toString(),
    freshInputTokens: fresh.toString(),
    outputTokens: least(claimed.output, seen.output).toString(),
    billingUsage: record.usage?.unitUsage ? unitUsageToBillingReport(record.usage.unitUsage) : undefined,
  };
  const payable = (record.imageCostUsdc ?? record.costUsdc) + reportedTokenCost(corrected, pricing);
  return { ...corrected, lastRequestCost: least(BigInt(claim.lastRequestCost ?? '0'), payable, record.costUsdc).toString() };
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
  /** sellerPeerId -> the IDs of those requests */
  private readonly _inFlightRequestIds = new Map<string, Set<string>>();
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
  // signed yet. An answer priced at zero owes nothing, unless an older pool
  // seller's reading of it (`olderSellerCostUsdc`) prices it above zero.
  private readonly _workerDeliveries: WorkerDeliveryTracker = new WorkerDeliveryTracker((sellerPeerId: string, requestId: string): boolean => {
    const record = this._requestLedgers.get(sellerPeerId)?.get(requestId);
    return (record?.costUsdc ?? 0n) > 0n || (record?.olderSellerCostUsdc ?? 0n) > 0n
      || this._workerCreditDue.get(sellerPeerId)?.has(requestId) === true;
  });
  /**
   * requestId -> trusted buyer-owned billing identity, request facts, and mode.
   *
   * Used by NeedAuth validation so seller-reported billingUsage cannot choose
   * the provider, protocol, service, billing model, or size/quality tier after
   * the fact.
   */
  private readonly _requestBillingEntries = new Map<string, StoredBuyerRequestBillingEntry>();
  /** Requests still running: their billing entry neither expires nor makes room for another. */
  private readonly _heldRequestBilling = new Set<string>();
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
   * Sellers on whose active channel the buyer refused (part of) an answer for its images' size. The seller's running
   * total may hold that charge, which a later prompt or 402 does not name, so the overdraft window is closed: nothing
   * past verified cost is signed. No frame reopens it, since a seller can always contradict one with the next: it
   * stays so until a new channel. Stored with the channel, for a restart.
   */
  private readonly _disputedChannels = new Set<string>();
  /** sellerPeerId -> the channel its per-seller state here (verified cost, request records, dispute) is for. */
  private readonly _stateChannel = new Map<string, string>();
  /** sellerPeerId -> an external authorization being stored (see `commitExternalAuthorization`). */
  private readonly _adopting = new Map<string, StoredChannel>();
  /**
   * channelId -> an authorization that is being stored. A store can show it from the start of that write, but it counts,
   * and is sent, only once it is approved and stored: no answer refused meanwhile leaves it past verified cost. A store that
   * takes its time asks for that as the last step of its write (see `commitAuthorization`), others are done by then.
   * Until then every read here gives the approved one before it (see `_approved`), and so does every other write to the
   * channel: a refusal takes it back in the same write that records the refusal. One whose write failed stays here.
   */
  private readonly _unapproved = new Map<string, UnapprovedAuth>();
  /** channelId -> the tail of the queue of durable writes to it (see `_withWriteLock`). */
  private readonly _channelWrites = new Map<string, Promise<unknown>>();
  private readonly _observedUsageWaiters = new Map<string, Array<(usage: UnitBillingUsage | undefined) => void>>();

  /** sellerPeerId -> full pricing map (defaults + per-service overrides from peer metadata / 402) */
  private readonly _sessionPricing = new Map<string, { defaults: ServicePricing; services: Record<string, ServicePricing> }>();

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

  /** The ID `channelId` is stored under, whatever its channel's status: hex digits in either case name the same channel. */
  storedChannelId(sellerPeerId: string, channelId: string): string {
    const canonical = channelId.toLowerCase();
    return [this._stateChannel.get(sellerPeerId), this.getActiveSession(sellerPeerId)?.sessionId].find((id) => id?.toLowerCase() === canonical)
      ?? (this._channelStore.getChannelIgnoringCase?.(channelId) ?? this._channelStore.getChannel(channelId))?.sessionId
      ?? canonical;
  }

  /**
   * Store an authorization signed outside this manager, then adopt it. No other authorization for the seller is signed
   * meanwhile. Rejects with nothing stored when it is stale (see `_isStaleExternal`), or signs more on a channel with
   * answers still to be counted, which would be counted twice if it holds them. One that signs more is the last word on
   * answers the seller billed nothing for: a bill that comes later counts none of them again. Rejects with nothing adopted
   * when another channel took its place while it was stored. `activeBefore`: the seller's active channel when it came in.
   */
  async commitExternalAuthorization(
    external: StoredChannel,
    activeBefore = this.getActiveSession(external.peerId)?.sessionId ?? null,
  ): Promise<void> {
    this._assertOwnAuthorization(external);
    const { peerId } = external;
    await this._withSellerLock(peerId, () => {
      const sessionId = this.storedChannelId(peerId, external.sessionId);
      return this._withWriteLock(sessionId, () => this._commitExternal(external, sessionId, activeBefore));
    });
  }

  private async _commitExternal(external: StoredChannel, sessionId: string, activeBefore: string | null): Promise<void> {
    const { peerId } = external;
    const stored = this._storedChannel(sessionId);
    if (this._isStaleExternal({ ...external, sessionId }, stored, activeBefore)) throw writeDropped(peerId);
    const signsMore = stored !== null
      && (BigInt(external.authMax) > BigInt(stored.authMax) || countsMoreThan(external.latestMetadata, stored.latestMetadata));
    if (signsMore && this._hasUnsignedAnswers(peerId)) {
      throw buyerFault(
        `[BuyerPayment] Refusing a newer external authorization for seller ${peerId.slice(0, 12)}...: answers received on its channel are still `
        + 'to be counted, and it does not tell whether it counts them',
        'buyer-session-state',
      );
    }
    const channel = this._withKnownChannelState({ ...external, sessionId }, stored);
    const before = this._stateChannel.get(peerId);
    this._adopting.set(peerId, channel);
    try {
      await this._storeUnapproved(channel, this._signedMetadata(channel).services, this._holdBack(channel, stored));
    } finally {
      this._adopting.delete(peerId);
    }
    const now = this._stateChannel.get(peerId);
    const replaced = now !== undefined && now !== before && now !== channel.sessionId;
    this._unapproved.delete(sessionId);
    if (replaced || !this._isLive(channel)) throw writeDropped(peerId);
    this._adopt(channel, external.reserveSalt == null);
    if (!signsMore) return;
    const ledger = this._requestLedgers.get(peerId);
    for (const [requestId, record] of ledger ?? []) if (record.sellerBilledNothing) ledger!.delete(requestId);
  }

  /**
   * Whether storing `external` would undo something newer: its seller's channel was replaced since it came in, its own
   * channel is stored but no longer the live one, or that channel has more signed, more credited to a worker, or more
   * counted at the same amount. Also one that credits its workers more than it signs: nothing could be signed after it.
   */
  private _isStaleExternal(external: StoredChannel, stored: StoredChannel | null, activeBefore: string | null): boolean {
    const active = this.getActiveSession(external.peerId)?.sessionId ?? null;
    if (active !== null && active !== activeBefore && active !== external.sessionId) return true;
    const amount = BigInt(external.authMax);
    if (amount < 0n || losesWorkerCredit(null, external.latestMetadata, amount)) return true;
    if (!stored) return false;
    if (active !== stored.sessionId) return true;
    const inMemory = this._stateChannel.get(external.peerId) === stored.sessionId ? this.getCumulativeAmount(external.peerId) : 0n;
    const signed = BigInt(stored.authMax) > inMemory ? BigInt(stored.authMax) : inMemory;
    return amount < signed
      || losesWorkerCredit(stored.latestMetadata, external.latestMetadata, amount)
      || (amount === signed && countsMoreThan(stored.latestMetadata, external.latestMetadata));
  }

  /**
   * Whether an answer received on the seller's channel can still add cost, usage or worker credit to what is signed there.
   * Each adds one request at least, a free one without tokens too. One refused whole adds nothing, nor does an attempt cut
   * off with nothing known of it. One its seller billed nothing for adds nothing unless a bill still comes: an external
   * authorization that signs more ends that (see `commitExternalAuthorization`).
   */
  private _hasUnsignedAnswers(sellerPeerId: string): boolean {
    if (this._workerCreditDue.get(sellerPeerId)?.size) return true;
    return [...this._requestLedgers.get(sellerPeerId)?.values() ?? []].some(({ costUsdc, costCounted, cutOff, refused, sellerBilledNothing, usage }) =>
      refused !== 'all' && !sellerBilledNothing && (!cutOff || costUsdc > 0n || costCounted === true || usage !== undefined));
  }

  /**
   * A store can show an external authorization as the seller's active channel before its commit returns. What the buyer
   * records from then on is that channel's, so the channel is adopted first.
   */
  private _adoptOnceVisible(sellerPeerId: string): void {
    const adopting = this._adopting.get(sellerPeerId);
    if (adopting && this._stateChannel.get(sellerPeerId) !== adopting.sessionId && this._isLive(adopting)) {
      this.adoptPersistedAuthorization(adopting);
    }
  }

  /**
   * `external` with what is known of its channel (`stored`): its history, response counters, verified cost, worker credit
   * and dispute, and its reserve unless `external` signs one. Only a new channel has none. A reserve signed at the amount
   * and metadata of the latest SpendingAuth leaves that one valid.
   */
  private _withKnownChannelState(external: StoredChannel, stored: StoredChannel | null): StoredChannel {
    if (!stored) return { ...external, workerCreditDue: null };
    const { peerId } = external;
    // The same signed values can be spelled in more than one way: hex digits in either case.
    const sameTotals = BigInt(external.authMax) === BigInt(stored.authMax)
      && (external.latestMetadata ?? '').toLowerCase() === (stored.latestMetadata ?? '').toLowerCase();
    const channel: StoredChannel = {
      ...stored,
      ...external,
      nonce: stored.nonce,
      previousSessionId: stored.previousSessionId,
      tokensDelivered: stored.tokensDelivered,
      previousConsumption: stored.previousConsumption,
      requestCount: stored.requestCount,
      reservedAt: stored.reservedAt,
      createdAt: stored.createdAt,
      ...(sameTotals ? {
        authMax: stored.authMax,
        latestMetadata: stored.latestMetadata,
        latestSpendingAuthSig: external.latestSpendingAuthSig ?? stored.latestSpendingAuthSig,
      } : {}),
    };
    const tracked = this._stateChannel.get(peerId) === channel.sessionId;
    const credit = storedCreditState(stored);
    const verifiedCost = tracked ? this.getVerifiedCost(peerId) : credit.verifiedCost;
    const due = tracked ? this._workerCreditDue.get(peerId) ?? new Map() : credit.due;
    const disputed = (tracked && this._disputedChannels.has(peerId)) || credit.refused;
    return withVerifiedCost({ ...channel, workerCreditDue: encodeWorkerCredit({ due, verifiedCost }, BigInt(channel.authMax)) }, disputed, verifiedCost);
  }

  private _assertOwnAuthorization({ role, buyerEvmAddr }: StoredChannel): void {
    if (role !== CHANNEL_ROLE.BUYER || buyerEvmAddr.toLowerCase() !== this._identity.wallet.address.toLowerCase()) {
      throw buyerFault('Cannot adopt an authorization owned by another buyer', 'buyer-session-state');
    }
  }

  /**
   * Adopt an authorization durably written outside this manager. When it is for the channel whose state this manager
   * holds already, what the buyer received, verified, still owes and refused on it stands.
   */
  adoptPersistedAuthorization(external: StoredChannel): void {
    this._adopt(external, false);
  }

  /** `sameReserve`: the authorization signs no reserve, so what this manager holds of its channel's stands too. */
  private _adopt(external: StoredChannel, sameReserve: boolean): void {
    this._assertOwnAuthorization(external);
    const { peerId } = external;
    const channel = { ...external, sessionId: this.storedChannelId(peerId, external.sessionId) };
    const known = this._stateChannel.get(peerId) === channel.sessionId ? {
      verifiedCost: this.getVerifiedCost(peerId),
      ledger: this._requestLedgers.get(peerId),
      credit: this._workerCreditDue.get(peerId),
      disputed: this._disputedChannels.has(peerId),
      responses: this._responseTokenTotals.get(peerId),
    } : null;
    this._hydrateChannel(known && sameReserve ? {
      ...channel,
      reserveSalt: undefined, initialReserveAmount: undefined, reserveMaxAmount: undefined, reserveAuthPending: undefined, confirmedReserveAmount: undefined,
    } : channel, false);
    if (!known) return;
    if (known.ledger) this._requestLedgers.set(peerId, known.ledger);
    if (known.credit) this._workerCreditDue.set(peerId, known.credit);
    if (known.disputed) this._disputedChannels.add(peerId);
    if (known.responses) this._responseTokenTotals.set(peerId, known.responses);
    this._setVerifiedCost(peerId, known.verifiedCost);
  }

  /**
   * The usage signed so far on a channel: what its signed bytes say. The row's counters are of responses, which can be ahead
   * of it: an answer still to be billed is counted once it is. The row stands in for metadata of a version this buyer does
   * not read, whose worker credit still does, and its services for metadata that lists none.
   */
  private _signedMetadata(channel: StoredChannel): SpendingAuthMetadata {
    const stored = this._channelStore.getChannelMetadata(channel);
    const signed = decodedMetadata(channel.latestMetadata);
    if (signed) return this._sanitizeMetadata({ ...signed, services: signed.services?.length ? signed.services : stored.services });
    const workers = readableWorkerTail(channel.latestMetadata);
    return this._sanitizeMetadata(workers ? { ...stored, workers } : stored);
  }

  private _hydrateChannel(channel: StoredChannel, persistServiceMetadata: boolean): void {
    const peerId = channel.peerId;
    const persistedCumulative = BigInt(channel.authMax);
    this._cumulativeAmount.set(peerId, persistedCumulative);
    const metadata = this._signedMetadata(channel);
    this._metadata.set(peerId, metadata);
    if (persistServiceMetadata && !this._disableMetadataV2Services) {
      this._persistServiceMetadata(channel.sessionId, metadata);
    }
    // The stored verified cost is restored, also below the signed amount: headroom signed ahead
    // still covers the next answers, instead of reading as used (the signed amount stays the floor
    // of what is signed). With none stored, it equals the signed amount, or the row is from a version
    // that stored none on ordinary channels: that one reads as fully verified, since from zero the
    // channel could never sign past maxPerRequestUsdc. Worker credit still owed is stored with the
    // verified cost it was counted against: a later signing pays it from what is signed past that.
    this._stateChannel.set(peerId, channel.sessionId);
    const credit = storedCreditState(channel);
    this._verifiedCost.set(peerId, credit.verifiedCost);
    this._dropRequestRecords(peerId);
    if (credit.due.size > 0) this._workerCreditDue.set(peerId, credit.due);
    if (credit.refused) this._disputedChannels.add(peerId);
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

  private get _costTolerance(): number {
    return this._config.costToleranceMultiplier ?? DEFAULT_COST_TOLERANCE;
  }

  /**
   * A video's price is fixed by the seller's advertised unit pricing, known
   * before the job starts and reported to callers as its price: it is paid
   * exactly, never with the tolerance that covers token estimates.
   */
  private _costToleranceFor(billing: BuyerRequestBillingEntry | undefined | null): number {
    return billing?.requestFacts?.kind === 'video' ? 1 : this._costTolerance;
  }

  /** The most a cost may come to, rounded up, at this request's cost tolerance. */
  private _costCeilingWithTolerance(amount: bigint, billing: BuyerRequestBillingEntry | undefined | null): bigint {
    return BigInt(Math.ceil(Number(amount) * this._costToleranceFor(billing)));
  }

  /**
   * Whether a seller's reported token counts are paid for: priced at the
   * service's own price, they cost no more than the seller charged, within
   * the cost tolerance. The buyer signs the counts into the metadata the stats
   * contract records, so counts the charge does not cover are left out of it.
   * With no price yet (a buyer restored before its session pricing), they stay.
   */
  private _reportedTokensPaidFor(
    usage: UsageCounts,
    charged: bigint,
    pricing: ServicePricing | null | undefined,
    billing: BuyerRequestBillingEntry | undefined,
  ): boolean {
    if (!pricing) return true;
    const tokenCost = computeUsageCostUsdc(usage, pricing);
    return tokenCost <= this._costCeilingWithTolerance(charged, billing);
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

  /** `metadata` with one counted response's service and usage, at `amount`. */
  private _advanceByResponse(
    metadata: SpendingAuthMetadata | undefined,
    service: string | undefined,
    usage: NonNullable<DeliveredResponse['usage']>,
    amount: bigint,
  ): SpendingAuthMetadata {
    const images = countUnits(usage.unitUsage, 'output_images');
    return this._advanceUsageMetadata(metadata, service, {
      amount,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens + images * OUTPUT_IMAGE_TOKEN_EQUIVALENT,
      requests: 1n,
      outputImages: images,
      videoGenerations: countUnits(usage.unitUsage, 'video_generations'),
      videoSeconds: countUnits(usage.unitUsage, 'video_seconds'),
      inputCharacters: countUnits(usage.unitUsage, 'input_characters'),
    });
  }

  /**
   * `metadata` with the worker credit a SpendingAuth signing `signedDelta`
   * more pays, once the verified worker answers it counts (`counted`, with
   * their cost) join what the seller's workers are still owed; oldest first.
   * The advance may also pay the seller's own requests, so a worker is
   * credited at most its answers' counted cost, and never more than is signed.
   *
   * Below `signedCumulative` (the amount the SpendingAuth signs), signed money
   * no counted cost has used yet (headroom a seller prompt or a top-up signed
   * ahead) pays workers too, even when the amount does not grow: the auth is
   * re-signed at the same amount with the worker in its tail. What is
   * allocated is every cost counted before this auth, less what workers are
   * still owed. An authorization signed elsewhere can credit workers for
   * costs this buyer never counted, so whatever the tail credits already is
   * left out as well: attribution never exceeds the signed amount, and what
   * does not fit stays owed.
   *
   * Commit the returned `due` (_commitWorkerCredit) once the SpendingAuth is.
   */
  private _creditWorkers(
    sellerPeerId: string,
    metadata: SpendingAuthMetadata,
    signedDelta: bigint,
    counted: Iterable<readonly [string, bigint]>,
    signedCumulative: bigint,
  ): { metadata: SpendingAuthMetadata; due: WorkerCreditDue } {
    const owedBefore = [...this._workerCreditDue.get(sellerPeerId)?.values() ?? []].reduce((sum, { owed }) => sum + owed, 0n);
    const allocated = (this._verifiedCost.get(sellerPeerId) ?? 0n) - owedBefore;
    const headroom = signedCumulative - allocated;
    const due: WorkerCreditDue = new Map(this._workerCreditDue.get(sellerPeerId));
    for (const [requestId, cost] of counted) {
      // Only the seller the request went to, and only for an answer that verified.
      const worker = cost > 0n ? this._workerDeliveries.verifiedWorker(requestId, sellerPeerId) : undefined;
      if (worker) due.set(requestId, { worker, owed: (due.get(requestId)?.owed ?? 0n) + cost });
    }
    let workers = metadata.workers;
    const room = (workers ?? []).reduce((rest, { cumulativeAmount }) => rest - cumulativeAmount, signedCumulative);
    let left = headroom > signedDelta ? headroom : signedDelta;
    if (left > room) left = room;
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
   * it (AntseedColonyPool._attribute). So it is on a disputed channel once
   * `verifiedCost` is signed.
   */
  private _amountWithWorkerCredit(sellerPeerId: string, previous: bigint, proposed: bigint, hasNewCredit: boolean, verifiedCost: bigint): bigint {
    const mayAdvance = proposed < this._settleableCeiling(sellerPeerId) && !(this._disputedChannels.has(sellerPeerId) && proposed >= verifiedCost);
    return hasNewCredit && proposed === previous && mayAdvance ? proposed + 1n : proposed;
  }

  /** Keep `due` as the seller's worker credit still owed, and retire the worker requests now paid. */
  private _commitWorkerCredit(sellerPeerId: string, due: WorkerCreditDue, counted: Iterable<readonly [string, bigint]> = []): void {
    const before = [...this._workerCreditDue.get(sellerPeerId)?.keys() ?? []];
    if (due.size > 0) this._workerCreditDue.set(sellerPeerId, due);
    else this._workerCreditDue.delete(sellerPeerId);
    for (const requestId of before) this._retireWorkerDeliveryIfPaid(sellerPeerId, requestId);
    for (const [requestId] of counted) this._retireWorkerDeliveryIfPaid(sellerPeerId, requestId);
  }

  /** Forget what the seller can still charge for, and its workers' credit still owed: its verified cost was reset. */
  private _dropRequestRecords(sellerPeerId: string): void {
    this._requestLedgers.delete(sellerPeerId);
    this._workerCreditDue.delete(sellerPeerId);
    this._disputedChannels.delete(sellerPeerId);
  }

  /**
   * The buyer refused (part of) an answer: from here on, only verified cost is signed on the seller's channel. That holds
   * also when it cannot be stored, which throws; the next refusal then stores it.
   */
  disputeChannel(sellerPeerId: string): void {
    this._adoptOnceVisible(sellerPeerId);
    // Without a channel, no total can hold the charge.
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;
    this._disputedChannels.add(sellerPeerId);
    const unapproved = this._unapproved.get(session.sessionId);
    if (unapproved) unapproved.refused = true;
    this._storeVerifiedCost(sellerPeerId);
  }

  /** Whether the buyer refused an answer on `channel`, whose seller can have another live channel by now. */
  private _isDisputed({ sessionId, peerId, channelKind }: StoredChannel): boolean {
    return channelKind !== CHANNEL_KIND.ONE_OFF && (this._unapproved.get(sessionId)?.refused === true
      || ((this._stateChannel.get(peerId) ?? sessionId) === sessionId && this._disputedChannels.has(peerId)));
  }

  private _storeVerifiedCost(sellerPeerId: string): void {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;
    const next = withVerifiedCost(session, this._disputedChannels.has(sellerPeerId), this.getVerifiedCost(sellerPeerId));
    if (next.workerCreditDue !== (session.workerCreditDue ?? null)) this._updateChannel({ ...next, updatedAt: Date.now() });
  }

  /** `channel` as stored, with its latest approved authorization in place of one still being decided on. */
  private _approved(channel: StoredChannel): StoredChannel {
    const unapproved = this._unapproved.get(channel.sessionId);
    if (!unapproved?.signature || channel.latestSpendingAuthSig !== unapproved.signature) return channel;
    const { latestBuyerSig, ...approved } = unapproved.approved;
    // A reserve signed since then is the latest signature.
    return { ...channel, ...approved, ...(channel.latestBuyerSig === unapproved.signature ? { latestBuyerSig } : {}) };
  }

  private _storedChannel(channelId: string): StoredChannel | null {
    const row = this._channelStore.getChannel(channelId);
    return row && this._approved(row);
  }

  /**
   * Write a change to a channel that signs nothing, at once: `channel` holds its approved authorization. One that is being
   * stored for it is stored again after (see `_storeUnapproved`).
   */
  private _updateChannel(channel: StoredChannel): void {
    const unapproved = this._unapproved.get(channel.sessionId);
    if (unapproved) unapproved.overwritten = true;
    this._channelStore.upsertChannel(channel);
  }

  /**
   * Durable writes to one channel run one at a time, each from what it reads once its turn comes. An authorization keeps
   * its turn until it is approved or withdrawn: a reserve written from a copy taken before that would bring it back.
   */
  private _withWriteLock<T>(channelId: string, run: () => Promise<T>): Promise<T> {
    return runQueued(this._channelWrites, channelId, run);
  }

  /** Verified cost advances with what is stored of it, also when nothing new is signed. */
  private _setVerifiedCost(sellerPeerId: string, verifiedCost: bigint): void {
    this._verifiedCost.set(sellerPeerId, verifiedCost);
    this._storeVerifiedCost(sellerPeerId);
  }

  /**
   * The latest SpendingAuth approved on the seller's active channel, with
   * its metadata (worker attribution included): a colony-pool request carries it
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
   * signing (post-response or catch-up). One the seller billed nothing for is
   * not. A worker request is paid only once its answer verified, so one still
   * pending, failed, sent free or evicted unpaid (forgotten) is not: its cost
   * would reach the pool without the worker's authenticated usage or
   * attribution.
   */
  private _ledgerRecordPayable(sellerPeerId: string, requestId: string, record: DeliveredResponse): boolean {
    if (record.cutOff || record.sellerBilledNothing || record.refused === 'all') return false;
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
    const pricing = this._requestPricing(sellerPeerId, requestId, record.service, this.getRequestBilling(requestId));
    const authenticated = pricing
      ? computeUsageCostUsdc(usage, pricing)
      : usage.inputTokens + usage.outputTokens + usage.cachedInputTokens > 0n ? record.costUsdc : 0n;
    record.costUsdc = authenticated < record.costUsdc ? authenticated : record.costUsdc;
    // What is owed comes from the worker's authenticated usage alone: an older pool seller's reading of it (never
    // the response the buyer parsed, which the pool's clear usage could have shaped) is the most its claim counts.
    const older = pricing && usage.beforeDetailsSubset ? computeUsageCostUsdc(usage.beforeDetailsSubset, pricing) : 0n;
    if (older > record.costUsdc && !record.refused) record.olderSellerCostUsdc = older;
    else delete record.olderSellerCostUsdc;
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

  /**
   * How much of `amount` to sign now, so that the seller can use it. While a top-up is pending it accepts nothing above the
   * deposit locked already, and can lock more only once most of that is signed: until then, no more than that deposit.
   */
  capAtLockedDeposit(sellerPeerId: string, amount: bigint): bigint {
    const locked = this._lockedDeposit(sellerPeerId);
    if (locked <= 0n || amount <= locked) return amount;
    const signed = this.getCumulativeAmount(sellerPeerId);
    if (signed <= locked) return locked;
    // More is signed than is known to be locked: that is out of date, or the top-up is still to come.
    return this._waitsForTopUp(sellerPeerId) ? signed : amount;
  }

  /** The deposit the chain is known to hold for the seller's channel while a top-up is pending; 0 while none is. */
  private _lockedDeposit(sellerPeerId: string): bigint {
    const confirmed = this._pendingReserveAuth.get(sellerPeerId)?.confirmedAmount ?? 0n;
    if (confirmed <= 0n) return 0n;
    // Of top-ups that wait one behind the other, the chain can show the first ones already (see `reconcileReserveAmount`).
    const stored = BigInt(this.getActiveSession(sellerPeerId)?.confirmedReserveAmount ?? '0');
    return stored > confirmed ? stored : confirmed;
  }

  /**
   * Record the deposit the chain shows for the seller's channel, when it is more than is known while a top-up is pending.
   * False when the chain gave no answer.
   */
  private async _recordLockedDeposit(sellerPeerId: string, channelId: string): Promise<boolean> {
    if (!this._readChannelDeposit) return false;
    try {
      const deposit = await this._readChannelDeposit(channelId);
      if (this.getActiveSession(sellerPeerId)?.sessionId === channelId) await this._keepLockedDeposit(sellerPeerId, deposit);
      return true;
    } catch (err) {
      debugWarn(`[BuyerPayment] Could not read the channel deposit before signing: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  /** Whether a restart left a top-up pending that the ceiling does not count yet (see `_hydrateChannel`). */
  private _hasTopUpToRecover(sellerPeerId: string): boolean {
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    return pending !== undefined && pending.confirmedAmount > 0n && pending.maxAmount > this._getCeiling(sellerPeerId);
  }

  /**
   * Make a top-up that a restart left pending count again: once the chain showed what is locked, it is sent again unless
   * that is all of it, as the seller may never have got it. Without an answer from the chain the ceiling stays as it is,
   * unless `unseen`.
   */
  private async _recoverTopUp(sellerPeerId: string, channelId: string, paymentMux: PaymentMux, unseen = false): Promise<void> {
    if (!this._hasTopUpToRecover(sellerPeerId)) return;
    const seen = await this._recordLockedDeposit(sellerPeerId, channelId);
    if (!(seen || unseen) || this.getActiveSession(sellerPeerId)?.sessionId !== channelId || !this._hasTopUpToRecover(sellerPeerId)) return;
    await this.resendPendingReserveAuth(sellerPeerId, paymentMux);
  }

  /**
   * Keep a deposit the chain showed while a top-up is pending, as a later read can be behind it. It is known from here on
   * also when it cannot be stored: the next authorization is stored with it (see `_withReserve`), or fails as that did.
   * Stores one known already too, when that failed before.
   */
  private async _keepLockedDeposit(sellerPeerId: string, deposit = 0n): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;
    const known = this._withReserve(session, session);
    const stored = known.confirmedReserveAmount === session.confirmedReserveAmount && known.reserveAuthPending === session.reserveAuthPending;
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    const shown = BigInt(known.confirmedReserveAmount ?? '0');
    if (stored && (!pending || (deposit <= shown && deposit < pending.maxAmount))) return;
    try {
      await this.reconcileReserveAmount(sellerPeerId, deposit > shown ? deposit : shown);
    } catch (err) {
      debugWarn(`[BuyerPayment] Could not store the channel deposit ${deposit}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * `channel` with its reserve as it is now: a top-up or a read of the chain can have changed it while `channel` was signed
   * for. What the chain showed counts also when it could not be stored.
   */
  private _withReserve(channel: StoredChannel, stored: StoredChannel | null): StoredChannel {
    if (!stored) return channel;
    const current = { ...channel, ...reserveFields(stored) };
    if (this._stateChannel.get(channel.peerId) !== channel.sessionId) return current;
    const ceiling = this._getCeiling(channel.peerId);
    // Locked in full, and no longer pending here.
    if (
      stored.reserveAuthPending === true && !this._pendingReserveAuth.has(channel.peerId)
      && stored.reserveMaxAmount != null && ceiling >= BigInt(stored.reserveMaxAmount)
    ) return { ...current, reserveAuthPending: false, confirmedReserveAmount: ceiling.toString() };
    const known = this._lockedDeposit(channel.peerId);
    return known > 0n ? { ...current, confirmedReserveAmount: known.toString() } : current;
  }

  /** Whether the seller holds a payment that lets it top up a channel with `locked` in it. */
  private _canTopUp(sellerPeerId: string, locked: bigint): boolean {
    return this.getSellerAcceptedCumulative(sellerPeerId) * 10_000n >= locked * DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS;
  }

  /**
   * `locked`, or the higher deposit the seller reports, up to the buyer's ceiling. Nothing confirms that one, so it counts
   * only once the seller holds a payment that lets it top up `locked`: what is signed next replaces that payment here.
   */
  private _orReportedDeposit(sellerPeerId: string, locked: bigint, deposit: string): bigint {
    if (!/^\d+$/.test(deposit)) return locked;
    if (!this._canTopUp(sellerPeerId, locked)) return locked;
    const ceiling = this._getCeiling(sellerPeerId);
    const reported = BigInt(deposit) < ceiling ? BigInt(deposit) : ceiling;
    return reported > locked ? reported : locked;
  }

  /**
   * Whether nothing above the locked deposit is signed for the seller while a top-up is pending, also once all of that
   * deposit is. So on a channel that credits workers: past the deposit, its latest authorization can credit them more than
   * the deposit, and none for the deposit could be signed again if the seller never got that one. Only a buyer that can
   * read the channel's deposit sees the top-up land.
   */
  private _waitsForTopUp(sellerPeerId: string): boolean {
    return this._readChannelDeposit !== null && (this.isWorkerSeller(sellerPeerId)
      || this._workerCreditDue.has(sellerPeerId) || Boolean(this._metadata.get(sellerPeerId)?.workers?.length));
  }

  /** Clean up all in-memory state for a seller when the session ends. */
  cleanupSession(sellerPeerId: string): void {
    this._takeSessionState(sellerPeerId);
    this._dropEndedRequests(sellerPeerId);
  }

  /**
   * Clear what this manager holds of the seller's channel. The function it returns puts it back, with the answers that
   * came in between.
   */
  private _takeSessionState(sellerPeerId: string): () => void {
    const take = <T>(map: Map<string, T>): (() => void) => {
      const held = map.get(sellerPeerId);
      map.delete(sellerPeerId);
      return () => {
        if (held === undefined) map.delete(sellerPeerId);
        else map.set(sellerPeerId, held);
      };
    };
    const takeMark = (set: Set<string>): (() => void) => {
      const held = set.delete(sellerPeerId);
      return () => {
        if (held) set.add(sellerPeerId);
        else set.delete(sellerPeerId);
      };
    };
    const ledger = this._requestLedgers.get(sellerPeerId);
    const disputed = this._disputedChannels.has(sellerPeerId);
    const putBack = [
      take(this._stateChannel), take(this._cumulativeAmount), take(this._sellerAccepted), take(this._metadata), take(this._verifiedCost),
      take(this._sessionPricing), take(this._currentReserveCeiling), take(this._initialReserveAmount), take(this._reserveSalt),
      take(this._pendingReserveAuth), take(this._responseTokenTotals), take(this._workerCreditDue),
      takeMark(this._confirmedPeers), takeMark(this._rejectedPeers),
    ];
    this._dropRequestRecords(sellerPeerId);
    return () => {
      for (const restore of putBack) restore();
      const records = new Map([...ledger ?? [], ...this._requestLedgers.get(sellerPeerId) ?? []]);
      if (records.size > 0) this._requestLedgers.set(sellerPeerId, records);
      if (disputed) this._disputedChannels.add(sellerPeerId);
    };
  }

  /** Forget the seller's requests that are over, once the channel they were billed on is not its live one any more. */
  private _dropEndedRequests(sellerPeerId: string): void {
    this._clearRequestBillingForSeller(sellerPeerId);
    // Worker delivery state outlives the session: a NeedAuth names a request,
    // and a forgotten worker request must stay refused on the next channel too.
    // Answered ones lost their records above, so they free their worker slots.
    this._workerDeliveries.retireAnswered(sellerPeerId);
  }

  /** The seller's live channel, with its latest approved authorization. */
  getActiveSession(sellerPeerId: string): StoredChannel | null {
    const row = this._channelStore.getActiveChannelByPeerAndBuyer(sellerPeerId, CHANNEL_ROLE.BUYER, this._identity.wallet.address);
    return row && this._approved(row);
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

  /**
   * Commit a SpendingAuth to a live channel, unless a higher one was committed while it was signed, or an answer
   * refused before it is stored leaves it past `verifiedCost`, the verified cost once this step is counted.
   */
  private _commitLive(channel: StoredChannel, metadata: SpendingAuthMetadata, verifiedCost = this.getVerifiedCost(channel.peerId)): Promise<CommitOutcome> {
    return this._withWriteLock(channel.sessionId, () => this._commitLiveInTurn(channel, metadata, verifiedCost));
  }

  private async _commitLiveInTurn(channel: StoredChannel, metadata: SpendingAuthMetadata, verifiedCost: bigint): Promise<CommitOutcome> {
    if (!this._isLive(channel)) return 'retired';
    const amount = BigInt(channel.authMax);
    const signed = this.getHighestSignedAmount(channel);
    if (amount < signed) return 'superseded';
    let approved = false;
    // A refusal that comes once it is approved is like one that comes once it is sent.
    const refused = (): boolean => !approved && amount > signed && amount > verifiedCost && this._isDisputed(channel);
    if (refused()) return 'refused';
    const before = this._storedChannel(channel.sessionId);
    // A refusal is stored in place of what it refused: the writes that follow may never be made.
    const approve = before ? (): boolean | StoredChannel => {
      const live = this._isLive(channel);
      approved = live && !refused();
      return approved || (live && this._withdrawn(before));
    } : undefined;
    // A pool's seller would not keep it, so it is not made the latest here either.
    if (losesWorkerCredit(before?.latestMetadata ?? null, channel.latestMetadata, amount)) {
      throw buyerFault(`[BuyerPayment] Authorization for seller ${channel.peerId.slice(0, 12)}... does not cover the worker credit it carries`, 'buyer-session-state');
    }
    const services = before ? this._storedServices(before) : [];
    await this._storeSigned(this._withReserve(channel, before), metadata, verifiedCost, before, refused, approve);
    // Decided here, in the same step as the write's end: nothing was sent, and nothing can read it before.
    const withdrawn = before !== null && refused();
    if (withdrawn) await this._withdrawAuthorization(before, services);
    else this._unapproved.delete(channel.sessionId);
    if (!this._isLive(channel)) return 'retired';
    return withdrawn ? 'refused' : 'committed';
  }

  /**
   * Store the channel with its approved authorization (`before`) again, in place of the one refused, which was never sent.
   * The refusal did that already in most cases; this makes it certain, whatever order the store wrote in.
   */
  private async _withdrawAuthorization(before: StoredChannel, services: SpendingAuthMetadata['services']): Promise<void> {
    await this._writeChannel(this._withdrawn(before), services);
    this._unapproved.delete(before.sessionId);
  }

  /** The channel with its approved authorization (`before`) and the refusal of the one after it. */
  private _withdrawn(before: StoredChannel): StoredChannel {
    // What else changed on the channel meanwhile stays: its status, its response counters, the refusal.
    const channel = this._storedChannel(before.sessionId) ?? before;
    return {
      ...withVerifiedCost(channel, true, storedCreditState(channel).verifiedCost),
      ...this._responseCounters(channel),
      updatedAt: Date.now(),
    };
  }

  /** The highest cumulative signed on a live channel: in memory, or approved in the store. */
  getHighestSignedAmount(channel: StoredChannel): bigint {
    const committed = BigInt(this._storedChannel(channel.sessionId)?.authMax ?? '0');
    const inMemory = (channel.channelKind === CHANNEL_KIND.ONE_OFF
      ? this._oneOffChannels.get(channel.sessionId)?.cumulative
      : this._cumulativeAmount.get(channel.peerId)) ?? 0n;
    return committed > inMemory ? committed : inMemory;
  }

  /** The channel `channel` was opened to replace, while its row says it can still hold its reserve. */
  getReplacedChannel(channel: StoredChannel): StoredChannel | null {
    const replaced = this._storedChannel(channel.previousSessionId);
    return replaced?.status === CHANNEL_STATUS.ACTIVE ? replaced : null;
  }

  /**
   * Send the latest SpendingAuth approved for `channel` again, unchanged, unless the seller accepted a higher one.
   * Approved is not sent: the connection can have dropped in between, and the seller closes the channel at the latest one
   * it got. An amount it reports as accepted does not tell which one it holds: a worker's credit can be signed at the same
   * amount. One still being stored is not sent here.
   */
  resendStoredSpendingAuth(channel: StoredChannel, paymentMux: PaymentMux): void {
    const stored = this._storedChannel(channel.sessionId);
    if (!stored?.latestSpendingAuthSig || !stored.latestMetadata) return;
    const accepted = this._sellerAccepted.get(stored.peerId);
    const amount = BigInt(stored.authMax);
    if (amount === 0n || (accepted?.channelId === stored.sessionId && amount < accepted.amount)) return;
    paymentMux.sendSpendingAuth({
      channelId: stored.sessionId,
      cumulativeAmount: stored.authMax,
      metadataHash: keccak256(stored.latestMetadata),
      metadata: stored.latestMetadata,
      spendingAuthSig: stored.latestSpendingAuthSig,
    });
  }

  /**
   * `resendStoredSpendingAuth` once the signing steps under way for the seller are done, so that it is the latest one:
   * one that is being stored for the channel is lost to the seller when the channel is given up first. Nothing is sent
   * once `channel` is not the seller's live one any more: whoever ended it settled what goes to the seller for it.
   *
   * With `maxAmount`, the deposit locked now, a latest one above it is no use to the seller yet: one for just that deposit
   * is sent instead. It is signed as for a close capped there, so what is stored stays the latest.
   */
  resendSpendingAuthOnceStored(channel: StoredChannel, paymentMux: PaymentMux, maxAmount?: bigint): Promise<void> {
    return this._withSellerLock(channel.peerId, async () => {
      if (!this._isLive(channel)) return;
      if (maxAmount === undefined || this.getHighestSignedAmount(channel) <= maxAmount) {
        this.resendStoredSpendingAuth(channel, paymentMux);
        return;
      }
      const accepted = this._sellerAccepted.get(channel.peerId);
      if (accepted?.channelId === channel.sessionId && maxAmount < accepted.amount) return;
      const { cumulativeAmount, metadataHash, metadata, spendingAuthSig } =
        await this._buildCloseChannelRequest(channel.peerId, { maxCumulative: maxAmount, channelId: channel.sessionId });
      if (!cumulativeAmount || !metadataHash || !metadata || !spendingAuthSig) return;
      paymentMux.sendSpendingAuth({ channelId: channel.sessionId, cumulativeAmount, metadataHash, metadata, spendingAuthSig });
    });
  }

  /** End the seller's live channel. One it was to replace, still open, is the live one again. */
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
      // The store's own copy can hold one that is still being decided on.
      const ended = this._unapproved.has(session.sessionId) ? this._storedChannel(session.sessionId) : null;
      if (ended) this._updateChannel(ended);
    }
    this.cleanupSession(sellerPeerId);
    const replaced = session && this.getReplacedChannel(session);
    if (replaced && this._isLive(replaced)) this._hydrateChannel(replaced, false);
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
    if (typeof spendingAuth === 'string') return session.sessionId;

    paymentMux.sendSpendingAuth(spendingAuth);

    return session.sessionId;
  }

  async extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative?: bigint,
    requestId?: string,
    /** Told why the top-up that should follow failed: that alone does not fail this. */
    onTopUpFailure?: (err: unknown) => void,
  ): Promise<string> {
    const { sessionId, topUp } = await this._withSellerLock(sellerPeerId, () => this._extendCurrentSpendingAuth(
      sellerPeerId, minBudgetPerRequest, paymentMux, targetCumulative, requestId,
    ));
    // Sent after the SpendingAuth so the seller processes the higher cumulative
    // first, meeting the on-chain settle threshold for topUp.
    if (topUp) await this._topUpAfterSpendAuthBestEffort(sellerPeerId, paymentMux, 'extendCurrentSpendingAuth', onTopUpFailure);
    return sessionId;
  }

  private async _extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative: bigint | undefined,
    requestId: string | undefined,
    depositRead = false,
  ): Promise<{ sessionId: string; topUp: boolean }> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }

    const currentCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    let maxSignable = this._maxSignable(sellerPeerId);
    const reopened = this._reopenOverdraftWindowIfCollapsed(
      sellerPeerId,
      currentCumulative,
      maxSignable,
      'extendCurrentSpendingAuth',
      targetCumulative,
    );
    maxSignable = reopened.maxSignable;

    const ceiling = this._getCeiling(sellerPeerId);
    // The seller's target is what it has delivered. Signing more would make
    // undelivered work claimable on-chain, and signing less than the target
    // would leave the seller rejecting us in a 402 loop.
    const minAdvance = currentCumulative + minBudgetPerRequest;
    const requestedAmount = targetCumulative ?? minAdvance;

    const usableAmount = requestedAmount < maxSignable ? requestedAmount : maxSignable;
    // What is past the locked deposit waits for the top-up, as in every other signing step. It stays verified, or open in the ledger.
    const nextCumulative = this._waitsForTopUp(sellerPeerId) ? this.capAtLockedDeposit(sellerPeerId, usableAmount) : usableAmount;
    if (!depositRead && (nextCumulative < usableAmount || (requestedAmount > ceiling && this._hasTopUpToRecover(sellerPeerId)))) {
      // The deposit on record can be out of date: read it once before stopping there.
      await this._recordLockedDeposit(sellerPeerId, session.sessionId);
      if (this.getActiveSession(sellerPeerId)?.sessionId !== session.sessionId) throw writeDropped(sellerPeerId);
      return this._extendCurrentSpendingAuth(sellerPeerId, minBudgetPerRequest, paymentMux, targetCumulative, requestId, true);
    }
    // The top-up still asks for room for the next request: a target at the
    // ceiling fills the reserve, and the seller closes a full channel as
    // exhausted. A top-up locks more deposit but makes nothing claimable.
    const extendNeedsTopUp = this._needsCeilingAdvance(
      requestedAmount > minAdvance ? requestedAmount : minAdvance,
      maxSignable,
      ceiling,
    );
    if (nextCumulative <= currentCumulative) {
      // Nothing to sign at current ceiling; a top-up still extends it for the next round.
      debugWarn(
        `[BuyerPayment] Cannot extend active session for ${sellerPeerId.slice(0, 12)}... ` +
        `(current=${currentCumulative} maxSignable=${maxSignable} target=${targetCumulative ?? 'n/a'})`,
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
    let usageMeta = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    for (const [, { costUsdc, service, usage }] of reopened.counted) {
      if (usage) usageMeta = this._advanceByResponse(usageMeta, service, usage, costUsdc);
    }
    const credit = this._creditWorkers(sellerPeerId, usageMeta, nextCumulative - currentCumulative, counted, nextCumulative);
    const spendingAuth = await this._commitUpdatedSpendingAuth(
      session,
      sellerPeerId,
      nextCumulative,
      credit.metadata,
      { due: credit.due, verifiedCost: reopened.verifiedCost },
    );
    if (spendingAuth === 'retired') throw writeDropped(sellerPeerId);
    // A SpendingAuth committed while this one was signed already signed past the target.
    if (spendingAuth === 'superseded') return { sessionId: session.sessionId, topUp: extendNeedsTopUp };
    // An answer refused while this was signed closed the overdraft window: sign what is still allowed.
    if (spendingAuth === 'refused') {
      return this._extendCurrentSpendingAuth(sellerPeerId, minBudgetPerRequest, paymentMux, targetCumulative, requestId);
    }
    this._metadata.set(sellerPeerId, credit.metadata);
    this._setVerifiedCost(sellerPeerId, reopened.verifiedCost);
    // Reopening counted these responses toward verified cost, each whole:
    // counting one again later would count it twice. A response recorded
    // while this was signed was not counted, and stays owed.
    const ledger = this._requestLedgers.get(sellerPeerId);
    for (const [countedId, record] of reopened.counted) if (ledger?.get(countedId) === record) ledger.delete(countedId);
    this._commitWorkerCredit(sellerPeerId, credit.due, counted);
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
   * whatever auth it already holds. With `channelId`, fails without signing
   * when another channel is live once it is this call's turn.
   */
  buildCloseChannelRequest(
    sellerPeerId: string,
    options: { includeAuth?: boolean; maxCumulative?: bigint; channelId?: string } = {},
  ): Promise<CloseChannelRequestPayload> {
    // Under the seller lock, like every other signing step: a worker credit committed while the
    // close is signed (at the same amount, at the reserve ceiling) would otherwise be overwritten
    // by this older tail, and a declined close would leave that older proof as the latest.
    return this._withSellerLock(sellerPeerId, () => this._buildCloseChannelRequest(sellerPeerId, options));
  }

  private async _buildCloseChannelRequest(
    sellerPeerId: string,
    { includeAuth = true, maxCumulative, channelId }: { includeAuth?: boolean; maxCumulative?: bigint; channelId?: string },
  ): Promise<CloseChannelRequestPayload> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) {
      throw buyerFault(`[BuyerPayment] No active session for seller ${sellerPeerId.slice(0, 12)}...`, 'buyer-session-state');
    }
    if (channelId && session.sessionId !== channelId) {
      throw buyerFault(
        `[BuyerPayment] Channel ${channelId.slice(0, 18)}... with seller ${sellerPeerId.slice(0, 12)}... was replaced before it could be closed`,
        'buyer-session-state',
      );
    }

    const signedCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    // The contract rejects a close above the channel's deposit, so a close
    // authorization above it could never settle. Capping it there still covers
    // everything the seller could claim.
    const capped = maxCumulative != null && signedCumulative > maxCumulative;
    const cumulativeAmount = capped ? maxCumulative : signedCumulative;
    if (!includeAuth || cumulativeAmount <= 0n) {
      return { version: 1, channelId: session.sessionId };
    }

    // Worker credit still owed rides the close from signed headroom: the pool
    // pays a tail signed at the settled amount from what it holds.
    const credit = this._creditWorkers(sellerPeerId, this._sanitizeMetadata(this._metadata.get(sellerPeerId)), 0n, [], cumulativeAmount);
    const currentMeta = credit.metadata;
    const encodedMetadata = encodeMetadata(currentMeta);
    // Below what its workers are credited, no authorization of this buyer's would be kept: the seller closes with its own.
    if (capped && losesWorkerCredit(null, encodedMetadata, cumulativeAmount)) return { version: 1, channelId: session.sessionId };
    const metadataHash = keccak256(encodedMetadata);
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
    // A capped close authorization is below the signed high-water mark; keep
    // the persisted latest authorization consistent with authMax.
    const live = capped
      ? this._isLive(session)
      : await this._commitLive({
        ...session,
        authMax: cumulativeAmount.toString(),
        latestBuyerSig: spendingAuthSig,
        latestSpendingAuthSig: spendingAuthSig,
        latestMetadata: encodedMetadata,
        workerCreditDue: encodeWorkerCredit({ due: credit.due, verifiedCost: this._verifiedCost.get(sellerPeerId) ?? 0n }, cumulativeAmount),
        updatedAt: Date.now(),
      }, currentMeta) === 'committed';
    if (!live) throw writeDropped(sellerPeerId);
    if (!capped && credit.metadata.workers !== this._metadata.get(sellerPeerId)?.workers) {
      this._metadata.set(sellerPeerId, currentMeta);
      this._commitWorkerCredit(sellerPeerId, credit.due);
    }

    return {
      version: 1,
      channelId: session.sessionId,
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash,
      metadata: encodedMetadata,
      spendingAuthSig,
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

    // The seller closes the channel this one replaces when it takes it: what was signed there can be lost as well.
    const replaced = this.getReplacedChannel(session);
    if (replaced) this.resendStoredSpendingAuth(replaced, paymentMux);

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

    // One that is locked, or replaced by another, meanwhile is not sent again.
    if (!await this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, { replays: existing }) && !this._isLive(session)) {
      throw writeDropped(sellerPeerId);
    }
    return session.sessionId;
  }

  /** Reconcile the locally usable ceiling with an authoritative on-chain read. */
  async reconcileReserveAmount(sellerPeerId: string, onChainAmount: bigint): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session) return;
    const { sessionId, confirmedReserveAmount } = session;
    // Most reads show what is on record already: no reason to wait for an authorization that is being stored.
    if (
      confirmedReserveAmount != null && BigInt(confirmedReserveAmount) >= onChainAmount && session.reserveAuthPending !== true
      && !this._pendingReserveAuth.has(sellerPeerId) && this._currentReserveCeiling.get(sellerPeerId) === BigInt(confirmedReserveAmount)
    ) return;
    await this._withWriteLock(sessionId, () => this._reconcileReserveAmount(sellerPeerId, sessionId, onChainAmount));
  }

  private async _reconcileReserveAmount(sellerPeerId: string, channelId: string, onChainAmount: bigint): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (session?.sessionId !== channelId) return;

    const pending = this._pendingReserveAuth.get(sellerPeerId);
    // A channel's deposit only grows: a read below the deposit already
    // confirmed comes from an RPC behind the chain, not from the chain.
    const confirmed = BigInt(this._withReserve(session, session).confirmedReserveAmount ?? '0');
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
    if (pending && !applied && pending.confirmedAmount > 0n && deposit > pending.confirmedAmount) pending.confirmedAmount = deposit;
    if (applied) {
      this._pendingReserveAuth.delete(sellerPeerId);
      // An initial ReserveAuth can land on-chain immediately before the browser
      // crashes and lose its AuthAck. The authoritative channel read is an
      // equivalent confirmation and must reopen signing before the first
      // post-reload request is allowed through.
      if (pending.confirmedAmount === 0n) this._confirmedPeers.add(sellerPeerId);
    }

    await this._storeReserve(session, {
      reserveAuthPending: pending != null && !applied,
      confirmedReserveAmount: deposit.toString(),
    });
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

    // With no overdraft window at all, it is used up as soon as verified cost is signed.
    if (currentCumulative <= verifiedCost && !this._disputedChannels.has(sellerPeerId)) return { maxSignable, verifiedCost, counted };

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
      if (now - entry.createdAtMs > REQUEST_BILLING_TTL_MS && !this._heldRequestBilling.has(requestId)) {
        this.clearRequestBilling(requestId);
      }
    }
  }

  /** Bounds the entries of requests that ended. Those still running take none of that room. */
  private _trimRequestBillingCache(): void {
    if (this._requestBillingEntries.size <= MAX_REQUEST_BILLING_ENTRIES) return;
    const ended = [...this._requestBillingEntries.keys()].filter((requestId) => !this._heldRequestBilling.has(requestId));
    for (const requestId of ended.slice(0, Math.max(0, ended.length - MAX_REQUEST_BILLING_ENTRIES))) this.clearRequestBilling(requestId);
  }

  /**
   * Keep `requestId`'s billing entry for as long as the request runs: a slow generation, a long stream or
   * a 402 can outlast the cache, and its answer must still be judged by what it asked for.
   */
  holdRequestBilling(requestId: string): void {
    this._heldRequestBilling.add(requestId);
  }

  /** The request ended. Its entry is kept as long as a new one from here, for the seller's claim that follows the answer. */
  releaseRequestBilling(requestId: string): void {
    if (!this._heldRequestBilling.delete(requestId)) return;
    const entry = this._requestBillingEntries.get(requestId);
    if (!entry) return;
    this._requestBillingEntries.delete(requestId);
    this._requestBillingEntries.set(requestId, { ...entry, createdAtMs: Date.now() });
    this._trimRequestBillingCache();
  }

  private _clearRequestBillingForSeller(sellerPeerId: string): void {
    // A video paid from its own one-off channel outlives the session channel:
    // keep its job and in-flight retrieve so its delivery can still be signed.
    for (const [key, job] of this._videoJobs) {
      if (job.context.sellerPeerId === sellerPeerId && !job.oneOffChannelId) this._videoJobs.delete(key);
    }
    for (const [requestId, entry] of this._requestBillingEntries) {
      if (entry.context.sellerPeerId !== sellerPeerId || entry.oneOffChannelId) continue;
      // One still running goes on, on the seller's next channel: what it asked for still judges its answer.
      if (!this._heldRequestBilling.has(requestId)) this.clearRequestBilling(requestId);
    }
  }

  private _persistServiceMetadata(sessionId: string, metadata: SpendingAuthMetadata): void {
    this._channelStore.replaceMetadataServiceTotals(sessionId, this._sanitizeMetadata(metadata).services);
  }

  /** Durably store a new channel. */
  private _commitNewChannel(channel: StoredChannel, metadata: SpendingAuthMetadata): Promise<void> {
    return this._withWriteLock(channel.sessionId, async () => {
      await this._storeSigned(channel, metadata, this.getVerifiedCost(channel.peerId), null);
      this._unapproved.delete(channel.sessionId);
    });
  }

  /** Store `channel`, signed for `metadata`, for its writer to decide on (see `_storeUnapproved`). */
  private async _storeSigned(
    channel: StoredChannel,
    metadata: SpendingAuthMetadata,
    verifiedCost: bigint,
    before: StoredChannel | null,
    refused?: () => boolean,
    approve?: () => boolean | StoredChannel,
  ): Promise<void> {
    const sanitized = this._sanitizeMetadata(metadata);
    const snapshot: StoredChannel = {
      // `channel` may be older than a refusal: the answer can arrive while its authorization is being signed.
      // A one-off channel has no verified cost of its own, and counts the usage it signs.
      ...(channel.channelKind === CHANNEL_KIND.ONE_OFF ? {
        ...channel,
        tokensDelivered: sanitized.cumulativeInputTokens.toString(),
        previousConsumption: sanitized.cumulativeOutputTokens.toString(),
        requestCount: Number(sanitized.cumulativeRequestCount),
      } : {
        ...withVerifiedCost(channel, this._isDisputed(channel), verifiedCost),
        ...this._responseCounters(channel),
      }),
      latestMetadata: channel.latestMetadata ?? encodeMetadata(sanitized),
    };
    await this._storeUnapproved(snapshot, sanitized.services, this._holdBack(snapshot, before), refused, approve);
  }

  /** A channel's response counters as they are now: `channel` may be older than an answer that came while it was signed for. */
  private _responseCounters(channel: StoredChannel): Pick<StoredChannel, 'tokensDelivered' | 'previousConsumption' | 'requestCount'> {
    const live = this._stateChannel.get(channel.peerId) === channel.sessionId ? this._responseTokenTotals.get(channel.peerId) : undefined;
    if (live) return { tokensDelivered: String(live.input), previousConsumption: String(live.output), requestCount: live.requests };
    const { tokensDelivered, previousConsumption, requestCount } = this._channelStore.getChannel(channel.sessionId) ?? channel;
    return { tokensDelivered, previousConsumption, requestCount };
  }

  /** The per-service totals stored for `channel`. */
  private _storedServices(channel: StoredChannel): SpendingAuthMetadata['services'] {
    return this._sanitizeMetadata(this._channelStore.getChannelMetadata(channel)).services;
  }

  /** From here on, reads give `before` in place of the authorization in `channel`, until its writer approves it. */
  private _holdBack(channel: StoredChannel, before: StoredChannel | null): UnapprovedAuth {
    const unapproved: UnapprovedAuth = {
      signature: channel.latestSpendingAuthSig ?? null,
      approved: before ? signedFields(before) : NOTHING_SIGNED,
      refused: false,
      overwritten: false,
    };
    this._unapproved.set(channel.sessionId, unapproved);
    return unapproved;
  }

  /**
   * Durably write `channel`, held back as `unapproved`. Another write to it meanwhile keeps the approved authorization, so
   * this one is stored again then, with what that one changed, unless it is `refused` or its channel ended.
   */
  private async _storeUnapproved(
    channel: StoredChannel,
    services: SpendingAuthMetadata['services'],
    unapproved: UnapprovedAuth,
    refused: () => boolean = () => false,
    approve?: () => boolean | StoredChannel,
  ): Promise<void> {
    await this._writeChannel(channel, services, approve);
    while (unapproved.overwritten && !refused() && this._isLive(channel)) {
      unapproved.overwritten = false;
      const { tokensDelivered, previousConsumption, requestCount } = channel;
      await this._writeChannel(channel.channelKind === CHANNEL_KIND.ONE_OFF ? {
        ...this._channelStore.getChannel(channel.sessionId) ?? channel,
        ...signedFields(channel),
        tokensDelivered, previousConsumption, requestCount,
      } : {
        ...withVerifiedCost(channel, this._isDisputed(channel), storedCreditState(channel).verifiedCost),
        ...this._responseCounters(channel),
      }, services, approve);
    }
  }

  /**
   * Store a change to the reserve of `session`, in its turn: all else stays as stored. A refusal that comes meanwhile
   * stays on record, whatever order the store wrote in.
   */
  private async _storeReserve(session: StoredChannel, reserve: Partial<StoredChannel>): Promise<void> {
    const stored = this._storedChannel(session.sessionId) ?? session;
    await this._writeUnsigned({ ...stored, ...reserve }, storedCreditState(stored).verifiedCost, this._storedServices(stored));
  }

  /** Durably write a change to the seller's channel that signs nothing, in its turn. */
  private async _writeUnsigned(channel: StoredChannel, verifiedCost: bigint, services: SpendingAuthMetadata['services']): Promise<void> {
    await this._writeChannel({ ...withVerifiedCost(channel, this._isDisputed(channel), verifiedCost), updatedAt: Date.now() }, services);
    const stored = this._isDisputed(channel) ? this._storedChannel(channel.sessionId) : null;
    const credit = stored && storedCreditState(stored);
    if (credit && !credit.refused) this._updateChannel(withVerifiedCost(stored, true, credit.verifiedCost));
  }

  /** Durably write a channel's row and its per-service totals, as they are. `approve`: see `commitAuthorization`. */
  private async _writeChannel(channel: StoredChannel, services: SpendingAuthMetadata['services'], approve?: () => boolean | StoredChannel): Promise<void> {
    if (this._channelStore.commitAuthorization) {
      await this._channelStore.commitAuthorization(channel, services, approve);
      return;
    }
    this._channelStore.replaceMetadataServiceTotals(channel.sessionId, services);
    this._channelStore.upsertChannel(channel);
    await this._channelStore.flush?.();
  }

  /**
   * Durably persist a pending ReserveAuth, then transmit it and adopt the new
   * ceiling in memory. Shared by reserve replay, pending-reserve replay, and
   * reserve top-ups. The reserve fields go over the stored row, not `session`:
   * a SpendingAuth committed while the ReserveAuth was signed keeps its higher
   * cumulative, which is also the one sent. False, with nothing sent or
   * adopted, once the session is no longer live, or the pending one that this
   * `replays` is no longer the seller's.
   */
  private _commitAndSendReserveAuth(
    session: StoredChannel,
    sellerPeerId: string,
    pending: PendingReserveAuthorization,
    paymentMux: PaymentMux,
    options: { initialReserveAmount?: string; replays?: PendingReserveAuthorization } = {},
  ): Promise<boolean> {
    return this._withWriteLock(session.sessionId, () => this._commitAndSendReserveAuthInTurn(session, sellerPeerId, pending, paymentMux, options));
  }

  private async _commitAndSendReserveAuthInTurn(
    session: StoredChannel,
    sellerPeerId: string,
    pending: PendingReserveAuthorization,
    paymentMux: PaymentMux,
    options: { initialReserveAmount?: string; replays?: PendingReserveAuthorization },
  ): Promise<boolean> {
    const current = this._isLive(session) ? this._storedChannel(session.sessionId) : null;
    if (!current || (options.replays && this._pendingReserveAuth.get(sellerPeerId) !== options.replays)) return false;
    if (pending.confirmedAmount > 0n) {
      // The chain can have shown more than this one was made with: keep that, within what was authorized before it.
      const shown = BigInt(this._withReserve(current, current).confirmedReserveAmount ?? '0');
      const ceiling = this._getCeiling(sellerPeerId);
      const known = shown < ceiling ? shown : ceiling;
      if (known > pending.confirmedAmount) pending.confirmedAmount = known;
    }
    // The bytes the latest SpendingAuth signs: another encoding of them would not go with that signature.
    const metadata = current.latestMetadata ?? encodeMetadata(this._sanitizeMetadata(this._metadata.get(sellerPeerId)));
    await this._storeReserve(current, {
      deadline: pending.deadline,
      latestBuyerSig: pending.signature,
      latestMetadata: metadata,
      reserveSalt: pending.salt,
      ...(options.initialReserveAmount !== undefined
        ? { initialReserveAmount: options.initialReserveAmount }
        : {}),
      reserveMaxAmount: pending.maxAmount.toString(),
      latestReserveAuthSig: pending.signature,
      latestReserveDeadline: pending.deadline,
      reserveAuthPending: true,
      confirmedReserveAmount: pending.confirmedAmount.toString(),
    });
    if (!this._isLive(session)) return false;
    this._pendingReserveAuth.set(sellerPeerId, pending);

    paymentMux.sendSpendingAuth({
      channelId: session.sessionId,
      cumulativeAmount: current.authMax,
      metadataHash: keccak256(metadata),
      metadata,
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
    workerCredit?: WorkerCreditState,
  ): Promise<SpendingAuthPayload | DroppedCommit> {
    const sanitizedMetadata = this._sanitizeMetadata(metadata);
    const spendingAuth = await this._signAndCommitSpendingAuth(
      session,
      cumulativeAmount,
      sanitizedMetadata,
      workerCredit,
    );
    if (typeof spendingAuth === 'string') return spendingAuth;

    this._cumulativeAmount.set(sellerPeerId, cumulativeAmount);
    return spendingAuth;
  }

  /**
   * See `_commitLive` for a dropped commit. `workerCredit`, when the signing
   * step changes it, is stored in the same write as the authorization.
   */
  private async _signAndCommitSpendingAuth(
    channel: StoredChannel,
    cumulativeAmount: bigint,
    metadata: SpendingAuthMetadata,
    workerCredit?: WorkerCreditState,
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
      ...(workerCredit ? { workerCreditDue: encodeWorkerCredit(workerCredit, cumulativeAmount) } : {}),
      updatedAt: Date.now(),
    }, sanitizedMetadata, workerCredit?.verifiedCost);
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
    onFailure?: (err: unknown) => void,
  ): Promise<void> {
    try {
      await this.topUpReserve(sellerPeerId, paymentMux);
    } catch (err) {
      onFailure?.(err);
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
   * @param replaces The seller's live channel, still open, that the new one replaces. It stays active in the store, linked
   *   from the new one, until the chain shows it closed: the seller may never take the replacement. Rejects with
   *   `ReplacementOutdatedError`, that channel still the live one, when more was signed on it than `replaces` says, or
   *   something is still to be paid on it (see `hasAnswersToPay`).
   */
  async authorizeSpending(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    minBudgetPerRequest: bigint,
    reserveAmountOrPricing?: bigint | ServicePricing,
    pricingArg?: ServicePricing,
    pricingMap?: { defaults: ServicePricing; services: Record<string, ServicePricing> },
    metadataArg?: PeerMetadata,
    replaces?: ReplacedChannel,
  ): Promise<string> {
    const authorize = (): Promise<string> => this._authorizeSpending(
      sellerPeerId, paymentMux, minBudgetPerRequest, reserveAmountOrPricing, pricingArg, pricingMap, metadataArg, replaces,
    );
    // Under the seller lock, nothing more is signed on the channel being replaced once its release is counted.
    return replaces ? this._withSellerLock(sellerPeerId, authorize) : authorize();
  }

  private async _authorizeSpending(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    minBudgetPerRequest: bigint,
    reserveAmountOrPricing: bigint | ServicePricing | undefined,
    pricingArg: ServicePricing | undefined,
    pricingMap: { defaults: ServicePricing; services: Record<string, ServicePricing> } | undefined,
    metadataArg: PeerMetadata | undefined,
    replaces: ReplacedChannel | undefined,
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
    this._confirmedPeers.delete(sellerPeerId);

    // Store full pricing map (defaults + all per-service overrides).
    // Merge 402-negotiated pricing on top of peer-metadata defaults so
    // the seller's live rate takes precedence over cached peer metadata.
    if (pricingMap) {
      const mergedDefaults = pricing
        ? { ...pricingMap.defaults, ...pricing }
        : pricingMap.defaults;
      this._sessionPricing.set(sellerPeerId, { defaults: mergedDefaults, services: pricingMap.services });
    } else if (pricing) {
      // Legacy: single pricing, store as defaults
      const existing = this._sessionPricing.get(sellerPeerId);
      this._sessionPricing.set(sellerPeerId, {
        defaults: pricing,
        services: existing?.services ?? {},
      });
    }

    const { channelId, salt, deadline } = terms;
    debugLog(`[BuyerPayment] authorizeSpending: channel=${channelId.slice(0, 18)}... seller=${sellerPeerId.slice(0, 12)}... amount=${minBudgetPerRequest}`);

    const maxAmount = reserveAmount;
    const reserveAuthSig = await this._signReserveAuth(channelId, maxAmount, deadline);
    const initialMetadata = this._sanitizeMetadata({ ...ZERO_METADATA });

    const replaced = replaces ? this.getActiveSession(sellerPeerId) : null;
    let restoreReplaced = (): void => {};
    if (replaces) {
      if (
        replaced?.sessionId !== replaces.channelId
        || this.getHighestSignedAmount(replaced) > replaces.signed
        || this.hasAnswersToPay(sellerPeerId, replaces.sentBefore)
      ) {
        throw new ReplacementOutdatedError(
          `[BuyerPayment] Channel ${replaces.channelId.slice(0, 18)}... of seller ${sellerPeerId.slice(0, 12)}... changed before it was replaced`,
          'buyer-session-state',
          'buyer',
        );
      }
      // The seller closes it once it takes the new one: it has to hold all that was signed by then.
      this.resendStoredSpendingAuth(replaced, paymentMux);
      const newPricing = this._sessionPricing.get(sellerPeerId);
      restoreReplaced = this._takeSessionState(sellerPeerId);
      if (newPricing) this._sessionPricing.set(sellerPeerId, newPricing);
    }

    this._stateChannel.set(sellerPeerId, channelId);
    this._cumulativeAmount.set(sellerPeerId, 0n);
    this._metadata.set(sellerPeerId, initialMetadata);
    this._responseTokenTotals.delete(sellerPeerId);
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

    const channel = this._newBuyerChannel(terms, maxAmount, reserveAuthSig, initialMetadata);
    if (replaced) {
      channel.previousSessionId = replaced.sessionId;
      // The latest active channel is the live one, whatever the clock did since.
      channel.createdAt = Math.max(channel.createdAt, replaced.createdAt + 1);
    }
    try {
      await this._commitNewChannel(channel, initialMetadata);
    } catch (err) {
      // Not stored: the channel it was to replace is still the live one, with all that is still to be paid on it.
      if (replaced && this._isLive(replaced)) restoreReplaced();
      throw err;
    }
    if (replaced) this._dropEndedRequests(sellerPeerId);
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
    const now = Date.now();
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
      await this._withWriteLock(session.sessionId, () => this._storeReserve(session, {
        reserveAuthPending: false,
        confirmedReserveAmount: pending.maxAmount.toString(),
      }));
    }
    debugLog(`[BuyerPayment] AuthAck confirmed: channel=${session.sessionId.slice(0, 18)}...`);
  }

  // ── Buyer-side cost verification ──────────────────────────────

  /**
   * Estimate tokens and cost from response content without updating state.
   */
  private _estimateResponseCost(
    sellerPeerId: string,
    inputBytes: Uint8Array,
    outputBytes: Uint8Array,
    service?: string,
  ): { cost: bigint; inputTokens: number; outputTokens: number } | null {
    const pricing = this.getSessionPricing(sellerPeerId, service);
    if (!pricing) return null;
    return estimateCostFromBytes(inputBytes, outputBytes, pricing);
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
    this._setVerifiedCost(sellerPeerId, newVerified);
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
   * On a disputed channel there is no overdraft (see `_disputedChannels`).
   */
  private _maxSignable(sellerPeerId: string): bigint {
    const verified = this._verifiedCost.get(sellerPeerId) ?? 0n;
    return this._maxSignableForVerified(sellerPeerId, verified);
  }

  private _maxSignableForVerified(sellerPeerId: string, verified: bigint): bigint {
    const ceiling = this._getCeiling(sellerPeerId);
    const maxSignable = this._disputedChannels.has(sellerPeerId) ? verified : verified + this._config.maxPerRequestUsdc;
    return maxSignable < ceiling ? maxSignable : ceiling;
  }

  /**
   * The most a seller may bill for a recorded answer: its cost, at the cost tolerance. Not for the accepted images of
   * an answer with refused ones, which are paid at their exact price: over several, the tolerance would cover a refused one.
   * An older seller reads one usage shape higher than this buyer does (`olderSellerCostUsdc`): its claim for an answer the
   * buyer took whole is judged against that reading, so the difference does not use up the overdraft window and stall it.
   */
  private _mostOwedFor(record: DeliveredResponse, billing: BuyerRequestBillingEntry | undefined): bigint {
    const exact = record.refused === 'some' ? record.imageCostUsdc ?? record.costUsdc : 0n;
    const cost = record.refused ? record.costUsdc : record.olderSellerCostUsdc ?? record.costUsdc;
    return exact + this._costCeilingWithTolerance(cost - exact, billing);
  }

  /**
   * Whether a claim for an answer with refused images bills none of them, by its image count and by its cost. Its tokens
   * are judged by component, at the cost tolerance: what it leaves out of one does not cover too much of another.
   */
  private _claimsNoMoreThanOwed(
    claim: NeedAuthPayload,
    record: DeliveredResponse,
    pricing: ServicePricing | null,
    billing: BuyerRequestBillingEntry | undefined,
  ): boolean {
    try {
      const accepted = record.usage?.unitUsage;
      if (accepted && !claim.billingUsage) return false;
      const claimed = claim.billingUsage ? countUnits(unitUsageFromReport(claim.billingUsage), 'output_images') : 0n;
      const cost = BigInt(claim.lastRequestCost ?? '0');
      const tokens = claimedTokens(claim);
      const seen = observedTokens(record.usage);
      const within = (count: bigint, most: bigint) => count <= this._costCeilingWithTolerance(most, billing);
      // An attempt cut off early has no counts of its own, only the most it may cost.
      if (record.usage && !(within(tokens.fresh, seen.fresh) && within(tokens.cached, seen.cached) && within(tokens.output, seen.output))) return false;
      return claimed <= countUnits(accepted, 'output_images')
        && cost - reportedTokenCost(claim, pricing) <= (record.imageCostUsdc ?? record.costUsdc)
        && cost <= this._mostOwedFor(record, billing);
    } catch {
      return false;
    }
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

  /** The IDs of the paid requests now in flight to this seller. */
  paidRequestsInFlight(sellerPeerId: string): ReadonlySet<string> {
    return new Set(this._inFlightRequestIds.get(sellerPeerId));
  }

  /**
   * Whether an answer can still be paid on the seller's live channel: one of the requests `sentBefore` is still running,
   * an answer came and is not paid yet, or the seller cannot claim all that was verified there (see `hasUnclaimableCost`).
   * A new channel would take all of it away: a bill is judged against what the buyer holds of its channel.
   */
  hasAnswersToPay(sellerPeerId: string, sentBefore: ReadonlySet<string> = new Set()): boolean {
    if (this.hasUnclaimableCost(sellerPeerId)) return true;
    for (const requestId of this._inFlightRequestIds.get(sellerPeerId) ?? []) if (sentBefore.has(requestId)) return true;
    for (const [, { costUsdc }] of this._payableAnswers(sellerPeerId)) if (costUsdc > 0n) return true;
    return false;
  }

  /** Whether the buyer refused an answer on the seller's live channel. */
  isChannelDisputed(sellerPeerId: string): boolean {
    return this._disputedChannels.has(sellerPeerId);
  }

  /**
   * Whether cost verified on the seller's live channel is more than the seller can claim there now: it did not fit the
   * reserve, so it is not signed yet, or it is signed past a deposit whose top-up is not locked yet. No record of an
   * answer is left for it.
   */
  hasUnclaimableCost(sellerPeerId: string): boolean {
    const verifiedCost = this.getVerifiedCost(sellerPeerId);
    if (verifiedCost > this.getCumulativeAmount(sellerPeerId)) return true;
    if (verifiedCost <= this._settleableCeiling(sellerPeerId)) return false;
    // Of top-ups that wait one behind the other, the chain can show the first ones already (see `reconcileReserveAmount`).
    return verifiedCost > BigInt(this.getActiveSession(sellerPeerId)?.confirmedReserveAmount ?? '0');
  }

  private *_payableAnswers(sellerPeerId: string): Generator<[string, DeliveredResponse]> {
    for (const [requestId, record] of this._requestLedgers.get(sellerPeerId) ?? []) {
      if (this._ledgerRecordPayable(sellerPeerId, requestId, record)) yield [requestId, record];
    }
  }

  /** The oldest answer `signUnpaidAnswers` has to sign for. */
  private _firstUnpaidAnswer(sellerPeerId: string): [string, DeliveredResponse] | null {
    for (const answer of this._payableAnswers(sellerPeerId)) if (answer[1].costUsdc > 0n || answer[1].costCounted) return answer;
    return null;
  }

  /**
   * Sign for the answers on the seller's live channel that it has not billed yet, once the bills that came are judged, up
   * to the deposit locked already (see `capAtLockedDeposit`): the rest stays verified. Null when there are none.
   */
  signUnpaidAnswers(sellerPeerId: string): Promise<SpendingAuthPayload | null> {
    return this._withSellerLock(sellerPeerId, async () => {
      const unpaid = this._firstUnpaidAnswer(sellerPeerId);
      if (!unpaid) return null;
      // It signs for all of them; this one's usage is given as the latest answer's is.
      const [requestId, { costUsdc, service, usage }] = unpaid;
      const { payload } = await this._signPerRequestAuth(sellerPeerId, {
        requestId,
        service,
        inputBytes: new Uint8Array(0),
        outputBytes: new Uint8Array(0),
        sellerClaimedCost: costUsdc,
        reportedInputTokens: usage?.inputTokens,
        reportedCachedInputTokens: usage?.cachedInputTokens,
        reportedOutputTokens: usage?.outputTokens,
        unitUsage: usage?.unitUsage,
      }, true);
      return payload;
    });
  }

  /** Count a paid request to this seller as in flight until endPaidRequest. */
  beginPaidRequest(sellerPeerId: string, requestId?: string): void {
    if (requestId) {
      const running = this._inFlightRequestIds.get(sellerPeerId);
      if (running) running.add(requestId);
      else this._inFlightRequestIds.set(sellerPeerId, new Set([requestId]));
    }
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
    const running = this._inFlightRequestIds.get(sellerPeerId);
    if (requestId && running?.delete(requestId) && running.size === 0) this._inFlightRequestIds.delete(sellerPeerId);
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
    this._adoptOnceVisible(sellerPeerId);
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
    const forgotten = this._workerDeliveries.isForgotten(sellerPeerId, requestId);
    ledger.set(requestId, {
      ...delivered,
      ...(forgotten ? { costUsdc: 0n } : {}),
      ...(forgotten || delivered.refused ? { olderSellerCostUsdc: undefined } : {}),
    });
    this._priceFromWorkerUsage(sellerPeerId, requestId);
    if (delivered.refused) this.disputeChannel(sellerPeerId);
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
    if (this._readChannelDeposit) {
      let deposit = 0n;
      try {
        deposit = await this._readChannelDeposit(channelId);
      } catch (err) {
        debugWarn(`[BuyerPayment] topUpReserve: could not read the channel deposit: ${err instanceof Error ? err.message : err}`);
      }
      // Only act on the read if nothing replaced the channel or the authorization meanwhile.
      if (this.getActiveSession(sellerPeerId)?.sessionId !== channelId) return null;
      if (this._pendingReserveAuth.get(sellerPeerId) !== pending) {
        return this._outstandingTopUp(sellerPeerId, channelId, this._getCeiling(sellerPeerId));
      }
      await this._keepLockedDeposit(sellerPeerId, deposit);
      if (this.getActiveSession(sellerPeerId)?.sessionId !== channelId) return null;
    }
    // Taken after the wait: another read can have shown more than this one. None once the top-up is locked in full.
    const locked = this._lockedDeposit(sellerPeerId);
    return locked > 0n && ceiling > locked ? ceiling - locked : 0n;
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
   * but validates it against the buyer's bytes/4 estimate. If the seller's claim
   * exceeds the buyer's estimate by more than the configured tolerance, the buyer
   * caps at tolerance * buyerEstimate. The cumulative is also capped at the
   * overdraft limit (verifiedCost + maxPerRequestUsdc) and the reserve ceiling.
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

  private async _signPerRequestAuth(
    sellerPeerId: string,
    stats: PerRequestResponseStats,
    lockedOnly = false,
    depositRead = false,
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

    // Prefer reported token counts (from seller headers or buyer's parsed response usage)
    // over byte-based estimation. Byte estimation inflates tokens due to JSON/SSE overhead.
    // Also treat seller-claimed cost of 0 as authoritative — don't fall back to byte estimation.
    // A worker's authenticated usage is the count, even when it is zero.
    const workerUsage = workerDelivery?.usage;
    const hasReportedTokens = workerUsage != null || (responseStats.reportedInputTokens != null && responseStats.reportedInputTokens > 0n) ||
      (responseStats.reportedOutputTokens != null && responseStats.reportedOutputTokens > 0n) ||
      (responseStats.sellerClaimedCost != null && responseStats.sellerClaimedCost === 0n);

    let estimatedInputTokens: bigint;
    let estimatedOutputTokens: bigint;
    let estimatedCachedInputTokens = 0n;
    let byteEstimatedTokens = false;
    let buyerEstimatedRequestCost: bigint;

    const requestBilling = responseStats.requestId != null
      ? this.getRequestBilling(responseStats.requestId)
      : undefined;

    const unitBillingModel = requestBilling?.unitModel;
    if (responseStats.unitUsage && unitBillingModel && requestBilling) {
      // Hybrid image path: token cost is still computed from the token
      // counts; unit billing only validates non-token unit cost.
      estimatedInputTokens = responseStats.reportedInputTokens ?? 0n;
      estimatedCachedInputTokens = responseStats.reportedCachedInputTokens ?? 0n;
      estimatedOutputTokens = responseStats.reportedOutputTokens ?? 0n;
      const freshInputTokens = estimatedCachedInputTokens > 0n
        ? BigInt(Math.max(0, Number(estimatedInputTokens) - Number(estimatedCachedInputTokens)))
        : estimatedInputTokens;
      const pricing = this._requestPricing(sellerPeerId, responseStats.requestId, responseStats.service, requestBilling);
      const tokenCost = pricing
        ? computeCostUsdc(Number(freshInputTokens), Number(estimatedOutputTokens), pricing, Number(estimatedCachedInputTokens))
        : 0n;
      const unitCost = validateUnitNormalizedCost(unitBillingModel, requestBilling.context, responseStats.unitUsage);
      buyerEstimatedRequestCost = tokenCost + unitCost;
      debugLog(
        `[BuyerPayment] Hybrid billing-estimated cost=${buyerEstimatedRequestCost} service=${responseStats.service ?? 'unknown'}`,
      );
    } else if (hasReportedTokens) {
      estimatedInputTokens = responseStats.reportedInputTokens ?? 0n;
      estimatedOutputTokens = responseStats.reportedOutputTokens ?? 0n;
      const cachedInputTokens = responseStats.reportedCachedInputTokens ?? 0n;
      estimatedCachedInputTokens = cachedInputTokens;
      // For cost estimation, reportedInputTokens is normalized to total logical
      // input tokens (fresh + cached), so split fresh by subtracting cached.
      const freshInputTokens = cachedInputTokens > 0n
        ? BigInt(Math.max(0, Number(estimatedInputTokens) - Number(cachedInputTokens)))
        : estimatedInputTokens;
      // Compute cost from reported tokens using service-specific pricing
      // (a worker's at the request's own pricing, as NeedAuth checks it).
      const pricing = this._requestPricing(
        sellerPeerId,
        responseStats.requestId,
        responseStats.service,
        workerUsage ? requestBilling : undefined,
      );
      if (pricing) {
        const cost = computeCostUsdc(Number(freshInputTokens), Number(estimatedOutputTokens), pricing, Number(cachedInputTokens));
        buyerEstimatedRequestCost = cost;
      } else if (responseStats.sellerClaimedCost != null && responseStats.sellerClaimedCost > 0n) {
        // No local pricing available (e.g. after buyer restart before session pricing is restored).
        // Use seller's claimed cost for verifiedCost accumulation so _maxSignable can grow.
        // The seller's claim is still validated against tolerance below.
        buyerEstimatedRequestCost = responseStats.sellerClaimedCost;
      } else {
        buyerEstimatedRequestCost = 0n;
      }
      debugLog(
        `[BuyerPayment] Using reported tokens: in=${estimatedInputTokens} cached=${cachedInputTokens} out=${estimatedOutputTokens} cost=${buyerEstimatedRequestCost}`,
      );
      // Counts the seller's own charge does not cover are not signed. A worker's
      // counts are authenticated and checked against its charge already.
      if (
        !workerUsage
        && responseStats.sellerClaimedCost != null
        && !this._reportedTokensPaidFor(
          { inputTokens: estimatedInputTokens, cachedInputTokens, outputTokens: estimatedOutputTokens },
          responseStats.sellerClaimedCost,
          pricing,
          requestBilling,
        )
      ) {
        debugWarn(`[BuyerPayment] Reported tokens cost more than the seller's charge ${responseStats.sellerClaimedCost} — not counted`);
        estimatedInputTokens = 0n;
        estimatedOutputTokens = 0n;
        estimatedCachedInputTokens = 0n;
      }
    } else {
      // Fall back to byte-based estimation
      byteEstimatedTokens = true;
      const estimate = this._estimateResponseCost(sellerPeerId, responseStats.inputBytes, responseStats.outputBytes, responseStats.service);
      estimatedInputTokens = estimate ? BigInt(estimate.inputTokens) : 0n;
      estimatedOutputTokens = estimate ? BigInt(estimate.outputTokens) : 0n;
      buyerEstimatedRequestCost = estimate ? estimate.cost : 0n;
      debugLog(
        `[BuyerPayment] Byte-estimated tokens (no reported): in=${estimatedInputTokens} out=${estimatedOutputTokens} cost=${buyerEstimatedRequestCost}`,
      );
    }

    // Of an answer with refused images whose cost the seller's claim had counted, the tokens are the ones that claim was paid for.
    const claimed = responseStats.requestId ? this._requestLedgers.get(sellerPeerId)?.get(responseStats.requestId) : undefined;
    if (claimed?.refused && claimed.costCounted && claimed.usage) {
      byteEstimatedTokens = false;
      estimatedInputTokens = claimed.usage.inputTokens;
      estimatedCachedInputTokens = claimed.usage.cachedInputTokens;
      estimatedOutputTokens = claimed.usage.outputTokens;
    }

    // Image attribution (metadata/stats only — never cost). The count is the
    // buyer's own observation of the delivered response, so it survives a
    // headroom NeedAuth having already consumed the request-billing entry.
    const estimatedOutputImages = countUnits(responseStats.unitUsage, 'output_images');
    const estimatedVideoGenerations = countUnits(responseStats.unitUsage, 'video_generations');
    const estimatedVideoSeconds = countUnits(responseStats.unitUsage, 'video_seconds');
    const estimatedInputCharacters = countUnits(responseStats.unitUsage, 'input_characters');
    if (estimatedOutputImages > 0n) {
      if (byteEstimatedTokens) {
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
    // When the seller reports a cost within tolerance, accept the seller's claim so the
    // buyer doesn't underpay due to minor parsing differences. Only cap when the seller's
    // claim exceeds the tolerance threshold.
    let acceptedCost: bigint;
    if (responseStats.sellerClaimedCost != null && responseStats.sellerClaimedCost > 0n) {
      if (buyerEstimatedRequestCost > 0n) {
        const maxAcceptable = this._costCeilingWithTolerance(buyerEstimatedRequestCost, requestBilling);
        if (responseStats.sellerClaimedCost > maxAcceptable) {
          debugWarn(
            `[BuyerPayment] Seller claimed ${responseStats.sellerClaimedCost} exceeds ${this._costTolerance}x buyer estimate ${buyerEstimatedRequestCost} — capping at ${maxAcceptable}`,
          );
          acceptedCost = maxAcceptable;
        } else {
          // Seller's claim is within tolerance — accept it as-is
          acceptedCost = responseStats.sellerClaimedCost;
        }
      } else {
        // No buyer estimate available — accept seller's claim
        acceptedCost = responseStats.sellerClaimedCost;
      }
    } else {
      acceptedCost = buyerEstimatedRequestCost;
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
    const counted = [...this._payableAnswers(sellerPeerId)];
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
    if (!depositRead && newAmount > this._getCeiling(sellerPeerId) && this._hasTopUpToRecover(sellerPeerId)) {
      // The top-up can be locked by now. If not, the one asked for after this sends it again (see `_topUpReserve`).
      await this._recordLockedDeposit(sellerPeerId, session.sessionId);
      if (this.getActiveSession(sellerPeerId)?.sessionId !== session.sessionId) throw writeDropped(sellerPeerId);
      return this._signPerRequestAuth(sellerPeerId, stats, lockedOnly, true);
    }
    if (newAmount > maxSignable) newAmount = maxSignable;
    const waitsForTopUp = this._waitsForTopUp(sellerPeerId);
    if (lockedOnly || waitsForTopUp) {
      const capped = this.capAtLockedDeposit(sellerPeerId, newAmount);
      if (waitsForTopUp && capped < newAmount && !depositRead) {
        // The deposit on record can be out of date: read it once before stopping there.
        await this._recordLockedDeposit(sellerPeerId, session.sessionId);
        if (this.getActiveSession(sellerPeerId)?.sessionId !== session.sessionId) throw writeDropped(sellerPeerId);
        return this._signPerRequestAuth(sellerPeerId, stats, lockedOnly, true);
      }
      newAmount = capped;
    }
    // A conservative recovery ceiling may temporarily be below an amount we
    // already signed. SpendingAuth is cumulative and must never move backward.
    if (newAmount < prevAmount) newAmount = prevAmount;
    const signedDelta = newAmount - prevAmount;

    // Update cumulative metadata, deduplicating usage for a response NeedAuth already counted.
    // Each other response counted here goes to its own service, with its own usage.
    let otherMeta = this._metadata.get(sellerPeerId);
    let othersAmount = 0n;
    for (const [requestId, { costUsdc, service, usage }] of counted) {
      if (requestId === responseStats.requestId || !usage) continue;
      otherMeta = this._advanceByResponse(otherMeta, service, usage, costUsdc);
      othersAmount += costUsdc;
    }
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
        // as is a cost counted here that a seller prompt had already signed for.
        amount: (signedDelta > acceptedCost ? signedDelta : acceptedCost) - othersAmount,
      },
    );
    // The verified worker answers counted here are credited to their workers,
    // from headroom already signed too (see _amountWithWorkerCredit).
    const countedCosts = counted.map(([requestId, record]) => [requestId, record.costUsdc] as const);
    const credit = this._creditWorkers(sellerPeerId, usageMeta, signedDelta, countedCosts, newAmount);
    newAmount = this._amountWithWorkerCredit(sellerPeerId, prevAmount, newAmount, credit.metadata !== usageMeta, nextVerifiedCost);
    const newMeta = credit.metadata;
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
      latestBuyerSig: spendingAuthSig,
      latestSpendingAuthSig: spendingAuthSig,
      latestMetadata: encodedMetadata,
      workerCreditDue: encodeWorkerCredit({ due: credit.due, verifiedCost: nextVerifiedCost }, newAmount),
      updatedAt: Date.now(),
    }, newMeta, nextVerifiedCost);
    // An answer refused while this was signed closed the overdraft window: sign what is still allowed.
    if (outcome === 'refused') return this._signPerRequestAuth(sellerPeerId, stats, lockedOnly);
    if (outcome !== 'committed') throw writeDropped(sellerPeerId);

    this._cumulativeAmount.set(sellerPeerId, newAmount);
    this._setVerifiedCost(sellerPeerId, nextVerifiedCost);
    this._metadata.set(sellerPeerId, newMeta);
    // Counted: no later NeedAuth may claim a cost for them.
    for (const [requestId] of counted) ledger?.delete(requestId);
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
   * Validates a NeedAuth and signs the next cumulative authorization. Runs
   * under the seller lock, so it reads the latest signed amount and verified
   * cost. Returns whether a reserve top-up should follow.
   */
  private async _signForNeedAuth(
    sellerPeerId: string,
    payload: NeedAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<boolean> {
    const received = payload;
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
    if (payload.currentAcceptedCumulative != null) this._recordSellerAccepted(sellerPeerId, session.sessionId, BigInt(payload.currentAcceptedCumulative));
    if (BigInt(payload.requiredCumulativeAmount) > this._getCeiling(sellerPeerId) && this._hasTopUpToRecover(sellerPeerId)) {
      await this._recoverTopUp(sellerPeerId, session.sessionId, paymentMux);
      session = this.getActiveSession(sellerPeerId);
      if (session?.sessionId !== payload.channelId) return false;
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
    const buyerBillingContext = requestBilling?.context;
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
    if (workerDelivery) {
      const pricing = this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling);
      const problem = workerDeliveryProblem(workerDelivery, payload, pricing, Boolean(requestBilling?.unitModel));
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
    let settledAtNoCost: DeliveredResponse | undefined;
    if (record?.costCounted) record = undefined;
    const previousVerifiedCost = this._verifiedCost.get(sellerPeerId) ?? 0n;
    if (hasPositiveCost(payload.lastRequestCost) && !record) {
      debugWarn(
        `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... claiming a cost for request ` +
        `${payload.requestId ?? '(none)'}: nothing is owed for it`,
      );
      return false;
    }
    // The seller's total holds the cost of the answer it claims. One that can't contradicts itself: nothing of it counts,
    // and the record stays for a claim that adds up. Judged as claimed, before anything is taken off below.
    if (hasPositiveCost(payload.lastRequestCost) && BigInt(payload.lastRequestCost!) > requiredCumulativeAmount) {
      debugWarn(
        `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for request ${payload.requestId}: ` +
        `its cost ${payload.lastRequestCost} is over the total ${requiredCumulativeAmount}`,
      );
      return false;
    }
    if (record?.refused && hasPositiveCost(payload.lastRequestCost)) {
      if (record.refused === 'all') {
        debugWarn(
          `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... for request ${payload.requestId}: ` +
          'its answer is not what the request asked for',
        );
        return false;
      }
      const pricing = this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling);
      if (!this._claimsNoMoreThanOwed(payload, record, pricing, requestBilling)) {
        // It bills the refused images too. The others are owed, so it is judged, and paid, without those.
        const corrected = withoutRefusedImages(payload, record, pricing);
        debugWarn(
          `[BuyerPayment] NeedAuth from ${sellerPeerId.slice(0, 12)}... bills refused images of request ${payload.requestId}: ` +
          `paying ${corrected.lastRequestCost} of ${payload.lastRequestCost}`,
        );
        payload = corrected;
      }
      // The parts of the input are what is judged and priced, so the total signed is theirs, whatever total the claim states.
      const { fresh, cached } = claimedTokens(payload);
      payload = { ...payload, inputTokens: (fresh + cached).toString() };
    }
    // A positive claim also meets a record whose own cost is zero but whose older reading is not
    // (`olderSellerCostUsdc`: all cached input at a zero cached price, say): an older seller bills that one.
    const claimsCost = hasPositiveCost(payload.lastRequestCost);
    const recordPriced = (rec: DeliveredResponse): boolean => rec.costUsdc > 0n || (claimsCost && (rec.olderSellerCostUsdc ?? 0n) > 0n);
    if (record && claimsCost !== recordPriced(record)) {
      // One side puts a cost on the request and the other none: the buyer cut
      // the attempt off with nothing it can price, or the frame is for an
      // earlier attempt (a retry keeps the request ID). Nothing counts as
      // verified and the record stays: the frame is answered as a prompt,
      // signed only while it fits the overdraft window. A response the seller
      // bills nothing for (its stream failed after a 200) is not paid by the
      // buyer's own signing either; if the frame was an earlier attempt's, the
      // retry's own cost frame or a prompt still pays it. A verified worker
      // answer is not marked: its worker is owed whatever the pool says.
      if (!hasPositiveCost(payload.lastRequestCost) && !workerDelivery) record.sellerBilledNothing = true;
      payload = { ...payload, lastRequestCost: undefined, billingUsage: undefined };
      record = undefined;
    } else if (record && !recordPriced(record)) {
      // Both sides put no cost on it: nothing is owed for it, and a worker
      // answer priced at zero is done (it holds no worker slot). Its price and
      // usage still bound the counts signed for it.
      settledAtNoCost = record;
      ledger!.delete(payload.requestId!);
      this._retireWorkerDeliveryIfPaid(sellerPeerId, payload.requestId);
      record = undefined;
    }

    // The claim for an answer still owed whose cost the buyer already signed
    // ahead of (headroom from a seller prompt or a top-up): nothing new to sign,
    // but once judged like any claim it is counted below, so that a restart
    // does not forget it, and its worker is credited from that headroom.
    const coveredByHeadroom = requiredCumulativeAmount <= currentCumulative && record !== undefined;
    // Reject stale/lower NeedAuth (monotonicity guard)
    if (requiredCumulativeAmount <= currentCumulative && !coveredByHeadroom) {
      // A catch-up prompt (no response cost) for what is already signed but
      // not accepted (lost on the wire, or the seller restarted): resend the
      // same authorization, no higher. A post-response NeedAuth is not
      // answered this way: its authorization is usually still in flight.
      const catchUpPrompt = payload.lastRequestCost == null && payload.billingUsage == null;
      if (catchUpPrompt && payload.currentAcceptedCumulative != null && BigInt(payload.currentAcceptedCumulative) < currentCumulative) {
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
    let acceptedServiceCost = 0n;
    let acceptedOutputImages = 0n;
    let acceptedVideoGenerations = 0n;
    let acceptedVideoSeconds = 0n;
    let acceptedInputCharacters = 0n;
    let verifiedCostDelta = 0n;
    const reportedInputTokens = BigInt(payload.inputTokens ?? '0');
    const reportedCachedInputTokens = BigInt(payload.cachedInputTokens ?? '0');
    const reportedOutputTokens = BigInt(payload.outputTokens ?? '0');

    const unitBillingModel = requestBilling?.unitModel;

    // Validate the seller's claimed cost if reported
    if (payload.billingUsage) {
      // Image billingUsage is surcharge evidence only. Token cost is still
      // recomputed from the token fields and service pricing below.
      try {
        const sellerTotalCost = BigInt(payload.lastRequestCost ?? '0');
        const pricing = this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling);
        const tokenEstimate = reportedTokenCost(payload, pricing);
        let acceptedUnitCost = 0n;
        if (!requestBilling || !unitBillingModel) {
          if (sellerTotalCost > 0n) {
            throw new Error(
              "Positive unit billing cost is unverifiable without a unit billing model",
            );
          }
          debugLog(`[BuyerPayment] NeedAuth zero unit billing accepted without unit model`);
        } else {
          // The seller's NeedAuth can legitimately race ahead of the buyer's
          // own response processing (different muxes). Give the response path
          // a moment to record what was actually delivered before judging the
          // claim; a seller claiming delivery that never happens still gets
          // rejected once the wait expires.
          // Waited for at the top of _signForNeedAuth.
          const observedUnitUsage = requestBilling.observedUnitUsage;
          const claimedUnitCost = sellerTotalCost > tokenEstimate
            ? sellerTotalCost - tokenEstimate
            : 0n;
          acceptedUnitCost = validateUnitBillingUsage(
            unitBillingModel,
            requestBilling.context,
            payload.billingUsage,
            claimedUnitCost,
            this._costToleranceFor(requestBilling),
            observedUnitUsage,
          );
          const acceptedUnitUsage = unitUsageFromReport(payload.billingUsage);
          acceptedOutputImages = countUnits(acceptedUnitUsage, 'output_images');
          acceptedVideoGenerations = countUnits(acceptedUnitUsage, 'video_generations');
          acceptedVideoSeconds = countUnits(acceptedUnitUsage, 'video_seconds');
          acceptedInputCharacters = countUnits(acceptedUnitUsage, 'input_characters');
        }

        const buyerEstimate = tokenEstimate + acceptedUnitCost;
        if (sellerTotalCost > 0n && buyerEstimate <= 0n) {
          throw new Error("Positive NeedAuth total cost recomputed to zero");
        }
        const maxAcceptable = this._costCeilingWithTolerance(buyerEstimate, requestBilling);
        if (sellerTotalCost > maxAcceptable) {
          throw new Error(`Seller total cost ${sellerTotalCost} exceeds buyer estimate ${buyerEstimate}`);
        }
        acceptedServiceCost = sellerTotalCost;
        verifiedCostDelta += acceptedServiceCost;
        debugLog(
          `[BuyerPayment] NeedAuth hybrid billing: token=${tokenEstimate} unit=${acceptedUnitCost} sellerTotal=${sellerTotalCost} — validated`,
        );
      } catch (err) {
        debugWarn(`[BuyerPayment] NeedAuth billingUsage rejected: ${err instanceof Error ? err.message : err}`);
        return false;
      }
    } else if (payload.lastRequestCost) {
      const sellerCost = BigInt(payload.lastRequestCost);
      if (sellerCost > 0n && unitBillingModel && isUnitBilledProtocol(buyerBillingContext?.serviceApiProtocol)) {
        debugWarn(
          `[BuyerPayment] NeedAuth rejected: positive unit cost omitted verifiable billingUsage`,
        );
        return false;
      }
      const sellerIn = reportedInputTokens;
      const sellerOut = reportedOutputTokens;
      const sellerCached = reportedCachedInputTokens;
      acceptedServiceCost = sellerCost;
      // Prefer seller-supplied freshInputTokens to avoid OpenAI-vs-Anthropic
      // cached-semantics ambiguity (OpenAI: prompt_tokens includes cached;
      // Anthropic: input_tokens excludes cached). Fall back to OpenAI-style
      // subtraction for older sellers that don't emit the field.
      const sellerFreshExplicit = payload.freshInputTokens != null
        ? BigInt(payload.freshInputTokens)
        : null;

      // Use the buyer's own knowledge of which service it requested, not the seller's claim.
      // A malicious seller could set service to a more expensive model to inflate the ceiling.
      const pricing = this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling);
      if (pricing && sellerCost > 0n) {
        const freshIn = sellerFreshExplicit ?? (sellerCached > 0n
          ? BigInt(Math.max(0, Number(sellerIn) - Number(sellerCached)))
          : sellerIn);
        const buyerEstimate = computeCostUsdc(Number(freshIn), Number(sellerOut), pricing, Number(sellerCached));
        const maxAcceptable = BigInt(Math.ceil(Number(buyerEstimate) * this._costTolerance));
        if (buyerEstimate <= 0n && sellerCost > 0n && isUnitBilledProtocol(buyerBillingContext?.serviceApiProtocol)) {
          debugWarn(
            `[BuyerPayment] NeedAuth rejected: positive unit cost recomputed to zero`,
          );
          return false;
        }
        if (buyerEstimate > 0n && sellerCost > maxAcceptable) {
          debugWarn(
            `[BuyerPayment] NeedAuth: seller claimed cost ${sellerCost} exceeds ${this._costTolerance}x buyer estimate ${buyerEstimate} — rejecting`,
          );
          return false;
        }
        debugLog(
          `[BuyerPayment] NeedAuth: seller cost=${sellerCost} buyer estimate=${buyerEstimate} (in=${sellerIn} cached=${sellerCached} out=${sellerOut}) — validated`,
        );
      } else {
        debugLog(
          `[BuyerPayment] NeedAuth: seller cost=${sellerCost} (no local pricing, accepting)`,
        );
      }

      // Accumulate verified cost from the seller's report
      verifiedCostDelta += sellerCost;
    }

    // The most of the claim that counts as verified. A seller can honestly
    // claim more than the response shows (an agent's internal tool turns, a
    // different usage report), so the frame is not refused: the rest is signed
    // only while it fits the overdraft window, like any prompt.
    const verifiableCost = record ? this._mostOwedFor(record, requestBilling) : 0n;
    if (verifiedCostDelta > verifiableCost) {
      debugWarn(
        `[BuyerPayment] NeedAuth from ${sellerPeerId.slice(0, 12)}... claims ${verifiedCostDelta} for request ${payload.requestId}; ` +
        `the buyer's own cost for it is ${record?.costUsdc ?? 0n}: counting ${verifiableCost}`,
      );
      verifiedCostDelta = verifiableCost;
      if (acceptedServiceCost > verifiableCost) acceptedServiceCost = verifiableCost;
    }
    // Cap at overdraft limit: verifiedCost + maxPerRequestUsdc, then at reserve ceiling.
    // This prevents a malicious seller from claiming a small cost but requesting the full reserve.
    const nextVerifiedCost = previousVerifiedCost + verifiedCostDelta;
    const maxSignable = this._maxSignableForVerified(sellerPeerId, nextVerifiedCost);
    const ceiling = this._getCeiling(sellerPeerId);
    const needsTopUp = this._needsCeilingAdvance(requiredCumulativeAmount, maxSignable, ceiling);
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
    // The reported counts are signed only when the cost accepted for them, after
    // any cap at the buyer's own record, covers them, priced as signed: total
    // input with its cached share, and output.
    const countsPaidFor = this._reportedTokensPaidFor(
      { inputTokens: reportedInputTokens, cachedInputTokens: reportedCachedInputTokens, outputTokens: reportedOutputTokens },
      acceptedServiceCost,
      this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling, settledAtNoCost),
      requestBilling,
    );
    if (!countsPaidFor) {
      debugWarn(`[BuyerPayment] NeedAuth: reported tokens in=${reportedInputTokens} out=${reportedOutputTokens} cost more than the accepted charge ${acceptedServiceCost} — not counted`);
    }
    // And never more than the buyer itself counted for the response it received.
    const observed = (record ?? settledAtNoCost)?.usage;
    const atMostObserved = (reported: bigint, seen: bigint | undefined): bigint => (seen !== undefined && seen < reported ? seen : reported);
    const paidCachedInputTokens = countsPaidFor ? atMostObserved(reportedCachedInputTokens, observed?.cachedInputTokens) : 0n;
    let paidInputTokens = countsPaidFor ? atMostObserved(reportedInputTokens, observed?.inputTokens) : 0n;
    if (countsPaidFor && record?.refused && observed) {
      // Such a claim is judged by its parts, so each is capped on its own: cached input over what was counted is no fresh input.
      paidInputTokens = atMostObserved(claimedTokens(payload).fresh, observedTokens(observed).fresh) + paidCachedInputTokens;
    }
    const paidOutputTokens = countsPaidFor ? atMostObserved(reportedOutputTokens, observed?.outputTokens) : 0n;

    const recordCommittedNeedAuth = (
      credit: { metadata: SpendingAuthMetadata; due: WorkerCreditDue },
      countedCosts: Iterable<readonly [string, bigint]>,
    ): void => {
      this._metadata.set(sellerPeerId, credit.metadata);
      this._setVerifiedCost(sellerPeerId, nextVerifiedCost);
      if (record) ledger!.delete(payload.requestId!);
      this._commitWorkerCredit(sellerPeerId, credit.due, countedCosts);
    };
    const accountForResponseWithoutFullAdvance = async (): Promise<void> => {
      if (!record) return;
      const counted = [[payload.requestId!, verifiedCostDelta] as const];
      // Of an answer with refused images, only the tokens the seller bills and is paid for.
      const usage = (record.refused ? undefined : record.usage) ?? {
        inputTokens: paidInputTokens,
        cachedInputTokens: paidCachedInputTokens,
        outputTokens: paidOutputTokens,
        ...(payload.billingUsage ? { unitUsage: unitUsageFromReport(payload.billingUsage) } : {}),
      };
      const usageMeta = this._advanceByResponse(this._metadata.get(sellerPeerId), record.service ?? buyerService, usage, verifiedCostDelta);
      const credit = this._creditWorkers(sellerPeerId, usageMeta, 0n, counted, currentCumulative);
      const workerCredit = { due: credit.due, verifiedCost: nextVerifiedCost };
      if (credit.metadata === usageMeta) {
        // No worker to credit now: nothing is signed, and the record stays, counted at no cost, for
        // its usage. Worker credit it leaves owed, and a pool's verified cost, are stored with the
        // channel, so a restart still pays it and knows the headroom left.
        if (credit.due.size > 0 || this._workerCreditDue.has(sellerPeerId) || this.isWorkerSeller(sellerPeerId)) {
          const { sessionId } = session!;
          await this._withWriteLock(sessionId, async () => {
            const stored = this._isLive(session!) ? this._storedChannel(sessionId) : null;
            if (!stored) return;
            await this._writeUnsigned(
              { ...stored, workerCreditDue: encodeWorkerCredit(workerCredit, BigInt(stored.authMax)) },
              nextVerifiedCost,
              this._sanitizeMetadata(this._metadata.get(sellerPeerId)).services,
            );
          });
          if (!this._isLive(session!)) return;
        }
        // The seller bills it after all, so a zero-cost frame that came first no
        // longer keeps its usage out of what the close signs.
        ledger!.set(payload.requestId!, { ...record, ...(record.refused ? { usage } : {}), costUsdc: 0n, costCounted: true, sellerBilledNothing: false });
        this._setVerifiedCost(sellerPeerId, nextVerifiedCost);
        this._commitWorkerCredit(sellerPeerId, credit.due, counted);
        return;
      }
      // The session as it is when this runs (a deposit read may have replaced it with a non-null one).
      await this._signWorkerCredit(session!, sellerPeerId, currentCumulative, credit.metadata, workerCredit, {
        requestId: payload.requestId ?? null,
        usage,
        paymentMux,
        onCommitted: () => recordCommittedNeedAuth(credit, counted),
      });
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
      : (requiredCumulativeAmount < maxSignable ? requiredCumulativeAmount : maxSignable);
    // While a top-up is pending, the seller can only accept up to the deposit
    // locked on-chain, and the contract runs topUp() only once enough of that
    // deposit is settled. Crossing it in one jump (from below the settle
    // threshold to above the deposit) leaves the seller with no auth it can
    // use: it rejects the new one, can never submit the top-up, and the
    // channel strands work above the deposit. Sign exactly the confirmed
    // deposit first; the next prompt signs the rest, or waits for the top-up
    // too (_waitsForTopUp). The seller asks once when that landed, and not at
    // all when nothing was left to sign then, or when it is an older one: one
    // that holds enough to top up already gets the rest at once. The buyer's own
    // read can still be behind: the deposit the seller reports can count
    // (_orReportedDeposit).
    let confirmedDeposit = this._lockedDeposit(sellerPeerId);
    if (confirmedDeposit > 0n && effectiveAmount > confirmedDeposit) {
      // A top-up may have landed already, with the seller's catch-up prompt
      // for it answered before this request crossed the old deposit: no prompt
      // would come for the rest. Read the deposit first and cap at what is
      // locked on-chain now; a top-up that fully landed leaves no cap. Also
      // when more than the known deposit is signed already: of two top-ups, the
      // first can have landed, and this request cross that one.
      if (await this._outstandingTopUp(sellerPeerId, session.sessionId, this._getCeiling(sellerPeerId)) === null) return false;
      // A landed top-up was reconciled and stored during the read: sign onto
      // that row, or the commit below writes the pending reserve back.
      const current = this.getActiveSession(sellerPeerId);
      if (current?.sessionId !== session.sessionId) return false;
      session = current;
      confirmedDeposit = this._lockedDeposit(sellerPeerId);
      if (confirmedDeposit > 0n) confirmedDeposit = this._orReportedDeposit(sellerPeerId, confirmedDeposit, payload.deposit);
    }
    if (confirmedDeposit > 0n && effectiveAmount > confirmedDeposit && (this._waitsForTopUp(sellerPeerId)
      || (currentCumulative < confirmedDeposit && !this._canTopUp(sellerPeerId, confirmedDeposit)))) {
      debugLog(`[BuyerPayment] NeedAuth: signing the confirmed deposit ${confirmedDeposit} first (target ${effectiveAmount}) while a top-up is pending`);
      effectiveAmount = confirmedDeposit > currentCumulative ? confirmedDeposit : currentCumulative;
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
    const serviceAmountDelta = acceptedServiceCost > 0n
      ? (acceptedServiceCost < signedDelta ? acceptedServiceCost : signedDelta)
      : 0n;
    // Attribution only — never cost; mirrors signPerRequestAuth.
    let attributedInputTokens = paidInputTokens;
    let attributedOutputTokens = paidOutputTokens;
    if (acceptedOutputImages > 0n) {
      attributedOutputTokens += acceptedOutputImages * OUTPUT_IMAGE_TOKEN_EQUIVALENT;
      if (attributedInputTokens <= 0n) {
        attributedInputTokens = BigInt(imagePromptTokens(requestBilling));
      }
    }
    const usageMeta = this._advanceUsageMetadata(
      this._metadata.get(sellerPeerId),
      buyerService,
      normalizeRequestUsageDelta({
        amount: serviceAmountDelta,
        inputTokens: attributedInputTokens,
        cachedInputTokens: paidCachedInputTokens,
        outputTokens: attributedOutputTokens,
        requests: 1n,
        outputImages: acceptedOutputImages,
        videoGenerations: acceptedVideoGenerations,
        videoSeconds: acceptedVideoSeconds,
        inputCharacters: acceptedInputCharacters,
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
      { due: credit.due, verifiedCost: nextVerifiedCost },
    );
    if (spendingAuth === 'refused') {
      // An answer refused while this was signed closed the overdraft window: judge the frame again, as it came.
      if (settledAtNoCost) ledger!.set(payload.requestId!, settledAtNoCost);
      return this._signForNeedAuth(sellerPeerId, received, paymentMux);
    }
    if (typeof spendingAuth === 'string') return false;
    recordCommittedNeedAuth(credit, countedCosts);
    this._reportSpend({
      sellerPeerId,
      requestId: payload.requestId ?? null,
      amountUsdc: signedDelta.toString(),
      inputTokens: (deliveredResponse ? attributedInputTokens : 0n).toString(),
      cachedInputTokens: (deliveredResponse ? paidCachedInputTokens : 0n).toString(),
      outputTokens: (deliveredResponse ? attributedOutputTokens : 0n).toString(),
      outputImages: (deliveredResponse ? acceptedOutputImages : 0n).toString(),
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
    // still being served. So may such a report, when it overtakes the answer:
    // the entry of a running request stays until the request ends.
    if (payload.requestId && deliveredResponse && !this._heldRequestBilling.has(payload.requestId)) this.clearRequestBilling(payload.requestId);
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
    metadata: SpendingAuthMetadata,
    workerCredit: WorkerCreditState,
    response: { requestId: string | null; usage: NonNullable<DeliveredResponse['usage']>; paymentMux: PaymentMux; onCommitted: () => void },
  ): Promise<void> {
    const sign = (amount: bigint) => this._commitUpdatedSpendingAuth(session, sellerPeerId, amount, metadata, workerCredit);
    let amount = this._amountWithWorkerCredit(sellerPeerId, currentCumulative, currentCumulative, true, workerCredit.verifiedCost);
    let signed = await sign(amount);
    // An answer refused while this was signed may leave no room for the base unit.
    if (signed === 'refused') signed = await sign(amount = currentCumulative);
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

    if (this._hasTopUpToRecover(sellerPeerId)) {
      // One more on top of the ceiling could ask for less than this one does, and would take its place.
      await this._recoverTopUp(sellerPeerId, session.sessionId, paymentMux, true);
      if (!this._isLive(session) || !this._needsTopUp(sellerPeerId)) return;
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
        // Nothing is stored after this: a deposit that could not be stored when it was read would be lost at a restart.
        await this._keepLockedDeposit(sellerPeerId);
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
    const terms = await this._newChannelTerms(sellerPeerId, metadataArg);
    const { channelId, deadline } = terms;
    const metadata = this._sanitizeMetadata({ ...ZERO_METADATA });
    const openingReserveSig = await this._signReserveAuth(channelId, openingReserve, deadline);
    const reserveBatch = requiredCumulative > 0n
      ? await this._signReserveBatch(channelId, requiredCumulative, metadata, price, deadline)
      : undefined;

    await this._commitNewChannel(this._newBuyerChannel(terms, openingReserve, openingReserveSig, metadata, {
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
      const channel = this._storedChannel(channelId);
      if (channel) {
        this._updateChannel({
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
    const channel = this._storedChannel(channelId);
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
      validateUnitBillingUsage(billing.unitModel, billing.context, payload.billingUsage, state.price, this._costTolerance, observed);
      usage = observed ?? unitUsageFromReport(payload.billingUsage);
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
    this._adoptOnceVisible(sellerPeerId);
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

    this._updateChannel({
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
      const channel = this._storedChannel(channelId);
      if (!channel) return true;
      this._updateChannel({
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
   * The price a request's charge is judged at: the price it was sent for, when the buyer recorded
   * its response with one; otherwise its billing entry's, then the session's.
   */
  private _requestPricing(
    sellerPeerId: string,
    requestId: string | undefined,
    service: string | undefined,
    requestBilling: BuyerRequestBillingEntry | undefined,
    /** The request's record when it is no longer in the ledger. */
    removed?: DeliveredResponse,
  ): ServicePricing | null {
    const record = removed ?? (requestId ? this._requestLedgers.get(sellerPeerId)?.get(requestId) : undefined);
    if (record?.sentPricing !== undefined) return record.sentPricing;
    return requestBilling?.tokenPricing ?? this.getSessionPricing(sellerPeerId, service);
  }

  /** Get the session pricing for a seller+service. Resolves service-specific pricing first, then defaults. */
  getSessionPricing(sellerPeerId: string, service?: string): ServicePricing | null {
    const map = this._sessionPricing.get(sellerPeerId);
    if (!map) return null;
    if (service) {
      const servicePricing = map.services[service];
      if (servicePricing) return servicePricing;
    }
    return map.defaults;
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
    return session ? [this._approved(session)] : [];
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
