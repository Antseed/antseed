import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, type NeedAuthPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';
import type { ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { announcedServicePricing, computeUsageCostUsdc } from '../src/payments/pricing.js';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import { decodeHttpResponse, decodeHttpResponseChunk, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler, assertColonyPoolsPricedFlat } from '../src/seller-request-handler.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { MessageType } from '../src/types/protocol.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const SELLER = identityFromPrivateKeyHex('11'.repeat(32));
const SERVICE = 'test-model';
const REQUEST_BODY = encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: 1_000, stream: true, messages: [{ role: 'user', content: 'Hi' }] }));
const DEPOSIT = 10_000_000n;
const RESERVE = 1_000_000n;

/** $1/M input and output, $0.50/M cache hits, $2/M cache writes. */
const WRITES: ServiceTokenPricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 2 };
/** Twice the input price and four times the output price above 200,000 input tokens. */
const TIERED: ServiceTokenPricing = {
  inputUsdPerMillion: 1, outputUsdPerMillion: 1,
  contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }],
};
const FLAT: ServiceTokenPricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };

/** An Anthropic stream: the input is reported when it starts, the output when it ends. */
function anthropicStream(input: Record<string, number>, outputTokens: number): string[] {
  const event = (data: Record<string, unknown>) => `event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`;
  return [
    event({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: SERVICE, content: [], usage: { ...input, output_tokens: 1 } } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } }),
    event({ type: 'message_stop' }),
  ];
}

function provider(pricing: ServiceTokenPricing, events: string[]): Provider {
  return {
    name: 'p',
    services: [SERVICE],
    pricing: { defaults: FLAT, services: { [SERVICE]: pricing } },
    maxConcurrency: 1,
    handleRequest: vi.fn(),
    handleRequestStream: vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      const headers = { 'content-type': 'text/event-stream' };
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
      for (const event of events) callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(event), done: false });
      callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(events.join('')) };
    }),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** Serves one streamed request through the real seller handler to a buyer with these capabilities. */
async function serve(p: Provider, capabilities: string[], channelId = '0x' + 'ab'.repeat(32)) {
  let spent = 0n;
  const paymentSteps = vi.fn();
  const manager = {
    hasSession: () => { paymentSteps(); return true; },
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: channelId, authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  const handler = new SellerRequestHandler({
    identity: SELLER, providers: [p], sellerPaymentManager: manager as never, sessionTracker: null, channelsClient: {} as never, announcer: null, emit: () => false,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: (capability: string) => capabilities.includes(capability) };
  const sendNeedAuth = vi.fn();
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), { sendNeedAuth, sendPaymentRequired: vi.fn() } as never, new VerificationMux(conn as never));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({ requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, body: REQUEST_BODY }),
  });
  const frames = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message);
  const response = decodeHttpResponse(frames.find((message) => message.type === MessageType.HttpResponse)!.payload);
  const chunks = frames.filter((message) => message.type === MessageType.HttpResponseChunk).map((message) => decodeHttpResponseChunk(message.payload).data);
  return {
    // What the buyer receives, whole.
    response: { ...response, body: Buffer.concat([response.body, ...chunks]) },
    spent,
    needAuth: sendNeedAuth.mock.calls[0]?.[0] as NeedAuthPayload | undefined,
    paymentSteps: paymentSteps.mock.calls.length,
  };
}

describe('cache-write prices and context tiers between a seller and a buyer', () => {
  let tempDir: string;
  let store: ChannelStore;
  let buyer: BuyerPaymentManager;
  let mux: PaymentMux;
  let channelId: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'token-pricing-ext-'));
    store = new ChannelStore(tempDir);
    const identity = identityFromPrivateKeyHex(Wallet.createRandom().privateKey.slice(2));
    buyer = new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress: '0x' + 'cc'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: RESERVE,
      maxReserveAmountUsdc: RESERVE,
      dataDir: tempDir,
    }, store);
    mux = { sendSpendingAuth: (_payload: SpendingAuthPayload) => {} } as unknown as PaymentMux;
    vi.spyOn(buyer, 'getBalance').mockResolvedValue({ available: DEPOSIT - RESERVE, reserved: RESERVE });
    buyer.setChannelDepositReader(async () => RESERVE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** The buyer receives the seller's answer, prices it itself, then judges the seller's bill for it. */
  async function settle(pricing: ServiceTokenPricing, served: Awaited<ReturnType<typeof serve>>): Promise<{ owed: bigint; signed: bigint }> {
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
    const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
    buyer.beginPaidRequest(SELLER.peerId);
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE, 'req-1', REQUEST_BODY);
    buyer.endPaidRequest(SELLER.peerId, 'req-1');
    await buyer.handleNeedAuth(SELLER.peerId, { ...served.needAuth!, channelId, requestId: 'req-1' }, mux);
    expect(buyer.getSessionPricing(SELLER.peerId, SERVICE)).toEqual(pricing);
    return { owed: deliver.mock.calls[0]![2].costUsdc, signed: buyer.getVerifiedCost(SELLER.peerId) };
  }

  async function openChannel(pricing: ServiceTokenPricing): Promise<void> {
    channelId = await buyer.authorizeSpending(SELLER.peerId, mux, 10_000n, RESERVE, pricing);
    await buyer.handleAuthAck(SELLER.peerId, { channelId });
  }

  const cases: Array<[string, ServiceTokenPricing, Record<string, number>, number, bigint]> = [
    // 100 fresh × $1 + 50 hits × $0.50 + 30 writes × $2 + 10 out × $1.
    ['a streamed cache write at the cache-write price', WRITES, { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 }, 10, 195n],
    // Only writes: at the input price, or not counted at all, this would be 1,010 or 10.
    ['an input that is all cache writes', WRITES, { input_tokens: 0, cache_creation_input_tokens: 1_000 }, 10, 2_010n],
    // 200,001 in all: every token at the tier.
    ['a long request at its context tier', TIERED, { input_tokens: 150_000, cache_creation_input_tokens: 50_001 }, 1_000, 404_002n],
    ['a request at the threshold at the base price', TIERED, { input_tokens: 200_000 }, 1_000, 201_000n],
  ];
  for (const [name, pricing, input, output, cost] of cases) {
    it(`bills ${name}, and the buyer prices and signs the same`, async () => {
      await openChannel(pricing);
      const served = await serve(provider(pricing, anthropicStream(input, output)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
      expect(served.spent).toBe(cost);
      expect(served.needAuth?.lastRequestCost).toBe(String(cost));
      expect(await settle(pricing, served)).toEqual({ owed: cost, signed: cost });
    });
  }

  it('counts a linked image when it bounds what a cancelled request may still be billed', async () => {
    // The link is a few bytes, the image itself over a thousand tokens: enough for the tier.
    const pricing: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }] };
    await openChannel(pricing);
    const body = encoder.encode(JSON.stringify({
      model: SERVICE, max_tokens: 1_000, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/seed.png' } }] }],
    }));
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
    const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
    const request = { requestId: 'req-1', method: 'POST', path: '/v1/chat/completions', headers: {}, body };
    negotiator.estimateCostFromPartialResponse({ peerId: SELLER.peerId } as never, request, { requestId: 'req-1', statusCode: 200, headers: {}, body: new Uint8Array(0) }, SERVICE);
    const { costUsdc } = deliver.mock.calls[0]![2];
    // 1,290 or more input tokens at $2 and 1,000 output tokens at $4.
    expect(costUsdc).toBeGreaterThanOrEqual(6_580n);
    expect(costUsdc).toBeLessThan(7_000n);
  });

  it('keeps the counts an older buyer reads in the bill, with the cache writes beside them', async () => {
    const { needAuth } = await serve(provider(FLAT, anthropicStream({ input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 }, 10)), []);
    expect(needAuth).toMatchObject({ inputTokens: '180', freshInputTokens: '130', cachedInputTokens: '50', cacheWriteInputTokens: '30', outputTokens: '10' });
    // The older buyer prices what it knows, and a flat price comes out the same.
    const { cacheWriteInputTokens: _unknown, ...known } = needAuth!;
    expect(computeUsageCostUsdc({ inputTokens: BigInt(known.inputTokens!), cachedInputTokens: BigInt(known.cachedInputTokens!), outputTokens: BigInt(known.outputTokens!) }, FLAT))
      .toBe(BigInt(known.lastRequestCost!));
  });

  it('bills a price its metadata cannot carry exactly at the price buyers read there', async () => {
    const configured: ServiceTokenPricing = { inputUsdPerMillion: 12.3456784, outputUsdPerMillion: 1 };
    const { spent } = await serve(provider(configured, anthropicStream({ input_tokens: 2_000_000 }, 10)), []);
    // As configured it would be 24,691,367.
    expect(spent).toBe(24_691_366n);
    expect(spent).toBe(computeUsageCostUsdc({ inputTokens: 2_000_000, cachedInputTokens: 0, outputTokens: 10 }, announcedServicePricing(configured)));
  });

  it('accepts the bill of an older seller, which names no cache writes', async () => {
    await openChannel(FLAT);
    const served = await serve(provider(FLAT, anthropicStream({ input_tokens: 100, cache_creation_input_tokens: 30 }, 10)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    delete served.needAuth!.cacheWriteInputTokens;
    expect(await settle(FLAT, served)).toEqual({ owed: 140n, signed: 140n });
  });

  for (const [name, pricing] of [['cache-write prices', WRITES], ['context tiers', TIERED]] as const) {
    it(`refuses an older buyer a service with ${name} before any work or payment`, async () => {
      const p = provider(pricing, anthropicStream({ input_tokens: 1 }, 1));
      const { response, paymentSteps, spent } = await serve(p, []);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(Buffer.from(response.body).toString()).error.code).toBe('pricing_upgrade_required');
      expect(p.handleRequestStream).not.toHaveBeenCalled();
      expect(paymentSteps).toBe(0);
      expect(spent).toBe(0n);
    });
  }

  it('serves an older buyer a flat-priced service', async () => {
    const { response, spent } = await serve(provider(FLAT, anthropicStream({ input_tokens: 100 }, 10)), []);
    expect(response.statusCode).toBe(200);
    expect(spent).toBe(110n);
  });
});

describe('colony pools and extended prices', () => {
  const pool = (pricing: ServiceTokenPricing): Provider => ({ ...provider(pricing, []), name: 'pool', services: [], peerCapabilities: [WORKER_E2E_CAPABILITY] });

  it('refuses a pool with a cache-write price or context tiers, though no worker serves the service yet', () => {
    expect(() => assertColonyPoolsPricedFlat([pool(WRITES)])).toThrow(/colony pool "pool" can't sell "test-model"/);
    expect(() => assertColonyPoolsPricedFlat([pool(TIERED)])).toThrow(/context tiers/);
  });

  it('allows a flat-priced pool, and extended prices on other providers', () => {
    expect(() => assertColonyPoolsPricedFlat([pool(FLAT), provider(WRITES, [])])).not.toThrow();
  });
});
