import {
  CACHE_WRITE_CAP_INPUT_MULTIPLE,
  estimateTokensFromBytesSampled,
  pricingLevels,
  selectPricingLevel,
  type PeerInfo,
  type ServiceTokenPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'

/** What a seller advertises for one provider and service: the service's own price, else the provider's, else the peer's default. */
export function advertisedTokenPricing(peer: PeerInfo, provider: string, service: string | null): ServiceTokenPricing | null {
  // Routing lowercases provider names; a seller announces them as it likes.
  const wanted = provider.trim().toLowerCase()
  const providerPricing = peer.providerPricing?.[provider]
    ?? Object.entries(peer.providerPricing ?? {}).find(([name]) => name.trim().toLowerCase() === wanted)?.[1]
  const own = service ? providerPricing?.services?.[service] : undefined
  if (own ?? providerPricing?.defaults) return own ?? providerPricing!.defaults
  if (peer.defaultInputUsdPerMillion === undefined || peer.defaultOutputUsdPerMillion === undefined) return null
  return {
    inputUsdPerMillion: peer.defaultInputUsdPerMillion,
    outputUsdPerMillion: peer.defaultOutputUsdPerMillion,
    ...(peer.defaultCachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion } : {}),
  }
}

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

/** The prices an offer bills a request with this body at, by the buyer's own estimate of its input tokens. */
export function pricesForRequest(pricing: ServiceTokenPricing, body: Uint8Array): TokenPricingUsdPerMillion {
  return pricing.contextTiers ? selectPricingLevel(pricing, estimateTokensFromBytesSampled(body)) : pricing
}

/** An offer's token pricing, or null when it has no token prices. */
export function offerTokenPricing(offer: Partial<ServiceTokenPricing>): ServiceTokenPricing | null {
  const { inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion, cacheWriteUsdPerMillion, contextTiers } = offer
  if (inputUsdPerMillion === undefined || outputUsdPerMillion === undefined) return null
  return {
    inputUsdPerMillion,
    outputUsdPerMillion,
    ...(cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion } : {}),
    ...(cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion } : {}),
    ...(contextTiers !== undefined ? { contextTiers } : {}),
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
