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
  OFFICIAL_BOOTSTRAP_NODES,
  PeerLookup,
  SERVED_METADATA_VERSIONS,
  decodeMetadata,
  encodeMetadata,
  toBootstrapConfig,
} from '@antseed/node/discovery';
import { verifySignature } from '@antseed/node/p2p';
import { toPeerId } from '@antseed/node';
import type { PeerMetadata } from '@antseed/node';
import type { LookupResult } from '@antseed/node/discovery';

export interface CachedMetadataVariant {
  metadata: PeerMetadata;
  rawMetadata?: string;
}

export interface CachedSeller {
  metadata: PeerMetadata;
  rawMetadata?: string;
  variants?: Map<number, CachedMetadataVariant>;
}

const SIGNATURE_LENGTH = 65;

function verifySignedWireBytes(bytes: Uint8Array): PeerMetadata | null {
  if (bytes.length <= SIGNATURE_LENGTH) return null;
  try {
    const body = bytes.subarray(0, bytes.length - SIGNATURE_LENGTH);
    const sig = bytes.subarray(bytes.length - SIGNATURE_LENGTH);
    const decoded = decodeMetadata(bytes);
    if (decoded.signature.toLowerCase() !== Buffer.from(sig).toString('hex')) return null;
    return verifySignature(decoded.peerId, sig, body) ? decoded : null;
  } catch {
    return null;
  }
}

function tryEncodeVerifiedMetadata(metadata: PeerMetadata): Uint8Array | null {
  try {
    const bytes = encodeMetadata(metadata);
    return verifySignedWireBytes(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

function selectVariantForVersion(entry: CachedSeller, maxVersion: number | undefined): CachedMetadataVariant | null {
  if (maxVersion === undefined) {
    return { metadata: entry.metadata, ...(entry.rawMetadata ? { rawMetadata: entry.rawMetadata } : {}) };
  }
  let best: CachedMetadataVariant | null = null;
  const consider = (candidate: CachedMetadataVariant): void => {
    if (typeof candidate.metadata.version !== 'number' || candidate.metadata.version > maxVersion) return;
    if (!best || candidate.metadata.version > best.metadata.version) best = candidate;
  };
  consider({ metadata: entry.metadata, ...(entry.rawMetadata ? { rawMetadata: entry.rawMetadata } : {}) });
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
}

const DHT_WARMUP_MS = 15_000;
const PEER_STALE_MS = 2 * 60 * 60_000;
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

export class SellerCache {
  private discovered = new Map<string, CachedSeller>();
  private updatedAt: string = new Date(0).toISOString();
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly config: SellerCacheConfig) {}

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
    const ts = typeof meta.timestamp === 'number' ? meta.timestamp : 0;
    if (ts !== 0 && Date.now() - ts >= PEER_STALE_MS) return null;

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
    const now = Date.now();
    const peers: PeerMetadata[] = [];
    const rawMetadata: Record<string, string> = {};
    let hasRaw = false;
    for (const entry of this.discovered.values()) {
      const ts = typeof entry.metadata.timestamp === 'number' ? entry.metadata.timestamp : 0;
      if (ts !== 0 && now - ts >= PEER_STALE_MS) continue;
      const selected = selectVariantForVersion(entry, maxVersion);
      if (!selected) continue;
      const selectedTs = typeof selected.metadata.timestamp === 'number' ? selected.metadata.timestamp : 0;
      if (selectedTs !== 0 && now - selectedTs >= PEER_STALE_MS) continue;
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
    return Number.isFinite(updatedAtMs) && Date.now() - updatedAtMs <= maxAgeMs;
  }

  async poll(): Promise<void> {
    const peerId = toPeerId(randomBytes(20).toString('hex'));
    const dht = new DHTNode({
      ...DEFAULT_DHT_CONFIG,
      port: 0,
      bootstrapNodes: this.config.bootstrapNodes ?? toBootstrapConfig(OFFICIAL_BOOTSTRAP_NODES),
      peerId,
    });
    try {
      await dht.start();
      const resolver = new HttpMetadataResolver();
      const peerLookup = new PeerLookup({
        dht,
        metadataResolver: resolver,
        requireValidSignature: DEFAULT_LOOKUP_CONFIG.requireValidSignature,
        allowStaleMetadata: DEFAULT_LOOKUP_CONFIG.allowStaleMetadata,
        maxAnnouncementAgeMs: DEFAULT_LOOKUP_CONFIG.maxAnnouncementAgeMs,
        maxClientServerClockSkewMs: DEFAULT_LOOKUP_CONFIG.maxClientServerClockSkewMs,
        maxResults: DEFAULT_LOOKUP_CONFIG.maxResults,
      });
      const results = await peerLookup.findAllExhaustive();
      // Deduplicate by peerId before parallel variant fetches so concurrent writes cannot race.
      const deduped = new Map<string, { result: LookupResult; signedBytes?: Uint8Array }>();
      for (const result of results) {
        const id = result.metadata.peerId.toLowerCase();
        const prev = deduped.get(id);
        const prevTs = typeof prev?.result.metadata.timestamp === 'number' ? prev.result.metadata.timestamp : -1;
        const nextTs = typeof result.metadata.timestamp === 'number' ? result.metadata.timestamp : -1;
        const chosen = nextTs >= prevTs ? result : prev!.result;
        const sameSig = prev?.result.metadata.signature === chosen.metadata.signature;
        const signedBytes = chosen === result
          ? (result.signedMetadataBytes ?? tryEncodeVerifiedMetadata(result.metadata) ?? (sameSig ? prev?.signedBytes : undefined))
          : prev?.signedBytes;
        deduped.set(id, {
          result: chosen,
          ...(signedBytes ? { signedBytes } : {}),
        });
      }

      const now = Date.now();
      const next = new Map<string, CachedSeller>();
      await Promise.all([...deduped.entries()].map(async ([id, { result, signedBytes }]) => {
        const rawMetadata = signedBytes ? Buffer.from(signedBytes).toString('base64') : undefined;
        const variants = new Map<number, CachedMetadataVariant>();
        if (typeof result.metadata.version === 'number') {
          variants.set(result.metadata.version, {
            metadata: result.metadata,
            ...(rawMetadata ? { rawMetadata } : {}),
          });
        }
        // Cache seller-signed fallback versions so older deployed SDKs can still verify
        // announcements via /sellers?maxVersion=<v> after the relay upgrades its codec.
        const olderVersions = SERVED_METADATA_VERSIONS.filter((v) => v < result.metadata.version);
        if (olderVersions.length > 0 && resolver.resolveRaw) {
          for (const targetVersion of olderVersions) {
            const legacy = await resolver
              .resolveRaw({ host: result.host, port: result.port }, targetVersion)
              .catch(() => null);
            if (!legacy) continue;
            const legacyBytes = legacy.rawBytes ?? tryEncodeVerifiedMetadata(legacy.metadata);
            const verifiedLegacy = legacyBytes ? verifySignedWireBytes(legacyBytes) : null;
            if (
              verifiedLegacy
              && verifiedLegacy.peerId === id
              && verifiedLegacy.version <= targetVersion
              && (verifiedLegacy.timestamp === 0 || now - verifiedLegacy.timestamp < PEER_STALE_MS)
            ) {
              variants.set(verifiedLegacy.version, {
                metadata: verifiedLegacy,
                rawMetadata: Buffer.from(legacyBytes!).toString('base64'),
              });
            }
          }
        }
        next.set(id, {
          metadata: result.metadata,
          ...(rawMetadata ? { rawMetadata } : {}),
          ...(variants.size > 0 ? { variants } : {}),
        });
      }));
      this.discovered = next;
      this.updatedAt = new Date().toISOString();
      console.log(`[relay] discovery poll complete — ${next.size} peers`);
    } finally {
      await dht.stop().catch(() => {});
    }
  }

  private async safePoll(): Promise<void> {
    try {
      await this.poll();
    } catch (err) {
      console.error('[relay] discovery poll error:', err);
    }
  }
}
