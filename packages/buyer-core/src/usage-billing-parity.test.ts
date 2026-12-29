import { describe, expect, it } from 'vitest';
import { boundedUsage, usageForBilling } from './estimated-usage.js';
import { computeCostUsdc, computeUsageCostUsdc } from './pricing.js';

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

function sellerCharge(body: Uint8Array): bigint {
  return computeUsageCostUsdc(usageForBilling(requestBody, { statusCode: 200, body }).usage, PRICING);
}

function buyerCharge(body: Uint8Array): bigint {
  const reported = usageForBilling(requestBody, { statusCode: 200, body }).usage;
  const usage = boundedUsage(reported, requestBody.length, ELAPSED_MS);
  return computeCostUsdc(usage.freshInputTokens, usage.outputTokens, PRICING, usage.cachedInputTokens);
}

describe('buyer and seller charge the same answer the same', () => {
  // Each shape with the fresh and cached input it bills: every one prices to 1,000 input tokens and 50 output.
  const shapes: Array<[string, Record<string, unknown>, { fresh: number; cached: number }]> = [
    ['OpenAI Chat, cached subset', { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }, { fresh: 200, cached: 800 }],
    ['prompt_cache_hit_tokens beside prompt_tokens', { prompt_tokens: 1_000, completion_tokens: 50, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 }, { fresh: 200, cached: 800 }],
    ['Anthropic, cache reads and writes apart from the input', { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 }, { fresh: 200, cached: 800 }],
    ['Responses, input_tokens_details', { input_tokens: 1_000, output_tokens: 50, input_tokens_details: { cached_tokens: 800 } }, { fresh: 200, cached: 800 }],
    ['prompt_tokens_details beside input_tokens', { input_tokens: 1_000, output_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } }, { fresh: 200, cached: 800 }],
    ['cached count above the prompt size', { prompt_tokens: 1_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 10_000_000 } }, { fresh: 0, cached: 1_000 }],
  ];

  it.each(shapes)('%s', (_shape, usage, expected) => {
    const charge = computeCostUsdc(expected.fresh, 50, PRICING, expected.cached);
    for (const body of [json(usage), sse(usage)]) {
      expect(sellerCharge(body)).toBe(charge);
      expect(buyerCharge(body)).toBe(charge);
    }
  });
});
