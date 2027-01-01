import type { TokenProvider } from '@antseed/node';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '@antseed/node';
import { ANTSEED_STREAMING_RESPONSE_HEADER } from '@antseed/node';
import { swapAuthHeader, validateRequestService } from './auth-swap.js';
import Bottleneck from 'bottleneck';
import { stripRelayRequestHeaders, stripRelayResponseHeaders } from './http-headers.js';
import { pinnedUpstreamModel } from './pinned-upstream-model.js';
import { serviceAliasKey } from './service-alias.js';

export const DEFAULT_HTTP_TIMEOUT_MS = 5 * 60_000;

/**
 * Set for a buyer that acts on a 429 itself, by a node that tells it when retries were left out
 * (an older node leaves the buyer's own value): the relay then does not retry an upstream that
 * answers 429, but still tries its `fallbackUpstreams`. Mirrors `RATE_LIMIT_HANDLED_BY_HEADER` and
 * that value in `@antseed/node` (`@antseed/protocol`), so this package still loads under an older node.
 */
export const RATE_LIMIT_HANDLED_BY_HEADER = 'x-antseed-rate-limit-handled-by';
export const RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST = 'buyer+host';
/** On the 429 of a relay that left out its own retries for such a buyer. Mirrors the constant in `@antseed/node` too. */
export const RATE_LIMIT_RETRIES_SKIPPED_HEADER = 'x-antseed-rate-limit-retries-skipped';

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
  /** Additional status codes eligible for retry. A 429 is not retried on the same upstream when the node sets `RATE_LIMIT_HANDLED_BY_HEADER`. */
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
/** The most kept, together, of the 429s held while other upstreams are tried and of a last failure read ahead. */
const MAX_HELD_BODY_BYTES = 64 * 1024;
/** What a last failure is read ahead by before it takes from that, so the 429s keep it: an error event, and not a large body. */
const READ_AHEAD_SPARE_BYTES = 4 * 1024;
/** The longest a last upstream's event stream is kept back for a held 429, and a 429 left to the buyer for its body, however much comes. */
const MAX_READ_AHEAD_MS = 1_000;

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
  private readonly _limiter: RequestLimiter | null;
  private readonly _upstreams: ResolvedUpstream[];
  /** `${upstreamIndex}:${service}` -> time until which that upstream is tried last for the service. */
  private readonly _cooldownUntil = new Map<string, number>();
  private readonly _loggedOmissions = new Set<string>();
  private _activeCount = 0;

  constructor(config: RelayConfig, callbacks: RelayCallbacks) {
    this._config = config;
    this._callbacks = callbacks;
    this._limiter = config.throttle
      ? new RequestLimiter(config.throttle.minTime, {
          maxConcurrent: config.throttle.maxConcurrent,
          reservoir: config.throttle.reservoir,
          reservoirRefreshInterval: config.throttle.reservoirRefreshInterval,
          reservoirRefreshAmount: config.throttle.reservoirRefreshAmount,
        })
      : null;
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

  /** Once `signal` aborts, nothing more is asked of an upstream: what is there already goes out, or an error. */
  async handleRequest(request: SerializedHttpRequest, signal?: AbortSignal): Promise<void> {
    // Validate service against pre-computed set (normalized at construction time).
    const jsonBody = new JsonBody(request);
    const validationError = validateRequestService(request, this._validationServices, jsonBody.read);
    if (validationError) {
      this._sendError(request.requestId, 403, validationError);
      return;
    }

    // Check concurrency
    if (this._activeCount >= this._config.maxConcurrency) {
      this._sendError(request.requestId, 429, 'Max concurrency reached');
      return;
    }

    // Increment active count
    this._activeCount++;

    const held429s = new Held429s();
    const deliverSkipped429 = async (): Promise<boolean> => {
      if (!held429s.whole) return false;
      await this._deliver(request, held429s.whole);
      return true;
    };
    try {
      const service = this._upstreams.length > 1 ? serviceOfRequest(request, jsonBody) : '';
      const candidates = this._candidateUpstreams(service);
      const skippedRetries: SkippedRetries[] = [];
      for (const [position, { upstream, index }] of candidates.entries()) {
        const isLast = position === candidates.length - 1;
        let attempt: UpstreamAttempt | undefined;
        try {
          try {
            attempt = await this._fetchUpstream(request, upstream, jsonBody, signal);
          } catch (err) {
            if (isLast || signal?.aborted) {
              if (await deliverSkipped429()) return;
              throw err;
            }
            this._coolDown(index, service, null);
            this._logFailover(service, upstream, candidates[position + 1]!.upstream, err instanceof Error ? err.message : String(err));
            continue;
          }
          if (!isLast && FAILOVER_STATUS_CODES.has(attempt.response.status)) {
            this._coolDown(index, service, attempt.response.headers.get('retry-after'));
            this._logFailover(service, upstream, candidates[position + 1]!.upstream, `HTTP ${attempt.response.status}`);
            if (attempt.skipped429Retries) skippedRetries.push({ upstream, index, retries: attempt.skipped429Retries });
            if (attempt.skipped429Retries && !held429s.whole) {
              held429s.hold(attempt);
              attempt = undefined;
            }
            continue;
          }
          // Only the last upstream's failure gets here. Its own skipped 429 goes before a held one, if it is whole as soon.
          const failed = FAILOVER_STATUS_CODES.has(attempt.response.status);
          if (failed && !attempt.skipped429Retries && await deliverSkipped429()) return;
          if (isStreamingAttempt(attempt)) {
            if (failed && (held429s.any || attempt.skipped429Retries) && attempt.response.body) {
              const ended = await held429s.readAhead(attempt, attempt.response.body);
              if (!(attempt.skipped429Retries && ended) && await deliverSkipped429()) return;
            }
          } else {
            // Buffer a complete response before delivering it, so a connection that
            // drops mid-body can still fail over: nothing has reached the buyer yet.
            try {
              attempt.body = await (failed ? held429s.readUnlessWhole(attempt) : readUpstreamBody(attempt));
            } catch (err) {
              const error = attempt.signal.aborted ? attempt.signal.reason : err;
              if (!isLast && !signal?.aborted) {
                this._coolDown(index, service, null);
                this._logFailover(service, upstream, candidates[position + 1]!.upstream, error instanceof Error ? error.message : String(error));
                continue;
              }
              if (await deliverSkipped429()) return;
              // Its status and headers already tell the buyer to ask another seller.
              if (!attempt.skipped429Retries) throw error;
            }
            if (failed && !(attempt.skipped429Retries && attempt.body) && await deliverSkipped429()) return;
            // Its time was up or its body broke: it goes out without the part of a body that came.
            attempt.body ??= new Uint8Array(0);
          }
          if (attempt.response.status < 400) {
            this._cooldownUntil.delete(`${index}:${service}`);
          }
          held429s.dispose();
          if (attempt.response.status >= 400 && !failed && skippedRetries.length > 0) {
            // This refusal ends the request at the buyer, so the retries left to it are made here first.
            attempt.pauseTimeout();
            const served = await this._makeSkippedRetries(request, skippedRetries, service, jsonBody, signal);
            if (served) {
              attempt.dispose();
              attempt = served;
            } else {
              attempt.refreshTimeout();
            }
          }
          await this._deliver(request, attempt);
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
      held429s.dispose();
      this._activeCount--;
    }
  }

  /** Makes the retries of a 429 that were left to the buyer, one upstream after the other: the first answer that serves, if any. */
  private async _makeSkippedRetries(request: SerializedHttpRequest, skipped: readonly SkippedRetries[], service: string, jsonBody: JsonBody, signal: AbortSignal | undefined): Promise<UpstreamAttempt | undefined> {
    for (const { upstream, index, retries } of skipped) {
      if (signal?.aborted) return undefined;
      let attempt: UpstreamAttempt | undefined;
      try {
        attempt = await this._fetchUpstream(request, upstream, jsonBody, signal, retries);
        if (attempt.response.status < 400) {
          // A stream serves from its first byte: what breaks after it ends the answer, as in any other stream.
          const streaming = isStreamingAttempt(attempt) && attempt.response.body;
          if (!streaming) attempt.body = await readUpstreamBody(attempt);
          if (!streaming || await readFirstChunk(attempt, streaming)) {
            this._cooldownUntil.delete(`${index}:${service}`);
            return attempt;
          }
        }
      } catch {
        // It does not serve: the next one, or the refusal the caller has.
      }
      attempt?.dispose();
    }
    return undefined;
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

  /** With `skippedRetries`, makes only those: the last retries of an earlier call, which left them to the buyer. */
  private async _fetchUpstream(request: SerializedHttpRequest, upstream: ResolvedUpstream, jsonBody: JsonBody, signal: AbortSignal | undefined, skippedRetries = 0): Promise<UpstreamAttempt> {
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
      signal?.throwIfAborted();
      const freshToken = await this._config.tokenProvider.getToken();
      // Preserve Bearer prefix for OAuth providers that use Authorization header
      const isBearer = this._config.authHeaderName === 'authorization';
      const headerValue = isBearer ? `Bearer ${freshToken}` : freshToken;
      effectiveConfig = { ...effectiveConfig, authHeaderValue: headerValue };
    }
    let providedHeaders: Record<string, string> | undefined;
    if (this._config.extraHeadersProvider) {
      signal?.throwIfAborted();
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
      signal?.throwIfAborted();
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort(signal!.reason);
      signal?.addEventListener('abort', onCallerAbort, { once: true });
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
            signal?.removeEventListener('abort', onCallerAbort);
            controller.abort();
          },
        };
      } catch (error) {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onCallerAbort);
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
    const skips429Retries = skippedRetries === 0
      && getHeader(request.headers, RATE_LIMIT_HANDLED_BY_HEADER) === RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST
      && retryableStatusCodes.delete(429);

    const runFetch = this._limiter
      ? (headers: Record<string, string>) => this._limiter!.run(() => doFetch(headers), signal)
      : doFetch;

    const fetchWithRetries = async (firstAttempt = 0): Promise<UpstreamAttempt> => {
      let lastError: unknown;
      for (let attempt = firstAttempt; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
          const delay = baseDelay * (2 ** (attempt - 1));
          await sleepUnlessAborted(delay, signal);
        }

        try {
          const result = await runFetch(currentHeaders);
          if (attempt === maxRetries || (result.response.status < 500 && !retryableStatusCodes.has(result.response.status))) {
            result.skipped429Retries = skips429Retries && result.response.status === 429 ? maxRetries - attempt : 0;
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

    let result = await fetchWithRetries(skippedRetries > 0 ? maxRetries - skippedRetries + 1 : 0);

    if (result.response.status === 401 && upstream.authHeaderValue === null && this._config.retryOn401 && this._config.tokenProvider?.forceRefresh) {
      result.dispose();
      signal?.throwIfAborted();
      const refreshedToken = await this._config.tokenProvider.forceRefresh();
      const isBearer = this._config.authHeaderName === 'authorization';
      const newHeaderValue = isBearer ? `Bearer ${refreshedToken}` : refreshedToken;
      let retryHeaders: Record<string, string> = {
        ...currentHeaders,
        [this._config.authHeaderName]: newHeaderValue,
      };
      let refreshedHeaders: Record<string, string> | undefined;
      if (this._config.extraHeadersProvider) {
        signal?.throwIfAborted();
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

  private async _deliver(request: SerializedHttpRequest, attempt: UpstreamAttempt): Promise<void> {
    const { response: fetchResponse, url } = attempt;
    const isSSE = attempt.body === undefined && isStreamingAttempt(attempt);

    // Build response headers, stripping hop-by-hop and encoding headers.
    // Node.js fetch auto-decompresses gzip/br responses, so we must strip
    // content-encoding to prevent the client from double-decompressing.
    const responseHeaders = stripRelayResponseHeaders(fetchResponse);
    // Only this relay says these, never its upstream.
    delete responseHeaders[ANTSEED_STREAMING_RESPONSE_HEADER];
    delete responseHeaders[RATE_LIMIT_RETRIES_SKIPPED_HEADER];
    if (attempt.skipped429Retries) responseHeaders[RATE_LIMIT_RETRIES_SKIPPED_HEADER] = '1';

    if (isSSE && fetchResponse.body) {
      responseHeaders[ANTSEED_STREAMING_RESPONSE_HEADER] = '1';
      this._callbacks.onResponse({
        requestId: request.requestId,
        statusCode: fetchResponse.status,
        headers: responseHeaders,
        body: new Uint8Array(0),
      });

      const { reader, reads } = attempt.readAhead ?? { reader: fetchResponse.body.getReader(), reads: [] };
      let totalStreamBytes = 0;
      /** The last two bytes streamed (LF is 10): whether a cut stream left a line or an event open. */
      let tail: number[] = [10, 10];
      try {
        while (true) {
          const { done, value } = await (reads.shift() ?? reader.read());
          if (done) break;
          attempt.refreshTimeout();
          totalStreamBytes += value.byteLength;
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
    } else {
      // Complete response
      const body = attempt.body ?? await readUpstreamBody(attempt);
      this._callbacks.onResponse({
        requestId: request.requestId,
        statusCode: fetchResponse.status,
        headers: responseHeaders,
        body,
      });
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
  /** The response body, once buffered: complete, or what came of an event stream that was given up. */
  body?: Uint8Array;
  /** An event stream read ahead of its delivery: the reads made so far, in order; the last one may be pending or have failed. */
  readAhead?: { reader: ReadableStreamDefaultReader<Uint8Array>; reads: Array<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>> };
  /** On a 429 the relay would have retried, had the buyer not asked for it at once: how many retries were left. */
  skipped429Retries?: number;
}

/** An upstream whose 429 was passed over with `retries` left to the buyer. */
interface SkippedRetries {
  upstream: ResolvedUpstream;
  index: number;
  retries: number;
}

/**
 * The 429s of one request whose retries were left to the buyer: the first one read whole is the answer when no
 * other upstream serves. Their bodies are read while the others are tried, within one limit, and never waited
 * for: until one is whole, the last upstream's failure goes out.
 */
class Held429s {
  /** The first one read whole. */
  whole: UpstreamAttempt | undefined;
  private readonly _held = new Set<UpstreamAttempt>();
  private readonly _budget = { bytesLeft: MAX_HELD_BODY_BYTES };
  private _announceWhole = (): void => {};
  private _announceNoneHeld = (): void => {};
  private readonly _wholeRead = new Promise<void>((resolve) => { this._announceWhole = resolve; });

  get any(): boolean {
    return this._held.size > 0;
  }

  dispose(except?: UpstreamAttempt): void {
    for (const held of this._held) if (held !== except) held.dispose();
  }

  hold(held: UpstreamAttempt): void {
    this._held.add(held);
    readUpstreamBody(held, this._budget).then((body) => {
      if (this.whole) return;
      held.body = body;
      this.whole = held;
      this.dispose(held);
      this._announceWhole();
    }, () => {
      this._held.delete(held);
      held.dispose();
      if (this._held.size === 0) this._announceNoneHeld();
    });
  }

  /** Settles one event loop turn after a held 429 is whole: the last upstream's failure has until then to be whole too. */
  private _wholeWins(): Promise<undefined> {
    return this._wholeRead.then(() => new Promise<undefined>((resolve) => { setImmediate(resolve, undefined); }));
  }

  /** The last upstream's failure body, or undefined when a held 429 wins or a 429 left to the buyer is not whole in time. */
  async readUnlessWhole(attempt: UpstreamAttempt): Promise<Uint8Array | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<undefined>((resolve) => {
      if (attempt.skipped429Retries) timer = setTimeout(resolve, MAX_READ_AHEAD_MS, undefined);
    });
    try {
      return await Promise.race([readUpstreamBody(attempt), this._wholeWins(), timeUp]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads the last upstream's failure, sent as an event stream, ahead of its delivery while a held 429 may
   * still win: until one does, none is left, the time is up, or this stream ends, breaks or is over the limit. Whether it ended.
   * If the time was up, or it is a 429 left to the buyer, what came is its whole body and the rest is given up:
   * a stream that stalls would keep the buyer from asking another seller. Only when the held 429s left too little
   * room for what came is any other failure streamed on then, whole.
   */
  async readAhead(attempt: UpstreamAttempt, body: ReadableStream<Uint8Array>): Promise<boolean> {
    // A 429 left to the buyer is read on then: it is not streamed, so its body would be cut short for nothing.
    const noneHeld = new Promise<undefined>((resolve) => { if (!attempt.skipped429Retries) this._announceNoneHeld = () => { resolve(undefined); }; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeUp = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(undefined);
      }, MAX_READ_AHEAD_MS);
    });
    const settled = Promise.race([this._wholeWins(), noneHeld, timeUp]);
    const reader = body.getReader();
    const reads: Array<ReturnType<typeof reader.read>> = [];
    // A 429 left to the buyer is not streamed, so its reads are not kept for that.
    if (!attempt.skipped429Retries) attempt.readAhead = { reader, reads };
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;
    let spareLeft = attempt.skipped429Retries ? 0 : READ_AHEAD_SPARE_BYTES;
    try {
      while (attempt.skipped429Retries ? this._budget.bytesLeft > 0 : bytesRead < MAX_HELD_BODY_BYTES) {
        const read = reader.read();
        if (attempt.readAhead) reads.push(read);
        // A read that fails is reported when it is delivered.
        const result = await Promise.race([read, settled]).catch(() => undefined);
        if (!result) return false;
        if (result.done) return true;
        attempt.refreshTimeout();
        const kept = attempt.skipped429Retries ? result.value.subarray(0, this._budget.bytesLeft) : result.value;
        chunks.push(kept);
        bytesRead += kept.byteLength;
        const fromSpare = Math.min(kept.byteLength, spareLeft);
        const fromShared = kept.byteLength - fromSpare;
        if (bytesRead < MAX_HELD_BODY_BYTES && fromShared > this._budget.bytesLeft) {
          // The held 429s used the room, so one may be nearly whole: it has the rest of the time, and keeps the room left.
          await settled;
          timedOut = false;
          return false;
        }
        spareLeft -= fromSpare;
        this._budget.bytesLeft -= fromShared;
      }
      return false;
    } finally {
      clearTimeout(timer);
      // Not streamed on: sent in one piece, or dropped for a held 429 that is whole.
      if (timedOut || attempt.skipped429Retries || this.whole) {
        attempt.body = Buffer.concat(chunks);
        attempt.readAhead = undefined;
        reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  }
}

/**
 * Reads a stream up to its first byte, which `_deliver` then sends first. False when it ends without one;
 * throws when it breaks or stalls before.
 */
async function readFirstChunk(attempt: UpstreamAttempt, body: ReadableStream<Uint8Array>): Promise<boolean> {
  const reader = body.getReader();
  try {
    while (true) {
      const first = await reader.read();
      if (first.done) return false;
      attempt.refreshTimeout();
      if (first.value.byteLength > 0) {
        attempt.readAhead = { reader, reads: [Promise.resolve(first)] };
        return true;
      }
    }
  } finally {
    if (!attempt.readAhead) reader.releaseLock();
  }
}

/**
 * Starts tasks in order, as its limits permit. Bottleneck cannot take a waiting job back, and spends a permit on
 * it all the same. So it is asked for one permit at a time, for whichever task is first when that comes, and only
 * once `minTime` has passed since the last start: a permit taken before that wait could outlast a refill.
 */
class RequestLimiter extends Bottleneck {
  private readonly _waiting: Array<{ start: () => Promise<void>; fail: (reason: unknown) => void }> = [];
  private _starting = false;
  private _lastStart = -Infinity;

  constructor(private readonly _minTime = 0, private readonly _limits: Bottleneck.ConstructorOptions = {}) {
    super(_limits);
  }

  /** Runs `task` once permitted. Until it starts, an abort gives up its place and throws the signal's reason at once. */
  run<T>(task: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    signal?.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const giveUp = () => {
        this._waiting.splice(this._waiting.indexOf(place), 1);
        reject(signal!.reason);
      };
      const place = {
        start: async () => {
          signal?.removeEventListener('abort', giveUp);
          try {
            resolve(await task());
          } catch (error) {
            reject(error);
          }
        },
        fail: (reason: unknown) => {
          signal?.removeEventListener('abort', giveUp);
          reject(reason);
        },
      };
      signal?.addEventListener('abort', giveUp, { once: true });
      this._waiting.push(place);
      void this._startWaiting();
    });
  }

  private async _startWaiting(): Promise<void> {
    if (this._starting) return;
    this._starting = true;
    while (this._waiting.length > 0) {
      const wait = this._lastStart + this._minTime - performance.now();
      if (wait > 0) await sleepUnlessAborted(wait, undefined);
      else await this._startFirst();
    }
    this._starting = false;
  }

  /** Settles once a permit came and the first task started with it, or none could be had. */
  private _startFirst(): Promise<void> {
    return new Promise((settle) => {
      let permitted = false;
      this.schedule(async () => {
        permitted = true;
        const first = this._waiting.shift();
        if (!first) {
          await this._giveBack();
          settle();
          return;
        }
        this._lastStart = performance.now();
        const running = first.start();
        settle();
        await running;
      }).catch((error: unknown) => {
        // Bottleneck refuses a job its limits can never permit, such as any with `maxConcurrent: 0`.
        if (!permitted) this._waiting.shift()?.fail(error);
        settle();
      });
    });
  }

  /** Gives back a permit that nobody waits for any more. */
  private async _giveBack(): Promise<void> {
    try {
      if (await this.currentReservoir() === null) return;
      // More than a refill brings: one came in between, and replaced the balance this permit was taken from.
      if (await this.incrementReservoir(1) > (this._limits.reservoirRefreshAmount ?? Infinity)) await this.incrementReservoir(-1);
    } catch {
      // It stays spent, so the limit holds.
    }
  }
}

/** Waits `ms`, or throws the signal's reason as soon as it aborts. */
async function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** `budget` bounds what all the reads that share it hold; a read that fails gives its bytes back. */
async function readUpstreamBody(attempt: UpstreamAttempt, budget = { bytesLeft: Infinity }): Promise<Uint8Array> {
  if (!attempt.response.body) return new Uint8Array(0);
  const reader = attempt.response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      attempt.refreshTimeout();
      if (value.byteLength > budget.bytesLeft) throw new Error('Upstream body is over the size limit');
      chunks.push(value);
      size += value.byteLength;
      budget.bytesLeft -= value.byteLength;
    }
  } catch (err) {
    budget.bytesLeft += size;
    throw err;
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
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const acceptedSSE = (headers['accept'] ?? '').includes('text/event-stream');
  return contentType.includes('text/event-stream') || (acceptedSSE && !contentType && response.status >= 200 && response.status < 300);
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
