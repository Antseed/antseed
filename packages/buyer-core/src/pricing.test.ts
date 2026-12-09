import { describe, it, expect } from 'vitest';
import {
  computeCostUsdc,
  computeTokenCostUsdc,
  estimateCostFromBytes,
  estimateMaxTokenCostUsdc,
  estimateTokensFromBytes,
  estimateTokensFromText,
  toTokenCount,
  tryComputeTokenCostUsdc,
  type ServicePricing,
} from './pricing.js';
import * as protocolTokenPricing from '@antseed/protocol/token-pricing';
import * as buyerCore from './index.js';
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

describe('usdc-utils', () => {
  it('formats and parses base units', () => {
    expect(formatUsdc(1_500_000n)).toContain('1.5');
    expect(parseUsdc('1.5')).toBe(1_500_000n);
    expect(parseUsdc(formatUsdc(123_456n))).toBe(123_456n);
  });
});

describe('computeCostUsdc (deprecated wrapper)', () => {
  it('is computeTokenCostUsdc with no cache writes', () => {
    const pricings: ServicePricing[] = [
      { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 },
      { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      { inputUsdPerMillion: 0.7, outputUsdPerMillion: 2.1, cacheWriteUsdPerMillion: 0.9 },
      {
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2 }],
      },
    ];
    const counts: Array<[number, number, number]> = [[0, 0, 0], [250_000, 20_000, 50_000], [999, 7, 1], [1_000, 3, 1], [123_457, 8_191, 77]];
    for (const pricing of pricings) {
      for (const [fresh, output, cached] of counts) {
        expect(computeCostUsdc(fresh, output, pricing, cached)).toBe(
          computeTokenCostUsdc({ freshInputTokens: fresh, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output }, pricing),
        );
      }
    }
  });
});

describe('token pricing re-exports', () => {
  it('are the protocol implementations', () => {
    expect(computeTokenCostUsdc).toBe(protocolTokenPricing.computeTokenCostUsdc);
    expect(tryComputeTokenCostUsdc).toBe(protocolTokenPricing.tryComputeTokenCostUsdc);
    expect(estimateMaxTokenCostUsdc).toBe(protocolTokenPricing.estimateMaxTokenCostUsdc);
    expect(buyerCore.maxLevelPrices).toBe(protocolTokenPricing.maxLevelPrices);
    expect(buyerCore.selectPricingLevel).toBe(protocolTokenPricing.selectPricingLevel);
    expect(buyerCore.validateTokenPricing).toBe(protocolTokenPricing.validateTokenPricing);
    expect(buyerCore.normalizeTokenPricing).toBe(protocolTokenPricing.normalizeTokenPricing);
    expect(buyerCore.hasTokenPricingExtension).toBe(protocolTokenPricing.hasTokenPricingExtension);
    expect(buyerCore.quantizeUsdPerMillion).toBe(protocolTokenPricing.quantizeUsdPerMillion);
    expect(buyerCore.TokenPricingError).toBe(protocolTokenPricing.TokenPricingError);
    expect(buyerCore.MAX_CONTEXT_PRICING_TIERS).toBe(protocolTokenPricing.MAX_CONTEXT_PRICING_TIERS);
    expect(buyerCore.MAX_CONTEXT_TIER_THRESHOLD).toBe(protocolTokenPricing.MAX_CONTEXT_TIER_THRESHOLD);
    expect(buyerCore.MAX_TOKEN_USD_PER_MILLION).toBe(protocolTokenPricing.MAX_TOKEN_USD_PER_MILLION);
    expect(buyerCore.DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE).toBe(protocolTokenPricing.DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE);
  });
});

describe('token estimates', () => {
  it('are non-negative integers', () => {
    expect(toTokenCount(3)).toBe(3);
    expect(toTokenCount(2.1)).toBe(3);
    expect(toTokenCount(0)).toBe(0);
    expect(toTokenCount(-4)).toBe(0);
    expect(toTokenCount(Number.NaN)).toBe(0);
    expect(toTokenCount(Number.POSITIVE_INFINITY)).toBe(0);
    for (const text of ['', 'The quick brown fox jumps over the lazy dog', '让天空更温暖 🌅', '{"a":[1,2,3]}'.repeat(50)]) {
      const fromText = estimateTokensFromText(text);
      const fromBytes = estimateTokensFromBytes(new TextEncoder().encode(text));
      expect(Number.isSafeInteger(fromText) && fromText >= 0).toBe(true);
      expect(fromBytes).toBe(fromText);
    }
  });
});

describe('estimateCostFromBytes', () => {
  const input = new TextEncoder().encode('What is the capital of France? '.repeat(20));
  const output = new TextEncoder().encode('Paris is the capital of France. '.repeat(10));

  it('is the exact cost priced at input for flat pricing', () => {
    const flat = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };
    const estimate = estimateCostFromBytes(input, output, flat);
    expect(estimate.cost).toBe(computeTokenCostUsdc({
      freshInputTokens: estimate.inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: estimate.outputTokens,
    }, flat));
  });

  it('is an upper bound at the worst level for extended pricing', () => {
    const tiered: ServicePricing = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5 }],
    };
    const estimate = estimateCostFromBytes(input, output, tiered);
    expect(estimate.cost).toBe(estimateMaxTokenCostUsdc(estimate.inputTokens, estimate.outputTokens, tiered));
    // Above what the base level would charge for the same tokens.
    expect(estimate.cost!).toBeGreaterThan(computeTokenCostUsdc({
      freshInputTokens: estimate.inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: estimate.outputTokens,
    }, tiered));
  });

  it('is null when the pricing cannot be priced exactly', () => {
    expect(estimateCostFromBytes(input, output, { inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 }).cost).toBeNull();
  });
});
