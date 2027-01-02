import { teeOfferAt, teeOfferChain, type TeeRequirement, type TeeTier } from '@antseed/node/tee-status'
import type { ChatModel, ChatModelPeer, RoutePreview, RouteSelection } from '../api/types'
import { bestTee, meetsTeeLevel, pinRefused } from './tee'

/** Filters and orderings for the chat's model and seller pickers (like the desktop app's model browser). */

export type ModelFilter = 'free' | 'tools' | 'reasoning' | 'vision' | 'tee'
export type ModelSort = 'popular' | 'price' | 'name'
export type PeerFilter = 'free' | 'tools' | 'tee'
export type PeerSort = 'auto' | 'price' | 'trust'

export const MODEL_FILTERS: Array<{ id: ModelFilter; label: string }> = [
  { id: 'free', label: 'Free' },
  { id: 'tools', label: 'Tools' },
  { id: 'reasoning', label: 'Reasoning' },
  { id: 'vision', label: 'Vision' },
  { id: 'tee', label: 'TEE' },
]
export const MODEL_SORTS: Array<{ id: ModelSort; label: string }> = [
  { id: 'popular', label: 'Most sellers' },
  { id: 'price', label: 'Cheapest' },
  { id: 'name', label: 'Name' },
]
export const PEER_FILTERS: Array<{ id: PeerFilter; label: string }> = [
  { id: 'free', label: 'Free' },
  { id: 'tools', label: 'Tools' },
  { id: 'tee', label: 'TEE' },
]
export const PEER_SORTS: Array<{ id: PeerSort; label: string }> = [
  { id: 'auto', label: 'Routing order' },
  { id: 'price', label: 'Cheapest' },
  { id: 'trust', label: 'Trust' },
]

type Priced = {
  inputUsdPerMillion?: number | null
  outputUsdPerMillion?: number | null
  cachedInputUsdPerMillion?: number | null
  freeTier?: { base: { stakersOnly?: boolean } } | null
}

/** Free to everyone: no token price (cached input included), and not reserved for the seller's stakers. */
export function isFreeOffer(offer: Priced): boolean {
  return offer.inputUsdPerMillion === 0 && offer.outputUsdPerMillion === 0
    && (offer.cachedInputUsdPerMillion ?? 0) === 0 && !offer.freeTier?.base.stakersOnly
}

/** Free only to buyers staked on its seller; others pay its price, or are not served. */
export function isStakerFreeOffer(offer: Priced): boolean {
  return offer.freeTier?.base.stakersOnly === true
}

/** Input + output per million, for ordering; unknown prices last. */
function totalPrice(offer: Priced): number {
  if (offer.inputUsdPerMillion == null || offer.outputUsdPerMillion == null) return Number.POSITIVE_INFINITY
  return offer.inputUsdPerMillion + offer.outputUsdPerMillion
}

/** A seller's offers of a model: its cheapest, then each of a stronger TEE level. */
const offersOf = (peer: ChatModelPeer): ChatModelPeer[] => teeOfferChain(peer)

/** The seller's offer a request for this TEE level gets: its cheapest that meets it. */
export function offerAt(peer: ChatModelPeer | undefined, level: TeeRequirement): ChatModelPeer | null {
  return teeOfferAt(peer, level) ?? null
}

/** The offer a chat pinned to the seller at this level is sent to: one that meets it, else one without a tier yet, which is checked on the connection. */
export function pinnedOfferAt(peer: ChatModelPeer | undefined, level: TeeRequirement): ChatModelPeer | null {
  return offerAt(peer, level) ?? (peer && peer.teeTier === undefined ? peer : null)
}

/** The best TEE tier any of the model's offers (only its free ones, with `free`) earns, and every host that tier's sellers send prompts to. */
export function chatModelTee(model: Pick<ChatModel, 'peers'>, free = false): { teeTier: TeeTier; teeUpstreams: string[] } {
  const tee = bestTee(model.peers.flatMap(offersOf).filter((offer) => !free || isFreeOffer(offer)))
  return tee.teeTier === 'none' ? { teeTier: 'none', teeUpstreams: [] } : tee
}

function modelMatches(model: ChatModel, filter: ModelFilter, filters: ReadonlySet<ModelFilter>): boolean {
  if (filter === 'free') return model.free
  if (filter === 'tools') return model.toolUse
  if (filter === 'reasoning') return model.reasoning
  if (filter === 'vision') return model.vision
  // With Free as well, one offer has to be both.
  return meetsTeeLevel(chatModelTee(model, filters.has('free')).teeTier, 'sealed')
}

/** Models passing every chosen filter, in the chosen order. */
export function pickModels(models: readonly ChatModel[], filters: ReadonlySet<ModelFilter>, sort: ModelSort): ChatModel[] {
  const kept = models.filter((model) => [...filters].every((filter) => modelMatches(model, filter, filters)))
  return kept.sort((a, b) => {
    if (sort === 'price') return totalPrice(a) - totalPrice(b) || b.offers - a.offers
    if (sort === 'name') return a.name.localeCompare(b.name)
    return b.offers - a.offers || a.name.localeCompare(b.name)
  })
}

/** How routing judges one seller right now, from the gateway's route preview for the chat key. */
export interface PeerVerdict {
  rank: number | null
  eligible: boolean
  reasons: string[]
  /** Eligible sellers: what routing has seen of them. */
  selection: RouteSelection | null
}

export function verdictsFrom(preview: RoutePreview | undefined): Map<string, PeerVerdict> {
  const verdicts = new Map<string, PeerVerdict>()
  for (const candidate of preview?.candidates ?? []) {
    verdicts.set(candidate.peerId.toLowerCase(), { rank: candidate.rank, eligible: candidate.eligible, reasons: candidate.reasons, selection: candidate.selection })
  }
  return verdicts
}

/** The seller automatic routing would try first, or null when none is eligible (or the preview is not in). */
export function autoPick(preview: RoutePreview | undefined): RoutePreview['candidates'][number] | null {
  if (!preview?.modelAllowed) return null
  return [...preview.candidates].filter((candidate) => candidate.eligible && candidate.rank !== null)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))[0] ?? null
}

/** The seller to answer again instead of `served`, at the same TEE level: the next one routing ranks, else another a pin can reach. One without a tier yet only when routing ranks it: it is checked on the connection. Null when there is none. */
export function nextSeller(peers: readonly ChatModelPeer[], preview: RoutePreview | undefined, served: string, level: TeeRequirement = 'none'): string | null {
  const verdicts = verdictsFrom(preview)
  const verdictOf = (id: string) => verdicts.get(id.toLowerCase())
  const mayMeet = (peer: ChatModelPeer) => {
    const candidate = preview?.candidates.find((entry) => entry.peerId.toLowerCase() === peer.peerId.toLowerCase())
    return peer.teeTier === undefined && candidate?.eligible === true && candidate.rank !== null
      && (candidate.teeTier === undefined || meetsTeeLevel(candidate.teeTier, level))
  }
  const reachable = peers.filter((peer) => offerAt(peer, level) || mayMeet(peer)).map((peer) => peer.peerId).filter((id) => id.toLowerCase() !== served.toLowerCase() && !pinRefused(preview, id))
  const rank = (id: string) => (verdictOf(id)?.eligible ? verdictOf(id)?.rank : null) ?? Number.POSITIVE_INFINITY
  return reachable.reduce<string | null>((next, id) => (next === null || rank(id) < rank(next) ? id : next), null)
}

function peerMatches(peer: ChatModelPeer, filter: PeerFilter): boolean {
  if (filter === 'free') return isFreeOffer(peer)
  if (filter === 'tools') return peer.toolUse
  return (peer.teeTier ?? 'none') !== 'none'
}

/**
 * Sellers' offers passing every chosen filter, each judged on its own price, tier and tools. "Routing order" lists the ones
 * automatic routing would use in its order, then the ones it skips (by trust).
 */
export function pickPeers(
  peers: readonly ChatModelPeer[],
  filters: ReadonlySet<PeerFilter>,
  sort: PeerSort,
  verdicts: ReadonlyMap<string, PeerVerdict>,
): ChatModelPeer[] {
  const kept = peers.flatMap(offersOf).filter((peer) => [...filters].every((filter) => peerMatches(peer, filter)))
  const byTrust = (a: ChatModelPeer, b: ChatModelPeer) => (b.reputation ?? -1) - (a.reputation ?? -1)
  return kept.sort((a, b) => {
    if (sort === 'price') return totalPrice(a) - totalPrice(b) || byTrust(a, b)
    if (sort === 'trust') return byTrust(a, b)
    const va = verdicts.get(a.peerId)
    const vb = verdicts.get(b.peerId)
    const rank = (verdict: PeerVerdict | undefined) => (verdict?.eligible && verdict.rank !== null ? verdict.rank : Number.POSITIVE_INFINITY)
    return rank(va) - rank(vb) || byTrust(a, b)
  })
}
