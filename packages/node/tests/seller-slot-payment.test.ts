import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, ProviderSlotAnswer } from '../src/interfaces/seller-provider.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { MessageType } from '../src/types/protocol.js';

const BUYER = 'b'.repeat(40);
const COST = 1_000n;

/** A buyer's payment channel, whose state a test changes while a request waits for a slot. */
function makeChannel() {
  return { id: 'session-1', open: true, spent: 0n, accepted: 0n, reserveMax: 1_000_000n, blocked: false, closing: false, stopped: false, oneOffClosing: false };
}

function makeSeller(acquireSlot: Provider['acquireSlot'], options: { video?: boolean; overdraft?: bigint } = {}) {
  const channel = makeChannel();
  const log: string[] = [];
  const claimed = new Set<string>();
  const spm = {
    get connectionsClosed() { return channel.stopped; },
    hasSession: () => !options.video && channel.open,
    getChannelByPeer: () => (!options.video && channel.open ? { sessionId: channel.id, authMax: '1000000' } : null),
    getAcceptedCumulative: () => channel.accepted,
    getCumulativeSpend: () => channel.spent,
    getEffectiveReserveMax: () => channel.reserveMax,
    getReserveMax: () => channel.reserveMax,
    refreshReserveMaxFromChain: async () => channel.reserveMax,
    isChannelBlocked: () => channel.blocked,
    hasClosingChannel: () => channel.closing,
    waitForClosingChannel: vi.fn(async () => false),
    waitForPendingAuths: async () => {},
    awaitAcceptedAtLeast: vi.fn(async (_id: string, amount: bigint) => {
      log.push('waited for a signature');
      channel.accepted = amount;
      return true;
    }),
    isTopUpRunning: () => false,
    isTopUpPendingFor: () => false,
    waitForTopUp: async () => true,
    getPaymentRequirements: () => ({ minBudgetPerRequest: '10000', suggestedAmount: '1000000' }),
    closeSessionWhenIdle: vi.fn(async () => {}),
    beginBillableRequest: vi.fn(() => { log.push('billable'); }),
    endBillableRequest: vi.fn(() => { log.push('billed'); }),
    recordSpend: vi.fn((_id: string, cost: bigint) => { channel.spent += cost; }),
    getOneOffChannelForRequest: (_buyer: string, requestId: string) => ({ sessionId: `one-off-${requestId}` }),
    oneOffChannelCovers: () => true,
    claimOneOffChannel: (id: string) => !claimed.has(id) && Boolean(claimed.add(id)),
    fundOneOffCreate: async () => true,
    isOneOffChannel: (id: string) => id.startsWith('one-off-'),
    oneOffCreateAcceptable: () => !channel.oneOffClosing,
    markOneOffCreateAccepted: vi.fn(),
    closeOneOffChannel: vi.fn(async () => true),
  };
  const provider: Provider = {
    name: 'p', services: ['test-model'], maxConcurrency: 1,
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    ...(options.video ? {
      serviceApiProtocols: { 'test-model': ['venice-video'] },
      serviceUnitBillingModels: { 'test-model': { 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } } },
    } : {}),
    getCapacity: () => ({ current: 0, max: 1 }),
    handleRequest: vi.fn(async (req) => {
      log.push('ran');
      return {
        requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(options.video ? { queue_id: 'job', status: 'QUEUED' } : { choices: [], usage: { prompt_tokens: 500, completion_tokens: 500 } })),
      };
    }),
    ...(acquireSlot ? { acquireSlot } : {}),
  };
  const handler = new SellerRequestHandler({
    identity: { peerId: 's'.repeat(40), privateKey: new Uint8Array(32).fill(7) } as any,
    providers: [provider], sellerPaymentManager: spm as any, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false,
    ...(options.overdraft !== undefined ? { reserveEstimateOverdraftUsdc: options.overdraft } : {}),
    ...(options.video ? { resourceOwnershipStore: new ResourceOwnershipStore(join(mkdtempSync(join(tmpdir(), 'antseed-slot-')), 'metering.db')) } : {}),
  });
  const frames: Uint8Array[] = [];
  const conn = { send: (frame: Uint8Array) => { frames.push(frame); }, on: () => {}, hasRemoteCapability: () => false, remoteAddress: '203.0.113.7' };
  const sendNeedAuth = vi.fn(() => { log.push('need-auth'); });
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired: vi.fn() } as any);
  const send = (requestId = 'req-1') => mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({
    requestId, method: 'POST', path: options.video ? '/api/v1/video/queue' : '/v1/chat/completions', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(options.video ? { model: 'test-model', prompt: 'a cat', duration: '5s' } : { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] })),
  }) });
  const answers = () => frames.map((frame) => decodeFrame(frame)!.message)
    .filter((message) => message.type === MessageType.HttpResponse)
    .map((message) => {
      const { requestId, statusCode, headers, body } = decodeHttpResponse(message.payload);
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: string | { code: string } };
      return { requestId, status: statusCode, code: typeof parsed.error === 'object' ? parsed.error.code : parsed.error, headers };
    });
  return { channel, spm, provider, mux, log, send, answers };
}

/** A slot granted by hand, so a test decides what happens while the request waits. */
function makeQueue() {
  const release = vi.fn();
  const waiting: Array<(answer: ProviderSlotAnswer) => void> = [];
  const signals: Array<AbortSignal | undefined> = [];
  const acquireSlot = vi.fn((_req: unknown, signal?: AbortSignal) => {
    signals.push(signal);
    return new Promise<ProviderSlotAnswer>((resolve) => { waiting.push(resolve); });
  });
  return { acquireSlot, release, signals, grant: () => waiting.shift()!({ slot: { release } }), refuse: () => waiting.shift()!({ refused: 'cold_full' }) };
}

describe('payment around a provider slot', () => {
  it('finishes every payment wait before it asks for a slot, and holds the slot until the request is billed', async () => {
    const release = vi.fn(() => { seller.log.push('released'); });
    const seller = makeSeller(async () => { seller.log.push('slot'); return { slot: { release } }; });
    seller.channel.spent = 5n;
    await seller.send();
    expect(seller.log).toEqual(['need-auth', 'waited for a signature', 'slot', 'billable', 'ran', 'need-auth', 'billed', 'released']);
    expect(seller.spm.recordSpend.mock.calls).toEqual([['session-1', COST]]);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ['no channel', (c: ReturnType<typeof makeChannel>) => { c.open = false; }, 402, 0],
    ['a used-up channel', (c: ReturnType<typeof makeChannel>) => { c.spent = c.accepted = c.reserveMax; }, 402, 1],
    ['a closing channel', (c: ReturnType<typeof makeChannel>) => { c.closing = true; }, 503, 0],
  ])('answers %s itself, without a slot', async (_name, change, status, closes) => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    change(seller.channel);
    await seller.send();
    expect(seller.answers().map((answer) => answer.status)).toEqual([status]);
    expect(seller.spm.closeSessionWhenIdle).toHaveBeenCalledTimes(closes);
    expect(queue.acquireSlot).not.toHaveBeenCalled();
  });

  it.each<[string, (seller: ReturnType<typeof makeSeller>) => void]>([
    ['another request spent more than is signed', ({ channel }) => { channel.spent = 10n; }],
    ['the reserve was used up', ({ channel }) => { channel.spent = channel.accepted = channel.reserveMax; }],
    ['the channel was blocked', ({ channel }) => { channel.blocked = true; }],
    ['the channel started closing', ({ channel }) => { channel.closing = true; }],
    ['the channel closed', ({ channel }) => { channel.open = false; }],
    ['a new channel replaced it', ({ channel }) => { channel.id = 'session-2'; }],
    ['the seller stopped', ({ channel }) => { channel.stopped = true; }],
    ['the buyer left', ({ mux }) => { mux.abortRequests(); }],
  ])('gives the slot back with a retryable answer when %s during the wait', async (_name, change) => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    change(seller);
    queue.grant();
    await sent;
    expect(seller.answers()).toMatchObject([{ status: 503, code: 'payment_pending', headers: { 'retry-after': '1' } }]);
    expect(queue.release).toHaveBeenCalledOnce();
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
    expect(seller.spm.beginBillableRequest).not.toHaveBeenCalled();
    // Never the exhausted answer or a wait from here: the retry goes through the full check.
    expect(seller.spm.closeSessionWhenIdle).not.toHaveBeenCalled();
    expect(seller.spm.waitForClosingChannel).not.toHaveBeenCalled();
    expect(seller.spm.awaitAcceptedAtLeast).not.toHaveBeenCalled();
  });

  it('serves with a slot exactly the channels the check before it would serve', async () => {
    const amounts = [0n, 10n, 500_000n, 1_000_000n];
    const outcomes = { served: 0, refused: 0 };
    for (const overdraft of [undefined, 0n, 50_000n]) for (const spent of amounts) for (const accepted of amounts) for (const reserveMax of [0n, 10n, 500_000n, 1_000_000n]) for (const blocked of [false, true]) {
      const state = { spent, accepted, reserveMax, blocked };
      const before = makeSeller(undefined, { overdraft });
      before.spm.awaitAcceptedAtLeast.mockResolvedValue(false);
      Object.assign(before.channel, state);
      await before.send();
      // The same state, reached only while the request held no slot yet.
      const during = makeSeller(async () => { Object.assign(during.channel, state); return { slot: { release: () => {} } }; }, { overdraft });
      await during.send();
      const [first, second] = [before, during].map((seller) => seller.answers()[0]!.status === 200);
      expect({ ...state, overdraft, served: second }).toEqual({ ...state, overdraft, served: first });
      outcomes[first ? 'served' : 'refused'] += 1;
    }
    expect(outcomes.served).toBeGreaterThan(20);
    expect(outcomes.refused).toBeGreaterThan(20);
  });

  it('refuses a full provider\'s request with 429 and charges nothing', async () => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    queue.refuse();
    await sent;
    expect(seller.answers()).toMatchObject([{ status: 429, code: 'seller_busy', headers: { 'x-antseed-lane-refusal': 'cold_full' } }]);
    expect(seller.spm.recordSpend).not.toHaveBeenCalled();
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
  });

  it('frees the slot when the provider fails', async () => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    vi.mocked(seller.provider.handleRequest).mockRejectedValue(new Error('upstream down'));
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    queue.grant();
    await sent;
    expect(queue.release).toHaveBeenCalledOnce();
    expect(seller.spm.endBillableRequest).toHaveBeenCalledOnce();
  });

  it.each(['refused', 'its channel closing'])('closes a video\'s one-off channel once when the create ends %s, not by a second attempt', async (how) => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot, { video: true });
    const first = seller.send('video-1');
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    // The same create again while the first waits: it owns nothing, so it closes nothing.
    await seller.send('video-1');
    expect(seller.answers()).toMatchObject([{ status: 409, code: 'one_off_channel_used' }]);
    expect(seller.spm.closeOneOffChannel).not.toHaveBeenCalled();
    if (how === 'refused') queue.refuse();
    else { seller.channel.oneOffClosing = true; queue.grant(); }
    await first;
    expect(seller.answers()[1]!.status).toBe(how === 'refused' ? 429 : 503);
    expect(seller.spm.closeOneOffChannel.mock.calls).toEqual([['one-off-video-1', 'seller busy']]);
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
  });
});
