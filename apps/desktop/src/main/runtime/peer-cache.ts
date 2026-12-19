import { readFile } from 'node:fs/promises';
import { net } from 'electron';
import { DEFAULT_BUYER_STATE_PATH } from '../constants.js';
import { resolveBuyerProxyPort } from './active-config.js';
import { getTelemetryService } from '../telemetry/runtime.js';
import { computePeerSignature } from './peer-signature.js';
import { deriveNetworkLifecycleObservation } from './network-lifecycle.js';
import {
  applyBuyerStateSnapshot,
  PEER_ONLINE_TTL_MS,
  peerFreshnessAnchor,
  type DashboardNetworkPeer,
  type PeerCacheState,
} from './peer-cache-snapshot.js';

export { readPeerHealth } from './peer-health.js';
export type { RawPeerHealth } from './peer-health.js';
export {
  mergePeerHealthIntoPeer,
  parsePeerFromRaw,
  PEER_ONLINE_TTL_MS,
  type DashboardNetworkPeer,
} from './peer-cache-snapshot.js';

export type DashboardNetworkStats = {
  totalPeers: number;
  dhtNodeCount: number;
  dhtHealthy: boolean;
  lastScanAt: number | null;
  internetOnline?: boolean;
  proxyReachable?: boolean;
  proxyUptimeMs?: number | null;
  totalLookups?: number;
  successfulLookups?: number;
  lookupSuccessRate?: number;
  averageLookupLatencyMs?: number;
  healthReason?: string;
};

export type DashboardNetworkResult = {
  ok: boolean;
  peers: DashboardNetworkPeer[];
  stats: DashboardNetworkStats;
  error: string | null;
};

const REFRESH_MIN_INTERVAL_MS = 5_000;

const cacheState: PeerCacheState = {
  peers: new Map<string, DashboardNetworkPeer>(),
  lastScanAt: null,
  discoveryScope: undefined,
};
let peerCacheLastRefreshAt = 0;
let peerCacheLastSignature = '';
const peersChangedListeners: Array<() => void> = [];

type NetworkHealthProbe = {
  proxyReachable: boolean;
  /** null = proxy running but status endpoint unavailable (older CLI). */
  dhtNodeCount: number | null;
  peerCount: number | null;
  consecutiveEmptyDiscoveries: number;
  proxyUptimeMs: number | null;
  internetOnline: boolean;
};
let lastHealthProbe: NetworkHealthProbe | null = null;
let healthProbeInFlight: Promise<void> | null = null;

/**
 * Probe the buyer proxy's /_antseed/status. A firewall/VPN drops DHT traffic
 * silently — lookups "succeed" with zero results — so the routing-table size
 * is the only trustworthy signal that we are actually on the network.
 */
async function refreshNetworkHealth(): Promise<void> {
  if (healthProbeInFlight) return healthProbeInFlight;
  healthProbeInFlight = (async () => {
    const internetOnline = net.isOnline();
    try {
      const port = await resolveBuyerProxyPort();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/_antseed/status`, {
          signal: controller.signal,
        });
        const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (response.ok && payload?.['ok'] === true) {
          lastHealthProbe = {
            proxyReachable: true,
            dhtNodeCount: Number(payload['dhtNodeCount']) || 0,
            peerCount: Number(payload['peerCount']) || 0,
            consecutiveEmptyDiscoveries: Number(payload['consecutiveEmptyDiscoveries']) || 0,
            proxyUptimeMs: Number.isFinite(Number(payload['uptimeMs'])) ? Number(payload['uptimeMs']) : null,
            internetOnline,
          };
          return;
        }
        // Older CLI without the status endpoint: reachable, DHT state unknown.
        lastHealthProbe = { proxyReachable: true, dhtNodeCount: null, peerCount: null, consecutiveEmptyDiscoveries: 0, proxyUptimeMs: null, internetOnline };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      lastHealthProbe = { proxyReachable: false, dhtNodeCount: null, peerCount: null, consecutiveEmptyDiscoveries: 0, proxyUptimeMs: null, internetOnline };
    }
  })().finally(() => {
    healthProbeInFlight = null;
  });
  return healthProbeInFlight;
}

/** Register a callback invoked when the peer set changes. Returns an unsubscribe function. */
export function onPeersChanged(listener: () => void): () => void {
  peersChangedListeners.push(listener);
  return () => {
    const idx = peersChangedListeners.indexOf(listener);
    if (idx >= 0) peersChangedListeners.splice(idx, 1);
  };
}

function emitIfChanged(): void {
  const sig = computePeerSignature(cacheState.peers);
  if (sig !== peerCacheLastSignature) {
    peerCacheLastSignature = sig;
    for (const listener of peersChangedListeners) {
      try { listener(); } catch { /* ignore */ }
    }
  }
}

export function defaultNetworkStats(): DashboardNetworkStats {
  return {
    totalPeers: 0,
    dhtNodeCount: 0,
    dhtHealthy: false,
    lastScanAt: null,
    totalLookups: 0,
    successfulLookups: 0,
    lookupSuccessRate: 0,
    averageLookupLatencyMs: 0,
    healthReason: 'dashboard offline',
  };
}

/** Refresh peer cache from buyer.state.json — derive online status from lastSeen / lastReachedAt. */
export async function refreshPeerCache(): Promise<void> {
  const now = Date.now();
  // Use a shorter debounce until we've found at least one peer (startup phase).
  const interval = cacheState.peers.size === 0 ? 1_000 : REFRESH_MIN_INTERVAL_MS;
  if (now - peerCacheLastRefreshAt < interval) {
    return;
  }
  peerCacheLastRefreshAt = now;

  await refreshNetworkHealth();

  try {
    const raw = await readFile(DEFAULT_BUYER_STATE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    applyBuyerStateSnapshot(cacheState, parsed, now);
  } catch {
    // File doesn't exist yet — buyer runtime may not be running.
  }

  // Re-derive online for every cached peer so evicted / un-filed peers
  // also transition to offline once both liveness timestamps expire.
  for (const peer of cacheState.peers.values()) {
    peer.online = now - peerFreshnessAnchor(peer) < PEER_ONLINE_TTL_MS;
  }

  emitIfChanged();

  const onlinePeers = Array.from(cacheState.peers.values()).filter((peer) => peer.online);
  const observation = deriveNetworkLifecycleObservation(
    lastHealthProbe,
    onlinePeers.length,
    new Set(onlinePeers.flatMap((peer) => peer.services)).size,
  );
  if (observation.runtimeStarted) {
    const telemetry = getTelemetryService();
    void telemetry?.recordNetworkRuntimeStarted();
    if (observation.dhtRoutingNodeCount !== null) {
      void telemetry?.recordDhtStarted(observation.dhtRoutingNodeCount);
    }
    if (observation.discoveredPeerCount > 0) {
      void telemetry?.recordPeersDiscovered(
        observation.discoveredPeerCount,
        observation.discoveredServiceCount,
      );
    }
  }
}

export function getNetworkSnapshot(): DashboardNetworkResult {
  const peers = Array.from(cacheState.peers.values());
  const probe = lastHealthProbe;
  const anyOnline = peers.some((p) => p.online);

  // Prefer the live probe: cached peers can look "online" for hours after
  // switching to a network that blocks P2P traffic.
  const dhtHealthy = probe?.proxyReachable && probe.dhtNodeCount !== null
    ? probe.internetOnline && probe.dhtNodeCount > 0 && probe.consecutiveEmptyDiscoveries < 3
    : anyOnline;

  let healthReason = 'ok';
  if (!probe || !probe.proxyReachable) {
    healthReason = 'runtime offline';
  } else if (!probe.internetOnline) {
    healthReason = 'no internet';
  } else if (probe.dhtNodeCount === 0) {
    healthReason = 'dht unreachable';
  } else if (probe.dhtNodeCount === null) {
    healthReason = 'dht status unavailable';
  } else if (probe.consecutiveEmptyDiscoveries >= 3) {
    healthReason = 'no peers found';
  }

  return {
    ok: true,
    peers,
    stats: {
      ...defaultNetworkStats(),
      totalPeers: peers.length,
      dhtNodeCount: probe?.dhtNodeCount ?? 0,
      dhtHealthy,
      lastScanAt: cacheState.lastScanAt,
      internetOnline: probe?.internetOnline ?? true,
      proxyReachable: probe?.proxyReachable ?? false,
      proxyUptimeMs: probe?.proxyUptimeMs ?? null,
      healthReason,
    },
    error: null,
  };
}
