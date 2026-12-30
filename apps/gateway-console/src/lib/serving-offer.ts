import type { NetworkModelOffer } from '../api/types'

/** One offer: a seller can serve a model under more than one of its own service names. */
export function offerKey(offer: Pick<NetworkModelOffer, 'peerId' | 'serviceId'>): string {
  return `${offer.peerId.toLowerCase()}:${offer.serviceId}`
}

export function offersOf(offers: readonly NetworkModelOffer[], peerId: string | null | undefined): NetworkModelOffer[] {
  return peerId ? offers.filter((offer) => offer.peerId.toLowerCase() === peerId.toLowerCase()) : []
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
