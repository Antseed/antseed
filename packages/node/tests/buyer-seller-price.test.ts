/**
 * The price the buyer counts an answer at, read from the real payment state: the real buyer stack
 * (request handler, negotiator, payment manager, sqlite store) against the real seller stack; only
 * the chain is faked. CLI limits ($0.30 per request, $1 reserve) and a $20 deposit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack, type BuyerSellerStackOptions } from './helpers/buyer-seller-stack.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { PeerInfo } from '../src/types/peer.js';

const ANNOUNCED = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const ASKED = { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 2 };
const MAX_PER_REQUEST = 300_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

/**
 * A seller whose answers take `delayMs` of the buyer's clock and report `promptTokens` of input;
 * `whileAnswering` runs on the buyer while the seller answers.
 */
function stackFor(
  announced: Partial<PeerInfo>,
  promptTokens: number,
  delayMs: number,
  whileAnswering?: (stack: BuyerSellerStack) => void,
  sellerPricing: BuyerSellerStackOptions['sellerPricing'] = { defaults: ASKED },
): BuyerSellerStack {
  const realNow = Date.now.bind(Date);
  let shift = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  const stack: BuyerSellerStack = setupBuyerSellerStack({
    sellerPricing,
    announced,
    usage: { promptTokens, cachedTokens: 0, completionTokens: 0 },
    maxPerRequestUsdc: MAX_PER_REQUEST,
    maxReserveAmountUsdc: 1_000_000n,
    depositUsdc: 20_000_000n,
    provider: {
      handleRequest: async (request: SerializedHttpRequest) => {
        shift += delayMs;
        whileAnswering?.(stack);
        return {
          requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({
            id: 'chat', object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens },
          })),
        };
      },
    },
  });
  stacks.push(stack);
  return stack;
}

/** One answer at the seller's price, then the channel's close; returns what the buyer counted as owed. */
async function run(stack: BuyerSellerStack): Promise<bigint> {
  expect((await stack.send(stack.chat('priced'))).statusCode).toBe(200);
  await stack.settle();
  const verified = stack.buyerVerified();
  await stack.close().catch(() => undefined);
  await stack.settle();
  return verified;
}

describe('the price the buyer counts an answer at', () => {
  it('counts an answer that took over five minutes at the announced price', async () => {
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED } } }, 20, 301_000);
    // 20 input tokens at $1 per million: 20 base units (28 with the tolerance), plus at most the overdraft window.
    expect(await run(stack)).toBeLessThanOrEqual(28n);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 28n);
  }, 60_000);

  it('counts an answer at the announced price of its service', async () => {
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED, services: { 'chat-model': ANNOUNCED } } } }, 20, 301_000);
    expect(await run(stack)).toBeLessThanOrEqual(28n);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 28n);
  }, 60_000);

  it('counts the retry of a request whose channel was replaced at the announced price', async () => {
    // The seller charges its own price for the first answer; on the next request it answers with an
    // exhausted 402, the buyer opens a new channel and retries.
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED } } }, 20, 0);
    expect((await stack.send(stack.chat('first'))).statusCode).toBe(200);
    await stack.settle();
    expect((await stack.send(stack.chat('second'))).statusCode).toBe(200);
    await stack.settle();
    // 20 input tokens at $1 per million on the new channel.
    expect(stack.chain.size).toBe(2);
    expect(stack.buyerVerified()).toBeLessThanOrEqual(28n);
  }, 60_000);

  it('counts an answer at the announced price after the buyer tracked many other requests', async () => {
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED } } }, 20, 0, ({ buyer }) => {
      for (let i = 0; i < 600; i += 1) buyer.trackRequestBilling(`other-${i}`, { context: { service: 'other' } } as never);
    });
    expect(await run(stack)).toBeLessThanOrEqual(28n);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 28n);
  }, 60_000);

  it('counts an answer with no billing route at the peer\'s announced price', async () => {
    const stack = stackFor({ providers: [], defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 2 }, 20, 0);
    expect(await run(stack)).toBeLessThanOrEqual(28n);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 28n);
  }, 60_000);

  for (const delayMs of [0, 301_000]) {
    it(`counts an answer at the announced price of the provider the request names (${delayMs / 1000} s)`, async () => {
      // Two providers with their own defaults and no per-service price; the request names the second.
      // The seller bills at the first one's price.
      const stack = stackFor(
        {
          providers: ['other', 'venice'],
          providerPricing: { other: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 } }, venice: { defaults: ANNOUNCED } },
        },
        20,
        delayMs,
        undefined,
        { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 } },
      );
      // 20 input tokens at venice's $1 per million (28 with the tolerance); at the first provider's $5 it would be 100.
      expect(await run(stack)).toBeLessThanOrEqual(28n);
      expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 28n);
    }, 60_000);
  }

  it('counts an answer from a peer that announces no price within the overdraft window', async () => {
    const stack = stackFor({}, 10, 0);
    expect(await run(stack)).toBe(0n);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST);
  }, 60_000);
});

describe('an honest seller whose price rose since the buyer read it', () => {
  // Announced $1 per million; the seller now charges $1.50, over the 1.4 tolerance.
  for (const delayMs of [0, 301_000]) {
    it(`keeps answering and is paid at least the announced price for each answer (${delayMs / 1000} s)`, async () => {
      const stack = stackFor(
        { providerPricing: { venice: { defaults: ANNOUNCED } } },
        100_000,
        delayMs,
        undefined,
        { defaults: { inputUsdPerMillion: 1.5, outputUsdPerMillion: 2 } },
      );
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await stack.send(stack.chat(`rose-${i}`))).statusCode);
        await stack.settle();
      }
      await stack.close().catch(() => undefined);
      await stack.settle();
      expect(statuses).toEqual([200, 200, 200, 200, 200]);
      // 100,000 input tokens at the announced $1 per million: 100,000 base units each.
      expect(stack.totalSigned()).toBeGreaterThanOrEqual(5n * 100_000n);
    }, 60_000);
  }
});
