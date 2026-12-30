/**
 * Closing a channel the buyer still owes a response on: the real buyer stack
 * against the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const RESERVE = 500_000n;
/** What each response costs: 65,900 input tokens at $1 and 50 output tokens at $2 per million. */
const COST = 66_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

function setup(depositUsdc: bigint): BuyerSellerStack {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
    usage: { promptTokens: 65_900, cachedTokens: 0, completionTokens: 50 },
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: RESERVE,
    depositUsdc,
  });
  stacks.push(stack);
  return stack;
}

async function serve(stack: BuyerSellerStack, requests: number): Promise<void> {
  for (let i = 0; i < requests; i += 1) {
    expect((await stack.send(stack.chat(`request-${i}`))).statusCode).toBe(200);
    await stack.settle();
  }
}

describe('closing a channel', () => {
  it('closes at the amount owed when the free deposit cannot fund a reserve top-up', async () => {
    const stack = setup(RESERVE + 100_000n);
    await serve(stack, 6);
    expect(stack.sellerBilled()).toBe(6n * COST);

    expect(await stack.close()).toMatchObject({ status: 'closed', finalAmount: (6n * COST).toString() });
    expect([...stack.chain.values()]).toEqual([{ deposit: RESERVE, settled: 6n * COST, status: 2 }]);
    expect(stack.topUp).not.toHaveBeenCalled();
  }, 60_000);

  describe('with more owed than the reserve holds', () => {
    /** Serves $0.528 on the $0.50 reserve; the buyer never sees the last four cost frames, so no top-up was asked for them. */
    async function serveAboveReserve(stack: BuyerSellerStack): Promise<void> {
      await serve(stack, 4);
      const lost = vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
      for (let i = 0; i < 4; i += 1) {
        expect((await stack.send(stack.chat(`late-${i}`))).statusCode).toBe(200);
      }
      lost.mockRestore();
      expect(stack.sellerBilled()).toBe(8n * COST);
      expect(stack.topUp).not.toHaveBeenCalled();
    }

    it('tops up once for the seller\'s catch-up prompt and closes in full', async () => {
      const stack = setup(5_000_000n);
      await serveAboveReserve(stack);

      expect(await stack.close()).toMatchObject({ status: 'closed', finalAmount: (8n * COST).toString() });
      expect([...stack.chain.values()]).toEqual([{ deposit: 2n * RESERVE, settled: 8n * COST, status: 2 }]);
      expect(stack.topUp).toHaveBeenCalledOnce();
    }, 60_000);

    it('gets the seller\'s refusal, with the reserve signed in full, when the deposit cannot fund the rest', async () => {
      const stack = setup(RESERVE + 100_000n);
      await serveAboveReserve(stack);

      expect(await stack.close()).toMatchObject({ status: 'rejected', code: 'pending_auth', requiredCumulativeAmount: (8n * COST).toString() });
      expect(stack.totalSigned()).toBe(RESERVE);
      expect([...stack.chain.values()]).toEqual([{ deposit: RESERVE, settled: 0n, status: 1 }]);
    }, 60_000);
  });
});
