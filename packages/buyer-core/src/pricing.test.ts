import { describe, it, expect } from 'vitest';
import { announcedPrice, announcedServicePricing, announcedUnitBillingModel, computeCostUsdc } from './pricing.js';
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

  it('normalizes unit-billing component prices to announcedPrice', () => {
    const normalized = announcedUnitBillingModel({
      version: 1,
      components: [
        { unit: 'video_generations', priceUsd: 1.23456749, match: { resolution: '1080p' } },
        { unit: 'output_images', priceUsd: 0.25 },
      ],
    });
    expect(normalized).toEqual({
      version: 1,
      components: [
        { unit: 'video_generations', priceUsd: announcedPrice(1.23456749), match: { resolution: '1080p' } },
        { unit: 'output_images', priceUsd: 0.25 },
      ],
    });
  });
});

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});
