/**
 * What the buyer signs for an answer's cached input: the real buyer stack (request handler,
 * negotiator, payment manager, sqlite store) against the real seller stack; only the chain is faked.
 * Cached input is input, so it counts within the same bound as the rest.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.25 };
/** The CLI buyer's default: how far a seller's claim may be signed ahead of what the buyer verified. */
const MAX_PER_REQUEST = 300_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

function stackFor(usage: { promptTokens: number; cachedTokens: number; completionTokens: number }): BuyerSellerStack {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
    usage,
    maxPerRequestUsdc: MAX_PER_REQUEST,
    maxReserveAmountUsdc: 1_000_000n,
  });
  stacks.push(stack);
  return stack;
}

describe('cached input with the real payment manager', () => {
  it('counts cached input within the input bound of a small, fast request', async () => {
    // A one-word request answered at once: 4,000,000 cached tokens are $1.00 at $0.25 per million.
    const stack = stackFor({ promptTokens: 1, cachedTokens: 4_000_000, completionTokens: 1 });
    // The answer takes no time at all, however slow the runner: the bound is the one for 0 ms.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    expect((await stack.send(stack.chat('cached'))).statusCode).toBe(200);
    await stack.settle();
    await stack.close();
    await stack.settle();

    // A request this small and fast may count well under 100,000 input tokens ($0.025 cached).
    // Beyond that, only the overdraft window any seller's claim may use is signed.
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 25_000n);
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
