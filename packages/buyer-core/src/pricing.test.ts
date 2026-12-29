import { describe, it, expect } from 'vitest';
import { announcedPrice, announcedServicePricing, computeCostUsdc, computeMaxCostUsdc, computeUsageCostUsdc } from './pricing.js';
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

describe('cache-write prices and context tiers', () => {
  const writes = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 2 };
  const tiered = {
    inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1,
    contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }],
  };

  it('prices the written part of the fresh input at the cache-write price', () => {
    // 100 fresh + 30 written + 50 cached + 10 out.
    expect(computeCostUsdc(130, 10, writes, 50, 30)).toBe(195n);
    expect(computeUsageCostUsdc({ inputTokens: 180, cachedInputTokens: 50, outputTokens: 10, cacheWriteInputTokens: 30 }, writes)).toBe(195n);
  });

  it('prices cache writes at the input price without a cache-write price, and never as free', () => {
    expect(computeCostUsdc(130, 0, { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, 0, 30)).toBe(130n);
  });

  it('rounds a cache write at the input price as if it had not been reported', () => {
    const flat = { inputUsdPerMillion: 0.3, outputUsdPerMillion: 0.3 };
    for (const pricing of [flat, { ...flat, cacheWriteUsdPerMillion: 0.3 }]) {
      expect(computeCostUsdc(1_035, 0, pricing, 0, 1_027)).toBe(computeCostUsdc(1_035, 0, pricing));
    }
  });

  it('rounds half a base unit up beside a cache-write price of any size or context tiers, and a flat price as before', () => {
    const flat = { inputUsdPerMillion: 1.5, outputUsdPerMillion: 1 };
    const contextTiers = [{ aboveInputTokens: 1_000, inputUsdPerMillion: 3, outputUsdPerMillion: 1 }];
    // 83 x 1.50 = 124.5
    expect([flat, { ...flat, cacheWriteUsdPerMillion: 0.5 }, { ...flat, cacheWriteUsdPerMillion: 1.5 }, { ...flat, contextTiers }].map((pricing) => computeCostUsdc(83, 0, pricing))).toEqual([124n, 125n, 125n, 125n]);
  });

  it('rounds half a base unit up, though its amount in USD is not exact', () => {
    // 5 x 0.60 + 1,302 written x 0.75 + 2 x 2.50 = 984.5
    expect(computeCostUsdc(1_307, 2, { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5, cacheWriteUsdPerMillion: 0.75 }, 0, 1_302)).toBe(985n);
  });

  it('counts no more cache writes than there is fresh input', () => {
    expect(computeCostUsdc(100, 0, writes, 0, 1_000)).toBe(200n);
  });

  it('picks the tier by all input, cached included, and prices every token at it', () => {
    expect(computeCostUsdc(150_000, 1_000, tiered, 50_000)).toBe(156_000n);
    // The tier names no cached price, so its cache hits cost its input price.
    expect(computeCostUsdc(150_001, 1_000, tiered, 50_000)).toBe(404_002n);
  });

  it('announces every price of a tier the way buyers read it', () => {
    // A tier can't have tiers of its own: whatever a config names so is not read.
    expect(() => announcedServicePricing({ ...tiered, contextTiers: [{ ...tiered.contextTiers[0]!, contextTiers: {} } as never] })).not.toThrow();
    expect(announcedServicePricing({ ...tiered, cacheWriteUsdPerMillion: 0.30000001, contextTiers: [{ ...tiered.contextTiers[0]!, inputUsdPerMillion: 0.70000001 }] }))
      .toEqual({ ...tiered, cacheWriteUsdPerMillion: 0.3, contextTiers: [{ ...tiered.contextTiers[0]!, inputUsdPerMillion: 0.7 }] });
  });

  it('bounds a cost by the dearest input price, at the levels the prompt can reach', () => {
    expect(computeMaxCostUsdc(1_000, 10, writes)).toBe(2_010n);
    // A cached price above the input price (sellers may announce one) bounds it too.
    expect(computeMaxCostUsdc(1_000, 0, { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 3 })).toBe(3_000n);
    expect(computeMaxCostUsdc(1_000, 10, tiered)).toBe(2_010n);
    // The estimate may be half the upstream's count, so 100,001 tokens can reach the tier.
    expect(computeMaxCostUsdc(100_001, 10, tiered)).toBe(400_044n);
    const cheaperWhenLong = { inputUsdPerMillion: 10, outputUsdPerMillion: 0, contextTiers: [{ aboveInputTokens: 150_000, inputUsdPerMillion: 1, outputUsdPerMillion: 1 }] };
    // 150,000 tokens still pay the base price.
    expect(computeMaxCostUsdc(110_000, 0, cheaperWhenLong)).toBe(1_500_000n);
  });

  it('bounds a tiered cost by the prompt it allows for, and never rounds below the bill', () => {
    // An estimate of 80,000 allows for 160,000 tokens, all still under the tier.
    expect(computeMaxCostUsdc(80_000, 10, tiered)).toBe(160_010n);
    // 249 x 0.5 = 124.5: billed 125.
    const halves = { inputUsdPerMillion: 0.25, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: 0.5 };
    expect(computeCostUsdc(249, 0, halves, 0, 249)).toBe(125n);
    expect(computeMaxCostUsdc(249, 0, halves)).toBe(125n);
    // A flat price keeps its estimate and its rounding.
    expect(computeMaxCostUsdc(249, 0, { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 })).toBe(computeCostUsdc(249, 0, { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }));
  });
});

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});
