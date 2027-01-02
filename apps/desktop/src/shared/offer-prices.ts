/** A model's per-million token prices; null when no seller reported one. */
export type OfferPrices = { inputUsdPerMillion: number | null; outputUsdPerMillion: number | null; cachedInputUsdPerMillion?: number | null };

/**
 * The lowest and highest price per image a seller lists. An image pays every listed price that matches its size,
 * quality and other options, added up: never less than `min`, but possibly more than `max`.
 */
export type ImagePriceRange = { min: number; max: number };

/** Every token price is $0, cached input included (absent counts as $0, as the buyer reads it). */
export function isFreeOffer(offer: OfferPrices): boolean {
  return offer.inputUsdPerMillion === 0 && offer.outputUsdPerMillion === 0 && (offer.cachedInputUsdPerMillion ?? 0) === 0;
}
