import { describe, expect, it } from 'vitest';
import { extendedTokenPricingProblems, selectPricingLevel } from './token-pricing.js';
import type { ServiceTokenPricing } from './peer-metadata.js';

const BASE = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
const TIER = { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 };

describe('selectPricingLevel', () => {
  const pricing = { ...BASE, contextTiers: [TIER, { ...TIER, aboveInputTokens: 1_000_000, inputUsdPerMillion: 9 }] };

  it('takes the highest tier the input is above, and the base price at the threshold', () => {
    expect(selectPricingLevel(pricing, 200_000).inputUsdPerMillion).toBe(3);
    expect(selectPricingLevel(pricing, 200_001).inputUsdPerMillion).toBe(6);
    expect(selectPricingLevel(pricing, 1_000_001).inputUsdPerMillion).toBe(9);
  });
});

describe('extendedTokenPricingProblems', () => {
  it('accepts flat prices, cache writes below or above input, and ascending tiers', () => {
    expect(extendedTokenPricingProblems(BASE, 'p')).toEqual([]);
    expect(extendedTokenPricingProblems({ ...BASE, cacheWriteUsdPerMillion: 0 }, 'p')).toEqual([]);
    expect(extendedTokenPricingProblems({ ...BASE, cacheWriteUsdPerMillion: 3.75, contextTiers: [TIER] }, 'p')).toEqual([]);
  });

  // [the price, its field, the price it is held to, that one's field, how many times it]
  const above = [
    ['a tier input price', { ...BASE, contextTiers: [{ ...TIER, inputUsdPerMillion: 30.001 }] }, 'contextTiers[0].inputUsdPerMillion', 30.001, 'inputUsdPerMillion', 3, 10],
    ['a tier output price', { ...BASE, contextTiers: [TIER, { ...TIER, aboveInputTokens: 300_000, outputUsdPerMillion: 150.01 }] }, 'contextTiers[1].outputUsdPerMillion', 150.01, 'outputUsdPerMillion', 15, 10],
    ['a cache-write price', { ...BASE, cacheWriteUsdPerMillion: 6.0002 }, 'cacheWriteUsdPerMillion', 6.0002, 'inputUsdPerMillion', 3, 2],
    ["a tier's cache-write price", { ...BASE, contextTiers: [{ ...TIER, cacheWriteUsdPerMillion: 12.0002 }] }, 'contextTiers[0].cacheWriteUsdPerMillion', 12.0002, 'contextTiers[0].inputUsdPerMillion', 6, 2],
    ['a tier input price over free input', { inputUsdPerMillion: 0, outputUsdPerMillion: 15, contextTiers: [TIER] }, 'contextTiers[0].inputUsdPerMillion', 6, 'inputUsdPerMillion', 0, 10],
    ['a tier output price over free output', { inputUsdPerMillion: 3, outputUsdPerMillion: 0, contextTiers: [TIER] }, 'contextTiers[0].outputUsdPerMillion', 22.5, 'outputUsdPerMillion', 0, 10],
    ['a cache-write price over free input', { inputUsdPerMillion: 0, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 1 }, 'cacheWriteUsdPerMillion', 1, 'inputUsdPerMillion', 0, 2],
  ] as const;
  it.each(above)('refuses %s too many times the price it is held to, and names both', (_name, pricing, field, price, heldTo, base, times) => {
    expect(extendedTokenPricingProblems(pricing as ServiceTokenPricing, 'p')).toEqual([`p.${field} (${price}) must be at most ${times} times p.${heldTo} (${base})`]);
  });

  it('accepts a tier of exactly 10 times and cache writes of exactly 2 times, whatever float32 makes of the two prices, and a side that is free at every level', () => {
    for (let cents = 1; cents <= 2_000; cents += 1) {
      const [base, most] = [cents / 100, cents / 10];
      const pricing = {
        inputUsdPerMillion: base, outputUsdPerMillion: base, cacheWriteUsdPerMillion: cents / 50,
        contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: most, outputUsdPerMillion: most, cacheWriteUsdPerMillion: cents / 5 }],
      };
      expect(extendedTokenPricingProblems(pricing, 'p')).toEqual([]);
      // As a buyer reads it from the signed document.
      const read = JSON.parse(JSON.stringify(pricing), (_key, value: unknown) => (typeof value === 'number' ? Math.fround(value) : value)) as ServiceTokenPricing;
      expect(extendedTokenPricingProblems(read, 'p')).toEqual([]);
    }
    expect(extendedTokenPricingProblems({ inputUsdPerMillion: 3, outputUsdPerMillion: 0, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 6, outputUsdPerMillion: 0 }] }, 'p')).toEqual([]);
    // The same price once signed as float32.
    expect(extendedTokenPricingProblems({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.30000001, cacheWriteUsdPerMillion: 0.3 }, 'p')).toEqual([]);
    // 2 times 1.23456789, rounded to 6 digits.
    expect(extendedTokenPricingProblems({ inputUsdPerMillion: 1.23456789, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: 2.46914 }, 'p')).toEqual([]);
  });

  // [the price, its field, its price, what shorter requests pay]
  const below = [
    ['input price below the base', { ...BASE, contextTiers: [{ ...TIER, inputUsdPerMillion: 2.9 }] }, 'contextTiers[0].inputUsdPerMillion', 2.9, 3],
    ['output price below the base', { ...BASE, contextTiers: [{ ...TIER, outputUsdPerMillion: 14.9 }] }, 'contextTiers[0].outputUsdPerMillion', 14.9, 15],
    ['input price below the tier before', { ...BASE, contextTiers: [TIER, { ...TIER, aboveInputTokens: 300_000, inputUsdPerMillion: 5.9 }] }, 'contextTiers[1].inputUsdPerMillion', 5.9, 6],
    ['cached price below the base', { ...BASE, cachedInputUsdPerMillion: 0.3, contextTiers: [{ ...TIER, cachedInputUsdPerMillion: 0.2 }] }, 'contextTiers[0].cachedInputUsdPerMillion', 0.2, 0.3],
    ['cached price where shorter requests pay the input price', { ...BASE, contextTiers: [{ ...TIER, cachedInputUsdPerMillion: 2.9 }] }, 'contextTiers[0].cachedInputUsdPerMillion', 2.9, 3],
    ['cache-write price below the base', { ...BASE, cacheWriteUsdPerMillion: 5, contextTiers: [{ ...TIER, cacheWriteUsdPerMillion: 4 }] }, 'contextTiers[0].cacheWriteUsdPerMillion', 4, 5],
    ['input price, for cache writes, below the cache-write price before', { ...BASE, cacheWriteUsdPerMillion: 6, contextTiers: [{ ...TIER, inputUsdPerMillion: 5 }] }, 'contextTiers[0].cacheWriteUsdPerMillion', 5, 6],
  ] as const;
  it.each(below)("refuses a tier's %s, and names both", (_name, pricing, field, price, least) => {
    expect(extendedTokenPricingProblems(pricing as unknown as ServiceTokenPricing, 'p')).toEqual([`p.${field} (${price}) must not be below what shorter requests pay (${least})`]);
  });

  it('accepts a tier as dear as what comes before it, in every price', () => {
    const all = { ...BASE, cachedInputUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75 };
    expect(extendedTokenPricingProblems({ ...all, contextTiers: [{ aboveInputTokens: 16_000, ...all }, { aboveInputTokens: 32_000, ...all }] }, 'p')).toEqual([]);
  });

  it('refuses them on a service billed per unit, and leaves a flat price there alone', () => {
    const problem = "p can't have a cache-write price or context tiers: the service is billed per unit, such as an image or a video";
    for (const price of [{ ...BASE, cacheWriteUsdPerMillion: 3 }, { ...BASE, contextTiers: [TIER] }]) expect(extendedTokenPricingProblems(price, 'p', true)).toEqual([problem]);
    expect(extendedTokenPricingProblems(BASE, 'p', true)).toEqual([]);
  });

  // The hole of a sparse array is skipped by forEach, so it is a case of its own.
  const sparse = [TIER, { ...TIER, aboveInputTokens: 300_000 }];
  delete sparse[0];
  const refused: Array<[string, unknown]> = [
    ['a free base price', { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 1 }],
    ['a negative cache-write price', { ...BASE, cacheWriteUsdPerMillion: -1 }],
    ['a cache-write price that is not a number', { ...BASE, cacheWriteUsdPerMillion: '3' }],
    ['NaN', { ...BASE, cacheWriteUsdPerMillion: Number.NaN }],
    ['an empty tier list', { ...BASE, contextTiers: [] }],
    ['a tier list that is not a list', { ...BASE, contextTiers: { 0: TIER } }],
    ['too many tiers', { ...BASE, contextTiers: [16_001, 16_002, 16_003, 16_004, 16_005].map((aboveInputTokens) => ({ ...TIER, aboveInputTokens })) }],
    ['a sparse tier list', { ...BASE, contextTiers: sparse }],
    ['thresholds that do not ascend', { ...BASE, contextTiers: [TIER, TIER] }],
    ['a threshold of 0', { ...BASE, contextTiers: [{ ...TIER, aboveInputTokens: 0 }] }],
    ['a cached price above its input price', { ...BASE, cachedInputUsdPerMillion: 3.1, contextTiers: [TIER] }],
    ['a tier without an output price', { ...BASE, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 6 }] }],
    ['a base price that is free once signed as float32', { ...BASE, inputUsdPerMillion: 1e-50, outputUsdPerMillion: 0, contextTiers: [TIER] }],
    ['a tier with neither an input nor an output price', { ...BASE, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }] }],
    ['a tier cached price above its input price', { ...BASE, contextTiers: [{ ...TIER, cachedInputUsdPerMillion: 7 }] }],
  ];
  it('takes a threshold from 16,000 on, and each next one above the one before', () => {
    const problems = (...thresholds: number[]) => extendedTokenPricingProblems({ ...BASE, contextTiers: thresholds.map((aboveInputTokens) => ({ ...TIER, aboveInputTokens })) }, 'p');
    expect(problems(16_000, 16_001)).toEqual([]);
    expect(problems(15_999)).toEqual(['p.contextTiers[0].aboveInputTokens must be a whole number from 16000 to 10000000']);
    expect(problems(200_000, 200_000)).toEqual(['p.contextTiers[1].aboveInputTokens must be a whole number from 200001 to 10000000']);
  });

  it('reports a price that is no number at all, instead of throwing', () => {
    const notAPrice = JSON.parse('{"toString":1,"valueOf":1}') as number;
    expect(extendedTokenPricingProblems({ ...BASE, contextTiers: [{ ...TIER, inputUsdPerMillion: notAPrice, cachedInputUsdPerMillion: notAPrice }] }, 'p'))
      .toEqual(['p.contextTiers[0].inputUsdPerMillion', 'p.contextTiers[0].cachedInputUsdPerMillion'].map((field) => `${field} must be a number from 0 to 1000000`));
    expect(extendedTokenPricingProblems({ ...BASE, inputUsdPerMillion: notAPrice, contextTiers: [TIER] }, 'p')).toEqual(['p.inputUsdPerMillion must be a number from 0 to 1000000']);
  });

  it.each(['inputUsdPerMillion', 'outputUsdPerMillion', 'cachedInputUsdPerMillion'])('holds the %s of the service itself to the same range, and only beside the new prices', (field) => {
    for (const price of [1e39, 1_000_001, -1, Number.NaN]) {
      expect(extendedTokenPricingProblems({ ...BASE, cacheWriteUsdPerMillion: 0, [field]: price }, 'p')).toContain(`p.${field} must be a number from 0 to 1000000`);
      expect(extendedTokenPricingProblems({ ...BASE, [field]: price }, 'p')).toEqual([]);
    }
  });

  it('refuses a price above 0 that is signed as 0, in every field', () => {
    const tiny = 1e-46;
    const all = { inputUsdPerMillion: tiny, outputUsdPerMillion: tiny, cachedInputUsdPerMillion: tiny, cacheWriteUsdPerMillion: tiny };
    const problems = extendedTokenPricingProblems({ ...all, contextTiers: [{ aboveInputTokens: 16_000, ...all }] }, 'p').filter((problem) => problem.endsWith('is signed as 0: set 0 or a higher price'));
    expect(problems).toEqual(['', 'contextTiers[0].'].flatMap((level) => Object.keys(all).map((field) => `p.${level}${field} (1e-46) is signed as 0: set 0 or a higher price`)).sort((a, b) => problems.indexOf(a) - problems.indexOf(b)));
    expect(problems).toHaveLength(8);
  });

  for (const [name, pricing] of refused) {
    it(`refuses ${name}`, () => {
      expect(extendedTokenPricingProblems(pricing as ServiceTokenPricing, 'p')).not.toEqual([]);
    });
  }
});
