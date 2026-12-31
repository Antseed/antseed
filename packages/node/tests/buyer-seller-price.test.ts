/**
 * The price the buyer counts an answer at, read from the real payment state: the real buyer stack
 * (request handler, negotiator, payment manager, sqlite store) against the real seller stack; only
 * the chain is faked. CLI limits ($0.30 per request, $1 reserve) and a $20 deposit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack, type BuyerSellerStackOptions } from './helpers/buyer-seller-stack.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { PeerInfo } from '../src/types/peer.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { PAYMENT_CODE_CHANNEL_EXHAUSTED } from '@antseed/protocol';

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
    // The seller bills the first answer at its own price, past the channel's reserve; it answers the
    // next request with an exhausted 402, and the buyer retires the channel and retries on a new one.
    const handle402 = vi.spyOn(BuyerPaymentNegotiator.prototype, 'handle402');
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED } } }, 20, 0);
    const retire = vi.spyOn(stack.buyer, 'retireSession');
    expect((await stack.send(stack.chat('first'))).statusCode).toBe(200);
    await stack.settle();
    expect((await stack.send(stack.chat('second'))).statusCode).toBe(200);
    await stack.settle();

    const answers402 = handle402.mock.calls.map(([response, , , request]) => ({
      requestId: request.requestId,
      statusCode: response.statusCode,
      code: (JSON.parse(Buffer.from(response.body).toString()) as { code?: string }).code,
    }));
    expect(answers402).toContainEqual({ requestId: 'second', statusCode: 402, code: PAYMENT_CODE_CHANNEL_EXHAUSTED });
    expect(retire).toHaveBeenCalledOnce();
    expect(stack.chain.size).toBe(2);
    // The retry was answered on the new channel and counted there at the announced price:
    // 20 input tokens at $1 per million (28 with the tolerance).
    const replacement = [...stack.chain.keys()][1];
    expect(stack.sentAuths.at(-1)!.channelId).toBe(replacement);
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

describe('a seller priced by the peer view the web SDK builds', () => {
  // An honest seller at the announced $1 per million: 5 answers of 100,000 input tokens owe 500,000,
  // more than the overdraft window.
  const views: Array<[string, Partial<PeerInfo>]> = [
    ['connect(id) with the relay\'s listed entry', {
      providers: ['venice'],
      providerPricing: { venice: { defaults: ANNOUNCED } },
      defaultInputUsdPerMillion: 1,
      defaultOutputUsdPerMillion: 2,
    }],
    ['connect(id, { providerPricing }) with no providers', { providers: undefined, providerPricing: { venice: { defaults: ANNOUNCED } } }],
    ['a static seller with providerPricing', { providers: [], providerPricing: { venice: { defaults: ANNOUNCED } } }],
    ['providerPricing for the named provider in another letter case', { providers: ['venice'], providerPricing: { Venice: { defaults: ANNOUNCED } } }],
  ];
  for (const [name, view] of views) {
    it(`pays every answer in full on one channel: ${name}`, async () => {
      const stack = stackFor(view, 100_000, 0, undefined, { defaults: ANNOUNCED });
      for (let i = 0; i < 5; i += 1) {
        expect((await stack.send(stack.chat(`paid-${i}`))).statusCode).toBe(200);
        await stack.settle();
      }
      await stack.close();
      await stack.settle();
      expect(stack.totalSigned()).toBe(5n * 100_000n);
      expect(stack.chain.size).toBe(1);
    }, 60_000);
  }
});

describe('the price of a request with no billing route', () => {
  // The request names a provider priced at $1 that does not offer the model. The seller serves it
  // through another provider and bills $5: 6 answers of 20,000 input tokens owe 600,000.
  const FIVE = { inputUsdPerMillion: 5, outputUsdPerMillion: 2 };
  const pricing = { other: { defaults: ANNOUNCED }, venice: { defaults: ANNOUNCED, services: { 'chat-model': FIVE } } };
  const byDefaults = { other: { defaults: ANNOUNCED }, venice: { defaults: FIVE } };
  const views: Array<[string, Partial<PeerInfo>, number]> = [
    ['the named provider does not offer the model', { providers: ['other', 'venice'], providerPricing: pricing }, 301_000],
    ['the peer view names no providers', { providers: undefined, providerPricing: pricing }, 301_000],
    ['the serving provider is priced by its defaults only', { providers: ['other', 'venice'], providerPricing: byDefaults }, 0],
    ['the same, answers after five minutes', { providers: ['other', 'venice'], providerPricing: byDefaults }, 301_000],
    ['the same, the peer view names no providers', { providers: undefined, providerPricing: byDefaults }, 301_000],
  ];
  /** Sends 6 requests, each naming `provider`, or none. */
  async function sendSix(stack: BuyerSellerStack, provider?: string): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      const request = stack.chat(`named-${i}`);
      const { 'x-antseed-provider': _default, ...headers } = request.headers;
      expect((await stack.send({ ...request, headers: provider ? { ...headers, 'x-antseed-provider': provider } : headers })).statusCode).toBe(200);
      await stack.settle();
    }
  }
  async function expectPaidInFull(stack: BuyerSellerStack): Promise<void> {
    expect(stack.buyerVerified()).toBe(600_000n);
    await stack.close();
    await stack.settle();
    expect(stack.totalSigned()).toBe(600_000n);
    expect(stack.chain.size).toBe(1);
  }

  for (const [name, view, delayMs] of views) {
    it(`counts an answer at the price of the provider that serves it: ${name}`, async () => {
      const stack = stackFor(view, 20_000, delayMs, undefined, { defaults: FIVE });
      await sendSix(stack, 'other');
      await expectPaidInFull(stack);
    }, 60_000);
  }

  // The same request, when one of the providers that have the model has a price the bill can't be held to this way.
  const tiers = { contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] };
  const extended: Array<[string, Record<string, object>]> = [
    ['a cache-write price', { venice: { ...FIVE, cacheWriteUsdPerMillion: 6 } }],
    ['context tiers', { venice: { ...FIVE, ...tiers } }],
    ['context tiers at one of two', { venice: FIVE, third: { ...FIVE, ...tiers } }],
  ];
  for (const [name, services] of extended) {
    it(`refuses the request before it is sent, and pays nothing: ${name}`, async () => {
      const whileAnswering = vi.fn();
      const providerPricing = Object.fromEntries(Object.entries({ other: undefined, ...services }).map(([id, price]) => [id, { defaults: ANNOUNCED, ...(price ? { services: { 'chat-model': price } } : {}) }]));
      const stack = stackFor({ providers: Object.keys(providerPricing), providerPricing } as Partial<PeerInfo>, 20_000, 0, whileAnswering, { defaults: FIVE });
      await expect(sendSix(stack, 'other')).rejects.toThrow('does not offer "chat-model", but another provider of this seller does');
      await stack.settle();
      expect(whileAnswering).not.toHaveBeenCalled();
      expect([stack.buyerVerified(), stack.sentAuths.length, stack.chain.size]).toEqual([0n, 0, 0]);
    }, 60_000);
  }

  // The same sellers, asked without naming a provider: the one that has the model serves it.
  for (const providerPricing of [pricing, byDefaults]) {
    for (const delayMs of [0, 301_000]) {
      it(`pays the provider that has the model in full when none is named: priced by its ${providerPricing === pricing ? 'service' : 'defaults'} (${delayMs / 1000} s)`, async () => {
        const stack = stackFor({ providers: ['other', 'venice'], providerPricing }, 20_000, delayMs, undefined, { defaults: FIVE });
        await sendSix(stack);
        await expectPaidInFull(stack);
      }, 60_000);
    }
  }
});

describe('what the buyer signs over many requests', () => {
  /** Sends `count` requests one after another and closes; the number of answers delivered. */
  async function sendAll(stack: BuyerSellerStack, count: number): Promise<number> {
    let delivered = 0;
    for (let i = 0; i < count; i += 1) {
      if ((await stack.send(stack.chat(`many-${i}`))).statusCode === 200) delivered += 1;
      await stack.settle();
    }
    await stack.close();
    await stack.settle();
    return delivered;
  }

  it('signs one overdraft window and what is owed at the announced price, with no top-up', async () => {
    // 21 answers of 20 input tokens at $1 per million owe 420.
    const stack = stackFor({ providerPricing: { venice: { defaults: ANNOUNCED } } }, 20, 0);
    expect(await sendAll(stack, 21)).toBe(21);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST + 420n);
    expect(stack.topUp).not.toHaveBeenCalled();
  }, 120_000);

  it('signs at most one overdraft window to a peer that announces no price, with no top-up', async () => {
    const stack = stackFor({}, 10, 0);
    expect(await sendAll(stack, 21)).toBe(21);
    expect(stack.totalSigned()).toBeLessThanOrEqual(MAX_PER_REQUEST);
    expect(stack.topUp).not.toHaveBeenCalled();
  }, 120_000);
});
