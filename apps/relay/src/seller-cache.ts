/**
 * SellerCache
 *
 * Maintains the set of sellers a browser buyer may bridge to. Entries come
 * from periodic DHT discovery and/or a static
 * list supplied via config. The bridge only ever dials endpoints found here,
 * so the relay can never be used as an open TCP proxy.
 */

import { randomBytes } from 'node:crypto';
import * as nodeDiscovery from '@antseed/node/discovery';
import { toPeerId } from '@antseed/node';
import type { PeerMetadata } from '@antseed/node';
import type {
  LookupResult,
  MetadataResolver,
  PeerEndpoint,
  ResolveRawDetailedResult,
} from '@antseed/node/discovery';

export interface CachedMetadataVariant {
  metadata: PeerMetadata;
  rawMetadata?: string;
}

export interface CachedSeller extends CachedMetadataVariant {
  /** Seller-signed fallback versions strictly older than `metadata.version`. */
  variants?: Map<number, CachedMetadataVariant>;
}

/**
 * Optional discovery codec helpers resolved dynamically from `@antseed/node/discovery`
 * so `@antseed/relay` still starts and serves static/legacy snapshots when paired with
 * older published `@antseed/node >=0.1.0` peer releases that predate these exports.
 */
export interface DiscoveryCodecHelpers {
  LEGACY_METADATA_VERSION?: number;
  SERVED_METADATA_VERSIONS?: readonly number[];
  appendMetadataSignature?: typeof nodeDiscovery.appendMetadataSignature;
  findVerifiedMetadataBody?: typeof nodeDiscovery.findVerifiedMetadataBody;
  hasFaithfulBinaryRepresentation?: typeof nodeDiscovery.hasFaithfulBinaryRepresentation;
  verifyAndDecodeMetadataBytes?: typeof nodeDiscovery.verifyAndDecodeMetadataBytes;
}

interface DeferredVariantState {
  host: string;
  port: number;
  versionRetryAt: Map<number, number>;
}

const DEFAULT_LEGACY_METADATA_VERSION = 12;
const DHT_WARMUP_MS = 15_000;
const PEER_STALE_MS = 2 * 60 * 60_000;
/** Matches `@antseed/web-sdk`'s default signed-announcement freshness window (30 minutes). */
const BROWSER_MAX_ANNOUNCEMENT_AGE_MS = 30 * 60_000;
/** Refresh cached fallback variants with 20 minutes of headroom before browsers reject them. */
const VARIANT_REFRESH_AGE_MS = 10 * 60_000;
/** Reserve seller quota for refreshing primary once it reaches half the browser freshness window. */
const PRIMARY_PRIORITY_AGE_MS = 15 * 60_000;
const DEFAULT_SIGNALING_PORT = 6882;

function isFreshMetadata(metadata: PeerMetadata, now: number): boolean {
  const ts = typeof metadata.timestamp === 'number' ? metadata.timestamp : 0;
  return ts === 0 || now - ts < PEER_STALE_MS;
}

function isBrowserFresh(metadata: PeerMetadata, now: number): boolean {
  const ts = typeof metadata.timestamp === 'number' ? metadata.timestamp : 0;
  return ts === 0 || now - ts < BROWSER_MAX_ANNOUNCEMENT_AGE_MS;
}

function isVariantStaleForRefresh(metadata: PeerMetadata, now: number): boolean {
  const ts = typeof metadata.timestamp === 'number' ? metadata.timestamp : 0;
  return ts !== 0 && now - ts >= VARIANT_REFRESH_AGE_MS;
}

function endpointKey(host: string, port: number): string {
  return `${host.toLowerCase()}:${port}`;
}

function createSkippingResolver(
  base: MetadataResolver,
  skipEndpoints: ReadonlySet<string>,
): MetadataResolver {
  const skipped = (peer: PeerEndpoint): boolean => skipEndpoints.has(endpointKey(peer.host, peer.port));
  return {
    resolve: (peer) => (skipped(peer) ? Promise.resolve(null) : base.resolve(peer)),
    ...(base.resolveRaw
      ? {
          resolveRaw: (peer, requestedVersion, options) =>
            skipped(peer) ? Promise.resolve(null) : base.resolveRaw!(peer, requestedVersion, options),
        }
      : {}),
    ...(base.resolveRawDetailed
      ? {
          resolveRawDetailed: (peer, requestedVersion, options) =>
            skipped(peer)
              ? Promise.resolve({ status: 'failed' as const })
              : base.resolveRawDetailed!(peer, requestedVersion, options),
        }
      : {}),
  };
}

function collectRawMetadataVariants(
  entry: CachedSeller,
  selected: CachedMetadataVariant,
  maxVersion: number | undefined,
  now: number,
): string[] {
  const candidates: CachedMetadataVariant[] = [];
  const consider = (candidate: CachedMetadataVariant): void => {
    if (!isFreshMetadata(candidate.metadata, now)) return;
    if (maxVersion !== undefined && (typeof candidate.metadata.version !== 'number' || candidate.metadata.version > maxVersion)) {
      return;
    }
    if (typeof candidate.rawMetadata !== 'string' || candidate.rawMetadata.length === 0) return;
    if (selected.rawMetadata && candidate.rawMetadata === selected.rawMetadata) return;
    candidates.push(candidate);
  };
  consider(entry);
  if (entry.variants) {
    for (const variant of entry.variants.values()) consider(variant);
  }
  candidates.sort((a, b) => {
    const versionDiff = (b.metadata.version ?? 0) - (a.metadata.version ?? 0);
    if (versionDiff !== 0) return versionDiff;
    return (b.metadata.timestamp ?? 0) - (a.metadata.timestamp ?? 0);
  });
  // Emit only the strictly-fresher Pareto frontier relative to selected so /sellers never bloats.
  let highWaterTimestamp = selected.rawMetadata && typeof selected.metadata.timestamp === 'number'
    ? selected.metadata.timestamp
    : -1;
  const frontier: string[] = [];
  for (const candidate of candidates) {
    const ts = typeof candidate.metadata.timestamp === 'number' ? candidate.metadata.timestamp : 0;
    if (ts <= highWaterTimestamp) continue;
    highWaterTimestamp = ts;
    if (!frontier.includes(candidate.rawMetadata!)) {
      frontier.push(candidate.rawMetadata!);
    }
  }
  return frontier;
}

function selectVariantForVersion(
  entry: CachedSeller,
  maxVersion: number | undefined,
  now: number,
): CachedMetadataVariant | null {
  if (maxVersion === undefined) return entry;
  let bestBrowserFresh: CachedMetadataVariant | null = null;
  let bestFallback: CachedMetadataVariant | null = null;
  const consider = (candidate: CachedMetadataVariant): void => {
    if (!isFreshMetadata(candidate.metadata, now)) return;
    if (typeof candidate.metadata.version !== 'number' || candidate.metadata.version > maxVersion) return;
    if (isBrowserFresh(candidate.metadata, now)) {
      if (!bestBrowserFresh || candidate.metadata.version > bestBrowserFresh.metadata.version) {
        bestBrowserFresh = candidate;
      }
      return;
    }
    if (!bestFallback || candidate.metadata.version > bestFallback.metadata.version) {
      bestFallback = candidate;
    }
  };
  consider(entry);
  if (entry.variants) {
    for (const variant of entry.variants.values()) consider(variant);
  }
  return bestBrowserFresh ?? bestFallback;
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
  createResolver?: () => MetadataResolver;
  /** Optional hook replacing DHT + PeerLookup discovery (primarily for tests). */
  discoverPeers?: (resolver: MetadataResolver) => Promise<LookupResult[]>;
  /** Optional clock source (primarily for tests). */
  now?: () => number;
  /** Optional discovery codec surface override (primarily for mixed-version tests). */
  discoveryCodec?: DiscoveryCodecHelpers;
}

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

function findVerifiedJsonBody(
  metadata: PeerMetadata,
  codec: DiscoveryCodecHelpers,
): { body: Uint8Array; signature: Uint8Array } | null {
  if (
    !codec.findVerifiedMetadataBody
    || typeof metadata.signature !== 'string'
    || !/^[0-9a-f]{130}$/i.test(metadata.signature)
  ) {
    return null;
  }
  try {
    const signature = Uint8Array.from(Buffer.from(metadata.signature, 'hex'));
    const body = codec.findVerifiedMetadataBody(metadata, signature);
    return body ? { body, signature } : null;
  } catch {
    return null;
  }
}

function recoverVerifiedMetadataBytes(
  metadata: PeerMetadata,
  codec: DiscoveryCodecHelpers,
): Uint8Array | null {
  if (!codec.appendMetadataSignature) return null;
  if (codec.hasFaithfulBinaryRepresentation && !codec.hasFaithfulBinaryRepresentation(metadata)) {
    return null;
  }
  const verified = findVerifiedJsonBody(metadata, codec);
  return verified ? codec.appendMetadataSignature(verified.body, verified.signature) : null;
}

async function fetchVerifiedVariant(
  resolver: MetadataResolver,
  endpoint: PeerEndpoint,
  expectedPeerId: string,
  targetVersion: number,
  now: number,
  codec: DiscoveryCodecHelpers,
): Promise<VariantFetchOutcome> {
  let outcome: ResolveRawDetailedResult;
  try {
    if (resolver.resolveRawDetailed) {
      outcome = await resolver.resolveRawDetailed(endpoint, targetVersion, { preferBinary: true });
    } else if (resolver.resolveRaw) {
      const resolved = await resolver.resolveRaw(endpoint, targetVersion, { preferBinary: true });
      outcome = resolved ? { status: 'ok', resolved } : { status: 'failed' };
    } else {
      return { status: 'failed' };
    }
  } catch {
    return { status: 'failed' };
  }
  if (outcome.status !== 'ok') return outcome;

  const { metadata, rawBytes } = outcome.resolved;
  if (rawBytes) {
    if (!codec.verifyAndDecodeMetadataBytes) return { status: 'failed' };
    const verified = codec.verifyAndDecodeMetadataBytes(rawBytes, { maxBytes: rawBytes.byteLength });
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
        rawMetadata: Buffer.from(rawBytes).toString('base64'),
      },
    };
  }

  // JSON-only fallback response: verify signature using the locale-aware protocol verifier.
  const verifiedJson = findVerifiedJsonBody(metadata, codec);
  if (!verifiedJson) return { status: 'failed' };
  if (
    typeof metadata.peerId !== 'string'
    || metadata.peerId.toLowerCase() !== expectedPeerId
    || typeof metadata.version !== 'number'
    || metadata.version > targetVersion
    || !isFreshMetadata(metadata, now)
  ) {
    return { status: 'failed' };
  }

  // Omit lossy reconstructed wire bytes when the seller deliberately served JSON to preserve
  // exact decimal prices or u16 load counters.
  if (
    codec.appendMetadataSignature
    && codec.verifyAndDecodeMetadataBytes
    && (!codec.hasFaithfulBinaryRepresentation || codec.hasFaithfulBinaryRepresentation(metadata))
  ) {
    const signedBytes = codec.appendMetadataSignature(verifiedJson.body, verifiedJson.signature);
    const verified = codec.verifyAndDecodeMetadataBytes(signedBytes, { maxBytes: signedBytes.byteLength });
    if (!verified || verified.peerId !== expectedPeerId || verified.version > targetVersion) {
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

  return { status: 'ok', variant: { metadata } };
}

export class SellerCache {
  private discovered = new Map<string, CachedSeller>();
  private deferredVariants = new Map<string, DeferredVariantState>();
  private variantAttemptSeq = new Map<string, Map<number, number>>();
  private absentVariantUntil = new Map<string, Map<number, number>>();
  private attemptCounter = 0;
  private updatedAt: string = new Date(0).toISOString();
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly codec: DiscoveryCodecHelpers;

  constructor(private readonly config: SellerCacheConfig) {
    this.codec = config.discoveryCodec ?? (nodeDiscovery as unknown as DiscoveryCodecHelpers);
  }

  private now(): number {
    return this.config.now ? this.config.now() : Date.now();
  }

  private legacyVersion(): number {
    return typeof this.codec.LEGACY_METADATA_VERSION === 'number'
      ? this.codec.LEGACY_METADATA_VERSION
      : DEFAULT_LEGACY_METADATA_VERSION;
  }

  private olderServedVersions(primaryVersion: number): number[] {
    const served = Array.isArray(this.codec.SERVED_METADATA_VERSIONS)
      ? this.codec.SERVED_METADATA_VERSIONS
      : [];
    return served.filter((v) => v < primaryVersion);
  }

  private recordVariantAttempt(id: string, version: number): void {
    let attempts = this.variantAttemptSeq.get(id);
    if (!attempts) {
      attempts = new Map<number, number>();
      this.variantAttemptSeq.set(id, attempts);
    }
    attempts.set(version, ++this.attemptCounter);
  }

  private markAbsentVersionsBetween(id: string, actualVersion: number, requestedVersion: number, now: number): void {
    if (actualVersion >= requestedVersion) return;
    let absent = this.absentVariantUntil.get(id);
    if (!absent) {
      absent = new Map<number, number>();
      this.absentVariantUntil.set(id, absent);
    }
    const until = now + VARIANT_REFRESH_AGE_MS;
    for (const v of this.olderServedVersions(requestedVersion + 1)) {
      if (v > actualVersion && v <= requestedVersion) {
        absent.set(v, until);
      }
    }
  }

  private isVersionMarkedAbsent(id: string, version: number, now: number): boolean {
    const until = this.absentVariantUntil.get(id)?.get(version);
    return until !== undefined && until > now;
  }

  /**
   * Ranks fallback versions into urgency tiers so unserved or browser-expired versions
   * always run ahead of proactive refreshes, with least-recently-attempted rotation
   * within each tier so intermediate versions never starve.
   */
  private rankFallbackVersions(
    id: string,
    versions: readonly number[],
    variants: ReadonlyMap<number, CachedMetadataVariant> | undefined,
    now: number,
  ): number[] {
    const attempts = this.variantAttemptSeq.get(id);
    const legacyVersion = this.legacyVersion();
    const tierOf = (v: number): number => {
      if (this.isVersionMarkedAbsent(id, v, now)) return 2;
      const cached = variants?.get(v);
      if (!cached || !isBrowserFresh(cached.metadata, now)) return 0;
      if (isVariantStaleForRefresh(cached.metadata, now)) return 1;
      return 2;
    };
    const tieOrder = (v: number): number => (v === legacyVersion ? Number.POSITIVE_INFINITY : v);
    return versions
      .filter((v) => tierOf(v) < 2)
      .sort((a, b) => {
        const tierDiff = tierOf(a) - tierOf(b);
        if (tierDiff !== 0) return tierDiff;
        const seqDiff = (attempts?.get(a) ?? 0) - (attempts?.get(b) ?? 0);
        if (seqDiff !== 0) return seqDiff;
        return tieOrder(b) - tieOrder(a);
      });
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
    rawMetadataVariants?: Record<string, string[]>;
    static: StaticSeller[];
    updatedAt: string;
  } {
    const now = this.now();
    const peers: PeerMetadata[] = [];
    const rawMetadata: Record<string, string> = {};
    const rawMetadataVariants: Record<string, string[]> = {};
    let hasRaw = false;
    let hasVariants = false;
    for (const entry of this.discovered.values()) {
      if (!isFreshMetadata(entry.metadata, now)) continue;
      const selected = selectVariantForVersion(entry, maxVersion, now);
      if (!selected) continue;
      peers.push(selected.metadata);
      const peerKey = selected.metadata.peerId.toLowerCase();
      if (selected.rawMetadata) {
        rawMetadata[peerKey] = selected.rawMetadata;
        hasRaw = true;
      }
      const variants = collectRawMetadataVariants(entry, selected, maxVersion, now);
      if (variants.length > 0) {
        rawMetadataVariants[peerKey] = variants;
        hasVariants = true;
      }
    }
    return {
      peers,
      ...(hasRaw ? { rawMetadata } : {}),
      ...(hasVariants ? { rawMetadataVariants } : {}),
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
    const resolver: MetadataResolver = this.config.createResolver
      ? this.config.createResolver()
      : new nodeDiscovery.HttpMetadataResolver({ preferBinary: true });
    const pollNow = this.now();
    const { retained, skipPrimaryEndpoints } = await this.refreshDueVariants(resolver, pollNow);
    const primaryResolver = skipPrimaryEndpoints.size > 0
      ? createSkippingResolver(resolver, skipPrimaryEndpoints)
      : resolver;
    const results = await this.discoverPrimary(primaryResolver);
    const next = await this.buildNextCache(resolver, results, retained, pollNow);
    this.discovered = next;
    this.updatedAt = new Date(this.now()).toISOString();
    console.log(`[relay] discovery poll complete — ${next.size} peers`);
  }

  /**
   * Phase 1: Prioritize due throttled fallback fetches before primary discovery spends
   * a tight seller quota slot, while yielding back to primary once primary nears half
   * of the browser freshness window so neither current nor older buyers starve.
   */
  private async refreshDueVariants(
    resolver: MetadataResolver,
    pollNow: number,
  ): Promise<{ retained: Set<string>; skipPrimaryEndpoints: Set<string> }> {
    const retainedIfRateLimited = new Set<string>();
    const skipPrimaryEndpoints = new Set<string>();
    await Promise.all([...this.deferredVariants.entries()].map(async ([id, deferred]) => {
      const existing = this.discovered.get(id);
      if (!existing || !isFreshMetadata(existing.metadata, pollNow)) {
        this.deferredVariants.delete(id);
        return;
      }
      for (const version of [...deferred.versionRetryAt.keys()]) {
        if (this.isVersionMarkedAbsent(id, version, pollNow)) {
          deferred.versionRetryAt.delete(version);
          continue;
        }
        const cached = existing.variants?.get(version);
        if (cached && !isVariantStaleForRefresh(cached.metadata, pollNow)) {
          deferred.versionRetryAt.delete(version);
        }
      }
      if (deferred.versionRetryAt.size === 0) {
        this.deferredVariants.delete(id);
        return;
      }
      // Reserve quota for primary once it is past half the browser 30-minute freshness limit.
      const primaryTs = typeof existing.metadata.timestamp === 'number' ? existing.metadata.timestamp : 0;
      const primaryComfortable = primaryTs === 0 || pollNow - primaryTs < PRIMARY_PRIORITY_AGE_MS;
      const hasUnexpiredCooldown = [...deferred.versionRetryAt.values()].some((retryAt) => retryAt > pollNow);
      if (!primaryComfortable) {
        // Yield to Phase 2 primary discovery. Only retain across Phase 2 while a Retry-After
        // cooldown is still active; once cooldowns expire, let Phase 2 evict offline sellers normally.
        if (hasUnexpiredCooldown) {
          retainedIfRateLimited.add(id);
        }
        return;
      }

      const dueVersions = this.rankFallbackVersions(
        id,
        [...deferred.versionRetryAt.entries()]
          .filter(([, retryAt]) => retryAt <= pollNow)
          .map(([version]) => version),
        existing.variants,
        pollNow,
      );

      let spentQuotaSlot = false;
      for (let i = 0; i < dueVersions.length; i += 1) {
        const targetVersion = dueVersions[i]!;
        if (this.isVersionMarkedAbsent(id, targetVersion, this.now())) {
          deferred.versionRetryAt.delete(targetVersion);
          continue;
        }
        const outcome = await fetchVerifiedVariant(
          resolver,
          { host: deferred.host, port: deferred.port },
          id,
          targetVersion,
          this.now(),
          this.codec,
        );
        if (outcome.status === 'ok') {
          spentQuotaSlot = true;
          const variants = existing.variants ?? new Map<number, CachedMetadataVariant>();
          const actualVersion = outcome.variant.metadata.version;
          variants.set(actualVersion, outcome.variant);
          existing.variants = variants;
          this.recordVariantAttempt(id, targetVersion);
          if (actualVersion !== targetVersion) {
            this.recordVariantAttempt(id, actualVersion);
            this.markAbsentVersionsBetween(id, actualVersion, targetVersion, this.now());
            for (const v of [...deferred.versionRetryAt.keys()]) {
              if (v > actualVersion && v <= targetVersion) {
                deferred.versionRetryAt.delete(v);
              }
            }
          }
          deferred.versionRetryAt.delete(targetVersion);
          deferred.versionRetryAt.delete(actualVersion);
        } else if (outcome.status === 'rate-limited') {
          spentQuotaSlot = true;
          const retryAt = this.now() + outcome.retryAfterMs;
          for (const [pending, existingRetryAt] of deferred.versionRetryAt.entries()) {
            deferred.versionRetryAt.set(pending, Math.max(existingRetryAt, retryAt));
          }
          break;
        } else {
          this.recordVariantAttempt(id, targetVersion);
          deferred.versionRetryAt.delete(targetVersion);
        }
      }
      if (deferred.versionRetryAt.size === 0) {
        this.deferredVariants.delete(id);
      } else {
        // Primary is comfortably fresh (< 15m) and a rate-limited compatible variant still needs
        // the next quota slot: skip refreshing primary at this endpoint so 1-min polls straddling
        // a 1/min quota boundary do not let primary steal the slot from compatible versions.
        skipPrimaryEndpoints.add(endpointKey(deferred.host, deferred.port));
        retainedIfRateLimited.add(id);
      }
      if (spentQuotaSlot || hasUnexpiredCooldown) {
        retainedIfRateLimited.add(id);
      }
    }));
    return { retained: retainedIfRateLimited, skipPrimaryEndpoints };
  }

  /** Phase 2: Discover primary announcements via DHT + PeerLookup (or test hook). */
  private async discoverPrimary(resolver: MetadataResolver): Promise<LookupResult[]> {
    if (this.config.discoverPeers) {
      return this.config.discoverPeers(resolver);
    }
    const peerId = toPeerId(randomBytes(20).toString('hex'));
    const dht = new nodeDiscovery.DHTNode({
      ...nodeDiscovery.DEFAULT_DHT_CONFIG,
      port: 0,
      bootstrapNodes: this.config.bootstrapNodes ?? nodeDiscovery.toBootstrapConfig(nodeDiscovery.OFFICIAL_BOOTSTRAP_NODES),
      peerId,
    });
    try {
      await dht.start();
      const peerLookup = new nodeDiscovery.PeerLookup({
        dht,
        metadataResolver: resolver,
        requireValidSignature: nodeDiscovery.DEFAULT_LOOKUP_CONFIG.requireValidSignature,
        allowStaleMetadata: nodeDiscovery.DEFAULT_LOOKUP_CONFIG.allowStaleMetadata,
        maxAnnouncementAgeMs: nodeDiscovery.DEFAULT_LOOKUP_CONFIG.maxAnnouncementAgeMs,
        maxClientServerClockSkewMs: nodeDiscovery.DEFAULT_LOOKUP_CONFIG.maxClientServerClockSkewMs,
        maxResults: nodeDiscovery.DEFAULT_LOOKUP_CONFIG.maxResults,
      });
      return await peerLookup.findAllExhaustive();
    } finally {
      await dht.stop().catch(() => {});
    }
  }

  /**
   * Phase 3: Deduplicate primary results, retain fresh verified fallback variants across
   * polls, reset deferred cooldowns on endpoint changes, and fetch missing/aging variants
   * without re-triggering already-deferred retries on the same endpoint.
   */
  private async buildNextCache(
    resolver: MetadataResolver,
    results: LookupResult[],
    retainedIfRateLimited: Set<string>,
    pollNow: number,
  ): Promise<Map<string, CachedSeller>> {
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
      const faithful = !this.codec.hasFaithfulBinaryRepresentation
        || this.codec.hasFaithfulBinaryRepresentation(result.metadata);
      const signedBytes = faithful
        ? (result.signedMetadataBytes ?? recoverVerifiedMetadataBytes(result.metadata, this.codec) ?? previousBytes)
        : undefined;
      deduped.set(id, { result, ...(signedBytes ? { signedBytes } : {}) });
    }

    const next = new Map<string, CachedSeller>();
    await Promise.all([...deduped.entries()].map(async ([id, { result, signedBytes }]) => {
      const rawMetadata = signedBytes ? Buffer.from(signedBytes).toString('base64') : undefined;
      const variants = new Map<number, CachedMetadataVariant>();
      const priorEntry = this.discovered.get(id);
      const priorVariants = priorEntry?.variants;
      if (priorVariants) {
        for (const [version, variant] of priorVariants.entries()) {
          if (version < result.metadata.version && isFreshMetadata(variant.metadata, pollNow)) {
            variants.set(version, variant);
          }
        }
      }

      // Reset old endpoint cooldown/absence state immediately when a seller moves endpoints.
      const existingDeferred = this.deferredVariants.get(id);
      if (
        existingDeferred
        && endpointKey(existingDeferred.host, existingDeferred.port) !== endpointKey(result.host, result.port)
      ) {
        this.deferredVariants.delete(id);
        this.absentVariantUntil.delete(id);
      } else if (priorEntry && priorEntry.metadata.version !== result.metadata.version) {
        this.absentVariantUntil.delete(id);
      }

      const rankedVersions = this.rankFallbackVersions(
        id,
        this.olderServedVersions(result.metadata.version),
        variants,
        pollNow,
      );

      const sameEndpointDeferred = this.deferredVariants.get(id);
      if (sameEndpointDeferred && sameEndpointDeferred.versionRetryAt.size > 0) {
        // Seller is already deferred on this endpoint: enqueue any newly-due versions without
        // sending another request that would push Retry-After forward after Phase 2.
        const earliestRetryAt = Math.min(...sameEndpointDeferred.versionRetryAt.values());
        for (const targetVersion of rankedVersions) {
          if (!sameEndpointDeferred.versionRetryAt.has(targetVersion)) {
            sameEndpointDeferred.versionRetryAt.set(targetVersion, earliestRetryAt);
          }
        }
      } else {
        for (let i = 0; i < rankedVersions.length; i += 1) {
          const targetVersion = rankedVersions[i]!;
          if (this.isVersionMarkedAbsent(id, targetVersion, this.now())) continue;

          const outcome = await fetchVerifiedVariant(
            resolver,
            { host: result.host, port: result.port },
            id,
            targetVersion,
            this.now(),
            this.codec,
          );
          if (outcome.status === 'ok') {
            const actualVersion = outcome.variant.metadata.version;
            variants.set(actualVersion, outcome.variant);
            this.recordVariantAttempt(id, targetVersion);
            if (actualVersion !== targetVersion) {
              this.recordVariantAttempt(id, actualVersion);
              this.markAbsentVersionsBetween(id, actualVersion, targetVersion, this.now());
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
            for (let j = i; j < rankedVersions.length; j += 1) {
              const pendingVersion = rankedVersions[j]!;
              if (this.isVersionMarkedAbsent(id, pendingVersion, this.now())) continue;
              const existingVariant = variants.get(pendingVersion);
              if (existingVariant && !isVariantStaleForRefresh(existingVariant.metadata, pollNow)) continue;
              deferred.versionRetryAt.set(pendingVersion, nextRetryAt);
            }
            this.deferredVariants.set(id, deferred);
            break;
          } else {
            this.recordVariantAttempt(id, targetVersion);
          }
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
    for (const id of [...this.variantAttemptSeq.keys()]) {
      if (!next.has(id)) this.variantAttemptSeq.delete(id);
    }
    for (const id of [...this.absentVariantUntil.keys()]) {
      if (!next.has(id)) this.absentVariantUntil.delete(id);
    }

    return next;
  }

  private async safePoll(): Promise<void> {
    try {
      await this.poll();
    } catch (err) {
      console.error('[relay] discovery poll error:', err);
    }
  }
}
