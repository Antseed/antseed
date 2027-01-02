import { CODING_ONLY_SUFFIX_RE, canonicalModelKey } from '../model-identity.js';
import { parseVerifierCapabilities } from './verifier-capabilities.js';
import { AUDIO_SPEECH_PROTOCOLS, NATIVE_VIDEO_PROTOCOLS, isAudioSpeechProtocol, isNativeVideoProtocol, isRoutingProtocol, type AudioSpeechProtocol, type NativeVideoProtocol } from '@antseed/protocol/service-api';
import { isServiceHealthFailing, providerServiceHealthFor, providerServicePerformanceFor, type ServiceCapabilities, type ServiceHealth, type ServicePerformance } from '@antseed/protocol/peer-metadata';
import type { ProviderServiceHealthMatrixEntry, ProviderServicePerformanceMatrixEntry } from '@antseed/protocol/peer-pricing';
import { componentMatchesAttributes } from '@antseed/protocol/billing';

export type CatalogServiceProtocol =
  | 'anthropic-messages'
  | 'openai-chat-completions'
  | 'openai-responses'
  | 'openai-images'
  | 'typesafe-systemone'
  | NativeVideoProtocol
  | AudioSpeechProtocol;

/** Signed capabilities, with modalities as plain strings. */
export type CatalogServiceCapabilities = Omit<ServiceCapabilities, 'inputs' | 'outputs'> & {
  inputs?: string[];
  outputs?: string[];
};

export type NetworkServiceCatalogPeer = {
  peerId: string;
  capabilities?: string[];
  displayName?: string;
  providers?: string[];
  services?: string[];
  reputationScore?: number;
  onChainReputationScore?: number | null;
  providerServiceApiProtocols?: Record<string, { services: Record<string, string[]> }>;
  providerServiceCapabilities?: Record<string, { services: Record<string, CatalogServiceCapabilities> }>;
  providerServiceUnitBillingModels?: Record<string, {
    services: Record<string, Partial<Record<string, {
      version: number;
      components: Array<{ unit: string; priceUsd: number; match?: Record<string, string> }>;
    }>>>;
  }>;
  providerPricing?: Record<string, {
    defaults?: {
      inputUsdPerMillion?: number;
      outputUsdPerMillion?: number;
      cachedInputUsdPerMillion?: number;
      input?: number;
      output?: number;
    };
    services?: Record<string, {
      inputUsdPerMillion?: number;
      outputUsdPerMillion?: number;
      cachedInputUsdPerMillion?: number;
      input?: number;
      output?: number;
    }>;
  }>;
  providerServiceCategories?: Record<string, { services: Record<string, string[]> }>;
  providerServiceHealth?: Record<string, ProviderServiceHealthMatrixEntry>;
  providerServicePerformance?: Record<string, ProviderServicePerformanceMatrixEntry>;
  defaultInputUsdPerMillion?: number;
  defaultOutputUsdPerMillion?: number;
  defaultCachedInputUsdPerMillion?: number;
};

/**
 * `decision`: System One models return typed answers, not text or images.
 * `speech`: text-to-speech models return an audio file.
 */
export type NetworkServiceOfferType = 'text' | 'image' | 'decision' | 'video' | 'speech';

export type NetworkServiceOffer = {
  unitBillingModels?: NonNullable<NetworkServiceCatalogPeer['providerServiceUnitBillingModels']>[string]['services'][string];
  advertisedVerifierIds?: string[];
  serviceId: string;
  provider: string;
  protocols: string[];
  protocol: CatalogServiceProtocol | null;
  type: NetworkServiceOfferType;
  capabilities?: CatalogServiceCapabilities;
  categories?: string[];
  peerId: string;
  displayName?: string;
  reputationScore?: number;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
  minImageUsdPerImage?: number;
  maxImageUsdPerImage?: number;
  /** The seller's self health check result for this service, when announced. */
  health?: ServiceHealth;
  /** How the service served the seller's buyers in the last hour, when announced. */
  performance?: ServicePerformance;
};

export type BuildNetworkServiceOffersOptions = {
  /**
   * Keep services the seller's own health check announces as failing.
   * Catalogs and routing leave them out; diagnostics may want them.
   */
  includeFailing?: boolean;
  /**
   * Build offers only for the services this accepts. A caller after one
   * service of a seller skips building every other one it announces.
   */
  only?: (provider: string, serviceId: string) => boolean;
  /**
   * Build offers only for services whose `canonicalModelKey` is this one.
   * Inside `withServiceCatalogMemo` they are looked up, not searched for.
   */
  modelKey?: string;
};

const VALID_PROTOCOLS = new Set<string>([
  'anthropic-messages',
  'openai-chat-completions',
  'openai-responses',
  'openai-images',
  'typesafe-systemone',
  ...NATIVE_VIDEO_PROTOCOLS,
  ...AUDIO_SPEECH_PROTOCOLS,
]);

/** Whether a catalog lists services by this protocol: not one of routers, nor legacy completions. */
export function isCatalogServiceProtocol(protocol: string): protocol is CatalogServiceProtocol {
  return VALID_PROTOCOLS.has(protocol);
}

export function inferServiceProtocol(provider: string): Exclude<CatalogServiceProtocol, 'openai-images'> | null {
  if (provider === 'openai-responses') return 'openai-responses';
  if (provider === 'openai' || provider === 'openrouter' || provider === 'local-llm') {
    return 'openai-chat-completions';
  }
  if (provider === 'anthropic' || provider === 'claude-code' || provider === 'claude-oauth') {
    return 'anthropic-messages';
  }
  if (provider === 'typesafe') return 'typesafe-systemone';
  return null;
}

export function resolveServiceProtocol(protocols: string[], provider: string): CatalogServiceProtocol | null {
  if (protocols.includes('openai-images')) return 'openai-images';
  const announced = protocols.find(isCatalogServiceProtocol);
  return announced ?? inferServiceProtocol(provider);
}

/** What `withServiceCatalogMemo` remembers about one seller. */
interface SellerCatalogMemo {
  byProvider: Map<string, Set<string>>;
  /** `[provider, serviceId]` pairs per canonical model key, in announcement order; built on first use. */
  byModelKey?: Map<string, Array<[string, string]>>;
  verifierIds?: string[];
}

/** Set only while `withServiceCatalogMemo` runs; see there. */
let sellerCatalogMemo: WeakMap<NetworkServiceCatalogPeer, SellerCatalogMemo> | null = null;

/**
 * Runs `run` with each seller's announced services worked out once instead of
 * on every `buildNetworkServiceOffers` call inside it. For synchronous work
 * that asks about the same sellers many times (a model list plans every model
 * across every seller). `run` must be synchronous and must not change the
 * peers' announcements: the memo is dropped when it returns.
 */
export function withServiceCatalogMemo<T>(run: () => T): T {
  if (sellerCatalogMemo) return run();
  sellerCatalogMemo = new WeakMap();
  try {
    return run();
  } finally {
    sellerCatalogMemo = null;
  }
}

function sellerMemo(peer: NetworkServiceCatalogPeer): SellerCatalogMemo | null {
  if (!sellerCatalogMemo) return null;
  let memo = sellerCatalogMemo.get(peer);
  if (!memo) sellerCatalogMemo.set(peer, memo = { byProvider: computeAnnouncedServicesByProvider(peer) });
  return memo;
}

/** A seller's announced `[provider, serviceId]` pairs, or only those of one canonical model. */
function announcedServicePairs(peer: NetworkServiceCatalogPeer, modelKey: string | undefined): Iterable<[string, string]> {
  const memo = sellerMemo(peer);
  if (memo && modelKey !== undefined) {
    if (!memo.byModelKey) {
      memo.byModelKey = new Map();
      for (const [provider, serviceIds] of memo.byProvider) {
        for (const serviceId of serviceIds) {
          const key = canonicalModelKey(serviceId);
          const pairs = memo.byModelKey.get(key);
          if (pairs) pairs.push([provider, serviceId]);
          else memo.byModelKey.set(key, [[provider, serviceId]]);
        }
      }
    }
    return memo.byModelKey.get(modelKey) ?? [];
  }
  const pairs: Array<[string, string]> = [];
  for (const [provider, serviceIds] of memo?.byProvider ?? computeAnnouncedServicesByProvider(peer)) {
    for (const serviceId of serviceIds) {
      if (modelKey === undefined || canonicalModelKey(serviceId) === modelKey) pairs.push([provider, serviceId]);
    }
  }
  return pairs;
}

function computeAnnouncedServicesByProvider(peer: NetworkServiceCatalogPeer): Map<string, Set<string>> {
  const byProvider = new Map<string, Set<string>>();
  const matrices: Array<Record<string, { services?: Record<string, unknown> }> | undefined> = [
    peer.providerPricing,
    peer.providerServiceApiProtocols,
    peer.providerServiceCategories,
    peer.providerServiceUnitBillingModels,
    peer.providerServiceCapabilities,
  ];
  for (const matrix of matrices) {
    for (const [provider, entry] of Object.entries(matrix ?? {})) {
      const announcedServiceIds = Object.keys(entry.services ?? {}).filter((serviceId) => serviceId.trim());
      if (announcedServiceIds.length === 0) continue;
      const serviceIds = byProvider.get(provider) ?? new Set<string>();
      byProvider.set(provider, serviceIds);
      for (const serviceId of announcedServiceIds) serviceIds.add(serviceId);
    }
  }

  if (byProvider.size === 0 && peer.services?.length && peer.providers?.length) {
    const serviceIds = peer.services.filter((serviceId) => serviceId.trim());
    for (const provider of peer.providers) {
      if (provider.trim()) byProvider.set(provider, new Set(serviceIds));
    }
  } else if (byProvider.size === 0 && peer.providers?.length) {
    for (const provider of peer.providers) byProvider.set(provider, new Set([provider]));
  }
  return byProvider;
}

function resolvePricing(peer: NetworkServiceCatalogPeer, provider: string, serviceId: string) {
  const providerPricing = peer.providerPricing?.[provider];
  const servicePricing = providerPricing?.services?.[serviceId];
  const defaults = providerPricing?.defaults;
  const inputUsdPerMillion = servicePricing?.inputUsdPerMillion
    ?? servicePricing?.input
    ?? defaults?.inputUsdPerMillion
    ?? defaults?.input
    ?? peer.defaultInputUsdPerMillion;
  const outputUsdPerMillion = servicePricing?.outputUsdPerMillion
    ?? servicePricing?.output
    ?? defaults?.outputUsdPerMillion
    ?? defaults?.output
    ?? peer.defaultOutputUsdPerMillion;
  // Cached input is billed by one price record alone (at its input price when
  // it sets no cached one), as seller and buyer do: the service's own, else its
  // provider's. The peer-wide default is the first provider's, so it only
  // stands in for a provider without prices.
  const ownPricing = servicePricing ?? defaults;
  const cachedInputUsdPerMillion = ownPricing
    ? ownPricing.cachedInputUsdPerMillion
    : peer.defaultCachedInputUsdPerMillion;
  return { inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion };
}

/** The lowest and highest price per image in a service's billing models; neither when they price no image. */
export function resolveImagePriceRange(billingByProtocol: NetworkServiceOffer['unitBillingModels']) {
  const prices = Object.values(billingByProtocol ?? {}).flatMap((model) =>
    (model?.components ?? [])
      .filter((component) => component.unit === 'output_images' && Number.isFinite(component.priceUsd) && component.priceUsd >= 0)
      .map((component) => component.priceUsd),
  );
  return prices.length > 0
    ? { minImageUsdPerImage: Math.min(...prices), maxImageUsdPerImage: Math.max(...prices) }
    : {};
}

/** What an offer is, by its protocol first and then, for image models served elsewhere, its outputs. */
export function serviceOfferType(
  protocol: CatalogServiceProtocol | null,
  capabilities: CatalogServiceCapabilities | undefined,
): NetworkServiceOfferType {
  if (isNativeVideoProtocol(protocol)) return 'video';
  if (isAudioSpeechProtocol(protocol)) return 'speech';
  if (protocol === 'typesafe-systemone') return 'decision';
  if (protocol === 'openai-images' || capabilities?.outputs?.includes('image')) return 'image';
  return 'text';
}

/** What a service's protocols decide about its offer: its type, and the prices it has through them. */
function offerTerms(
  peer: NetworkServiceCatalogPeer,
  provider: string,
  serviceId: string,
  protocols: string[],
  capabilities: CatalogServiceCapabilities | undefined,
  billingModels: NetworkServiceOffer['unitBillingModels'],
) {
  const protocol = resolveServiceProtocol(protocols, provider);
  const type = serviceOfferType(protocol, capabilities);
  const pricing = resolvePricing(peer, provider, serviceId);
  const unitPriced = type === 'video' || type === 'speech';
  return {
    protocols,
    protocol,
    type,
    ...(!unitPriced && pricing.inputUsdPerMillion !== undefined ? { inputUsdPerMillion: pricing.inputUsdPerMillion } : {}),
    ...(!unitPriced && pricing.outputUsdPerMillion !== undefined ? { outputUsdPerMillion: pricing.outputUsdPerMillion } : {}),
    ...(!unitPriced && pricing.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion } : {}),
    ...(unitPriced ? { unitBillingModels: billingModels } : {}),
    ...resolveImagePriceRange(billingModels),
  };
}

/** A seller's offer as it would be built if the service were announced through only these protocols. */
export function narrowServiceOffer(peer: NetworkServiceCatalogPeer, offer: NetworkServiceOffer, protocols: string[]): NetworkServiceOffer {
  const { provider, serviceId } = offer;
  const {
    inputUsdPerMillion: _input, outputUsdPerMillion: _output, cachedInputUsdPerMillion: _cachedInput,
    minImageUsdPerImage: _minImage, maxImageUsdPerImage: _maxImage, unitBillingModels: _unitBillingModels,
    ...rest
  } = offer;
  const billing = Object.entries(peer.providerServiceUnitBillingModels?.[provider]?.services?.[serviceId] ?? {})
    .filter(([protocol]) => protocols.includes(protocol));
  return { ...rest, ...offerTerms(peer, provider, serviceId, protocols, offer.capabilities, Object.fromEntries(billing)) };
}

export function buildNetworkServiceOffers(
  peers: NetworkServiceCatalogPeer[],
  options: BuildNetworkServiceOffersOptions = {},
): NetworkServiceOffer[] {
  const offers: NetworkServiceOffer[] = [];
  for (const peer of peers) {
    // Parsed once per seller, on its first offer, not once per service it announces.
    const memo = sellerMemo(peer);
    let verifierIds: string[] | null = memo?.verifierIds ?? null;
    for (const [provider, serviceId] of announcedServicePairs(peer, options.modelKey)) {
      {
        if (options.only && !options.only(provider, serviceId)) continue;
        const health = providerServiceHealthFor(peer.providerServiceHealth, provider, serviceId);
        if (isServiceHealthFailing(health) && !options.includeFailing) continue;
        const performance = providerServicePerformanceFor(peer.providerServicePerformance, provider, serviceId);
        const protocols = peer.providerServiceApiProtocols?.[provider]?.services?.[serviceId] ?? [];
        const billingModels = peer.providerServiceUnitBillingModels?.[provider]?.services?.[serviceId];
        if (protocols.some(isRoutingProtocol) || Object.values(billingModels ?? {}).some(model => (model?.components ?? []).some(component => component.unit === 'completed_requests'))) continue;
        const capabilities = peer.providerServiceCapabilities?.[provider]?.services?.[serviceId];
        const categories = peer.providerServiceCategories?.[provider]?.services?.[serviceId];
        if (!verifierIds) {
          verifierIds = parseVerifierCapabilities(peer.capabilities).supported;
          if (memo) memo.verifierIds = verifierIds;
        }
        offers.push({
          advertisedVerifierIds: [...verifierIds],
          serviceId,
          provider,
          ...offerTerms(peer, provider, serviceId, protocols, capabilities, billingModels),
          ...(capabilities ? { capabilities } : {}),
          ...(categories?.length ? { categories } : {}),
          peerId: peer.peerId,
          ...(peer.displayName ? { displayName: peer.displayName } : {}),
          ...(peer.reputationScore !== undefined ? { reputationScore: peer.reputationScore } : {}),
          ...(health ? { health } : {}),
          ...(performance ? { performance } : {}),
        });
      }
    }
  }
  return offers;
}

/**
 * USD per input character a speech offer bills: speech billing matches
 * components against `{ model: <service> }` and charges every one that
 * applies, so their prices add up. 0 for a billing model with no components
 * (free); null when the offer is not speech or publishes no character price.
 */
export function speechOfferUsdPerCharacter(offer: NetworkServiceOffer): number | null {
  if (offer.type !== 'speech') return null;
  const model = offer.protocol ? offer.unitBillingModels?.[offer.protocol] : undefined;
  // A billing model with no components charges nothing: the offer is free.
  if (model && model.components.length === 0) return 0;
  const attributes = { model: offer.serviceId };
  const applicable = (model?.components ?? []).filter((component) =>
    component.unit === 'input_characters'
    && componentMatchesAttributes(component, attributes)
    && Number.isFinite(component.priceUsd)
    && component.priceUsd >= 0);
  return applicable.length > 0
    ? applicable.reduce((sum, component) => sum + component.priceUsd, 0)
    : null;
}

function comparableOfferPrice(offer: NetworkServiceOffer): number {
  if (offer.type === 'image') return offer.minImageUsdPerImage ?? Number.POSITIVE_INFINITY;
  if (offer.type === 'speech') return speechOfferUsdPerCharacter(offer) ?? Number.POSITIVE_INFINITY;
  if (offer.inputUsdPerMillion === undefined || offer.outputUsdPerMillion === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  return offer.inputUsdPerMillion + offer.outputUsdPerMillion;
}

export function compareNetworkServiceOfferPrice(a: NetworkServiceOffer, b: NetworkServiceOffer): number {
  return comparableOfferPrice(a) - comparableOfferPrice(b)
    || a.serviceId.localeCompare(b.serviceId)
    || a.provider.localeCompare(b.provider);
}

export function selectLowestPricedNetworkServiceOffer(offers: NetworkServiceOffer[]): NetworkServiceOffer | null {
  return [...offers].sort(compareNetworkServiceOfferPrice)[0] ?? null;
}

/** One cheapest advertised route per peer and canonical model, across providers and aliases. */
export function selectLowestPricedCanonicalOffers(offers: NetworkServiceOffer[]): NetworkServiceOffer[] {
  const grouped = new Map<string, NetworkServiceOffer[]>();
  for (const offer of offers) {
    const modelKey = canonicalModelKey(offer.serviceId);
    if (!modelKey) continue;
    const key = `${offer.peerId}\u0000${modelKey}`;
    const candidates = grouped.get(key) ?? [];
    candidates.push(offer);
    grouped.set(key, candidates);
  }
  return [...grouped.values()]
    .map((candidates) => {
      const unrestricted = candidates.filter((offer) => !CODING_ONLY_SUFFIX_RE.test(offer.serviceId));
      return selectLowestPricedNetworkServiceOffer(unrestricted.length > 0 ? unrestricted : candidates);
    })
    .filter((offer): offer is NetworkServiceOffer => offer !== null);
}
