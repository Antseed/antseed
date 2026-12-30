import type { ProviderPricingMatrixEntry } from "@antseed/protocol/peer-pricing";
import { isRoutableName, isRoutableProviderName } from "@antseed/protocol/peer-metadata";
import { routingOffers } from "@antseed/protocol/routing";
import { isKnownServiceApiProtocol } from "../types/service-api.js";
import type { AnnouncerConfig } from "./announcer.js";
import { SERVICE_MAPS } from "./metadata-validator.js";
import { serviceMap } from "./metadata/wire.js";
import type { ProviderAnnouncement } from "./peer-metadata.js";
import type { PeerInfo } from "../types/peer.js";

const UNPRICED: ProviderPricingMatrixEntry = { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } };

/**
 * What a provider announces: its service list, and what its maps say about the services in it (or
 * about any service, when it has no list). Entries that say nothing are left out. The seller checks
 * this when it starts and signs it on every refresh, so both read a provider the same way.
 */
export function describeProvider(
  provider: AnnouncerConfig["providers"][number],
  pricing: ProviderPricingMatrixEntry = provider.pricing ?? UNPRICED,
  currentLoad = 0,
): ProviderAnnouncement {
  const listed = new Set(provider.services);
  const describe = <T, U>(entries: Record<string, T> | undefined, normalize: (entry: T) => U | null): Record<string, U> | undefined => {
    const described = serviceMap<U>();
    for (const [service, entry] of Object.entries(entries ?? {})) {
      if (listed.size > 0 && !listed.has(service)) continue;
      const normalized = normalize(entry);
      if (normalized !== null) described[service] = normalized;
    }
    return Object.keys(described).length > 0 ? described : undefined;
  };
  const names = (values: readonly string[]): string[] => [...new Set(values.map((value) => value.trim().toLowerCase()))];
  const maps: Pick<ProviderAnnouncement, typeof SERVICE_MAPS[number]> = {
    servicePricing: describe(pricing.services, (price) => price),
    serviceCategories: describe(provider.serviceCategories, (categories) => {
      const known = names(categories).filter((category) => category.length > 0);
      return known.length > 0 ? known : null;
    }),
    serviceApiProtocols: describe(provider.serviceApiProtocols, (protocols) => {
      const known = names(protocols).filter(isKnownServiceApiProtocol);
      return known.length > 0 ? known : null;
    }),
    serviceUnitBillingModels: describe(provider.serviceUnitBillingModels, (models) => {
      const known = Object.entries(models)
        .filter(([protocol, model]) => isKnownServiceApiProtocol(protocol) && model?.version === 1 && Array.isArray(model.components));
      return known.length > 0 ? Object.fromEntries(known) : null;
    }),
    serviceCapabilities: describe(provider.serviceCapabilities, (capabilities) =>
      capabilities && typeof capabilities === "object" && Object.keys(capabilities).length > 0 ? capabilities : null),
    serviceHealth: describe(provider.serviceHealth?.(), (health) => ({ ...health })),
    servicePerformance: describe(provider.servicePerformance?.(), (performance) => ({ ...performance })),
  };
  return {
    provider: provider.provider,
    services: [...provider.services],
    defaultPricing: pricing.defaults,
    ...Object.fromEntries(Object.entries(maps).filter(([, entries]) => entries !== undefined)),
    maxConcurrency: provider.maxConcurrency,
    currentLoad,
  };
}

/** The names in an announcement, whatever its maps say about the services: all that the name rules read. */
type AnnouncedNames = Pick<ProviderAnnouncement, "provider" | "services"> & { [map in typeof SERVICE_MAPS[number]]?: Record<string, unknown> };

/** Whether an announcement names services, in its list or in the maps that make an offer: measurements alone make none. */
function namesServices(announcement: AnnouncedNames): boolean {
  return announcement.services.length > 0 || SERVICE_MAPS.some((map) =>
    map !== "serviceHealth" && map !== "servicePerformance" && Object.keys(announcement[map] ?? {}).length > 0);
}

/**
 * The announcement with only the services `keep` accepts, or null when that empties its service list
 * or leaves none of the services it named: without any, it would read as one that serves every model.
 */
export function keepServices<T extends AnnouncedNames>(announcement: T, keep: (service: string) => boolean): T | null {
  const services = announcement.services.filter(keep);
  if (services.length === 0 && announcement.services.length > 0) return null;
  const kept: T = { ...announcement, services };
  for (const map of SERVICE_MAPS) {
    const entries = Object.entries(announcement[map] ?? {}).filter(([service]) => keep(service));
    if (entries.length > 0) kept[map] = Object.assign(serviceMap(), Object.fromEntries(entries)) as never;
    else delete kept[map];
  }
  return namesServices(announcement) && !namesServices(kept) ? null : kept;
}

/**
 * The announcements a buyer can route to. Sellers on older releases sign names no seller can start
 * with today, so a buyer leaves out what it cannot match and keeps the rest of the listing. This
 * holds for every metadata version: announcing an older one is no way around it. Of provider names
 * that differ only in letter case none is kept, since a request could be billed at either's price,
 * and neither are routing services no request can be sent for (`routingOffers`).
 * A listing arrives as JSON, so what should be a list or a name can be anything.
 */
export function routableProviders<T extends AnnouncedNames>(providers: readonly T[]): T[] {
  if (!Array.isArray(providers)) return [];
  const named = (providers as readonly T[]).filter(({ provider, services }) =>
    isRoutableProviderName(provider) && Array.isArray(services));
  const spellings = new Map<string, Set<string>>();
  for (const { provider } of named) {
    const key = provider.toLowerCase();
    spellings.set(key, (spellings.get(key) ?? new Set()).add(provider));
  }
  const unaddressable = routingOffers(providers).filter((offer) => !offer.addressable);
  return named.flatMap((announcement) =>
    spellings.get(announcement.provider.toLowerCase())!.size > 1 ? [] : keepServices(announcement, (service) =>
      isRoutableName(service) && !unaddressable.some((offer) => offer.provider === announcement && offer.serviceId === service)) ?? []);
}

/** Where a peer keeps what its providers announce in each service map. */
const PEER_MAPS = {
  servicePricing: "providerPricing",
  serviceCategories: "providerServiceCategories",
  serviceApiProtocols: "providerServiceApiProtocols",
  serviceUnitBillingModels: "providerServiceUnitBillingModels",
  serviceCapabilities: "providerServiceCapabilities",
  serviceHealth: "providerServiceHealth",
  servicePerformance: "providerServicePerformance",
} as const satisfies Record<typeof SERVICE_MAPS[number], keyof PeerInfo>;

/** What a saved peer keeps for one provider in one service map. */
function savedServices(peer: PeerInfo, map: typeof SERVICE_MAPS[number], provider: string): { services?: Record<string, unknown> } | undefined {
  const entries = peer[PEER_MAPS[map]] ?? {};
  return Object.hasOwn(entries, provider) ? entries[provider] ?? undefined : undefined;
}

/** The names a saved peer keeps for one provider. */
function savedNames(peer: PeerInfo, provider: string): AnnouncedNames {
  // The price list names every service the provider lists.
  const names: AnnouncedNames = { provider, services: Object.keys(savedServices(peer, "servicePricing", provider)?.services ?? {}) };
  for (const map of SERVICE_MAPS) names[map] = savedServices(peer, map, provider)?.services;
  return names;
}

/** A peer read back from a file, held to the rules of `routableProviders`: an older release saved it without them. */
export function routableSavedPeer(peer: PeerInfo): PeerInfo {
  const kept = routableProviders([...new Set(peer.providers)].map((provider) => savedNames(peer, provider)));

  // Several upstreams can share a name, which the peer then repeats.
  const names = new Set(kept.map(({ provider }) => provider));
  const routable: PeerInfo = { ...peer, providers: peer.providers.filter((provider) => names.has(provider)) };
  for (const map of SERVICE_MAPS) {
    const entries = serviceMap<object>();
    for (const { provider, [map]: services } of kept) {
      const entry = savedServices(peer, map, provider);
      if (entry && services) entries[provider] = { ...entry, services };
      // Without prices per service, a provider still has its default.
      else if (entry && map === "servicePricing") entries[provider] = entry;
    }
    if (Object.keys(entries).length > 0) routable[PEER_MAPS[map]] = entries as never;
    else delete routable[PEER_MAPS[map]];
  }
  // A peer's default price is that of its first provider.
  const first = routable.providers[0];
  if (first !== peer.providers[0]) {
    const defaults = first === undefined ? undefined : routable.providerPricing?.[first]?.defaults;
    routable.defaultInputUsdPerMillion = defaults?.inputUsdPerMillion;
    routable.defaultOutputUsdPerMillion = defaults?.outputUsdPerMillion;
    routable.defaultCachedInputUsdPerMillion = defaults?.cachedInputUsdPerMillion;
  }
  return routable;
}
