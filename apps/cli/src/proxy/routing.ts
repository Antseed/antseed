import {
  buildNetworkServiceOffers,
  isRouteFreeByPrice,
  isServiceHealthFailing,
  providerServiceHealthFor,
  resolveServiceProtocol,
  selectLowestPricedNetworkServiceOffer,
  serviceOfferType,
  speechVoiceProblem,
  type NetworkServiceOffer,
  type PeerInfo,
  type SerializedHttpRequest,
  type ServiceHealth,
} from '@antseed/node'
import { parseJsonObject } from '@antseed/api-adapter'
import { canonicalModelKey } from '@antseed/node/model-identity'
import { asJsonObject } from '@antseed/provider-core'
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

export interface PreferredRouteTarget {
  provider: string
  targetProtocol: ServiceApiProtocol | null
}

export interface RoutePlanOptions {
  serviceFilterMode?: ServiceFilterMode
  /** A speech request's `voice`: providers that list it are preferred. */
  voice?: unknown
  /** Prefer a free offer within the current compatible pool; retain the ordinary fallback so downstream policy can explain the rejection. */
  preferFreeRoutes?: boolean
  /** Required request parameters (e.g. `image` for edits): offers supporting all of them are preferred before free/price tie-breaking. */
  requiredParameters?: readonly string[]
  /** Soft preference for routes that can carry an image inside a tool result (Responses or Messages with `image` input). */
  preferToolResultImages?: boolean
  /** When true (file-backed tool images such as `file_id` / `source.type: 'file'`), only native routes without protocol translation match. */
  toolResultImagesRequireNative?: boolean
  /** Optional hard-eligibility predicate checked before readiness, free-first, image preference, and price tie-breaking. */
  isOfferEligible?: (plan: PeerProtocolRoutePlan, offer: NetworkServiceOffer) => boolean
  /** Optional readiness predicate (e.g. provider not in rate-limit backoff), checked after hard eligibility and before free-first/image preference. */
  isOfferReady?: (plan: PeerProtocolRoutePlan, offer: NetworkServiceOffer) => boolean
  /** Preferred upstream route for stored Responses continuations (`previous_response_id` / `conversation`). */
  preferredRoute?: PreferredRouteTarget | null
  /** When true, return no plan if `preferredRoute` is not available in the eligible pool rather than falling back to a sibling route. */
  strictPreferredRoute?: boolean
}

/** Whether an offer's announced `capabilities.inputs` includes `image`. */
export function announcesImageInput(inputs: unknown): boolean {
  return Array.isArray(inputs) && inputs.some(
    (input: unknown) => typeof input === 'string' && input.trim().toLowerCase() === 'image',
  )
}

/** Whether a target API protocol carries images inside tool results. */
export function protocolCarriesToolResultImages(protocol: ServiceApiProtocol | null | undefined): boolean {
  return protocol === 'openai-responses' || protocol === 'anthropic-messages'
}

function extractPreviousResponseId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const id = fields['previous_response_id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

function extractResponsesConversationId(fields: Record<string, unknown> | null): string | null {
  if (!fields) return null
  const conv = fields['conversation']
  if (typeof conv === 'string' && conv.trim().length > 0) return conv.trim()
  const convObj = asJsonObject(conv)
  if (typeof convObj?.['id'] === 'string' && convObj['id'].trim().length > 0) return convObj['id'].trim()
  return null
}

/** Extract stored OpenAI Responses continuation IDs (`previous_response_id` and `conversation`) from parsed body fields. */
export function extractResponsesContinuationIds(fields: Record<string, unknown> | null): {
  previousResponseId: string | null
  conversationId: string | null
} {
  return {
    previousResponseId: extractPreviousResponseId(fields),
    conversationId: extractResponsesConversationId(fields),
  }
}

/** Extract the response `id` from a buffered OpenAI Responses JSON payload. */
export function extractResponsesReplyId(body: Uint8Array): string | null {
  if (body.length === 0) return null
  const parsed = parseJsonObject(body)
  if (!parsed || parsed['error'] !== undefined) return null
  const id = parsed['id']
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

/** Extract the response `id` from a single OpenAI Responses SSE `data:` line. */
export function extractResponsesStreamEventId(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === '[DONE]') return null
  const parsed = parseJsonObject(payload)
  if (!parsed) return null
  const nested = asJsonObject(parsed['response'])
  const nestedId = nested?.['id']
  if (typeof nestedId === 'string' && nestedId.trim().length > 0) return nestedId.trim()
  if (parsed['object'] === 'response' && typeof parsed['id'] === 'string' && parsed['id'].trim().length > 0) {
    return parsed['id'].trim()
  }
  return null
}

/**
 * Whether a planned route can deliver an image inside a tool result.
 * Only `openai-responses` and `anthropic-messages` carry tool-result images
 * (Chat Completions strips them even when the model accepts user-message images).
 */
export function routeSupportsToolResultImages(
  inputs: unknown,
  targetProtocol: ServiceApiProtocol | null | undefined,
): boolean {
  if (targetProtocol && !protocolCarriesToolResultImages(targetProtocol)) {
    return false
  }
  return announcesImageInput(inputs)
}

export type ToolResultImageKind = 'none' | 'portable' | 'file'

function anthropicImageBlockKind(part: unknown): ToolResultImageKind {
  const block = asJsonObject(part)
  if (block?.['type'] !== 'image') return 'none'
  const src = asJsonObject(block['source'])
  if (!src) return 'none'
  if (src['type'] === 'base64' && typeof src['media_type'] === 'string' && typeof src['data'] === 'string' && src['data'].length > 0) {
    return 'portable'
  }
  if (src['type'] === 'url' && typeof src['url'] === 'string' && src['url'].length > 0) {
    return 'portable'
  }
  if (src['type'] === 'file' && typeof src['file_id'] === 'string' && src['file_id'].length > 0) {
    return 'file'
  }
  return 'none'
}

function openAIImagePartKind(part: unknown): ToolResultImageKind {
  const block = asJsonObject(part)
  if (!block) return 'none'
  if (block['type'] === 'input_image') {
    if (typeof block['image_url'] === 'string' && block['image_url'].length > 0) return 'portable'
    if (typeof block['file_id'] === 'string' && block['file_id'].length > 0) return 'file'
    return 'none'
  }
  if (block['type'] === 'image_url') {
    const img = block['image_url']
    if (typeof img === 'string' && img.length > 0) return 'portable'
    const imgObj = asJsonObject(img)
    if (typeof imgObj?.['url'] === 'string' && imgObj['url'].length > 0) return 'portable'
    return 'none'
  }
  return anthropicImageBlockKind(part)
}

function toolResultContentImageKind(content: unknown, classifier: (part: unknown) => ToolResultImageKind): ToolResultImageKind {
  if (!Array.isArray(content)) return classifier(content)
  let foundFile = false
  for (const part of content) {
    const kind = classifier(part)
    if (kind === 'portable') return 'portable'
    if (kind === 'file') foundFile = true
  }
  return foundFile ? 'file' : 'none'
}

/**
 * Classify images nested inside tool results that routing can preserve:
 * - `'portable'`: base64 or URL images (survive native and translated Responses/Messages routes)
 * - `'file'`: file-ID-backed images (`file_id` / `source.type: 'file'`, readable only on matching native routes)
 * - `'none'`: no preservable tool-result images (Chat Completions `role: 'tool'` is omitted).
 */
export function detectToolResultImageKind(fields: Record<string, unknown> | null): ToolResultImageKind {
  if (!fields) return 'none'
  let foundFile = false

  const messages = fields['messages']
  if (Array.isArray(messages)) {
    for (const rawMsg of messages) {
      const msg = asJsonObject(rawMsg)
      if (msg?.['role'] === 'user' && Array.isArray(msg['content'])) {
        for (const rawBlock of msg['content']) {
          const block = asJsonObject(rawBlock)
          if (block?.['type'] === 'tool_result') {
            const kind = toolResultContentImageKind(block['content'], anthropicImageBlockKind)
            if (kind === 'portable') return 'portable'
            if (kind === 'file') foundFile = true
          }
        }
      }
    }
  }

  const input = fields['input']
  if (Array.isArray(input)) {
    for (const rawItem of input) {
      const item = asJsonObject(rawItem)
      if (item?.['type'] === 'function_call_output') {
        const kind = toolResultContentImageKind(item['output'], openAIImagePartKind)
        if (kind === 'portable') return 'portable'
        if (kind === 'file') foundFile = true
      }
    }
  }

  return foundFile ? 'file' : 'none'
}

/** Whether parsed JSON request body fields carry any image inside a tool result. */
export function hasToolResultImage(fields: Record<string, unknown> | null): boolean {
  return detectToolResultImageKind(fields) !== 'none'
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
      && advertisedService.trim().toLowerCase() === wantedService,
  })
  return offers[0] ?? null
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

interface OfferPreferenceCandidate<P extends PeerProtocolRoutePlan = PeerProtocolRoutePlan> {
  offer: NetworkServiceOffer
  plan: P
  preferenceProtocol: ServiceApiProtocol | null | undefined
}

/**
 * Narrow an offer pool through the shared precedence order:
 * hard eligibility -> stored-continuation route -> readiness (not rate-limited) -> free-first -> tool-result image support.
 *
 * When the eligibility predicate matches nothing, the incoming pool is retained
 * solely so downstream diagnostics can explain why the seller was excluded; it
 * never authorizes dispatch (the caller re-checks eligibility on the chosen plan).
 */
function applyOfferPreferences<C extends OfferPreferenceCandidate>(
  initialPool: C[],
  options: Pick<
    RoutePlanOptions,
    'isOfferEligible' | 'preferredRoute' | 'strictPreferredRoute' | 'isOfferReady' | 'preferFreeRoutes' | 'preferToolResultImages' | 'toolResultImagesRequireNative'
  >,
  isFree: (candidate: C) => boolean,
): { pool: C[]; matchedEligibility: boolean; matchedFree: boolean } {
  let pool = initialPool
  let matchedEligibility = true
  if (options.isOfferEligible) {
    const eligible = pool.filter((candidate) => options.isOfferEligible!(candidate.plan, candidate.offer))
    matchedEligibility = eligible.length > 0
    if (matchedEligibility) pool = eligible
  }
  if (options.preferredRoute) {
    const target = options.preferredRoute
    const preferred = pool.filter((candidate) => (
      candidate.plan.provider === target.provider
      && (!target.targetProtocol || candidate.preferenceProtocol === target.targetProtocol)
    ))
    if (preferred.length > 0) {
      pool = preferred
    } else if (options.strictPreferredRoute) {
      return { pool: [], matchedEligibility: false, matchedFree: false }
    }
  }
  if (options.isOfferReady) {
    const ready = pool.filter((candidate) => options.isOfferReady!(candidate.plan, candidate.offer))
    if (ready.length > 0) pool = ready
  }
  let matchedFree = false
  if (options.preferFreeRoutes) {
    const free = pool.filter(isFree)
    matchedFree = free.length > 0
    if (matchedFree) pool = free
  }
  if (options.preferToolResultImages) {
    const matching = pool.filter((candidate) => (
      routeSupportsToolResultImages(candidate.plan.inputs, candidate.preferenceProtocol)
      && (!options.toolResultImagesRequireNative || candidate.plan.selection?.requiresTransform === false)
    ))
    if (matching.length > 0) pool = matching
  }
  return { pool, matchedEligibility, matchedFree }
}

function routeSearchScope(
  peer: PeerInfo,
  explicitProvider: string | null,
  serviceFilterMode: ServiceFilterMode,
): { candidates: string[]; healthPasses: readonly boolean[] } | null {
  const providers = peer.providers
    .map((provider) => provider.trim().toLowerCase())
    .filter((provider) => provider.length > 0)
  if (providers.length === 0) return null
  const named = explicitProvider !== null && providers.includes(explicitProvider)
  // A pinned request (lenient) naming a provider its peer does not announce,
  // such as a plugin name from before sellers announced provider IDs, states
  // no preference; automatic routing skips the peer.
  if (explicitProvider && !named && serviceFilterMode !== 'lenient') return null
  const candidates = named ? [explicitProvider] : providers
  // Automatic routing skips services the seller's own health check announces
  // as failing. A pinned request (lenient) prefers a healthy provider and
  // otherwise still reaches the seller, which explains the failure if the
  // upstream is still down.
  const healthPasses = serviceFilterMode === 'lenient' ? [false, true] : [false]
  return { candidates, healthPasses }
}

function collectCompatibleProtocolPlans(
  peer: PeerInfo,
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  requestedService: string,
  includeFailing: boolean,
  voice: unknown,
  requiredParameters: readonly string[],
  preferToolResultImages: boolean,
  preferredRoute?: PreferredRouteTarget | null,
): Array<OfferPreferenceCandidate<CompatiblePlan>> {
  const compatible: Array<OfferPreferenceCandidate<CompatiblePlan>> = []
  for (const provider of candidates) {
    const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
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
      const plan: CompatiblePlan = { provider, selection, serviceId: offer.serviceId, inputs: offer.capabilities?.inputs }
      compatible.push({ offer, plan, preferenceProtocol: selection.targetProtocol })
      // Preserve a stored continuation's exact target protocol when this offer
      // supports it alongside the default target protocol.
      if (
        preferredRoute
        && preferredRoute.provider === provider
        && preferredRoute.targetProtocol
        && selection.targetProtocol !== preferredRoute.targetProtocol
        && supportedProtocols.includes(preferredRoute.targetProtocol)
      ) {
        const preferredSelection = selectTargetProtocolForRequest(requestProtocol, [preferredRoute.targetProtocol])
        if (preferredSelection) {
          compatible.push({
            offer,
            plan: { ...plan, selection: preferredSelection },
            preferenceProtocol: preferredSelection.targetProtocol,
          })
        }
      }
      // When translation is already required on a multi-protocol offer (e.g. an
      // offer advertising both Chat Completions and Responses), also consider an
      // image-preserving translated target so Chat Completions' default fallback
      // order does not hide Responses before the image preference runs.
      if (
        preferToolResultImages
        && selection.requiresTransform
        && announcesImageInput(offer.capabilities?.inputs)
        && !protocolCarriesToolResultImages(selection.targetProtocol)
      ) {
        const imagePreservingProtocols = supportedProtocols.filter(protocolCarriesToolResultImages)
        const imageSelection = selectTargetProtocolForRequest(requestProtocol, imagePreservingProtocols)
        if (imageSelection) {
          compatible.push({
            offer,
            plan: { ...plan, selection: imageSelection },
            preferenceProtocol: imageSelection.targetProtocol,
          })
        }
      }
    }
  }
  // A speech request goes to the cheapest provider that offers its voice. When
  // none does, the cheapest provider is still planned, so routing can tell the
  // caller which voices are on offer instead of claiming the model is missing.
  const voiced = voice === undefined
    ? compatible
    : compatible.filter((candidate) => !speechVoiceProblem(candidate.offer.capabilities?.speech, voice))
  let basePool = voiced.length > 0 ? voiced : compatible
  if (requiredParameters.length > 0) {
    // Check required parameters before narrowing to a single free/cheapest offer
    // so an incapable free offer cannot hide a capable free offer on the same peer.
    const capable = basePool.filter(
      (candidate) => findMissingRouteParameters(peer, candidate.plan, candidate.offer.serviceId, requiredParameters).length === 0,
    )
    if (capable.length > 0) basePool = capable
  }
  return basePool
}

function selectAdvertisedServiceByProtocol(
  peer: PeerInfo,
  candidates: string[],
  requestProtocol: ServiceApiProtocol,
  requestedService: string,
  includeFailing: boolean,
  options: Pick<
    RoutePlanOptions,
    'voice' | 'preferFreeRoutes' | 'requiredParameters' | 'preferToolResultImages' | 'toolResultImagesRequireNative' | 'isOfferEligible' | 'isOfferReady' | 'preferredRoute' | 'strictPreferredRoute'
  >,
): PeerProtocolRoutePlan | null {
  const basePool = collectCompatibleProtocolPlans(
    peer,
    candidates,
    requestProtocol,
    requestedService,
    includeFailing,
    options.voice,
    options.requiredParameters ?? [],
    options.preferToolResultImages === true && !options.toolResultImagesRequireNative,
    options.preferredRoute,
  )
  const { pool } = applyOfferPreferences(
    basePool,
    options,
    (candidate) => isRouteFreeByPrice(
      peer,
      candidate.plan.provider,
      candidate.offer.serviceId,
      candidate.plan.selection.targetProtocol,
    ),
  )
  const selectedOffer = selectLowestPricedNetworkServiceOffer(pool.map((candidate) => candidate.offer))
  return pool.find((candidate) => candidate.offer === selectedOffer)?.plan ?? null
}

/**
 * Whether `peer` has at least one compatible, hard-eligible offer advertising
 * `cachedInputUsdPerMillion` before soft image/free preferences narrow sibling offers.
 */
export function peerHasEligibleCachedInputOffer(
  peer: PeerInfo,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  options: Pick<RoutePlanOptions, 'serviceFilterMode' | 'voice' | 'requiredParameters' | 'isOfferEligible'> = {},
): boolean {
  if (!requestedService?.trim()) return false
  const { serviceFilterMode = 'strict', voice, requiredParameters = [], isOfferEligible } = options
  const scope = routeSearchScope(peer, explicitProvider, serviceFilterMode)
  if (!scope) return false
  const { candidates, healthPasses } = scope

  if (!requestProtocol) {
    for (const includeFailing of healthPasses) {
      let foundAny = false
      for (const provider of candidates) {
        const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
        if (offers.length === 0) continue
        foundAny = true
        const matching = offers.some((offer) => {
          if (offer.cachedInputUsdPerMillion === undefined) return false
          if (requiredParameters.length > 0 && findMissingRequiredParameters(peer, provider, offer.serviceId, requiredParameters, true).length > 0) {
            return false
          }
          const plan: PeerProtocolRoutePlan = { provider, selection: null, serviceId: offer.serviceId, inputs: offer.capabilities?.inputs }
          return !isOfferEligible || isOfferEligible(plan, offer)
        })
        if (matching) return true
      }
      if (foundAny) return false
    }
    return false
  }

  for (const includeFailing of healthPasses) {
    const basePool = collectCompatibleProtocolPlans(
      peer,
      candidates,
      requestProtocol,
      requestedService,
      includeFailing,
      voice,
      requiredParameters,
      false,
    )
    if (basePool.length === 0) continue
    return basePool.some((candidate) => (
      candidate.offer.cachedInputUsdPerMillion !== undefined
      && (!isOfferEligible || isOfferEligible(candidate.plan, candidate.offer))
    ))
  }
  return false
}

export function resolvePeerRoutePlan(
  peer: PeerInfo,
  requestProtocol: ServiceApiProtocol | null,
  requestedService: string | null,
  explicitProvider: string | null,
  options: RoutePlanOptions = {},
): PeerProtocolRoutePlan | null {
  const {
    serviceFilterMode = 'strict',
    voice,
    preferFreeRoutes = false,
    requiredParameters = [],
    preferToolResultImages = false,
    toolResultImagesRequireNative = false,
    isOfferEligible,
    isOfferReady,
    preferredRoute,
    strictPreferredRoute = false,
  } = options
  const scope = routeSearchScope(peer, explicitProvider, serviceFilterMode)
  if (!scope) return null
  const { candidates, healthPasses } = scope

  if (!requestProtocol) {
    if (requestedService) {
      for (const includeFailing of healthPasses) {
        let fallback: PeerProtocolRoutePlan | null = null
        let capableFallback: PeerProtocolRoutePlan | null = null
        for (const provider of candidates) {
          const offers = findAdvertisedServiceOffers(peer, provider, requestedService, includeFailing)
          if (offers.length === 0) continue
          const capable = requiredParameters.length > 0
            ? offers.filter((offer) => findMissingRequiredParameters(peer, provider, offer.serviceId, requiredParameters, true).length === 0)
            : offers
          const baseOffers = capable.length > 0 ? capable : offers
          const baseCandidates: OfferPreferenceCandidate[] = baseOffers.map((offer) => ({
            offer,
            plan: {
              provider,
              selection: null,
              serviceId: offer.serviceId,
              inputs: offer.capabilities?.inputs,
            },
            preferenceProtocol: offer.protocol,
          }))
          const { pool, matchedEligibility, matchedFree } = applyOfferPreferences(
            baseCandidates,
            { isOfferEligible, preferredRoute, strictPreferredRoute, isOfferReady, preferFreeRoutes, preferToolResultImages, toolResultImagesRequireNative },
            (candidate) => isOfferFreeByPrice(peer, candidate.offer),
          )
          const isCapable = capable.length > 0 && matchedEligibility
          const chosen = pickAdvertisedServiceOffer(requestedService, pool.map((candidate) => candidate.offer))
          if (!chosen) continue
          const plan = pool.find((candidate) => candidate.offer === chosen)?.plan ?? null
          if (!plan) continue
          if (isCapable && (!preferFreeRoutes || matchedFree)) return plan
          if (isCapable && !capableFallback) capableFallback = plan
          if (!fallback) fallback = plan
        }
        if (capableFallback) return capableFallback
        if (fallback) return fallback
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
        {
          voice,
          preferFreeRoutes,
          requiredParameters,
          preferToolResultImages,
          toolResultImagesRequireNative,
          isOfferEligible,
          isOfferReady,
          preferredRoute,
          strictPreferredRoute,
        },
      )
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
