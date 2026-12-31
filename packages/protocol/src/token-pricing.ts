/**
 * A service's extended token prices: a cache-write price and long-context
 * price tiers. Their limits, their validation, and which price level a request
 * is billed at. The cost itself is computed in `@antseed/buyer-core/pricing`.
 */
import type { ContextPricingTier, PricingLevel, ServiceTokenPricing } from './peer-metadata.js';

/** Most long-context tiers one service may announce. */
export const MAX_CONTEXT_PRICING_TIERS = 4;
/** Smallest tier threshold, in input tokens: a tier is for long requests. */
export const MIN_CONTEXT_TIER_THRESHOLD = 16_000;
/** Largest tier threshold, in input tokens. */
export const MAX_CONTEXT_TIER_THRESHOLD = 10_000_000;
/** Largest cache-write or tier price, in USD per million tokens. */
export const MAX_EXTENDED_USD_PER_MILLION = 1_000_000;
/** A tier's input and output prices are at most this multiple of the service's own. */
export const MAX_CONTEXT_TIER_PRICE_MULTIPLE = 10;
/** A cache-write price is at most this multiple of its level's input price, and a buyer accepts one up to this multiple of its input cap. */
export const CACHE_WRITE_CAP_INPUT_MULTIPLE = 2;

/** Whether a price needs a buyer that knows cache-write prices and context tiers. */
export function hasExtendedTokenPricing(pricing: ServiceTokenPricing | null | undefined): boolean {
  return pricing?.cacheWriteUsdPerMillion !== undefined || pricing?.contextTiers !== undefined;
}

/**
 * The level that prices every token of a request with this much input (fresh,
 * cache reads and cache writes together): the highest tier the input is above,
 * else the base prices.
 */
export function selectPricingLevel(pricing: ServiceTokenPricing, inputTokens: number): PricingLevel {
  let level: PricingLevel = pricing;
  for (const tier of pricing.contextTiers ?? []) {
    if (inputTokens > tier.aboveInputTokens) level = tier;
  }
  return level;
}

/**
 * Problems with a price's extended part (`path` names it in messages); none
 * for a price without one. Beside it the base prices are held to the same range. The values
 * may come from a config file or a peer, so nothing about their types is assumed. A service `billedPerUnit`
 * (such as an image or a video) can't have one. No tier is cheaper than what comes before it, so more input
 * never costs less, and the last tier has the highest prices.
 */
export function extendedTokenPricingProblems(pricing: ServiceTokenPricing, path: string, billedPerUnit = false): string[] {
  if (!hasExtendedTokenPricing(pricing)) return [];
  const problems: string[] = [];
  if (billedPerUnit) problems.push(`${path} can't have a cache-write price or context tiers: the service is billed per unit, such as an image or a video`);
  // At most `times` the price `base`, which is at `baseField`. A base of 0 allows only 0.
  const checkPrice = (value: unknown, field: string, base?: unknown, baseField?: string, times = MAX_CONTEXT_TIER_PRICE_MULTIPLE): void => {
    if (typeof value !== 'number' || !(value >= 0 && value <= MAX_EXTENDED_USD_PER_MILLION)) {
      problems.push(`${path}.${field} must be a number from 0 to ${MAX_EXTENDED_USD_PER_MILLION}`);
    // The signature covers a float32, and wouldn't tell this price from none or from a free one.
    } else if (value > 0 && Math.fround(value) === 0) {
      problems.push(`${path}.${field} (${value}) is signed as 0: set 0 or a higher price`);
    // As float32, like the prices a buyer reads, with 0.001% more for the rounding of the two.
    } else if (typeof base === 'number' && Math.fround(value) > Math.fround(base) * times * 1.00001) {
      problems.push(`${path}.${field} (${value}) must be at most ${times} times ${path}.${baseField} (${base})`);
    }
  };
  /** The prices of one level; those of a tier (`prefix` names it) against the base prices and the level `before` it. */
  const checkLevel = (level: Partial<PricingLevel>, prefix = '', before?: Partial<PricingLevel>): void => {
    const base = before && pricing;
    const { inputUsdPerMillion: input, outputUsdPerMillion: output, cachedInputUsdPerMillion: cached, cacheWriteUsdPerMillion: cacheWrite } = level;
    checkPrice(input, `${prefix}inputUsdPerMillion`, base?.inputUsdPerMillion, 'inputUsdPerMillion');
    checkPrice(output, `${prefix}outputUsdPerMillion`, base?.outputUsdPerMillion, 'outputUsdPerMillion');
    if (cached !== undefined) checkPrice(cached, `${prefix}cachedInputUsdPerMillion`);
    if (typeof cached === 'number' && typeof input === 'number' && Math.fround(cached) > Math.fround(input)) {
      problems.push(`${path}.${prefix}cachedInputUsdPerMillion must not be above its input price`);
    }
    // As float32, which is how prices are signed and billed: a price too small for it is free. One of another type has its own message.
    if (!base && [input, output].every((price) => typeof price === 'number' && !(Math.fround(price) > 0))) {
      problems.push(`${path} has a cache-write price or context tiers on a free base price`);
    }
    if (cacheWrite !== undefined) checkPrice(cacheWrite, `${prefix}cacheWriteUsdPerMillion`, input, `${prefix}inputUsdPerMillion`, CACHE_WRITE_CAP_INPUT_MULTIPLE);
    for (const field of ['inputUsdPerMillion', 'outputUsdPerMillion', 'cachedInputUsdPerMillion', 'cacheWriteUsdPerMillion'] as const) {
      if (!before || (level[field] ?? before[field]) === undefined) continue;
      // One that is not set is the input price.
      const [price, least] = [level[field] ?? input, before[field] ?? before.inputUsdPerMillion];
      if (typeof price === 'number' && typeof least === 'number' && Math.fround(price) < Math.fround(least)) {
        problems.push(`${path}.${prefix}${field} (${price}) must not be below what shorter requests pay (${least})`);
      }
    }
  };
  checkLevel(pricing);
  if (pricing.contextTiers === undefined) return problems;
  const tiers: unknown = pricing.contextTiers;
  if (!Array.isArray(tiers) || tiers.length < 1 || tiers.length > MAX_CONTEXT_PRICING_TIERS) {
    return [...problems, `${path}.contextTiers must be a list of 1 to ${MAX_CONTEXT_PRICING_TIERS} tiers`];
  }
  let least = MIN_CONTEXT_TIER_THRESHOLD;
  let before: Partial<PricingLevel> = pricing;
  // By index: forEach skips the holes of a sparse array.
  for (let i = 0; i < tiers.length; i += 1) {
    const field = `contextTiers[${i}]`;
    const tier = tiers[i] as Partial<ContextPricingTier> | null | undefined;
    if (!tier || typeof tier !== 'object') {
      problems.push(`${path}.${field} must be an object`);
      continue;
    }
    const above = tier.aboveInputTokens as number;
    if (!Number.isSafeInteger(above) || above < least || above > MAX_CONTEXT_TIER_THRESHOLD) {
      problems.push(`${path}.${field}.aboveInputTokens must be a whole number from ${least} to ${MAX_CONTEXT_TIER_THRESHOLD}`);
    } else {
      least = above + 1;
    }
    checkLevel(tier, `${field}.`, before);
    before = tier;
  }
  return problems;
}
