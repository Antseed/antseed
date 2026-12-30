/** What a buyer can route to in a seller's listing. */
import { isRoutableName, isRoutableProviderName, type ProviderAnnouncement } from './peer-metadata.js';
import { routingOffers } from './routing.js';

/** The announced maps keyed by service. Each key is an offer to buyers, also when `services` does not list it. */
export const SERVICE_MAPS = [
  "servicePricing", "serviceCategories", "serviceApiProtocols", "serviceUnitBillingModels", "serviceCapabilities", "serviceHealth", "servicePerformance",
] as const;

type ServiceMapName = typeof SERVICE_MAPS[number];

/** Where a peer keeps what its providers announce in each service map. */
export const PEER_MAPS = {
  servicePricing: "providerPricing",
  serviceCategories: "providerServiceCategories",
  serviceApiProtocols: "providerServiceApiProtocols",
  serviceUnitBillingModels: "providerServiceUnitBillingModels",
  serviceCapabilities: "providerServiceCapabilities",
  serviceHealth: "providerServiceHealth",
  servicePerformance: "providerServicePerformance",
} as const satisfies Record<ServiceMapName, string>;

/**
 * The peer with each map naming a provider as `providers` spells it, so that one lookup finds it in all
 * of them. Discovery builds them alike; a peer given or saved by other code may spell one differently.
 * Only a key that can mean one listed provider is renamed. Service names keep their spelling.
 */
export function withListedProviderNames<
  T extends { providers?: readonly string[] } & { [map in typeof PEER_MAPS[ServiceMapName]]?: Record<string, unknown> },
>(peer: T): T {
  // A saved list can hold anything.
  const listed = [...new Set(peer.providers)].filter((name) => typeof name === 'string');
  let named = peer;
  for (const map of Object.values(PEER_MAPS)) {
    const entries = Object.entries(peer[map] ?? {});
    const rename = (key: string): string => {
      const same = (name: string): boolean => name.toLowerCase() === key.toLowerCase();
      const [name, ...others] = listed.filter(same);
      return name !== undefined && others.length === 0 && entries.filter(([other]) => same(other)).length === 1 ? name : key;
    };
    if (entries.every(([key]) => rename(key) === key)) continue;
    named = { ...named, [map]: Object.assign(Object.create(null), Object.fromEntries(entries.map(([key, entry]) => [rename(key), entry]))) };
  }
  return named;
}

/** The names in an announcement, whatever its maps say about the services: all that the name rules read. */
export type AnnouncedNames = Pick<ProviderAnnouncement, "provider" | "services"> & { [map in ServiceMapName]?: Record<string, unknown> };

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
    if (entries.length > 0) kept[map] = Object.assign(Object.create(null), Object.fromEntries(entries)) as never;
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
  const named = (providers as readonly T[]).filter((entry) =>
    isRoutableProviderName(entry?.provider) && Array.isArray(entry.services));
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
