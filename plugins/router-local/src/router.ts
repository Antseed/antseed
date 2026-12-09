import {
  detectRequestServiceApiProtocol,
  isNativeVideoProtocol,
  isServiceHealthFailing,
  providerServiceHealthFor,
  normalizedModelReputationScore,
  type Router,
  type PeerInfo,
  type SerializedHttpRequest,
  type ServiceApiProtocol,
} from '@antseed/node';
import {
  scoreCandidates,
  PeerMetricsTracker,
  type TokenPricingUsdPerMillion,
  type ScoringWeights,
} from '@antseed/router-core';

/**
 * A copy of `DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE` in `@antseed/protocol/token-pricing`:
 * with no cache-write cap of its own, a buyer caps the cache-write price at
 * this multiple of its input cap. Kept local because this plugin must load
 * with an older `@antseed/node` that lacks the export; `router.test.ts` checks
 * it matches.
 */
export const DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE = 2;

/** One long-context price level of an offer (v20 metadata). */
export interface OfferContextTier {
  aboveInputTokens: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
}

/** A seller's token prices, with the cache-write price and long-context tiers it may announce. */
export interface OfferTokenPricing extends TokenPricingUsdPerMillion {
  cacheWriteUsdPerMillion?: number;
  contextTiers?: readonly OfferContextTier[];
}

/** The highest price of each kind over an offer's levels; cached and cache-write only over the levels that announce one. */
export interface LocalMaxLevelPrices {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
}

function isTierObject(tier: unknown): tier is OfferContextTier {
  return tier !== null && typeof tier === 'object' && !Array.isArray(tier);
}

function tiersOf(offer: OfferTokenPricing): readonly OfferContextTier[] {
  return Array.isArray(offer.contextTiers) ? offer.contextTiers.filter(isTierObject) : [];
}

/**
 * A copy of `maxLevelPrices` in `@antseed/protocol/token-pricing`, local for
 * the same reason as `DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE`: the highest
 * input and output price over the base level and every tier, and the highest
 * cached and cache-write price over the levels that announce one (absent when
 * none does). `router.test.ts` checks both agree.
 */
export function maxLevelPricesLocal(offer: OfferTokenPricing): LocalMaxLevelPrices {
  const levels: Array<{ input: number; output: number; cached?: number; cacheWrite?: number }> = [
    { input: offer.inputUsdPerMillion, output: offer.outputUsdPerMillion, cached: offer.cachedInputUsdPerMillion, cacheWrite: offer.cacheWriteUsdPerMillion },
    ...tiersOf(offer).map((tier) => ({
      input: tier.inputUsdPerMillion,
      output: tier.outputUsdPerMillion,
      cached: tier.cachedInputUsdPerMillion,
      cacheWrite: tier.cacheWriteUsdPerMillion,
    })),
  ];
  const result: LocalMaxLevelPrices = {
    input: Math.max(...levels.map((level) => level.input)),
    output: Math.max(...levels.map((level) => level.output)),
  };
  const cached = levels.flatMap((level) => (level.cached != null ? [level.cached] : []));
  const cacheWrite = levels.flatMap((level) => (level.cacheWrite != null ? [level.cacheWrite] : []));
  if (cached.length > 0) result.cached = Math.max(...cached);
  if (cacheWrite.length > 0) result.cacheWrite = Math.max(...cacheWrite);
  return result;
}

export interface BuyerMaxPricingConfig {
  defaults: TokenPricingUsdPerMillion;
  providers?: Record<string, {
    defaults?: TokenPricingUsdPerMillion;
    services?: Record<string, TokenPricingUsdPerMillion>;
  }>;
}

export interface LocalRouterConfig {
  minReputation?: number;
  maxPricing?: BuyerMaxPricingConfig;
  maxFailures?: number;
  failureCooldownMs?: number;
  maxPeerStalenessMs?: number;
  weights?: Partial<ScoringWeights>;
  now?: () => number;
}

export class LocalRouter implements Router {
  private readonly _minReputation: number;
  private readonly _maxPricing: BuyerMaxPricingConfig;
  private readonly _maxFailures: number;
  private readonly _maxPeerStalenessMs: number;
  private readonly _now: () => number;
  private readonly _weights: Partial<ScoringWeights> | undefined;
  private readonly _metrics: PeerMetricsTracker;

  constructor(config?: LocalRouterConfig) {
    this._minReputation = config?.minReputation ?? 0;
    this._maxPricing = {
      defaults: {
        inputUsdPerMillion: config?.maxPricing?.defaults.inputUsdPerMillion ?? Number.POSITIVE_INFINITY,
        outputUsdPerMillion: config?.maxPricing?.defaults.outputUsdPerMillion ?? Number.POSITIVE_INFINITY,
        ...(config?.maxPricing?.defaults.cachedInputUsdPerMillion != null
          ? { cachedInputUsdPerMillion: config.maxPricing.defaults.cachedInputUsdPerMillion }
          : {}),
      },
      ...(config?.maxPricing?.providers ? { providers: config.maxPricing.providers } : {}),
    };
    this._maxFailures = Math.max(1, config?.maxFailures ?? 3);
    this._maxPeerStalenessMs = Math.max(1, config?.maxPeerStalenessMs ?? 300_000);
    this._now = config?.now ?? (() => Date.now());
    this._weights = config?.weights;
    this._metrics = new PeerMetricsTracker({
      maxFailures: this._maxFailures,
      failureCooldownMs: Math.max(1, config?.failureCooldownMs ?? 30_000),
      now: this._now,
    });
  }

  selectPeer(req: SerializedHttpRequest, peers: PeerInfo[]): PeerInfo | null {
    const now = this._now();
    const requestedService = this._extractRequestedService(req);
    // A native video request reaches only upstreams serving its protocol, so that route's health counts.
    const requestProtocol = detectRequestServiceApiProtocol(req);
    const routeProtocol = requestProtocol && isNativeVideoProtocol(requestProtocol) ? requestProtocol : undefined;

    const candidates: {
      peer: PeerInfo;
      provider: string;
      offer: TokenPricingUsdPerMillion;
    }[] = [];

    for (const peer of peers) {
      // Reputation filter
      if (this._effectiveReputation(peer) < this._minReputation) {
        continue;
      }

      // Cooldown filter
      if (this._metrics.isCoolingDown(peer.peerId)) {
        continue;
      }

      // Provider availability filter (automatic selection skips failing services)
      const provider = this._selectProviderForPeer(peer, requestedService, { protocol: routeProtocol });
      if (!provider) {
        continue;
      }

      // Pricing filter
      const offer = this._resolvePeerOfferPrice(peer, provider, requestedService);
      if (!offer) {
        continue;
      }

      const max = this._resolveBuyerMaxPrice(provider, requestedService);
      if (this._maxPriceRejection(offer, max) !== null) {
        continue;
      }

      candidates.push({ peer, provider, offer });
    }

    if (candidates.length === 0) return null;

    if (candidates.length === 1) {
      return candidates[0]!.peer;
    }

    // Delegate scoring to router-core
    const scoringInput = candidates.map((c) => ({
      peer: c.peer,
      provider: c.provider,
      providerRank: 0,
      offer: c.offer,
      metrics: this._metrics.getMetrics(c.peer.peerId),
    }));

    const scored = scoreCandidates(scoringInput, {
      now,
      medianLatency: this._metrics.getMedianLatency(),
      maxPeerStalenessMs: this._maxPeerStalenessMs,
      maxFailures: this._maxFailures,
      weights: this._weights,
      ...(requestedService ? { rotationKey: requestedService } : {}),
    });

    return scored[0]?.peer ?? null;
  }

  onResult(
    peer: PeerInfo,
    result: { success: boolean; latencyMs: number; tokens: number },
  ): void {
    this._metrics.recordResult(peer.peerId, {
      success: result.success,
      latencyMs: result.latencyMs,
    });
  }

  allowsPeerForPricing(req: SerializedHttpRequest, peer: PeerInfo): boolean {
    return this._pricingRejection(req, peer) === null;
  }

  allowsPeerForPolicy(req: SerializedHttpRequest, peer: PeerInfo): boolean {
    return this.explainPolicyRejection(req, peer) === null;
  }

  /**
   * Human-readable reason `allowsPeerForPolicy` rejects this peer, or null
   * when it is allowed. Used by route previews.
   */
  explainPolicyRejection(req: SerializedHttpRequest, peer: PeerInfo): string | null {
    const reputation = this._effectiveReputation(peer);
    if (reputation < this._minReputation) {
      return `reputation ${Math.round(reputation)} below buyer minimum ${this._minReputation}`;
    }
    return this._pricingRejection(req, peer);
  }

  /** Why `allowsPeerForPricing` rejects this peer, or null when it is allowed. */
  private _pricingRejection(req: SerializedHttpRequest, peer: PeerInfo): string | null {
    const requestedService = this._extractRequestedService(req);
    // A request naming its provider is priced through that provider.
    const provider = this._namedProvider(req, peer) ?? this._selectProviderForPeer(peer, requestedService);
    if (!provider) return 'no provider for this model';
    const offer = this._resolvePeerOfferPrice(peer, provider, requestedService);
    if (!offer) return 'no valid price advertised';
    return this._maxPriceRejection(offer, this._resolveBuyerMaxPrice(provider, requestedService));
  }

  private _namedProvider(req: SerializedHttpRequest, peer: PeerInfo): string | null {
    const named = Object.entries(req.headers).find(([name]) => name.toLowerCase() === 'x-antseed-provider')?.[1]?.trim().toLowerCase();
    if (!named) return null;
    return peer.providers.map((provider) => provider.trim()).find((provider) => provider.toLowerCase() === named) ?? null;
  }

  private _effectiveReputation(p: PeerInfo): number {
    return normalizedModelReputationScore(p) ?? 0;
  }

  private _extractRequestedService(req: SerializedHttpRequest): string | null {
    const contentType = req.headers['content-type'] ?? req.headers['Content-Type'] ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return null;
    }

    try {
      const parsed = JSON.parse(new TextDecoder().decode(req.body)) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        return null;
      }
      const service = (parsed as Record<string, unknown>)['model'];
      return typeof service === 'string' && service.trim().length > 0 ? service.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * The provider to price and send `requestedService` through. A healthy one
   * is preferred; only automatic selection (`automatic`) drops a service the
   * seller's own health check reports failing on every provider that can
   * serve it (for a native video request, every provider serving its
   * protocol), so pricing and policy checks still allow a pinned request to
   * reach it.
   */
  private _selectProviderForPeer(
    peer: PeerInfo,
    requestedService: string | null,
    automatic?: { protocol?: ServiceApiProtocol },
  ): string | null {
    const availableProviders = peer.providers
      .map((provider) => provider.trim())
      .filter((provider) => provider.length > 0);

    // The seller's own health check says this provider cannot serve it right now.
    const isFailing = (provider: string): boolean => requestedService !== null
      && isServiceHealthFailing(providerServiceHealthFor(peer.providerServiceHealth, provider, requestedService));
    // Providers pricing the service itself come first, then those that list it
    // at their default price. With neither, any provider may serve it.
    const pricesService = (provider: string): boolean =>
      requestedService !== null && Boolean(peer.providerPricing?.[provider]?.services?.[requestedService]);
    const listsService = (provider: string): boolean => requestedService !== null && [
      peer.providerServiceApiProtocols, peer.providerServiceCategories, peer.providerServiceCapabilities,
      peer.providerServiceUnitBillingModels, peer.providerServiceHealth,
    ].some((matrix) => Boolean(matrix?.[provider]?.services?.[requestedService]));
    const ordered = [
      ...availableProviders.filter(pricesService),
      ...availableProviders.filter((provider) => !pricesService(provider) && listsService(provider)),
    ];
    const listed = ordered.length > 0 ? ordered : availableProviders;
    // A native video request can only go through a provider serving its protocol.
    const servesProtocol = (provider: string): boolean => automatic?.protocol !== undefined && requestedService !== null
      && Boolean(peer.providerServiceApiProtocols?.[provider]?.services?.[requestedService]?.includes(automatic.protocol));
    const candidates = listed.some(servesProtocol) ? listed.filter(servesProtocol) : listed;
    const healthy = candidates.find((provider) => !isFailing(provider));
    if (healthy) return healthy;
    return automatic ? null : candidates[0] ?? null;
  }

  private _resolvePeerOfferPrice(
    peer: PeerInfo,
    provider: string,
    service: string | null,
  ): OfferTokenPricing | null {
    const providerPricing = peer.providerPricing?.[provider];

    if (service) {
      const serviceSpecific = providerPricing?.services?.[service];
      if (serviceSpecific) {
        return this._isValidOffer(serviceSpecific) ? serviceSpecific : null;
      }
    }

    const providerDefaults = providerPricing?.defaults;
    if (providerDefaults) {
      return this._isValidOffer(providerDefaults) ? providerDefaults : null;
    }

    if (
      this._isFiniteNonNegative(peer.defaultInputUsdPerMillion) &&
      this._isFiniteNonNegative(peer.defaultOutputUsdPerMillion)
    ) {
      return {
        inputUsdPerMillion: peer.defaultInputUsdPerMillion,
        outputUsdPerMillion: peer.defaultOutputUsdPerMillion,
        ...(this._isFiniteNonNegative(peer.defaultCachedInputUsdPerMillion)
          ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion }
          : {}),
      };
    }

    return null;
  }

  private _resolveBuyerMaxPrice(provider: string, service: string | null): TokenPricingUsdPerMillion {
    const providerPricing = this._maxPricing.providers?.[provider];

    if (service) {
      const serviceOverride = providerPricing?.services?.[service];
      if (serviceOverride && this._isValidBuyerMaxPrice(serviceOverride)) {
        return serviceOverride;
      }
    }

    const providerDefaults = providerPricing?.defaults;
    if (providerDefaults && this._isValidBuyerMaxPrice(providerDefaults)) {
      return providerDefaults;
    }

    return this._maxPricing.defaults;
  }

  private _isFiniteNonNegative(value: number | undefined): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }

  /** Every price of every level finite and >= 0, and no level's cached price above its input price. */
  private _isValidOffer(offer: OfferTokenPricing): boolean {
    if (!this._isValidLevel(offer)) return false;
    const tiers = offer.contextTiers as unknown;
    if (tiers === undefined) return true;
    if (!Array.isArray(tiers)) return false;
    return tiers.every((tier: unknown) => isTierObject(tier) && this._isValidLevel(tier));
  }

  private _isValidLevel(level: TokenPricingUsdPerMillion & { cacheWriteUsdPerMillion?: number }): boolean {
    return (
      this._isValidBuyerMaxPrice(level) &&
      (
        level.cachedInputUsdPerMillion === undefined ||
        level.cachedInputUsdPerMillion <= level.inputUsdPerMillion
      ) &&
      (
        level.cacheWriteUsdPerMillion === undefined ||
        this._isFiniteNonNegative(level.cacheWriteUsdPerMillion)
      )
    );
  }

  private _isValidBuyerMaxPrice(pricing: TokenPricingUsdPerMillion): boolean {
    return (
      this._isFiniteNonNegative(pricing.inputUsdPerMillion) &&
      this._isFiniteNonNegative(pricing.outputUsdPerMillion) &&
      (
        pricing.cachedInputUsdPerMillion === undefined ||
        this._isFiniteNonNegative(pricing.cachedInputUsdPerMillion)
      )
    );
  }

  /**
   * Which of the offer's prices exceeds the buyer's cap, or null when none does. Every level
   * counts, long-context tiers included; a cache-write price is capped at
   * `DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE` times the input cap.
   */
  private _maxPriceRejection(offer: OfferTokenPricing, max: TokenPricingUsdPerMillion): string | null {
    const prices = maxLevelPricesLocal(offer);
    const maxCachedInput = max.cachedInputUsdPerMillion ?? max.inputUsdPerMillion;
    const maxCacheWrite = DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE * max.inputUsdPerMillion;
    if (prices.input > max.inputUsdPerMillion) {
      return `input price ${formatUsd(prices.input)} over buyer cap ${formatUsd(max.inputUsdPerMillion)}`;
    }
    if (prices.output > max.outputUsdPerMillion) {
      return `output price ${formatUsd(prices.output)} over buyer cap ${formatUsd(max.outputUsdPerMillion)}`;
    }
    if (prices.cached != null && prices.cached > maxCachedInput) {
      return `cached input price ${formatUsd(prices.cached)} over buyer cap ${formatUsd(maxCachedInput)}`;
    }
    if (prices.cacheWrite != null && prices.cacheWrite > maxCacheWrite) {
      return `cache write price ${formatUsd(prices.cacheWrite)} over buyer cap ${formatUsd(maxCacheWrite)} (${DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE}× input cap)`;
    }
    return null;
  }
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`;
  return `$${Math.round(value * 10_000) / 10_000}`;
}
