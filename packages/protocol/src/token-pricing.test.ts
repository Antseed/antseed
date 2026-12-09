import { describe, expect, it } from 'vitest';
import type { TokenPricingUsdPerMillion } from './peer-metadata.js';
import {
  DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE,
  MAX_CONTEXT_PRICING_TIERS,
  MAX_CONTEXT_TIER_THRESHOLD,
  MAX_TOKEN_USD_PER_MILLION,
  TokenPricingError,
  computeTokenCostUsdc,
  estimateMaxTokenCostUsdc,
  hasTokenPricingExtension,
  maxLevelPrices,
  normalizeTokenPricing,
  quantizeUsdPerMillion,
  selectPricingLevel,
  tryComputeTokenCostUsdc,
  validateTokenPricing,
} from './token-pricing.js';
import * as root from './index.js';

const tokens = (fresh: number, cached: number, cacheWrite: number, output: number) => ({
  freshInputTokens: fresh,
  cachedInputTokens: cached,
  cacheWriteInputTokens: cacheWrite,
  outputTokens: output,
});

/** Placeholder prices: base 3/15 (cached 0.3, cache write 3.75), a tier above 200k and one above 1M. */
const TIERED: TokenPricingUsdPerMillion = {
  inputUsdPerMillion: 3,
  outputUsdPerMillion: 15,
  cachedInputUsdPerMillion: 0.3,
  cacheWriteUsdPerMillion: 3.75,
  contextTiers: [
    { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0.6, cacheWriteUsdPerMillion: 7.5 },
    { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 30 },
  ],
};

describe('token pricing constants', () => {
  it('has the agreed limits', () => {
    expect(MAX_CONTEXT_PRICING_TIERS).toBe(4);
    expect(MAX_CONTEXT_TIER_THRESHOLD).toBe(10_000_000);
    expect(MAX_TOKEN_USD_PER_MILLION).toBe(1_000_000);
    expect(DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE).toBe(2);
    // The threshold travels as a u32.
    expect(MAX_CONTEXT_TIER_THRESHOLD).toBeLessThanOrEqual(0xffff_ffff);
  });

  it('is exported from the package root', () => {
    expect(root.computeTokenCostUsdc).toBe(computeTokenCostUsdc);
    expect(root.CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1).toBe('payments.token-pricing-ext.v1');
    expect(root.EXTENDED_TOKEN_PRICING_METADATA_VERSION).toBe(20);
  });
});

describe('quantizeUsdPerMillion', () => {
  it('is the µUSD of the f32 the price travels as', () => {
    expect(quantizeUsdPerMillion(0)).toBe(0n);
    expect(quantizeUsdPerMillion(3)).toBe(3_000_000n);
    expect(quantizeUsdPerMillion(0.3)).toBe(300_000n);
    expect(quantizeUsdPerMillion(Math.fround(0.3))).toBe(300_000n);
    expect(quantizeUsdPerMillion(3.75)).toBe(3_750_000n);
    expect(quantizeUsdPerMillion(6e-7)).toBe(1n);
  });

  it('is null for a price that is unusable', () => {
    for (const price of [Number.NaN, Number.POSITIVE_INFINITY, -1, -0.0001, 4e-7, 1e-12, 1e10, 1e39, '3' as unknown as number]) {
      expect(quantizeUsdPerMillion(price), String(price)).toBeNull();
    }
  });
});

describe('computeTokenCostUsdc', () => {
  it('keeps the existing vectors', () => {
    const cachedPricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };
    const flat = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    expect(computeTokenCostUsdc(tokens(250_000, 50_000, 0, 20_000), cachedPricing)).toBe(1_065_000n);
    expect(computeTokenCostUsdc(tokens(250_000, 50_000, 0, 20_000), flat)).toBe(1_200_000n);
    expect(computeTokenCostUsdc(tokens(100, 0, 0, 500), flat)).toBe(7800n);
    expect(computeTokenCostUsdc(tokens(200, 800, 0, 100), cachedPricing)).toBe(2340n);
    expect(computeTokenCostUsdc(tokens(200, 800, 0, 100), flat)).toBe(4500n);
    expect(computeTokenCostUsdc(tokens(0, 0, 0, 0), cachedPricing)).toBe(0n);
    expect(computeTokenCostUsdc(tokens(1000, 0, 0, 1000), { inputUsdPerMillion: 0, outputUsdPerMillion: 0 })).toBe(0n);
  });

  it('prices cache writes at the cache-write price', () => {
    const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75 };
    // 100k fresh * 3 + 50k reads * 0.3 + 40k writes * 3.75 + 10k out * 15 = 0.3 + 0.015 + 0.15 + 0.15 = $0.615
    expect(computeTokenCostUsdc(tokens(100_000, 50_000, 40_000, 10_000), pricing)).toBe(615_000n);
    // Without a cache-write price, writes cost the input price.
    expect(computeTokenCostUsdc(tokens(100_000, 50_000, 40_000, 10_000), { ...pricing, cacheWriteUsdPerMillion: undefined })).toBe(585_000n);
  });

  it('selects the level from fresh + cached + cache writes, strictly above the threshold', () => {
    // T = 0: base.
    expect(computeTokenCostUsdc(tokens(0, 0, 0, 1_000_000), TIERED)).toBe(15_000_000n);
    // T = 200_000 exactly: base.
    expect(computeTokenCostUsdc(tokens(100_000, 50_000, 50_000, 0), TIERED))
      .toBe((100_000n * 3_000_000n + 50_000n * 300_000n + 50_000n * 3_750_000n + 500_000n) / 1_000_000n);
    // T = 200_001 (one more cache write): tier 1 prices every token.
    expect(computeTokenCostUsdc(tokens(100_000, 50_000, 50_001, 1_000), TIERED))
      .toBe((100_000n * 6_000_000n + 50_000n * 600_000n + 50_001n * 7_500_000n + 1_000n * 22_500_000n + 500_000n) / 1_000_000n);
    // Between the tiers: tier 1.
    expect(selectPricingLevel(TIERED, 500_000)).toEqual({ input: 6, output: 22.5, cached: 0.6, cacheWrite: 7.5, advertisesCached: true, aboveInputTokens: 200_000 });
    // At the second threshold: still tier 1; one above: tier 2.
    expect(selectPricingLevel(TIERED, 1_000_000)).toEqual({ input: 6, output: 22.5, cached: 0.6, cacheWrite: 7.5, advertisesCached: true, aboveInputTokens: 200_000 });
    expect(selectPricingLevel(TIERED, 1_000_001)).toEqual({ input: 12, output: 30, cached: 12, cacheWrite: 12, advertisesCached: false, aboveInputTokens: 1_000_000 });
    // Far above the last tier.
    expect(selectPricingLevel(TIERED, 9_000_000)).toEqual({ input: 12, output: 30, cached: 12, cacheWrite: 12, advertisesCached: false, aboveInputTokens: 1_000_000 });
    expect(selectPricingLevel(TIERED, 0)).toEqual({ input: 3, output: 15, cached: 0.3, cacheWrite: 3.75, advertisesCached: true, aboveInputTokens: null });
    expect(selectPricingLevel(TIERED, 200_000)).toEqual({ input: 3, output: 15, cached: 0.3, cacheWrite: 3.75, advertisesCached: true, aboveInputTokens: null });
  });

  it('reads a tier without a cached price at that tier input, never the base cached price', () => {
    const pricing: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.1,
      contextTiers: [{ aboveInputTokens: 100, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }],
    };
    // 1_000_000 reads + 1 fresh = T above 100: reads at 6, not 0.1.
    expect(computeTokenCostUsdc(tokens(1, 1_000_000, 0, 0), pricing)).toBe(6_000_006n);
    expect(selectPricingLevel(pricing, 101).cached).toBe(6);
    expect(selectPricingLevel(pricing, 101).advertisesCached).toBe(false);
    // Base keeps its own cached price.
    expect(selectPricingLevel(pricing, 100).cached).toBe(0.1);
    expect(selectPricingLevel(pricing, 100).advertisesCached).toBe(true);
    expect(selectPricingLevel({ inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, 0).advertisesCached).toBe(false);
  });

  it('gives the same cost for a price and the f32 it travels as', () => {
    const exact = { inputUsdPerMillion: 0.3, outputUsdPerMillion: 0.3 };
    const travelled = { inputUsdPerMillion: Math.fround(0.3), outputUsdPerMillion: Math.fround(0.3) };
    const count = tokens(10_000_000, 0, 0, 10_000_000);
    expect(computeTokenCostUsdc(count, exact)).toBe(computeTokenCostUsdc(count, travelled));
    expect(computeTokenCostUsdc(count, exact)).toBe(6_000_000n);
  });

  it('rounds a sum ending in exactly half a base unit up, and anything below it down', () => {
    // 1 token at 0.5 USD/M = 500_000 µ-units = half a base unit.
    expect(computeTokenCostUsdc(tokens(1, 0, 0, 0), { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0 })).toBe(1n);
    expect(computeTokenCostUsdc(tokens(1, 0, 0, 0), { inputUsdPerMillion: 0.499999, outputUsdPerMillion: 0 })).toBe(0n);
    // The sum is rounded once, not each part: two halves make one unit, not two.
    expect(computeTokenCostUsdc(tokens(1, 0, 0, 1), { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.5 })).toBe(1n);
  });

  it('does not overflow at 1e7 tokens of each kind at the largest price', () => {
    const max = MAX_TOKEN_USD_PER_MILLION;
    const pricing = { inputUsdPerMillion: max, outputUsdPerMillion: max, cachedInputUsdPerMillion: max, cacheWriteUsdPerMillion: max };
    expect(computeTokenCostUsdc(tokens(1e7, 1e7, 1e7, 1e7), pricing)).toBe(40_000_000n * 1_000_000n);
  });

  it('throws a RangeError on counts that are not non-negative safe integers; try… returns null', () => {
    const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    for (const bad of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => computeTokenCostUsdc(tokens(bad, 0, 0, 0), pricing)).toThrow(RangeError);
      expect(() => computeTokenCostUsdc(tokens(0, bad, 0, 0), pricing)).toThrow(RangeError);
      expect(() => computeTokenCostUsdc(tokens(0, 0, bad, 0), pricing)).toThrow(RangeError);
      expect(() => computeTokenCostUsdc(tokens(0, 0, 0, bad), pricing)).toThrow(RangeError);
      expect(tryComputeTokenCostUsdc(tokens(bad, 0, 0, 0), pricing)).toBeNull();
    }
    // Each count is safe but their sum is not.
    const half = Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1;
    expect(() => computeTokenCostUsdc(tokens(half, half, 0, 0), pricing)).toThrow(RangeError);
  });

  it('throws a TokenPricingError when a price of the selected level does not quantise; try… returns null', () => {
    const tooSmall = { inputUsdPerMillion: 4e-7, outputUsdPerMillion: 15 };
    expect(() => computeTokenCostUsdc(tokens(1, 0, 0, 0), tooSmall)).toThrow(TokenPricingError);
    expect(tryComputeTokenCostUsdc(tokens(1, 0, 0, 0), tooSmall)).toBeNull();
    const notFinite = { inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 15 };
    expect(tryComputeTokenCostUsdc(tokens(1, 0, 0, 0), notFinite)).toBeNull();
    // A broken price on a tier the request doesn't reach is not used.
    const brokenTier: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 1000, inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 15 }],
    };
    expect(computeTokenCostUsdc(tokens(1000, 0, 0, 0), brokenTier)).toBe(3000n);
    expect(tryComputeTokenCostUsdc(tokens(1001, 0, 0, 0), brokenTier)).toBeNull();
  });
});

describe('estimateMaxTokenCostUsdc', () => {
  it('equals the exact cost priced at input for flat pricing', () => {
    const flat = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };
    expect(estimateMaxTokenCostUsdc(250_000, 20_000, flat)).toBe(computeTokenCostUsdc(tokens(250_000, 0, 0, 20_000), flat));
    expect(estimateMaxTokenCostUsdc(0, 0, flat)).toBe(0n);
  });

  it('prices every input token at the higher of input and cache write of the worst level', () => {
    // Worst input-side price: tier 2 input 12 (tier 1 cache write is 7.5). Worst output: 30.
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED)).toBe(1_000n * 12n + 1_000n * 30n);
    const writeAboveInput = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75 };
    expect(estimateMaxTokenCostUsdc(1_000_000, 0, writeAboveInput)).toBe(3_750_000n);
    // It is never below the exact cost of any split of the same totals.
    for (const [fresh, cached, cacheWrite] of [[1_000_000, 0, 0], [0, 1_000_000, 0], [0, 0, 1_000_000], [300_000, 300_000, 400_001]]) {
      const exact = computeTokenCostUsdc(tokens(fresh!, cached!, cacheWrite!, 5_000), TIERED);
      expect(estimateMaxTokenCostUsdc(fresh! + cached! + cacheWrite!, 5_000, TIERED)!).toBeGreaterThanOrEqual(exact);
    }
  });

  it('counts only the levels a request with at most maxReachableInputTokens can reach (strict >)', () => {
    // TIERED: base 3 / cache write 3.75 / output 15; tier 1 above 200k: 6 / 7.5 / 22.5; tier 2 above 1M: 12 / 30.
    const base = 18_750n; // 1,000 × 3.75 + 1,000 × 15
    const tier1 = 30_000n; // 1,000 × 7.5 + 1,000 × 22.5
    const tier2 = 42_000n; // 1,000 × 12 + 1,000 × 30
    // Below and at a threshold the tier is not reachable: `>` is strict.
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 0)).toBe(base);
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 199_999)).toBe(base);
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 200_000)).toBe(base);
    // One token above it, the tier counts; the 1M tier does not until above 1M.
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 200_001)).toBe(tier1);
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 1_000_000)).toBe(tier1);
    expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, 1_000_001)).toBe(tier2);
    // Omitted or not a finite non-negative number: every level, as before.
    for (const unbounded of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(estimateMaxTokenCostUsdc(1_000, 1_000, TIERED, unbounded)).toBe(tier2);
    }
    // An unreachable tier that cannot be priced still makes the offer unpriceable.
    expect(estimateMaxTokenCostUsdc(10, 10, {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
      contextTiers: [{ aboveInputTokens: 1_000_000, inputUsdPerMillion: 4e-7, outputUsdPerMillion: 1 }],
    }, 20)).toBeNull();
  });

  it('is null when the offer cannot be priced or the counts are not integers', () => {
    expect(estimateMaxTokenCostUsdc(10, 10, { inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 })).toBeNull();
    expect(estimateMaxTokenCostUsdc(10, 10, { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: -1 })).toBeNull();
    expect(estimateMaxTokenCostUsdc(10, 10, {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
      contextTiers: [{ aboveInputTokens: 5, inputUsdPerMillion: 4e-7, outputUsdPerMillion: 1 }],
    })).toBeNull();
    expect(estimateMaxTokenCostUsdc(1.5, 10, { inputUsdPerMillion: 1, outputUsdPerMillion: 1 })).toBeNull();
    expect(estimateMaxTokenCostUsdc(10, -1, { inputUsdPerMillion: 1, outputUsdPerMillion: 1 })).toBeNull();
  });
});

describe('maxLevelPrices', () => {
  it('takes input and output over all levels, cached and cache write only where advertised', () => {
    expect(maxLevelPrices(TIERED)).toEqual({ input: 12, output: 30, cached: 0.6, cacheWrite: 7.5 });
  });

  it('leaves cached and cache write out when no level advertises one', () => {
    const pricing: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 100, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }],
    };
    expect(maxLevelPrices(pricing)).toEqual({ input: 6, output: 20 });
    expect(maxLevelPrices({ inputUsdPerMillion: 3, outputUsdPerMillion: 15 })).toEqual({ input: 3, output: 15 });
  });

  it('does not count a level that advertises no cached price at its input', () => {
    const pricing: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.3,
      contextTiers: [{ aboveInputTokens: 100, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }],
    };
    expect(maxLevelPrices(pricing).cached).toBe(0.3);
  });
});

describe('normalizeTokenPricing and hasTokenPricingExtension', () => {
  it('drops a cache-write price equal to its level input after f32 rounding', () => {
    expect(normalizeTokenPricing({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: Math.fround(0.3) }))
      .toEqual({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1 });
    expect(hasTokenPricingExtension({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3 })).toBe(false);
    expect(hasTokenPricingExtension({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75 })).toBe(true);
  });

  it('drops a tier cache-write price equal to that tier input, and empty tiers', () => {
    expect(normalizeTokenPricing({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: 6, outputUsdPerMillion: 20, cacheWriteUsdPerMillion: 6, cachedInputUsdPerMillion: 6 }],
    })).toEqual({
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [{ aboveInputTokens: 10, inputUsdPerMillion: 6, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 6 }],
    });
    expect(normalizeTokenPricing({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: [] }))
      .toEqual({ inputUsdPerMillion: 3, outputUsdPerMillion: 15 });
    expect(hasTokenPricingExtension({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: [] })).toBe(false);
    expect(hasTokenPricingExtension(TIERED)).toBe(true);
    expect(hasTokenPricingExtension(undefined)).toBe(false);
  });

  it('keeps tier order and leaves malformed values for validation', () => {
    const unordered: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      contextTiers: [
        { aboveInputTokens: 500, inputUsdPerMillion: 6, outputUsdPerMillion: 20 },
        { aboveInputTokens: 100, inputUsdPerMillion: 5, outputUsdPerMillion: 18 },
      ],
    };
    expect(normalizeTokenPricing(unordered).contextTiers!.map((tier) => tier.aboveInputTokens)).toEqual([500, 100]);
    const notArray = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: 'x' as never };
    expect(normalizeTokenPricing(notArray).contextTiers).toBe('x');
    expect(hasTokenPricingExtension(notArray)).toBe(true);
    expect(validateTokenPricing(notArray, 'p')).toContain('p.contextTiers must be an array');
  });

  it('does not change its input', () => {
    const input = structuredClone({ ...TIERED, contextTiers: TIERED.contextTiers!.map((tier) => ({ ...tier })) });
    const before = JSON.stringify(input);
    normalizeTokenPricing({ ...input, cacheWriteUsdPerMillion: 3 });
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('validateTokenPricing', () => {
  const base = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
  const tier = (aboveInputTokens: number, extra: Record<string, unknown> = {}) => ({ aboveInputTokens, inputUsdPerMillion: 6, outputUsdPerMillion: 20, ...extra });

  it('accepts flat, cache-write and tiered pricing', () => {
    expect(validateTokenPricing(base, 'p')).toEqual([]);
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: 0.3 }, 'p')).toEqual([]);
    expect(validateTokenPricing(TIERED, 'p')).toEqual([]);
    expect(validateTokenPricing({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, 'p')).toEqual([]);
    // A cache-write price may exceed input.
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: 30 }, 'p')).toEqual([]);
    // The full number of tiers, up to the largest threshold.
    expect(validateTokenPricing({ ...base, contextTiers: [tier(1), tier(2), tier(3), tier(MAX_CONTEXT_TIER_THRESHOLD)] }, 'p')).toEqual([]);
  });

  it('refuses base prices that are not finite, negative, or do not quantise', () => {
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: Number.NaN }, 'p')).toEqual(['p.inputUsdPerMillion must be a finite number >= 0']);
    expect(validateTokenPricing({ ...base, outputUsdPerMillion: -1 }, 'p')).toEqual(['p.outputUsdPerMillion must be a finite number >= 0']);
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: Number.POSITIVE_INFINITY }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: 4e-7 }, 'p')[0]).toMatch(/^p\.inputUsdPerMillion must be 0 or at least/);
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: 1e10 }, 'p')[0]).toMatch(/^p\.inputUsdPerMillion must be 0 or at least/);
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: 4e-7 }, 'p')).toHaveLength(1);
    // The base prices have no upper bound beyond quantisation, as before.
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: 2 * MAX_TOKEN_USD_PER_MILLION, cachedInputUsdPerMillion: 1 }, 'p')).toEqual([]);
  });

  it('refuses new price fields out of range', () => {
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: -1 }, 'p')).toEqual(['p.cacheWriteUsdPerMillion must be a finite number >= 0']);
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: Number.NaN }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: MAX_TOKEN_USD_PER_MILLION + 1 }, 'p')).toEqual([`p.cacheWriteUsdPerMillion must be at most ${MAX_TOKEN_USD_PER_MILLION}`]);
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: 4e-7 }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { inputUsdPerMillion: MAX_TOKEN_USD_PER_MILLION + 1 })] }, 'p'))
      .toEqual([`p.contextTiers[0].inputUsdPerMillion must be at most ${MAX_TOKEN_USD_PER_MILLION}`]);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { outputUsdPerMillion: -2 })] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { cachedInputUsdPerMillion: Number.NaN })] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { cacheWriteUsdPerMillion: 4e-7 })] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [{ aboveInputTokens: 10 } as never] }, 'p')).toHaveLength(2);
  });

  it('refuses empty, too many, or badly ordered tiers and bad thresholds', () => {
    expect(validateTokenPricing({ ...base, contextTiers: [] }, 'p')).toEqual(['p.contextTiers must not be empty']);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(1), tier(2), tier(3), tier(4), tier(5)] }, 'p'))
      .toEqual([`p.contextTiers must have at most ${MAX_CONTEXT_PRICING_TIERS} tiers`]);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(0)] }, 'p')).toEqual([`p.contextTiers[0].aboveInputTokens must be an integer from 1 to ${MAX_CONTEXT_TIER_THRESHOLD}`]);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(1.5)] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(MAX_CONTEXT_TIER_THRESHOLD + 1)] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(Number.NaN)] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(200), tier(100)] }, 'p'))
      .toEqual(['p.contextTiers[1].aboveInputTokens must be greater than the tier before it']);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(200), tier(200)] }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...base, contextTiers: [null as never] }, 'p')).toEqual(['p.contextTiers[0] must be an object']);
    expect(validateTokenPricing({ ...base, contextTiers: { 0: tier(1) } as never }, 'p')).toEqual(['p.contextTiers must be an array']);
  });

  it('refuses a cached price above input at any level', () => {
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: 4 }, 'p')).toEqual(['p.cachedInputUsdPerMillion must not exceed p.inputUsdPerMillion']);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { cachedInputUsdPerMillion: 7 })] }, 'p'))
      .toEqual(['p.contextTiers[0].cachedInputUsdPerMillion must not exceed p.contextTiers[0].inputUsdPerMillion']);
    expect(validateTokenPricing({ ...base, contextTiers: [tier(10, { cachedInputUsdPerMillion: 6 })] }, 'p')).toEqual([]);
  });

  it('skips only the base cached <= input rule with allowBaseCachedAboveInput', () => {
    const opts = { allowBaseCachedAboveInput: true };
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: 4 }, 'p', opts)).toEqual([]);
    // A tier is always checked.
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: 4, contextTiers: [tier(10, { cachedInputUsdPerMillion: 7 })] }, 'p', opts))
      .toEqual(['p.contextTiers[0].cachedInputUsdPerMillion must not exceed p.contextTiers[0].inputUsdPerMillion']);
    // Every other rule still applies, whatever the path says.
    const path = 'x.cachedInputUsdPerMillion must not exceed y';
    expect(validateTokenPricing({ ...base, cachedInputUsdPerMillion: -1 }, path, opts))
      .toEqual([`${path}.cachedInputUsdPerMillion must be a finite number >= 0`]);
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: 2_000_000 }, path, opts))
      .toEqual([`${path}.cacheWriteUsdPerMillion must be at most 1000000`]);
    expect(validateTokenPricing({ ...base, inputUsdPerMillion: 1e-9 }, path, opts)).toHaveLength(1);
  });

  it('refuses an extension on a free base level (D12)', () => {
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    expect(validateTokenPricing({ ...free, cacheWriteUsdPerMillion: 1 }, 'p')).toHaveLength(1);
    expect(validateTokenPricing({ ...free, contextTiers: [tier(10)] }, 'p')).toHaveLength(1);
    // A cache-write price equal to the (zero) input is no extension.
    expect(validateTokenPricing({ ...free, cacheWriteUsdPerMillion: 0 }, 'p')).toEqual([]);
    // A base level that charges only output is paid.
    expect(validateTokenPricing({ inputUsdPerMillion: 0, outputUsdPerMillion: 1, contextTiers: [tier(10)] }, 'p')).toEqual([]);
  });

  it('refuses something that is not an object, and works without a path', () => {
    expect(validateTokenPricing(null as never, 'p')).toEqual(['p must be an object']);
    expect(validateTokenPricing({ ...base, cacheWriteUsdPerMillion: -1 }, '')).toEqual(['cacheWriteUsdPerMillion must be a finite number >= 0']);
  });
});
