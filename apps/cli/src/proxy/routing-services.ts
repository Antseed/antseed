import { buildNetworkServiceOffers, evaluateUnitBilling, isRouteFreeByPrice, routingProtocolOf, routingWireProtocol, validateUnitBillingModelForProtocolV1, type AntseedNode, type PeerInfo, type RoutingProtocol, type RoutingServiceTarget } from '@antseed/node'
import { candidatePricing, routerModelResolver, routingClientAdapter, type ModelRoutingClientApi } from '@antseed/router-core'
import { RoutingModelsCache } from './router-execution.js'
import { offerForChat } from './routing.js'

type PeerProvider = NonNullable<PeerInfo['metadata']>['providers'][number]

/**
 * The routing services a peer advertises, of any routing protocol. A protocol whose requests
 * name no service is skipped when the peer advertises more than one service of it (buyers
 * cannot address them).
 */
export function routingServicesOf(peer: PeerInfo): Array<{ provider: PeerProvider; serviceId: string; protocol: RoutingProtocol }> {
  const all = (peer.metadata?.providers ?? []).flatMap(provider => provider.services.flatMap(serviceId => {
    const protocol = routingProtocolOf(provider.serviceApiProtocols?.[serviceId])
    return protocol ? [{ provider, serviceId, protocol }] : []
  }))
  return all.filter(entry => !routingWireProtocol(entry.protocol).oneServicePerSeller
    || all.filter(other => other.protocol === entry.protocol).length === 1)
}

/** Canonical comparison key for a routing service id (exact, case-insensitive, without collapsing model aliases). */
function routingServiceIdKey(id: string): string {
  return id.trim().toLowerCase()
}

/** The routing service a `<peerId>@<serviceId>` pin names, when that peer advertises it as a routing service. */
export function findPinnedRoutingService(peers: PeerInfo[], peerId: string, serviceId: string): RoutingServiceTarget | null {
  const peer = peers.find(candidate => candidate.peerId.toLowerCase() === peerId.toLowerCase())
  const wanted = routingServiceIdKey(serviceId)
  const routing = peer ? routingServicesOf(peer).find(entry => routingServiceIdKey(entry.serviceId) === wanted) : undefined
  if (!peer || !routing) return null
  return { peerId: peer.peerId, provider: routing.provider.provider, serviceId: routing.serviceId }
}

/** What one ranking costs, in USDC base units, by the service's announced billing; null when it cannot be read. */
function rankingPriceUsdc(peer: PeerInfo, { provider, serviceId, protocol }: ReturnType<typeof routingServicesOf>[number]): bigint | null {
  const model = provider.serviceUnitBillingModels?.[serviceId]?.[protocol]
  if (!model || validateUnitBillingModelForProtocolV1(protocol, model).length) return null
  try {
    return evaluateUnitBilling(model, { sellerPeerId: peer.peerId, provider: provider.provider, service: serviceId, serviceApiProtocol: protocol }, { units: { completed_requests: 1 } })
  } catch {
    return null
  }
}

/**
 * Whether one ranking from `(provider, serviceId)` on `peer` is free under both
 * the routing service's unit-billing evaluation and `buyer-core`'s billing free
 * predicate (`isRouteFreeByPrice`, which also verifies zero token pricing so a
 * $0 ranking quote with paid or unknown token pricing cannot enter reserve negotiation).
 */
export function routingServiceFreeStatus(peer: PeerInfo, provider: string, serviceId: string): 'free' | 'paid' | 'unknown' {
  const wantedService = routingServiceIdKey(serviceId)
  const entry = routingServicesOf(peer).find(
    (candidate) => candidate.provider.provider === provider && routingServiceIdKey(candidate.serviceId) === wantedService,
  )
  if (!entry) return 'unknown'
  const price = rankingPriceUsdc(peer, entry)
  if (price === null) return 'unknown'
  if (price > 0n) return 'paid'
  return isRouteFreeByPrice(peer, entry.provider.provider, entry.serviceId, entry.protocol) ? 'free' : 'paid'
}

/** Offers as chat uses them, since a router picks models for chat, also ones a seller announces first over another API. */
export function chatOffersOf(peers: PeerInfo[], offers = buildNetworkServiceOffers(peers)) {
  const peerById = new Map<string, PeerInfo>(peers.map(peer => [peer.peerId, peer]))
  return offers.map((offer) => {
    const peer = peerById.get(offer.peerId)
    return peer ? offerForChat(peer, offer, 'openai-chat-completions') : offer
  })
}

export async function buildRoutingServices(
  peers: PeerInfo[],
  client: ModelRoutingClientApi,
  node: Pick<AntseedNode, 'sendRequest'>,
  modelsCache = new RoutingModelsCache(),
  chatOffers = chatOffersOf(peers),
) {
  const services = peers.flatMap(peer => routingServicesOf(peer).flatMap((entry) => {
    const price = rankingPriceUsdc(peer, entry)
    if (price === null) return []
    const target = { peerId: peer.peerId, provider: entry.provider.provider, serviceId: entry.serviceId }
    return [{ peer, target, protocol: entry.protocol, priceMicroUsdc: price.toString() }]
  }))
  return Promise.all(services.map(async ({ peer, target, protocol, priceMicroUsdc }) => {
    const service = {
      ...target, protocol,
      // The settings this router's protocol accepts with each ranking, for hosts to render.
      options: routingClientAdapter(protocol).options,
      label: peer.displayName || target.provider, sellerName: peer.displayName || target.provider, priceMicroUsdc,
    }
    try {
      const resolveModel = routerModelResolver(await modelsCache.get(client, target, peers, node))
      const models = [...new Map(chatOffers.filter(offer => offer.type === 'text' && resolveModel(offer.serviceId, offerPricing(offer)))
        .map(({ provider, serviceId }) => [JSON.stringify([provider, serviceId]), { provider, serviceId }])).values()]
      return { ...service, catalog: { models }, catalogExpiresAt: modelsCache.expiresAt(target), catalogError: undefined }
    } catch (error) {
      return { ...service, catalog: undefined, catalogExpiresAt: undefined, catalogError: error instanceof Error ? error.message : 'Router models unavailable' }
    }
  }))
}

/** Candidate pricing for an offer, when it has token prices; the router's price limits only apply to priced offers. */
function offerPricing(offer: { inputUsdPerMillion?: number; outputUsdPerMillion?: number; cachedInputUsdPerMillion?: number }) {
  if (offer.inputUsdPerMillion === undefined || offer.outputUsdPerMillion === undefined) return undefined
  return candidatePricing({ inputUsdPerMillion: offer.inputUsdPerMillion, outputUsdPerMillion: offer.outputUsdPerMillion,
    ...(offer.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: offer.cachedInputUsdPerMillion } : {}) })
}
