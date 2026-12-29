import {
  buildNetworkServiceOffers,
  compareNetworkServiceOfferPrice,
  isRouteFreeByPrice,
  isServiceHealthFailing,
  namedProviderFor,
  providerServiceHealthFor,
  resolveServiceProtocol,
  serviceOfferType,
  speechVoiceProblem,
  type NetworkServiceOffer,
  type PeerInfo,
  type SerializedHttpRequest,
  type ServiceHealth,
  type TokenPricingUsdPerMillion,
  requestBodyService,
} from '@antseed/node'
import { canonicalModelKey } from '@antseed/node/model-identity'
import {
  extractRequestBodyFields,
  inferProviderDefaultServiceApiProtocols,
  isNativeVideoProtocol,
  selectTargetProtocolForRequest,
  type ServiceApiProtocol,
  type TargetProtocolSelection,
} from './service-api-adapter.js'
import { comparedPricing, hasTokenPrices, highestTokenPrices, type requestPricer } from './offer-pricing.js'
import { log, normalizePeerId, withProviderHeader } from './request-utils.js'

export type PeerProtocolRoutePlan = {
  provider: string
  selection: TargetProtocolSelection | null
  serviceId: string | null
  /** The input types announced for exactly this service: another provider's or service's name may differ only by case. */
  inputs?: string[]
}

export type CandidatePeerRouteSelection = {
  candidatePeers: PeerInfo[]
  routePlanByPeerId: Map<string, PeerProtocolRoutePlan>
}

export const REQUIRED_PARAMETERS_HEADER = 'x-antseed-required-parameters'
const REQUIRED_PARAMETER_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/
const MAX_REQUIRED_PARAMETERS = 16

/**
 * Parse an internal buyer routing constraint. An empty array means no
 * constraint; null means the caller supplied a malformed header.
 */
export function parseRequiredParametersHeader(value: string | undefined): string[] | null {
  if (value === undefined || value.trim() === '') return []
  if (value.length > 1_024) return null
  const parameters = [...new Set(value.split(',').map((entry) => entry.trim().toLowerCase()))]
  if (
    parameters.length === 0
    || parameters.length > MAX_REQUIRED_PARAMETERS
    || parameters.some((parameter) => !REQUIRED_PARAMETER_PATTERN.test(parameter))
  ) {
    return null
  }
  return parameters
}

/** Required parameters are strict: missing capability metadata is unsupported. */
export function findMissingRequiredParameters(
  peer: PeerInfo,
  provider: string,
  requestedService: string | null,
  requiredParameters: readonly string[],
  exactService = false,
): string[] {
  if (requiredParameters.length === 0) return []
  const service = requestedService?.trim()
  if (!service) return [...requiredParameters]

  const providerKey = Object.keys(peer.providerServiceCapabilities ?? {})
    .find((key) => key.toLowerCase() === provider.toLowerCase())
  const services = providerKey ? peer.providerServiceCapabilities?.[providerKey]?.services : undefined
  const lowered = service.toLowerCase()
  const serviceKey = services
    ? Object.keys(services).find((key) => key.trim().toLowerCase() === lowered)
      ?? (exactService ? undefined : Object.keys(services).find((key) => isRequestedServiceMatch(key, service)))
    : undefined
  const announced = serviceKey ? services?.[serviceKey]?.supportedParameters : undefined
  if (!announced) return [...requiredParameters]

  const supported = new Set(announced.map((parameter) => parameter.trim().toLowerCase()))
  return requiredParameters.filter((parameter) => !supported.has(parameter.toLowerCase()))
}

// `strict` drops peers that don't advertise the requested service; `lenient`
// falls back to the provider's protocol set so a pinned peer still dispatches
// and surfaces the seller's real upstream error.
export type ServiceFilterMode = 'strict' | 'lenient'

/** Whether the router lists a service, at the most it can charge. */
export type RouterTakes = (serviceId: string, highestPrices: TokenPricingUsdPerMillion) => boolean

export interface RoutePlanOptions {
  serviceFilterMode?: ServiceFilterMode
  /** A speech request's `voice`: providers that list it are preferred. */
  voice?: unknown
  /** Prefer a free offer within the current compatible pool; retain the ordinary fallback so downstream policy can explain the rejection. */
  preferFreeRoutes?: boolean
  /** Required request parameters (e.g. `image` for edits): offers supporting all of them are preferred before free/price tie-breaking. */
  requiredParameters?: readonly string[]
  /** Whether the price caps take an offer: one that fits is preferred, so a cheaper-looking one over them does not hide it. */
  withinCaps?: (peer: PeerInfo, offer: NetworkServiceOffer, targetProtocol: ServiceApiProtocol | null) => boolean
  /** For a router's pick: take only a service under exactly the requested name, and only while the router still takes its price. */
  routerTakes?: RouterTakes
  /** The prices of the request being routed, so a seller's offers are compared at the context tier it reaches; without it, at their base prices. */
  pricesOf?: ReturnType<typeof requestPricer>
}

export function getExplicitProviderOverride(request: SerializedHttpRequest): string | null {
  const provider = request.headers['x-antseed-provider']?.trim().toLowerCase()
  return provider && provider.length > 0 ? provider : null
}

export function getExplicitPeerIdOverride(
  request: SerializedHttpRequest,
  sessionPinnedPeerId: string | undefined,
  requestPinnedPeerId?: string | null,
): string | null {
  // Per-request header takes priority over session pin
  const header = request.headers['x-antseed-pin-peer']?.trim()
  if (header && header.length > 0) return normalizePeerId(header) ?? header.toLowerCase()
  if (requestPinnedPeerId) return requestPinnedPeerId.toLowerCase()
  return sessionPinnedPeerId?.toLowerCase() ?? null
}

function getPeerProviderProtocols(
  peer: PeerInfo,
  provider: string,
  requestedService: string | null,
  serviceFilterMode: ServiceFilterMode = 'strict',
): ServiceApiProtocol[] {
  const normalizedRequestedService = requestedService?.trim()
  const fromMetadata = (
    peer as PeerInfo & {
      providerServiceApiProtocols?: Record<string, { services: Record<string, ServiceApiProtocol[]> }>
    }
  ).providerServiceApiProtocols?.[provider]?.services
  if (fromMetadata) {
    if (normalizedRequestedService) {
      const directMatchKey = Object.keys(fromMetadata).find(
        (key) => isRequestedServiceMatch(key, normalizedRequestedService),
      )
      if (directMatchKey && fromMetadata[directMatchKey]?.length) {
        log(
          `Service match: peer ${peer.peerId.slice(0, 8)} provider=${provider} service="${normalizedRequestedService}" `
          + `→ [${fromMetadata[directMatchKey]!.join(',')}]`,
        )
        return Array.from(new Set(fromMetadata[directMatchKey]!))
      }

      if (serviceFilterMode === 'strict' && Object.keys(fromMetadata).length > 0) {
        log(
          `Service strict-miss: peer ${peer.peerId.slice(0, 8)} provider=${provider} service="${normalizedRequestedService}" `
          + 'not in metadata; excluding from route candidates.',
        )
        return []
      }
    }

    const merged = Object.values(fromMetadata).flat()
    if (merged.length > 0) {
      if (requestedService) {
        log(
          `Service hint miss: peer ${peer.peerId.slice(0, 8)} provider=${provider} service="${requestedService}" not in metadata; falling back to provider protocol set [${Array.from(new Set(merged)).join(',')}]`,
        )
      }
      return Array.from(new Set(merged))
    }
  }

  const inferred = inferProviderDefaultServiceApiProtocols(provider)
  log(`No metadata: peer ${peer.peerId.slice(0, 8)} provider=${provider} → inferred [${inferred.join(',')}]`)
  return inferred
}

// Service ids like `...-coding-only` restrict what the seller accepts; never
// substitute them for an unrestricted request unless they were asked for by name.
const CODING_ONLY_SERVICE_ID = /(?:[-:._\s]+coding[-:._\s]+only|codingonly)$/i

export function isRequestedServiceMatch(advertisedService: string, requestedService: string): boolean {
  if (canonicalModelKey(advertisedService) !== canonicalModelKey(requestedService)) return false
  if (CODING_ONLY_SERVICE_ID.test(requestedService)) {
    return advertisedService.trim().toLowerCase() === requestedService.trim().toLowerCase()
  }
  return !CODING_ONLY_SERVICE_ID.test(advertisedService)
}

/**
 * Whether a request sent to this offer is billed at it. Of two provider names that differ only in case, the
 * buyer is billed by the first that has the service, so the other's price must pass no cap and win no ranking.
 */
export function isBilledOffer(peer: PeerInfo, { provider, serviceId }: Pick<NetworkServiceOffer, 'provider' | 'serviceId'>): boolean {
  return (namedProviderFor(peer, provider, serviceId) ?? provider) === provider
}

function findAdvertisedServiceOffers(
  peer: PeerInfo,
  provider: string,
  requestedService: string,
  includeFailing = false,
  { routerTakes, preferFreeRoutes }: RoutePlanOptions = {},
): NetworkServiceOffer[] {
  const requestedKey = canonicalModelKey(requestedService)
  if (!requestedKey) return []
  const wantedProvider = provider.toLowerCase()
  // Only the matching services are built: a seller announces hundreds, and
  // route planning asks for one of them per seller, per model.
  const offers = buildNetworkServiceOffers([peer], {
    includeFailing,
    modelKey: requestedKey,
    only: (offerProvider, serviceId) => offerProvider.toLowerCase() === wantedProvider
      && (routerTakes ? serviceId === requestedService : isRequestedServiceMatch(serviceId, requestedService))
      && isBilledOffer(peer, { provider: offerProvider, serviceId }),
  })
  if (!routerTakes) return offers
  return offers.filter((offer) => {
    // One listed by its paid speech or video shows no token prices: as in the ranking, only its free protocols count for a free-only buyer.
    const priced = hasTokenPrices(offer) || !preferFreeRoutes ? offer : narrowOfferToFreeProtocols(peer, offer)
    return priced !== null && hasTokenPrices(priced) && routerTakes(offer.serviceId, comparedPricing(highestTokenPrices(priced)))
  })
}

/** The candidate whose offer asks the least, for the request `pricesOf` prices when there is one. */
function cheapestCandidate<T extends { offer: NetworkServiceOffer; plan?: CompatiblePlan }>(candidates: T[], pricesOf: RoutePlanOptions['pricesOf']): T | null {
  const priced = candidates.map((candidate) => {
    const { offer, plan } = candidate
    const comparable = pricesOf && candidates.length > 1 && hasTokenPrices(offer)
      ? { ...offer, ...pricesOf(offer, plan?.selection.targetProtocol ?? null).compared }
      : offer
    return { candidate, comparable }
  })
  priced.sort((a, b) => compareNetworkServiceOfferPrice(a.comparable, b.comparable))
  return priced[0]?.candidate ?? null
}

function pickAdvertisedServiceOffer(
  requestedService: string,
  offers: NetworkServiceOffer[],
  pricesOf?: RoutePlanOptions['pricesOf'],
): NetworkServiceOffer | null {
  if (CODING_ONLY_SERVICE_ID.test(requestedService)) {
    return offers[0] ?? null
  }
  return cheapestCandidate(offers.map((offer) => ({ offer })), pricesOf)?.offer ?? null
}

export function findAdvertisedServiceOffer(
  peer: PeerInfo,
  provider: string,
  requestedService: string,
  /** Also match services the seller's own health check announces as failing (pinned requests). */
  includeFailing = false,
): NetworkServiceOffer | null {
  const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
  return pickAdvertisedServiceOffer(requestedService, offers)
}

/**
 * Look up the offer for one exact `(provider, serviceId)` already chosen by
 * route planning, without expanding to other canonical aliases.
 */
export function findExactAdvertisedServiceOffer(
  peer: PeerInfo,
  provider: string,
  serviceId: string,
  includeFailing = false,
): NetworkServiceOffer | null {
  const wantedProvider = provider.toLowerCase()
  const wantedService = serviceId.trim().toLowerCase()
  const modelKey = canonicalModelKey(serviceId)
  if (!wantedService || !modelKey) return null
  const offers = buildNetworkServiceOffers([peer], {
    includeFailing,
    modelKey,
    only: (offerProvider, advertisedService) => offerProvider.toLowerCase() === wantedProvider
      && advertisedService.trim().toLowerCase() === wantedService
      && isBilledOffer(peer, { provider: offerProvider, serviceId: advertisedService }),
  })
  // Two services can differ only in case: the exact one is sent and billed.
  return offers.find((offer) => offer.serviceId === serviceId) ?? offers[0] ?? null
}

/**
 * Names the plan's provider. Not when the proxy read no model (`service`), the body still names one, and
 * only another provider of the seller has it: the buyer then picks and names that one.
 */
export function withPlanProvider(request: SerializedHttpRequest, peer: PeerInfo, provider: string, service: string | null): SerializedHttpRequest {
  const model = service ? null : requestBodyService(request)
  if (!model) return withProviderHeader(request, provider)
  const has = (candidate: string): boolean => findExactAdvertisedServiceOffer(peer, candidate, model, true)?.serviceId === model
  return !has(provider) && peer.providers.some(has) ? request : withProviderHeader(request, provider)
}

/**
 * Every protocol any peer advertises the requested model under, regardless of
 * whether it fits the current request. Lets the proxy tell "nobody serves
 * this model" apart from "it is served, but not on this API".
 */
export function findAdvertisedServiceProtocols(peers: PeerInfo[], requestedService: string, includeFailing = false): string[] {
  const requestedKey = canonicalModelKey(requestedService)
  if (!requestedKey) return []
  const protocols = new Set<string>()
  for (const offer of buildNetworkServiceOffers(peers, { includeFailing })) {
    if (!isRequestedServiceMatch(offer.serviceId, requestedService)) continue
    for (const protocol of offer.protocols) protocols.add(protocol)
    if (offer.protocol) protocols.add(offer.protocol)
  }
  return [...protocols].sort()
}

/** Required parameters a route cannot take: all of them through a protocol transform. */
export function findMissingRouteParameters(
  peer: PeerInfo,
  plan: PeerProtocolRoutePlan,
  requestedService: string | null,
  requiredParameters: readonly string[],
): string[] {
  if (requiredParameters.length === 0) return []
  if (plan.selection?.requiresTransform) return [...requiredParameters]
  if (plan.serviceId) {
    return findMissingRequiredParameters(peer, plan.provider, plan.serviceId, requiredParameters, true)
  }
  return findMissingRequiredParameters(peer, plan.provider, requestedService, requiredParameters, false)
}

/**
 * Sellers that could take the request but whose own health check announces
 * the model failing. For explaining why automatic routing found no peer.
 */
export function findFailingServiceRoutes(
  peers: PeerInfo[],
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string,
  explicitProvider: string | null,
  requiredParameters: readonly string[],
): Array<{ peerId: string; serviceId: string; health: ServiceHealth }> {
  const routes: Array<{ peerId: string; serviceId: string; health: ServiceHealth }> = []
  for (const peer of peers) {
    // Each provider's route is its own: a healthy one without the required
    // parameters must not hide a capable one that is failing.
    const providers = explicitProvider ? [explicitProvider] : [...new Set(peer.providers.map((provider) => provider.trim().toLowerCase()))]
    for (const provider of providers) {
      const plan = resolvePeerRoutePlan(peer, requestProtocol, requestedService, provider, { serviceFilterMode: 'lenient' })
      if (!plan?.serviceId) continue
      const health = providerServiceHealthFor(peer.providerServiceHealth, plan.provider, plan.serviceId)
      if (!isServiceHealthFailing(health)) continue
      if (findMissingRouteParameters(peer, plan, requestedService, requiredParameters).length > 0) continue
      routes.push({ peerId: peer.peerId, serviceId: plan.serviceId, health })
      break
    }
  }
  return routes
}

/**
 * Offers for the requested model that the sellers' own health checks announce
 * as failing, for explaining why automatic routing found no peer for it.
 */
export function findFailingServiceOffers(
  peers: PeerInfo[],
  requestedService: string,
  explicitProvider: string | null = null,
): NetworkServiceOffer[] {
  if (!canonicalModelKey(requestedService)) return []
  return buildNetworkServiceOffers(peers, { includeFailing: true }).filter((offer) => (
    offer.health?.status === 'failing'
    && isRequestedServiceMatch(offer.serviceId, requestedService)
    && (!explicitProvider || offer.provider.toLowerCase() === explicitProvider)
  ))
}

function selectProviderByProtocol(
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  getSupportedProtocols: (provider: string) => ServiceApiProtocol[],
): PeerProtocolRoutePlan | null {
  let transformedFallback: PeerProtocolRoutePlan | null = null
  for (const provider of candidates) {
    const supportedProtocols = getSupportedProtocols(provider)
    const selection = selectTargetProtocolForRequest(requestProtocol, supportedProtocols)
    if (!selection) {
      continue
    }
    if (!selection.requiresTransform) {
      return { provider, selection, serviceId: null }
    }
    if (!transformedFallback) {
      transformedFallback = { provider, selection, serviceId: null }
    }
  }

  return transformedFallback
}

function offerBillingProtocols(offer: NetworkServiceOffer): string[] {
  if (offer.protocols.length > 0) return offer.protocols
  return [offer.protocol ?? 'openai-chat-completions']
}

/**
 * Mirrors `buyer-core`'s `selectBillingRoute` + `isBillingRouteFree` for an
 * offer on `targetProtocol`. Without `targetProtocol`, non-text catalog entries
 * (speech, image, video, decision) are judged on the media protocol they are
 * listed under so a free chat protocol cannot list a paid speech route.
 */
export function isOfferFreeByPrice(
  peer: PeerInfo,
  offer: NetworkServiceOffer,
  targetProtocol?: ServiceApiProtocol | null,
): boolean {
  if (targetProtocol) {
    return isRouteFreeByPrice(peer, offer.provider, offer.serviceId, targetProtocol)
  }
  if (offer.type && offer.type !== 'text' && offer.protocol) {
    return isRouteFreeByPrice(peer, offer.provider, offer.serviceId, offer.protocol)
  }
  return offerBillingProtocols(offer).some((protocol) =>
    isRouteFreeByPrice(peer, offer.provider, offer.serviceId, protocol as ServiceApiProtocol),
  )
}

/**
 * Retains only the protocols on `offer` that are free under `buyer-core`'s
 * billing predicate, updating `protocol`, `protocols`, `type`, and unit/image
 * pricing to match only the retained protocols. Returns `null` when none remain.
 */
export function narrowOfferToFreeProtocols(
  peer: PeerInfo,
  offer: NetworkServiceOffer,
  options: { excludeVideo?: boolean } = {},
): NetworkServiceOffer | null {
  const freeProtocols = offerBillingProtocols(offer).filter((proto) =>
    (!options.excludeVideo || !isNativeVideoProtocol(proto))
    && isRouteFreeByPrice(peer, offer.provider, offer.serviceId, proto as ServiceApiProtocol),
  )
  if (freeProtocols.length === 0) return null
  const protocol = resolveServiceProtocol(freeProtocols, offer.provider)
  const type = serviceOfferType(protocol, offer.capabilities)
  const unitPriced = type === 'video' || type === 'speech'
  const {
    minImageUsdPerImage: _minImg,
    maxImageUsdPerImage: _maxImg,
    unitBillingModels,
    inputUsdPerMillion,
    outputUsdPerMillion,
    cachedInputUsdPerMillion,
    ...rest
  } = offer
  const billingByProtocol = peer.providerServiceUnitBillingModels?.[offer.provider]?.services?.[offer.serviceId]
  const retainedImagePrices = freeProtocols.flatMap((proto) =>
    (billingByProtocol?.[proto as ServiceApiProtocol]?.components ?? [])
      .filter((component) => component.unit === 'output_images' && Number.isFinite(component.priceUsd) && component.priceUsd >= 0)
      .map((component) => component.priceUsd),
  )
  const filteredUnitModels = unitPriced && unitBillingModels
    ? Object.fromEntries(Object.entries(unitBillingModels).filter(([proto]) => freeProtocols.includes(proto)))
    : undefined
  return {
    ...rest,
    protocol,
    protocols: freeProtocols,
    type,
    ...(retainedImagePrices.length > 0 ? {
      minImageUsdPerImage: Math.min(...retainedImagePrices),
      maxImageUsdPerImage: Math.max(...retainedImagePrices),
    } : {}),
    ...(!unitPriced ? {
      inputUsdPerMillion: inputUsdPerMillion ?? 0,
      outputUsdPerMillion: outputUsdPerMillion ?? 0,
      cachedInputUsdPerMillion: cachedInputUsdPerMillion ?? 0,
    } : {}),
    ...(filteredUnitModels ? { unitBillingModels: filteredUnitModels } : {}),
  }
}

type CompatiblePlan = PeerProtocolRoutePlan & {
  selection: NonNullable<PeerProtocolRoutePlan['selection']>
}

function selectAdvertisedServiceByProtocol(
  peer: PeerInfo,
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  requestedService: string,
  includeFailing: boolean,
  { voice, preferFreeRoutes = false, requiredParameters = [], withinCaps, pricesOf, routerTakes }: RoutePlanOptions,
): PeerProtocolRoutePlan | null {
  const compatible: Array<{ offer: NetworkServiceOffer; plan: CompatiblePlan }> = []
  for (const provider of candidates) {
    const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing, { routerTakes, preferFreeRoutes })
    for (const offer of offers) {
      let supportedProtocols: ServiceApiProtocol[] = []
      if (offer.protocols.length > 0) {
        supportedProtocols = offer.protocols.filter((protocol): protocol is ServiceApiProtocol => (
          protocol === 'anthropic-messages'
          || protocol === 'openai-chat-completions'
          || protocol === 'openai-responses'
          || protocol === 'openai-images'
          || protocol === 'openai-audio-speech'
          || protocol === 'typesafe-systemone'
          || isNativeVideoProtocol(protocol)
        ))
      } else if (offer.protocol) {
        supportedProtocols = [offer.protocol]
      }
      const selection = selectTargetProtocolForRequest(requestProtocol, supportedProtocols)
      if (!selection) continue
      compatible.push({
        offer,
        plan: { provider, selection, serviceId: offer.serviceId, inputs: offer.capabilities?.inputs },
      })
    }
  }
  // A speech request goes to the cheapest provider that offers its voice. When
  // none does, the cheapest provider is still planned, so routing can tell the
  // caller which voices are on offer instead of claiming the model is missing.
  const voiced = voice === undefined
    ? compatible
    : compatible.filter((candidate) => !speechVoiceProblem(candidate.offer.capabilities?.speech, voice))
  let pool = voiced.length > 0 ? voiced : compatible
  if (requiredParameters.length > 0) {
    // Check required parameters before narrowing to a single free/cheapest offer
    // so an incapable free offer cannot hide a capable free offer on the same peer.
    const capable = pool.filter(
      (candidate) => findMissingRouteParameters(peer, candidate.plan, candidate.offer.serviceId, requiredParameters).length === 0,
    )
    if (capable.length > 0) pool = capable
  }
  if (withinCaps && pool.length > 1) {
    const affordable = pool.filter((candidate) => withinCaps(peer, candidate.offer, candidate.plan.selection.targetProtocol))
    if (affordable.length > 0) pool = affordable
  }
  if (preferFreeRoutes) {
    // Filter out paid offers before ranking so a paid provider or alias on the
    // same seller cannot tie-break ahead of a free one and drop the peer.
    const free = pool.filter((candidate) => isRouteFreeByPrice(
      peer,
      candidate.plan.provider,
      candidate.offer.serviceId,
      candidate.plan.selection.targetProtocol,
    ))
    if (free.length > 0) pool = free
  }
  return cheapestCandidate(pool, pricesOf)?.plan ?? null
}

export function resolvePeerRoutePlan(
  peer: PeerInfo,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  options: RoutePlanOptions = {},
): PeerProtocolRoutePlan | null {
  const { serviceFilterMode = 'strict', preferFreeRoutes = false, requiredParameters = [] } = options
  const providers = peer.providers
    .map((provider) => provider.trim().toLowerCase())
    .filter((provider) => provider.length > 0)

  if (providers.length === 0) {
    return null
  }

  const named = explicitProvider !== null && providers.includes(explicitProvider)
  // A pinned request (lenient) naming a provider its peer does not announce,
  // such as a plugin name from before sellers announced provider IDs, states
  // no preference; automatic routing skips the peer.
  if (explicitProvider && !named && serviceFilterMode !== 'lenient') {
    return null
  }

  const candidates = named ? [explicitProvider] : providers
  // Automatic routing skips services the seller's own health check announces
  // as failing. A pinned request (lenient) prefers a healthy provider and
  // otherwise still reaches the seller, which explains the failure if the
  // upstream is still down.
  const healthPasses = serviceFilterMode === 'lenient' ? [false, true] : [false]

  if (!requestProtocol) {
    if (requestedService) {
      for (const includeFailing of healthPasses) {
        let pool = candidates.flatMap((provider) =>
          findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing, options).map((offer) => ({ provider, offer })))
        const prefer = (keep: (candidate: (typeof pool)[number]) => boolean): void => {
          const kept = pool.filter(keep)
          if (kept.length > 0) pool = kept
        }
        prefer(({ provider, offer }) => findMissingRequiredParameters(peer, provider, offer.serviceId, requiredParameters, true).length === 0)
        prefer(({ offer }) => options.withinCaps?.(peer, offer, null) !== false)
        if (preferFreeRoutes) prefer(({ offer }) => isOfferFreeByPrice(peer, offer))
        // The seller's first provider that is left, at its cheapest name for the model.
        const provider = pool[0]?.provider
        const chosen = pickAdvertisedServiceOffer(requestedService, pool.filter((candidate) => candidate.provider === provider).map(({ offer }) => offer), options.pricesOf)
        if (provider && chosen) return { provider, selection: null, serviceId: chosen.serviceId }
      }
      if (serviceFilterMode === 'strict' || !candidates[0]) return null
      return { provider: candidates[0], selection: null, serviceId: null }
    }
    const provider = candidates[0]
    return provider ? { provider, selection: null, serviceId: null } : null
  }

  if (requestedService?.trim()) {
    for (const includeFailing of healthPasses) {
      const exactPlan = selectAdvertisedServiceByProtocol(
        peer,
        candidates,
        requestProtocol,
        requestedService,
        includeFailing,
        options,
      )
      if (exactPlan) return exactPlan
    }
    if (isNativeVideoProtocol(requestProtocol)) return null
    // Failing offers count here too: a model the peer announces as failing
    // must not slip through the protocol-only fallback below.
    const hasAdvertisedCanonicalOffer = candidates.some(
      (provider) => findAdvertisedServiceOffer(peer, provider, requestedService, true) !== null,
    )
    if (hasAdvertisedCanonicalOffer || options.routerTakes) return null
  }

  return selectProviderByProtocol(
    candidates,
    requestProtocol,
    (provider) => getPeerProviderProtocols(peer, provider, requestedService, serviceFilterMode),
  )
}

export function selectCandidatePeersForRouting(
  peers: PeerInfo[],
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  options: RoutePlanOptions = {},
): CandidatePeerRouteSelection {
  const routePlanByPeerId = new Map<string, PeerProtocolRoutePlan>()
  if (!requestProtocol && !explicitProvider) {
    return {
      candidatePeers: peers,
      routePlanByPeerId,
    }
  }

  const candidatePeers = peers.filter((peer) => {
    const plan = resolvePeerRoutePlan(peer, requestProtocol, requestedService, explicitProvider, options)
    if (!plan) return false
    routePlanByPeerId.set(peer.peerId, plan)
    return true
  })

  return {
    candidatePeers,
    routePlanByPeerId,
  }
}

// Protocol-core request fields that are never flagged against a peer's
// announced supportedParameters: the announced list describes optional
// extras, not the fields every request on that protocol carries.
const PROTOCOL_BASELINE_FIELDS: Partial<Record<ServiceApiProtocol, readonly string[]>> = {
  'openai-images': ['model', 'prompt', 'image', 'mask', 'n', 'stream'],
  'openai-audio-speech': ['model', 'input', 'voice'],
  'openai-chat-completions': ['model', 'messages', 'stream'],
  'openai-responses': ['model', 'input', 'stream'],
  'anthropic-messages': ['model', 'messages', 'max_tokens', 'stream'],
  'typesafe-systemone': ['model', 'state', 'questions'],
  'venice-video': ['model'],
  'fal-video': ['model'],
}

/**
 * Soft pre-flight check against the peer's announced `supportedParameters`
 * capability: returns request-body parameter names the peer did not announce
 * for the routed service. Empty when the peer announces no list (absence
 * means unknown, not unsupported) or the body is not parseable. Callers log
 * a warning — never reject — since the list is a hint, not a contract.
 */
export function findUnannouncedRequestParameters(
  peer: PeerInfo,
  provider: string,
  requestedService: string | null,
  requestProtocol: ServiceApiProtocol | null,
  request: SerializedHttpRequest,
): string[] {
  const normalizedService = requestedService?.trim().toLowerCase()
  if (!requestProtocol || !normalizedService) return []

  const providerKey = Object.keys(peer.providerServiceCapabilities ?? {})
    .find((key) => key.toLowerCase() === provider.toLowerCase())
  const services = providerKey ? peer.providerServiceCapabilities?.[providerKey]?.services : undefined
  if (!services) return []
  const serviceKey = Object.keys(services).find((key) => key.toLowerCase() === normalizedService)
  const announced = serviceKey ? services[serviceKey]?.supportedParameters : undefined
  if (!announced || announced.length === 0) return []

  const fields = extractRequestBodyFields(request.headers, request.body)
  if (!fields) return []
  const allowed = new Set<string>(
    [...announced, ...(PROTOCOL_BASELINE_FIELDS[requestProtocol] ?? [])]
      .map((parameter) => parameter.toLowerCase()),
  )
  return Object.keys(fields).filter((key) => !allowed.has(key.toLowerCase()))
}

export function pickProviderForPeer(peer: PeerInfo, request: SerializedHttpRequest): string {
  const explicit = getExplicitProviderOverride(request)
  if (explicit) {
    return explicit
  }

  if (request.path.startsWith('/v1/messages') && peer.providers.includes('anthropic')) {
    return 'anthropic'
  }

  const first = peer.providers[0]?.trim()
  if (first && first.length > 0) {
    return first.toLowerCase()
  }

  return 'unknown'
}
