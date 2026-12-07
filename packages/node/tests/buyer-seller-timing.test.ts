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
  it('pauses on 402 negotiation and times the paid retry once the channel opens', async () => {
    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
      usage: { promptTokens: 1_000, cachedTokens: 0, completionTokens: 100 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
    });
    stacks.push(stack);
    const events: string[] = [];
    const response = await stack.send(stack.chat('opening'), {
      onSellerStart: (at) => events.push(at === null ? 'start:null' : 'start:ts'),
      onPaymentWait: () => events.push('payment-wait'),
    });
    await stack.settle();

    // First attempt gets 402, negotiation pauses the clock, then the paid retry is timed once open.
    expect(response.statusCode).toBe(200);
    expect(stack.reserve).toHaveBeenCalledOnce();
    expect(events).toEqual(['start:ts', 'payment-wait', 'start:ts']);
  }, 60_000);
});
