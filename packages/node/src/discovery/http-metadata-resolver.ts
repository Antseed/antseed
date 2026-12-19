import net from 'node:net';
import type { PeerEndpoint, MetadataResolver } from './metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from './peer-metadata.js';
import {
  assertPublicDialAddress,
  BlockedAddressError,
  isBlockedHost,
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

class MetadataTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetadataTimeoutError';
  }
}

function cancelQuietly(target: { cancel: () => Promise<unknown> } | null | undefined): void {
  if (!target) return;
  try {
    void Promise.resolve(target.cancel()).catch(() => {});
  } catch {
    // Ignore synchronous cancellation errors so slot release in finally is never blocked.
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  abortError: Error,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    promise.then((value) => onLateResolve?.(value), () => {});
    return Promise.reject(abortError);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      settled = true;
      reject(abortError);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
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
    const warnInvalidEndpoint = (): null => {
      debugWarn(`[MetadataResolver] Blocked invalid endpoint ${trimmedHost || '<empty>'}:${metadataPort}`);
      return null;
    };
    if (
      trimmedHost.length === 0
      || /[\x00-\x1f\x7f\s/?#@\\%]/u.test(trimmedHost)
      || !Number.isInteger(metadataPort)
      || metadataPort < 1
      || metadataPort > 65535
    ) {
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
    const controller = new AbortController();
    const timeoutError = new MetadataTimeoutError('metadata request timed out');
    const timeout = setTimeout(() => controller.abort(timeoutError), this.timeoutMs);
    try {
      let fetchUrl = url;
      if (!this.allowPrivateAddresses && net.isIP(dialHost) === 0) {
        const validatedIp = await raceWithAbort(
          assertPublicDialAddress(dialHost, this.lookupFn),
          controller.signal,
          timeoutError,
        );
        // Pin fetch to the validated IP so neither fetch nor an ambient proxy can re-resolve
        // the hostname to a private or loopback target (0-TTL DNS rebinding TOCTOU).
        fetchUrl = `http://${formatPublicAddress(validatedIp, metadataPort)}/metadata`;
      }
      if (controller.signal.aborted) {
        throw timeoutError;
      }

      // Ask for the newest metadata version this build understands; sellers
      // that predate negotiation ignore the header and send v12.
      const response = await raceWithAbort(
        fetch(fetchUrl, {
          method: 'GET',
          headers: { [METADATA_VERSION_HEADER]: String(METADATA_VERSION) },
          redirect: 'manual',
          signal: controller.signal,
        }),
        controller.signal,
        timeoutError,
        (lateResponse) => cancelQuietly(lateResponse.body),
      );
      if (controller.signal.aborted) {
        cancelQuietly(response.body);
        throw timeoutError;
      }

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        cancelQuietly(response.body);
        this.markEndpointFailure(endpointKey);
        debugWarn(`[MetadataResolver] Failed to resolve ${url}: HTTP ${response.status} (redirect refused)`);
        return null;
      }

      if (!response.ok) {
        cancelQuietly(response.body);
        // 429 is a short-lived throttle, not a dead endpoint: skip it this round without a failure backoff.
        if (response.status !== 429) this.markEndpointFailure(endpointKey);
        debugWarn(`[MetadataResolver] Failed to resolve ${url}: HTTP ${response.status}`);
        return null;
      }

      const body = await readResponseBodyWithLimit(response, this.maxResponseBytes, controller.signal, timeoutError);
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('metadata response must be a JSON object');
      }
      const metadata = parsed as PeerMetadata;
      const resolvedAtMs = Date.now();
      metadata.resolvedAtMs = resolvedAtMs;
      const serverDateHeader = response.headers.get('date');
      const serverDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
      if (Number.isFinite(serverDateMs)) {
        metadata.serverDateMs = serverDateMs;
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
      this.markEndpointFailure(endpointKey);
      if (err instanceof BlockedAddressError) {
        debugWarn(`[MetadataResolver] Blocked ${url}: ${err.message}`);
        return null;
      }
      const isTimeout = err instanceof MetadataTimeoutError
        || (err instanceof DOMException && err.name === 'AbortError')
        || (err instanceof Error && err.name === 'AbortError')
        || controller.signal.aborted;
      let reason = 'network error';
      if (isTimeout) {
        reason = 'timeout';
      } else if (err instanceof SyntaxError) {
        reason = 'invalid JSON';
      } else if (err instanceof RangeError) {
        reason = err.message;
      }
      debugWarn(`[MetadataResolver] Failed to resolve ${url}: ${reason}`);
      return null;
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
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer slot ownership directly so activeCount never transiently drops below maxConcurrent.
      next();
      return;
    }
    if (this.activeCount > 0) {
      this.activeCount -= 1;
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

async function readResponseBodyWithLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  timeoutError: Error,
): Promise<string> {
  const contentLength = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    cancelQuietly(response.body);
    throw new RangeError(`metadata response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) {
    const text = await raceWithAbort(response.text(), signal, timeoutError);
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new RangeError(`metadata response exceeds ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await raceWithAbort(reader.read(), signal, timeoutError);
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new RangeError(`metadata response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (err) {
    cancelQuietly(reader);
    throw err;
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}
