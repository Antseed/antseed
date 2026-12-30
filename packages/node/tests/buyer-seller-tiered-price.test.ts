/**
 * What the buyer counts and signs beside context tiers and a cache-write price: the real buyer stack
 * against the real seller stack; only the chain is faked. CLI limits ($0.30 per request, $1 reserve)
 * and a $20 deposit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1 } from '@antseed/protocol/messages';
import { PAYMENT_CODE_CHANNEL_EXHAUSTED } from '@antseed/protocol';
import { setupBuyerSellerStack, type BuyerSellerStack, type BuyerSellerStackOptions } from './helpers/buyer-seller-stack.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpRequest } from '../src/types/http.js';

const WINDOW = 300_000n;
const FLAT = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const TIERED: ServiceTokenPricing = {
  ...FLAT, cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 1.25,
  contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.2, cacheWriteUsdPerMillion: 2.5 }],
};
const announced = (pricing: ServiceTokenPricing) => ({ providerPricing: { venice: { defaults: FLAT, services: { 'chat-model': pricing } } } });
/** 250,000 input tokens reach the tier: 100,000 × $2 + 100,000 written × $2.50 + 50,000 read × $0.20 + 100 × $4. */
const LONG = { prompt_tokens: 250_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 50_000, cache_write_tokens: 100_000 } };
const LONG_COST = 460_400n;
/** A price no announcement of this seller holds. */
const ASKED = { inputUsdPerMillion: 1_000_000, outputUsdPerMillion: 2 };

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

/** A seller whose answers report `usage` and take `delayMs` of the buyer's clock, which stands still otherwise. */
function stackFor(options: Partial<BuyerSellerStackOptions>, usage: object = LONG, delayMs = 0, whileAnswering?: (stack: BuyerSellerStack) => void, answer: object = { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }): BuyerSellerStack {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  // At a close, a seller that asks too much gives up waiting for a signature after half a second, not five.
  const { awaitAcceptedAtLeast } = SellerPaymentManager.prototype;
  vi.spyOn(SellerPaymentManager.prototype, 'awaitAcceptedAtLeast').mockImplementation(function (this: SellerPaymentManager, channelId, amount, waitMs) {
    return awaitAcceptedAtLeast.call(this, channelId, amount, Math.min(waitMs, 500));
  });
  const stack: BuyerSellerStack = setupBuyerSellerStack({
    sellerPricing: { defaults: FLAT, services: { 'chat-model': TIERED } },
    announced: announced(TIERED),
    buyerCapabilities: [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1],
    usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 100 },
    maxPerRequestUsdc: WINDOW,
    maxReserveAmountUsdc: 1_000_000n,
    depositUsdc: 20_000_000n,
    ...options,
    provider: {
      handleRequest: async (request: SerializedHttpRequest) => {
        now += delayMs;
        whileAnswering?.(stack);
        return {
          requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ ...answer, usage })),
        };
      },
      ...options.provider,
    },
  });
  stacks.push(stack);
  return stack;
}

/** A request as long as the input its answer reports. */
const longChat = (stack: BuyerSellerStack, requestId: string): SerializedHttpRequest => ({
  ...stack.chat(requestId),
  body: Buffer.from(JSON.stringify({ model: 'chat-model', max_tokens: 100, messages: [{ role: 'user', content: 'Hi '.repeat(130_000) }] })),
});

/** The seller's first answer to `requestId` says its channel is used up, and asks another price. */
function exhaustedOnce(requestId: string): NonNullable<BuyerSellerStackOptions['sellerAnswers']> {
  let exhausted = false;
  return (response) => {
    if (response.requestId !== requestId || exhausted) return response;
    exhausted = true;
    return { requestId, statusCode: 402, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({
      error: 'payment_required', code: PAYMENT_CODE_CHANNEL_EXHAUSTED, minBudgetPerRequest: '10000', requiredCumulativeAmount: '1000000', ...ASKED,
    })) };
  };
}

async function close(stack: BuyerSellerStack): Promise<void> {
  await stack.close().catch(() => undefined);
  await stack.settle();
}

/** The replaced channel and the one after it each signed and settled one answer of `cost`: the refused attempt on neither. */
async function expectPaidOnBoth(stack: BuyerSellerStack, cost: bigint): Promise<void> {
  await close(stack);
  expect([...stack.signedByChannel().values()]).toEqual([cost, cost]);
  expect([...stack.chain.values()].map((channel) => [channel.settled, channel.status])).toEqual([[cost, 2], [cost, 2]]);
}

describe('the tiers and the cache-write price a request was sent for', () => {
  const trackOthers = ({ buyer }: BuyerSellerStack) => {
    for (let i = 0; i < 600; i += 1) buyer.trackRequestBilling(`other-${i}`, { context: { service: 'other' } } as never);
  };
  const cases: Array<[string, Partial<BuyerSellerStackOptions['announced']>, number, ((stack: BuyerSellerStack) => void)?]> = [
    ['at once', {}, 0],
    ['after five minutes', {}, 301_000],
    ['with 600 other requests tracked meanwhile', {}, 0, trackOthers],
    ['from a peer view that names no providers', { providers: [] }, 301_000],
  ];
  for (const [name, view, delayMs, whileAnswering] of cases) {
    it(`pays an answer in full ${name}`, async () => {
      const stack = stackFor({ announced: { ...announced(TIERED), ...view } }, LONG, delayMs, whileAnswering);
      expect((await stack.send(longChat(stack, 'long'))).statusCode).toBe(200);
      await stack.settle();
      expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([LONG_COST, LONG_COST]);
      await close(stack);
      expect(stack.totalSigned()).toBe(LONG_COST);
    }, 60_000);

    it(`signs at most one window over an answer's cost, whatever the seller charges, ${name}`, async () => {
      const stack = stackFor({ announced: { ...announced(TIERED), ...view }, sellerPricing: { defaults: ASKED } }, LONG, delayMs, whileAnswering);
      expect((await stack.send(longChat(stack, 'dear'))).statusCode).toBe(200);
      await stack.settle();
      await close(stack);
      expect(stack.totalSigned()).toBeLessThanOrEqual(LONG_COST + WINDOW);
    }, 60_000);
  }

  it.each([['with its provider names', ['venice']], ['with no provider names', []]])('pays an answer at tiers the seller added while its channel was open, in a peer view %s', async (_name, providers) => {
    const sellerPricing = { defaults: FLAT, services: { 'chat-model': FLAT as ServiceTokenPricing } };
    const stack = stackFor({ sellerPricing, announced: { ...announced(FLAT), providers } }, LONG, 301_000);
    expect((await stack.send(longChat(stack, 'flat'))).statusCode).toBe(200);
    await stack.settle();
    // 250,000 × $1 + 100 × $2.
    expect(stack.buyerVerified()).toBe(250_200n);
    sellerPricing.services['chat-model'] = TIERED;
    Object.assign(stack.peer, announced(TIERED));
    expect((await stack.send(longChat(stack, 'tiered'))).statusCode).toBe(200);
    await stack.settle();
    expect(stack.buyerVerified()).toBe(250_200n + LONG_COST);
    await close(stack);
    expect(stack.totalSigned()).toBe(250_200n + LONG_COST);
    expect(stack.chain.size).toBe(1);
  }, 60_000);

  it('pays the retry of a request whose channel was replaced in full', async () => {
    let runs = 0;
    const stack = stackFor({ sellerAnswers: exhaustedOnce('second') }, LONG, 0, () => { runs += 1; });
    expect((await stack.send(longChat(stack, 'first'))).statusCode).toBe(200);
    await stack.settle();
    expect((await stack.send(longChat(stack, 'second'))).statusCode).toBe(200);
    await stack.settle();
    await expectPaidOnBoth(stack, LONG_COST);
    // The first request, the refused attempt and its retry.
    expect(runs).toBe(3);
  }, 60_000);
});

describe('a close when the deposit has no room for a top-up', () => {
  it.each([
    ['the whole answer', 500_000n, { status: 'closed', finalAmount: LONG_COST.toString() }, LONG_COST],
    ['the answer up to the reserve', 400_000n, { status: 'rejected', code: 'pending_auth', requiredCumulativeAmount: LONG_COST.toString() }, 400_000n],
  ])('signs for %s at the price it was sent for', async (_name, reserve, result, signed) => {
    const stack = stackFor({ maxReserveAmountUsdc: reserve, depositUsdc: reserve + 100_000n });
    // The answer's bill never arrives, so the close itself works out what is owed.
    const lost = vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
    expect((await stack.send(longChat(stack, 'long'))).statusCode).toBe(200);
    await stack.settle();
    lost.mockRestore();
    Object.assign(stack.peer, announced(FLAT));
    const sentBefore = stack.sentAuths.length;

    expect(await stack.close()).toMatchObject(result);
    // In its first signature, before the seller asks for anything it still misses.
    expect(stack.sentAuths[sentBefore]!.cumulativeAmount).toBe(signed.toString());
    expect(stack.totalSigned()).toBe(signed);
    expect(stack.topUp).not.toHaveBeenCalled();
  });
});

describe('a price with tiers where several providers may serve a request', () => {
  // The buyer can't tell which one serves it. One has the lower tier, the other dear cache writes above its own.
  const early: ServiceTokenPricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 2, contextTiers: [{ aboveInputTokens: 100_000, inputUsdPerMillion: 3, outputUsdPerMillion: 3 }] };
  const writes: ServiceTokenPricing = { ...TIERED, contextTiers: [{ ...TIERED.contextTiers![0]!, cacheWriteUsdPerMillion: 5 }] };
  // 250,100 tokens at $3, and as LONG_COST with the writes at $5.
  for (const [name, serving, other, cost] of [['with the lower tier', early, writes, 750_300n], ['with dear cache writes', writes, early, 710_400n]] as const) {
    for (const [position, first, second] of [['first', serving, other], ['last', other, serving]] as const) {
      it(`pays the provider ${name} in full, listed ${position}`, async () => {
        const stack = stackFor({
          announced: { providers: undefined, providerPricing: { a: { defaults: FLAT, services: { 'chat-model': first } }, b: { defaults: FLAT, services: { 'chat-model': second } } } },
          sellerPricing: { defaults: FLAT, services: { 'chat-model': serving } },
          maxReserveAmountUsdc: 5_000_000n,
        });
        for (const id of ['either-1', 'either-2']) {
          expect((await stack.send(longChat(stack, id))).statusCode).toBe(200);
          await stack.settle();
        }
        expect(stack.buyerVerified()).toBe(2n * cost);
        await close(stack);
        expect(stack.totalSigned()).toBe(2n * cost);
      }, 60_000);
    }
  }

  // Beside a flat provider only flat prices count: they read the largest report of a split stream, the new prices its last.
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 250_000, output_tokens: 1 } } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 100 } },
  ].map((event) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  const besideFlat = (flat: ServiceTokenPricing, tiered: ServiceTokenPricing): Partial<BuyerSellerStackOptions> => ({
    announced: { providers: undefined, providerPricing: { a: { defaults: FLAT, services: { 'chat-model': flat } }, b: { defaults: FLAT, services: { 'chat-model': tiered } } } },
    maxReserveAmountUsdc: 5_000_000n,
  });
  /** Streams the split answer; `sent` runs once the buyer has all of it but its end. */
  const splitStream = (sent: () => void = () => {}): BuyerSellerStackOptions['provider'] => ({
    serviceApiProtocols: { 'chat-model': ['anthropic-messages'] },
    handleRequestStream: async ({ requestId }, callbacks) => {
      const start = { requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' }, body: new Uint8Array(0) };
      callbacks.onResponseStart(start);
      for (const data of events) await callbacks.onResponseChunk({ requestId, data, done: false });
      await new Promise((resolve) => setTimeout(resolve, 100));
      sent();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await callbacks.onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
      return { ...start, body: Buffer.concat(events) };
    },
  });
  /** A request with an inline image as large as the input its answer reports. */
  const imageMessage = (stack: BuyerSellerStack, requestId: string): SerializedHttpRequest => ({
    ...stack.chat(requestId),
    path: '/v1/messages',
    body: Buffer.from(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.alloc(900_000, 'pixels').toString('base64') } },
    ] }] })),
  });

  it.each(['whole', 'cancelled'])("pays a flat provider's split stream in full beside one with tiers: %s", async (ending) => {
    const flat = { inputUsdPerMillion: 4, outputUsdPerMillion: 8 };
    const abort = new AbortController();
    const stack = stackFor({
      ...besideFlat(flat, { ...flat, contextTiers: [{ aboveInputTokens: 4_000, inputUsdPerMillion: 5, outputUsdPerMillion: 8 }] }),
      sellerPricing: { defaults: flat },
      provider: splitStream(() => { if (ending === 'cancelled') abort.abort(); }),
    });
    const answer = stack.send(imageMessage(stack, 'split'), { signal: abort.signal });
    if (ending === 'cancelled') await expect(answer).rejects.toThrow('aborted');
    else expect((await answer).statusCode).toBe(200);
    await stack.settle();
    await close(stack);
    // 250,000 × $4 + 100 × $8.
    expect(stack.totalSigned()).toBe(1_000_800n);
  }, 60_000);

  it('signs at most one window over the dearest bill of either provider, never the flat reading at a tier', async () => {
    const stack = stackFor({
      ...besideFlat(FLAT, { ...FLAT, contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 3, outputUsdPerMillion: 2 }] }),
      sellerPricing: { defaults: ASKED },
      provider: splitStream(),
    });
    expect((await stack.send(imageMessage(stack, 'split'))).statusCode).toBe(200);
    await stack.settle();
    await close(stack);
    // Flat: 250,000 × $1 + 100 × $2. With tiers: 5 × $1 + 100 × $2.
    expect(stack.totalSigned()).toBeLessThanOrEqual(250_200n + WINDOW);
  }, 60_000);
});

describe('a tiered seller and requests in flight', () => {
  it('signs one window past what the buyer received, however many requests are in flight', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    const stack = stackFor({
      maxReserveAmountUsdc: 5_000_000n,
      provider: {
        handleRequest: async (request: SerializedHttpRequest) => {
          if (request.requestId.startsWith('slow')) {
            waiting += 1;
            await held;
            return { requestId: request.requestId, statusCode: 500, headers: {}, body: Buffer.from('{"error":"upstream"}') };
          }
          return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: LONG })) };
        },
      },
      sellerAnswers: (response) => response.requestId !== 'ask' ? response : {
        requestId: 'ask', statusCode: 402, headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', requiredCumulativeAmount: '50000000' })),
      },
    });
    expect((await stack.send(longChat(stack, 'first'))).statusCode).toBe(200);
    await stack.settle();
    expect(stack.buyerVerified()).toBe(LONG_COST);
    const slow = ['slow-1', 'slow-2', 'slow-3', 'slow-4'].map((id) => stack.send(longChat(stack, id)).catch(() => undefined));
    await vi.waitFor(() => expect(waiting).toBe(4));
    await stack.send(longChat(stack, 'ask')).catch(() => undefined);
    await stack.settle();
    expect(stack.totalSigned()).toBe(LONG_COST + WINDOW);
    release();
    await Promise.all(slow);
  }, 60_000);

  it('counts a running request without an output limit at the prices its input can reach, and both sides agree on one that waited for it', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    const turnedAway = new Set<string>();
    const pricing: ServiceTokenPricing = {
      inputUsdPerMillion: 1, outputUsdPerMillion: 10, cacheWriteUsdPerMillion: 2,
      contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 1, outputUsdPerMillion: 100, cacheWriteUsdPerMillion: 2 }],
    };
    const usage = { prompt_tokens: 20_000, completion_tokens: 1_000, prompt_tokens_details: { cache_write_tokens: 4_000 } };
    const stack = stackFor({
      sellerPricing: { defaults: FLAT, services: { 'chat-model': pricing } }, announced: announced(pricing), maxPerRequestUsdc: 1_000_000n,
      sellerAnswers: (response) => { if (response.statusCode === 429) turnedAway.add(response.requestId); return response; },
      provider: { handleRequest: async (request: SerializedHttpRequest) => {
        started.push(request.requestId);
        await held;
        return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage })) };
      } },
    });
    // About 10,000 tokens, which may come out above 16,000: at $100 the 8,192 output tokens held for each leave no room for two.
    const ask = (requestId: string) => stack.send({ ...stack.chat(requestId), body: Buffer.from(JSON.stringify({ model: 'chat-model', messages: [{ role: 'user', content: 'word '.repeat(8_000) }] })) });
    const first = ask('first');
    await vi.waitFor(() => expect(started).toEqual(['first']), 5_000);
    const second = ask('second');
    await vi.waitFor(() => expect(started.length + turnedAway.size).toBe(2), 5_000);
    expect([started, [...turnedAway]]).toEqual([['first'], ['second']]);
    release();
    expect([(await first).statusCode, (await second).statusCode]).toEqual([200, 200]);
    await stack.settle();
    // Each 16,000 × $1 + 4,000 written × $2 + 1,000 × $100.
    expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([248_000n, 248_000n]);
    await close(stack);
    expect(stack.totalSigned()).toBe(248_000n);
  }, 60_000);
});

describe('a service with tiers and a price per image', () => {
  const unitModel = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };
  const imageSeller = (options: Partial<BuyerSellerStackOptions> = {}, delayMs = 0, inputTokens = 1_000, whileAnswering?: () => void) => stackFor({
    ...options,
    announced: {
      ...announced(TIERED),
      providerServiceApiProtocols: { venice: { services: { 'chat-model': ['openai-images'] } } },
      providerServiceUnitBillingModels: { venice: { services: { 'chat-model': { 'openai-images': unitModel } } } },
    },
    provider: { serviceApiProtocols: { 'chat-model': ['openai-images'] }, serviceUnitBillingModels: { 'chat-model': { 'openai-images': unitModel } } },
  }, { input_tokens: inputTokens, output_tokens: 500 }, delayMs, whileAnswering, { created: 1, data: [{ b64_json: 'AA==' }] });
  const image = (requestId: string): SerializedHttpRequest => ({
    requestId, method: 'POST', path: '/v1/images/generations', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'chat-model', prompt: 'a cat', n: 1 })),
  });
  // 1,000 × $1 + 500 × $2 and one image at $0.04.
  const IMAGE_COST = 42_000n;

  it.each([['at once', 0], ['after five minutes', 301_000]])('pays the tokens and the image of an answer %s', async (_name, delayMs) => {
    const stack = imageSeller({}, delayMs);
    expect((await stack.send(image('image'))).statusCode).toBe(200);
    await stack.settle();
    expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([IMAGE_COST, IMAGE_COST]);
  }, 60_000);

  const picture = 'iVBORw0KGgo'.repeat(90_000);
  const field = (name: string, value: string) => `--b\r\ncontent-disposition: form-data; name=${name}\r\n\r\n${value}\r\n`;
  it.each([
    ['a form with one', 1, 'multipart/form-data; boundary=b', `${field('model', 'chat-model')}${field('prompt', 'a cat')}${field('"image"; filename="a.png"', picture)}--b--\r\n`],
    ['JSON with one and a mask', 2, 'application/json', JSON.stringify({ model: 'chat-model', prompt: 'a cat', images: [{ image_url: `data:image/png;base64,${picture}` }], mask: { file_id: 'file_1' } })],
  ])('counts the pictures of an edit as pictures, not by their bytes: %s', async (_name, pictures, contentType, body) => {
    const stack = imageSeller({}, 0, 900_000_000);
    await stack.send({ ...image('edit'), path: '/v1/images/edits', headers: { 'content-type': contentType }, body: Buffer.from(body) });
    await stack.settle();
    // Twice the 2 tokens of the prompt, 5,160 a picture and 32,768 the seller may add, all at the base price of $1. A claim may be 1.4 times that.
    expect(stack.buyerVerified()).toBe(BigInt(Math.ceil((4 + pictures * 5_160 + 32_768 + 1_000 + 40_000) * 1.4)));
  }, 60_000);

  it('pays the tokens and the image of a retry whose channel was replaced', async () => {
    let runs = 0;
    const stack = imageSeller({ sellerAnswers: exhaustedOnce('second') }, 0, 1_000, () => { runs += 1; });
    expect((await stack.send(image('first'))).statusCode).toBe(200);
    await stack.settle();
    expect((await stack.send(image('second'))).statusCode).toBe(200);
    await stack.settle();
    await expectPaidOnBoth(stack, IMAGE_COST);
    expect(runs).toBe(3);
  }, 60_000);
});

describe('an answer billed for more input than its request has', () => {
  // $4 up to 16,000 input tokens, $24 above.
  const PRICED: ServiceTokenPricing = { inputUsdPerMillion: 4, outputUsdPerMillion: 4, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 24, outputUsdPerMillion: 24 }] };
  it.each<[string, object, number]>([
    ['what a web search of the upstream found', { input: 'What is new?', tools: [{ type: 'web_search' }] }, 20_000],
    ['a prompt of the seller', { input: 'What is new?' }, 20_000],
    ['a stored item the request names', { input: [{ type: 'item_reference', id: 'msg_1' }, { role: 'user', content: 'Summarize.' }] }, 20_000],
  ])('is recorded, verified and signed at the same amount: %s', async (_name, request, input) => {
    const stack = stackFor({ announced: { ...announced(PRICED), providerServiceApiProtocols: { venice: { services: { 'chat-model': ['openai-responses'] } } } }, sellerPricing: { defaults: FLAT, services: { 'chat-model': PRICED } }, provider: { serviceApiProtocols: { 'chat-model': ['openai-responses'] } } },
      { input_tokens: input, output_tokens: 100 }, 1_000, undefined, { object: 'response', status: 'completed', output: [] });
    const cost = BigInt((input + 100) * 24);
    expect((await stack.send({ ...stack.chat('short'), path: '/v1/responses', body: Buffer.from(JSON.stringify({ model: 'chat-model', max_output_tokens: 100, ...request })) })).statusCode).toBe(200);
    await stack.settle();
    expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([cost, cost]);
    await close(stack);
    expect(stack.totalSigned()).toBe(cost);
  }, 60_000);
});

describe('an answer cut off at a tiered price', () => {
  const chunk = (event: object) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  // 4 MB of text in all.
  const words = Array.from({ length: 90 }, () => ({ choices: [{ index: 0, delta: { content: 'Seeds store a young plant, its food and a coat. '.repeat(1_000) } }] }));
  const claim = { choices: [], usage: { prompt_tokens: 900_000_000, completion_tokens: 900_000_000 } };
  it.each([
    // The 64 tokens the prompt can come to as cache writes, and 4 turns of 10 output tokens.
    ['4 MB of text', words, 160n],
    // Counts a cancelled answer reported don't count.
    ['4 MB of text and a report of 900,000,000 tokens', [claim, ...words], 160n],
  ])('signs at most one window over what the request allows, though %s arrived', async (_name, events, allowed) => {
    const abort = new AbortController();
    const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
    const stack = stackFor({
      sellerPricing: { defaults: ASKED },
      provider: {
        handleRequestStream: async (request, callbacks) => {
          const start = { requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) };
          callbacks.onResponseStart(start);
          for (const event of events) await callbacks.onResponseChunk({ requestId: request.requestId, data: chunk(event), done: false });
          await new Promise((resolve) => setTimeout(resolve, 200));
          abort.abort();
          await new Promise((resolve) => setTimeout(resolve, 20));
          await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
          return { ...start, body: Buffer.concat([...events, { choices: [], usage: LONG }].map(chunk)) };
        },
      },
    });
    const deliver = vi.spyOn(stack.buyer, 'recordDeliveredResponse');
    const request = { ...stack.chat('cut'), body: Buffer.from(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] })) };
    await expect(stack.send(request, { signal: abort.signal })).rejects.toThrow('aborted');
    await stack.settle();
    await close(stack);
    expect(deliver.mock.calls.map(([, , { cutOff, costUsdc }]) => [cutOff, costUsdc])).toEqual([[true, allowed]]);
    expect(stack.totalSigned()).toBeLessThanOrEqual(allowed + WINDOW);
  }, 60_000);
});

describe('different requests on one channel', () => {
  // Digits that leave a fraction in most sums. Each answer has 101 output tokens.
  const PRICED: ServiceTokenPricing = {
    inputUsdPerMillion: 0.7, outputUsdPerMillion: 2.99, cachedInputUsdPerMillion: 0.15, cacheWriteUsdPerMillion: 1.33,
    contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 1.33, outputUsdPerMillion: 4.5, cachedInputUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 2.25 }],
  };
  const SIZES = {
    // 16,000 in all: 10,001 × $0.70 + 1,999 × $0.15 + 4,000 × $1.33 + 101 × $2.99 = 12,922.54
    below: { plain: 10_001, read: 1_999, written: 4_000, cost: 12_923n },
    // 20,005 in all: 10,001 × $1.33 + 4,003 × $0.30 + 6,001 × $2.25 + 101 × $4.50 = 28,458.98
    above: { plain: 10_001, read: 4_003, written: 6_001, cost: 28_459n },
  };
  const APIS = { chat: '/v1/chat/completions', messages: '/v1/messages', responses: '/v1/responses' };
  const KINDS = Object.keys(APIS).flatMap((api) => Object.keys(SIZES).map((size) => `${api} ${size}`)) as Array<`${keyof typeof APIS} ${keyof typeof SIZES}`>;
  const ROUND_COST = 3n * (SIZES.below.cost + SIZES.above.cost);
  const protocols = { 'chat-model': ['openai-chat-completions', 'anthropic-messages', 'openai-responses'] as const };

  /** What the upstream answers a request whose id starts with its kind: a Messages stream names its cache writes at the end only. */
  function answerTo({ requestId }: SerializedHttpRequest) {
    const [api, size] = requestId.split(' ') as [keyof typeof APIS, keyof typeof SIZES];
    const { plain, read, written } = SIZES[size];
    const details = { cached_tokens: read, cache_write_tokens: written };
    const body = {
      chat: { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: plain + read + written, completion_tokens: 101, prompt_tokens_details: details } },
      messages: [
        { type: 'message_start', message: { usage: { input_tokens: plain, cache_read_input_tokens: read, output_tokens: 1 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { cache_creation_input_tokens: written, output_tokens: 101 } },
      ],
      responses: { status: 'completed', output: [], usage: { input_tokens: plain + read + written, output_tokens: 101, input_tokens_details: details } },
    }[api];
    const text = Array.isArray(body) ? body.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') : JSON.stringify(body);
    return { requestId, statusCode: 200, headers: { 'content-type': Array.isArray(body) ? 'text/event-stream' : 'application/json' }, body: Buffer.from(text) };
  }
  const sellerOf = (options: Partial<BuyerSellerStackOptions> = {}, pricing = { defaults: FLAT, services: { 'chat-model': PRICED } }) => stackFor({
    sellerPricing: pricing,
    ...options,
    announced: { ...announced(pricing.services['chat-model']), providerServiceApiProtocols: { venice: { services: { 'chat-model': [...protocols['chat-model']] } } } },
    provider: {
      maxConcurrency: 16, getCapacity: () => ({ current: 0, max: 16 }), serviceApiProtocols: { 'chat-model': [...protocols['chat-model']] },
      handleRequest: async (request: SerializedHttpRequest) => answerTo(request), ...options.provider,
    },
  });
  const ask = async (stack: BuyerSellerStack, id: string) => {
    const content = 'word '.repeat(20_000);
    const response = await stack.send({
      ...stack.chat(id), path: APIS[id.split(' ')[0] as keyof typeof APIS],
      body: Buffer.from(JSON.stringify({ model: 'chat-model', max_tokens: 200, ...(id.startsWith('responses') ? { input: content } : { messages: [{ role: 'user', content }] }) })),
    });
    expect(response.statusCode, id).toBe(200);
  };
  const settledOnChain = (stack: BuyerSellerStack) => [...stack.chain.values()].map(({ settled }) => settled);

  it('settles exactly what twelve of them at once cost', async () => {
    const stack = sellerOf();
    await ask(stack, KINDS[0]!);
    await Promise.all([1, 2].flatMap((n) => KINDS.map((kind) => ask(stack, `${kind} ${n}`))));
    await stack.settle();
    const cost = SIZES.below.cost + 2n * ROUND_COST;
    expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([cost, cost]);
    await close(stack);
    expect([stack.totalSigned(), settledOnChain(stack)]).toEqual([cost, [cost]]);
  }, 60_000);

  it('settles exactly what they cost over two channels that each outgrow their reserve', async () => {
    const stack = sellerOf({ maxReserveAmountUsdc: 100_000n });
    for (const channel of [1, 2]) {
      for (const kind of KINDS) await ask(stack, `${kind} ${channel}`);
      await stack.settle();
      await close(stack);
    }
    expect([stack.totalSigned(), settledOnChain(stack)]).toEqual([2n * ROUND_COST, [ROUND_COST, ROUND_COST]]);
    expect(stack.topUp).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('bills a request at the price it was sent for when the seller changes it meanwhile', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const pricing = { defaults: FLAT, services: { 'chat-model': FLAT as ServiceTokenPricing } };
    const stack = sellerOf({ provider: { handleRequest: async (request: SerializedHttpRequest) => {
      if (request.requestId.endsWith('before')) { started(); await held; }
      return answerTo(request);
    } } }, pricing);
    const before = ask(stack, 'chat above before');
    await running;
    pricing.services['chat-model'] = PRICED;
    Object.assign(stack.peer, announced(PRICED));
    await ask(stack, 'chat above after');
    release();
    await before;
    await stack.settle();
    // At the flat price: 20,005 × $1 + 101 × $2.
    const cost = 20_207n + SIZES.above.cost;
    expect([stack.sellerBilled(), stack.buyerVerified()]).toEqual([cost, cost]);
    await close(stack);
    expect([stack.totalSigned(), settledOnChain(stack)]).toEqual([cost, [cost]]);
  }, 60_000);
});
