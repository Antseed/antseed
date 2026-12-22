import { describe, expect, it } from 'vitest';
import {
  UNIT_BILLING_UNITS_V1,
  maxAcceptableClaim,
  usdToMicroUsdc,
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
  it('allows two base units and 1 part in 2^23 above the buyer\'s own cost, and no more', () => {
    expect(maxAcceptableClaim(1n, 1)).toBe(4n);
    expect(maxAcceptableClaim(100_000n, 1)).toBe(100_003n);
    expect(maxAcceptableClaim(1n << 23n, 1)).toBe((1n << 23n) + 3n);
    expect(maxAcceptableClaim((1n << 23n) + 1n, 1)).toBe((1n << 23n) + 5n);
  });

  /** The shortest decimal with the same float32: how a buyer reads a price back from metadata. */
  const shortest = (price: number): number => {
    const single = Math.fround(price);
    for (let digits = 1; digits <= 9; digits += 1) {
      const candidate = Number(single.toPrecision(digits));
      if (Math.fround(candidate) === single) return candidate;
    }
    return single;
  };

  it('covers every honest claim of a token part plus a unit part priced from a float32 (200,000 random costs)', () => {
    let state = 1;
    const random = (): number => { // mulberry32
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    /** A configured price at the very edge of a float32's rounding interval, where the two prices are furthest apart. */
    const edgePrice = (near: number): number => {
      const single = Math.fround(near);
      const step = 2 ** (Math.floor(Math.log2(single)) - 23);
      return single + (random() < 0.5 ? -1 : 1) * step * 0.4999999;
    };
    // Below $1 the price error alone stays under a base unit: an excess of 2 is both parts rounding up.
    let largestBelowOneDollar = 0n;
    for (let i = 0; i < 200_000; i += 1) {
      // Half of them are two parts of $0.12 to $0.50, where both often round up at once.
      const small = i % 2 === 0;
      const tokenPrice = edgePrice(small ? 0.25 + random() / 4 : 10 ** (random() * 6 - 4));
      const unitPrice = edgePrice(small ? 0.25 + random() / 4 : 10 ** (random() * 6 - 4));
      const tokens = small ? 500_000 + Math.floor(random() * 500_000) : Math.floor(10 ** (random() * 8));
      const images = small ? 1 : Math.floor(random() * 10);
      const cost = (read: (price: number) => number): bigint =>
        usdToMicroUsdc((tokens * read(tokenPrice)) / 1_000_000) + usdToMicroUsdc(images * read(unitPrice));
      const claim = cost((price) => price);
      for (const read of [Math.fround, shortest]) {
        const own = cost(read);
        if (own === 0n) continue;
        if (own < 1_000_000n && claim - own > largestBelowOneDollar) largestBelowOneDollar = claim - own;
        if (claim > maxAcceptableClaim(own, 1)) {
          throw new Error(`honest claim ${claim} refused at own cost ${own}: ${tokens} tokens at ${tokenPrice}, ${images} images at ${unitPrice}`);
        }
      }
    }
    expect(largestBelowOneDollar).toBe(2n);
  });

  it('applies a multiplier before the rounding allowance', () => {
    expect(maxAcceptableClaim(100_000n, 1.4)).toBe(140_003n);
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
    expect(validateUnitBillingUsage(model, context, oneImage, 40_003n, 1, observed)).toBe(40_000n);
  });

  it('refuses a cost above the buyer\'s price plus rounding', () => {
    expect(() => validateUnitBillingUsage(model, context, oneImage, 40_004n, 1, observed))
      .toThrow('Seller unit billing cost 40004 exceeds buyer estimate 40000');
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
