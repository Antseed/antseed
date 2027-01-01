import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStreamingAdapter } from '@antseed/api-adapter';
import { boundedUsage, computeCostUsdc, usageForBilling } from '@antseed/buyer-core';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '@antseed/protocol';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { VerificationMux } from '../src/verification/verification-mux.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ExposedSseStream, type SellerCost } from '../src/utils/response-body.js';
import { parseResponseUsage } from '../src/utils/response-usage.js';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import type { AntAgentDefinition } from '../../ant-agent/src/loader.js';
import { BaseProvider } from '../../provider-core/src/base-provider.js';
import { connectionPair, wireFrames } from './helpers/framed-connection.js';
import { fakeChannelChain } from './helpers/fake-channel-chain.js';
import type { PeerInfo } from '../src/types/peer.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';
import { CHAIN_CONFIGS } from '../src/payments/chain-config.js';

// The local chain's deployed AntseedChannels: no seller facade, so the seller needs no probe.
const LOCAL_CHAIN = CHAIN_CONFIGS['base-local'];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const AGENT: AntAgentDefinition = {
  name: 'test-agent',
  persona: 'Answer using knowledge modules.',
  guardrails: [],
  knowledge: [{ name: 'facts', description: 'Facts', content: 'The answer is 42.' }],
};

const makeIdentity = (): Identity => identityFromPrivateKeyHex(randomBytes(32).toString('hex'));

function sse(events: [string | null, unknown][]): string {
  return events
    .map(([name, data]) => `${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
    .join('');
}

describe('agent loop billing and framing regressions', () => {
  let directory: string;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'antseed-agent-reg-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) fn();
    rmSync(directory, { recursive: true, force: true });
  });

  function setupStack(opts: {
    pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number };
    maxPerRequestUsdc: bigint;
    upstream: (req: SerializedHttpRequest, cb?: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>;
    protocol?: 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages';
  }) {
    const protocol = opts.protocol ?? 'openai-chat-completions';
    const buyerIdentity = makeIdentity();
    const sellerIdentity = makeIdentity();
    const buyerStore = new ChannelStore(join(directory, 'buyer'));
    const sellerStore = new ChannelStore(join(directory, 'seller'));
    cleanups.push(() => { buyerStore.close(); sellerStore.close(); });

    vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockResolvedValue({
      available: 50_000_000n,
      reserved: 0n,
      lastActivityAt: 0n,
    });

    const common = { rpcUrl: 'http://127.0.0.1:1', chainId: LOCAL_CHAIN.evmChainId, channelsContractAddress: LOCAL_CHAIN.channelsContractAddress };
    const buyer = new BuyerPaymentManager(buyerIdentity, {
      ...common,
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: opts.maxPerRequestUsdc,
      maxReserveAmountUsdc: 5_000_000n,
      dataDir: join(directory, 'buyer'),
    }, buyerStore);
    buyer.setSigner(buyerIdentity.wallet);

    const seller = new SellerPaymentManager(sellerIdentity, {
      ...common,
      dataDir: join(directory, 'seller'),
      minBudgetPerRequest: '1000',
      readBuyerAvailableDeposit: vi.fn(async () => 50_000_000n),
    }, sellerStore);

    const { chain, reserve } = fakeChannelChain(seller.channelsClient, {
      buyerAddress: buyerIdentity.wallet.address,
      sellerAddress: sellerIdentity.wallet.address,
      firstSignCap: 5_000_000n,
    });

    const inner: Provider = {
      name: 'mock',
      services: ['test-model'],
      pricing: { defaults: opts.pricing },
      serviceApiProtocols: { 'test-model': [protocol] },
      maxConcurrency: 4,
      getCapacity: () => ({ current: 0, max: 4 }),
      handleRequest: (req) => opts.upstream(req),
      handleRequestStream: (req, cb) => opts.upstream(req, cb),
    };
    const agent = new AntAgentProvider(inner, AGENT);

    const { buyerSide, sellerSide } = connectionPair();
    sellerSide.hasRemoteCapability = (name) => name === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1;
    /** What the buyer found when it checked the seller's signature under each answer. */
    const responseAuths: { verified: boolean; verificationError: string | null }[] = [];
    const sellerPayment = new PaymentMux(sellerSide);
    const sellerVerification = new VerificationMux(sellerSide);
    sellerPayment.onSpendingAuth((p) => { void seller.handleSpendingAuth(buyerIdentity.peerId, p, sellerPayment); });
    sellerPayment.onCloseChannelRequest((p) => {
      void seller.handleCloseChannelRequest(buyerIdentity.peerId, p, sellerPayment).then((r) => sellerPayment.sendCloseChannelResult(r));
    });

    const sellerHandler = new SellerRequestHandler({
      identity: sellerIdentity,
      providers: [agent],
      sellerPaymentManager: seller,
      sessionTracker: null,
      channelsClient: seller.channelsClient,
      announcer: null,
      emit: () => false,
    });
    const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, buyerIdentity.peerId, sellerPayment, sellerVerification);
    wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

    const negotiator = new BuyerPaymentNegotiator(
      buyerIdentity,
      buyer,
      new DepositsClient({ rpcUrl: common.rpcUrl, contractAddress: '0x' + 'dd'.repeat(20), usdcAddress: '0x' + 'ee'.repeat(20), evmChainId: LOCAL_CHAIN.evmChainId } as any),
      seller.channelsClient,
      buyerStore,
      {},
      { emit: () => false },
    );
    const buyerPayment = negotiator.getOrCreatePaymentMux(sellerIdentity.peerId, buyerSide);
    const buyerProxy = new ProxyMux(buyerSide);
    const buyerVerification = new VerificationMux(buyerSide);
    wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

    const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
      localPeerId: buyerIdentity.peerId,
      negotiator,
      verificationStorage: { insertResponseAuth: ({ verified, verificationError }) => { responseAuths.push({ verified, verificationError }); } },
      verificationSampler: null,
      getConnection: async () => buyerSide as any,
      getMux: () => buyerProxy,
      getVerificationMux: () => buyerVerification,
      registerPaymentMux: () => {},
    });

    const peer = {
      peerId: sellerIdentity.peerId,
      lastSeen: Date.now(),
      providers: ['mock'],
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
      providerServiceApiProtocols: { mock: { services: { 'test-model': [protocol] } } },
      providerPricing: { mock: { defaults: opts.pricing } },
    } as unknown as PeerInfo;

    const settle = async () => {
      for (let i = 0; i < 4; i++) {
        await negotiator.drainPendingNeedAuth();
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const channelId = () => seller.getChannelByPeer(buyerIdentity.peerId)!.sessionId;
    return { buyerHandler, negotiator, buyerConn: buyerSide, peer, chain, reserve, settle, responseAuths, buyer, seller, channelId };
  }

  it('settles successive full agent loops within the output every released buyer counts, without channel churn or a refused request', async () => {
    // Calls of 500 tokens each, for a request that allows 500: a buyer counts four times that, 2,000.
    const paidOutput = 4 * 500;
    let totalCalls = 0;
    let roundInReq = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 100 },
      maxPerRequestUsdc: 50_000n,
      upstream: async (req, cb) => {
        totalCalls += 1;
        roundInReq += 1;
        // The model wants five tool rounds, and answers earlier only if it has to.
        const isLast = roundInReq === 6 || JSON.parse(decoder.decode(req.body)).tool_choice === 'none';
        if (isLast) roundInReq = 0;
        const delta = isLast
          ? { content: 'Done.' }
          : { tool_calls: [{ index: 0, id: `call_${totalCalls}`, type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] };
        const text = sse([
          [null, { id: `c${totalCalls}`, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] }],
          [null, { id: `c${totalCalls}`, choices: [{ index: 0, delta: {}, finish_reason: isLast ? 'stop' : 'tool_calls' }] }],
          [null, { id: `c${totalCalls}`, choices: [], usage: { prompt_tokens: 0, completion_tokens: 500 } }],
          [null, '[DONE]'],
        ]);
        const res: SerializedHttpResponse = {
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' },
          body: encoder.encode(text),
        };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });

    const loops = 8;
    for (let i = 1; i <= loops; i++) {
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        {
          requestId: `req-${i}`,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
          body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, max_tokens: 500, messages: [{ role: 'user', content: 'hi' }] })),
        },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      expect(res.statusCode, `request ${i}`).toBe(200);
      expect(parseResponseUsage(res.body).outputTokens).toBe(paidOutput);
      expect(decoder.decode(res.body)).toContain('Done.');
      await h.settle();
      // The buyer signed all that the seller charged.
      expect(h.seller.getCumulativeSpend(h.channelId()), `request ${i}`).toBe(BigInt(paidOutput * 100 * i));
      expect(h.buyer.getCumulativeAmount(h.peer.peerId), `request ${i}`).toBe(BigInt(paidOutput * 100 * i));
    }
    // All the upstream wrote is paid.
    expect(totalCalls * 500).toBe(paidOutput * loops);
    await h.negotiator.requestChannelClose(h.peer.peerId, h.buyerConn);
    await h.settle();

    const totalSettledOnChain = [...h.chain.values()].reduce((acc, c) => acc + c.settled, 0n);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(totalSettledOnChain).toBe(BigInt(paidOutput * 100 * loops));
  }, 20_000);

  it('charges a short request whose agent calls report large inputs only what the buyer counts', async () => {
    let calls = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.1 },
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        calls += 1;
        const isLast = calls % 6 === 0;
        const delta = isLast ? { content: '42' } : { tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] };
        const body = encoder.encode(sse([
          [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: isLast ? 'stop' : 'tool_calls' }] }],
          [null, { id: 'c1', choices: [], usage: { prompt_tokens: 750_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1_000 } } }],
          [null, '[DONE]'],
        ]));
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });
    const body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    let charged = 0n;
    for (let i = 1; i <= 4; i++) {
      const startedAt = Date.now();
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        { requestId: `req-${i}`, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      const elapsedMs = Date.now() - startedAt;
      expect(res.statusCode, `request ${i}`).toBe(200);
      const usage = parseResponseUsage(res.body);
      // What the buyer counts is what it was told: its own bound cuts nothing.
      expect(boundedUsage(usage, body.length, elapsedMs), `request ${i}`).toEqual(usage);
      expect(usage.cachedInputTokens).toBe(6_000);
      await h.settle();
      charged += computeCostUsdc(usage.freshInputTokens, usage.outputTokens, { inputUsdPerMillion: 1, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0.1 }, usage.cachedInputTokens);
      expect(h.seller.getCumulativeSpend(h.channelId()), `request ${i}`).toBe(charged);
      expect(h.buyer.getCumulativeAmount(h.peer.peerId), `request ${i}`).toBe(charged);
    }
    expect(h.reserve).toHaveBeenCalledTimes(1);
  }, 20_000);

  const TOOL = 'antseed_load_knowledge';
  const LARGE = 750_000;
  // Every call opens with its input, far above what a buyer counts for a short request.
  const OPENING = {
    'anthropic-messages': { path: '/v1/messages', call: (isLast: boolean) => sse([
      ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: LARGE, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: isLast ? { type: 'text', text: '' } : { type: 'tool_use', id: 'tu_1', name: TOOL, input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: isLast ? { type: 'text_delta', text: 'It is 42.' } : { type: 'input_json_delta', partial_json: '{"name":"facts"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: isLast ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 20 } }],
      ['message_stop', { type: 'message_stop' }],
    ]) },
    'openai-chat-completions': { path: '/v1/chat/completions', call: (isLast: boolean) => sse([
      [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: { prompt_tokens: LARGE, completion_tokens: 0 } }],
      [null, { id: 'c1', choices: [{ index: 0, delta: isLast ? { content: 'It is 42.' } : { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: TOOL, arguments: '{"name":"facts"}' } }] }, finish_reason: isLast ? 'stop' : 'tool_calls' }] }],
      [null, { id: 'c1', choices: [], usage: { prompt_tokens: LARGE, completion_tokens: 20 } }],
      [null, '[DONE]'],
    ]) },
    'openai-responses': { path: '/v1/responses', call: (isLast: boolean) => {
      const item = isLast ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] } : { type: 'function_call', call_id: 'call_1', name: TOOL, arguments: '{"name":"facts"}' };
      return sse([
        ['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [], usage: { input_tokens: LARGE, output_tokens: 0 } } }],
        ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
        ['response.completed', { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [item], usage: { input_tokens: LARGE, output_tokens: 20 } } }],
      ]);
    } },
  } as const;

  it.each(Object.keys(OPENING).flatMap((protocol) => [[protocol, 3], [protocol, 1]]) as [keyof typeof OPENING, number][])('a stream (%s, %i calls) that opens with more input than the buyer counts is charged what the buyer signs', async (protocol, callsPerRequest) => {
    const { path, call } = OPENING[protocol];
    let calls = 0;
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 0 };
    const h = setupStack({
      pricing,
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        calls += 1;
        const body = encoder.encode(call(calls % callsPerRequest === 0));
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });
    const question = [{ role: 'user', content: 'hi' }];
    const body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, max_tokens: 500, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) }));
    let charged = 0n;
    for (let i = 1; i <= 3; i++) {
      const startedAt = Date.now();
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        { requestId: `req-${i}`, method: 'POST', path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      const elapsedMs = Date.now() - startedAt;
      expect(res.statusCode, `request ${i}`).toBe(200);
      expect(decoder.decode(res.body)).toContain('It is 42.');
      const usage = parseResponseUsage(res.body);
      expect(boundedUsage(usage, body.length, elapsedMs), `request ${i}`).toEqual(usage);
      expect(usage.outputTokens).toBe(20 * callsPerRequest);
      await h.settle();
      charged += computeCostUsdc(usage.freshInputTokens, usage.outputTokens, pricing, usage.cachedInputTokens);
      expect(h.seller.getCumulativeSpend(h.channelId()), `request ${i}`).toBe(charged);
      expect(h.buyer.getCumulativeAmount(h.peer.peerId), `request ${i}`).toBe(charged);
    }
    expect(calls).toBe(3 * callsPerRequest);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.responseAuths).toEqual(Array(3).fill({ verified: true, verificationError: null }));
  }, 20_000);

  // $3 input and $15 output: 3,300 for each call that reports its usage.
  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => (['sent', 'returned'] as const).flatMap((kind) => [[protocol, kind, true], [protocol, kind, false]] as const)))('an agent answer (%s) whose stream is %s, with usage of its own: %s, is charged with the round before it', async (protocol, kind, isMetered) => {
    const { path, call } = OPENING[protocol];
    const textOf = (isLast: boolean) => {
      const text = call(isLast).replaceAll(String(LARGE), '1000');
      return isLast && !isMetered ? text.replace(/,"usage":\{[^}]*\}/g, '') : text;
    };
    let calls = 0;
    const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    const h = setupStack({
      pricing,
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        calls += 1;
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', ...(kind === 'sent' ? { 'x-antseed-streaming': '1' } : {}) }, body: encoder.encode(textOf(calls % 2 === 0)) };
        if (kind === 'returned') return res;
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: res.body, done: true });
        return res;
      },
    });
    const question = [{ role: 'user', content: 'hi' }];
    const body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) }));
    const { usage } = usageForBilling(body, { statusCode: 200, body: encoder.encode(textOf(true)) });
    const price = 3300n + computeCostUsdc(usage.freshInputTokens, usage.outputTokens, pricing, usage.cachedInputTokens);
    // Without a usage report only a chat answer has a price of its own, by estimate.
    expect(price > 3300n).toBe(isMetered || protocol === 'openai-chat-completions');
    for (let i = 1; i <= 2; i++) {
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        { requestId: `req-${i}`, method: 'POST', path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      expect(res.statusCode).toBe(200);
      expect(decoder.decode(res.body)).toContain('It is 42.');
      await h.settle();
      expect(h.seller.getCumulativeSpend(h.channelId()), `request ${i}`).toBe(price * BigInt(i));
      expect(h.buyer.getCumulativeAmount(h.peer.peerId), `request ${i}`).toBe(price * BigInt(i));
    }
    expect(h.responseAuths).toEqual(Array(2).fill({ verified: true, verificationError: null }));
  }, 20_000);

  /** Runs `requests` paid agent requests, $3 input and $15 output, whose upstream calls answer with `bodies` in turn: JSON is returned, a stream is sent. */
  async function paidLoop(protocol: keyof typeof OPENING, bodies: string[], requests = 2, isReturned = false, fields: Record<string, unknown> = {}) {
    let calls = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        const text = bodies[calls++ % bodies.length]!;
        const isJson = text.startsWith('{');
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': isJson ? 'application/json' : 'text/event-stream', ...(isJson || isReturned ? {} : { 'x-antseed-streaming': '1' }) }, body: encoder.encode(text) };
        if (isJson || isReturned) return res;
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: res.body, done: true });
        return res;
      },
    });
    const question = [{ role: 'user', content: 'hi' }];
    const body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }), ...fields }));
    const answers: SerializedHttpResponse[] = [];
    for (let i = 1; i <= requests; i++) {
      answers.push(await h.buyerHandler.sendRequest(
        h.peer,
        { requestId: `req-${i}`, method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body },
        { onResponseStart() {}, onResponseChunk() {} },
      ));
      await h.settle();
    }
    const spent = h.seller.getCumulativeSpend(h.channelId());
    const signed = h.buyer.getCumulativeAmount(h.peer.peerId);
    await h.negotiator.requestChannelClose(h.peer.peerId, h.buyerConn);
    await h.settle();
    return { answers, spent, signed, settled: [...h.chain.values()].reduce((sum, { settled }) => sum + settled, 0n), responseAuths: h.responseAuths };
  }

  const small = (protocol: keyof typeof OPENING, isLast: boolean) => OPENING[protocol].call(isLast).replaceAll(String(LARGE), '1000');
  const VERIFIED = { verified: true, verificationError: null };

  const REJECTED = '{"error":{"message":"rejected"}}';
  const FAILED_CHOICE = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'It is' }, finish_reason: 'error' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } });
  it.each([
    ...(Object.keys(OPENING) as (keyof typeof OPENING)[]).map((protocol) => [protocol, 'an error', REJECTED] as const),
    ['openai-chat-completions', 'a choice that failed, with usage', FAILED_CHOICE] as const,
  ])('an agent request (%s) whose last call returns JSON with %s costs nothing', async (protocol, _name, json) => {
    const { answers, spent, signed, settled, responseAuths } = await paidLoop(protocol, [small(protocol, false), json]);
    for (const res of answers) {
      expect(res.statusCode).toBe(200);
      expect(decoder.decode(res.body)).toContain('The model call failed');
      expect(decoder.decode(res.body)).not.toContain('It is');
    }
    expect(responseAuths).toEqual([VERIFIED, VERIFIED]);
    expect({ spent, settled }).toEqual({ spent: 0n, settled: 0n });
    // The seller asked for nothing beyond what opened the channel.
    expect(signed).toBe(0n);
  });

  // Six calls: five tool rounds that report tokens early, and a last one that only calls the agent's tool.
  it.each<['anthropic-messages' | 'openai-responses', string, unknown, unknown, bigint]>([
    ...[undefined, {}, { input_tokens: 0, output_tokens: 0 }].flatMap((end): ['anthropic-messages' | 'openai-responses', string, unknown, unknown, bigint][] => [
      ['openai-responses', `${JSON.stringify(end)}, after 10 and 2`, { input_tokens: 10, output_tokens: 2 }, end, 60n],
      ['openai-responses', `${JSON.stringify(end)}`, end, end, 0n],
      ['anthropic-messages', `${JSON.stringify(end)}`, end, end, 0n],
    ]),
    ['openai-responses', '10 and 2 again', { input_tokens: 10, output_tokens: 2 }, { input_tokens: 10, output_tokens: 2 }, 60n],
  ])('an agent request (%s) whose hidden last call ends with the usage %s is not charged what a round before reported early', async (protocol, _name, early, end, price) => {
    const text = (opening: unknown, last: unknown) => {
      const reports = [opening, last];
      const body = protocol === 'anthropic-messages' ? OPENING[protocol].call(false)
        : OPENING[protocol].call(false).replace('event: response.output_item.done', `${sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage: {} } }]])}event: response.output_item.done`).replace(/"usage":\{[^}]*\}/, '"usage":null');
      return body.replace(/"usage":\{[^}]*\}/g, () => `"usage":${JSON.stringify(reports.shift()) ?? 'null'}`);
    };
    const round = protocol === 'anthropic-messages' ? text({ input_tokens: 1000, output_tokens: 1 }, { output_tokens: 20 }) : text({ input_tokens: 1000, output_tokens: 20 }, { input_tokens: 1000, output_tokens: 20 });
    const { answers, spent, signed, settled, responseAuths } = await paidLoop(protocol, [...Array<string>(5).fill(round), text(early, end)]);
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(responseAuths).toEqual([VERIFIED, VERIFIED]);
    expect({ spent, signed, settled }).toEqual({ spent: 2n * price, signed: 2n * price, settled: 2n * price });
  }, 20_000);

  it.each((['anthropic-messages', 'openai-responses'] as const).flatMap((protocol) => (['stops', 'fails'] as const).flatMap((end) => ([[undefined, 0n], [{ input_tokens: 10, output_tokens: 2 }, 60n]] as const).map(([own, price]) => [protocol, end, own, price] as const))))('an agent request (%s) whose answer %s after its tool rounds, with a report of its own of %j, is not charged what a round reported', async (protocol, end, own, price) => {
    const isMessages = protocol === 'anthropic-messages';
    const progress = (usage: unknown) => sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage } }]]);
    const round = isMessages ? small(protocol, false) : progress({ input_tokens: 1000, output_tokens: 20 }) + small(protocol, false);
    const answer = small(protocol, true).split(isMessages ? 'event: message_delta' : 'event: response.completed')[0]!;
    const opening = (isMessages ? '' : progress(own ?? null)) + answer.replace(/"usage":\{[^}]*\}/, `"usage":${JSON.stringify(isMessages && own ? own : null)}`);
    const failure = isMessages ? sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }]]) : sse([['response.failed', { type: 'response.failed', response: { id: 'r1', status: 'failed', output: [], error: { message: 'busy' } } }]]);
    const { spent, signed, settled } = await paidLoop(protocol, [...Array<string>(5).fill(round), opening + (end === 'fails' ? failure : '')], 1);
    expect({ spent, signed, settled }).toEqual({ spent: price, signed: price, settled: price });
  }, 20_000);

  const chatText = (content: string, usage: unknown = null) => sse([[null, { id: 'c1', choices: [{ index: 0, delta: { content }, finish_reason: null }], usage }]]);
  const guessed = { input_tokens: 1000, output_tokens: 20, prompt_tokens: 1000, completion_tokens: 20, estimated: true };
  const measured = { input_tokens: 10, output_tokens: 2, prompt_tokens: 10, completion_tokens: 2 };
  const zeros = { prompt_tokens: 0, completion_tokens: 0, completion_tokens_details: { reasoning_tokens: 1 } };
  const FAILURES = { 'openai-chat-completions': sse([[null, { error: { message: 'busy' } }]]), 'anthropic-messages': sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }]]), 'openai-responses': sse([['response.failed', { type: 'response.failed', response: { id: 'r1', status: 'failed', output: [], error: { message: 'busy' } } }]]) };
  const guessedFirst = {
    'openai-chat-completions': chatText('It is', guessed) + chatText(' 42.', measured) + chatText(' Yes.'),
    'anthropic-messages': sse([['message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [], usage: guessed } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: measured }], ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'It is 42.' } }]]),
    'openai-responses': sse([...[guessed, measured].map((usage): [string, unknown] => ['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage } }]), ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, delta: 'It is 42.' }]]),
  };
  it.each<[string, keyof typeof OPENING, string, bigint | undefined]>([
    ['has no usage and breaks off', 'openai-chat-completions', chatText('It is 42.'), undefined],
    ['has nothing but its end', 'openai-chat-completions', sse([[null, '[DONE]']]), 0n],
    ['has nothing but an id and its end', 'openai-chat-completions', sse([[null, { id: 'c1', object: 'chat.completion.chunk' }], [null, '[DONE]']]), 0n],
    ...[[{}], [], [{ index: 0, delta: { audio: {} } }], [{ index: 0, delta: { tool_calls: [{}] } }]].flatMap((choices) => [{}, { usage: { prompt_tokens: 0, completion_tokens: 0 } }].map((usage): [string, keyof typeof OPENING, string, bigint] => [`has the choices ${JSON.stringify(choices)} and ${JSON.stringify(usage)}`, 'openai-chat-completions', sse([[null, { id: 'c1', choices, ...usage }], [null, '[DONE]']]), 0n])),
    ['has a text in place of its parts', 'openai-chat-completions', sse([[null, { id: 'c1', choices: [{ index: 0, delta: 'x' }] }], [null, '[DONE]']]), undefined],
    ['breaks off in a call of the agent\'s tool', 'openai-chat-completions', chatText('It is 42.') + sse([[null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'antseed_lookup', arguments: '{"word":"example' } }] }, finish_reason: null }] }]]), undefined],
    ['is nothing but a cut call of the agent\'s tool', 'openai-chat-completions', sse([[null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'antseed_lookup', arguments: '{"word":"example' } }] }, finish_reason: null }] }]]), undefined],
    ['has the cache field of another format and fails', 'anthropic-messages', sse([['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'It is' } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: null }, usage: { input_tokens: 10, output_tokens: 2, prompt_tokens_details: { cached_tokens: 5 } } }]]) + FAILURES['anthropic-messages'], 60n],
    ['reports zeros next to its reasoning and fails', 'openai-chat-completions', chatText('It is 42.', zeros) + FAILURES['openai-chat-completions'], 0n],
    ['reports zeros next to its reasoning and breaks off', 'openai-chat-completions', chatText('a', zeros) + chatText(' over a dozen words in this sentence are not counted as part of the answer'), undefined],
    ...(Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol): [string, keyof typeof OPENING, string, bigint][] => [
      ['measures less than it estimated and breaks off', protocol, guessedFirst[protocol], 60n], ['measures less than it estimated and fails', protocol, guessedFirst[protocol] + FAILURES[protocol], 60n],
    ]),
  ])('an agent request whose answer %s after its tool rounds (%s) is charged for that answer alone', async (_name, protocol, last, price) => {
    const text = protocol === 'openai-chat-completions' ? chatText('Let me look up a few facts before I answer that question.') : '';
    const question = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const { usage } = usageForBilling(question, { statusCode: 200, body: encoder.encode(last) });
    const own = price ?? BigInt(usage.inputTokens * 3 + usage.outputTokens * 15);
    for (const [failure, isReturned] of [['', false], [FAILURES[protocol], false], ['', true], [FAILURES[protocol], true]] as const) {
      const { spent, signed, settled } = await paidLoop(protocol, [...Array<string>(5).fill(text + small(protocol, false) + failure), last], 1, isReturned);
      expect({ spent, signed, settled }).toEqual({ spent: own, signed: own, settled: own });
    }
  }, 20_000);

  it('an agent request whose answer breaks off without usage is charged no more than the buyer records for it', async () => {
    const recorded = vi.spyOn(BuyerPaymentManager.prototype, 'recordDeliveredResponse');
    const { spent, signed, settled } = await paidLoop('openai-chat-completions', [...Array<string>(2).fill(chatText('Let me look up a few facts.') + small('openai-chat-completions', false)), chatText(' abc'.repeat(60_000))], 1);
    const costs = recorded.mock.calls.map(([, , { costUsdc }]) => costUsdc);
    recorded.mockRestore();
    expect({ signed, settled }).toEqual({ signed: spent, settled: spent });
    expect(spent).toBeGreaterThan(490_000n);
    expect(costs).toHaveLength(1);
    expect(spent <= costs[0]!).toBe(true);
  }, 20_000);

  it.each(Object.keys(OPENING) as (keyof typeof OPENING)[])('an agent request (%s) whose model calls the agent\'s tool as long as it is offered is answered after the last round, and every call is paid', async (protocol) => {
    const requests: Record<string, unknown>[] = [];
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        const request = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
        requests.push(request);
        const isOffered = JSON.stringify(request.tools ?? []).includes(TOOL) && !JSON.stringify(request.tool_choice ?? '').includes('none');
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body: encoder.encode(small(protocol, !isOffered)) };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: res.body, done: true });
        return res;
      },
    });
    const question = [{ role: 'user', content: 'hi' }];
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      { requestId: 'req-1', method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) })) },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    const text = decoder.decode(res.body);
    expect(text).toContain('It is 42.');
    expect(text).not.toContain(TOOL);
    // Five rounds and the answer.
    expect(requests).toHaveLength(6);
    expect(h.responseAuths).toEqual([VERIFIED]);
    expect(h.seller.getCumulativeSpend(h.channelId())).toBe(6n * 3300n);
    expect(h.buyer.getCumulativeAmount(h.peer.peerId)).toBe(6n * 3300n);
  });

  it('usage of a failed chat tool round that the buyer saw is not charged', async () => {
    const chat = 'openai-chat-completions';
    const broken = sse([
      [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me look.' }, finish_reason: null }], usage: { prompt_tokens: 9000, completion_tokens: 100 } }],
      [null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: TOOL, arguments: '{"name":"facts"}' } }] }, finish_reason: null }] }],
      [null, { error: { message: 'overloaded' } }],
    ]);
    const { answers, spent, signed, settled, responseAuths } = await paidLoop(chat, [small(chat, false), broken, small(chat, true)]);
    for (const res of answers) expect(decoder.decode(res.body)).toMatch(/Let me look\.[^]*It is 42\./);
    expect(responseAuths).toEqual([VERIFIED, VERIFIED]);
    expect({ spent, signed, settled }).toEqual({ spent: 13_200n, signed: 13_200n, settled: 13_200n });
  });

  it('a Messages request whose first call fails after its opening is charged the input and output of the answer only', async () => {
    const messages = 'anthropic-messages';
    // The first call reports 1,000 input tokens and calls the agent's tool, then its stream reports an error.
    const failed = `${small(messages, false).split('event: message_delta')[0]}event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n`;
    for (const [input, price] of [[1500, 4800n], [700, 2400n]] as const) {
      const answer = small(messages, true).replace('"input_tokens":1000', `"input_tokens":${input}`);
      const { answers, spent, signed, settled, responseAuths } = await paidLoop(messages, [failed, answer]);
      for (const res of answers) expect(decoder.decode(res.body)).toContain('It is 42.');
      expect(responseAuths).toEqual([VERIFIED, VERIFIED]);
      expect({ spent, signed, settled }).toEqual({ spent: 2n * price, signed: 2n * price, settled: 2n * price });
    }
  });

  it.each(Object.keys(OPENING) as (keyof typeof OPENING)[])('an agent request (%s) whose calls end their lines with a bare CR is charged for both', async (protocol) => {
    const inCr = (isLast: boolean) => small(protocol, isLast).replaceAll('\n', '\r');
    for (const bodies of [[inCr(false), small(protocol, true)], [inCr(false), inCr(true)]]) {
      const { answers, spent, signed, settled } = await paidLoop(protocol, bodies);
      for (const res of answers) expect(decoder.decode(res.body)).toContain('It is 42.');
      expect({ spent, signed, settled }).toEqual({ spent: 13_200n, signed: 13_200n, settled: 13_200n });
    }
  });

  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => (['nothing', 'its headers', 'its opening'] as const).map((sent) => [protocol, sent] as const)))('an agent request (%s) whose last call breaks off after %s gets the answer from a retry, and all four calls are paid', async (protocol, sent) => {
    const streamed: Record<string, unknown>[] = [];
    const retried: Record<string, unknown>[] = [];
    // Every call writes the 500 tokens the request allows: the fourth is the last one that is paid.
    const textOf = (isLast: boolean) => small(protocol, isLast).replaceAll(/_tokens":20\b/g, '_tokens":500');
    const answers = {
      'openai-chat-completions': { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'It is 42.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      'openai-responses': { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 500 } },
      'anthropic-messages': { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 500 } },
    };
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        const request = JSON.parse(decoder.decode(req.body));
        if (!cb) {
          retried.push(request);
          return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answers[protocol])) };
        }
        const isLast = streamed.push(request) === 4;
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body: encoder.encode(textOf(isLast)) };
        if (!isLast || sent !== 'nothing') cb.onResponseStart({ ...res, body: new Uint8Array(0) });
        if (isLast && sent === 'its opening') cb.onResponseChunk({ requestId: req.requestId, data: encoder.encode(protocol === 'openai-chat-completions' ? sse([[null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }]]) : `${textOf(true).split('\n\n')[0]}\n\n`), done: false });
        if (isLast) throw new Error('upstream closed the connection');
        cb.onResponseChunk({ requestId: req.requestId, data: res.body, done: true });
        return res;
      },
    });
    const question = [{ role: 'user', content: 'hi' }];
    const limited = protocol === 'openai-responses' ? { input: question, max_output_tokens: 500 } : { messages: question, max_tokens: 500 };
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      { requestId: 'req-last', method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...limited })) },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    const text = decoder.decode(res.body);
    expect(text).toContain('It is 42.');
    expect(text).not.toContain(TOOL);
    expect(text.match(/^event: (message_start|response\.created)$/gm) ?? []).toHaveLength(protocol === 'openai-chat-completions' ? 0 : 1);
    // The retry is the same request, without a stream.
    expect(streamed).toHaveLength(4);
    expect(retried).toEqual([{ ...streamed[3], stream: false }]);
    expect(retried[0]!.tool_choice).toEqual(protocol === 'anthropic-messages' ? { type: 'none' } : 'none');
    expect(h.responseAuths).toEqual([VERIFIED]);
    const price = 4n * (3000n + 7500n);
    expect(h.seller.getCumulativeSpend(h.channelId())).toBe(price);
    expect(h.buyer.getCumulativeAmount(h.peer.peerId)).toBe(price);
    await h.negotiator.requestChannelClose(h.peer.peerId, h.buyerConn);
    await h.settle();
    expect([...h.chain.values()].reduce((sum, { settled }) => sum + settled, 0n)).toBe(price);
  });

  it('a completed chat tool round without usage is charged by estimate, and the buyer signs it', async () => {
    const chat = 'openai-chat-completions';
    const { spent, signed, settled } = await paidLoop(chat, [small(chat, false).replace(/,"usage":\{[^}]*\}/g, ''), small(chat, true)], 1);
    expect(spent).toBeGreaterThan(3300n);
    expect(signed).toBe(spent);
    expect(settled).toBe(spent);
  });

  it('a Messages request whose stream breaks after its headers gets one whole stream from the retry, at the price of one call', async () => {
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      protocol: 'anthropic-messages',
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        if (!cb) return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: 'test-model', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } })) };
        cb.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body: new Uint8Array(0) });
        throw new Error('upstream closed the connection');
      },
    });
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      {
        requestId: 'req-opener',
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
        body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })),
      },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    expect([...decoder.decode(res.body).matchAll(/^event: (.*)$/gm)].map((line) => line[1])).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(h.responseAuths).toEqual([{ verified: true, verificationError: null }]);
    expect(h.seller.getCumulativeSpend(h.channelId())).toBe(3300n);
    expect(h.buyer.getCumulativeAmount(h.peer.peerId)).toBe(3300n);
  });

  it('preserves text for translated clients when a late chat JSON answer uses array content', async () => {
    const answer = 'The answer is 42.';
    const round1 = sse([
      [null, { id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }],
      [null, { id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, finish_reason: null }] }],
      [null, { id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }],
      [null, { id: 'c1', object: 'chat.completion.chunk', model: 'test-model', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }],
      [null, '[DONE]'],
    ]);
    const round2Json = JSON.stringify({
      id: 'c2',
      object: 'chat.completion',
      model: 'test-model',
      choices: [{ index: 0, message: { role: 'assistant', content: [{ type: 'text', text: answer }] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 20 },
    });

    let call = 0;
    const inner: Provider = {
      name: 'mock',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: async (req) => ({ requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) }),
      handleRequestStream: async (req, cb) => {
        if (call++ === 0) {
          const body = encoder.encode(round1);
          cb.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
          cb.onResponseChunk({ requestId: req.requestId, data: body, done: false });
          cb.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
          return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body };
        }
        return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(round2Json) };
      },
    };

    const req: SerializedHttpRequest = {
      requestId: 'req-array-content',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
    };
    const chunks: Uint8Array[] = [];
    await new AntAgentProvider(inner, AGENT).handleRequestStream!(req, {
      onResponseStart: () => {},
      onResponseChunk: (c) => { chunks.push(c.data); },
    });
    const received = new Uint8Array(Buffer.concat(chunks));
    const { usage } = usageForBilling(req.body, { statusCode: 200, body: received });
    expect(usage.freshInputTokens * 3 + usage.outputTokens * 15).toBe(6600);

    const toAnthropic = createStreamingAdapter({ from: 'openai-chat-completions', to: 'anthropic-messages', fallbackModel: 'test-model' })!;
    toAnthropic.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
    const anthropicOut = [
      ...toAnthropic.adaptChunk({ requestId: 'r', data: received, done: false }),
      ...toAnthropic.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');

    const toResponses = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'test-model' })!;
    toResponses.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
    toResponses.adaptChunk({ requestId: 'r', data: received, done: false });
    toResponses.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });

    expect(anthropicOut).toContain(answer);
    expect(toResponses.outcome()).toBe('completed');
  });

  it('keeps usage parseable when multi-line JSON at EOF contains a [DONE] line without a trailing newline', () => {
    const sellerCost: SellerCost = (u) => (u.freshInputTokens * 1 + u.cachedInputTokens * 0.5 + u.outputTokens * 4) / 1_000_000;
    const input =
      'data: {"choices":[],"usage":\n' +
      'data: [DONE]\n' +
      'data: {"prompt_tokens":600,"completion_tokens":300,"cost":0.01}}';
    const before = parseResponseUsage(encoder.encode(input));
    const stream = new ExposedSseStream(sellerCost);
    const output = decoder.decode(stream.push(encoder.encode(input))) + decoder.decode(stream.flush());
    const after = parseResponseUsage(encoder.encode(output));
    expect(before).toEqual({ inputTokens: 600, outputTokens: 300, freshInputTokens: 600, cachedInputTokens: 0 });
    expect(after).toEqual(before);
  });

  it('keeps usage parseable when a [DONE] line splits a report that ends in a bare CR', () => {
    const input = 'data: {"choices":[],"usage":\ndata: [DONE]\ndata: {"prompt_tokens":600,"completion_tokens":300,"cost":0.01}}\r';
    const stream = new ExposedSseStream(() => 0.5);
    const output = decoder.decode(stream.push(encoder.encode(input))) + decoder.decode(stream.flush());
    expect(parseResponseUsage(encoder.encode(output))).toEqual(parseResponseUsage(encoder.encode(input)));
    expect(parseResponseUsage(encoder.encode(output)).inputTokens).toBe(600);
  });

  it.each([429, 500])('signs the answer the buyer received when a call fails with JSON (%s) after the stream began', async (statusCode) => {
    let call = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        call += 1;
        // The relay returns an answer that is no event stream without the callbacks.
        if (call === 2) return { requestId: req.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":{"message":"busy"}}') };
        const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } };
        const body = encoder.encode(sse([
          [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me look.' }, finish_reason: null }] }],
          [null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] }],
          [null, { id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }],
          [null, '[DONE]'],
        ]));
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      {
        requestId: 'req-late-failure',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
        body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    expect(decoder.decode(res.body)).toContain('The model call failed');
    expect(h.responseAuths).toEqual([{ verified: true, verificationError: null }]);
    await h.negotiator.requestChannelClose(h.peer.peerId, h.buyerConn);
    await h.settle();
    expect([...h.chain.values()].reduce((sum, { settled }) => sum + settled, 0n)).toBe(0n);
  });

  describe('an agent request whose second call breaks off', () => {
    const tool = { id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } };
    const usage = { prompt_tokens: 1000, completion_tokens: 20 };
    const streamedRound = sse([
      [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...tool }] }, finish_reason: 'tool_calls' }] }],
      [null, { id: 'c1', choices: [], usage }],
      [null, '[DONE]'],
    ]);
    const jsonRound = JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: 'tool_calls' }], usage });
    const part = sse([[null, { id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: 'PART' }, finish_reason: null }] }]]);

    // $3 input and $15 output: 3,300 for each call.
    it.each([
      ['after a JSON round, costs both calls once its retry answers', jsonRound, '', 'WHOLE', 6600n],
      ['after a streamed round, costs both calls once its retry answers', streamedRound, '', 'WHOLE', 6600n],
      ['with a part of the answer sent, ends in a failure and costs nothing', streamedRound, part, 'The model call failed', 0n],
    ])('%s', async (_name, round, sent, received, price) => {
      let call = 0;
      const h = setupStack({
        pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        maxPerRequestUsdc: 5_000_000n,
        upstream: async (req, cb) => {
          call += 1;
          const response = (type: string, body: string): SerializedHttpResponse => ({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': type, 'x-request-id': `upstream-${call}`, ...(type.includes('json') ? {} : { 'x-antseed-streaming': '1' }) }, body: encoder.encode(body) });
          if (!cb) return response('application/json', JSON.stringify({ id: 'c3', choices: [{ index: 0, message: { role: 'assistant', content: 'WHOLE' }, finish_reason: 'stop' }], usage }));
          const text = call === 1 ? round : sent;
          if (text.startsWith('{')) return response('application/json', text);
          const res = response('text/event-stream', text);
          if (text) {
            cb.onResponseStart({ ...res, body: new Uint8Array(0) });
            cb.onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
          }
          if (call === 2) throw new Error('upstream closed the connection');
          cb.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
          return res;
        },
      });
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        {
          requestId: 'req-retry',
          method: 'POST',
          path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
          body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
        },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      await h.settle();
      expect(decoder.decode(res.body)).toContain(received);
      expect(h.responseAuths).toEqual([{ verified: true, verificationError: null }]);
      expect(h.seller.getCumulativeSpend(h.channelId())).toBe(price);
      await h.negotiator.requestChannelClose(h.peer.peerId, h.buyerConn);
      await h.settle();
      expect([...h.chain.values()].reduce((sum, { settled }) => sum + settled, 0n)).toBe(price);
    });
  });

  it('signs the headers the stream began with when the calls of an agent have different ones', async () => {
    let call = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        call += 1;
        const delta = call === 1 ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] } : { content: '42' };
        const body = encoder.encode(sse([
          [null, { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: call === 1 ? 'tool_calls' : 'stop' }] }],
          [null, { id: 'c1', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }],
          [null, '[DONE]'],
        ]));
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': call === 1 ? 'text/event-stream' : 'text/event-stream; charset=utf-8', 'x-antseed-streaming': '1' }, body };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });
    await h.buyerHandler.sendRequest(
      h.peer,
      {
        requestId: 'req-headers',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
        body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    expect(h.responseAuths).toEqual([{ verified: true, verificationError: null }]);
  });

  it('handles mixed-case application/json content-type on round 1 callbacks without corrupting round 2 JSON', async () => {
    let call = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        call += 1;
        if (call === 1) {
          const bytes = encoder.encode(JSON.stringify({
            id: 'c1',
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1000, completion_tokens: 20 },
          }));
          const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'Content-Type': 'Application/JSON', 'x-antseed-streaming': '1' }, body: bytes };
          cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
          cb?.onResponseChunk({ requestId: req.requestId, data: bytes, done: true });
          return res;
        }
        return {
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: encoder.encode(JSON.stringify({
            id: 'c2',
            choices: [{ index: 0, message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1000, completion_tokens: 20 },
          })),
        };
      },
    });

    const res = await h.buyerHandler.sendRequest(
      h.peer,
      {
        requestId: 'req-upper-ct',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
        body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    const text = decoder.decode(res.body);
    expect(res.statusCode).toBe(200);
    expect(text).not.toContain('antseed_');
    expect(JSON.parse(text)).toMatchObject({ choices: [{ message: { content: '42' } }] });
  });

  it('does not prepend callback-streamed round 1 JSON tool calls ahead of round 2 SSE', async () => {
    let call = 0;
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      maxPerRequestUsdc: 5_000_000n,
      upstream: async (req, cb) => {
        call += 1;
        if (call === 1) {
          const bytes = encoder.encode(JSON.stringify({
            id: 'c1',
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"facts"}' } }] }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1000, completion_tokens: 20 },
          }));
          const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json', 'x-antseed-streaming': '1' }, body: bytes };
          cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
          cb?.onResponseChunk({ requestId: req.requestId, data: bytes, done: true });
          return res;
        }
        const text = sse([
          [null, { id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: '42' }, finish_reason: null }] }],
          [null, { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }],
          [null, { id: 'c2', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } }],
          [null, '[DONE]'],
        ]);
        const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' }, body: encoder.encode(text) };
        cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
        cb?.onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
        cb?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return res;
      },
    });

    const res = await h.buyerHandler.sendRequest(
      h.peer,
      {
        requestId: 'req-json-then-sse',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' },
        body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    const text = decoder.decode(res.body);
    expect(res.statusCode).toBe(200);
    expect(text).not.toContain('antseed_');
    const chunks = [...text.matchAll(/^data: (\{.*)$/gm)].map(([, json]) => JSON.parse(json!) as { choices: { delta: { content?: string } }[] });
    expect(chunks.flatMap(({ choices }) => choices.map(({ delta }) => delta.content ?? '')).join('')).toBe('42');
  });

  // The relay answers a failed read with an error in plain text and the end of the stream: nothing throws.
  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => [[protocol, 5], [protocol, 0]] as const))('an upstream (%s) whose body can\'t be read after %i tool rounds is asked again, and every call that completed is charged', async (protocol, rounds) => {
    const answer = {
      'anthropic-messages': { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } },
      'openai-chat-completions': { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'It is 42.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } },
      'openai-responses': { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 20 } },
    }[protocol];
    const asked: { stream?: boolean; stream_options?: unknown }[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      asked.push(JSON.parse(Buffer.from(init!.body as Uint8Array).toString()) as { stream?: boolean });
      const call = (asked.length - 1) % (rounds + 2);
      if (call === rounds + 1) return Response.json(answer);
      const body = call < rounds ? small(protocol, false) : new ReadableStream({ pull: (controller) => { controller.error(new Error('upstream closed the connection')); } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const upstream = new BaseProvider({
      name: 'mock',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 } },
      relay: { baseUrl: 'http://upstream.test', authHeaderName: 'authorization', authHeaderValue: 'Bearer test', maxConcurrency: 1, allowedServices: ['test-model'] },
    });
    const h = setupStack({
      pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      protocol,
      maxPerRequestUsdc: 5_000_000n,
      upstream: (req, cb) => (cb ? upstream.handleRequestStream(req, cb) : upstream.handleRequest(req)),
    });
    const question = [{ role: 'user', content: 'hi' }];
    const body = encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) }));
    for (let i = 1; i <= 2; i++) {
      const res = await h.buyerHandler.sendRequest(
        h.peer,
        { requestId: `req-${i}`, method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body },
        { onResponseStart() {}, onResponseChunk() {} },
      );
      const text = decoder.decode(res.body);
      expect(res.statusCode).toBe(200);
      expect(text).toContain('It is 42.');
      expect(text).not.toMatch(/upstream closed|antseed_/);
      await h.settle();
      expect(h.seller.getCumulativeSpend(h.channelId()), `request ${i}`).toBe(BigInt(3300 * (rounds + 1) * i));
      expect(h.buyer.getCumulativeAmount(h.peer.peerId), `request ${i}`).toBe(BigInt(3300 * (rounds + 1) * i));
    }
    expect(asked).toHaveLength(2 * (rounds + 2));
    expect(asked.at(-1)).toMatchObject({ stream: false });
    expect(asked.at(-1)).not.toHaveProperty('stream_options');
    expect(h.responseAuths).toEqual(Array(2).fill(VERIFIED));
  }, 20_000);

  // Without a [DONE] every choice has to finish, and a part that leaves out its index can be of another choice than the one that did.
  const CHAT_COUNTS = { usage: { prompt_tokens: 1000, completion_tokens: 20 } };
  it.each((['sent', 'returned'] as const).flatMap((kind) => ([
    ['leaves one of two choices without an index and an end', [{ id: 'c2', choices: [{ index: 0, delta: { content: 'one' }, finish_reason: 'stop' }, { delta: { content: 'cut' }, finish_reason: null }], ...CHAT_COUNTS }], 3300n],
    ['names the choice that is cut off', [{ id: 'c2', choices: [{ index: 0, delta: { content: 'one' }, finish_reason: 'stop' }, { index: 1, delta: { content: 'cut' }, finish_reason: null }], ...CHAT_COUNTS }], 3300n],
    ['ends one of two choices later', [{ id: 'c2', choices: [{ delta: { content: 'one' }, finish_reason: null }, { index: 0, delta: { content: 'two' }, finish_reason: null }] }, { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 'c2', choices: [], ...CHAT_COUNTS }], 3300n],
    ['names its only choice at the end', [{ id: 'c2', choices: [{ delta: { content: 'one' }, finish_reason: null }] }, { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 'c2', choices: [], ...CHAT_COUNTS }], 6600n],
  ] as [string, unknown[], bigint][]).map(([name, chunks, price]) => [kind, name, chunks, price] as const)))('a chat answer (%s) without a [DONE] that %s is charged only with the calls that are known to be complete', async (kind, _name, chunks, price) => {
    const { spent, signed, settled, responseAuths } = await paidLoop('openai-chat-completions', [small('openai-chat-completions', false), sse(chunks.map((chunk) => [null, chunk]))], 1, kind === 'returned');
    expect({ spent, signed, settled }).toEqual({ spent: price, signed: price, settled: price });
    expect(responseAuths).toEqual([VERIFIED]);
  });

  it.each([0, 1])('a Messages retry whose content is a text brings the buyer that text, after %i tool rounds', async (rounds) => {
    const json = JSON.stringify({ type: 'message', role: 'assistant', id: 'm2', content: 'EXAMPLE', stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } });
    const { answers, spent, signed, settled, responseAuths } = await paidLoop('anthropic-messages', [...(rounds ? [small('anthropic-messages', false)] : []), 'event: error\ndata: upstream dropped\n\n', json], 1);
    expect(decoder.decode(answers[0]!.body)).toContain('{"type":"text_delta","text":"EXAMPLE"}');
    const price = BigInt(3300 * (rounds + 1));
    expect({ spent, signed, settled }).toEqual({ spent: price, signed: price, settled: price });
    expect(responseAuths).toEqual([VERIFIED]);
  });

  // A choice can be missing, or share its index with another: one that finished does not speak for it.
  const chatPart = (index: number, content: string, finish_reason: string | null = null) => ({ index, delta: content ? { content } : {}, finish_reason });
  it.each((['sent', 'returned'] as const).flatMap((kind) => ([
    ['lacks one of two choices', 2, [[chatPart(0, 'one', 'stop')]], 3300n],
    ['gives two choices one index', 2, [[chatPart(0, 'one', 'stop'), chatPart(0, 'cut')]], 3300n],
    ['gives its only choice twice in a chunk', 1, [[chatPart(0, 'one', 'stop'), chatPart(0, 'cut')]], 3300n],
    ['goes on after its choice finished', 1, [[chatPart(0, 'one', 'stop')], [chatPart(0, 'cut')]], 3300n],
    ['finishes its choice for two reasons', 1, [[chatPart(0, 'one', 'stop')], [chatPart(0, '', 'length')]], 3300n],
    ['ends a choice nobody asked for in place of the second', 2, [[chatPart(0, 'one', 'stop'), chatPart(2, '', 'stop')]], 3300n],
    ['ends a choice nobody asked for in a chunk of its own', 2, [[chatPart(0, 'one', 'stop')], [chatPart(2, '', 'stop')]], 3300n],
    ['has another choice than the only one asked for', 1, [[chatPart(1, 'one', 'stop')]], 3300n],
    ['leaves out the index of its only choice', 1, [[{ delta: { content: 'one' }, finish_reason: 'stop' }]], 6600n],
    ['finishes both choices', 2, [[chatPart(0, 'one'), chatPart(1, 'two', 'stop')], [chatPart(0, '', 'stop')]], 6600n],
    ['repeats the end of its choice', 1, [[chatPart(0, 'one', 'stop')], [chatPart(0, '', 'stop')], [chatPart(0, '')]], 6600n],
  ] as [string, number, unknown[][], bigint][]).map(([name, n, chunks, price]) => [kind, name, n, chunks, price] as const)))('a chat answer (%s) without a [DONE] that %s is charged only if every choice asked for (%i) finished', async (kind, _name, n, chunks, price) => {
    // The round before finishes every choice.
    const round = small('openai-chat-completions', false).replace('"finish_reason":"tool_calls"}]', `"finish_reason":"tool_calls"}${n > 1 ? `,${JSON.stringify(chatPart(1, 'other', 'stop'))}` : ''}]`);
    const answer = sse([...chunks.map((choices): [null, unknown] => [null, { id: 'c2', choices }]), [null, { id: 'c2', choices: [], ...CHAT_COUNTS }]]);
    const { spent, signed, settled, responseAuths } = await paidLoop('openai-chat-completions', [round, answer], 1, kind === 'returned', { n });
    expect({ spent, signed, settled }).toEqual({ spent: price, signed: price, settled: price });
    expect(responseAuths).toEqual([VERIFIED]);
  });

  it.each([0, 1].flatMap((rounds) => [{ type: 'text', text: 'OBJECT' }, 42, null, undefined, ['TEXT'], [null], [null, null], [{}], [{ text: 'UNTYPED' }], [{ type: '', text: 'UNTYPED' }], [{ type: 'text', text: 42 }], [{ type: 'text' }], [{ type: 'text', text: {} }], [{ type: 'text', text: 'hi' }, { type: 'text', text: 42 }], [{ type: 'thinking', thinking: 42 }]].map((content) => [content, rounds] as const)))('a Messages retry whose content is %j, which no event can bring to the buyer, costs nothing after %i tool rounds', async (content, rounds) => {
    const json = JSON.stringify({ type: 'message', role: 'assistant', id: 'm2', content, stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } });
    const { answers, spent, signed, settled, responseAuths } = await paidLoop('anthropic-messages', [...(rounds ? [small('anthropic-messages', false)] : []), 'event: error\ndata: upstream dropped\n\n', json], 1);
    expect(decoder.decode(answers[0]!.body)).toContain('The model call failed');
    expect({ spent, signed, settled }).toEqual({ spent: 0n, signed: 0n, settled: 0n });
    expect(responseAuths).toEqual([VERIFIED]);
  });

  const TOOL_USE = { type: 'tool_use', id: 'tu_9', name: 'buyer_tool', input: { city: 'Paris' } };
  it.each([0, 1].flatMap((rounds) => ([
    ['', []],
    [[], []],
    [[null, { type: 'text', text: 'hi' }], [{ type: 'text_delta', text: 'hi' }]],
    [[{ type: 'thinking', thinking: 'Hm.', signature: 'sig' }, { type: 'redacted_thinking', data: 'sealed' }, TOOL_USE], [{ type: 'thinking_delta', thinking: 'Hm.' }, { type: 'signature_delta', signature: 'sig' }, { type: 'input_json_delta', partial_json: '{"city":"Paris"}' }]],
  ] as [unknown, unknown[]][]).map(([content, deltas]) => [content, rounds, deltas] as const)))('a Messages retry whose content is %j brings the buyer all of it after %i tool rounds, and is charged', async (content, rounds, deltas) => {
    const json = JSON.stringify({ type: 'message', role: 'assistant', id: 'm2', content, stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } });
    const { answers, spent, signed, settled } = await paidLoop('anthropic-messages', [...(rounds ? [small('anthropic-messages', false)] : []), 'event: error\ndata: upstream dropped\n\n', json], 1);
    const events = [...decoder.decode(answers[0]!.body).matchAll(/^data: (\{.*)$/gm)].map(([, data]) => JSON.parse(data!) as { type: string; delta?: unknown; content_block?: { type: string } });
    expect(events.filter(({ type }) => type === 'content_block_delta').map(({ delta }) => delta)).toEqual(deltas);
    expect(events.flatMap(({ content_block: block }) => (block ? [block.type] : []))).toEqual(Array.isArray(content) ? (content as ({ type: string } | null)[]).flatMap((block) => (block ? [block.type] : [])) : []);
    const price = BigInt(3300 * (rounds + 1));
    expect({ spent, signed, settled }).toEqual({ spent: price, signed: price, settled: price });
  });

  // The relay adds its own error in plain text when the connection drops, also after the upstream's.
  const FAILING: Record<keyof typeof OPENING, Record<'cut' | 'whole' | 'failure', [string | null, unknown][]>> = {
    'openai-chat-completions': {
      cut: [[null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: TOOL, arguments: '{' } }] }, finish_reason: null }] }]],
      whole: [[null, { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: TOOL, arguments: '{"name":"facts"}' } }] }, finish_reason: null }] }]],
      failure: [[null, { error: { message: 'busy' } }]],
    },
    'anthropic-messages': {
      cut: [['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: TOOL, input: {} } }]],
      whole: [
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: TOOL, input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"facts"}' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ],
      failure: [['error', { message: 'busy' }]],
    },
    'openai-responses': {
      cut: [['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', status: 'in_progress', call_id: 'call_1', name: TOOL, arguments: '' } }]],
      whole: [['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: TOOL, arguments: '{"name":"facts"}' } }]],
      failure: [['response.failed', { type: 'response.failed', response: { id: 'r1', status: 'failed', error: { message: 'busy' }, output: [] } }]],
    },
  };
  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => ([
    ['cut', 'fails and drops the connection', 'ends the request'],
    ['whole', 'drops the connection', 'is asked again'],
    ['complete', 'drops the connection', 'goes on with the tool'],
  ] as const).map((each) => [protocol, ...each] as const)))('an upstream (%s) whose call of the agent\'s tool is %s when it %s %s', async (protocol, part, end, outcome) => {
    const asked: (boolean | undefined)[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { stream } = JSON.parse(Buffer.from(init!.body as Uint8Array).toString()) as { stream?: boolean };
      asked.push(stream);
      if (!stream) return Response.json({ id: 'x', type: 'message', status: 'completed', content: [{ type: 'text', text: 'RETRY' }], output: [{ type: 'message', content: [{ type: 'output_text', text: 'RETRY' }] }], choices: [{ index: 0, message: { content: 'RETRY' }, finish_reason: 'stop' }], usage: { input_tokens: 1000, output_tokens: 20 } });
      if (asked.length > 1) return new Response(small(protocol, true), { headers: { 'content-type': 'text/event-stream' } });
      // Only a round that says it is complete counts, and runs the tool.
      const parts = [encoder.encode(part === 'complete' ? small(protocol, false) : sse([...FAILING[protocol][part], ...(end.startsWith('fails') ? FAILING[protocol].failure : [])]))];
      return new Response(new ReadableStream({ pull: (controller) => { const next = parts.shift(); if (next) controller.enqueue(next); else if (end.endsWith('drops the connection')) controller.error(new Error('socket dropped')); else controller.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    });
    const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
    const upstream = new BaseProvider({
      name: 'mock',
      services: ['test-model'],
      pricing: { defaults: pricing },
      relay: { baseUrl: 'http://upstream.test', authHeaderName: 'authorization', authHeaderValue: 'Bearer test', maxConcurrency: 1, allowedServices: ['test-model'] },
    });
    const h = setupStack({ pricing, protocol, maxPerRequestUsdc: 5_000_000n, upstream: (req, cb) => (cb ? upstream.handleRequestStream(req, cb) : upstream.handleRequest(req)) });
    const question = [{ role: 'user', content: 'hi' }];
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      { requestId: 'req-1', method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) })) },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    const text = decoder.decode(res.body);
    const [calls, shown, price] = ({ 'ends the request': [[true], 'busy', 0n], 'is asked again': [[true, false], 'RETRY', 3300n], 'goes on with the tool': [[true, true], 'It is 42.', 6600n] } as const)[outcome];
    expect(asked).toEqual(calls);
    expect(text).toContain(shown);
    // The upstream's own error is the only one.
    expect(text).not.toMatch(/antseed_|socket dropped/);
    expect(h.seller.getCumulativeSpend(h.channelId())).toBe(price);
    expect(h.buyer.getCumulativeAmount(h.peer.peerId)).toBe(price);
    expect(h.responseAuths).toEqual([VERIFIED]);
  });

  /** One paid request, $3 input and $15 output, whose calls `upstream` answers. */
  async function paidOnce(protocol: keyof typeof OPENING, upstream: (req: SerializedHttpRequest, cb?: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>) {
    const h = setupStack({ pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, protocol, maxPerRequestUsdc: 5_000_000n, upstream });
    const question = [{ role: 'user', content: 'hi' }];
    const res = await h.buyerHandler.sendRequest(
      h.peer,
      { requestId: 'req-1', method: 'POST', path: OPENING[protocol].path, headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model', 'x-antseed-provider': 'mock' }, body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, ...(protocol === 'openai-responses' ? { input: question } : { messages: question }) })) },
      { onResponseStart() {}, onResponseChunk() {} },
    );
    await h.settle();
    return { statusCode: res.statusCode, text: decoder.decode(res.body), spent: h.seller.getCumulativeSpend(h.channelId()), signed: h.buyer.getCumulativeAmount(h.peer.peerId), responseAuths: h.responseAuths };
  }
  const EVENT_STREAM = { 'content-type': 'text/event-stream', 'x-antseed-streaming': '1' };

  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => [0, 1].map((rounds) => [protocol, rounds] as const)))('an upstream (%s) that throws after a part of its answer and its usage is paid for that usage, after %i tool rounds', async (protocol, rounds) => {
    const answer = small(protocol, true);
    const part = {
      'openai-chat-completions': answer.split('data: [DONE]')[0]!.replace('"finish_reason":"stop"', '"finish_reason":null'),
      'anthropic-messages': answer.split('event: message_stop')[0]!.replace('"stop_reason":"end_turn"', '"stop_reason":null'),
      'openai-responses': answer.split('event: response.completed')[0]! + sse([['response.in_progress', { type: 'response.in_progress', response: { id: 'r1', status: 'in_progress', output: [], usage: { input_tokens: 1000, output_tokens: 20 } } }]]),
    }[protocol];
    let calls = 0;
    const { statusCode, text, spent, signed, responseAuths } = await paidOnce(protocol, async (req, cb) => {
      const isRound = calls++ < rounds;
      const res: SerializedHttpResponse = { requestId: req.requestId, statusCode: 200, headers: EVENT_STREAM, body: encoder.encode(isRound ? small(protocol, false) : part) };
      cb!.onResponseStart({ ...res, body: new Uint8Array(0) });
      cb!.onResponseChunk({ requestId: req.requestId, data: res.body, done: isRound });
      if (!isRound) throw new Error('upstream closed the connection');
      return res;
    });
    expect(calls).toBe(rounds + 1);
    expect(statusCode).toBe(200);
    expect(text).toContain('It is 42.');
    expect(text).toContain('The model call failed');
    expect({ spent, signed }).toEqual({ spent: 3300n, signed: 3300n });
    expect(responseAuths).toEqual([VERIFIED]);
  });

  it.each(Object.keys(OPENING) as (keyof typeof OPENING)[])('an upstream (%s) that refuses a call with the start of a stream and then throws is not asked again, and costs nothing', async (protocol) => {
    const answers = {
      'openai-chat-completions': { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'RETRY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } },
      'openai-responses': { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'RETRY' }] }], usage: { input_tokens: 1000, output_tokens: 20 } },
      'anthropic-messages': { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'RETRY' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } },
    };
    const { statusCode, text, spent, signed, responseAuths } = await paidOnce(protocol, async (req, cb) => {
      if (!cb) return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(answers[protocol])) };
      cb.onResponseStart({ requestId: req.requestId, statusCode: 503, headers: EVENT_STREAM, body: new Uint8Array(0) });
      throw new Error('upstream closed the connection');
    });
    expect({ statusCode, spent, signed }).toEqual({ statusCode: 503, spent: 0n, signed: 0n });
    expect(text).not.toContain('RETRY');
    expect(responseAuths).toEqual([VERIFIED]);
  });

  it('a count that a tool round reports on an indented line is not charged for an answer that breaks off', async () => {
    const chat = 'openai-chat-completions';
    const early = sse([[null, { id: 'c1', choices: [{ index: 0, delta: { content: 'Let me look.' }, finish_reason: null }], usage: { prompt_tokens: 9000, completion_tokens: 100 } }]]);
    const answer = sse([[null, { id: 'c2', choices: [{ index: 0, delta: { content: 'PART' }, finish_reason: null }] }], [null, { id: 'c2', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }]]);
    const { answers, spent, signed, settled } = await paidLoop(chat, [`  ${early}${small(chat, false)}`, answer], 1);
    expect(decoder.decode(answers[0]!.body)).toContain('PART');
    expect({ spent, signed, settled }).toEqual({ spent: 60n, signed: 60n, settled: 60n });
  });

  describe.each(Object.keys(OPENING) as (keyof typeof OPENING)[])('an answer in %s that names no content type', (protocol) => {
    const answers = {
      'openai-chat-completions': { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'It is 42.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } },
      'openai-responses': { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 42.' }] }], usage: { input_tokens: 1000, output_tokens: 20 } },
      'anthropic-messages': { id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'It is 42.' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 20 } },
    };
    const FACTS = '{"name":"facts"}';
    const toolRounds = {
      'openai-chat-completions': { ...answers['openai-chat-completions'], choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: FACTS } }] }, finish_reason: 'tool_calls' }] },
      'openai-responses': { ...answers['openai-responses'], output: [{ type: 'function_call', call_id: 'call_1', name: 'antseed_load_knowledge', arguments: FACTS }] },
      'anthropic-messages': { ...answers['anthropic-messages'], content: [{ type: 'tool_use', id: 'call_1', name: 'antseed_load_knowledge', input: { name: 'facts' } }], stop_reason: 'tool_use' },
    };
    const whole = (requestId: string, body: string, headers: Record<string, string> = {}): SerializedHttpResponse => ({ requestId, statusCode: 200, headers, body: encoder.encode(body) });
    const json = JSON.stringify(answers[protocol]);

    it.each([0, 1])('reaches the buyer whole if the stream failed before its headers, after %i tool rounds', async (rounds) => {
      let calls = 0;
      const { statusCode, text, spent, signed, responseAuths } = await paidOnce(protocol, async ({ requestId }, cb) => {
        if (!cb) return whole(requestId, json);
        if (calls++ < rounds) return whole(requestId, JSON.stringify(toolRounds[protocol]), { 'content-type': 'application/json' });
        throw new Error('upstream closed the connection');
      });
      expect(statusCode).toBe(200);
      const [input, output] = protocol === 'openai-chat-completions' ? ['prompt_tokens', 'completion_tokens'] : ['input_tokens', 'output_tokens'];
      expect(JSON.parse(text || '{}')).toMatchObject({ ...answers[protocol], usage: { [input]: 1000 * (rounds + 1), [output]: 20 * (rounds + 1) } });
      expect({ spent, signed }).toEqual({ spent: 3300n * BigInt(rounds + 1), signed: 3300n * BigInt(rounds + 1) });
      expect(responseAuths).toEqual([VERIFIED]);
    });

    it('reaches the buyer whole if the retry returns events', async () => {
      const { text, spent, signed, responseAuths } = await paidOnce(protocol, async ({ requestId }, cb) => {
        if (!cb) return whole(requestId, small(protocol, true), { 'content-type': 'text/event-stream' });
        throw new Error('upstream closed the connection');
      });
      expect(text).toContain('It is 42.');
      expect({ spent, signed }).toEqual({ spent: 3300n, signed: 3300n });
      expect(responseAuths).toEqual([VERIFIED]);
    });

    it('reaches the buyer whole if it came in chunks', async () => {
      const headers = { 'x-antseed-streaming': '1' };
      const { text, spent, signed, responseAuths } = await paidOnce(protocol, async ({ requestId }, cb) => {
        cb!.onResponseStart(whole(requestId, '', headers));
        cb!.onResponseChunk({ requestId, data: encoder.encode(json), done: true });
        return whole(requestId, json, headers);
      });
      expect(JSON.parse(text || '{}')).toMatchObject(answers[protocol]);
      expect({ spent, signed }).toEqual({ spent: 3300n, signed: 3300n });
      expect(responseAuths).toEqual([VERIFIED]);
    });
  });

  it.each((Object.keys(OPENING) as (keyof typeof OPENING)[]).flatMap((protocol) => [429, 503].map((status) => [protocol, status] as const)))('an upstream (%s) that refuses the call after a streamed tool round with %i and then throws is not asked again, and costs nothing', async (protocol, status) => {
    let calls = 0;
    const { text, spent, signed, responseAuths } = await paidOnce(protocol, async ({ requestId }, cb) => {
      calls += 1;
      if (calls === 2) {
        cb!.onResponseStart({ requestId, statusCode: status, headers: EVENT_STREAM, body: new Uint8Array(0) });
        throw new Error('upstream closed the connection');
      }
      const res: SerializedHttpResponse = { requestId, statusCode: 200, headers: EVENT_STREAM, body: encoder.encode(small(protocol, calls > 1)) };
      cb?.onResponseStart({ ...res, body: new Uint8Array(0) });
      cb?.onResponseChunk({ requestId, data: res.body, done: true });
      return res;
    });
    expect(calls).toBe(2);
    expect(text).toContain('The model call failed');
    expect(text).not.toContain('It is 42.');
    expect({ spent, signed }).toEqual({ spent: 0n, signed: 0n });
    expect(responseAuths).toEqual([VERIFIED]);
  });
});
