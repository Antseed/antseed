import type { TokenPricingUsdPerMillion } from '@antseed/node'
import type { VerifierCLIConfig, VerifierModelPricingConfig } from '../config/types.js'
import { findVerifierModel, withAntseedUpstreamRoute } from './model-config.js'
import type { VerifierModelCatalog } from './openrouter-catalog.js'
import { normalized } from './utils.js'

export const DEFAULT_AUDIT_PRICE_RATIO: number | null = null

/**
 * The reference price of a model and its optional audit price cap (`verifier.auditPriceRatio`).
 * By default (`ratio === null`), there is no audit price cap: every seller with a valid advertised
 * price is audited regardless of how high its price is, while `reference` still feeds the
 * excessive-price check (`CHECK_EXCESSIVE_PRICE`, billing check bit 4).
 */
export interface AuditPriceCap {
  /** Canonical model key, e.g. `claude-fable-5.2` or catalog bare slug `gpt-5.4-pro`. */
  model: string
  /** The genuine model's price, USD per 1M tokens. */
  reference: VerifierModelPricingConfig
  /** Where `reference` came from. */
  source: 'reference-route' | 'configured' | 'catalog' | 'highest-provider'
  /** Optional `verifier.auditPriceRatio` cap; `null` (default) means no audit price cap. */
  ratio: number | null
  /** OpenRouter upstream model id (e.g. `openai/gpt-5.4-pro`), when known. */
  upstreamModel?: string
}

/**
 * The reference price of an audited model, in the same order reference builds price it: the
 * reference route's or upstream's pricing (what that source charges), then `verifier.models.<model>.pricing`,
 * then the reference endpoint's catalog (OpenRouter). Throws when none is available.
 */
export function resolveAuditPriceCap(
  config: VerifierCLIConfig | undefined,
  model: string,
  catalog: VerifierModelCatalog | null,
): AuditPriceCap {
  const entry = findVerifierModel(config, model)
  if (!entry || !config) throw new Error(`${model} is not an audited model`)
  const [service, settings] = entry
  const ratio = config.auditPriceRatio ?? DEFAULT_AUDIT_PRICE_RATIO
  const routed = withAntseedUpstreamRoute(config, settings).referenceRoute?.pricing ?? settings.upstream?.pricing
  if (routed) return { model: service, reference: routed, source: 'reference-route', ratio, upstreamModel: settings.upstreamModel }
  if (settings.pricing) return { model: service, reference: settings.pricing, source: 'configured', ratio, upstreamModel: settings.upstreamModel }
  const listed = catalog?.get(normalized(settings.upstreamModel))?.pricing
  if (listed) return { model: service, reference: listed, source: 'catalog', ratio, upstreamModel: settings.upstreamModel }
  throw new Error(
    `no reference price for ${service}: ${settings.upstreamModel} is not priced in the reference endpoint's catalog`
    + ' and verifier.models has no pricing for it',
  )
}

/** Why a seller's advertised price is above the audit cap, or null when it may be audited. */
export function auditPriceRejection(offer: TokenPricingUsdPerMillion, cap: AuditPriceCap | null | undefined): string | null {
  if (!cap || cap.ratio === null) return null
  const maxInput = cap.reference.inputUsdPerMillion * cap.ratio
  const maxOutput = cap.reference.outputUsdPerMillion * cap.ratio
  const reference = `the ${cap.model} reference ${formatUsd(cap.reference.inputUsdPerMillion)}/${formatUsd(cap.reference.outputUsdPerMillion)}`
    + (cap.ratio === 1 ? '' : ` × ${cap.ratio}`)
  if (offer.inputUsdPerMillion > maxInput || offer.outputUsdPerMillion > maxOutput) {
    return `priced ${formatUsd(offer.inputUsdPerMillion)}/${formatUsd(offer.outputUsdPerMillion)} per 1M, above ${reference} · not audited`
  }
  if (offer.cachedInputUsdPerMillion != null && offer.cachedInputUsdPerMillion > maxInput) {
    return `cached input priced ${formatUsd(offer.cachedInputUsdPerMillion)} per 1M, above ${reference} input price · not audited`
  }
  return null
}

/**
 * Why the running buyer's price cap would refuse sellers the audit allows, or null when it doesn't.
 * When no audit price cap is set (`cap.ratio === null`), returns null so runs are not blocked by a
 * cap check; when an explicit `auditPriceRatio` is set, the buyer's cap must cover `reference × ratio`.
 */
export function buyerCapShortfall(buyerMax: TokenPricingUsdPerMillion, cap: AuditPriceCap | null | undefined): string | null {
  if (!cap || cap.ratio === null) return null
  const maxInput = cap.reference.inputUsdPerMillion * cap.ratio
  const maxOutput = cap.reference.outputUsdPerMillion * cap.ratio
  const buyerCached = buyerMax.cachedInputUsdPerMillion ?? buyerMax.inputUsdPerMillion
  const short: string[] = []
  if (buyerMax.inputUsdPerMillion < maxInput) short.push(`input ${formatUsd(buyerMax.inputUsdPerMillion)} < ${formatUsd(maxInput)}`)
  if (buyerMax.outputUsdPerMillion < maxOutput) short.push(`output ${formatUsd(buyerMax.outputUsdPerMillion)} < ${formatUsd(maxOutput)}`)
  if (buyerCached < maxInput) short.push(`cached input ${formatUsd(buyerCached)} < ${formatUsd(maxInput)}`)
  if (short.length === 0) return null
  return `${cap.model}: the buyer price cap is below its reference price (${short.join(', ')} per 1M)`
}

/** The lowest buyer cap that covers every given audit cap, formatted for the run error. */
export function requiredBuyerCap(caps: readonly AuditPriceCap[]): { input: string; output: string } {
  const input = Math.max(0, ...caps.map((cap) => cap.reference.inputUsdPerMillion * (cap.ratio ?? 1)))
  const output = Math.max(0, ...caps.map((cap) => cap.reference.outputUsdPerMillion * (cap.ratio ?? 1)))
  return { input: formatUsd(input), output: formatUsd(output) }
}

/** `claude-fable-5.2 reference $10/$50 per 1M (reference catalog; no audit cap)` for the run log. */
export function describeAuditPriceCap(cap: AuditPriceCap): string {
  const source = cap.source === 'catalog' ? 'reference catalog'
    : cap.source === 'configured' ? 'verifier.models pricing'
      : cap.source === 'highest-provider' ? 'highest OpenRouter provider' : 'reference route'
  if (cap.ratio === null) {
    return `${cap.model} reference ${formatUsd(cap.reference.inputUsdPerMillion)}/${formatUsd(cap.reference.outputUsdPerMillion)} per 1M (${source}; no audit cap)`
  }
  return `${cap.model} ≤ ${formatUsd(cap.reference.inputUsdPerMillion * cap.ratio)}/${formatUsd(cap.reference.outputUsdPerMillion * cap.ratio)} per 1M (${source})`
}

/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`
  return `$${Math.round(value * 10_000) / 10_000}`
}

/**
 * Reference price caps for the models of a run. Each model's cap is the highest price any reference
 * provider charges for it (`loadHighestPrice`, OpenRouter's per-model endpoints), input and output
 * each at their maximum, unless the reference route or configured price is higher. Without a
 * highest price (not listed, or the lookup failed), the reference route, configured price, then the
 * catalog listing are used. The catalog is fetched at most once, and only when needed. A model with
 * no price at all is reported in `unpriced` (its sellers can't be audited) instead of failing the
 * other models.
 */
export async function resolveAuditPriceCaps(
  config: VerifierCLIConfig | undefined,
  models: readonly string[],
  loadCatalog: () => Promise<VerifierModelCatalog>,
  loadHighestPrice?: (upstreamModel: string) => Promise<VerifierModelPricingConfig | null>,
): Promise<{ caps: Map<string, AuditPriceCap>; unpriced: Map<string, string> }> {
  const caps = new Map<string, AuditPriceCap>()
  const unpriced = new Map<string, string>()
  let catalog: VerifierModelCatalog | null = null
  let catalogError: Error | null = null
  for (const model of models) {
    const entry = findVerifierModel(config, model)
    let highest: VerifierModelPricingConfig | null = null
    if (entry && loadHighestPrice) {
      try {
        highest = await loadHighestPrice(entry[1].upstreamModel)
      } catch {
        // Fall back to the other sources below.
      }
    }
    let base: AuditPriceCap | null = null
    try {
      base = resolveAuditPriceCap(config, model, null)
    } catch {
      // Needs the catalog, unless the highest provider price covers it.
    }
    if (base || highest) {
      caps.set(model, withHighestPrice(config, model, base, highest))
      continue
    }
    if (!catalog && !catalogError) {
      try {
        catalog = await loadCatalog()
      } catch (error) {
        catalogError = error instanceof Error ? error : new Error(String(error))
      }
    }
    if (catalogError) {
      unpriced.set(model, `no reference price for ${model}: loading the reference catalog failed: ${catalogError.message}`)
      continue
    }
    try {
      caps.set(model, resolveAuditPriceCap(config, model, catalog))
    } catch (error) {
      unpriced.set(model, error instanceof Error ? error.message : String(error))
    }
  }
  return { caps, unpriced }
}

/** The base cap raised to the highest provider price, or the highest price alone. */
function withHighestPrice(
  config: VerifierCLIConfig | undefined,
  model: string,
  base: AuditPriceCap | null,
  highest: VerifierModelPricingConfig | null,
): AuditPriceCap {
  if (!highest) return base!
  if (!base) {
    const [service, settings] = findVerifierModel(config, model)!
    return {
      model: service,
      reference: highest,
      source: 'highest-provider',
      ratio: config?.auditPriceRatio ?? DEFAULT_AUDIT_PRICE_RATIO,
      upstreamModel: settings.upstreamModel,
    }
  }
  const input = Math.max(base.reference.inputUsdPerMillion, highest.inputUsdPerMillion)
  const output = Math.max(base.reference.outputUsdPerMillion, highest.outputUsdPerMillion)
  if (input === base.reference.inputUsdPerMillion && output === base.reference.outputUsdPerMillion) return base
  return { ...base, reference: { inputUsdPerMillion: input, outputUsdPerMillion: output }, source: 'highest-provider' }
}

/** Reference pricing resolved for any advertised service (audited or catalog-only), for `CHECK_EXCESSIVE_PRICE`. */
export type CatalogReferencePrice = Pick<AuditPriceCap, 'model' | 'reference' | 'source' | 'upstreamModel'>

function bareCatalogSlug(upstreamModel: string): string {
  const trimmed = normalized(upstreamModel)
  const slash = trimmed.indexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Normalizes digit-hyphen-digit version spellings (`gpt-5-4-pro` -> `gpt-5.4-pro`, `claude-opus-5-5` -> `claude-opus-5.5`). */
function dotNormalizeVersion(value: string): string {
  return value.replace(/(?<=\d)-(?=\d)/g, '.')
}

/**
 * Deterministic lookup from ANY advertised service name to its OpenRouter reference price, covering both
 * `AUDITED_MODELS` (via `knownCaps` / config) and every non-free standard model in the OpenRouter catalog
 * (e.g. `gpt-5.4-pro`, `gpt-5.5-pro`, `gpt-6.2-astra`, `gpt-6-astra`) at $0 probe cost.
 *
 * Variant tags (`:batch`, `:free`, `:extended`, ...) and meta-aliases (`~vendor/...-latest`) are skipped from
 * slug matching, and ambiguous bare slugs (multiple vendors sharing the same bare name) return null so two
 * auditors never guess differently.
 */
export function createCatalogReferenceIndex(input: {
  config?: VerifierCLIConfig
  catalog?: VerifierModelCatalog | null
  knownCaps?: ReadonlyMap<string, AuditPriceCap>
}): (service: string) => CatalogReferencePrice | null {
  const { config, catalog, knownCaps } = input
  const knownByLower = new Map<string, AuditPriceCap>()
  for (const [key, cap] of knownCaps ?? []) {
    knownByLower.set(normalized(key), cap)
    knownByLower.set(normalized(cap.model), cap)
  }

  type CatalogRecord = { full: string; slug: string; upstreamModel: string; pricing: VerifierModelPricingConfig }
  const byFullId = new Map<string, CatalogRecord>()
  const byDotFullId = new Map<string, CatalogRecord[]>()
  const bySlug = new Map<string, CatalogRecord[]>()
  const byDotSlug = new Map<string, CatalogRecord[]>()

  const push = <K>(map: Map<K, CatalogRecord[]>, key: K, item: CatalogRecord) => {
    const list = map.get(key)
    if (list) list.push(item)
    else map.set(key, [item])
  }

  for (const entry of catalog?.values() ?? []) {
    const id = entry.upstreamModel.trim()
    if (!id || id.startsWith('~') || id.includes(':')) continue
    if (entry.pricing.inputUsdPerMillion <= 0 && entry.pricing.outputUsdPerMillion <= 0) continue
    const full = normalized(id)
    if (byFullId.has(full)) continue
    const slug = bareCatalogSlug(id)
    const record: CatalogRecord = { full, slug, upstreamModel: id, pricing: entry.pricing }
    byFullId.set(full, record)
    push(byDotFullId, dotNormalizeVersion(full), record)
    push(bySlug, slug, record)
    push(byDotSlug, dotNormalizeVersion(slug), record)
  }

  const single = <K>(map: Map<K, CatalogRecord[]>, key: K) => {
    const list = map.get(key)
    return list && list.length === 1 ? list[0]! : null
  }

  return (rawService: string): CatalogReferencePrice | null => {
    const service = rawService.trim()
    if (!service) return null
    const audited = findVerifierModel(config, service)
    if (audited) {
      const [canonical, settings] = audited
      const known = knownByLower.get(normalized(canonical))
      if (known) {
        return {
          model: known.model,
          reference: known.reference,
          source: known.source,
          upstreamModel: known.upstreamModel ?? settings.upstreamModel,
        }
      }
      if (config) {
        try {
          const resolved = resolveAuditPriceCap(config, canonical, catalog ?? null)
          return {
            model: resolved.model,
            reference: resolved.reference,
            source: resolved.source,
            upstreamModel: resolved.upstreamModel ?? settings.upstreamModel,
          }
        } catch {
          // Fall through to raw catalog match below if the built-in upstream is unpriced.
        }
      } else {
        const listed = catalog?.get(normalized(settings.upstreamModel))
        if (listed && (listed.pricing.inputUsdPerMillion > 0 || listed.pricing.outputUsdPerMillion > 0)) {
          return {
            model: canonical,
            reference: listed.pricing,
            source: 'catalog',
            upstreamModel: listed.upstreamModel,
          }
        }
      }
    }

    const norm = normalized(service)
    if (norm.startsWith('~') || norm.includes(':')) return null
    const matched = byFullId.get(norm)
      ?? (!norm.includes('/') ? single(bySlug, norm) : null)
      ?? (norm.includes('/') ? single(byDotFullId, dotNormalizeVersion(norm)) : null)
      ?? (!norm.includes('/') ? single(byDotSlug, dotNormalizeVersion(norm)) : null)
    if (!matched) return null
    // When multiple vendors share the same bare slug, keep the canonical vendor-qualified id so distinct models
    // never collide into one usage bucket or inherit each other's settled volume.
    const ambiguousSlug = (bySlug.get(matched.slug)?.length ?? 0) > 1
    return {
      model: ambiguousSlug ? matched.full : matched.slug,
      reference: matched.pricing,
      source: 'catalog',
      upstreamModel: matched.upstreamModel,
    }
  }
}
