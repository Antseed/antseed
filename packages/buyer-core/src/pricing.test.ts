import { describe, it, expect } from 'vitest';
import { computeCostUsdc, hasPricedTokens } from './pricing.js';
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

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});
