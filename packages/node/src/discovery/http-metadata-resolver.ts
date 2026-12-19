import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { PeerEndpoint, MetadataResolver } from './metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from './peer-metadata.js';
import {
  assertPublicDialAddress,
  BlockedAddressError,
  isBlockedHost,
  selectDialLookup,
  type DialAddressLookup,
} from './address-guard.js';
import { formatPublicAddress, unwrapBracketedHost } from './public-address.js';
import { debugLog, debugWarn } from '../utils/debug.js';

export const MAX_METADATA_HTTP_RESPONSE_SIZE = 256 * 1024;

export type MetadataProxyMode = 'auto' | 'connect' | 'forward';

export interface MetadataDispatchController {
  abort(reason?: Error): void;
}

export interface MetadataDispatchOptions {
  origin: string;
  path: string;
  method: string;
  headers?: Record<string, string>;
  maxRedirections?: number;
}

export interface MetadataDispatchHandler {
  onRequestStart?(controller: MetadataDispatchController, context?: unknown): void;
  onRequestUpgrade?(
    controller: MetadataDispatchController,
    statusCode: number,
    headers: http.IncomingHttpHeaders,
    socket: Duplex,
  ): void;
  onResponseStart?(
    controller: MetadataDispatchController,
    statusCode: number,
    headers: http.IncomingHttpHeaders,
    statusMessage?: string,
  ): void;
  onResponseData?(controller: MetadataDispatchController, chunk: Buffer): void;
  onResponseEnd?(controller: MetadataDispatchController, trailers?: http.IncomingHttpHeaders): void;
  onResponseError?(controller: MetadataDispatchController, error: Error): void;
  onConnect?(abort: (err?: Error) => void): void;
  onError?(err: Error): void;
  onUpgrade?(statusCode: number, headers: Buffer[] | string[] | null, socket: Duplex): void;
  onHeaders?(statusCode: number, headers: Buffer[] | string[] | null, resume: () => void, statusText: string): boolean;
  onData?(chunk: Buffer): boolean;
  onComplete?(trailers: Buffer[] | string[] | null): void;
}

export interface MetadataDispatcher {
  dispatch(options: MetadataDispatchOptions, handler: MetadataDispatchHandler): boolean;
}

export interface HttpMetadataResolverConfig {
  /** Timeout in ms for each metadata fetch. Default: 1500 */
  timeoutMs?: number;
  /** Port offset from the signaling port to the metadata HTTP port. Default: 0 (same port) */
  metadataPortOffset?: number;
  /** Cooldown in ms before retrying an endpoint that recently failed. Default: 30000 */
  failureCooldownMs?: number;
  /** Upper bound for failure cooldown backoff. Default: 1800000 (30 minutes) */
  maxFailureCooldownMs?: number;
  /**
   * Upper bound on how long an announcing endpoint is skipped before a recovery
   * probe. Default: 120000 (2 minutes). Set to 0 to only use exponential
   * cooldowns.
   */
  recoveryProbeIntervalMs?: number;
  /** Maximum concurrent metadata fetches. Default: 24 */
  maxConcurrent?: number;
  /** Maximum metadata HTTP response size in bytes. Default: 262144 */
  maxResponseBytes?: number;
  /** Allow fetching metadata from private/loopback/link-local addresses. Default: false. */
  allowPrivateAddresses?: boolean;
  /** Injectable DNS lookup for address guard validation. */
  lookupFn?: DialAddressLookup;
  /** Optional explicit HTTP/HTTPS proxy URL for metadata requests. */
  proxyUrl?: string;
  /** Optional comma/whitespace-separated NO_PROXY list applied when proxying metadata requests. */
  noProxy?: string;
  /** Proxy transport mode for proxyUrl / HTTP_PROXY ('auto' tries CONNECT and falls back to forward GET on 405/501). Default: 'auto'. */
  proxyMode?: MetadataProxyMode;
  /** Optional public Undici-compatible Dispatcher (e.g., ProxyAgent or EnvHttpProxyAgent) for proxied metadata requests. */
  dispatcher?: MetadataDispatcher;
}

type ResolvedProxy = {
  host: string;
  port: number;
  isHttps: boolean;
  headers: Record<string, string>;
};

type ProxyRoute =
  | { kind: 'url'; proxy: ResolvedProxy }
  | { kind: 'dispatcher'; dispatcher: MetadataDispatcher };

type UndiciModule = {
  getGlobalDispatcher?: () => unknown;
  Agent?: new (...args: unknown[]) => unknown;
};

let cachedUndici: UndiciModule | undefined;

function loadOptionalUndici(): UndiciModule | null {
  if (cachedUndici !== undefined) return cachedUndici;
  const bases: string[] = [import.meta.url, `${process.cwd()}/package.json`];
  if (process.argv[1]) {
    bases.push(path.resolve(process.argv[1]));
  }
  for (const base of bases) {
    try {
      const mod = createRequire(base)('undici') as UndiciModule;
      if (mod && typeof mod.getGlobalDispatcher === 'function') {
        cachedUndici = mod;
        return mod;
      }
    } catch {
      // undici is optional; continue checking fallback resolution paths
    }
  }
  return null;
}

function destroySocketQuietly(socket: net.Socket | undefined, beforeDestroy?: () => void): void {
  if (!socket) return;
  socket.on('error', () => {});
  beforeDestroy?.();
  socket.destroy();
}

function getGlobalCustomDispatcher(): MetadataDispatcher | null {
  const undici = loadOptionalUndici();
  const dispatcher = undici?.getGlobalDispatcher?.();
  if (!dispatcher || typeof dispatcher !== 'object') return null;
  if (typeof (dispatcher as MetadataDispatcher).dispatch !== 'function') return null;
  const proto = Object.getPrototypeOf(dispatcher);
  if (undici?.Agent && proto === undici.Agent.prototype) return null;
  if (proto?.constructor?.name === 'Agent') return null;
  return dispatcher as MetadataDispatcher;
}

function shouldBypassProxy(host: string, port: number, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const lowerHost = unwrapBracketedHost(host).toLowerCase();
  for (const rawEntry of noProxy.split(/[,\s]+/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let pattern = entry;
    let entryPort: number | null = null;
    if (pattern.startsWith('[')) {
      const close = pattern.indexOf(']');
      if (close <= 1) continue;
      const rest = pattern.slice(close + 1);
      pattern = pattern.slice(1, close);
      if (rest.length > 0) {
        if (!rest.startsWith(':') || !/^\d+$/.test(rest.slice(1))) continue;
        entryPort = Number(rest.slice(1));
      }
    } else {
      const colon = pattern.lastIndexOf(':');
      if (colon > 0 && pattern.indexOf(':') === colon && /^\d+$/.test(pattern.slice(colon + 1))) {
        entryPort = Number(pattern.slice(colon + 1));
        pattern = pattern.slice(0, colon);
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const suffix = pattern.replace(/^\*?\./, '');
    if (!suffix) continue;
    if (lowerHost === suffix || (net.isIP(lowerHost) === 0 && lowerHost.endsWith(`.${suffix}`))) {
      return true;
    }
  }
  return false;
}

function parseProxyUrl(rawUri: string): ResolvedProxy | null {
  let url: URL;
  try {
    url = new URL(rawUri);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const isHttps = url.protocol === 'https:';
  const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const headers: Record<string, string> = {};
  if (url.username || url.password) {
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers['proxy-authorization'] = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
  }
  return { host: unwrapBracketedHost(url.hostname), port, isHttps, headers };
}

function resolveProxyRoute(
  explicitProxyUrl: string | undefined,
  explicitDispatcher: MetadataDispatcher | undefined,
): ProxyRoute | null {
  if (explicitProxyUrl !== undefined) {
    const trimmed = explicitProxyUrl.trim();
    if (trimmed.length === 0) return null;
    const parsed = parseProxyUrl(trimmed);
    if (!parsed) throw new Error(`invalid metadata proxy URL: ${trimmed}`);
    return { kind: 'url', proxy: parsed };
  }
  if (explicitDispatcher) {
    return { kind: 'dispatcher', dispatcher: explicitDispatcher };
  }
  const globalDispatcher = getGlobalCustomDispatcher();
  if (globalDispatcher) {
    return { kind: 'dispatcher', dispatcher: globalDispatcher };
  }
  const envProxy = process.env['HTTP_PROXY']?.trim() || process.env['http_proxy']?.trim() || '';
  if (envProxy) {
    const parsed = parseProxyUrl(envProxy);
    if (!parsed) throw new Error(`invalid HTTP_PROXY URL: ${envProxy}`);
    return { kind: 'url', proxy: parsed };
  }
  return null;
}

type FailedEndpointState = {
  nextRetryAt: number;
  nextProbeAt: number;
  consecutiveFailures: number;
};

type HttpMetadataResponse = {
  statusCode: number;
  body: string;
  serverDateMs?: number;
};

type ConnectTunnelResult =
  | { kind: 'tunnel'; socket: net.Socket; takeEarlyError: () => Error | null; clearEarlyError: () => void }
  | { kind: 'rejected'; statusCode: number };

class MetadataTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetadataTimeoutError';
  }
}

const MAX_CONTENT_ENCODING_STAGES = 8;

function isZlibHeader(b0: number, b1: number): boolean {
  return (b0 & 0x0f) === 0x08 && (b0 >>> 4) <= 7 && (((b0 << 8) | b1) % 31 === 0);
}

// Match fetch's deflate compatibility: accept both RFC 1950 zlib-wrapped and raw DEFLATE streams.
function createDeflateAuto(): Transform {
  let inner: Transform | null = null;
  let pending: Buffer = Buffer.alloc(0);

  const attachInner = (outer: Transform, head: Buffer): Transform => {
    inner = head.byteLength >= 2 && isZlibHeader(head[0]!, head[1]!)
      ? zlib.createInflate()
      : zlib.createInflateRaw();
    inner.on('data', (chunk) => outer.push(chunk));
    inner.on('error', (err) => outer.destroy(err));
    return inner;
  };

  const stream = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      if (inner) {
        inner.write(chunk, callback);
        return;
      }
      pending = pending.byteLength > 0 ? Buffer.concat([pending, chunk]) : chunk;
      if (pending.byteLength < 2) {
        callback();
        return;
      }
      const target = attachInner(stream, pending);
      const initial = pending;
      pending = Buffer.alloc(0);
      target.write(initial, callback);
    },
    flush(callback) {
      if (!inner) {
        if (pending.byteLength === 0) {
          callback();
          return;
        }
        const target = attachInner(stream, pending);
        const initial = pending;
        pending = Buffer.alloc(0);
        target.write(initial);
      }
      inner!.once('end', () => callback());
      inner!.end();
    },
    destroy(err, callback) {
      inner?.destroy();
      callback(err);
    },
  });
  return stream;
}

const CONTENT_DECODERS = new Map<string, () => Transform>([
  ['gzip', () => zlib.createGunzip()],
  ['x-gzip', () => zlib.createGunzip()],
  ['deflate', createDeflateAuto],
  ['br', () => zlib.createBrotliDecompress()],
]);

function parseContentEncodings(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  const codings = values
    .flatMap((value) => value.split(','))
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding.length > 0 && coding !== 'identity');
  if (codings.length > MAX_CONTENT_ENCODING_STAGES) {
    throw new Error(`too many content-encoding stages: ${codings.length}`);
  }
  return codings;
}

function createDecompressors(raw: string | string[] | undefined): Transform[] {
  const codings = parseContentEncodings(raw);
  const factories: Array<() => Transform> = [];
  for (const coding of codings) {
    const factory = CONTENT_DECODERS.get(coding);
    if (!factory) throw new Error(`unsupported content-encoding: ${coding}`);
    factories.push(factory);
  }
  // HTTP applies encodings in header order, so decode in reverse (outermost first).
  return factories.reverse().map((create) => create());
}

function normalizeDispatcherHeaders(
  rawHeaders: http.IncomingHttpHeaders | Buffer[] | string[] | null | undefined,
): http.IncomingHttpHeaders {
  const headers: http.IncomingHttpHeaders = Object.create(null);
  if (!rawHeaders) return headers;
  const appendHeader = (rawName: string, rawValue: string | string[] | undefined): void => {
    if (rawValue === undefined) return;
    const name = rawName.toLowerCase();
    const existing = headers[name];
    if (existing === undefined) {
      headers[name] = Array.isArray(rawValue) ? [...rawValue] : rawValue;
    } else if (Array.isArray(existing)) {
      if (Array.isArray(rawValue)) existing.push(...rawValue);
      else existing.push(rawValue);
    } else {
      headers[name] = Array.isArray(rawValue) ? [existing, ...rawValue] : [existing, rawValue];
    }
  };
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const k = rawHeaders[i]!;
      const v = rawHeaders[i + 1]!;
      appendHeader(
        Buffer.isBuffer(k) ? k.toString('latin1') : String(k),
        Buffer.isBuffer(v) ? v.toString('latin1') : String(v),
      );
    }
    return headers;
  }
  for (const [key, value] of Object.entries(rawHeaders)) {
    appendHeader(key, value);
  }
  return headers;
}

type MetadataResponseCollector = {
  push(chunk: Buffer | string): boolean;
  end(): void;
  destroy(): void;
};

function createMetadataResponseCollector(opts: {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  maxResponseBytes: number;
  onComplete: (response: HttpMetadataResponse) => void;
  onError: (err: Error) => void;
}): MetadataResponseCollector | null {
  const { statusCode, headers, maxResponseBytes, onComplete, onError } = opts;
  let closed = false;
  let decoders: Transform[] = [];

  const destroyDecoders = (): void => {
    for (const stage of decoders) stage.destroy();
    decoders = [];
  };
  const fail = (err: Error): void => {
    if (closed) return;
    closed = true;
    destroyDecoders();
    onError(err);
  };

  const rawLength = headers['content-length'];
  const contentLength = Number(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? ''));
  if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) {
    fail(new RangeError(`metadata response exceeds ${maxResponseBytes} bytes`));
    return null;
  }

  try {
    decoders = createDecompressors(headers['content-encoding']);
  } catch (err) {
    fail(err instanceof Error ? err : new Error(String(err)));
    return null;
  }

  const rawDate = headers['date'];
  const serverDateHeader = Array.isArray(rawDate) ? rawDate[0] : rawDate;
  const parsedDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
  const serverDateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : undefined;

  const chunks: Buffer[] = [];
  let decodedBytes = 0;

  const finishBody = (): void => {
    if (closed) return;
    closed = true;
    onComplete({
      statusCode,
      body: new TextDecoder('utf-8').decode(Buffer.concat(chunks, decodedBytes)),
      serverDateMs,
    });
  };

  const withinLimit = (consume: (buf: Buffer, total: number) => void) => {
    let bytes = 0;
    return (chunk: Buffer | string): void => {
      if (closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > maxResponseBytes) {
        fail(new RangeError(`metadata response exceeds ${maxResponseBytes} bytes`));
        return;
      }
      consume(buf, bytes);
    };
  };

  const collectDecoded = withinLimit((buf, total) => {
    chunks.push(buf);
    decodedBytes = total;
  });

  const firstDecoder = decoders[0];
  const lastDecoder = decoders[decoders.length - 1];
  let feedWire: (chunk: Buffer | string) => void;

  if (firstDecoder && lastDecoder) {
    for (const stage of decoders) {
      stage.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    }
    // Bound raw wire bytes, every intermediate stage, and final decoded output.
    for (let i = 0; i < decoders.length - 1; i += 1) {
      const current = decoders[i]!;
      const next = decoders[i + 1]!;
      current.on('data', withinLimit((buf) => { next.write(buf); }));
      current.on('end', () => {
        if (!closed) next.end();
      });
    }
    lastDecoder.on('data', collectDecoded);
    lastDecoder.on('end', finishBody);
    feedWire = withinLimit((buf) => { firstDecoder.write(buf); });
  } else {
    feedWire = collectDecoded;
  }

  return {
    push(chunk: Buffer | string): boolean {
      if (closed) return false;
      feedWire(chunk);
      return !closed;
    },
    end(): void {
      if (closed) return;
      if (firstDecoder) firstDecoder.end();
      else finishBody();
    },
    destroy(): void {
      closed = true;
      destroyDecoders();
    },
  };
}

export class HttpMetadataResolver implements MetadataResolver {
  private readonly timeoutMs: number;
  private readonly metadataPortOffset: number;
  private readonly failureCooldownMs: number;
  private readonly maxFailureCooldownMs: number;
  private readonly recoveryProbeIntervalMs: number;
  private readonly maxConcurrent: number;
  private readonly maxResponseBytes: number;
  private readonly allowPrivateAddresses: boolean;
  private readonly lookupFn: DialAddressLookup | undefined;
  private readonly dialLookup: net.LookupFunction | undefined;
  private readonly proxyUrl: string | undefined;
  private readonly noProxy: string | undefined;
  private readonly proxyMode: MetadataProxyMode;
  private readonly dispatcher: MetadataDispatcher | undefined;
  private readonly failedEndpoints: Map<string, FailedEndpointState>;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(config?: HttpMetadataResolverConfig) {
    this.timeoutMs = config?.timeoutMs ?? 1500;
    this.metadataPortOffset = config?.metadataPortOffset ?? 0;
    this.failureCooldownMs = Math.max(0, config?.failureCooldownMs ?? 30_000);
    this.maxFailureCooldownMs = Math.max(
      this.failureCooldownMs,
      config?.maxFailureCooldownMs ?? 30 * 60_000,
    );
    this.recoveryProbeIntervalMs = Math.max(0, config?.recoveryProbeIntervalMs ?? 2 * 60_000);
    this.maxConcurrent = Math.max(1, config?.maxConcurrent ?? 24);
    this.maxResponseBytes = Math.max(1, config?.maxResponseBytes ?? MAX_METADATA_HTTP_RESPONSE_SIZE);
    this.allowPrivateAddresses = config?.allowPrivateAddresses ?? false;
    this.lookupFn = config?.lookupFn;
    this.dialLookup = selectDialLookup(this.allowPrivateAddresses, config?.lookupFn);
    this.proxyUrl = config?.proxyUrl;
    this.noProxy = config?.noProxy;
    this.proxyMode = config?.proxyMode ?? 'auto';
    this.dispatcher = config?.dispatcher;
    this.failedEndpoints = new Map<string, FailedEndpointState>();
  }

  async resolve(peer: PeerEndpoint): Promise<PeerMetadata | null> {
    const metadataPort = peer.port + this.metadataPortOffset;
    const trimmedHost = peer.host.trim();
    const warnInvalidEndpoint = (): null => {
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost || '<empty>'}:${metadataPort}`);
      return null;
    };
    if (trimmedHost.length === 0 || !Number.isInteger(metadataPort) || metadataPort < 1 || metadataPort > 65535) {
      return warnInvalidEndpoint();
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(`http://${formatPublicAddress(trimmedHost, metadataPort)}/metadata`);
    } catch {
      return warnInvalidEndpoint();
    }
    const parsedPort = parsedUrl.port ? Number(parsedUrl.port) : 80;
    if (
      parsedPort !== metadataPort
      || parsedUrl.pathname !== '/metadata'
      || parsedUrl.search
      || parsedUrl.hash
      || parsedUrl.username
      || parsedUrl.password
    ) {
      return warnInvalidEndpoint();
    }

    const dialHost = unwrapBracketedHost(parsedUrl.hostname);
    const endpointKey = this.getEndpointKey(dialHost, metadataPort);

    if (!this.allowPrivateAddresses && isBlockedHost(dialHost)) {
      debugWarn(`[MetadataResolver] Blocked ${endpointKey}: refusing to dial blocked address`);
      return null;
    }

    const now = Date.now();
    const failedState = this.failedEndpoints.get(endpointKey);
    if (failedState !== undefined) {
      if (failedState.nextRetryAt > now) {
        if (failedState.nextProbeAt > now) {
          debugLog(
            `[MetadataResolver] Skipping ${endpointKey}: failure cooldown `
            + `${failedState.nextRetryAt - now}ms remaining after `
            + `${failedState.consecutiveFailures} failure(s); recovery probe in `
            + `${failedState.nextProbeAt - now}ms`,
          );
          return null;
        }
        debugLog(
          `[MetadataResolver] Probing ${endpointKey} during failure cooldown `
          + `${failedState.nextRetryAt - now}ms remaining after `
          + `${failedState.consecutiveFailures} failure(s)`,
        );
      }
    }

    const url = parsedUrl.href;

    await this.acquireSlot();
    const deadlineAt = Date.now() + this.timeoutMs;
    try {
      const response = await this.fetchMetadata(dialHost, metadataPort, deadlineAt);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        // 429 is a short-lived throttle, not a dead endpoint: skip it this round without a failure backoff.
        if (response.statusCode !== 429) this.markEndpointFailure(endpointKey);
        const detail = response.statusCode >= 300 && response.statusCode < 400
          ? `HTTP ${response.statusCode} (redirect refused)`
          : `HTTP ${response.statusCode}`;
        debugWarn(`[MetadataResolver] Failed to resolve ${url}: ${detail}`);
        return null;
      }

      const metadata = JSON.parse(response.body) as PeerMetadata;
      const resolvedAtMs = Date.now();
      metadata.resolvedAtMs = resolvedAtMs;
      if (response.serverDateMs !== undefined) {
        metadata.serverDateMs = response.serverDateMs;
      } else {
        delete metadata.serverDateMs;
      }
      this.failedEndpoints.delete(endpointKey);
      debugLog(
        `[MetadataResolver] Resolved ${url}: peerId=${metadata.peerId?.slice(0, 12) ?? 'unknown'}... `
        + `displayName=${JSON.stringify(metadata.displayName ?? null)} `
        + `providers=${metadata.providers?.length ?? 0} `
        + `ageMs=${typeof metadata.timestamp === 'number' ? resolvedAtMs - metadata.timestamp : 'unknown'} `
        + `serverAgeMs=${typeof metadata.timestamp === 'number' && metadata.serverDateMs !== undefined ? metadata.serverDateMs - metadata.timestamp : 'unknown'} `
        + `clientServerSkewMs=${metadata.serverDateMs !== undefined ? resolvedAtMs - metadata.serverDateMs : 'unknown'}`,
      );
      return metadata;
    } catch (err) {
      if (err instanceof BlockedAddressError) {
        debugWarn(`[MetadataResolver] Blocked ${url}: ${err.message}`);
        return null;
      }
      this.markEndpointFailure(endpointKey);
      const reason = err instanceof MetadataTimeoutError
        ? 'timeout'
        : err instanceof SyntaxError
          ? 'invalid JSON'
          : err instanceof RangeError
            ? err.message
            : 'network error';
      debugWarn(`[MetadataResolver] Failed to resolve ${url}: ${reason}`);
      return null;
    } finally {
      this.releaseSlot();
    }
  }

  private async fetchMetadata(
    dialHost: string,
    port: number,
    deadlineAt: number,
  ): Promise<HttpMetadataResponse> {
    const effectiveNoProxy = this.noProxy ?? (process.env['NO_PROXY']?.trim() || process.env['no_proxy']?.trim() || undefined);
    const proxyRoute = shouldBypassProxy(dialHost, port, effectiveNoProxy)
      ? null
      : resolveProxyRoute(this.proxyUrl, this.dispatcher);

    if (!proxyRoute) {
      return this.fetchMetadataDirect(dialHost, port, deadlineAt);
    }

    // Validate destination inside the single metadata deadline before contacting the proxy,
    // then dial the validated IP literal so the proxy cannot DNS-rebind to a private address.
    const validatedIp = await this.resolveTargetIpWithDeadline(dialHost, deadlineAt);
    if (shouldBypassProxy(validatedIp, port, effectiveNoProxy)) {
      return this.fetchMetadataDirect(validatedIp, port, deadlineAt, dialHost);
    }

    if (proxyRoute.kind === 'dispatcher') {
      return this.fetchMetadataDispatcher(proxyRoute.dispatcher, dialHost, validatedIp, port, deadlineAt);
    }
    return this.fetchMetadataOverProxyUrl(proxyRoute.proxy, dialHost, validatedIp, port, deadlineAt);
  }

  private async resolveTargetIpWithDeadline(dialHost: string, deadlineAt: number): Promise<string> {
    if (this.allowPrivateAddresses && (!this.lookupFn || net.isIP(dialHost) !== 0)) {
      return dialHost;
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new MetadataTimeoutError('metadata request timed out');
    }

    const lookupPromise = !this.allowPrivateAddresses
      ? assertPublicDialAddress(dialHost, this.lookupFn)
      : this.lookupFn!(dialHost, { all: true }).then((records) => {
          const first = records[0];
          if (!first) throw new Error(`DNS returned no addresses for ${dialHost}`);
          return typeof first === 'string' ? first : first.address;
        });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new MetadataTimeoutError('metadata request timed out'));
        }, remainingMs);
        lookupPromise.then(
          (ip) => {
            if (settled) return;
            settled = true;
            resolve(ip);
          },
          (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          },
        );
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // Atomic DNS + dial via node:http avoids undici's second unguarded lookup (0-TTL DNS rebinding TOCTOU).
  private fetchMetadataDirect(
    dialTarget: string,
    port: number,
    deadlineAt: number,
    hostHeaderHost?: string,
  ): Promise<HttpMetadataResponse> {
    const headers: http.OutgoingHttpHeaders = {
      ...(hostHeaderHost ? { host: formatPublicAddress(hostHeaderHost, port) } : {}),
      [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
      'accept-encoding': 'gzip, deflate, br',
    };
    return this.fetchMetadataHttpRequest(
      {
        host: dialTarget,
        port,
        path: '/metadata',
        method: 'GET',
        agent: false,
        headers,
        ...(!hostHeaderHost && this.dialLookup ? { lookup: this.dialLookup } : {}),
      },
      deadlineAt,
      false,
    );
  }

  private async fetchMetadataOverProxyUrl(
    proxy: ResolvedProxy,
    dialHost: string,
    validatedIp: string,
    port: number,
    deadlineAt: number,
  ): Promise<HttpMetadataResponse> {
    if (this.proxyMode !== 'forward') {
      const tunnel = await this.openConnectTunnel(proxy, validatedIp, port, deadlineAt);
      if (tunnel.kind === 'tunnel') {
        const earlyErr = tunnel.takeEarlyError();
        if (earlyErr) {
          destroySocketQuietly(tunnel.socket, tunnel.clearEarlyError);
          throw earlyErr;
        }
        if (tunnel.socket.destroyed) {
          destroySocketQuietly(tunnel.socket, tunnel.clearEarlyError);
          throw new Error('proxy tunnel socket closed');
        }
        return this.fetchMetadataHttpRequest(
          {
            host: validatedIp,
            port,
            path: '/metadata',
            method: 'GET',
            // Omit agent: Node's http.request ignores createConnection when agent: false is set.
            createConnection: () => tunnel.socket,
            headers: {
              host: formatPublicAddress(dialHost, port),
              connection: 'close',
              [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
              'accept-encoding': 'gzip, deflate, br',
            },
          },
          deadlineAt,
          false,
          tunnel.socket,
          tunnel.clearEarlyError,
        );
      }
      if (this.proxyMode === 'connect' || (tunnel.statusCode !== 405 && tunnel.statusCode !== 501)) {
        throw new Error(`proxy CONNECT rejected with HTTP ${tunnel.statusCode}`);
      }
    }

    return this.fetchMetadataHttpRequest(
      {
        host: proxy.host,
        port: proxy.port,
        path: `http://${formatPublicAddress(validatedIp, port)}/metadata`,
        method: 'GET',
        agent: false,
        headers: {
          ...proxy.headers,
          host: formatPublicAddress(dialHost, port),
          [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
          'accept-encoding': 'gzip, deflate, br',
        },
      },
      deadlineAt,
      proxy.isHttps,
    );
  }

  private openConnectTunnel(
    proxy: ResolvedProxy,
    validatedIp: string,
    port: number,
    deadlineAt: number,
  ): Promise<ConnectTunnelResult> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(new MetadataTimeoutError('metadata request timed out'));
    }

    const authority = formatPublicAddress(validatedIp, port);

    return new Promise<ConnectTunnelResult>((resolve, reject) => {
      let settled = false;
      const finish = (result: ConnectTunnelResult | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const connectReq = (proxy.isHttps ? https : http).request({
        host: proxy.host,
        port: proxy.port,
        method: 'CONNECT',
        path: authority,
        agent: false,
        headers: {
          ...proxy.headers,
          host: authority,
        },
      });

      const timeout = setTimeout(() => {
        finish(new MetadataTimeoutError('metadata request timed out'));
        connectReq.destroy();
      }, remainingMs);

      connectReq.on('connect', (res, socket, head) => {
        if (settled) {
          destroySocketQuietly(socket);
          return;
        }
        const statusCode = res.statusCode ?? 0;
        if (statusCode !== 200) {
          destroySocketQuietly(socket);
          finish({ kind: 'rejected', statusCode });
          return;
        }
        let earlyError: Error | null = null;
        const onEarlyError = (err: Error): void => {
          earlyError = err;
        };
        socket.on('error', onEarlyError);
        if (head.byteLength > 0) {
          socket.unshift(head);
        }
        finish({
          kind: 'tunnel',
          socket,
          takeEarlyError: () => earlyError,
          clearEarlyError: () => {
            socket.off('error', onEarlyError);
          },
        });
      });

      connectReq.on('response', (res) => {
        res.on('error', () => {});
        res.destroy();
        finish({ kind: 'rejected', statusCode: res.statusCode ?? 0 });
      });

      connectReq.on('error', (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      connectReq.on('close', () => {
        if (!settled) {
          finish(new Error('proxy CONNECT closed before response'));
        }
      });

      connectReq.end();
    });
  }

  private fetchMetadataHttpRequest(
    options: http.RequestOptions | https.RequestOptions,
    deadlineAt: number,
    useHttps: boolean,
    tunnelSocket?: net.Socket,
    onSocketAttached?: () => void,
  ): Promise<HttpMetadataResponse> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      destroySocketQuietly(tunnelSocket, onSocketAttached);
      return Promise.reject(new MetadataTimeoutError('metadata request timed out'));
    }

    return new Promise<HttpMetadataResponse>((resolve, reject) => {
      let settled = false;
      let gotResponse = false;
      let activeRes: http.IncomingMessage | null = null;
      let collector: MetadataResponseCollector | null = null;

      const destroyActive = (): void => {
        collector?.destroy();
        collector = null;
        activeRes?.destroy();
        req.destroy();
        destroySocketQuietly(tunnelSocket);
      };
      const finish = (result: HttpMetadataResponse | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        destroySocketQuietly(tunnelSocket);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const req = (useHttps ? https : http).request(options);
      onSocketAttached?.();

      const timeout = setTimeout(() => {
        finish(new MetadataTimeoutError('metadata request timed out'));
        destroyActive();
      }, remainingMs);

      req.on('error', (err) => {
        collector?.destroy();
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        finish(new Error('metadata server sent unexpected upgrade'));
        destroyActive();
      });

      req.on('close', () => {
        if (!settled && !gotResponse) {
          collector?.destroy();
          finish(new Error('metadata request closed before response'));
        }
      });

      req.on('response', (res) => {
        gotResponse = true;
        activeRes = res;
        if (settled) {
          res.on('error', () => {});
          res.destroy();
          return;
        }

        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          res.on('error', () => {});
          res.destroy();
          finish({ statusCode, body: '' });
          return;
        }

        const created = createMetadataResponseCollector({
          statusCode,
          headers: res.headers,
          maxResponseBytes: this.maxResponseBytes,
          onComplete: (response) => finish(response),
          onError: (err) => {
            res.on('error', () => {});
            finish(err);
            destroyActive();
          },
        });
        if (!created) return;
        collector = created;

        let responseEnded = false;
        res.on('error', (err) => {
          collector?.destroy();
          finish(err instanceof Error ? err : new Error(String(err)));
        });
        res.on('close', () => {
          if (!settled && !responseEnded && !res.complete) {
            collector?.destroy();
            finish(new Error('metadata response aborted'));
          }
        });
        res.on('data', (chunk: Buffer | string) => {
          collector?.push(chunk);
        });
        res.on('end', () => {
          responseEnded = true;
          collector?.end();
        });
      });

      req.end();
    });
  }

  private fetchMetadataDispatcher(
    dispatcher: MetadataDispatcher,
    dialHost: string,
    validatedIp: string,
    port: number,
    deadlineAt: number,
  ): Promise<HttpMetadataResponse> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(new MetadataTimeoutError('metadata request timed out'));
    }

    return new Promise<HttpMetadataResponse>((resolve, reject) => {
      let settled = false;
      let abortDispatch: ((err?: Error) => void) | undefined;
      let collector: MetadataResponseCollector | null = null;

      const abortTransport = (err?: Error): void => {
        try {
          abortDispatch?.(err);
        } catch {
          // Ignore secondary errors from aborting an already-closed dispatch.
        }
      };
      const finish = (result: HttpMetadataResponse | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (result instanceof Error) {
          collector?.destroy();
          collector = null;
          reject(result);
        } else {
          resolve(result);
        }
      };

      const timeout = setTimeout(() => {
        const err = new MetadataTimeoutError('metadata request timed out');
        finish(err);
        abortTransport(err);
      }, remainingMs);

      const bindAbort = (abort: (err?: Error) => void): void => {
        abortDispatch = abort;
        if (settled) {
          abortTransport(new MetadataTimeoutError('metadata request timed out'));
        }
      };

      const handleHeaders = (
        statusCode: number,
        rawHeaders: http.IncomingHttpHeaders | Buffer[] | string[] | null | undefined,
      ): boolean => {
        if (settled) return false;
        if (statusCode === 101) {
          const err = new Error('metadata server sent unexpected upgrade');
          finish(err);
          abortTransport(err);
          return false;
        }
        if (statusCode >= 100 && statusCode < 200) {
          return true;
        }
        if (statusCode < 200 || statusCode >= 300) {
          finish({ statusCode, body: '' });
          abortTransport(new Error(`metadata HTTP ${statusCode}`));
          return false;
        }
        const created = createMetadataResponseCollector({
          statusCode,
          headers: normalizeDispatcherHeaders(rawHeaders),
          maxResponseBytes: this.maxResponseBytes,
          onComplete: (response) => finish(response),
          onError: (err) => {
            finish(err);
            abortTransport(err);
          },
        });
        if (!created) return false;
        collector = created;
        return true;
      };

      const handleUpgrade = (socket: Duplex | undefined): void => {
        socket?.destroy?.();
        const err = new Error('metadata server sent unexpected upgrade');
        finish(err);
        abortTransport(err);
      };

      const handleEnd = (): void => {
        if (settled) return;
        if (!collector) {
          finish(new Error('metadata request closed before response'));
          return;
        }
        collector.end();
      };

      const handleError = (err: Error): void => {
        finish(err instanceof Error ? err : new Error(String(err)));
      };

      try {
        dispatcher.dispatch(
          {
            origin: `http://${formatPublicAddress(validatedIp, port)}`,
            path: '/metadata',
            method: 'GET',
            headers: {
              host: formatPublicAddress(dialHost, port),
              [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
              'accept-encoding': 'gzip, deflate, br',
            },
            maxRedirections: 0,
          },
          {
            // Undici v7+ v2 callbacks
            onRequestStart(controller) {
              bindAbort((err) => controller.abort(err ?? new Error('metadata request aborted')));
            },
            onResponseStart(controller, statusCode, headers) {
              bindAbort((err) => controller.abort(err ?? new Error('metadata request aborted')));
              handleHeaders(statusCode, headers);
            },
            onResponseData(_controller, chunk) {
              if (!settled && collector) collector.push(chunk);
            },
            onResponseEnd() {
              handleEnd();
            },
            onResponseError(_controller, err) {
              handleError(err);
            },
            onRequestUpgrade(controller, _statusCode, _headers, socket) {
              bindAbort((err) => controller.abort(err ?? new Error('metadata request aborted')));
              handleUpgrade(socket);
            },
            // Undici v6 / legacy v1 callbacks
            onConnect(abort) {
              bindAbort(abort);
            },
            onHeaders(statusCode, rawHeaders) {
              return handleHeaders(statusCode, rawHeaders);
            },
            onData(chunk) {
              return !settled && collector !== null && collector.push(chunk);
            },
            onComplete() {
              handleEnd();
            },
            onError(err) {
              handleError(err);
            },
            onUpgrade(_statusCode, _rawHeaders, socket) {
              handleUpgrade(socket);
            },
          },
        );
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.activeCount += 1;
  }

  private releaseSlot(): void {
    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }

  private markEndpointFailure(endpointKey: string): void {
    if (this.failureCooldownMs <= 0) {
      return;
    }
    const previous = this.failedEndpoints.get(endpointKey);
    const consecutiveFailures = Math.max(1, (previous?.consecutiveFailures ?? 0) + 1);
    const multiplier = 2 ** Math.max(0, consecutiveFailures - 1);
    const backoffMs = Math.min(this.maxFailureCooldownMs, this.failureCooldownMs * multiplier);
    const probeMs = this.recoveryProbeIntervalMs > 0
      ? Math.min(backoffMs, this.recoveryProbeIntervalMs)
      : backoffMs;
    const now = Date.now();
    this.failedEndpoints.set(endpointKey, {
      nextRetryAt: now + backoffMs,
      nextProbeAt: now + probeMs,
      consecutiveFailures,
    });
  }

  private getEndpointKey(host: string, port: number): string {
    return formatPublicAddress(host, port);
  }
}
