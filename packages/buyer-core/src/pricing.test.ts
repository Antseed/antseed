import { describe, it, expect } from 'vitest';
import {
  announcedPrice,
  announcedServicePricing,
  computeCostUsdc,
  computeUsageCostUsdc,
  freshInputTokens,
  hasPricedTokens,
  priceUsageUsdc,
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
    expect(priceUsageUsdc(usage, pricing)).toEqual({ costUsdc: 1_065_000n, priced: true });
    expect(computeUsageCostUsdc(usage, pricing)).toBe(1_065_000n);
  });

  it('uses explicit freshInputTokens when provided', () => {
    const usage = { inputTokens: 1_000n, cachedInputTokens: 900n, freshInputTokens: 400n, outputTokens: 100n };
    expect(freshInputTokens(usage)).toBe(400n);
    expect(priceUsageUsdc(usage, pricing)).toEqual({
      costUsdc: computeCostUsdc(400, 100, pricing, 900),
      priced: true,
    });
    expect(computeUsageCostUsdc(usage, pricing)).toBe(priceUsageUsdc(usage, pricing).costUsdc);
  });

  it('clamps fresh to zero when cached exceeds input', () => {
    const usage = { inputTokens: 100n, cachedInputTokens: 500n, outputTokens: 0n };
    expect(freshInputTokens(usage)).toBe(0n);
    expect(priceUsageUsdc(usage, pricing)).toEqual({
      costUsdc: computeCostUsdc(0, 0, pricing, 500),
      priced: true,
    });
  });

  it('subtracts large BigInts exactly without Number precision loss', () => {
    const base = 1n << 60n;
    expect(freshInputTokens({ inputTokens: base + 123n, cachedInputTokens: base })).toBe(123n);
  });

  it('clamps negative counts to zero so they neither inflate fresh nor reduce cost', () => {
    // Negative cached input must not inflate fresh = input - cached.
    expect(freshInputTokens({ inputTokens: 1_000n, cachedInputTokens: -500n })).toBe(1_000n);
    expect(priceUsageUsdc({ inputTokens: 1_000n, cachedInputTokens: -500n, outputTokens: 0n }, pricing)).toEqual({
      costUsdc: computeCostUsdc(1_000, 0, pricing, 0),
      priced: true,
    });
    // Negative input must not offset positive output.
    expect(freshInputTokens({ inputTokens: -100n, cachedInputTokens: 0n })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: -100n, cachedInputTokens: 0n, outputTokens: 100n }, pricing)).toEqual({
      costUsdc: computeCostUsdc(0, 100, pricing, 0),
      priced: true,
    });
    // Negative explicit fresh and negative output clamp to zero.
    expect(freshInputTokens({ inputTokens: 1_000n, cachedInputTokens: 0n, freshInputTokens: -50n })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: 0n, cachedInputTokens: 0n, outputTokens: -100n }, pricing)).toEqual({
      costUsdc: 0n,
      priced: false,
    });
  });

  it('clamps non-finite number counts to zero', () => {
    expect(freshInputTokens({ inputTokens: Number.NaN, cachedInputTokens: Number.POSITIVE_INFINITY })).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: Number.NaN, cachedInputTokens: Number.NEGATIVE_INFINITY, outputTokens: Number.POSITIVE_INFINITY }, pricing)).toEqual({
      costUsdc: 0n,
      priced: false,
    });
  });

  it('fails closed to zero without throwing when counts or cost products overflow IEEE-754 range', () => {
    const huge = 1n << 1024n;
    expect(priceUsageUsdc({ inputTokens: huge, cachedInputTokens: 0n, outputTokens: 0n }, pricing)).toEqual({
      costUsdc: 0n,
      priced: false,
    });
    expect(computeUsageCostUsdc({ inputTokens: huge, cachedInputTokens: 0n, outputTokens: 0n }, pricing)).toBe(0n);
    expect(priceUsageUsdc({ inputTokens: 1e308, cachedInputTokens: 0, outputTokens: 0 }, pricing)).toEqual({
      costUsdc: 0n,
      priced: false,
    });
    expect(computeCostUsdc(1e308, 0, pricing)).toBe(0n);
  });

  it('reports priced=true when positive tokens round to zero and priced=false when free or empty', () => {
    const subHalfUnit = { inputUsdPerMillion: 0.014285714, outputUsdPerMillion: 0 };
    expect(priceUsageUsdc({ inputTokens: 35n, cachedInputTokens: 0n, outputTokens: 0n }, subHalfUnit)).toEqual({
      costUsdc: 0n,
      priced: true,
    });
    expect(priceUsageUsdc({ inputTokens: 35n, cachedInputTokens: 0n, outputTokens: 0n }, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 })).toEqual({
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

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});
