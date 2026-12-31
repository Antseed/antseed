import { WORKER_E2E_CAPABILITY } from "@antseed/buyer-core/worker-e2e";
import type { ProviderPricingMatrixEntry } from "@antseed/protocol/peer-pricing";
import { PEER_MAPS, routableProviders, SERVICE_MAPS, withListedProviderNames, type AnnouncedNames } from "@antseed/protocol/listing";
import type { Provider } from "../interfaces/seller-provider.js";
import { isKnownServiceApiProtocol } from "../types/service-api.js";
import type { AnnouncerConfig } from "./announcer.js";
import { getMetadataCodec, SERVED_METADATA_VERSIONS } from "./metadata-codec.js";
import { serviceMap } from "./metadata/wire.js";
import { mergeProviderAnnouncements, METADATA_VERSION, serviceHealthOf, type PeerMetadata, type ProviderAnnouncement, type ServiceHealth } from "./peer-metadata.js";
import { withDefaultServiceApiProtocols } from "./provider-id.js";
import type { PeerInfo } from "../types/peer.js";

const UNPRICED: ProviderPricingMatrixEntry = { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } };

/**
 * A provider that failed to initialize is announced as failing from the
 * first announcement, before the model health checker has published anything.
 */
export function announcedServiceHealth(provider: Provider): Record<string, ServiceHealth> | undefined {
  if (provider.healthCheckAvailable !== false) return provider.serviceHealth;
  const health = Object.create(null) as Record<string, ServiceHealth>;
  for (const service of provider.services) {
    health[service] = serviceHealthOf(provider.serviceHealth, service) ?? { status: 'failing', reason: 'init_failed' };
  }
  return health;
}

/** What the announcer reads of a seller's provider, which it announces as `name`. */
export function announcedProvider(provider: Provider, name: string, useIds: boolean) {
  // With provider IDs, buyers get the protocols they used to infer from the provider's name.
  const serviceApiProtocols = useIds ? withDefaultServiceApiProtocols(provider) : provider.serviceApiProtocols;
  const isColonyPool = provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY) === true;
  return {
    provider: name,
    services: provider.services,
    ...(provider.serviceCategories ? { serviceCategories: { ...provider.serviceCategories } } : {}),
    ...(serviceApiProtocols ? { serviceApiProtocols: { ...serviceApiProtocols } } : {}),
    ...(provider.serviceUnitBillingModels ? { serviceUnitBillingModels: { ...provider.serviceUnitBillingModels } } : {}),
    ...(provider.serviceCapabilities ? { serviceCapabilities: { ...provider.serviceCapabilities } } : {}),
    // Read live: the model health checker updates it between refreshes.
    serviceHealth: () => announcedServiceHealth(provider),
    maxConcurrency: provider.maxConcurrency,
    // A colony pool offers only the services its connected workers serve: with none it
    // leaves the snapshot, since its configured protocols alone would still read as offers.
    isAvailable: () => !(isColonyPool && provider.services.length === 0),
    pricing: {
      // Announce every default price, the cached-input one included: a default the seller bills by but does not
      // announce is a cost buyers cannot see. A cached-input price of 0 is signed as free from metadata v20 on.
      defaults: { ...provider.pricing.defaults },
      ...(provider.pricing.services ? { services: { ...provider.pricing.services } } : {}),
    },
  } satisfies AnnouncerConfig["providers"][number];
}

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

/** A listing of these providers in every version a buyer can be served, unsigned. */
export function listingVersions(providers: ProviderAnnouncement[]): PeerMetadata[] {
  const latest = { peerId: "" as PeerMetadata["peerId"], version: METADATA_VERSION, providers, region: "", timestamp: 0, signature: "" };
  return SERVED_METADATA_VERSIONS.map((version) => getMetadataCodec(version).fromLatest(latest));
}

/**
 * The services buyers bill at each announced provider when a request names it, in any of these versions
 * of a listing (`providerOffersService` in buyer-core). Each is read on its own, as its buyers read it:
 * an older one can leave out the very upstream or health that keeps an offer hidden in the newest.
 */
export function billableServices(versions: Iterable<PeerMetadata>): Map<string, Set<string>> {
  const billable = new Map<string, Set<string>>();
  for (const metadata of versions) {
    const announcements = routableProviders(metadata.providers);
    const { providerPricing, providerServiceCategories, providerServiceApiProtocols, providerServiceUnitBillingModels } = mergeProviderAnnouncements(announcements);
    for (const provider of new Set(announcements.map((announcement) => announcement.provider))) {
      const services = billable.get(provider) ?? new Set();
      billable.set(provider, services);
      for (const matrix of [providerPricing, providerServiceCategories, providerServiceApiProtocols, providerServiceUnitBillingModels]) {
        for (const service of Object.keys(matrix[provider]?.services ?? {})) services.add(service);
      }
    }
  }
  return billable;
}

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
export function routableSavedPeer(saved: PeerInfo): PeerInfo {
  const peer = withListedProviderNames(saved);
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
  // A peer's default price and its load are those of its first provider; the load of another was not saved.
  const first = routable.providers[0];
  if (first !== peer.providers[0]) {
    delete routable.maxConcurrency;
    delete routable.currentLoad;
    const defaults = first === undefined ? undefined : routable.providerPricing?.[first]?.defaults;
    routable.defaultInputUsdPerMillion = defaults?.inputUsdPerMillion;
    routable.defaultOutputUsdPerMillion = defaults?.outputUsdPerMillion;
    routable.defaultCachedInputUsdPerMillion = defaults?.cachedInputUsdPerMillion;
  }
  return routable;
}
