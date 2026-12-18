/**
 * SellerCache
 *
 * Maintains the set of sellers a browser buyer may bridge to. Entries come
 * from periodic DHT discovery and/or a static
 * list supplied via config. The bridge only ever dials endpoints found here,
 * so the relay can never be used as an open TCP proxy.
 */

import { randomBytes } from 'node:crypto';
import {
  DHTNode,
  DEFAULT_DHT_CONFIG,
  DEFAULT_LOOKUP_CONFIG,
  HttpMetadataResolver,
  LEGACY_METADATA_VERSION,
  OFFICIAL_BOOTSTRAP_NODES,
  PeerLookup,
  SERVED_METADATA_VERSIONS,
  appendMetadataSignature,
  findVerifiedMetadataBody,
  toBootstrapConfig,
  verifyAndDecodeMetadataBytes,
} from '@antseed/node/discovery';
import { toPeerId } from '@antseed/node';
import type { PeerMetadata } from '@antseed/node';
import type { LookupResult, PeerEndpoint, ResolveRawDetailedResult } from '@antseed/node/discovery';

export interface CachedMetadataVariant {
  metadata: PeerMetadata;
  rawMetadata?: string;
}

export interface CachedSeller extends CachedMetadataVariant {
  /** Seller-signed fallback versions strictly older than `metadata.version`. */
  variants?: Map<number, CachedMetadataVariant>;
}

interface DeferredVariantState {
  host: string;
  port: number;
  versionRetryAt: Map<number, number>;
}

function recoverVerifiedMetadataBytes(metadata: PeerMetadata): Uint8Array | null {
  if (typeof metadata.signature !== 'string' || !/^[0-9a-f]{130}$/i.test(metadata.signature)) {
    return null;
  }
  try {
    const signature = Uint8Array.from(Buffer.from(metadata.signature, 'hex'));
    const verifiedBody = findVerifiedMetadataBody(metadata, signature);
    return verifiedBody ? appendMetadataSignature(verifiedBody, signature) : null;
  } catch {
    return null;
  }
}

function isFreshMetadata(metadata: PeerMetadata, now: number): boolean {
  const ts = typeof metadata.timestamp === 'number' ? metadata.timestamp : 0;
  return ts === 0 || now - ts < PEER_STALE_MS;
}

function selectVariantForVersion(
  entry: CachedSeller,
  maxVersion: number | undefined,
  now: number,
): CachedMetadataVariant | null {
  if (maxVersion === undefined) return entry;
  let best: CachedMetadataVariant | null = null;
  const consider = (candidate: CachedMetadataVariant): void => {
    if (!isFreshMetadata(candidate.metadata, now)) return;
    if (typeof candidate.metadata.version !== 'number' || candidate.metadata.version > maxVersion) return;
    if (!best || candidate.metadata.version > best.metadata.version) best = candidate;
  };
  consider(entry);
  if (entry.variants) {
    for (const variant of entry.variants.values()) consider(variant);
  }
  return best;
}

export interface SellerEndpoint {
  host: string;
  port: number;
  /**
   * True for operator-configured static sellers. Discovered endpoints come
   * from attacker-controllable DHT announcements, so the bridge applies the
   * private-address guard before dialing them.
   */
  trusted: boolean;
}

export interface StaticSeller {
  peerId: string;
  host: string;
  port: number;
}

export interface SellerCacheConfig {
  dht: boolean;
  pollIntervalMs: number;
  staticSellers: StaticSeller[];
  bootstrapNodes?: { host: string; port: number }[];
  /** Optional hook to supply a custom metadata resolver (primarily for tests). */
  createResolver?: () => HttpMetadataResolver;
  /** Optional hook replacing DHT + PeerLookup discovery (primarily for tests). */
  discoverPeers?: (resolver: HttpMetadataResolver) => Promise<LookupResult[]>;
  /** Optional clock source (primarily for tests). */
  now?: () => number;
}

/**
 * Orders fallback versions below `primaryVersion`: `LEGACY_METADATA_VERSION` first so a single
 * successful fallback fetch unblocks every version-capped client, then remaining versions newest-first.
 */
function orderedFallbackVersions(primaryVersion: number): number[] {
  const older = SERVED_METADATA_VERSIONS.filter((v) => v < primaryVersion);
  const rest = older.filter((v) => v !== LEGACY_METADATA_VERSION).sort((a, b) => b - a);
  return older.includes(LEGACY_METADATA_VERSION) ? [LEGACY_METADATA_VERSION, ...rest] : rest;
}

function sortDueVersions(versions: number[]): number[] {
  const rest = versions.filter((v) => v !== LEGACY_METADATA_VERSION).sort((a, b) => b - a);
  return versions.includes(LEGACY_METADATA_VERSION) ? [LEGACY_METADATA_VERSION, ...rest] : rest;
}
const DHT_WARMUP_MS = 15_000;
const PEER_STALE_MS = 2 * 60 * 60_000;
const VARIANT_REFRESH_AGE_MS = PEER_STALE_MS / 2;
const DEFAULT_SIGNALING_PORT = 6882;

/**
 * Parses `host[:port]`, `[v6]:port`, or a bare IPv6 address (no port).
 * Returns null on malformed input.
 */
export function parseHostPort(address: string): { host: string; port: number } | null {
  let host: string;
  let portStr: string | undefined;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(address);
  if (bracket) {
    host = bracket[1]!;
    portStr = bracket[2];
  } else if (address.split(':').length > 2) {
    host = address; // bare IPv6, no port
  } else {
    [host, portStr] = address.split(':') as [string, string | undefined];
  }
  if (!host) return null;
  const port = portStr ? parseInt(portStr, 10) : DEFAULT_SIGNALING_PORT;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}

/** Parses `peerId@host:port[,peerId@host:port...]` (port optional). */
export function parseStaticSellers(raw: string): StaticSeller[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf('@');
      if (at < 0) throw new Error(`invalid static seller "${entry}" — expected peerId@host:port`);
      const peerId = toPeerId(entry.slice(0, at));
      const [host, portStr] = entry.slice(at + 1).split(':');
      if (!host) throw new Error(`invalid static seller "${entry}" — missing host`);
      const port = portStr ? parseInt(portStr, 10) : DEFAULT_SIGNALING_PORT;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`invalid static seller "${entry}" — bad port`);
      }
      return { peerId, host, port };
    });
}

type VariantFetchOutcome =
  | { status: 'ok'; variant: CachedMetadataVariant }
  | { status: 'rate-limited'; retryAfterMs: number }
  | { status: 'failed' };

async function fetchVerifiedVariant(
  resolver: HttpMetadataResolver,
  endpoint: PeerEndpoint,
  expectedPeerId: string,
  targetVersion: number,
  now: number,
): Promise<VariantFetchOutcome> {
  let outcome: ResolveRawDetailedResult;
  try {
    if (resolver.resolveRawDetailed) {
      outcome = await resolver.resolveRawDetailed(endpoint, targetVersion, { preferBinary: true });
    } else {
      const resolved = await resolver.resolveRaw(endpoint, targetVersion, { preferBinary: true });
      outcome = resolved ? { status: 'ok', resolved } : { status: 'failed' };
    }
  } catch {
    return { status: 'failed' };
  }
  if (outcome.status !== 'ok') return outcome;

  const { metadata, rawBytes } = outcome.resolved;
  const signedBytes = rawBytes ?? recoverVerifiedMetadataBytes(metadata);
  if (!signedBytes) return { status: 'failed' };
  const verified = verifyAndDecodeMetadataBytes(signedBytes, { maxBytes: signedBytes.byteLength });
  if (
    !verified
    || verified.peerId !== expectedPeerId
    || verified.version > targetVersion
    || !isFreshMetadata(verified, now)
  ) {
    return { status: 'failed' };
  }
  return {
    status: 'ok',
    variant: {
      metadata: verified,
      rawMetadata: Buffer.from(signedBytes).toString('base64'),
    },
  };
}

export class SellerCache {
  private discovered = new Map<string, CachedSeller>();
  private deferredVariants = new Map<string, DeferredVariantState>();
  private updatedAt: string = new Date(0).toISOString();
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly config: SellerCacheConfig) {}

  private now(): number {
    return this.config.now ? this.config.now() : Date.now();
  }

  start(): void {
    if (!this.config.dht) return;
    this.warmupTimer = setTimeout(() => void this.safePoll(), DHT_WARMUP_MS);
    this.timer = setInterval(() => void this.safePoll(), this.config.pollIntervalMs);
  }

  stop(): void {
    if (this.warmupTimer !== null) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Endpoint for a peerId, or null if unknown. Static entries win. */
  resolve(peerId: string): SellerEndpoint | null {
    const id = peerId.toLowerCase();
    const staticEntry = this.config.staticSellers.find((s) => s.peerId === id);
    if (staticEntry) return { host: staticEntry.host, port: staticEntry.port, trusted: true };

    const meta = this.discovered.get(id)?.metadata;
    if (!meta?.publicAddress) return null;
    if (!isFreshMetadata(meta, this.now())) return null;

    const parsed = parseHostPort(meta.publicAddress);
    if (!parsed) return null;
    return { ...parsed, trusted: false };
  }

  snapshot(maxVersion?: number): {
    peers: PeerMetadata[];
    rawMetadata?: Record<string, string>;
    static: StaticSeller[];
    updatedAt: string;
  } {
    const now = this.now();
    const peers: PeerMetadata[] = [];
    const rawMetadata: Record<string, string> = {};
    let hasRaw = false;
    for (const entry of this.discovered.values()) {
      if (!isFreshMetadata(entry.metadata, now)) continue;
      const selected = selectVariantForVersion(entry, maxVersion, now);
      if (!selected) continue;
      peers.push(selected.metadata);
      if (selected.rawMetadata) {
        rawMetadata[selected.metadata.peerId.toLowerCase()] = selected.rawMetadata;
        hasRaw = true;
      }
    }
    return {
      peers,
      ...(hasRaw ? { rawMetadata } : {}),
      static: this.config.staticSellers,
      updatedAt: this.updatedAt,
    };
  }

  /** Whether this instance has a usable, sufficiently fresh seller view. */
  isReady(maxAgeMs: number): boolean {
    if (this.config.staticSellers.length > 0) return true;
    if (!this.config.dht) return false;
    const updatedAtMs = Date.parse(this.updatedAt);
    return Number.isFinite(updatedAtMs) && this.now() - updatedAtMs <= maxAgeMs;
  }

  async poll(): Promise<void> {
    const resolver = this.config.createResolver
      ? this.config.createResolver()
      : new HttpMetadataResolver({ preferBinary: true });

    // Phase 1: Prioritize due throttled fallback fetches before primary discovery spends
    // a tight per-IP seller quota slot, keeping older version-capped clients from starving.
    const retainedIfRateLimited = new Set<string>();
    const phase1Now = this.now();
    await Promise.all([...this.deferredVariants.entries()].map(async ([id, deferred]) => {
      const existing = this.discovered.get(id);
      if (!existing || !isFreshMetadata(existing.metadata, phase1Now)) {
        this.deferredVariants.delete(id);
        return;
      }
      // Keep the still-fresh entry across polls while the seller is actively rate-limited.
      retainedIfRateLimited.add(id);
      // If the primary announcement itself is past half its lifetime, let Phase 2 refresh
      // primary first so neither primary nor fallback variants can starve each other.
      const primaryTs = typeof existing.metadata.timestamp === 'number' ? existing.metadata.timestamp : 0;
      if (primaryTs !== 0 && phase1Now - primaryTs >= VARIANT_REFRESH_AGE_MS) return;
      const dueVersions = sortDueVersions(
        [...deferred.versionRetryAt.entries()]
          .filter(([, retryAt]) => retryAt <= phase1Now)
          .map(([version]) => version),
      );
      if (dueVersions.length === 0) return;

      for (let i = 0; i < dueVersions.length; i += 1) {
        const targetVersion = dueVersions[i]!;
        const outcome = await fetchVerifiedVariant(
          resolver,
          { host: deferred.host, port: deferred.port },
          id,
          targetVersion,
          this.now(),
        );
        if (outcome.status === 'ok') {
          const variants = existing.variants ?? new Map<number, CachedMetadataVariant>();
          variants.set(outcome.variant.metadata.version, outcome.variant);
          existing.variants = variants;
          deferred.versionRetryAt.delete(targetVersion);
        } else if (outcome.status === 'rate-limited') {
          const retryAt = this.now() + outcome.retryAfterMs;
          for (let j = i; j < dueVersions.length; j += 1) {
            deferred.versionRetryAt.set(dueVersions[j]!, retryAt);
          }
          break;
        } else {
          deferred.versionRetryAt.delete(targetVersion);
        }
      }
      if (deferred.versionRetryAt.size === 0) {
        this.deferredVariants.delete(id);
      }
    }));

    // Phase 2: Discover primary announcements.
    let results: LookupResult[];
    if (this.config.discoverPeers) {
      results = await this.config.discoverPeers(resolver);
    } else {
      const peerId = toPeerId(randomBytes(20).toString('hex'));
      const dht = new DHTNode({
        ...DEFAULT_DHT_CONFIG,
        port: 0,
        bootstrapNodes: this.config.bootstrapNodes ?? toBootstrapConfig(OFFICIAL_BOOTSTRAP_NODES),
        peerId,
      });
      try {
        await dht.start();
        const peerLookup = new PeerLookup({
          dht,
          metadataResolver: resolver,
          requireValidSignature: DEFAULT_LOOKUP_CONFIG.requireValidSignature,
          allowStaleMetadata: DEFAULT_LOOKUP_CONFIG.allowStaleMetadata,
          maxAnnouncementAgeMs: DEFAULT_LOOKUP_CONFIG.maxAnnouncementAgeMs,
          maxClientServerClockSkewMs: DEFAULT_LOOKUP_CONFIG.maxClientServerClockSkewMs,
          maxResults: DEFAULT_LOOKUP_CONFIG.maxResults,
        });
        results = await peerLookup.findAllExhaustive();
      } finally {
        await dht.stop().catch(() => {});
      }
    }

    // Deduplicate by peerId before parallel variant fetches so concurrent writes cannot race.
    const deduped = new Map<string, { result: LookupResult; signedBytes?: Uint8Array }>();
    for (const result of results) {
      const id = result.metadata.peerId.toLowerCase();
      const prev = deduped.get(id);
      const prevTs = typeof prev?.result.metadata.timestamp === 'number' ? prev.result.metadata.timestamp : -1;
      const nextTs = typeof result.metadata.timestamp === 'number' ? result.metadata.timestamp : -1;
      if (prev && !(nextTs >= prevTs)) continue;
      const previousBytes = prev?.result.metadata.signature === result.metadata.signature
        ? prev?.signedBytes
        : undefined;
      const signedBytes = result.signedMetadataBytes
        ?? recoverVerifiedMetadataBytes(result.metadata)
        ?? previousBytes;
      deduped.set(id, { result, ...(signedBytes ? { signedBytes } : {}) });
    }

    // Phase 3: Build next cache, retaining fresh verified fallback variants across polls
    // and honoring seller Retry-After windows when older version fetches are throttled.
    const pollNow = this.now();
    const next = new Map<string, CachedSeller>();
    await Promise.all([...deduped.entries()].map(async ([id, { result, signedBytes }]) => {
      const rawMetadata = signedBytes ? Buffer.from(signedBytes).toString('base64') : undefined;
      const variants = new Map<number, CachedMetadataVariant>();
      const priorVariants = this.discovered.get(id)?.variants;
      if (priorVariants) {
        for (const [version, variant] of priorVariants.entries()) {
          if (version < result.metadata.version && isFreshMetadata(variant.metadata, pollNow)) {
            variants.set(version, variant);
          }
        }
      }

      const olderVersions = orderedFallbackVersions(result.metadata.version);
      for (let i = 0; i < olderVersions.length; i += 1) {
        const targetVersion = olderVersions[i]!;
        const cached = variants.get(targetVersion);
        if (cached) {
          const ts = typeof cached.metadata.timestamp === 'number' ? cached.metadata.timestamp : 0;
          if (ts === 0 || pollNow - ts < VARIANT_REFRESH_AGE_MS) continue;
        }
        const retryAt = this.deferredVariants.get(id)?.versionRetryAt.get(targetVersion);
        if (retryAt !== undefined && retryAt > pollNow) continue;

        const outcome = await fetchVerifiedVariant(
          resolver,
          { host: result.host, port: result.port },
          id,
          targetVersion,
          this.now(),
        );
        if (outcome.status === 'ok') {
          variants.set(outcome.variant.metadata.version, outcome.variant);
          const deferred = this.deferredVariants.get(id);
          deferred?.versionRetryAt.delete(targetVersion);
          if (deferred && deferred.versionRetryAt.size === 0) {
            this.deferredVariants.delete(id);
          }
        } else if (outcome.status === 'rate-limited') {
          const deferred = this.deferredVariants.get(id) ?? {
            host: result.host,
            port: result.port,
            versionRetryAt: new Map<number, number>(),
          };
          deferred.host = result.host;
          deferred.port = result.port;
          const nextRetryAt = this.now() + outcome.retryAfterMs;
          for (let j = i; j < olderVersions.length; j += 1) {
            const pendingVersion = olderVersions[j]!;
            const existingVariant = variants.get(pendingVersion);
            if (existingVariant) {
              const ts = typeof existingVariant.metadata.timestamp === 'number' ? existingVariant.metadata.timestamp : 0;
              if (ts === 0 || pollNow - ts < VARIANT_REFRESH_AGE_MS) continue;
            }
            deferred.versionRetryAt.set(pendingVersion, nextRetryAt);
          }
          this.deferredVariants.set(id, deferred);
          break;
        }
      }

      next.set(id, {
        metadata: result.metadata,
        ...(rawMetadata ? { rawMetadata } : {}),
        ...(variants.size > 0 ? { variants } : {}),
      });
    }));

    // Retain still-fresh primary entries whose seller is currently rate-limited (either in
    // Retry-After cooldown or after Phase 1 spent its tight quota slot on a fallback variant).
    for (const id of retainedIfRateLimited) {
      if (next.has(id)) continue;
      const existing = this.discovered.get(id);
      if (!existing || !isFreshMetadata(existing.metadata, pollNow)) continue;
      if (existing.variants) {
        for (const [version, variant] of [...existing.variants.entries()]) {
          if (!isFreshMetadata(variant.metadata, pollNow)) {
            existing.variants.delete(version);
          }
        }
      }
      next.set(id, existing);
    }

    for (const id of [...this.deferredVariants.keys()]) {
      if (!next.has(id)) this.deferredVariants.delete(id);
    }

    this.discovered = next;
    this.updatedAt = new Date(pollNow).toISOString();
    console.log(`[relay] discovery poll complete — ${next.size} peers`);
  }

  private async safePoll(): Promise<void> {
    try {
      await this.poll();
    } catch (err) {
      console.error('[relay] discovery poll error:', err);
    }
  }
}
