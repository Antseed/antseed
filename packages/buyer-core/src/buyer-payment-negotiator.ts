import { isHexString } from 'ethers';
import type { BuyerIdentity } from './interfaces.js';
import type { BuyerConnection } from './interfaces.js';
import { PaymentMux } from './payment-mux.js';
import { ConnectionState } from '@antseed/protocol/connection-state';
import type { PeerId } from '@antseed/protocol/peer-id';
import type { VideoOptions } from '@antseed/protocol/peer-metadata';
import type { BuyerPeerView } from './interfaces.js';
import {
  ANTSEED_FAULT_ATTRIBUTION_HEADER,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/protocol/http';
import {
  computeOneOffChannelPlan,
  PAYMENT_CODE_CHANNEL_EXHAUSTED,
  PAYMENT_CODE_ONE_OFF_CHANNEL_REQUIRED,
  peerSupportsCooperativeClose,
  type PaymentRequiredPayload,
  type CloseChannelResultPayload,
  type OneOffChannelPlan,
} from '@antseed/protocol/messages';
import { decodeOneOffChannelPlan } from '@antseed/protocol/payment-codec';
import { ReplacementOutdatedError, type BuyerPaymentManager, type ReplacedChannel } from './buyer-payment-manager.js';
import type { BuyerFreeUsageManager } from './buyer-free-usage-manager.js';
import type { DepositsClient } from './deposits-client.js';
import type { ChannelsClient } from './channels-client.js';
import {
  CHANNEL_ROLE,
  CHANNEL_STATUS,
  type BuyerChannelStore,
  type StoredChannel,
} from './channel-store-types.js';
import { classifyOnChainChannel, type OnChainChannelState } from './channel-session-state.js';
import { closedOnChain, reconcileStoredChannels, reserveCanNeverLand, type ChannelReconcileResult } from './channel-reconcile.js';
import { peerIdToAddress } from '@antseed/protocol/peer-id';
import { debugLog, debugWarn } from './debug.js';
import type { SellerAddressResolver } from './seller-address-resolver.js';
import { SellerAuthorizationError } from './seller-address-resolver.js';
import { parseResponseUsage } from './response-usage.js';
import { boundedUsage, chatOutputLimit, usageForBilling } from './estimated-usage.js';
import { computeCostUsdc, estimateTokensFromBytesSampled, type ServicePricing } from './pricing.js';
import { formatUsdc } from './usdc-utils.js';
import { parseJsonObject, tryParseJsonObject } from '@antseed/protocol/json-codec';
import { extractUsageBeforeDetailsSubset, nativeVideoAcceptance, nativeVideoRoute } from '@antseed/api-adapter';
import type { UnitBillingModelV1, UnitBillingUsage } from '@antseed/protocol/billing';
import type { ServiceApiProtocol } from '@antseed/protocol/service-api';
import {
  captureUnitBillingContext,
  computeFinalUnitBilling,
  estimateUnitRequestCost,
  extractUnitResponseUsage,
  ZERO_TOKEN_USAGE,
  type FinalUnitBillingResult,
} from './unit-billing.js';
import { describeImageSizeMismatch, type CheckedImageAnswer, type ImageSizeMismatch } from './image-answer.js';
import { AntseedRequestError, buyerFault, faultCodeOf, peerFault } from './errors.js';

export interface BuyerNegotiatorConfig {
  /**
   * Live chain-RPC reachability signal. When it returns false the negotiator
   * skips best-effort on-chain reads (like the pre-negotiation balance check)
   * instead of letting them fail or hang — off-chain signing continues either
   * way, so payments keep working through RPC outages.
   */
  isChainReachable?: () => boolean;
  /**
   * Called when a best-effort on-chain read fails, so the reachability
   * monitor can re-detect a mid-session RPC outage instead of staying
   * optimistically "ready" forever.
   */
  onChainReadFailure?: () => void;
}

/**
 * How long a resent authorization gets to reach the seller and release the
 * requests parked on it: the seller waits up to 5 s for a catch-up before it
 * answers 402, plus the round trip. The same target asked for within this
 * time is the same burst, not a refusal.
 */
const RESEND_SETTLE_MS = 7_000;
/** How often the chain is asked whether a channel opened after all, while its opening reserve, sent again, is not acknowledged. */
const REPLAY_CHAIN_CHECK_MS = 3_000;
/** How long a request waits for the others still running on a channel it has to replace, before it is answered 503. */
const ANSWERS_BEFORE_REPLACEMENT_MS = 2_000;
/** Meanwhile, how often the chain is read for a top-up those answers need. */
const DEPOSIT_CHECK_MS = 500;
/** How long to wait for a seller's CloseChannelResult before giving up. */
const CLOSE_REQUEST_TIMEOUT_MS = 60_000;
/** How long to wait for the seller's AuthAck between chain reads while a one-off channel opens. */
const ONE_OFF_ACK_POLL_MS = 1_000;
/** Maximum time to wait for a seller to open a one-off video channel before failing the request. */
const ONE_OFF_ACK_TIMEOUT_MS = 45_000;
/**
 * How long to keep waiting for the seller's AuthAck after the full reserve is
 * already visible on-chain. The seller registers the channel only once its own
 * reserve receipt arrives, which can lag this buyer's RPC; retrying before the
 * AuthAck gets the same one-off 402 back.
 */
const ONE_OFF_CHAIN_CONFIRM_GRACE_MS = 15_000;
/** Upper bound on stored sessions for one seller checked against the chain in a single pass. */
const MAX_STALE_SESSION_CHECKS = 5;
/**
 * The message of the buyer's 402 `insufficient_deposits` answer. Clients
 * match its first sentence, so keep it. A gateway rewrites the rest to name
 * the workspace and its funding path.
 */
export const OUT_OF_CREDITS_MESSAGE =
  'You are out of Antseed credits for this request. Add funds in Antseed Desktop or your gateway console, or run "antseed buyer deposit" ' +
  'in the CLI to show your funding address, then retry. Free sellers need no funds: pin one as <peerId>@<model>.';
/** Emitter interface — subset of EventEmitter used by the negotiator. */
export interface NegotiationEmitter {
  emit(event: string, ...args: unknown[]): boolean;
}

/** Result of handling a 402 response. */
export type Handle402Result =
  | { action: 'return'; response: SerializedHttpResponse }
  /** `otherChannel`: the 402 was about a channel that is not the live one (any more), so nothing it asks for was paid there. */
  | { action: 'retry'; otherChannel?: true };

/** Per-peer cost tracking from the last response. */
interface LastResponseCost {
  costUsdc: bigint;
  inputTokens: bigint;
  outputTokens: bigint;
  cachedInputTokens: bigint;
  unitUsage?: UnitBillingUsage;
  cumulativeCost: bigint;
  inputContent: Uint8Array;
  outputContent: Uint8Array;
  latencyMs: number;
  service?: string;
  requestId?: string;
}

export interface SelectedBillingRoute {
  sellerPeerId: string;
  provider: string;
  service: string;
  serviceApiProtocol: ServiceApiProtocol;
  unitModel?: UnitBillingModelV1;
  tokenPricing?: ServicePricing;
  /** The service's announced video options, for pricing an omitted aspect ratio or audio setting. */
  videoOptions?: VideoOptions;
}

/** Reported usage this many times its bound gets the seller flagged. */
const FLAG_USAGE_FACTOR = 10;

/** The output limit a chat, messages or responses request sets for itself, or 0. */
function requestedMaxOutputTokens(body: Uint8Array): number {
  const parsed = tryParseJsonObject(body);
  const responsesLimit = parsed?.max_output_tokens;
  if (typeof responsesLimit === 'number' && Number.isFinite(responsesLimit) && responsesLimit >= 1) {
    return Math.floor(responsesLimit);
  }
  return chatOutputLimit(parsed ?? null);
}

function parsePaymentRequiredBody(body: Uint8Array): Record<string, unknown> | null {
  return tryParseJsonObject(body);
}

function safeBigInt(value: string): bigint | null {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function parseOneOffPlan(value: unknown): OneOffChannelPlan | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  try {
    return decodeOneOffChannelPlan(value as Record<string, unknown>);
  } catch {
    return null;
  }
}

function sameOneOffPlan(a: OneOffChannelPlan, b: OneOffChannelPlan): boolean {
  return a.openingReserveAmount === b.openingReserveAmount
    && a.requiredCumulativeAmount === b.requiredCumulativeAmount
    && a.requestCost === b.requestCost;
}

interface CloseRequestOptions {
  includeAuth: boolean;
  timeoutMs: number;
  maxCumulative: bigint | undefined;
}

function isConnectionDown(conn: BuyerConnection): boolean {
  return conn.state === ConnectionState.Closing || conn.state === ConnectionState.Closed || conn.state === ConnectionState.Failed;
}

function assertUpForClose(peerId: string, conn: BuyerConnection): void {
  if (isConnectionDown(conn)) throw new Error(`Connection to ${peerId.slice(0, 12)}... ${conn.state} before the channel close request was sent`);
}

/** The session a payment call started on was retired or replaced while it awaited. */
class SessionReplacedError extends AntseedRequestError {}

type OpenedChannelState = Extract<OnChainChannelState, { exists: true }>;

/** How recovering the seller's live channel ended. */
type RecoveryOutcome =
  /** The seller has what it needs to go on with the channel. */
  | { kind: 'acknowledged' }
  /** Nothing could be done for it: it is closed or given up, or the chain could not be read. */
  | { kind: 'no-progress' }
  /** It is a replacement that is not open yet and may still open, and the deposits do not cover it. */
  | { kind: 'unfunded' }
  /** `channelId`, open on-chain, cannot go on: the seller closes it only when it takes the reserve of a replacement. */
  | { kind: 'replaceable'; channelId: string };

/** How sending a channel's opening reserve again ended; `on-chain` when the chain shows the channel after all. */
type ReplayOutcome = RecoveryOutcome | { kind: 'on-chain'; state: OpenedChannelState };

/** The seller's live channel when a request was sent, and whether its opening reserve was not confirmed yet. */
export interface SentOnChannel {
  channelId: string | null;
  opening: boolean;
}

/** The seller's live channel as it is now, for a request about to be sent (see `handle402`). */
export function sentOnChannel(bpm: BuyerPaymentManager, peerId: PeerId): SentOnChannel {
  return { channelId: bpm.getActiveSession(peerId)?.sessionId ?? null, opening: bpm.isOpeningReservePending(peerId) };
}

/**
 * Manages all buyer-side payment negotiation state and logic.
 *
 * Extracted from AntseedNode to separate buyer payment concerns
 * (402 handling, SpendingAuth negotiation, per-request auth, cost tracking)
 * from core node orchestration.
 */
export class BuyerPaymentNegotiator {
  private readonly _bpm: BuyerPaymentManager;
  private readonly _depositsClient: DepositsClient | null;
  private readonly _channelsClient: ChannelsClient | null;
  private readonly _channelStore: BuyerChannelStore | null;
  private readonly _freeUsageManager: BuyerFreeUsageManager | null;
  private readonly _identity: BuyerIdentity;
  private readonly _emit: NegotiationEmitter;
  private readonly _sellerAddressResolver?: SellerAddressResolver;
  private readonly _isChainReachable: (() => boolean) | null;
  private readonly _onChainReadFailure: (() => void) | null;

  /** Tracks which seller peers the buyer has already negotiated payment for. */
  private readonly _lockedPeers = new Set<string>();
  /** peerId -> catch-up target already answered by resending the current SpendingAuth. */
  /** Per seller: the cumulative target the buyer last resent its authorization for, and when. */
  private readonly _resentForTarget = new Map<string, { target: bigint; at: number }>();
  /** Pending PaymentRequired payloads from sellers, keyed by peerId. */
  private readonly _pendingPaymentRequired = new Map<string, {
    resolve: (payload: PaymentRequiredPayload) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** Buffered PaymentRequired that arrived before negotiation registered its listener. */
  private readonly _bufferedPaymentRequired = new Map<string, PaymentRequiredPayload>();
  /** Per-peer mutex to prevent concurrent payment negotiations. */
  private readonly _negotiationLocks = new Map<string, Promise<void>>();
  /** Cached AntseedChannels TOP_UP_SETTLED_THRESHOLD_BPS. */
  private _topUpThresholdBps: bigint | null = null;
  /** Cached AntseedChannels FIRST_SIGN_CAP. */
  private _firstSignCapValue: bigint | null = null;
  /** channelId -> its opening reserve being sent again, shared by all requests that wait for it. */
  private readonly _reserveReplays = new Map<string, Promise<ReplayOutcome>>();
  /** Serializes one-off channel openings per request so a request never opens two channels. */
  private readonly _oneOffLocks = new Map<string, Promise<unknown>>();
  /** Peers that have sent their first request after session establishment. */
  private readonly _firstRequestSent = new Set<string>();
  /** Per-peer last response cost, raw content, and latency from the seller. */
  private readonly _lastResponseCost = new Map<string, LastResponseCost>();
  /** Buyer-side payment muxes keyed by seller peerId. */
  private readonly _muxes = new Map<PeerId, PaymentMux>();
  /** Every in-flight NeedAuth handler, retained until its work settles. */
  private readonly _pendingNeedAuth = new Set<Promise<void>>();
  /** In-flight cooperative-close requests keyed by seller peerId. */
  private readonly _pendingCloseRequests = new Map<string, {
    channelId: string;
    resolve: (payload: CloseChannelResultPayload) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** Per seller peerId: the latest close call, from the call until it settles, for identical calls to share. */
  private readonly _closesInFlight = new Map<string, {
    conn: BuyerConnection;
    channelId: string;
    options: CloseRequestOptions;
    result: Promise<CloseChannelResultPayload>;
  }>();
  /** Payment calls in flight per seller peerId, counted by `_withPaymentWork`. */
  private readonly _paymentWork = new Map<string, number>();
  private _reconciling: Promise<ChannelReconcileResult> | null = null;

  constructor(
    identity: BuyerIdentity,
    bpm: BuyerPaymentManager,
    depositsClient: DepositsClient | null,
    channelsClient: ChannelsClient | null,
    channelStore: BuyerChannelStore | null,
    _config: BuyerNegotiatorConfig,
    emitter: NegotiationEmitter,
    sellerAddressResolver?: SellerAddressResolver,
    freeUsageManager?: BuyerFreeUsageManager | null,
  ) {
    this._identity = identity;
    this._bpm = bpm;
    this._depositsClient = depositsClient;
    this._channelsClient = channelsClient;
    this._channelStore = channelStore;
    this._freeUsageManager = freeUsageManager ?? null;
    this._emit = emitter;
    this._sellerAddressResolver = sellerAddressResolver;
    this._isChainReachable = _config.isChainReachable ?? null;
    this._onChainReadFailure = _config.onChainReadFailure ?? null;
    if (channelsClient) {
      bpm.setChannelDepositReader(async (channelId) => (await channelsClient.getSession(channelId)).deposit);
    }
  }

  get bpm(): BuyerPaymentManager {
    return this._bpm;
  }

  private async _resolveSellerAddr(peer: BuyerPeerView): Promise<string> {
    if (!this._sellerAddressResolver) return peerIdToAddress(peer.peerId);
    try {
      return await this._sellerAddressResolver.resolveSellerAddress(peer.peerId, peer.metadata);
    } catch (err) {
      if (err instanceof SellerAuthorizationError) {
        debugWarn(`[BuyerNegotiator] Dropping peer ${peer.peerId.slice(0, 12)}...: ${err.message}`);
      }
      throw err;
    }
  }

  getOrCreatePaymentMux(peerId: PeerId, conn: BuyerConnection): PaymentMux {
    const existing = this._muxes.get(peerId);
    // Payment work still finishing on a connection that has since closed can
    // set the mux up on it again: every frame it sends would go into the dead
    // connection. A live connection to the peer replaces it.
    if (existing && (existing.sendsOver(conn) || isConnectionDown(conn))) {
      return existing;
    }

    const pmux = new PaymentMux(conn);
    this._muxes.set(peerId, pmux);

    pmux.onAuthAck((payload) => this._bpm.handleAuthAck(peerId, payload));

    pmux.onFreeUsageAck((payload) => {
      this._freeUsageManager?.handleAck(peerId, payload);
    });

    pmux.onNeedFreeUsageAuth((payload) => {
      const p = this._freeUsageManager?.handleNeedAuth(peerId, payload, pmux);
      if (p) {
        this._pendingNeedAuth.add(p);
        return p.finally(() => {
          this._pendingNeedAuth.delete(p);
        });
      }
      return undefined;
    });

    pmux.onNeedAuth((payload) => {
      const p = this._withPaymentWork(peerId, () => this._bpm.handleNeedAuth(peerId, payload, pmux));
      this._pendingNeedAuth.add(p);
      return p.finally(() => {
        this._pendingNeedAuth.delete(p);
      });
    });

    pmux.onCloseChannelResult((payload) => {
      const pending = this._pendingCloseRequests.get(peerId);
      if (!pending) {
        debugWarn(`[BuyerNegotiator] Unsolicited CloseChannelResult from ${peerId.slice(0, 12)}... — ignoring`);
        return;
      }
      if (pending.channelId.toLowerCase() !== payload.channelId.toLowerCase()) {
        debugWarn(
          `[BuyerNegotiator] CloseChannelResult from ${peerId.slice(0, 12)}... is for ` +
          `${payload.channelId.slice(0, 18)}..., expected ${pending.channelId.slice(0, 18)}... — ignoring`,
        );
        return;
      }
      clearTimeout(pending.timer);
      this._pendingCloseRequests.delete(peerId);
      pending.resolve(payload);
    });

    pmux.onPaymentRequired((payload) => {
      const pending = this._pendingPaymentRequired.get(peerId);
      if (pending) {
        clearTimeout(pending.timer);
        this._pendingPaymentRequired.delete(peerId);
        pending.resolve(payload);
      } else {
        this._bufferedPaymentRequired.set(peerId, payload);
        debugLog(`[BuyerNegotiator] PaymentRequired from ${peerId.slice(0, 12)}... buffered`);
      }
    });

    return pmux;
  }

  getPaymentMux(peerId: PeerId): PaymentMux | undefined {
    return this._muxes.get(peerId);
  }

  /**
   * `maxVideoCostUsdc` is the most the caller may spend on this request (for
   * example what is left of a gateway key's spend limit): a video priced above
   * it is refused before any job starts. Returns a video create's price.
   */
  trackRequestBillingContext(
    request: SerializedHttpRequest,
    service: string,
    route: SelectedBillingRoute | null,
    maxVideoCostUsdc?: bigint,
  ): bigint | undefined {
    if (route) {
      const isVideo = Boolean(nativeVideoRoute(request));
      let captured;
      let estimatedCost = 0n;
      try {
        captured = captureUnitBillingContext({
          sellerPeerId: route.sellerPeerId,
          provider: route.provider,
          service: route.service,
          serviceApiProtocol: route.serviceApiProtocol,
          request,
          ...(route.videoOptions ? { videoOptions: route.videoOptions } : {}),
        });
        if (isVideo && captured.requestFacts.kind === 'video' && route.unitModel) {
          estimatedCost = estimateUnitRequestCost(route.unitModel, captured.context, captured.requestUsage);
        }
      } catch (cause) {
        if (!isVideo) throw cause;
        throw buyerFault(cause instanceof Error ? cause.message : 'Invalid video request', 'invalid-request', { cause });
      }
      if (estimatedCost > this._bpm.maxVideoRequestUsdc) {
        throw buyerFault(
          `Video costs ${formatUsdc(estimatedCost)} USDC, limit is ${formatUsdc(this._bpm.maxVideoRequestUsdc)} USDC`,
          'buyer-budget-too-low',
        );
      }
      if (isVideo && maxVideoCostUsdc !== undefined && estimatedCost > maxVideoCostUsdc) {
        throw buyerFault(
          `Video costs ${formatUsdc(estimatedCost)} USDC, more than the ${formatUsdc(maxVideoCostUsdc)} USDC left on this spend limit`,
          'buyer-budget-too-low',
        );
      }
      this._bpm.trackRequestBilling(request.requestId, {
        context: captured.context,
        requestFacts: captured.requestFacts,
        ...(estimatedCost > 0n ? { estimatedCostUsdc: estimatedCost } : {}),
        ...(route.unitModel ? { unitModel: route.unitModel } : {}),
        ...(route.tokenPricing ? { tokenPricing: route.tokenPricing } : {}),
      });
      return isVideo ? estimatedCost : undefined;
    } else {
      this._bpm.trackRequestService(request.requestId, service);
      return undefined;
    }
  }

  trackFreeUsageRequestService(requestId: string, service: string): void {
    this._freeUsageManager?.trackRequestService(requestId, service);
  }

  async prepareFreeUsageOpen(peer: BuyerPeerView, conn: BuyerConnection, freeTierDelegations?: string | null): Promise<void> {
    if (!this._freeUsageManager) return;
    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);
    await this._freeUsageManager.prepareOpen(peer, pmux, freeTierDelegations);
    void this._freeUsageManager.waitForOpenAck(peer.peerId).catch((err) => {
      debugWarn(`[BuyerNegotiator] Free usage open ack unavailable for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
    });
  }

  // ── Pre-request auth ────────────────────────────────────────

  /**
   * If this peer has an active payment session, send a per-request SpendingAuth.
   * Handles first-request skip automatically (initial auth already sent during negotiation).
   * No-ops if the peer has no established session or if cost data was already
   * consumed by sendPostResponseAuth.
   */
  async preparePreRequestAuth(peer: BuyerPeerView, conn: BuyerConnection): Promise<void> {
    if (!this._lockedPeers.has(peer.peerId)) return;
    if (!this._firstRequestSent.has(peer.peerId)) {
      this._firstRequestSent.add(peer.peerId);
      return;
    }
    // Skip if cost data was already consumed by post-response auth
    if (!this._lastResponseCost.has(peer.peerId)) return;
    await this._withPaymentWork(peer.peerId, () => this._sendPerRequestAuth(peer.peerId, conn));
  }

  /**
   * Open the one-off channel a seller requires for a video create. The
   * channel is fresh (new salt), bound to this requestId, and never touches
   * the buyer's session channel with this seller: chat and image spending
   * cannot consume the video's reserve, and the seller closes it once the
   * video is paid or abandoned.
   */
  async openOneOffChannelForRequest(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    requestId: string,
    plan: OneOffChannelPlan,
  ): Promise<void> {
    const key = `${peer.peerId}:${requestId}`;
    const previous = this._oneOffLocks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this._openOneOffChannel(peer, conn, requestId, plan));
    const tail = run.catch(() => {});
    this._oneOffLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this._oneOffLocks.get(key) === tail) this._oneOffLocks.delete(key);
    }
  }

  private async _openOneOffChannel(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    requestId: string,
    plan: OneOffChannelPlan,
  ): Promise<void> {
    if (!this._channelsClient) {
      throw buyerFault('One-off video channels require a channels client', 'buyer-session-state');
    }
    const existing = this._bpm.getOneOffChannelForRequest(peer.peerId, requestId);
    if (existing && this._bpm.isOneOffChannelConfirmed(existing)) {
      throw peerFault('Seller asked for a second payment channel for the same video request', 'peer-protocol-violation');
    }
    const price = this._videoRequestCost(peer.peerId, requestId, plan);
    if (price > this._bpm.maxVideoRequestUsdc) {
      throw buyerFault(
        `Video price ${formatUsdc(price)} USDC is above the configured limit of ${formatUsdc(this._bpm.maxVideoRequestUsdc)} USDC`,
        'buyer-session-state',
      );
    }
    const firstSignCap = await this._firstSignCap();
    const thresholdBps = await this._topUpSettledThresholdBps();
    // Without the live contract values the plan cannot be checked; a guessed
    // default could wrongly flag an honest seller's plan as a violation.
    if (firstSignCap == null || thresholdBps == null) {
      throw buyerFault('Could not read the payment channel contract limits; try again', 'chain-rpc-unavailable');
    }
    const expected = computeOneOffChannelPlan(price, firstSignCap, thresholdBps);
    if (!sameOneOffPlan(plan, expected)) {
      throw peerFault('Seller sent an invalid one-off channel plan', 'peer-protocol-violation');
    }

    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);
    const channelId = existing ?? await this._bpm.openOneOffChannel(peer.peerId, requestId, plan, pmux, peer.metadata);
    await this._waitForOneOffChannel(channelId, price, BigInt(plan.openingReserveAmount));
  }

  private _videoRequestCost(
    sellerPeerId: string,
    requestId: string,
    plan: OneOffChannelPlan,
  ): bigint {
    const billing = this._bpm.getRequestBilling(requestId);
    const facts = billing?.requestFacts;
    const videoCost = billing?.estimatedCostUsdc;
    if (!billing || facts?.kind !== 'video' || facts.video.action !== 'create' || billing.context.sellerPeerId !== sellerPeerId || !videoCost) {
      throw buyerFault('One-off channel requires a tracked video create', 'buyer-session-state');
    }
    if (BigInt(plan.requestCost) !== videoCost) {
      throw peerFault('Seller one-off channel plan does not match the buyer video price', 'peer-protocol-violation');
    }
    return videoCost;
  }

  /** AntseedChannels FIRST_SIGN_CAP, the largest reserve a fresh channel may open with; null when unreadable. */
  private async _firstSignCap(): Promise<bigint | null> {
    if (this._firstSignCapValue != null) return this._firstSignCapValue;
    try {
      const value = await this._channelsClient?.getFirstSignCap?.();
      if (typeof value === 'bigint' && value > 0n) {
        this._firstSignCapValue = value;
        return value;
      }
    } catch (error) {
      debugWarn(`[BuyerNegotiator] Could not read FIRST_SIGN_CAP: ${error instanceof Error ? error.message : error}`);
    }
    return null;
  }

  /** Contract share of the deposit that must be settled before topUp(), in basis points; null when unreadable. */
  private async _topUpSettledThresholdBps(): Promise<bigint | null> {
    if (this._topUpThresholdBps != null) return this._topUpThresholdBps;
    try {
      const value = await this._channelsClient?.getTopUpSettledThresholdBps?.();
      if (typeof value === 'bigint' && value > 0n && value <= 10_000n) {
        this._topUpThresholdBps = value;
        return value;
      }
    } catch (error) {
      debugWarn(`[BuyerNegotiator] Could not read TOP_UP_SETTLED_THRESHOLD_BPS: ${error instanceof Error ? error.message : error}`);
    }
    return null;
  }

  /**
   * Wait until the seller acknowledges the one-off channel. The chain is read
   * between waits, so a lost AuthAck still confirms once the full reserve has
   * been visible for ONE_OFF_CHAIN_CONFIRM_GRACE_MS, or, at the timeout, with
   * the opening reserve alone: a seller that tops up only once its upstream
   * accepts the create never shows more before it. Only at the timeout, so an
   * older seller, which acknowledges after its topUp, keeps the whole wait. A
   * channel the seller already closed (for example after a reverted topUp)
   * fails fast instead of waiting out the timeout.
   */
  private async _waitForOneOffChannel(channelId: string, price: bigint, openingReserve: bigint): Promise<void> {
    const deadline = Date.now() + ONE_OFF_ACK_TIMEOUT_MS;
    let fundedSince: number | null = null;
    for (;;) {
      if (await this._bpm.waitForOneOffAck(channelId, ONE_OFF_ACK_POLL_MS)) return;
      let channel;
      try {
        channel = await this._channelsClient!.getSession(channelId);
      } catch (error) {
        if (Date.now() >= deadline) throw buyerFault('Unable to confirm the video payment channel before timeout', 'buyer-reserve-topup-timeout', { cause: error });
        continue;
      }
      if (this._bpm.isOneOffChannelConfirmed(channelId)) return;
      if (channel.deposit >= price && (channel.status == null || channel.status === 1)) {
        const now = Date.now();
        fundedSince ??= now;
        if (now - fundedSince < ONE_OFF_CHAIN_CONFIRM_GRACE_MS && now < deadline) continue;
        await this._bpm.confirmOneOffChannelOnChain(channelId, channel.deposit);
        debugLog(`[BuyerNegotiator] One-off channel ${channelId.slice(0, 18)}... confirmed on-chain: deposit=${channel.deposit}`);
        return;
      }
      if (channel.status != null && channel.status > 1) {
        this._bpm.retireOneOffChannel(channelId, CHANNEL_STATUS.SETTLED, channel.settled);
        throw buyerFault('Seller closed the video payment channel before the request was sent', 'buyer-session-state');
      }
      if (Date.now() >= deadline) {
        if (openingReserve < price && channel.deposit >= openingReserve && (channel.status == null || channel.status === 1)) {
          await this._bpm.confirmOneOffChannelOnChain(channelId, channel.deposit, openingReserve);
          if (this._bpm.isOneOffChannelConfirmed(channelId)) {
            debugLog(`[BuyerNegotiator] One-off channel ${channelId.slice(0, 18)}... confirmed on-chain at its opening reserve: deposit=${channel.deposit}`);
            return;
          }
        }
        throw buyerFault(
          `Seller did not open the video payment channel in time (deposit=${formatUsdc(channel.deposit)} USDC, needed ${formatUsdc(price)} USDC)`,
          'buyer-reserve-topup-timeout',
        );
      }
    }
  }

  /**
   * Resolve an ambiguously delivered ReserveAuth before a reloaded browser can
   * issue its first request. Waiting for a seller 402 is insufficient: a seller
   * that committed the reserve before the browser crashed may still recognize
   * the channel and serve immediately.
   */
  async recoverPendingReserveBeforeRequest(
    peer: BuyerPeerView,
    conn: BuyerConnection,
  ): Promise<void> {
    if (!this._bpm.hasPendingReserveAuth(peer.peerId)) return;
    if (!this._channelsClient) {
      throw buyerFault(
        `Cannot recover pending reserve for ${peer.peerId.slice(0, 12)}... without an on-chain channels client`,
        'buyer-session-state',
      );
    }

    const recovered = await this._withPaymentWork(peer.peerId, () => this._recoverExistingSession(peer, conn, this._bpm.getActiveSession(peer.peerId)));
    // The seller still serves the channel it was to replace: its answer, a 402, says what is missing.
    if (recovered.kind !== 'acknowledged' && recovered.kind !== 'unfunded' && this._bpm.hasPendingReserveAuth(peer.peerId)) {
      throw buyerFault(
        `Unable to reconcile pending reserve for ${peer.peerId.slice(0, 12)}...`,
        'buyer-session-state',
      );
    }
  }

  /**
   * Send a SpendingAuth to the seller immediately after receiving a response.
   * This ensures the seller always has a valid SpendingAuth for close(),
   * even if the buyer disconnects before the next request.
   */
  async sendPostResponseAuth(peer: BuyerPeerView, conn: BuyerConnection): Promise<void> {
    await this.sendPostResponseAuthTo(peer.peerId, conn);
  }

  /** peerId-only variant of sendPostResponseAuth. With `closing`, deposits too low for a top-up are no error. */
  async sendPostResponseAuthTo(peerId: PeerId, conn: BuyerConnection, { closing = false }: { closing?: boolean } = {}): Promise<void> {
    if (!this._lockedPeers.has(peerId)) return;
    if (!this._lastResponseCost.has(peerId)) return;
    await this._withPaymentWork(peerId, () => this._sendPerRequestAuth(peerId, conn, closing));
  }

  private async _sendPerRequestAuth(peerId: PeerId, conn: BuyerConnection, closing = false): Promise<void> {
    const peer = { peerId };
    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);

    const lastCost = this._lastResponseCost.get(peer.peerId);
    const inputBytes = lastCost?.inputContent ?? new Uint8Array(0);
    const outputBytes = lastCost?.outputContent ?? new Uint8Array(0);
    const sellerClaimedCost = lastCost?.costUsdc;
    const reportedInputTokens = lastCost?.inputTokens;
    const reportedOutputTokens = lastCost?.outputTokens;
    const reportedCachedInputTokens = lastCost?.cachedInputTokens;
    const unitUsage = lastCost?.unitUsage;
    const service = lastCost?.service;
    const requestId = lastCost?.requestId;
    try {
      const { payload, topUpNeeded } = await this._bpm.signPerRequestAuth(
        peer.peerId,
        { inputBytes, outputBytes, sellerClaimedCost, reportedInputTokens, reportedOutputTokens, reportedCachedInputTokens, unitUsage, service, requestId },
      );
      pmux.sendSpendingAuth(payload);
      // Release held content to free memory — no longer needed after signing
      this._lastResponseCost.delete(peer.peerId);
      debugLog(`[BuyerNegotiator] Per-request SpendingAuth sent to ${peer.peerId.slice(0, 12)}... cumulative=${payload.cumulativeAmount}`);

      if (topUpNeeded && this._isLiveChannel(peer.peerId, payload.channelId)) {
        debugLog(`[BuyerNegotiator] Reserve top-up needed for ${peer.peerId.slice(0, 12)}...`);
        try {
          await this._bpm.topUpReserve(peer.peerId, pmux);
        } catch (err) {
          // The reserve may already cover what is owed: a close goes on without the top-up.
          if (!closing || faultCodeOf(err) !== 'buyer-deposits-insufficient') throw err;
          debugLog(`[BuyerNegotiator] Closing without a reserve top-up: ${err instanceof Error ? err.message : err}`);
        }
      }
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Failed to send per-request SpendingAuth: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  }

  /**
   * Ask a seller to close the buyer's payment channel now, bypassing the
   * on-chain `requestClose()` → grace period → `withdraw()` flow.
   *
   * Resolves with the seller's verdict — `status: 'closed'` carries the
   * transaction hash. A rejection is a normal outcome (the seller may still be
   * serving requests, or be owed for work the buyer hasn't signed for), so it
   * resolves rather than throws; only "we never got an answer" throws.
   *
   * A call identical to one still in flight sends nothing and gets its answer.
   * Any other call throws until that one settles. A close whose connection
   * dropped before it was sent no longer counts.
   */
  async requestChannelClose(
    peerId: PeerId,
    conn: BuyerConnection,
    { includeAuth = true, timeoutMs = CLOSE_REQUEST_TIMEOUT_MS, maxCumulative, channelId }: {
      includeAuth?: boolean;
      timeoutMs?: number;
      /** Cap the attached authorization (e.g. at the on-chain deposit). */
      maxCumulative?: bigint;
      /** Close only when this is the live session: the seller is only ever asked about that one. */
      channelId?: string;
    } = {},
  ): Promise<CloseChannelResultPayload> {
    const session = this._bpm.getActiveSession(peerId);
    if (!session) {
      throw new Error(`No active payment channel with seller ${peerId.slice(0, 12)}...`);
    }
    if (channelId && session.sessionId.toLowerCase() !== channelId.toLowerCase()) {
      throw new Error(
        `Channel ${channelId.slice(0, 18)}... is not the live channel with seller ${peerId.slice(0, 12)}..., ` +
        `so the seller cannot close it. Use the on-chain request-close flow instead.`,
      );
    }

    // Nothing is awaited up to the claim below, so parallel calls see each other.
    // A close whose connection dropped is not joined, and cannot send any more.
    assertUpForClose(peerId, conn);
    const latest = this._closesInFlight.get(peerId);
    const running = latest && !isConnectionDown(latest.conn) ? latest : undefined;
    if (
      running?.channelId === session.sessionId
      && running.options.includeAuth === includeAuth
      && running.options.timeoutMs === timeoutMs
      && running.options.maxCumulative === maxCumulative
    ) {
      return running.result;
    }
    if (running || this._pendingCloseRequests.has(peerId)) {
      throw new Error(`A channel close request is already in flight for ${peerId.slice(0, 12)}...`);
    }

    const options = { includeAuth, timeoutMs, maxCumulative };
    const result = this._withPaymentWork(peerId, () => this._requestChannelClose(peerId, conn, session, options)).finally(() => {
      if (this._closesInFlight.get(peerId)?.result === result) this._closesInFlight.delete(peerId);
    });
    this._closesInFlight.set(peerId, { conn, channelId: session.sessionId, options, result });
    return result;
  }

  private async _requestChannelClose(
    peerId: PeerId,
    conn: BuyerConnection,
    session: StoredChannel,
    { includeAuth, timeoutMs, maxCumulative }: CloseRequestOptions,
  ): Promise<CloseChannelResultPayload> {
    // Flush any SpendingAuth the buyer still owes for the last response first —
    // otherwise the seller rejects with 'pending_auth' on the very first try.
    await this.drainPendingNeedAuth();
    assertUpForClose(peerId, conn);
    // A close request can carry a claimable SpendingAuth. If persisting the
    // outstanding response authorization fails, abort rather than signing and
    // transmitting another authorization from non-durable in-memory state.
    // It still tops up when the deposits allow it: if more is owed than the
    // reserve holds and this close does not go through, the rest would
    // otherwise stay unpaid once the channel is replaced.
    await this.sendPostResponseAuthTo(peerId, conn, { closing: true });
    if (!this._isLiveChannel(peerId, session.sessionId)) {
      throw buyerFault(
        `Payment channel ${session.sessionId.slice(0, 18)}... with seller ${peerId.slice(0, 12)}... was retired before it could be closed`,
        'buyer-session-state',
      );
    }

    const payload = await this._bpm.buildCloseChannelRequest(peerId, { includeAuth, maxCumulative, channelId: session.sessionId });
    // After the last wait: a dropped connection would get its replacement's mux.
    assertUpForClose(peerId, conn);
    const pmux = this.getOrCreatePaymentMux(peerId, conn);

    const result = await new Promise<CloseChannelResultPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingCloseRequests.delete(peerId);
        reject(new Error(
          `Seller ${peerId.slice(0, 12)}... did not answer the channel close request within ${timeoutMs}ms. ` +
          `The channel is unchanged — retry, or fall back to the on-chain request-close flow.`,
        ));
      }, timeoutMs);
      this._pendingCloseRequests.set(peerId, { channelId: payload.channelId, resolve, reject, timer });

      try {
        pmux.sendCloseChannelRequest(payload);
        debugLog(`[BuyerNegotiator] CloseChannelRequest sent to ${peerId.slice(0, 12)}... channel=${payload.channelId.slice(0, 18)}...`);
      } catch (err) {
        clearTimeout(timer);
        this._pendingCloseRequests.delete(peerId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    // The answer can arrive after the session was retired and replaced: only
    // the channel this request asked about is the caller's to end.
    const stillLive = this._isLiveChannel(peerId, session.sessionId);
    if (result.status === 'closed') {
      const finalAmount = result.finalAmount != null ? safeBigInt(result.finalAmount) : null;
      if (stillLive) {
        this._bpm.retireSession(peerId, CHANNEL_STATUS.SETTLED, finalAmount ?? undefined);
        this._forgetSellerSession(peerId);
      } else {
        // A row that already ended with an amount (the chain's, for example) keeps it.
        const store = this._channelStore;
        const asked = store?.getChannel(session.sessionId);
        const endedWithAmount = asked?.settledAmount != null
          && (asked.status === CHANNEL_STATUS.SETTLED || asked.status === CHANNEL_STATUS.TIMEOUT);
        if (store && asked && !endedWithAmount) {
          store.updateChannelStatus(session.sessionId, CHANNEL_STATUS.SETTLED, finalAmount?.toString());
        }
      }
      debugLog(
        `[BuyerNegotiator] Seller ${peerId.slice(0, 12)}... closed channel ` +
        `${result.channelId.slice(0, 18)}... at ${result.finalAmount ?? '?'} (tx=${result.txHash ?? '?'})`,
      );
      this._emit.emit('payment:channel-closed', {
        peerId,
        channelId: result.channelId,
        txHash: result.txHash,
        finalAmount: result.finalAmount,
      });
    } else {
      debugWarn(
        `[BuyerNegotiator] Seller ${peerId.slice(0, 12)}... declined to close ` +
        `${result.channelId.slice(0, 18)}...: ${result.code ?? 'unknown'} — ${result.reason ?? 'no reason given'}`,
      );
      // The seller has no record of this channel. Drop ours as well once the
      // chain confirms it is no longer open; a channel that is still open
      // holds a reserve and is kept.
      if (result.code === 'no_channel' && stillLive && await this._retireSessionsClosedOnChain(peerId)) {
        this._forgetSellerSession(peerId);
      }
    }

    return result;
  }

  /** `sentOn`: the seller's live channel when the request this 402 answers was sent. */
  handle402(
    response: SerializedHttpResponse,
    peer: BuyerPeerView,
    conn: BuyerConnection,
    req: SerializedHttpRequest,
    sentOn: SentOnChannel = sentOnChannel(this._bpm, peer.peerId),
  ): Promise<Handle402Result> {
    return this._withPaymentWork(peer.peerId, () => this._handle402(response, peer, conn, req, sentOn));
  }

  private async _handle402(
    response: SerializedHttpResponse,
    peer: BuyerPeerView,
    conn: BuyerConnection,
    req: SerializedHttpRequest,
    sentOn: SentOnChannel,
  ): Promise<Handle402Result> {
    // Whatever is sent from now on, the seller refuses on this channel too: only these can still be answered there.
    const sentBefore = this._bpm.paidRequestsInFlight(peer.peerId);
    const hadLockedSession = this._lockedPeers.has(peer.peerId);
    const directPaymentBody = parsePaymentRequiredBody(response.body);
    const responseAlreadyHasRequirements = Boolean(directPaymentBody?.minBudgetPerRequest);
    const waitMs = 2_000;
    const buffered = responseAlreadyHasRequirements
      ? null
      : await this._awaitPaymentRequired(peer.peerId, conn, waitMs);
    if (buffered) this._bufferedPaymentRequired.delete(peer.peerId);

    const bodyRequirements: PaymentRequiredPayload | null = responseAlreadyHasRequirements && directPaymentBody != null
      ? {
        minBudgetPerRequest: String(directPaymentBody.minBudgetPerRequest ?? '10000'),
        suggestedAmount: String(directPaymentBody.suggestedAmount ?? '100000'),
        requestId: req.requestId,
        ...(directPaymentBody.inputUsdPerMillion != null ? { inputUsdPerMillion: Number(directPaymentBody.inputUsdPerMillion) } : {}),
        ...(directPaymentBody.outputUsdPerMillion != null ? { outputUsdPerMillion: Number(directPaymentBody.outputUsdPerMillion) } : {}),
        ...(directPaymentBody.cachedInputUsdPerMillion != null ? { cachedInputUsdPerMillion: Number(directPaymentBody.cachedInputUsdPerMillion) } : {}),
      }
      : null;
    const paymentRequirements = buffered ?? bodyRequirements;

    const requestedReserveAmount = (() => {
      if (!paymentRequirements) return null;
      const suggested = safeBigInt(paymentRequirements.suggestedAmount);
      if (suggested == null || suggested <= 0n) return null;
      return suggested > this._bpm.maxReserveAmountUsdc ? this._bpm.maxReserveAmountUsdc : suggested;
    })();

    // Stable machine-readable codes for the 402 body. Kept deliberately small
    // so callers (desktop UI, other SDK consumers) can switch on them without
    // being coupled to internal debug strings.
    type PaymentRequiredCode = 'insufficient_deposits';
    const returnPaymentRequired = (code: PaymentRequiredCode, debugReason: string): Handle402Result => {
      debugLog(`[BuyerNegotiator] Got 402 from ${peer.peerId.slice(0, 12)}... — returning to caller (${debugReason})`);
      // Always return a normalized buyer-authored body so the desktop UI can
      // render a proper "top up your deposits" CTA instead of the raw seller
      // 402 JSON (which leaks internal fields like requiredCumulativeAmount,
      // currentSpent, and per-service pricing).
      const req = buffered
        ?? (responseAlreadyHasRequirements && directPaymentBody != null
          ? {
            minBudgetPerRequest: directPaymentBody.minBudgetPerRequest != null
              ? String(directPaymentBody.minBudgetPerRequest)
              : undefined,
            suggestedAmount: directPaymentBody.suggestedAmount != null
              ? String(directPaymentBody.suggestedAmount)
              : undefined,
          }
          : null);
      const enrichedBody = JSON.stringify({
        error: 'payment_required',
        code,
        peerId: peer.peerId,
        ...(req?.minBudgetPerRequest != null ? { minBudgetPerRequest: req.minBudgetPerRequest } : {}),
        ...(req?.suggestedAmount != null ? { suggestedAmount: req.suggestedAmount } : {}),
        // What this seller's session would lock from available deposits —
        // suggestedAmount clamped to the buyer's reserve cap.
        ...(requestedReserveAmount != null ? { requiredReserve: requestedReserveAmount.toString() } : {}),
        message: OUT_OF_CREDITS_MESSAGE,
      });
      return {
        action: 'return',
        response: {
          ...response,
          headers: {
            ...response.headers,
            'content-type': 'application/json',
            [ANTSEED_FAULT_ATTRIBUTION_HEADER]: 'buyer',
          },
          body: new TextEncoder().encode(enrichedBody),
        },
      };
    };

    const returnNegotiationFailure = (reason: string, message: string, statusCode = 409): Handle402Result => {
      debugWarn(
        `[BuyerNegotiator] Auto-negotiation failed for ${peer.peerId.slice(0, 12)}... — ` +
        `${reason}; returning non-payment error to caller`,
      );
      return {
        action: 'return',
        response: {
          ...response,
          statusCode,
          headers: {
            ...response.headers,
            'content-type': 'application/json',
            // A 503 is transient: tell clients when to retry.
            ...(statusCode === 503 ? { 'retry-after': '2' } : {}),
          },
          body: new TextEncoder().encode(JSON.stringify({
            error: 'payment_negotiation_failed',
            reason,
            message,
          })),
        },
      };
    };

    const oneOffPlan = directPaymentBody?.code === PAYMENT_CODE_ONE_OFF_CHANNEL_REQUIRED
      ? parseOneOffPlan(directPaymentBody.oneOffPlan)
      : buffered?.code === PAYMENT_CODE_ONE_OFF_CHANNEL_REQUIRED
        ? buffered.oneOffPlan ?? null
        : null;
    if (oneOffPlan) {
      // A video create is paid from its own channel; the session channel (if
      // any) is left exactly as it is.
      if (!this._channelsClient || !this._depositsClient) {
        return returnNegotiationFailure(
          'deposits_not_configured',
          'Buyer deposits are not configured, so the video payment channel cannot be opened.',
          503,
        );
      }
      if (this._isChainReachable && !this._isChainReachable()) {
        return returnNegotiationFailure(
          'balance_check_unavailable',
          'Cannot verify enough deposits for this video while the chain RPC is unavailable.',
          503,
        );
      }
      const price = safeBigInt(oneOffPlan.requestCost);
      if (!this._bpm.getOneOffChannelForRequest(peer.peerId, req.requestId)) {
        try {
          const balance = await this._depositsClient.getBuyerBalance(this._identity.wallet.address);
          if (price == null || balance.available < price) {
            return returnPaymentRequired(
              'insufficient_deposits',
              `buyer available deposits ${balance.available} are below the video price ${oneOffPlan.requestCost}`,
            );
          }
        } catch (err) {
          debugWarn(`[BuyerNegotiator] Failed to check buyer balance for video: ${err instanceof Error ? err.message : err}`);
          this._onChainReadFailure?.();
          return returnNegotiationFailure(
            'balance_check_failed',
            'Cannot verify enough deposits for this video.',
            503,
          );
        }
      }
      await this.openOneOffChannelForRequest(peer, conn, req.requestId, oneOffPlan);
      return { action: 'retry' };
    }

    // Reconcile any active stored session before opening a fresh reserve.
    const existingSessionBudgetRequest = buffered
      ? BigInt(buffered.minBudgetPerRequest)
      : responseAlreadyHasRequirements && directPaymentBody?.minBudgetPerRequest != null
        ? BigInt(String(directPaymentBody.minBudgetPerRequest))
        : null;

    // Absolute cumulative target the seller needs us to sign to unblock the
    // channel (sent by the seller in the budget-exhausted branch). When
    // present we pass it through to extendCurrentSpendingAuth so the buyer
    // catches up in one step instead of creeping by minBudgetPerRequest and
    // repeatedly being rejected as underfunded.
    const requiredCumulativeTarget = buffered?.requiredCumulativeAmount != null
      ? safeBigInt(buffered.requiredCumulativeAmount)
      : responseAlreadyHasRequirements && directPaymentBody?.requiredCumulativeAmount != null
        ? safeBigInt(String(directPaymentBody.requiredCumulativeAmount))
        : null;

    // On-chain reserve ceiling the seller is willing to accept. Used to detect
    // permanently exhausted channels (where requiredCumulativeAmount > reserveMaxAmount)
    // so the buyer doesn't loop signing higher cumulatives the seller will reject.
    const sellerReserveMax = buffered?.reserveMaxAmount != null
      ? safeBigInt(buffered.reserveMaxAmount)
      : responseAlreadyHasRequirements && directPaymentBody?.reserveMaxAmount != null
        ? safeBigInt(String(directPaymentBody.reserveMaxAmount))
        : null;
    const channelExhausted = buffered?.code === PAYMENT_CODE_CHANNEL_EXHAUSTED
      || (responseAlreadyHasRequirements && directPaymentBody?.code === PAYMENT_CODE_CHANNEL_EXHAUSTED)
      || (requiredCumulativeTarget != null && sellerReserveMax != null && requiredCumulativeTarget > sellerReserveMax);

    // A 402 about a channel the buyer has since replaced describes that
    // channel: its target and exhaustion say nothing about the live one.
    // Retiring on it would ghost the replacement (with requests in parallel,
    // an exhausted 402 for the old channel often lands after another request
    // replaced it): wait for the replacement's negotiation and retry on it.
    const paymentChannelId = buffered?.channelId
      ?? (responseAlreadyHasRequirements && typeof directPaymentBody?.channelId === 'string' ? directPaymentBody.channelId : null);
    const session = this._bpm.getActiveSession(peer.peerId);
    // One that names no channel, as an older seller's, is about the live one only when the request was sent on it and it
    // was open then: until a replacement opens, the seller still answers for the channel before it.
    const aboutOtherChannel = session != null && (paymentChannelId != null
      ? paymentChannelId.toLowerCase() !== session.sessionId.toLowerCase()
      : (channelExhausted || requiredCumulativeTarget != null) && (sentOn.opening || sentOn.channelId !== session.sessionId));
    if (aboutOtherChannel) {
      const otherChannel = paymentChannelId ? `channel ${paymentChannelId.slice(0, 18)}...` : 'a channel it does not name';
      const negotiation = this._negotiationLocks.get(peer.peerId);
      // With no negotiation running and the replacement's opening reserve never
      // acknowledged, the seller still serves the old channel and will keep
      // answering for it: retrying would loop forever. Recover the live channel
      // instead, so the seller gets its ReserveAuth again and replaces the old one.
      if (negotiation || !this._bpm.isOpeningReservePending(peer.peerId)) {
        debugLog(
          `[BuyerNegotiator] ${channelExhausted ? 'Exhausted ' : ''}402 from ${peer.peerId.slice(0, 12)}... is about ` +
          `${otherChannel}, not the live ${session.sessionId.slice(0, 18)}... — retrying on it`,
        );
        await negotiation?.catch(() => undefined);
        return { action: 'retry', otherChannel: true };
      }
      debugLog(
        `[BuyerNegotiator] ${peer.peerId.slice(0, 12)}... still serves ${otherChannel} and never ` +
        `acknowledged the live ${session.sessionId.slice(0, 18)}... — recovering the live channel`,
      );
    }
    // What the 402 asks of another channel is never signed on the live one.
    const liveTarget = aboutOtherChannel ? null : requiredCumulativeTarget;

    const hasActiveSession = hadLockedSession || session != null;
    let replacing: string | null = null;

    const usedUp = channelExhausted && hasActiveSession && !aboutOtherChannel;
    if (usedUp && session && await this._isDisputedAndOpen(peer.peerId, session.sessionId)) {
      debugLog(
        `[BuyerNegotiator] Channel ${session.sessionId.slice(0, 18)}... is used up for ${peer.peerId.slice(0, 12)}..., with an `
        + 'answer refused on it — replacing it once all others are paid',
      );
      replacing = session.sessionId;
    } else if (usedUp) {
      debugLog(
        `[BuyerNegotiator] Channel exhausted for ${peer.peerId.slice(0, 12)}... ` +
        `(required=${requiredCumulativeTarget ?? 'n/a'} > reserveMax=${sellerReserveMax ?? 'n/a'}) — ` +
        `retiring session and renegotiating a fresh reserve`,
      );
      // 'ghost' rather than 'settled' — buyer hasn't observed the on-chain
      // settle land. Matches the other buyer-side give-up-locally callsites.
      if (session) {
        // The seller closes it at the latest authorization it got.
        await this._bpm.resendSpendingAuthOnceStored(session, this.getOrCreatePaymentMux(peer.peerId, conn));
        const live = this._bpm.getActiveSession(peer.peerId);
        if (live && live.sessionId !== session.sessionId) {
          // A parallel request replaced it meanwhile.
          await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
          return { action: 'retry', otherChannel: true };
        }
      }
      const replaced = session && this._bpm.getReplacedChannel(session);
      // A parallel request may have retired it meanwhile, and be opening the next one.
      if (!session || this._isLiveChannel(peer.peerId, session.sessionId)) this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
      this._forgetSellerSession(peer.peerId);
      if (replaced && this._isLiveChannel(peer.peerId, replaced.sessionId)) replacing = replaced.sessionId;
    } else if (hasActiveSession) {
      let recovered: RecoveryOutcome;
      try {
        recovered = await this._recoverExistingSession(
          peer,
          conn,
          session,
          existingSessionBudgetRequest,
          liveTarget,
          liveTarget == null,
          req.requestId,
        );
      } catch (err) {
        if (!(err instanceof SessionReplacedError)) throw err;
        // After a restart every parked request's 402 recovers the same
        // channel. One of them found it closed and retired it while this one
        // read the chain: join that request's replacement instead of failing.
        debugLog(`[BuyerNegotiator] ${err.message} by a parallel request — joining its replacement`);
        if (this._bpm.getActiveSession(peer.peerId)) {
          await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
          return { action: 'retry', otherChannel: true };
        }
        recovered = { kind: 'no-progress' };
      }
      if (recovered.kind === 'acknowledged') {
        return { action: 'retry' };
      }
      if (recovered.kind === 'unfunded') {
        return returnPaymentRequired('insufficient_deposits', 'buyer deposits do not cover the replacement channel already signed');
      }

      // Older stored sessions for this seller (e.g. from a reserve that never
      // locked) would each block a fresh reserve; check every one on-chain.
      await this._retireSessionsClosedOnChain(peer.peerId);

      const stale = this._bpm.getActiveSession(peer.peerId);
      if (
        stale && await this._canRetireStaleSessionWithoutOnChainProof() && this._isLiveChannel(peer.peerId, stale.sessionId)
        && !this._replacementCanStillOpen(peer.peerId)
      ) {
        this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
      }

      const live = this._bpm.getActiveSession(peer.peerId);
      if (live && recovered.kind === 'replaceable' && live.sessionId === recovered.channelId) {
        replacing = live.sessionId;
      } else if (live) {
        // Usually transient (the seller was busy, or a chain read failed): a
        // retryable 503 lets routers fail over and clients retry.
        return returnNegotiationFailure(
          'existing_channel_still_active',
          'An existing payment channel could not be recovered automatically. Close or recover the channel and retry.',
          503,
        );
      }

      if (!replacing) this._forgetSellerSession(peer.peerId);
    }

    // Check if we can pay before attempting negotiation
    if (!this._depositsClient) {
      return returnNegotiationFailure(
        'deposits_not_configured',
        'Buyer deposits are not configured, so automatic payment negotiation is unavailable.',
        503,
      );
    }

    const answersPaidBy = Date.now() + ANSWERS_BEFORE_REPLACEMENT_MS;
    for (;;) {
      const paid = replacing ? await this._payAnswersOn(replacing, peer.peerId, conn, sentBefore, answersPaidBy) : 'paid';
      if (paid === 'unfunded') {
        return returnPaymentRequired('insufficient_deposits', 'buyer deposits do not cover what is still owed on the channel to replace');
      }
      if (paid === 'pending') {
        return returnNegotiationFailure(
          'existing_channel_still_active',
          'Answers are still to come or to be paid on the payment channel that has to be replaced. Retry once they are done.',
          503,
        );
      }
      const replaced = replacing ? this._bpm.getActiveSession(peer.peerId) : null;
      if (replaced && replaced.sessionId !== replacing) {
        // A parallel request replaced it.
        await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
        return { action: 'retry', otherChannel: true };
      }
      // What the seller releases is counted with what is signed now: an answer can be paid while it is asked to close.
      const replaces = replaced ? { channelId: replaced.sessionId, signed: this._bpm.getHighestSignedAmount(replaced), sentBefore } : undefined;

      // Check on-chain balance before sending ReserveAuth. The seller locks the full
      // reserve ceiling on-chain, so a positive-but-too-small available balance would
      // otherwise make reserve()/topUp() revert with InsufficientBalance and trigger a
      // noisy 402/auth-rejection retry loop. Skipped while the chain RPC is known
      // to be unreachable: the check is best-effort, and negotiation itself only
      // signs off-chain — a seller that can reach the chain still settles fine.
      const available = await this._readFundsForReserve(replaces);
      if (available !== null && available <= 0n) {
        return returnPaymentRequired('insufficient_deposits', 'buyer deposits balance is zero');
      }
      if (available !== null && requestedReserveAmount != null && available < requestedReserveAmount) {
        return returnPaymentRequired(
          'insufficient_deposits',
          `buyer available deposits ${available} are below requested reserve ${requestedReserveAmount}`,
        );
      }

      // Re-buffer the PaymentRequired so _doNegotiatePayment can consume it
      if (buffered) {
        this._bufferedPaymentRequired.set(peer.peerId, buffered);
      } else if (bodyRequirements) {
        this._bufferedPaymentRequired.set(peer.peerId, bodyRequirements);
      }

      debugLog(`[BuyerNegotiator] Got 402 from ${peer.peerId.slice(0, 12)}... — auto-negotiating payment`);
      try {
        await this._negotiatePayment(peer, conn, replaces);
        debugLog(`[BuyerNegotiator] Payment negotiated with ${peer.peerId.slice(0, 12)}...`);
        return { action: 'retry' };
      } catch (err) {
        this._lockedPeers.delete(peer.peerId);
        // Each round has more signed on the channel, an answer to pay on it, or another one live.
        if (replacing && err instanceof ReplacementOutdatedError) continue;
        throw err;
      }
    }
  }

  /**
   * The caller aborted a paid attempt after it was sent. The seller is not
   * told, so it may finish the generation and bill it. Record the most it can
   * honestly bill: the prompt plus the output the request allows or, without
   * an output limit, what had arrived, within the bound of a full answer
   * (`boundedUsage`). The time to the abort is no bound: the generation may
   * go on after it. Unit-billed and video requests are priced only on delivery.
   */
  estimateCostFromPartialResponse(
    peer: BuyerPeerView,
    request: { requestId: string; body: Uint8Array },
    partial: SerializedHttpResponse,
    service?: string,
    /** The price the request was sent for (see `estimateCostFromResponse`). */
    sentPricing?: ServicePricing | null,
    /** The images of another size than asked for among those that arrived (see `estimateCostFromResponse`). */
    imageSizeMismatch?: ImageSizeMismatch | null,
  ): void {
    if (imageSizeMismatch?.everyImage) {
      this._bpm.recordDeliveredResponse(peer.peerId, request.requestId, { costUsdc: 0n, cutOff: true, refused: 'all' });
      return;
    }
    const billingEntry = this._bpm.getRequestBilling(request.requestId);
    const pricing = sentPricing !== undefined
      ? sentPricing
      : billingEntry?.tokenPricing ?? this._bpm.getSessionPricing(peer.peerId, service) ?? this._peerDefaultPricing(peer);
    const refused = imageSizeMismatch ? { refused: 'some' as const, imageCostUsdc: 0n } : {};
    if (partial.statusCode >= 400 || !pricing || billingEntry?.unitModel || billingEntry?.requestFacts?.kind === 'video') {
      if (imageSizeMismatch) this._bpm.recordDeliveredResponse(peer.peerId, request.requestId, { costUsdc: 0n, cutOff: true, refused: 'some' });
      return;
    }
    const inputTokens = estimateTokensFromBytesSampled(request.body);
    const outputLimit = requestedMaxOutputTokens(request.body);
    const usage = boundedUsage({
      inputTokens,
      freshInputTokens: inputTokens,
      cachedInputTokens: 0,
      outputTokens: Math.max(estimateTokensFromBytesSampled(partial.body), outputLimit),
    }, request.body.length, undefined, outputLimit);
    const costUsdc = computeCostUsdc(usage.freshInputTokens, usage.outputTokens, pricing);
    debugLog(
      `[BuyerNegotiator] ${peer.peerId.slice(0, 12)}... may bill up to ${costUsdc} for ${request.requestId.slice(0, 8)}, ` +
      `cut off after ${partial.body.length}b`,
    );
    this._bpm.recordDeliveredResponse(peer.peerId, request.requestId, {
      costUsdc,
      cutOff: true,
      ...refused,
      ...(sentPricing !== undefined ? { sentPricing } : {}),
    });
  }

  estimateCostFromResponse(
    peer: BuyerPeerView,
    response: SerializedHttpResponse,
    service?: string,
    requestId?: string,
    /** The body the request was sent with: a chat answer with no usage figure is priced by the same estimate the seller bills. */
    requestBody?: Uint8Array,
    /** How long the buyer waited for the answer; bounds the usage it may report (`boundedUsage`). */
    elapsedMs?: number,
    /**
     * The price the request was sent for: its route's announced price, kept for as long as the
     * request runs, so its answer is priced, and the seller's charge for it judged, at that price
     * and never at one the seller named later. Null when the buyer knows no price for the peer:
     * nothing it can verify is counted, and a charge is signed only within the overdraft window.
     * Undefined: the price the request's billing entry or the session holds.
     */
    sentPricing?: ServicePricing | null,
    /**
     * The answer's images, as the caller checked them against the request itself: they are not read again, and
     * those of another size than asked for are refused even when the request's billing entry is gone.
     */
    checkedImages?: CheckedImageAnswer | null,
  ): void {
    // Post-response cost estimation feeds the next SpendingAuth. Token pricing
    // stays on computeCostUsdc; image unit billing is an optional surcharge.
    const billingEntry = requestId ? this._bpm.getRequestBilling(requestId) : undefined;
    const requestFacts = billingEntry?.requestFacts;
    const unitModel = billingEntry?.unitModel;
    if (requestFacts?.kind === 'video' && billingEntry) {
      const { video } = requestFacts;
      // A video is never paid on acceptance: remember the job and sign its
      // price only after the finished video is delivered.
      if (video.action === 'create') {
        const jobId = nativeVideoAcceptance(video.protocol, response);
        if (jobId) {
          const { observedUnitUsage: _observed, ...entry } = billingEntry;
          this._bpm.trackVideoJob(peer.peerId, video.protocol, jobId, entry, requestId);
        } else if (requestId) {
          // The seller closes the channel of a create it did not accept, at 0
          // or, on an older release, at the serious fee it already took. One
          // chain read says which; the answer does not wait for it.
          const oneOffChannelId = this._bpm.getOneOffChannelForRequest(peer.peerId, requestId);
          const channels = this._channelsClient;
          if (oneOffChannelId) {
            this._bpm.retireRefusedOneOffChannel(
              oneOffChannelId,
              channels ? async () => (await channels.getSession(oneOffChannelId)).settled : null,
            ).catch((err) => debugWarn(`[BuyerNegotiator] Could not retire refused one-off channel: ${err instanceof Error ? err.message : err}`));
          }
        }
      }
      return;
    }
    let unitBilling: FinalUnitBillingResult | null = null;
    let sizeMismatch = checkedImages?.sizeMismatch ?? undefined;
    if (unitModel && billingEntry && requestFacts) {
      try {
        unitBilling = computeFinalUnitBilling(unitModel, billingEntry.context, response, requestFacts, checkedImages);
      } catch (err) {
        const observed = extractUnitResponseUsage(billingEntry.context.serviceApiProtocol, response, requestFacts, checkedImages);
        if (requestId) {
          this._bpm.recordObservedUnitUsage(requestId, observed.usage);
        }
        debugWarn(
          `[BuyerNegotiator] Refusing payment authorization for unpriceable response from ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`,
        );
        sizeMismatch ??= observed.imageSizeMismatch;
        // An answer refused whole for its size owes nothing whatever its price: it is recorded below, as any such answer.
        if (!sizeMismatch?.everyImage) {
          // Images refused beside others may still be in the seller's total. What the others cost is unknown, so nothing
          // is owed for them here.
          if (sizeMismatch && requestId && response.statusCode < 400) {
            this._bpm.recordDeliveredResponse(peer.peerId, requestId, { costUsdc: 0n, service, refused: 'some' });
          }
          this._bpm.recordAndPersistTokens(peer.peerId, observed.tokenUsage.inputTokens, observed.tokenUsage.outputTokens);
          return;
        }
      }
    }
    if (unitBilling && requestId) {
      this._bpm.recordObservedUnitUsage(requestId, unitBilling.usage);
    }
    sizeMismatch ??= unitBilling?.imageSizeMismatch;
    if (sizeMismatch) {
      debugWarn(`[BuyerNegotiator] Not paying ${peer.peerId.slice(0, 12)}... for ${sizeMismatch.returned.length} image(s): ${describeImageSizeMismatch(sizeMismatch)}`);
    }
    // Of a sized image stream that ended inside an event, only what arrived whole counts, also at a price for tokens alone.
    const partialUsage = checkedImages?.endsInEvent ? checkedImages.tokenUsage : undefined;
    const reportedUsage = sizeMismatch?.everyImage ? ZERO_TOKEN_USAGE : unitBilling?.tokenUsage ?? partialUsage
      ?? (requestBody ? usageForBilling(requestBody, response).usage : parseResponseUsage(response.body));
    const maxOutputTokens = requestBody ? requestedMaxOutputTokens(requestBody) : 0;
    const usage = requestBody
      ? boundedUsage(reportedUsage, requestBody.length, elapsedMs, maxOutputTokens)
      : reportedUsage;
    if (usage !== reportedUsage) {
      debugWarn(
        `[BuyerNegotiator] ${peer.peerId.slice(0, 12)}... reported in=${reportedUsage.inputTokens} out=${reportedUsage.outputTokens} ` +
        `in ${elapsedMs}ms: counting in=${usage.inputTokens} out=${usage.outputTokens}`,
      );
      // Far over what the request allowed is no counting difference: the seller is flagged.
      if (reportedUsage.inputTokens > usage.inputTokens * FLAG_USAGE_FACTOR || reportedUsage.outputTokens > usage.outputTokens * FLAG_USAGE_FACTOR) {
        this._emit.emit('seller:flagged', {
          sellerPeerId: peer.peerId,
          reason: `reported ${reportedUsage.inputTokens} in / ${reportedUsage.outputTokens} out tokens; at most ${usage.inputTokens} / ${usage.outputTokens} possible`,
        });
      }
    }
    const pricing = sentPricing !== undefined
      ? sentPricing
      : billingEntry?.tokenPricing ?? this._bpm.getSessionPricing(peer.peerId, service) ?? this._peerDefaultPricing(peer);
    const tokenCostUsdc = pricing
      ? computeCostUsdc(usage.freshInputTokens, usage.outputTokens, pricing, usage.cachedInputTokens)
      : 0n;
    const unitCostUsdc = unitBilling?.costUsdc ?? 0n;
    const costUsdc = tokenCostUsdc + unitCostUsdc;
    // A seller on an older release adds `prompt_tokens_details.cached_tokens` beside `input_tokens`
    // on top of the input. Its charge for such an answer is judged by its own reading, the higher
    // one, so mixed versions keep working; a current seller bills the lower one.
    let olderSellerCostUsdc: bigint | undefined;
    if (pricing && !unitBilling && !sizeMismatch && !partialUsage && requestBody) {
      const olderUsage = boundedUsage(
        usageForBilling(requestBody, response, extractUsageBeforeDetailsSubset).usage,
        requestBody.length,
        elapsedMs,
        maxOutputTokens,
      );
      const olderCost = computeCostUsdc(olderUsage.freshInputTokens, olderUsage.outputTokens, pricing, olderUsage.cachedInputTokens);
      if (olderCost > costUsdc) olderSellerCostUsdc = olderCost;
    }
    if (costUsdc <= 0n && !pricing && !unitBilling && !sizeMismatch) return;

    // What the seller may charge for this response, with its NeedAuth or
    // through the buyer's own signing before a close. An error answer is not a
    // delivered response: nothing is owed for it, either way.
    if (requestId && response.statusCode < 400) this._bpm.recordDeliveredResponse(peer.peerId, requestId, {
      costUsdc,
      ...(olderSellerCostUsdc !== undefined ? { olderSellerCostUsdc } : {}),
      service,
      ...(sizeMismatch?.everyImage ? { refused: 'all' as const } : sizeMismatch ? { refused: 'some' as const, imageCostUsdc: unitCostUsdc } : {}),
      ...(sentPricing !== undefined ? { sentPricing } : {}),
      usage: {
        inputTokens: BigInt(usage.inputTokens),
        cachedInputTokens: BigInt(usage.cachedInputTokens),
        outputTokens: BigInt(usage.outputTokens),
        ...(unitBilling ? { unitUsage: unitBilling.usage } : {}),
      },
    });
    if (response.statusCode < 400) this._lastResponseCost.set(peer.peerId, {
      costUsdc,
      inputTokens: BigInt(usage.inputTokens),
      outputTokens: BigInt(usage.outputTokens),
      cachedInputTokens: BigInt(usage.cachedInputTokens),
      ...(unitBilling ? { unitUsage: unitBilling.usage } : {}),
      cumulativeCost: 0n,
      inputContent: new Uint8Array(0),
      outputContent: response.body,
      latencyMs: 0,
      service,
      requestId,
    });

    debugLog(
      `[BuyerNegotiator] Estimated cost for ${peer.peerId.slice(0, 12)}...: ` +
      `cost=${costUsdc} token=${tokenCostUsdc} unit=${unitCostUsdc} (in=${usage.freshInputTokens} cached=${usage.cachedInputTokens} out=${usage.outputTokens})`,
    );

    this._bpm.recordAndPersistTokens(peer.peerId, usage.inputTokens, usage.outputTokens);
  }

  // parseCostHeaders removed — cost data now flows through NeedAuth on PaymentMux.

  recordResponseContent(peerId: string, reqBody: Uint8Array, resBody: Uint8Array, latencyMs: number): void {
    debugLog(
      `[BuyerNegotiator] recordResponseContent: reqBody=${reqBody.length}B resBody=${resBody.length}B latency=${latencyMs}ms`,
    );
    const existing = this._lastResponseCost.get(peerId);
    if (existing) {
      this._lastResponseCost.set(peerId, {
        ...existing,
        inputContent: reqBody,
        outputContent: resBody,
        latencyMs,
      });
    }
  }

  applyExternalSpendingAuth(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    headerValue: string,
  ): Promise<void> {
    return this._withPaymentWork(peer.peerId, () => this._applyExternalSpendingAuth(peer, conn, headerValue));
  }

  private async _applyExternalSpendingAuth(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    headerValue: string,
  ): Promise<void> {
    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);

    let payload: {
      channelId: string;
      cumulativeAmount: string;
      metadataHash: string;
      metadata: string;
      spendingAuthSig: string;
      reserveSalt?: string;
      reserveMaxAmount?: string;
      reserveDeadline?: number;
    };
    try {
      const decodedBytes = Uint8Array.from(atob(headerValue), (character) => character.charCodeAt(0));
      const decoded = new TextDecoder().decode(decodedBytes);
      payload = parseJsonObject(decoded) as typeof payload;
    } catch {
      throw buyerFault(
        'Invalid x-antseed-spending-auth header: failed to decode',
        'invalid-spending-auth-header',
      );
    }
    // The channelId becomes a stored channel row's key, read back by every reconcile pass.
    if (!isHexString(payload.channelId, 32)) {
      throw buyerFault(
        'Invalid x-antseed-spending-auth header: channelId is not a 32-byte hex string',
        'invalid-spending-auth-header',
      );
    }

    // Its hex digits can come in either case: one channel is stored, looked up and sent under one ID.
    payload = { ...payload, channelId: this._bpm.storedChannelId(peer.peerId, payload.channelId) };

    debugLog(`[BuyerNegotiator] External SpendingAuth: channel=${payload.channelId.slice(0, 18)}... amount=${payload.cumulativeAmount}`);

    // Read before any wait: a channel that replaces it meanwhile is not overwritten.
    const activeBefore = this._bpm.getActiveSession(peer.peerId)?.sessionId ?? null;
    const sellerEvmAddrExternal = await this._resolveSellerAddr(peer);

    // Store session so handleAuthAck can find it
    if (this._channelStore) {
      // A header signed as this buyer's ReserveAuth over its deadline sets the
      // deadline, as the seller checks it. Any other header keeps the one stored
      // for the channel; for a channel not stored yet, its own deadline comes
      // before a guess.
      const signedReserveDeadline = payload.reserveDeadline != null
        && this._bpm.isOwnReserveAuth(
          payload.channelId,
          payload.reserveMaxAmount ?? payload.cumulativeAmount,
          payload.reserveDeadline,
          payload.spendingAuthSig,
        )
        ? payload.reserveDeadline
        : undefined;
      const reserveDeadline = signedReserveDeadline
        ?? this._channelStore.getChannel(payload.channelId)?.deadline
        ?? payload.reserveDeadline
        ?? (Math.floor(Date.now() / 1000) + 3600);
      await this._bpm.commitExternalAuthorization({
        sessionId: payload.channelId,
        peerId: peer.peerId,
        role: CHANNEL_ROLE.BUYER,
        sellerEvmAddr: sellerEvmAddrExternal,
        buyerEvmAddr: this._identity.wallet.address,
        nonce: 0,
        authMax: payload.cumulativeAmount,
        deadline: reserveDeadline,
        previousSessionId: '0x' + '0'.repeat(64),
        previousConsumption: '0',
        tokensDelivered: '0',
        requestCount: 0,
        reservedAt: Date.now(),
        settledAt: null,
        settledAmount: null,
        status: CHANNEL_STATUS.ACTIVE,
        latestBuyerSig: payload.spendingAuthSig,
        latestSpendingAuthSig: payload.reserveSalt ? null : payload.spendingAuthSig,
        latestMetadata: payload.metadata,
        ...(payload.reserveSalt
          ? {
              reserveSalt: payload.reserveSalt,
              initialReserveAmount: payload.reserveMaxAmount ?? null,
              reserveMaxAmount: payload.reserveMaxAmount ?? null,
              latestReserveAuthSig: payload.spendingAuthSig,
              latestReserveDeadline: reserveDeadline,
              reserveAuthPending: true,
              confirmedReserveAmount: '0',
            }
          : {}),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }, activeBefore);
    }

    pmux.sendSpendingAuth(payload);
    debugLog(`[BuyerNegotiator] External SpendingAuth sent to seller ${peer.peerId.slice(0, 12)}..., waiting for AuthAck...`);

    let reserveCtxAmount: bigint | undefined;
    try {
      reserveCtxAmount = payload.reserveMaxAmount != null
        ? BigInt(payload.reserveMaxAmount)
        : BigInt(payload.cumulativeAmount);
    } catch {
      reserveCtxAmount = undefined;
    }
    await this._waitForLockConfirmation(peer.peerId, { requestedReserve: reserveCtxAmount });
    debugLog(`[BuyerNegotiator] AuthAck received from seller ${peer.peerId.slice(0, 12)}...`);
    this._lockedPeers.add(peer.peerId);

    this._emit.emit('payment:signed', {
      peerId: peer.peerId,
      sellerEvmAddr: sellerEvmAddrExternal,
      amount: payload.cumulativeAmount,
    });
  }

  onPeerDisconnect(peerId: PeerId): void {
    this._muxes.delete(peerId);
    this._bufferedPaymentRequired.delete(peerId);

    // Cancel any in-flight PaymentRequired wait
    const pendingPR = this._pendingPaymentRequired.get(peerId);
    if (pendingPR) {
      clearTimeout(pendingPR.timer);
      this._pendingPaymentRequired.delete(peerId);
      pendingPR.reject(new Error(`Peer ${peerId.slice(0, 12)}... disconnected during payment negotiation`));
    }

    const pendingClose = this._pendingCloseRequests.get(peerId);
    if (pendingClose) {
      clearTimeout(pendingClose.timer);
      this._pendingCloseRequests.delete(peerId);
      pendingClose.reject(new Error(`Peer ${peerId.slice(0, 12)}... disconnected before answering the channel close request`));
    }

    this._lockedPeers.delete(peerId);
    this._firstRequestSent.delete(peerId);
    this._lastResponseCost.delete(peerId);
  }

  /**
   * Retire this buyer's stored channels the chain shows can never move money
   * again, for every seller. A seller with payment work in flight (a 402, a
   * close request, a NeedAuth, a SpendingAuth being signed, a paid request or
   * a reserve top-up still running, a channel being replaced) keeps its current
   * channel, and a connected seller keeps a never-opened one: the 402 and close
   * paths own those. Concurrent calls share one pass. Never throws on chain errors.
   */
  reconcileChannelsWithChain(): Promise<ChannelReconcileResult> {
    this._reconciling ??= this._reconcileOnce().finally(() => {
      this._reconciling = null;
    });
    return this._reconciling;
  }

  private async _reconcileOnce(): Promise<ChannelReconcileResult> {
    if (!this._channelStore) return { retired: [], unchecked: 0 };
    const chainReadable = !this._isChainReachable || this._isChainReachable();
    const result = await reconcileStoredChannels({
      store: this._channelStore,
      channels: chainReadable ? this._channelsClient : null,
      buyerEvmAddr: this._identity.wallet.address,
      sessions: {
        mayEndSession: (peerId, closure) =>
          !this._paymentWork.has(peerId)
          // A paid request or a reserve top-up still running owns the session.
          && !this._bpm.hasPaymentInFlight(peerId)
          // A connected seller can still be sent a replayed ReserveAuth, the one way a missing channel opens.
          && (closure.status !== CHANNEL_STATUS.GHOST || !this._muxes.has(peerId as PeerId)),
        sessionEnded: (peerId) => {
          this._bpm.cleanupSession(peerId);
          this._forgetSellerSession(peerId);
        },
        oneOffEnded: (channelId) => this._bpm.forgetOneOffChannel(channelId),
      },
    });
    if (result.readError !== undefined) this._onChainReadFailure?.();
    return result;
  }

  /**
   * Count payment work for a seller while it runs, so the reconcile pass does
   * not end the session under it. Work whose session ends during an await
   * stops with nothing written, so the work would fail instead of finishing.
   */
  private async _withPaymentWork<T>(peerId: string, work: () => Promise<T>): Promise<T> {
    this._paymentWork.set(peerId, (this._paymentWork.get(peerId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this._paymentWork.get(peerId) ?? 1) - 1;
      if (left > 0) this._paymentWork.set(peerId, left);
      else this._paymentWork.delete(peerId);
    }
  }

  /** Drop what this negotiator holds for a seller's session once that session is retired. */
  private _forgetSellerSession(peerId: string): void {
    this._lockedPeers.delete(peerId);
    this._firstRequestSent.delete(peerId);
    this._lastResponseCost.delete(peerId);
    this._resentForTarget.delete(peerId);
  }

  /** Wait for in-flight NeedAuth handlers to complete (settlement safety). */
  async drainPendingNeedAuth(): Promise<void> {
    // Handlers can enqueue more work while an earlier snapshot is settling.
    // Keep draining until the tracker is empty; the caller can then synchronously
    // close transports before another WebRTC message task is dispatched.
    while (this._pendingNeedAuth.size > 0) {
      const pending = [...this._pendingNeedAuth.values()];
      await Promise.allSettled(pending);
    }
  }

  cleanup(): void {
    this._lockedPeers.clear();
    this._firstRequestSent.clear();
    this._lastResponseCost.clear();
    this._muxes.clear();

    for (const [, pending] of this._pendingPaymentRequired) {
      clearTimeout(pending.timer);
      pending.reject(buyerFault('Node stopped', 'node-stopped'));
    }
    this._pendingPaymentRequired.clear();
    this._bufferedPaymentRequired.clear();
    this._negotiationLocks.clear();

    for (const [, pending] of this._pendingCloseRequests) {
      clearTimeout(pending.timer);
      pending.reject(buyerFault('Node stopped', 'node-stopped'));
    }
    this._pendingCloseRequests.clear();
  }

  private _peerDefaultPricing(peer: BuyerPeerView): ServicePricing | undefined {
    if (peer.defaultInputUsdPerMillion == null && peer.defaultOutputUsdPerMillion == null) {
      return undefined;
    }
    return {
      inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
      outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
      cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion,
    };
  }

  /**
   * Build the full pricing map from peer metadata (defaults + all per-service overrides).
   * This ensures the buyer knows pricing for every service the seller offers,
   * not just the one that triggered the 402.
   */
  private _buildPricingMap(peer: BuyerPeerView): { defaults: ServicePricing; services: Record<string, ServicePricing> } | undefined {
    const defaults: ServicePricing = {
      inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
      outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
      cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion,
    };
    if (defaults.inputUsdPerMillion === 0 && defaults.outputUsdPerMillion === 0 && !peer.providerPricing) {
      return undefined;
    }

    const services: Record<string, ServicePricing> = {};
    if (peer.providerPricing) {
      for (const entry of Object.values(peer.providerPricing)) {
        if (entry.services) {
          for (const [serviceName, sp] of Object.entries(entry.services)) {
            services[serviceName] = {
              inputUsdPerMillion: sp.inputUsdPerMillion,
              outputUsdPerMillion: sp.outputUsdPerMillion,
              cachedInputUsdPerMillion: sp.cachedInputUsdPerMillion,
            };
          }
        }
      }
    }

    return { defaults, services };
  }

  private async _negotiatePayment(peer: BuyerPeerView, conn: BuyerConnection, replaces?: ReplacedChannel): Promise<void> {
    // Per-peer mutex: if another request is already negotiating, wait for it
    const existing = this._negotiationLocks.get(peer.peerId);
    if (existing) {
      await existing;
      return;
    }

    const negotiation = this._doNegotiatePayment(peer, conn, replaces);
    this._negotiationLocks.set(peer.peerId, negotiation);
    try {
      await negotiation;
    } finally {
      this._negotiationLocks.delete(peer.peerId);
    }
  }

  /** `replaces`: the seller's live channel, still open, that the seller closes to take the new one's reserve. */
  private async _doNegotiatePayment(peer: BuyerPeerView, conn: BuyerConnection, replaces?: ReplacedChannel): Promise<void> {
    if (replaces) this._lockedPeers.delete(peer.peerId);
    if (this._lockedPeers.has(peer.peerId)) return;

    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);

    // Check if PaymentRequired was already buffered
    const buffered = this._bufferedPaymentRequired.get(peer.peerId);
    if (buffered) {
      this._bufferedPaymentRequired.delete(peer.peerId);
      debugLog(`[BuyerNegotiator] Using buffered PaymentRequired from ${peer.peerId.slice(0, 12)}...`);
    }

    const PAYMENT_REQUIRED_TIMEOUT_MS = 10_000;
    const requirements = buffered ?? await new Promise<PaymentRequiredPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingPaymentRequired.delete(peer.peerId);
        reject(new Error(`PaymentRequired timeout from seller ${peer.peerId.slice(0, 12)}...`));
      }, PAYMENT_REQUIRED_TIMEOUT_MS);
      this._pendingPaymentRequired.set(peer.peerId, { resolve, reject, timer });
    });

    debugLog(`[BuyerNegotiator] PaymentRequired from ${peer.peerId.slice(0, 12)}...: minBudgetPerRequest=${requirements.minBudgetPerRequest} suggested=${requirements.suggestedAmount}`);

    // Validate seller's per-request minimum
    const minBudgetPerRequest = BigInt(requirements.minBudgetPerRequest);
    if (minBudgetPerRequest > this._bpm.maxPerRequestUsdc) {
      throw buyerFault(
        `Seller ${peer.peerId.slice(0, 12)}... minBudgetPerRequest=${minBudgetPerRequest} exceeds buyer maxPerRequestUsdc=${this._bpm.maxPerRequestUsdc}`,
        'buyer-budget-too-low',
      );
    }

    // Cap amount at buyer's maxReserveAmountUsdc
    let amount: bigint;
    try {
      amount = BigInt(requirements.suggestedAmount);
    } catch {
      throw peerFault(
        `Invalid suggestedAmount from seller ${peer.peerId.slice(0, 12)}...: "${requirements.suggestedAmount}"`,
        'peer-protocol-violation',
      );
    }
    if (amount > this._bpm.maxReserveAmountUsdc) {
      amount = this._bpm.maxReserveAmountUsdc;
    }
    if (amount <= 0n) {
      throw buyerFault(
        `Invalid reserve amount for payment to ${peer.peerId.slice(0, 12)}...`,
        'buyer-reserve-misconfigured',
      );
    }

    const sellerEvmAddr = await this._resolveSellerAddr(peer);

    this._emit.emit('payment:required', {
      peerId: peer.peerId,
      sellerEvmAddr,
      minBudgetPerRequest: requirements.minBudgetPerRequest,
      suggestedAmount: amount.toString(),
    });

    // Extract pricing from seller's PaymentRequired or peer metadata
    const pricing = (requirements.inputUsdPerMillion != null || requirements.outputUsdPerMillion != null)
      ? {
          inputUsdPerMillion: requirements.inputUsdPerMillion ?? peer.defaultInputUsdPerMillion ?? 0,
          outputUsdPerMillion: requirements.outputUsdPerMillion ?? peer.defaultOutputUsdPerMillion ?? 0,
          cachedInputUsdPerMillion: requirements.cachedInputUsdPerMillion ?? peer.defaultCachedInputUsdPerMillion,
        }
      : (peer.defaultInputUsdPerMillion != null || peer.defaultOutputUsdPerMillion != null)
        ? {
            inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
            outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
            cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion,
          }
        : undefined;

    // Build full pricing map from peer metadata (defaults + all per-service overrides)
    const pricingMap = this._buildPricingMap(peer);

    try {
      try {
        await this._bpm.authorizeSpending(
          peer.peerId,
          pmux,
          minBudgetPerRequest,
          amount,
          pricing,
          pricingMap,
          peer.metadata,
          replaces,
        );
      } finally {
        if (replaces && !this._isLiveChannel(peer.peerId, replaces.channelId)) this._forgetSellerSession(peer.peerId);
      }
      debugLog(`[BuyerNegotiator] SpendingAuth sent to seller ${peer.peerId.slice(0, 12)}..., waiting for AuthAck...`);

      await this._waitForLockConfirmation(peer.peerId, { requestedReserve: amount, minBudgetPerRequest });
      debugLog(`[BuyerNegotiator] AuthAck received from seller ${peer.peerId.slice(0, 12)}...`);
      this._lockedPeers.add(peer.peerId);
      this._endReplacedChannel(peer.peerId);

      this._emit.emit('payment:signed', {
        peerId: peer.peerId,
        sellerEvmAddr,
        amount: amount.toString(),
      });
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Payment negotiation failed for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  }

  private async _awaitPaymentRequired(
    peerId: PeerId,
    conn: BuyerConnection,
    timeoutMs: number,
  ): Promise<PaymentRequiredPayload | null> {
    const buffered = this._bufferedPaymentRequired.get(peerId);
    if (buffered) return buffered;

    // Ensure the buyer-side PaymentMux exists before waiting
    this.getOrCreatePaymentMux(peerId, conn);

    return await new Promise<PaymentRequiredPayload | null>((resolve) => {
      const already = this._bufferedPaymentRequired.get(peerId);
      if (already) {
        resolve(already);
        return;
      }

      const existing = this._pendingPaymentRequired.get(peerId);
      if (existing) {
        const wrapper = {
          resolve: (payload: PaymentRequiredPayload) => {
            clearTimeout(existing.timer);
            clearTimeout(wrapper.timer);
            if (this._pendingPaymentRequired.get(peerId) === wrapper) {
              this._pendingPaymentRequired.delete(peerId);
            }
            existing.resolve(payload);
            resolve(payload);
          },
          reject: (err: Error) => {
            clearTimeout(existing.timer);
            clearTimeout(wrapper.timer);
            if (this._pendingPaymentRequired.get(peerId) === wrapper) {
              this._pendingPaymentRequired.delete(peerId);
            }
            existing.reject(err);
            resolve(null);
          },
          timer: setTimeout(() => {
            clearTimeout(existing.timer);
            if (this._pendingPaymentRequired.get(peerId) === wrapper) {
              this._pendingPaymentRequired.delete(peerId);
            }
            resolve(null);
          }, timeoutMs),
        };
        this._pendingPaymentRequired.set(peerId, wrapper);
        return;
      }

      const timer = setTimeout(() => {
        if (this._pendingPaymentRequired.get(peerId)?.timer === timer) {
          this._pendingPaymentRequired.delete(peerId);
        }
        resolve(null);
      }, timeoutMs);
      this._pendingPaymentRequired.set(peerId, {
        resolve: (payload) => {
          clearTimeout(timer);
          if (this._pendingPaymentRequired.get(peerId)?.timer === timer) {
            this._pendingPaymentRequired.delete(peerId);
          }
          resolve(payload);
        },
        reject: () => {
          clearTimeout(timer);
          if (this._pendingPaymentRequired.get(peerId)?.timer === timer) {
            this._pendingPaymentRequired.delete(peerId);
          }
          resolve(null);
        },
        timer,
      });
    });
  }

  /** Recover `session`, the seller's live channel when this is called. */
  private async _recoverExistingSession(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    session: StoredChannel | null,
    minBudgetPerRequest: bigint | null = null,
    targetCumulative: bigint | null = null,
    requireFreshAck = false,
    requestId?: string,
  ): Promise<RecoveryOutcome> {
    if (!session) {
      return { kind: 'no-progress' };
    }

    if (!this._channelsClient) {
      this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
      return { kind: 'no-progress' };
    }

    const unconfirmed = this._bpm.isOpeningReservePending(peer.peerId);
    let onChain = await this._getOnChainSessionState(session.sessionId);
    if (onChain === null) {
      return { kind: 'no-progress' };
    }
    this._assertLiveChannel(peer.peerId, session.sessionId);

    if (!onChain.exists) {
      if (!this._bpm.canReplayReserveAuth(peer.peerId)) {
        this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
        return { kind: 'no-progress' };
      }
      const replayed = await this._replayOpeningReserve(peer, conn, session, unconfirmed, minBudgetPerRequest);
      if (replayed.kind !== 'on-chain') return replayed;
      onChain = replayed.state;
      this._assertLiveChannel(peer.peerId, session.sessionId);
    }

    if (this._retireIfNotOpenOnChain(peer.peerId, onChain)) {
      return { kind: 'no-progress' };
    }

    const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);
    await this._bpm.reconcileReserveAmount(peer.peerId, onChain.channel.deposit);
    this._assertLiveChannel(peer.peerId, session.sessionId);
    const hasPendingReserve = this._bpm.hasPendingReserveAuth(peer.peerId);
    let recoveredBeforeTopUp = false;
    if (requireFreshAck) {
      // A 402 with only base PaymentRequired fields while the buyer has an
      // active local session means the seller does not currently recognize
      // the channel (for example after a seller restart). The previous
      // AuthAck is stale in that case; require a fresh one before retrying so
      // we do not immediately replay the request into another 402.
      this._bpm.clearLockConfirmation(peer.peerId);
      if (hasPendingReserve) {
        await this._bpm.resendCurrentSpendingAuth(peer.peerId, pmux);
        await this._waitForLockConfirmation(peer.peerId, {
          minBudgetPerRequest: minBudgetPerRequest ?? undefined,
        });
        recoveredBeforeTopUp = true;
      }
    }
    if (hasPendingReserve) {
      await this._bpm.resendPendingReserveAuth(peer.peerId, pmux);
      this._assertLiveChannel(peer.peerId, session.sessionId);
    }
    const signedCumulative = this._bpm.getCumulativeAmount(peer.peerId);
    const deposit = onChain.channel.deposit;
    if (!requireFreshAck && targetCumulative != null && targetCumulative > 0n && signedCumulative >= targetCumulative) {
      // We already signed at least what the seller asks for, so our latest
      // SpendingAuth has not reached it (or the 402 predates it). Signing more
      // would only raise what the seller may claim without delivering
      // anything new: resend the highest authorization unchanged. An
      // authorization above the on-chain deposit can never be accepted, so
      // such a channel goes straight to a close capped at the deposit.
      if (this._bpm.getSellerAcceptedCumulative(peer.peerId) >= targetCumulative) {
        // The seller has since reported accepting this target: the 402 was
        // waiting behind other work while the channel moved on. Retry, even
        // with more signed than the deposit (a top-up on its way).
        return { kind: 'acknowledged' };
      }
      const resendable = deposit <= 0n || signedCumulative <= deposit;
      const resent = this._resentForTarget.get(peer.peerId);
      if (resendable && resent?.target === targetCumulative && Date.now() - resent.at < RESEND_SETTLE_MS) {
        // Parallel requests parked on the same spend get the same target at
        // once: the resend for it is already on its way, so retry instead of
        // reading their 402s as the seller refusing it.
        return { kind: 'acknowledged' };
      }
      if (!resendable || resent?.target === targetCumulative) {
        // The resend did not reach the seller either (or could not be
        // accepted). Close the channel cooperatively so its reserve is
        // released before a replacement is funded; never forget a channel
        // that is still active on-chain.
        this._resentForTarget.delete(peer.peerId);
        await this._closeStuckChannel(peer, conn, deposit, targetCumulative);
        return { kind: 'no-progress' };
      }
      this._resentForTarget.set(peer.peerId, { target: targetCumulative, at: Date.now() });
      await this._bpm.resendCurrentSpendingAuth(peer.peerId, pmux);
    } else if (
      !requireFreshAck && targetCumulative != null && targetCumulative > 0n
      && minBudgetPerRequest != null && minBudgetPerRequest > 0n
    ) {
      // Catch up only to spend the seller says it delivered. Without one (a
      // target of 0) the current authorization is resent below unchanged:
      // signing past it would pay for work the seller does not claim.
      this._resentForTarget.delete(peer.peerId);
      const cumulativeBefore = signedCumulative;
      const extend = (): Promise<string> => this._bpm.extendCurrentSpendingAuth(
        peer.peerId,
        minBudgetPerRequest,
        pmux,
        targetCumulative,
        requestId,
      );
      // A higher SpendingAuth committed while the catch-up was signed counts
      // too, though its writer may not have adopted it in memory yet.
      const signedAfterExtend = async (): Promise<bigint> => {
        await extend();
        this._assertLiveChannel(peer.peerId, session.sessionId);
        return this._bpm.getHighestSignedAmount(session);
      };
      let cumulativeAfter = await signedAfterExtend();
      if (cumulativeAfter <= cumulativeBefore && this._bpm.hasPendingReserveAuth(peer.peerId)) {
        // Stopped at the old ceiling and sent a top-up for it: sign against the
        // new ceiling. The seller holds that authorization until the topUp()
        // lands, instead of the channel being retired with a top-up on its way.
        cumulativeAfter = await signedAfterExtend();
      }
      if (cumulativeAfter <= cumulativeBefore) {
        // extendCurrentSpendingAuth was a no-op: the buyer signs no more for what the seller asks (it refused an
        // answer the seller charged for, say). Close the channel, signing nothing new, so that its reserve can fund
        // a replacement instead of every request ending in this 402.
        debugWarn(
          `[BuyerNegotiator] extendCurrentSpendingAuth made no progress for ${peer.peerId.slice(0, 12)}... ` +
          `(cumulative=${cumulativeAfter}); closing the channel`,
        );
        const answer = await this._closeStuckChannel(peer, conn, deposit, targetCumulative);
        // A parallel request may have replaced it meanwhile.
        if (this._bpm.getActiveSession(peer.peerId)) this._assertLiveChannel(peer.peerId, session.sessionId);
        // A seller that is owed more than was signed declines every close it is asked for. It does close the channel,
        // at what was signed, before it takes a replacement: only one channel per buyer and seller can be open.
        return answer === 'pending_auth' || answer === 'unsupported'
          ? { kind: 'replaceable', channelId: session.sessionId }
          : { kind: 'no-progress' };
      }
    } else if (!recoveredBeforeTopUp) {
      await this._bpm.resendCurrentSpendingAuth(peer.peerId, pmux);
    }
    await this._waitForLockConfirmation(peer.peerId, {
      minBudgetPerRequest: minBudgetPerRequest ?? undefined,
    });
    this._lockedPeers.add(peer.peerId);
    this._endReplacedChannel(peer.peerId);
    return { kind: 'acknowledged' };
  }

  /**
   * Send the opening reserve of `session` again, which a read of the chain did not show: once for all requests that wait
   * for it. `unconfirmed`: it was not confirmed yet before that read, which a parallel request can have outdated since.
   */
  private _replayOpeningReserve(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    session: StoredChannel,
    unconfirmed: boolean,
    minBudgetPerRequest: bigint | null,
  ): Promise<ReplayOutcome> {
    const running = this._reserveReplays.get(session.sessionId);
    if (running) return running;
    const replay = this._doReplayOpeningReserve(peer, conn, session, unconfirmed, minBudgetPerRequest)
      .finally(() => this._reserveReplays.delete(session.sessionId));
    this._reserveReplays.set(session.sessionId, replay);
    return replay;
  }

  private async _doReplayOpeningReserve(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    session: StoredChannel,
    unconfirmed: boolean,
    minBudgetPerRequest: bigint | null,
  ): Promise<ReplayOutcome> {
    const { peerId } = peer;
    const opening = this._negotiationLocks.get(peerId);
    if (opening) {
      await opening;
      return { kind: 'acknowledged' };
    }
    const confirmedSince = (): boolean => unconfirmed && !this._bpm.isOpeningReservePending(peerId);
    if (confirmedSince()) return { kind: 'acknowledged' };
    // The seller's reserve() locks the replayed ceiling from the buyer's
    // deposits. Without enough there it reverts, no AuthAck comes, and the
    // request would wait out the lock timeout instead of answering 402.
    const replaced = this._bpm.getReplacedChannel(session);
    const cannotCover = await this._depositsCannotCover(
      this._bpm.replayReserveAmount(peerId),
      replaced ? { channelId: replaced.sessionId, signed: this._bpm.getHighestSignedAmount(replaced) } : undefined,
    );
    // A parallel request may have replaced the channel during the read.
    this._assertLiveChannel(peerId, session.sessionId);
    if (confirmedSince()) return { kind: 'acknowledged' };
    // The seller may have opened it since the chain was read. It can be what took the deposits, and the seller does not
    // acknowledge the reserve of a channel it already has open.
    const onChain = await this._getOnChainSessionState(session.sessionId);
    this._assertLiveChannel(peerId, session.sessionId);
    if (confirmedSince()) return { kind: 'acknowledged' };
    if (onChain?.exists) return { kind: 'on-chain', state: onChain };
    if (cannotCover) {
      if (onChain === null) return { kind: 'no-progress' };
      if (this._replacementCanStillOpen(peerId)) return { kind: 'unfunded' };
      // The channel never locked anything on-chain, so it can simply go.
      this._bpm.retireSession(peerId, CHANNEL_STATUS.GHOST);
      return replaced ? { kind: 'replaceable', channelId: replaced.sessionId } : { kind: 'no-progress' };
    }
    const pmux = this.getOrCreatePaymentMux(peerId, conn);
    await this._bpm.resendReserveAuth(peerId, pmux);
    const opened = await this._waitForLockConfirmation(peerId, {
      minBudgetPerRequest: minBudgetPerRequest ?? undefined,
      replayed: session.sessionId,
    });
    if (opened) return { kind: 'on-chain', state: opened };
    this._lockedPeers.add(peerId);
    this._endReplacedChannel(peerId);
    return { kind: 'acknowledged' };
  }

  /**
   * Whether the seller's live channel replaces another one and its signed reserve can still land. Forgetting it, as the
   * chain does not show it, would strand what the seller then locks: a replacement stays on record until it cannot open.
   */
  private _replacementCanStillOpen(peerId: string): boolean {
    const session = this._bpm.getActiveSession(peerId);
    return session !== null
      && /^0x0*[1-9a-f]/i.test(session.previousSessionId ?? '')
      && !reserveCanNeverLand(session, Math.floor(Date.now() / 1000));
  }

  /**
   * Before `channelId` is replaced, pay the answers received on it, and wait for the requests `sentBefore` that still run
   * there: once it is replaced the seller can bill neither. What its reserve does not hold needs a top-up first.
   * `pending`: something is still to come or to be paid at `deadline`. `unfunded`: the deposits do not cover that top-up.
   */
  private async _payAnswersOn(
    channelId: string,
    peerId: PeerId,
    conn: BuyerConnection,
    sentBefore: ReadonlySet<string>,
    deadline: number,
  ): Promise<'paid' | 'pending' | 'unfunded'> {
    let depositCheckAt = 0;
    let topUpResent = false;
    let shortfall = false;
    while (this._isLiveChannel(peerId, channelId)) {
      try {
        const payment = await this._bpm.signUnpaidAnswers(peerId);
        if (payment) this.getOrCreatePaymentMux(peerId, conn).sendSpendingAuth(payment);
        if (!this._bpm.hasAnswersToPay(peerId, sentBefore)) return 'paid';
        if (this._bpm.hasUnclaimableCost(peerId) && Date.now() >= depositCheckAt) {
          // What is signed past the deposit can be claimed once its top-up is locked. A seller that closed the channel
          // meanwhile can be paid nothing more on it. The balance is read before the channel: a top-up not locked by the
          // later read was not taken out of that balance. The two can come from different RPC nodes, one behind the other:
          // deposits that do not cover the top-up count as short once a second pair of reads shows it too.
          const wasShort = shortfall;
          shortfall = false;
          const available = await this._readFundsForReserve();
          const onChain = await this._getOnChainSessionState(channelId);
          if (onChain?.exists && this._isLiveChannel(peerId, channelId)) {
            if (this._retireIfNotOpenOnChain(peerId, onChain)) continue;
            await this._bpm.reconcileReserveAmount(peerId, onChain.channel.deposit);
            const session = this._bpm.getActiveSession(peerId);
            if (session?.sessionId === channelId && this._bpm.hasUnclaimableCost(peerId) && this._bpm.hasPendingReserveAuth(peerId)) {
              const { deposit } = onChain.channel;
              shortfall = available !== null && available < this._bpm.getReserveCeiling(peerId) - deposit;
              // The top-up may never have reached the seller, nor the payment it needs to lock that. One it is locking
              // already is not locked twice.
              if (!topUpResent) {
                topUpResent = true;
                const pmux = this.getOrCreatePaymentMux(peerId, conn);
                await this._bpm.resendSpendingAuthOnceStored(session, pmux, deposit);
                if (this._isLiveChannel(peerId, channelId)) await this._bpm.resendPendingReserveAuth(peerId, pmux);
              }
              if (shortfall && wasShort) return 'unfunded';
            }
          }
          depositCheckAt = Date.now() + DEPOSIT_CHECK_MS;
        }
        if (this._bpm.getVerifiedCost(peerId) > this._bpm.getCumulativeAmount(peerId) && !await this._signVerifiedCost(peerId, conn)) {
          return 'unfunded';
        }
      } catch (err) {
        shortfall = false;
        // Such as a store that is locked for a moment: no reason to tell the caller to add deposits.
        debugWarn(`[BuyerNegotiator] Could not pay what is owed to ${peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      }
      // Only the second pair of reads may come after the deadline, and only while the top-up is still needed.
      shortfall &&= this._bpm.hasUnclaimableCost(peerId) && this._bpm.hasPendingReserveAuth(peerId);
      if (Date.now() >= deadline && !shortfall) return 'pending';
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return 'paid';
  }

  /**
   * Sign for cost already verified on the seller's live channel that did not fit its reserve, as far as the reserve goes
   * now, and top that up for the rest. What waits for a pending top-up stays unsigned until that is locked. False when the
   * deposits do not cover a top-up and there was no progress without it: one that failed for another reason can be tried again.
   */
  private async _signVerifiedCost(peerId: PeerId, conn: BuyerConnection): Promise<boolean> {
    const progress = (): bigint => this._bpm.getCumulativeAmount(peerId) + this._bpm.getReserveCeiling(peerId);
    const before = progress();
    const target = this._bpm.capAtLockedDeposit(peerId, this._bpm.getVerifiedCost(peerId));
    if (target <= this._bpm.getCumulativeAmount(peerId)) return true;
    let unfunded = false;
    await this._bpm.extendCurrentSpendingAuth(
      peerId, 0n, this.getOrCreatePaymentMux(peerId, conn), target, undefined,
      (err) => { unfunded = faultCodeOf(err) === 'buyer-deposits-insufficient'; },
    );
    return !unfunded || progress() > before;
  }

  /**
   * Whether the channel the seller calls used up is a disputed one the chain does not show closed. Answers can still be
   * paid there, and it holds its reserve until it is replaced: a seller that is owed more than was signed does not close
   * it before.
   */
  private async _isDisputedAndOpen(peerId: PeerId, channelId: string): Promise<boolean> {
    if (!this._bpm.isChannelDisputed(peerId)) return false;
    const onChain = await this._getOnChainSessionState(channelId);
    return (onChain === null || (onChain.exists && onChain.status === CHANNEL_STATUS.ACTIVE)) && this._isLiveChannel(peerId, channelId);
  }

  /**
   * Ask the seller to close a channel that cannot go on, at no more than its deposit. The channel stays active unless
   * the seller closes it: one still open on-chain holds a reserve. Returns the seller's answer, `unsupported` for a
   * seller that announces it takes no close requests, or null when none came.
   */
  private async _closeStuckChannel(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    deposit: bigint,
    targetCumulative: bigint,
  ): Promise<'closed' | 'unsupported' | CloseChannelResultPayload['code'] | null> {
    const seller = `${peer.peerId.slice(0, 12)}...`;
    // It would leave the request unanswered until it times out.
    if (peer.capabilities?.length && !peerSupportsCooperativeClose(peer)) return 'unsupported';
    try {
      const result = await this.requestChannelClose(peer.peerId, conn, deposit > 0n ? { maxCumulative: deposit } : {});
      if (result.status === 'closed') return 'closed';
      debugWarn(`[BuyerNegotiator] Seller ${seller} keeps asking for ${targetCumulative} and declined to close the channel (${result.code ?? 'unknown'})`);
      return result.code ?? null;
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Could not close stuck channel with ${seller}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * The seller closed the channel its confirmed one replaces, to take the new reserve: record how it ended. While the
   * chain cannot be read, or still shows it open, it stays active, and the reconcile pass ends it.
   */
  private _endReplacedChannel(peerId: string): void {
    const recordEnd = async (): Promise<void> => {
      const session = this._bpm.getActiveSession(peerId);
      const replaced = session && this._bpm.getReplacedChannel(session);
      const onChain = replaced && await this._getOnChainSessionState(replaced.sessionId);
      const closure = onChain && closedOnChain(onChain);
      if (closure) this._channelStore?.updateChannelStatus(replaced.sessionId, closure.status, closure.settledAmount.toString());
    };
    // The new channel is confirmed: a store that fails here is no reason to fail the request.
    void recordEnd().catch((err) => debugWarn(`[BuyerNegotiator] Could not record the end of the channel replaced for ${peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`));
  }

  /**
   * What a new reserve can lock: the available deposits, and what the seller releases when it closes the channel the new
   * one replaces. That channel is read after the balance: still open then, it was open before, so the balance holds none
   * of its release. One that is closed by then may have been released since, so the balance is read again.
   */
  private async _fundsForReserve(depositsClient: DepositsClient, replaces?: ReplacedChannel): Promise<bigint> {
    const read = async (): Promise<bigint> => (await depositsClient.getBuyerBalance(this._identity.wallet.address)).available;
    const available = await read();
    if (!replaces) return available;
    const onChain = await this._getOnChainSessionState(replaces.channelId);
    if (onChain === null) return available;
    if (onChain.status !== CHANNEL_STATUS.ACTIVE) return read();
    return onChain.channel.deposit > replaces.signed ? available + onChain.channel.deposit - replaces.signed : available;
  }

  /** What a new reserve can lock (see `_fundsForReserve`). Null, leaving the seller to decide, when the chain cannot be read. */
  private async _readFundsForReserve(replaces?: ReplacedChannel): Promise<bigint | null> {
    if (!this._depositsClient) return null;
    if (this._isChainReachable && !this._isChainReachable()) {
      debugWarn('[BuyerNegotiator] Chain RPC unreachable — skipping the balance check before a reserve');
      return null;
    }
    try {
      return await this._fundsForReserve(this._depositsClient, replaces);
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Failed to check buyer balance: ${err instanceof Error ? err.message : err}`);
      this._onChainReadFailure?.();
      return null;
    }
  }

  /** Whether what a reserve can lock is known to be below `amount`. */
  private async _depositsCannotCover(amount: bigint, replaces?: ReplacedChannel): Promise<boolean> {
    const available = await this._readFundsForReserve(replaces);
    return available !== null && (available <= 0n || available < amount);
  }

  /**
   * Whether `channelId` is still the seller's live session. Work that read the
   * session and awaited must not act on a channel that replaced it: the
   * seller's 402 target, a chain read and a close answer all describe the old one.
   */
  private _isLiveChannel(peerId: string, channelId: string): boolean {
    return this._bpm.getActiveSession(peerId)?.sessionId === channelId;
  }

  /** Fails the way a vanished session fails a payment call. */
  private _assertLiveChannel(peerId: string, channelId: string): void {
    if (!this._isLiveChannel(peerId, channelId)) {
      throw new SessionReplacedError(
        `[BuyerNegotiator] Session ${channelId.slice(0, 18)}... with ${peerId.slice(0, 12)}... was retired during recovery`,
        'buyer-session-state',
        'buyer',
      );
    }
  }

  /**
   * Retire the seller's stored session when the chain shows its channel is no
   * longer open, recording how it ended. Returns whether it was retired.
   */
  private _retireIfNotOpenOnChain(peerId: string, onChain: OnChainChannelState): boolean {
    if (onChain.status === CHANNEL_STATUS.ACTIVE || (!onChain.exists && this._replacementCanStillOpen(peerId))) {
      return false;
    }
    const closure = closedOnChain(onChain);
    if (closure) {
      this._bpm.retireSession(peerId, closure.status, closure.settledAmount);
    } else {
      this._bpm.retireSession(peerId, CHANNEL_STATUS.GHOST);
    }
    return true;
  }

  /**
   * Check the seller's stored sessions against their own channels on-chain,
   * newest first, retiring each one that is no longer open. Stops at the first
   * channel that is still open or cannot be read. Returns whether any session
   * was retired.
   */
  private async _retireSessionsClosedOnChain(peerId: string): Promise<boolean> {
    let retired = false;
    for (let i = 0; i < MAX_STALE_SESSION_CHECKS; i++) {
      const session = this._bpm.getActiveSession(peerId);
      if (!session) break;
      const onChain = await this._getOnChainSessionState(session.sessionId);
      if (onChain === null || !this._isLiveChannel(peerId, session.sessionId) || !this._retireIfNotOpenOnChain(peerId, onChain)) break;
      retired = true;
    }
    return retired;
  }

  private async _canRetireStaleSessionWithoutOnChainProof(): Promise<boolean> {
    const depositsClient = this._depositsClient;
    if (!depositsClient) {
      return false;
    }

    try {
      const balance = await depositsClient.getBuyerBalance(this._identity.wallet.address);
      return balance.reserved === 0n;
    } catch (err) {
      debugWarn(
        `[BuyerNegotiator] Failed to verify buyer reserved balance while checking stale session: ` +
        `${err instanceof Error ? err.message : err}`,
      );
      return false;
    }
  }

  private async _getOnChainSessionState(channelId: string): Promise<
    | null
    | ReturnType<typeof classifyOnChainChannel>
  > {
    try {
      const channelsClient = this._channelsClient;
      if (!channelsClient) {
        return null;
      }

      return classifyOnChainChannel(await channelsClient.getSession(channelId));
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Failed to load on-chain channel ${channelId.slice(0, 18)}...: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Wait for the seller to acknowledge its live channel. For one whose opening reserve was `replayed`, the chain is asked
   * too: the first one can still open it, acknowledged on a connection that is gone. Returns its state then, else null.
   */
  private async _waitForLockConfirmation(
    sellerPeerId: string,
    ctx?: { requestedReserve?: bigint; minBudgetPerRequest?: bigint; replayed?: string },
  ): Promise<OpenedChannelState | null> {
    const pollIntervalMs = 200;
    const timeoutMs = 30_000;
    const deadline = Date.now() + timeoutMs;
    let chainCheckAt = Date.now() + REPLAY_CHAIN_CHECK_MS;
    let opened: OpenedChannelState | null = null;
    // Beside the wait: a slow read must not hold up an acknowledgement that came.
    const checkChain = async (channelId: string): Promise<void> => {
      chainCheckAt = Infinity;
      const onChain = await this._getOnChainSessionState(channelId);
      if (onChain?.exists) opened = onChain;
      chainCheckAt = Date.now() + REPLAY_CHAIN_CHECK_MS;
    };

    while (Date.now() < deadline) {
      if (this._bpm.isLockConfirmed(sellerPeerId)) return null;
      if (this._bpm.isLockRejected(sellerPeerId)) {
        throw new Error(
          `Lock rejected by seller ${sellerPeerId.slice(0, 12)}...${this._buildLockFailureHint(ctx)}`,
        );
      }
      if (opened) return opened;
      if (ctx?.replayed && Date.now() >= chainCheckAt) void checkChain(ctx.replayed);
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new Error(
      `Lock confirmation timed out for seller ${sellerPeerId.slice(0, 12)}... (${timeoutMs}ms).${this._buildLockFailureHint(ctx)}`,
    );
  }

  /**
   * Build a human-readable hint appended to lock-confirmation failures,
   * listing the most likely causes so operators don't have to guess.
   *
   * Note: this intentionally does NOT call the buyer's RPC. The buyer's RPC
   * is typically less reliable than the seller's, and the seller is the one
   * making the on-chain call that is failing — it has the exact revert reason
   * and a fresh deposits snapshot. A follow-up will plumb a structured
   * AuthNack frame from the seller carrying that information; this hint
   * exists so the surrounding error shape is already in place when that
   * lands.
   */
  private _buildLockFailureHint(
    ctx?: { requestedReserve?: bigint; minBudgetPerRequest?: bigint },
  ): string {
    const lines: string[] = [];

    // We don't know the buyer's live balance here — only what we asked for.
    // The binding on-chain constraint is lockForChannel(buyer, maxAmount) in
    // reserve() / topUp(); settle()/close() cannot throw InsufficientBalance
    // because their charges come from already-locked reserve. So the ceiling
    // we need the buyer to have covered is requestedReserve.
    const reserve = ctx?.requestedReserve;
    const min = ctx?.minBudgetPerRequest;
    if (reserve != null && reserve > 0n) {
      lines.push(
        `- Deposits may be below the reserve ceiling the seller will lock ` +
        `(${formatUsdc(reserve)} USDC). The seller's on-chain reserve() reverts ` +
        `with InsufficientBalance before AuthAck. ` +
        `Check with "antseed buyer status"; add funds with "antseed buyer deposit".`,
      );
    } else if (min != null && min > 0n) {
      lines.push(
        `- Deposits may be below seller minBudgetPerRequest (${formatUsdc(min)} USDC). ` +
        `Check with "antseed buyer status"; add funds with "antseed buyer deposit".`,
      );
    }
    lines.push('- Seller may be overloaded or gated on subscription (try another peer).');
    lines.push('- Seller may be online but the payment process stalled (retry, or pin a different peer).');

    return `\nLikely causes:\n  ${lines.join('\n  ')}`;
  }

}
