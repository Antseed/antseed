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
  type PaymentRequiredPayload,
  type CloseChannelResultPayload,
  type OneOffChannelPlan,
} from '@antseed/protocol/messages';
import { decodeOneOffChannelPlan } from '@antseed/protocol/payment-codec';
import {
  announcedPricingFor,
  metadataTimestampOf,
  type BuyerPaymentManager,
  type LiveTokenQuoteBinding,
  type SessionPricingMap,
} from './buyer-payment-manager.js';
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
import { usageForBilling } from './estimated-usage.js';
import {
  buildProviderPricingMaps,
  computeCostUsdc,
  estimateTokensFromBytesSampled,
  isPricingWithinCeiling,
  isValidTokenRate,
  normalizeProvider,
  priceUsageUsdc,
  sameEffectiveServicePricing,
  type ServicePricing,
} from './pricing.js';
import { formatUsdc } from './usdc-utils.js';
import { parseJsonObject, tryParseJsonObject } from '@antseed/protocol/json-codec';
import { nativeVideoAcceptance, nativeVideoRoute } from '@antseed/api-adapter';
import type { UnitBillingModelV1, UnitBillingUsage } from '@antseed/protocol/billing';
import type { ServiceApiProtocol } from '@antseed/protocol/service-api';
import {
  captureUnitBillingContext,
  computeFinalUnitBillingDetails,
  estimateUnitRequestCost,
  extractUnitResponseUsage,
  isUnitBilledProtocol,
  type FinalUnitBillingDetails,
} from './unit-billing.js';
import { AntseedRequestError, buyerFault, peerFault } from './errors.js';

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
  | { action: 'retry' };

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
  /** PeerMetadata.timestamp of the peer view this route was resolved from, if present. */
  metadataTimestamp?: number | null;
  /** The service's announced video options, for pricing an omitted aspect ratio or audio setting. */
  videoOptions?: VideoOptions;
}

/** The output limit a chat, messages or responses request sets for itself, or 0. */
function requestedMaxOutputTokens(body: Uint8Array): number {
  const parsed = tryParseJsonObject(body);
  for (const field of ['max_completion_tokens', 'max_tokens', 'max_output_tokens']) {
    const value = parsed?.[field];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 0;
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

/**
 * Manages all buyer-side payment negotiation state and logic.
 *
 * Extracted from AntseedNode to separate buyer payment concerns
 * (402 handling, SpendingAuth negotiation, per-request auth, cost tracking)
 * from core node orchestration.
 */
/** The session a payment call started on was retired or replaced while it awaited. */
class SessionReplacedError extends AntseedRequestError {}

/** The seller rejected or did not acknowledge a payment lock before timeout. */
class LockConfirmationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockConfirmationError';
  }
}

interface SupersededChannelInfo {
  channelId: string;
  committedFloor: bigint;
}

/** Decode a channel row carrying a persisted non-negative superseded floor. */
function readSupersededChannel(row: StoredChannel | null | undefined): SupersededChannelInfo | undefined {
  if (
    !row
    || (row.status !== CHANNEL_STATUS.ACTIVE && row.status !== CHANNEL_STATUS.GHOST)
    || row.supersededCommittedFloor == null
  ) {
    return undefined;
  }
  const committedFloor = safeBigInt(row.supersededCommittedFloor);
  if (committedFloor === null || committedFloor < 0n) return undefined;
  return { channelId: row.sessionId, committedFloor };
}

function replacementReserve(
  deposit: bigint,
  settled: bigint,
  signedFloor: bigint,
): { committedFloor: bigint; releasableReserve: bigint } {
  const committedFloor = settled > signedFloor ? settled : signedFloor;
  const releasableReserve = deposit > committedFloor ? deposit - committedFloor : 0n;
  return { committedFloor, releasableReserve };
}

function peerDefaultRates(peer: BuyerPeerView): ServicePricing {
  return {
    inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
    outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
    ...(peer.defaultCachedInputUsdPerMillion !== undefined
      ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion }
      : {}),
  };
}

interface PendingPriceMismatchReplacement {
  channelId: string;
  committedFloor: bigint;
  releasableReserve: bigint;
  deposit: bigint;
}

type SessionRecoveryResult =
  | { outcome: 'recovered' }
  | { outcome: 'unconfirmed'; reason: 'insufficient_deposits' | 'rpc_unavailable' }
  | {
      outcome: 'replace';
      /**
       * Present on stripped-excess catch-up replacement (even when
       * `releasableReserve` is `0n`), carrying the still-ACTIVE superseded
       * channel and its unspent reserve that this same seller's
       * `_closeSupersededChannel` releases before locking a replacement
       * `ReserveAuth`. The old channel stays `ACTIVE` until replacement succeeds.
       */
      priceMismatch?: PendingPriceMismatchReplacement;
    };

interface TriggeringRoute {
  provider?: string;
  service?: string;
}

/** Extract the normalized `x-antseed-provider` header from a request, if set. */
export function extractRequestedProvider(request: SerializedHttpRequest): string | null {
  for (const [header, value] of Object.entries(request.headers)) {
    if (header.toLowerCase() === 'x-antseed-provider' && typeof value === 'string') {
      const normalized = normalizeProvider(value);
      if (normalized.length > 0) return normalized;
    }
  }
  return null;
}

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
  /**
   * Per-seller superseded channel awaiting `_closeSupersededChannel` on a
   * replacement whose pending ReserveAuth has not yet confirmed.
   * Strictly scoped to the same seller peerId.
   */
  private readonly _supersededChannels = new Map<string, SupersededChannelInfo>();
  /**
   * Per-seller failed price-mismatch replacement due to insufficient deposits,
   * used to fail fast on subsequent requests without re-attempting replacement
   * until available deposits increase or the channel changes.
   */
  private readonly _failedPriceMismatchReplacements = new Map<string, {
    channelId: string;
    requiredReserve: bigint;
    observedAvailable: bigint;
  }>();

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
    this._hydrateSupersededChannels();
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
    const connDead = conn.state === ConnectionState.Closing || conn.state === ConnectionState.Closed || conn.state === ConnectionState.Failed;
    if (existing && (existing.sendsOver(conn) || connDead)) {
      return existing;
    }

    const pmux = new PaymentMux(conn);
    this._muxes.set(peerId, pmux);

    pmux.onAuthAck((payload) => {
      return this._bpm.handleAuthAck(peerId, payload).then(async () => {
        const superseded = this._supersededChannels.get(peerId);
        if (
          superseded
          && superseded.channelId.toLowerCase() !== payload.channelId.toLowerCase()
          && this._bpm.isLockConfirmed(peerId)
          && this._bpm.getActiveSession(peerId)?.sessionId.toLowerCase() === payload.channelId.toLowerCase()
        ) {
          await this._completeReplacementNegotiation(peerId, superseded.channelId);
        }
      });
    });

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
   * Synchronize refreshed discovery metadata for `peer` with the payment manager
   * so any live 402 token quote is superseded once fresh metadata arrives.
   */
  syncPeerMetadata(peer: BuyerPeerView): void {
    this._bpm.syncPeerMetadataPricing(
      peer.peerId,
      () => this._buildPricingMap(peer),
      metadataTimestampOf(peer.metadata),
      peer.metadata,
    );
  }

  /**
   * Overlay any accepted discovery pricing snapshot (token pricing, unit model
   * removal or replacement, and timestamp) onto `route`.
   */
  resolveAnnouncedBillingRoute(route: SelectedBillingRoute): {
    route: SelectedBillingRoute;
    usedAcceptedSnapshot: boolean;
  } {
    const acceptedRoutePricing = this._bpm.getAcceptedAnnouncedRoutePricing?.(
      route.sellerPeerId,
      route.metadataTimestamp ?? null,
      route.provider,
      route.service,
      route.serviceApiProtocol,
    ) ?? null;
    if (!acceptedRoutePricing) {
      return { route, usedAcceptedSnapshot: false };
    }
    const { unitModel: _staleUnitModel, ...routeWithoutUnitModel } = route;
    return {
      route: {
        ...routeWithoutUnitModel,
        tokenPricing: acceptedRoutePricing.tokenPricing,
        ...(acceptedRoutePricing.unitModel ? { unitModel: acceptedRoutePricing.unitModel } : {}),
        ...(acceptedRoutePricing.metadataTimestamp !== null
          ? { metadataTimestamp: acceptedRoutePricing.metadataTimestamp }
          : {}),
      },
      usedAcceptedSnapshot: true,
    };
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
      const { route: effectiveRoute } = this.resolveAnnouncedBillingRoute(route);
      const effectiveUnitModel = effectiveRoute.unitModel;
      const isVideo = Boolean(nativeVideoRoute(request));
      let captured;
      let estimatedCost = 0n;
      try {
        captured = captureUnitBillingContext({
          sellerPeerId: effectiveRoute.sellerPeerId,
          provider: effectiveRoute.provider,
          service: effectiveRoute.service,
          serviceApiProtocol: effectiveRoute.serviceApiProtocol,
          request,
          ...(effectiveRoute.videoOptions ? { videoOptions: effectiveRoute.videoOptions } : {}),
        });
        if (isVideo && captured.requestFacts.kind === 'video' && effectiveUnitModel) {
          estimatedCost = estimateUnitRequestCost(effectiveUnitModel, captured.context, captured.requestUsage);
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
      const liveTokenQuote = this._bpm.getLiveTokenQuote(effectiveRoute.sellerPeerId, effectiveRoute.provider, effectiveRoute.service) ?? undefined;
      const effectiveTokenPricing = liveTokenQuote ?? effectiveRoute.tokenPricing;
      this._bpm.trackRequestBilling(request.requestId, {
        context: captured.context,
        requestFacts: captured.requestFacts,
        ...(estimatedCost > 0n ? { estimatedCostUsdc: estimatedCost } : {}),
        ...(effectiveUnitModel ? { unitModel: effectiveUnitModel } : {}),
        ...(effectiveTokenPricing ? { tokenPricing: effectiveTokenPricing } : {}),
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

    await this._withPaymentWork(peer.peerId, async () => {
      const session = this._bpm.getActiveSession(peer.peerId);
      const recovery = await this._recoverExistingSession(peer, conn, session);
      if (recovery.outcome === 'recovered') {
        if (session && this._isLiveChannel(peer.peerId, session.sessionId) && !this._bpm.isOpeningReservePending(peer.peerId)) {
          await this._finishRecoveredReplacement(peer.peerId);
        }
        return;
      }
      if (recovery.outcome === 'unconfirmed' && recovery.reason === 'insufficient_deposits') {
        throw buyerFault(
          OUT_OF_CREDITS_MESSAGE,
          'buyer-deposits-insufficient',
        );
      }
      if (this._bpm.hasPendingReserveAuth(peer.peerId)) {
        throw buyerFault(
          `Unable to reconcile pending reserve for ${peer.peerId.slice(0, 12)}...`,
          'buyer-session-state',
        );
      }
    });
  }

  /**
   * Send a SpendingAuth to the seller immediately after receiving a response.
   * This ensures the seller always has a valid SpendingAuth for close(),
   * even if the buyer disconnects before the next request.
   */
  async sendPostResponseAuth(peer: BuyerPeerView, conn: BuyerConnection): Promise<void> {
    await this.sendPostResponseAuthTo(peer.peerId, conn);
  }

  /** peerId-only variant of sendPostResponseAuth. */
  async sendPostResponseAuthTo(
    peerId: PeerId,
    conn: BuyerConnection,
    options?: { skipTopUp?: boolean },
  ): Promise<void> {
    if (!this._lockedPeers.has(peerId)) return;
    if (!this._lastResponseCost.has(peerId)) return;
    await this._withPaymentWork(peerId, () => this._sendPerRequestAuth(peerId, conn, options));
  }

  private async _sendPerRequestAuth(
    peerId: PeerId,
    conn: BuyerConnection,
    options?: { skipTopUp?: boolean },
  ): Promise<void> {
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

      if (!options?.skipTopUp && topUpNeeded && this._isLiveChannel(peer.peerId, payload.channelId)) {
        debugLog(`[BuyerNegotiator] Reserve top-up needed for ${peer.peerId.slice(0, 12)}...`);
        await this._bpm.topUpReserve(peer.peerId, pmux);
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
   */
  requestChannelClose(
    peerId: PeerId,
    conn: BuyerConnection,
    options: {
      includeAuth?: boolean;
      timeoutMs?: number;
      /** Cap the attached authorization (e.g. at the on-chain deposit). */
      maxCumulative?: bigint;
      /** Close only when this is the live session: the seller is only ever asked about that one. */
      channelId?: string;
    } = {},
  ): Promise<CloseChannelResultPayload> {
    return this._withPaymentWork(peerId, () => this._requestChannelClose(peerId, conn, options));
  }

  private async _requestChannelClose(
    peerId: PeerId,
    conn: BuyerConnection,
    {
      includeAuth = true,
      timeoutMs = CLOSE_REQUEST_TIMEOUT_MS,
      maxCumulative,
      channelId,
    }: Parameters<BuyerPaymentNegotiator['requestChannelClose']>[2] = {},
  ): Promise<CloseChannelResultPayload> {
    if (this._pendingCloseRequests.has(peerId)) {
      throw new Error(`A channel close request is already in flight for ${peerId.slice(0, 12)}...`);
    }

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

    // Flush any SpendingAuth the buyer still owes for the last response first —
    // otherwise the seller rejects with 'pending_auth' on the very first try.
    await this.drainPendingNeedAuth();
    // A close request can carry a claimable SpendingAuth. If persisting the
    // outstanding response authorization fails, abort rather than signing and
    // transmitting another authorization from non-durable in-memory state.
    // Never trigger a reserve top-up while closing the channel.
    await this.sendPostResponseAuthTo(peerId, conn, { skipTopUp: true });
    if (!this._isLiveChannel(peerId, session.sessionId)) {
      throw buyerFault(
        `Payment channel ${session.sessionId.slice(0, 18)}... with seller ${peerId.slice(0, 12)}... was retired before it could be closed`,
        'buyer-session-state',
      );
    }

    const pmux = this.getOrCreatePaymentMux(peerId, conn);
    const payload = await this._bpm.buildCloseChannelRequest(peerId, { includeAuth, maxCumulative });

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

  handle402(
    response: SerializedHttpResponse,
    peer: BuyerPeerView,
    conn: BuyerConnection,
    req: SerializedHttpRequest,
    inFlightRequests = 1,
  ): Promise<Handle402Result> {
    return this._withPaymentWork(peer.peerId, () => this._handle402(response, peer, conn, req, inFlightRequests));
  }

  private _extractTriggeringRoute(peer: BuyerPeerView, req: SerializedHttpRequest): TriggeringRoute {
    const billing = this._bpm.getRequestBilling(req.requestId);
    if (billing) {
      return {
        provider: billing.context.provider,
        service: billing.context.service,
      };
    }
    let service = this._bpm.getTrackedRequestService(req.requestId);
    if (!service && req.body.length > 0) {
      const parsed = tryParseJsonObject(req.body);
      if (typeof parsed?.model === 'string' && parsed.model.trim().length > 0) {
        service = parsed.model.trim();
      }
    }
    let provider = extractRequestedProvider(req) ?? undefined;
    if (!provider && peer.providerPricing) {
      const entries = Object.entries(peer.providerPricing);
      if (service) {
        const offering = entries.filter(([, entry]) => entry.services && Object.prototype.hasOwnProperty.call(entry.services, service));
        if (offering.length === 1) {
          provider = offering[0]![0];
        }
      }
      if (!provider && entries.length === 1) {
        provider = entries[0]![0];
      }
    }
    if (!provider && peer.providers?.length === 1) {
      provider = peer.providers[0];
    }
    return {
      ...(provider ? { provider } : {}),
      ...(service ? { service } : {}),
    };
  }

  private async _handle402(
    response: SerializedHttpResponse,
    peer: BuyerPeerView,
    conn: BuyerConnection,
    req: SerializedHttpRequest,
    inFlightRequests = 1,
  ): Promise<Handle402Result> {
    // Capture the triggering provider + service before any session retirement
    // clears request billing entries, so a live 402 token quote binds cleanly
    // to this route on replacement.
    const triggeringRoute = this._extractTriggeringRoute(peer, req);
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
    const aboutOtherChannel = session != null && paymentChannelId != null
      && paymentChannelId.toLowerCase() !== session.sessionId.toLowerCase();
    if (aboutOtherChannel) {
      const negotiation = this._negotiationLocks.get(peer.peerId);
      // With no negotiation running and the replacement's opening reserve never
      // acknowledged, the seller still serves the old channel and will keep
      // answering for it: retrying would loop forever. Recover the live channel
      // instead, so the seller gets its ReserveAuth again and replaces the old one.
      if (negotiation || !this._bpm.isOpeningReservePending(peer.peerId)) {
        debugLog(
          `[BuyerNegotiator] ${channelExhausted ? 'Exhausted ' : ''}402 from ${peer.peerId.slice(0, 12)}... is about channel ` +
          `${paymentChannelId.slice(0, 18)}..., not the live ${session.sessionId.slice(0, 18)}... — retrying on it`,
        );
        await negotiation?.catch(() => undefined);
        return { action: 'retry' };
      }
      debugLog(
        `[BuyerNegotiator] ${peer.peerId.slice(0, 12)}... still serves channel ${paymentChannelId.slice(0, 18)}... and never ` +
        `acknowledged the live ${session.sessionId.slice(0, 18)}... — recovering the live channel`,
      );
    }
    // What the 402 asks of another channel is never signed on the live one.
    const liveTarget = aboutOtherChannel ? null : requiredCumulativeTarget;

    // Fast-fail when a prior price-mismatch replacement on this same active
    // channel already failed with insufficient_deposits and available deposits
    // have not increased since: avoids spinning recovery/flushes on every
    // request while keeping the old channel ACTIVE for operator withdrawal.
    const failedReplacement = session != null && !aboutOtherChannel
      ? this._failedPriceMismatchReplacements.get(peer.peerId)
      : undefined;
    if (
      failedReplacement
      && session != null
      && failedReplacement.channelId === session.sessionId
      && liveTarget != null
      && liveTarget > 0n
      && this._bpm.isCatchUpCoveredAfterPriceMismatchStrip(peer.peerId, liveTarget)
      && (requestedReserveAmount == null || requestedReserveAmount >= failedReplacement.requiredReserve)
      && this._depositsClient
      && (!this._isChainReachable || this._isChainReachable())
    ) {
      try {
        const balance = await this._depositsClient.getBuyerBalance(this._identity.wallet.address);
        if (balance.available <= failedReplacement.observedAvailable) {
          return returnPaymentRequired(
            'insufficient_deposits',
            `buyer available deposits ${balance.available} unchanged since failed price-mismatch replacement`,
          );
        }
        this._failedPriceMismatchReplacements.delete(peer.peerId);
      } catch (err) {
        debugWarn(`[BuyerNegotiator] Failed to check buyer balance: ${err instanceof Error ? err.message : err}`);
        this._onChainReadFailure?.();
      }
    }

    const hasActiveSession = hadLockedSession || session != null;

    let sameSellerReleasableReserve = 0n;
    let priceMismatchReplacement = false;
    let pendingSuperseded: PendingPriceMismatchReplacement | null = null;

    if (channelExhausted && hasActiveSession && !aboutOtherChannel) {
      const coveredAfterPriceMismatchStrip = session != null
        && liveTarget != null
        && liveTarget > 0n
        && this._bpm.isCatchUpCoveredAfterPriceMismatchStrip(peer.peerId, liveTarget);
      if (coveredAfterPriceMismatchStrip) {
        // Seller raw uncapped spend crossed reserveMax (channel_exhausted) while
        // buyer capped spend stayed below it, and the seller's async close may
        // still be waiting on catch-up or chain confirmation. Keep the old
        // channel ACTIVE while persisting its superseded floor, and ghost it
        // ONLY after the replacement channel succeeds.
        const onChain = await this._getOnChainSessionState(session.sessionId);
        if (!this._isLiveChannel(peer.peerId, session.sessionId)) {
          if (this._bpm.getActiveSession(peer.peerId)) {
            await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
            return { action: 'retry' };
          }
        } else if (onChain !== null && (!onChain.exists || onChain.status !== CHANNEL_STATUS.ACTIVE)) {
          // The seller's async close already landed on-chain; its unused reserve
          // is back in available balance, so retire without double-crediting.
          this._clearChannelSupersededFloor(session.sessionId);
          this._retireIfNotOpenOnChain(peer.peerId, onChain);
          await this._channelStore?.flush?.();
          this._forgetSellerSession(peer.peerId);
        } else {
          const deposit = onChain?.channel.deposit ?? 0n;
          const settled = onChain?.channel.settled ?? 0n;
          let signedBefore = this._bpm.getHighestSignedAmount(session);
          let checkpoint: {
            superseded: SupersededChannelInfo;
            committedFloor: bigint;
            releasableReserve: bigint;
          } | null = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const { committedFloor, releasableReserve } = replacementReserve(deposit, settled, signedBefore);
            const superseded: SupersededChannelInfo = { channelId: session.sessionId, committedFloor };
            await this._persistSupersededChannel(superseded);
            if (!this._isLiveChannel(peer.peerId, session.sessionId)) {
              if (this._bpm.getActiveSession(peer.peerId)) {
                await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
                return { action: 'retry' };
              }
              break;
            }
            const latestSigned = this._bpm.getHighestSignedAmount(session);
            if (latestSigned <= signedBefore) {
              checkpoint = { superseded, committedFloor, releasableReserve };
              break;
            }
            if (attempt === 1) {
              // Signing kept advancing during the second checkpoint flush:
              // clear the stale checkpoint, leave the channel ACTIVE, and
              // retry recovery from the new signed amount.
              this._clearChannelSupersededFloor(session.sessionId);
              await this._channelStore?.flush?.();
              return { action: 'retry' };
            }
            signedBefore = latestSigned;
          }
          if (checkpoint) {
            const releasable = onChain !== null ? checkpoint.releasableReserve : 0n;
            this._supersededChannels.set(peer.peerId, checkpoint.superseded);
            priceMismatchReplacement = true;
            sameSellerReleasableReserve = releasable;
            pendingSuperseded = {
              channelId: session.sessionId,
              committedFloor: checkpoint.committedFloor,
              releasableReserve: releasable,
              deposit,
            };
            debugWarn(
              `[BuyerNegotiator] Channel exhausted for ${peer.peerId.slice(0, 12)}... covered by stripped price-mismatch excess ` +
              `(required=${requiredCumulativeTarget ?? 'n/a'} > reserveMax=${sellerReserveMax ?? 'n/a'}, ` +
              `floor=${checkpoint.committedFloor}, releasable=${sameSellerReleasableReserve}); keeping channel active until replacement succeeds`,
            );
          }
        }
      } else {
        debugLog(
          `[BuyerNegotiator] Channel exhausted for ${peer.peerId.slice(0, 12)}... ` +
          `(required=${requiredCumulativeTarget ?? 'n/a'} > reserveMax=${sellerReserveMax ?? 'n/a'}) — ` +
          `retiring session and renegotiating a fresh reserve`,
        );
        // 'ghost' rather than 'settled' — buyer hasn't observed the on-chain
        // settle land. Matches the other buyer-side give-up-locally callsites.
        // Clear any stale supersededCommittedFloor left on this row by an earlier
        // aborted price-mismatch replacement before marking it GHOST.
        if (session) this._clearChannelSupersededFloor(session.sessionId);
        this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
        await this._channelStore?.flush?.();
        this._forgetSellerSession(peer.peerId);
      }
    } else if (hasActiveSession) {
      let recovery: SessionRecoveryResult;
      try {
        recovery = await this._recoverExistingSession(
          peer,
          conn,
          session,
          existingSessionBudgetRequest,
          liveTarget,
          liveTarget == null,
          req.requestId,
          inFlightRequests,
        );
      } catch (err) {
        if (err instanceof LockConfirmationError && this._hasSupersededChannel(peer.peerId)) {
          return returnNegotiationFailure(
            'replacement_channel_unconfirmed',
            'Replacement payment channel was not confirmed by the seller. Retry the request.',
            503,
          );
        }
        if (!(err instanceof SessionReplacedError)) throw err;
        // After a restart every parked request's 402 recovers the same
        // channel. One of them found it closed and retired it while this one
        // read the chain: join that request's replacement instead of failing.
        debugLog(`[BuyerNegotiator] ${err.message} by a parallel request — joining its replacement`);
        if (this._bpm.getActiveSession(peer.peerId)) {
          await this._negotiationLocks.get(peer.peerId)?.catch(() => undefined);
          return { action: 'retry' };
        }
        recovery = { outcome: 'replace' };
      }
      if (recovery.outcome === 'recovered') {
        await this._finishRecoveredReplacement(peer.peerId);
        return { action: 'retry' };
      }
      if (recovery.outcome === 'unconfirmed') {
        if (recovery.reason === 'insufficient_deposits') {
          return returnPaymentRequired(
            'insufficient_deposits',
            'buyer available deposits are below pending reserve',
          );
        }
        return this._hasSupersededChannel(peer.peerId)
          ? returnNegotiationFailure(
            'replacement_channel_unconfirmed',
            'Replacement payment channel was not confirmed by the seller. Retry the request.',
            503,
          )
          : returnNegotiationFailure(
            'existing_channel_still_active',
            'An existing payment channel could not be recovered automatically. Close or recover the channel and retry.',
            503,
          );
      }
      if (recovery.priceMismatch) {
        priceMismatchReplacement = true;
        sameSellerReleasableReserve = recovery.priceMismatch.releasableReserve;
        pendingSuperseded = recovery.priceMismatch;
      } else {
        // Older stored sessions for this seller (e.g. from a reserve that never
        // locked) would each block a fresh reserve; check every one on-chain.
        await this._retireSessionsClosedOnChain(peer.peerId);

        const stale = this._bpm.getActiveSession(peer.peerId);
        if (
          stale
          && await this._canRetireStaleSessionWithoutOnChainProof()
          && this._isLiveChannel(peer.peerId, stale.sessionId)
        ) {
          this._clearChannelSupersededFloor(stale.sessionId);
          this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
        }

        if (this._bpm.getActiveSession(peer.peerId)) {
          // Usually transient (the seller was busy or a chain read failed):
          // a retryable 503 lets routers fail over and clients retry rather than
          // reporting insufficient_deposits.
          return returnNegotiationFailure(
            'existing_channel_still_active',
            'An existing payment channel could not be recovered automatically. Close or recover the channel and retry.',
            503,
          );
        }

        this._forgetSellerSession(peer.peerId);
      }
    }

    if (!priceMismatchReplacement && this._hasSupersededChannel(peer.peerId)) {
      sameSellerReleasableReserve = await this._readSupersededReleasableReserve(peer.peerId);
      priceMismatchReplacement = this._supersededChannels.has(peer.peerId);
    }

    // Check if we can pay before attempting negotiation
    if (!this._depositsClient) {
      if (pendingSuperseded) {
        await this._rollbackPendingSuperseded(peer.peerId, pendingSuperseded.channelId);
      }
      return returnNegotiationFailure(
        'deposits_not_configured',
        'Buyer deposits are not configured, so automatic payment negotiation is unavailable.',
        503,
      );
    }

    // Check on-chain balance before sending ReserveAuth. The seller locks the full
    // reserve ceiling on-chain, so a positive-but-too-small available balance would
    // otherwise make reserve()/topUp() revert with InsufficientBalance and trigger a
    // noisy 402/auth-rejection retry loop. On a same-seller stripped-excess
    // replacement, the seller's `_closeSupersededChannel` closes the old channel
    // at accepted before locking the new reserve, so credit that same-seller
    // releasable reserve here. Skipped while the chain RPC is known to be
    // unreachable: the check is best-effort, and negotiation itself only signs
    // off-chain — a seller that can reach the chain still settles fine.
    if (this._isChainReachable && !this._isChainReachable()) {
      debugWarn(
        `[BuyerNegotiator] Chain RPC unreachable — skipping balance precheck for ${peer.peerId.slice(0, 12)}...`,
      );
    } else {
      try {
        const buyerAddr = this._identity.wallet.address;
        const balance = await this._depositsClient.getBuyerBalance(buyerAddr);
        const effectiveAvailable = balance.available + sameSellerReleasableReserve;
        const insufficientReason = effectiveAvailable <= 0n
          ? 'buyer deposits balance is zero'
          : requestedReserveAmount != null && effectiveAvailable < requestedReserveAmount
            ? `buyer available deposits ${effectiveAvailable} are below requested reserve ${requestedReserveAmount}`
            : null;
        if (insufficientReason !== null) {
          if (pendingSuperseded) {
            this._failedPriceMismatchReplacements.set(peer.peerId, {
              channelId: pendingSuperseded.channelId,
              requiredReserve: requestedReserveAmount ?? 0n,
              observedAvailable: balance.available,
            });
            await this._rollbackPendingSuperseded(peer.peerId, pendingSuperseded.channelId);
          }
          return returnPaymentRequired('insufficient_deposits', insufficientReason);
        }
        this._failedPriceMismatchReplacements.delete(peer.peerId);
      } catch (err) {
        debugWarn(`[BuyerNegotiator] Failed to check buyer balance: ${err instanceof Error ? err.message : err}`);
        this._onChainReadFailure?.();
      }
    }

    // Carry any deferred service attribution / usage into the superseded
    // channel at the SAME signed amount before sending the replacement
    // ReserveAuth so the seller adopts it before `_closeSupersededChannel`.
    if (pendingSuperseded && this._isLiveChannel(peer.peerId, pendingSuperseded.channelId)) {
      const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);
      await this._bpm.refreshDeferredAuthForSettlement?.(
        peer.peerId,
        pmux,
        pendingSuperseded.deposit > 0n ? { maxCumulative: pendingSuperseded.deposit } : {},
      );
    }

    // Re-buffer the PaymentRequired so _doNegotiatePayment can consume it
    if (buffered) {
      this._bufferedPaymentRequired.set(peer.peerId, buffered);
    } else if (bodyRequirements) {
      this._bufferedPaymentRequired.set(peer.peerId, bodyRequirements);
    }

    if (pendingSuperseded) {
      // Allow _doNegotiatePayment to run while keeping the superseded channel
      // ACTIVE in storage until replacement succeeds.
      this._lockedPeers.delete(peer.peerId);
    }

    debugLog(`[BuyerNegotiator] Got 402 from ${peer.peerId.slice(0, 12)}... — auto-negotiating payment`);
    try {
      await this._negotiatePayment(peer, conn, triggeringRoute, pendingSuperseded?.channelId);
      await this._finalizeSupersededChannel(peer.peerId, pendingSuperseded?.channelId);
      debugLog(`[BuyerNegotiator] Payment negotiated with ${peer.peerId.slice(0, 12)}...`);
      return { action: 'retry' };
    } catch (err) {
      this._lockedPeers.delete(peer.peerId);
      if (pendingSuperseded) {
        const landedOnChain = await this._rollbackPendingSuperseded(peer.peerId, pendingSuperseded.channelId);
        if (landedOnChain) {
          return { action: 'retry' };
        }
      }
      if (priceMismatchReplacement && err instanceof LockConfirmationError) {
        return returnNegotiationFailure(
          'replacement_channel_unconfirmed',
          'Replacement payment channel was not confirmed by the seller. Retry the request.',
          503,
        );
      }
      throw err;
    }
  }

  /**
   * The caller aborted a paid attempt after it was sent. The seller is not
   * told, so it may finish the generation and bill it. Record the most it can
   * honestly bill: the prompt plus the output the request allows or, without
   * an output limit, what had arrived. Unit-billed and video requests are
   * priced only on delivery.
   */
  estimateCostFromPartialResponse(
    peer: BuyerPeerView,
    request: { requestId: string; body: Uint8Array },
    partial: SerializedHttpResponse,
    service?: string,
  ): void {
    const billingEntry = this._bpm.getRequestBilling(request.requestId);
    const pricing = billingEntry?.tokenPricing
      ?? this._bpm.getSessionPricing(peer.peerId, service, billingEntry?.context.provider)
        ?? this._peerDefaultPricing(peer);
    if (partial.statusCode >= 400 || !pricing || billingEntry?.unitModel || billingEntry?.requestFacts?.kind === 'video') return;
    const outputTokens = Math.max(estimateTokensFromBytesSampled(partial.body), requestedMaxOutputTokens(request.body));
    const costUsdc = computeCostUsdc(estimateTokensFromBytesSampled(request.body), outputTokens, pricing);
    debugLog(
      `[BuyerNegotiator] ${peer.peerId.slice(0, 12)}... may bill up to ${costUsdc} for ${request.requestId.slice(0, 8)}, ` +
      `cut off after ${partial.body.length}b`,
    );
    this._bpm.recordDeliveredResponse(peer.peerId, request.requestId, { costUsdc, cutOff: true });
  }

  estimateCostFromResponse(
    peer: BuyerPeerView,
    response: SerializedHttpResponse,
    service?: string,
    requestId?: string,
    /** The body the request was sent with: a chat answer with no usage figure is priced by the same estimate the seller bills. */
    requestBody?: Uint8Array,
    /** Detected service API protocol for this request, kept on the delivered record even if request billing expires. */
    serviceApiProtocol?: string,
  ): void {
    // Post-response cost estimation feeds the next SpendingAuth. Token pricing
    // stays on computeCostUsdc; image unit billing is an optional surcharge.
    const billingEntry = requestId ? this._bpm.getRequestBilling(requestId) : undefined;
    const requestFacts = billingEntry?.requestFacts;
    // Prefer session pricing (from PaymentRequired negotiation, includes service-specific rates)
    // over peer-level defaults which may be different from the actual service pricing.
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
    let unitBilling: FinalUnitBillingDetails | null = null;
    if (unitModel && billingEntry && requestFacts) {
      try {
        unitBilling = computeFinalUnitBillingDetails(unitModel, billingEntry.context, response, requestFacts);
      } catch (err) {
        const observed = extractUnitResponseUsage(billingEntry.context.serviceApiProtocol, response, requestFacts);
        if (requestId) {
          this._bpm.recordObservedUnitUsage(requestId, observed.usage);
        }
        this._bpm.recordAndPersistTokens(
          peer.peerId,
          observed.tokenUsage.inputTokens,
          observed.tokenUsage.outputTokens,
        );
        debugWarn(
          `[BuyerNegotiator] Refusing payment authorization for unpriceable response from ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`,
        );
        return;
      }
    }
    if (unitBilling && requestId) {
      this._bpm.recordObservedUnitUsage(requestId, unitBilling.usage);
    }
    const usage = unitBilling?.tokenUsage
      ?? (requestBody ? usageForBilling(requestBody, response).usage : parseResponseUsage(response.body));
    const pricing = billingEntry?.tokenPricing
      ?? this._bpm.getSessionPricing(peer.peerId, service, billingEntry?.context.provider)
        ?? this._peerDefaultPricing(peer);
    const tokenPricingResult = pricing ? priceUsageUsdc(usage, pricing) : null;
    if (tokenPricingResult && !tokenPricingResult.valid) {
      debugWarn(
        `[BuyerNegotiator] Refusing to record delivered response with invalid/overflowing token usage pricing ` +
        `(${tokenPricingResult.reason}) for ${peer.peerId.slice(0, 12)}...`,
      );
      return;
    }
    const tokenCostUsdc = tokenPricingResult?.valid ? tokenPricingResult.costUsdc : 0n;
    const tokenPriced = tokenPricingResult?.valid ? tokenPricingResult.priced : false;
    const unitCostUsdc = unitBilling?.costUsdc ?? 0n;
    const costUsdc = tokenCostUsdc + unitCostUsdc;
    // A priced part keeps its own rounding allowance even when the buyer rounds it to zero.
    const unitPriced = unitBilling?.priced ?? false;
    if (costUsdc <= 0n && !pricing && !unitBilling) return;
    const pricedParts = tokenPriced || unitPriced
      ? {
        ...(tokenPriced ? { tokenUsdc: tokenCostUsdc } : {}),
        ...(unitPriced ? { unitUsdc: unitCostUsdc } : {}),
      }
      : undefined;
    // A completed response with observed usage (tokens or units) that validly
    // priced to 0n at the captured rates (e.g. cached-only tokens with explicit
    // cachedInputUsdPerMillion: 0) is a known zero-priced delivery, distinct
    // from an unpriceable or cut-off attempt.
    const hasObservedUsage = usage.inputTokens > 0
      || usage.cachedInputTokens > 0
      || usage.outputTokens > 0
      || unitBilling !== null;
    const pricedZero = costUsdc === 0n
      && !pricedParts
      && hasObservedUsage
      && (Boolean(tokenPricingResult?.valid) || Boolean(unitBilling));
    const resolvedProtocol = billingEntry?.context.serviceApiProtocol ?? serviceApiProtocol;

    // What the seller may charge for this response, with its NeedAuth or
    // through the buyer's own signing before a close. An error answer is not a
    // delivered response: nothing is owed for it, either way.
    if (requestId && response.statusCode < 400) this._bpm.recordDeliveredResponse(peer.peerId, requestId, {
      costUsdc,
      ...(pricedParts ? { pricedParts } : {}),
      ...(pricedZero ? { pricedZero: true } : {}),
      service,
      ...(resolvedProtocol ? { serviceApiProtocol: resolvedProtocol } : {}),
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

    debugLog(`[BuyerNegotiator] External SpendingAuth: channel=${payload.channelId.slice(0, 18)}... amount=${payload.cumulativeAmount}`);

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
      const externalChannel: StoredChannel = {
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
      };
      if (this._channelStore.commitAuthorization) {
        await this._channelStore.commitAuthorization(externalChannel);
      } else {
        this._channelStore.upsertChannel(externalChannel);
        await this._channelStore.flush?.();
      }
      this._bpm.adoptPersistedAuthorization(externalChannel);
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
    this._failedPriceMismatchReplacements.delete(peerId);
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
    this._supersededChannels.clear();
    this._failedPriceMismatchReplacements.clear();
  }

  private _peerDefaultPricing(peer: BuyerPeerView): ServicePricing | undefined {
    if (peer.defaultInputUsdPerMillion == null && peer.defaultOutputUsdPerMillion == null) {
      return undefined;
    }
    return peerDefaultRates(peer);
  }

  /**
   * Build the full pricing map from peer metadata (defaults + all per-service overrides).
   * This ensures the buyer knows pricing for every service the seller offers,
   * not just the one that triggered the 402.
   */
  private _buildPricingMap(peer: BuyerPeerView): SessionPricingMap | undefined {
    const defaults = peerDefaultRates(peer);
    const unitBilledSet = new Set<string>();
    if (peer.providerServiceApiProtocols) {
      for (const entry of Object.values(peer.providerServiceApiProtocols)) {
        for (const [serviceName, protocols] of Object.entries(entry.services ?? {})) {
          if (protocols.some((proto) => isUnitBilledProtocol(proto))) {
            unitBilledSet.add(serviceName);
          }
        }
      }
    }
    if (peer.providerServiceUnitBillingModels) {
      for (const entry of Object.values(peer.providerServiceUnitBillingModels)) {
        for (const serviceName of Object.keys(entry.services ?? {})) {
          unitBilledSet.add(serviceName);
        }
      }
    }
    if (
      peer.defaultInputUsdPerMillion == null
      && peer.defaultOutputUsdPerMillion == null
      && !peer.providerPricing
      && unitBilledSet.size === 0
    ) {
      return undefined;
    }

    const { services, providerDefaults, providerServices } = buildProviderPricingMaps(peer.providerPricing);

    return {
      defaults,
      services,
      ...(Object.keys(providerDefaults).length > 0 ? { providerDefaults } : {}),
      ...(Object.keys(providerServices).length > 0 ? { providerServices } : {}),
      ...(unitBilledSet.size > 0 ? { unitBilledServices: [...unitBilledSet] } : {}),
    };
  }

  private async _negotiatePayment(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    triggeringRoute?: TriggeringRoute,
    supersededChannelId?: string,
  ): Promise<void> {
    // Per-peer mutex: if another request is already negotiating, wait for it
    const existing = this._negotiationLocks.get(peer.peerId);
    if (existing) {
      await existing;
      return;
    }

    const negotiation = this._doNegotiatePayment(peer, conn, triggeringRoute, supersededChannelId);
    this._negotiationLocks.set(peer.peerId, negotiation);
    try {
      await negotiation;
    } finally {
      this._negotiationLocks.delete(peer.peerId);
    }
  }

  private async _doNegotiatePayment(
    peer: BuyerPeerView,
    conn: BuyerConnection,
    triggeringRoute?: TriggeringRoute,
    supersededChannelId?: string,
  ): Promise<void> {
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
    let minBudgetPerRequest: bigint;
    try {
      minBudgetPerRequest = BigInt(requirements.minBudgetPerRequest);
    } catch {
      throw peerFault(
        `Invalid minBudgetPerRequest from seller ${peer.peerId.slice(0, 12)}...: "${requirements.minBudgetPerRequest}"`,
        'peer-protocol-violation',
      );
    }
    if (minBudgetPerRequest < 0n) {
      throw peerFault(
        `Negative minBudgetPerRequest from seller ${peer.peerId.slice(0, 12)}...: "${requirements.minBudgetPerRequest}"`,
        'peer-protocol-violation',
      );
    }
    if (minBudgetPerRequest > this._bpm.maxPerRequestUsdc) {
      throw buyerFault(
        `Seller ${peer.peerId.slice(0, 12)}... minBudgetPerRequest=${minBudgetPerRequest} exceeds buyer maxPerRequestUsdc=${this._bpm.maxPerRequestUsdc}`,
        'buyer-budget-too-low',
      );
    }

    // Validate any live token rates advertised in PaymentRequired before accepting.
    if (
      (requirements.inputUsdPerMillion !== undefined && !isValidTokenRate(requirements.inputUsdPerMillion))
      || (requirements.outputUsdPerMillion !== undefined && !isValidTokenRate(requirements.outputUsdPerMillion))
      || (requirements.cachedInputUsdPerMillion !== undefined && !isValidTokenRate(requirements.cachedInputUsdPerMillion))
    ) {
      throw peerFault(
        `Invalid token pricing in PaymentRequired from seller ${peer.peerId.slice(0, 12)}...`,
        'peer-protocol-violation',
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

    const { pricing, pricingMap } = this._resolveNegotiatedPricing(peer, requirements, triggeringRoute);

    try {
      await this._bpm.authorizeSpending(
        peer.peerId,
        pmux,
        minBudgetPerRequest,
        amount,
        pricing,
        pricingMap,
        peer.metadata,
      );
      debugLog(`[BuyerNegotiator] SpendingAuth sent to seller ${peer.peerId.slice(0, 12)}..., waiting for AuthAck...`);

      await this._waitForLockConfirmation(peer.peerId, { requestedReserve: amount, minBudgetPerRequest });
      debugLog(`[BuyerNegotiator] AuthAck received from seller ${peer.peerId.slice(0, 12)}...`);
      if (supersededChannelId) {
        await this._completeReplacementNegotiation(peer.peerId, supersededChannelId);
      } else {
        this._lockedPeers.add(peer.peerId);
      }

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

  /**
   * Resolve session pricing and any downward 402 live token quote against the
   * latest accepted metadata snapshot (preferring BPM's installed announced map
   * whenever the incoming peer view carries an older timestamp).
   */
  private _resolveNegotiatedPricing(
    peer: BuyerPeerView,
    requirements: PaymentRequiredPayload,
    triggeringRoute?: TriggeringRoute,
  ): { pricing: ServicePricing | undefined; pricingMap: SessionPricingMap | undefined } {
    const incomingTimestamp = metadataTimestampOf(peer.metadata);
    const acceptedAnnounced = this._bpm.getAcceptedAnnouncedPricing?.(peer.peerId, incomingTimestamp) ?? null;
    const pricingMap = acceptedAnnounced?.pricingMap ?? this._buildPricingMap(peer);
    const effectiveTimestamp = acceptedAnnounced ? acceptedAnnounced.metadataTimestamp : incomingTimestamp;

    // Extract pricing from seller's PaymentRequired or peer metadata.
    // A live 402 token quote is accepted only when every quoted component is at
    // or below the route's announced rate (equal or downward); upward token
    // reprices wait for discovery metadata refresh, same as unit-billed services.
    const hasLive402Quote = requirements.inputUsdPerMillion != null
      || requirements.outputUsdPerMillion != null
      || requirements.cachedInputUsdPerMillion != null;
    if (!hasLive402Quote) {
      return {
        pricing: acceptedAnnounced?.pricingMap.defaults ?? this._peerDefaultPricing(peer),
        pricingMap,
      };
    }

    const announcedForRoute = pricingMap && triggeringRoute?.service
      ? announcedPricingFor(pricingMap, triggeringRoute.provider, triggeringRoute.service)
      : pricingMap?.defaults ?? null;
    const resolveQuotePricing = (base: ServicePricing | null): ServicePricing => {
      const input = requirements.inputUsdPerMillion ?? base?.inputUsdPerMillion ?? peer.defaultInputUsdPerMillion ?? 0;
      const output = requirements.outputUsdPerMillion ?? base?.outputUsdPerMillion ?? peer.defaultOutputUsdPerMillion ?? 0;
      let cached = requirements.cachedInputUsdPerMillion;
      if (cached === undefined) {
        const announcedCached = base?.cachedInputUsdPerMillion;
        if (requirements.inputUsdPerMillion !== undefined) {
          if (announcedCached !== undefined) cached = Math.min(input, announcedCached);
        } else {
          cached = base ? announcedCached : peer.defaultCachedInputUsdPerMillion;
        }
      }
      return {
        inputUsdPerMillion: input,
        outputUsdPerMillion: output,
        ...(cached !== undefined ? { cachedInputUsdPerMillion: cached } : {}),
      };
    };

    const quotePricing = resolveQuotePricing(announcedForRoute);
    if (!pricingMap) {
      return { pricing: quotePricing, pricingMap };
    }
    if (!triggeringRoute?.service || !announcedForRoute) {
      if (isPricingWithinCeiling(quotePricing, pricingMap.defaults)) {
        return { pricing: quotePricing, pricingMap };
      }
      debugWarn(
        `[BuyerNegotiator] Ignoring live 402 token quote above announced defaults for ${peer.peerId.slice(0, 12)}...; ` +
        `keeping announced defaults until discovery metadata refreshes`,
      );
      return { pricing: pricingMap.defaults, pricingMap };
    }
    if (!isPricingWithinCeiling(quotePricing, announcedForRoute)) {
      debugWarn(
        `[BuyerNegotiator] Ignoring live 402 token quote above announced pricing for ${triggeringRoute.service} on ` +
        `${peer.peerId.slice(0, 12)}...; keeping announced rate until discovery metadata refreshes`,
      );
      return { pricing: pricingMap.defaults, pricingMap };
    }
    if (sameEffectiveServicePricing(quotePricing, announcedForRoute)) {
      return { pricing: pricingMap.defaults, pricingMap };
    }
    const liveQuote: LiveTokenQuoteBinding = {
      ...(triggeringRoute.provider ? { provider: triggeringRoute.provider } : {}),
      service: triggeringRoute.service,
      pricing: quotePricing,
      metadataTimestamp: effectiveTimestamp,
      announcedSnapshot: { ...announcedForRoute },
    };
    return { pricing: quotePricing, pricingMap: { ...pricingMap, liveQuote } };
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
    inFlightRequests = 1,
  ): Promise<SessionRecoveryResult> {
    if (!session) {
      return { outcome: 'replace' };
    }

    if (!this._channelsClient) {
      this._clearChannelSupersededFloor(session.sessionId);
      this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
      return { outcome: 'replace' };
    }

    let onChain = await this._getOnChainSessionState(session.sessionId);
    if (onChain === null) {
      return { outcome: 'replace' };
    }
    this._assertLiveChannel(peer.peerId, session.sessionId);

    if (!onChain.exists) {
      if (this._bpm.canReplayReserveAuth(peer.peerId)) {
        const supersededBefore = this._getSupersededChannel(peer.peerId);
        const isPendingReplacement = supersededBefore != null
          && supersededBefore.channelId.toLowerCase() !== session.sessionId.toLowerCase();
        // The seller's reserve() locks the replayed ceiling from the buyer's
        // deposits. Without enough there it reverts, no AuthAck comes, and the
        // request would wait out the lock timeout instead of answering 402.
        const releasableReserve = await this._readSupersededReleasableReserve(peer.peerId);
        const cannotCover = await this._depositsCannotCover(this._bpm.replayReserveAmount(peer.peerId), releasableReserve);
        // A parallel request may have replaced the channel during the read.
        this._assertLiveChannel(peer.peerId, session.sessionId);
        if (cannotCover) {
          // A pending reserve can mine between the initial channel read and the
          // balance check, dropping available balance below the replay ceiling.
          // Recheck on-chain before assuming the reserve did not land.
          const rechecked = await this._getOnChainSessionState(session.sessionId);
          this._assertLiveChannel(peer.peerId, session.sessionId);
          if (rechecked !== null && rechecked.exists) {
            onChain = rechecked;
          } else {
            const cannotLand = rechecked !== null
              && (this._bpm.isLockRejected(peer.peerId) || reserveCanNeverLand(session, Math.floor(Date.now() / 1000)));
            if ((isPendingReplacement || session.reserveAuthPending === true) && !cannotLand) {
              // Skip replay while available balance is low, keeping the pending
              // reserve recoverable until there is positive evidence its
              // ReserveAuth cannot land on-chain. Return insufficient_deposits
              // once the recheck confirms it is still missing on-chain so callers
              // receive a 402 funding prompt instead of retrying a 503.
              return {
                outcome: 'unconfirmed',
                reason: rechecked === null ? 'rpc_unavailable' : 'insufficient_deposits',
              };
            }
            this._clearChannelSupersededFloor(session.sessionId);
            this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
            return this._restoreUnderlyingSuperseded(peer.peerId, session.sessionId, releasableReserve);
          }
        } else {
          const pmux = this.getOrCreatePaymentMux(peer.peerId, conn);
          await this._bpm.resendReserveAuth(peer.peerId, pmux);
          await this._waitForLockConfirmation(peer.peerId, {
            minBudgetPerRequest: minBudgetPerRequest ?? undefined,
          });
          this._lockedPeers.add(peer.peerId);
          return { outcome: 'recovered' };
        }
      } else {
        const releasableReserve = await this._readSupersededReleasableReserve(peer.peerId);
        this._assertLiveChannel(peer.peerId, session.sessionId);
        this._clearChannelSupersededFloor(session.sessionId);
        this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
        return this._restoreUnderlyingSuperseded(peer.peerId, session.sessionId, releasableReserve);
      }
    }

    if (this._retireIfNotOpenOnChain(peer.peerId, onChain)) {
      if (closedOnChain(onChain) === null) {
        const releasableReserve = await this._readSupersededReleasableReserve(peer.peerId);
        return this._restoreUnderlyingSuperseded(peer.peerId, session.sessionId, releasableReserve);
      }
      return { outcome: 'replace' };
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
        return { outcome: 'recovered' };
      }
      const resendable = deposit <= 0n || signedCumulative <= deposit;
      const resent = this._resentForTarget.get(peer.peerId);
      if (resendable && resent?.target === targetCumulative && Date.now() - resent.at < RESEND_SETTLE_MS) {
        // Parallel requests parked on the same spend get the same target at
        // once: the resend for it is already on its way, so retry instead of
        // reading their 402s as the seller refusing it.
        return { outcome: 'recovered' };
      }
      if (!resendable || resent?.target === targetCumulative) {
        // The resend did not reach the seller either (or could not be
        // accepted). Close the channel cooperatively so its reserve is
        // released before a replacement is funded; never forget a channel
        // that is still active on-chain.
        this._resentForTarget.delete(peer.peerId);
        try {
          const result = await this.requestChannelClose(
            peer.peerId,
            conn,
            deposit > 0n ? { maxCumulative: deposit } : {},
          );
          if (result.status !== 'closed') {
            debugWarn(
              `[BuyerNegotiator] Seller ${peer.peerId.slice(0, 12)}... keeps asking for ${targetCumulative} ` +
              `and declined to close the channel (${result.code ?? 'unknown'})`,
            );
          }
        } catch (err) {
          debugWarn(
            `[BuyerNegotiator] Could not close stuck channel with ${peer.peerId.slice(0, 12)}...: ` +
            `${err instanceof Error ? err.message : err}`,
          );
        }
        return { outcome: 'replace' };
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
        inFlightRequests,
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
        const coveredAfterPriceMismatchStrip = this._bpm.isCatchUpCoveredAfterPriceMismatchStrip(
          peer.peerId,
          targetCumulative,
        );
        if (coveredAfterPriceMismatchStrip) {
          // Stripped price-mismatch excess already covers the catch-up target.
          // Do not request a cooperative close: a real seller rejects close
          // requests with `pending_auth` whenever spent > accepted. Persist the
          // local-only superseded floor while keeping the old channel ACTIVE in
          // storage; only mark it GHOST once the replacement channel succeeds,
          // so failed replacements never hide an on-chain active reserve.
          const { committedFloor, releasableReserve } = replacementReserve(
            deposit,
            onChain.channel.settled,
            cumulativeAfter,
          );
          const superseded: SupersededChannelInfo = { channelId: session.sessionId, committedFloor };
          await this._persistSupersededChannel(superseded);
          this._assertLiveChannel(peer.peerId, session.sessionId);
          if (this._bpm.getHighestSignedAmount(session) > cumulativeAfter) {
            // A parallel NeedAuth signature advanced the channel while persisting:
            // clear the tentative floor and abort replacement instead of using a
            // stale committedFloor.
            this._clearChannelSupersededFloor(session.sessionId);
            await this._channelStore?.flush?.();
            this._assertLiveChannel(peer.peerId, session.sessionId);
          } else {
            this._supersededChannels.set(peer.peerId, superseded);
            const priceMismatch: PendingPriceMismatchReplacement = {
              channelId: session.sessionId,
              committedFloor,
              releasableReserve,
              deposit,
            };
            debugWarn(
              `[BuyerNegotiator] Stripped price-mismatch excess covers catch-up target for ` +
              `${peer.peerId.slice(0, 12)}... (cumulative=${cumulativeAfter}, releasable=${releasableReserve}); keeping channel active until replacement succeeds`,
            );
            return {
              outcome: 'replace',
              priceMismatch,
            };
          }
        } else {
          // extendCurrentSpendingAuth was a no-op — the overdraft window and reserve ceiling
          // are both wedged. Clear any stale supersededCommittedFloor left on this row by an
          // earlier aborted mismatch attempt and retire the session so the caller negotiates
          // a fresh channel instead of spinning in an infinite 402 retry loop.
          this._clearChannelSupersededFloor(session.sessionId);
          debugWarn(
            `[BuyerNegotiator] extendCurrentSpendingAuth made no progress for ${peer.peerId.slice(0, 12)}... ` +
            `(cumulative=${cumulativeAfter}); retiring session`,
          );
          this._bpm.retireSession(peer.peerId, CHANNEL_STATUS.GHOST);
          await this._channelStore?.flush?.();
          this._forgetSellerSession(peer.peerId);
          return { outcome: 'replace' };
        }
      }
    } else if (!recoveredBeforeTopUp) {
      await this._bpm.resendCurrentSpendingAuth(peer.peerId, pmux);
    }
    await this._waitForLockConfirmation(peer.peerId, {
      minBudgetPerRequest: minBudgetPerRequest ?? undefined,
    });
    this._lockedPeers.add(peer.peerId);
    return { outcome: 'recovered' };
  }

  /** Rebuild pending same-seller superseded-channel links from persisted store rows on startup. */
  private _hydrateSupersededChannels(): void {
    if (!this._channelStore?.getAllChannelsByBuyer) return;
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
    for (const [peerId, peerChannels] of byPeer) {
      peerChannels.sort((a, b) => (b.createdAt - a.createdAt) || (b.updatedAt - a.updatedAt));
      let hasPendingReplacementAbove = false;
      for (const channel of peerChannels) {
        if (channel.supersededCommittedFloor != null) {
          if (hasPendingReplacementAbove) {
            const info = readSupersededChannel(channel);
            if (info) this._supersededChannels.set(peerId, info);
          }
          break;
        }
        if (
          channel.status === CHANNEL_STATUS.SETTLED
          || channel.status === CHANNEL_STATUS.TIMEOUT
          || (channel.status === CHANNEL_STATUS.ACTIVE && channel.reserveAuthPending !== true)
        ) {
          break;
        }
        if (channel.status === CHANNEL_STATUS.ACTIVE && channel.reserveAuthPending === true) {
          hasPendingReplacementAbove = true;
        }
      }
    }
  }

  /** Return the pending superseded channel for `peerId`, falling back to latest store lookup for custom stores. */
  private _getSupersededChannel(peerId: string): SupersededChannelInfo | undefined {
    const cached = this._supersededChannels.get(peerId);
    if (cached) return cached;
    if (!this._channelStore?.getLatestChannelByPeerAndBuyer) return undefined;
    const latest = this._channelStore.getLatestChannelByPeerAndBuyer(
      peerId,
      CHANNEL_ROLE.BUYER,
      this._identity.wallet.address,
    );
    const info = readSupersededChannel(latest);
    if (!info) return undefined;
    this._supersededChannels.set(peerId, info);
    return info;
  }

  private _hasSupersededChannel(peerId: string): boolean {
    return this._getSupersededChannel(peerId) !== undefined;
  }

  /** Persist `{ channelId, committedFloor }` locally BEFORE ghosting the old channel. */
  private async _persistSupersededChannel(info: SupersededChannelInfo): Promise<void> {
    if (!this._channelStore?.getChannel) return;
    const stored = this._channelStore.getChannel(info.channelId);
    if (!stored || stored.status !== CHANNEL_STATUS.ACTIVE) return;
    this._channelStore.upsertChannel({
      ...stored,
      supersededCommittedFloor: info.committedFloor.toString(),
      updatedAt: Date.now(),
    });
    await this._channelStore.flush?.();
  }

  /** Clear any persisted `supersededCommittedFloor` on `stored` without flushing; returns true when written. */
  private _clearStoredSupersededFloor(stored: StoredChannel | null | undefined): boolean {
    if (!stored || stored.supersededCommittedFloor == null || !this._channelStore) return false;
    this._channelStore.upsertChannel({
      ...stored,
      supersededCommittedFloor: null,
      updatedAt: Date.now(),
    });
    return true;
  }

  /** Clear any stale `supersededCommittedFloor` on a channel row before a non-mismatch ghost retirement. */
  private _clearChannelSupersededFloor(channelId: string): void {
    this._clearStoredSupersededFloor(this._channelStore?.getChannel?.(channelId));
  }

  private _restoreUnderlyingSuperseded(
    peerId: string,
    retiredSessionId: string,
    releasableReserve: bigint,
  ): SessionRecoveryResult {
    const underlying = this._getSupersededChannel(peerId);
    if (underlying && underlying.channelId !== retiredSessionId) {
      const oldRow = this._channelStore?.getChannel?.(underlying.channelId);
      if (oldRow && oldRow.status === CHANNEL_STATUS.ACTIVE) {
        this._bpm.adoptPersistedAuthorization(oldRow);
        return {
          outcome: 'replace',
          priceMismatch: {
            channelId: underlying.channelId,
            committedFloor: underlying.committedFloor,
            releasableReserve,
            deposit: safeBigInt(oldRow.confirmedReserveAmount ?? oldRow.reserveMaxAmount ?? '0') ?? 0n,
          },
        };
      }
    }
    return { outcome: 'replace' };
  }

  /**
   * Finalize a superseded channel after its replacement succeeded: mark the old
   * channel `GHOST` (only when a newer channel replaced it) and clear its
   * persisted `supersededCommittedFloor`.
   */
  private async _finalizeSupersededChannel(peerId: string, explicitOldChannelId?: string): Promise<void> {
    const info = this._supersededChannels.get(peerId);
    const oldChannelId = explicitOldChannelId ?? info?.channelId;
    this._supersededChannels.delete(peerId);
    this._failedPriceMismatchReplacements.delete(peerId);
    if (!this._channelStore || !oldChannelId) {
      await this._clearSupersededChannel(peerId);
      return;
    }
    const currentActive = this._bpm.getActiveSession(peerId);
    const replacedByNewer = currentActive != null
      && currentActive.sessionId.toLowerCase() !== oldChannelId.toLowerCase();
    const stored = this._channelStore.getChannel?.(oldChannelId) ?? null;
    if (!stored) return;
    let changed = false;
    if (replacedByNewer && stored.status === CHANNEL_STATUS.ACTIVE) {
      this._channelStore.upsertChannel({
        ...stored,
        status: CHANNEL_STATUS.GHOST,
        supersededCommittedFloor: null,
        updatedAt: Date.now(),
      });
      changed = true;
    } else if (this._clearStoredSupersededFloor(stored)) {
      changed = true;
    }
    if (changed) {
      await this._channelStore.flush?.();
    }
  }

  /**
   * Shared completion step once a replacement channel is confirmed on-chain or
   * via AuthAck: finalize the superseded channel, clear per-session negotiator
   * tracking, and lock the peer on the replacement.
   */
  private async _completeReplacementNegotiation(peerId: string, supersededChannelId?: string): Promise<void> {
    await this._finalizeSupersededChannel(peerId, supersededChannelId);
    this._firstRequestSent.delete(peerId);
    this._lastResponseCost.delete(peerId);
    this._resentForTarget.delete(peerId);
    this._lockedPeers.add(peerId);
  }

  private async _finishRecoveredReplacement(peerId: string): Promise<void> {
    if (this._supersededChannels.has(peerId)) {
      await this._completeReplacementNegotiation(peerId);
    } else {
      await this._finalizeSupersededChannel(peerId);
    }
  }

  /**
   * Roll back an unsuccessful price-mismatch replacement so the old channel
   * stays recoverable in storage and in memory when still active on-chain, and
   * any replacement row that was explicitly rejected or can no longer land
   * on-chain is retired. Returns `true` if an on-chain read proves the
   * replacement channel actually landed on-chain despite a lost ack.
   */
  private async _rollbackPendingSuperseded(peerId: string, oldChannelId: string): Promise<boolean> {
    const active = this._bpm.getActiveSession(peerId);
    const hasReplacementRow = active != null
      && active.sessionId.toLowerCase() !== oldChannelId.toLowerCase();
    if (hasReplacementRow) {
      const onChainNew = await this._getOnChainSessionState(active.sessionId);
      if (!this._isLiveChannel(peerId, active.sessionId)) {
        return false;
      }
      if (onChainNew !== null && onChainNew.status === CHANNEL_STATUS.ACTIVE) {
        await this._bpm.reconcileReserveAmount(peerId, onChainNew.channel.deposit);
        if (!this._isLiveChannel(peerId, active.sessionId)) {
          return false;
        }
        await this._completeReplacementNegotiation(peerId, oldChannelId);
        return true;
      }
      if (onChainNew !== null && closedOnChain(onChainNew) !== null) {
        await this._finalizeSupersededChannel(peerId, oldChannelId);
        this._retireIfNotOpenOnChain(peerId, onChainNew);
        await this._channelStore?.flush?.();
        return false;
      }
      if (onChainNew === null && this._channelsClient) {
        // Chain read failed: do not retire the pending replacement or clear the
        // superseded floor until an on-chain check confirms whether it landed.
        return false;
      }
      const canRetireReplacement = !this._channelsClient
        || this._bpm.isLockRejected(peerId)
        || reserveCanNeverLand(active, Math.floor(Date.now() / 1000));
      if (!canRetireReplacement) {
        // Lock wait timed out while the replacement reserve transaction may
        // still mine on-chain: keep the pending replacement row and the old
        // row's superseded floor intact so recovery finalizes it if it lands.
        return false;
      }
      this._clearChannelSupersededFloor(active.sessionId);
      this._bpm.retireSession(peerId, CHANNEL_STATUS.GHOST);
      const onChainOld = await this._getOnChainSessionState(oldChannelId);
      const oldClosure = onChainOld !== null ? closedOnChain(onChainOld) : null;
      if (onChainOld !== null && (!onChainOld.exists || oldClosure !== null)) {
        this._supersededChannels.delete(peerId);
        const storedOld = this._channelStore?.getChannel?.(oldChannelId) ?? null;
        if (storedOld) {
          this._channelStore?.upsertChannel({
            ...storedOld,
            status: oldClosure ? oldClosure.status : CHANNEL_STATUS.GHOST,
            ...(oldClosure ? { authMax: oldClosure.settledAmount.toString() } : {}),
            supersededCommittedFloor: null,
            updatedAt: Date.now(),
          });
        }
        await this._channelStore?.flush?.();
        return false;
      }
    }
    this._supersededChannels.delete(peerId);
    this._clearChannelSupersededFloor(oldChannelId);
    await this._channelStore?.flush?.();
    if (hasReplacementRow) {
      const oldRow = this._channelStore?.getChannel?.(oldChannelId) ?? null;
      if (oldRow && oldRow.status === CHANNEL_STATUS.ACTIVE) {
        this._bpm.adoptPersistedAuthorization(oldRow);
      }
    }
    return false;
  }

  /** Clear a seller's superseded-channel link in memory and in the local store. */
  private async _clearSupersededChannel(peerId: string): Promise<void> {
    const info = this._supersededChannels.get(peerId);
    this._supersededChannels.delete(peerId);
    if (!this._channelStore) return;
    const stored = info
      ? this._channelStore.getChannel?.(info.channelId) ?? null
      : this._channelStore.getLatestChannelByPeerAndBuyer?.(
        peerId,
        CHANNEL_ROLE.BUYER,
        this._identity.wallet.address,
      ) ?? null;
    if (this._clearStoredSupersededFloor(stored)) {
      await this._channelStore.flush?.();
    }
  }

  /**
   * Read the on-chain releasable reserve of a same-seller superseded channel
   * waiting on a retried replacement. Clears the entry once closed on-chain so
   * funds already returned to `available` are never double-counted.
   */
  private async _readSupersededReleasableReserve(peerId: string): Promise<bigint> {
    const info = this._getSupersededChannel(peerId);
    if (!info) return 0n;
    const onChain = await this._getOnChainSessionState(info.channelId);
    if (onChain === null) return 0n;
    const closure = closedOnChain(onChain);
    if (closure !== null) {
      this._supersededChannels.delete(peerId);
      const stored = this._channelStore?.getChannel?.(info.channelId) ?? null;
      if (stored) {
        this._channelStore?.upsertChannel({
          ...stored,
          status: closure.status,
          authMax: closure.settledAmount.toString(),
          settledAmount: closure.settledAmount.toString(),
          ...(closure.status === CHANNEL_STATUS.SETTLED ? { settledAt: Date.now() } : {}),
          supersededCommittedFloor: null,
          updatedAt: Date.now(),
        });
        await this._channelStore?.flush?.();
      }
      return 0n;
    }
    if (!onChain.exists || onChain.status !== CHANNEL_STATUS.ACTIVE) {
      await this._clearSupersededChannel(peerId);
      return 0n;
    }
    return replacementReserve(
      onChain.channel.deposit,
      onChain.channel.settled,
      info.committedFloor,
    ).releasableReserve;
  }

  /**
   * Whether the buyer's available deposits (plus any same-seller releasable
   * reserve) are known to be below `amount`. Best-effort like the pre-negotiation
   * balance check: an unreachable chain or a failed read answers false, leaving
   * the seller to decide.
   */
  private async _depositsCannotCover(amount: bigint, releasableReserve = 0n): Promise<boolean> {
    if (!this._depositsClient || (this._isChainReachable && !this._isChainReachable())) return false;
    try {
      const balance = await this._depositsClient.getBuyerBalance(this._identity.wallet.address);
      const effectiveAvailable = balance.available + releasableReserve;
      return effectiveAvailable <= 0n || effectiveAvailable < amount;
    } catch (err) {
      debugWarn(`[BuyerNegotiator] Failed to check buyer balance before replaying a reserve: ${err instanceof Error ? err.message : err}`);
      this._onChainReadFailure?.();
      return false;
    }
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
    if (onChain.status === CHANNEL_STATUS.ACTIVE) {
      return false;
    }
    const closure = closedOnChain(onChain);
    if (closure) {
      this._bpm.retireSession(peerId, closure.status, closure.settledAmount);
    } else {
      const active = this._bpm.getActiveSession(peerId);
      if (active) this._clearChannelSupersededFloor(active.sessionId);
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

  private async _waitForLockConfirmation(
    sellerPeerId: string,
    ctx?: { requestedReserve?: bigint; minBudgetPerRequest?: bigint },
  ): Promise<void> {
    const pollIntervalMs = 200;
    const timeoutMs = 30_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (this._bpm.isLockConfirmed(sellerPeerId)) return;
      if (this._bpm.isLockRejected(sellerPeerId)) {
        throw new LockConfirmationError(
          `Lock rejected by seller ${sellerPeerId.slice(0, 12)}...${this._buildLockFailureHint(ctx)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new LockConfirmationError(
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
