/**
 * What the buyer signs for an answer's cached input: the real buyer stack (request handler,
 * negotiator, payment manager, sqlite store) against the real seller stack; only the chain is faked.
 * Cached input is input, so it counts within the same bound as the rest.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack, type BuyerSellerStackOptions } from './helpers/buyer-seller-stack.js';
import type { SerializedHttpRequest } from '../src/types/http.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.25 };
/** The CLI buyer's default: how far a seller's claim may be signed ahead of what the buyer verified. */
const MAX_PER_REQUEST = 300_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

function stackFor(
  usage: { promptTokens: number; cachedTokens: number; completionTokens: number },
  options: Partial<BuyerSellerStackOptions> = {},
): BuyerSellerStack {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
    usage,
    maxPerRequestUsdc: MAX_PER_REQUEST,
    maxReserveAmountUsdc: 1_000_000n,
    ...options,
  });
  stacks.push(stack);
  return stack;
}

describe('cached input with the real payment manager', () => {
  it('counts cached input within the input bound of a small, fast request', async () => {
    // A one-word request answered at once: a prompt of 4,000,001 tokens, 4,000,000 of them cached, is
    // about $1.00 at $0.25 per million.
    const stack = stackFor({ promptTokens: 4_000_001, cachedTokens: 4_000_000, completionTokens: 1 });
    // The answer takes no time at all, however slow the runner: the bound is the one for 0 ms.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    expect((await stack.send(stack.chat('cached'))).statusCode).toBe(200);
    await stack.settle();
    await stack.close();
    await stack.settle();

    // At 0 ms the buyer counts 32,849 input tokens (about $0.008 cached, $0.012 at the 1.4 tolerance).
    // Beyond that, only the overdraft window any seller's claim may use is signed.
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 25_000n);
  }, 60_000);

  it('counts at most 2,000,000 input tokens, cached included, on top of a request that took 20 minutes', async () => {
    // The clock stands still except while the upstream answers, which takes 20 minutes.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const usage = { promptTokens: 100_000_001, cachedTokens: 100_000_000, completionTokens: 1 };
    const stack = stackFor(usage, {
      // A reserve large enough that the reserve does not decide what is signed.
      maxReserveAmountUsdc: 20_000_000n,
      provider: {
        handleRequest: async (request: SerializedHttpRequest) => {
          now += 20 * 60_000;
          return {
            requestId: request.requestId,
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({
              id: 'chat', object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
                total_tokens: usage.promptTokens + usage.completionTokens, prompt_tokens_details: { cached_tokens: usage.cachedTokens },
              },
            })),
          };
        },
      },
    });
    const request = stack.chat('cached-slow');
    expect((await stack.send(request)).statusCode).toBe(200);
    await stack.settle();
    await stack.close();
    await stack.settle();

    // The request's bytes and 2,000,000 more, all cached at $0.25 per million, and 1 output token at
    // $2, rounded to base units as the buyer prices them; within the 1.4 cost tolerance, then the
    // overdraft window.
    const tokenCost = Math.round((request.body.length + 2_000_000) * 0.25 + 2);
    const bound = BigInt(Math.ceil(1.4 * tokenCost));
    expect(stack.totalSigned()).toBeLessThanOrEqual(bound + MAX_PER_REQUEST);
  }, 60_000);

  it('pays an honest cached answer in full', async () => {
    // 1,000 prompt tokens, 800 of them cached: 200 * $1 + 800 * $0.25 + 100 * $2 per million = 600.
    const stack = stackFor({ promptTokens: 1_000, cachedTokens: 800, completionTokens: 100 });
    const response = await stack.send(stack.chat('honest'));
    await stack.settle();
    await stack.close();
    await stack.settle();

    expect(response.statusCode).toBe(200);
    expect(stack.totalSigned()).toBe(600n);
  }, 60_000);
});
