import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, type NeedAuthPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { mergeProviderAnnouncements, type PeerMetadata, type ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { decodeNeedAuth, encodeNeedAuth } from '@antseed/protocol/payment-codec';
import { PeerAnnouncer } from '../src/discovery/announcer.js';
import { encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { hexToBytes, identityFromPrivateKeyHex, verifySignature } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { computeUsageCostUsdc } from '../src/payments/pricing.js';
import { createStreamingAdapter } from '@antseed/api-adapter';
import { billedTokenPricing, selectBillingRoute } from '@antseed/buyer-core';
import type { PeerInfo } from '../src/types/peer.js';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import { decodeHttpResponse, decodeHttpResponseChunk, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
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

/** An Anthropic stream: the input is reported when it starts, the output when it ends, with any input counts named only then. */
function anthropicStream(input: Record<string, number>, outputTokens: number, lateInput: Record<string, number> = {}): string[] {
  const event = (data: Record<string, unknown>) => `event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`;
  return [
    event({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: SERVICE, content: [], usage: { ...input, output_tokens: Math.min(1, outputTokens) } } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { ...lateInput, output_tokens: outputTokens } }),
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

async function announce(providers: Provider[]): Promise<PeerAnnouncer> {
  const announcer = new PeerAnnouncer({
    identity: SELLER, dht: { announce: async () => undefined } as never, region: 'us', reannounceIntervalMs: 60_000, signalingPort: 0,
    providers: providers.map((p) => ({ provider: p.name, services: p.services, maxConcurrency: 1 })), pricing: new Map(providers.map((p) => [p.name, p.pricing])),
  });
  await announcer.refreshMetadata();
  return announcer;
}

/** What a buyer reads of these providers: from the signed JSON the seller serves, as it goes over the wire. */
async function readByBuyers(providers: Provider[], version: number): Promise<PeerInfo> {
  const announcer = await announce(providers);
  const metadata = JSON.parse(JSON.stringify(announcer.getMetadataForVersion(version))) as PeerMetadata;
  expect(verifySignature(metadata.peerId, hexToBytes(metadata.signature), encodeMetadataForSigning(metadata))).toBe(true);
  return { peerId: metadata.peerId, metadata, providers: metadata.providers.map((p) => p.provider), ...mergeProviderAnnouncements(metadata.providers) } as unknown as PeerInfo;
}

/** The price a buyer reads for the service. */
async function priceBuyersRead(p: Provider, version = 21): Promise<ServiceTokenPricing> {
  return (await readByBuyers([p], version)).providerPricing![p.name]!.services![SERVICE]!;
}

/** Serves one streamed request through the real seller handler to a buyer with these capabilities. */
async function serve(p: Provider | Provider[], capabilities: string[], channelId = '0x' + 'ab'.repeat(32), headers: Record<string, string> = {}, announcer: PeerAnnouncer | null = null) {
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
    identity: SELLER, providers: [p].flat(), sellerPaymentManager: manager as never, sessionTracker: null, channelsClient: {} as never, announcer, emit: () => false,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: (capability: string) => capabilities.includes(capability) };
  const sendNeedAuth = vi.fn();
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), { sendNeedAuth, sendPaymentRequired: vi.fn() } as never, new VerificationMux(conn as never));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({ requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', ...headers }, body: REQUEST_BODY }),
  });
  const frames = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message);
  const response = decodeHttpResponse(frames.find((message) => message.type === MessageType.HttpResponse)!.payload);
  const chunks = frames.filter((message) => message.type === MessageType.HttpResponseChunk).map((message) => decodeHttpResponseChunk(message.payload).data);
  return {
    // What the buyer receives, whole, and the bill as it decodes it.
    response: { ...response, body: Buffer.concat([response.body, ...chunks]) },
    spent,
    needAuth: sendNeedAuth.mock.calls[0] && decodeNeedAuth(encodeNeedAuth(sendNeedAuth.mock.calls[0][0] as NeedAuthPayload)),
    paymentSteps: paymentSteps.mock.calls.length,
  };
}

/** The headers a request goes out with, through the real buyer handler. */
async function headersSent(peer: PeerInfo, request: SerializedHttpRequest): Promise<Record<string, string>> {
  let headers: Record<string, string> = {};
  const handler = new BuyerRequestHandler({}, {
    localPeerId: '22'.repeat(20) as never, negotiator: null, verificationStorage: null, verificationSampler: null, registerPaymentMux: () => {},
    getConnection: async () => ({ state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null }) as never,
    getVerificationMux: () => ({ waitForResponseAuth: () => new Promise(() => {}) }) as never,
    getMux: () => ({
      cancelProxyRequest: vi.fn(), activeRequestCount: () => 1,
      sendProxyRequest: (sent: SerializedHttpRequest, onResponse: (response: object, metadata: object) => void) => {
        headers = sent.headers;
        onResponse({ requestId: sent.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) }, { streamingStart: false });
      },
    }) as never,
  });
  await handler.sendRequest(peer, request);
  return headers;
}

async function getModels(p: Provider, path: string, capabilities: string[], announcer: PeerAnnouncer | null = null) {
  const handler = new SellerRequestHandler({
    identity: SELLER, providers: [p], sellerPaymentManager: null, sessionTracker: null, channelsClient: null, announcer, emit: () => false,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: (capability: string) => capabilities.includes(capability) };
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), {} as never, new VerificationMux(conn as never));
  await mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ requestId: 'req-1', method: 'GET', path, headers: {}, body: new Uint8Array(0) }) });
  return decodeHttpResponse(decodeFrame(conn.send.mock.calls[0]![0])!.message.payload);
}

describe('cache-write prices and context tiers between a seller and a buyer', () => {
  let tempDir: string;
  let store: ChannelStore;
  let buyer: BuyerPaymentManager;
  let mux: PaymentMux;
  let channelId: string;
  let sent: SpendingAuthPayload[];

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
    sent = [];
    mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;
    vi.spyOn(buyer, 'getBalance').mockResolvedValue({ available: DEPOSIT - RESERVE, reserved: RESERVE });
    buyer.setChannelDepositReader(async () => RESERVE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** The buyer receives the seller's answer, prices it itself, then judges the seller's bill for it. */
  async function settle(pricing: ServiceTokenPricing, served: Awaited<ReturnType<typeof serve>>): Promise<{ owed: bigint; verified: bigint; signed: bigint }> {
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
    const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
    buyer.beginPaidRequest(SELLER.peerId);
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE, 'req-1', REQUEST_BODY);
    buyer.endPaidRequest(SELLER.peerId, 'req-1');
    await buyer.handleNeedAuth(SELLER.peerId, { ...served.needAuth!, channelId, requestId: 'req-1' }, mux);
    expect(buyer.getSessionPricing(SELLER.peerId, SERVICE)).toEqual(pricing);
    return { owed: deliver.mock.calls[0]![2].costUsdc, verified: buyer.getVerifiedCost(SELLER.peerId), signed: BigInt(sent.at(-1)!.cumulativeAmount) };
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
      // The cost the answer itself shows, in USD.
      const shown = [...served.response.body.toString().matchAll(/"estimated_cost":([^,}]+)/g)].at(-1)![1];
      expect(Math.round(Number(shown) * 1_000_000)).toBe(Number(cost));
      expect(await settle(pricing, served)).toEqual({ owed: cost, verified: cost, signed: cost });
    });
  }

  it('counts a split Messages stream whole at its context tier, in the bill, the buyer\'s check and the translation, and a flat price as every buyer reads it', async () => {
    // 100 + 50 when it starts and 30 writes when it ends: only the whole 180 reach the tier.
    const events = anthropicStream({ input_tokens: 100, cache_read_input_tokens: 50 }, 10, { cache_creation_input_tokens: 30 });
    const tiered: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 160, inputUsdPerMillion: 2, outputUsdPerMillion: 4, cacheWriteUsdPerMillion: 3 }] };
    await openChannel(tiered);
    const served = await serve(provider(tiered, events), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    // (100 fresh + 50 hits) × $2 + 30 writes × $3 + 10 out × $4.
    expect(served.spent).toBe(430n);
    expect(await settle(tiered, served)).toEqual({ owed: 430n, verified: 430n, signed: 430n });
    expect([...served.response.body.toString().matchAll(/"estimated_cost":([^,}]+)/g)].at(-1)![1]).toBe('0.00043');

    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-chat-completions' })!;
    adapter.adaptStart({ ...served.response, body: new Uint8Array(0) });
    const translated = Buffer.concat(adapter.adaptChunk({ requestId: 'req-1', data: served.response.body, done: true }).map((chunk) => chunk.data)).toString();
    expect(JSON.parse(translated.split('\n').filter((line) => line.includes('"usage":{')).at(-1)!.slice(6)).usage)
      .toMatchObject({ prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 } });

    // At a flat price an older buyer counts 150, so that stays the bill.
    for (const capabilities of [[], [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1]]) {
      expect((await serve(provider(FLAT, events), capabilities)).spent).toBe(160n);
    }
  });

  for (const [name, url] of [['as a link', 'https://example.com/seed.png'], ['inline', `data:image/png;base64,${'A'.repeat(400_000)}`]] as const) {
    it(`counts an image sent ${name} as an image when it bounds what a cancelled request may still be billed`, async () => {
      // Over a thousand tokens, enough for the first tier, however few or many bytes it is sent as.
      const pricing: ServiceTokenPricing = { ...FLAT, contextTiers: [
        { aboveInputTokens: 1_000, inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
        { aboveInputTokens: 50_000, inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
      ] };
      await openChannel(pricing);
      const body = encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: 1_000, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }));
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
      const request = { requestId: 'req-1', method: 'POST', path: '/v1/chat/completions', headers: {}, body };
      buyer.beginPaidRequest(SELLER.peerId);
      negotiator.estimateCostFromPartialResponse({ peerId: SELLER.peerId } as never, request, { requestId: 'req-1', statusCode: 200, headers: {}, body: new Uint8Array(0) }, SERVICE);
      buyer.endPaidRequest(SELLER.peerId, 'req-1');
      await buyer.handleNeedAuth(SELLER.peerId, { channelId, requestId: 'req-1', lastRequestCost: '900000', requiredCumulativeAmount: '900000', currentAcceptedCumulative: '0', deposit: String(RESERVE) }, mux);
      // Twice the 1,290 or more input tokens at $2 and 1,000 output tokens at $4, with the 1.4 a claim may exceed an estimate by.
      const verified = buyer.getVerifiedCost(SELLER.peerId);
      expect(verified).toBeGreaterThanOrEqual(9_160n);
      expect(verified).toBeLessThan(20_000n);
    });
  }

  it('bills half a base unit up, and the buyer prices and signs the same', async () => {
    // Exactly 984.5 base units, which is 984.4999999999999 after a round trip through USD.
    const pricing: ServiceTokenPricing = { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5, cacheWriteUsdPerMillion: 0.75 };
    await openChannel(pricing);
    const served = await serve(provider(pricing, anthropicStream({ input_tokens: 5, cache_creation_input_tokens: 1_302 }, 2)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    expect(served.spent).toBe(985n);
    expect(await settle(pricing, served)).toEqual({ owed: 985n, verified: 985n, signed: 985n });
  });

  it('bills a request that names a provider without the model at the price the buyer checks, of the provider that serves it', async () => {
    const tiered: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] };
    const events = anthropicStream({ input_tokens: 2_000 }, 100);
    const providers: Provider[] = [
      { ...provider(FLAT, events), name: 'a', services: ['other-model'], pricing: { defaults: FLAT } },
      { ...provider(tiered, events), name: 'b' },
      { ...provider(FLAT, events), name: 'c' },
    ];
    const peer = { peerId: SELLER.peerId, providers: ['a', 'b', 'c'], providerPricing: Object.fromEntries(providers.map((p) => [p.name, p.pricing])) } as unknown as PeerInfo;
    const request: SerializedHttpRequest = { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-antseed-provider': 'a' }, body: REQUEST_BODY };
    const checked = billedTokenPricing(peer, request)!;
    expect(checked).toEqual(tiered);
    await openChannel(checked);
    const named = selectBillingRoute(peer, request, SERVICE)!.provider;
    // Named by the buyer or, as an older buyer sends it, chosen by the seller.
    for (const header of ['a', named]) {
      expect((await serve(providers, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId, { 'x-antseed-provider': header })).spent).toBe(18_900n);
    }
    const served = await serve(providers, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId, { 'x-antseed-provider': named });
    expect(await settle(checked, served)).toEqual({ owed: 18_900n, verified: 18_900n, signed: 18_900n });
  });

  const other = { other: FLAT };
  const dearTier: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] };
  // The seller's upstreams in its order, as [name, prices]; the buyer names "a" and checks "b".
  const placements: Array<[string, number, Array<[string, Record<string, ServiceTokenPricing>]>]> = [
    ['another provider recovers after discovery', 21, [['a', other], ['c', { [SERVICE]: dearTier }], ['b', { [SERVICE]: FLAT }]]],
    ['the buyer still has the list of an older release, without that provider\'s own offer', 20, [['a', { ...other, [SERVICE]: dearTier }], ['b', { [SERVICE]: FLAT }]]],
    ['another provider stands between two upstreams of one name', 21, [['a', other], ['b', other], ['c', { [SERVICE]: dearTier }], ['b', { [SERVICE]: FLAT }]]],
  ];
  for (const [name, version, upstreams] of placements) {
    it(`bills a request that names a provider without the model by the provider whose price was checked: ${name}`, async () => {
      const events = anthropicStream({ input_tokens: 2_000 }, 100);
      const providers = upstreams.map(([id, services]): Provider => ({ ...provider(FLAT, events), name: id, services: Object.keys(services), pricing: { defaults: FLAT, services } }));
      const peer = await readByBuyers(providers, version);
      // "c" was failing when the buyer discovered the seller, and serves again when the request comes in.
      const failing = { [SERVICE]: { status: 'failing' as const, checkedAt: Date.now() } };
      peer.providerServiceHealth = { c: { services: failing } } as PeerInfo['providerServiceHealth'];
      for (const upstream of peer.metadata!.providers) if (upstream.provider === 'c') upstream.serviceHealth = failing as typeof upstream.serviceHealth;
      const request: SerializedHttpRequest = { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-antseed-provider': 'a' }, body: REQUEST_BODY };
      const checked = billedTokenPricing(peer, request)!;
      expect(checked).toEqual(FLAT);
      await openChannel(checked);
      const served = await serve(providers, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId, await headersSent(peer, request));
      expect(served.spent).toBe(2_100n);
      expect(await settle(checked, served)).toEqual({ owed: 2_100n, verified: 2_100n, signed: 2_100n });
    });
  }

  it('keeps the counts an older buyer reads in the bill, with the cache writes beside them', async () => {
    const { needAuth } = await serve(provider(FLAT, anthropicStream({ input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30 }, 10)), []);
    expect(needAuth).toMatchObject({ inputTokens: '180', freshInputTokens: '130', cachedInputTokens: '50', cacheWriteInputTokens: '30', outputTokens: '10' });
    // The older buyer prices what it knows, and a flat price comes out the same.
    const { cacheWriteInputTokens: _unknown, ...known } = needAuth!;
    expect(computeUsageCostUsdc({ inputTokens: BigInt(known.inputTokens!), cachedInputTokens: BigInt(known.cachedInputTokens!), outputTokens: BigInt(known.outputTokens!) }, FLAT))
      .toBe(BigInt(known.lastRequestCost!));
  });

  const inexact: Array<[string, ServiceTokenPricing, Record<string, number>, number, bigint]> = [
    // Flat prices stay as configured. With extended prices, 0 and 24,691,367 as configured.
    ['a flat price', { inputUsdPerMillion: 12.3456784, outputUsdPerMillion: 1 }, { input_tokens: 2_000_000 }, 10, 24_691_367n],
    ['a flat price at the edge of nothing', { inputUsdPerMillion: 0.0049999999, outputUsdPerMillion: 0 }, { input_tokens: 100 }, 0, 0n],
    ['a bill at the edge of nothing', { ...WRITES, cacheWriteUsdPerMillion: 0.0049999999 }, { input_tokens: 0, cache_creation_input_tokens: 100 }, 0, 1n],
    ['a context tier', { ...FLAT, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 12.3456784, outputUsdPerMillion: 1 }] }, { input_tokens: 2_000_000 }, 10, 24_691_366n],
  ];
  for (const [name, configured, input, output, cost] of inexact) {
    it(`bills a price with many digits as buyers read it from the metadata: ${name}`, async () => {
      const p = provider(configured, anthropicStream(input, output));
      const { spent, needAuth } = await serve(p, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1]);
      expect(spent).toBe(cost);
      const { cacheWriteInputTokens = '0', inputTokens, cachedInputTokens, outputTokens } = needAuth!;
      expect(computeUsageCostUsdc({
        inputTokens: BigInt(inputTokens!), cachedInputTokens: BigInt(cachedInputTokens!), outputTokens: BigInt(outputTokens!), cacheWriteInputTokens: BigInt(cacheWriteInputTokens),
      }, await priceBuyersRead(p))).toBe(cost);
    });
  }

  it('announces a flat price as configured, whatever metadata version a buyer asks for', async () => {
    const flat = { inputUsdPerMillion: 12.3456784, outputUsdPerMillion: 0.0049999999 };
    for (const version of [20, 21]) expect(await priceBuyersRead(provider(flat, []), version)).toEqual(flat);
  });

  it('announces a price of up to 6 significant digits as configured', async () => {
    for (const price of [0.07, 0.6, 2.5, 3.75, 0.000123, 12.3456, 123456]) {
      const configured = { inputUsdPerMillion: price, outputUsdPerMillion: price, cachedInputUsdPerMillion: price, cacheWriteUsdPerMillion: price };
      expect(await priceBuyersRead(provider(configured, []))).toEqual(configured);
    }
  });

  it('accepts the bill of an older seller, which names no cache writes', async () => {
    await openChannel(FLAT);
    const served = await serve(provider(FLAT, anthropicStream({ input_tokens: 100, cache_creation_input_tokens: 30 }, 10)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    delete served.needAuth!.cacheWriteInputTokens;
    expect(await settle(FLAT, served)).toEqual({ owed: 140n, verified: 140n, signed: 140n });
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

  it('refuses any buyer an extended service its metadata has no room for, and does not list it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const four = { ...WRITES, contextTiers: [1, 2, 3, 4].map((n) => ({ ...WRITES, aboveInputTokens: n * 100_000 })) };
    const names = Array.from({ length: 450 }, (_, i) => `model-${i}`);
    const p = provider(four, anthropicStream({ input_tokens: 1 }, 1));
    p.services = [SERVICE, 'flat', ...names];
    p.pricing.services = { [SERVICE]: four, flat: FLAT, ...Object.fromEntries(names.map((name) => [name, four])) };
    const announcer = await announce([p]);
    warn.mockRestore();
    const capable = [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1];
    const { response, paymentSteps, spent } = await serve(p, capable, undefined, {}, announcer);
    expect(JSON.parse(Buffer.from(response.body).toString()).error.code).toBe('pricing_upgrade_required');
    expect(p.handleRequestStream).not.toHaveBeenCalled();
    expect([paymentSteps, spent]).toEqual([0, 0n]);
    const listed = JSON.parse(Buffer.from((await getModels(p, '/v1/models', capable, announcer)).body).toString()) as { data: Array<{ id: string }> };
    expect(listed.data.map(({ id }) => id)).toEqual(['flat']);
    // With room for its prices, the same buyer is served.
    const small = provider(four, anthropicStream({ input_tokens: 1 }, 1));
    expect((await serve(small, capable, undefined, {}, await announce([small]))).response.statusCode).toBe(200);
  });

  it('serves an older buyer only at a price it reads: not when it names the provider whose prices it can\'t use', async () => {
    const events = anthropicStream({ input_tokens: 2_000 }, 100);
    const flatAt = (price: number): ServiceTokenPricing => ({ inputUsdPerMillion: price, outputUsdPerMillion: price });
    // To an older buyer, "a" has only its other model, and "b" and "c" have this one.
    const a: Provider = { ...provider(TIERED, events), name: 'a', services: [SERVICE, 'other-model'], pricing: { defaults: FLAT, services: { [SERVICE]: TIERED, 'other-model': FLAT } } };
    const providers = [a, { ...provider(flatAt(9), events), name: 'b' }, { ...provider(flatAt(1), events), name: 'c' }];
    const peer = await readByBuyers(providers, 20);
    expect(peer.providers).toEqual(['a', 'b', 'c']);

    const named = await serve(providers, [], undefined, { 'x-antseed-provider': 'a' });
    expect(named.response.statusCode).toBe(400);
    expect(JSON.parse(named.response.body.toString()).error.code).toBe('pricing_upgrade_required');
    expect(named.paymentSteps).toBe(0);
    for (const { handleRequestStream } of providers) expect(handleRequestStream).not.toHaveBeenCalled();

    // Naming none, it gets the first it can use.
    for (const [header, cost] of [[{}, 18_900n], [{ 'x-antseed-provider': 'b' }, 18_900n], [{ 'x-antseed-provider': 'c' }, 2_100n]] as const) {
      const headers = { 'content-type': 'application/json', ...header };
      const checked = billedTokenPricing(peer, { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers, body: REQUEST_BODY })!;
      expect(computeUsageCostUsdc({ inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 100 }, checked)).toBe(cost);
      expect((await serve(providers, [], undefined, header)).spent).toBe(cost);
    }
    expect(a.handleRequestStream).not.toHaveBeenCalled();
    // A buyer that can price them all gets the first, as before.
    await serve(providers, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1]);
    expect(a.handleRequestStream).toHaveBeenCalledOnce();
  });

  it('lists a service with such prices only to a buyer that can use it', async () => {
    for (const [capabilities, listed] of [[[], []], [[CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], [SERVICE]]] as const) {
      const list = await getModels(provider(WRITES, []), '/v1/models', [...capabilities]);
      expect(JSON.parse(Buffer.from(list.body).toString()).data.map((model: { id: string }) => model.id)).toEqual(listed);
      expect((await getModels(provider(WRITES, []), `/v1/models/${SERVICE}`, [...capabilities])).statusCode).toBe(listed.length ? 200 : 404);
    }
    expect((await getModels(provider(FLAT, []), `/v1/models/${SERVICE}`, [])).statusCode).toBe(200);
  });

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
