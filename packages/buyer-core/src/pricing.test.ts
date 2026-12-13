import { describe, it, expect } from 'vitest';
import {
  announcedPrice,
  announcedServicePricing,
  buildProviderPricingMaps,
  clampPricingToCeiling,
  computeCostUsdc,
  computeUsageCostUsdc,
  freshInputTokens,
  hasPricedTokens,
  isPricingWithinCeiling,
  isValidTokenRate,
  MAX_SAFE_TOKEN_COUNT,
  priceUsageUsdc,
  sameEffectiveServicePricing,
} from './pricing.js';
import { formatUsdc, parseUsdc } from './usdc-utils.js';

describe('computeCostUsdc', () => {
  const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };

  it('prices fresh input, cached input, and output separately', () => {
    // 250k fresh * $3/M + 50k cached * $0.30/M + 20k out * $15/M = $1.065 = 1_065_000 base units
    expect(computeCostUsdc(250_000, 20_000, pricing, 50_000)).toBe(1_065_000n);
  });

  it('falls back to the input rate when no cached rate is set', () => {
    const noCachedRate = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    expect(computeCostUsdc(250_000, 20_000, noCachedRate, 50_000)).toBe(1_200_000n);
  });

  it('is zero for zero usage', () => {
    expect(computeCostUsdc(0, 0, pricing)).toBe(0n);
  });
});

describe('hasPricedTokens', () => {
  const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };

  it('is true for fresh input tokens at a positive input rate', () => {
    expect(hasPricedTokens(10, 0, pricing)).toBe(true);
  });

  it('prices cached input tokens at the input rate when no cached rate is set', () => {
    expect(hasPricedTokens(0, 0, { inputUsdPerMillion: 3, outputUsdPerMillion: 0 }, 10)).toBe(true);
  });

  it('is false for cached input tokens at an explicit cached rate of zero', () => {
    expect(hasPricedTokens(0, 0, { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0 }, 10)).toBe(false);
  });

  it('is true for output tokens at a positive output rate', () => {
    expect(hasPricedTokens(0, 10, pricing)).toBe(true);
  });

  it('is true for priced tokens that cost under half a base unit and price to zero', () => {
    const subHalfUnit = { inputUsdPerMillion: Math.fround(0.02), outputUsdPerMillion: 0 };
    expect(computeCostUsdc(25, 0, subHalfUnit)).toBe(0n);
    expect(hasPricedTokens(25, 0, subHalfUnit)).toBe(true);
  });

  it('is false for zero tokens', () => {
    expect(hasPricedTokens(0, 0, pricing, 0)).toBe(false);
  });

  it('is false for tokens only at a zero rate', () => {
    expect(hasPricedTokens(10, 0, { inputUsdPerMillion: 0, outputUsdPerMillion: 15 })).toBe(false);
  });
});

describe('freshInputTokens and priceUsageUsdc', () => {
  const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };

  it('derives fresh tokens from input minus cached when explicit freshInputTokens is absent', () => {
    const usage = { inputTokens: 300_000n, cachedInputTokens: 50_000n, outputTokens: 20_000n };
    expect(freshInputTokens(usage)).toBe(250_000n);
    expect(priceUsageUsdc(usage, pricing)).toEqual({ valid: true, costUsdc: 1_065_000n, priced: true });
    expect(computeUsageCostUsdc(usage, pricing)).toBe(1_065_000n);
  });

  it('uses explicit freshInputTokens when provided', () => {
    const usage = { inputTokens: 1_000n, cachedInputTokens: 900n, freshInputTokens: 400n, outputTokens: 100n };
    expect(freshInputTokens(usage)).toBe(400n);
    expect(priceUsageUsdc(usage, pricing)).toEqual({
      valid: true,
      costUsdc: computeCostUsdc(400, 100, pricing, 900),
      priced: true,
    });
    expect(computeUsageCostUsdc(usage, pricing)).toBe(priceUsageUsdc(usage, pricing).costUsdc);
  });

  it('clamps fresh to zero when cached exceeds input', () => {
    const usage = { inputTokens: 100n, cachedInputTokens: 500n, outputTokens: 0n };
    expect(freshInputTokens(usage)).toBe(0n);
    expect(priceUsageUsdc(usage, pricing)).toEqual({
      valid: true,
      costUsdc: computeCostUsdc(0, 0, pricing, 500),
      priced: true,
    });
  });

  it('subtracts large BigInts exactly without Number precision loss', () => {
    const base = 1n << 60n;
    expect(freshInputTokens({ inputTokens: base + 123n, cachedInputTokens: base })).toBe(123n);
  });

  it('rejects negative, non-finite, non-integer, or inconsistent counts in priceUsageUsdc while freshInputTokens clamps', () => {
    // Negative cached input must not inflate fresh = input - cached.
    expect(freshInputTokens({ inputTokens: 1_000n, cachedInputTokens: -500n })).toBe(1_000n);
    expect(priceUsageUsdc({ inputTokens: 1_000n, cachedInputTokens: -500n, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    // Negative input must not offset positive output.
    expect(freshInputTokens({ inputTokens: -100n, cachedInputTokens: 0n })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: -100n, cachedInputTokens: 0n, outputTokens: 100n }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    // Negative explicit fresh and negative output clamp in freshInputTokens and are rejected by priceUsageUsdc.
    expect(freshInputTokens({ inputTokens: 1_000n, cachedInputTokens: 0n, freshInputTokens: -50n })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: 1_000n, cachedInputTokens: 0n, freshInputTokens: -50n, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    expect(priceUsageUsdc({ inputTokens: 0n, cachedInputTokens: 0n, outputTokens: -100n }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    // Explicit freshInputTokens exceeding inputTokens is invalid.
    expect(priceUsageUsdc({ inputTokens: 100n, cachedInputTokens: 0n, freshInputTokens: 101n, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    // Fractional counts are invalid.
    expect(priceUsageUsdc({ inputTokens: 10.5, cachedInputTokens: 0, outputTokens: 0 }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
  });

  it('rejects non-finite number counts and invalid pricing rates distinctly from free usage', () => {
    expect(freshInputTokens({ inputTokens: Number.NaN, cachedInputTokens: Number.POSITIVE_INFINITY })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: Number.NaN, cachedInputTokens: Number.NEGATIVE_INFINITY, outputTokens: Number.POSITIVE_INFINITY }, pricing)).toEqual({
      valid: false,
      reason: 'invalid_count',
      costUsdc: 0n,
      priced: false,
    });
    expect(priceUsageUsdc({ inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 0n }, { inputUsdPerMillion: -1, outputUsdPerMillion: 1 })).toEqual({
      valid: false,
      reason: 'invalid_pricing',
      costUsdc: 0n,
      priced: false,
    });
    expect(priceUsageUsdc({ inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 0n }, { inputUsdPerMillion: Number.POSITIVE_INFINITY, outputUsdPerMillion: 1 })).toEqual({
      valid: false,
      reason: 'invalid_pricing',
      costUsdc: 0n,
      priced: false,
    });
  });

  it('reports overflow distinctly instead of valid free usage when counts or cost products exceed safe range', () => {
    const huge = 1n << 1024n;
    expect(priceUsageUsdc({ inputTokens: huge, cachedInputTokens: 0n, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'overflow',
      costUsdc: 0n,
      priced: false,
    });
    expect(priceUsageUsdc({ inputTokens: MAX_SAFE_TOKEN_COUNT + 1n, cachedInputTokens: 0n, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'overflow',
      costUsdc: 0n,
      priced: false,
    });
    expect(priceUsageUsdc({ inputTokens: 100n, cachedInputTokens: 0n, freshInputTokens: huge, outputTokens: 0n }, pricing)).toEqual({
      valid: false,
      reason: 'overflow',
      costUsdc: 0n,
      priced: false,
    });
    // Safe count multiplied by rate producing a subtotal above MAX_SAFE_INTEGER overflows.
    expect(priceUsageUsdc({ inputTokens: MAX_SAFE_TOKEN_COUNT, cachedInputTokens: 0n, outputTokens: 0n }, { inputUsdPerMillion: 10, outputUsdPerMillion: 10 })).toEqual({
      valid: false,
      reason: 'overflow',
      costUsdc: 0n,
      priced: false,
    });
    expect(computeUsageCostUsdc({ inputTokens: huge, cachedInputTokens: 0n, outputTokens: 0n }, pricing)).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: 1e308, cachedInputTokens: 0, outputTokens: 0 }, pricing)).toEqual({
      valid: false,
      reason: 'overflow',
      costUsdc: 0n,
      priced: false,
    });
    expect(computeCostUsdc(1e308, 0, pricing)).toBe(0n);
  });

  it('reports priced=true when positive tokens round to zero and priced=false when free or empty', () => {
    const subHalfUnit = { inputUsdPerMillion: 0.014285714, outputUsdPerMillion: 0 };
    expect(priceUsageUsdc({ inputTokens: 35n, cachedInputTokens: 0n, outputTokens: 0n }, subHalfUnit)).toEqual({
      valid: true,
      costUsdc: 0n,
      priced: true,
    });
    expect(priceUsageUsdc({ inputTokens: 35n, cachedInputTokens: 0n, outputTokens: 0n }, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 })).toEqual({
      valid: true,
      costUsdc: 0n,
      priced: false,
    });
  });
});

describe('announcedPrice', () => {
  it('is the shortest decimal with the price\'s float32, which the float32 maps back to', () => {
    expect(announcedPrice(0.7)).toBe(0.7);
    expect(announcedPrice(Math.fround(0.7))).toBe(0.7);
    expect(announcedPrice(0.70000001)).toBe(0.7);
    expect(announcedPrice(0.000001)).toBe(0.000001);
    expect(announcedPrice(0)).toBe(0);
    for (const price of [0.123456789, 2.718281828, 1234.5678, 15]) {
      expect(Math.fround(announcedPrice(price))).toBe(Math.fround(price));
      expect(announcedPrice(announcedPrice(price))).toBe(announcedPrice(price));
    }
  });

  it('keeps an unset cached-input price unset', () => {
    expect(announcedServicePricing({ inputUsdPerMillion: 0.30000001, outputUsdPerMillion: 1 })).toEqual({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1 });
    expect(announcedServicePricing({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0 }).cachedInputUsdPerMillion).toBe(0);
  });
});

describe('isPricingWithinCeiling / clampPricingToCeiling', () => {
  it('validates rates and accepts only quotes at or below announced ceilings on every component', () => {
    expect(isValidTokenRate(0)).toBe(true);
    expect(isValidTokenRate(2.5)).toBe(true);
    expect(isValidTokenRate(-0.01)).toBe(false);
    expect(isValidTokenRate(Number.NaN)).toBe(false);
    expect(isValidTokenRate(Number.POSITIVE_INFINITY)).toBe(false);

    const ceiling = { inputUsdPerMillion: 2, outputUsdPerMillion: 6, cachedInputUsdPerMillion: 0.5 };
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 2, outputUsdPerMillion: 6, cachedInputUsdPerMillion: 0.5 }, ceiling)).toBe(true);
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 1, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.25 }, ceiling)).toBe(true);
    // Omitting cachedInputUsdPerMillion defaults cached to input (1 > 0.5 ceiling): rejected.
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 1, outputUsdPerMillion: 3 }, ceiling)).toBe(false);
    // Any single component above ceiling is rejected.
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 2.01, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5 }, ceiling)).toBe(false);
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 1, outputUsdPerMillion: 6.01, cachedInputUsdPerMillion: 0.5 }, ceiling)).toBe(false);
    expect(isPricingWithinCeiling({ inputUsdPerMillion: 1, outputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.6 }, ceiling)).toBe(false);
  });

  it('clamps each rate component to ceiling without inflating cached input or adding unnecessary cached fields', () => {
    expect(clampPricingToCeiling(
      { inputUsdPerMillion: 100, outputUsdPerMillion: 100 },
      { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
    )).toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });

    expect(clampPricingToCeiling(
      { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
    )).toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5 });

    expect(clampPricingToCeiling(
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 },
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2 },
    )).toEqual({ inputUsdPerMillion: 2, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 });

    // Explicit cached rate equal to input rate is effectively identical to unset cached rate.
    expect(sameEffectiveServicePricing(
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 2 },
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2 },
    )).toBe(true);
    expect(sameEffectiveServicePricing(
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 1 },
      { inputUsdPerMillion: 2, outputUsdPerMillion: 2 },
    )).toBe(false);
  });
});

describe('buildProviderPricingMaps', () => {
  it('normalizes provider keys, copies scoped and unscoped maps, and keeps last-write unscoped order', () => {
    const result = buildProviderPricingMaps({
      ' OpenAI ': {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        services: { shared: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, alpha: { inputUsdPerMillion: 3, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0 } },
      },
      Anthropic: {
        defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.5 },
        services: { shared: { inputUsdPerMillion: 6, outputUsdPerMillion: 12 } },
      },
    });
    expect(Object.keys(result.providerDefaults)).toEqual(['openai', 'anthropic']);
    expect(result.providerDefaults.openai).toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 2 });
    expect(result.providerDefaults.anthropic).toEqual({ inputUsdPerMillion: 5, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.5 });
    expect(result.providerServices.openai?.shared).toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 2 });
    expect(result.providerServices.anthropic?.shared).toEqual({ inputUsdPerMillion: 6, outputUsdPerMillion: 12 });
    // Unscoped map preserves iteration-order last write for overlapping service names.
    expect(result.services.shared).toEqual({ inputUsdPerMillion: 6, outputUsdPerMillion: 12 });
    expect(result.services.alpha).toEqual({ inputUsdPerMillion: 3, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0 });
  });
});

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});
