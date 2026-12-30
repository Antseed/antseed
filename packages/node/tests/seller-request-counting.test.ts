import { estimatePromptTokensForChecks } from '@antseed/buyer-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as nodePkg from '../src/index.js';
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
import { paymentManager } from './helpers/paid-seller.js';

// Counts how often a request's prompt is counted; the count itself is the real one.
vi.mock('@antseed/buyer-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@antseed/buyer-core')>();
  return { ...actual, estimatePromptTokensForChecks: vi.fn(actual.estimatePromptTokensForChecks) };
});

const encoder = new TextEncoder();
const BUYER = '22'.repeat(20);
const LARGE_THRESHOLD_BYTES = 1_000_000;

function provider(price = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: price },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

async function serveAndCountLargeDecodes(
  body: Uint8Array,
  options: {
    freeTier?: SellerFreeTierLimiter;
    limiter?: SellerBuyerLimiter;
    price?: { inputUsdPerMillion: number; outputUsdPerMillion: number };
    /** The buyer has an open channel, on which it has paid nothing yet or for one answer. */
    channel?: 'unpaid' | 'paid';
    contentType?: string;
  } = {},
): Promise<{ statusCode: number; largeDecodes: number }> {
  const channel = paymentManager(true).manager;
  if (options.channel === 'paid') channel.recordSpend('', 1n);
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider(options.price)],
    sellerPaymentManager: (options.channel ? channel : {
      hasSession: () => false,
      getChannelByPeer: () => null,
      getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }),
    }) as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit: () => false,
    ...(options.limiter ? { sellerBuyerLimiter: options.limiter } : {}),
    ...(options.freeTier ? { sellerFreeTierLimiter: options.freeTier } : {}),
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false), remoteAddress: '127.0.0.1' };
  const { mux } = handler.handleConnection(
    conn as any,
    BUYER,
    { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    new VerificationMux(conn as any),
  );

  let largeDecodes = 0;
  const origDecode = TextDecoder.prototype.decode;
  const spy = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (this: TextDecoder, input?: AllowSharedBufferSource, opts?: TextDecodeOptions) {
    if (input && input.byteLength >= LARGE_THRESHOLD_BYTES) largeDecodes += 1;
    return origDecode.call(this, input, opts);
  });
  try {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': options.contentType ?? 'application/json' },
        body,
      }),
    });
  } finally {
    spy.mockRestore();
  }
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((m) => m.type === MessageType.HttpResponse)!;
  return { statusCode: decodeHttpResponse(frame.payload).statusCode, largeDecodes };
}

describe('how often a seller reads and counts a request', () => {
  const PAID = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
  const counts = () => vi.mocked(estimatePromptTokensForChecks).mock.calls.length;
  beforeEach(() => { vi.mocked(estimatePromptTokensForChecks).mockClear(); });

  it('does not decode a large body a second time when rejecting an unknown model', async () => {
    const body = encoder.encode(JSON.stringify({
      model: 'unknown-model',
      messages: [{ role: 'user', content: 'seed '.repeat(400_000) }],
    }));
    const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(body);
    expect(statusCode).toBe(400);
    // Only the initial JSON parse should decode the multi-MB buffer before rejecting an unknown model.
    expect(largeDecodes).toBeLessThanOrEqual(1);
    expect(counts()).toBe(0);
  });

  it('does not run a second full-body decode during free-tier screening', async () => {
    const body = encoder.encode(JSON.stringify({
      model: 'test-model',
      messages: [{ role: 'user', content: 'seed '.repeat(400_000) }],
    }));
    const freeTier = new SellerFreeTierLimiter({ maxRequestsPerAddress: 10, newBuyerMaxInputTokens: 50_000 });
    const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(body, { freeTier });
    expect(statusCode).toBe(403);
    // The two JSON parses, and the count, which reads the written bytes again instead of holding the parsed body.
    expect(largeDecodes).toBeLessThanOrEqual(3);
    expect(counts()).toBe(1);
  });

  it('does not count a paid request without a payment session', async () => {
    const body = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'seed '.repeat(400_000) }] }));
    const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(body, { price: PAID });
    expect(statusCode).toBe(402);
    // The two JSON parses only.
    expect(largeDecodes).toBeLessThanOrEqual(2);
    expect(counts()).toBe(0);
  });

  const limits = () => new SellerBuyerLimiter({ maxTokensPerBuyer: 10_000_000, windowMinutes: 60 }, () => null);
  const withOutputLimit = (max_tokens: number | string) => encoder.encode(JSON.stringify({
    model: 'test-model', max_tokens, messages: [{ role: 'user', content: 'seed '.repeat(400_000) }],
  }));

  it.each<[string, Parameters<typeof serveAndCountLargeDecodes>[1]]>([
    ['without a payment session', {}],
    ['on an unpaid channel', { channel: 'unpaid' }],
    ['on a paid channel', { channel: 'paid' }],
    ['under buyer limits without a payment session', { limiter: limits() }],
  ])('answers 503 to an output limit too large to price %s, and does not count it', async (_state, options) => {
    for (const limit of [1e308, '1e308']) {
      const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(withOutputLimit(limit), { price: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, ...options });
      expect(statusCode).toBe(503);
      expect(largeDecodes).toBeLessThanOrEqual(2);
    }
    expect(counts()).toBe(0);
  });

  it('does not count a paid request without a payment session for a large output limit it can price', async () => {
    expect((await serveAndCountLargeDecodes(withOutputLimit(1e17), { price: PAID })).statusCode).toBe(402);
    expect(counts()).toBe(0);
  });

  it('counts a request once for the buyer limits and its hold on an unpaid channel', async () => {
    const body = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'seed '.repeat(400_000) }] }));
    const limiter = new SellerBuyerLimiter({ maxTokensPerBuyer: 10_000_000, windowMinutes: 60 }, () => null);
    const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(body, { price: PAID, limiter, channel: 'unpaid' });
    expect(statusCode).toBe(200);
    // The two JSON parses, and the count.
    expect(largeDecodes).toBeLessThanOrEqual(3);
    expect(counts()).toBe(1);
  });

  it('counts a multipart form once for the buyer limits, a free allowance and its hold on an unpaid channel', async () => {
    const part = (name: string, value: string) => `--b0undary\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const file = `--b0undary\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n${'seed '.repeat(400_000)}\r\n`;
    const body = encoder.encode(`${part('model', 'test-model')}${file}--b0undary--\r\n`);
    const limiter = new SellerBuyerLimiter({ maxTokensPerBuyer: 10_000_000, windowMinutes: 60 }, () => null);
    const freeTier = new SellerFreeTierLimiter({ services: { 'test-model': { maxRequestsPerAddress: 10, newBuyerMaxInputTokens: 50_000 } } });
    const { statusCode, largeDecodes } = await serveAndCountLargeDecodes(body, {
      price: PAID, limiter, freeTier, channel: 'unpaid', contentType: 'multipart/form-data; boundary=b0undary',
    });
    expect(statusCode).toBe(200);
    // The form's fields are read once, and its size is counted once.
    expect(largeDecodes).toBeLessThanOrEqual(2);
  });

  it('counts a paid request once for the buyer limits and a free allowance', async () => {
    const body = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'seed '.repeat(400_000) }] }));
    const limiter = new SellerBuyerLimiter({ maxTokensPerBuyer: 10_000_000, windowMinutes: 60 }, () => null);
    const freeTier = new SellerFreeTierLimiter({ services: { 'test-model': { maxRequestsPerAddress: 10, newBuyerMaxInputTokens: 50_000 } } });
    expect((await serveAndCountLargeDecodes(body, { price: PAID, limiter, freeTier })).statusCode).toBe(402);
    expect(counts()).toBe(1);
  });

  it('keeps the previous estimateTokensFromBytesSampled export available on @antseed/node', () => {
    expect(typeof (nodePkg as Record<string, unknown>).estimateTokensFromBytesSampled).toBe('function');
  });
});
