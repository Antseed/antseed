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

function setup(depositUsdc: bigint, options: { olderSeller?: boolean } = {}): BuyerSellerStack {
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
    usage: { promptTokens: 65_900, cachedTokens: 0, completionTokens: 50 },
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: RESERVE,
    depositUsdc,
    ...options,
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
    // The only reserve signature is the one that opened the channel.
    expect(stack.sentAuths.filter((auth) => auth.reserveMaxAmount !== undefined)).toHaveLength(1);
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
      await stack.settle();
      lost.mockRestore();
      expect(stack.sellerBilled()).toBe(8n * COST);
      expect(stack.topUp).not.toHaveBeenCalled();
    }

    /** Paid out over every channel the buyer had, once all of them are closed. */
    async function settledOnceClosed(stack: BuyerSellerStack): Promise<bigint> {
      await vi.waitFor(() => expect([...stack.chain.values()].every((channel) => channel.status === 2)).toBe(true), { timeout: 10_000 });
      return [...stack.chain.values()].reduce((sum, channel) => sum + channel.settled, 0n);
    }

    it.each([
      ['the seller was busy', async (stack: BuyerSellerStack) => {
        stack.seller.beginBillableRequest(stack.buyerPeerId);
        expect(await stack.close()).toMatchObject({ status: 'rejected', code: 'busy' });
        stack.seller.endBillableRequest(stack.buyerPeerId);
      }],
      ['the close request was lost', async (stack: BuyerSellerStack) => {
        vi.spyOn(stack.seller, 'handleCloseChannelRequest').mockReturnValueOnce(new Promise(() => {}));
        await expect(stack.close({ timeoutMs: 100 })).rejects.toThrow(/did not answer/);
      }],
      ['the catch-up prompts were lost', async (stack: BuyerSellerStack) => {
        const lost = vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
        expect(await stack.close()).toMatchObject({ status: 'rejected', code: 'pending_auth' });
        lost.mockRestore();
      }],
    ])('pays every response after a close where %s and another request', async (_case, interrupt) => {
      const stack = setup(5_000_000n);
      await serveAboveReserve(stack);
      await interrupt(stack);

      expect((await stack.send(stack.chat('resumed'))).statusCode).toBe(200);
      await stack.settle();
      expect(await stack.close()).toMatchObject({ status: 'closed' });
      expect(await settledOnceClosed(stack)).toBe(9n * COST);
    }, 60_000);

    it('closes at the first try with a seller that never asks again after a top-up', async () => {
      const stack = setup(5_000_000n, { olderSeller: true });
      await serveAboveReserve(stack);

      expect(await stack.close()).toMatchObject({ status: 'closed', finalAmount: (8n * COST).toString() });
    }, 60_000);

    it('closes at the first try when the catch-up prompt and the top-up are slow', async () => {
      const stack = setup(5_000_000n);
      await serveAboveReserve(stack);
      const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const answer = stack.buyer.handleNeedAuth.bind(stack.buyer);
      vi.spyOn(stack.buyer, 'handleNeedAuth').mockImplementationOnce(async (...args) => { await after(3_000); await answer(...args); });
      const land = stack.topUp.getMockImplementation()!;
      stack.topUp.mockImplementationOnce(async (...args: unknown[]) => { await after(3_500); return land(...args); });

      expect(await stack.close()).toMatchObject({ status: 'closed', finalAmount: (8n * COST).toString() });
    }, 60_000);

    it('tops up once and closes in full', async () => {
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
