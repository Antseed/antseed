import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet } from 'ethers';
import { CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1, type NeedAuthPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { mergeProviderAnnouncements, type PeerMetadata, type ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { decodeNeedAuth, encodeNeedAuth } from '@antseed/protocol/payment-codec';
import { decodeSpendingAuthMetadata } from '@antseed/protocol/signatures';
import { PeerAnnouncer } from '../src/discovery/announcer.js';
import { encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { hexToBytes, identityFromPrivateKeyHex, verifySignature } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { computeUsageCostUsdc, estimateTokensFromBytesSampled } from '../src/payments/pricing.js';
import { createStreamingAdapter } from '@antseed/api-adapter';
import { estimateRequestPromptTokens, parseResponseUsage, promptForChecks, requestSentPricing } from '@antseed/buyer-core';
import type { PeerInfo } from '../src/types/peer.js';
import { ReceiptGenerator } from '../src/metering/receipt-generator.js';
import { SellerSessionTracker } from '../src/metering/seller-session-tracker.js';
import type { MeteringStorage } from '../src/metering/storage.js';
import type { UsageReceipt } from '../src/types/metering.js';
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
/** A request long enough for every answer below: what an answer is billed for goes by its request. */
const LONG_BODY = encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: 1_000, stream: true, messages: [{ role: 'user', content: 'word '.repeat(1_000_000) }] }));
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
async function priceBuyersRead(p: Provider, version = 22): Promise<ServiceTokenPricing> {
  return (await readByBuyers([p], version)).providerPricing![p.name]!.services![SERVICE]!;
}

/** Serves one streamed request through the real seller handler to a buyer with these capabilities. */
async function serve(p: Provider | Provider[], capabilities: string[], channelId = '0x' + 'ab'.repeat(32), headers: Record<string, string> = {}, announcer: PeerAnnouncer | null = null, deps: object = {}, sent = { path: '/v1/messages', body: REQUEST_BODY }) {
  let spent = 0n;
  const paymentSteps = vi.fn();
  const manager = {
    hasSession: () => { paymentSteps(); return true; },
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: channelId, authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getReserveMax: () => 1_000_000_000n,
    getEffectiveReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  const handler = new SellerRequestHandler({
    identity: SELLER, providers: [p].flat(), sellerPaymentManager: manager as never, sessionTracker: null, channelsClient: {} as never, announcer, emit: () => false, ...deps,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: (capability: string) => capabilities.includes(capability) };
  const sendNeedAuth = vi.fn();
  const { mux } = handler.handleConnection(conn as never, '22'.repeat(20), { sendNeedAuth, sendPaymentRequired: vi.fn() } as never, new VerificationMux(conn as never));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({ requestId: 'req-1', method: 'POST', headers: { 'content-type': 'application/json', ...headers }, ...sent }),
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
  async function settle(pricing: ServiceTokenPricing, served: Awaited<ReturnType<typeof serve>>, requestBody = LONG_BODY): Promise<{ owed: bigint; verified: bigint; signed: bigint }> {
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
    // Priced the same when the caller doesn't pass the request's body.
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE);
    const lastCost = (negotiator as unknown as { _lastResponseCost: Map<string, { costUsdc: bigint }> })._lastResponseCost;
    const withoutBody = lastCost.get(SELLER.peerId)!.costUsdc;
    const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
    buyer.beginPaidRequest(SELLER.peerId);
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE, 'req-1', requestBody);
    expect(lastCost.get(SELLER.peerId)!.costUsdc).toBe(withoutBody);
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
      const receipts: UsageReceipt[] = [];
      const metering = { insertEvent() {}, insertReceipt(receipt: UsageReceipt) { receipts.push(receipt); }, upsertSession() {} } as unknown as MeteringStorage;
      const sessionTracker = new SellerSessionTracker(SELLER, metering, new ReceiptGenerator({ peerId: SELLER.peerId, sign: () => 'f'.repeat(128) }), {}, { onSessionUpdated() {}, onSessionFinalized() {} });
      const served = await serve(provider(pricing, anthropicStream(input, output)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId, {}, null, { sessionTracker });
      sessionTracker.clearTimers();
      expect(served.spent).toBe(cost);
      // The seller's own record comes to the same, before its rounding to cents.
      expect(receipts.map(({ unitPriceCentsPerThousandTokens, tokens }) => Math.round(unitPriceCentsPerThousandTokens * tokens.totalTokens * 10))).toEqual([Number(cost)]);
      expect(served.needAuth?.lastRequestCost).toBe(String(cost));
      // The cost the answer itself shows, in USD.
      const shown = [...served.response.body.toString().matchAll(/"estimated_cost":([^,}]+)/g)].at(-1)![1];
      expect(Math.round(Number(shown) * 1_000_000)).toBe(Number(cost));
      expect(await settle(pricing, served)).toEqual({ owed: cost, verified: cost, signed: cost });
    });
  }

  describe('an answer cut to what the request and its time allow, at a price with a cheaper tier for long input', () => {
    const cheaper = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    const CHEAPER_ABOVE = { inputUsdPerMillion: 4, outputUsdPerMillion: 1, contextTiers: [{ aboveInputTokens: 55_000, ...cheaper }] };
    /** 232 bytes: at most 232 + 32,768 = 33,000 input tokens count, which the base price covers. */
    const BODY = encoder.encode(JSON.stringify({ model: SERVICE, messages: [], max_tokens: 100 }).padEnd(232));

    /** The buyer prices an answer with this usage. Returns the negotiator, for the signing before a close. */
    const receive = (pricing: ServiceTokenPricing, usage: Record<string, unknown>): BuyerPaymentNegotiator => {
      const negotiator = new BuyerPaymentNegotiator(identityFromPrivateKeyHex('33'.repeat(32)), buyer, null, null, store, {}, { emit: vi.fn() });
      vi.spyOn(buyer, 'getSessionPricing').mockReturnValue(pricing);
      buyer.beginPaidRequest(SELLER.peerId);
      negotiator.estimateCostFromResponse(
        { peerId: SELLER.peerId } as never,
        { requestId: 'long', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify({ usage })) },
        SERVICE, 'long', BODY, 100,
      );
      buyer.endPaidRequest(SELLER.peerId, 'long', true);
      return negotiator;
    };

    const cuts: Array<[string, ServiceTokenPricing, Record<string, unknown>, bigint, bigint]> = [
      ['fresh input', CHEAPER_ABOVE, { prompt_tokens: 60_000, completion_tokens: 10 }, 60_010n, 33_010n],
      ['cache writes', { ...CHEAPER_ABOVE, cacheWriteUsdPerMillion: 5, contextTiers: [{ ...CHEAPER_ABOVE.contextTiers[0]!, cacheWriteUsdPerMillion: 2 }] },
        { prompt_tokens: 60_000, completion_tokens: 10, prompt_tokens_details: { cache_write_tokens: 20_000 } }, 80_010n, 53_010n],
      ['cache hits', { ...CHEAPER_ABOVE, cachedInputUsdPerMillion: 2, contextTiers: [{ ...CHEAPER_ABOVE.contextTiers[0]!, cachedInputUsdPerMillion: 0.5 }] },
        { prompt_tokens: 60_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40_000 } }, 40_010n, 16_510n],
      // 600 output tokens count, for the 100 the request allows.
      ['output cut too', CHEAPER_ABOVE, { prompt_tokens: 60_000, completion_tokens: 1_000_000 }, 1_060_000n, 33_400n],
    ];

    it.each(cuts)('costs no more than its bill on a close that goes out before the claim: %s', async (_name, pricing, usage, bill, counted) => {
      expect(computeUsageCostUsdc(parseResponseUsage(encoder.encode(JSON.stringify({ usage }))), pricing), 'what the seller bills').toBe(bill);
      await openChannel(pricing);
      const negotiator = receive(pricing, usage);
      (negotiator as unknown as { _lockedPeers: Set<string> })._lockedPeers.add(SELLER.peerId);
      await negotiator.sendPostResponseAuthTo(SELLER.peerId, { send: vi.fn(), state: ConnectionState.Connected } as never);
      expect(BigInt((await buyer.buildCloseChannelRequest(SELLER.peerId)).cumulativeAmount!)).toBe(counted);
    });

    it.each(cuts)('counts a claim at the base price only up to the tolerance above that cost: %s', async (_name, pricing, usage, _bill, counted) => {
      await openChannel(pricing);
      receive(pricing, usage);
      // The cut counts fall back to the base price, which is what the claim's own counts price to.
      await buyer.handleNeedAuth(SELLER.peerId, {
        channelId, requestId: 'long', lastRequestCost: '212010', inputTokens: '53000', freshInputTokens: '53000', cachedInputTokens: '0', outputTokens: '10',
        requiredCumulativeAmount: '212010', currentAcceptedCumulative: '0', deposit: String(RESERVE),
      }, mux);
      expect(buyer.getVerifiedCost(SELLER.peerId)).toBe(BigInt(Math.ceil(Number(counted) * 1.4)));
    });
  });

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

  it('counts the same tokens of a split stream whether the buyer pays or a free allowance covers it', async () => {
    const events = anthropicStream({ input_tokens: 100, cache_read_input_tokens: 50 }, 10, { cache_creation_input_tokens: 30 });
    const counted: number[] = [];
    const metered: unknown[] = [];
    for (const allowed of [false, true]) {
      const { spent } = await serve(provider(WRITES, events), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], undefined, {}, null, {
        sellerBuyerLimiter: { admit: () => ({ admitted: true, reservation: { finish: (tokens: number) => counted.push(tokens) } }) },
        sellerFreeTierLimiter: { appliesTo: () => true, resolveStanding: async () => null, screen: () => ({ served: () => {} }), consume: () => ({ allowed, buyerAddress: 'buyer', limitedBy: 'buyer' }) },
        sessionTracker: { recordMetering: async ({ billedUsage }: { billedUsage: unknown }) => { metered.push(billedUsage); }, getOrCreateSession: () => ({}) },
      });
      expect(spent).toBe(allowed ? 0n : 195n);
    }
    // 130 fresh, writes included, and 10 out; cache hits don't count towards the buyer's limit.
    expect(counted).toEqual([140, 140]);
    expect(metered[1]).toEqual(metered[0]);
  });

  it('bills a split flat-price stream to a buyer and a seller of any age by its first counts', async () => {
    // An older buyer reads 150 in; the 30 writes named at the end are in neither the bill nor the check.
    const events = anthropicStream({ input_tokens: 100, cache_read_input_tokens: 50 }, 10, { cache_creation_input_tokens: 30 });
    await openChannel(FLAT);
    const served = await serve(provider(FLAT, events), [], channelId);
    // An older seller's bill has no cache-write count.
    delete served.needAuth!.cacheWriteInputTokens;
    expect(await settle(FLAT, served)).toEqual({ owed: 160n, verified: 160n, signed: 160n });
  });

  it('signs the token counts of a request whose cache writes cost less than its input, on both ways to sign for it', async () => {
    const pricing: ServiceTokenPricing = { ...FLAT, cacheWriteUsdPerMillion: 0.25 };
    const signedCounts = () => {
      const { cumulativeInputTokens, cumulativeOutputTokens } = decodeSpendingAuthMetadata(sent.at(-1)!.metadata);
      return [sent.at(-1)!.cumulativeAmount, cumulativeInputTokens, cumulativeOutputTokens];
    };
    const answer = () => serve(provider(pricing, anthropicStream({ input_tokens: 0, cache_creation_input_tokens: 10_000 }, 10)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    // 10,000 writes × $0.25 + 10 out × $1: at the input price the counts would cost four times the bill.
    await openChannel(pricing);
    expect(await settle(pricing, await answer())).toEqual({ owed: 2_510n, verified: 2_510n, signed: 2_510n });
    expect(signedCounts()).toEqual(['2510', 10_000n, 10n]);

    buyer.retireSession(SELLER.peerId, 'ghost');
    await openChannel(pricing);
    const served = await answer();
    const { negotiator } = buying(() => {});
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE, 'req-2', REQUEST_BODY);
    await negotiator.sendPostResponseAuthTo(SELLER.peerId, {} as never);
    expect(signedCounts()).toEqual(['2510', 10_000n, 10n]);
  });

  it('signs the token counts of a request at the price of the provider that billed it, not of the seller\'s other one', async () => {
    // The channel knows the model at its dearer provider; the request went to the flat one.
    await openChannel({ ...FLAT, contextTiers: [{ aboveInputTokens: 10_000, inputUsdPerMillion: 5, outputUsdPerMillion: 10 }] });
    buyer.trackRequestBilling('req-2', { context: { sellerPeerId: SELLER.peerId, provider: 'flat', service: SERVICE, serviceApiProtocol: 'anthropic-messages' }, tokenPricing: FLAT } as never);
    const served = await serve(provider(FLAT, anthropicStream({ input_tokens: 15_000 }, 100)), [], channelId);
    const { negotiator } = buying(() => {});
    negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, served.response, SERVICE, 'req-2', REQUEST_BODY);
    await negotiator.sendPostResponseAuthTo(SELLER.peerId, {} as never);
    const { cumulativeInputTokens, cumulativeOutputTokens } = decodeSpendingAuthMetadata(sent.at(-1)!.metadata);
    expect([sent.at(-1)!.cumulativeAmount, cumulativeInputTokens, cumulativeOutputTokens]).toEqual(['15100', 15_000n, 100n]);
  });

  let others = 0;
  /** Requests to another seller, whose billing the buyer tracks too, up to a limit. */
  function startOthers(count: number): void {
    for (let i = 0; i < count; i += 1) buyer.trackRequestBillingContext(`other-${others++}`, { sellerPeerId: 'other', provider: 'p', service: 'other', serviceApiProtocol: 'anthropic-messages' } as never);
  }

  type Answer = (attempt: number, respond: (response: object, metadata: object) => void, chunk: (chunk: object) => unknown) => unknown;
  /** The real buyer handler and negotiator over this test's manager, each attempt answered by `answer`. */
  function buying(answer: Answer) {
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, {
      _bpm: buyer, _lastResponseCost: new Map(), _lockedPeers: new Set([SELLER.peerId]), _paymentWork: new Map(), getOrCreatePaymentMux: () => mux,
      // The seller's 402 names only the base prices.
      handle402: async () => {
        buyer.retireSession(SELLER.peerId, 'ghost');
        await openChannel(FLAT);
        return { action: 'retry' };
      },
    });
    let attempt = 0;
    const handler = new BuyerRequestHandler({}, {
      localPeerId: '22'.repeat(20) as never, negotiator, verificationStorage: null, verificationSampler: null, registerPaymentMux: () => {},
      getConnection: async () => ({ state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn(), channelBinding: null }) as never,
      getVerificationMux: () => ({ waitForResponseAuth: () => new Promise(() => {}) }) as never,
      getMux: () => ({
        cancelProxyRequest: vi.fn(), activeRequestCount: () => 1,
        sendProxyRequest: (_sent: object, respond: (response: object, metadata: object) => void, chunk: (chunk: object) => unknown) => { void answer(attempt++, respond, chunk); },
      }) as never,
    });
    return { handler, negotiator };
  }
  const messagesRequest = { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, body: LONG_BODY };

  /** Sends one paid request, lets the buyer judge the seller's bill for it, and signs what it still owes, as before a close. */
  async function buy(pricing: ServiceTokenPricing, served: Awaited<ReturnType<typeof serve>>, answer: Answer, live?: { onResponseStart: () => void; onResponseChunk: () => void }): Promise<bigint[]> {
    const prices = { defaults: FLAT, services: { [SERVICE]: pricing } };
    const { handler, negotiator } = buying(answer);
    const peer = { peerId: SELLER.peerId, providers: ['p'], providerPricing: { p: prices } } as unknown as PeerInfo;
    const response = await handler.sendRequest(peer, messagesRequest, live);
    expect(response.statusCode).toBe(200);
    startOthers(1);
    await buyer.handleNeedAuth(SELLER.peerId, { ...served.needAuth!, channelId, requestId: 'req-1' }, mux);
    const verified = buyer.getVerifiedCost(SELLER.peerId);
    await negotiator.sendPostResponseAuthTo(SELLER.peerId, {} as never);
    return [served.spent, verified, BigInt(sent.at(-1)!.cumulativeAmount)];
  }

  const losses: Array<[string, (respond: (response: object, metadata: object) => void, attempt: number) => boolean]> = [
    ['its used-up channel was replaced before the retry', (respond, attempt) => {
      if (attempt === 0) respond({ requestId: 'req-1', statusCode: 402, headers: {}, body: encoder.encode('{"code":"channel_exhausted"}') }, { streamingStart: false });
      return attempt === 0;
    }],
    ['the answer took over five minutes', () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000); return false; }],
    ['many other requests ran meanwhile', () => { startOthers(600); return false; }],
    ['it was the oldest of as many requests as the buyer tracks', () => { startOthers(511); return false; }],
    ['a late bill for an earlier attempt ended its billing', () => { buyer.clearRequestBilling('req-1'); return false; }],
  ];
  for (const [name, lose] of losses) {
    it(`checks a bill at the price its request was sent for, though ${name}`, async () => {
      // The session knows only the seller's default price.
      await openChannel(FLAT);
      const served = await serve(provider(TIERED, anthropicStream({ input_tokens: 210_000 }, 1_000)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
      // 210,000 × $2 + 1,000 × $4, where the seller's default prices give 211,000.
      expect(await buy(TIERED, served, (attempt, respond) => { if (!lose(respond, attempt)) respond(served.response, { streamingStart: false }); })).toEqual([424_000n, 424_000n, 424_000n]);
    });
  }

  it('prices a live stream whose opening frame carries its input at the tier it reaches, as a buffered one', async () => {
    const events = anthropicStream({ input_tokens: 210_000 }, 1_000);
    for (const live of [undefined, { onResponseStart: () => {}, onResponseChunk: () => {} }]) {
      await openChannel(TIERED);
      const served = await serve(provider(TIERED, events), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
      const whole = served.response.body.toString();
      const opening = whole.indexOf('\n\n') + 2;
      expect(whole.slice(0, opening)).toContain('"input_tokens":210000');
      expect(await buy(TIERED, served, (_attempt, respond, chunk) => {
        respond({ ...served.response, body: encoder.encode(whole.slice(0, opening)) }, { streamingStart: true });
        void chunk({ requestId: 'req-1', data: encoder.encode(whole.slice(opening)), done: true });
      }, live)).toEqual([424_000n, 424_000n, 424_000n]);
      buyer.retireSession(SELLER.peerId, 'ghost');
    }
  });

  it("doesn't check a seller's bill at the price of another seller whose free allowance covered a cancelled attempt", async () => {
    const dear: ServiceTokenPricing = { inputUsdPerMillion: 4, outputUsdPerMillion: 4 };
    await openChannel(dear);
    const served = await serve(provider(dear, anthropicStream({ input_tokens: 100_000 }, 0)), [], channelId);
    const abort = new AbortController();
    const { handler } = buying((attempt, respond) => {
      if (attempt === 1) return respond(served.response, { streamingStart: false });
      respond({ requestId: 'req-1', statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-free-tier': 'covered' }, body: new Uint8Array(0) }, { streamingStart: true });
      return abort.abort();
    });
    const cheap = { peerId: '33'.repeat(20), providers: ['p'], providerPricing: { p: { defaults: FLAT, services: { [SERVICE]: FLAT } } } } as unknown as PeerInfo;
    await expect(handler.sendRequest(cheap, messagesRequest, undefined, { signal: abort.signal })).rejects.toThrow('aborted');
    // Its providers aren't known yet: the bill is checked at the session's price.
    await handler.sendRequest({ peerId: SELLER.peerId, providers: [], providerPricing: { p: { defaults: dear } } } as unknown as PeerInfo, messagesRequest);
    await buyer.handleNeedAuth(SELLER.peerId, { ...served.needAuth!, channelId, requestId: 'req-1' }, mux);
    expect([served.spent, buyer.getVerifiedCost(SELLER.peerId), BigInt(sent.at(-1)!.cumulativeAmount)]).toEqual([400_000n, 400_000n, 400_000n]);
  });

  const openaiReports: Array<[string, (usage: Record<string, unknown>) => string]> = [
    ['Responses', (usage) => `event: response.in_progress\ndata: ${JSON.stringify({ type: 'response.in_progress', response: { usage } })}\n\n`],
    ['Chat', ({ input_tokens, output_tokens, input_tokens_details }) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: input_tokens, completion_tokens: output_tokens, prompt_tokens_details: input_tokens_details } })}\n\n`],
  ];
  it.each(openaiReports)('bills the input a %s stream corrects its count to at the new prices, and the largest at flat ones', async (_name, report) => {
    const corrected = (first: number, last: number) => report({ input_tokens: first, output_tokens: 1 })
      + report({ input_tokens: last, output_tokens: 10, input_tokens_details: { cache_write_tokens: 30 } });
    // 70 × $1 + 30 × $2 + 10 × $1; flat, 120 + 10, as every released peer counts.
    for (const [pricing, first, last, cost] of [[WRITES, 120, 100, 140n], [FLAT, 120, 100, 130n], [TIERED, 210_000, 190_000, 190_010n]] as const) {
      const usage = parseResponseUsage(encoder.encode(corrected(first, last)), pricing);
      expect(computeUsageCostUsdc(usage, pricing)).toBe(cost);
    }
  });

  it('sells an extended service only once its signed metadata carries the prices', async () => {
    const p = provider(WRITES, anthropicStream({ input_tokens: 100 }, 10));
    const announcer = await announce([p]);
    const capable = [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1];
    const metadata = vi.spyOn(announcer, 'getMetadataForVersion').mockReturnValue(null);
    expect((await serve(p, capable, undefined, {}, announcer)).response.statusCode).toBe(400);
    expect((await getModels(p, `/v1/models/${SERVICE}`, capable, announcer)).statusCode).toBe(404);
    metadata.mockRestore();
    expect((await serve(p, capable, undefined, {}, announcer)).response.statusCode).toBe(200);
    // A later version carries them too.
    vi.spyOn(announcer, 'getMetadataForVersion').mockReturnValue({ version: 23 } as PeerMetadata);
    expect((await serve(p, capable, undefined, {}, announcer)).response.statusCode).toBe(200);
  });

  // Inline, all its bytes count too, about 67,000 tokens, but only at the base price of $1.
  for (const [name, url, least, most] of [['as a link', 'https://example.com/seed.png', 20_048n, 21_000n], ['inline', `data:image/png;base64,${'A'.repeat(400_000)}`, 90_000n, 100_000n]] as const) {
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
      // The 5,160 or more input tokens it can come to at $2 and 1,000 output tokens at $4, with the 1.4 a claim may exceed an estimate by.
      const verified = buyer.getVerifiedCost(SELLER.peerId);
      expect(verified).toBeGreaterThanOrEqual(least);
      expect(verified).toBeLessThan(most);
    });
  }

  for (const [name, pricing] of [['a flat price', FLAT], ['a cache-write price', { ...FLAT, cacheWriteUsdPerMillion: 1.25 }], ['context tiers', TIERED]] as const) {
    it(`covers the bill for a cancelled request at ${name} whose inline image the upstream counts higher than the estimate`, async () => {
      await openChannel(pricing);
      const body = encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: 1_000, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(400_000)}` } }] }] }));
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
      buyer.beginPaidRequest(SELLER.peerId);
      negotiator.estimateCostFromPartialResponse({ peerId: SELLER.peerId } as never, { requestId: 'req-1', body }, { requestId: 'req-1', statusCode: 200, headers: {}, body: new Uint8Array(0) }, SERVICE);
      buyer.endPaidRequest(SELLER.peerId, 'req-1');
      // 5,000 tokens for a large image and 1,000 out.
      await buyer.handleNeedAuth(SELLER.peerId, { channelId, requestId: 'req-1', lastRequestCost: '6000', requiredCumulativeAmount: '6000', currentAcceptedCumulative: '0', deposit: String(RESERVE), inputTokens: '5000', outputTokens: '1000' }, mux);
      expect(buyer.getVerifiedCost(SELLER.peerId)).toBe(6_000n);
    });
  }

  describe('the input an answer is billed for goes by its request', () => {
    // $1 below 200,000 tokens, $2 above, and twice that for cache writes.
    const PRICED: ServiceTokenPricing = { ...FLAT, cacheWriteUsdPerMillion: 2, contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: 4 }] };
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${'iVBORw0KGgo'.repeat(5_000)}` } };
    const table = Array.from({ length: 5_000 }, (_, i) => `${i * 7_919 % 10_000}.${i * 104_729 % 10_000}`).join(',').repeat(4);
    const chat = (content: unknown, extra: object = {}) => ({ model: SERVICE, messages: [{ role: 'user', content }], ...extra });
    /** What the buyer owes for an answer that reports this much input after a second, all of it cache writes or none. */
    const owed = (pricing: ServiceTokenPricing, request: object, input: number, written = 0): number => {
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map(), _emit: { emit: vi.fn() } });
      const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
      const usage = { prompt_tokens: input, completion_tokens: 0, prompt_tokens_details: { cache_write_tokens: written } };
      buyer.beginPaidRequest(SELLER.peerId);
      negotiator.estimateCostFromResponse({ peerId: SELLER.peerId } as never, { requestId: 'req-1', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify({ usage })) },
        SERVICE, 'req-1', encoder.encode(JSON.stringify(request)), 1_000, pricing);
      buyer.endPaidRequest(SELLER.peerId, 'req-1', true);
      return Number(deliver.mock.calls[0]![2].costUsdc);
    };
    const sizeOf = (request: object) => encoder.encode(JSON.stringify(request)).length;

    it.each([
      ['prose at twice the estimate', chat('word '.repeat(110_000)), 210_000],
      ['a table of numbers', chat(table), 210_000],
      ['50 large images', chat(Array.from({ length: 50 }, () => image)), 239_200],
      ['a short request in a stored conversation', chat('Hi', { previous_response_id: 'resp_1' }), 210_000],
      ['a short request and what a tool of the upstream added', chat('Hi', { tools: [{ type: 'web_search' }] }), 210_000],
    ])('owes the tier for %s', (_name, request, input) => {
      expect(owed(PRICED, request, input)).toBe(input * 2);
    });

    it('counts an inline image as an image beside what a tool of the upstream added, or a stored conversation', () => {
      // Any answer has room for 32,768 tokens, and 200,000 a second.
      const size = (extra: object) => sizeOf(chat([{ type: 'image_url' }], extra)) + 5_160 + 32_768 + 200_000;
      const [search, stored] = [{ tools: [{ type: 'web_search' }] }, { previous_response_id: 'resp_1' }];
      for (const extra of [search, stored]) expect(owed(PRICED, chat([image], extra), 900_000_000)).toBe(size(extra) * 2);
    });

    it('owes no more than the request and a prompt of the seller come to', () => {
      expect(owed(PRICED, chat('Hi'), 900_000_000, 900_000_000)).toBe((sizeOf(chat('Hi')) + 32_768) * 2);
      expect(owed(PRICED, chat([image]), 900_000_000)).toBe(sizeOf(chat([{ type: 'image_url' }])) + 5_160 + 32_768);
    });

    const usage = { input_tokens: 200_001, input_tokens_details: { cache_write_tokens: 30_000 }, output_tokens: 1_000 };
    const event = (type: string, reported: object) => `event: ${type}\ndata: ${JSON.stringify({ type, response: { usage: reported } })}\n\n`;
    it.each([
      ['whole, in chunks', 'application/json', JSON.stringify({ object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'a'.repeat(100 * 1024) }], usage })],
      ['as a stream that corrects its input count', 'text/event-stream', event('response.in_progress', { ...usage, input_tokens: 250_000 }) + event('response.completed', usage)],
    ])('bills a compaction answered %s at its cache-write and tier prices, and the buyer signs the same, up to what its request comes to', async (_name, contentType, answer) => {
      const compaction = (text: string) => ({ model: SERVICE, input: [{ role: 'user', content: [{ type: 'input_text', text }] }] });
      const body = encoder.encode(JSON.stringify(compaction('word '.repeat(40_000))));
      const seller: Provider = { ...provider(PRICED, []), handleRequestStream: undefined, handleRequest: async ({ requestId }) => ({ requestId, statusCode: 200, headers: { 'content-type': contentType }, body: encoder.encode(answer) }) };
      await openChannel(PRICED);
      const served = await serve(seller, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId, {}, null, {}, { path: '/v1/responses/compact', body });
      // 170,001 × $2 + 30,000 writes × $4 + 1,000 out × $1.
      expect([served.spent, [...served.response.body.toString().matchAll(/"estimated_cost":([^,}]+)/g)].at(-1)![1]]).toEqual([461_002n, '0.461002']);
      expect(await settle(PRICED, served, body)).toEqual({ owed: 461_002n, verified: 461_002n, signed: 461_002n });
      expect(owed(PRICED, compaction('Hi'), 200_001, 30_000)).toBe(sizeOf(compaction('Hi')) + 32_768 + 30_000);
    });
  });

  const cancelled = (body: Uint8Array, partial: string) => {
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: buyer, _lastResponseCost: new Map() });
    const deliver = vi.spyOn(buyer, 'recordDeliveredResponse');
    buyer.beginPaidRequest(SELLER.peerId);
    negotiator.estimateCostFromPartialResponse({ peerId: SELLER.peerId } as never, { requestId: 'req-1', body }, { requestId: 'req-1', statusCode: 200, headers: {}, body: encoder.encode(partial) }, SERVICE);
    buyer.endPaidRequest(SELLER.peerId, 'req-1');
    return deliver.mock.calls[0]![2].costUsdc;
  };
  const request = (content: unknown, maxTokens?: number) => encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: maxTokens, messages: [{ role: 'user', content }] }));
  const promptOf = (body: Uint8Array) => estimateRequestPromptTokens(body, JSON.parse(new TextDecoder().decode(body)));
  /** The most the prompt can come to once the upstream counts it. */
  const reachOf = (body: Uint8Array) => promptForChecks(body).largestPrompt;
  const arrivedOf = (partial: string) => estimateTokensFromBytesSampled(encoder.encode(partial));
  /** A stream comment of about this many tokens, which shows the client nothing. */
  const padding = (tokens: number) => `: ${'a '.repeat(tokens)}\n\n`;
  const TIER: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 4_000, inputUsdPerMillion: 8, outputUsdPerMillion: 10 }] };

  const reported = (input: number, output: number): Array<[string, string]> => [
    ['Messages', `${anthropicStream({ input_tokens: input }, 10)[0]!}event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: {}, usage: { output_tokens: output } })}\n\n`],
    ['Chat', `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello' } }], usage: { prompt_tokens: input, completion_tokens: output } })}\n\n`],
  ];
  // [the price, what the prompt counts for]: with tiers, the most it can come to.
  const counted: Array<[string, ServiceTokenPricing, (body: Uint8Array) => number]> = [
    ['a flat price', FLAT, (body) => estimateTokensFromBytesSampled(body)],
    ['a cache-write price', { ...FLAT, cacheWriteUsdPerMillion: 2 }, (body) => estimateTokensFromBytesSampled(body) * 2],
    ['context tiers', TIER, reachOf],
  ];
  it.each(reported(500_000, 512_000).flatMap(([format, partial]) => counted.flatMap(([price, pricing, input]) => ([['an output limit', 4_096], ['no output limit', undefined]] as const)
    .map(([limit, maxTokens]) => [format, price, limit, partial, pricing, input, maxTokens] as const))))(
    'counts a cancelled %s answer at %s with %s by the request, what arrived and that limit, not by the tokens it reported', async (_format, _price, _limit, partial, pricing, input, maxTokens) => {
      await openChannel(pricing);
      const body = request('hi', maxTokens);
      expect(cancelled(body, partial)).toBe(BigInt(input(body) + Math.max(arrivedOf(partial), maxTokens ?? 0)));
    });

  // The 1,000 output tokens the request allows, or 128,000 without a limit, four times over for a seller-side agent.
  it.each([['an output limit', 1_000, 1_000], ['no output limit', undefined, 128_000]] as const)(
    'never counts more output for a cancelled answer with %s than a whole answer may have, also at a tier', async (_limit, maxTokens, limit) => {
      await openChannel(TIER);
      const body = request('word '.repeat(2_500), maxTokens);
      expect(promptOf(body)).toBeGreaterThan(2_000);
      expect(promptOf(body)).toBeLessThan(4_000);
      // Twice the estimate reaches the tier.
      expect(cancelled(body, padding(1_000_000))).toBe(BigInt(reachOf(body) * 8 + limit * 4 * 10));
    });

  const long = request('word '.repeat(4_000));
  // [the request, its prices, tokens arrived, the seller's bill for [input, output], what the buyer signs]
  const cancels: Array<[string, Uint8Array, ServiceTokenPricing, number, [number, number], bigint, (allowed: number) => number]> = [
    // A whole answer has at most 4,000 output tokens: what that allows, then 1.4 times it and the $0.30 window.
    ['at most what a whole answer allows, for output that is mostly stream framing', request('Hi', 1_000),
      { ...FLAT, contextTiers: [{ aboveInputTokens: 1, inputUsdPerMillion: 1, outputUsdPerMillion: 10 }] }, 50_000, [100, 50_000], 500_100n, (prompt) => (prompt + 40_000) * 1.4 + 300_000],
    ['the whole bill of a seller that went on after the cancel, without an output limit', long,
      { ...FLAT, contextTiers: [{ aboveInputTokens: 4_000, inputUsdPerMillion: 1, outputUsdPerMillion: 8 }] }, 70_000, [5_000, 120_000], 965_000n, () => 965_000],
  ];
  it.each(cancels)('signs %s', async (_name, body, pricing, arrived, [billedInput, billedOutput], bill, signed) => {
    (buyer as unknown as { _config: { maxPerRequestUsdc: bigint } })._config.maxPerRequestUsdc = 300_000n;
    await openChannel(pricing);
    cancelled(body, padding(arrived));
    await buyer.handleNeedAuth(SELLER.peerId, { channelId, requestId: 'req-1', lastRequestCost: String(bill), requiredCumulativeAmount: String(bill), currentAcceptedCumulative: '0', deposit: String(RESERVE), inputTokens: String(billedInput), outputTokens: String(billedOutput) }, mux);
    expect(Number(sent.at(-1)!.cumulativeAmount)).toBe(Math.ceil(signed(reachOf(body))));
  });

  it.each([
    ['an output limit', 20_000],
    ['no output limit', undefined],
  ])('counts a long cancelled answer with %s in full', async (_limit, maxTokens) => {
    await openChannel(TIER);
    const body = request('hi', maxTokens);
    const partial = Array.from({ length: 1_000 }, () => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The quick brown fox jumps over the lazy dog. ' } })}\n\n`).join('');
    // About 10,000 tokens of text; the bytes around them count too.
    expect(arrivedOf(partial)).toBeGreaterThan(20_000);
    expect(cancelled(body, partial)).toBe(BigInt(reachOf(body) + arrivedOf(partial)));
  });

  it('bills half a base unit up, and the buyer prices and signs the same', async () => {
    // Exactly 984.5 base units, which is 984.4999999999999 after a round trip through USD.
    const pricing: ServiceTokenPricing = { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5, cacheWriteUsdPerMillion: 0.75 };
    await openChannel(pricing);
    const served = await serve(provider(pricing, anthropicStream({ input_tokens: 5, cache_creation_input_tokens: 1_302 }, 2)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    expect(served.spent).toBe(985n);
    expect([...served.response.body.toString().matchAll(/"estimated_cost":([^,}]+)/g)].at(-1)![1]).toBe('0.000985');
    expect(await settle(pricing, served)).toEqual({ owed: 985n, verified: 985n, signed: 985n });
  });

  it('bills half a base unit up with context tiers alone, and the buyer prices and signs the same', async () => {
    const pricing: ServiceTokenPricing = { inputUsdPerMillion: 1.5, outputUsdPerMillion: 1, contextTiers: [{ aboveInputTokens: 1_000, inputUsdPerMillion: 3, outputUsdPerMillion: 1 }] };
    await openChannel(pricing);
    // 163 x 1.50 + 2 = 246.5
    const served = await serve(provider(pricing, anthropicStream({ input_tokens: 163 }, 2)), [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], channelId);
    expect(served.spent).toBe(247n);
    expect(await settle(pricing, served)).toEqual({ owed: 247n, verified: 247n, signed: 247n });
  });

  const other = { other: FLAT };
  const dearTier: ServiceTokenPricing = { ...FLAT, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 9, outputUsdPerMillion: 9 }] };
  // The seller's upstreams in its order, as [name, prices]; the buyer names "a" and sees "b" at the flat price.
  const placements: Array<[string, number, Array<[string, Record<string, ServiceTokenPricing>]>, boolean]> = [
    ['is not sent when the seller would fall back to a dearer tier', 22, [['a', other], ['c', { [SERVICE]: dearTier }], ['b', { [SERVICE]: FLAT }]], false],
    ['is held to the flat price when a list from before the upgrade lacks its own tiers', 20, [['a', { ...other, [SERVICE]: dearTier }], ['b', { [SERVICE]: FLAT }]], true],
  ];
  for (const [name, version, upstreams, sent] of placements) {
    it(`a request that names a provider without the model ${name}`, async () => {
      const events = anthropicStream({ input_tokens: 2_000 }, 100);
      const providers = upstreams.map(([id, services]): Provider => ({ ...provider(FLAT, events), name: id, services: Object.keys(services), pricing: { defaults: FLAT, services } }));
      const { metadata, ...saved } = await readByBuyers(providers, version);
      const send = (peer: object, named: string) => headersSent(peer as PeerInfo, { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-antseed-provider': named }, body: REQUEST_BODY });
      // As discovery shows the seller, and as a proxy restores it after a restart.
      for (const peer of [{ ...saved, metadata }, saved]) {
        if (!sent) await expect(send(peer, 'a')).rejects.toThrow(`Provider "a" of ${SELLER.peerId.slice(0, 12)}... does not offer "${SERVICE}"`);
        else expect(requestSentPricing(peer as PeerInfo, { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: await send(peer, 'a'), body: REQUEST_BODY })).toEqual(FLAT);
      }
      const served = await serve(providers, [CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1], undefined, await send(saved, 'b'));
      expect(served.spent).toBe(2_100n);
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
    ['a context tier', { ...FLAT, inputUsdPerMillion: 2, contextTiers: [{ aboveInputTokens: 16_000, inputUsdPerMillion: 12.3456784, outputUsdPerMillion: 1 }] }, { input_tokens: 2_000_000 }, 10, 24_691_366n],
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
    for (const version of [20, 22]) expect(await priceBuyersRead(provider(flat, []), version)).toEqual(flat);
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

  it('refuses an older buyer on its open channel while a service has such prices, and serves it again at a flat one', async () => {
    await openChannel(FLAT);
    const p = provider(FLAT, anthropicStream({ input_tokens: 100 }, 10));
    const answers = [];
    for (const pricing of [FLAT, TIERED, FLAT]) {
      p.pricing.services![SERVICE] = pricing;
      const { response, spent, paymentSteps } = await serve(p, [], channelId, {}, await announce([p]));
      answers.push([response.statusCode, spent, paymentSteps > 0]);
    }
    expect(answers).toEqual([[200, 110n, true], [400, 0n, false], [200, 110n, true]]);
  });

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
      const checked = requestSentPricing(peer, { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers, body: REQUEST_BODY })!;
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
