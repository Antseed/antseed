import {
  buildNetworkServiceOffers,
  isCatalogServiceProtocol,
  isRouteFreeByPrice,
  isServiceHealthFailing,
  narrowServiceOffer,
  providerServiceHealthFor,
  resolveImagePriceRange,
  resolveServiceProtocol,
  selectLowestPricedNetworkServiceOffer,
  serviceOfferType,
  speechVoiceProblem,
  type NetworkServiceOffer,
  type PeerInfo,
  type SerializedHttpRequest,
  type ServiceHealth,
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
import { log, normalizePeerId } from './request-utils.js'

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

export interface RoutePlanOptions {
  serviceFilterMode?: ServiceFilterMode
  /** A speech request's `voice`: providers that list it are preferred. */
  voice?: unknown
  /** Prefer a free offer within the current compatible pool; retain the ordinary fallback so downstream policy can explain the rejection. */
  preferFreeRoutes?: boolean
  /** Whether the policy's price caps and the buyer's own router allow an offer. Such offers are preferred before the cheapest is taken, with the same fallback. */
  isPreferredOffer?: (peer: PeerInfo, offer: NetworkServiceOffer, targetProtocol: ServiceApiProtocol | null) => boolean
  /**
   * For a plan without a protocol, as a route preview makes: an offer with the type and prices it would be used at.
   * The cheapest preferred provider is then planned, one for chat before others, instead of the first announced.
   */
  offerAsUsed?: (peer: PeerInfo, offer: NetworkServiceOffer) => NetworkServiceOffer
  /**
   * What a speech or video request costs at an offer; undefined over an API billed otherwise. One seller's offers are
   * compared by it, since these have no other price.
   */
  unitQuote?: (peer: PeerInfo, offer: NetworkServiceOffer, targetProtocol: ServiceApiProtocol | null) => UnitQuote | undefined
  /** Required request parameters (e.g. `image` for edits): offers supporting all of them are preferred before free/price tie-breaking. */
  requiredParameters?: readonly string[]
  /** Plan only the named service and provider while the peer announces them, never another name of the same model: a paid router's pick was allowed as named. */
  exactServiceOnly?: boolean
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

function findAdvertisedServiceOffers(
  peer: PeerInfo,
  provider: string,
  requestedService: string,
  includeFailing = false,
  exactServiceOnly = false,
): NetworkServiceOffer[] {
  const requestedKey = canonicalModelKey(requestedService)
  if (!requestedKey) return []
  const wantedProvider = provider.toLowerCase()
  // Only the matching services are built: a seller announces hundreds, and
  // route planning asks for one of them per seller, per model.
  return buildNetworkServiceOffers([peer], {
    includeFailing,
    modelKey: requestedKey,
    only: (offerProvider, serviceId) => offerProvider.toLowerCase() === wantedProvider
      && (exactServiceOnly ? serviceId === requestedService : isRequestedServiceMatch(serviceId, requestedService)),
  })
}

/**
 * What a speech or video request costs in USD: 0 when free, null when the offer's prices don't cover it. `ruledOut` when
 * the video options its seller announces don't include what the request asks for. Another offer that takes the request
 * then goes first. Without one they compare by price, since the seller may take it all the same.
 */
export type UnitQuote = { usd: number | null; ruledOut?: boolean }

/** The candidates that cost the least per unit, of those not ruled out if any has a price; all of them when none has one. */
function cheapestPerUnit<T>(candidates: T[], unitQuote: (candidate: T) => UnitQuote | undefined): T[] {
  if (candidates.length < 2) return candidates
  const quotes = candidates.map(unitQuote)
  const isTaken = quotes.some((quote) => quote && quote.usd !== null && !quote.ruledOut)
  const prices = quotes.map((quote) => (isTaken && quote?.ruledOut ? null : quote?.usd) ?? Number.POSITIVE_INFINITY)
  const least = Math.min(...prices)
  return candidates.filter((_candidate, index) => prices[index] === least)
}

function pickAdvertisedServiceOffer(
  requestedService: string,
  offers: NetworkServiceOffer[],
): NetworkServiceOffer | null {
  if (CODING_ONLY_SERVICE_ID.test(requestedService)) {
    return offers[0] ?? null
  }
  return selectLowestPricedNetworkServiceOffer(offers)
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
 * route planning, without expanding to other canonical aliases. Names that
 * differ only by case have their own prices: the one spelled the same wins.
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
      && advertisedService.trim().toLowerCase() === wantedService,
  })
  return offers.find((offer) => offer.serviceId === serviceId) ?? offers[0] ?? null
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

/** The ways a chat request can arrive, whichever the seller speaks natively. */
export const CHAT_REQUEST_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages']

/**
 * An offer with the type and prices a request sent to `target` has, when that is a chat API: one announced first over
 * another API, such as speech or images, carries the type and prices of that one. A model that answers chat in text,
 * and may also make images, is a text model there, billed by its tokens. Unchanged for any other target.
 */
export function offerForChat(peer: PeerInfo, offer: NetworkServiceOffer, target: ServiceApiProtocol | null | undefined): NetworkServiceOffer {
  const isChat = (protocol: ServiceApiProtocol) => CHAT_REQUEST_PROTOCOLS.includes(protocol)
  if (!target || !isChat(target) || offer.type === 'text') return offer
  const chat = offerRequestProtocols(offer).filter(isChat)
  if (chat.length === 0) return offer
  const narrowed = narrowServiceOffer(peer, offer, chat)
  const outputs = narrowed.capabilities?.outputs
  if (!Array.isArray(outputs) || !outputs.includes('text')) return narrowed
  return { ...narrowed, type: 'text', capabilities: { ...narrowed.capabilities, outputs: outputs.filter((output) => output !== 'image') } }
}

/** An offer with the type and prices it has for a request sent to `target`, whichever API it is announced as first. */
export function offerAsUsed(peer: PeerInfo, offer: NetworkServiceOffer, target: ServiceApiProtocol | null | undefined): NetworkServiceOffer {
  if (!target || CHAT_REQUEST_PROTOCOLS.includes(target)) return offerForChat(peer, offer, target)
  return target === offer.protocol || !offerRequestProtocols(offer).includes(target) ? offer : narrowServiceOffer(peer, offer, [target])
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
  const filteredUnitModels = unitPriced && unitBillingModels
    ? Object.fromEntries(Object.entries(unitBillingModels).filter(([proto]) => freeProtocols.includes(proto)))
    : undefined
  return {
    ...rest,
    protocol,
    protocols: freeProtocols,
    type,
    ...resolveImagePriceRange(Object.fromEntries(Object.entries(billingByProtocol ?? {}).filter(([proto]) => freeProtocols.includes(proto)))),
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

/** The protocols an offer can be requested through, in the seller's order: not those of routers, nor legacy completions. */
export function offerRequestProtocols(offer: Pick<NetworkServiceOffer, 'protocol' | 'protocols'>): ServiceApiProtocol[] {
  if (offer.protocols.length === 0) return offer.protocol ? [offer.protocol] : []
  return offer.protocols.filter(isCatalogServiceProtocol)
}

function selectAdvertisedServiceByProtocol(
  peer: PeerInfo,
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  requestedService: string,
  options: Required<Pick<RoutePlanOptions, 'requiredParameters' | 'exactServiceOnly'>> & Pick<RoutePlanOptions, 'unitQuote'> & {
    includeFailing: boolean
    voice: unknown
    isPreferredByPrice: (offer: NetworkServiceOffer, targetProtocol: ServiceApiProtocol | null) => boolean
  },
): PeerProtocolRoutePlan | null {
  const { includeFailing, voice, isPreferredByPrice, unitQuote, requiredParameters, exactServiceOnly } = options
  const compatible: Array<{ offer: NetworkServiceOffer; plan: CompatiblePlan }> = []
  for (const provider of candidates) {
    const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing, exactServiceOnly)
    for (const offer of offers) {
      const selection = selectTargetProtocolForRequest(requestProtocol, offerRequestProtocols(offer))
      if (!selection) continue
      compatible.push({
        offer: offerAsUsed(peer, offer, selection.targetProtocol),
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
  if (pool.length > 1) {
    const preferred = pool.filter((candidate) => isPreferredByPrice(candidate.offer, candidate.plan.selection.targetProtocol))
    if (preferred.length > 0) pool = preferred
  }
  if (unitQuote) pool = cheapestPerUnit(pool, ({ offer, plan }) => unitQuote(peer, offer, plan.selection.targetProtocol))
  const selectedOffer = selectLowestPricedNetworkServiceOffer(pool.map((candidate) => candidate.offer))
  return pool.find((candidate) => candidate.offer === selectedOffer)?.plan ?? null
}

export function resolvePeerRoutePlan(
  peer: PeerInfo,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  options: RoutePlanOptions = {},
): PeerProtocolRoutePlan | null {
  const { serviceFilterMode = 'strict', voice, preferFreeRoutes = false, isPreferredOffer, offerAsUsed, unitQuote, requiredParameters = [], exactServiceOnly = false } = options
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
  if (explicitProvider && !named && (serviceFilterMode !== 'lenient' || exactServiceOnly)) {
    return null
  }

  const candidates = named ? [explicitProvider] : providers
  // Automatic routing skips services the seller's own health check announces
  // as failing. A pinned request (lenient) prefers a healthy provider and
  // otherwise still reaches the seller, which explains the failure if the
  // upstream is still down.
  const healthPasses = serviceFilterMode === 'lenient' ? [false, true] : [false]
  // Applied before ranking: a paid provider or alias of the same seller must not
  // tie-break ahead of a free one, nor a cheaper offer over a cap hide one within them all.
  const isPreferredByPrice = (offer: NetworkServiceOffer, targetProtocol: ServiceApiProtocol | null): boolean =>
    (!preferFreeRoutes || isOfferFreeByPrice(peer, offer, targetProtocol))
    && (!isPreferredOffer || isPreferredOffer(peer, offer, targetProtocol))

  if (!requestProtocol) {
    if (requestedService) {
      for (const includeFailing of healthPasses) {
        let fallback: PeerProtocolRoutePlan | null = null
        let capableFallback: PeerProtocolRoutePlan | null = null
        const comparable: Array<{ announced: NetworkServiceOffer; offer: NetworkServiceOffer; plan: PeerProtocolRoutePlan }> = []
        for (const provider of candidates) {
          const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing, exactServiceOnly)
          if (offers.length === 0) continue
          const capable = requiredParameters.length > 0
            ? offers.filter((offer) => findMissingRequiredParameters(peer, provider, offer.serviceId, requiredParameters, true).length === 0)
            : offers
          const activePool = capable.length > 0 ? capable : offers
          const isCapable = capable.length > 0
          const preferred = activePool.filter((offer) => isPreferredByPrice(offer, null))
          const chosen = pickAdvertisedServiceOffer(requestedService, preferred.length > 0 ? preferred : activePool)
          if (!chosen) continue
          const plan: PeerProtocolRoutePlan = { provider, selection: null, serviceId: chosen.serviceId }
          if (isCapable && preferred.length > 0) {
            if (!offerAsUsed) return plan
            for (const offer of preferred) comparable.push({ announced: offer, offer: offerAsUsed(peer, offer), plan: { ...plan, serviceId: offer.serviceId } })
          }
          if (isCapable && !capableFallback) capableFallback = plan
          if (!fallback) fallback = plan
        }
        if (comparable.length > 0) {
          const type = comparable.some(({ offer }) => offer.type === 'text') ? 'text' : comparable[0]?.offer.type
          const alike = comparable.filter(({ offer }) => offer.type === type)
          const priced = unitQuote ? cheapestPerUnit(alike, ({ announced, offer }) => unitQuote(peer, announced, offer.protocol)) : alike
          const cheapest = selectLowestPricedNetworkServiceOffer(priced.map(({ offer }) => offer))
          const found = comparable.find(({ offer }) => offer === cheapest)
          if (found) return found.plan
        }
        if (capableFallback) return capableFallback
        if (fallback) return fallback
      }
      if (serviceFilterMode === 'strict' || exactServiceOnly || !candidates[0]) return null
      return { provider: candidates[0], selection: null, serviceId: null }
    }
    const provider = candidates[0]
    return provider ? { provider, selection: null, serviceId: null } : null
  }

  if (requestedService?.trim()) {
    for (const includeFailing of healthPasses) {
      const exactPlan = selectAdvertisedServiceByProtocol(peer, candidates, requestProtocol, requestedService, {
        includeFailing,
        voice,
        isPreferredByPrice,
        unitQuote,
        requiredParameters,
        exactServiceOnly,
      })
      if (exactPlan) return exactPlan
    }
    if (exactServiceOnly || isNativeVideoProtocol(requestProtocol)) return null
    // Failing offers count here too: a model the peer announces as failing
    // must not slip through the protocol-only fallback below.
    const hasAdvertisedCanonicalOffer = candidates.some(
      (provider) => findAdvertisedServiceOffer(peer, provider, requestedService, true) !== null,
    )
    if (hasAdvertisedCanonicalOffer) return null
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
