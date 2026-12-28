import {
  CACHE_WRITE_CAP_INPUT_MULTIPLE,
  estimateRequestPromptTokens,
  hasExtendedTokenPricing,
  pricingLevels,
  selectPricingLevel,
  type PricingLevel,
  type NetworkServiceOffer,
  type SerializedHttpRequest,
  type ServiceApiProtocol,
  type ServiceTokenPricing,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'
import { formatUsd } from '../format-usd.js'
import { requestWantsStreaming } from './request-utils.js'
import { detectRequestServiceApiProtocol, takesToolResultImages, transformRequest, withoutAdapterReasoning } from './service-api-adapter.js'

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

/** What decides the body an offer is sent, besides its protocol. */
type OfferCapabilities = Pick<NonNullable<NetworkServiceOffer['capabilities']>, 'inputs' | 'structuredOutput'>

/** The body `request` goes out with to a seller of `target`: the same steps as `_dispatchToPeer` in `buyer-proxy.ts`. */
function bodySentTo(request: SerializedHttpRequest, target: ServiceApiProtocol | null, capabilities: OfferCapabilities): Uint8Array {
  const from = detectRequestServiceApiProtocol(request)
  try {
    if (!from || !target || target === from) return withoutAdapterReasoning(request, from).body
    return transformRequest(request, {
      from,
      to: target,
      streamRequested: requestWantsStreaming(request.headers, request.body),
      chatCacheControl: from === 'anthropic-messages',
      structuredOutput: capabilities.structuredOutput,
      toolResultImages: takesToolResultImages(capabilities.inputs),
    })?.request.body ?? request.body
  } catch {
    // Nested too deeply to write again.
    return request.body
  }
}

/**
 * Reads the prices of `request` at each offer: those it is billed at and those it is compared by. Tiers go
 * by the buyer's own estimate of the input tokens in the body the offer would be sent on `targetProtocol`
 * (null: the request's own), made once per such body, when an offer has tiers.
 */
export function requestPricer(request: SerializedHttpRequest) {
  const estimates = new Map<string, number>()
  return (offer: ServiceTokenPricing & Pick<NetworkServiceOffer, 'capabilities'>, targetProtocol: ServiceApiProtocol | null) => {
    let billed: PricingLevel = offer
    if (offer.contextTiers) {
      const capabilities = offer.capabilities ?? {}
      const key = `${targetProtocol} ${capabilities.structuredOutput} ${takesToolResultImages(capabilities.inputs)}`
      let inputTokens = estimates.get(key)
      if (inputTokens === undefined) {
        inputTokens = estimateRequestPromptTokens(bodySentTo(request, targetProtocol, capabilities))
        estimates.set(key, inputTokens)
      }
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
