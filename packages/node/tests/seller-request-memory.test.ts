import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { FreeTierStakeResolver } from '../src/payments/free-tier-stake-resolver.js';
import { SellerFreeTierLimiter } from '../src/payments/seller-free-tier-limiter.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { billedRequestBody } from '../src/requested-service.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const HEADERS = { 'content-type': 'application/json' };

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

/** The heap in use once everything unreferenced is collected. Byte arrays are not part of it. */
async function heapInUse(): Promise<number> {
  await new Promise((resolve) => setImmediate(resolve));
  collectGarbage();
  collectGarbage();
  return getHeapStatistics().used_heap_size;
}

/** A JSON body of many small values, about 6 MB: parsed, it takes many times its size in heap. */
function bodyOfSmallValues(fields: Record<string, unknown>): Uint8Array {
  return encoder.encode(`${JSON.stringify(fields).slice(0, -1)},"a":[${'{},'.repeat(2_000_000)}{}]}`);
}

/** A chain read that waits: `reached` resolves once it is asked, and it answers after `release`. */
function waitingRead<T>(value: T) {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release, read: async (): Promise<T> => { reach(); await released; return value; } };
}

/** Serves one request, after `first` when given (left running), and measures the heap it holds while `chainRead` waits. */
async function serveWhileWaiting(options: {
  path: string;
  body: Uint8Array;
  first?: Uint8Array;
  chainRead: { reached: Promise<void>; release: () => void };
  provider?: Partial<Provider>;
  deps?: Record<string, unknown>;
}): Promise<{ statusCode: number; heldBytes: number }> {
  const upstream = waitingRead(undefined);
  const provider: Provider = {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    maxConcurrency: 2,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => {
      await upstream.read();
      return { requestId: request.requestId, statusCode: 200, headers: HEADERS, body: encoder.encode('{}') };
    }),
    getCapacity: () => ({ current: 0, max: 2 }),
    ...options.provider,
  };
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider],
    sellerPaymentManager: {
      hasSession: () => false,
      getChannelByPeer: () => null,
      getPaymentRequirements: () => ({ minBudgetPerRequest: '0', suggestedAmount: '0' }),
      getOneOffChannelForRequest: () => null,
      videoJobHold: () => null,
      oneOffRetryAfterSeconds: () => null,
      registerOneOffPlan: () => null,
    },
    sessionTracker: null,
    channelsClient: {},
    announcer: null,
    emit: () => false,
    ...options.deps,
  } as any);
  const conn = { on: vi.fn(), send: vi.fn(), hasRemoteCapability: vi.fn(() => false), remoteAddress: '127.0.0.1' };
  const { mux } = handler.handleConnection(
    conn as any,
    '22'.repeat(20),
    { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    new VerificationMux(conn as any),
  );
  const frame = (messageId: number, requestId: string, body: Uint8Array) => ({
    type: MessageType.HttpRequest, messageId, payload: encodeHttpRequest({ requestId, method: 'POST', path: options.path, headers: HEADERS, body }),
  });
  let running: Promise<void> | undefined;
  if (options.first) {
    running = mux.handleFrame(frame(1, 'first', options.first)) as Promise<void>;
    await upstream.reached;
  }
  const measured = frame(2, 'measured', options.body);
  const before = await heapInUse();
  const served = mux.handleFrame(measured);
  await Promise.race([options.chainRead.reached, served.then(() => { throw new Error('answered without the chain read'); })]);
  const heldBytes = await heapInUse() - before;
  options.chainRead.release();
  await served;
  upstream.release();
  await running;
  const answer = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message)
    .filter((m) => m.type === MessageType.HttpResponse).map((m) => decodeHttpResponse(m.payload)).find((r) => r.requestId === 'measured')!;
  return { statusCode: answer.statusCode, heldBytes };
}

// Only a request's bytes count toward the seller's limit on requests in flight, so what a waiting
// request holds beside them, its parsed fields or its text, must stay far below their size.
describe('the memory a request holds while the seller waits', () => {
  it('holds only bytes for a request body it has read', async () => {
    const body = bodyOfSmallValues({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] });
    const before = await heapInUse();
    const billed = billedRequestBody({ headers: HEADERS, body });
    const held = await heapInUse() - before;
    if (billed.service === null) throw new Error(billed.refusal.message);
    expect(held).toBeLessThan(body.length / 4);
    expect(billed.promptTokens?.()).toBeGreaterThan(1_000_000);
    expect(await heapInUse() - before).toBeLessThan(body.length / 4);
  });

  it('holds only bytes while a free request waits for the staked standing', async () => {
    const body = bodyOfSmallValues({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] });
    const chainRead = waitingRead(1);
    const freeTier = new SellerFreeTierLimiter({ maxRequestsPerAddress: 10, newBuyerMaxInputTokens: 50_000, stakeTiers: [{ minPower: 1, multiplier: 2 }] });
    freeTier.setStakeResolver(new FreeTierStakeResolver({ sellerAgentId: chainRead.read, currentEpoch: async () => 1, stakerPositions: async () => [] } as any), 8453);
    const { statusCode, heldBytes } = await serveWhileWaiting({ path: '/v1/chat/completions', body, chainRead, deps: { sellerFreeTierLimiter: freeTier } });
    expect(heldBytes).toBeLessThan(body.length / 4);
    // The prompt is still counted after the wait.
    expect(statusCode).toBe(403);
  });

  it('holds only bytes while a video create without a token price waits for its channel plan', async () => {
    const body = bodyOfSmallValues({ model: 'test-model', prompt: 'a cat', duration: '5s', resolution: '1080p' });
    const chainRead = waitingRead(1_000_000n);
    const { statusCode, heldBytes } = await serveWhileWaiting({
      path: '/api/v1/video/queue',
      body,
      chainRead,
      provider: {
        serviceApiProtocols: { 'test-model': ['venice-video'] },
        serviceUnitBillingModels: { 'test-model': { 'venice-video': { version: 1, components: [{ unit: 'video_generations', priceUsd: 4.2 }] } } },
      } as Partial<Provider>,
      deps: {
        channelsClient: { getFirstSignCap: chainRead.read, getTopUpSettledThresholdBps: async () => 8_500n },
        resourceOwnershipStore: { getOwner: () => null },
      },
    });
    expect(heldBytes).toBeLessThan(body.length / 4);
    expect(statusCode).toBe(402);
  });

  /** A buyer with an open channel it has not signed a payment on, whose reserve one request in flight nearly fills. */
  const unpaidChannel = (firstPayment: () => Promise<unknown>) => ({
    hasSession: () => true,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: '0x' + 'ab'.repeat(32), authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => 0n,
    getCumulativeSpend: () => 0n,
    getEffectiveReserveMax: () => 1_500_000n,
    getReserveMax: () => 1_500_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: () => {},
    awaitAcceptedAtLeast: firstPayment,
  });

  it('holds only bytes while a request with only a unit price waits for room on an unpaid channel', async () => {
    const image = { model: 'test-model', prompt: 'a cat', n: 1 };
    const body = bodyOfSmallValues(image);
    const firstPayment = waitingRead(false);
    const { statusCode, heldBytes } = await serveWhileWaiting({
      path: '/v1/images/generations',
      first: encoder.encode(JSON.stringify(image)),
      body,
      chainRead: firstPayment,
      provider: {
        serviceApiProtocols: { 'test-model': ['openai-images'] },
        serviceUnitBillingModels: { 'test-model': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 1 }] } } },
      } as Partial<Provider>,
      deps: { sellerPaymentManager: unpaidChannel(firstPayment.read) },
    });
    expect(heldBytes).toBeLessThan(body.length / 4);
    expect(statusCode).toBe(429);
  });
});
