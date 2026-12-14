import { describe, expect, it } from 'vitest';
import type { UnitBillingModelV1 } from '@antseed/protocol/billing';
import {
  captureUnitBillingContext,
  computeFinalUnitBilling,
  estimateUnitRequestCost,
  isFreeServicePricing,
  isUnitBilledProtocol,
  validateUnitBillingModelForProtocolV1,
} from './unit-billing.js';

/** Half a cent per completed call. */
const perCall: UnitBillingModelV1 = { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005 }] };

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function capture(method: string, path: string) {
  return captureUnitBillingContext({
    sellerPeerId: 'a'.repeat(40),
    provider: 'api402',
    service: 'flights',
    serviceApiProtocol: 'http-402',
    request: { requestId: 'r', method, path, headers: { 'content-type': 'application/json' }, body: json({ from: 'TLV', to: 'LIS' }) },
  });
}

const answer = (statusCode: number, body: Uint8Array = json({ flights: [] })) => ({
  requestId: 'r', statusCode, headers: { 'content-type': 'application/json' }, body,
});

describe('data billing', () => {
  it('bills completed_requests for http-402, beside routing', () => {
    expect(isUnitBilledProtocol('http-402')).toBe(true);
    expect(validateUnitBillingModelForProtocolV1('http-402', perCall)).toEqual([]);
    expect(validateUnitBillingModelForProtocolV1('irp-suggest', perCall)).toEqual([]);
    expect(validateUnitBillingModelForProtocolV1('openai-images', perCall)).toEqual(['completed_requests is not supported for openai-images']);
    expect(validateUnitBillingModelForProtocolV1('http-402', { version: 1, components: [{ unit: 'input_characters', priceUsd: 0.0001 }] }))
      .toEqual(['input_characters is not supported for http-402']);
  });

  it('allows one price per data service, the same for every call', () => {
    const twoPrices: UnitBillingModelV1 = { version: 1, components: [
      { unit: 'completed_requests', priceUsd: 0.005 }, { unit: 'completed_requests', priceUsd: 0.01 },
    ] };
    expect(validateUnitBillingModelForProtocolV1('http-402', twoPrices))
      .toContain('http-402 has one price per service: at most one completed_requests component');
    const matched: UnitBillingModelV1 = { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.005, match: { resolution: '720p' } }] };
    expect(validateUnitBillingModelForProtocolV1('http-402', matched))
      .toContain('http-402 prices every call alike: a component cannot have match');
    // Routing services keep their own rules.
    expect(validateUnitBillingModelForProtocolV1('irp-suggest', twoPrices)).not.toContain('irp-suggest has one price per service: at most one completed_requests component');
    expect(validateUnitBillingModelForProtocolV1('http-402', { version: 1, components: [] })).toEqual([]);
  });

  it('reserves one call for every request, whatever its method or path', () => {
    for (const [method, path] of [['POST', '/v1/data/flights/search'], ['GET', '/v1/data/flights'], ['GET', '/v1/data/flights/openapi.json']] as const) {
      const call = capture(method, path);
      expect(call.requestUsage).toEqual({ units: { completed_requests: 1 } });
      expect(call.requestFacts).toEqual({ kind: 'data', method });
      expect(estimateUnitRequestCost(perCall, call.context, call.requestUsage)).toBe(5_000n);
    }
  });

  it('charges a delivered answer and nothing for an error, the API\'s own 402 or an empty answer', () => {
    const call = capture('POST', '/v1/data/flights/search');
    expect(computeFinalUnitBilling(perCall, call.context, answer(200), call.requestFacts).costUsdc).toBe(5_000n);
    expect(computeFinalUnitBilling(perCall, call.context, answer(400, json({ error: 'unknown airport' })), call.requestFacts).costUsdc).toBe(0n);
    expect(computeFinalUnitBilling(perCall, call.context, answer(502), call.requestFacts).costUsdc).toBe(0n);
    expect(computeFinalUnitBilling(perCall, call.context, answer(402, json({ x402Version: 2, accepts: [] })), call.requestFacts).costUsdc).toBe(0n);
    expect(computeFinalUnitBilling(perCall, call.context, answer(200, new Uint8Array()), call.requestFacts).costUsdc).toBe(0n);
  });

  it("charges nothing for bytes HTTP does not deliver: a HEAD's answer, a 204 or a 205", () => {
    const head = capture('HEAD', '/v1/data/flights/search');
    expect(computeFinalUnitBilling(perCall, head.context, answer(200), head.requestFacts).costUsdc).toBe(0n);
    const post = capture('POST', '/v1/data/flights/orders');
    expect(computeFinalUnitBilling(perCall, post.context, answer(204), post.requestFacts).costUsdc).toBe(0n);
    expect(computeFinalUnitBilling(perCall, post.context, answer(205), post.requestFacts).costUsdc).toBe(0n);
    expect(computeFinalUnitBilling(perCall, post.context, answer(201), post.requestFacts).costUsdc).toBe(5_000n);
  });
});

describe('isFreeServicePricing', () => {
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const priced = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  const freeCall: UnitBillingModelV1 = { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0 }] };

  it('prices a data operation by its billing model alone, whatever its token prices', () => {
    expect(isFreeServicePricing(zero, perCall, true)).toBe(false);
    expect(isFreeServicePricing(priced, freeCall, true)).toBe(true);
  });

  it('holds any other service to its token prices and its billing model', () => {
    expect(isFreeServicePricing(zero, undefined, false)).toBe(true);
    expect(isFreeServicePricing(zero, perCall, false)).toBe(false);
    expect(isFreeServicePricing(priced, freeCall, false)).toBe(false);
    expect(isFreeServicePricing({ ...zero, cachedInputUsdPerMillion: 0.5 }, undefined, false)).toBe(false);
    // No prices at all is not free.
    expect(isFreeServicePricing(undefined, undefined, false)).toBe(false);
    expect(isFreeServicePricing(undefined, freeCall, true)).toBe(true);
  });
});
