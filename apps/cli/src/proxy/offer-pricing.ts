import {
  estimateTokensFromBytesSampled,
  maxLevelPrices,
  selectPricingLevel,
  type ContextPricingTier,
  type RouterPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'

/** The token prices an offer advertises, flat or with a cache-write price and context tiers. */
export interface TokenPricedOffer {
  inputUsdPerMillion?: number
  outputUsdPerMillion?: number
  cachedInputUsdPerMillion?: number
  cacheWriteUsdPerMillion?: number
  contextTiers?: readonly ContextPricingTier[]
}

/** The offer's token pricing, or null when it has no input and output price. */
export function offerTokenPricing(offer: TokenPricedOffer): TokenPricingUsdPerMillion | null {
  if (offer.inputUsdPerMillion === undefined || offer.outputUsdPerMillion === undefined) return null
  return {
    inputUsdPerMillion: offer.inputUsdPerMillion,
    outputUsdPerMillion: offer.outputUsdPerMillion,
    ...(offer.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: offer.cachedInputUsdPerMillion } : {}),
    ...(offer.cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion: offer.cacheWriteUsdPerMillion } : {}),
    ...(offer.contextTiers !== undefined ? { contextTiers: offer.contextTiers } : {}),
  }
}

/** The highest price of each kind over every level, for caps; cached and cache-write only where advertised (null otherwise). */
export interface WorstCaseOfferPrices {
  input: number | null
  output: number | null
  cached: number | null
  cacheWrite: number | null
}

/**
 * The worst-case prices an offer can charge (upper bounds and caps, D13 kind
 * b): input and output at the most expensive level, and the cached and
 * cache-write prices of the levels that advertise one. A level without a
 * cached price bills reads at its input, which the input cap bounds.
 */
export function worstCaseOfferPrices(offer: TokenPricedOffer): WorstCaseOfferPrices {
  const pricing = offerTokenPricing(offer)
  if (!pricing) {
    return {
      input: offer.inputUsdPerMillion ?? null,
      output: offer.outputUsdPerMillion ?? null,
      cached: offer.cachedInputUsdPerMillion ?? null,
      cacheWrite: offer.cacheWriteUsdPerMillion ?? null,
    }
  }
  const max = maxLevelPrices(pricing)
  return { input: max.input, output: max.output, cached: max.cached ?? null, cacheWrite: max.cacheWrite ?? null }
}

/** The worst-case pricing a router's price limits judge an offer by: cache reads at the worst advertised cached price, else the worst input. */
export function worstCaseRouterPricing(offer: TokenPricedOffer): RouterPricing | undefined {
  const pricing = offerTokenPricing(offer)
  if (!pricing) return undefined
  const max = maxLevelPrices(pricing)
  return { inputUsdPerMillion: max.input, cachedInputUsdPerMillion: max.cached ?? max.input, outputUsdPerMillion: max.output }
}

/** Prices of the level one request is priced at; `cachedInputUsdPerMillion` only when that level advertises one. */
export interface RequestLevelPrices {
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  cachedInputUsdPerMillion?: number
}

/**
 * The level an offer prices a request of about `estimatedInputTokens` input
 * tokens at (ranking and display, D13 kind c). Every seller is judged by the
 * same estimate, so ranking stays neutral. Null without token prices.
 */
export function requestLevelPrices(offer: TokenPricedOffer, estimatedInputTokens: number): RequestLevelPrices | null {
  const pricing = offerTokenPricing(offer)
  if (!pricing) return null
  const level = selectPricingLevel(pricing, estimatedInputTokens)
  return {
    inputUsdPerMillion: level.input,
    outputUsdPerMillion: level.output,
    ...(level.advertisesCached ? { cachedInputUsdPerMillion: level.cached } : {}),
  }
}

/** The input-token estimate a request body's level is chosen by: the same sampled byte estimate buyers price requests with. */
export function estimatedRequestInputTokens(body: Uint8Array): number {
  return estimateTokensFromBytesSampled(body)
}
