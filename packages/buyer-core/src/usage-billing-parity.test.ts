import { describe, expect, it } from 'vitest';
import { boundedUsage, usageForBilling } from './estimated-usage.js';
import { computeCostUsdc, computeUsageCostUsdc, type ServicePricing } from './pricing.js';

/**
 * The seller charges an answer by `usageForBilling` → `computeUsageCostUsdc` (seller-request-handler);
 * the buyer checks it by `usageForBilling` → `boundedUsage` → `computeCostUsdc` (buyer-payment-negotiator).
 * Fed the same request and answer bytes, both must reach the same charge for every usage shape.
 */
const encoder = new TextEncoder();
const PRICING = { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.3, outputUsdPerMillion: 15 };
const requestBody = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Hi' }] }));
const ELAPSED_MS = 60_000;

const json = (usage: Record<string, unknown>): Uint8Array =>
  encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' } }], usage }));
const sse = (usage: Record<string, unknown>): Uint8Array => encoder.encode([
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello' } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
  'data: [DONE]\n\n',
].join(''));

function sellerCharge(body: Uint8Array, pricing: ServicePricing = PRICING): bigint {
  return computeUsageCostUsdc(usageForBilling(requestBody, { statusCode: 200, body }, pricing).usage, pricing);
}

function buyerCharge(body: Uint8Array, pricing: ServicePricing = PRICING): bigint {
  const reported = usageForBilling(requestBody, { statusCode: 200, body }, pricing).usage;
  const usage = boundedUsage(reported, requestBody.length, ELAPSED_MS);
  return computeCostUsdc(usage.freshInputTokens, usage.outputTokens, pricing, usage.cachedInputTokens, usage.cacheWriteInputTokens);
}

describe('buyer and seller charge the same answer the same', () => {
  // Each shape prices to 1,000 input tokens, 800 of them cached, and 50 output; only a row whose cached
  // count is capped gives its own.
  const shapes: Array<[string, Record<string, unknown>, expectedCached?: number]> = [
    ['OpenAI Chat, cached subset', { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }],
    ['prompt_cache_hit_tokens beside prompt_tokens', { prompt_tokens: 1_000, completion_tokens: 50, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 }],
    ['Anthropic, cache reads and writes apart from the input', { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 }],
    ['Responses, input_tokens_details', { input_tokens: 1_000, output_tokens: 50, input_tokens_details: { cached_tokens: 800 } }],
    ['prompt_tokens_details beside input_tokens', { input_tokens: 1_000, output_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }],
    ['cached count above the prompt size', { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 10_000_000 } }, 1_000],
  ];

  it.each(shapes)('%s', (_shape, usage, expectedCached = 800) => {
    const charge = computeCostUsdc(1_000 - expectedCached, 50, PRICING, expectedCached);
    for (const body of [json(usage), sse(usage)]) {
      expect(sellerCharge(body)).toBe(charge);
      expect(buyerCharge(body)).toBe(charge);
    }
  });

  it('prompt_tokens_details beside input_tokens, at cache-write and long-context prices', () => {
    const pricing = {
      ...PRICING, cacheWriteUsdPerMillion: 3.75,
      contextTiers: [{ aboveInputTokens: 1_200, inputUsdPerMillion: 6, cachedInputUsdPerMillion: 0.6, cacheWriteUsdPerMillion: 7.5, outputUsdPerMillion: 22.5 }],
    };
    const usage = { input_tokens: 1_000, output_tokens: 50, prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 300 } };
    // 1,000 input tokens, below the tier: 200 plain at 3, 300 written at 3.75, 500 cached at 0.3; and 50 output at 15.
    for (const body of [json(usage), sse(usage)]) {
      expect(sellerCharge(body, pricing)).toBe(2_625n);
      expect(buyerCharge(body, pricing)).toBe(2_625n);
    }
  });
});
