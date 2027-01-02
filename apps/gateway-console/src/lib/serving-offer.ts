import type { NetworkModelOffer, RoutePreview } from '../api/types'

/** One offer: a seller can serve a model through more than one provider, under the same service name or another. */
export function offerKey(offer: Pick<NetworkModelOffer, 'peerId' | 'provider' | 'serviceId'>): string {
  return `${offer.peerId.toLowerCase()}:${offer.provider}:${offer.serviceId}`
}

/** One seller's offers: at least one. */
export type SellerOffers = [NetworkModelOffer, ...NetworkModelOffer[]]

/** Every seller's offers, by its peer id in lower case. */
export function offersBySeller(offers: readonly NetworkModelOffer[]): Map<string, SellerOffers> {
  const bySeller = new Map<string, SellerOffers>()
  for (const offer of offers) {
    const peerId = offer.peerId.toLowerCase()
    const own = bySeller.get(peerId)
    if (own) own.push(offer)
    else bySeller.set(peerId, [offer])
  }
  return bySeller
}

function offersOf(offers: readonly NetworkModelOffer[], peerId: string | null | undefined): NetworkModelOffer[] {
  return peerId ? offers.filter((offer) => offer.peerId.toLowerCase() === peerId.toLowerCase()) : []
}

/**
 * The offer a request to this seller goes to under a policy that asks for a TEE level: of its offers that
 * meet it (`offers`), the first, since a seller's are listed cheapest first and each next one is of a stronger level.
 */
export function levelOfferOf(offers: readonly NetworkModelOffer[], peerId: string | null | undefined): NetworkModelOffer | null {
  return offersOf(offers, peerId)[0] ?? null
}

/** Whether a listed rate still stands: null is a rate there isn't, not one of zero, and a preview that leaves it out says nothing. */
function stands(previewed: number | null | undefined, listed: number | null | undefined): boolean {
  return previewed === undefined || previewed === (listed ?? null)
}

function sameHosts(previewed: readonly string[] | undefined, listed: readonly string[] | undefined): boolean {
  if (!previewed || !listed) return true
  const normalized = (hosts: readonly string[]) => new Set(hosts.map((host) => host.trim().toLowerCase()))
  const [a, b] = [normalized(previewed), normalized(listed)]
  return a.size === b.size && [...a].every((host) => b.has(host))
}

/** Whether this is the offer the preview would send the seller's requests to, as far as it says. */
export function isPreviewed(offer: NetworkModelOffer, candidate: RoutePreview['candidates'][number]): boolean {
  return (candidate.teeTier === undefined || offer.teeTier === undefined || candidate.teeTier === offer.teeTier)
    && sameHosts(candidate.teeUpstreams, offer.teeUpstreams)
    // Cached input with no rate of its own is charged as ordinary input, whose rate has to stand as well.
    && (candidate.cachedInputUsdPerMillion === undefined || (candidate.cachedInputUsdPerMillion ?? offer.inputUsdPerMillion) === (offer.cachedInputUsdPerMillion ?? offer.inputUsdPerMillion))
    && stands(candidate.inputUsdPerMillion, offer.inputUsdPerMillion)
    && stands(candidate.outputUsdPerMillion, offer.outputUsdPerMillion)
}

/**
 * The offer a request to this seller goes to, or null when the seller serves the
 * model under several services: each has its own price and TEE proof, and only
 * the buyer knows which one it will pick.
 */
export function onlyOfferOf(offers: readonly NetworkModelOffer[], peerId: string | null | undefined): NetworkModelOffer | null {
  const own = offersOf(offers, peerId)
  return own.length === 1 ? own[0]! : null
}
