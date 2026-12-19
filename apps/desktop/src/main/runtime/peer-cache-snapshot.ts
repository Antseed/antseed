import { readPeerHealth, type RawPeerHealth } from './peer-health.js';

export type DashboardNetworkPeer = {
  peerId: string;
  displayName: string | null;
  host: string;
  port: number;
  providers: string[];
  services: string[];
  /**
   * Services this peer actually serves for $0 (cached tokens included), from
   * its per-service pricing matrix — present only once the peer's metadata
   * has been fetched, unlike the headline default prices which fall back to 0
   * when unknown.
   */
  freeServices: string[];
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  capacityMsgPerHour: number;
  reputation: number;
  onChainReputationScore: number | null;
  lastSeen: number;
  /**
   * Last successful transport-level contact with the peer. This can be fresher
   * than the DHT announcement timestamp when discovery temporarily misses a
   * peer but requests are still succeeding.
   */
  lastReachedAt: number | null;
  source: 'dht' | 'daemon';
  online: boolean;
  /**
   * Buyer-proxy cooldown: peers that recently failed are deprioritized by auto
   * routing until this passes. Null when the peer has no cooldown. Advisory —
   * a cooling-down peer is still reachable if a request names it.
   */
  cooldownUntil: number | null;
  failureStreak: number;
  lastFailureReason: string | null;
};

export const PEER_ONLINE_TTL_MS = 2 * 60 * 60_000; // 2 hours — peers re-announce via DHT every 5 min

export interface PeerCacheState {
  peers: Map<string, DashboardNetworkPeer>;
  lastScanAt: number | null;
  discoveryScope: string | null | undefined;
}

/** Join a peer with its health entry. */
export function mergePeerHealthIntoPeer(
  peer: DashboardNetworkPeer,
  raw: RawPeerHealth | undefined,
  now: number,
): DashboardNetworkPeer {
  return { ...peer, ...readPeerHealth(raw, now) };
}

export function parsePeerFromRaw(pr: Record<string, unknown>): DashboardNetworkPeer | null {
  if (typeof pr.peerId !== 'string') return null;

  let peerHost = '';
  let peerPort = 0;
  if (typeof pr.publicAddress === 'string') {
    const addr = pr.publicAddress.trim();
    if (addr.startsWith('[')) {
      const closeBracket = addr.indexOf(']');
      if (closeBracket > 1) {
        peerHost = addr.slice(1, closeBracket);
        peerPort = addr[closeBracket + 1] === ':' ? Number(addr.slice(closeBracket + 2)) || 0 : 0;
      } else {
        peerHost = addr;
      }
    } else {
      const lastColon = addr.lastIndexOf(':');
      peerHost = lastColon > -1 ? addr.slice(0, lastColon) : addr;
      peerPort = lastColon > -1 ? Number(addr.slice(lastColon + 1)) || 0 : 0;
    }
  }

  const displayName = typeof pr.displayName === 'string' && pr.displayName.trim().length > 0
    ? pr.displayName.trim()
    : null;

  const providers = Array.isArray(pr.providers)
    ? (pr.providers as unknown[]).filter((s): s is string => typeof s === 'string')
    : [];

  const services = Array.isArray(pr.services)
    ? (pr.services as unknown[]).filter((s): s is string => typeof s === 'string')
    : [];

  // Per-service $0 offers from the announced pricing matrix. Every service
  // listed there carries explicit prices, so a zero here means the seller
  // really serves it free — the same judgement the routing free-gate makes.
  const freeServices: string[] = [];
  if (pr.providerPricing && typeof pr.providerPricing === 'object') {
    for (const entry of Object.values(pr.providerPricing as Record<string, unknown>)) {
      const serviceMap = (entry as { services?: unknown } | null)?.services;
      if (!serviceMap || typeof serviceMap !== 'object') continue;
      for (const [service, pricing] of Object.entries(serviceMap as Record<string, unknown>)) {
        const p = pricing as { inputUsdPerMillion?: unknown; outputUsdPerMillion?: unknown; cachedInputUsdPerMillion?: unknown } | null;
        if (!p) continue;
        const input = Number(p.inputUsdPerMillion);
        const output = Number(p.outputUsdPerMillion);
        const cached = p.cachedInputUsdPerMillion === undefined || p.cachedInputUsdPerMillion === null
          ? 0
          : Number(p.cachedInputUsdPerMillion);
        if (input === 0 && output === 0 && cached <= 0) freeServices.push(service);
      }
    }
  }

  return {
    peerId: pr.peerId as string,
    displayName,
    host: peerHost,
    port: peerPort,
    providers,
    services,
    freeServices,
    inputUsdPerMillion: Number(pr.defaultInputUsdPerMillion) || 0,
    outputUsdPerMillion: Number(pr.defaultOutputUsdPerMillion) || 0,
    capacityMsgPerHour: (Number(pr.maxConcurrency) || 0) * 60,
    reputation: 100,
    onChainReputationScore: typeof pr.onChainReputationScore === 'number' && Number.isFinite(pr.onChainReputationScore)
      ? pr.onChainReputationScore
      : null,
    lastSeen: Number(pr.lastSeen) || Date.now(),
    lastReachedAt: Number(pr.lastReachedAt) || null,
    source: 'dht',
    online: true,
    cooldownUntil: null,
    failureStreak: 0,
    lastFailureReason: null,
  };
}

export function peerFreshnessAnchor(peer: Pick<DashboardNetworkPeer, 'lastSeen' | 'lastReachedAt'>): number {
  return Math.max(Number(peer.lastSeen) || 0, Number(peer.lastReachedAt) || 0);
}

const SCOPED_DISCOVERED_PEERS_VERSION = 1;

interface ScopedDiscoveredPeers {
  version: typeof SCOPED_DISCOVERED_PEERS_VERSION;
  scope: string;
  peers: unknown[];
  updatedAt: number;
}

function samePersistedPeerSummary(left: unknown, right: unknown): boolean {
  if (!left || typeof left !== 'object' || !right || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return a.peerId === b.peerId
    && a.publicAddress === b.publicAddress
    && a.discoveryAddress === b.discoveryAddress
    && a.lastSeen === b.lastSeen
    && a.lastReachedAt === b.lastReachedAt;
}

function readScopedDiscoveredPeers(record: Record<string, unknown>): ScopedDiscoveredPeers | null {
  const raw = record.scopedDiscoveredPeers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const envelope = raw as Record<string, unknown>;
  if (
    envelope.version !== SCOPED_DISCOVERED_PEERS_VERSION
    || typeof envelope.scope !== 'string'
    || !Array.isArray(envelope.peers)
    || typeof envelope.updatedAt !== 'number'
    || !Number.isFinite(envelope.updatedAt)
  ) {
    return null;
  }
  if (record.peersUpdatedAt !== undefined && record.peersUpdatedAt !== envelope.updatedAt) {
    return null;
  }
  if (record.discoveredPeers !== undefined) {
    if (!Array.isArray(record.discoveredPeers) || record.discoveredPeers.length !== envelope.peers.length) {
      return null;
    }
    for (let i = 0; i < envelope.peers.length; i += 1) {
      if (!samePersistedPeerSummary(record.discoveredPeers[i], envelope.peers[i])) {
        return null;
      }
    }
  }
  return {
    version: SCOPED_DISCOVERED_PEERS_VERSION,
    scope: envelope.scope,
    peers: envelope.peers,
    updatedAt: envelope.updatedAt,
  };
}

/**
 * Merge a parsed `buyer.state.json` snapshot into the in-memory desktop peer cache.
 * When the scoped peer envelope changes (including transitions to or from an unscoped
 * or legacy-overwritten snapshot), existing peers are cleared before merging so
 * previous-network sellers never linger.
 */
export function applyBuyerStateSnapshot(
  state: PeerCacheState,
  parsed: unknown,
  now: number,
): void {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const record = parsed as Record<string, unknown>;
  const scoped = readScopedDiscoveredPeers(record);
  const nextScope = scoped ? scoped.scope : null;
  if (state.discoveryScope !== undefined && state.discoveryScope !== nextScope) {
    state.peers.clear();
  }
  state.discoveryScope = nextScope;

  const rawPeers = scoped
    ? scoped.peers
    : (Array.isArray(record.discoveredPeers) ? record.discoveredPeers : []);
  const rawHealth = record.peerHealth && typeof record.peerHealth === 'object' && !Array.isArray(record.peerHealth)
    ? record.peerHealth as Record<string, RawPeerHealth>
    : {};

  for (const p of rawPeers) {
    if (!p || typeof p !== 'object') continue;
    const parsedPeer = parsePeerFromRaw(p as Record<string, unknown>);
    if (!parsedPeer) continue;
    const peer = mergePeerHealthIntoPeer(parsedPeer, rawHealth[parsedPeer.peerId], now);
    // Skip legacy (non-EVM) peer IDs — EVM addresses are 40 hex chars
    if (peer.peerId.length !== 40) continue;

    const existing = state.peers.get(peer.peerId);
    if (existing) {
      peer.displayName = peer.displayName ?? existing.displayName;
      peer.providers = peer.providers.length > 0 ? peer.providers : existing.providers;
      peer.services = peer.services.length > 0 ? peer.services : existing.services;
      peer.freeServices = peer.freeServices.length > 0 ? peer.freeServices : existing.freeServices;
      peer.inputUsdPerMillion = peer.inputUsdPerMillion || existing.inputUsdPerMillion;
      peer.outputUsdPerMillion = peer.outputUsdPerMillion || existing.outputUsdPerMillion;
      peer.capacityMsgPerHour = peer.capacityMsgPerHour || existing.capacityMsgPerHour;
      peer.onChainReputationScore = peer.onChainReputationScore ?? existing.onChainReputationScore;
      peer.lastSeen = Math.max(peer.lastSeen, existing.lastSeen);
      peer.lastReachedAt = Math.max(peer.lastReachedAt ?? 0, existing.lastReachedAt ?? 0) || null;
    }
    // Derive online from the freshest known liveness signal. `lastSeen` is
    // the DHT announcement timestamp; `lastReachedAt` is updated after a
    // successful transport/request. If discovery misses all peers for a bit,
    // using only lastSeen makes the desktop paint everything offline even
    // though recently-used peers are still reachable.
    peer.online = now - peerFreshnessAnchor(peer) < PEER_ONLINE_TTL_MS;
    state.peers.set(peer.peerId, peer);
  }

  state.lastScanAt = scoped?.updatedAt ?? (Number(record.peersUpdatedAt) || now);
}
