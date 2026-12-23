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
  it('accepts flat prices, cache writes at any ratio to input, and ascending tiers', () => {
    expect(extendedTokenPricingProblems(BASE, 'p')).toEqual([]);
    expect(extendedTokenPricingProblems({ ...BASE, cacheWriteUsdPerMillion: 0 }, 'p')).toEqual([]);
    expect(extendedTokenPricingProblems({ ...BASE, cacheWriteUsdPerMillion: 3.75, contextTiers: [TIER] }, 'p')).toEqual([]);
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
    ['too many tiers', { ...BASE, contextTiers: [1, 2, 3, 4, 5].map((aboveInputTokens) => ({ ...TIER, aboveInputTokens })) }],
    ['a sparse tier list', { ...BASE, contextTiers: sparse }],
    ['thresholds that do not ascend', { ...BASE, contextTiers: [TIER, TIER] }],
    ['a threshold of 0', { ...BASE, contextTiers: [{ ...TIER, aboveInputTokens: 0 }] }],
    ['a tier without an output price', { ...BASE, contextTiers: [{ aboveInputTokens: 1, inputUsdPerMillion: 6 }] }],
    ['a base price that is free once signed as float32', { ...BASE, inputUsdPerMillion: 1e-50, outputUsdPerMillion: 0, contextTiers: [TIER] }],
    ['a tier with neither an input nor an output price', { ...BASE, contextTiers: [{ aboveInputTokens: 1, inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 2 }] }],
    ['a tier cached price above its input price', { ...BASE, contextTiers: [{ ...TIER, cachedInputUsdPerMillion: 7 }] }],
  ];
  it('reports a price that is no number at all, instead of throwing', () => {
    const notAPrice = JSON.parse('{"toString":1,"valueOf":1}') as number;
    expect(extendedTokenPricingProblems({ ...BASE, contextTiers: [{ ...TIER, inputUsdPerMillion: notAPrice, cachedInputUsdPerMillion: notAPrice }] }, 'p'))
      .toEqual(['p.contextTiers[0].inputUsdPerMillion', 'p.contextTiers[0].cachedInputUsdPerMillion'].map((field) => `${field} must be a number from 0 to 1000000`));
    expect(extendedTokenPricingProblems({ ...BASE, inputUsdPerMillion: notAPrice, contextTiers: [TIER] }, 'p')).toEqual([]);
  });

  for (const [name, pricing] of refused) {
    it(`refuses ${name}`, () => {
      expect(extendedTokenPricingProblems(pricing as ServiceTokenPricing, 'p')).not.toEqual([]);
    });
  }
});
