import { QueryClient } from '@tanstack/query-core'
import { buildNetworkServiceOffers, effectiveModelReputationScore, hasLiveDiffVerdict, isModelRouteEligible, isRequestFreeByPrice, normalizedModelReputationScore, type AntseedNode, type NetworkServiceOffer, type RouterModelEntry, type ModelRoutingPreferences, type PeerInfo, type RouteCandidate, type RouteRecommendation, type SerializedHttpRequest } from '@antseed/node'
import { detectRequestServiceApiProtocol, selectTargetProtocolForRequest, type SchemaProblem, type ServiceApiProtocol } from './service-api-adapter.js'
import { findExactAdvertisedServiceOffer, findMissingRouteParameters, getExplicitProviderOverride, narrowOfferToFreeProtocols, resolvePeerRoutePlan, type PeerProtocolRoutePlan, type SchemaProblemLookup } from './routing.js'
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

type ExecutionCandidate = RouteCandidate & { peer: PeerInfo }
/** A destination that passes every check but the request's schemas, which its route cannot keep. */
type SchemaRejectedCandidate = { candidate: ExecutionCandidate; problem: SchemaProblem }
type AllowedModels = readonly { provider: string; serviceId: string }[]

/** Whether a routing selection's model allow list, when it has one, admits this destination. */
function routerAllowsModel(allowedModels: AllowedModels | undefined, destination: { provider: string; serviceId: string }): boolean {
  return allowedModels === undefined || allowedModels.some((model) => model.provider === destination.provider && model.serviceId === destination.serviceId)
}

/**
 * Build the text-model destinations this buyer's policies allow. The router chooses among them.
 * `preferences` apply as for automatic routing: the peer allow and block lists and `minTrustScore`
 * exclude, judged on the same effective reputation (`effectiveModelReputationScore`, including the
 * live-DIFF verification penalty) automatic routing uses; `maxInputUsdPerMillion` is a soft ranking limit there and never excludes here.
 */
/** Whether one of the protocols this offer itself advertises takes the request's schemas; true when nothing says otherwise. */
function offerCanKeepSchemas(offer: NetworkServiceOffer, protocol: ServiceApiProtocol | null, schemaProblemFor?: SchemaProblemLookup): boolean {
  if (!schemaProblemFor || !protocol) return true
  const own = (offer.protocols.length > 0 ? offer.protocols : offer.protocol ? [offer.protocol] : []) as ServiceApiProtocol[]
  if (own.length === 0) return true
  return selectTargetProtocolForRequest(protocol, own.filter((target) => !schemaProblemFor(target))) !== null
}

export function eligibleRouterCandidates(
  request: SerializedHttpRequest,
  peers: PeerInfo[],
  requiredParameters: readonly string[],
  preferences: ModelRoutingPreferences | null,
  allowsPeer: (request: SerializedHttpRequest, peer: PeerInfo, targetProtocol?: ServiceApiProtocol | null) => boolean,
  options: { preferFreeRoutes?: boolean; schemaProblemFor?: SchemaProblemLookup } = {},
): { candidates: ExecutionCandidate[]; schemaRejected: SchemaRejectedCandidate[] } {
  const protocol = detectRequestServiceApiProtocol(request)
  const explicitProvider = getExplicitProviderOverride(request)
  const preferFreeRoutes = options.preferFreeRoutes === true
  const { schemaProblemFor } = options
  const peerById = new Map<string, PeerInfo>(peers.map((peer) => [peer.peerId, peer]))
  const rawOffers = buildNetworkServiceOffers(peers)
  const offers = preferFreeRoutes
    ? rawOffers.flatMap((offer) => {
      const peer = peerById.get(offer.peerId)
      const narrowed = peer ? narrowOfferToFreeProtocols(peer, offer) : null
      return narrowed ? [narrowed] : []
    })
    : rawOffers
  // The destination a route plan actually sends to: its own offer's prices, with peer policy judged on it.
  const resolveOffer = (offer: NetworkServiceOffer, peer: PeerInfo, plan: PeerProtocolRoutePlan): ExecutionCandidate | null => {
    // Keep only services compatible with the request and required parameters.
    if (!plan.serviceId || findMissingRouteParameters(peer, plan, plan.serviceId, requiredParameters).length) return null
    const selectedRaw = plan.serviceId === offer.serviceId
      ? offer
      : findExactAdvertisedServiceOffer(peer, offer.provider, plan.serviceId)
    const selectedOffer = selectedRaw && preferFreeRoutes && plan.serviceId !== offer.serviceId
      ? narrowOfferToFreeProtocols(peer, selectedRaw)
      : selectedRaw
    if (!selectedOffer || selectedOffer.inputUsdPerMillion === undefined || selectedOffer.outputUsdPerMillion === undefined) return null
    const rewritten = overrideRoutedModelInBody(request.body, request.headers, plan.serviceId)
    // Check peer policy against the model/provider we would actually send, not the automatic alias.
    const policyRequest = withProviderHeader({ ...request, body: rewritten.body, headers: rewritten.headers }, offer.provider)
    if (!allowsPeer(policyRequest, peer, plan.selection?.targetProtocol ?? null)) return null
    return {
      peer, peerId: peer.peerId, provider: offer.provider, serviceId: plan.serviceId,
      inputUsdPerMillion: selectedOffer.inputUsdPerMillion, outputUsdPerMillion: selectedOffer.outputUsdPerMillion,
      ...(selectedOffer.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: selectedOffer.cachedInputUsdPerMillion } : {}),
    }
  }
  // As in automatic routing, a missing cached-input price lowers a seller's effective reputation only when some
  // text offer for the same request advertises one, whatever the buyer's policies say of that offer. An offer
  // whose own protocols cannot take the request's schemas never counts against one that can.
  const advertisesCachedPrice = (offer: NetworkServiceOffer) => offer.type === 'text' && offer.cachedInputUsdPerMillion !== undefined
  const preferCachedPricingWithoutSchemas = offers.some(advertisesCachedPrice)
  const preferCachedPricing = !schemaProblemFor
    ? preferCachedPricingWithoutSchemas
    : offers.some((offer) => advertisesCachedPrice(offer) && offerCanKeepSchemas(offer, protocol, schemaProblemFor))
  // Each available, priced text offer's destination. Where the request's schemas change it, the destination
  // the offer would have without them is kept too, with the reason, to tell why it is missing.
  const compatible: ExecutionCandidate[] = []
  const rejected: SchemaRejectedCandidate[] = []
  for (const offer of offers) {
    const peer = peerById.get(offer.peerId)
    if (!peer || offer.type !== 'text' || (explicitProvider && offer.provider !== explicitProvider)) continue
    if (offer.inputUsdPerMillion === undefined || offer.outputUsdPerMillion === undefined) continue
    const schemaFree = resolvePeerRoutePlan(peer, protocol, offer.serviceId, offer.provider, { preferFreeRoutes, requiredParameters })
    const problem = schemaProblemFor && schemaFree?.serviceId && schemaFree.selection ? schemaProblemFor(schemaFree.selection.targetProtocol) : null
    // An alias may resolve to another of the seller's offers once the schemas apply.
    const plan = problem ? resolvePeerRoutePlan(peer, protocol, offer.serviceId, offer.provider, { preferFreeRoutes, requiredParameters, schemaProblemFor }) : schemaFree
    const candidate = plan ? resolveOffer(offer, peer, plan) : null
    if (candidate) compatible.push(candidate)
    const unschemed = schemaFree && problem ? resolveOffer(offer, peer, schemaFree) : null
    if (unschemed && problem) rejected.push({ candidate: unschemed, problem })
  }
  const trusted = (candidate: ExecutionCandidate, preferCached: boolean): boolean => {
    if (!preferences) return true
    const effectiveReputationScore = effectiveModelReputationScore(
      normalizedModelReputationScore(candidate.peer),
      candidate.cachedInputUsdPerMillion !== undefined,
      preferCached,
      candidate.inputUsdPerMillion === 0 && candidate.outputUsdPerMillion === 0,
      // The verdict of the service the request is sent to, not of the alias that resolved to it.
      hasLiveDiffVerdict(candidate.peer, candidate.serviceId),
    )
    return isModelRouteEligible({ ...candidate, effectiveReputationScore }, preferences)
  }
  // A seller may advertise one model under several names (`glm-5.3`, `glm-5-3`, `z-ai-glm-5-3`)
  // that all resolve to the same service. Keep one destination per seller, provider and service:
  // routing protocols require unique candidate IDs. The cheapest advertised offer wins.
  const keyOf = (candidate: ExecutionCandidate) => JSON.stringify([candidate.peerId, candidate.provider, candidate.serviceId])
  const cheapestByDestination = <T>(entries: readonly T[], candidateOf: (entry: T) => ExecutionCandidate, preferCached: boolean): Map<string, T> => {
    const byKey = new Map<string, T>()
    for (const entry of entries) {
      const candidate = candidateOf(entry)
      if (!trusted(candidate, preferCached)) continue
      const existing = byKey.get(keyOf(candidate))
      if (existing === undefined || routeCandidatePrice(candidate) < routeCandidatePrice(candidateOf(existing))) byKey.set(keyOf(candidate), entry)
    }
    return byKey
  }
  const candidatesByKey = cheapestByDestination(compatible, (candidate) => candidate, preferCachedPricing)
  const rejectedByKey = cheapestByDestination(rejected, (entry) => entry.candidate, preferCachedPricingWithoutSchemas)
  return {
    candidates: [...candidatesByKey.values()],
    schemaRejected: [...rejectedByKey].flatMap(([key, entry]) => (candidatesByKey.has(key) ? [] : [entry])),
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
  candidates?: ExecutionCandidate[];
  /** Destinations left out only for the request's schemas: named in the error when nothing else can be ranked. */
  schemaRejected?: readonly SchemaRejectedCandidate[];
  /** In place of `candidates` and `schemaRejected`: builds them once the router's model list is in, from peers found meanwhile. */
  getCandidates?: () => { candidates: ExecutionCandidate[]; schemaRejected?: readonly SchemaRejectedCandidate[] };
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
    const routerModel = routerModelResolver(await untilAborted(signal, modelsCache.get(client, routingService, peers, node)))
    // Built after the wait, with nothing awaited before a no-candidate error, so it judges the peers known now.
    const pool = args.getCandidates?.() ?? { candidates: args.candidates ?? [], schemaRejected: args.schemaRejected }
    // Send only allowed models the router lists, within its price limits, named the way the router names them.
    const rankable = ({ peer: _peer, ...candidate }: ExecutionCandidate): RouteCandidate[] => {
      const model = routerAllowsModel(allowedModels, candidate) ? routerModel(candidate.serviceId, candidatePricing(candidate)) : null
      return model ? [{ ...candidate, routerModel: model }] : []
    }
    const candidates = pool.candidates.flatMap(rankable)
    if (!candidates.length) {
      // The schemas are to blame only for a destination the router could otherwise have ranked.
      const rejected = pool.schemaRejected?.find(({ candidate }) => rankable(candidate).length > 0)
      if (rejected) throw new NoEligibleCandidatesError('None of the allowed models can enforce the request schema.', rejected.problem)
      if (allowedModels !== undefined && !pool.candidates.some(candidate => routerAllowsModel(allowedModels, candidate))) {
        throw new NoEligibleCandidatesError('None of the allowed models is in this router’s model allow list.')
      }
      throw new NoEligibleCandidatesError('None of the allowed models can be ranked by this router.')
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
        // The refreshed list is kept when the retry, too, stops before any call.
        if (!(retryError instanceof NoEligibleCandidatesError || retryError instanceof InvalidRouterOptionsError)) modelsCache.invalidate(routingService)
        throw retryError
      }
    }
    throw error
  }
}

/** No candidate is left to rank once the buyer's, the key's and the router's model limits apply; nothing was paid.
 * `schemaProblem` is set when one would have been, but for the request's schemas. */
export class NoEligibleCandidatesError extends Error {
  constructor(message: string, readonly schemaProblem?: SchemaProblem) {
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
