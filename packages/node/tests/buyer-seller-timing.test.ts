/**
 * When the buyer times a seller's answer, read from the real payment state: the real buyer stack
 * (request handler, negotiator, payment manager, sqlite store) against the real seller stack; only
 * the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

describe('seller timing with the real payment manager', () => {
  it('times the paid retry after a channel opens, not an attempt sent after a top-up was sent, and again once a chain read shows the top-up', async () => {
    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
      usage: { promptTokens: 1_000, cachedTokens: 0, completionTokens: 100 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
    });
    stacks.push(stack);
    const starts: Array<number | null> = [];
    const send = async (requestId: string): Promise<number> => {
      const response = await stack.send(stack.chat(requestId), { onSellerStart: (at) => starts.push(at) });
      await stack.settle();
      return response.statusCode;
    };

    // The first attempt is answered with a 402; the paid retry goes out once the channel is open.
    expect(await send('opening')).toBe(200);
    expect(stack.reserve).toHaveBeenCalledOnce();
    expect(starts).toEqual([expect.any(Number), expect.any(Number)]);

    // The seller may hold a request until the top-up mines: the next attempt is not timed.
    await stack.topUp();
    starts.length = 0;
    expect(await send('after-top-up')).toBe(200);
    expect(starts).toEqual([null]);

    // The top-up mines while the seller has accepted less than the old reserve, so no answer can
    // show it in use. The buyer's periodic pass over its channels sees the new deposit.
    const [channel] = [...stack.chain.values()];
    channel!.deposit += 1_000_000n;
    await stack.reconcile();
    starts.length = 0;
    expect(await send('after-reconcile')).toBe(200);
    expect(starts).toEqual([expect.any(Number)]);
  }, 60_000);
});
