import { dataServiceRoute, isDataProviderResponse, nativeVideoDelivered, nativeVideoRoute, requestService } from '@antseed/api-adapter';
import {
  ANTSEED_FAULT_ATTRIBUTION_HEADER,
  ANTSEED_STREAMING_RESPONSE_HEADER,
  ANTSEED_SPENDING_AUTH_HEADER,
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
  type SerializedHttpResponseChunk,
} from '@antseed/protocol/http';
import type { PeerId } from '@antseed/protocol/peer-id';
import type { BuyerPeerView } from './interfaces.js';
import type { BuyerConnection } from './interfaces.js';
import type { ProxyMux } from './proxy-mux.js';
import { PaymentMux } from './payment-mux.js';
import { ConnectionState } from '@antseed/protocol/connection-state';
import type { BuyerPaymentNegotiator, SelectedBillingRoute } from './buyer-payment-negotiator.js';
import { debugLog, debugWarn } from './debug.js';
import type { VerificationMux } from './verification-mux.js';
import type { ResponseAuthSink } from './interfaces.js';
import type { ResponseAuthSampler } from './interfaces.js';
import type { BuyerFreeUsageManager } from './buyer-free-usage-manager.js';
import { verifyResponseAuth, createStreamingResponseHash } from './response-auth.js';
import { encodeHttpRequest, encodeHttpResponse } from '@antseed/protocol/request-codec';
import { isFreeUnitBillingModel } from '@antseed/protocol/billing';
import { isServiceHealthFailing, providerServiceHealthFor } from '@antseed/protocol/peer-metadata';
import { findRoutingService, routingProtocolForPath, routingWireProtocol } from '@antseed/protocol/routing';
import { isFreeServicePricing, isUnitBilledProtocol, isZeroTokenPricing } from './unit-billing.js';
import { isDataOnlyService, isDataServiceProtocol, isNativeVideoProtocol, type ServiceApiProtocol } from '@antseed/protocol/service-api';
import {
  detectRequestServiceApiProtocol,
  extractRequestBodyFields,
  selectTargetProtocolForRequest,
} from '@antseed/api-adapter';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol/messages';
import { buyerFault, peerFault } from './errors.js';
import { adaptPeerFaultErrorResponse } from './peer-error-response.js';

export interface RequestStreamResponseMetadata {
  streaming: boolean;
}

export interface RequestStreamCallbacks {
  onResponseStart?: (
    response: SerializedHttpResponse,
    metadata: RequestStreamResponseMetadata,
  ) => void;
  onResponseChunk?: (chunk: SerializedHttpResponseChunk) => void | Promise<void>;
}

/** On an accepted video create: the job's price in USDC base units, charged when the video is delivered. Set by the buyer only. */
export const VIDEO_PRICE_HEADER = 'x-antseed-video-price-usdc';

/**
 * On a video retrieve answer: the buyer has retired the job (it failed, the
 * seller no longer has it, or the buyer has no record of it), so it can never
 * be delivered or charged. Set by the buyer only.
 */
export const VIDEO_JOB_RETIRED_HEADER = 'x-antseed-video-job-retired';

/**
 * On a video retrieve answer: `1` when the buyer accepted the streamed file
 * as the finished video (readable, close enough to the requested duration)
 * and recorded its delivery. A stream without it was not a delivery.
 * `unrecorded` when the file is fine but the buyer could not yet save that
 * the job is done: not reported as a delivery, but the job is not given up
 * and may be downloaded again. Set by the buyer only.
 */
export const VIDEO_DELIVERED_HEADER = 'x-antseed-video-delivered';
export const VIDEO_DELIVERY_UNRECORDED = 'unrecorded';

/** Headers only the buyer may set: a seller's copy (in any letter case) is dropped from its responses. */
const BUYER_ONLY_RESPONSE_HEADERS: ReadonlySet<string> = new Set([ANTSEED_FAULT_ATTRIBUTION_HEADER, VIDEO_PRICE_HEADER, VIDEO_JOB_RETIRED_HEADER, VIDEO_DELIVERED_HEADER]);

export interface RequestExecutionOptions {
  /**
   * Ends the request. Aborted with the default reason, the caller gave the request up, and the seller may still
   * bill it up to what it allows. Aborted with any other reason (a timeout), the caller gave up on the seller.
   */
  signal?: AbortSignal;
  /** Skip payment/free-usage machinery for internal control-plane requests. */
  controlPlane?: boolean;
  /** Present peer failures as coming from an explicitly pinned route. */
  pinned?: boolean;
  /** Persist exact signed request/response preimages for portable verifier evidence. */
  captureResponseAuthPreimages?: boolean;
  /** Refuse a video create priced above this many USDC base units (the caller's remaining budget). */
  maxVideoCostUsdc?: bigint;
  /**
   * Send only on the connection with this session hash: the one a seller's TEE attestation was
   * bound to. A request that would go out on any other connection is refused before sending.
   */
  channelBinding?: string;
  /**
   * Called right before each attempt goes out, with the time to measure the seller's answer from,
   * so a 402 and the channel it opens are not timed. Null when the seller's opening reserve is not
   * confirmed yet (so the seller may hold the attempt while it mines) or when reading that state
   * throws. If a 402 negotiation returns an answer without retrying, there is no further call.
   */
  onSellerStart?: (startedAt: number | null) => void;
  /**
   * Called when the seller's answer was a 402 the buyer is about to negotiate (sign, reserve and
   * wait for it), before the retry and its onSellerStart. A callback that aborts the request or
   * throws stops it before anything is negotiated.
   */
  onPaymentWait?: () => void;
}

export interface BuyerRequestHandlerConfig {
  requestTimeoutMs?: number;
  maxStreamBufferBytes?: number;
  maxStreamDurationMs?: number;
  responseAuthTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_STREAM_DURATION_MS = 30 * 60_000;
const DEFAULT_RESPONSE_AUTH_GRACE_MS = 30_000;

export interface BuyerRequestHandlerDeps {
  localPeerId: PeerId;
  negotiator: BuyerPaymentNegotiator | null;
  freeUsageManager?: BuyerFreeUsageManager | null;
  verificationStorage: ResponseAuthSink | null;
  verificationSampler: ResponseAuthSampler | null;
  getConnection: (peer: BuyerPeerView) => Promise<BuyerConnection>;
  getMux: (peerId: PeerId, conn: BuyerConnection) => ProxyMux;
  getVerificationMux: (peerId: PeerId, conn: BuyerConnection) => VerificationMux;
  registerPaymentMux: (peerId: PeerId, mux: PaymentMux) => void;
  /**
   * Value for the `x-antseed-free-tier-delegations` header: stakers' signed
   * consent to count their stake for this buyer on sellers' staked free tiers.
   */
  freeTierDelegationsHeader?: () => string | null;
}

export const FREE_TIER_DELEGATIONS_HEADER = 'x-antseed-free-tier-delegations';
/** Set to `covered` by a seller whose free allowance covered a request to a priced service. */
export const FREE_TIER_SERVED_HEADER = 'x-antseed-free-tier';

/** Whether the seller served this response from a priced service's free allowance. */
export function isCoveredByFreeAllowance(response: SerializedHttpResponse): boolean {
  return Object.entries(response.headers).some(([name, value]) =>
    name.toLowerCase() === FREE_TIER_SERVED_HEADER && value.trim().toLowerCase() === 'covered');
}

/**
 * Handles buyer-side outbound request execution: connection setup, streaming,
 * timeouts, abort signals, 402 payment negotiation, and cost tracking.
 *
 * Extracted from AntseedNode._sendRequestInternal to separate buyer request
 * orchestration from core node lifecycle.
 */
export class BuyerRequestHandler {
  private readonly _config: BuyerRequestHandlerConfig;
  private readonly _deps: BuyerRequestHandlerDeps;

  constructor(config: BuyerRequestHandlerConfig, deps: BuyerRequestHandlerDeps) {
    this._config = config;
    this._deps = deps;
  }

  async sendRequest(
    peer: BuyerPeerView,
    req: SerializedHttpRequest,
    callbacks?: RequestStreamCallbacks,
    options?: RequestExecutionOptions,
  ): Promise<SerializedHttpResponse> {
    if (!req.requestId || typeof req.requestId !== "string") {
      throw buyerFault("requestId must be a non-empty string", 'invalid-request');
    }

    if (!options?.controlPlane) refuseUnservedNamedDataProvider(peer, req);

    const opName = callbacks ? "sendRequestStream" : "sendRequest";
    debugLog(`[BuyerRequest] ${opName} ${req.method} ${req.path} → peer ${peer.peerId.slice(0, 12)}... (reqId=${req.requestId.slice(0, 8)})`);

    const conn = await this._deps.getConnection(peer);
    debugLog(`[BuyerRequest] Connection to ${peer.peerId.slice(0, 12)}... state=${conn.state}`);
    if (options?.channelBinding !== undefined && conn.channelBinding !== options.channelBinding) {
      throw buyerFault(
        `Connection to ${peer.peerId.slice(0, 12)}... is not the one its TEE attestation covered; verify the seller again`,
        'buyer-tee-connection-changed',
      );
    }
    const mux = this._deps.getMux(peer.peerId, conn);
    const verificationMux = this._deps.getVerificationMux(peer.peerId, conn);
    const negotiator = options?.controlPlane ? null : this._deps.negotiator;
    if (negotiator) {
      this._deps.registerPaymentMux(peer.peerId, negotiator.getOrCreatePaymentMux(peer.peerId, conn));
      // A retry reuses the request ID: an earlier covered attempt must not refuse this one's charge.
      negotiator.bpm?.releaseRequestCoverage(peer.peerId, req.requestId);
    }

    // Extract and strip x-antseed-spending-auth header if present (external auth compatibility)
    const externalSpendingAuth = req.headers[ANTSEED_SPENDING_AUTH_HEADER] ?? null;
    if (externalSpendingAuth) {
      const { [ANTSEED_SPENDING_AUTH_HEADER]: _, ...cleanHeaders } = req.headers;
      req = { ...req, headers: cleanHeaders };
    }

    if (externalSpendingAuth && negotiator) {
      debugLog(`[BuyerRequest] Applying external spending auth for ${peer.peerId.slice(0, 12)}...`);
      await negotiator.applyExternalSpendingAuth(peer, conn, externalSpendingAuth);
    }

    // Only this node's own delegations reach the seller, never a client's copy.
    const headersWithoutDelegations = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => name.toLowerCase() !== FREE_TIER_DELEGATIONS_HEADER),
    );
    const delegationsHeader = this._deps.freeTierDelegationsHeader?.() ?? null;
    req = {
      ...req,
      headers: delegationsHeader
        ? { ...headersWithoutDelegations, [FREE_TIER_DELEGATIONS_HEADER]: delegationsHeader }
        : headersWithoutDelegations,
    };

    // Track which service the buyer requested so auth validation uses buyer's own pricing.
    const requestProtocol = options?.controlPlane ? null : detectRequestServiceApiProtocol(req);
    const { requestedService, billingRoute, videoRoute, freeByPrice } = resolveRequestBilling(peer, req, options?.controlPlane === true);
    // Set when a video create is priced; reported on its accepted response so the caller can reserve it until delivery.
    let videoPriceUsdc: bigint | undefined;
    const adaptPeerResponse = (response: SerializedHttpResponse): SerializedHttpResponse => {
      const adapted = adaptPeerFaultErrorResponse(response, requestProtocol, { pinned: options?.pinned, peerId: peer.peerId });
      if (videoPriceUsdc === undefined || adapted.statusCode < 200 || adapted.statusCode >= 300) return adapted;
      const headers = Object.fromEntries(Object.entries(adapted.headers).filter(([name]) => name.toLowerCase() !== VIDEO_PRICE_HEADER));
      return { ...adapted, headers: { ...headers, [VIDEO_PRICE_HEADER]: videoPriceUsdc.toString() } };
    };
    // Name the provider the request is billed under, so the seller serves it
    // through the same upstream instead of choosing one by itself. This also
    // replaces a provider the peer does not announce (see selectProviderForService).
    if (billingRoute && extractRequestedProvider(req) !== billingRoute.provider.toLowerCase()) {
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.toLowerCase() !== "x-antseed-provider"));
      req = { ...req, headers: { ...headers, "x-antseed-provider": billingRoute.provider } };
    }
    // Decide free vs paid from the resolved route (provider + protocol), mirroring
    // the seller's per-request gate so both sides classify the request the same way.
    const dataRoute = dataServiceRoute(req);
    if (videoRoute && !billingRoute?.unitModel) throw new Error('Video requests require advertised unit pricing');
    // A data call is priced per request only. Without that price it has none: never free, never tokens.
    if (dataRoute && !billingRoute?.unitModel) throw new Error('Data service requests require advertised per-request pricing');
    // Free by its announced price. A video retrieve is also free to send, but its job is paid.
    const isFreeByPrice = freeByPrice;
    const isFreeService = videoRoute?.action === 'retrieve' || isFreeByPrice;
    // A free video costs nothing: say so, so a caller does not hold its whole budget for it.
    if (videoRoute?.action === 'create' && isFreeService) videoPriceUsdc = 0n;
    if (negotiator && requestedService) {
      if (isFreeService) {
        negotiator.trackFreeUsageRequestService(req.requestId, requestedService);
        try {
          await negotiator.prepareFreeUsageOpen(peer, conn, delegationsHeader);
        } catch (err) {
          debugWarn(`[BuyerRequest] Failed to prepare free usage channel for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
        }
      } else {
        if (
          isUnitBilledProtocol(requestProtocol)
          && (
            !billingRoute
            || billingRoute.serviceApiProtocol !== requestProtocol
            || (!billingRoute.unitModel && !isZeroTokenPricing(billingRoute.tokenPricing))
          )
        ) {
          throw new Error(
            `Cannot send paid ${requestProtocol} request for service "${requestedService}" without service unit billing metadata`,
          );
        }
        const price = negotiator.trackRequestBillingContext(req, requestedService, billingRoute, options?.maxVideoCostUsdc);
        if (videoRoute?.action === 'create') videoPriceUsdc = price;
      }
    } else if (requestedService && isFreeService && this._deps.freeUsageManager) {
      this._deps.freeUsageManager.trackRequestService(req.requestId, requestedService);
      try {
        this._prepareDirectFreeUsageOpen(peer, conn, delegationsHeader);
      } catch (err) {
        debugWarn(`[BuyerRequest] Failed to prepare free usage channel for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      }
    }

    // A retrieve is free to send, but delivering the finished video triggers
    // the job's charge. Bind it to the accepted job so that charge is checked
    // against the job's own price and signed only after delivery.
    const videoJobId = videoRoute?.action === 'retrieve' ? videoRoute.resourceId : undefined;
    const trackedVideoRetrieve = Boolean(
      videoRoute && videoJobId && this._deps.negotiator?.bpm?.trackVideoRetrieve(peer.peerId, videoRoute.protocol, videoJobId, req.requestId),
    );
    // Read now: the job's billing may leave the request cache while a long download streams.
    const videoDuration = trackedVideoRetrieve && videoRoute && videoJobId
      ? this._deps.negotiator?.bpm?.videoJobDuration(peer.peerId, videoRoute.protocol, videoJobId)
      : undefined;

    let startTime = Date.now();
    // Whether the latest attempt reached the wire: a create given up before it is sent was never the seller's to accept.
    let attemptSent = false;
    // Paid work in flight sizes the buyer's reserve top-ups (see beginPaidRequest) and flags unconfirmed opening reserves.
    const bpm = isFreeService ? undefined : this._deps.negotiator?.bpm;

    const executeRequest = (): Promise<SerializedHttpResponse> => new Promise<SerializedHttpResponse>((resolve, reject) => {
      const timeoutMs = this._config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const maxStreamBufferBytes = Math.max(1, this._config.maxStreamBufferBytes ?? 16 * 1024 * 1024);
      const maxStreamDurationMs = Math.max(1, this._config.maxStreamDurationMs ?? DEFAULT_MAX_STREAM_DURATION_MS);
      const streamInitialResponseTimeoutMs = callbacks ? Math.max(timeoutMs, 90_000) : timeoutMs;
      const streamIdleTimeoutMs = Math.max(timeoutMs, 60_000);
      let settled = false;
      let streamStarted = false;
      let streamStartedAtMs = 0;
      let streamBufferedBytes = 0;
      let streamStartResponse: SerializedHttpResponse | null = null;
      let forwardStreamToCallbacks = false;
      const streamChunks: Uint8Array[] = [];
      const isDownload = videoRoute?.action === 'retrieve' && req.headers[VIDEO_DOWNLOAD_STREAM_HEADER] === VIDEO_DOWNLOAD_STREAM_VERSION;
      let requestSent = false;
      let downloadHash: ReturnType<typeof createStreamingResponseHash> | undefined;
      let activeTimeout: ReturnType<typeof setTimeout> | null = null;
      let activeTimeoutMs = streamInitialResponseTimeoutMs;
      const abortSignal = options?.signal;
      let abortListenerAttached = false;
      let connectionStateListenerAttached = false;
      const hasConnectionStateEvents =
        typeof (conn as { on?: unknown }).on === "function"
        && typeof (conn as { off?: unknown }).off === "function";

      const cleanupAbortListener = (): void => {
        if (abortSignal && abortListenerAttached) {
          abortSignal.removeEventListener("abort", onAbort);
          abortListenerAttached = false;
        }
      };
      const cleanupConnectionListener = (): void => {
        if (!connectionStateListenerAttached) return;
        conn.off("stateChange", onConnectionStateChange);
        connectionStateListenerAttached = false;
      };
      const onConnectionStateChange = (state: ConnectionState): void => {
        if (settled) return;
        if (state !== ConnectionState.Closed && state !== ConnectionState.Failed) {
          return;
        }
        settled = true;
        if (activeTimeout) clearTimeout(activeTimeout);
        cleanupAbortListener();
        cleanupConnectionListener();
        mux.cancelProxyRequest(req.requestId);
        reject(new Error(`Connection to ${peer.peerId} ${state.toLowerCase()} during request ${req.requestId}`));
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        if (activeTimeout) clearTimeout(activeTimeout);
        cleanupAbortListener();
        cleanupConnectionListener();
        debugWarn(`[BuyerRequest] Request ${req.requestId.slice(0, 8)} aborted by caller`);
        mux.cancelProxyRequest(req.requestId);
        // The seller is not told, so it may finish the generation and bill it: bound that by what the request
        // allows. Only when the caller gave the request up (see RequestExecutionOptions.signal): a timeout or a
        // closed connection is the seller's to cause, and counting it would pay a seller for answering nothing.
        const callerGaveUp = (abortSignal?.reason as { name?: unknown } | undefined)?.name === 'AbortError';
        if (requestSent && callerGaveUp && negotiator && !isFreeService) {
          const partial = { ...(streamStartResponse ?? { requestId: req.requestId, statusCode: 200, headers: {} }), body: concatChunks(streamChunks) };
          if (!isCoveredByFreeAllowance(partial)) negotiator.estimateCostFromPartialResponse(peer, req, partial, requestedService);
        }
        reject(new Error(`Request ${req.requestId} aborted`));
      };

      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
        abortListenerAttached = true;
      }
      if (hasConnectionStateEvents) {
        conn.on("stateChange", onConnectionStateChange);
        connectionStateListenerAttached = true;
      }

      const resetTimeout = (ms: number): void => {
        if (activeTimeout) clearTimeout(activeTimeout);
        activeTimeoutMs = ms;
        activeTimeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupAbortListener();
          cleanupConnectionListener();
          debugWarn(
            `[BuyerRequest] Request ${req.requestId.slice(0, 8)} timed out after ${Date.now() - startTime}ms `
            + `(timeout=${activeTimeoutMs}ms, stream=${callbacks ? "true" : "false"}, streamStarted=${streamStarted ? "true" : "false"}, buffered=${streamBufferedBytes}b)`,
          );
          mux.cancelProxyRequest(req.requestId);
          reject(new Error(`Request ${req.requestId} timed out`));
        }, ms);
      };

      resetTimeout(streamInitialResponseTimeoutMs);

      const finish = (response: SerializedHttpResponse): void => {
        if (settled) return;
        settled = true;
        if (activeTimeout) clearTimeout(activeTimeout);
        cleanupAbortListener();
        cleanupConnectionListener();
        const cleaned = stripPeerControlledResponseHeaders(stripStreamingHeader(response));
        debugLog(`[BuyerRequest] Response for ${req.requestId.slice(0, 8)}: status=${cleaned.statusCode} (${Date.now() - startTime}ms, ${cleaned.body.length}b)`);
        resolve(cleaned);
      };

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (activeTimeout) clearTimeout(activeTimeout);
        cleanupAbortListener();
        cleanupConnectionListener();
        reject(error);
      };

      // A paid request can wait at the seller while an opening reserve lands on-chain. When it
      // may, that wait cannot be told apart from the seller's own time. The read serves timing
      // only: if it fails, the request still goes out, untimed.
      let openingReservePending = false;
      if (negotiator && bpm) {
        try {
          openingReservePending = bpm.isOpeningReservePending(peer.peerId);
        } catch (error) {
          debugWarn(`[BuyerRequest] Could not read the payment state to time ${req.requestId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
          openingReservePending = true;
        }
      }
      if (options?.onSellerStart) {
        try {
          options.onSellerStart(openingReservePending ? null : Date.now());
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
        // The callback may have aborted the request, or failed: then nothing is sent.
        if (settled) return;
      }

      requestSent = true;
      mux.sendProxyRequest(
        req,
        (response: SerializedHttpResponse, metadata) => {
          if (settled) return;
          // Mark a covered response as soon as its headers arrive: the seller's
          // NeedAuth travels on another mux and must not beat this.
          if (isCoveredByFreeAllowance(response)) negotiator?.bpm.markRequestCovered(peer.peerId, req.requestId);
          if (isDownload && streamStarted && !metadata.streamingStart) {
            fail(new Error('Video download interrupted'));
            return;
          }
          if (metadata.streamingStart) {
            if (isDownload) {
              try {
                if (streamStarted || !callbacks?.onResponseChunk || response.statusCode !== 200 || response.body.length || response.headers[VIDEO_DOWNLOAD_STREAM_HEADER] !== VIDEO_DOWNLOAD_STREAM_VERSION || response.headers['content-type'] !== 'video/mp4') throw new Error('Invalid video stream');
                downloadHash = createStreamingResponseHash(stripPeerControlledResponseHeaders(response));
              } catch (error) {
                mux.cancelProxyRequest(req.requestId);
                fail(error as Error);
                return;
              }
            }
            streamStarted = true;
            streamStartedAtMs = Date.now();
            streamBufferedBytes = 0;
            streamStartResponse = stripPeerControlledResponseHeaders(stripStreamingHeader(response));
            forwardStreamToCallbacks = response.statusCode < 400;
            debugLog(`[BuyerRequest] Stream started for ${req.requestId.slice(0, 8)}; idle-timeout=${streamIdleTimeoutMs}ms`);
            resetTimeout(streamIdleTimeoutMs);
            if (forwardStreamToCallbacks) {
              callbacks?.onResponseStart?.(streamStartResponse, { streaming: true });
            }
            return;
          }

          callbacks?.onResponseStart?.(
            adaptPeerResponse(
              stripPeerControlledResponseHeaders(stripStreamingHeader(response)),
            ),
            { streaming: false },
          );
          finish(response);
        },
        async (chunk) => {
          if (settled) return;
          if (!streamStarted) return;

          if (downloadHash) {
            try {
              // Downloads have no total duration limit; the idle timeout below ends stalled transfers.
              resetTimeout(streamIdleTimeoutMs);
              downloadHash.update(chunk.data);
              await callbacks!.onResponseChunk!(chunk);
              if (chunk.done) finish({ ...streamStartResponse!, body: new Uint8Array(0), streamedBody: downloadHash.finish() });
            } catch (error) {
              mux.cancelProxyRequest(req.requestId);
              fail(error as Error);
            }
            return;
          }

          resetTimeout(streamIdleTimeoutMs);

          if (Date.now() - streamStartedAtMs > maxStreamDurationMs) {
            mux.cancelProxyRequest(req.requestId);
            fail(new Error(`Stream ${req.requestId} exceeded max duration (${maxStreamDurationMs}ms)`));
            return;
          }

          if (forwardStreamToCallbacks) {
            callbacks?.onResponseChunk?.(chunk);
          }

          if (chunk.data.length > 0) {
            const nextBufferedBytes = streamBufferedBytes + chunk.data.length;
            const enforceBufferLimit = !forwardStreamToCallbacks || !callbacks?.onResponseChunk;
            if (enforceBufferLimit && nextBufferedBytes > maxStreamBufferBytes) {
              mux.cancelProxyRequest(req.requestId);
              fail(buyerFault(
                `Stream ${req.requestId} exceeded max buffered size (${maxStreamBufferBytes} bytes)`,
                'buyer-stream-limit',
              ));
              return;
            }
            streamBufferedBytes = nextBufferedBytes;
            streamChunks.push(chunk.data);
          }

          if (!chunk.done) return;

          if (!streamStartResponse) {
            fail(peerFault(
              `Stream ${req.requestId} ended before response start`,
              'peer-protocol-violation',
            ));
            return;
          }

          finish({
            ...streamStartResponse,
            body: concatChunks(streamChunks),
          });
        },
      );
      // Only once the send returned: one that throws (a closed connection) never left.
      attemptSent = true;
    });

    // A control-plane call is never charged, so it is not named to the payment manager.
    const paidRequestId = negotiator ? req.requestId : undefined;
    // Provider video and data APIs may use HTTP 402 for their own errors; only
    // start Antseed payment negotiation when the response is our payment contract.
    // A data provider's own answer, as the seller marked it, never is.
    const startsPaymentNegotiation = (answer: SerializedHttpResponse): boolean => answer.statusCode === 402
      && Boolean(negotiator)
      && !externalSpendingAuth
      && !(dataRoute && isDataProviderResponse(answer))
      && ((!videoRoute && !dataRoute) || isPaymentRequired402(answer));
    const executeCountedRequest = async (): Promise<SerializedHttpResponse> => {
      bpm?.beginPaidRequest(peer.peerId);
      let answered = false;
      attemptSent = false;
      try {
        const answer = await executeRequest();
        answered = true;
        // Price what arrived before anything else runs: the seller's NeedAuth
        // for it is the next frame, travels on another mux, and is judged
        // against this. A 402 the buyer retries leaves nothing to charge.
        if (negotiator && !isFreeService && !startsPaymentNegotiation(answer)) {
          this._estimatePaidCost(negotiator, peer, req, answer, requestedService);
        }
        return answer;
      } finally {
        bpm?.endPaidRequest(peer.peerId, paidRequestId, answered, attemptSent);
      }
    };
    const response = await executeCountedRequest();

    // A seller demanded payment while this buyer runs no payment machinery
    // (payments disabled or unconfigured). Forwarding the raw seller 402 would
    // tell the user to add credits, but no amount of credits helps — the buyer
    // cannot sign an authorization at all. Return a buyer-fault error naming
    // the real cause. Clients that manage payment themselves (external
    // spending auth) and control-plane calls still get the raw 402.
    if (
      response.statusCode === 402
      && !negotiator
      && !options?.controlPlane
      && !externalSpendingAuth
      && isPaymentRequired402(response)
      && !(dataRoute && isDataProviderResponse(response))
    ) {
      debugWarn(
        `[BuyerRequest] Seller ${peer.peerId.slice(0, 12)}... requires payment but payments are not running on this buyer — returning buyer-fault error`,
      );
      return buyerPaymentsInactiveResponse(response, peer.peerId);
    }

    // The buyer chose this route as free, so it never pays on it: a payment
    // demand contradicts the seller's own announcement. Nothing is negotiated,
    // opened or signed.
    if (negotiator && isFreeByPrice && startsPaymentNegotiation(response)) {
      debugWarn(
        `[BuyerRequest] ${peer.peerId.slice(0, 12)}... asked for payment for ${requestedService ?? 'a request'}, ` +
        'which it announces as free: refusing instead of negotiating',
      );
      return adaptPeerResponse(freeRoutePaymentRefusedResponse(response));
    }

    if (negotiator && startsPaymentNegotiation(response)) {
      // Parallel requests can leave the seller's spend several requests ahead
      // of the signed cumulative. Keep catching up while the gap shrinks or
      // the seller accepts more: other requests finishing can widen the gap
      // even while the buyer is paying.
      let paymentResponse = response;
      let retriedResponse: SerializedHttpResponse;
      for (let retry = 1; ; retry++) {
        if (options?.onPaymentWait) {
          // A throw rejects the request here, before anything is signed or reserved.
          options.onPaymentWait();
          if (options.signal?.aborted) throw new Error(`Request ${req.requestId} aborted`);
        }
        const result = await negotiator.handle402(paymentResponse, peer, conn, req, mux.activeRequestCount() + 1);
        if (result.action === 'return') {
          return adaptPeerResponse(result.response);
        }
        startTime = Date.now();
        retriedResponse = await executeCountedRequest();
        // A data provider's own answer, as the seller marked it, is the operation's result:
        // never another payment step.
        if (dataRoute && isDataProviderResponse(retriedResponse)) break;
        const previous = catchUpState(paymentResponse);
        const current = catchUpState(retriedResponse);
        if (current == null || previous == null) break;
        const progressing = current.gap < previous.gap || current.accepted > previous.accepted;
        if (!progressing || retry >= MAX_CATCH_UP_RETRIES) {
          return adaptPeerResponse(catchUpIncompleteResponse(retriedResponse));
        }
        paymentResponse = retriedResponse;
      }
      const retriedDelivered = this._recordVideoDelivery(peer, retriedResponse, trackedVideoRetrieve, videoDuration, videoRoute, videoJobId, req.requestId);
      this._recordResponseAuth(
        peer,
        req,
        retriedResponse,
        requestedService,
        verificationMux,
        options?.captureResponseAuthPreimages === true,
      );
      return withVideoDelivered(adaptPeerResponse(retriedResponse), retriedDelivered);
    }

    const videoDelivered = this._recordVideoDelivery(peer, response, trackedVideoRetrieve, videoDuration, videoRoute, videoJobId, req.requestId);
    this._recordResponseAuth(
      peer,
      req,
      response,
      requestedService,
      verificationMux,
      options?.captureResponseAuthPreimages === true,
    );
    return withVideoDelivered(adaptPeerResponse(response), videoDelivered);
  }

  /**
   * Whether a retrieve's answer is the finished video (readable, close enough
   * to the requested duration). For a tracked job it is only once the delivery
   * is recorded, which ends the job (it is charged once, and never again): a
   * delivery whose job could not be removed from storage is `unrecorded`: the
   * file is fine and the job is not given up, but it is not reported as
   * delivered until the buyer has saved that it is done.
   */
  private _recordVideoDelivery(
    peer: BuyerPeerView,
    response: SerializedHttpResponse,
    tracked: boolean,
    duration: number | undefined,
    videoRoute: ReturnType<typeof nativeVideoRoute>,
    videoJobId: string | undefined,
    requestId: string,
  ): VideoDelivery {
    if (videoRoute?.action !== 'retrieve' || !videoJobId) return null;
    if (tracked && videoJobEndedWithoutVideo(response)) {
      this._deps.negotiator?.bpm?.recordVideoFailed(peer.peerId, videoRoute.protocol, videoJobId);
      return null;
    }
    if (!nativeVideoDelivered(response, duration)) return null;
    if (!tracked) {
      return this._deps.negotiator?.bpm?.videoDeliveryUnsaved(peer.peerId, videoRoute.protocol, videoJobId) === true ? 'unrecorded' : 'delivered';
    }
    const recorded = this._deps.negotiator?.bpm?.recordVideoDelivered(peer.peerId, videoRoute.protocol, videoJobId, requestId);
    if (recorded === 'recorded') return 'delivered';
    return recorded === 'unsaved' ? 'unrecorded' : null;
  }

  /**
   * Expect a charge for a paid response, unless the seller served it from the
   * service's free allowance: then nothing is owed, and no later NeedAuth can
   * claim it.
   */
  private _estimatePaidCost(
    negotiator: BuyerPaymentNegotiator,
    peer: BuyerPeerView,
    request: SerializedHttpRequest,
    response: SerializedHttpResponse,
    service: string | undefined,
  ): void {
    const { requestId } = request;
    if (isCoveredByFreeAllowance(response)) {
      debugLog(`[BuyerRequest] ${peer.peerId.slice(0, 12)}... served ${service ?? 'request'} from its free allowance`);
      negotiator.bpm.markRequestCovered(peer.peerId, requestId);
      return;
    }
    negotiator.estimateCostFromResponse(peer, response, service, requestId, request.body);
  }

  private _prepareDirectFreeUsageOpen(peer: BuyerPeerView, conn: BuyerConnection, freeTierDelegations: string | null): void {
    const freeUsage = this._deps.freeUsageManager;
    if (!freeUsage) return;

    const pmux = new PaymentMux(conn);
    pmux.onFreeUsageAck((payload) => {
      freeUsage.handleAck(peer.peerId, payload);
    });
    pmux.onNeedFreeUsageAuth((payload) => {
      const p = freeUsage.handleNeedAuth(peer.peerId, payload, pmux);
      p.catch((err) => {
        debugWarn(`[BuyerRequest] Failed to handle free usage auth request from ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      });
    });
    this._deps.registerPaymentMux(peer.peerId, pmux);
    void freeUsage.prepareOpen(peer, pmux, freeTierDelegations)
      .then(() => freeUsage.waitForOpenAck(peer.peerId))
      .catch((err) => {
        debugWarn(`[BuyerRequest] Free usage open ack unavailable for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      });
  }

  private _recordResponseAuth(
    peer: BuyerPeerView,
    request: SerializedHttpRequest,
    response: SerializedHttpResponse,
    requestedService: string | undefined,
    verificationMux: VerificationMux,
    capturePreimages: boolean,
  ): void {
    if (!shouldExpectResponseAuth(peer, request, response, requestedService)) {
      return;
    }
    // Snapshot the headers: callers add headers to the returned response
    // (e.g. x-antseed-seller-peer), which would otherwise change what the
    // late-arriving ResponseAuth is verified against.
    response = { ...response, headers: { ...response.headers } };
    const storage = this._deps.verificationStorage;
    const advertisedService = requestedService ?? 'unknown';
    const expectedChannelId = this._deps.negotiator?.bpm?.getResponseAuthChannelId(peer.peerId, request.requestId)
      ?? this._deps.negotiator?.bpm?.getActiveSession(peer.peerId)?.sessionId
      ?? null;
    const responseAuthPromise = verificationMux.waitForResponseAuth(
      request.requestId,
      this._config.responseAuthTimeoutMs ?? DEFAULT_RESPONSE_AUTH_GRACE_MS,
    );

    void responseAuthPromise
      .then((payload) => {
        const verification = verifyResponseAuth(payload, {
          request,
          response,
          buyerPeerId: this._deps.localPeerId,
          sellerPeerId: peer.peerId,
          advertisedService,
          channelId: expectedChannelId,
        });

        if (!verification.valid) {
          debugWarn(
            `[BuyerRequest] Invalid ResponseAuth for ${request.requestId.slice(0, 8)} from ${peer.peerId.slice(0, 12)}...: ${verification.reason ?? 'unknown'}`,
          );
        }

        storage?.insertResponseAuth({
          ...payload,
          receivedAt: Date.now(),
          verified: verification.valid,
          verificationError: verification.reason ?? null,
          requestPreimage: capturePreimages ? encodeHttpRequest(request) : null,
          responsePreimage: capturePreimages
            ? encodeHttpResponse(stripStreamingHeader(response))
            : null,
        }, { sellerPeerId: peer.peerId, requestedService: advertisedService });

        void this._deps.verificationSampler?.maybeStoreResponseAuthSample({
          request,
          response,
          responseAuth: payload,
          verified: verification.valid,
          verificationError: verification.reason ?? null,
        }).catch((err) => {
          debugWarn(`[BuyerRequest] Failed to store ResponseAuth sample for ${request.requestId.slice(0, 8)}: ${err instanceof Error ? err.message : err}`);
        });
      })
      .catch((err) => {
        debugWarn(`[BuyerRequest] Missing ResponseAuth for ${request.requestId.slice(0, 8)} from ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      });
  }
}

/**
 * The requested service: on a routing protocol whose paths name no service, the peer's single
 * service of that protocol; on a data request, the service in its path; else `service`/`model`
 * from a JSON or multipart body.
 */
function extractRequestedService(peer: BuyerPeerView, request: SerializedHttpRequest): string | undefined {
  const routingProtocol = routingProtocolForPath(request.path);
  if (routingProtocol && routingWireProtocol(routingProtocol).oneServicePerSeller) {
    return findRoutingService(peer.providerServiceApiProtocols, routingProtocol)?.serviceId;
  }
  // Video routes and data requests name their service outside the body.
  if (nativeVideoRoute(request) || dataServiceRoute(request)) return requestService(request);
  const parsed = extractRequestBodyFields(request.headers, request.body);
  const service = parsed?.service ?? parsed?.model;
  if (typeof service === 'string' && service.length > 0) return service;
  return undefined;
}

/**
 * Refuses a data call that names a provider which does not serve the service on http-402 for this
 * seller, announced or not, before any connection, provider rewrite or payment step: the named
 * provider is the API the caller chose, and the seller's other providers may be other APIs or
 * accounts (see selectProviderForService).
 */
function refuseUnservedNamedDataProvider(peer: BuyerPeerView, request: SerializedHttpRequest): void {
  if (!dataServiceRoute(request)) return;
  const named = extractRequestedProvider(request);
  if (!named) return;
  const service = extractRequestedService(peer, request);
  if (service && !selectBillingRoute(peer, request, service)) {
    throw buyerFault(`Provider "${named}" does not serve the data service "${service}" on http-402`, 'invalid-request');
  }
}

/** The provider, protocol and pricing a request to `peer` is billed under. Exported for tests. */
export function selectBillingRoute(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
  service: string,
): SelectedBillingRoute | null {
  const provider = selectProviderForService(peer, service, extractRequestedProvider(request), request);
  if (!provider) return null;
  const serviceApiProtocol = selectProtocolForService(peer, provider, service, request);
  const pricing = resolveRoutePricing(peer, provider, service, serviceApiProtocol);
  const videoOptions = peer.providerServiceCapabilities?.[provider]?.services[service]?.video;
  return {
    sellerPeerId: peer.peerId,
    provider,
    service,
    serviceApiProtocol,
    ...pricing,
    ...(videoOptions ? { videoOptions } : {}),
  };
}

function resolveRoutePricing(
  peer: BuyerPeerView,
  provider: string,
  service: string,
  protocol: ServiceApiProtocol,
): Pick<SelectedBillingRoute, 'tokenPricing' | 'unitModel'> {
  const unitModel = peer.providerServiceUnitBillingModels?.[provider]?.services[service]?.[protocol];
  const tokenPricing = selectTokenPricing(peer, provider, service);
  return {
    ...(unitModel ? { unitModel } : {}),
    ...(tokenPricing ? { tokenPricing } : {}),
  };
}

function selectProviderForService(
  peer: BuyerPeerView,
  service: string,
  requestedProvider: string | null,
  request: SerializedHttpRequest,
): string | null {
  const providers = peer.providers ?? [];
  const videoRoute = nativeVideoRoute(request);
  const dataRoute = dataServiceRoute(request);
  // Video and data requests need a provider that serves the service on their protocol.
  const routeProtocol = videoRoute?.protocol ?? dataRoute?.protocol;
  const protocolsOf = (provider: string) => peer.providerServiceApiProtocols?.[provider]?.services[service];
  // Any other request never goes to a provider that serves the service on data alone.
  const dataOnly = (provider: string): boolean => isDataOnlyService(protocolsOf(provider));
  const isEligible = (provider: string): boolean => providerOffersService(peer, provider, service)
    && (routeProtocol ? Boolean(protocolsOf(provider)?.includes(routeProtocol)) : !dataOnly(provider));
  const named = requestedProvider
    ? providers.find((candidate) => candidate.toLowerCase() === requestedProvider)
    : undefined;
  if (named) {
    if (isEligible(named)) return named;
    // A named provider that cannot serve this request: the seller's matchProvider falls back to
    // another eligible provider, except for video, whose jobs live with the named one, and for
    // data: the named provider is the API the caller chose, and another may be another API or
    // account. The seller refuses such a call; it is not sent.
    if (videoRoute) return providerOffersService(peer, named, service) ? named : null;
    if (dataRoute) return null;
  }
  // A data call names only a provider the catalog lists for it (data services are newer than
  // provider IDs): one the peer does not announce is refused, never chosen for, as above.
  if (dataRoute && requestedProvider && !named) return null;
  // No provider named, or one the peer does not announce (a pin from before
  // sellers announced provider IDs, or a plugin name): choose one.

  // Mirrors the seller's matchProvider: a native video request needs a
  // provider serving its protocol, and takes the first one, so a job's
  // retrieves reach the provider that accepted it whatever its health is now.
  // Other requests prefer a provider whose self health check is not failing.
  const eligible = providers.filter(isEligible);
  const healthy = videoRoute ? undefined : eligible.find((provider) =>
    !isServiceHealthFailing(providerServiceHealthFor(peer.providerServiceHealth, provider, service)),
  );
  const match = healthy ?? eligible[0] ?? providers.find((provider) =>
    providerOffersService(peer, provider, service),
  );
  return match ?? providers[0] ?? null;
}

function providerOffersService(peer: BuyerPeerView, provider: string, service: string): boolean {
  return Boolean(
    peer.providerPricing?.[provider]?.services?.[service]
    || peer.providerServiceUnitBillingModels?.[provider]?.services[service]
    || peer.providerServiceApiProtocols?.[provider]?.services[service]
    || peer.providerServiceCategories?.[provider]?.services[service],
  );
}

function selectProtocolForService(
  peer: BuyerPeerView,
  provider: string,
  service: string,
  request: SerializedHttpRequest,
): ServiceApiProtocol {
  const protocols =
    peer.providerServiceApiProtocols?.[provider]?.services[service];
  const billingProtocols = Object.keys(
    peer.providerServiceUnitBillingModels?.[provider]?.services[service] ?? {},
  ) as ServiceApiProtocol[];
  const candidates = protocols ?? billingProtocols;
  const requestProtocol = detectRequestServiceApiProtocol(request);
  const selected = selectTargetProtocolForRequest(requestProtocol, candidates);
  if (selected) return selected.targetProtocol;
  if (protocols?.[0]) return protocols[0];
  return billingProtocols[0] ?? "openai-chat-completions";
}

function selectTokenPricing(
  peer: BuyerPeerView,
  provider: string,
  service: string,
): SelectedBillingRoute["tokenPricing"] {
  const providerPricing = peer.providerPricing?.[provider];
  const pricing = providerPricing?.services?.[service] ?? providerPricing?.defaults;
  if (pricing) return pricing;
  return peerDefaultPricing(peer);
}

function peerDefaultPricing(peer: BuyerPeerView): SelectedBillingRoute["tokenPricing"] {
  if (peer.defaultInputUsdPerMillion == null && peer.defaultOutputUsdPerMillion == null) {
    return undefined;
  }
  return {
    inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
    outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
    cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion,
  };
}

function extractRequestedProvider(request: SerializedHttpRequest): string | null {
  const providers = Object.entries(request.headers)
    .filter(([header]) => header.toLowerCase() === "x-antseed-provider")
    .map(([, value]) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);

  return providers[0] ?? null;
}

function stripStreamingHeader(response: SerializedHttpResponse): SerializedHttpResponse {
  if (response.headers[ANTSEED_STREAMING_RESPONSE_HEADER] !== "1") {
    return response;
  }
  const headers = { ...response.headers };
  delete headers[ANTSEED_STREAMING_RESPONSE_HEADER];
  return { ...response, headers };
}

export function stripPeerControlledResponseHeaders(
  response: SerializedHttpResponse,
): SerializedHttpResponse {
  const headers = Object.fromEntries(
    Object.entries(response.headers).filter(
      ([name]) => !BUYER_ONLY_RESPONSE_HEADERS.has(name.toLowerCase()),
    ),
  );
  return Object.keys(headers).length === Object.keys(response.headers).length
    ? response
    : { ...response, headers };
}

/** Marks a retrieve answer the buyer accepted as the finished video. */
type VideoDelivery = 'delivered' | 'unrecorded' | null;

function withVideoDelivered(response: SerializedHttpResponse, delivery: VideoDelivery): SerializedHttpResponse {
  if (delivery === null) return response;
  return { ...response, headers: { ...response.headers, [VIDEO_DELIVERED_HEADER]: delivery === 'delivered' ? '1' : VIDEO_DELIVERY_UNRECORDED } };
}

/** True when a 402 body carries the seller's payment_required contract (flat or wrapped). */
function isPaymentRequired402(response: SerializedHttpResponse): boolean {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    if (parsed.error === 'payment_required') return true;
    return typeof parsed.error === 'object' && parsed.error !== null
      && (parsed.error as Record<string, unknown>).type === 'payment_required';
  } catch {
    return false;
  }
}

/** Retries after a seller catch-up 402 (three attempts in total). */
const MAX_CATCH_UP_RETRIES = 2;

/**
 * A seller catch-up 402's unsigned spend (required - accepted) and accepted
 * amount, or null when the response is not a catch-up 402 (exhausted
 * channels carry a code).
 */
function catchUpState(response: SerializedHttpResponse): { gap: bigint; accepted: bigint } | null {
  if (response.statusCode !== 402) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    if (body.error !== 'payment_required' || body.code != null) return null;
    const required = BigInt(String(body.requiredCumulativeAmount));
    const accepted = BigInt(String(body.currentAcceptedCumulative));
    if (body.reserveMaxAmount != null && required > BigInt(String(body.reserveMaxAmount))) return null;
    return { gap: required > accepted ? required - accepted : 0n, accepted };
  } catch {
    return null;
  }
}

/**
 * Buyer-authored error for a catch-up that is still short after the retries.
 * The channel is fine and the next attempt usually succeeds, so it is a
 * retryable 503: routers fail over and clients retry.
 */
function catchUpIncompleteResponse(response: SerializedHttpResponse): SerializedHttpResponse {
  return {
    ...response,
    statusCode: 503,
    headers: { ...response.headers, 'content-type': 'application/json', 'retry-after': '2' },
    body: new TextEncoder().encode(JSON.stringify({
      error: 'payment_negotiation_failed',
      reason: 'catch_up_incomplete',
      message: 'The seller is still waiting for payment of earlier requests on this channel. Retry the request.',
    })),
  };
}

/** Replaces a seller's payment demand on a route it announces as free. */
function freeRoutePaymentRefusedResponse(response: SerializedHttpResponse): SerializedHttpResponse {
  return {
    ...response,
    statusCode: 409,
    headers: { ...response.headers, 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({
      error: 'payment_negotiation_failed',
      reason: 'price_mismatch',
      message: 'The seller asked for payment for a service it announces as free. Nothing was paid.',
    })),
  };
}

/**
 * Buyer-fault replacement for a seller 402 when payments are not running on
 * this buyer. Carries the fault-attribution header so downstream adapters
 * shape it per protocol, routers stop failing over, and UIs report a
 * buyer-side problem instead of asking the user to add credits.
 */
function buyerPaymentsInactiveResponse(
  response: SerializedHttpResponse,
  peerId: PeerId,
): SerializedHttpResponse {
  return {
    ...response,
    statusCode: 503,
    headers: {
      ...response.headers,
      'content-type': 'application/json',
      [ANTSEED_FAULT_ATTRIBUTION_HEADER]: 'buyer',
    },
    body: new TextEncoder().encode(JSON.stringify({
      error: 'buyer_payments_inactive',
      reason: 'payments_not_running',
      peerId,
      message: 'This seller requires payment, but payments are not running on this buyer, '
        + 'so the request could not be authorized. This is not a balance problem — '
        + 'enable payments on the buyer (check its startup logs and chain settings), or use a free peer.',
    })),
  };
}

function shouldExpectResponseAuth(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
  response: SerializedHttpResponse,
  requestedService: string | undefined,
): boolean {
  if (!requestedService) return false;
  // A seller's payment step carries no receipt. A data API's own 402 is the operation's answer,
  // and the seller signs it like any other.
  if (response.statusCode === 402 && !(dataServiceRoute(request) && isDataProviderResponse(response))) return false;
  return peer.capabilities?.includes(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1) === true;
}

/**
 * Free/paid gate for a resolved billing route. Mirrors the seller's
 * per-request gate (seller-request-handler isFreeService): a data route with a
 * billing model is free iff that model is; any other route is free iff the
 * resolved token pricing is zero AND the unit model resolved for the selected
 * protocol is absent or free.
 */
function isBillingRouteFree(route: Pick<SelectedBillingRoute, 'tokenPricing' | 'unitModel' | 'serviceApiProtocol'>): boolean {
  // A data route without a billing model is refused before it is sent (see sendRequest).
  return isFreeServicePricing(route.tokenPricing, route.unitModel, isDataServiceProtocol(route.serviceApiProtocol));
}

function isResolvedServiceFree(
  peer: BuyerPeerView,
  service: string,
  billingRoute: SelectedBillingRoute | null,
): boolean {
  return billingRoute ? isBillingRouteFree(billingRoute) : isPeerServiceFree(peer, service);
}

function providerAdvertisesService(peer: BuyerPeerView, candidate: string, service: string): boolean {
  return Boolean(
    peer.providerServiceApiProtocols?.[candidate]?.services?.[service]
    || peer.providerServiceUnitBillingModels?.[candidate]?.services?.[service]
    || peer.providerPricing?.[candidate]?.services?.[service],
  );
}

/**
 * Free/paid gate for a known `(provider, service, protocol)` tuple on `peer`,
 * matching `selectBillingRoute` + `isBillingRouteFree` in `BuyerRequestHandler.sendRequest`.
 */
export function isRouteFreeByPrice(
  peer: BuyerPeerView,
  provider: string,
  service: string,
  protocol: ServiceApiProtocol,
): boolean {
  const candidates = [...new Set([
    ...(peer.providers ?? []),
    ...Object.keys(peer.providerPricing ?? {}),
    ...Object.keys(peer.providerServiceApiProtocols ?? {}),
    ...Object.keys(peer.providerServiceUnitBillingModels ?? {}),
  ])];
  const wanted = provider.toLowerCase();
  const matchedProvider = (candidates.includes(provider) ? provider : undefined)
    ?? candidates.find((candidate) => candidate.toLowerCase() === wanted && providerAdvertisesService(peer, candidate, service))
    ?? candidates.find((candidate) => candidate.toLowerCase() === wanted)
    ?? provider;
  const pricing = resolveRoutePricing(peer, matchedProvider, service, protocol);
  if (isNativeVideoProtocol(protocol) && !pricing.unitModel) return false;
  return isBillingRouteFree({ ...pricing, serviceApiProtocol: protocol });
}

function resolveRequestBilling(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
  controlPlane = false,
): {
  requestedService: string | undefined;
  billingRoute: SelectedBillingRoute | null;
  videoRoute: ReturnType<typeof nativeVideoRoute>;
  freeByPrice: boolean;
} {
  const requestedService = controlPlane ? undefined : extractRequestedService(peer, request);
  const billingRoute = requestedService ? selectBillingRoute(peer, request, requestedService) : null;
  const videoRoute = nativeVideoRoute(request);
  const freeByPrice = requestedService ? isResolvedServiceFree(peer, requestedService, billingRoute) : false;
  return { requestedService, billingRoute, videoRoute, freeByPrice };
}

/**
 * Free/paid gate for a final serialized request to `peer`, mirroring the exact
 * service extraction, billing-route resolution, and free predicate used in
 * `BuyerRequestHandler.sendRequest`.
 */
export function isRequestFreeByPrice(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
): boolean {
  if (Object.keys(request.headers).some((name) => name.toLowerCase() === ANTSEED_SPENDING_AUTH_HEADER)) {
    return false;
  }
  const { billingRoute, videoRoute, freeByPrice } = resolveRequestBilling(peer, request);
  if ((videoRoute || dataServiceRoute(request)) && !billingRoute?.unitModel) return false;
  return freeByPrice;
}

/** Fallback gate when no billing route could be resolved for the service. */
function isPeerServiceFree(peer: BuyerPeerView, service: string): boolean {
  // Unit-billed services (e.g. images) can have zero token pricing but still
  // charge per unit — stay conservative when any announced model is paid.
  for (const providerModels of Object.values(peer.providerServiceUnitBillingModels ?? {})) {
    const serviceModels = providerModels.services[service];
    if (!serviceModels) continue;
    for (const model of Object.values(serviceModels)) {
      if (model && !isFreeUnitBillingModel(model)) return false;
    }
  }
  const servicePricing = findPeerServicePricing(peer, service);
  if (!servicePricing) return false;
  return (servicePricing.inputUsdPerMillion ?? 0) === 0
    && (servicePricing.outputUsdPerMillion ?? 0) === 0
    && (servicePricing.cachedInputUsdPerMillion ?? 0) === 0;
}

function findPeerServicePricing(peer: BuyerPeerView, service: string): {
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
} | null {
  for (const providerPricing of Object.values(peer.providerPricing ?? {})) {
    const servicePricing = providerPricing.services?.[service];
    if (servicePricing) return servicePricing;
  }
  if (peer.defaultInputUsdPerMillion != null || peer.defaultOutputUsdPerMillion != null) {
    return {
      inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
      outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
      cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion,
    };
  }
  return null;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

const FAILED_VIDEO_STATUSES = new Set(['FAILED', 'ERROR', 'CANCELLED', 'CANCELED']);

/**
 * A retrieve answer that ends the job without a video: a JSON status the
 * job failed (the seller closes the job's channel on it). Error answers are
 * not: a malformed retrieve, 404, 429 or 5xx leaves the job as it is.
 */
export function videoJobEndedWithoutVideo(response: SerializedHttpResponse): boolean {
  if (response.streamedBody) return false;
  const contentType = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1];
  if (!contentType?.toLowerCase().startsWith('application/json')) return false;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(response.body));
  } catch {
    return false;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const status = (body as { status?: unknown }).status;
  return response.statusCode === 200 && typeof status === 'string' && FAILED_VIDEO_STATUSES.has(status.toUpperCase());
}
