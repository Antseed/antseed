/** One long-context tier as shown to a seller or buyer. */
export interface ContextTierView {
  aboveInputTokens: number
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  cachedInputUsdPerMillion?: number
  cacheWriteUsdPerMillion?: number
}

/** Token pricing that may carry a cache-write price and context tiers. */
export interface ExtendedPricingView {
  cacheWriteUsdPerMillion?: number | null
  contextTiers?: readonly ContextTierView[] | null
}

function usd(value: number): string {
  return `$${value}`
}

/**
 * The cache-write price and one "above N tokens" line per context tier, for
 * the price displays of `seller setup`, `seller monitor` and `network peer`.
 * Empty for flat pricing. Prices are USD per million tokens.
 */
export function extendedPricingLines(pricing: ExtendedPricingView | null | undefined): string[] {
  if (!pricing) return []
  const lines: string[] = []
  if (typeof pricing.cacheWriteUsdPerMillion === 'number') {
    lines.push(`cache write ${usd(pricing.cacheWriteUsdPerMillion)}/1M`)
  }
  for (const tier of Array.isArray(pricing.contextTiers) ? pricing.contextTiers : []) {
    const parts = [`input ${usd(tier.inputUsdPerMillion)}`, `output ${usd(tier.outputUsdPerMillion)}`]
    if (typeof tier.cachedInputUsdPerMillion === 'number') parts.push(`cached ${usd(tier.cachedInputUsdPerMillion)}`)
    if (typeof tier.cacheWriteUsdPerMillion === 'number') parts.push(`cache write ${usd(tier.cacheWriteUsdPerMillion)}`)
    lines.push(`above ${tier.aboveInputTokens.toLocaleString('en-US')} input tokens: ${parts.join(', ')} /1M`)
  }
  return lines
}
