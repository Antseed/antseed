import * as antseedNode from '@antseed/node';
import {
  detectRequestServiceApiProtocol,
  isNativeVideoProtocol,
  isServiceHealthFailing,
  providerServiceHealthFor,
  normalizedModelReputationScore,
  requestBodyFields,
  type Router,
  type PeerInfo,
  type SerializedHttpRequest,
  type ServiceApiProtocol,
} from '@antseed/node';
import {
  scoreCandidates,
  PeerMetricsTracker,
  withListedProviderNames,
  type TokenPricingUsdPerMillion,
  type ScoringWeights,
} from '@antseed/router-core';

/** Missing on a CLI older than this plugin: importing them by name would keep the plugin from loading there. */
const requestSentBilling: typeof antseedNode.requestSentBilling | undefined = antseedNode.requestSentBilling;
const nativeVideoRoute: typeof antseedNode.nativeVideoRoute | undefined = antseedNode.nativeVideoRoute;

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

    for (const listed of peers) {
      const peer = withListedProviderNames(listed);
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

      if (this._capRejection(req, peer, provider, requestedService, offer) !== null) {
        continue;
      }

      candidates.push({ peer: listed, provider, offer });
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
  private _pricingRejection(req: SerializedHttpRequest, listed: PeerInfo): string | null {
    // A video's price was accepted when it was created. Its seller may offer it at another price by now, or no more.
    if (nativeVideoRoute?.(req)?.action === 'retrieve') return null;
    const peer = withListedProviderNames(listed);
    const requestedService = this._extractRequestedService(req);
    // A request naming its provider is priced through that provider.
    const provider = this._namedProvider(req, peer) ?? this._selectProviderForPeer(peer, requestedService);
    if (!provider) return 'no provider for this model';
    const offer = this._resolvePeerOfferPrice(peer, provider, requestedService);
    if (!offer) return 'no valid price advertised';
    return this._capRejection(req, peer, provider, requestedService, offer);
  }

  private _namedProvider(req: SerializedHttpRequest, peer: PeerInfo): string | null {
    const named = Object.entries(req.headers).find(([name]) => name.toLowerCase() === 'x-antseed-provider')?.[1]?.trim().toLowerCase();
    if (!named) return null;
    return peer.providers.map((provider) => provider.trim()).find((provider) => provider.toLowerCase() === named) ?? null;
  }

  private _effectiveReputation(p: PeerInfo): number {
    return normalizedModelReputationScore(p) ?? 0;
  }

  /** The service the buyer pays for, read from the body as its billing reads it. */
  private _extractRequestedService(req: SerializedHttpRequest): string | null {
    const fields = requestBodyFields(req);
    const protocol = detectRequestServiceApiProtocol(req);
    // A native video create is billed by its `model` alone.
    const service = protocol && isNativeVideoProtocol(protocol) ? fields?.['model'] : fields?.['service'] ?? fields?.['model'];
    return typeof service === 'string' && service.trim().length > 0 ? service.trim() : null;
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
  ): TokenPricingUsdPerMillion | null {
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
    // Sellers may announce a provider in another letter case than the buyer's caps name it, so every spelling counts.
    const key = provider.toLowerCase();
    const caps = Object.entries(this._maxPricing.providers ?? {})
      .filter(([name]) => name.toLowerCase() === key)
      .map(([, { services, defaults }]) => {
        const forService = service !== null && services && Object.hasOwn(services, service) ? services[service] : undefined;
        return forService && this._isValidBuyerMaxPrice(forService) ? forService : defaults;
      });
    return this._strictestCap(caps) ?? this._maxPricing.defaults;
  }

  /** The lowest of each price among the valid caps, or null without one. */
  private _strictestCap(caps: Array<TokenPricingUsdPerMillion | undefined>): TokenPricingUsdPerMillion | null {
    const valid = caps.filter((cap): cap is TokenPricingUsdPerMillion => cap !== undefined && this._isValidBuyerMaxPrice(cap));
    if (valid.length === 0) return null;
    return {
      inputUsdPerMillion: Math.min(...valid.map((cap) => cap.inputUsdPerMillion)),
      outputUsdPerMillion: Math.min(...valid.map((cap) => cap.outputUsdPerMillion)),
      cachedInputUsdPerMillion: Math.min(...valid.map((cap) => cap.cachedInputUsdPerMillion ?? cap.inputUsdPerMillion)),
    };
  }

  private _isFiniteNonNegative(value: number | undefined): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  }

  private _isValidOffer(offer: TokenPricingUsdPerMillion): boolean {
    return (
      this._isValidBuyerMaxPrice(offer) &&
      (
        offer.cachedInputUsdPerMillion === undefined ||
        offer.cachedInputUsdPerMillion <= offer.inputUsdPerMillion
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
   * Why the cap rejects a request. The price the buyer is billed at is held to the caps of the provider
   * and service it is billed under. The offer of the provider chosen here counts too, unless another one
   * is billed: when the chosen one only describes the service, the provider that offers it is.
   */
  private _capRejection(
    req: SerializedHttpRequest,
    peer: PeerInfo,
    provider: string,
    service: string | null,
    offer: TokenPricingUsdPerMillion,
  ): string | null {
    const billed = requestSentBilling?.(peer, req);
    const billedProviders = billed && billed.providers.length > 0 ? billed.providers : [provider];
    if (billedProviders.includes(provider)) {
      const rejection = this._maxPriceRejection(offer, this._resolveBuyerMaxPrice(provider, service));
      if (rejection) return rejection;
    }
    if (!billed) return null;
    for (const name of billedProviders) {
      const rejection = this._maxPriceRejection(billed.tokenPricing, this._resolveBuyerMaxPrice(name, billed.service ?? service));
      if (rejection) return rejection;
    }
    return null;
  }

  /** Which of the offer's prices exceeds the buyer's cap, or null when none does. */
  private _maxPriceRejection(offer: TokenPricingUsdPerMillion, max: TokenPricingUsdPerMillion): string | null {
    const maxCachedInput = max.cachedInputUsdPerMillion ?? max.inputUsdPerMillion;
    if (offer.inputUsdPerMillion > max.inputUsdPerMillion) {
      return `input price ${formatUsd(offer.inputUsdPerMillion)} over buyer cap ${formatUsd(max.inputUsdPerMillion)}`;
    }
    if (offer.outputUsdPerMillion > max.outputUsdPerMillion) {
      return `output price ${formatUsd(offer.outputUsdPerMillion)} over buyer cap ${formatUsd(max.outputUsdPerMillion)}`;
    }
    // Without a price of its own, cached input is billed at the input price.
    const cachedInput = offer.cachedInputUsdPerMillion ?? offer.inputUsdPerMillion;
    if (cachedInput > maxCachedInput) {
      return `cached input price ${formatUsd(cachedInput)} over buyer cap ${formatUsd(maxCachedInput)}`;
    }
    return null;
  }
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`;
  return `$${Math.round(value * 10_000) / 10_000}`;
}
