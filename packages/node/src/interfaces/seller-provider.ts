import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '../types/http.js';
import type { ServiceApiProtocol } from '../types/service-api.js';
import type { ServiceUnitBillingModelsV1 } from '../types/billing.js';
import type { ServiceCapabilities, ServiceHealth } from '../discovery/peer-metadata.js';

/**
 * Set to `1` on a health probe's answer when the provider could not run the
 * probe only because it is busy (every upstream slot for the service taken):
 * the checker takes it as inconclusive, never as the model failing.
 */
export const PROVIDER_BUSY_HEADER = 'x-antseed-provider-busy';

export interface ProviderTokenPricingUsdPerMillion {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Price per million cached input tokens. Defaults to inputUsdPerMillion if not set. */
  cachedInputUsdPerMillion?: number;
}

export interface ProviderPricing {
  defaults: ProviderTokenPricingUsdPerMillion;
  services?: Record<string, ProviderTokenPricingUsdPerMillion>;
}

/** A provider's slot held for one request. The seller releases it once, when the request ends. */
export interface ProviderSlot {
  /** What is left of the time the request may wait in all, in ms, when it got the slot. */
  readonly waitLeftMs: number;
  /**
   * Marks the request as running on this slot. The mark is local to this
   * process: a copy made with a spread keeps it, and it is never sent or logged.
   */
  bind(req: SerializedHttpRequest): void;
  /**
   * Frees the slot for good. `failed` when the request ended in an error,
   * also one inside a stream that started with 200. Calling it again does
   * nothing.
   */
  release(failed?: boolean): void;
}

/** What `Provider.acquireSlot` answers: the slot, or why there is none. */
export type ProviderSlotAnswer =
  | { slot: ProviderSlot }
  | { refused: 'warm_full' | 'cold_full' | 'cancelled' };

/**
 * Interface that seller nodes implement to provide inference.
 *
 * Each provider represents one upstream LLM service (e.g., Anthropic, OpenAI, local LLM).
 * The SDK handles P2P connections, discovery, metering, and payments.
 * You just handle the HTTP request → response conversion.
 */
export interface Provider {
  /** Unique name for this provider (e.g., 'anthropic', 'openai', 'my-local-llm') */
  name: string;

  /** Service IDs this provider supports (e.g., ['claude-sonnet-4-5-20250929', 'claude-opus-4-0-20250514']) */
  services: string[];

  /**
   * False when the provider failed to initialize (e.g. an OAuth refresh
   * failure) and is retained only so a later health check can recover it.
   * The model health checker announces its services as failing until a
   * check passes, then sets this back to true.
   */
  healthCheckAvailable?: boolean;

  /**
   * The seller's self health check result per service, written by the model
   * health checker and signed into metadata (v13+). Absent services have not
   * been checked yet.
   */
  serviceHealth?: Record<string, ServiceHealth>;

  /** Seller pricing in USD per 1M tokens (defaults + optional per-service overrides). */
  pricing: ProviderPricing;

  /** Optional service category tags used for discovery metadata. */
  serviceCategories?: Record<string, string[]>;

  /** Optional per-service API protocol support advertised via discovery metadata. */
  serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;

  /** Optional per-service/protocol unit billing model support advertised via discovery metadata. */
  serviceUnitBillingModels?: ServiceUnitBillingModelsV1;

  /** Optional per-service model capability hints advertised via discovery metadata. */
  serviceCapabilities?: Record<string, ServiceCapabilities>;

  /** Optional peer capabilities the seller advertises because of this provider (e.g. `colony-pool-e2e.v2`). */
  peerCapabilities?: string[];

  /** Maximum concurrent requests this provider can handle */
  maxConcurrency: number;

  /**
   * Handle an incoming inference request and return the response.
   */
  handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse>;

  /**
   * Optional handler for the seller's own model health probes, when they must
   * not take the buyer request path: only the in-process health checker calls
   * it, so nothing a buyer sends (a request ID, a body) can select it. Without
   * it the checker probes through `handleRequest`. A provider too busy to run
   * the probe answers with PROVIDER_BUSY_HEADER.
   */
  handleHealthProbe?(req: SerializedHttpRequest): Promise<SerializedHttpResponse>;

  /**
   * Optional local check of a request the provider would refuse anyway,
   * without calling the upstream: for example a video whose paid `duration`
   * is not the length of its inline source. The seller runs it before any
   * payment step, so a refused request opens no payment channel and costs the
   * buyer nothing. Returns null to serve the request.
   */
  checkRequest?(req: SerializedHttpRequest): ProviderRequestRefusal | null;

  /**
   * Optional: wait for a slot before the request runs, for a provider that
   * queues requests while it is full. The seller calls it once the request is
   * settled for payment, runs the request on the slot and releases it. Absent
   * when the provider queues nothing. `signal` aborts when the buyer leaves;
   * `waitMs` is what an earlier slot of the same request left it to wait.
   */
  acquireSlot?(req: SerializedHttpRequest, options?: { signal?: AbortSignal; waitMs?: number }): Promise<ProviderSlotAnswer>;

  /**
   * Optional, with `acquireSlot`: whether the provider is too full now for a
   * buyer that has no payment channel yet. Queues nothing. The seller asks
   * before it tells the buyer to open a channel.
   */
  refusesNewBuyer?(buyerPeerId: string, service: string): boolean;

  /**
   * Optional streaming request handler. Implementations should call
   * `callbacks.onResponseStart` once, then `callbacks.onResponseChunk`
   * zero or more times (including a final `done=true` chunk).
   *
   * Must resolve with the complete reconstructed response body, except negotiated
   * video downloads, whose body is hashed incrementally by the node.
   */
  handleRequestStream?(
    req: SerializedHttpRequest,
    callbacks: ProviderStreamCallbacks,
  ): Promise<SerializedHttpResponse>;

  /**
   * Optional handler for free control routes under ANTSEED_PROVIDER_CONTROL_PATH
   * (no payment, no metering, rate limited per buyer). Must not run inference.
   */
  handleControlRequest?(req: SerializedHttpRequest): Promise<SerializedHttpResponse>;

  /** Optional startup hook — validate credentials, warm caches, etc. */
  init?(): Promise<void>;

  /**
   * Optional shutdown hook: release what init() opened (listeners, files).
   * AntseedNode.stop() calls it for every registered provider, including after
   * a start() that failed partway; that node then refuses to start again, so a
   * retry takes a new node with freshly initialized providers.
   */
  stop?(): Promise<void>;

  /**
   * Optional: fill, in place, `serviceCapabilities` the seller left unset from
   * the upstream's own free model metadata (for example `reasoningEfforts`).
   * The host calls it once, after a successful `init()` and before the seller
   * announces anything, and only when it can reconcile providers that share a
   * name and filled a shared service differently (as `antseed seller start`
   * does). A host that never calls it announces the configured capabilities.
   * A failed read leaves capabilities as they are; the host ignores a throw.
   */
  fillCapabilities?(): Promise<void>;

  /** Return current and maximum concurrent request counts */
  getCapacity(): { current: number; max: number };

  /**
   * Optional free check of each service the request probe skips, because
   * every request generates and charges for media (image and video): is the
   * model still offered upstream? Implementations call only free upstream
   * endpoints (for example a model list) and answer for each requested
   * service. The model health checker calls it once per sweep.
   */
  checkServiceHealth?(services: string[]): Promise<Record<string, ServiceHealthStatus>>;

  /**
   * Optional free check of the seller's upstream account: is the key valid
   * and the account funded? Called once per sweep, separately from the model
   * check. `unavailable` counts as a failed check for every image and video
   * service of this provider.
   */
  checkUpstreamAccount?(): Promise<UpstreamAccountStatus>;

  /**
   * Optional: called after a paid request is charged to the buyer's channel,
   * with the amount charged. Free and allowance-covered requests are not
   * reported. Lets a provider that fans requests out to several backends
   * (e.g. a colony pool) attribute revenue to the backend that served it.
   */
  onRequestCharged?(charge: ProviderRequestCharge): void;

  /**
   * Optional: whether the answer this provider returned for `req` reached the
   * buyer's connection whole. Called once for each request whose
   * handleRequest(Stream) resolved, after the seller sent the answer's end:
   * true once that end, and everything before it, left this machine; false
   * when the buyer's connection closed first or the seller never sent the
   * end (it failed the request instead).
   */
  onResponseDelivered?(req: SerializedHttpRequest, delivered: boolean): void;

  /**
   * Optional: the node registers a listener here once it announces. The
   * provider calls it after changing `services` in place (e.g. a colony pool
   * whose capacity comes and goes) so the seller re-signs its metadata.
   */
  setServicesChangedListener?(listener: () => void): void;
}

export interface ProviderRequestCharge {
  requestId: string;
  /**
   * The request object passed to `handleRequest(Stream)`, so a provider can
   * tell apart requests from different buyers that reuse a request ID.
   */
  request?: SerializedHttpRequest;
  service?: string;
  /** Amount charged, in USDC base units (6 decimals). */
  costUsdc: bigint;
  inputTokens: number;
  outputTokens: number;
  freshInputTokens: number;
  cachedInputTokens: number;
}

/**
 * Result of `Provider.checkServiceHealth` for one service. `unknown` (the
 * check itself failed or can't tell) never counts against the service.
 */
export type ServiceHealthStatus =
  | { status: 'available' }
  | { status: 'unavailable'; reason: string }
  | { status: 'unknown'; reason?: string };

/**
 * Result of `Provider.checkUpstreamAccount`. `balanceUsd` is the upstream
 * account balance when the provider can read it.
 */
export type UpstreamAccountStatus =
  | { status: 'available'; balanceUsd?: number }
  /** `outOfCredit`: the account's balance is the cause (the seller alerts it as a billing problem). */
  | { status: 'unavailable'; reason: string; outOfCredit?: boolean }
  | { status: 'unknown'; reason?: string };

/** Result of `Provider.checkRequest`: sent to the buyer as `{ error: { code, message } }`. */
export interface ProviderRequestRefusal {
  /** A 4xx status. */
  statusCode: number;
  code: string;
  message: string;
}

export interface ProviderStreamCallbacks {
  signal?: AbortSignal;
  onResponseStart: (response: SerializedHttpResponse) => void;
  onResponseChunk: (chunk: SerializedHttpResponseChunk) => void | Promise<void>;
}
