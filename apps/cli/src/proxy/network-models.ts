// ── Network model catalog ──
// Aggregates the buyer's discovered-peer cache into an OpenAI-style
// /v1/models payload that covers the whole network instead of a single
// pinned seller. Each model id appears once, with the peers that serve it
// (and their pricing) listed under `peers`. Each peer retains its actual
// advertised `serviceId`, which callers use to pin `<peerId>@<serviceId>`.

import {
  buildNetworkServiceOffers,
  compareEffectiveModelReputation,
  effectiveModelReputationScore,
  hasLiveDiffVerdict,
  modelRouteTotalPrice,
  normalizedModelReputationScore,
  rankModelRoutes,
  selectLowestPricedCanonicalOffers,
  type CatalogServiceCapabilities,
  type CatalogServiceProtocol,
  type NetworkServiceOffer,
  type ModelRoutingPreferences,
  type PeerInfo,
} from '@antseed/node'
import { canonicalModelKey, preferredModelDisplayName } from '@antseed/node/model-identity'
import { freeTierProgramForService, isPricedService, type FreeTierProgram } from '@antseed/node/free-tier-program'
import type { RoutingProtocol, ServiceHealth, ServicePerformance } from '@antseed/node'
import type { RouterOptionSpec } from '@antseed/router-core'
import type { RetailPrice, RetailPriceMap } from '@antseed/node/retail-prices'
import { teeTierSatisfies, TEE_VERIFIER_ID, type TeeClassification, type TeeDisclosure, type TeeScope, type TeeTier } from '@antseed/node/tee-status'
import { isRequestedServiceMatch } from './routing.js'
import { videoOfferPrice } from './video-price.js'

export { effectiveModelReputationScore } from '@antseed/node'

export type NetworkModelType = NetworkServiceOffer['type']

/** What a seller's attestation proves for one of its services; empty while none is known. */
export interface TeeOfferFields {
  teeTier?: TeeTier
  /** Hosts the seller's attested config sends this service's prompts to. */
  teeUpstreams?: string[]
  teeDisclosures?: TeeDisclosure[]
  teePlatform?: NonNullable<TeeClassification['platform']>
}

/** The verdict itself, as routing facts and catalog entries both name it. */
export function teeVerdictFields(classification: TeeClassification): Required<Pick<TeeOfferFields, 'teeTier' | 'teeUpstreams' | 'teeDisclosures'>> {
  return {
    teeTier: classification.tier,
    teeUpstreams: classification.upstreamHosts,
    teeDisclosures: classification.disclosures,
  }
}

export function teeOfferFields(classification: TeeClassification | null | undefined): TeeOfferFields {
  if (!classification) return {}
  return {
    ...teeVerdictFields(classification),
    ...(classification.platform ? { teePlatform: classification.platform } : {}),
  }
}

export type NetworkModelPeerOffer = TeeOfferFields & {
  unitBillingModels?: NetworkServiceOffer['unitBillingModels']
  advertisedVerifierIds?: string[]
  /** For a proven TEE seller: whether its model provider is attested too (`end-to-end`) or only the seller (`seller-node`). */
  teeScope?: TeeScope
  peerId: string
  displayName?: string
  provider: string
  serviceId: string
  protocol: CatalogServiceProtocol | null
  protocols: string[]
  type: NetworkModelType
  capabilities?: CatalogServiceCapabilities
  categories?: string[]
  reputationScore: number | null
  effectiveReputationScore: number | null
  onChainReputationScore: number | null
  inputUsdPerMillion?: number
  outputUsdPerMillion?: number
  cachedInputUsdPerMillion?: number
  minImageUsdPerImage?: number
  maxImageUsdPerImage?: number
  /** A video offer's cheapest price per second of video for a plain create, as its billing prices it (`video-price.ts`). */
  videoUsdPerSecond?: number
  /** A fixed charge per video on top of `videoUsdPerSecond`, when its billing has one. */
  videoUsdPerVideo?: number
  /**
   * The seller's free-tier program for this offer: on a free offer its limit,
   * on a priced one the free allowance before the listed price applies.
   */
  freeTier?: FreeTierProgram
  /** The seller's last announced self health check for this offer; failing offers are not listed. */
  health?: ServiceHealth
  /** How the offer served the seller's buyers in the last hour, as the seller measured it. */
  performance?: ServicePerformance
  /**
   * The seller's cheapest offer of a stronger TEE tier than this one for the model, with the next
   * stronger one inside it in turn. A request reaches it only by asking for more than this offer's tier.
   */
  teeOffer?: NetworkModelPeerOffer
}

export type NetworkModelCapabilityCoverage = {
  total_offers: number
  context_length: number
  max_output_tokens: number
  input_modalities: number
  output_modalities: number
  reasoning: number
  tool_use: number
  structured_output: number
  supported_parameters: number
}

/**
 * What the model costs at retail, USD per million tokens, from the price list
 * behind the savings totals. A reference to compare `peers[]` prices with:
 * nobody on the network charges it.
 */
export type NetworkModelReferencePrice = {
  input_usd_per_million?: number
  output_usd_per_million?: number
  cached_input_usd_per_million?: number
}

export type NetworkModelEntry = {
  id: string
  name: string
  aliases: string[]
  object: 'model'
  created: number
  owned_by: 'antseed'
  type: NetworkModelType
  supported_protocols: string[]
  context_length?: number
  max_output_tokens?: number
  architecture?: {
    input_modalities?: string[]
    output_modalities?: string[]
  }
  capabilities?: {
    reasoning?: boolean
    tool_use?: boolean
    structured_output?: boolean
  }
  supported_parameters?: string[]
  /** Speech models: voices every listed offer accepts (each offer lists its own under `capabilities.speech`). */
  voices?: string[]
  capability_coverage: NetworkModelCapabilityCoverage
  /** Text models the retail price list names; absent for any other model, or with no price list. */
  reference_price?: NetworkModelReferencePrice
  peers: NetworkModelPeerOffer[]
}

export type ModelTypeFilter = 'all' | NetworkModelType | 'router' | 'invalid'

/** A routing service, listed under `?type=router`: pin it as `<peerId>@<id>` to have it pick the model. */
export type NetworkRouterEntry = {
  id: string
  name: string
  object: 'model'
  created: number
  owned_by: 'antseed'
  type: 'router'
  peers: Array<{
    peerId: string
    displayName?: string
    provider: string
    serviceId: string
    /** The routing protocol this router speaks, e.g. `irp-suggest`. */
    protocol: RoutingProtocol
    /** Settings the router accepts in a request's `routing` object, by its protocol. */
    options: readonly RouterOptionSpec[]
    /** The `model` to send to use this router. */
    model: string
    priceUsdPerRequest: number | null
    /** Models this router can rank, by service id; null when its model list is unavailable. */
    models: string[] | null
  }>
}

export type NetworkModelBuildOptions = {
  routingPreferences?: ModelRoutingPreferences | null
  peerHealth?: ReadonlyMap<string, {
    cooldownUntil?: number | null
    failureStreak?: number | null
  }>
  /** Only offers it accepts are listed (a gateway routing policy); a model left with none is omitted. */
  offerFilter?: (offer: NetworkServiceOffer) => boolean
  /** How far a seller's passed TEE attestation reaches (null when none passed); the others' offers don't list the TEE verifier. */
  teeScope?: (peer: PeerInfo) => TeeScope | null
  /** The TEE tier a seller's passed attestation earns for this very offer. */
  teeClassification?: (peer: PeerInfo, offer: NetworkServiceOffer) => TeeClassification | null
  /** Whether a request asking for `tier` could be routed to this offer; `teeOffer` names only such ones. */
  teeOfferRoutable?: (offer: NetworkServiceOffer, tier: TeeTier) => boolean
  /** `buildNetworkServiceOffers(peers)`, when the caller already built it. */
  offers?: NetworkServiceOffer[]
  /** Retail prices by canonical model key; text models found there list them as `reference_price`. */
  referencePrices?: RetailPriceMap | null
}

function referencePriceFields(price: RetailPrice): NetworkModelReferencePrice {
  return {
    ...(price.input !== null ? { input_usd_per_million: price.input } : {}),
    ...(price.output !== null ? { output_usd_per_million: price.output } : {}),
    ...(price.cachedInput !== null ? { cached_input_usd_per_million: price.cachedInput } : {}),
  }
}

/** The offer's verifier list and TEE scope: the TEE verifier stays listed only for a seller whose attestation passed. */
function teeFields(
  offer: NetworkServiceOffer,
  peer: PeerInfo | undefined,
  { teeScope: scopeOf, teeClassification: classify }: Pick<NetworkModelBuildOptions, 'teeScope' | 'teeClassification'>,
): Pick<NetworkModelPeerOffer, 'advertisedVerifierIds' | 'teeScope' | keyof TeeOfferFields> {
  if (!scopeOf || !offer.advertisedVerifierIds?.includes(TEE_VERIFIER_ID)) return { advertisedVerifierIds: offer.advertisedVerifierIds }
  const scope = peer ? scopeOf(peer) : null
  return scope
    ? { advertisedVerifierIds: offer.advertisedVerifierIds, teeScope: scope, ...(peer ? teeOfferFields(classify?.(peer, offer)) : {}) }
    : { advertisedVerifierIds: offer.advertisedVerifierIds.filter((id) => id !== TEE_VERIFIER_ID) }
}

/**
 * A seller's offers above the TEE tier of the one listed: the cheapest of them, then the cheapest above
 * that one's tier. Each is where a request goes that asks for more than the one before it.
 */
function strongerTeeOffers(
  listed: NetworkServiceOffer,
  offers: readonly NetworkServiceOffer[],
  tierOf: (offer: NetworkServiceOffer) => TeeTier,
  routable: NetworkModelBuildOptions['teeOfferRoutable'] = () => true,
): NetworkServiceOffer[] {
  const above = (offer: NetworkServiceOffer) => (other: NetworkServiceOffer): boolean => !teeTierSatisfies(tierOf(offer), tierOf(other))
  const chain: NetworkServiceOffer[] = []
  let left = offers.filter(above(listed)).filter((offer) => routable(offer, tierOf(offer)))
  for (;;) {
    const [next] = selectLowestPricedCanonicalOffers(left)
    if (!next) return chain
    chain.push(next)
    left = left.filter(above(next))
  }
}

/** Which type a model merged from offers of several is, most general client first; the others' offers aren't listed under it. */
const MODEL_TYPE_ORDER: ReadonlyArray<NetworkServiceOffer['type']> = ['text', 'image', 'decision', 'video', 'speech']

function mergedModelType(offers: readonly NetworkServiceOffer[]): NetworkServiceOffer['type'] {
  return MODEL_TYPE_ORDER.find((type) => offers.some((offer) => offer.type === type)) ?? 'text'
}

function normalizedModelAlias(serviceId: string): string {
  let value = serviceId.trim().toLowerCase()
  const slash = value.lastIndexOf('/')
  if (slash >= 0) value = value.slice(slash + 1)
  return value.replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Buyer trust score as set by the node (0-100), or `null` when unscored. */
function onChainReputationScore(peer: PeerInfo | undefined): number | null {
  const score = peer?.onChainReputationScore
  return typeof score === 'number' && Number.isFinite(score) ? score : null
}

function countReported<T>(values: Array<T | undefined>): number {
  return values.filter((value) => value !== undefined).length
}

function guaranteedMinimum(values: Array<number | undefined>): number | undefined {
  return values.every((value) => value !== undefined) ? Math.min(...values as number[]) : undefined
}

function guaranteedBoolean(values: Array<boolean | undefined>): boolean | undefined {
  return values.every((value) => value !== undefined) ? values.every(Boolean) : undefined
}

function guaranteedIntersection(values: Array<string[] | undefined>): string[] | undefined {
  if (!values.every((value) => value !== undefined)) return undefined
  const [first = [], ...rest] = values as string[][]
  return [...new Set(first)].filter((value) => rest.every((items) => items.includes(value))).sort((a, b) => a.localeCompare(b))
}

function aggregateModelCapabilities(entry: NetworkModelEntry): void {
  const capabilities = entry.peers.map((peer) => peer.capabilities)
  const contextWindows = capabilities.map((value) => value?.contextWindow)
  const maxOutputTokens = capabilities.map((value) => value?.maxOutputTokens)
  const inputModalities = capabilities.map((value) => value?.inputs)
  const outputModalities = capabilities.map((value) => value?.outputs)
  const reasoning = capabilities.map((value) => value?.reasoning)
  const toolUse = capabilities.map((value) => value?.toolUse)
  const structuredOutput = capabilities.map((value) => value?.structuredOutput)
  const supportedParameters = capabilities.map((value) => value?.supportedParameters)
  const voices = entry.type === 'speech' ? guaranteedIntersection(capabilities.map((value) => value?.speech?.voices)) : undefined

  entry.supported_protocols = [...new Set(entry.peers.flatMap((peer) => [peer.protocol, ...peer.protocols]))]
    .filter((protocol): protocol is string => Boolean(protocol))
    .sort((a, b) => a.localeCompare(b))
  entry.capability_coverage = {
    total_offers: entry.peers.length,
    context_length: countReported(contextWindows),
    max_output_tokens: countReported(maxOutputTokens),
    input_modalities: countReported(inputModalities),
    output_modalities: countReported(outputModalities),
    reasoning: countReported(reasoning),
    tool_use: countReported(toolUse),
    structured_output: countReported(structuredOutput),
    supported_parameters: countReported(supportedParameters),
  }

  const contextLength = guaranteedMinimum(contextWindows)
  const maxOutput = guaranteedMinimum(maxOutputTokens)
  const inputs = guaranteedIntersection(inputModalities)
  const outputs = guaranteedIntersection(outputModalities)
  const guaranteedReasoning = guaranteedBoolean(reasoning)
  const guaranteedToolUse = guaranteedBoolean(toolUse)
  const guaranteedStructuredOutput = guaranteedBoolean(structuredOutput)
  const parameters = guaranteedIntersection(supportedParameters)

  if (contextLength !== undefined) entry.context_length = contextLength
  if (maxOutput !== undefined) entry.max_output_tokens = maxOutput
  if (inputs !== undefined || outputs !== undefined) {
    entry.architecture = {
      ...(inputs !== undefined ? { input_modalities: inputs } : {}),
      ...(outputs !== undefined ? { output_modalities: outputs } : {}),
    }
  }
  if (guaranteedReasoning !== undefined || guaranteedToolUse !== undefined || guaranteedStructuredOutput !== undefined) {
    entry.capabilities = {
      ...(guaranteedReasoning !== undefined ? { reasoning: guaranteedReasoning } : {}),
      ...(guaranteedToolUse !== undefined ? { tool_use: guaranteedToolUse } : {}),
      ...(guaranteedStructuredOutput !== undefined ? { structured_output: guaranteedStructuredOutput } : {}),
    }
  }
  if (parameters !== undefined) entry.supported_parameters = parameters
  if (voices !== undefined) entry.voices = voices
}

/** Maps a `?type=` query value to a filter; absent/empty means "all". */
export function parseModelTypeFilter(raw: string | null): ModelTypeFilter {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value === '') return 'all'
  if (value === 'image' || value === 'images') return 'image'
  if (value === 'video' || value === 'videos') return 'video'
  if (value === 'speech' || value === 'tts') return 'speech'
  if (value === 'text') return 'text'
  if (value === 'decision' || value === 'decisions') return 'decision'
  if (value === 'router' || value === 'routers') return 'router'
  return 'invalid'
}

/**
 * One entry per canonical model across all discovered peers. Cosmetic naming
 * variants and conservative family aliases are grouped together, while each
 * peer offer retains its actual advertised service id for explicit routing.
 */
export function buildNetworkModels(
  peers: PeerInfo[],
  nowMs: number,
  options: NetworkModelBuildOptions = {},
): NetworkModelEntry[] {
  const created = Math.floor(nowMs / 1000)
  const byModelKey = new Map<string, NetworkModelEntry>()
  // Trust score when the node scored the peer, else the seller-reported score.
  const normalizedReputationByPeerId = new Map<string, number | null>()
  const peerById = new Map<string, PeerInfo>(peers.map((peer) => [peer.peerId, peer]))
  for (const peer of peers) {
    normalizedReputationByPeerId.set(peer.peerId, normalizedModelReputationScore(peer))
  }

  const offerFilter = options.offerFilter
  const discoveredOffers = options.offers ?? buildNetworkServiceOffers(peers)
  const offersByModel = new Map<string, NetworkServiceOffer[]>()
  for (const offer of offerFilter ? discoveredOffers.filter(offerFilter) : discoveredOffers) {
    const key = canonicalModelKey(offer.serviceId)
    if (!key) continue
    const modelOffers = offersByModel.get(key)
    if (modelOffers) modelOffers.push(offer)
    else offersByModel.set(key, [offer])
  }
  // The type comes first: a request for the model can't be sent to an offer of another, so none of those is
  // chosen, priced or scored below.
  const typeByModel = new Map([...offersByModel].map(([key, offers]) => [key, mergedModelType(offers)]))
  const allOffers = [...offersByModel].flatMap(([key, offers]) => offers.filter((offer) => offer.type === typeByModel.get(key)))
  const offersByPeerModel = new Map<string, NetworkServiceOffer[]>()
  for (const offer of allOffers) {
    const key = canonicalModelKey(offer.serviceId)
    const peerModelKey = `${offer.peerId}\u0000${key}`
    const duplicateOffers = offersByPeerModel.get(peerModelKey) ?? []
    duplicateOffers.push(offer)
    offersByPeerModel.set(peerModelKey, duplicateOffers)
  }

  const teeOf = new Map<NetworkServiceOffer, ReturnType<typeof teeFields>>()
  const peerOffer = (offer: NetworkServiceOffer, peer: PeerInfo | undefined): NetworkModelPeerOffer => {
    const priced = isPricedService({
      ...offer,
      unitBillingModels: offer.unitBillingModels ?? peer?.providerServiceUnitBillingModels?.[offer.provider]?.services?.[offer.serviceId],
    })
    const freeTier = freeTierProgramForService(peer?.capabilities, offer.serviceId, priced, { video: offer.type === 'video' })
    const video = offer.type === 'video' ? videoOfferPrice(offer) : null
    return {
      ...teeOf.get(offer),
      peerId: offer.peerId,
      ...(offer.displayName ? { displayName: offer.displayName } : {}),
      provider: offer.provider,
      serviceId: offer.serviceId,
      protocol: offer.protocol,
      protocols: offer.protocols,
      type: offer.type,
      ...(offer.unitBillingModels ? { unitBillingModels: offer.unitBillingModels } : {}),
      ...(offer.capabilities ? { capabilities: offer.capabilities } : {}),
      ...(offer.categories ? { categories: offer.categories } : {}),
      reputationScore: normalizedReputationByPeerId.get(offer.peerId) ?? null,
      effectiveReputationScore: normalizedReputationByPeerId.get(offer.peerId) ?? null,
      onChainReputationScore: onChainReputationScore(peer),
      ...(offer.inputUsdPerMillion !== undefined ? { inputUsdPerMillion: offer.inputUsdPerMillion } : {}),
      ...(offer.outputUsdPerMillion !== undefined ? { outputUsdPerMillion: offer.outputUsdPerMillion } : {}),
      ...(offer.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: offer.cachedInputUsdPerMillion } : {}),
      ...(offer.minImageUsdPerImage !== undefined ? { minImageUsdPerImage: offer.minImageUsdPerImage } : {}),
      ...(offer.maxImageUsdPerImage !== undefined ? { maxImageUsdPerImage: offer.maxImageUsdPerImage } : {}),
      ...(video ? { videoUsdPerSecond: video.perSecondUsd, ...(video.perVideoUsd > 0 ? { videoUsdPerVideo: video.perVideoUsd } : {}) } : {}),
      ...(freeTier ? { freeTier } : {}),
      ...(offer.health ? { health: offer.health } : {}),
      ...(offer.performance ? { performance: offer.performance } : {}),
    }
  }
  const selectedOffers = new Set(selectLowestPricedCanonicalOffers(allOffers))
  const tierOf = (offer: NetworkServiceOffer): TeeTier => teeOf.get(offer)?.teeTier ?? 'none'
  /** Each model's sellers: the offer listed, and those of the seller's a request for the model's listed id can reach. */
  const sellersOf = new Map<NetworkModelEntry, Array<{ listed: NetworkModelPeerOffer; offer: NetworkServiceOffer; offers: NetworkServiceOffer[] }>>()
  for (const duplicateOffers of offersByPeerModel.values()) {
    const offer = duplicateOffers.find((candidate) => selectedOffers.has(candidate))
    if (!offer) continue
    const key = canonicalModelKey(offer.serviceId)
    if (!key) continue
    let entry = byModelKey.get(key)
    const sellers = (entry && sellersOf.get(entry)) ?? []
    if (!entry) {
      entry = {
        id: offer.serviceId,
        name: preferredModelDisplayName(offer.serviceId),
        aliases: [],
        object: 'model',
        created,
        owned_by: 'antseed',
        type: offer.type,
        supported_protocols: [],
        capability_coverage: {
          total_offers: 0,
          context_length: 0,
          max_output_tokens: 0,
          input_modalities: 0,
          output_modalities: 0,
          reasoning: 0,
          tool_use: 0,
          structured_output: 0,
          supported_parameters: 0,
        },
        peers: [],
      }
      byModelKey.set(key, entry)
      sellersOf.set(entry, sellers)
    }
    for (const duplicate of duplicateOffers) {
      entry.aliases.push(normalizedModelAlias(duplicate.serviceId), key)
    }
    const peer = peerById.get(offer.peerId)
    for (const duplicate of duplicateOffers) teeOf.set(duplicate, teeFields(duplicate, peer, options))
    const listed = peerOffer(offer, peer)
    entry.peers.push(listed)
    const { id } = entry
    sellers.push({ listed, offer, offers: duplicateOffers.filter(({ serviceId }) => isRequestedServiceMatch(serviceId, id)) })
  }

  // The list prices tokens, so only text models compare with it.
  for (const [key, entry] of byModelKey) {
    const price = entry.type === 'text' ? options.referencePrices?.get(key) : undefined
    if (price) entry.reference_price = referencePriceFields(price)
  }

  const entries = [...byModelKey.values()]
  for (const entry of entries) {
    entry.aliases = [...new Set(entry.aliases.filter(Boolean))].sort((a, b) => a.localeCompare(b))
    const sellers = sellersOf.get(entry) ?? []
    const teeOffers: NetworkModelPeerOffer[] = []
    for (const { listed, offer, offers } of sellers) {
      let holder = listed
      for (const teeOffer of strongerTeeOffers(offer, offers, tierOf, options.teeOfferRoutable)) {
        holder = holder.teeOffer = peerOffer(teeOffer, peerById.get(offer.peerId))
        teeOffers.push(holder)
      }
    }
    const listedCaching = entry.peers.some((peer) => peer.cachedInputUsdPerMillion !== undefined)
    // A `teeOffer` competes with each seller's cheapest offer at its tier, as in a list for that tier.
    const cachingByTier = new Map<TeeTier, boolean>()
    const cachingAt = (tier: TeeTier): boolean => {
      const known = cachingByTier.get(tier)
      if (known !== undefined) return known
      const caching = sellers.some(({ offers }) => selectLowestPricedCanonicalOffers(offers.filter((offer) => teeTierSatisfies(tierOf(offer), tier) && (options.teeOfferRoutable?.(offer, tier) ?? true)))[0]?.cachedInputUsdPerMillion !== undefined)
      cachingByTier.set(tier, caching)
      return caching
    }
    for (const [peer, modelHasCachedInputPricing] of [
      ...entry.peers.map((listed) => [listed, listedCaching] as const),
      ...teeOffers.map((teeOffer) => [teeOffer, cachingAt(teeOffer.teeTier ?? 'none')] as const),
    ]) {
      peer.effectiveReputationScore = effectiveModelReputationScore(
        normalizedReputationByPeerId.get(peer.peerId) ?? null,
        peer.cachedInputUsdPerMillion !== undefined,
        modelHasCachedInputPricing,
        modelRouteTotalPrice(peer) === 0,
        hasLiveDiffVerdict(peerById.get(peer.peerId), peer.serviceId, nowMs),
      )
    }
    if (options.routingPreferences) {
      const ranked = rankModelRoutes(entry.peers.map((offer) => {
        const health = options.peerHealth?.get(offer.peerId)
          ?? options.peerHealth?.get(offer.peerId.toLowerCase())
        return {
          ...offer,
          sourceOffer: offer,
          peerCooldownUntil: health?.cooldownUntil ?? null,
          peerFailureStreak: health?.failureStreak ?? 0,
        }
      }), options.routingPreferences, nowMs, { rotationKey: entry.id, advance: false })
      entry.peers = ranked.map(({ sourceOffer }) => sourceOffer)
    } else {
      entry.peers.sort(compareEffectiveModelReputation)
    }
    aggregateModelCapabilities(entry)
  }
  entries.sort((a, b) => a.id.localeCompare(b.id))
  return entries
}
