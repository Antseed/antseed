import {
  CACHE_WRITE_CAP_INPUT_MULTIPLE,
  estimateRequestPromptTokens,
  hasExtendedTokenPricing,
  pricingLevels,
  selectPricingLevel,
  type PricingLevel,
  type SerializedHttpRequest,
  type ServiceTokenPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'
import { formatUsd } from '../format-usd.js'
import { rewriteRoutedServiceInBody } from './request-utils.js'

/**
 * The most an offer can charge for each kind of token, over its base prices and every context tier:
 * what a price cap must judge. A level that names no cached price bills cache hits at its input price,
 * so that counts, but not for flat prices: their input cap alone judges it.
 */
export function highestTokenPrices(pricing: ServiceTokenPricing): PricingLevel {
  const levels = pricingLevels(pricing)
  const writes = levels.flatMap((level) => level.cacheWriteUsdPerMillion ?? [])
  return {
    inputUsdPerMillion: Math.max(...levels.map((level) => level.inputUsdPerMillion)),
    outputUsdPerMillion: Math.max(...levels.map((level) => level.outputUsdPerMillion)),
    ...(pricing.cachedInputUsdPerMillion !== undefined || hasExtendedTokenPricing(pricing)
      ? { cachedInputUsdPerMillion: Math.max(...levels.map((level) => level.cachedInputUsdPerMillion ?? level.inputUsdPerMillion)) }
      : {}),
    ...(writes.length > 0 ? { cacheWriteUsdPerMillion: Math.max(...writes) } : {}),
  }
}

/**
 * Prices as sellers are compared by, here and at a routing service. Neither knows how much of a prompt an
 * upstream will write to its cache, and the routing protocol has no cache-write price, so a seller that
 * charges more for writes is compared with that as its input price. A lower one is not used: input that is
 * not written costs more than it. Cache hits without a price keep the input price.
 */
export function comparedPricing({ cacheWriteUsdPerMillion = 0, ...prices }: PricingLevel): TokenPricingUsdPerMillion {
  if (cacheWriteUsdPerMillion <= prices.inputUsdPerMillion) return prices
  return { ...prices, inputUsdPerMillion: cacheWriteUsdPerMillion, cachedInputUsdPerMillion: prices.cachedInputUsdPerMillion ?? prices.inputUsdPerMillion }
}

/** Whether an offer is priced by tokens. */
export function hasTokenPrices<T extends Partial<ServiceTokenPricing>>(offer: T): offer is T & ServiceTokenPricing {
  return offer.inputUsdPerMillion !== undefined && offer.outputUsdPerMillion !== undefined
}

/**
 * Reads the prices of `request` at each offer: those it is billed at and those it is compared by. Tiers go
 * by the buyer's own estimate of the input tokens in the body sent for the offer's service, made once per
 * service, when an offer has tiers. `routedBody` is that body, when the caller already has it.
 */
export function requestPricer(request: Pick<SerializedHttpRequest, 'body' | 'headers'>) {
  const estimates = new Map<string, number>()
  return (offer: ServiceTokenPricing & { serviceId: string }, routedBody?: Uint8Array) => {
    let billed: PricingLevel = offer
    if (offer.contextTiers) {
      const inputTokens = estimates.get(offer.serviceId)
        ?? estimateRequestPromptTokens(routedBody ?? rewriteRoutedServiceInBody(request.body, request.headers, offer.serviceId).body)
      estimates.set(offer.serviceId, inputTokens)
      billed = selectPricingLevel(offer, inputTokens)
    }
    return { billed, compared: comparedPricing(billed) }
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
