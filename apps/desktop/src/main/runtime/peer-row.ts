import type { DashboardNetworkPeer } from './peer-cache.js';

/** A price in a row, or null when it holds none. */
function readPrice(value: unknown): number | null {
  const price = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
  return Number.isFinite(price) ? price : null;
}

export function parsePeerFromRaw(pr: Record<string, unknown>): DashboardNetworkPeer | null {
  if (typeof pr.peerId !== 'string') return null;

  let peerHost = '';
  let peerPort = 0;
  if (typeof pr.publicAddress === 'string') {
    const addr = pr.publicAddress as string;
    const lastColon = addr.lastIndexOf(':');
    peerHost = lastColon > -1 ? addr.slice(0, lastColon) : addr;
    peerPort = lastColon > -1 ? Number(addr.slice(lastColon + 1)) || 0 : 0;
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
    inputUsdPerMillion: readPrice(pr.defaultInputUsdPerMillion) ?? 0,
    outputUsdPerMillion: readPrice(pr.defaultOutputUsdPerMillion) ?? 0,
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

/**
 * Fill in the catalog fields a row of the buyer's peer list leaves out with what was read before. An
 * empty list, or no prices, says the buyer can use nothing of this peer now, so it is taken as it is,
 * and so is a default price of 0. A price that is no number says nothing.
 */
export function carryForwardCatalog(peer: DashboardNetworkPeer, raw: Record<string, unknown>, existing: DashboardNetworkPeer): void {
  if (raw.providers === undefined) peer.providers = existing.providers;
  if (raw.services === undefined) peer.services = existing.services;
  if (raw.providerPricing === undefined) peer.freeServices = existing.freeServices;
  if (readPrice(raw.defaultInputUsdPerMillion) === null) peer.inputUsdPerMillion = existing.inputUsdPerMillion;
  if (readPrice(raw.defaultOutputUsdPerMillion) === null) peer.outputUsdPerMillion = existing.outputUsdPerMillion;
}
