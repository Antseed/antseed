import type { BuyerPeerView } from './interfaces.js';
import type { ServicePricing } from './pricing.js';

/** Peer metadata fields needed to derive advertised session-map pricing. */
export type AdvertisedPricingPeer = Pick<
  BuyerPeerView,
  'defaultInputUsdPerMillion' | 'defaultOutputUsdPerMillion' | 'defaultCachedInputUsdPerMillion' | 'providerPricing'
>;

/**
 * Constructs peer-level default pricing from peer metadata, or `undefined` when
 * neither input nor output default is set.
 */
export function advertisedPeerDefaultPricing(peer: AdvertisedPricingPeer): ServicePricing | undefined {
  if (peer.defaultInputUsdPerMillion == null && peer.defaultOutputUsdPerMillion == null) {
    return undefined;
  }
  return {
    inputUsdPerMillion: peer.defaultInputUsdPerMillion ?? 0,
    outputUsdPerMillion: peer.defaultOutputUsdPerMillion ?? 0,
    ...(peer.defaultCachedInputUsdPerMillion !== undefined
      ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion }
      : {}),
  };
}

/**
 * Builds the flat per-service pricing map from `peer.providerPricing` using
 * last-provider-wins precedence across `Object.values(peer.providerPricing)`.
 */
export function buildAdvertisedServicePricingMap(
  providerPricing: BuyerPeerView['providerPricing'],
): Record<string, ServicePricing> {
  const services: Record<string, ServicePricing> = {};
  if (!providerPricing) return services;
  for (const entry of Object.values(providerPricing)) {
    if (!entry.services) continue;
    for (const [serviceName, sp] of Object.entries(entry.services)) {
      services[serviceName] = {
        inputUsdPerMillion: sp.inputUsdPerMillion,
        outputUsdPerMillion: sp.outputUsdPerMillion,
        cachedInputUsdPerMillion: sp.cachedInputUsdPerMillion,
      };
    }
  }
  return services;
}

/**
 * Resolves the advertised session-map pricing for `service` from peer metadata:
 * last `providerPricing` entry defining exact key `service`, else peer defaults.
 */
export function resolveAdvertisedSessionPricing(
  peer: AdvertisedPricingPeer,
  service?: string | null,
): ServicePricing | undefined {
  if (service && peer.providerPricing) {
    let matched: ServicePricing | undefined;
    for (const entry of Object.values(peer.providerPricing)) {
      if (entry.services && Object.hasOwn(entry.services, service)) {
        const candidate = entry.services[service];
        if (candidate !== undefined) matched = candidate;
      }
    }
    if (matched !== undefined) return matched;
  }
  return advertisedPeerDefaultPricing(peer);
}
