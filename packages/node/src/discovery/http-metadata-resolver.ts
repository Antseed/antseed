import http from 'node:http';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import type { PeerEndpoint, MetadataResolver } from './metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from './peer-metadata.js';
import {
  BlockedAddressError,
  createGuardedLookup,
  isBlockedHost,
  type DialAddressLookup,
} from './address-guard.js';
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

function createPermissiveLookup(lookupFn: DialAddressLookup): net.LookupFunction {
  return (hostname, options, callback) => {
    void Promise.resolve().then(() => lookupFn(hostname, { all: true })).then(
      (raw) => {
        const records: LookupAddress[] = raw.map((entry) =>
          typeof entry === 'string' ? { address: entry, family: net.isIP(entry) === 6 ? 6 : 4 } : entry,
        );
        if (records.length === 0) {
          callback(new Error(`DNS returned no addresses for ${hostname}`), options.all ? [] : '');
          return;
        }
        if (options.all) callback(null, records);
        else callback(null, records[0]!.address, records[0]!.family);
      },
      (err) => {
        callback((err instanceof Error ? err : new Error(String(err))) as NodeJS.ErrnoException, options.all ? [] : '');
      },
    );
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
  private readonly lookupFn?: DialAddressLookup;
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

    const dialHost = trimmedHost.startsWith('[') && trimmedHost.endsWith(']')
      ? trimmedHost.slice(1, -1)
      : trimmedHost;
    const urlHost = net.isIP(dialHost) === 6 ? `[${dialHost}]` : dialHost;
    const url = `http://${urlHost}:${metadataPort}/metadata`;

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
      const finishResolve = (result: HttpMetadataResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err);
      };

      const lookup = this.allowPrivateAddresses
        ? (this.lookupFn ? createPermissiveLookup(this.lookupFn) : undefined)
        : createGuardedLookup(this.lookupFn);

      const req = http.request({
        host,
        port,
        path: '/metadata',
        method: 'GET',
        agent: false,
        headers: { [METADATA_VERSION_HEADER]: String(METADATA_VERSION) },
        ...(lookup ? { lookup } : {}),
      });

      const timeout = setTimeout(() => {
        req.destroy(new MetadataTimeoutError('metadata request timed out'));
      }, this.timeoutMs);

      req.on('error', (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      });

      req.on('response', (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          res.on('error', () => {});
          res.destroy();
          finishResolve({ statusCode, body: '' });
          return;
        }

        const rawLength = res.headers['content-length'];
        const contentLength = Number(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? ''));
        if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
          res.on('error', () => {});
          res.destroy();
          req.destroy();
          finishReject(new RangeError(`metadata response exceeds ${this.maxResponseBytes} bytes`));
          return;
        }

        const rawDate = res.headers['date'];
        const serverDateHeader = Array.isArray(rawDate) ? rawDate[0] : rawDate;
        const parsedDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
        const serverDateMs = Number.isFinite(parsedDateMs) ? parsedDateMs : undefined;

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > this.maxResponseBytes) {
            res.destroy();
            req.destroy();
            finishReject(new RangeError(`metadata response exceeds ${this.maxResponseBytes} bytes`));
            return;
          }
          chunks.push(buf);
        });

        res.on('error', (err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        });

        res.on('end', () => {
          if (settled) return;
          finishResolve({
            statusCode,
            body: Buffer.concat(chunks, totalBytes).toString('utf8'),
            serverDateMs,
          });
        });

        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error('metadata response aborted'));
          }
        });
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
