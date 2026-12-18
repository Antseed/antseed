import http from 'node:http';
import type net from 'node:net';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { PeerEndpoint, MetadataResolver } from './metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from './peer-metadata.js';
import {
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

function createDecompressor(encoding: string | undefined): Transform | null {
  if (!encoding || encoding === 'identity') return null;
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.createGunzip();
  if (encoding === 'deflate') return zlib.createInflate();
  if (encoding === 'br') return zlib.createBrotliDecompress();
  throw new Error(`unsupported content-encoding: ${encoding}`);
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
  private readonly dialLookup: net.LookupFunction | undefined;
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
    this.dialLookup = selectDialLookup(this.allowPrivateAddresses, config?.lookupFn);
    this.failedEndpoints = new Map<string, FailedEndpointState>();
  }

  async resolve(peer: PeerEndpoint): Promise<PeerMetadata | null> {
    const metadataPort = peer.port + this.metadataPortOffset;
    const trimmedHost = peer.host.trim();
    if (trimmedHost.length === 0 || !Number.isInteger(metadataPort) || metadataPort < 1 || metadataPort > 65535) {
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost || '<empty>'}:${metadataPort}`);
      return null;
    }

    const endpointKey = this.getEndpointKey(trimmedHost.toLowerCase(), metadataPort);

    if (!this.allowPrivateAddresses && isBlockedHost(trimmedHost)) {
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

    const dialHost = unwrapBracketedHost(trimmedHost);
    const url = `http://${formatPublicAddress(trimmedHost, metadataPort)}/metadata`;

    await this.acquireSlot();
    try {
      const response = await this.fetchMetadataHttp(dialHost, metadataPort);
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
  private fetchMetadataHttp(host: string, port: number): Promise<HttpMetadataResponse> {
    return new Promise<HttpMetadataResponse>((resolve, reject) => {
      let settled = false;
      const finish = (result: HttpMetadataResponse | Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      const req = http.request({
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
        req.destroy(new MetadataTimeoutError('metadata request timed out'));
      }, this.timeoutMs);

      req.on('error', (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      req.on('response', (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          res.on('error', () => {});
          res.destroy();
          finish({ statusCode, body: '' });
          return;
        }

        let decoder: Transform | null = null;
        const rejectOversizedResponse = (): void => {
          decoder?.destroy();
          res.destroy();
          req.destroy();
          finish(new RangeError(`metadata response exceeds ${this.maxResponseBytes} bytes`));
        };

        const rawLength = res.headers['content-length'];
        const contentLength = Number(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? ''));
        if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
          res.on('error', () => {});
          rejectOversizedResponse();
          return;
        }

        const rawEncoding = res.headers['content-encoding'];
        const encoding = (Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding)?.trim().toLowerCase();
        try {
          decoder = createDecompressor(encoding);
        } catch (err) {
          res.on('error', () => {});
          res.destroy();
          req.destroy();
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        const rawDate = res.headers['date'];
        const serverDateHeader = Array.isArray(rawDate) ? rawDate[0] : rawDate;
        const parsedDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
        const serverDateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : undefined;

        const chunks: Buffer[] = [];
        let wireBytes = 0;
        let decodedBytes = 0;
        let responseEnded = false;

        res.on('error', (err) => {
          decoder?.destroy();
          finish(err instanceof Error ? err : new Error(String(err)));
        });

        const collectDecoded = (chunk: Buffer | string): void => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          decodedBytes += buf.byteLength;
          if (decodedBytes > this.maxResponseBytes) {
            rejectOversizedResponse();
            return;
          }
          chunks.push(buf);
        };

        if (decoder) {
          const activeDecoder = decoder;
          activeDecoder.on('error', (err) => {
            res.destroy();
            req.destroy();
            finish(err instanceof Error ? err : new Error(String(err)));
          });
          activeDecoder.on('data', collectDecoded);
          activeDecoder.on('end', () => {
            finish({
              statusCode,
              body: Buffer.concat(chunks, decodedBytes).toString('utf8'),
              serverDateMs,
            });
          });
          // Bound both raw wire bytes and decompressed output to prevent compressed zip-bomb OOM.
          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            wireBytes += buf.byteLength;
            if (wireBytes > this.maxResponseBytes) {
              rejectOversizedResponse();
              return;
            }
            activeDecoder.write(buf);
          });
          res.on('end', () => {
            responseEnded = true;
            if (!settled) activeDecoder.end();
          });
          res.on('close', () => {
            if (!settled && !responseEnded && !res.complete) {
              activeDecoder.destroy();
              finish(new Error('metadata response aborted'));
            }
          });
        } else {
          res.on('data', collectDecoded);
          res.on('end', () => {
            responseEnded = true;
            finish({
              statusCode,
              body: Buffer.concat(chunks, decodedBytes).toString('utf8'),
              serverDateMs,
            });
          });
          res.on('close', () => {
            if (!settled && !responseEnded && !res.complete) {
              finish(new Error('metadata response aborted'));
            }
          });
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
