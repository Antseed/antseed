import { afterEach, describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { estimateMaxTokenCostUsdc } from '../src/payments/pricing.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, MessageType } from '../src/types/protocol.js';
import type { Provider, ProviderTokenPricingUsdPerMillion } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const BUYER = '22'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);

/** $1/M input and output, $0.5/M cache reads, $2/M cache writes: N tokens price to N, N/2 and 2N base units. */
const WRITES: ProviderTokenPricingUsdPerMillion = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 2 };
/** Every token at $2/M input and $4/M output once the total input is above 200K. */
const TIERED: ProviderTokenPricingUsdPerMillion = {
  inputUsdPerMillion: 1,
  outputUsdPerMillion: 1,
  contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }],
};

function anthropicAnswer(usage: Record<string, number>) {
  return { id: 'msg_1', type: 'message', role: 'assistant', model: 'test-model', content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', usage };
}

function provider(pricing: ProviderTokenPricingUsdPerMillion, answer: unknown): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'test-model': pricing } },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answer)),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

function paymentManager() {
  let spent = 0n;
  const manager = {
    hasSession: () => true,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: CHANNEL, authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  return { manager, spent: () => spent };
}

function handlerFor(p: Provider, manager: unknown): SellerRequestHandler {
  return new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [p],
    sellerPaymentManager: manager as never,
    sessionTracker: null,
    channelsClient: {} as never,
    announcer: null,
    emit: () => false,
  });
}

async function serve(p: Provider, body: Record<string, unknown> = { model: 'test-model', messages: [{ role: 'user', content: 'Hi' }] }, times = 1) {
  const { manager, spent } = paymentManager();
  const handler = handlerFor(p, manager);
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1) };
  const sendNeedAuth = vi.fn();
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
  for (let n = 1; n <= times; n++) {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: n,
      payload: encodeHttpRequest({ requestId: `req-${n}`, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) }),
    });
  }
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((message) => message.type === MessageType.HttpResponse)!;
  const response = decodeHttpResponse(frame.payload);
  return {
    status: response.statusCode,
    body: JSON.parse(new TextDecoder().decode(response.body)) as Record<string, any>,
    spent: spent(),
    needAuth: sendNeedAuth.mock.calls[0]?.[0] as Record<string, unknown> | undefined,
    needAuths: sendNeedAuth.mock.calls.length,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('seller billing with cache-write prices and context tiers', () => {
  it('bills cache writes at the cache-write price and keeps the legacy fresh count on the NeedAuth wire', async () => {
    const usage = { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 10 };
    const { spent, needAuth, body } = await serve(provider(WRITES, anthropicAnswer(usage)));
    // 100 fresh × 1 + 50 reads × 0.5 + 30 writes × 2 + 10 output × 1 = 195 base units.
    expect(spent).toBe(195n);
    expect(needAuth).toMatchObject({
      lastRequestCost: '195',
      inputTokens: '180',
      cachedInputTokens: '50',
      // Writes included, as old buyers read it; the split rides alongside.
      freshInputTokens: '130',
      cacheWriteInputTokens: '30',
      outputTokens: '10',
    });
    expect(body.usage.estimated_cost).toBe(195 / 1e6);
  });

  it('leaves cacheWriteInputTokens out of a NeedAuth without cache writes', async () => {
    const { needAuth, spent } = await serve(provider(WRITES, anthropicAnswer({ input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 10 })));
    expect(spent).toBe(135n);
    expect(needAuth).toMatchObject({ freshInputTokens: '100', cachedInputTokens: '50', inputTokens: '150' });
    expect(needAuth).not.toHaveProperty('cacheWriteInputTokens');
  });

  it('prices every token of a request above a tier threshold at the tier', async () => {
    const { spent, needAuth } = await serve(provider(TIERED, anthropicAnswer({ input_tokens: 150_000, cache_creation_input_tokens: 50_001, output_tokens: 1_000 })));
    // T = 200,001 > 200,000: 200,001 × 2 + 1,000 × 4.
    expect(spent).toBe(404_002n);
    expect(needAuth).toMatchObject({ lastRequestCost: '404002', freshInputTokens: '200001', cacheWriteInputTokens: '50001' });
  });

  it('prices a request at the threshold at the base level', async () => {
    const { spent } = await serve(provider(TIERED, anthropicAnswer({ input_tokens: 200_000, output_tokens: 1_000 })));
    expect(spent).toBe(201_000n);
  });

  it('bills 0, sends the NeedAuth and logs once when the pricing cannot price a served request', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A cached price positive but below half a µUSD per million can't be priced
    // exactly. The pre-check's upper bound never reads the cached price, so the
    // request is served, and exact billing is what meets it.
    const unpriceable = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 1e-9 };
    const p = provider(unpriceable, anthropicAnswer({ input_tokens: 100, cache_read_input_tokens: 5, output_tokens: 10 }));
    const first = await serve(p, undefined, 2);
    expect(first.status).toBe(200);
    expect(first.spent).toBe(0n);
    expect(first.needAuth).toMatchObject({ lastRequestCost: '0', inputTokens: '105' });
    expect(first.needAuths).toBe(2);
    expect(first.body.usage).not.toHaveProperty('estimated_cost');
    expect(errors.mock.calls.filter(([line]) => String(line).includes('cannot price'))).toHaveLength(1);
  });

  it('refuses before payment with billing_tier_unmatched when the pre-check cannot price the request', async () => {
    const p = provider({ inputUsdPerMillion: 1e-9, outputUsdPerMillion: 1 }, anthropicAnswer({ input_tokens: 1, output_tokens: 1 }));
    const { status, body, spent } = await serve(p, { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });
    expect(status).toBe(503);
    expect(body.error.code).toBe('billing_tier_unmatched');
    expect(spent).toBe(0n);
    expect(p.handleRequest).not.toHaveBeenCalled();
  });

  it('pre-checks a request at the worst level: the highest input or cache-write price and the highest output price', () => {
    const pricing: ProviderTokenPricingUsdPerMillion = {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
      cacheWriteUsdPerMillion: 4,
      contextTiers: [{ aboveInputTokens: 1_000_000, inputUsdPerMillion: 3, outputUsdPerMillion: 5 }],
    };
    const handler = handlerFor(provider(pricing, {}), null);
    const request: SerializedHttpRequest = {
      requestId: 'r', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 1_000, messages: [{ role: 'user', content: 'A short prompt.' }] })),
    };
    const estimate = (handler as any)._estimateMaxTokenRequestCostUsdc(request, pricing) as { cost: bigint; inputTokens: number; maxOutputTokens: number };
    expect(estimate.maxOutputTokens).toBe(1_000);
    // A small prompt never reaches the tier, yet the bound prices it there: every
    // input token at 4 (the cache-write price) and every output token at 5.
    expect(estimate.cost).toBe(BigInt(estimate.inputTokens * 4 + 1_000 * 5));
    expect(estimate.cost).toBe(estimateMaxTokenCostUsdc(estimate.inputTokens, 1_000, pricing));
  });
});
