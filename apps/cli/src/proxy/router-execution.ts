import { QueryClient } from '@tanstack/query-core'
import { buildNetworkServiceOffers, effectiveModelReputationScore, hasLiveDiffVerdict, isModelRouteEligible, isModelRoutePeerAllowed, isRequestFreeByPrice, normalizedModelReputationScore, type AntseedNode, type RouterModelEntry, type ModelRoutingPreferences, type PeerInfo, type RouteCandidate, type RouteRecommendation, type SerializedHttpRequest } from '@antseed/node'
import { createRequestTranslationChecker, detectRequestServiceApiProtocol, type ServiceApiProtocol, type UntranslatableRequest } from './service-api-adapter.js'
import { findExactAdvertisedServiceOffer, findMissingRouteParameters, getExplicitProviderOverride, narrowOfferToFreeProtocols, resolvePeerRoutePlan, selectOfferProtocol, type PeerProtocolRoutePlan, type RoutePlanOptions } from './routing.js'
import { overrideRoutedModelInBody, withProviderHeader } from './request-utils.js'
import type { RoutingSelection, RoutingServiceTarget } from '@antseed/node'
import { candidatePricing, InvalidRouterOptionsError, RouterCannotRankError, routerModelResolver, routingClientAdapter, routingProtocolOfTarget, validateRouterOptions, type ModelRoutingClientApi } from '@antseed/router-core'

const MODELS_TIMEOUT_MS = 5_000

/**
 * Router model catalogs (free, per routing protocol) in a TanStack Query Core cache: reused for
 * `ttlMs`, shared by concurrent callers so a burst of requests sends one models request, and
 * removed when a routing attempt fails.
 */
export class RoutingModelsCache {
  private readonly queries = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: 'always', gcTime: Infinity, structuralSharing: false } },
  })

  constructor(private readonly ttlMs = 60_000) {}

  async get(client: Pick<ModelRoutingClientApi, 'listModels'>, target: RoutingServiceTarget, peers: PeerInfo[], node: Pick<AntseedNode, 'sendRequest'>): Promise<RouterModelEntry[]> {
    const models = await this.queries.fetchQuery({
      queryKey: modelsKey(target),
      staleTime: this.ttlMs,
      queryFn: () => {
        const signal = AbortSignal.timeout(MODELS_TIMEOUT_MS)
        return client.listModels(target, peers, {
          signal,
          sendRequest: (peer, request) => {
            if (peer.peerId !== target.peerId) throw new Error('Router models must come from the selected routing-service peer')
            return node.sendRequest(peer, request, { signal, controlPlane: true })
          },
        })
      },
    })
    return structuredClone(models)
  }

  /** The catalog still fresh in the cache, without fetching; null when absent, expired or removed. */
  peek(target: RoutingServiceTarget): RouterModelEntry[] | null {
    const state = this.queries.getQueryState<RouterModelEntry[]>(modelsKey(target))
    if (!state?.data || state.isInvalidated || state.dataUpdatedAt + this.ttlMs <= Date.now()) return null
    return structuredClone(state.data)
  }

  invalidate(target: RoutingServiceTarget): void {
    this.queries.removeQueries({ queryKey: modelsKey(target), exact: true })
  }

  expiresAt(target: RoutingServiceTarget): number {
    return (this.queries.getQueryState(modelsKey(target))?.dataUpdatedAt ?? 0) + this.ttlMs
  }
}

function modelsKey(target: RoutingServiceTarget): readonly [string, string, string] {
  return [target.peerId, target.provider, target.serviceId]
}

/** The router's name for a destination its catalog lists within its price limits; undefined otherwise. */
function catalogModelFor(models: readonly RouterModelEntry[]): (candidate: RouteCandidate) => string | undefined {
  const routerModel = routerModelResolver(models)
  return candidate => routerModel(candidate.serviceId, candidatePricing(candidate))
}

/** Whether a router with this catalog can rank a destination. */
export function catalogRanker(models: readonly RouterModelEntry[]): (candidate: RouteCandidate) => boolean {
  const modelFor = catalogModelFor(models)
  return candidate => Boolean(modelFor(candidate))
}

type ExecutionCandidate = RouteCandidate & { peer: PeerInfo }
/** A destination the buyer would rank, had the request survived translation to its API. */
export type RefusedRouterCandidate = ExecutionCandidate & { refusal: UntranslatableRequest }
type AllowedRouterModels = Extract<RoutingSelection, { kind: 'router' }>['allowedModels']

/** Whether a router selection's model allow list (none means all) admits this destination. */
function isAllowedRouterModel(allowedModels: AllowedRouterModels, provider: string, serviceId: string): boolean {
  return allowedModels === undefined || allowedModels.some(model => model.provider === provider && model.serviceId === serviceId)
}

/**
 * Build the text-model destinations this buyer's policies allow. The router chooses among them.
 * `preferences` apply as for automatic routing: the peer allow and block lists and `minTrustScore`
 * exclude, judged on the same effective reputation (`effectiveModelReputationScore`, including the
 * live-DIFF verification penalty) automatic routing uses; `maxInputUsdPerMillion` is a soft ranking limit there and never excludes here.
 */
export function eligibleRouterCandidates(
  request: SerializedHttpRequest,
  peers: PeerInfo[],
  requiredParameters: readonly string[],
  preferences: ModelRoutingPreferences | null,
  allowsPeer: (request: SerializedHttpRequest, peer: PeerInfo, target: ServiceApiProtocol | null) => boolean,
  options: {
    preferFreeRoutes?: boolean; allowedModels?: AllowedRouterModels
    /** The request's translation checker, when the caller already made one. */
    translationCheck?: RoutePlanOptions['translationCheck']
  } = {},
): { candidates: ExecutionCandidate[]; refused: RefusedRouterCandidate[] } {
  const protocol = detectRequestServiceApiProtocol(request)
  const translationCheck = options.translationCheck ?? createRequestTranslationChecker(protocol, request)
  const explicitProvider = getExplicitProviderOverride(request)
  const preferFreeRoutes = options.preferFreeRoutes === true
  // A seller may advertise one model under several names (`glm-5.3`, `glm-5-3`, `z-ai-glm-5-3`)
  // that all resolve to the same service. Keep one destination per seller, provider and service:
  // routing protocols require unique candidate IDs. The cheapest advertised offer wins.
  const candidatesByKey = new Map<string, ExecutionCandidate>()
  const refusedByKey = new Map<string, RefusedRouterCandidate>()
  const keep = <T extends ExecutionCandidate>(byKey: Map<string, T>, candidate: T): void => {
    const key = JSON.stringify([candidate.peerId, candidate.provider, candidate.serviceId])
    const existing = byKey.get(key)
    if (!existing || routeCandidatePrice(candidate) < routeCandidatePrice(existing)) byKey.set(key, candidate)
  }
  const peerById = new Map<string, PeerInfo>(peers.map((peer) => [peer.peerId, peer]))
  const rawOffers = buildNetworkServiceOffers(peers)
  const offers = preferFreeRoutes
    ? rawOffers.flatMap((offer) => {
      const peer = peerById.get(offer.peerId)
      const narrowed = peer ? narrowOfferToFreeProtocols(peer, offer) : null
      return narrowed ? [narrowed] : []
    })
    : rawOffers
  // The body rewritten for the last service: an offer is planned twice, and a seller's aliases come together.
  let lastRewrite: { serviceId: string; result: ReturnType<typeof overrideRoutedModelInBody> } | null = null
  /** The destination a plan yields, or null when the allow list, parameters, price, policy or peer lists exclude it. Trust is judged later. */
  const candidateFor = (peer: PeerInfo, offer: (typeof offers)[number], plan: PeerProtocolRoutePlan): ExecutionCandidate | null => {
    const { serviceId } = plan
    if (!serviceId) return null
    if (!isAllowedRouterModel(options.allowedModels, offer.provider, serviceId)) return null
    if (findMissingRouteParameters(peer, plan, serviceId, requiredParameters).length) return null
    const selectedRaw = serviceId === offer.serviceId
      ? offer
      : findExactAdvertisedServiceOffer(peer, offer.provider, serviceId)
    const selectedOffer = selectedRaw && preferFreeRoutes && serviceId !== offer.serviceId
      ? narrowOfferToFreeProtocols(peer, selectedRaw)
      : selectedRaw
    if (!selectedOffer || selectedOffer.inputUsdPerMillion === undefined || selectedOffer.outputUsdPerMillion === undefined) return null
    if (lastRewrite?.serviceId !== serviceId) lastRewrite = { serviceId, result: overrideRoutedModelInBody(request.body, request.headers, serviceId) }
    const rewritten = lastRewrite.result
    // Check peer policy against the model/provider we would actually send, not the automatic alias.
    const policyRequest = withProviderHeader({ ...request, body: rewritten.body, headers: rewritten.headers }, offer.provider)
    if (!allowsPeer(policyRequest, peer, plan.selection?.targetProtocol ?? protocol)) return null
    if (preferences && !isModelRoutePeerAllowed(peer.peerId, preferences)) return null
    return {
      peer, peerId: peer.peerId, provider: offer.provider, serviceId,
      inputUsdPerMillion: selectedOffer.inputUsdPerMillion, outputUsdPerMillion: selectedOffer.outputUsdPerMillion,
      ...(selectedOffer.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: selectedOffer.cachedInputUsdPerMillion } : {}),
    }
  }
  for (const offer of offers) {
    // Keep only available, priced text services compatible with the request and required parameters.
    const peer = peerById.get(offer.peerId)
    if (!peer || offer.type !== 'text' || (explicitProvider && offer.provider !== explicitProvider)) continue
    if (offer.inputUsdPerMillion === undefined || offer.outputUsdPerMillion === undefined) continue
    const plan = resolvePeerRoutePlan(peer, protocol, offer.serviceId, offer.provider, { preferFreeRoutes, requiredParameters, translationCheck })
    const candidate = plan && candidateFor(peer, offer, plan)
    if (candidate) keep(candidatesByKey, candidate)
    // Judge this offer on its own API, not on a sibling alias the plan may have resolved to instead.
    // Only a real, priced destination the buyer's policies and preferences would rank explains a refusal.
    const selection = protocol ? selectOfferProtocol(protocol, offer) : null
    const refusal = selection ? translationCheck(selection.targetProtocol) : null
    if (!selection || !refusal) continue
    const blocked = candidateFor(peer, offer, { provider: offer.provider, selection, serviceId: offer.serviceId })
    if (blocked) keep(refusedByKey, { ...blocked, refusal })
  }
  const candidates = [...candidatesByKey.values()]
  const refused = [...refusedByKey.values()]
  // As in automatic routing, a missing cached-input price lowers a seller's effective reputation only when
  // a destination of the same request does advertise one: one that can serve it, or for a refusal, could.
  const hasCachedPrice = (candidate: ExecutionCandidate) => candidate.cachedInputUsdPerMillion !== undefined
  const preferCachedPricing = candidates.some(hasCachedPrice)
  const preferCachedIfTranslatable = preferCachedPricing || refused.some(hasCachedPrice)
  const passesTrust = (candidate: ExecutionCandidate, preferCached: boolean): boolean => {
    if (!preferences) return true
    const effectiveReputationScore = effectiveModelReputationScore(
      normalizedModelReputationScore(candidate.peer),
      hasCachedPrice(candidate),
      preferCached,
      candidate.inputUsdPerMillion === 0 && candidate.outputUsdPerMillion === 0,
      // The verdict of the service the request is sent to, not of the alias that resolved to it.
      hasLiveDiffVerdict(candidate.peer, candidate.serviceId),
    )
    return isModelRouteEligible({ ...candidate, effectiveReputationScore }, preferences)
  }
  return {
    candidates: candidates.filter(candidate => passesTrust(candidate, preferCachedPricing)),
    refused: refused.filter(candidate => passesTrust(candidate, preferCachedIfTranslatable)),
  }
}

function routeCandidatePrice(candidate: Pick<RouteCandidate, 'inputUsdPerMillion' | 'outputUsdPerMillion'>): number {
  return candidate.inputUsdPerMillion + candidate.outputUsdPerMillion
}

/**
 * Keep recommendations that match allowed destinations, in the router's order.
 * Each result names its provider, so a model-only entry becomes one entry per allowed
 * provider and the normal dispatch path can never pick a provider the buyer did not allow.
 * Invalid entries and duplicates are discarded; a suggested `reasoningEffort` is kept but not yet applied.
 */
export function resolveRouterRecommendations(routes: readonly RouteRecommendation[], candidates: readonly RouteCandidate[]): RouteRecommendation[] {
  if (!Array.isArray(routes) || routes.length > 512) return []
  const resolved: RouteRecommendation[] = []
  const seen = new Set<string>()
  for (const route of routes) {
    if (!route || typeof route.serviceId !== 'string' || !route.serviceId
      || (route.provider !== undefined && (typeof route.provider !== 'string' || !route.provider.trim()))
      || (route.peerId !== undefined && (typeof route.peerId !== 'string' || !/^[0-9a-f]{40}$/.test(route.peerId)))) continue
    for (const candidate of candidates) {
      if (candidate.serviceId !== route.serviceId || (route.peerId !== undefined && candidate.peerId !== route.peerId)
        || (route.provider !== undefined && candidate.provider !== route.provider)) continue
      const entry = { serviceId: route.serviceId, provider: candidate.provider, ...(route.peerId ? { peerId: route.peerId } : {}),
        ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }
      const key = JSON.stringify([entry.peerId ?? null, entry.provider, entry.serviceId])
      if (seen.has(key)) continue
      seen.add(key)
      resolved.push(entry)
    }
  }
  return resolved
}

/**
 * Turn one recommendation into an ordinary inference request: set the model, and pin
 * the seller/provider when the router chose them. The normal dispatch path does the rest.
 */
export function requestForRecommendation(request: SerializedHttpRequest, route: RouteRecommendation, requestId: string): SerializedHttpRequest {
  const rewritten = overrideRoutedModelInBody(request.body, request.headers, route.serviceId)
  if (!rewritten.overridden) throw new Error('Could not apply router recommendation')
  const headers = { ...rewritten.headers }
  delete headers['x-antseed-pin-peer']
  delete headers['x-antseed-prefer-peer']
  if (route.peerId) headers['x-antseed-pin-peer'] = route.peerId
  // Keep the caller's provider restriction unless the router named an exact provider.
  if (route.provider) headers['x-antseed-provider'] = route.provider
  return { ...request, requestId, body: rewritten.body, headers }
}

/**
 * Buy recommendations from the selected routing service and keep only allowed ones.
 * This does not send inference; BuyerProxy dispatches each recommendation normally.
 */
export async function executeRouterSelection(args: {
  node: Pick<AntseedNode, 'sendRequest'>;
  client: ModelRoutingClientApi;
  request: SerializedHttpRequest;
  peers: PeerInfo[];
  candidates: ExecutionCandidate[];
  /** Destinations refused for translation: one the router can rank explains an empty candidate set. */
  refused?: RefusedRouterCandidate[];
  conversationKey: string | null;
  selection: Extract<RoutingSelection, { kind: 'router' }>;
  signal: AbortSignal;
  modelsCache?: RoutingModelsCache;
  onRoutingRequest?: (requestId: string) => void;
  /** Buyer identity that pays for the ranking (a gateway key's wallet); the default identity when unset. */
  buyerIdentity?: string;
  /** Send the conversation to the router only on this attested connection (a required TEE check's). */
  channelBinding?: string;
  /** Under a free-only policy, refuse any rank request that buyer-core would classify as paid. */
  freeOnly?: boolean;
}): Promise<RouteRecommendation[]> {
  const { node, client, request, peers, conversationKey, signal } = args
  const routingService = args.selection.service
  if (!routingService) throw new Error('Select an exact routing-service target')
  const allowedModels = args.selection.allowedModels
  const modelsCache = args.modelsCache ?? new RoutingModelsCache(0)
  // Check the router settings against the router's own protocol before anything is fetched or bought.
  const protocol = routingProtocolOfTarget(peers, routingService)
  const options = protocol ? validateRouterOptions(routingClientAdapter(protocol).options, args.selection.options) : args.selection.options
  const attempt = async (): Promise<RouteRecommendation[]> => {
    const models = await untilAborted(signal, modelsCache.get(client, routingService, peers, node))
    const listedModelFor = catalogModelFor(models)
    const canRank = (candidate: RouteCandidate) => Boolean(listedModelFor(candidate))
    const allowed = args.candidates.filter(candidate => isAllowedRouterModel(allowedModels, candidate.provider, candidate.serviceId))
    if (!allowed.length && allowedModels !== undefined) {
      // An allowed seller may still be discovered, unless the allow list is empty.
      throw new NoEligibleCandidatesError(
        'None of the allowed models is in this router’s model allow list.',
        null,
        allowedModels.length > 0 ? canRank : undefined,
      )
    }
    // Send only models the router lists, within its price limits, named the way the router names them.
    const candidates: RouteCandidate[] = allowed.flatMap(({ peer: _peer, ...candidate }) => {
      const model = listedModelFor(candidate)
      return model ? [{ ...candidate, routerModel: model }] : []
    })
    if (!candidates.length) {
      const refusal = args.refused?.find(candidate =>
        isAllowedRouterModel(allowedModels, candidate.provider, candidate.serviceId) && canRank(candidate),
      )?.refusal ?? null
      throw new NoEligibleCandidatesError('None of the allowed models can be ranked by this router.', refusal, canRank)
    }
    const routes = await untilAborted(signal, client.selectRoute(request, peers, {
      signal, conversationKey, candidates, routingService,
      ...(options !== undefined ? { options } : {}),
      // Pay for the recommendation only if it names at least one allowed destination.
      acceptRecommendations: recommendations => resolveRouterRecommendations(recommendations, candidates).length > 0,
      sendRequest: (peer, serviceRequest, options) => {
        if (peer.peerId !== routingService.peerId) throw new Error('Routing request must use the selected routing-service peer')
        // Routing and inference are separate purchases, so they need separate billing IDs.
        if (!serviceRequest.requestId || serviceRequest.requestId === request.requestId) throw new Error('Routing purchases require a distinct request ID')
        const stampedRequest = withProviderHeader(serviceRequest, routingService.provider)
        if (args.freeOnly && !isRequestFreeByPrice(peer, stampedRequest)) {
          throw new Error('Routing service billing route is not free under free-only policy')
        }
        args.onRoutingRequest?.(stampedRequest.requestId)
        return node.sendRequest(peer, stampedRequest, {
          ...options, signal,
          ...(args.buyerIdentity ? { buyerIdentity: args.buyerIdentity } : {}),
          ...(args.channelBinding ? { channelBinding: args.channelBinding } : {}),
        })
      },
    }))
    signal.throwIfAborted()
    const resolved = routes ? resolveRouterRecommendations(routes, candidates) : []
    if (!resolved.length) throw new Error('Selected router returned no eligible recommendation')
    return resolved
  }
  try {
    return await attempt()
  } catch (error) {
    // Nothing was left to rank, or the options were refused, before any call: the cached model list is not at fault, so keep it.
    if (error instanceof NoEligibleCandidatesError || error instanceof InvalidRouterOptionsError) throw error
    modelsCache.invalidate(routingService)
    // The router cannot rank any candidate: our cached model list may be stale. Refresh it and retry once; failed ranks are not charged.
    if (error instanceof RouterCannotRankError) {
      try {
        return await attempt()
      } catch (retryError) {
        modelsCache.invalidate(routingService)
        throw retryError
      }
    }
    throw error
  }
}

/**
 * No candidate is left to rank once the buyer's, the key's and the router's model limits apply; nothing was paid.
 * `refusal` says why when a destination the router could rank was refused for translation. `canRank`, set when
 * the router's catalog left nothing to rank, says whether it lists a destination (a seller found later) within its price limits.
 */
export class NoEligibleCandidatesError extends Error {
  constructor(
    message: string,
    readonly refusal: UntranslatableRequest | null = null,
    readonly canRank?: (candidate: RouteCandidate) => boolean,
  ) {
    super(message)
  }
}

/** Stop waiting when `signal` aborts, even if the client ignores it (so timeouts always apply). */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let onAbort = (): void => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort))
}
