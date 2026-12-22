import {
  CACHE_WRITE_CAP_INPUT_MULTIPLE,
  estimateRequestPromptTokens,
  pricingLevels,
  selectPricingLevel,
  type ServiceTokenPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'

type HighestPrices = TokenPricingUsdPerMillion & { cacheWriteUsdPerMillion?: number }

/**
 * The most an offer can charge for each kind of token, over its base prices and every context tier:
 * what a price cap must judge. A level that names no cached price bills cache hits at its input price,
 * so that counts once any level advertises a cached price.
 */
export function highestTokenPrices(pricing: ServiceTokenPricing): HighestPrices {
  const levels = pricingLevels(pricing)
  const writes = levels.flatMap((level) => level.cacheWriteUsdPerMillion ?? [])
  return {
    inputUsdPerMillion: Math.max(...levels.map((level) => level.inputUsdPerMillion)),
    outputUsdPerMillion: Math.max(...levels.map((level) => level.outputUsdPerMillion)),
    ...(levels.some((level) => level.cachedInputUsdPerMillion !== undefined)
      ? { cachedInputUsdPerMillion: Math.max(...levels.map((level) => level.cachedInputUsdPerMillion ?? level.inputUsdPerMillion)) }
      : {}),
    ...(writes.length > 0 ? { cacheWriteUsdPerMillion: Math.max(...writes) } : {}),
  }
}

/**
 * Prices as a routing service gets them. Its protocol has no cache-write price, so a seller that charges
 * more for writes is sent with that as its input price. Cache hits without a price keep the input price.
 */
export function routerPricing({ cacheWriteUsdPerMillion = 0, ...prices }: HighestPrices): TokenPricingUsdPerMillion {
  if (cacheWriteUsdPerMillion <= prices.inputUsdPerMillion) return prices
  return { ...prices, inputUsdPerMillion: cacheWriteUsdPerMillion, cachedInputUsdPerMillion: prices.cachedInputUsdPerMillion ?? prices.inputUsdPerMillion }
}

/** Whether an offer is priced by tokens. */
export function hasTokenPrices<T extends Partial<ServiceTokenPricing>>(offer: T): offer is T & ServiceTokenPricing {
  return offer.inputUsdPerMillion !== undefined && offer.outputUsdPerMillion !== undefined
}

/**
 * Reads the prices each offer bills a request at (the offer itself when it has no tiers), by the buyer's own
 * estimate of the input tokens in the body sent for its service: made once per service, when an offer has tiers.
 */
export function requestPricer() {
  const estimates = new Map<string, number>()
  return <T extends Partial<ServiceTokenPricing> & { serviceId: string }>(offer: T, routedBody: Uint8Array): T | ReturnType<typeof selectPricingLevel> => {
    if (!hasTokenPrices(offer) || !offer.contextTiers) return offer
    const inputTokens = estimates.get(offer.serviceId) ?? estimateRequestPromptTokens(routedBody)
    estimates.set(offer.serviceId, inputTokens)
    return selectPricingLevel(offer, inputTokens)
  }
}

/**
 * Why `buyer.maxPricing` refuses this price, or null when it doesn't. The proxy checks it beside the
 * router plugin, because an installed plugin may predate cache-write prices and context tiers.
 */
export function maxPricingRejection(pricing: ServiceTokenPricing, max: TokenPricingUsdPerMillion): string | null {
  const highest = highestTokenPrices(pricing)
  const over = (label: string, price: number | undefined, cap: number): string | null =>
    price !== undefined && price > cap ? `${label} price ${formatUsd(price)} over buyer cap ${formatUsd(cap)}` : null
  return over('input', highest.inputUsdPerMillion, max.inputUsdPerMillion)
    ?? over('output', highest.outputUsdPerMillion, max.outputUsdPerMillion)
    ?? over('cached input', highest.cachedInputUsdPerMillion, max.cachedInputUsdPerMillion ?? max.inputUsdPerMillion)
    ?? over('cache-write', highest.cacheWriteUsdPerMillion, CACHE_WRITE_CAP_INPUT_MULTIPLE * max.inputUsdPerMillion)
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`
  return `$${Math.round(value * 10_000) / 10_000}`
}
