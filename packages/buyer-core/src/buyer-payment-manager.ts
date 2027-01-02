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
  encodeMetadata,
  OUTPUT_IMAGE_TOKEN_EQUIVALENT,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
  computeChannelId,
  boundServiceMetadata,
} from '@antseed/protocol/signatures';
import type { SpendingAuthMessage, SpendingAuthMetadata } from '@antseed/protocol/signatures';
import { decodeWorkerTail, MAX_WORKERS_PER_CHANNEL, withWorkerAttribution } from '@antseed/protocol/worker-attribution';
import { debugLog, debugWarn } from './debug.js';
import { peerIdToAddress, type PeerId } from '@antseed/protocol/peer-id';
import type { SellerAddressResolver } from './seller-address-resolver.js';
import { openBuyer } from './buyer-store-guard.js';
import { TotalBudget, isBudgetRefusal, maxOf, seeDeposit, withHighestReserve, type BudgetChannelReader } from './total-budget.js';
import type { PeerMetadata } from '@antseed/protocol/peer-metadata';
import { BuyerChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type ChannelStatus, type StoredChannel } from './channel-store-types.js';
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
import { evaluateUnitBilling, unitUsageFromReport, validateUnitBillingUsage } from '@antseed/protocol/billing';
import { isUnitBilledProtocol, nativeVideoUnitUsage } from './unit-billing.js';
import { buyerFault, faultCodeOf } from './errors.js';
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
   * Cap on what all of this wallet's channels in the store may cost in total
   * (base units), whatever the seller, also after a channel is replaced or the
   * buyer restarts. A channel counts with its whole reserve until a finalized
   * block shows it closed, then with what it settled. A ReserveAuth or
   * SpendingAuth past the cap is not signed, nor is a ReserveAuth while the
   * deposits cannot be read. Only one manager of the wallet, and one process on
   * the store's data, may be open while it is set. That excludes only processes
   * whose version takes the store's buyer lock: before setting it on a wallet
   * or data directory in use, stop and upgrade every buyer that runs on either,
   * or use a wallet and data directory no older buyer uses. Default: no cap.
   */
  maxTotalBudgetUsdc?: bigint;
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
  // Removed before the caller goes on: what it does next finds the queue empty.
  const next = previous.then(run, run).finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  const tail: Promise<unknown> = next.catch(() => undefined);
  queues.set(key, tail);
  return next;
}

/** What a row says of its reserve: put back when a newer one is not sent. */
function reserveFieldsOf(row: StoredChannel): NonNullable<StoredChannel['replacedReserve']> {
  const { deadline, latestBuyerSig, reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount, highestReserveAmount } = row;
  return { deadline, latestBuyerSig, reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount, highestReserveAmount };
}

/**
 * What `row` still has confirmed once `pending` is stored over it. A replayed
 * opening takes back what the seller acknowledged, but not a deposit above the
 * opening: only the chain can have shown that one.
 */
function confirmedBeside(pending: PendingReserveAuthorization, row: StoredChannel): bigint {
  const confirmed = BigInt(row.confirmedReserveAmount ?? '0');
  const acknowledged = pending.confirmedAmount === 0n && confirmed <= BigInt(row.initialReserveAmount ?? row.reserveMaxAmount ?? '0');
  return acknowledged ? 0n : maxOf([pending.confirmedAmount, confirmed]);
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
   * verified. Set only when that reading costs more. The buyer's own signing still pays `costUsdc`.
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
  /** A received response's service and usage, attributed to it if the buyer's signing before a close pays it. */
  service?: string;
  /**
   * The price the request was sent for (null: the buyer knew none). The seller's charge for the
   * response is judged at it, whatever price the session holds by then.
   */
  sentPricing?: ServicePricing | null;
  usage?: { inputTokens: bigint; cachedInputTokens: bigint; outputTokens: bigint; unitUsage?: UnitBillingUsage };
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
/** Worker credit a signing step leaves owed, and the verified cost it was counted against: stored with the SpendingAuth. */
type WorkerCreditState = { due: WorkerCreditDue; verifiedCost: bigint };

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
  /** Set only with `maxTotalBudgetUsdc`. */
  private readonly _budget: TotalBudget | null = null;
  private readonly _releaseStore: () => void;
  private _closed = false;
  /** Signatures and commits under way: `close` waits for them. */
  private _underWay = 0;
  /** With a total budget: channelId -> its commits, one at a time. */
  private readonly _commitQueues = new Map<string, Promise<unknown>>();
  /** channelId -> sets the status again that changed while a write for the channel was under way. */
  private readonly _statusToRepeat = new Map<string, () => void>();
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
  /** channelId -> the highest deposit the chain showed (see `seeDeposit`), also when it could not be stored. */
  private readonly _seenDeposits = new Map<string, bigint>();
  /** channelId -> the highest of them and when it was last seen, in ms. One stored earlier counts as seen when this buyer started. */
  private readonly _depositSights = new Map<string, { deposit: bigint; at: number }>();
  private readonly _startedAt = Date.now();
  /** channelId -> what a channel holds whose highest deposit was reorganized away (see `lowerChannelDeposit`). */
  private readonly _loweredDeposits = new Map<string, bigint>();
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
    if (config.maxTotalBudgetUsdc !== undefined) {
      if (!channelStore.getBuyerPaymentChannels) {
        throw buyerFault('maxTotalBudgetUsdc needs a channel store that lists every channel of the buyer', 'buyer-reserve-misconfigured');
      }
      this._budget = new TotalBudget(
        config.maxTotalBudgetUsdc,
        () => channelStore.getBuyerPaymentChannels!(identity.wallet.address),
        (row, fields) => this.whileOpen(() => this._commitAuthorization(row, fields)),
        this._seenDeposits,
        (channelId, deposit) => this.seeChannelDeposit(channelId, deposit),
        `${config.chainId}:${config.channelsContractAddress.toLowerCase()}`,
      );
    }
    this._channelsDomain = makeChannelsDomain(config.chainId, config.channelsContractAddress);

    // First, so that what is read below is not changed by another buyer.
    this._releaseStore = openBuyer(channelStore, identity.wallet.address, this._budget !== null);
    try {
      // Hydrate cumulative maps from persisted active sessions
      this._hydrateFromStore();
    } catch (err) {
      this._releaseStore();
      throw err;
    }
  }

  /**
   * Sign nothing more. Returns at once: another manager of this wallet can open
   * on the same store only when the work under way has finished. A lock on the
   * store's data goes with the store.
   */
  close(): void {
    this._closed = true;
    if (this._underWay === 0) this._releaseStore();
  }

  /** Run something that signs or stores: `close` gives the store free only after it. Refused once closed, also while others finish. */
  async whileOpen<T>(run: () => Promise<T>): Promise<T> {
    if (this._closed) throw closedFault();
    this._underWay += 1;
    try {
      return await run();
    } finally {
      this._underWay -= 1;
      if (this._closed) this.close();
    }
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
    const stored = this._channelStore.getChannelMetadata(channel);
    // Worker attribution lives only in the signed metadata bytes, not in store columns.
    const workers = channel.latestMetadata ? decodeWorkerTail(channel.latestMetadata) : null;
    const metadata = this._sanitizeMetadata(workers ? { ...stored, workers } : stored);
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
    if (credit) {
      if (credit.due.size > 0) this._workerCreditDue.set(peerId, credit.due);
      if (credit.cumulative === persistedCumulative || credit.verifiedCost > persistedCumulative) {
        this._verifiedCost.set(peerId, credit.verifiedCost);
      }
    }
    this._hydrateReserve(channel);
    this._responseTokenTotals.set(peerId, {
      input: Number(channel.tokensDelivered),
      output: Number(channel.previousConsumption),
      requests: channel.requestCount,
    });
  }

  private _hydrateReserve(channel: StoredChannel): void {
    const peerId = channel.peerId;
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

  /** Forget what the seller can still charge for, and its workers' credit still owed: its verified cost was reset. */
  private _dropRequestRecords(sellerPeerId: string): void {
    this._requestLedgers.delete(sellerPeerId);
    this._workerCreditDue.delete(sellerPeerId);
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
   * signing (post-response or catch-up). One the seller billed nothing for is
   * not. A worker request is paid only once its answer verified, so one still
   * pending, failed, sent free or evicted unpaid (forgotten) is not: its cost
   * would reach the pool without the worker's authenticated usage or
   * attribution.
   */
  private _ledgerRecordPayable(sellerPeerId: string, requestId: string, record: DeliveredResponse): boolean {
    if (record.cutOff || record.sellerBilledNothing) return false;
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
    if (older > record.costUsdc) record.olderSellerCostUsdc = older;
    else delete record.olderSellerCostUsdc;
    record.usage = { inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens };
  }

  private _getCeiling(sellerPeerId: string): bigint {
    return this._currentReserveCeiling.get(sellerPeerId) ?? this._config.maxReserveAmountUsdc;
  }

  /** The most the pool can settle on the channel now: while a top-up is pending, only the deposit already locked. */
  private _settleableCeiling(sellerPeerId: string): bigint {
    const pending = this._pendingReserveAuth.get(sellerPeerId);
    return this._withinBudget(sellerPeerId, pending ? pending.confirmedAmount : this._getCeiling(sellerPeerId));
  }

  /** `ceiling`, or what the total budget leaves this seller's channel to sign when that is less. */
  private _withinBudget(sellerPeerId: string, ceiling: bigint): bigint {
    if (!this._budget) return ceiling;
    const room = this._budget.room('spend', this.getActiveSession(sellerPeerId)?.sessionId);
    return room < ceiling ? room : ceiling;
  }

  /** Clean up all in-memory state for a seller when the session ends. */
  cleanupSession(sellerPeerId: string): void {
    this._cumulativeAmount.delete(sellerPeerId);
    this._sellerAccepted.delete(sellerPeerId);
    this._metadata.delete(sellerPeerId);
    this._verifiedCost.delete(sellerPeerId);
    this._dropRequestRecords(sellerPeerId);
    this._sessionPricing.delete(sellerPeerId);
    this._currentReserveCeiling.delete(sellerPeerId);
    this._initialReserveAmount.delete(sellerPeerId);
    this._reserveSalt.delete(sellerPeerId);
    this._pendingReserveAuth.delete(sellerPeerId);
    this._confirmedPeers.delete(sellerPeerId);
    this._rejectedPeers.delete(sellerPeerId);
    this._responseTokenTotals.delete(sellerPeerId);
    this._clearRequestBillingForSeller(sellerPeerId);
    // Worker delivery state outlives the session: a NeedAuth names a request,
    // and a forgotten worker request must stay refused on the next channel too.
    // Answered ones lost their records above, so they free their worker slots.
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
  private async _commitLive(
    channel: StoredChannel,
    cumulativeAmount: bigint,
    signature: string,
    fields: Partial<StoredChannel>,
    metadata: SpendingAuthMetadata,
  ): Promise<CommitOutcome> {
    if (!this._isLive(channel)) return 'retired';
    if (cumulativeAmount < this.getHighestSignedAmount(channel)) return 'superseded';
    await this._commitAuthorization(channel, {
      ...fields,
      authMax: cumulativeAmount.toString(),
      latestBuyerSig: signature,
      latestSpendingAuthSig: signature,
      updatedAt: Date.now(),
    }, metadata);
    if (cumulativeAmount < this.getHighestSignedAmount(channel)) return 'superseded';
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
    if (session) this.setChannelStatus(session.sessionId, status, settledAmount?.toString());
    this.cleanupSession(sellerPeerId);
  }

  /**
   * Set a stored channel's status at once, and again after the write under way
   * for it: on a store that shows a write only later, that one can still bring
   * back the row as it was.
   */
  setChannelStatus(channelId: string, status: ChannelStatus, settledAmount?: string): void {
    const set = (): void => { this._channelStore.updateChannelStatus(channelId, status, settledAmount); };
    set();
    if (this._commitQueues.has(channelId)) this._statusToRepeat.set(channelId, set);
  }

  /** Run one write for a channel after those queued before it. */
  private _inTurn<T>(channelId: string, write: () => Promise<T>): Promise<T> {
    return runQueued(this._commitQueues, channelId, async () => {
      try {
        return await write();
      } finally {
        // Flushed before the next write reads the row: a store may show a status only then.
        for (let repeat = this._statusToRepeat.get(channelId); repeat; repeat = this._statusToRepeat.get(channelId)) {
          this._statusToRepeat.delete(channelId);
          repeat();
          await this._channelStore.flush?.();
        }
      }
    });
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

  /** Rejects when nothing more could be signed because of the total budget: the channel is at its limit, not stuck. */
  async extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative?: bigint,
    requestId?: string,
  ): Promise<string> {
    const { sessionId, topUp, signed } = await this._withSellerLock(sellerPeerId, () => this._extendCurrentSpendingAuth(
      sellerPeerId, minBudgetPerRequest, paymentMux, targetCumulative, requestId,
    ));
    // Sent after the SpendingAuth so the seller processes the higher cumulative
    // first, meeting the on-chain settle threshold for topUp.
    const failure = topUp ? await this._topUpAfterSpendAuthBestEffort(sellerPeerId, paymentMux, 'extendCurrentSpendingAuth') : undefined;
    if (!signed && isBudgetRefusal(failure)) throw failure;
    return sessionId;
  }

  private async _extendCurrentSpendingAuth(
    sellerPeerId: string,
    minBudgetPerRequest: bigint,
    paymentMux: PaymentMux,
    targetCumulative: bigint | undefined,
    requestId: string | undefined,
  ): Promise<{ sessionId: string; topUp: boolean; signed: boolean }> {
    if (this._budget) await this._refreshBudgetIfShort(sellerPeerId);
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

    const nextCumulative = requestedAmount < maxSignable ? requestedAmount : maxSignable;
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
      if (requestedAmount > currentCumulative && this._budget && this._budget.room('spend', session.sessionId) <= currentCumulative) {
        this._budget.requireRoom('spend', session.sessionId, requestedAmount);
      }
      return { sessionId: session.sessionId, topUp: extendNeedsTopUp, signed: false };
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
    if (spendingAuth === 'superseded') return { sessionId: session.sessionId, topUp: extendNeedsTopUp, signed: true };
    this._metadata.set(sellerPeerId, credit.metadata);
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
    return { sessionId: session.sessionId, topUp: extendNeedsTopUp, signed: true };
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
   * when another channel is live once it is this call's turn. With
   * `raiseToDeposit`, `maxCumulative` is a deposit read earlier: what the chain
   * has shown the channel to hold by then, also while the close is signed,
   * counts instead. Zero still sends a bare request.
   */
  buildCloseChannelRequest(
    sellerPeerId: string,
    options: { includeAuth?: boolean; maxCumulative?: bigint; channelId?: string; raiseToDeposit?: boolean } = {},
  ): Promise<CloseChannelRequestPayload> {
    // Under the seller lock, like every other signing step: a worker credit committed while the
    // close is signed (at the same amount, at the reserve ceiling) would otherwise be overwritten
    // by this older tail, and a declined close would leave that older proof as the latest.
    return this._withSellerLock(sellerPeerId, () => this._buildCloseChannelRequest(sellerPeerId, options));
  }

  private async _buildCloseChannelRequest(
    sellerPeerId: string,
    { includeAuth = true, maxCumulative, channelId, raiseToDeposit }: { includeAuth?: boolean; maxCumulative?: bigint; channelId?: string; raiseToDeposit?: boolean },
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

    // The highest deposit seen counts also when it could not be stored, but not once it was reorganized away.
    const depositCap = (): bigint | undefined => (maxCumulative && raiseToDeposit
      ? this._loweredDeposits.get(session.sessionId) ?? maxOf([maxCumulative, this.getChannelDeposit(session)])
      : maxCumulative);
    const signedCumulative = this._cumulativeAmount.get(sellerPeerId) ?? BigInt(session.authMax);
    // The contract rejects a close above the channel's deposit, so a close
    // authorization above it could never settle. Capping it there still covers
    // everything the seller could claim.
    const closeAmount = (): bigint => {
      const cap = depositCap();
      return cap != null && signedCumulative > cap ? cap : signedCumulative;
    };
    const cumulativeAmount = closeAmount();
    const capped = cumulativeAmount < signedCumulative;
    if (!includeAuth || cumulativeAmount <= 0n) {
      return { version: 1, channelId: session.sessionId };
    }

    // Worker credit still owed rides the close from signed headroom: the pool
    // pays a tail signed at the settled amount from what it holds.
    const credit = this._creditWorkers(sellerPeerId, this._sanitizeMetadata(this._metadata.get(sellerPeerId)), 0n, [], cumulativeAmount);
    const currentMeta = credit.metadata;
    const metadataHash = computeMetadataHash(currentMeta);
    const metadataMsg: SpendingAuthMessage = {
      channelId: session.sessionId,
      cumulativeAmount,
      metadataHash,
    };

    const encodedMetadata = encodeMetadata(currentMeta);
    // A capped close authorization is below the signed high-water mark; keep
    // the persisted latest authorization consistent with authMax.
    const { spendingAuthSig, outcome } = await this._signSpendingAuth(metadataMsg, async (signature) => {
      if (capped) return this._isLive(session) ? 'committed' : 'retired';
      return this._commitLive(session, cumulativeAmount, signature, {
        latestMetadata: encodedMetadata,
        workerCreditDue: this._encodeWorkerCredit(sellerPeerId, { due: credit.due, verifiedCost: this._verifiedCost.get(sellerPeerId) ?? 0n }, cumulativeAmount),
      }, currentMeta);
    });
    if (outcome !== 'committed') throw writeDropped(sellerPeerId);
    // Another deposit was seen while this one was signed: a top-up landed, or was reorganized away.
    if (closeAmount() !== cumulativeAmount) {
      return this._buildCloseChannelRequest(sellerPeerId, { includeAuth, maxCumulative, channelId, raiseToDeposit });
    }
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

    const maxAmount = this.replayReserveAmount(sellerPeerId);
    const deadline = this._authDeadline();
    const live = await this._withReserveClaim(session.sessionId, maxAmount, 0n, async () => {
      const pending: PendingReserveAuthorization = {
        signature: await this._signClaimedReserveAuth(session.sessionId, maxAmount, deadline),
        salt,
        maxAmount,
        deadline,
        confirmedAmount: 0n,
      };
      return this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, {
        initialReserveAmount: maxAmount.toString(),
      });
    });
    if (!live) throw writeDropped(sellerPeerId);

    return session.sessionId;
  }

  /**
   * Replay the latest unacknowledged initial reserve or top-up authorization.
   * Sends nothing when it landed, or a newer one was sent, during the chain
   * reads, or when it does not fit the total budget and may never have been
   * sent: the channel then goes back to the reserve before it. Throws when the
   * channel was retired meanwhile.
   */
  async resendPendingReserveAuth(
    sellerPeerId: string,
    paymentMux: PaymentMux,
  ): Promise<string> {
    const session = this.getActiveSession(sellerPeerId);
    const existing = this._pendingReserveAuth.get(sellerPeerId);
    if (!session || !existing) {
      throw new Error(`[BuyerPayment] No pending reserve for seller ${sellerPeerId.slice(0, 12)}...`);
    }

    // Landed, or replaced by a newer one.
    const obsolete = (): boolean => this._pendingReserveAuth.get(sellerPeerId) !== existing;
    // Replayed without a new signature while its deadline holds, so claimed before that is decided.
    const live = await this._withReserveClaim(session.sessionId, existing.maxAmount, 0n, async () => {
      if (obsolete()) return this._isLive(session);
      let pending = existing;
      const now = Math.floor(Date.now() / 1000);
      if (pending.deadline <= now + 30) {
        const deadline = now + this._config.defaultAuthDurationSecs;
        const signature = await this._signClaimedReserveAuth(session.sessionId, pending.maxAmount, deadline);
        pending = { ...pending, signature, deadline };
      }
      return this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, { obsolete });
    }, obsolete).catch(async (err: unknown) => {
      if (faultCodeOf(err) !== 'buyer-budget-too-low' || !await this._restoreReplacedReserve(session)) throw err;
      if (this._pendingReserveAuth.has(sellerPeerId)) await this.resendPendingReserveAuth(sellerPeerId, paymentMux);
      return true;
    });
    if (!live) throw writeDropped(sellerPeerId);
    return session.sessionId;
  }

  /** Go back to the reserve before one that may never have been sent (see `StoredChannel.replacedReserve`), which counts until it expired. False when it was sent for sure. */
  private async _restoreReplacedReserve(session: StoredChannel): Promise<boolean> {
    let restored = false;
    await this.whileOpen(() => this._commitAuthorization(session, (row) => {
      const earlier = row.replacedReserve;
      if (!earlier) return null;
      const confirmed = maxOf([BigInt(earlier.confirmedReserveAmount ?? '0'), BigInt(row.confirmedReserveAmount ?? '0')]);
      const unsent = BigInt(row.reserveMaxAmount ?? '0');
      // Above the unsent reserve only when the chain showed it since.
      const seenHigher = BigInt(row.highestReserveAmount ?? '0') > unsent;
      return {
        fields: {
          ...earlier,
          confirmedReserveAmount: confirmed.toString(),
          reserveAuthPending: earlier.reserveAuthPending === true && confirmed < BigInt(earlier.reserveMaxAmount ?? '0'),
          replacedReserve: null,
          // The row's deadline is the last one signed for the channel.
          unsentReserve: { amount: maxOf([unsent, BigInt(row.unsentReserve?.amount ?? '0')]).toString(), deadline: row.deadline },
        },
        over: { ...row, ...earlier, deadline: row.deadline, ...(seenHigher ? { highestReserveAmount: row.highestReserveAmount } : {}) },
        afterWrite: () => {
          this._pendingReserveAuth.delete(session.peerId);
          this._hydrateReserve(this._channelStore.getChannel(session.sessionId)!);
          restored = true;
        },
      };
    }));
    return restored;
  }

  /** Reconcile the locally usable ceiling with an authoritative on-chain read. */
  async reconcileReserveAmount(sellerPeerId: string, onChainAmount: bigint): Promise<void> {
    const session = this.getActiveSession(sellerPeerId);
    if (!session || this._closed) return;

    this.seeChannelDeposit(session.sessionId, onChainAmount);
    await this.whileOpen(() => this._commitAuthorization(session, (stored) => {
      // A read below the deposit already known comes from an RPC behind the
      // chain, unless that one was reorganized away (see `lowerChannelDeposit`).
      const deposit = this.getChannelDeposit(stored);
      const pending = this._pendingReserveAuth.get(sellerPeerId);
      const applied = pending != null && deposit >= pending.maxAmount;
      return {
        fields: { reserveAuthPending: pending != null && !applied, confirmedReserveAmount: deposit.toString(), updatedAt: Date.now() },
        afterWrite: () => {
          // The chain is authoritative even when it is ahead of our latest locally
          // persisted authorization (for example after recovery on another device).
          // A pending top-up the read has not seen yet keeps the ceiling
          // topUpReserve gave it; the read only says what is confirmed so far.
          // Dropping the ceiling below it left the buyer unable to sign for work
          // already served past the old deposit, once the top-up had landed.
          const ceiling = this._getCeiling(sellerPeerId);
          this._currentReserveCeiling.set(sellerPeerId, pending != null && !applied && ceiling > deposit ? ceiling : deposit);
          if (!pending || !applied) return;
          this._pendingReserveAuth.delete(sellerPeerId);
          // An initial ReserveAuth can land on-chain immediately before the browser
          // crashes and lose its AuthAck. The authoritative channel read is an
          // equivalent confirmation and must reopen signing before the first
          // post-reload request is allowed through.
          if (pending.confirmedAmount === 0n) this._confirmedPeers.add(sellerPeerId);
        },
      };
    })).catch(async (err: unknown) => {
      // At once: what the caller does next may need the chain, and a restart forgets it.
      await this.storeSeenDeposits();
      throw err;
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

  /**
   * Store `channel` with `fields`, and `metadata` when a spend signs it. The
   * highest reserve ever signed stays, also for a total budget set later. The
   * fields go over the row as it is stored by then, one commit at a time: a
   * store may show a commit only once it resolves, and a copy read before that
   * would undo a signed spend or reserve. `fields` may be worked out from that
   * row, or be null to store nothing. `afterWrite` follows the stored write in
   * memory, before the next commit, while the channel is live; what it returns
   * is stored in the same turn, over the reserve from before this commit, and
   * has already taken effect when that fails. `over` is the row whose highest
   * reserve stays, when not the stored one. Runs within `whileOpen`, so that what
   * a closed buyer had begun to sign is still stored.
   */
  private async _commitAuthorization(
    channel: StoredChannel,
    fields: Partial<StoredChannel> | ((stored: StoredChannel) => { fields: Partial<StoredChannel>; afterWrite: () => Partial<StoredChannel> | void; over?: StoredChannel } | null),
    metadata?: SpendingAuthMetadata,
  ): Promise<void> {
    await this._inTurn(channel.sessionId, async () => {
      const stored = this._channelStore.getChannel(channel.sessionId);
      const commit = typeof fields === 'function' ? fields(stored ?? channel) : { fields, afterWrite: undefined, over: undefined };
      if (!commit) return;
      const { fields: changed, afterWrite, over = stored } = commit;
      const write = (changed: Partial<StoredChannel>, row: StoredChannel | null): Promise<void> => this._writeAuthorization(
        withHighestReserve({ ...(row ?? channel), ...changed }, over),
        metadata ?? (row ? this._channelStore.getChannelMetadata(row) : this._metadata.get(channel.peerId)),
      );
      // A higher spend was stored first: it stays, with its own signature.
      if (stored && changed.authMax !== undefined && BigInt(changed.authMax) < BigInt(stored.authMax)) return;
      await write(changed, stored);
      // Retired during the write, which may have brought the row back as it was.
      if (!afterWrite || !this._isLive(channel) || this._statusToRepeat.has(channel.sessionId)) return;
      const more = afterWrite();
      if (!more) return;
      await write(more, this._channelStore.getChannel(channel.sessionId)).catch((err: unknown) => {
        debugWarn(`[BuyerPayment] Could not store whether a reserve was sent on channel ${channel.sessionId.slice(0, 18)}...: ${err instanceof Error ? err.message : err}`);
      });
    });
  }

  /**
   * Write fields nothing signs. Beside queued commits they take their turn among
   * the channel's commits and keep it until they are flushed, or one would undo
   * the other. `wroteNow` is false for a write that still waits for its turn;
   * `pending` is null when nothing is left to wait for.
   */
  private _updateChannel(channel: StoredChannel, fields: Partial<StoredChannel>): { wroteNow: boolean; pending: Promise<void> | null } {
    if (this._closed) throw closedFault();
    const write = (row: StoredChannel): void => { this._channelStore.upsertChannel({ ...row, ...fields, updatedAt: Date.now() }); };
    const wroteNow = !this._commitQueues.has(channel.sessionId);
    if (wroteNow) write(channel);
    if (wroteNow && !this._channelStore.flush) return { wroteNow, pending: null };
    const pending = this.whileOpen(() => this._inTurn(channel.sessionId, async () => {
      if (!wroteNow) write(this._channelStore.getChannel(channel.sessionId) ?? channel);
      await this._channelStore.flush?.();
    }));
    return { wroteNow, pending };
  }

  private async _writeAuthorization(channel: StoredChannel, metadata: SpendingAuthMetadata | undefined): Promise<void> {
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
   * a SpendingAuth committed while the ReserveAuth was signed or stored keeps
   * its higher cumulative, which is also the one sent. Nothing is stored or sent
   * when it is `obsolete` by its turn. False, with nothing sent or adopted, once
   * the session is no longer live. Throws, with nothing sent or adopted and the
   * row as it was, when it no longer fits the total budget. With one, the row
   * also says what was there before until the reserve is sent or refused: should
   * the process end in between, a restart counts it and can replay it or go back.
   */
  private async _commitAndSendReserveAuth(
    session: StoredChannel,
    sellerPeerId: string,
    pending: PendingReserveAuthorization,
    paymentMux: PaymentMux,
    options: { initialReserveAmount?: string; obsolete?: () => boolean } = {},
  ): Promise<boolean> {
    const current = this._isLive(session) ? this._channelStore.getChannel(session.sessionId) : null;
    if (!current) return false;
    const metadata = this._sanitizeMetadata(this._metadata.get(sellerPeerId));
    let refusal: unknown;
    let sent = false;
    const send = (): void => {
      this._pendingReserveAuth.set(sellerPeerId, pending);
      // Replaying an initial reserve requires a fresh AuthAck. A top-up does not:
      // current sellers only acknowledge the initial/recovered channel, while
      // top-up confirmation comes from the authoritative on-chain read.
      if (pending.confirmedAmount === 0n) this._confirmedPeers.delete(sellerPeerId);
      paymentMux.sendSpendingAuth({
        channelId: session.sessionId,
        cumulativeAmount: (this._channelStore.getChannel(session.sessionId) ?? current).authMax,
        metadataHash: computeMetadataHash(metadata),
        metadata: encodeMetadata(metadata),
        spendingAuthSig: pending.signature,
        reserveSalt: pending.salt,
        reserveMaxAmount: pending.maxAmount.toString(),
        reserveDeadline: pending.deadline,
      });
      this._currentReserveCeiling.set(sellerPeerId, pending.maxAmount);
    };
    // Checked and sent in the turn of its write: no other commit comes in between.
    await this._commitAuthorization(current, (row) => {
      if (options.obsolete?.()) return null;
      const earlier = reserveFieldsOf(row);
      const afterWrite = (): Partial<StoredChannel> | void => {
        try {
          this._budget?.requireRoom('reserve', session.sessionId, pending.maxAmount);
        } catch (err) {
          refusal = err;
          return { ...earlier, replacedReserve: row.replacedReserve };
        }
        send();
        sent = true;
        if (this._budget) return { replacedReserve: null };
      };
      return {
        fields: {
          deadline: pending.deadline,
          latestBuyerSig: pending.signature,
          reserveSalt: pending.salt,
          ...(options.initialReserveAmount !== undefined
            ? { initialReserveAmount: options.initialReserveAmount }
            : {}),
          reserveMaxAmount: pending.maxAmount.toString(),
          latestReserveAuthSig: pending.signature,
          latestReserveDeadline: pending.deadline,
          reserveAuthPending: true,
          confirmedReserveAmount: confirmedBeside(pending, row).toString(),
          // One replayed that may never have been sent still goes back to what it replaced.
          replacedReserve: this._budget ? (options.obsolete && row.replacedReserve) || earlier : null,
          updatedAt: Date.now(),
        },
        afterWrite,
      };
    });
    if (refusal) throw refusal;
    return sent || this._isLive(session);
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
    const { spendingAuthSig, outcome } = await this._signSpendingAuth({
      channelId: channel.sessionId,
      cumulativeAmount,
      metadataHash,
    }, (signature) => this._commitLive(channel, cumulativeAmount, signature, {
      latestMetadata: encodedMetadata,
      ...(workerCredit ? { workerCreditDue: this._encodeWorkerCredit(channel.peerId, workerCredit, cumulativeAmount) } : {}),
    }, sanitizedMetadata));
    if (outcome !== 'committed') return outcome;

    return {
      channelId: channel.sessionId,
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash,
      metadata: encodedMetadata,
      spendingAuthSig,
    };
  }

  /** Never rejects: returns why the top-up failed. */
  private async _topUpAfterSpendAuthBestEffort(
    sellerPeerId: string,
    paymentMux: PaymentMux,
    context: 'extendCurrentSpendingAuth' | 'handleNeedAuth',
  ): Promise<unknown> {
    try {
      await this.topUpReserve(sellerPeerId, paymentMux);
    } catch (err) {
      debugWarn(`[BuyerPayment] ${context}: topUpReserve failed: ${err instanceof Error ? err.message : err}`);
      return err;
    }
    return undefined;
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
    pricingMap?: { defaults: ServicePricing; services: Record<string, ServicePricing> },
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
    this._confirmedPeers.delete(sellerPeerId);

    const { channelId, salt, deadline } = terms;
    debugLog(`[BuyerPayment] authorizeSpending: channel=${channelId.slice(0, 18)}... seller=${sellerPeerId.slice(0, 12)}... amount=${minBudgetPerRequest}`);

    const maxAmount = reserveAmount;
    return this._withReserveClaim(channelId, maxAmount, 0n, async () => {
      const reserveAuthSig = await this._signClaimedReserveAuth(channelId, maxAmount, deadline);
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

      await this._commitAuthorization(this._newBuyerChannel(terms, maxAmount, reserveAuthSig, initialMetadata), {}, initialMetadata);
      this._requireRoomToSend(channelId, maxAmount, () => {
        if (this.getActiveSession(sellerPeerId)?.sessionId === channelId) this.retireSession(sellerPeerId, CHANNEL_STATUS.GHOST);
      });
      // Store full pricing map (defaults + all per-service overrides).
      // Merge 402-negotiated pricing on top of peer-metadata defaults so
      // the seller's live rate takes precedence over cached peer metadata. Only
      // now: an opening that was refused leaves no prices for the next channel.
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
      this._sendOpeningReserveAuth(paymentMux, terms, maxAmount, reserveAuthSig, initialMetadata);
      this._currentReserveCeiling.set(sellerPeerId, maxAmount);

      return channelId;
    });
  }

  private async _newChannelTerms(sellerPeerId: string, metadata?: PeerMetadata): Promise<NewChannelTerms> {
    await this.storeSeenDeposits();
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

  /** Sign the threshold SpendingAuth and the final ReserveAuth, both claimed already, that let the seller run topUp() right after reserve(). */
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
      reserveAuthSig: await this._signClaimedReserveAuth(channelId, maxAmount, deadline),
    };
  }

  private _authDeadline(): number {
    return Math.floor(Date.now() / 1000) + this._config.defaultAuthDurationSecs;
  }

  /** The only place a ReserveAuth is signed. Its amount is claimed before (see `_withReserveClaim`), and must still fit once signed. */
  private async _signClaimedReserveAuth(channelId: string, maxAmount: bigint, deadline: number): Promise<string> {
    const signature = await signReserveAuth(this._signer, this._channelsDomain, { channelId, maxAmount, deadline: BigInt(deadline) });
    this._budget?.requireRoom('reserve', channelId, maxAmount);
    return signature;
  }

  /** Right before a stored ReserveAuth is sent: `undo` what was adopted, and throw, when it stopped fitting the total budget while it was stored. */
  private _requireRoomToSend(channelId: string, amount: bigint, undo: () => void): void {
    try {
      this._budget?.requireRoom('reserve', channelId, amount);
    } catch (err) {
      undo();
      throw err;
    }
  }

  /** The only place a SpendingAuth is signed, except in an opening's batch: refused when it does not fit the total budget. `commit` stores it. */
  private _signSpendingAuth(
    message: SpendingAuthMessage,
    commit: (signature: string) => Promise<CommitOutcome>,
  ): Promise<{ spendingAuthSig: string; outcome: CommitOutcome }> {
    return this.whileOpen(async () => {
      const release = this._budget?.claim('spend', message.channelId, message.cumulativeAmount);
      try {
        const spendingAuthSig = await signSpendingAuth(this._signer, this._channelsDomain, message);
        return { spendingAuthSig, outcome: await commit(spendingAuthSig) };
      } finally {
        release?.();
      }
    });
  }

  /** Before a SpendingAuth is capped: read how retired channels ended when the budget leaves less than the reserve. */
  private async _refreshBudgetIfShort(sellerPeerId: string): Promise<void> {
    await this._budget?.refreshIfShort(this.getActiveSession(sellerPeerId)?.sessionId, this._getCeiling(sellerPeerId));
  }

  /**
   * Sign, store and send a ReserveAuth of `amount` in `run`. With a total
   * budget, claim room for it, and for `spend` signed with it, until `run` ends
   * (see TotalBudget.claim). Refuses when the buyer's deposits cannot be read.
   * One that is `obsolete` after the reads claims nothing: `run` sees that too.
   */
  private _withReserveClaim<T>(channelId: string, amount: bigint, spend: bigint, run: () => Promise<T>, obsolete = (): boolean => false): Promise<T> {
    return this.whileOpen(async () => {
      if (!this._budget) return run();
      await this.storeSeenDeposits();
      try {
        await this.getBalance();
      } catch (cause) {
        throw depositsUnreadable(cause);
      }
      await this._budget.refresh({ channelId, amount });
      // What is being stored for the channel may make this one obsolete.
      await this._commitQueues.get(channelId);
      if (obsolete()) return run();
      const releaseReserve = this._budget.claim('reserve', channelId, amount);
      try {
        const releaseSpend = this._budget.claim('spend', channelId, spend);
        try {
          return await run();
        } finally {
          releaseSpend();
        }
      } finally {
        releaseReserve();
      }
    });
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
    if (this._closed) return;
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
      await this.whileOpen(() => this._commitAuthorization(session, (stored) => {
        // A chain read, or a newer authorization, was stored first.
        if (this._pendingReserveAuth.get(sellerPeerId) !== pending) return null;
        const confirmed = maxOf([pending.maxAmount, BigInt(stored.confirmedReserveAmount ?? '0')]);
        return {
          fields: { reserveAuthPending: false, confirmedReserveAmount: confirmed.toString(), updatedAt: Date.now() },
          afterWrite: () => {
            this._currentReserveCeiling.set(sellerPeerId, confirmed);
            this._pendingReserveAuth.delete(sellerPeerId);
          },
        };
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
   * maxSignable = verifiedCost + maxPerRequestUsdc, capped at the reserve
   * ceiling and at what a total budget leaves.
   */
  private _maxSignable(sellerPeerId: string): bigint {
    const verified = this._verifiedCost.get(sellerPeerId) ?? 0n;
    return this._maxSignableForVerified(sellerPeerId, verified);
  }

  private _maxSignableForVerified(sellerPeerId: string, verified: bigint): bigint {
    const ceiling = this._withinBudget(sellerPeerId, this._getCeiling(sellerPeerId));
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

  /** Lets a total budget see how retired channels ended. Without it they keep counting with their whole reserve. */
  setChannelReader(reader: BudgetChannelReader): void {
    this._budget?.setChannelReader(reader);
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
    ledger.set(requestId, this._workerDeliveries.isForgotten(sellerPeerId, requestId) ? { ...delivered, costUsdc: 0n, olderSellerCostUsdc: undefined } : { ...delivered });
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
        this.seeChannelDeposit(channelId, deposit);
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
    if (this._budget) await this._refreshBudgetIfShort(sellerPeerId);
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
    newAmount = this._amountWithWorkerCredit(sellerPeerId, prevAmount, newAmount, credit.metadata !== usageMeta);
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

    const metadataMsg: SpendingAuthMessage = {
      channelId: session.sessionId,
      cumulativeAmount: newAmount,
      metadataHash: metadataHashHex,
    };
    // Sign EIP-712 SpendingAuth and persist updated cumulative values to BuyerChannelStore
    const { spendingAuthSig, outcome } = await this._signSpendingAuth(metadataMsg, (signature) => this._commitLive(session, newAmount, signature, {
      requestCount: Number(newMeta.cumulativeRequestCount),
      latestMetadata: encodedMetadata,
      workerCreditDue: this._encodeWorkerCredit(sellerPeerId, { due: credit.due, verifiedCost: nextVerifiedCost }, newAmount),
    }, newMeta));
    if (outcome !== 'committed') throw writeDropped(sellerPeerId);

    this._cumulativeAmount.set(sellerPeerId, newAmount);
    this._verifiedCost.set(sellerPeerId, nextVerifiedCost);
    this._metadata.set(sellerPeerId, newMeta);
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
    if (this._budget) await this._refreshBudgetIfShort(sellerPeerId);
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
    if (hasPositiveCost(payload.lastRequestCost) && !record) {
      debugWarn(
        `[BuyerPayment] Refusing NeedAuth from ${sellerPeerId.slice(0, 12)}... claiming a cost for request ` +
        `${payload.requestId ?? '(none)'}: nothing is owed for it`,
      );
      return false;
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

    // A verified worker answer whose cost the buyer already signed ahead of
    // (headroom from a seller prompt or a top-up): nothing new to sign, but it
    // is counted below and its worker credited from that headroom.
    const coveredByHeadroom = requiredCumulativeAmount <= currentCumulative && record !== undefined && workerDelivery !== undefined;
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
        const sellerFreshExplicit = payload.freshInputTokens != null
          ? BigInt(payload.freshInputTokens)
          : null;
        const freshIn = sellerFreshExplicit ?? (reportedCachedInputTokens > 0n
          ? BigInt(Math.max(0, Number(reportedInputTokens) - Number(reportedCachedInputTokens)))
          : reportedInputTokens);
        const pricing = this._requestPricing(sellerPeerId, payload.requestId, buyerService, requestBilling);
        const tokenEstimate = pricing
          ? computeCostUsdc(Number(freshIn), Number(reportedOutputTokens), pricing, Number(reportedCachedInputTokens))
          : 0n;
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
    // An older seller reads one usage shape higher than this buyer does
    // (`olderSellerCostUsdc`); its claim is judged against that reading, so the
    // difference does not use up the overdraft window and stall it.
    const verifiableCost = record
      ? this._costCeilingWithTolerance(record.olderSellerCostUsdc ?? record.costUsdc, requestBilling)
      : 0n;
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
    const previousVerifiedCost = this._verifiedCost.get(sellerPeerId) ?? 0n;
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
    const paidInputTokens = countsPaidFor ? atMostObserved(reportedInputTokens, observed?.inputTokens) : 0n;
    const paidCachedInputTokens = countsPaidFor ? atMostObserved(reportedCachedInputTokens, observed?.cachedInputTokens) : 0n;
    const paidOutputTokens = countsPaidFor ? atMostObserved(reportedOutputTokens, observed?.outputTokens) : 0n;

    const recordCommittedNeedAuth = (
      credit: { metadata: SpendingAuthMetadata; due: WorkerCreditDue },
      countedCosts: Iterable<readonly [string, bigint]>,
    ): void => {
      this._metadata.set(sellerPeerId, credit.metadata);
      this._verifiedCost.set(sellerPeerId, nextVerifiedCost);
      if (record) ledger!.delete(payload.requestId!);
      this._commitWorkerCredit(sellerPeerId, credit.due, countedCosts);
    };
    const accountForResponseWithoutFullAdvance = async (): Promise<void> => {
      if (!record) return;
      const counted = [[payload.requestId!, verifiedCostDelta] as const];
      const usage = record.usage ?? {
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
          const stored = this._isLive(session!) ? this._channelStore.getChannel(session!.sessionId) : null;
          if (!stored) return;
          await this.whileOpen(() => this._commitAuthorization(
            stored,
            { workerCreditDue: this._encodeWorkerCredit(sellerPeerId, workerCredit, BigInt(stored.authMax)), updatedAt: Date.now() },
          ));
          if (!this._isLive(session!)) return;
        }
        // The seller bills it after all, so a zero-cost frame that came first no
        // longer keeps its usage out of what the close signs.
        ledger!.set(payload.requestId!, { ...record, costUsdc: 0n, costCounted: true, sellerBilledNothing: false });
        this._verifiedCost.set(sellerPeerId, nextVerifiedCost);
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
    // deposit first; the next prompt signs the rest.
    let confirmedDeposit = this._pendingReserveAuth.get(sellerPeerId)?.confirmedAmount ?? 0n;
    if (confirmedDeposit > 0n && currentCumulative < confirmedDeposit && effectiveAmount > confirmedDeposit) {
      // A top-up may have landed already, with the seller's catch-up prompt
      // for it answered before this request crossed the old deposit: no prompt
      // would come for the rest. Read the deposit first and cap at what is
      // locked on-chain now; a top-up that fully landed leaves no cap.
      const outstanding = await this._outstandingTopUp(sellerPeerId, session.sessionId, this._getCeiling(sellerPeerId));
      if (outstanding === null) return false;
      // A landed top-up was reconciled and stored during the read: sign onto
      // that row, or the commit below writes the pending reserve back.
      const current = this.getActiveSession(sellerPeerId);
      if (current?.sessionId !== session.sessionId) return false;
      session = current;
      // Or the opening was replayed instead, which lowers the ceiling again.
      const ceiling = this._getCeiling(sellerPeerId);
      if (effectiveAmount > ceiling) effectiveAmount = ceiling;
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
    metadata: SpendingAuthMetadata,
    workerCredit: WorkerCreditState,
    response: { requestId: string | null; usage: NonNullable<DeliveredResponse['usage']>; paymentMux: PaymentMux; onCommitted: () => void },
  ): Promise<void> {
    const amount = this._amountWithWorkerCredit(sellerPeerId, currentCumulative, currentCumulative, true);
    const signed = await this._commitUpdatedSpendingAuth(session, sellerPeerId, amount, metadata, workerCredit);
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

    await this.storeSeenDeposits();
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
      if (this._budget) throw depositsUnreadable(err);
      debugWarn(
        `[BuyerPayment] topUpReserve: unable to verify buyer deposits before signing top-up: ` +
        `${err instanceof Error ? err.message : err}`,
      );
    }

    // A load-sized step also shrinks to the total budget. The configured step is refused when it does not fit.
    const budgetLeft = additionalReserve > step ? await this.reserveBudgetLeft(session.sessionId, prevCeiling + additionalReserve) : null;
    if (budgetLeft !== null && budgetLeft < prevCeiling + additionalReserve) {
      additionalReserve = budgetLeft > prevCeiling + step ? budgetLeft - prevCeiling : step;
    }
    const newCeiling = prevCeiling + additionalReserve;
    debugLog(`[BuyerPayment] topUpReserve: channel=${session.sessionId.slice(0, 18)}... ceiling ${prevCeiling} → ${newCeiling}`);

    const sent = await this._withReserveClaim(session.sessionId, newCeiling, 0n, async () => {
      const reserveAuthSig = await this._signClaimedReserveAuth(session.sessionId, newCeiling, deadline);
      const pending: PendingReserveAuthorization = {
        signature: reserveAuthSig,
        salt: this._reserveSalt.get(sellerPeerId) ?? '0x' + '00'.repeat(32),
        maxAmount: newCeiling,
        deadline,
        // Stacked on a top-up still pending: the chain has confirmed only what that one had.
        confirmedAmount: prevCeiling - outstanding,
      };

      // Send ReserveAuth sig with reserve fields (same pattern as initial authorizeSpending).
      // The seller uses this to call topUp() on-chain with the new maxAmount.
      return this._commitAndSendReserveAuth(session, sellerPeerId, pending, paymentMux, {
        initialReserveAmount: session.initialReserveAmount ?? prevCeiling.toString(),
      });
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

  /** Whether a cap on what all channels may cost in total is set (`maxTotalBudgetUsdc`). */
  get hasTotalBudget(): boolean {
    return Boolean(this._budget);
  }

  /**
   * The most the total budget lets `channelId`, or a new channel, reserve in
   * total. Null without a budget. Throws while a channel whose reserve is not
   * known for sure is not closed for good. `wanted` is what it is asked for.
   */
  async reserveBudgetLeft(channelId?: string, wanted = this._config.maxReserveAmountUsdc): Promise<bigint | null> {
    if (!this._budget) return null;
    await this._budget.refresh({ channelId, amount: wanted });
    return this._budget.reserveRoom(channelId);
  }

  /** Remember a deposit the chain showed, and return the highest one seen of the channel. It counts from now on; `storeSeenDeposits` stores it. */
  seeChannelDeposit(channelId: string, deposit: bigint): bigint {
    const highest = seeDeposit(this._seenDeposits, channelId, deposit);
    if (deposit === highest) this._depositSights.set(channelId, { deposit, at: Date.now() });
    if (deposit > (this._loweredDeposits.get(channelId) ?? deposit)) this._loweredDeposits.set(channelId, deposit);
    return highest;
  }

  /** What the channel holds: the highest deposit known, unless it was reorganized away. */
  getChannelDeposit(channel: StoredChannel): bigint {
    return this._loweredDeposits.get(channel.sessionId)
      ?? maxOf([BigInt(channel.confirmedReserveAmount ?? '0'), this._seenDeposits.get(channel.sessionId) ?? 0n]);
  }

  /**
   * Take a lower deposit, read from the block made at `blockTimeSec`, for what
   * the channel holds. Only when that block is newer than the last sight of the
   * higher one, which was reorganized away then: an older one is from an RPC
   * behind the chain. A total budget keeps counting the higher one, because its
   * top-up can land again.
   */
  lowerChannelDeposit(channel: StoredChannel, deposit: bigint, blockTimeSec: number): void {
    const known = this.getChannelDeposit(channel);
    const sight = this._depositSights.get(channel.sessionId);
    const seenAt = sight && sight.deposit >= known ? sight.at : this._startedAt;
    if (deposit < known && blockTimeSec * 1000 > seenAt) this._loweredDeposits.set(channel.sessionId, deposit);
  }

  /** With a total budget: store the deposits seen that an earlier write failed to, before a check that needs the chain can fail. */
  async storeSeenDeposits(): Promise<void> {
    await this._budget?.storeSeen();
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
    if (price > this.maxVideoRequestUsdc || requiredCumulative >= price || openingReserve > price) {
      throw buyerFault(`[BuyerPayment] Refusing one-off channel: price=${price} opening=${openingReserve} fee=${requiredCumulative}`, 'buyer-session-state');
    }
    const existing = this.getOneOffChannelForRequest(sellerPeerId, requestId);
    if (existing) return existing;
    const terms = await this._newChannelTerms(sellerPeerId, metadataArg);
    const { channelId, deadline } = terms;
    const metadata = this._sanitizeMetadata({ ...ZERO_METADATA });
    // The price is this channel's whole reserve: claim it, and what is signed as spent, before signing any part.
    const { openingReserveSig, reserveBatch } = await this._withReserveClaim(channelId, price, requiredCumulative, async () => {
      const openingSig = await this._signClaimedReserveAuth(channelId, openingReserve, deadline);
      const batch = requiredCumulative > 0n
        ? await this._signReserveBatch(channelId, requiredCumulative, metadata, price, deadline)
        : undefined;
      await this._commitAuthorization(this._newBuyerChannel(terms, openingReserve, openingSig, metadata, {
        channelKind: CHANNEL_KIND.ONE_OFF,
        oneOffRequestId: requestId,
        reserveMaxAmount: price.toString(),
        ...(batch ? {
          authMax: batch.cumulativeAmount,
          latestBuyerSig: batch.spendingAuthSig,
          latestSpendingAuthSig: batch.spendingAuthSig,
          latestReserveAuthSig: batch.reserveAuthSig,
        } : {}),
      }), {}, metadata);
      return { openingReserveSig: openingSig, reserveBatch: batch };
    });
    this._requireRoomToSend(channelId, price, () => this.setChannelStatus(channelId, CHANNEL_STATUS.GHOST));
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
    if (!state || this._closed) return;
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
    this.setChannelStatus(channelId, status, settledOnChain?.toString());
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
    if (settled !== undefined) this.setChannelStatus(channelId, CHANNEL_STATUS.SETTLED, settled.toString());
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
        await this._updateChannel(channel, {
          reserveAuthPending: false,
          confirmedReserveAmount: channel.reserveMaxAmount ?? state.price.toString(),
        }).pending;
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
    // First, so that what is read below is not from before the chain reads.
    if (this._budget) await this._budget.refreshIfShort(channelId, this._oneOffChannels.get(channelId)?.price ?? 0n);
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
      validateUnitBillingUsage(billing.unitModel, billing.context, payload.billingUsage, state.price, this._costTolerance, observed);
      usage = observed ?? unitUsageFromReport(payload.billingUsage);
    } catch (err) {
      debugWarn(`[BuyerPayment] One-off NeedAuth billingUsage rejected: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (this._budget && state.price > this._budget.room('spend', channelId)) {
      debugWarn(`[BuyerPayment] One-off NeedAuth refused: the price ${state.price} would exceed the total budget`);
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
    if (!session || this._closed) return;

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

    this._updateChannel(session, {
      tokensDelivered: String(totals.input),
      previousConsumption: String(totals.output),
      requestCount: totals.requests,
    }).pending?.catch((err: unknown) => {
      debugWarn(`[BuyerPayment] Failed to persist token counts: ${err instanceof Error ? err.message : err}`);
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
    const failed = (err: unknown): void => {
      debugWarn(`[BuyerPayment] Failed to persist video job for ${channelId.slice(0, 18)}...: ${err instanceof Error ? err.message : String(err)}`);
    };
    try {
      const channel = this._channelStore.getChannel(channelId);
      if (!channel) return true;
      const { wroteNow, pending } = this._updateChannel(channel, {
        oneOffVideoJob: job ? JSON.stringify(job, (_key, value) => typeof value === 'bigint' ? { $bigint: value.toString() } : value) : null,
      });
      pending?.catch(failed);
      // One that waits for its turn may still fail: not stored yet.
      return wroteNow;
    } catch (err) {
      failed(err);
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

function closedFault(): Error {
  return buyerFault('This buyer is closed and signs no more payments', 'buyer-session-state');
}

function depositsUnreadable(cause: unknown): Error {
  return buyerFault(
    `Refusing to sign a reserve under a total budget: the buyer's deposits could not be read (${cause instanceof Error ? cause.message : cause})`,
    'chain-rpc-unavailable',
    { cause },
  );
}

function videoJobKey(sellerPeerId: string, protocol: string, jobId: string): string {
  return `${sellerPeerId.toLowerCase()}\n${protocol}\n${jobId}`;
}

function imagePromptTokens(billing: BuyerRequestBillingEntry | undefined): number {
  const facts = billing?.requestFacts;
  return facts?.kind === 'image' ? facts.image.promptTokens ?? 0 : 0;
}
