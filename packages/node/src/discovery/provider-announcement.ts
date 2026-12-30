import type { ProviderPricingMatrixEntry } from "@antseed/protocol/peer-pricing";
import { isKnownServiceApiProtocol } from "../types/service-api.js";
import type { AnnouncerConfig } from "./announcer.js";
import { SERVICE_MAPS } from "./metadata-validator.js";
import { serviceMap } from "./metadata/wire.js";
import type { ProviderAnnouncement } from "./peer-metadata.js";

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

/** The announcement with only the services `keep` accepts, or null when that empties its service list: an empty list means every service. */
export function keepServices(announcement: ProviderAnnouncement, keep: (service: string) => boolean): ProviderAnnouncement | null {
  const services = announcement.services.filter(keep);
  if (services.length === 0 && announcement.services.length > 0) return null;
  const kept: ProviderAnnouncement = { ...announcement, services };
  for (const map of SERVICE_MAPS) {
    const entries = Object.entries(announcement[map] ?? {}).filter(([service]) => keep(service));
    if (entries.length > 0) kept[map] = Object.assign(serviceMap(), Object.fromEntries(entries)) as never;
    else delete kept[map];
  }
  return kept;
}

/** Visible Latin-1 without outer spaces: one way to read it, and Node accepts it in a header. New listings are held to ASCII. */
function isRoutableName(name: string): boolean {
  return /^[\x20-\x7e\xa1-\xac\xae-\xff]+$/.test(name) && name === name.trim();
}

/**
 * The announcements a buyer can route to. Sellers on older releases sign names no seller can start
 * with today, so a buyer leaves out what it cannot match and keeps the rest of the listing. This
 * holds for every metadata version: announcing an older one is no way around it. Of provider names
 * that differ only in letter case none is kept, since a request could be billed at either's price.
 */
export function routableProviders(providers: readonly ProviderAnnouncement[]): ProviderAnnouncement[] {
  const named = providers.filter(({ provider }) => isRoutableName(provider) && !provider.includes(","));
  const spellings = new Map<string, Set<string>>();
  for (const { provider } of named) {
    const key = provider.toLowerCase();
    spellings.set(key, (spellings.get(key) ?? new Set()).add(provider));
  }
  return named.flatMap((announcement) =>
    spellings.get(announcement.provider.toLowerCase())!.size > 1 ? [] : keepServices(announcement, isRoutableName) ?? []);
}
