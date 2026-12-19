import type {
  PeerEndpoint,
  MetadataResolver,
  ResolvedMetadata,
  ResolveRawDetailedResult,
  ResolveRawOptions,
} from './metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from './peer-metadata.js';
import { decodeMetadata } from './metadata-codec.js';
import { readStreamBytesWithLimit } from './verification-utils.js';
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
  /**
   * Opt into binary wire metadata (`Accept: application/octet-stream, application/json`).
   * Default: false (native buyers keep exact JSON pricing without float32 rounding).
   */
  preferBinary?: boolean;
}

type FailedEndpointState = {
  nextRetryAt: number;
  nextProbeAt: number;
  consecutiveFailures: number;
}

export class HttpMetadataResolver implements MetadataResolver {
  private readonly timeoutMs: number;
  private readonly metadataPortOffset: number;
  private readonly failureCooldownMs: number;
  private readonly maxFailureCooldownMs: number;
  private readonly recoveryProbeIntervalMs: number;
  private readonly maxConcurrent: number;
  private readonly maxResponseBytes: number;
  private readonly preferBinary: boolean;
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
    this.preferBinary = config?.preferBinary ?? false;
    this.failedEndpoints = new Map<string, FailedEndpointState>();
  }

  async resolve(peer: PeerEndpoint): Promise<PeerMetadata | null> {
    const resolved = await this.resolveRaw(peer);
    return resolved?.metadata ?? null;
  }

  async resolveRaw(
    peer: PeerEndpoint,
    requestedVersion = METADATA_VERSION,
    options?: ResolveRawOptions,
  ): Promise<ResolvedMetadata | null> {
    const outcome = await this.resolveRawDetailed(peer, requestedVersion, options);
    return outcome.status === 'ok' ? outcome.resolved : null;
  }

  async resolveRawDetailed(
    peer: PeerEndpoint,
    requestedVersion = METADATA_VERSION,
    options?: ResolveRawOptions,
  ): Promise<ResolveRawDetailedResult> {
    const metadataPort = peer.port + this.metadataPortOffset;
    const host = peer.host.toLowerCase();
    const endpointKey = this.getEndpointKey(host, metadataPort);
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
          return { status: 'failed' };
        }
        debugLog(
          `[MetadataResolver] Probing ${endpointKey} during failure cooldown `
          + `${failedState.nextRetryAt - now}ms remaining after `
          + `${failedState.consecutiveFailures} failure(s)`,
        );
      }
    }

    const url = `http://${peer.host}:${metadataPort}/metadata`;
    const wantBinary = options?.preferBinary ?? this.preferBinary;

    await this.acquireSlot();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // Request JSON by default so native buyers preserve exact unit prices; callers
      // that specifically need seller-signed wire bytes opt in via `preferBinary`.
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          [METADATA_VERSION_HEADER]: String(requestedVersion),
          accept: wantBinary ? 'application/octet-stream, application/json' : 'application/json',
        },
      });

      if (!response.ok) {
        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          debugWarn(`[MetadataResolver] Rate-limited resolving ${url}: HTTP 429 (retryAfterMs=${retryAfterMs})`);
          return { status: 'rate-limited', retryAfterMs };
        }
        this.markEndpointFailure(endpointKey);
        debugWarn(`[MetadataResolver] Failed to resolve ${url}: HTTP ${response.status}`);
        return { status: 'failed' };
      }

      const rawBytes = await readResponseBytesWithLimit(response, this.maxResponseBytes);
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      let metadata: PeerMetadata;
      let signedBytes: Uint8Array | undefined;
      if (contentType.includes('application/octet-stream')) {
        metadata = decodeMetadata(rawBytes);
        signedBytes = rawBytes;
      } else {
        metadata = JSON.parse(new TextDecoder().decode(rawBytes)) as PeerMetadata;
      }
      const resolvedAtMs = Date.now();
      metadata.resolvedAtMs = resolvedAtMs;
      const serverDateHeader = response.headers.get('date');
      const serverDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
      if (Number.isFinite(serverDateMs)) {
        metadata.serverDateMs = serverDateMs;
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
      return { status: 'ok', resolved: signedBytes ? { metadata, rawBytes: signedBytes } : { metadata } };
    } catch (err) {
      this.markEndpointFailure(endpointKey);
      const reason = err instanceof DOMException && err.name === 'AbortError'
        ? 'timeout'
        : err instanceof SyntaxError
          ? 'invalid JSON'
          : err instanceof RangeError
            ? err.message
            : 'network error';
      debugWarn(`[MetadataResolver] Failed to resolve ${url}: ${reason}`);
      return { status: 'failed' };
    } finally {
      clearTimeout(timeout);
      this.releaseSlot();
    }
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

async function readResponseBytesWithLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new RangeError(`metadata response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new RangeError(`metadata response exceeds ${maxBytes} bytes`);
    }
    return bytes;
  }

  return readStreamBytesWithLimit(
    response.body,
    maxBytes,
    () => new RangeError(`metadata response exceeds ${maxBytes} bytes`),
  );
}

const DEFAULT_RETRY_AFTER_MS = 60_000;
/** Cap Retry-After delays at 10 minutes (well inside the 30-minute metadata freshness window). */
export const MAX_METADATA_RETRY_AFTER_MS = 10 * 60_000;

function parseRetryAfterMs(header: string | null): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const trimmed = header.trim();
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (!/^\d+$/.test(trimmed)) return DEFAULT_RETRY_AFTER_MS;
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return MAX_METADATA_RETRY_AFTER_MS;
    const delayMs = seconds * 1_000;
    return Number.isFinite(delayMs) ? Math.min(delayMs, MAX_METADATA_RETRY_AFTER_MS) : MAX_METADATA_RETRY_AFTER_MS;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delayMs = parsedDate - Date.now();
    if (!Number.isFinite(delayMs) || delayMs < 0) return DEFAULT_RETRY_AFTER_MS;
    return Math.min(delayMs, MAX_METADATA_RETRY_AFTER_MS);
  }
  return DEFAULT_RETRY_AFTER_MS;
}
