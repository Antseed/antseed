import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import { parseResponseUsage } from '../src/utils/response-usage.js';
import { computeCostUsdc } from '../src/payments/pricing.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import type { SellerCost } from '../src/utils/response-body.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { ZERO_METADATA_HASH } from '../src/payments/evm/signatures.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { FrameDecoder } from '@antseed/protocol/framing';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '../src/types/http.js';

/**
 * Review probe: what an ant-agent seller bills for a multi-turn Anthropic
 * request with an internal tool turn, against what the buyer receives through
 * ProxyMux and prices from the delivered body. Runs through the real
 * SellerRequestHandler._executeRequest path for both text/event-stream (via
 * ExposedSseStream, which bills concatBytes(sent)) and held application/json
 * (where the seller holds start/chunks and sends and bills response.body whole).
 */

const PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
const encoder = new TextEncoder();

/** One Anthropic SSE event, as one upstream chunk. */
const event = (name: string, data: Record<string, unknown>): Uint8Array =>
  encoder.encode(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`);

function anthropicTurn(options: {
  inputTokens: number;
  outputTokens: number;
  toolUse?: { id: string; name: string; input: unknown };
  text?: string;
}): Uint8Array[] {
  const block = options.toolUse
    ? [
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: options.toolUse.id, name: options.toolUse.name, input: {} } }),
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(options.toolUse.input) } }),
    ]
    : [
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: options.text ?? 'answer' } }),
    ];
  return [
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude', content: [], usage: { input_tokens: options.inputTokens, output_tokens: 1 } } }),
    ...block,
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: options.toolUse ? 'tool_use' : 'end_turn' }, usage: { output_tokens: options.outputTokens } }),
    event('message_stop', {}),
  ];
}

function anthropicJsonTurn(options: {
  inputTokens: number;
  outputTokens: number;
  toolUse?: { id: string; name: string; input: unknown };
  text?: string;
}): Uint8Array {
  const content = options.toolUse
    ? [{ type: 'tool_use', id: options.toolUse.id, name: options.toolUse.name, input: options.toolUse.input }]
    : [{ type: 'text', text: options.text ?? 'answer' }];
  return encoder.encode(JSON.stringify({
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'claude',
    content,
    stop_reason: options.toolUse ? 'tool_use' : 'end_turn',
    usage: { input_tokens: options.inputTokens, output_tokens: options.outputTokens },
  }));
}

function streamingUpstream(turns: Uint8Array[][]): Provider {
  let call = 0;
  const run = async (request: SerializedHttpRequest, callbacks?: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
    const chunks = turns[call] ?? turns[turns.length - 1]!;
    call += 1;
    const start: SerializedHttpResponse = {
      requestId: request.requestId,
      statusCode: 200,
      headers: {
        'content-type': 'text/event-stream',
        [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
      },
      body: new Uint8Array(0),
    };
    callbacks?.onResponseStart(start);
    for (const data of chunks) callbacks?.onResponseChunk({ requestId: request.requestId, data, done: false });
    callbacks?.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
    return { ...start, body: Buffer.concat(chunks) };
  };
  return {
    name: 'mock',
    services: ['claude'],
    pricing: { defaults: PRICING },
    maxConcurrency: 4,
    getCapacity: () => ({ current: 0, max: 4 }),
    handleRequest: (request) => run(request),
    handleRequestStream: (request, callbacks) => run(request, callbacks),
  } as Provider;
}

function heldJsonUpstream(turns: Uint8Array[]): Provider {
  let call = 0;
  const run = async (request: SerializedHttpRequest, callbacks?: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
    const body = turns[call] ?? turns[turns.length - 1]!;
    const isFirstTurn = call === 0;
    call += 1;
    const response: SerializedHttpResponse = {
      requestId: request.requestId,
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
      },
      body,
    };
    if (isFirstTurn) {
      // Simulate an upstream supplying a non-empty JSON start frame for the
      // internal tool turn; SellerRequestHandler._executeRequest holds JSON
      // starts/chunks and sends only the final response body whole.
      callbacks?.onResponseStart(response);
    }
    return response;
  };
  return {
    name: 'mock',
    services: ['claude'],
    pricing: { defaults: PRICING },
    maxConcurrency: 4,
    getCapacity: () => ({ current: 0, max: 4 }),
    handleRequest: (request) => run(request),
    handleRequestStream: (request, callbacks) => run(request, callbacks),
  } as Provider;
}

const cost = (body: Uint8Array): bigint => {
  const usage = parseResponseUsage(body);
  return computeCostUsdc(usage.freshInputTokens, usage.outputTokens, PRICING, usage.cachedInputTokens);
};

const executeOnSeller = (
  provider: Provider,
  request: SerializedHttpRequest,
  callbacks: ProviderStreamCallbacks,
): Promise<SerializedHttpResponse> =>
  (Object.create(SellerRequestHandler.prototype) as {
    _executeRequest: (p: Provider, r: SerializedHttpRequest, c?: SellerCost, s?: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>;
  })._executeRequest(
    provider,
    request,
    (usage) => (usage.freshInputTokens * PRICING.inputUsdPerMillion + usage.outputTokens * PRICING.outputUsdPerMillion) / 1_000_000,
    callbacks,
  );

type AgentSettlementMode = 'text/event-stream' | 'application/json';

async function runRepeatedAgentSettlement(mode: AgentSettlementMode): Promise<{
  closeStatus: string;
  closeCode: string | undefined;
  closeFinalAmount: string | undefined;
  totalSellerCost: bigint;
  totalBuyerCost: bigint;
  buyerVerified: bigint;
  buyerSigned: bigint;
  sellerAcceptedBeforeClose: bigint;
  lastWireText: string;
}> {
  const tempDir = mkdtempSync(join(tmpdir(), 'ant-agent-settlement-'));
  const buyerStore = new ChannelStore(join(tempDir, 'buyer'));
  const sellerStore = new ChannelStore(join(tempDir, 'seller'));
  try {
    const makeIdentity = (): Identity => {
      const privateKey = randomBytes(32);
      const wallet = new Wallet('0x' + bytesToHex(privateKey));
      return { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey, wallet };
    };
    const buyer = makeIdentity();
    const seller = makeIdentity();
    const chainId = 31337;
    const channelsContractAddress = '0x' + 'cc'.repeat(20);
    const reserve = 1_000_000n;
    const deposit = 10_000_000n;
    const overdraftWindow = 10_000n;

    const buyerManager = new BuyerPaymentManager(buyer, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress,
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: overdraftWindow,
      maxReserveAmountUsdc: reserve,
      dataDir: join(tempDir, 'buyer'),
    }, buyerStore);
    vi.spyOn(buyerManager, 'getBalance').mockImplementation(async () => ({ available: deposit - reserve, reserved: reserve }));
    buyerManager.setChannelDepositReader(async () => reserve);

    const negotiator = new BuyerPaymentNegotiator(
      buyer, buyerManager, null, null, buyerStore, {}, { emit: vi.fn() },
    );

    const sellerManager = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress,
      chainId,
      dataDir: join(tempDir, 'seller'),
    }, sellerStore);
    vi.spyOn(sellerManager.channelsClient, 'reserve').mockResolvedValue('0xreserve');
    vi.spyOn(sellerManager.channelsClient, 'settle').mockResolvedValue('0xsettle');
    vi.spyOn(sellerManager.channelsClient, 'close').mockResolvedValue('0xclosetx');
    vi.spyOn(sellerManager.channelsClient, 'getSession').mockResolvedValue({
      buyer: buyer.wallet.address,
      seller: seller.wallet.address,
      deposit: reserve,
      settled: 0n,
      metadataHash: ZERO_METADATA_HASH,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 1,
    });

    let authDelivery: Promise<void> = Promise.resolve();
    const buyerMux = {
      sendSpendingAuth: (payload: SpendingAuthPayload) => {
        authDelivery = authDelivery.then(async () => {
          await sellerManager.handleSpendingAuth(buyer.peerId, payload, sellerMux);
        });
      },
    } as unknown as PaymentMux;
    const sellerMux = {
      sendAuthAck: () => {},
      sendNeedAuth: (payload: NeedAuthPayload) => {
        void buyerManager.handleNeedAuth(seller.peerId, payload, buyerMux);
      },
      sendPaymentRequired: () => {},
      sendCloseChannelResult: () => {},
    } as unknown as PaymentMux;

    const buyerDecoder = new FrameDecoder();
    let wireDelivery: Promise<void> = Promise.resolve();
    let buyerProxyMux!: ProxyMux;
    const sellerProxyMux = new ProxyMux({
      send: (raw: Uint8Array) => {
        for (const frame of buyerDecoder.feed(raw)) {
          wireDelivery = wireDelivery.then(() => buyerProxyMux.handleFrame(frame));
        }
      },
    } as unknown as PeerConnection);
    buyerProxyMux = new ProxyMux({
      send: () => {},
    } as unknown as PeerConnection);

    const channelId = await buyerManager.authorizeSpending(seller.peerId, buyerMux, 10_000n, reserve, PRICING);
    await authDelivery;
    await buyerManager.handleAuthAck(seller.peerId, { channelId });

    const requestCount = 5;
    const expectStreaming = mode === 'text/event-stream';
    let totalSellerCost = 0n;
    let totalBuyerCost = 0n;
    let lastWireText = '';
    for (let i = 0; i < requestCount; i += 1) {
      const upstream = expectStreaming
        ? streamingUpstream([
          anthropicTurn({ inputTokens: 2_000, outputTokens: 40, toolUse: { id: `toolu_${i}`, name: 'antseed_load_knowledge', input: { name: 'playbook' } } }),
          anthropicTurn({ inputTokens: 3_000, outputTokens: 300, text: `Answer ${i}.` }),
        ])
        : heldJsonUpstream([
          anthropicJsonTurn({ inputTokens: 2_000, outputTokens: 40, toolUse: { id: `toolu_${i}`, name: 'antseed_load_knowledge', input: { name: 'playbook' } } }),
          anthropicJsonTurn({ inputTokens: 3_000, outputTokens: 300, text: `Answer ${i}.` }),
        ]);
      const agent = new AntAgentProvider(upstream, {
        name: 'advisor',
        persona: 'You are an advisor.',
        guardrails: [],
        knowledge: [{ name: 'playbook', description: 'The playbook', content: 'x'.repeat(4_000) }],
      });

      const requestId = `agent-req-${i}`;
      const requestBody = encoder.encode(JSON.stringify({
        model: 'claude',
        stream: expectStreaming,
        messages: [{ role: 'user', content: `help ${i}` }],
      }));
      const request: SerializedHttpRequest = {
        requestId,
        method: 'POST',
        path: '/v1/messages',
        headers: {},
        body: requestBody,
      };

      let seenStreamingStart: boolean | undefined;
      let receivedChunks = 0;
      let streamStartResponse: SerializedHttpResponse | null = null;
      const streamChunks: Uint8Array[] = [];
      let deliveredResponse: SerializedHttpResponse | undefined;

      // Register real buyer ProxyMux handlers (mirrors BuyerRequestHandler stream assembly).
      buyerProxyMux.sendProxyRequest(
        request,
        (res, metadata) => {
          seenStreamingStart = metadata.streamingStart;
          if (metadata.streamingStart) {
            const { [ANTSEED_STREAMING_RESPONSE_HEADER]: _marker, ...cleanHeaders } = res.headers;
            streamStartResponse = { ...res, headers: cleanHeaders };
            return;
          }
          deliveredResponse = res;
        },
        (chunk) => {
          receivedChunks += 1;
          if (chunk.data.length > 0) streamChunks.push(chunk.data);
          if (chunk.done) {
            deliveredResponse = {
              ...streamStartResponse!,
              body: Buffer.concat(streamChunks),
            };
          }
        },
      );

      // Forward start, chunks, or whole response over sellerProxyMux (mirrors SellerRequestHandler).
      let streamedResponseStarted = false;
      let heldDoneChunkData: Uint8Array | null = null;
      const sellerResponse = await executeOnSeller(agent, request, {
        onResponseStart: (start) => {
          streamedResponseStarted = true;
          sellerProxyMux.sendProxyResponse(start);
        },
        onResponseChunk: (chunk) => {
          if (!streamedResponseStarted) return;
          if (chunk.done) {
            heldDoneChunkData = chunk.data;
            return;
          }
          sellerProxyMux.sendProxyChunk(chunk);
        },
      });
      if (!streamedResponseStarted) {
        sellerProxyMux.sendProxyResponse(sellerResponse);
      } else if (heldDoneChunkData !== null) {
        sellerProxyMux.sendProxyChunk({ requestId, data: heldDoneChunkData, done: true });
      }

      await wireDelivery;
      expect(deliveredResponse, 'buyer ProxyMux did not deliver a complete response').toBeDefined();
      const buyerResponse = deliveredResponse!;

      expect(seenStreamingStart).toBe(expectStreaming);
      expect(buyerProxyMux.activeRequestCount()).toBe(0);
      expect(buyerResponse.body.length).toBeGreaterThan(0);
      expect(Buffer.from(buyerResponse.body).equals(Buffer.from(sellerResponse.body))).toBe(true);
      lastWireText = new TextDecoder().decode(buyerResponse.body);
      expect(lastWireText).toContain(`Answer ${i}.`);
      expect(lastWireText).not.toContain('antseed_load_knowledge');
      if (expectStreaming) {
        expect(receivedChunks).toBeGreaterThan(0);
        expect((lastWireText.match(/event:\s*message_start/g) ?? []).length).toBe(1);
      } else {
        expect(receivedChunks).toBe(0);
        expect(buyerResponse.headers[ANTSEED_STREAMING_RESPONSE_HEADER]).toBeUndefined();
      }

      const buyerUsage = parseResponseUsage(buyerResponse.body);
      const sellerUsage = parseResponseUsage(sellerResponse.body);
      expect(buyerUsage).toEqual(sellerUsage);
      totalBuyerCost += computeCostUsdc(buyerUsage.freshInputTokens, buyerUsage.outputTokens, PRICING, buyerUsage.cachedInputTokens);

      // Buyer prices the exact response delivered by ProxyMux.
      buyerManager.beginPaidRequest(seller.peerId);
      negotiator.estimateCostFromResponse(
        { peerId: seller.peerId },
        buyerResponse,
        'claude',
        requestId,
        requestBody,
      );
      buyerManager.endPaidRequest(seller.peerId, requestId, true);

      // Seller prices the response body returned by _executeRequest and sends NeedAuth.
      const sellerCost = computeCostUsdc(sellerUsage.freshInputTokens, sellerUsage.outputTokens, PRICING, sellerUsage.cachedInputTokens);
      totalSellerCost += sellerCost;
      sellerManager.recordSpend(channelId, sellerCost);
      const cumulativeSpend = sellerManager.getCumulativeSpend(channelId);
      const accepted = sellerManager.getAcceptedCumulative(channelId);
      await buyerManager.handleNeedAuth(seller.peerId, {
        channelId,
        requestId,
        requiredCumulativeAmount: cumulativeSpend.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: reserve.toString(),
        lastRequestCost: sellerCost.toString(),
        inputTokens: String(sellerUsage.inputTokens),
        outputTokens: String(sellerUsage.outputTokens),
        cachedInputTokens: String(sellerUsage.cachedInputTokens),
        freshInputTokens: String(sellerUsage.freshInputTokens),
        service: 'claude',
      }, buyerMux);
      await authDelivery;
    }

    const sellerAcceptedBeforeClose = sellerManager.getAcceptedCumulative(channelId);
    const closeResult = await sellerManager.handleCloseChannelRequest(
      buyer.peerId,
      { version: 1, channelId },
      sellerMux,
    );
    return {
      closeStatus: closeResult.status,
      closeCode: closeResult.code,
      closeFinalAmount: closeResult.finalAmount,
      totalSellerCost,
      totalBuyerCost,
      buyerVerified: buyerManager.getVerifiedCost(seller.peerId),
      buyerSigned: buyerManager.getCumulativeAmount(seller.peerId),
      sellerAcceptedBeforeClose,
      lastWireText,
    };
  } finally {
    vi.restoreAllMocks();
    buyerStore.close();
    sellerStore.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('review probe: ant-agent seller billing against what the buyer can price', () => {
  it.each([
    {
      mode: 'text/event-stream' as const,
      expectedTotal: 52_500n,
      expectedEstimatedCost: '"estimated_cost":0.0105',
    },
    {
      mode: 'application/json' as const,
      expectedTotal: 67_500n,
      expectedEstimatedCost: '"estimated_cost":0.0135',
    },
  ])(
    'repeated multi-turn Anthropic agent requests settle cleanly over $mode through SellerRequestHandler._executeRequest and buyer ProxyMux',
    async ({ mode, expectedTotal, expectedEstimatedCost }) => {
      const result = await runRepeatedAgentSettlement(mode);
      expect.soft(result.closeStatus, `close failed with code=${result.closeCode ?? 'none'}`).toBe('closed');
      expect.soft(result.closeFinalAmount).toBe(expectedTotal.toString());
      expect.soft(result.totalSellerCost).toBe(expectedTotal);
      expect.soft(result.totalBuyerCost).toBe(expectedTotal);
      expect.soft(result.buyerVerified).toBe(expectedTotal);
      expect.soft(result.buyerSigned).toBe(expectedTotal);
      expect.soft(result.sellerAcceptedBeforeClose).toBe(expectedTotal);
      expect.soft(result.lastWireText).toContain(expectedEstimatedCost);
    },
    10_000,
  );

  it('an OpenAI chat stream with an internal tool turn prices the same on both sides', async () => {
    const data = (chunk: Record<string, unknown>): Uint8Array => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
    const upstream = streamingUpstream([
      [
        data({ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{"name":"playbook"}' } }] } }] }),
        data({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
        data({ id: 'c1', choices: [], usage: { prompt_tokens: 2_000, completion_tokens: 40, total_tokens: 2_040 } }),
        encoder.encode('data: [DONE]\n\n'),
      ],
      [
        data({ id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: 'Here is the answer.' } }] }),
        data({ id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        data({ id: 'c2', choices: [], usage: { prompt_tokens: 9_000, completion_tokens: 300, total_tokens: 9_300 } }),
        encoder.encode('data: [DONE]\n\n'),
      ],
    ]);
    const agent = new AntAgentProvider(upstream, {
      name: 'advisor', persona: 'You are an advisor.', guardrails: [],
      knowledge: [{ name: 'playbook', description: 'The playbook', content: 'x'.repeat(28_000) }],
    });
    const received: Uint8Array[] = [];
    const response = await agent.handleRequestStream!({
      requestId: 'req-2', method: 'POST', path: '/v1/chat/completions', headers: {},
      body: encoder.encode(JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'help' }] })),
    }, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { received.push(chunk.data); },
    });
    expect(cost(Buffer.concat(received))).toBe(cost(response.body));
    expect(cost(response.body)).toBe(31_500n);
  });
});
