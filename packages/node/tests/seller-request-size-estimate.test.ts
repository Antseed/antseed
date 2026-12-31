import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { SellerBuyerLimiter } from '../src/payments/seller-buyer-limiter.js';
import { SellerFreeTierLimiter } from '../src/payments/seller-free-tier-limiter.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const BUYER = '22'.repeat(20);
const OTHER_BUYER = '33'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);
/** $1 per million tokens: N tokens price to exactly N base units. */
const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
/** Far more than the few thousand tokens a short chat with one screenshot is upstream. */
const LIMIT_TOKENS = 50_000;

/** About 2 MB of base64, the size of a screenshot pasted into a coding agent's chat. */
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
let seed = 1;
const SCREENSHOT = 'iVBORw0KGgo' + Array.from({ length: 2_000_000 }, () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return BASE64[seed % 64];
}).join('');

const chat = (content: unknown) => encoder.encode(JSON.stringify({
  model: 'test-model',
  max_tokens: 1_000,
  messages: [{ role: 'user', content }],
}));

const withScreenshot = (part: Record<string, unknown>) => chat([{ type: 'text', text: 'What does this screen show?' }, part]);

/** A text-only chat of the same size: its bytes are tokens upstream, so it must still count in full. */
const LONG_TEXT = chat('seed '.repeat(400_000));

/** Long prompts that are not even prose: every part and every kind of character counts. */
const UNEVEN_PROMPTS: Array<[string, Uint8Array]> = [
  ['text with blank stretches', (() => {
    const body = LONG_TEXT.slice();
    const [first, last] = [chat('').length - '"}]}'.length, body.length - '"}]}'.length];
    const stride = Math.floor((body.length - 8_192) / 7);
    for (let i = 0; i < 8; i++) body.fill(0x20, Math.max(first, i * stride), Math.min(last, i * stride + 8_192));
    return body;
  })()],
  ['digits', chat(` ${'7'.repeat(1_000_000)} `)],
  ['spaces', chat(' '.repeat(2_000_000))],
  ['no-break spaces', chat('\u00a0'.repeat(1_000_000))],
  ['alternating spaces and no-break spaces', chat(' \u00a0'.repeat(500_000))],
  ['wide spacing with a few no-break spaces', chat(`${' '.repeat(31)}\u00a0\u00a0\u00a0`.repeat(30_000))],
];

function provider(price = PRICE): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: price },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'A login form.' } }], usage: { prompt_tokens: 1_300, completion_tokens: 4 } })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** A buyer with an open channel whose locked reserve is `reserveMax` base units. */
function paymentManager(reserveMax: bigint) {
  let spent = 0n;
  return {
    hasSession: () => true,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: CHANNEL, authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => reserveMax,
    getReserveMax: () => reserveMax,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
    // No top-up is mining: the reserve is what it is.
    isTopUpRunning: () => false,
    isTopUpPendingFor: () => false,
    askAfterRestart: () => false,
    waitForTopUp: async () => false,
    refreshReserveMaxFromChain: async () => reserveMax,
    getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }),
    closeSessionWhenIdle: async () => {},
  };
}

interface ServeOptions { buyer?: string; limiter?: SellerBuyerLimiter; freeTier?: SellerFreeTierLimiter; price?: typeof PRICE; reserveMax?: bigint; reserveEstimateOverdraftUsdc?: bigint }

/** Serves one request and returns the status the buyer is answered. */
const serve = async (body: Uint8Array, options: ServeOptions) => (await serveAndCharge(body, options)).statusCode;

/** Serves one request and returns the status the buyer is answered and what it is charged. */
async function serveAndCharge(body: Uint8Array, options: ServeOptions) {
  const payments = paymentManager(options.reserveMax ?? 1_000_000_000n);
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider(options.price ?? (options.freeTier ? { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } : PRICE))],
    sellerPaymentManager: payments as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit: () => false,
    sellerBuyerLimiter: options.limiter ?? null,
    ...(options.freeTier ? { sellerFreeTierLimiter: options.freeTier } : {}),
    ...(options.reserveEstimateOverdraftUsdc !== undefined ? { reserveEstimateOverdraftUsdc: options.reserveEstimateOverdraftUsdc } : {}),
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const { mux } = handler.handleConnection(conn as any, options.buyer ?? BUYER, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({ requestId: 'req-1', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body }),
  });
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((message) => message.type === MessageType.HttpResponse)!;
  return { statusCode: decodeHttpResponse(frame.payload).statusCode, charged: payments.getCumulativeSpend() };
}

/** A limiter that has already counted one small request from the buyer. */
function limiter(): SellerBuyerLimiter {
  const limiter = new SellerBuyerLimiter({ maxTokensPerBuyer: LIMIT_TOKENS, windowMinutes: 60 }, () => null);
  const admission = limiter.admit(BUYER, 'p', 100, 'test-model');
  if (admission.admitted) admission.reservation.finish(100);
  return limiter;
}

const SCREENSHOT_PARTS: Array<[string, Record<string, unknown>]> = [
  ['an OpenAI Chat image', { type: 'image_url', image_url: { url: `data:image/png;base64,${SCREENSHOT}` } }],
  ['a Responses image', { type: 'input_image', image_url: `data:image/png;base64,${SCREENSHOT}` }],
  ['an Anthropic image', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SCREENSHOT } }],
];

/** Images inside a tool's result: content the model sees as an image, so the flat allowance applies. */
const TOOL_RESULT_IMAGES: Array<[string, Uint8Array]> = [
  ['an Anthropic tool result', encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'screenshot', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: SCREENSHOT } }] }] },
  ] }))],
  ['a Responses tool output', encoder.encode(JSON.stringify({ model: 'test-model', max_output_tokens: 1_000, input: [
    { type: 'function_call', call_id: 'c1', name: 'screenshot', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: `data:image/png;base64,${SCREENSHOT}` }] },
  ] }))],
];

/** Text the model reads, in objects shaped like an image but outside a content part: it counts in full. */
const LONG_TEXT_VALUE = 'seed '.repeat(400_000);
const IMAGE_SHAPED_TEXT: Array<[string, Uint8Array]> = [
  ['a tool call input', encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [
    { role: 'user', content: 'Describe it.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'describe', input: { type: 'image', source: { type: 'base64', data: LONG_TEXT_VALUE } } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] },
  ] }))],
  ['a tool schema', encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [{ role: 'user', content: 'Hi.' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { img: { type: 'image_url', image_url: { url: 'x' }, description: LONG_TEXT_VALUE } } } } }] }))],
  ['a message field outside its content', encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [
    { role: 'user', content: 'Hi.', metadata: { type: 'input_image', image_url: LONG_TEXT_VALUE } },
  ] }))],
];

/** Text in an image's own part, beside or around the image: translated for another API, it can reach the model as text. */
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const PNG_SOURCE = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' };
const TEXT_IN_IMAGE_PARTS: Array<[string, Record<string, unknown>]> = [
  ['the text of an OpenAI Chat image', { type: 'image_url', image_url: { url: PNG }, text: LONG_TEXT_VALUE }],
  ['the text of a Responses image', { type: 'input_image', image_url: PNG, text: LONG_TEXT_VALUE }],
  ['the text of an Anthropic image', { type: 'image', source: PNG_SOURCE, text: LONG_TEXT_VALUE }],
  ['another field of an OpenAI Chat image', { type: 'image_url', image_url: { url: PNG }, note: LONG_TEXT_VALUE }],
  ['the source of an OpenAI Chat image', { type: 'image_url', image_url: { url: PNG }, source: LONG_TEXT_VALUE }],
  ['the image URL of an Anthropic image', { type: 'image', source: PNG_SOURCE, image_url: LONG_TEXT_VALUE }],
  ['a field beside an OpenAI Chat image URL', { type: 'image_url', image_url: { url: PNG, note: LONG_TEXT_VALUE } }],
  ['a field beside Anthropic image data', { type: 'image', source: { ...PNG_SOURCE, note: LONG_TEXT_VALUE } }],
  ['a list in place of a Responses image URL', { type: 'input_image', file_id: 'file-1', image_url: [LONG_TEXT_VALUE] }],
];

/** Attachments whose tokens grow with their length: they keep counting by their bytes. */
const LONG_ATTACHMENT_PARTS: Array<[string, Record<string, unknown>]> = [
  ['an OpenAI Chat file', { type: 'file', file: { file_data: `data:application/pdf;base64,${SCREENSHOT}`, filename: 'report.pdf' } }],
  ['OpenAI Chat audio', { type: 'input_audio', input_audio: { data: SCREENSHOT, format: 'wav' } }],
  ['a Responses file', { type: 'input_file', file_data: `data:application/pdf;base64,${SCREENSHOT}`, filename: 'report.pdf' }],
  ['an Anthropic document', { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: SCREENSHOT } }],
];

describe('seller pre-request size estimate', () => {
  describe('buyer limits', () => {
    it.each(SCREENSHOT_PARTS)('admits a short chat with %s, counting the image as an attachment, not its base64 bytes', async (_shape, part) => {
      expect(await serve(withScreenshot(part), { limiter: limiter() })).toBe(200);
    });

    it('still refuses a text prompt over the limit', async () => {
      expect(await serve(LONG_TEXT, { limiter: limiter() })).toBe(429);
    });

    it.each(UNEVEN_PROMPTS)('counts a long prompt of %s in full', async (_kind, body) => {
      expect(await serve(body, { limiter: limiter() })).toBe(429);
    });

    it.each(LONG_ATTACHMENT_PARTS)('still counts %s by its size', async (_shape, part) => {
      expect(await serve(withScreenshot(part), { limiter: limiter() })).toBe(429);
    });

    it.each(TOOL_RESULT_IMAGES)('admits an image in %s as an attachment', async (_shape, body) => {
      expect(await serve(body, { limiter: limiter() })).toBe(200);
    });

    it.each(IMAGE_SHAPED_TEXT)('counts image-shaped text in %s in full', async (_shape, body) => {
      expect(await serve(body, { limiter: limiter() })).toBe(429);
    });

    it.each(TEXT_IN_IMAGE_PARTS)('counts %s in full', async (_place, part) => {
      expect(await serve(withScreenshot(part), { limiter: limiter() })).toBe(429);
    });
  });

  describe('locked reserve', () => {
    const reserve = { reserveMax: BigInt(LIMIT_TOKENS), reserveEstimateOverdraftUsdc: 0n };

    it.each(SCREENSHOT_PARTS)('serves a short chat with %s within a reserve that covers its tokens', async (_shape, part) => {
      expect(await serve(withScreenshot(part), reserve)).toBe(200);
    });

    it('still refuses a text prompt the reserve cannot cover', async () => {
      expect(await serve(LONG_TEXT, reserve)).toBe(402);
    });

    it.each(UNEVEN_PROMPTS)('counts a long prompt of %s in full', async (_kind, body) => {
      expect(await serve(body, reserve)).toBe(402);
    });

    it.each(LONG_ATTACHMENT_PARTS)('still refuses %s the reserve cannot cover', async (_shape, part) => {
      expect(await serve(withScreenshot(part), reserve)).toBe(402);
    });

    it.each(TOOL_RESULT_IMAGES)('serves an image in %s within the reserve', async (_shape, body) => {
      expect(await serve(body, reserve)).toBe(200);
    });

    it.each(IMAGE_SHAPED_TEXT)('refuses image-shaped text in %s the reserve cannot cover', async (_shape, body) => {
      expect(await serve(body, reserve)).toBe(402);
    });

    it.each(TEXT_IN_IMAGE_PARTS)('counts %s in full', async (_place, part) => {
      expect(await serve(withScreenshot(part), reserve)).toBe(402);
    });
  });

  describe("a new buyer's free requests", () => {
    const freeTier = () => new SellerFreeTierLimiter({ maxRequestsPerAddress: 10, newBuyerMaxInputTokens: LIMIT_TOKENS });

    it('serves a short prompt', async () => {
      expect(await serve(chat('Hi.'), { freeTier: freeTier() })).toBe(200);
    });

    it.each(SCREENSHOT_PARTS)('serves a short chat with %s, counting the image as an attachment', async (_shape, part) => {
      expect(await serve(withScreenshot(part), { freeTier: freeTier() })).toBe(200);
    });

    it.each(LONG_ATTACHMENT_PARTS)('still counts %s by its size', async (_shape, part) => {
      expect(await serve(withScreenshot(part), { freeTier: freeTier() })).toBe(403);
    });

    it.each([['prose', LONG_TEXT] as [string, Uint8Array], ...UNEVEN_PROMPTS])('counts a long prompt of %s in full', async (_kind, body) => {
      expect(await serve(body, { freeTier: freeTier() })).toBe(403);
    });

    it.each(TEXT_IN_IMAGE_PARTS)('counts %s in full', async (_place, part) => {
      expect(await serve(withScreenshot(part), { freeTier: freeTier() })).toBe(403);
    });
  });

  describe("a new buyer's free allowance on a priced service", () => {
    const allowance = () => ({
      price: PRICE,
      freeTier: new SellerFreeTierLimiter({ services: { 'test-model': { maxRequestsPerAddress: 10, newBuyerMaxInputTokens: LIMIT_TOKENS } } }),
    });

    it.each(SCREENSHOT_PARTS)('covers a short chat with %s', async (_shape, part) => {
      expect(await serveAndCharge(withScreenshot(part), allowance())).toEqual({ statusCode: 200, charged: 0n });
    });

    it.each(TEXT_IN_IMAGE_PARTS)('does not cover %s over its input limit', async (_place, part) => {
      expect(await serveAndCharge(withScreenshot(part), allowance())).toEqual({ statusCode: 200, charged: 1_304n });
    });
  });

  describe('a conversation another buyer sent in several smaller requests', () => {
    const turn = (content: string, i: number) => ({ role: i % 2 ? 'assistant' : 'user', content });
    const opening = ['Hi.', 'Hello.', 'Tell me about spring.'].map(turn);
    const turns = Array.from({ length: 16 }, (_, i) => turn('春'.repeat(8_100) + i, i + 1));
    const request = (messages: unknown[]) => encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [...opening, ...messages] }));
    /** About 97 KB and 32,500 tokens each. */
    const parts = [0, 4, 8, 12].map((i) => request(turns.slice(i, i + 4)));
    const combined = request(turns);
    const program = { maxRequestsPerAddress: 10, movedConversations: 'refuse' } as const;

    it('is refused on a free service, and its first sender still served', async () => {
      const freeTier = new SellerFreeTierLimiter(program);
      for (const part of parts) expect(await serve(part, { freeTier })).toBe(200);
      expect(await serve(combined, { freeTier, buyer: OTHER_BUYER })).toBe(403);
      expect(await serve(combined, { freeTier })).toBe(200);
    });

    it('is charged on a priced service with a free allowance, and its first sender still covered', async () => {
      const options = { price: PRICE, freeTier: new SellerFreeTierLimiter({ services: { 'test-model': program } }) };
      for (const part of parts) expect(await serveAndCharge(part, options)).toEqual({ statusCode: 200, charged: 0n });
      expect(await serveAndCharge(combined, { ...options, buyer: OTHER_BUYER })).toEqual({ statusCode: 200, charged: 1_304n });
      expect(await serveAndCharge(combined, options)).toEqual({ statusCode: 200, charged: 0n });
    });
  });

  describe('a conversation with images moved from another buyer', () => {
    /** Nine turns with an image each: about 42,000 tokens of tracked messages by their size, 12,000 as attachments. */
    const history = encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: Array.from({ length: 9 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${SCREENSHOT.slice(i * 28_000, (i + 1) * 28_000)}` } }],
    })) }));
    const program = { maxRequestsPerAddress: 10, movedConversations: 'refuse' } as const;

    it('is refused on a free service', async () => {
      const freeTier = new SellerFreeTierLimiter(program);
      expect(await serve(history, { freeTier })).toBe(200);
      expect(await serve(history, { freeTier })).toBe(200);
      expect(await serve(history, { freeTier, buyer: OTHER_BUYER })).toBe(403);
    });

    it('is charged on a priced service with a free allowance', async () => {
      const options = { price: PRICE, freeTier: new SellerFreeTierLimiter({ services: { 'test-model': program } }) };
      expect(await serveAndCharge(history, options)).toEqual({ statusCode: 200, charged: 0n });
      expect(await serveAndCharge(history, { ...options, buyer: OTHER_BUYER })).toEqual({ statusCode: 200, charged: 1_304n });
    });

    it("counts its images as attachments for a new buyer's input limit", async () => {
      const freeTier = new SellerFreeTierLimiter({ ...program, newBuyerMaxInputTokens: 20_000 });
      expect(await serve(history, { freeTier })).toBe(200);
      expect(await serve(history, { freeTier, buyer: OTHER_BUYER })).toBe(403);
    });
  });
});
