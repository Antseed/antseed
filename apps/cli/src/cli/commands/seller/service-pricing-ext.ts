import { isDeepStrictEqual } from 'node:util'
import {
  EXTENDED_TOKEN_PRICING_METADATA_VERSION,
  hasTokenPricingExtension,
  normalizeTokenPricing,
  validateTokenPricing,
  type Provider,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'
import { MAX_METADATA_SIZE, getMetadataCodec } from '@antseed/node/discovery'
import type { PeerMetadata, ProviderAnnouncement } from '@antseed/node'
import type { SellerProviderConfig } from '../../../config/types.js'

type ProviderTokenPricing = NonNullable<Provider['pricing']['services']>[string]

/** The pricing without its cache-write price and context tiers. */
function withoutExtension(pricing: ProviderTokenPricing): ProviderTokenPricing {
  const { cacheWriteUsdPerMillion: _cacheWrite, contextTiers: _tiers, ...base } = pricing
  return base
}

function hasExtensionFields(pricing: ProviderTokenPricing | undefined): boolean {
  return pricing !== undefined && (pricing.cacheWriteUsdPerMillion !== undefined || pricing.contextTiers !== undefined)
}

/**
 * Writes each listed service's cache-write price and context tiers from the
 * effective seller config onto the plugin provider's pricing (D10), and reads
 * them back. Installed plugins pin their own `@antseed/provider-core`, whose
 * older parser drops these fields, so the CLI sets them itself. Only the
 * extension fields come from the config; the base prices stay the plugin's
 * (environment overrides included). A service the config prices without an
 * extension has any extension the plugin parsed removed, so the config is the
 * one source of truth for the services it prices.
 *
 * Returns the problems that must stop the seller from starting: invalid merged
 * pricing, an extension on a service the plugin does not list, or pricing the
 * plugin does not let the CLI write.
 */
export function applyServicePricingExtensions(
  providerName: string,
  providerCfg: SellerProviderConfig,
  provider: Pick<Provider, 'services' | 'pricing'>,
): string[] {
  const problems: string[] = []
  for (const [serviceId, serviceCfg] of Object.entries(providerCfg.services ?? {})) {
    const configured = serviceCfg.pricing ?? providerCfg.defaults
    if (!configured) continue
    const label = `${providerName}/${serviceId}`
    const current = provider.pricing.services?.[serviceId]
    let next: ProviderTokenPricing
    if (hasTokenPricingExtension(configured)) {
      const extension = normalizeTokenPricing(configured)
      const base = withoutExtension(current ?? provider.pricing.defaults)
      next = normalizeTokenPricing({
        ...base,
        ...(extension.cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion: extension.cacheWriteUsdPerMillion } : {}),
        ...(extension.contextTiers !== undefined ? { contextTiers: extension.contextTiers } : {}),
      })
      if (hasTokenPricingExtension(next)) {
        if (provider.services.length === 0 || !provider.services.includes(serviceId)) {
          problems.push(`${label}: has a cache-write price or context tiers, but its plugin does not list "${serviceId}" in its services; they apply only to listed services`)
          continue
        }
        const invalid = validateTokenPricing(next, `${label} pricing`)
        if (invalid.length > 0) {
          problems.push(...invalid)
          continue
        }
      }
    } else if (hasExtensionFields(current)) {
      next = withoutExtension(current!)
    } else {
      continue
    }
    try {
      provider.pricing.services = { ...(provider.pricing.services ?? {}), [serviceId]: next }
    } catch (err) {
      problems.push(`${label}: the plugin's pricing is not writable, so its cache-write price and context tiers can't be applied (${(err as Error).message})`)
      continue
    }
    if (!isDeepStrictEqual(provider.pricing.services?.[serviceId], next)) {
      problems.push(`${label}: the plugin's pricing is not writable, so its cache-write price and context tiers can't be applied`)
    }
  }
  return problems
}

/** Placeholders of the real sizes: only the encoded size matters here. */
const PLACEHOLDER_PEER_ID = '0'.repeat(40)
const PLACEHOLDER_SIGNATURE = '0'.repeat(130)

/**
 * The providers' announcements as the newest metadata version carries their
 * prices, for a size estimate. Mirrors what the announcer sends per provider;
 * fields it fills at run time (health, load) are left out.
 */
function announcementsFor(providers: readonly Provider[]): ProviderAnnouncement[] {
  return providers.map((provider) => ({
    provider: provider.name,
    services: provider.services,
    defaultPricing: provider.pricing.defaults,
    maxConcurrency: provider.maxConcurrency,
    currentLoad: 0,
    ...(provider.pricing.services
      ? {
          servicePricing: Object.fromEntries(
            Object.entries(provider.pricing.services).map(([id, pricing]) => [id, normalizeTokenPricing(pricing as TokenPricingUsdPerMillion)]),
          ),
        }
      : {}),
    ...(provider.serviceCategories ? { serviceCategories: provider.serviceCategories } : {}),
    ...(provider.serviceApiProtocols ? { serviceApiProtocols: provider.serviceApiProtocols } : {}),
    ...(provider.serviceUnitBillingModels ? { serviceUnitBillingModels: provider.serviceUnitBillingModels } : {}),
    ...(provider.serviceCapabilities ? { serviceCapabilities: provider.serviceCapabilities } : {}),
  }))
}

/**
 * Why the seller's metadata can't carry its cache-write and tier prices, or
 * null. The announcer signs each version on its own, so a v20 document that
 * can't be encoded, or is over `MAX_METADATA_SIZE`, would quietly fall back to
 * v19, which leaves every extended service out. Checked once at start so the
 * seller learns about it. The document is built the way the announcer builds
 * that version (`fromLatest`), without the fields it fills at run time (service
 * health and performance, load, capabilities, verifications), so the size is a
 * lower bound and the message says so.
 */
export function extendedMetadataSizeProblem(providers: readonly Provider[]): string | null {
  const extended = providers.some((provider) =>
    Object.values(provider.pricing.services ?? {}).some((pricing) => hasTokenPricingExtension(pricing)),
  )
  if (!extended) return null
  const latest: PeerMetadata = {
    peerId: PLACEHOLDER_PEER_ID as PeerMetadata['peerId'],
    version: EXTENDED_TOKEN_PRICING_METADATA_VERSION,
    providers: announcementsFor(providers),
    region: 'unknown',
    timestamp: Date.now(),
    signature: PLACEHOLDER_SIGNATURE,
  }
  let size: number
  try {
    const codec = getMetadataCodec(EXTENDED_TOKEN_PRICING_METADATA_VERSION)
    size = codec.encodeBody(codec.fromLatest(latest)).length + PLACEHOLDER_SIGNATURE.length / 2
  } catch (err) {
    return `The seller's metadata with cache-write and context-tier prices can't be encoded (${err instanceof Error ? err.message : String(err)}), `
      + 'so buyers would not see those services. Check their cache-write and context-tier prices.'
  }
  if (size <= MAX_METADATA_SIZE) return null
  return `The seller's metadata with cache-write and context-tier prices is at least ${size} bytes, above the ${MAX_METADATA_SIZE}-byte limit, `
    + 'so buyers would not see those services. Service health and performance add more bytes at run time. '
    + 'Offer fewer services or fewer context tiers.'
}
