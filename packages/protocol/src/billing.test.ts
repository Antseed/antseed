import { describe, expect, it } from 'vitest';
import {
  UNIT_BILLING_UNITS_V1,
  evaluateUnitBilling,
  evaluateUnitBillingDetails,
  maxAcceptableClaim,
  validateUnitBillingUsage,
  validateUnitBillingUsageDetails,
  verifyUnitBillingUsage,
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
  it('allows the buyer\'s own cost and two base units of rounding on a cost up to 2^23, and no more', () => {
    expect(maxAcceptableClaim(100_000n, 1)).toBe(100_002n);
    expect(maxAcceptableClaim(1n, 1)).toBe(3n);
  });

  it('allows a little more rounding on a very large cost (32-bit float prices)', () => {
    expect(maxAcceptableClaim(50_000_000n, 1)).toBe(50_000_007n);
    // A 32-bit float price is within one part in 2^23 of the configured one: the allowance covers it.
    const configured = 50_000_000n;
    const fromF32 = BigInt(Math.ceil(Number(configured) * (1 + 2 ** -23)));
    expect(fromF32).toBeLessThanOrEqual(maxAcceptableClaim(configured, 1));
  });

  it('applies a multiplier before the rounding allowance', () => {
    expect(maxAcceptableClaim(100_000n, 1.4)).toBe(140_002n);
  });

  it('allows one base unit plus the gap a 32-bit float price leaves on a large cost', () => {
    // $65.7780876 is read back from metadata as $65.77808: the seller's 65,778,088 is within it.
    expect(maxAcceptableClaim(65_778_080n, 1)).toBe(65_778_089n);
    // 2^23 base units: one more unit of float gap.
    expect(maxAcceptableClaim(8_388_608n, 1)).toBe(8_388_610n);
    // Just above 2^23: two units of float gap.
    expect(maxAcceptableClaim(8_388_609n, 1)).toBe(8_388_612n);
    expect(maxAcceptableClaim(100_000_000n, 1)).toBe(100_000_013n);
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

  it('keeps scaling in exact bigint arithmetic above Number.MAX_SAFE_INTEGER', () => {
    // 9007199254740995n = 2^53 + 3; Number(cost) rounds up to 9007199254740996.
    // allowance = 1 + ceil((2^53 + 3) / 2^23) = 1 + (2^30 + 1) = 1073741826n.
    expect(maxAcceptableClaim(9007199254740995n, 1)).toBe(9007200328482821n);
    // 1.5x exact ceil: ceil(9007199254740995 * 3 / 2) = 13510798882111493n;
    // + allowance 1073741826n = 13510799955853319n (float path rounds to ...3320n).
    expect(maxAcceptableClaim(9007199254740995n, 1.5)).toBe(13510799955853319n);
  });
});

describe('maxAcceptableClaim with pricedBeforeRounding', () => {
  it('allows one base unit for a priced cost that rounds to zero, and nothing for a free one', () => {
    for (const multiplier of [1, 1.4]) {
      expect(maxAcceptableClaim(0n, multiplier, { pricedBeforeRounding: true })).toBe(1n);
      expect(maxAcceptableClaim(0n, multiplier, { pricedBeforeRounding: false })).toBe(0n);
      expect(maxAcceptableClaim(0n, multiplier, {})).toBe(0n);
      expect(maxAcceptableClaim(0n, multiplier)).toBe(0n);
    }
  });

  it('accepts nothing for a negative cost', () => {
    expect(maxAcceptableClaim(-5n, 1, { pricedBeforeRounding: true })).toBe(0n);
    expect(maxAcceptableClaim(-5n, 1, { pricedBeforeRounding: false })).toBe(0n);
  });

  it('accepts nothing for a multiplier that is zero, negative or not a number', () => {
    for (const multiplier of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(maxAcceptableClaim(0n, multiplier, { pricedBeforeRounding: true })).toBe(0n);
      expect(maxAcceptableClaim(100_000n, multiplier, { pricedBeforeRounding: true })).toBe(0n);
      expect(maxAcceptableClaim(0n, multiplier, { pricedBeforeRounding: false })).toBe(0n);
    }
  });

  it('prices a positive cost the same either way', () => {
    for (const pricedBeforeRounding of [true, false]) {
      expect(maxAcceptableClaim(100_000n, 1, { pricedBeforeRounding })).toBe(100_002n);
      expect(maxAcceptableClaim(1n, 1, { pricedBeforeRounding })).toBe(3n);
      expect(maxAcceptableClaim(100_000n, 1.4, { pricedBeforeRounding })).toBe(140_002n);
      expect(maxAcceptableClaim(50_000_000n, 1, { pricedBeforeRounding })).toBe(50_000_007n);
    }
  });

  it('accepts nothing when a finite multiplier overflows the scaled cost', () => {
    expect(maxAcceptableClaim(100_000n, Number.MAX_VALUE, { pricedBeforeRounding: true })).toBe(0n);
    expect(maxAcceptableClaim(100_000n, Number.MAX_VALUE, { pricedBeforeRounding: false })).toBe(0n);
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

  it('accepts the buyer\'s price and two base units of rounding above it', () => {
    expect(validateUnitBillingUsage(model, context, oneImage, 40_000n, 1, observed)).toBe(40_000n);
    expect(validateUnitBillingUsage(model, context, oneImage, 40_002n, 1, observed)).toBe(40_000n);
  });

  it('refuses three base units above the buyer\'s price', () => {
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

describe('evaluateUnitBillingDetails', () => {
  const context: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
    attributes: { size: '1024x1024' },
  };
  const twoImages = { units: { output_images: 2 } };
  const modelAt = (priceUsd: number, match?: UnitBillingModelV1['components'][number]['match']): UnitBillingModelV1 => ({
    version: 1,
    components: [{ unit: 'output_images', priceUsd, ...(match ? { match } : {}) }],
  });

  it('prices usage at a positive price and marks it priced', () => {
    expect(evaluateUnitBillingDetails(modelAt(0.04), context, twoImages)).toEqual({ costUsdc: 80_000n, priced: true });
  });

  it('marks a 32-bit float price below half a base unit as priced, at zero cost', () => {
    expect(evaluateUnitBillingDetails(modelAt(Math.fround(0.0000002)), context, twoImages))
      .toEqual({ costUsdc: 0n, priced: true });
  });

  it('marks a free component as not priced', () => {
    expect(evaluateUnitBillingDetails(modelAt(0), context, twoImages)).toEqual({ costUsdc: 0n, priced: false });
  });

  it('marks zero usage as not priced', () => {
    expect(evaluateUnitBillingDetails(modelAt(0.04), context, { units: { output_images: 0 } }))
      .toEqual({ costUsdc: 0n, priced: false });
    expect(evaluateUnitBillingDetails(modelAt(0.04), context, { units: {} }))
      .toEqual({ costUsdc: 0n, priced: false });
  });

  it('throws when a used unit matches no component', () => {
    expect(() => evaluateUnitBillingDetails(modelAt(0.04, { size: '512x512' }), context, twoImages))
      .toThrow('No billing component matched output_images for the request context');
  });

  it('throws for an invalid model', () => {
    expect(() => evaluateUnitBillingDetails(modelAt(-1), context, twoImages))
      .toThrow('Invalid unit billing model');
  });

  it('agrees with evaluateUnitBilling', () => {
    expect(evaluateUnitBilling(modelAt(0.04), context, twoImages))
      .toBe(evaluateUnitBillingDetails(modelAt(0.04), context, twoImages).costUsdc);
  });
});

describe('validateUnitBillingUsage for a priced charge that rounds to zero', () => {
  const context: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
    unitLimits: { output_images: 1 },
  };
  const subHalfUnitModel: UnitBillingModelV1 = {
    version: 1,
    components: [{ unit: 'output_images', priceUsd: Math.fround(0.0000005) }],
  };
  const oneImage = { version: 1 as const, units: { output_images: '1' } };
  const observed = { units: { output_images: 1 } };

  it('accepts one base unit of rounding and no more', () => {
    expect(validateUnitBillingUsage(subHalfUnitModel, context, oneImage, 1n, 1, observed)).toBe(0n);
    expect(() => validateUnitBillingUsage(subHalfUnitModel, context, oneImage, 2n, 1, observed))
      .toThrow('Seller unit billing cost 2 exceeds buyer estimate 0');
  });

  it('accepts nothing for a multiplier that is zero, negative or not a number', () => {
    for (const multiplier of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateUnitBillingUsage(subHalfUnitModel, context, oneImage, 1n, multiplier, observed))
        .toThrow('Seller unit billing cost 1 exceeds buyer estimate 0');
    }
  });

  it('still refuses a positive cost for zero units or a free component', () => {
    expect(() => validateUnitBillingUsage(
      subHalfUnitModel,
      context,
      { version: 1, units: { output_images: '0' } },
      1n,
      1,
      { units: { output_images: 0 } },
    )).toThrow('Positive unit billing cost recomputed to zero');
    expect(() => validateUnitBillingUsage(
      { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] },
      context,
      oneImage,
      1n,
      1,
      observed,
    )).toThrow('Positive unit billing cost recomputed to zero');
  });

  it('keeps maxAcceptableClaim at zero for a zero cost', () => {
    expect(maxAcceptableClaim(0n, 1)).toBe(0n);
  });
});

describe('validateUnitBillingUsageDetails', () => {
  const context: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
    unitLimits: { output_images: 2 },
  };
  const modelAt = (priceUsd: number): UnitBillingModelV1 => ({
    version: 1,
    components: [{ unit: 'output_images', priceUsd }],
  });
  const twoImages = { version: 1 as const, units: { output_images: '2' } };
  const observed = { units: { output_images: 2 } };

  it('returns the buyer\'s price, the parsed usage and that it is priced', () => {
    expect(validateUnitBillingUsageDetails(modelAt(0.04), context, twoImages, 80_002n, 1, observed)).toEqual({
      costUsdc: 80_000n,
      usage: { units: { output_images: 2 } },
      priced: true,
    });
  });

  it('marks a priced charge that rounds to zero as priced', () => {
    const subHalfUnit = modelAt(Math.fround(0.0000002));
    expect(validateUnitBillingUsageDetails(subHalfUnit, context, twoImages, 1n, 1, observed)).toEqual({
      costUsdc: 0n,
      usage: { units: { output_images: 2 } },
      priced: true,
    });
  });

  it('marks a free component or zero units as not priced, at no cost', () => {
    expect(validateUnitBillingUsageDetails(modelAt(0), context, twoImages, 0n, 1, observed)).toEqual({
      costUsdc: 0n,
      usage: { units: { output_images: 2 } },
      priced: false,
    });
    expect(validateUnitBillingUsageDetails(
      modelAt(0.04),
      context,
      { version: 1, units: { output_images: '0' } },
      0n,
      1,
      { units: { output_images: 0 } },
    )).toEqual({
      costUsdc: 0n,
      usage: { units: { output_images: 0 } },
      priced: false,
    });
  });

  it('agrees with validateUnitBillingUsage', () => {
    expect(validateUnitBillingUsage(modelAt(0.04), context, twoImages, 80_000n, 1, observed))
      .toBe(validateUnitBillingUsageDetails(modelAt(0.04), context, twoImages, 80_000n, 1, observed).costUsdc);
  });
});

describe('verifyUnitBillingUsage', () => {
  const context: UnitBillingContext = {
    sellerPeerId: 'a'.repeat(40),
    provider: 'openai',
    service: 'image',
    serviceApiProtocol: 'openai-images',
    unitLimits: { output_images: 2 },
  };
  const modelAt = (priceUsd: number): UnitBillingModelV1 => ({
    version: 1,
    components: [{ unit: 'output_images', priceUsd }],
  });
  const oneImage = { version: 1 as const, units: { output_images: '1' } };
  const observedOne = { units: { output_images: 1 } };

  it('flags a price mismatch on valid usage without throwing, exposing maxAcceptable', () => {
    expect(verifyUnitBillingUsage(modelAt(0.10), context, oneImage, 110_000n, 1, observedOne)).toEqual({
      costUsdc: 100_000n,
      priced: true,
      usage: { units: { output_images: 1 } },
      maxAcceptable: 100_002n,
      priceExceeded: true,
    });
    expect(verifyUnitBillingUsage(modelAt(0.10), context, oneImage, 100_002n, 1, observedOne)).toEqual({
      costUsdc: 100_000n,
      priced: true,
      usage: { units: { output_images: 1 } },
      maxAcceptable: 100_002n,
      priceExceeded: false,
    });
  });

  it('flags a positive surcharge on valid observed units matching an explicit zero buyer rate with maxAcceptable 0n', () => {
    expect(verifyUnitBillingUsage(modelAt(0), context, oneImage, 50_000n, 1, observedOne)).toEqual({
      costUsdc: 0n,
      priced: false,
      usage: { units: { output_images: 1 } },
      maxAcceptable: 0n,
      priceExceeded: true,
    });
    expect(verifyUnitBillingUsage(modelAt(0), context, oneImage, 0n, 1, observedOne)).toEqual({
      costUsdc: 0n,
      priced: false,
      usage: { units: { output_images: 1 } },
      maxAcceptable: 0n,
      priceExceeded: false,
    });
  });

  it('still throws on invalid usage evidence, negative cost, zero reported units, empty model, or invalid tolerance', () => {
    expect(() => verifyUnitBillingUsage(modelAt(0.10), context, oneImage, -1n, 1, observedOne))
      .toThrow('must not be negative');
    expect(() => verifyUnitBillingUsage(
      modelAt(0.10),
      context,
      { version: 1, units: { output_images: 'abc' } },
      100_000n,
      1,
      observedOne,
    )).toThrow('canonical non-negative integer decimal string');
    expect(() => verifyUnitBillingUsage(
      modelAt(0.10),
      context,
      { version: 1, units: { unsupported_unit: '1' } as never },
      100_000n,
      1,
      observedOne,
    )).toThrow('Unsupported billing unit');
    expect(() => verifyUnitBillingUsage(
      modelAt(0.10),
      context,
      { version: 1, units: { output_images: '2' } },
      200_000n,
      1,
      observedOne,
    )).toThrow('response delivered 1');
    expect(() => verifyUnitBillingUsage(
      modelAt(0.10),
      context,
      { version: 1, units: { output_images: '0' } },
      1n,
      1,
      { units: { output_images: 0 } },
    )).toThrow('Positive unit billing cost recomputed to zero');
    expect(() => verifyUnitBillingUsage(
      { version: 1, components: [] },
      context,
      oneImage,
      1n,
      1,
      observedOne,
    )).toThrow('Positive unit billing cost recomputed to zero');
    for (const multiplier of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
      expect(() => verifyUnitBillingUsage(modelAt(0.10), context, oneImage, 100_000n, multiplier, observedOne))
        .toThrow('Seller unit billing cost 100000 exceeds buyer estimate 100000');
    }
    for (const multiplier of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => verifyUnitBillingUsage(modelAt(0), context, oneImage, 1n, multiplier, observedOne))
        .toThrow('Seller unit billing cost 1 exceeds buyer estimate 0');
    }
  });
});
