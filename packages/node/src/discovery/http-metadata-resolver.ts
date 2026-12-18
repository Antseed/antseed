import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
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
  /** Optional explicit HTTP/HTTPS proxy URL for metadata requests (also honors global Undici ProxyAgent / EnvHttpProxyAgent). */
  proxyUrl?: string;
  /** Optional comma-separated NO_PROXY list applied when proxyUrl is configured. */
  noProxy?: string;
}

type ResolvedProxy = {
  url: URL;
  headers: Record<string, string>;
  ca?: string | Buffer | Array<string | Buffer>;
};

const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

function getSymbolProperty(target: object, description: string): unknown {
  const sym = Object.getOwnPropertySymbols(target).find((s) => s.description === description);
  return sym ? (target as Record<symbol, unknown>)[sym] : undefined;
}

function shouldBypassProxy(host: string, port: number, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const lowerHost = unwrapBracketedHost(host).toLowerCase();
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let pattern = entry;
    let entryPort: number | null = null;
    if (pattern.startsWith('[')) {
      const close = pattern.indexOf(']');
      if (close > 1) {
        const rest = pattern.slice(close + 1);
        pattern = pattern.slice(1, close);
        if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) entryPort = Number(rest.slice(1));
      }
    } else {
      const colon = pattern.lastIndexOf(':');
      if (colon > 0 && pattern.indexOf(':') === colon && /^\d+$/.test(pattern.slice(colon + 1))) {
        entryPort = Number(pattern.slice(colon + 1));
        pattern = pattern.slice(0, colon);
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const suffix = pattern.startsWith('.') ? pattern.slice(1) : pattern;
    if (lowerHost === suffix || (net.isIP(lowerHost) === 0 && lowerHost.endsWith(`.${suffix}`))) {
      return true;
    }
  }
  return false;
}

function parseProxyUrl(rawUri: string, extraHeaders?: Record<string, string>, ca?: unknown): ResolvedProxy | null {
  let url: URL;
  try {
    url = new URL(rawUri);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const headers: Record<string, string> = {};
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers[k.toLowerCase()] = v;
    }
  }
  if ((url.username || url.password) && !headers['proxy-authorization']) {
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers['proxy-authorization'] = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
  }
  return {
    url,
    headers,
    ...(ca !== undefined ? { ca: ca as ResolvedProxy['ca'] } : {}),
  };
}

function extractUndiciProxyAgent(agent: unknown): ResolvedProxy | null {
  if (!agent || typeof agent !== 'object') return null;
  const opts = getSymbolProperty(agent, 'proxy agent options') as { uri?: unknown } | undefined;
  if (!opts || typeof opts.uri !== 'string') return null;
  const rawHeaders = getSymbolProperty(agent, 'proxy headers') as Record<string, string> | undefined;
  const tlsSettings = getSymbolProperty(agent, 'proxy tls settings') as { ca?: unknown } | undefined;
  return parseProxyUrl(opts.uri, rawHeaders, tlsSettings?.ca);
}

function resolveConfiguredProxy(
  host: string,
  port: number,
  explicitProxyUrl: string | undefined,
  explicitNoProxy: string | undefined,
): { proxy: ResolvedProxy; noProxy?: string } | null {
  const envNoProxy = process.env['NO_PROXY'] ?? process.env['no_proxy'];
  if (explicitProxyUrl) {
    const noProxy = explicitNoProxy ?? envNoProxy;
    if (shouldBypassProxy(host, port, noProxy)) return null;
    const parsed = parseProxyUrl(explicitProxyUrl);
    return parsed ? { proxy: parsed, ...(noProxy ? { noProxy } : {}) } : null;
  }

  const dispatcher = (globalThis as Record<symbol, unknown>)[UNDICI_GLOBAL_DISPATCHER];
  if (dispatcher && typeof dispatcher === 'object') {
    const envHttpAgent = getSymbolProperty(dispatcher, 'http proxy agent');
    if (envHttpAgent) {
      if (shouldBypassProxy(host, port, envNoProxy)) return null;
      const parsed = extractUndiciProxyAgent(envHttpAgent);
      return parsed ? { proxy: parsed, ...(envNoProxy ? { noProxy: envNoProxy } : {}) } : null;
    }
    const directAgent = extractUndiciProxyAgent(dispatcher);
    if (directAgent) return { proxy: directAgent };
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
    this.failedEndpoints = new Map<string, FailedEndpointState>();
  }

  async resolve(peer: PeerEndpoint): Promise<PeerMetadata | null> {
    const metadataPort = peer.port + this.metadataPortOffset;
    const trimmedHost = peer.host.trim();
    if (trimmedHost.length === 0 || !Number.isInteger(metadataPort) || metadataPort < 1 || metadataPort > 65535) {
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost || '<empty>'}:${metadataPort}`);
      return null;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(`http://${formatPublicAddress(trimmedHost, metadataPort)}/metadata`);
    } catch {
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost}:${metadataPort}`);
      return null;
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
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost}:${metadataPort}`);
      return null;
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
    try {
      const configuredProxy = resolveConfiguredProxy(dialHost, metadataPort, this.proxyUrl, this.noProxy);
      let proxyTarget: { proxy: ResolvedProxy; validatedIp: string } | undefined;
      if (configuredProxy) {
        // Validate the destination BEFORE contacting the proxy and send the validated IP literal
        // so the proxy cannot independently re-resolve the peer hostname into an internal address.
        let validatedIp = dialHost;
        if (!this.allowPrivateAddresses) {
          validatedIp = await assertPublicDialAddress(dialHost, this.lookupFn);
        } else if (this.lookupFn && net.isIP(dialHost) === 0) {
          const records = await this.lookupFn(dialHost, { all: true });
          const first = records[0];
          if (!first) throw new Error(`DNS returned no addresses for ${dialHost}`);
          validatedIp = typeof first === 'string' ? first : first.address;
        }
        if (!shouldBypassProxy(validatedIp, metadataPort, configuredProxy.noProxy)) {
          proxyTarget = { proxy: configuredProxy.proxy, validatedIp };
        }
      }

      const response = await this.fetchMetadataHttp(dialHost, metadataPort, proxyTarget);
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

  // Atomic DNS + dial via node:http avoids undici's second unguarded lookup (0-TTL DNS rebinding TOCTOU).
  private fetchMetadataHttp(
    host: string,
    port: number,
    proxyTarget?: { proxy: ResolvedProxy; validatedIp: string },
  ): Promise<HttpMetadataResponse> {
    return new Promise<HttpMetadataResponse>((resolve, reject) => {
      let settled = false;
      let gotResponse = false;
      let activeRes: http.IncomingMessage | null = null;
      let decoders: Transform[] = [];

      const destroyDecoders = (): void => {
        for (const stage of decoders) stage.destroy();
        decoders = [];
      };
      const destroyActive = (): void => {
        destroyDecoders();
        activeRes?.destroy();
        req.destroy();
      };
      const finish = (result: HttpMetadataResponse | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const req = proxyTarget
        ? (proxyTarget.proxy.url.protocol === 'https:' ? https : http).request({
            host: unwrapBracketedHost(proxyTarget.proxy.url.hostname),
            port: proxyTarget.proxy.url.port
              ? Number(proxyTarget.proxy.url.port)
              : (proxyTarget.proxy.url.protocol === 'https:' ? 443 : 80),
            path: `http://${formatPublicAddress(proxyTarget.validatedIp, port)}/metadata`,
            method: 'GET',
            agent: false,
            headers: {
              ...proxyTarget.proxy.headers,
              host: formatPublicAddress(host, port),
              [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
              'accept-encoding': 'gzip, deflate, br',
            },
            ...(proxyTarget.proxy.url.protocol === 'https:' && proxyTarget.proxy.ca
              ? { ca: proxyTarget.proxy.ca }
              : {}),
          })
        : http.request({
            host,
            port,
            path: '/metadata',
            method: 'GET',
            agent: false,
            headers: {
              [METADATA_VERSION_HEADER]: String(METADATA_VERSION),
              'accept-encoding': 'gzip, deflate, br',
            },
            ...(this.dialLookup ? { lookup: this.dialLookup } : {}),
          });

      const timeout = setTimeout(() => {
        finish(new MetadataTimeoutError('metadata request timed out'));
        destroyActive();
      }, this.timeoutMs);

      req.on('error', (err) => {
        destroyDecoders();
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        finish(new Error('metadata server sent unexpected upgrade'));
        destroyActive();
      });

      req.on('close', () => {
        if (!settled && !gotResponse) {
          destroyDecoders();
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

        const rejectOversizedResponse = (): void => {
          finish(new RangeError(`metadata response exceeds ${this.maxResponseBytes} bytes`));
          destroyActive();
        };

        const rawLength = res.headers['content-length'];
        const contentLength = Number(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? ''));
        if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
          res.on('error', () => {});
          rejectOversizedResponse();
          return;
        }

        try {
          decoders = createDecompressors(res.headers['content-encoding']);
        } catch (err) {
          res.on('error', () => {});
          finish(err instanceof Error ? err : new Error(String(err)));
          destroyActive();
          return;
        }

        const rawDate = res.headers['date'];
        const serverDateHeader = Array.isArray(rawDate) ? rawDate[0] : rawDate;
        const parsedDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
        const serverDateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : undefined;

        const chunks: Buffer[] = [];
        let decodedBytes = 0;
        let responseEnded = false;

        const finishBody = (): void => {
          finish({
            statusCode,
            body: new TextDecoder('utf-8').decode(Buffer.concat(chunks, decodedBytes)),
            serverDateMs,
          });
        };

        const withinLimit = (consume: (buf: Buffer, total: number) => void) => {
          let bytes = 0;
          return (chunk: Buffer | string): void => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buf.byteLength;
            if (bytes > this.maxResponseBytes) {
              rejectOversizedResponse();
              return;
            }
            consume(buf, bytes);
          };
        };

        const collectDecoded = withinLimit((buf, total) => {
          chunks.push(buf);
          decodedBytes = total;
        });

        res.on('error', (err) => {
          destroyDecoders();
          finish(err instanceof Error ? err : new Error(String(err)));
        });

        res.on('close', () => {
          if (!settled && !responseEnded && !res.complete) {
            destroyDecoders();
            finish(new Error('metadata response aborted'));
          }
        });

        const firstDecoder = decoders[0];
        const lastDecoder = decoders[decoders.length - 1];

        res.on('end', () => {
          responseEnded = true;
          if (settled) return;
          if (firstDecoder) firstDecoder.end();
          else finishBody();
        });

        if (firstDecoder && lastDecoder) {
          for (const stage of decoders) {
            stage.on('error', (err) => {
              finish(err instanceof Error ? err : new Error(String(err)));
              destroyActive();
            });
          }
          // Bound raw wire bytes, every intermediate stage, and final decoded output.
          for (let i = 0; i < decoders.length - 1; i += 1) {
            const current = decoders[i]!;
            const next = decoders[i + 1]!;
            current.on('data', withinLimit((buf) => { next.write(buf); }));
            current.on('end', () => {
              if (!settled) next.end();
            });
          }
          lastDecoder.on('data', collectDecoded);
          lastDecoder.on('end', finishBody);
          res.on('data', withinLimit((buf) => { firstDecoder.write(buf); }));
        } else {
          res.on('data', collectDecoded);
        }
      });

      req.end();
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
    return `${host}:${port}`;
  }
}
