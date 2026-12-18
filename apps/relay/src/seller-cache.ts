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
  HttpMetadataResolver,
  LookupResult,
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

function sortFallbackVersions(versions: readonly number[], legacyVersion: number): number[] {
  const rest = versions.filter((v) => v !== legacyVersion).sort((a, b) => b - a);
  return versions.includes(legacyVersion) ? [legacyVersion, ...rest] : rest;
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
  createResolver?: () => HttpMetadataResolver;
  /** Optional hook replacing DHT + PeerLookup discovery (primarily for tests). */
  discoverPeers?: (resolver: HttpMetadataResolver) => Promise<LookupResult[]>;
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

function recoverVerifiedMetadataBytes(
  metadata: PeerMetadata,
  codec: DiscoveryCodecHelpers,
): Uint8Array | null {
  if (!codec.findVerifiedMetadataBody || !codec.appendMetadataSignature) return null;
  if (codec.hasFaithfulBinaryRepresentation && !codec.hasFaithfulBinaryRepresentation(metadata)) {
    return null;
  }
  if (typeof metadata.signature !== 'string' || !/^[0-9a-f]{130}$/i.test(metadata.signature)) {
    return null;
  }
  try {
    const signature = Uint8Array.from(Buffer.from(metadata.signature, 'hex'));
    const verifiedBody = codec.findVerifiedMetadataBody(metadata, signature);
    return verifiedBody ? codec.appendMetadataSignature(verifiedBody, signature) : null;
  } catch {
    return null;
  }
}

async function fetchVerifiedVariant(
  resolver: HttpMetadataResolver,
  endpoint: PeerEndpoint,
  expectedPeerId: string,
  targetVersion: number,
  now: number,
  codec: DiscoveryCodecHelpers,
): Promise<VariantFetchOutcome> {
  if (!resolver.resolveRawDetailed && !resolver.resolveRaw) {
    return { status: 'failed' };
  }
  let outcome: ResolveRawDetailedResult;
  try {
    if (resolver.resolveRawDetailed) {
      outcome = await resolver.resolveRawDetailed(endpoint, targetVersion, { preferBinary: true });
    } else {
      const resolved = await resolver.resolveRaw!(endpoint, targetVersion, { preferBinary: true });
      outcome = resolved ? { status: 'ok', resolved } : { status: 'failed' };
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
  if (!codec.findVerifiedMetadataBody || typeof metadata.signature !== 'string' || !/^[0-9a-f]{130}$/i.test(metadata.signature)) {
    return { status: 'failed' };
  }
  let verifiedBody: Uint8Array | null;
  let signature: Uint8Array;
  try {
    signature = Uint8Array.from(Buffer.from(metadata.signature, 'hex'));
    verifiedBody = codec.findVerifiedMetadataBody(metadata, signature);
  } catch {
    return { status: 'failed' };
  }
  if (!verifiedBody) return { status: 'failed' };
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
  // exact decimal unit prices or u16 load counters.
  if (
    codec.appendMetadataSignature
    && codec.verifyAndDecodeMetadataBytes
    && (!codec.hasFaithfulBinaryRepresentation || codec.hasFaithfulBinaryRepresentation(metadata))
  ) {
    const signedBytes = codec.appendMetadataSignature(verifiedBody, signature);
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

  private orderedFallbackVersions(primaryVersion: number): number[] {
    const served = Array.isArray(this.codec.SERVED_METADATA_VERSIONS)
      ? this.codec.SERVED_METADATA_VERSIONS
      : [];
    return sortFallbackVersions(
      served.filter((v) => v < primaryVersion),
      this.legacyVersion(),
    );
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
      : new nodeDiscovery.HttpMetadataResolver({ preferBinary: true });
    const pollNow = this.now();
    const retained = await this.refreshDueVariants(resolver, pollNow);
    const results = await this.discoverPrimary(resolver);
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
    resolver: HttpMetadataResolver,
    pollNow: number,
  ): Promise<Set<string>> {
    const retainedIfRateLimited = new Set<string>();
    await Promise.all([...this.deferredVariants.entries()].map(async ([id, deferred]) => {
      const existing = this.discovered.get(id);
      if (!existing || !isFreshMetadata(existing.metadata, pollNow)) {
        this.deferredVariants.delete(id);
        return;
      }
      retainedIfRateLimited.add(id);
      // Reserve quota for primary once it is past half the browser 30-minute freshness limit.
      const primaryTs = typeof existing.metadata.timestamp === 'number' ? existing.metadata.timestamp : 0;
      if (primaryTs !== 0 && pollNow - primaryTs >= PRIMARY_PRIORITY_AGE_MS) return;

      const dueVersions = sortFallbackVersions(
        [...deferred.versionRetryAt.entries()]
          .filter(([, retryAt]) => retryAt <= pollNow)
          .map(([version]) => version),
        this.legacyVersion(),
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
          this.codec,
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
    return retainedIfRateLimited;
  }

  /** Phase 2: Discover primary announcements via DHT + PeerLookup (or test hook). */
  private async discoverPrimary(resolver: HttpMetadataResolver): Promise<LookupResult[]> {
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
   * polls, and fetch missing/aging variants without re-triggering already-deferred retries.
   */
  private async buildNextCache(
    resolver: HttpMetadataResolver,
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
      const priorVariants = this.discovered.get(id)?.variants;
      if (priorVariants) {
        for (const [version, variant] of priorVariants.entries()) {
          if (version < result.metadata.version && isFreshMetadata(variant.metadata, pollNow)) {
            variants.set(version, variant);
          }
        }
      }

      const olderVersions = this.orderedFallbackVersions(result.metadata.version);
      for (let i = 0; i < olderVersions.length; i += 1) {
        const targetVersion = olderVersions[i]!;
        const cached = variants.get(targetVersion);
        if (cached && !isVariantStaleForRefresh(cached.metadata, pollNow)) continue;

        // If this version is already tracked in deferredVariants, leave its retry exclusively
        // to Phase 1 so Phase 3 can never push its Retry-After deadline forward after Phase 2
        // already spent the seller's quota slot.
        if (this.deferredVariants.get(id)?.versionRetryAt.has(targetVersion)) continue;

        const outcome = await fetchVerifiedVariant(
          resolver,
          { host: result.host, port: result.port },
          id,
          targetVersion,
          this.now(),
          this.codec,
        );
        if (outcome.status === 'ok') {
          variants.set(outcome.variant.metadata.version, outcome.variant);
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
            if (existingVariant && !isVariantStaleForRefresh(existingVariant.metadata, pollNow)) continue;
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
