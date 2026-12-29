import {
  computeCostUsdc, extractRequestedService, isExposedResponseHeader, isRequestFreeByPrice, normalizeRoutedService, selectBillingRoute,
  usageForBilling, type PeerInfo, type SerializedHttpRequest, type SerializedHttpResponse, type ServicePricing,
} from '@antseed/node'
import { ROUTE_SELECTION_HEADER } from './route-selection.js'
import { pickProviderForPeer } from './routing.js'
import { TELEMETRY_HEADERS } from './telemetry-headers.js'
import { FREE_TIER_SERVED_COVERED, FREE_TIER_SERVED_HEADER } from '@antseed/node/free-tier-program'

/** Whether the seller marked a response as covered by its free allowance (nothing charged). */
export function coveredByFreeAllowance(headers: Record<string, string | string[] | undefined>): boolean {
  return Object.entries(headers).some(([name, value]) =>
    name.toLowerCase() === FREE_TIER_SERVED_HEADER
    && (Array.isArray(value) ? value : [value]).some((entry) => entry?.trim().toLowerCase() === FREE_TIER_SERVED_COVERED))
}

export type TokenUsageSummary = {
  /** Total input tokens, cache hits included. */
  inputTokens: number
  /** Input tokens billed at the full rate (total minus cache hits). */
  freshInputTokens: number
  /** Input tokens served from the provider's prompt cache. */
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  source: 'usage' | 'estimated'
}

type RoutingPricing = {
  provider: string
  service: string | null
  inputUsdPerMillion: number | null
  outputUsdPerMillion: number | null
  cachedInputUsdPerMillion: number | null
}

export type ResponseTelemetry = {
  usage: TokenUsageSummary
  pricing: RoutingPricing
  estimatedCostUsd: number | null
  unitPriced: boolean | null
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function setFiniteNumberHeader(
  headers: Record<string, string>,
  name: string,
  value: unknown,
): void {
  const finite = toFiniteNumberOrNull(value)
  if (finite !== null) {
    headers[name] = String(finite)
  }
}

function setPeerIdentityHeaders(headers: Record<string, string>, selectedPeer: PeerInfo): void {
  headers[TELEMETRY_HEADERS.peerId] = selectedPeer.peerId
  if (selectedPeer.publicAddress) {
    headers[TELEMETRY_HEADERS.peerAddress] = selectedPeer.publicAddress
  }
  if (selectedPeer.providers.length > 0) {
    headers[TELEMETRY_HEADERS.peerProviders] = selectedPeer.providers.join(',')
  }
}

type ResolvedPricing = {
  inputUsdPerMillion: number | null
  outputUsdPerMillion: number | null
  cachedInputUsdPerMillion: number | null
}

function setPricingHeaders(headers: Record<string, string>, pricing: ResolvedPricing): void {
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.inputPrice, pricing.inputUsdPerMillion)
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.outputPrice, pricing.outputUsdPerMillion)
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.cachedInputPrice, pricing.cachedInputUsdPerMillion)
}

/**
 * Tells a gateway whether the service also charges per unit (image, video
 * second, speech character), so zero token prices alone do not make it free:
 * `1` when a published unit price is positive, `0` when none is.
 */
function setUnitPricedHeader(
  headers: Record<string, string>,
  service: string | null,
  unitPriced: boolean | null,
): void {
  if (!service) return
  headers[TELEMETRY_HEADERS.unitPriced] = unitPriced ? '1' : '0'
}

function findAdvertisedProvider(peer: PeerInfo, provider: string): string {
  const wanted = provider.toLowerCase()
  return peer.providers.find((candidate) => candidate.toLowerCase() === wanted)
    ?? Object.keys(peer.providerPricing ?? {}).find((candidate) => candidate.toLowerCase() === wanted)
    ?? provider
}

const UNKNOWN_PRICING: ResolvedPricing = Object.freeze({
  inputUsdPerMillion: null,
  outputUsdPerMillion: null,
  cachedInputUsdPerMillion: null,
})

function toResolvedPricing(pricing: ServicePricing | null | undefined): ResolvedPricing {
  if (!pricing) return UNKNOWN_PRICING
  return {
    inputUsdPerMillion: toFiniteNumberOrNull(pricing.inputUsdPerMillion),
    outputUsdPerMillion: toFiniteNumberOrNull(pricing.outputUsdPerMillion),
    cachedInputUsdPerMillion: toFiniteNumberOrNull(pricing.cachedInputUsdPerMillion),
  }
}

/**
 * Normalizes the requested service name the exact same way buyer-core (`resolveRequestBilling`)
 * does before selecting a billing route, looking up active session pricing, or emitting the
 * `x-antseed-service` telemetry header.
 */
export function resolveTelemetryService(
  peer: PeerInfo,
  request: SerializedHttpRequest,
): string | undefined {
  return normalizeRoutedService(extractRequestedService(peer, request))
}

/**
 * Resolves the provider, token tariff, and unit-pricing flag from the same
 * buyer-core billing route (`selectBillingRoute`) and free-by-price gate
 * (`isRequestFreeByPrice`) that meter the request, so telemetry never diverges
 * from signed spend (e.g., mixed-case provider keys or free pinned case-twin
 * providers). On a paid billing fallback (no route-level token pricing), uses
 * the active payment session's tariff when provided by the caller and leaves
 * rates unknown (omitting rate headers) otherwise rather than reconstructing
 * refreshed discovery pricing.
 */
function resolveTelemetryBilling(
  peer: PeerInfo,
  request: SerializedHttpRequest,
  activeSessionPricing?: ServicePricing | null,
): {
  provider: string
  service: string | null
  pricing: ResolvedPricing
  unitPriced: boolean | null
} {
  const service = resolveTelemetryService(peer, request) ?? null
  const billingRoute = service ? selectBillingRoute(peer, request, service) : null
  if (billingRoute) {
    return {
      provider: billingRoute.provider,
      service,
      pricing: toResolvedPricing(billingRoute.tokenPricing ?? activeSessionPricing),
      unitPriced: (billingRoute.unitModel?.components ?? []).some((component) => component.priceUsd > 0),
    }
  }
  const provider = findAdvertisedProvider(peer, pickProviderForPeer(peer, request))
  // When `selectBillingRoute` is null, mirror the buyer request handler's own free-by-price
  // decision before treating the request as a paid session-tariff fallback.
  if (service && isRequestFreeByPrice(peer, request)) {
    return {
      provider,
      service,
      pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: null },
      unitPriced: false,
    }
  }
  return {
    provider,
    service,
    pricing: toResolvedPricing(activeSessionPricing),
    unitPriced: service ? false : null,
  }
}

/**
 * The usage and cost of a seller's response, as the buyer signs for it: `response` is the seller's
 * own answer, before it is translated for the client, since that is what the charge is computed on.
 */
export function computeResponseTelemetry(
  request: SerializedHttpRequest,
  response: Pick<SerializedHttpResponse, 'statusCode' | 'headers' | 'body'>,
  selectedPeer: PeerInfo,
  activeSessionPricing?: ServicePricing | null,
): ResponseTelemetry {
  const { provider, service, pricing, unitPriced } = resolveTelemetryBilling(selectedPeer, request, activeSessionPricing)
  // The seller bills the same figure from the same bytes.
  const { usage: billed, estimated } = usageForBilling(request.body, response)
  const totalTokens = billed.inputTokens + billed.outputTokens
  const usage: TokenUsageSummary = { ...billed, totalTokens, source: estimated || totalTokens === 0 ? 'estimated' : 'usage' }

  let estimatedCostUsd: number | null = null
  if (response.statusCode >= 400 || coveredByFreeAllowance(response.headers)) {
    // Nothing is signed for an error reply, nor charged for one the seller's free allowance covered.
    estimatedCostUsd = 0
  } else if (
    pricing.inputUsdPerMillion !== null &&
    pricing.outputUsdPerMillion !== null &&
    Number.isFinite(pricing.inputUsdPerMillion) &&
    Number.isFinite(pricing.outputUsdPerMillion)
  ) {
    // Priced and rounded to base units as the buyer signs: a seller that advertises
    // no cached rate charges cache hits as fresh input.
    const prices = {
      inputUsdPerMillion: pricing.inputUsdPerMillion,
      outputUsdPerMillion: pricing.outputUsdPerMillion,
      ...(pricing.cachedInputUsdPerMillion !== null ? { cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion } : {}),
    }
    estimatedCostUsd = Number(computeCostUsdc(usage.freshInputTokens, usage.outputTokens, prices, usage.cachedInputTokens)) / 1_000_000
  }

  return {
    usage,
    pricing: {
      provider,
      service,
      inputUsdPerMillion: pricing.inputUsdPerMillion,
      outputUsdPerMillion: pricing.outputUsdPerMillion,
      cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion,
    },
    estimatedCostUsd,
    unitPriced,
  }
}

/**
 * Response headers of a request a routing service ranked: the router's peer
 * and service, and which of its recommendations (1 = its first pick) was tried
 * last: it served the request, unless the response is the last refusal. A
 * failed ranking carries the router's peer and service only.
 */
export const ROUTER_PEER_ID_HEADER = 'x-antseed-router-peer-id'
export const ROUTER_SERVICE_HEADER = 'x-antseed-router-service'
export const ROUTER_RANK_HEADER = 'x-antseed-router-rank'

/** On a request the buyer itself refused because it can't keep receipts: `receipt_store_failed`. */
export const BUYER_ERROR_HEADER = 'x-antseed-buyer-error'

/** Headers only the buyer sets: which router ranked a request, why routing picked its seller, and its own error. */
const BUYER_ROUTING_HEADERS = new Set([BUYER_ERROR_HEADER, ROUTER_PEER_ID_HEADER, ROUTER_SERVICE_HEADER, ROUTER_RANK_HEADER, ROUTE_SELECTION_HEADER])

/**
 * The seller's headers a buyer passes on to its client: Antseed's own and the
 * generic ones clients act on, without the buyer's routing headers (only the
 * buyer says which router ranked a request and why its seller was picked, so a
 * seller can neither change nor invent that). Anything else a seller relays
 * from its upstream API, such as that account's usage or session ids, is
 * dropped here too, so sellers on older versions that still pass it on are
 * covered (`isExposedResponseHeader` is the same rule a seller applies).
 */
export function withoutRouterHeaders(headers: Record<string, string>): Record<string, string> {
  return filterResponseHeaders(headers, false)
}

/**
 * Headers only the buyer sets on a response it passes on: its own request and timing, the seller it chose, the prices it
 * resolved from the seller's offer, and the usage it signs for. A seller's copy of any of them is dropped in any letter
 * case, so the client reads the buyer's value or none: a rate the offer does not set (a cached-input rate) stays absent,
 * and the buyer then charges those tokens at the fresh rate.
 */
const BUYER_TELEMETRY_HEADERS: ReadonlySet<string> = new Set(Object.values(TELEMETRY_HEADERS))

/** The seller's headers the buyer passes on (`withoutRouterHeaders`), without its copies of the buyer's own telemetry. */
function withoutBuyerTelemetryHeaders(headers: Record<string, string>): Record<string, string> {
  return filterResponseHeaders(headers, true)
}

/**
 * The exposed headers of a response, in one pass, without the buyer's routing headers and, with `stripTelemetry`, its
 * own telemetry headers, each name compared in lower case.
 */
function filterResponseHeaders(headers: Record<string, string>, stripTelemetry: boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => {
    if (!isExposedResponseHeader(name)) return false
    const lower = name.toLowerCase()
    return !BUYER_ROUTING_HEADERS.has(lower) && !(stripTelemetry && BUYER_TELEMETRY_HEADERS.has(lower))
  }))
}

export function attachAntseedTelemetryHeaders(
  upstreamHeaders: Record<string, string>,
  selectedPeer: PeerInfo,
  telemetry: ResponseTelemetry,
  requestId: string,
  latencyMs: number,
): Record<string, string> {
  const headers: Record<string, string> = withoutBuyerTelemetryHeaders(upstreamHeaders)
  headers[TELEMETRY_HEADERS.requestId] = requestId
  headers[TELEMETRY_HEADERS.latency] = String(Math.max(0, Math.floor(latencyMs)))
  setPeerIdentityHeaders(headers, selectedPeer)
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.peerReputation, selectedPeer.reputationScore)
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.peerCurrentLoad, selectedPeer.currentLoad)
  setFiniteNumberHeader(headers, TELEMETRY_HEADERS.peerMaxConcurrency, selectedPeer.maxConcurrency)
  headers[TELEMETRY_HEADERS.provider] = telemetry.pricing.provider
  if (telemetry.pricing.service) {
    headers[TELEMETRY_HEADERS.service] = telemetry.pricing.service
  }
  setPricingHeaders(headers, telemetry.pricing)
  setUnitPricedHeader(headers, telemetry.pricing.service, telemetry.unitPriced)
  headers[TELEMETRY_HEADERS.tokenSource] = telemetry.usage.source
  headers[TELEMETRY_HEADERS.inputTokens] = String(telemetry.usage.inputTokens)
  headers[TELEMETRY_HEADERS.cachedInputTokens] = String(telemetry.usage.cachedInputTokens)
  headers[TELEMETRY_HEADERS.outputTokens] = String(telemetry.usage.outputTokens)
  headers[TELEMETRY_HEADERS.totalTokens] = String(telemetry.usage.totalTokens)
  if (telemetry.estimatedCostUsd !== null && Number.isFinite(telemetry.estimatedCostUsd)) {
    headers[TELEMETRY_HEADERS.estimatedCost] = telemetry.estimatedCostUsd.toFixed(6)
  }
  return headers
}

/**
 * Streamed responses carry the seller's advertised prices too (a gateway tells
 * a free seller by them), and the time from sending to the seller's first frame.
 */
export function attachStreamingAntseedHeaders(
  upstreamHeaders: Record<string, string>,
  selectedPeer: PeerInfo,
  request: SerializedHttpRequest,
  firstTokenMs?: number,
  activeSessionPricing?: ServicePricing | null,
): Record<string, string> {
  const headers: Record<string, string> = withoutBuyerTelemetryHeaders(upstreamHeaders)
  headers[TELEMETRY_HEADERS.requestId] = request.requestId
  if (firstTokenMs !== undefined) headers[TELEMETRY_HEADERS.firstToken] = String(Math.max(0, Math.floor(firstTokenMs)))
  setPeerIdentityHeaders(headers, selectedPeer)
  const { service, pricing, unitPriced } = resolveTelemetryBilling(selectedPeer, request, activeSessionPricing)
  if (service) headers[TELEMETRY_HEADERS.service] = service
  setPricingHeaders(headers, pricing)
  setUnitPricedHeader(headers, service, unitPriced)
  return headers
}
