import * as antseedNode from '@antseed/node';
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

/**
 * Data services, read through the namespace so this router still loads with an `@antseed/node`
 * from before them (its peer range allows one): there every request routes as before, and none
 * is a data call.
 */
const nodeDataServices = antseedNode as Partial<Pick<typeof antseedNode,
  'dataServiceRoute' | 'isDataServiceProtocol' | 'isDataOnlyService' | 'dataServiceUsdPerRequest'>>;

function dataServiceRoute(req: SerializedHttpRequest): { service: string } | null {
  return nodeDataServices.dataServiceRoute?.(req) ?? null;
}

function isDataServiceProtocol(protocol: ServiceApiProtocol | undefined): protocol is antseedNode.DataServiceProtocol {
  return protocol !== undefined && (nodeDataServices.isDataServiceProtocol?.(protocol) ?? false);
}

/** Video and data requests are priced through a provider serving their own protocol. */
function routeProtocolOf(req: SerializedHttpRequest): ServiceApiProtocol | undefined {
  const requestProtocol = detectRequestServiceApiProtocol(req);
  return requestProtocol && (isNativeVideoProtocol(requestProtocol) || isDataServiceProtocol(requestProtocol)) ? requestProtocol : undefined;
}

/**
 * The protocols `provider` announces for `service`: only an entry the peer's metadata holds itself,
 * never one an object inherits (a service named `constructor`), and only a list.
 */
function announcedProtocols(peer: PeerInfo, provider: string, service: string): readonly string[] | undefined {
  const byProvider = peer.providerServiceApiProtocols;
  if (!byProvider || !Object.hasOwn(byProvider, provider)) return undefined;
  const services = byProvider[provider]?.services;
  if (!services || !Object.hasOwn(services, service)) return undefined;
  const protocols: unknown = services[service];
  return Array.isArray(protocols) ? protocols : undefined;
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
    // A native video or data request reaches only upstreams serving its protocol, so that route's health counts.
    const routeProtocol = routeProtocolOf(req);

    const candidates: {
      peer: PeerInfo;
      provider: string;
      offer: TokenPricingUsdPerMillion;
      /** A data call's USD per request, which it is ranked by. */
      usdPerRequest?: number;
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

      // Provider availability filter (automatic selection skips failing services). A data call
      // naming its provider goes only through that provider, as the seller serves it.
      const provider = isDataServiceProtocol(routeProtocol)
        ? this._dataProviderForPeer(req, peer, requestedService, routeProtocol, true)
        : this._selectProviderForPeer(peer, requestedService, { protocol: routeProtocol, automatic: true });
      if (!provider) {
        continue;
      }

      // Pricing filter: a data call is scored by its price per call, the only price it pays, and
      // charges no tokens. The caps are per million tokens: they do not judge a data call.
      if (isDataServiceProtocol(routeProtocol)) {
        const usdPerRequest = this._dataCallPrice(peer, provider, requestedService);
        if (usdPerRequest === null) {
          continue;
        }
        candidates.push({ peer, provider, offer: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, usdPerRequest });
        continue;
      }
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
      ...(c.usdPerRequest !== undefined ? { priceForScoring: c.usdPerRequest } : {}),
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
    const routeProtocol = routeProtocolOf(req);
    // A request naming its provider is priced through that provider; a data call only when that
    // provider serves it on its protocol, since the seller does not send it to another.
    // A provider offering the name only as a data service never prices a call of another protocol.
    const named = this._namedProvider(req, peer);
    const provider = isDataServiceProtocol(routeProtocol)
      ? this._dataProviderForPeer(req, peer, requestedService, routeProtocol, false)
      : (named !== null && !this._servesOnlyData(peer, named, requestedService) ? named : null)
        ?? this._selectProviderForPeer(peer, requestedService, { protocol: routeProtocol });
    if (!provider) return 'no provider for this model';
    // A data call is priced per request and never charges tokens, so the buyer's caps, which are
    // per million tokens, do not judge it (docs/protocol/data-services.md, Limits).
    if (isDataServiceProtocol(routeProtocol)) return null;
    const offer = this._resolvePeerOfferPrice(peer, provider, requestedService);
    if (!offer) return 'no valid price advertised';
    return this._maxPriceRejection(offer, this._resolveBuyerMaxPrice(provider, requestedService));
  }

  /** The provider a request names, lowercased, or null when it names none. */
  private _requestedProviderName(req: SerializedHttpRequest): string | null {
    return Object.entries(req.headers).find(([name]) => name.toLowerCase() === 'x-antseed-provider')?.[1]?.trim().toLowerCase() || null;
  }

  private _namedProvider(req: SerializedHttpRequest, peer: PeerInfo): string | null {
    const named = this._requestedProviderName(req);
    if (!named) return null;
    return peer.providers.map((provider) => provider.trim()).find((provider) => provider.toLowerCase() === named) ?? null;
  }

  /**
   * The provider a data call goes through on this peer. A call that names one goes through it only
   * when the peer announces it and it serves the service on the data protocol: never through
   * another, which may be another API or account. A call that names none goes through the one the
   * seller picks: its first provider serving the service on that protocol whose health check is not
   * failing, so it is priced as it will be served. `automatic` skips the peer when the provider a call
   * names, or every provider, reports the service failing; a pinned call still reaches it.
   */
  private _dataProviderForPeer(
    req: SerializedHttpRequest,
    peer: PeerInfo,
    requestedService: string | null,
    protocol: ServiceApiProtocol,
    automatic: boolean,
  ): string | null {
    if (requestedService === null) return null;
    const serves = (provider: string): boolean =>
      announcedProtocols(peer, provider, requestedService)?.includes(protocol) === true;
    const failing = (provider: string): boolean =>
      isServiceHealthFailing(providerServiceHealthFor(peer.providerServiceHealth, provider, requestedService));
    if (this._requestedProviderName(req) !== null) {
      const named = this._namedProvider(req, peer);
      if (named === null || !serves(named)) return null;
      return automatic && failing(named) ? null : named;
    }
    const serving = peer.providers.map((provider) => provider.trim()).filter(serves);
    const healthy = serving.find((provider) => !failing(provider));
    return healthy ?? (automatic ? null : serving[0] ?? null);
  }

  /**
   * Whether `provider` offers `service` only as a data service: its announced protocols for it are
   * all data protocols. A provider announcing none for it is not.
   */
  private _servesOnlyData(peer: PeerInfo, provider: string, service: string | null): boolean {
    const protocols = service === null ? undefined : announcedProtocols(peer, provider, service);
    return nodeDataServices.isDataOnlyService?.(protocols) ?? false;
  }

  private _effectiveReputation(p: PeerInfo): number {
    return normalizedModelReputationScore(p) ?? 0;
  }

  private _extractRequestedService(req: SerializedHttpRequest): string | null {
    // A data service is named in the path; a `model` field in its body is the operation's own.
    const dataRoute = dataServiceRoute(req);
    if (dataRoute) return dataRoute.service;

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
    options?: { protocol?: ServiceApiProtocol; automatic?: boolean },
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
    // A provider offering the name only as a data service cannot take this request: a data call
    // goes through `_dataProviderForPeer`, never here.
    const listed = (ordered.length > 0 ? ordered : availableProviders)
      .filter((provider) => !this._servesOnlyData(peer, provider, requestedService));
    // A native video request prefers a provider serving its protocol.
    const protocol = options?.protocol;
    const servesProtocol = (provider: string): boolean => protocol !== undefined && requestedService !== null
      && Boolean(peer.providerServiceApiProtocols?.[provider]?.services?.[requestedService]?.includes(protocol));
    const candidates = listed.some(servesProtocol) ? listed.filter(servesProtocol) : listed;
    const healthy = candidates.find((provider) => !isFailing(provider));
    if (healthy) return healthy;
    // Automatic routing skips a service every matching provider reports failing; a pinned request
    // (a policy check) still goes to its seller.
    return options?.automatic ? null : candidates[0] ?? null;
  }

  /** A data service's price per call (USD per request), or null without a valid price. */
  private _dataCallPrice(peer: PeerInfo, provider: string, service: string | null): number | null {
    const model = service ? peer.providerServiceUnitBillingModels?.[provider]?.services?.[service]?.['http-402'] : undefined;
    return nodeDataServices.dataServiceUsdPerRequest?.(model) ?? null;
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

  /** Which of the offer's prices exceeds the buyer's cap, or null when none does. */
  private _maxPriceRejection(offer: TokenPricingUsdPerMillion, max: TokenPricingUsdPerMillion): string | null {
    const maxCachedInput = max.cachedInputUsdPerMillion ?? max.inputUsdPerMillion;
    if (offer.inputUsdPerMillion > max.inputUsdPerMillion) {
      return `input price ${formatUsd(offer.inputUsdPerMillion)} over buyer cap ${formatUsd(max.inputUsdPerMillion)}`;
    }
    if (offer.outputUsdPerMillion > max.outputUsdPerMillion) {
      return `output price ${formatUsd(offer.outputUsdPerMillion)} over buyer cap ${formatUsd(max.outputUsdPerMillion)}`;
    }
    if (offer.cachedInputUsdPerMillion != null && offer.cachedInputUsdPerMillion > maxCachedInput) {
      return `cached input price ${formatUsd(offer.cachedInputUsdPerMillion)} over buyer cap ${formatUsd(maxCachedInput)}`;
    }
    return null;
  }
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`;
  return `$${Math.round(value * 10_000) / 10_000}`;
}
