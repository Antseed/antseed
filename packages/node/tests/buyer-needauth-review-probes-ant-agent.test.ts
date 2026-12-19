import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import { BuyerRequestHandler } from '@antseed/buyer-core';
import { parseResponseUsage } from '../src/utils/response-usage.js';
import { computeCostUsdc } from '../src/payments/pricing.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { VerificationMux } from '../src/verification/index.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import { toPeerId, type PeerInfo } from '../src/types/peer.js';
import { METADATA_VERSION } from '../src/discovery/peer-metadata.js';
import type { NeedAuthPayload } from '@antseed/protocol/messages';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '../src/types/http.js';
import { connectionPair, wireFrames } from './helpers/framed-connection.js';
import { fakeChannelChain } from './helpers/fake-channel-chain.js';

/**
 * Review probe: what an ant-agent seller bills for a multi-turn Anthropic
 * request with an internal tool turn, against what the buyer receives through
 * production BuyerRequestHandler.sendRequest and SellerRequestHandler.handleConnection
 * over the framed-connection fixture for both text/event-stream and held
 * application/json responses.
 */

const PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
const encoder = new TextEncoder();

/** One Anthropic SSE event, as one upstream chunk. */
const event = (name: string, data: Record<string, unknown>): Uint8Array =>
  encoder.encode(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`);

/** One upstream Anthropic turn: its usage, and a tool call or a text answer. */
interface AnthropicTurn {
  inputTokens: number;
  outputTokens: number;
  toolUse?: { id: string; name: string; input: unknown };
  text?: string;
}

function anthropicTurn(options: AnthropicTurn): Uint8Array[] {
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

function anthropicJsonTurn(options: AnthropicTurn): Uint8Array {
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
    name: 'anthropic',
    services: ['claude'],
    pricing: { defaults: PRICING, services: { claude: PRICING } },
    serviceApiProtocols: { claude: ['anthropic-messages'] },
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
      // internal tool turn; SellerRequestHandler holds JSON starts/chunks and
      // sends only the final response body whole.
      callbacks?.onResponseStart(response);
    }
    return response;
  };
  return {
    name: 'anthropic',
    services: ['claude'],
    pricing: { defaults: PRICING, services: { claude: PRICING } },
    serviceApiProtocols: { claude: ['anthropic-messages'] },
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

type AgentSettlementMode = 'text/event-stream' | 'application/json';

async function runRepeatedAgentSettlement(mode: AgentSettlementMode): Promise<{
  closeStatus: string;
  closeCode: string | undefined;
  closeFinalAmount: string | undefined;
  needAuthCount: number;
  needAuthCostSum: bigint;
  totalBuyerCost: bigint;
  buyerVerified: bigint;
  buyerSigned: bigint;
  sellerAcceptedBeforeClose: bigint;
  lastWireText: string;
}> {
  const tempDir = mkdtempSync(join(tmpdir(), 'ant-agent-settlement-'));
  const buyerStore = new ChannelStore(join(tempDir, 'buyer'));
  const sellerStore = new ChannelStore(join(tempDir, 'seller'));
  const ownership = new ResourceOwnershipStore(join(tempDir, 'ownership'));
  const makeIdentity = (): Identity => identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
  const buyer = makeIdentity();
  const seller = makeIdentity();
  const chainId = 31337;
  const channelsContractAddress = '0x' + 'cc'.repeat(20);
  const reserve = 1_000_000n;
  const deposit = 10_000_000n;
  const overdraftWindow = 10_000n;
  const expectStreaming = mode === 'text/event-stream';

  let negotiator: BuyerPaymentNegotiator | null = null;
  try {
    const sellerManager = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      channelsContractAddress,
      chainId,
      dataDir: join(tempDir, 'seller'),
      minBudgetPerRequest: '10000',
      suggestedReserveAmount: reserve.toString(),
    }, sellerStore);
    fakeChannelChain(sellerManager.channelsClient, {
      buyerAddress: buyer.wallet.address,
      sellerAddress: seller.wallet.address,
      firstSignCap: reserve,
    });

    // Each request runs a fresh AntAgentProvider (multi-turn internal tool call
    // followed by final answer) behind production SellerRequestHandler.
    let agentCallIndex = 0;
    const makeAgentForRequest = (): AntAgentProvider => {
      const i = agentCallIndex++;
      const turns: AnthropicTurn[] = [
        { inputTokens: 2_000, outputTokens: 40, toolUse: { id: `toolu_${i}`, name: 'antseed_load_knowledge', input: { name: 'playbook' } } },
        { inputTokens: 3_000, outputTokens: 300, text: `Answer ${i}.` },
      ];
      const upstream = expectStreaming
        ? streamingUpstream(turns.map(anthropicTurn))
        : heldJsonUpstream(turns.map(anthropicJsonTurn));
      return new AntAgentProvider(upstream, {
        name: 'advisor',
        persona: 'You are an advisor.',
        guardrails: [],
        knowledge: [{ name: 'playbook', description: 'The playbook', content: 'x'.repeat(4_000) }],
      });
    };
    const provider: Provider = {
      name: 'anthropic',
      services: ['claude'],
      pricing: { defaults: PRICING, services: { claude: PRICING } },
      serviceApiProtocols: { claude: ['anthropic-messages'] },
      maxConcurrency: 4,
      getCapacity: () => ({ current: 0, max: 4 }),
      handleRequest: (req) => makeAgentForRequest().handleRequest(req),
      handleRequestStream: (req, callbacks) => makeAgentForRequest().handleRequestStream!(req, callbacks),
    };

    const { buyerSide, sellerSide } = connectionPair();
    const sellerPay = new PaymentMux(sellerSide);
    const sellerVer = new VerificationMux(sellerSide);
    const sentNeedAuths: NeedAuthPayload[] = [];
    const origSendNeedAuth = sellerPay.sendNeedAuth.bind(sellerPay);
    vi.spyOn(sellerPay, 'sendNeedAuth').mockImplementation((payload: NeedAuthPayload) => {
      sentNeedAuths.push(payload);
      origSendNeedAuth(payload);
    });
    sellerPay.onSpendingAuth((payload) => {
      void sellerManager.handleSpendingAuth(buyer.peerId, payload, sellerPay);
    });
    sellerPay.onCloseChannelRequest((payload) => {
      void sellerManager.handleCloseChannelRequest(buyer.peerId, payload, sellerPay).then((result) => {
        sellerPay.sendCloseChannelResult(result);
      });
    });

    const sellerHandler = new SellerRequestHandler({
      identity: seller,
      providers: [provider],
      sellerPaymentManager: sellerManager,
      sessionTracker: null,
      channelsClient: sellerManager.channelsClient,
      announcer: null,
      emit: () => false,
      resourceOwnershipStore: ownership,
    });
    const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, buyer.peerId, sellerPay, sellerVer);
    wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPay, verification: sellerVer });

    const buyerManager = new BuyerPaymentManager(buyer, {
      rpcUrl: 'http://127.0.0.1:1',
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
    const depositsClient = {
      getBuyerBalance: vi.fn(async () => ({ available: deposit - reserve, reserved: reserve, lastActivityAt: 0n })),
    };
    negotiator = new BuyerPaymentNegotiator(
      buyer,
      buyerManager,
      depositsClient as never,
      sellerManager.channelsClient,
      buyerStore,
      {},
      { emit: vi.fn() },
    );
    const buyerPay = negotiator.getOrCreatePaymentMux(toPeerId(seller.peerId), buyerSide);
    const buyerProxy = new ProxyMux(buyerSide);
    const buyerVer = new VerificationMux(buyerSide);
    wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPay, verification: buyerVer });

    const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
      localPeerId: buyer.peerId,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => buyerSide,
      getMux: () => buyerProxy,
      getVerificationMux: () => buyerVer,
      registerPaymentMux: () => {},
    });

    const peerView: PeerInfo = {
      peerId: toPeerId(seller.peerId),
      lastSeen: Date.now(),
      providers: ['anthropic'],
      defaultInputUsdPerMillion: PRICING.inputUsdPerMillion,
      defaultOutputUsdPerMillion: PRICING.outputUsdPerMillion,
      providerPricing: { anthropic: { defaults: PRICING, services: { claude: PRICING } } },
      providerServiceApiProtocols: { anthropic: { services: { claude: ['anthropic-messages'] } } },
      metadata: {
        peerId: toPeerId(seller.peerId),
        version: METADATA_VERSION,
        providers: [{
          provider: 'anthropic',
          services: ['claude'],
          defaultPricing: PRICING,
          servicePricing: { claude: PRICING },
          serviceApiProtocols: { claude: ['anthropic-messages'] },
          maxConcurrency: 4,
        }],
        region: 'us',
        timestamp: Date.now(),
        signature: '00',
      },
    };

    const settleAsync = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        await negotiator!.drainPendingNeedAuth();
        await sellerManager.waitForPendingAuths(buyer.peerId);
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    const requestCount = 5;
    let totalBuyerCost = 0n;
    let lastWireText = '';
    for (let i = 0; i < requestCount; i += 1) {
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
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'anthropic' },
        body: requestBody,
      };

      let receivedChunks = 0;
      let sawStart = false;
      const buyerResponse = await buyerHandler.sendRequest(peerView, request, {
        onResponseStart: () => { sawStart = true; },
        onResponseChunk: () => { receivedChunks += 1; },
      });
      await settleAsync();

      expect(buyerResponse.statusCode).toBe(200);
      expect(buyerProxy.activeRequestCount()).toBe(0);
      expect(buyerResponse.body.length).toBeGreaterThan(0);
      lastWireText = new TextDecoder().decode(buyerResponse.body);
      expect(lastWireText).toContain(`Answer ${i}.`);
      expect(lastWireText).not.toContain('antseed_load_knowledge');
      if (expectStreaming) {
        expect(sawStart).toBe(true);
        expect(receivedChunks).toBeGreaterThan(0);
        expect((lastWireText.match(/event:\s*message_start/g) ?? []).length).toBe(1);
      } else {
        expect(receivedChunks).toBe(0);
        expect(buyerResponse.headers[ANTSEED_STREAMING_RESPONSE_HEADER]).toBeUndefined();
      }

      const buyerUsage = parseResponseUsage(buyerResponse.body);
      totalBuyerCost += computeCostUsdc(
        buyerUsage.freshInputTokens,
        buyerUsage.outputTokens,
        PRICING,
        buyerUsage.cachedInputTokens,
      );
    }

    const activeChannelId = buyerManager.getActiveSession(seller.peerId)!.sessionId;
    const buyerVerified = buyerManager.getVerifiedCost(seller.peerId);
    const buyerSigned = buyerManager.getCumulativeAmount(seller.peerId);
    const sellerAcceptedBeforeClose = sellerManager.getAcceptedCumulative(activeChannelId);
    const closeResult = await negotiator.requestChannelClose(toPeerId(seller.peerId), buyerSide);

    const deliveryNeedAuths = sentNeedAuths.filter((frame) => frame.lastRequestCost != null);
    const needAuthCostSum = deliveryNeedAuths.reduce((sum, frame) => sum + BigInt(frame.lastRequestCost!), 0n);

    return {
      closeStatus: closeResult.status,
      closeCode: closeResult.code,
      closeFinalAmount: closeResult.finalAmount,
      needAuthCount: deliveryNeedAuths.length,
      needAuthCostSum,
      totalBuyerCost,
      buyerVerified,
      buyerSigned,
      sellerAcceptedBeforeClose,
      lastWireText,
    };
  } finally {
    negotiator?.cleanup();
    vi.restoreAllMocks();
    buyerStore.close();
    sellerStore.close();
    ownership.close();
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
    'repeated multi-turn Anthropic agent requests settle cleanly over $mode through production SellerRequestHandler and BuyerRequestHandler',
    async ({ mode, expectedTotal, expectedEstimatedCost }) => {
      const result = await runRepeatedAgentSettlement(mode);
      expect.soft(result.closeStatus, `close failed with code=${result.closeCode ?? 'none'}`).toBe('closed');
      expect.soft(result.closeFinalAmount).toBe(expectedTotal.toString());
      expect.soft(result.needAuthCount).toBe(5);
      expect.soft(result.needAuthCostSum).toBe(expectedTotal);
      expect.soft(result.totalBuyerCost).toBe(expectedTotal);
      expect.soft(result.buyerVerified).toBe(expectedTotal);
      expect.soft(result.buyerSigned).toBe(expectedTotal);
      expect.soft(result.sellerAcceptedBeforeClose).toBe(expectedTotal);
      expect.soft(result.lastWireText).toContain(expectedEstimatedCost);
    },
    30_000,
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
