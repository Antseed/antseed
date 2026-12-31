import { errorEventStreamAsJson, nativeVideoDelivered, nativeVideoRoute, requestService } from '@antseed/api-adapter';
import {
  ANTSEED_FAULT_ATTRIBUTION_HEADER,
  ANTSEED_STREAMING_RESPONSE_HEADER,
  ANTSEED_SPENDING_AUTH_HEADER,
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  isChannelReserveInFlight,
  isPermanentVideoTooLargeResponse,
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
import { sentOnChannel, type BuyerPaymentNegotiator, type SelectedBillingRoute, type SentOnChannel } from './buyer-payment-negotiator.js';
import { debugLog, debugWarn } from './debug.js';
import type { VerificationMux } from './verification-mux.js';
import type { ResponseAuthSink } from './interfaces.js';
import type { ResponseAuthSampler } from './interfaces.js';
import type { BuyerFreeUsageManager } from './buyer-free-usage-manager.js';
import { verifyResponseAuth, createStreamingResponseHash } from './response-auth.js';
import { BoundedChunkBuffer } from './stream-buffer.js';
import { encodeHttpRequest, encodeHttpResponse } from '@antseed/protocol/request-codec';
import { isFreeUnitBillingModel } from '@antseed/protocol/billing';
import { isServiceHealthFailing, providerServiceHealthFor } from '@antseed/protocol/peer-metadata';
import { findRoutingService, routingProtocolForPath, routingWireProtocol } from '@antseed/protocol/routing';
import { isUnitBilledProtocol } from './unit-billing.js';
import { checkSizedImageAnswer, imageSizeMismatchResponse, requestedImageSize, type CheckedImageAnswer, type ImageSizeMismatch } from './image-answer.js';
import { isNativeVideoProtocol, type ServiceApiProtocol } from '@antseed/protocol/service-api';
import {
  detectRequestServiceApiProtocol,
  extractRequestBodyFields,
  selectTargetProtocolForRequest,
} from '@antseed/api-adapter';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol/messages';
import { buyerFault, peerFault } from './errors.js';
import { adaptPeerFaultErrorResponse } from './peer-error-response.js';
import {
  WORKER_ASSIGN_PATH,
  WORKER_REASSIGN_HEADER,
  WORKER_SLOTS_FULL_CODE,
  isWorkerReassign,
  isWorkerUnavailable,
  peerAnnouncesWorkerE2E,
  peerServiceUsesWorkerE2E,
  isWorkerE2EProvider,
  type SealedWorkerRequest,
  type WorkerE2EClient,
  type WorkerRecipientKey,
  WorkerStreamEndHold,
  workerStreamFailedEvent,
} from './worker-e2e.js';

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
  /**
   * Called before the request resolves with an answer that holds images of another size than its `WIDTHxHEIGHT`,
   * so the caller need not read the answer for them again. Not called when an error takes the answer's place.
   */
  onImageSizeMismatch?: (mismatch: ImageSizeMismatch) => void;
}

export interface BuyerRequestHandlerConfig {
  requestTimeoutMs?: number;
  /**
   * Maximum retained response-body bytes per representation when stream buffering is enforced:
   * non-callback (buffered) streams, HTTP >= 400 error streams, and sealed worker streams
   * (applied separately to the wire body kept for ResponseAuth and the decrypted plaintext body).
   * Unsealed callback streams forward chunks live and coalesce retained bytes into growing slabs
   * without enforcing this cutoff so full-body ResponseAuth verification remains intact.
   * Finalizing a multi-slab stream allocates the contiguous output buffer while releasing slabs.
   * Default: 16 MiB. Finite values below 1 clamp to 1 byte.
   */
  maxStreamBufferBytes?: number;
  maxStreamDurationMs?: number;
  responseAuthTimeoutMs?: number;
  /** Maximum size (bytes) accepted for a streamed video download. Default: VIDEO_DOWNLOAD_MAX_BYTES (512 MiB), clamped to [1, VIDEO_DOWNLOAD_HARD_MAX_BYTES]. */
  maxVideoDownloadBytes?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** Most attempts at a request the seller answers with CHANNEL_RESERVE_IN_FLIGHT_CODE. */
const RESERVE_IN_FLIGHT_MAX_ATTEMPTS = 60;
/** Attempts still made once the buyer has no other request running on that seller. */
const RESERVE_IN_FLIGHT_IDLE_ATTEMPTS = 2;
/** The pause before such a retry when the seller names none, and the longest one taken. */
const RESERVE_IN_FLIGHT_DEFAULT_RETRY_MS = 1_000;
const RESERVE_IN_FLIGHT_MAX_RETRY_MS = 5_000;
const DEFAULT_MAX_STREAM_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_STREAM_DURATION_MS = 30 * 60_000;
/** Failed receipt deletes kept to be tried again. */
const MAX_RECEIPTS_TO_DROP = 1_000;
/** The most of them tried in one go, and when all are tried again, for as long as none goes through. */
const RECEIPT_DROPS_AT_ONCE = 50;
const RECEIPT_DROP_RETRIES_MS = [250, 1_000, 4_000, 15_000, 60_000];
const DEFAULT_RESPONSE_AUTH_GRACE_MS = 30_000;

type ActiveStream =
  | {
      kind: 'download';
      start: SerializedHttpResponse;
      hash: ReturnType<typeof createStreamingResponseHash>;
      onChunk: NonNullable<RequestStreamCallbacks['onResponseChunk']>;
    }
  | {
      kind: 'buffered';
      start: SerializedHttpResponse;
      startedAtMs: number;
      buffer: BoundedChunkBuffer;
      forward: boolean;
      errorStartBody: Uint8Array | undefined;
      sealed: {
        session: SealedWorkerRequest;
        wire: BoundedChunkBuffer;
        endHold: WorkerStreamEndHold | null;
      } | null;
    };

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
  /** Encrypts requests routed to a colony-pool provider to the pool's workers (see peerServiceUsesWorkerE2E). */
  workerE2E?: WorkerE2EClient | null;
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
  /** requestId -> its latest answer whose receipt has not come yet (see `_recordResponseAuth`). */
  private readonly _awaitedReceipts = new Map<string, { superseded: boolean }>();
  /** requestIds whose earlier answer's stored receipt is still to be dropped, the one tried last at the end. */
  private readonly _receiptsToDrop = new Set<string>();
  private _receiptDropTimer: ReturnType<typeof setTimeout> | null = null;
  /** The next of RECEIPT_DROP_RETRIES_MS. */
  private _receiptDropRetry = 0;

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
    try {
      return await this._sendRequest(peer, req, callbacks, options);
    } finally {
      this._deps.negotiator?.bpm?.releaseRequestBilling(req.requestId);
    }
  }

  private async _sendRequest(
    peer: BuyerPeerView,
    req: SerializedHttpRequest,
    callbacks?: RequestStreamCallbacks,
    options?: RequestExecutionOptions,
  ): Promise<SerializedHttpResponse> {
    if (!req.requestId || typeof req.requestId !== "string") {
      throw buyerFault("requestId must be a non-empty string", 'invalid-request');
    }

    const opName = callbacks ? "sendRequestStream" : "sendRequest";
    debugLog(`[BuyerRequest] ${opName} ${req.method} ${req.path} → peer ${peer.peerId.slice(0, 12)}... (reqId=${req.requestId.slice(0, 8)})`);

    // From here on this seller answers the request, however that ends.
    if (!options?.controlPlane) this._supersedeReceipt(req.requestId);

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
    // Before any payment frame can arrive: a seller announcing colony-pool
    // workers is paid only for requests this buyer sent it (see trackPoolSellerRequest).
    if (peerAnnouncesWorkerE2E(peer)) this._deps.negotiator?.bpm?.markWorkerSeller(peer.peerId);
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
    const { requestedService, routedService, billingRoute, videoRoute, freeByPrice } = resolveRequestBilling(peer, req, options?.controlPlane === true);
    // The announced price the request is sent for, kept until it ends: what its answer is priced by,
    // whatever happens to its billing entry or the session meanwhile.
    const sentPricing = sentTokenPricing(peer, req, routedService, billingRoute);
    // Set when a video create is priced; reported on its accepted response so the caller can reserve it until delivery.
    let videoPriceUsdc: bigint | undefined;
    // The first frame's body of an error the seller streamed: the response keeps only the chunks after
    // it (those are what receipts and metering read), so the client's copy adds it back, once.
    const streamedErrorStartBodies = new WeakMap<SerializedHttpResponse, Uint8Array>();
    const adaptPeerResponse = (response: SerializedHttpResponse): SerializedHttpResponse => {
      const startBody = streamedErrorStartBodies.get(response);
      const clientCopy = startBody ? { ...response, body: concatChunks([startBody, response.body]) } : response;
      // An error sent as an event stream is read as the JSON error it stands for before the peer-fault
      // check reads it: its code (a context_length_exceeded, a model_not_found) then survives, and the
      // client gets JSON, as from the standard API.
      const peerError = requestProtocol ? errorEventStreamAsJson(clientCopy, requestProtocol) : clientCopy;
      const adapted = adaptPeerFaultErrorResponse(peerError, requestProtocol, { pinned: options?.pinned, peerId: peer.peerId });
      if (videoPriceUsdc === undefined || adapted.statusCode < 200 || adapted.statusCode >= 300) return adapted;
      const headers = Object.fromEntries(Object.entries(adapted.headers).filter(([name]) => name.toLowerCase() !== VIDEO_PRICE_HEADER));
      return { ...adapted, headers: { ...headers, [VIDEO_PRICE_HEADER]: videoPriceUsdc.toString() } };
    };
    const explicitProvider = extractRequestedProvider(req);
    // Name the provider the request is billed under, so the seller serves it
    // through the same upstream instead of choosing one by itself. This also
    // replaces a provider the peer does not announce (see selectProviderForService).
    if (billingRoute && extractRequestedProvider(req) !== billingRoute.provider.toLowerCase()) {
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.toLowerCase() !== "x-antseed-provider"));
      req = { ...req, headers: { ...headers, "x-antseed-provider": billingRoute.provider } };
    }
    // Colony pools: a request routed to a colony-pool provider is encrypted to
    // its workers, or not sent at all. Decided by the provider the request is
    // routed to, not by whether this client can encrypt: an ordinary provider
    // may offer the same model, but a pool must never see a prompt in the clear.
    const workerService = !options?.controlPlane ? routedService : undefined;
    // A route that fell back to a provider not offering the service is no proof plaintext is safe.
    const offeringProvider = billingRoute && providerOffersService(peer, billingRoute.provider, billingRoute.service)
      ? billingRoute.provider
      : null;
    // Judged by the provider the request goes out under: an old pin was replaced above.
    const needsWorkerE2E = Boolean(workerService) && peerServiceUsesWorkerE2E(peer, {
      explicitProvider,
      sentProvider: extractRequestedProvider(req),
      routedProvider: offeringProvider,
    });
    if (needsWorkerE2E && !this._deps.workerE2E) {
      throw buyerFault(
        `Service "${workerService}" on ${peer.peerId.slice(0, 12)}... is served by a colony pool, which needs worker encryption this client does not support`,
        'invalid-request',
      );
    }
    // Any other request to a pool seller: its payment claims must name it. Also once the seller
    // stops announcing its pool: the buyer still pays it only for requests it can name.
    const poolBpm = this._deps.negotiator?.bpm;
    if (!options?.controlPlane && !needsWorkerE2E && (peerAnnouncesWorkerE2E(peer) || poolBpm?.isWorkerSeller(peer.peerId))) {
      poolBpm?.trackPoolSellerRequest(peer.peerId, req.requestId);
    }
    // Decide free vs paid from the resolved route (provider + protocol), mirroring
    // the seller's per-request gate so both sides classify the request the same way.
    if (videoRoute && !billingRoute?.unitModel) throw new Error('Video requests require advertised unit pricing');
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
        negotiator.bpm.holdRequestBilling(req.requestId);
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

    // Colony pools: encrypt to a few of the seller's workers so the seller only
    // routes ciphertext. Everything above read the plaintext request; the
    // request sent and the raw response stay on hand for ResponseAuth, which
    // signs wire bytes.
    const workerE2E = needsWorkerE2E ? this._deps.workerE2E! : null;
    const plainReq = req;
    let sealed: SealedWorkerRequest | null = null;
    // Workers the pool handed this request back for, unsent, because they were busy while another was free.
    const handedBack = new Set<string>();
    // Workers were chosen (and reserved) for this request, though sealing it may still fail.
    let reserved = false;
    let wireResponse: SerializedHttpResponse | null = null;
    // Workers and keys the latest attempt was encrypted to: a retry (after a payment, say) stays with them.
    let sealedFor: readonly WorkerRecipientKey[] | null = null;
    /** Seal the request for this attempt; only with `newWorkers` (a handback or a failover) may it go to workers it was not sealed for. */
    const sealForAttempt = async (newWorkers: boolean): Promise<void> => {
      if (!workerE2E || !workerService) return;
      const bpm = this._deps.negotiator?.bpm;
      // A free request is bound to the zero channel and carries no payment, even beside a paid channel
      // with this seller: workers serve it only for a model the pool prices at zero, and owe it nothing.
      const channelId = isFreeService ? null : bpm?.getActiveSession(peer.peerId)?.sessionId ?? null;
      // Pays the workers for their earlier answers on this channel; they serve only so far ahead of it.
      const latest = channelId ? bpm?.latestSpendingAuth(peer.peerId) : null;
      const payment = latest && latest.channelId === channelId
        ? { cumulativeAmount: latest.cumulativeAmount, metadata: latest.metadata, signature: latest.signature }
        : null;
      // Only a worker the channel can credit may answer, and choosing reserves it: the request is
      // recorded in the same step, so concurrent requests can't credit more workers than a channel holds.
      const chooseRecipients = (assigned: string[], limit: number): string[] => {
        const recipients = (isFreeService ? assigned : bpm?.creditableWorkers(peer.peerId, assigned) ?? assigned).slice(0, limit);
        // Only a worker it is encrypted for can answer it; the one that does is credited.
        if (recipients.length > 0) {
          bpm?.recordWorkerAttribution(peer.peerId, plainReq.requestId, recipients, isFreeService);
          reserved = true;
        }
        return recipients;
      };
      // The pool the request is for: the one it names, else the one it was routed to. A request
      // that names an ordinary provider without that model is left to the seller to place.
      const provider = [explicitProvider, billingRoute?.provider].find((name) => name && isWorkerE2EProvider(peer, name));
      // The assign call may be shared with other requests: it runs on the client's signal, and this
      // request's own only stops it waiting.
      sealed = await workerE2E.seal(peer, plainReq, workerService, (body, signal) => this.sendRequest(peer, {
        requestId: `${plainReq.requestId}-assign`,
        method: 'POST',
        path: WORKER_ASSIGN_PATH,
        // Assigned by the pool the request goes to.
        headers: { 'content-type': 'application/json', ...(provider ? { 'x-antseed-provider': provider } : {}) },
        body,
      }, undefined, { controlPlane: true, signal }), channelId, {
        payment,
        chooseRecipients,
        avoid: handedBack,
        ...(sealedFor && !newWorkers ? { pin: sealedFor } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      sealedFor = sealed.recipientKeys;
      // Without the buyer's consent to reassignment, the pool must not be told it may hand the request back.
      req = workerE2E.reassign
        ? sealed.request
        : { ...sealed.request, headers: Object.fromEntries(Object.entries(sealed.request.headers).filter(([name]) => name.toLowerCase() !== WORKER_REASSIGN_HEADER)) };
    };

    let startTime = Date.now();
    // The caller already got bytes of the latest attempt's stream: from then on its answer can't be replaced.
    let streamedToCaller = false;
    // Images of another size than asked for are not the answer: they are not paid for (see `extractImageResponseUsage`),
    // and when all are, the caller gets an error instead, and can ask another seller. An answer is read once for all that.
    const requestedSize = options?.controlPlane ? undefined : requestedImageSize(plainReq);
    let checkedAnswer: { body: Uint8Array; images: CheckedImageAnswer | null } | null = null;
    const checkedImagesOf = (answer: SerializedHttpResponse): CheckedImageAnswer | null => {
      if (checkedAnswer?.body !== answer.body) checkedAnswer = { body: answer.body, images: checkSizedImageAnswer(requestedSize, answer) };
      return checkedAnswer.images;
    };
    const imageSizeMismatchOf = (answer: SerializedHttpResponse): ImageSizeMismatch | null => checkedImagesOf(answer)?.sizeMismatch ?? null;
    const withoutWrongImages = (answer: SerializedHttpResponse): SerializedHttpResponse => {
      const mismatch = imageSizeMismatchOf(answer);
      return mismatch?.everyImage ? imageSizeMismatchResponse(req.requestId, mismatch) : answer;
    };
    // Whether the latest attempt reached the wire: a create given up before it is sent was never the seller's to accept.
    let attemptSent = false;
    /** The seller's channel the latest attempt was sent on: a 402 that names none is about that one. */
    let sentOn: SentOnChannel | undefined;
    // Paid work in flight sizes the buyer's reserve top-ups (see beginPaidRequest) and flags unconfirmed opening reserves.
    const bpm = isFreeService ? undefined : this._deps.negotiator?.bpm;

    const timeoutMs = this._config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // How long an attempt waits for its answer to start: a streaming caller waits at least 90 s.
    const initialResponseTimeoutMs = callbacks ? Math.max(timeoutMs, 90_000) : timeoutMs;
    const executeRequest = (): Promise<SerializedHttpResponse> => new Promise<SerializedHttpResponse>((resolve, reject) => {
      const session = sealed;
      streamedToCaller = false;
      const configuredMaxBuffer = this._config.maxStreamBufferBytes;
      const maxStreamBufferBytes =
        configuredMaxBuffer !== undefined && Number.isFinite(configuredMaxBuffer)
          ? Math.max(1, Math.floor(configuredMaxBuffer))
          : DEFAULT_MAX_STREAM_BUFFER_BYTES;
      const maxStreamDurationMs = Math.max(1, this._config.maxStreamDurationMs ?? DEFAULT_MAX_STREAM_DURATION_MS);
      const streamIdleTimeoutMs = Math.max(timeoutMs, 60_000);
      let settled = false;
      let stream: ActiveStream | null = null;
      // Whether onResponseStart got the stream's opening frame, or needs none.
      let startShown = false;
      // Whether the caller was told of the stream, by its opening frame or a chunk.
      let streamShown = false;
      // The whole answer in plaintext, once it arrived: a callback that is shown it can still end the request.
      let arrived: SerializedHttpResponse | null = null;
      // Whether a frame was turned down unread, or the stream stopped coming, so what arrived is not all there.
      let frameDropped = false;
      const releaseBuffers = (): void => {
        if (stream?.kind === 'buffered') {
          stream.buffer.clear();
          stream.sealed?.wire.clear();
        }
        stream = null;
      };
      const isDownload = videoRoute?.action === 'retrieve' && req.headers[VIDEO_DOWNLOAD_STREAM_HEADER] === VIDEO_DOWNLOAD_STREAM_VERSION;
      let requestSent = false;
      let activeTimeout: ReturnType<typeof setTimeout> | null = null;
      let activeTimeoutMs = initialResponseTimeoutMs;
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
      const beginSettlement = (): boolean => {
        if (settled) return false;
        settled = true;
        if (activeTimeout) clearTimeout(activeTimeout);
        cleanupAbortListener();
        cleanupConnectionListener();
        return true;
      };
      const onConnectionStateChange = (state: ConnectionState): void => {
        if (state !== ConnectionState.Closed && state !== ConnectionState.Failed) {
          return;
        }
        if (settled) return;
        abandonUnfinished(new Error(`Connection to ${peer.peerId} ${state.toLowerCase()} during request ${req.requestId}`));
        mux.cancelProxyRequest(req.requestId);
      };

      const onAbort = (): void => {
        if (settled) return;
        debugWarn(`[BuyerRequest] Request ${req.requestId.slice(0, 8)} aborted by caller`);
        const callerGaveUp = (abortSignal?.reason as { name?: unknown } | undefined)?.name === 'AbortError';
        abandon(new Error(`Request ${req.requestId} aborted`), callerGaveUp);
        mux.cancelProxyRequest(req.requestId);
      };
      /** What arrived of a stream, in plaintext, taken out of its buffer. */
      const takeStreamed = (): SerializedHttpResponse => ({
        ...(stream?.start ?? { requestId: req.requestId, statusCode: 200, headers: {} }),
        body: stream?.kind === 'buffered'
          ? stream.buffer.takeUint8Array(stream.start.statusCode < 400 && !stream.sealed ? stream.start.body : undefined)
          : new Uint8Array(0),
      });
      /** End the request without an answer. What arrived is judged first, as what the seller may bill for it. */
      const abandon = (error: Error, callerGaveUp = false): void => {
        if (!beginSettlement()) return;
        // That can store a refusal, which can fail: the request ends all the same, with that failure.
        let outcome: unknown = error;
        try {
          recordAbandonedAnswer(callerGaveUp);
        } catch (failure) {
          outcome = failure;
        } finally {
          releaseBuffers();
          reject(outcome);
        }
      };
      /** End the request as its answer stopped coming: a stream can have broken off within an image event. */
      const abandonUnfinished = (error: Error): void => {
        if (stream && stream.start.statusCode < 400) frameDropped = true;
        abandon(error);
      };
      const recordAbandonedAnswer = (callerGaveUp: boolean): void => {
        if (!requestSent || !negotiator || isFreeService) return;
        const sized = requestedSize !== undefined;
        if (!callerGaveUp && !sized) return;
        const partial = arrived ?? takeStreamed();
        const mismatch = imageSizeMismatchOf(partial);
        // What was not read may have held an image of the wrong size: the channel is treated as if it did.
        if (mismatch || (frameDropped && sized)) negotiator.bpm.disputeChannel(peer.peerId);
        if (isCoveredByFreeAllowance(partial)) return;
        // An ordinary seller is not told, so it may finish the generation and bill it (a colony pool is told,
        // but may have finished first): bound that by what the request allows. Only when the caller gave the
        // request up (see RequestExecutionOptions.signal): a timeout or a closed connection is the seller's
        // to cause, and counting it would pay a seller for answering nothing. Images of the wrong size that
        // arrived are refused however the request ended.
        if (callerGaveUp) {
          negotiator.estimateCostFromPartialResponse(peer, req, partial, requestedService, sentPricing, mismatch);
        } else if (mismatch) {
          negotiator.bpm.recordDeliveredResponse(peer.peerId, req.requestId, { costUsdc: 0n, cutOff: true, refused: mismatch.everyImage ? 'all' : 'some' });
        }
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
          debugWarn(
            `[BuyerRequest] Request ${req.requestId.slice(0, 8)} timed out after ${Date.now() - startTime}ms `
            + `(timeout=${activeTimeoutMs}ms, stream=${callbacks ? "true" : "false"}, streamStarted=${stream !== null ? "true" : "false"}, buffered=${stream?.kind === 'buffered' ? (stream.sealed ? 0 : stream.start.body.length) + stream.buffer.byteLength : 0}b)`,
          );
          abandonUnfinished(new Error(`Request ${req.requestId} timed out`));
          mux.cancelProxyRequest(req.requestId);
        }, ms);
      };

      resetTimeout(initialResponseTimeoutMs);

      // `clientStartBody`: the start-frame body of an error stream, for the client's copy only. Passed by
      // the stream's end alone, never read from `errorStartBody`: an answer can still end in a whole
      // response after a stream started, and that one has no start frame.
      const finish = (response: SerializedHttpResponse, raw: SerializedHttpResponse = response, clientStartBody?: Uint8Array): void => {
        if (!beginSettlement()) return;
        releaseBuffers();
        const cleaned = stripPeerControlledResponseHeaders(stripStreamingHeader(response));
        if (clientStartBody && clientStartBody.length > 0) streamedErrorStartBodies.set(cleaned, clientStartBody);
        // Receipts verify against the full wire response (sealed bytes, or opening frame + chunks for live streams).
        wireResponse = raw === response ? null : stripPeerControlledResponseHeaders(stripStreamingHeader(raw));
        debugLog(`[BuyerRequest] Response for ${req.requestId.slice(0, 8)}: status=${cleaned.statusCode} (${Date.now() - startTime}ms, ${cleaned.body.length}b)`);
        resolve(cleaned);
      };

      const fail = (error: Error): void => {
        frameDropped = true;
        abandon(error);
      };
      /**
       * Dispute the channel for an answer to a sized request that is not all there: what is missing may have held an
       * image of the wrong size. False when that could not be stored, which ends the request.
       */
      const refuseUnread = (): boolean => {
        if (!negotiator || isFreeService || requestedSize === undefined) return true;
        try {
          negotiator.bpm.disputeChannel(peer.peerId);
          return true;
        } catch (error) {
          fail(error as Error);
          return false;
        }
      };
      const failStreamBufferLimit = (): void => {
        mux.cancelProxyRequest(req.requestId);
        fail(buyerFault(
          `Stream ${req.requestId} exceeded max buffered size (${maxStreamBufferBytes} bytes)`,
          'buyer-stream-limit',
        ));
      };
      // A worker stream the buyer rejects ends for the client with an error event, after the deltas it already had.
      const failSealedStream = (message: string, before?: Uint8Array): void => {
        // Known before the callback: it can end the request itself, or throw.
        frameDropped = true;
        try {
          if (stream?.kind === 'buffered' && stream.forward) {
            callbacks?.onResponseChunk?.({ requestId: req.requestId, data: concatChunks([before ?? new Uint8Array(0), workerStreamFailedEvent(message)]), done: false });
          }
        } finally {
          fail(peerFault(message, 'peer-protocol-violation'));
        }
      };

      // A paid request can wait at the seller while an opening reserve lands on-chain. When it
      // may, that wait cannot be told apart from the seller's own time. If the read fails, the
      // request still goes out, untimed, and a 402 that names no channel is not taken for one
      // about the live channel.
      let openingReservePending = false;
      if (negotiator && bpm) {
        try {
          sentOn = sentOnChannel(bpm, peer.peerId);
          openingReservePending = sentOn.opening;
        } catch (error) {
          debugWarn(`[BuyerRequest] Could not read the payment state to time ${req.requestId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
          sentOn = { channelId: null, opening: true };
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
          if (isDownload && stream !== null && !metadata.streamingStart) {
            fail(new Error('Video download interrupted'));
            return;
          }
          if (streamShown && !metadata.streamingStart && (response.statusCode === 402 || response.statusCode === 429)) {
            // Either can send the request again, and the caller would see a second answer start.
            fail(peerFault(`Seller answered ${response.statusCode} after it started streaming ${req.requestId}`, 'peer-protocol-violation'));
            return;
          }
          if (metadata.streamingStart) {
            if (isDownload) {
              let hash: ReturnType<typeof createStreamingResponseHash>;
              const onChunk = callbacks?.onResponseChunk;
              try {
                if (stream !== null || !callbacks || !onChunk || response.statusCode !== 200 || response.body.length || response.headers[VIDEO_DOWNLOAD_STREAM_HEADER] !== VIDEO_DOWNLOAD_STREAM_VERSION || response.headers['content-type'] !== 'video/mp4') throw new Error('Invalid video stream');
                hash = createStreamingResponseHash(stripPeerControlledResponseHeaders(response), this._config.maxVideoDownloadBytes);
              } catch (error) {
                mux.cancelProxyRequest(req.requestId);
                fail(error as Error);
                return;
              }
              const start = stripPeerControlledResponseHeaders(stripStreamingHeader(response));
              stream = { kind: 'download', start, hash, onChunk: onChunk.bind(callbacks) };
              debugLog(`[BuyerRequest] Stream started for ${req.requestId.slice(0, 8)}; idle-timeout=${streamIdleTimeoutMs}ms`);
              resetTimeout(streamIdleTimeoutMs);
              callbacks.onResponseStart?.(start, { streaming: true });
              return;
            }
            if (stream !== null) {
              mux.cancelProxyRequest(req.requestId);
              if (stream.kind === 'buffered' && stream.sealed) {
                failSealedStream(`Duplicate stream start for ${req.requestId}`);
              } else {
                fail(peerFault(`Duplicate stream start for ${req.requestId}`, 'peer-protocol-violation'));
              }
              return;
            }
            const nextStreamSession = (response.headers['content-type'] ?? '').includes('text/event-stream') ? session : null;
            // A worker's successful answer streams only as sealed SSE; anything else would skip decryption and verification.
            if (session && response.statusCode < 400 && !nextStreamSession) {
              mux.cancelProxyRequest(req.requestId);
              fail(peerFault(`Worker stream for ${req.requestId} is not sealed SSE`, 'peer-protocol-violation'));
              return;
            }
            // Its bytes arrive only as sealed chunks: a start-frame body would reach the client unauthenticated.
            if (session && response.statusCode < 400 && response.body.length > 0) {
              mux.cancelProxyRequest(req.requestId);
              fail(peerFault(`Worker stream for ${req.requestId} started with an unsealed body`, 'peer-protocol-violation'));
              return;
            }
            const acceptedStream = response.statusCode < 400;
            const forward = acceptedStream && Boolean(callbacks?.onResponseChunk);
            const enforceBufferLimit = !forward || nextStreamSession !== null;
            // An error stream never reaches the client, its first frame included. Not a worker's: a sealed
            // stream's start-frame body is not authenticated.
            const errorStartBody = !acceptedStream && !nextStreamSession && response.body.length > 0 ? response.body : undefined;
            const retainedStartBytes = nextStreamSession ? 0 : response.body.length;
            if (enforceBufferLimit && retainedStartBytes > maxStreamBufferBytes) {
              failStreamBufferLimit();
              return;
            }
            const remainingBudget = Math.max(0, maxStreamBufferBytes - retainedStartBytes);
            const start = stripPeerControlledResponseHeaders(stripStreamingHeader(response));
            stream = {
              kind: 'buffered',
              start,
              startedAtMs: Date.now(),
              forward,
              errorStartBody,
              buffer: new BoundedChunkBuffer(enforceBufferLimit ? remainingBudget : undefined),
              sealed: nextStreamSession
                ? {
                    session: nextStreamSession,
                    wire: new BoundedChunkBuffer(remainingBudget),
                    endHold: forward ? new WorkerStreamEndHold() : null,
                  }
                : null,
            };
            debugLog(`[BuyerRequest] Stream started for ${req.requestId.slice(0, 8)}; idle-timeout=${streamIdleTimeoutMs}ms`);
            resetTimeout(streamIdleTimeoutMs);
            // A caller that takes no chunks gets the answer whole: when its images can still turn out wrong, it is
            // shown the start only then, with the status it ends with.
            startShown = forward || start.body.length > 0 || requestedSize === undefined;
            if (acceptedStream && startShown && callbacks?.onResponseStart) {
              streamShown = true;
              if (start.body.length > 0) streamedToCaller = true;
              // Its own copy of the bytes: receipts and metering read these when the stream ends.
              callbacks.onResponseStart({ ...start, body: new Uint8Array(start.body) }, { streaming: true });
            }
            return;
          }

          let plainResponse = response;
          if (session) {
            try {
              plainResponse = { ...response, body: session.openBody(response.body, response.statusCode) };
              // Only the pool's own errors may arrive unsealed.
              if (response.statusCode < 400 && !session.verified) throw new Error('unsealed success');
              if (!session.usageConsistent) throw new Error('usage mismatch');
            } catch {
              fail(peerFault(`Worker response for ${req.requestId} failed verification`, 'peer-protocol-violation'));
              return;
            }
          }
          // It takes the place of a stream that never ended, or is itself one that ended inside an event.
          const unread = (stream !== null && stream.start.statusCode < 400) || checkedImagesOf(plainResponse)?.endsInEvent;
          if (unread && !refuseUnread()) return;
          arrived = plainResponse;
          // A reserve 429 may be retried: its start is given only if it becomes the answer.
          if (!isChannelReserveInFlight(plainResponse)) {
            callbacks?.onResponseStart?.(
              adaptPeerResponse(withoutWrongImages(
                stripPeerControlledResponseHeaders(stripStreamingHeader(plainResponse)),
              )),
              { streaming: false },
            );
          }
          finish(plainResponse, response);
        },
        async (chunk) => {
          if (settled) return;
          const active = stream;
          if (!active) return;

          if (active.kind === 'download') {
            try {
              // Downloads have no total duration limit; the idle timeout below ends stalled transfers.
              resetTimeout(streamIdleTimeoutMs);
              active.hash.update(chunk.data);
              await active.onChunk(chunk);
              if (chunk.done) finish({ ...active.start, body: new Uint8Array(0), streamedBody: active.hash.finish() });
            } catch (error) {
              mux.cancelProxyRequest(req.requestId);
              fail(error as Error);
            }
            return;
          }

          resetTimeout(streamIdleTimeoutMs);

          if (Date.now() - active.startedAtMs > maxStreamDurationMs) {
            mux.cancelProxyRequest(req.requestId);
            fail(new Error(`Stream ${req.requestId} exceeded max duration (${maxStreamDurationMs}ms)`));
            return;
          }

          if (active.sealed) {
            // The wire bytes are kept for the response receipt: bound them too, since events
            // the opener ignores add wire bytes without any plaintext.
            if (!active.sealed.wire.tryAppend(chunk.data)) {
              failStreamBufferLimit();
              return;
            }
            try {
              chunk = { ...chunk, data: active.sealed.session.pushStream(chunk.data, active.start.statusCode) };
            } catch {
              mux.cancelProxyRequest(req.requestId);
              failSealedStream(`Worker stream for ${req.requestId} failed verification`);
              return;
            }
            // A sealed stream counts only if the worker's end marker verified and the billed usage is the worker's.
            if (chunk.done && active.start.statusCode < 400 && (!active.sealed.session.verified || !active.sealed.session.usageConsistent)) {
              failSealedStream(
                `Worker stream for ${req.requestId} ${active.sealed.session.verified ? 'billed usage that differs from its worker\'s' : 'ended without its end marker'}`,
                active.sealed.endHold?.push(chunk.data),
              );
              return;
            }
          }

          if (!active.buffer.tryAppend(chunk.data)) {
            failStreamBufferLimit();
            return;
          }

          if (active.forward) {
            // A worker stream's end reaches the client only with its last chunk, once that verified.
            const endHold = active.sealed?.endHold;
            let outgoing = chunk;
            if (endHold) {
              const data = endHold.push(chunk.data);
              outgoing = { ...chunk, data: chunk.done ? concatChunks([data, endHold.release()]) : data };
            }
            streamShown = true;
            if (outgoing.data.length > 0) streamedToCaller = true;
            callbacks?.onResponseChunk?.(outgoing);
          }
          if (settled) return;

          if (!chunk.done) return;

          // Live callers receive opening bytes in onResponseStart and only chunks in the resolved body (with no
          // onResponseStart, nothing gave them the opening bytes, so the resolved body holds them too);
          // unsealed error streams keep chunks only on the response (for receipts/metering) and pass
          // opening bytes separately for the client's copy; accepted buffered streams keep start + chunks.
          const includeStartInBody = !(active.forward && callbacks?.onResponseStart) && !active.sealed && active.start.statusCode < 400;
          const body = includeStartInBody
            ? active.buffer.takeUint8Array(active.start.body)
            : active.buffer.takeUint8Array();
          const verificationBody = active.sealed
            ? active.sealed.wire.takeUint8Array()
            : (active.forward && !includeStartInBody && active.start.body.length > 0
              ? (body.length === 0 ? active.start.body : concatChunks([active.start.body, body]))
              : undefined);
          const whole = active.sealed ? body : verificationBody ?? body;
          if (checkedImagesOf({ ...active.start, body: whole })?.endsInEvent && !refuseUnread()) return;
          arrived = { ...active.start, body };
          if (!startShown && active.start.statusCode < 400) {
            callbacks?.onResponseStart?.(adaptPeerResponse(withoutWrongImages(arrived)), { streaming: false });
          }
          finish(
            { ...active.start, body },
            verificationBody !== undefined ? { ...active.start, body: verificationBody } : undefined,
            active.errorStartBody,
          );
        },
        // The seller is told when a request is cancelled: a colony pool's worker stops and frees its
        // slot, and a request still waiting at the seller for room on the channel never starts. A seller
        // that does not act on it ignores it (an ordinary provider call already running goes on).
        // Control-plane calls (a pool's assign call) are not.
        options?.controlPlane ? undefined : { cancelRemotely: true },
      );
      // Only once the send returned: one that throws (a closed connection) never left.
      attemptSent = true;
    });

    // A control-plane call is never charged, so it is not named to the payment manager.
    const paidRequestId = negotiator ? req.requestId : undefined;
    // Provider video APIs may use HTTP 402 for their own errors; only start
    // Antseed payment negotiation when the response is our payment contract.
    const startsPaymentNegotiation = (answer: SerializedHttpResponse): boolean => answer.statusCode === 402
      && Boolean(negotiator)
      && !externalSpendingAuth
      && (!videoRoute || isPaymentRequired402(answer));
    const executeCountedRequest = async (): Promise<SerializedHttpResponse> => {
      bpm?.beginPaidRequest(peer.peerId, paidRequestId);
      let answered = false;
      attemptSent = false;
      // Tell the payment manager whether the worker's sealed answer verified:
      // a NeedAuth for the request waits for this before it is signed.
      const delivered = (session: SealedWorkerRequest | null): void => {
        if (!session) return;
        const verified = session.verified && session.usageConsistent;
        this._deps.negotiator?.bpm?.recordWorkerDelivery(peer.peerId, plainReq.requestId, verified ? session.usage : null, session.worker);
      };
      const attempt = async (newWorkers = false): Promise<{ answer: SerializedHttpResponse; session: SealedWorkerRequest | null }> => {
        try {
          await sealForAttempt(newWorkers);
        } catch (error) {
          // Its chosen workers are released even when sealing failed after choosing them.
          if (sealed || reserved) this._deps.negotiator?.bpm?.recordWorkerDelivery(peer.peerId, plainReq.requestId, null);
          throw error;
        }
        const session: SealedWorkerRequest | null = sealed;
        // Whether this attempt, the latest, reaches the wire.
        attemptSent = false;
        try {
          return { answer: await executeRequest(), session };
        } catch (error) {
          if (session) this._deps.negotiator?.bpm?.recordWorkerDelivery(peer.peerId, plainReq.requestId, null);
          throw error;
        }
      };
      try {
        let first: Awaited<ReturnType<typeof attempt>>;
        try {
          first = await attempt();
        } catch (error) {
          // The channel credits as many workers as one can, and the pool now assigns others: settle
          // and close it (its workers are paid with it), then take them on a new channel.
          if ((error as { code?: unknown })?.code !== WORKER_SLOTS_FULL_CODE || !negotiator) throw error;
          const bpm = negotiator.bpm;
          const channelId = bpm?.getActiveSession(peer.peerId)?.sessionId;
          if (!channelId || !bpm?.workerSlotsFull(peer.peerId)) throw error;
          debugLog(`[BuyerRequest] channel ${channelId.slice(0, 18)}... credits the most workers it can; closing it for a new one`);
          // The retry is metered at the route it was priced on, not the new session's pricing, which may hold
          // another provider's rate: its billing must outlive the channel.
          const billing = bpm.getRequestBilling(plainReq.requestId);
          await negotiator.requestChannelClose(peer.peerId, conn, { channelId });
          if (billing && !bpm.getRequestBilling(plainReq.requestId)) {
            const { context, requestFacts, unitModel, tokenPricing, estimatedCostUsdc } = billing;
            bpm.trackRequestBilling(plainReq.requestId, {
              context,
              ...(requestFacts ? { requestFacts } : {}),
              ...(unitModel ? { unitModel } : {}),
              ...(tokenPricing ? { tokenPricing } : {}),
              ...(estimatedCostUsdc !== undefined ? { estimatedCostUsdc } : {}),
            });
          }
          first = await attempt();
        }
        let { answer, session } = first;
        // Handed back unsent (its worker busy, another free): encrypted for another of the held
        // workers and sent again (a pool assigns up to 3), only when the buyer opted into that:
        // nothing but the pool's word says the first worker never read it.
        for (let reassigned = 0; workerE2E?.reassign && session && isWorkerReassign(answer) && reassigned < 2; reassigned++) {
          for (const worker of session.recipients) handedBack.add(worker.toLowerCase());
          delivered(session);
          ({ answer, session } = await attempt(true));
        }
        if (session && isWorkerUnavailable(answer)) {
          // None of the assigned workers could take it (the pool already tried each).
          workerE2E!.forget(peer.peerId, workerService!);
          // Take new ones, once, only if the buyer already lets several workers read a request.
          if (workerE2E!.failover) {
            delivered(session);
            ({ answer, session } = await attempt(true));
          }
        }
        answered = true;
        try {
          // Price what arrived before anything else runs: the seller's NeedAuth
          // for it is the next frame, travels on another mux, and is judged
          // against this. A 402 the buyer retries leaves nothing to charge.
          if (negotiator && !isFreeService && !startsPaymentNegotiation(answer)) {
            // A live stream's answer keeps only the chunks, but usage the seller bills (an Anthropic
            // message_start's input and cache tokens) can sit in its opening frame: read the full wire
            // response. A worker's is sealed on the wire, and its plaintext is all in the answer.
            const whole = session ? answer : wireResponse ?? answer;
            this._estimatePaidCost(negotiator, peer, plainReq, whole, requestedService, Date.now() - startTime, sentPricing, checkedImagesOf(whole));
          }
        } finally {
          // Only after it is priced: a NeedAuth waiting on the verification must find what is owed for it.
          delivered(session);
        }
        return answer;
      } finally {
        bpm?.endPaidRequest(peer.peerId, paidRequestId, answered, attemptSent);
      }
    };
    // Before the buyer's first payment on a channel, a seller turns away a request that would take
    // the unpaid work running on it past the reserve (a retryable 429): the buyer pays as each answer
    // completes, so the same seller takes it once the first answer is paid. Retried on that seller,
    // on every route, after its `retry-after`, with a fresh response deadline for each attempt, while
    // the request's time budget lasts and the caller has not given it up; then the 429 is returned.
    // The budget is the same limit an attempt has for its answer to start (at least 90 s for a stream),
    // counted from the first reserve 429, so the time an earlier step took (a channel opened for a
    // 402) leaves it whole.
    let retryBudgetEndsAt: number | null = null;
    // A reserve 429's start reaches the caller's callbacks only once it is the answer: one that is
    // retried is never shown (see the whole-response path in executeRequest).
    const giveUpReserveRetry = (answer: SerializedHttpResponse): SerializedHttpResponse => {
      callbacks?.onResponseStart?.(adaptPeerResponse(answer), { streaming: false });
      return answer;
    };
    const executeWithReserveRetry = async (): Promise<SerializedHttpResponse> => {
      // Only this buyer's own requests running on the seller can fill that reserve: attempts made
      // while none runs count against this allowance (in total, not in a row); then the 429 is returned.
      let idleRetriesLeft = RESERVE_IN_FLIGHT_IDLE_ATTEMPTS;
      for (let attempt = 1; ; attempt++) {
        const answer = await executeCountedRequest();
        if (!isChannelReserveInFlight(answer)) return answer;
        if (attempt >= RESERVE_IN_FLIGHT_MAX_ATTEMPTS) return giveUpReserveRetry(answer);
        if (mux.activeRequestCount() === 0) {
          if (idleRetriesLeft === 0) return giveUpReserveRetry(answer);
          idleRetriesLeft -= 1;
        }
        retryBudgetEndsAt ??= Date.now() + initialResponseTimeoutMs;
        const delayMs = reserveInFlightRetryMs(answer);
        if (Date.now() + delayMs >= retryBudgetEndsAt) return giveUpReserveRetry(answer);
        debugLog(`[BuyerRequest] ${peer.peerId.slice(0, 12)}... has unpaid requests in flight on its channel; retrying ${req.requestId.slice(0, 8)} in ${delayMs}ms (attempt ${attempt + 1})`);
        if (!await abortableDelay(delayMs, options?.signal)) throw new Error(`Request ${req.requestId} aborted`);
        startTime = Date.now();
      }
    };
    const response = await executeWithReserveRetry();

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

    // The answer the caller gets: the first attempt's, or the retry's once a 402 is paid.
    let finalResponse = response;
    if (negotiator && startsPaymentNegotiation(response)) {
      // Parallel requests can leave the seller's spend several requests ahead
      // of the signed cumulative. Keep catching up while the gap shrinks or
      // the seller accepts more: other requests finishing can widen the gap
      // even while the buyer is paying.
      let paymentResponse = response;
      for (let retry = 1; ; retry++) {
        if (options?.onPaymentWait) {
          // A throw rejects the request here, before anything is signed or reserved.
          options.onPaymentWait();
          if (options.signal?.aborted) throw new Error(`Request ${req.requestId} aborted`);
        }
        const result = await negotiator.handle402(paymentResponse, peer, conn, req, sentOn);
        if (result.action === 'return') {
          return adaptPeerResponse(result.response);
        }
        startTime = Date.now();
        const retriedResponse = await executeWithReserveRetry();
        const previous = catchUpState(paymentResponse);
        const current = catchUpState(retriedResponse);
        if (current == null || previous == null) {
          finalResponse = retriedResponse;
          break;
        }
        const progressing = current.gap < previous.gap || current.accepted > previous.accepted;
        if (!progressing || retry >= MAX_CATCH_UP_RETRIES) {
          return adaptPeerResponse(catchUpIncompleteResponse(retriedResponse));
        }
        paymentResponse = retriedResponse;
      }
    }

    const videoDelivered = this._recordVideoDelivery(peer, finalResponse, trackedVideoRetrieve, videoDuration, videoRoute, videoJobId, req.requestId);
    this._recordResponseAuth(
      peer,
      req,
      wireResponse ?? finalResponse,
      requestedService,
      verificationMux,
      options?.captureResponseAuthPreimages === true,
    );
    // Read whole, as it was priced: a live stream's answer lacks the opening frame, a worker's wire bytes are sealed.
    const mismatch = imageSizeMismatchOf(sealed ? finalResponse : wireResponse ?? finalResponse);
    const answer = streamedToCaller ? finalResponse : withoutWrongImages(finalResponse);
    if (mismatch && answer === finalResponse) options?.onImageSizeMismatch?.(mismatch);
    return withVideoDelivered(adaptPeerResponse(answer), videoDelivered);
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
    elapsedMs: number,
    sentPricing: SelectedBillingRoute['tokenPricing'] | null,
    checkedImages: CheckedImageAnswer | null,
  ): void {
    const { requestId } = request;
    if (isCoveredByFreeAllowance(response)) {
      debugLog(`[BuyerRequest] ${peer.peerId.slice(0, 12)}... served ${service ?? 'request'} from its free allowance`);
      negotiator.bpm.markRequestCovered(peer.peerId, requestId);
      // Nothing is owed for it, but on a paid channel the seller's total may still hold a charge for it.
      if (checkedImages?.sizeMismatch) negotiator.bpm.disputeChannel(peer.peerId);
      return;
    }
    negotiator.estimateCostFromResponse(peer, response, service, requestId, request.body, elapsedMs, sentPricing, checkedImages);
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

  /**
   * A request that moves on to another seller keeps its ID, and one receipt is kept per ID: the one of the latest answer,
   * even when an earlier seller's receipt is stored already or arrives after it, or the latest answer has none.
   */
  private _supersedeReceipt(requestId: string): void {
    const earlier = this._awaitedReceipts.get(requestId);
    if (earlier) earlier.superseded = true;
    this._awaitedReceipts.delete(requestId);
    for (const id of new Set([requestId, ...this._oldestReceiptsToDrop(RECEIPT_DROPS_AT_ONCE - 1)])) this._dropReceipt(id);
    this._receiptDropRetry = 0;
    this._retryReceiptDrops();
  }

  /** The next deletes to try, at most `count`. */
  private _oldestReceiptsToDrop(count: number): string[] {
    const requestIds: string[] = [];
    for (const requestId of this._receiptsToDrop) {
      if (requestIds.length >= count) break;
      requestIds.push(requestId);
    }
    return requestIds;
  }

  /** Try this delete, and return whether it went through. One that fails goes behind the others that are left. */
  private _dropReceipt(requestId: string): boolean {
    this._receiptsToDrop.delete(requestId);
    try {
      this._deps.verificationStorage?.deleteResponseAuth?.(requestId);
      return true;
    } catch (err) {
      debugWarn(`[BuyerRequest] Failed to drop the earlier ResponseAuth of ${requestId.slice(0, 8)}: ${err instanceof Error ? err.message : err}`);
      if (this._receiptsToDrop.size < MAX_RECEIPTS_TO_DROP) this._receiptsToDrop.add(requestId);
      return false;
    }
  }

  /** Try all deletes that are left again later. It ends once none went through for all of RECEIPT_DROP_RETRIES_MS. */
  private _retryReceiptDrops(): void {
    const delayMs = RECEIPT_DROP_RETRIES_MS[this._receiptDropRetry];
    if (this._receiptDropTimer || this._receiptsToDrop.size === 0 || delayMs === undefined) return;
    this._receiptDropRetry += 1;
    this._dropReceiptsAfter(delayMs);
  }

  /**
   * After `delayMs`, try the `count` oldest deletes, by default all there are then: some at a time, so that other work goes
   * on in between. One that fails goes behind them, for the next round.
   */
  private _dropReceiptsAfter(delayMs: number, count?: number): void {
    this._receiptDropTimer = setTimeout(() => {
      this._receiptDropTimer = null;
      const due = count ?? this._receiptsToDrop.size;
      const requestIds = this._oldestReceiptsToDrop(Math.min(due, RECEIPT_DROPS_AT_ONCE));
      for (const id of requestIds) if (this._dropReceipt(id)) this._receiptDropRetry = 0;
      const left = due - requestIds.length;
      if (left > 0 && requestIds.length > 0) this._dropReceiptsAfter(0, left);
      else this._retryReceiptDrops();
    }, delayMs);
    // It keeps no process running.
    (this._receiptDropTimer as { unref?: () => void }).unref?.();
  }

  private _recordResponseAuth(
    peer: BuyerPeerView,
    request: SerializedHttpRequest,
    response: SerializedHttpResponse,
    requestedService: string | undefined,
    verificationMux: VerificationMux,
    capturePreimages: boolean,
  ): void {
    this._supersedeReceipt(request.requestId);
    if (!shouldExpectResponseAuth(peer, response, requestedService)) {
      return;
    }
    // Snapshot the headers: callers add headers to the returned response
    // (e.g. x-antseed-seller-peer), which would otherwise change what the
    // late-arriving ResponseAuth is verified against.
    response = { ...response, headers: { ...response.headers } };
    const advertisedService = requestedService ?? 'unknown';
    const expectedChannelId = this._deps.negotiator?.bpm?.getResponseAuthChannelId(peer.peerId, request.requestId)
      ?? this._deps.negotiator?.bpm?.getActiveSession(peer.peerId)?.sessionId
      ?? null;
    const attempt = { superseded: false };
    this._awaitedReceipts.set(request.requestId, attempt);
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

        if (!attempt.superseded) {
          this._deps.verificationStorage?.insertResponseAuth({
            ...payload,
            receivedAt: Date.now(),
            verified: verification.valid,
            verificationError: verification.reason ?? null,
            requestPreimage: capturePreimages ? encodeHttpRequest(request) : null,
            responsePreimage: capturePreimages
              ? encodeHttpResponse(stripStreamingHeader(response))
              : null,
          }, { sellerPeerId: peer.peerId, requestedService: advertisedService });
          // It took the place of the one to drop.
          this._receiptsToDrop.delete(request.requestId);
        }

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
      })
      .finally(() => {
        if (this._awaitedReceipts.get(request.requestId) === attempt) this._awaitedReceipts.delete(request.requestId);
      });
  }
}

/**
 * The requested service: on a routing protocol whose paths name no service, the peer's single
 * service of that protocol; else `service`/`model` from a JSON or multipart body.
 */
function extractRequestedService(peer: BuyerPeerView, request: SerializedHttpRequest): string | undefined {
  const routingProtocol = routingProtocolForPath(request.path);
  if (routingProtocol && routingWireProtocol(routingProtocol).oneServicePerSeller) {
    return findRoutingService(peer.providerServiceApiProtocols, routingProtocol)?.serviceId;
  }
  if (nativeVideoRoute(request)) return requestService(request);
  const parsed = extractRequestBodyFields(request.headers, request.body);
  const service = parsed?.service ?? parsed?.model;
  if (typeof service === 'string' && service.length > 0) return service;
  return undefined;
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
  const named = requestedProvider
    ? providers.find((candidate) => candidate.toLowerCase() === requestedProvider)
    : undefined;
  if (named) {
    return providerOffersService(peer, named, service) ? named : null;
  }
  // No provider named, or one the peer does not announce (a pin from before
  // sellers announced provider IDs, or a plugin name): choose one.

  // Mirrors the seller's matchProvider: a native video request needs a
  // provider serving its protocol, and takes the first one, so a job's
  // retrieves reach the provider that accepted it whatever its health is now.
  // Other requests prefer a provider whose self health check is not failing.
  const videoRoute = nativeVideoRoute(request);
  const eligible = providers.filter((provider) =>
    providerOffersService(peer, provider, service)
    && (!videoRoute || Boolean(peer.providerServiceApiProtocols?.[provider]?.services[service]?.includes(videoRoute.protocol))),
  );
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

function isZeroTokenPricing(pricing: SelectedBillingRoute["tokenPricing"]): boolean {
  return Boolean(
    pricing
    && pricing.inputUsdPerMillion === 0
    && pricing.outputUsdPerMillion === 0
    && (pricing.cachedInputUsdPerMillion == null || pricing.cachedInputUsdPerMillion === 0),
  );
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

/** The pause a CHANNEL_RESERVE_IN_FLIGHT_CODE answer asks for, in whole seconds, capped. */
function reserveInFlightRetryMs(response: SerializedHttpResponse): number {
  const header = (response.headers['retry-after'] ?? response.headers['Retry-After'])?.trim();
  const seconds = header && /^\d+$/.test(header) ? Number(header) : null;
  if (seconds === null) return RESERVE_IN_FLIGHT_DEFAULT_RETRY_MS;
  return Math.min(RESERVE_IN_FLIGHT_MAX_RETRY_MS, seconds * 1_000);
}

/** Resolves true after `ms`, or false as soon as `signal` aborts (at once when it already has). */
function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  response: SerializedHttpResponse,
  requestedService: string | undefined,
): boolean {
  if (!requestedService) return false;
  if (response.statusCode === 402) return false;
  return peer.capabilities?.includes(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1) === true;
}

/**
 * Free/paid gate for a resolved billing route. Mirrors the seller's
 * per-request gate (seller-request-handler isFreeService): free iff the
 * resolved token pricing is zero AND the unit model resolved for the selected
 * protocol is absent or free.
 */
function isBillingRouteFree(route: Pick<SelectedBillingRoute, 'tokenPricing' | 'unitModel'>): boolean {
  return isZeroTokenPricing(route.tokenPricing)
    && (!route.unitModel || isFreeUnitBillingModel(route.unitModel));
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
  return isBillingRouteFree(pricing);
}

type TokenPricing = NonNullable<SelectedBillingRoute['tokenPricing']>;

/**
 * The token price a request to `peer` is sent for, from the prices the buyer holds for the peer.
 * A price announced for the request's service comes before any default: its billing route's; the
 * named provider's (in any letter case) for the service; the highest of the providers that price or
 * offer the service, each at its price for it or else its defaults; then the named provider's
 * defaults, the peer's, the highest defaults. Where several apply, the highest of each kind, so
 * the seller, whichever provider serves the request, is paid up to its own price. Each kind is then
 * at most the highest the peer announced for it, though together they can come to more than any one
 * provider's price. Null when the buyer holds none. Never a price from the seller's 402.
 */
function sentTokenPricing(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
  service: string | undefined,
  billingRoute: SelectedBillingRoute | null,
): TokenPricing | null {
  if (billingRoute?.tokenPricing) return billingRoute.tokenPricing;
  const entries = Object.entries(peer.providerPricing ?? {});
  const named = extractRequestedProvider(request);
  const namedEntry = named ? entries.find(([provider]) => provider.toLowerCase() === named)?.[1] : undefined;
  const servicePrices = service
    ? entries
      .filter(([provider, entry]) => entry.services?.[service] || providerOffersService(peer, provider, service))
      .map(([, entry]) => entry.services?.[service] ?? entry.defaults)
      .filter((price): price is TokenPricing => Boolean(price))
    : [];
  const defaults = entries.map(([, entry]) => entry.defaults).filter((price): price is TokenPricing => Boolean(price));
  return (service ? namedEntry?.services?.[service] : undefined)
    ?? highestPricing(servicePrices)
    ?? namedEntry?.defaults
    ?? peerDefaultPricing(peer)
    ?? highestPricing(defaults)
    ?? null;
}

/** The highest of each kind of price among `prices`; the one price itself when there is one. */
function highestPricing(prices: TokenPricing[]): TokenPricing | undefined {
  if (prices.length <= 1) return prices[0];
  const highest = (field: (price: TokenPricing) => number): number => Math.max(...prices.map(field));
  return {
    inputUsdPerMillion: highest((price) => price.inputUsdPerMillion),
    outputUsdPerMillion: highest((price) => price.outputUsdPerMillion),
    cachedInputUsdPerMillion: highest((price) => price.cachedInputUsdPerMillion ?? price.inputUsdPerMillion),
  };
}

/** The token price `request` would be sent to `peer` for (see `sentTokenPricing`); null when the buyer holds none. */
export function requestSentPricing(peer: BuyerPeerView, request: SerializedHttpRequest): TokenPricing | null {
  const { routedService, billingRoute } = resolveRequestBilling(peer, request);
  return sentTokenPricing(peer, request, routedService, billingRoute);
}

function resolveRequestBilling(
  peer: BuyerPeerView,
  request: SerializedHttpRequest,
  controlPlane = false,
): {
  requestedService: string | undefined;
  /** The service the request is routed by: the seller trims the model name, so it is trimmed here too. */
  routedService: string | undefined;
  billingRoute: SelectedBillingRoute | null;
  videoRoute: ReturnType<typeof nativeVideoRoute>;
  freeByPrice: boolean;
} {
  const requestedService = controlPlane ? undefined : extractRequestedService(peer, request);
  // Untrimmed, a padded pool-only model would fall back to another provider and be sent in the clear.
  const routedService = requestedService?.trim() || requestedService;
  const billingRoute = routedService ? selectBillingRoute(peer, request, routedService) : null;
  const videoRoute = nativeVideoRoute(request);
  const freeByPrice = requestedService ? isResolvedServiceFree(peer, requestedService, billingRoute) : false;
  return { requestedService, routedService, billingRoute, videoRoute, freeByPrice };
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
  if (videoRoute && !billingRoute?.unitModel) return false;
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
 * job failed, or a permanent seller-side 413 `video_too_large` exceeding the
 * seller's own download limit (the seller closes the job's channel on both).
 * Other error answers are not: a malformed retrieve, 404, 429, 5xx, or a 413
 * caused only by the buyer's lower limit leaves the job as it is.
 */
export function videoJobEndedWithoutVideo(response: SerializedHttpResponse): boolean {
  if (isPermanentVideoTooLargeResponse(response)) return true;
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
