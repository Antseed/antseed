/**
 * After an image of another size than asked for, with a seller that bills it
 * anyway and a deposit that funds one channel: the real buyer stack against
 * the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';
import { pngOfSize } from './helpers/png.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

const PRICE = { inputUsdPerMillion: 1000, outputUsdPerMillion: 2000 };
const CHAT = 30_000n;
const IMAGE = 40_000n;
const RESERVE = 1_000_000n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

/** The seller's upstream makes images of the right size, so it bills them; the buyer gets smaller ones. */
function setup(imageUsd = 0.04, { tokenPrices = true, beforeAnswer }: { tokenPrices?: boolean; beforeAnswer?: (requestId: string) => void } = {}): BuyerSellerStack {
  const imageModel = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: imageUsd }] };
  const protocols = { 'chat-model': ['openai-chat-completions' as const], image: ['openai-images' as const] };
  const images = (requestId: string, b64_json: string): SerializedHttpResponse => ({
    requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ data: [{ b64_json }] })),
  });
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: {
      ...(tokenPrices ? { providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE, image: PRICE } } } } : {}),
      providerServiceApiProtocols: { venice: { services: protocols } },
      providerServiceUnitBillingModels: { venice: { services: { image: { 'openai-images': imageModel } } } },
    },
    usage: { promptTokens: 10, cachedTokens: 0, completionTokens: 10 },
    maxPerRequestUsdc: RESERVE,
    maxReserveAmountUsdc: RESERVE,
    extraServices: ['image'],
    depositUsdc: 1_500_000n,
    provider: {
      serviceApiProtocols: protocols,
      serviceUnitBillingModels: { image: { 'openai-images': imageModel } },
      handleRequest: vi.fn(async ({ requestId, path }: SerializedHttpRequest) => path === '/v1/images/generations' ? images(requestId, pngOfSize(1536, 1024)) : {
        requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({
          id: 'chat', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        })),
      }),
    },
    sellerAnswers: (answer) => {
      if (answer.statusCode !== 200) return answer;
      beforeAnswer?.(answer.requestId);
      return answer.requestId.startsWith('image') ? images(answer.requestId, pngOfSize(1280, 720)) : answer;
    },
  });
  stacks.push(stack);
  return stack;
}

const send = async (stack: BuyerSellerStack, requestId: string) => {
  const answer = await stack.send(requestId.startsWith('chat') ? stack.chat(requestId) : {
    requestId, method: 'POST', path: '/v1/images/generations',
    headers: { 'content-type': 'application/json', 'x-antseed-service': 'image', 'x-antseed-provider': 'venice' },
    body: Buffer.from(JSON.stringify({ model: 'image', prompt: 'a tree', size: '1536x1024' })),
  });
  await stack.settle();
  return { status: answer.statusCode, body: JSON.parse(Buffer.from(answer.body).toString()) as Record<string, unknown> };
};

describe('a channel on which the buyer refused an image', () => {
  it.each<[string, string[], bigint, number?]>([
    ['after a paid chat', ['chat-1', 'image-1'], CHAT],
    ['as its first answer', ['image-1'], 0n],
    ['that cost more than the reserve had left', ['chat-1', 'image-1'], CHAT, 0.98],
  ])('is replaced while it holds the deposit: %s', async (_name, first, owed, imageUsd) => {
    const stack = setup(imageUsd);
    for (const requestId of first) expect((await send(stack, requestId)).status).toBe(requestId.startsWith('chat') ? 200 : 502);
    const disputed = [...stack.chain.keys()][0]!;

    expect(await send(stack, 'chat-2')).toMatchObject({ status: 200 });
    expect(await send(stack, 'chat-3')).toMatchObject({ status: 200 });
    // The seller closed it at what the buyer owes, and goes on with one new channel.
    expect([...stack.chain.values()]).toEqual([{ deposit: RESERVE, settled: owed, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    expect(stack.buyerStore.getChannel(disputed)).toMatchObject({ status: 'settled', settledAmount: owed.toString() });
    expect([...stack.signedByChannel().values()]).toEqual([owed, 2n * CHAT]);
  }, 60_000);

  it('is known when only images have a price and the answer took longer than its billing is kept, and a right image that did is paid', async () => {
    const now = Date.now.bind(Date);
    let passed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + passed);
    const stack = setup(0.04, { tokenPrices: false, beforeAnswer: () => { passed += 6 * 60_000; } });
    expect((await send(stack, 'image-1')).status).toBe(502);
    const disputed = [...stack.chain.keys()][0]!;
    expect(stack.buyerStore.getChannel(disputed)).toMatchObject({ refusedImages: true });
    expect((await send(stack, 'sized-1')).status).toBe(200);
    await stack.settle();
    expect(stack.chain.get(disputed)).toMatchObject({ settled: 0n, status: 2 });
    expect([stack.totalSigned(), stack.buyerVerified(), stack.sellerBilled()]).toEqual([IMAGE, IMAGE, IMAGE]);
  }, 60_000);

  it('is opened in place of it once for requests in parallel', async () => {
    const stack = setup();
    await send(stack, 'image-1');
    const answers = await Promise.all(['chat-a', 'chat-b', 'chat-c'].map((requestId) => send(stack, requestId)));
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
    await stack.settle();
    expect(stack.reserve).toHaveBeenCalledTimes(2);
    expect(stack.totalSigned()).toBe(3n * CHAT);
  }, 60_000);

  it.each<[string, string[][]]>([
    ['one request', [['sized-1'], ['chat-1']]],
    ['requests in parallel', [['sized-1', 'chat-1', 'sized-2']]],
  ])('is replaced with the images %s then get paid once, at the price they were sent for', async (_name, rounds) => {
    const stack = setup();
    await send(stack, 'image-1');
    let owed = 0n;
    for (const requestIds of rounds) {
      const answers = await Promise.all(requestIds.map((requestId) => send(stack, requestId)));
      expect(answers.map(({ status }) => status)).toEqual(requestIds.map(() => 200));
      for (const requestId of requestIds) owed += requestId.startsWith('chat') ? CHAT : IMAGE;
    }
    await stack.settle();
    expect(stack.reserve).toHaveBeenCalledTimes(2);
    expect([stack.totalSigned(), stack.buyerVerified(), stack.sellerBilled()]).toEqual([owed, owed, owed]);
    // Nothing of the refused answer is kept for the new channel.
    expect(stack.buyer.getRequestBilling('image-1')).toBeUndefined();
  }, 60_000);

  it('stays known, with an error that says so, while the seller does not close it', async () => {
    const stack = setup();
    for (const requestId of ['chat-1', 'image-1']) await send(stack, requestId);
    const disputed = [...stack.chain.keys()][0]!;
    // Each failed close takes as long as the buyer waits for the new channel.
    const now = Date.now.bind(Date);
    let skipped = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + skipped);
    const close = stack.closeOnChain.getMockImplementation()!;
    stack.closeOnChain.mockImplementation(async () => { skipped += 31_000; throw new Error('execution reverted'); });

    for (const requestId of ['chat-2', 'chat-3']) {
      const attempts = stack.closeOnChain.mock.calls.length;
      expect(await send(stack, requestId)).toMatchObject({ status: 503, body: { error: { type: 'payment_negotiation_failed', peer_message: expect.stringContaining('Close or recover the channel') } } });
      expect(stack.closeOnChain.mock.calls.length).toBeGreaterThan(attempts);
      expect(stack.buyerStore.getChannel(disputed)).toMatchObject({ status: 'active', refusedImages: true });
    }
    expect(stack.totalSigned()).toBe(CHAT);

    stack.closeOnChain.mockImplementation(close);
    expect(await send(stack, 'chat-4')).toMatchObject({ status: 200 });
    expect(stack.chain.get(disputed)).toEqual({ deposit: RESERVE, settled: CHAT, status: 2 });
    expect(stack.totalSigned()).toBe(2n * CHAT);
  }, 90_000);
});
