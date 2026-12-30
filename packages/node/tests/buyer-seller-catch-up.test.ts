/**
 * What the buyer signs for a seller's catch-up 402 while other requests to it are in flight: the
 * real buyer stack against the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';
import type { SerializedHttpRequest } from '../src/types/http.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
/** The CLI buyer's default: how far a seller's claim may be signed ahead of what the buyer verified. */
const MAX_PER_REQUEST = 300_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

const answer = (requestId: string) => ({
  requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({
    id: 'chat', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  })),
});

describe('catch-up with requests in flight', () => {
  it('signs one overdraft window past what the buyer received, however many requests are in flight', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } } },
      usage: { promptTokens: 10, cachedTokens: 0, completionTokens: 1 },
      maxPerRequestUsdc: MAX_PER_REQUEST,
      maxReserveAmountUsdc: 1_000_000n,
      provider: {
        handleRequest: vi.fn(async (request: SerializedHttpRequest) => {
          if (request.requestId.startsWith('slow')) {
            waiting += 1;
            await held;
            return { requestId: request.requestId, statusCode: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"upstream"}') };
          }
          return answer(request.requestId);
        }),
      },
      // The seller answers 'ask' with a catch-up for far more than it delivered.
      sellerAnswers: (response) => response.requestId !== 'ask' ? response : {
        requestId: response.requestId, statusCode: 402, headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', requiredCumulativeAmount: '50000000' })),
      },
    });
    stacks.push(stack);

    expect((await stack.send(stack.chat('first'))).statusCode).toBe(200);
    await stack.settle();
    const received = stack.buyerVerified();
    expect(received).toBeGreaterThan(0n);
    // Four requests the seller holds, then one it answers with the catch-up.
    const slow = ['slow-1', 'slow-2', 'slow-3', 'slow-4'].map((id) => stack.send(stack.chat(id)).catch(() => undefined));
    await vi.waitFor(() => expect(waiting).toBe(4));
    await stack.send(stack.chat('ask')).catch(() => undefined);
    await stack.settle();

    expect(stack.totalSigned()).toBe(received + MAX_PER_REQUEST);
    release();
    await Promise.all(slow);
  }, 60_000);
});
