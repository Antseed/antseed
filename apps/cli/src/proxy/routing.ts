import {
  buildNetworkServiceOffers,
  isServiceHealthFailing,
  providerServiceHealthFor,
  selectLowestPricedNetworkServiceOffer,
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
  parseJsonObject,
  selectTargetProtocolForRequest,
  untranslatableRequest,
  type ServiceApiProtocol,
  type TargetProtocolSelection,
  type UntranslatableRequest,
  type UntranslatableRequestOptions,
} from './service-api-adapter.js'
import { log, normalizePeerId } from './request-utils.js'

export type PeerProtocolRoutePlan = {
  provider: string
  selection: TargetProtocolSelection | null
  serviceId: string | null
}

/** What a route is planned for, besides its protocol, model and provider. */
export type RouteRequestOptions = {
  /** A speech request's `voice`: providers that list it are preferred. */
  voice?: unknown
  /**
   * The request itself: a translated route is planned only when the request can be translated to
   * its protocol (see `untranslatableRequest`). Without it every translated route counts.
   */
  request?: SerializedHttpRequest
  /** Also plan services the seller's own health check announces as failing, as a pinned request does. */
  includeFailing?: boolean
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
): string[] {
  if (requiredParameters.length === 0) return []
  const service = requestedService?.trim()
  if (!service) return [...requiredParameters]

  const providerKey = Object.keys(peer.providerServiceCapabilities ?? {})
    .find((key) => key.toLowerCase() === provider.toLowerCase())
  const services = providerKey ? peer.providerServiceCapabilities?.[providerKey]?.services : undefined
  const serviceKey = services
    ? Object.keys(services).find((key) => isRequestedServiceMatch(key, service))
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

function isRequestedServiceMatch(advertisedService: string, requestedService: string): boolean {
  if (canonicalModelKey(advertisedService) !== canonicalModelKey(requestedService)) return false
  if (CODING_ONLY_SERVICE_ID.test(requestedService)) {
    return advertisedService.trim().toLowerCase() === requestedService.trim().toLowerCase()
  }
  return !CODING_ONLY_SERVICE_ID.test(advertisedService)
}

export function findAdvertisedServiceOffer(
  peer: PeerInfo,
  provider: string,
  requestedService: string,
  /** Also match services the seller's own health check announces as failing (pinned requests). */
  includeFailing = false,
): NetworkServiceOffer | null {
  const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
  if (CODING_ONLY_SERVICE_ID.test(requestedService)) {
    return offers[0] ?? null
  }
  return selectLowestPricedNetworkServiceOffer(offers)
}

/** Every service of `provider` on `peer` that matches the requested model, whatever its price or protocols. */
function findAdvertisedServiceOffers(
  peer: PeerInfo,
  provider: string,
  requestedService: string,
  includeFailing: boolean,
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
      && isRequestedServiceMatch(serviceId, requestedService),
  })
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
  return findMissingRequiredParameters(peer, plan.provider, plan.serviceId ?? requestedService, requiredParameters)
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
  request?: SerializedHttpRequest,
): Array<{ peerId: string; serviceId: string; health: ServiceHealth }> {
  const routes: Array<{ peerId: string; serviceId: string; health: ServiceHealth }> = []
  for (const peer of peers) {
    // Each provider's route is its own: a healthy one without the required
    // parameters must not hide a capable one that is failing.
    const providers = explicitProvider ? [explicitProvider] : [...new Set(peer.providers.map((provider) => provider.trim().toLowerCase()))]
    for (const provider of providers) {
      const plan = resolvePeerRoutePlan(peer, requestProtocol, requestedService, provider, 'lenient', { request })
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

/** Each body parsed once, however many routes are planned for it. */
const parsedRequestBodies = new WeakMap<Uint8Array, Record<string, unknown> | null>()

/** Why `request` cannot reach a seller through a translation from `from` to `to`, or null when it can. */
export function translationRefusal(
  request: SerializedHttpRequest,
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  options?: UntranslatableRequestOptions,
): UntranslatableRequest | null {
  let body = parsedRequestBodies.get(request.body)
  if (body === undefined) {
    body = parseJsonObject(request.body)
    parsedRequestBodies.set(request.body, body)
  }
  return untranslatableRequest(from, to, request, body, options)
}

function translationCheck(
  request: SerializedHttpRequest | undefined,
  requestProtocol: ServiceApiProtocol,
): ((targetProtocol: ServiceApiProtocol) => boolean) | undefined {
  if (!request) return undefined
  return (targetProtocol) => translationRefusal(request, requestProtocol, targetProtocol) === null
}

/**
 * Why a request gets no route when only a seller of its own API can serve it and the sellers that
 * could otherwise take it reach that API through a translation, or null. The answer to send then is
 * a 400 (`untranslatableRequestBody`; a 404 for a Messages thread), not "no seller serves the model".
 *
 * Null as well when a seller could take the request as it is but was left out for another reason: its
 * health check announces the model failing, or the buyer's policy, a cooldown or a required parameter
 * ruled it out. That reason is the true answer, and the caller's other answers give it.
 */
export function untranslatableRouteRefusal(
  peers: PeerInfo[],
  request: SerializedHttpRequest,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  serviceFilterMode: ServiceFilterMode,
): UntranslatableRequest | null {
  if (!requestProtocol) return null
  const takesRequest = peers.some((peer) => resolvePeerRoutePlan(
    peer, requestProtocol, requestedService, explicitProvider, serviceFilterMode, { request, includeFailing: true },
  ) !== null)
  if (takesRequest) return null
  const { candidatePeers, routePlanByPeerId } = selectCandidatePeersForRouting(
    peers, requestProtocol, requestedService, explicitProvider, serviceFilterMode,
  )
  for (const peer of candidatePeers) {
    const selection = routePlanByPeerId.get(peer.peerId)?.selection
    if (!selection?.requiresTransform) continue
    const refusal = translationRefusal(request, requestProtocol, selection.targetProtocol)
    if (refusal) return refusal
  }
  return null
}

/**
 * A Messages `thread` continue that no Messages seller can take: the thread is held by the client's
 * provider, so here it cannot be continued, which the Messages API answers with a 404 whose
 * `error.details.error_code` is `thread_not_found`. The client (the SDK thread helper does this) then
 * sends the whole conversation again as a `create`, which a translated seller can take.
 */
function isThreadNotFound(requestProtocol: ServiceApiProtocol | null, refusal: UntranslatableRequest): boolean {
  return requestProtocol === 'anthropic-messages' && refusal.param === 'thread'
}

/** The status of the answer to a request only a seller of its own API can serve: 400, or 404 for a thread. */
export function untranslatableRequestStatus(
  requestProtocol: ServiceApiProtocol | null,
  refusal: UntranslatableRequest,
): number {
  return isThreadNotFound(requestProtocol, refusal) ? 404 : 400
}

/** The answer to a request only a seller of its own API can serve, in that API's error shape. */
export function untranslatableRequestBody(
  requestProtocol: ServiceApiProtocol | null,
  refusal: UntranslatableRequest,
): Record<string, unknown> {
  if (isThreadNotFound(requestProtocol, refusal)) {
    return {
      type: 'error',
      error: { type: 'not_found_error', message: refusal.message, details: { error_code: 'thread_not_found' } },
      request_id: null,
    }
  }
  if (requestProtocol === 'anthropic-messages') {
    // `request_id` is required in the Messages error shape (`string | null`).
    return { type: 'error', error: { type: 'invalid_request_error', message: refusal.message }, request_id: null }
  }
  // The endpoint and the method are not request parameters: OpenAI's error then names none.
  const param = refusal.param === 'path' || refusal.param === 'method' ? null : refusal.param
  return { error: { type: 'invalid_request_error', code: refusal.code, message: refusal.message, param } }
}

function selectProviderByProtocol(
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  getSupportedProtocols: (provider: string) => ServiceApiProtocol[],
  canTranslateTo?: (targetProtocol: ServiceApiProtocol) => boolean,
): PeerProtocolRoutePlan | null {
  let transformedFallback: PeerProtocolRoutePlan | null = null
  for (const provider of candidates) {
    const supportedProtocols = getSupportedProtocols(provider)
    const selection = selectTargetProtocolForRequest(requestProtocol, supportedProtocols, canTranslateTo)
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

function selectAdvertisedServiceByProtocol(
  peer: PeerInfo,
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  requestedService: string,
  includeFailing: boolean,
  voice: unknown,
  canTranslateTo?: (targetProtocol: ServiceApiProtocol) => boolean,
): PeerProtocolRoutePlan | null {
  const compatible: Array<{ offer: NetworkServiceOffer; plan: PeerProtocolRoutePlan }> = []
  // Each matching service is judged on the protocols it speaks before any price is compared: a cheaper alias
  // the request cannot reach must not hide a dearer one that serves it.
  const codingOnly = CODING_ONLY_SERVICE_ID.test(requestedService)
  for (const provider of candidates) {
    const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
    for (const offer of codingOnly ? offers.slice(0, 1) : offers) {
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
      const selection = selectTargetProtocolForRequest(requestProtocol, supportedProtocols, canTranslateTo)
      if (!selection) continue
      compatible.push({
        offer,
        plan: { provider, selection, serviceId: offer.serviceId },
      })
    }
  }
  // A speech request goes to the cheapest provider that offers its voice. When
  // none does, the cheapest provider is still planned, so routing can tell the
  // caller which voices are on offer instead of claiming the model is missing.
  const voiced = voice === undefined
    ? compatible
    : compatible.filter((candidate) => !speechVoiceProblem(candidate.offer.capabilities?.speech, voice))
  const pool = voiced.length > 0 ? voiced : compatible
  const selectedOffer = selectLowestPricedNetworkServiceOffer(pool.map((candidate) => candidate.offer))
  return pool.find((candidate) => candidate.offer === selectedOffer)?.plan ?? null
}

export function resolvePeerRoutePlan(
  peer: PeerInfo,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  serviceFilterMode: ServiceFilterMode = 'strict',
  { voice, request, includeFailing: planFailing = false }: RouteRequestOptions = {},
): PeerProtocolRoutePlan | null {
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
  const healthPasses = serviceFilterMode === 'lenient' || planFailing ? [false, true] : [false]

  if (!requestProtocol) {
    if (requestedService) {
      for (const includeFailing of healthPasses) {
        for (const provider of candidates) {
          const offer = findAdvertisedServiceOffer(peer, provider, requestedService, includeFailing)
          if (offer) return { provider, selection: null, serviceId: offer.serviceId }
        }
      }
      if (serviceFilterMode === 'strict' || !candidates[0]) return null
      return { provider: candidates[0], selection: null, serviceId: null }
    }
    const provider = candidates[0]
    return provider ? { provider, selection: null, serviceId: null } : null
  }

  const canTranslateTo = translationCheck(request, requestProtocol)
  if (requestedService?.trim()) {
    for (const includeFailing of healthPasses) {
      const exactPlan = selectAdvertisedServiceByProtocol(peer, candidates, requestProtocol, requestedService, includeFailing, voice, canTranslateTo)
      if (exactPlan) return exactPlan
    }
    if (isNativeVideoProtocol(requestProtocol)) return null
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
    canTranslateTo,
  )
}

export function selectCandidatePeersForRouting(
  peers: PeerInfo[],
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  serviceFilterMode: ServiceFilterMode = 'strict',
  options: RouteRequestOptions = {},
): CandidatePeerRouteSelection {
  const routePlanByPeerId = new Map<string, PeerProtocolRoutePlan>()
  if (!requestProtocol && !explicitProvider) {
    return {
      candidatePeers: peers,
      routePlanByPeerId,
    }
  }

  const candidatePeers = peers.filter((peer) => {
    const plan = resolvePeerRoutePlan(peer, requestProtocol, requestedService, explicitProvider, serviceFilterMode, options)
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
