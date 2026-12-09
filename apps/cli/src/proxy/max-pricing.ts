import { DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE, type PeerInfo, type SerializedHttpRequest, type TokenPricingUsdPerMillion } from '@antseed/node'
import { worstCaseOfferPrices, type TokenPricedOffer } from './offer-pricing.js'
import { extractRequestedService } from './request-utils.js'
import { isRequestedServiceMatch, pickProviderForPeer } from './routing.js'

/** `buyer.maxPricing`: flat caps, by default, per provider and per service of a provider. */
export interface BuyerMaxPricingCaps {
  defaults: TokenPricingUsdPerMillion
  providers?: Record<string, {
    defaults?: TokenPricingUsdPerMillion
    services?: Record<string, TokenPricingUsdPerMillion>
  }>
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isUsableCap(cap: TokenPricingUsdPerMillion | undefined): cap is TokenPricingUsdPerMillion {
  return Boolean(cap)
    && isFiniteNonNegative(cap!.inputUsdPerMillion)
    && isFiniteNonNegative(cap!.outputUsdPerMillion)
    && (cap!.cachedInputUsdPerMillion == null || isFiniteNonNegative(cap!.cachedInputUsdPerMillion))
}

/** Lowercased and trimmed: how routing compares provider names. */
function normalizeName(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * The value under `key`, matched the way routing matches it: the exact key
 * first, else the first key equal once trimmed and lowercased.
 */
function lookupCaseInsensitive<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  if (!record) return undefined
  if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  const wanted = normalizeName(key)
  const match = Object.keys(record).find((candidate) => normalizeName(candidate) === wanted)
  return match === undefined ? undefined : record[match]
}

/**
 * The cap for one provider and service, in the order the local router
 * resolves it: the service's own cap, then the provider's, then the defaults.
 * Provider and service names match case-insensitively, as routing does.
 *
 * The CLI config loads only `buyer.maxPricing.defaults` today, so the buyer
 * proxy passes `{ defaults }`; the per-provider and per-service levels are
 * kept so this helper resolves the full `buyer.maxPricing` shape the local
 * router supports.
 */
export function resolveBuyerMaxPrice(caps: BuyerMaxPricingCaps, provider: string, service: string | null): TokenPricingUsdPerMillion {
  const providerCaps = lookupCaseInsensitive(caps.providers, provider)
  const serviceCap = service ? lookupCaseInsensitive(providerCaps?.services, service) : undefined
  if (isUsableCap(serviceCap)) return serviceCap
  if (isUsableCap(providerCaps?.defaults)) return providerCaps.defaults
  return caps.defaults
}

/**
 * Every token price a seller offers for this provider and service, in the
 * order the local router reads them: the service's own prices, the
 * provider's defaults, then the peer's defaults. Empty when it offers none.
 *
 * The seller keys `providerPricing` by the provider name as it announced it
 * (`OpenAI`), while routing lowercases it, so every entry whose name matches
 * once trimmed and lowercased counts. Within an entry, every service the
 * request can route to counts: the exact name, and any name routing treats
 * as the same model. Judging all of them is at least as strict as any one
 * lookup the router or the payment path makes.
 */
function offeredPricings(peer: PeerInfo, provider: string, service: string | null): TokenPricedOffer[] {
  const wantedProvider = normalizeName(provider)
  const offers: TokenPricedOffer[] = []
  for (const [providerKey, providerPricing] of Object.entries(peer.providerPricing ?? {})) {
    if (normalizeName(providerKey) !== wantedProvider || !providerPricing) continue
    const services = service
      ? Object.entries(providerPricing.services ?? {})
        .filter(([serviceKey, pricing]) => pricing && (serviceKey === service || isRequestedServiceMatch(serviceKey, service)))
        .map(([, pricing]) => pricing)
      : []
    if (services.length > 0) {
      offers.push(...services)
    } else if (providerPricing.defaults) {
      offers.push(providerPricing.defaults)
    }
  }
  if (offers.length > 0) return offers
  if (peer.defaultInputUsdPerMillion !== undefined && peer.defaultOutputUsdPerMillion !== undefined) {
    return [{
      inputUsdPerMillion: peer.defaultInputUsdPerMillion,
      outputUsdPerMillion: peer.defaultOutputUsdPerMillion,
      ...(peer.defaultCachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion } : {}),
    }]
  }
  return []
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`
  return `$${Math.round(value * 10_000) / 10_000}`
}

/**
 * Which of an offer's prices exceeds the cap, or null when none does. Every
 * level counts, long-context tiers included (`maxLevelPrices`); a cached or
 * cache-write price only where a level advertises one. Cache writes are capped
 * at `DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE` times the input cap. An offer
 * whose prices can't be bounded (not finite, negative) is refused.
 */
export function offerMaxPriceRejection(offer: TokenPricedOffer, cap: TokenPricingUsdPerMillion): string | null {
  const worst = worstCaseOfferPrices(offer)
  const prices = [worst.input, worst.output, worst.cached, worst.cacheWrite]
  if (prices.some((price) => price !== null && !isFiniteNonNegative(price))) return 'no valid price advertised'
  const maxCachedInput = cap.cachedInputUsdPerMillion ?? cap.inputUsdPerMillion
  const maxCacheWrite = DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE * cap.inputUsdPerMillion
  if (worst.input !== null && worst.input > cap.inputUsdPerMillion) {
    return `input price ${formatUsd(worst.input)} over buyer cap ${formatUsd(cap.inputUsdPerMillion)}`
  }
  if (worst.output !== null && worst.output > cap.outputUsdPerMillion) {
    return `output price ${formatUsd(worst.output)} over buyer cap ${formatUsd(cap.outputUsdPerMillion)}`
  }
  if (worst.cached !== null && worst.cached > maxCachedInput) {
    return `cached input price ${formatUsd(worst.cached)} over buyer cap ${formatUsd(maxCachedInput)}`
  }
  if (worst.cacheWrite !== null && worst.cacheWrite > maxCacheWrite) {
    return `cache write price ${formatUsd(worst.cacheWrite)} over buyer cap ${formatUsd(maxCacheWrite)} (${DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE}× input cap)`
  }
  return null
}

/**
 * Why `buyer.maxPricing` refuses this peer for this request, or null when it
 * doesn't. The buyer proxy runs this itself before any router plugin judges a
 * peer, so a router that compares base prices only (an older or third-party
 * one) can't let a context tier or a cache-write price past the caps. The
 * provider is the one the request names (`x-antseed-provider`), else the one
 * it would go through.
 */
export function buyerMaxPricingRejection(caps: BuyerMaxPricingCaps, request: SerializedHttpRequest, peer: PeerInfo): string | null {
  const provider = pickProviderForPeer(peer, request)
  const service = extractRequestedService(request)
  const cap = resolveBuyerMaxPrice(caps, provider, service)
  for (const offer of offeredPricings(peer, provider, service)) {
    const rejection = offerMaxPriceRejection(offer, cap)
    if (rejection) return rejection
  }
  return null
}
