import { describe, expect, it } from 'vitest';
import {
  UNIT_BILLING_UNITS_V1,
  maxAcceptableClaim,
  validateUnitBillingUsage,
  type UnitBillingContext,
  type UnitBillingModelV1,
} from './billing.js';
import { WELL_KNOWN_SERVICE_API_PROTOCOLS } from './service-api.js';

describe('unit billing registry', () => {
  it('preserves billing unit positions in metadata', () => {
    expect(UNIT_BILLING_UNITS_V1.slice(0, 4)).toEqual([
      'output_images',
      'completed_requests',
      'video_generations',
      'video_seconds',
    ]);
  });

  it('appends input_characters and the speech protocol after the existing entries', () => {
    expect(UNIT_BILLING_UNITS_V1).toEqual(['output_images', 'completed_requests', 'video_generations', 'video_seconds', 'input_characters']);
    expect(WELL_KNOWN_SERVICE_API_PROTOCOLS.slice(6)).toEqual(['venice-video', 'fal-video', 'irp-suggest', 'openai-audio-speech']);
  });

  it('keeps service API protocol positions append-only', () => {
    expect(WELL_KNOWN_SERVICE_API_PROTOCOLS.slice(0, 6)).toEqual([
      'anthropic-messages',
      'openai-chat-completions',
      'openai-completions',
      'openai-responses',
      'openai-images',
      'typesafe-systemone',
    ]);
  });

  it('validates every reported unit against request limits', () => {
    const model: UnitBillingModelV1 = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] };
    const context: UnitBillingContext = {
      sellerPeerId: 'a'.repeat(40),
      provider: 'openai',
      service: 'image',
      serviceApiProtocol: 'openai-images',
      unitLimits: { output_images: 1, video_seconds: 8 },
    };

    expect(() => validateUnitBillingUsage(
      model,
      context,
      { version: 1, units: { video_seconds: '9' } },
      0n,
      1,
      { units: { video_seconds: 9 } },
    )).toThrow('Seller reported video_seconds=9 but request allowed 8');
  });
});

describe('maxAcceptableClaim', () => {
  it('allows one base unit per rounded part and 1 part in 2^23 above the buyer\'s own cost, and no more', () => {
    expect(maxAcceptableClaim(1n, 1, 1n)).toBe(2n);
    expect(maxAcceptableClaim(100_000n, 1, 1n)).toBe(100_001n);
    expect(maxAcceptableClaim(100_000n, 1)).toBe(100_002n);
    expect(maxAcceptableClaim((1n << 23n) - 1n, 1)).toBe((1n << 23n) + 1n);
    expect(maxAcceptableClaim(1n << 23n, 1)).toBe((1n << 23n) + 3n);
    // Exact past the integers a double holds.
    expect(maxAcceptableClaim((1n << 53n) + 3n, 1)).toBe(9_007_200_328_482_821n);
  });

  it('applies a multiplier before the rounding allowance', () => {
    expect(maxAcceptableClaim(100_000n, 1.4)).toBe(140_002n);
  });

  it('accepts nothing for work the buyer prices at zero or less', () => {
    expect(maxAcceptableClaim(0n, 1)).toBe(0n);
    expect(maxAcceptableClaim(0n, 1.4)).toBe(0n);
    expect(maxAcceptableClaim(-5n, 1)).toBe(0n);
  });

  it('accepts nothing for a multiplier that is zero, negative or not a number', () => {
    expect(maxAcceptableClaim(100_000n, 0)).toBe(0n);
    expect(maxAcceptableClaim(100_000n, -1)).toBe(0n);
    expect(maxAcceptableClaim(100_000n, Number.NaN)).toBe(0n);
    expect(maxAcceptableClaim(100_000n, Number.POSITIVE_INFINITY)).toBe(0n);
  });

  it('accepts nothing when a finite multiplier overflows the scaled cost', () => {
    expect(maxAcceptableClaim(100_000n, Number.MAX_VALUE)).toBe(0n);
  });
});

describe('validateUnitBillingUsage at a multiplier of 1', () => {
  const model: UnitBillingModelV1 = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] };
  const context: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
    unitLimits: { output_images: 1 },
  };
  const oneImage = { version: 1 as const, units: { output_images: '1' } };
  const observed = { units: { output_images: 1 } };

  it('accepts the buyer\'s price and rounding above it', () => {
    expect(validateUnitBillingUsage(model, context, oneImage, 40_000n, 1, observed)).toBe(40_000n);
    expect(validateUnitBillingUsage(model, context, oneImage, 40_002n, 1, observed)).toBe(40_000n);
  });

  it('refuses a cost above the buyer\'s price plus rounding', () => {
    expect(() => validateUnitBillingUsage(model, context, oneImage, 40_003n, 1, observed))
      .toThrow('Seller unit billing cost 40003 exceeds buyer estimate 40000');
  });

  it('refuses a positive cost for units that price to zero', () => {
    expect(() => validateUnitBillingUsage(
      model,
      context,
      { version: 1, units: { output_images: '0' } },
      1n,
      1,
      { units: { output_images: 0 } },
    )).toThrow('Positive unit billing cost recomputed to zero');
  });
});
