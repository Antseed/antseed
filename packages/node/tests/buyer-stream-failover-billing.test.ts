import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet } from 'ethers';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import type { Identity } from '../src/p2p/identity.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { ConnectionState } from '../src/types/connection.js';
import { toPeerId, type PeerInfo } from '../src/types/peer.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

const RESERVE = 1_000_000n;
const ROLE = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n';
const FAILED = `${ROLE}event: error\ndata: upstream failed\n\n`;
const ANSWER = `${ROLE}data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n`;

const seller = (seed: string, usdPerMillion: number): PeerInfo => ({
  peerId: toPeerId(seed.repeat(40)),
  providers: ['openai'],
  lastSeen: 0,
  providerPricing: { openai: { defaults: { inputUsdPerMillion: usdPerMillion, outputUsdPerMillion: usdPerMillion } } },
  providerServiceApiProtocols: { openai: { services: { 'example-model': ['openai-chat-completions'] } } },
});
const first = seller('a', 1);
const next = seller('b', 2);

/** The buyer proxy tries the next seller only after a stream like these; the real request and payment code prices both. */
describe('billing of a stream that failed before content and was retried on another seller', () => {
  let dir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let handler: BuyerRequestHandler;
  /** What the seller asked next does: stream this text whole, or drop the connection after it. */
  let wire: { text: string; drop?: boolean };
  const mux = { sendSpendingAuth: vi.fn() } as unknown as PaymentMux;
  const channels = new Map<string, string>();

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'buyer-stream-failover-'));
    store = new ChannelStore(dir);
    const wallet = new Wallet('0x' + '11'.repeat(32));
    const identity: Identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: Buffer.from('11'.repeat(32), 'hex'), wallet };
    manager = new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress: '0x' + 'cc'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 500_000n,
      maxReserveAmountUsdc: RESERVE,
      dataDir: dir,
    }, store);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 10_000_000n, reserved: RESERVE });
    const negotiator = new BuyerPaymentNegotiator(identity, manager, null, null, store, {}, { emit: vi.fn() });
    for (const peer of [first, next]) {
      const id = await manager.authorizeSpending(peer.peerId, mux, 10_000n, RESERVE, peer.providerPricing!.openai!.defaults);
      await manager.handleAuthAck(peer.peerId, { channelId: id });
      channels.set(peer.peerId, id);
    }
    const listeners = new Set<(state: ConnectionState) => void>();
    const conn = {
      state: ConnectionState.Open, send: vi.fn(),
      on: (_event: string, listener: (state: ConnectionState) => void) => listeners.add(listener),
      off: (_event: string, listener: (state: ConnectionState) => void) => listeners.delete(listener),
    };
    handler = new BuyerRequestHandler({}, {
      localPeerId: identity.peerId,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => conn as never,
      getMux: () => ({
        cancelProxyRequest: vi.fn(),
        activeRequestCount: () => 0,
        sendProxyRequest: (req: SerializedHttpRequest, onResponse: (response: SerializedHttpResponse, meta: { streamingStart: boolean }) => void, onChunk: (chunk: { requestId: string; data: Uint8Array; done: boolean }) => void) => {
          const { requestId } = req;
          onResponse({ requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() }, { streamingStart: true });
          onChunk({ requestId, data: Buffer.from(wire.text), done: false });
          if (wire.drop) for (const listener of [...listeners]) listener(ConnectionState.Closed);
          else onChunk({ requestId, data: new Uint8Array(), done: true });
        },
      } as never),
      getVerificationMux: () => ({ waitForResponseAuth: () => new Promise(() => {}) } as never),
      registerPaymentMux: vi.fn(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = (peer: PeerInfo, requestId: string, answer: typeof wire) => {
    wire = answer;
    return handler.sendRequest(peer, {
      requestId, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: 'example-model', stream: true, messages: [{ role: 'user', content: 'x'.repeat(4_000) }] })),
    }, { onResponseStart: () => {}, onResponseChunk: () => {} }).catch(() => null);
  };
  /** The seller's report after its stream: what it charges for `requestId`, asking for `required` in total. */
  const report = (peer: PeerInfo, requestId: string, cost: number, required: number) => manager.handleNeedAuth(peer.peerId, {
    channelId: channels.get(peer.peerId)!, requestId, lastRequestCost: String(cost), inputTokens: '1000', outputTokens: '100',
    requiredCumulativeAmount: String(required), currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
  }, mux);
  const signed = (peer: PeerInfo): bigint => manager.getCumulativeAmount(peer.peerId);

  for (const [name, failure] of [['an error event', { text: FAILED }], ['a dropped connection', { text: ROLE, drop: true }]] as const) {
    it(`${name}: the failed seller's stream costs nothing, and the next seller is paid its own price once`, async () => {
      await ask(first, 'attempt-1', failure);
      await ask(next, 'attempt-2', { text: ANSWER });
      // The failed seller's report lands while the next seller's request is not settled yet. It asks for 40 it is owed for other work.
      await report(first, 'attempt-1', 0, 40);
      await report(next, 'attempt-2', 2_200, 2_200);

      expect(manager.getVerifiedCost(first.peerId), 'verified a cost for the failed stream').toBe(0n);
      expect(signed(first), 'signed for the failed stream').toBe(40n);
      expect(manager.getVerifiedCost(next.peerId)).toBe(2_200n);
      expect(signed(next)).toBe(2_200n);
      // Neither seller can charge for the other's attempt, nor for its own a second time.
      await report(first, 'attempt-2', 1_100, 1_140);
      await report(next, 'attempt-1', 2_200, 4_400);
      await report(next, 'attempt-2', 2_200, 4_400);
      expect([signed(first), signed(next)]).toEqual([40n, 2_200n]);
    });
  }

  it('a late report from the failed seller leaves the next seller\'s billing record alone, because each attempt has its own ID', async () => {
    await ask(first, 'attempt-1', { text: FAILED });
    await ask(next, 'attempt-2', { text: ROLE, drop: true });
    await report(first, 'attempt-1', 0, 40);
    expect(manager.getRequestBilling('attempt-2')?.context.sellerPeerId).toBe(next.peerId);
  });
});
