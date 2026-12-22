import type { TokenProvider } from '@antseed/node';
import type { ProviderRequestRefusal, SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '@antseed/node';
import { ANTSEED_STREAMING_RESPONSE_HEADER } from '@antseed/node';
import { swapAuthHeader, validateRequestService } from './auth-swap.js';
import Bottleneck from 'bottleneck';
import { stripRelayRequestHeaders, stripRelayResponseHeaders } from './http-headers.js';
import { pinnedUpstreamModel } from './pinned-upstream-model.js';
import { serviceAliasKey } from './service-alias.js';
import {
  LANE_REFUSAL_HEADER,
  SELLER_BUSY_CODE,
  SellerLanes,
  promptBoundaries,
  sellerLanesFromEnv,
  type LaneAdmission,
  type LaneRefusal,
  type PromptBoundaries,
} from './seller-lanes.js';
import { SseErrorDetector } from './sse-error.js';

export const DEFAULT_HTTP_TIMEOUT_MS = 5 * 60_000;

/** OpenAI Chat Completions or legacy Completions, at whatever prefix an upstream serves them. */
const COMPLETIONS_PATH = /^[^?]*\/(?:chat\/)?completions\/?(?:\?|$)/i;

export interface RelayConfig {
  /**
   * Upstream redirects. Default 'error': following one would resend the buyer's request, prompt
   * and credentials included, to a destination the seller did not configure.
   */
  redirect?: 'error' | 'follow' | 'manual';
  baseUrl: string;
  authHeaderName: string;
  authHeaderValue: string;
  tokenProvider?: TokenProvider;
  extraHeaders?: Record<string, string>;
  extraHeadersProvider?: () => Promise<Record<string, string> | undefined>;
  maxConcurrency: number;
  allowedServices: string[];
  /** Timeout awaiting upstream headers or further response-body data, not a total stream-duration limit. */
  timeoutMs?: number;
  /** Lowercase header-name prefixes to strip before forwarding upstream. */
  stripHeaderPrefixes?: string[];
  /** Optional lowercase map: announced service -> upstream service. */
  serviceRewriteMap?: Record<string, string>;
  /** Headers set only when the request does not carry them (any case; a blank value counts as missing). */
  defaultHeaders?: Record<string, string>;
  /**
   * A buyer User-Agent that matches is sent upstream; any other buyer User-Agent is still
   * dropped. Only for a login that belongs to one client app, whose upstream
   * reads that app's User-Agent (Anthropic rejects newer models by the Claude Code version in
   * `claude-cli/<version>`). A public API never sets it: bot protection in front of it may refuse
   * a buyer's client. A User-Agent the plugin sets in `extraHeaders` or `extraHeadersProvider` wins.
   */
  forwardClientUserAgent?: RegExp;
  /**
   * Top-level JSON body fields to drop, given the path sent upstream (no query string) and the
   * model the upstream will see (after alias rewrite and pin). For fields the upstream's own
   * standard rejects for that model. Runs before `injectJsonFields`.
   */
  omitJsonFields?: (request: { path: string; model: string | undefined }) => readonly string[];
  /** Fields to deep-merge into the JSON request body before forwarding upstream. */
  injectJsonFields?: Record<string, unknown>;
  /** If true, retry once with a force-refreshed token on 401. Only meaningful for providers with a refreshable tokenProvider (e.g. OAuth). */
  retryOn401?: boolean;
  /** Throttle settings for upstream requests (uses bottleneck). */
  throttle?: {
    /** Minimum time between requests in ms (e.g. 1000 = max 1 req/sec). */
    minTime?: number;
    /** Max concurrent requests to upstream. Overrides maxConcurrency for throttling purposes. */
    maxConcurrent?: number;
    /** Max requests in the reservoir per interval. */
    reservoir?: number;
    /** Reservoir refill interval in ms. */
    reservoirRefreshInterval?: number;
    /** How many requests to add on each refill. */
    reservoirRefreshAmount?: number;
  };
  /** Retry on 500/502/503/504 with exponential backoff. Default: 0 (no retries). */
  retryOn5xx?: number;
  /** Base delay in ms for 5xx retries. Default: 1000. */
  retryBaseDelayMs?: number;
  /** Additional status codes eligible for retry. */
  retryStatusCodes?: number[];
  /**
   * Rewrite request paths before forwarding upstream.
   * Keys are exact incoming paths, values are their replacements.
   * Applied before URL construction; first match wins.
   * Example: `{ "/v1/chat/completions": "/v4/chat/completions" }`
   */
  pathRewrite?: Record<string, string>;
  /**
   * Backup upstreams for the same services, tried in order when an earlier
   * upstream fails before anything reaches the buyer: a network error or
   * timeout, or a status in {@link FAILOVER_STATUS_CODES}. They share this
   * relay's headers, body injection and limits.
   */
  fallbackUpstreams?: RelayFallbackUpstream[];
  /**
   * Seller-side priority lanes over `maxConcurrency` (see seller-lanes.ts). Omitted: from `ANTSEED_SELLER_LANES`,
   * off unless it is set; false: the plain concurrency limit.
   */
  lanes?: boolean;
  /**
   * Optional upstream prompt-cache scope for warm classification, computed from the relayed request.
   * - `undefined` (or omitted): scope warm entries to the authenticated buyer alone.
   * - `null`: this request uses no upstream prompt cache, so it neither matches nor seeds the warm index.
   * - string: combined with the authenticated buyer for the warm index while keeping fairness scoped to the buyer.
   */
  laneWarmScope?: (request: SerializedHttpRequest) => string | null | undefined;
}

export interface RelayFallbackUpstream {
  baseUrl: string;
  /** Auth header value for this upstream. Defaults to the primary upstream's credentials. */
  authHeaderValue?: string;
  /** Lowercase announced service -> upstream model here. Merged over the primary's map. */
  serviceRewriteMap?: Record<string, string>;
  /** Lowercase announced services this upstream serves. Omit to serve every service. */
  services?: string[];
  /** Path rewrites for this upstream. Defaults to the primary's. */
  pathRewrite?: Record<string, string>;
}

/** The services a fallback serves, keyed as the relay reads a request's service; null serves every service. */
function fallbackServiceKeys(services: readonly string[] | undefined): ReadonlySet<string> | null {
  return services ? new Set(services.map(serviceAliasKey)) : null;
}

/** Whether the relay may send a request for `service` to this fallback upstream (the rule it picks fallbacks by). */
export function fallbackServesService(fallback: Pick<RelayFallbackUpstream, 'services'>, service: string): boolean {
  const keys = fallbackServiceKeys(fallback.services);
  return keys === null || keys.has(serviceAliasKey(service));
}

/**
 * Upstream statuses that move a request to the next upstream: auth, credit,
 * missing model, rate limit or quota, and server errors. Request errors such
 * as 400, 413 and 422 come from the buyer's request and are returned as-is.
 */
export const FAILOVER_STATUS_CODES: ReadonlySet<number> = new Set([401, 402, 403, 404, 408, 429, 500, 502, 503, 504, 529]);
/** How long a failed upstream is skipped for a service when it sent no Retry-After. */
export const DEFAULT_UPSTREAM_COOLDOWN_MS = 30_000;
const MAX_UPSTREAM_COOLDOWN_MS = 5 * 60_000;

interface ResolvedUpstream {
  baseUrl: string;
  /** null = the primary's credentials (static header or token provider). */
  authHeaderValue: string | null;
  serviceRewriteMap?: Record<string, string>;
  services: ReadonlySet<string> | null;
  pathRewrite?: Record<string, string>;
  primary: boolean;
}

export interface RelayCallbacks {
  onResponse: (response: SerializedHttpResponse) => void;
  /** A returned promise is awaited before the relay reads more of the upstream stream. */
  onResponseChunk?: (chunk: SerializedHttpResponseChunk) => void | Promise<void>;
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && typeof out[key] === 'object' && out[key] !== null && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/** Case-insensitive header lookup; '' when the header is absent. */
export function getHeader(headers: Record<string, string>, name: string): string {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1] ?? '';
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  const lowerName = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) delete headers[key];
  }
}

function setHeaderDefault(headers: Record<string, string>, name: string, value: string): void {
  if (getHeader(headers, name).trim().length > 0) return;
  deleteHeader(headers, name);
  headers[name] = value;
}

function findNonBlankHeader(headers: Record<string, string> | undefined, name: string): [string, string] | null {
  if (!headers) return null;
  const lowerName = name.toLowerCase();
  let found: [string, string] | null = null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName && value.trim().length > 0) {
      found = [key, value];
    }
  }
  return found;
}

/**
 * Resolves the upstream User-Agent case-insensitively across seller sources
 * (dynamic override > static override > forwarded client > configured default),
 * removing all existing case variants before writing the selected header. With none of them
 * the request names no User-Agent, so the upstream sees fetch's own (`node`), as for any Node
 * client: the buyer's client is not passed on, and the seller announces nothing about itself.
 */
function applySellerUserAgent(
  headers: Record<string, string>,
  sources: ReadonlyArray<Record<string, string> | undefined>,
): void {
  deleteHeader(headers, 'user-agent');
  for (const source of sources) {
    const entry = findNonBlankHeader(source, 'user-agent');
    if (entry) {
      headers[entry[0]] = entry[1];
      return;
    }
  }
}

function multipartBoundary(contentType: string): string {
  const match = /^multipart\/form-data\s*;.*?boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType.trim());
  return (match?.[1] ?? match?.[2] ?? '').trim();
}

/**
 * First non-file value of each named multipart field, trimmed, in one pass over
 * the body. A field missing from the body is missing from the map; an empty
 * one maps to ''.
 */
function readMultipartTextFields(
  body: Uint8Array,
  contentType: string,
  fieldNames: readonly string[],
): Map<string, string> {
  const fields = new Map<string, string>();
  const boundary = multipartBoundary(contentType);
  if (!boundary) return fields;
  const wanted = new Set(fieldNames);
  const text = new TextDecoder('latin1').decode(body);
  const delimiter = `--${boundary}`;
  let index = text.indexOf(delimiter);
  while (index !== -1 && fields.size < wanted.size) {
    index += delimiter.length;
    if (text.startsWith('--', index)) break;
    const headerEnd = text.indexOf('\r\n\r\n', index);
    if (headerEnd === -1) break;
    const next = text.indexOf(`\r\n${delimiter}`, headerEnd + 4);
    if (next === -1) break;
    const headers = text.slice(index, headerEnd);
    const params = /content-disposition:\s*form-data\s*;([^\r\n]*)/i.exec(headers)?.[1] ?? '';
    const name = /name="([^"]*)"/i.exec(params)?.[1] ?? '';
    if (wanted.has(name) && !fields.has(name) && !/filename\s*=/i.test(params)) {
      fields.set(name, new TextDecoder().decode(body.subarray(headerEnd + 4, next)).trim());
    }
    index = next + 2;
  }
  return fields;
}

function setMultipartTextField(
  body: Uint8Array,
  contentType: string,
  fieldName: string,
  value: string,
): Uint8Array | null {
  const boundary = multipartBoundary(contentType);
  if (!boundary || !/^[A-Za-z0-9_.-]+$/.test(fieldName)) return null;
  const text = new TextDecoder('latin1').decode(body);
  const delimiter = `--${boundary}`;
  let index = text.indexOf(delimiter);
  while (index !== -1) {
    index += delimiter.length;
    if (text.startsWith('--', index)) break;
    const headerEnd = text.indexOf('\r\n\r\n', index);
    if (headerEnd === -1) break;
    const next = text.indexOf(`\r\n${delimiter}`, headerEnd + 4);
    if (next === -1) break;
    const headers = text.slice(index, headerEnd);
    const params = /content-disposition:\s*form-data\s*;([^\r\n]*)/i.exec(headers)?.[1] ?? '';
    const name = /name="([^"]*)"/i.exec(params)?.[1] ?? '';
    if (name === fieldName && !/filename\s*=/i.test(params)) {
      const replacement = new TextEncoder().encode(value);
      const out = new Uint8Array(headerEnd + 4 + replacement.length + body.length - next);
      out.set(body.subarray(0, headerEnd + 4), 0);
      out.set(replacement, headerEnd + 4);
      out.set(body.subarray(next), headerEnd + 4 + replacement.length);
      return out;
    }
    index = next + 2;
  }

  const finalDelimiter = `${delimiter}--`;
  const finalIndex = text.lastIndexOf(finalDelimiter);
  if (finalIndex === -1) return null;
  const insertion = new TextEncoder().encode(
    `${delimiter}\r\nContent-Disposition: form-data; name="${fieldName}"\r\n\r\n${value}\r\n`,
  );
  const out = new Uint8Array(finalIndex + insertion.length + body.length - finalIndex);
  out.set(body.subarray(0, finalIndex), 0);
  out.set(insertion, finalIndex);
  out.set(body.subarray(finalIndex), finalIndex + insertion.length);
  return out;
}

export class HttpRelay {
  private readonly _config: RelayConfig;
  private readonly _callbacks: RelayCallbacks;
  private readonly _validationServices: ReadonlySet<string>;
  private readonly _limiter: Bottleneck | null;
  private readonly _upstreams: ResolvedUpstream[];
  /** `${upstreamIndex}:${service}` -> time until which that upstream is tried last for the service. */
  private readonly _cooldownUntil = new Map<string, number>();
  private readonly _loggedOmissions = new Set<string>();
  private _activeCount = 0;
  private readonly _lanes: SellerLanes | null;
  private _lanesLoggedAt = -Infinity;
  private _lanesLoggedStats = '';

  constructor(config: RelayConfig, callbacks: RelayCallbacks) {
    this._config = config;
    this._callbacks = callbacks;
    this._limiter = config.throttle
      ? new Bottleneck({
          minTime: config.throttle.minTime,
          maxConcurrent: config.throttle.maxConcurrent,
          reservoir: config.throttle.reservoir,
          reservoirRefreshInterval: config.throttle.reservoirRefreshInterval,
          reservoirRefreshAmount: config.throttle.reservoirRefreshAmount,
        })
      : null;
    this._lanes = (config.lanes ?? sellerLanesFromEnv()) ? new SellerLanes(config.maxConcurrency) : null;
    const rewriteValues = Object.values(config.serviceRewriteMap ?? {});
    this._validationServices = new Set([
      ...config.allowedServices.map((m) => m.trim().toLowerCase()),
      ...rewriteValues.map((m) => m.trim().toLowerCase()),
    ]);
    this._upstreams = [
      {
        baseUrl: config.baseUrl,
        authHeaderValue: null,
        serviceRewriteMap: config.serviceRewriteMap,
        services: null,
        pathRewrite: config.pathRewrite,
        primary: true,
      },
      ...(config.fallbackUpstreams ?? []).map((fallback): ResolvedUpstream => ({
        baseUrl: fallback.baseUrl,
        authHeaderValue: fallback.authHeaderValue ?? null,
        serviceRewriteMap: config.serviceRewriteMap || fallback.serviceRewriteMap
          ? { ...config.serviceRewriteMap, ...fallback.serviceRewriteMap }
          : undefined,
        services: fallbackServiceKeys(fallback.services),
        pathRewrite: fallback.pathRewrite ?? config.pathRewrite,
        primary: false,
      })),
    ];
  }

  getActiveCount(): number {
    return this._activeCount;
  }

  private _sendError(requestId: string, statusCode: number, error: string): void {
    this._callbacks.onResponse({
      requestId,
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error })),
    });
  }

  /** Whether requests over the limit wait in the lanes instead of getting a 429 at once. */
  get queuesRequests(): boolean {
    return this._lanes !== null;
  }

  /**
   * Whether the lanes would refuse this request at once, asked before the seller negotiates payment: a cold request
   * from a buyer is refused when the cold lane is full. A warm request is never refused here.
   *
   * `prepareRequest` turns the request into the one `handleRequest` gets (null: none, nothing to refuse). It runs only
   * when the cold lane would refuse, so a provider that rewrites its requests reads no body while it has room.
   */
  checkRequest(
    request: SerializedHttpRequest,
    prepareRequest?: (request: SerializedHttpRequest) => SerializedHttpRequest | null,
  ): ProviderRequestRefusal | null {
    const lanes = this._lanes;
    if (!lanes) return null;
    const buyer = laneBuyerOf(request);
    // The service matters only while one has its own limit, so an idle relay reads no body.
    const serviceOf = (r: SerializedHttpRequest, body: JsonBody): string => (lanes.hasServiceCaps ? laneServiceOf(r, body) : '');
    let prepared = request;
    let body = new JsonBody(request);
    const service = serviceOf(request, body);
    if (!lanes.wouldRefuseCold(buyer, service)) return null;
    if (prepareRequest) {
      const rewritten = prepareRequest(request);
      if (!rewritten) return null;
      prepared = rewritten;
      body = new JsonBody(prepared);
      const preparedService = serviceOf(prepared, body);
      if (preparedService !== service && !lanes.wouldRefuseCold(buyer, preparedService)) return null;
    }
    const warmKey = laneWarmKeyOf(buyer, prepared, this._config.laneWarmScope);
    if (warmKey && lanes.classify(warmKey, lanePromptOf(prepared, body)).warm) return null;
    return { statusCode: 429, code: SELLER_BUSY_CODE, message: LANE_BUSY_MESSAGE, headers: { [LANE_REFUSAL_HEADER]: 'cold_full' } };
  }

  /**
   * Lane state for the seller's log: on the first request, then at most every 10 s when the limit, a queue or a
   * refusal count changed. Arrivals alone do not count, so steady traffic that never waits logs nothing more.
   */
  private _logLanes(lanes: SellerLanes): void {
    const now = Date.now();
    if (now - this._lanesLoggedAt < 10_000) return;
    const { stats } = lanes;
    const state = [
      lanes.cap, lanes.queued, stats.warmQueued, stats.coldQueued, stats.refusedWarmFull,
      stats.refusedColdFull, stats.queueDropped, stats.ceffDrops, stats.ceffRaises,
    ].join(',');
    if (state === this._lanesLoggedStats) return;
    this._lanesLoggedAt = now;
    this._lanesLoggedStats = state;
    console.log(`[seller-lanes] ${lanes.describe()} stats=${JSON.stringify(stats)}`);
  }

  async handleRequest(request: SerializedHttpRequest, signal?: AbortSignal): Promise<void> {
    // Validate service against pre-computed set (normalized at construction time).
    const jsonBody = new JsonBody(request);
    const validationError = validateRequestService(request, this._validationServices, jsonBody.read);
    if (validationError) {
      this._sendError(request.requestId, 403, validationError);
      return;
    }

    // Check concurrency: the seller's lanes, or the plain limit.
    const lanes = this._lanes;
    let laneService = '';
    let laneWarmKey: string | null = null;
    let lanePrompt: PromptBoundaries | null = null;
    let laneAdmission: LaneAdmission | undefined;
    if (lanes) {
      const laneBuyer = laneBuyerOf(request);
      laneService = laneServiceOf(request, jsonBody);
      laneWarmKey = laneWarmKeyOf(laneBuyer, request, this._config.laneWarmScope);
      lanePrompt = laneWarmKey ? lanePromptOf(request, jsonBody) : null;
      const { warm, matchedTokens } = laneWarmKey
        ? lanes.classify(laneWarmKey, lanePrompt)
        : { warm: false, matchedTokens: 0 };
      laneAdmission = await lanes.acquire({ buyer: laneBuyer, warm, matchedTokens, service: laneService }, signal);
      if (!laneAdmission.admitted) {
        if ('cancelled' in laneAdmission) throw buyerDisconnectedError();
        this._logLanes(lanes);
        this._callbacks.onResponse(sellerBusyResponse(request.requestId, laneAdmission.refusal));
        return;
      }
      // The buyer can leave between the slot being granted and this line: its request never starts.
      if (signal?.aborted) {
        lanes.release(laneAdmission);
        throw buyerDisconnectedError();
      }
    } else if (this._activeCount >= this._config.maxConcurrency) {
      this._sendError(request.requestId, 429, 'Max concurrency reached');
      return;
    }

    // Increment active count
    this._activeCount++;
    // The status the buyer got, for the lanes' service time (none when the relay answered with its own error).
    let deliveredStatus: number | undefined;

    try {
      if (lanes) this._logLanes(lanes);
      const service = this._upstreams.length > 1 ? serviceOfRequest(request, jsonBody) : '';
      const candidates = this._candidateUpstreams(service);
      for (const [position, { upstream, index }] of candidates.entries()) {
        const isLast = position === candidates.length - 1;
        let attempt: UpstreamAttempt | undefined;
        try {
          try {
            attempt = await this._fetchUpstream(request, upstream, jsonBody);
          } catch (err) {
            if (isLast) throw err;
            this._coolDown(index, service, null);
            this._logFailover(service, upstream, candidates[position + 1]!.upstream, err instanceof Error ? err.message : String(err));
            continue;
          }
          if (!isLast && FAILOVER_STATUS_CODES.has(attempt.response.status)) {
            this._coolDown(index, service, attempt.response.headers.get('retry-after'));
            this._logFailover(service, upstream, candidates[position + 1]!.upstream, `HTTP ${attempt.response.status}`);
            continue;
          }
          if (!isStreamingAttempt(attempt)) {
            // Buffer a complete response before delivering it, so a connection that
            // drops mid-body can still fail over: nothing has reached the buyer yet.
            try {
              attempt.body = await readUpstreamBody(attempt);
            } catch (err) {
              const error = attempt.signal.aborted ? attempt.signal.reason : err;
              if (isLast) throw error;
              this._coolDown(index, service, null);
              this._logFailover(service, upstream, candidates[position + 1]!.upstream, error instanceof Error ? error.message : String(error));
              continue;
            }
          }
          if (attempt.response.status < 400) {
            this._cooldownUntil.delete(`${index}:${service}`);
          }
          // Only the answer the buyer gets tells the lanes the upstream is busy: one that failed over did not.
          // Scope overload shedding and cap reductions to this service on multi-service relays or when any
          // service-scoped fallback exists; only cut the relay-wide limit when capacity is purely shared.
          if (lanes && (attempt.response.status === 429 || attempt.response.status === 503)) {
            const sharedCapacity = this._config.allowedServices.length <= 1
              && this._upstreams.every((u) => u.services === null);
            lanes.upstreamStatus(attempt.response.status, { service: laneService, sharedCapacity });
          }
          // A stream the upstream cut or ended with an SSE error is neither a completed prompt nor a service time.
          if (await this._deliver(request, attempt)) {
            deliveredStatus = attempt.response.status;
            // A completed answer: the upstream now caches this prompt for this buyer/cache session.
            if (lanes && laneWarmKey && deliveredStatus >= 200 && deliveredStatus < 300) {
              lanes.recordCompleted(laneWarmKey, lanePrompt);
            }
          }
          return;
        } finally {
          // fetch() resolves at headers, not at the end of the body. Keep its
          // idle timeout alive through buffering/streaming, then release it on every
          // completion, failure, or failover (including an unread error body).
          attempt?.dispose();
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const sanitized = errMsg.replace(/sk-ant-[a-zA-Z0-9_-]+/g, 'sk-***');
      this._sendError(request.requestId, 502, `Upstream error: ${sanitized}`);
    } finally {
      this._activeCount--;
      lanes?.release(laneAdmission, deliveredStatus);
    }
  }

  /** Upstreams that serve `service`, in configured order, with ones cooling down after a failure moved last. */
  private _candidateUpstreams(service: string): Array<{ upstream: ResolvedUpstream; index: number }> {
    const serving = this._upstreams
      .map((upstream, index) => ({ upstream, index }))
      .filter(({ upstream }) => upstream.services === null || upstream.services.has(service));
    if (serving.length <= 1) return serving;
    const now = Date.now();
    const cooling = (index: number) => (this._cooldownUntil.get(`${index}:${service}`) ?? 0) > now;
    return [
      ...serving.filter(({ index }) => !cooling(index)),
      ...serving.filter(({ index }) => cooling(index)),
    ];
  }

  private _coolDown(index: number, service: string, retryAfter: string | null): void {
    this._cooldownUntil.set(`${index}:${service}`, Date.now() + cooldownMs(retryAfter));
  }

  private _logFailover(service: string, from: ResolvedUpstream, to: ResolvedUpstream, reason: string): void {
    console.warn(
      `[http-relay] ${service || 'request'}: ${from.primary ? 'primary' : 'fallback'} upstream ${hostOf(from.baseUrl)} failed (${reason}); trying fallback ${hostOf(to.baseUrl)}`,
    );
  }

  /**
   * Once per model and field set: a seller should see that it happens, not every request.
   * The model is the buyer's text, so it is quoted and cut, and the set is capped.
   */
  private _logOmittedFields(model: string | undefined, fields: readonly string[]): void {
    const name = JSON.stringify((model ?? '').slice(0, 80));
    const key = `${name}:${fields.join(',')}`;
    if (this._loggedOmissions.has(key) || this._loggedOmissions.size >= 100) return;
    this._loggedOmissions.add(key);
    console.warn(`[http-relay] ${name}: dropped ${fields.join(', ')} (the upstream rejects them for this model)`);
  }

  private async _fetchUpstream(request: SerializedHttpRequest, upstream: ResolvedUpstream, jsonBody: JsonBody): Promise<UpstreamAttempt> {
    // Every decision below reads the path fetch will send, so a decision and the URL cannot disagree.
    const { pathname, search } = new URL(`http://local${request.path.startsWith('/') ? '' : '/'}${request.path}`);
    const requestPath = `${pathname}${search}`;
    const upstreamPath = upstream.pathRewrite?.[requestPath] ?? requestPath;

    // Resolve dynamic auth token if provider uses OAuth / keychain
    let effectiveConfig: { authHeaderName: string; authHeaderValue: string; extraHeaders?: Record<string, string> } = {
      authHeaderName: this._config.authHeaderName,
      authHeaderValue: upstream.authHeaderValue ?? this._config.authHeaderValue,
      extraHeaders: this._config.extraHeaders,
    };
    if (upstream.authHeaderValue === null && this._config.tokenProvider) {
      const freshToken = await this._config.tokenProvider.getToken();
      // Preserve Bearer prefix for OAuth providers that use Authorization header
      const isBearer = this._config.authHeaderName === 'authorization';
      const headerValue = isBearer ? `Bearer ${freshToken}` : freshToken;
      effectiveConfig = { ...effectiveConfig, authHeaderValue: headerValue };
    }
    let providedHeaders: Record<string, string> | undefined;
    if (this._config.extraHeadersProvider) {
      providedHeaders = await this._config.extraHeadersProvider();
      if (providedHeaders && Object.keys(providedHeaders).length > 0) {
        effectiveConfig = {
          ...effectiveConfig,
          extraHeaders: {
            ...(effectiveConfig.extraHeaders ?? {}),
            ...providedHeaders,
          },
        };
      }
    }

    // Swap auth headers. applySellerUserAgent then drops the buyer's User-Agent so script UAs
    // (e.g. Python-urllib) never reach upstreams behind Cloudflare, while letting seller plugins
    // supply their own via extraHeadersProvider/extraHeaders/defaultHeaders.
    let swappedRequest = swapAuthHeader(request, effectiveConfig);
    const headers = swappedRequest.headers;
    for (const [name, value] of Object.entries(this._config.defaultHeaders ?? {})) {
      setHeaderDefault(headers, name, value);
    }
    // Only a buyer that is the login's own client app keeps its User-Agent (`forwardClientUserAgent`).
    const clientUserAgent = getHeader(request.headers, 'user-agent').trim();
    // `search`, not `test`: `test` moves the `lastIndex` of a `g` or `y` regex, so every other request would miss.
    const forwardPattern = this._config.forwardClientUserAgent;
    const forwardedClient = clientUserAgent && forwardPattern && clientUserAgent.search(forwardPattern) >= 0
      ? { 'user-agent': clientUserAgent }
      : undefined;
    applySellerUserAgent(headers, [providedHeaders, this._config.extraHeaders, forwardedClient, this._config.defaultHeaders]);
    const pinnedModel = pinnedUpstreamModel(request);

    // Normalize the requested service into the upstream model for both JSON
    // and multipart Images API requests. Multipart edits otherwise bypass
    // alias rewriting and some upstreams report the model as missing.
    if (swappedRequest.method !== 'GET' && swappedRequest.method !== 'HEAD') {
      const contentType = getHeader(swappedRequest.headers, 'content-type');
      if (/^multipart\/form-data/i.test(contentType.trim())) {
        const fields = readMultipartTextFields(swappedRequest.body, contentType, ['service', 'model', 'modelId']);
        const requestedService = getHeader(swappedRequest.headers, 'x-antseed-service').trim()
          || fields.get('service')
          || fields.get('model')
          || '';
        if (requestedService) {
          const rewrittenService = upstream.serviceRewriteMap?.[requestedService.toLowerCase()]?.trim();
          const upstreamModel = pinnedModel || rewrittenService || requestedService;
          // Venice's multi-image edit names the model `modelId` and rejects a `model` field.
          const modelField = !fields.has('model') && fields.has('modelId') ? 'modelId' : 'model';
          const rewrittenBody = setMultipartTextField(swappedRequest.body, contentType, modelField, upstreamModel);
          if (rewrittenBody) swappedRequest = { ...swappedRequest, body: rewrittenBody };
        }
      } else {
        try {
          const decoded = jsonBody.read() as Record<string, unknown>;
          const transformed: Record<string, unknown> = { ...decoded };

          // Read from both "model" (upstream API compat) and "service" (native) fields
          const requestedService = (transformed.service ?? transformed.model) as string | undefined;

          if (upstream.serviceRewriteMap && typeof requestedService === 'string' && requestedService.trim().length > 0) {
            const rewrittenService = upstream.serviceRewriteMap[requestedService.trim().toLowerCase()];
            if (typeof rewrittenService === 'string' && rewrittenService.trim().length > 0) {
              transformed.model = rewrittenService.trim();
            }
          }

          if (pinnedModel) {
            transformed.model = pinnedModel;
          }

          // Normalize: if client sent "service" without "model", copy to "model" for upstream API compat.
          if (transformed.service !== undefined && transformed.model === undefined) {
            transformed.model = transformed.service;
          }
          // Remove the "service" field — upstream APIs don't understand it.
          delete transformed.service;

          // Force `stream_options.include_usage = true` on streaming OpenAI Chat
          // Completions requests. Without this, strict OpenAI-spec upstreams
          // (e.g. api.minimax.io) return SSE streams with no `usage` chunk,
          // and the seller has no figure to bill by.
          //
          // We only touch completions paths on a streaming request, and we
          // preserve the caller's other `stream_options` fields. A caller's
          // `include_usage:false` does not count: the figure is what the
          // answer is billed by. Operators can still disable it via
          // `injectJsonFields` below if they really need to.
          if ((COMPLETIONS_PATH.test(requestPath) || COMPLETIONS_PATH.test(upstreamPath)) && transformed.stream) {
            const existing = transformed.stream_options && typeof transformed.stream_options === 'object' && !Array.isArray(transformed.stream_options)
              ? transformed.stream_options as Record<string, unknown>
              : {};
            transformed.stream_options = { ...existing, include_usage: true };
          }

          if (this._config.omitJsonFields) {
            const upstreamModel = typeof transformed.model === 'string' ? transformed.model : undefined;
            const dropped = this._config.omitJsonFields({ path: upstreamPath.split('?')[0] ?? upstreamPath, model: upstreamModel })
              .filter((field) => field in transformed);
            for (const field of dropped) delete transformed[field];
            if (dropped.length > 0) this._logOmittedFields(upstreamModel, dropped);
          }

          // Body injection targets chat-style APIs. Image and speech APIs
          // reject unknown fields (Venice validates them strictly).
          const lowerPath = requestPath.toLowerCase();
          const isMediaRequest = lowerPath.startsWith('/v1/images/') || lowerPath.startsWith('/v1/audio/');
          const merged = this._config.injectJsonFields && !isMediaRequest
            ? deepMerge(transformed, this._config.injectJsonFields)
            : transformed;

          swappedRequest = { ...swappedRequest, body: new TextEncoder().encode(JSON.stringify(merged)) };
        } catch {
          // Not JSON — leave body unchanged
        }
      }
    }
    // The body is written; what was parsed from it is not held while the upstream answers.
    jsonBody.release();

    // Build upstream URL
    const base = upstream.baseUrl.replace(/\/+$/, '');
    const url = `${base}${upstreamPath}`;

    // Build fetch headers, stripping hop-by-hop and provider-specific prefixes
    const stripPrefixes = this._config.stripHeaderPrefixes ?? [];
    const fetchHeaders = stripRelayRequestHeaders(swappedRequest.headers, {
      stripHeaderPrefixes: stripPrefixes,
    });

    const timeoutMs = this._config.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

    const doFetch = async (headers: Record<string, string>): Promise<UpstreamAttempt> => {
      const controller = new AbortController();
      let paused = false;
      const timeout = setTimeout(() => {
        if (!paused) controller.abort(new Error(`Upstream request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const refreshTimeout = () => {
        paused = false;
        if (!controller.signal.aborted) timeout.refresh();
      };
      try {
        const response = await fetch(url, {
          redirect: this._config.redirect ?? 'error',
          method: swappedRequest.method,
          headers,
          // A view, not a copy: fetch takes its own copy of the bytes.
          body: swappedRequest.method !== 'GET' && swappedRequest.method !== 'HEAD'
            ? Buffer.from(swappedRequest.body.buffer, swappedRequest.body.byteOffset, swappedRequest.body.byteLength)
            : undefined,
          signal: controller.signal,
        });
        refreshTimeout();
        return {
          response, headers, url, signal: controller.signal, refreshTimeout,
          pauseTimeout: () => {
            paused = true;
          },
          dispose: () => {
            clearTimeout(timeout);
            controller.abort();
          },
        };
      } catch (error) {
        clearTimeout(timeout);
        if (controller.signal.aborted) {
          throw controller.signal.reason;
        }
        throw error;
      }
    };

    let currentHeaders = fetchHeaders;
    const maxRetries = this._config.retryOn5xx ?? 0;
    const baseDelay = this._config.retryBaseDelayMs ?? 1000;
    const retryableStatusCodes = new Set(this._config.retryStatusCodes ?? []);

    const runFetch = this._limiter
      ? (headers: Record<string, string>) => this._limiter!.schedule(() => doFetch(headers))
      : doFetch;

    const fetchWithRetries = async (): Promise<UpstreamAttempt> => {
      let lastError: unknown;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          const delay = baseDelay * (2 ** (attempt - 1));
          await new Promise((resolve) => setTimeout(resolve, delay));
        }

        try {
          const result = await runFetch(currentHeaders);
          if (attempt === maxRetries || (result.response.status < 500 && !retryableStatusCodes.has(result.response.status))) {
            return result;
          }
          result.dispose();
        } catch (error) {
          lastError = error;
          if (attempt === maxRetries) {
            throw error;
          }
        }
      }

      throw (lastError instanceof Error ? lastError : new Error('Upstream request failed after retries'));
    };

    let result = await fetchWithRetries();

    if (result.response.status === 401 && upstream.authHeaderValue === null && this._config.retryOn401 && this._config.tokenProvider?.forceRefresh) {
      result.dispose();
      const refreshedToken = await this._config.tokenProvider.forceRefresh();
      const isBearer = this._config.authHeaderName === 'authorization';
      const newHeaderValue = isBearer ? `Bearer ${refreshedToken}` : refreshedToken;
      let retryHeaders: Record<string, string> = {
        ...currentHeaders,
        [this._config.authHeaderName]: newHeaderValue,
      };
      let refreshedHeaders: Record<string, string> | undefined;
      if (this._config.extraHeadersProvider) {
        refreshedHeaders = await this._config.extraHeadersProvider();
        if (refreshedHeaders) {
          retryHeaders = { ...retryHeaders, ...refreshedHeaders };
        }
      }
      // A refresh that names no User-Agent keeps the one the plugin supplied for the first attempt.
      applySellerUserAgent(retryHeaders, [refreshedHeaders, providedHeaders, this._config.extraHeaders, forwardedClient, this._config.defaultHeaders]);
      // The same filter as the first request, so the retry sends upstream only what it would.
      currentHeaders = stripRelayRequestHeaders(retryHeaders, {
        stripHeaderPrefixes: stripPrefixes,
      });
      result = await fetchWithRetries();
    }

    // The attempt's timeout handlers keep this scope reachable until the response is delivered,
    // and nothing fetches again: let go of the body written for the upstream.
    swappedRequest = { ...swappedRequest, body: new Uint8Array(0) };
    return result;
  }

  /**
   * Delivers a chunk that closes a stream and waits for it to be taken. A delivery that rejects
   * is dropped: the stream is ending either way, and there is no one left to tell.
   */
  private async _deliverClosingChunk(chunk: SerializedHttpResponseChunk): Promise<void> {
    const delivered = this._callbacks.onResponseChunk?.(chunk);
    try {
      await delivered;
    } catch {
      // The buyer is gone.
    }
  }

  /**
   * Delivers the answer: false when the upstream's stream broke off (sending `event: error`) or when a 2xx SSE
   * stream emitted an upstream application error (`response.failed`, `event: error`, `{"error":{...}}`).
   */
  private async _deliver(request: SerializedHttpRequest, attempt: UpstreamAttempt): Promise<boolean> {
    const { response: fetchResponse, url } = attempt;
    const isSSE = isStreamingAttempt(attempt);

    // Build response headers, stripping hop-by-hop and encoding headers.
    // Node.js fetch auto-decompresses gzip/br responses, so we must strip
    // content-encoding to prevent the client from double-decompressing.
    const responseHeaders = stripRelayResponseHeaders(fetchResponse);

    if (isSSE && fetchResponse.body) {
      responseHeaders[ANTSEED_STREAMING_RESPONSE_HEADER] = '1';
      this._callbacks.onResponse({
        requestId: request.requestId,
        statusCode: fetchResponse.status,
        headers: responseHeaders,
        body: new Uint8Array(0),
      });

      const reader = fetchResponse.body.getReader();
      let totalStreamBytes = 0;
      /** The last two bytes streamed (LF is 10): whether a cut stream left a line or an event open. */
      let tail: number[] = [10, 10];
      let completed = true;
      const streamError = this._lanes && fetchResponse.status >= 200 && fetchResponse.status < 300
        ? new SseErrorDetector()
        : null;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          attempt.refreshTimeout();
          totalStreamBytes += value.byteLength;
          streamError?.observe(value);
          if (value.byteLength > 0) tail = [...tail, ...value.subarray(-2)].slice(-2);
          // Waiting here leaves the rest of the stream with the upstream instead of in memory.
          const delivered = this._callbacks.onResponseChunk?.({
            requestId: request.requestId,
            data: value,
            done: false,
          });
          if (delivered) {
            // The upstream is not what is slow here: its deadline starts again once the buyer has the chunk.
            attempt.pauseTimeout();
            await delivered;
            attempt.refreshTimeout();
          }
        }
      } catch (err) {
        completed = false;
        const error = attempt.signal.aborted ? attempt.signal.reason : err;
        await this._deliverClosingChunk({
          requestId: request.requestId,
          // A stream cut mid-line or mid-event is closed first, so the error frame reads as an event of its own.
          data: new TextEncoder().encode(
            `${tail[1] !== 10 ? '\n\n' : tail[0] !== 10 ? '\n' : ''}event: error\ndata: ${error instanceof Error ? error.message : 'stream error'}\n\n`
          ),
          done: false,
        });
      }
      streamError?.finish();
      if (totalStreamBytes < 300) {
        // Never the stream itself: a seller's logs hold no part of an answer.
        let model = 'unknown';
        try { model = JSON.parse(new TextDecoder().decode(request.body))?.model ?? 'unknown'; } catch {}
        console.warn(`[http-relay] Short stream (${totalStreamBytes}b) model="${model}" url=${url.split('?')[0]}`);
      }

      await this._deliverClosingChunk({
        requestId: request.requestId,
        data: new Uint8Array(0),
        done: true,
      });
      return completed && !streamError?.failed;
    } else {
      // Complete response
      const body = attempt.body ?? await readUpstreamBody(attempt);
      this._callbacks.onResponse({
        requestId: request.requestId,
        statusCode: fetchResponse.status,
        headers: responseHeaders,
        body,
      });
      return true;
    }
  }
}

interface UpstreamAttempt {
  response: Response;
  headers: Record<string, string>;
  url: string;
  signal: AbortSignal;
  /** Activity resets the body timeout without capping a healthy stream's duration. */
  refreshTimeout: () => void;
  /** Stop the body timeout until the next `refreshTimeout`, while nothing is being read from the upstream. */
  pauseTimeout: () => void;
  /** Clear the deadline and abort any unread response body before discarding it. */
  dispose: () => void;
  /** The complete response body, once buffered for a non-streaming response. */
  body?: Uint8Array;
}

async function readUpstreamBody(attempt: UpstreamAttempt): Promise<Uint8Array> {
  if (!attempt.response.body) return new Uint8Array(0);
  const reader = attempt.response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      attempt.refreshTimeout();
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isStreamingAttempt({ response, headers }: UpstreamAttempt): boolean {
  if (!response.body) return false;
  const contentType = response.headers.get('content-type') ?? '';
  const acceptedSSE = (headers['accept'] ?? '').includes('text/event-stream');
  return contentType.includes('text/event-stream') || (acceptedSSE && !contentType && response.status >= 200 && response.status < 300);
}

const LANE_BUSY_MESSAGE = 'Max concurrency reached';

/** Local lane-busy response matching `@antseed/node`'s `buildSellerBusyResponse` (keeps peer compatibility). */
function sellerBusyResponse(requestId: string, refusal: LaneRefusal): SerializedHttpResponse {
  return {
    requestId,
    statusCode: 429,
    headers: { 'content-type': 'application/json', [LANE_REFUSAL_HEADER]: refusal },
    body: new TextEncoder().encode(JSON.stringify({
      error: { type: SELLER_BUSY_CODE, code: SELLER_BUSY_CODE, message: LANE_BUSY_MESSAGE },
    })),
  };
}

/** Named cancellation error thrown when a buyer disconnects before upstream work begins. */
function buyerDisconnectedError(): Error {
  const err = new Error('Request cancelled: buyer disconnected');
  err.name = 'AbortError';
  return err;
}

/** The buyer the seller stamped on the request, as the lanes key it. */
function laneBuyerOf(request: SerializedHttpRequest): string {
  return getHeader(request.headers, 'x-antseed-buyer-peer-id').trim().toLowerCase();
}

/**
 * The warm-index key for a request: the authenticated buyer alone by default, combined with a provider-supplied
 * cache scope when set, or null when the request has no buyer or no upstream prompt cache.
 */
function laneWarmKeyOf(
  buyer: string,
  request: SerializedHttpRequest,
  laneWarmScope?: RelayConfig['laneWarmScope'],
): string | null {
  if (!buyer) return null;
  if (!laneWarmScope) return buyer;
  const scope = laneWarmScope(request);
  if (scope === null) return null;
  if (scope === undefined) return buyer;
  return `${buyer}\u0000${scope}`;
}

/** The prompt's boundaries for the lanes' warm check, or null when the request has no chat prompt. */
function lanePromptOf(request: SerializedHttpRequest, jsonBody: JsonBody): PromptBoundaries | null {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  try {
    return promptBoundaries(jsonBody.read());
  } catch {
    return null;
  }
}

/**
 * A request's body read as JSON, parsed once for every reader of one relayed request. `release`
 * drops what was parsed; a read after it (an upstream tried after a failover) parses again.
 */
class JsonBody {
  private _parsed: { value: unknown } | { error: unknown } | undefined;

  constructor(private readonly _request: Pick<SerializedHttpRequest, 'body'>) {}

  /** The parsed body. Throws what `JSON.parse` threw when the body is not JSON. */
  readonly read = (): unknown => {
    if (!this._parsed) {
      try {
        this._parsed = { value: JSON.parse(new TextDecoder().decode(this._request.body)) as unknown };
      } catch (error) {
        this._parsed = { error };
      }
    }
    if ('error' in this._parsed) throw this._parsed.error;
    return this._parsed.value;
  };

  release(): void {
    this._parsed = undefined;
  }
}

/** Lowercase service named by a JSON or multipart request body, or '' when there is none. */
function serviceOfRequest(request: SerializedHttpRequest, jsonBody: JsonBody): string {
  if (request.method === 'GET' || request.method === 'HEAD') return '';
  const contentType = getHeader(request.headers, 'content-type');
  if (/^multipart\/form-data/i.test(contentType.trim())) {
    // The header wins, so an image-bearing body is only scanned without one.
    const fromHeader = getHeader(request.headers, 'x-antseed-service').trim();
    if (fromHeader) return fromHeader.toLowerCase();
    const fields = readMultipartTextFields(request.body, contentType, ['service', 'model']);
    return (fields.get('service') || fields.get('model') || '').toLowerCase();
  }
  try {
    const decoded = jsonBody.read() as Record<string, unknown> | null;
    const service = decoded?.service ?? decoded?.model;
    return typeof service === 'string' ? service.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * The service the lanes key a request by: the one the seller stamped, so the check before payment and the request
 * itself use the same one even after a plugin rewrites the model; else the body's.
 */
function laneServiceOf(request: SerializedHttpRequest, jsonBody: JsonBody): string {
  return getHeader(request.headers, 'x-antseed-service').trim().toLowerCase() || serviceOfRequest(request, jsonBody);
}

function cooldownMs(retryAfter: string | null): number {
  const value = retryAfter?.trim();
  if (!value) return DEFAULT_UPSTREAM_COOLDOWN_MS;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return DEFAULT_UPSTREAM_COOLDOWN_MS;
  return Math.min(MAX_UPSTREAM_COOLDOWN_MS, Math.max(1000, ms));
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}
