import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, ProviderSlotAnswer } from '../src/interfaces/seller-provider.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, MessageType, type ResponseAuthPayload } from '../src/types/protocol.js';
import { SellerFreeTierLimiter } from '../src/payments/seller-free-tier-limiter.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { VerificationMux } from '../src/verification/index.js';
import { verifyResponseAuth } from '../src/verification/response-auth.js';

const BUYER = 'b'.repeat(40);
const SELLER = identityFromPrivateKeyHex('11'.repeat(32));
const COST = 1_000n;

/** A buyer's payment channel, whose state a test changes while a request waits for a slot. */
function makeChannel() {
  return { id: 'session-1', open: true, spent: 0n, accepted: 0n, reserveMax: 1_000_000n, blocked: false, closing: false, stopped: false, oneOffClosing: false };
}

function makeSeller(acquireSlot: Provider['acquireSlot'], options: { video?: boolean; overdraft?: bigint; price?: number; freeTier?: SellerFreeTierLimiter; refusesNewBuyer?: Provider['refusesNewBuyer'] } = {}) {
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
    pricing: { defaults: { inputUsdPerMillion: options.price ?? 1, outputUsdPerMillion: options.price ?? 1 } },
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
    ...(options.refusesNewBuyer ? { refusesNewBuyer: options.refusesNewBuyer } : {}),
  };
  const handler = new SellerRequestHandler({
    identity: SELLER,
    providers: [provider], sellerPaymentManager: spm as any, sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false,
    ...(options.freeTier ? { sellerFreeTierLimiter: options.freeTier } : {}),
    ...(options.overdraft !== undefined ? { reserveEstimateOverdraftUsdc: options.overdraft } : {}),
    ...(options.video ? { resourceOwnershipStore: new ResourceOwnershipStore(join(mkdtempSync(join(tmpdir(), 'antseed-slot-')), 'metering.db')) } : {}),
  });
  const frames: Uint8Array[] = [];
  const conn = { send: (frame: Uint8Array) => { frames.push(frame); }, on: () => {}, hasRemoteCapability: (name: string) => name === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, remoteAddress: '203.0.113.7' };
  const sendNeedAuth = vi.fn(() => { log.push('need-auth'); });
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
  const requestOf = (requestId: string) => ({
    requestId, method: 'POST', path: options.video ? '/api/v1/video/queue' : '/v1/chat/completions', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(options.video ? { model: 'test-model', prompt: 'a cat', duration: '5s' } : { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] })),
  });
  const send = (requestId = 'req-1', change: Partial<ReturnType<typeof requestOf>> = {}) => mux.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest({ ...requestOf(requestId), ...change }) });
  /** Each answer paired with the ResponseAuth of its request id, as the buyer pairs them: 'valid', or what is wrong. */
  const signatures = async (channelId: string | null) => {
    const buyerMux = new VerificationMux({ send: () => {} } as any);
    const checks: Array<Promise<string>> = [];
    for (const { message } of frames.map((frame) => decodeFrame(frame)!)) {
      if (message.type === MessageType.VerificationResponseAuth) await buyerMux.handleFrame(message);
      if (message.type !== MessageType.HttpResponse) continue;
      const response = decodeHttpResponse(message.payload);
      checks.push(buyerMux.waitForResponseAuth(response.requestId, 50).then((auth: ResponseAuthPayload) => {
        const result = verifyResponseAuth(auth, {
          request: requestOf(response.requestId), response, buyerPeerId: BUYER, sellerPeerId: SELLER.peerId, advertisedService: 'test-model', channelId,
        });
        return result.valid ? 'valid' : String(result.reason);
      }, () => 'missing'));
    }
    return Promise.all(checks);
  };
  const answers = () => frames.map((frame) => decodeFrame(frame)!.message)
    .filter((message) => message.type === MessageType.HttpResponse)
    .map((message) => {
      const { requestId, statusCode, headers, body } = decodeHttpResponse(message.payload);
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: string | { code: string } };
      return { requestId, status: statusCode, code: typeof parsed.error === 'object' ? parsed.error.code : parsed.error, headers };
    });
  return { channel, spm, provider, mux, log, send, answers, signatures };
}

const slot = (release: () => void, waitLeftMs = 3_000) => ({ waitLeftMs, bind: () => {}, release });

const unbound = vi.fn();

/** A slot granted by hand, so a test decides what happens while the request waits. */
function makeQueue() {
  const release = vi.fn();
  const waiting: Array<(answer: ProviderSlotAnswer) => void> = [];
  const acquireSlot = vi.fn(() => new Promise<ProviderSlotAnswer>((resolve) => { waiting.push(resolve); }));
  return { acquireSlot, release, grant: () => waiting.shift()!({ slot: slot(release) }), refuse: () => waiting.shift()!({ refused: 'cold_full' }) };
}

describe('payment around a provider slot', () => {
  it('finishes every payment wait before it asks for a slot, and holds the slot until the request is billed', async () => {
    const release = vi.fn(() => { seller.log.push('released'); });
    const seller = makeSeller(async () => { seller.log.push('slot'); return { slot: slot(release) }; });
    seller.channel.spent = 5n;
    await seller.send();
    expect(seller.log).toEqual(['need-auth', 'waited for a signature', 'slot', 'billable', 'ran', 'need-auth', 'billed', 'released']);
    expect(seller.spm.recordSpend.mock.calls).toEqual([['session-1', COST]]);
    expect(release).toHaveBeenCalledOnce();
  });

  it('waits out a top-up that starts late, with the signature parked behind it, before it asks for a slot', async () => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    Object.assign(seller.channel, { spent: 1_000_000n, accepted: 1_000_000n, reserveMax: 1_000_000n });
    let topUpLands!: () => void;
    let pending = true;
    Object.assign(seller.spm, {
      isTopUpPendingFor: () => pending,
      waitForTopUp: vi.fn(() => new Promise<boolean>((resolve) => { topUpLands = () => { pending = false; seller.channel.reserveMax = 2_000_000n; resolve(true); }; })),
    });
    const sent = seller.send();
    await vi.waitFor(() => expect(topUpLands).toBeDefined());
    expect(queue.acquireSlot).not.toHaveBeenCalled();
    topUpLands();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    queue.grant();
    await sent;
    expect(seller.answers()[0]!.status).toBe(200);
    expect(seller.spm.closeSessionWhenIdle).not.toHaveBeenCalled();
  });

  it('runs and counts nothing for a buyer that left during its stake lookup or the check of its deposits', async () => {
    const freeTier = new SellerFreeTierLimiter({ maxRequestsPerAddress: 1 });
    let standing!: () => void;
    vi.spyOn(freeTier, 'resolveStanding').mockImplementation(() => new Promise((resolve) => { standing = () => resolve(null); }));
    const consume = vi.spyOn(freeTier, 'consume');
    // As a provider that queues: a buyer that left gets no slot.
    const acquireSlot: Provider['acquireSlot'] = async (_req, options) => (options?.signal?.aborted ? { refused: 'cancelled' } : { slot: slot(() => {}) });
    const free = makeSeller(acquireSlot, { price: 0, freeTier });
    const lookedUp = free.send();
    await vi.waitFor(() => expect(standing).toBeDefined());
    free.mux.abortRequests();
    standing();
    await lookedUp;
    expect(consume).not.toHaveBeenCalled();
    expect(free.provider.handleRequest).not.toHaveBeenCalled();

    const video = makeSeller(acquireSlot, { video: true });
    let funded!: () => void;
    video.spm.fundOneOffCreate = () => new Promise((resolve) => { funded = () => resolve(true); });
    const created = video.send('video-1');
    await vi.waitFor(() => expect(funded).toBeDefined());
    video.mux.abortRequests();
    funded();
    await created;
    expect(video.provider.handleRequest).not.toHaveBeenCalled();
    expect(video.spm.closeOneOffChannel).toHaveBeenCalledOnce();
  });

  it('frees the slot and bills nothing for an answer that comes after the seller stopped', async () => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    vi.mocked(seller.provider.handleRequest).mockImplementation(async (req) => {
      seller.channel.stopped = true;
      return { requestId: req.requestId, statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 5 } })) };
    });
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    queue.grant();
    await sent;
    expect(seller.spm.recordSpend).not.toHaveBeenCalled();
    expect(queue.release).toHaveBeenCalledOnce();
    expect(seller.spm.endBillableRequest).toHaveBeenCalledOnce();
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
    ['another request spent more than the reserve', ({ channel }) => { channel.spent = channel.reserveMax + 1n; }],
    ['the reserve was used up', ({ channel }) => { channel.spent = channel.accepted = channel.reserveMax; }],
    ['the channel was blocked', ({ channel }) => { channel.blocked = true; }],
    ['the channel started closing', ({ channel }) => { channel.closing = true; }],
    ['the channel closed', ({ channel }) => { channel.open = false; }],
    ['a new channel replaced it', ({ channel }) => { channel.id = 'session-2'; }],
    ['the seller stopped', ({ channel }) => { channel.stopped = true; }],
    ['the buyer left', ({ mux }) => { mux.abortRequests(); }],
  ])('gives the slot back and says it is busy when %s during the wait', async (_name, change) => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    change(seller);
    queue.grant();
    await sent;
    expect(seller.answers()).toEqual([{ requestId: 'req-1', status: 429, code: 'seller_busy', headers: { 'content-type': 'application/json' } }]);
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
      const during = makeSeller(async () => { Object.assign(during.channel, state); return { slot: slot(() => {}) }; }, { overdraft });
      during.spm.awaitAcceptedAtLeast.mockResolvedValue(false);
      await during.send();
      const [first, second] = [before, during].map((seller) => seller.answers()[0]!.status === 200);
      expect({ ...state, overdraft, served: second }).toEqual({ ...state, overdraft, served: first });
      outcomes[first ? 'served' : 'refused'] += 1;
    }
    expect(outcomes.served).toBeGreaterThan(20);
    expect(outcomes.refused).toBeGreaterThan(20);
  });

  describe('several requests of one buyer on one slot', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** Five requests at once. An answer takes 30 ms; the buyer signs for it `signAfterMs` later, or never. */
    async function fiveRequests(signAfterMs: number | null, budgetMs: number) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      const startedAt = performance.now();
      const queue: Array<() => void> = [];
      const seen = { held: 0, heldMs: 0, waits: [] as number[], endedAt: 0 };
      const acquireSlot: Provider['acquireSlot'] = async (_req, options) => {
        const waitMs = options?.waitMs ?? budgetMs;
        seen.waits.push(waitMs);
        const askedAt = performance.now();
        if (seen.held > 0) {
          const granted = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => { queue.splice(queue.indexOf(take), 1); resolve(false); }, waitMs);
            const take = () => { clearTimeout(timer); resolve(true); };
            queue.push(take);
          });
          if (!granted) return { refused: 'cold_full' };
        }
        seen.held = 1;
        const grantedAt = performance.now();
        return { slot: slot(() => { seen.held = 0; seen.heldMs += performance.now() - grantedAt; const next = queue.shift(); if (next) { seen.held = 1; next(); } }, waitMs - (performance.now() - askedAt)) };
      };
      const seller = makeSeller(acquireSlot);
      vi.mocked(seller.provider.handleRequest).mockImplementation(async (req) => {
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return { requestId: req.requestId, statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 500 } })) };
      });
      const waiters: Array<{ target: bigint; resolve: (signed: boolean) => void }> = [];
      seller.spm.recordSpend.mockImplementation((_id: string, cost: bigint) => {
        seller.channel.spent += cost;
        const signed = seller.channel.spent;
        if (signAfterMs !== null) setTimeout(() => { seller.channel.accepted = signed; for (const w of waiters) if (w.target <= signed) w.resolve(true); }, signAfterMs);
      });
      // As the payment manager's: true once signed, false when the time is up.
      seller.spm.awaitAcceptedAtLeast.mockImplementation((_id: string, target: bigint, timeoutMs: number) => new Promise((resolve) => {
        waiters.push({ target, resolve });
        setTimeout(() => resolve(false), timeoutMs);
      }));
      const sent = Promise.all([1, 2, 3, 4, 5].map((i) => seller.send(`req-${i}`))).then(() => { seen.endedAt = performance.now() - startedAt; });
      await vi.advanceTimersByTimeAsync(20_000);
      await sent;
      return { seller, seen };
    }

    it('serves all five to a buyer that signs 50 ms after each answer', async () => {
      const { seller, seen } = await fiveRequests(50, 3_000);
      expect(seller.answers().map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
      expect(seller.spm.recordSpend).toHaveBeenCalledTimes(5);
      expect(seen.heldMs).toBe(150);
    });

    it('serves one and refuses the rest, holding no slot for them, to a buyer that never signs', async () => {
      const { seller, seen } = await fiveRequests(null, 3_000);
      expect(seller.answers().map((answer) => answer.status)).toEqual([200, 429, 429, 429, 429]);
      expect(seller.answers().slice(1).every((answer) => answer.code === 'seller_busy')).toBe(true);
      expect(seller.provider.handleRequest).toHaveBeenCalledOnce();
      // Only the one answer held the slot: nobody waited for a signature on it.
      expect(seen.heldMs).toBe(30);
      expect(seen.held).toBe(0);
      expect(seen.endedAt).toBeLessThanOrEqual(3_001);
      expect(seller.spm.closeSessionWhenIdle).not.toHaveBeenCalled();
    });

    it('never renews the time a request may wait, however often it queues again', async () => {
      const { seller, seen } = await fiveRequests(50, 150);
      const statuses = seller.answers().map((answer) => answer.status);
      expect(statuses.filter((status) => status === 200)).toEqual([200, 200]);
      expect(statuses.filter((status) => status === 429)).toHaveLength(3);
      // The first five asks have the whole time, every later one only what is left of it.
      expect(seen.waits.slice(0, 5)).toEqual([150, 150, 150, 150, 150]);
      expect(seen.waits.slice(5).every((waitMs) => waitMs <= 70)).toBe(true);
    });
  });

  describe('what lands in the same turn as the slot', () => {
    /** Runs `event` after so many further turns of the promise queue; between them these cover every gap of the grant. */
    const TURNS = Array.from({ length: 12 }, (_, i) => i);
    const after = async (turns: number, event: () => void) => { for (let i = 0; i < turns; i += 1) await null; event(); };

    it.each(TURNS)('never lets the channel close under a request that runs (%i turns later)', async (turns) => {
      const queue = makeQueue();
      const seller = makeSeller(queue.acquireSlot);
      let running = 0;
      seller.spm.beginBillableRequest.mockImplementation(() => { running += 1; });
      const sent = seller.send();
      await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
      queue.grant();
      // As the payment manager's: once its chain read is back, it closes unless a request is running.
      await after(turns, () => { seller.channel.closing = running === 0; });
      const { closing } = seller.channel;
      await sent;
      expect(seller.provider.handleRequest).toHaveBeenCalledTimes(closing ? 0 : 1);
      expect(seller.spm.beginBillableRequest).toHaveBeenCalledTimes(closing ? 0 : 1);
      expect(queue.release).toHaveBeenCalledOnce();
    });

    it.each(TURNS)('counts no free request for a buyer that has left (%i turns later)', async (turns) => {
      const freeTier = new SellerFreeTierLimiter({ maxRequestsPerAddress: 1 });
      const queue = makeQueue();
      const seller = makeSeller(queue.acquireSlot, { price: 0, freeTier });
      let left = false;
      const countedAfterLeaving: boolean[] = [];
      const consume = freeTier.consume.bind(freeTier);
      vi.spyOn(freeTier, 'consume').mockImplementation((input) => { countedAfterLeaving.push(left); return consume(input); });
      const sent = seller.send();
      await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
      queue.grant();
      await after(turns, () => { left = true; seller.mux.abortRequests(); });
      await sent;
      expect(countedAfterLeaving).not.toContain(true);
      expect(seller.provider.handleRequest).toHaveBeenCalledTimes(countedAfterLeaving.length);
    });
  });

  it('waits no longer for the signature of a buyer that left', async () => {
    const queue = makeQueue();
    const seller = makeSeller(queue.acquireSlot);
    seller.spm.awaitAcceptedAtLeast.mockReturnValue(new Promise(() => {}));
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    seller.channel.spent = 5n;
    queue.grant();
    await vi.waitFor(() => expect(seller.spm.awaitAcceptedAtLeast).toHaveBeenCalledOnce());
    expect(queue.release).toHaveBeenCalledOnce();
    seller.mux.abortRequests();
    await sent;
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<ProviderSlotAnswer>, number]>([
    ['throws', async () => { throw new Error('no slot today'); }, 0],
    ['gives a slot that cannot be bound', async () => ({ slot: { ...slot(unbound), bind: () => { throw new Error('frozen'); } } }), 1],
  ])('answers busy when the provider %s, and closes the channel of a video create once', async (_name, acquireSlot, releases) => {
    unbound.mockClear();
    const chat = makeSeller(acquireSlot);
    await chat.send();
    expect(chat.answers()).toMatchObject([{ status: 429, code: 'seller_busy' }]);
    expect(chat.spm.beginBillableRequest).not.toHaveBeenCalled();
    expect(unbound).toHaveBeenCalledTimes(releases);
    const video = makeSeller(acquireSlot, { video: true });
    await video.send('video-1');
    expect(video.answers()).toMatchObject([{ status: 429, code: 'seller_busy' }]);
    expect(video.spm.closeOneOffChannel.mock.calls).toEqual([['one-off-video-1', 'seller busy']]);
    expect(video.provider.handleRequest).not.toHaveBeenCalled();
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

  it('signs a busy answer, so a retry under the same id is checked on its own', async () => {
    const answers: ProviderSlotAnswer[] = [{ refused: 'cold_full' }, { slot: slot(() => {}) }];
    const seller = makeSeller(async () => answers.shift()!);
    await seller.send();
    await seller.send();
    expect(seller.answers().map((answer) => answer.status)).toEqual([429, 200]);
    expect(await seller.signatures('session-1')).toEqual(['valid', 'valid']);
  });

  it('signs a refused video create with its one-off channel', async () => {
    const seller = makeSeller(async () => ({ refused: 'cold_full' }), { video: true });
    await seller.send('video-1');
    expect(await seller.signatures('one-off-video-1')).toEqual(['valid']);
  });

  it('polls a video without a slot, also while the seller is full', async () => {
    const answers: ProviderSlotAnswer[] = [{ slot: slot(() => {}) }];
    const acquireSlot = vi.fn(async () => answers.shift() ?? { refused: 'cold_full' as const });
    const seller = makeSeller(acquireSlot, { video: true, refusesNewBuyer: () => answers.length === 0 });
    await seller.send('video-1');
    await seller.send('poll-1', {
      path: '/api/v1/video/retrieve', headers: { 'content-type': 'application/json', 'x-antseed-service': 'test-model' },
      body: Buffer.from(JSON.stringify({ model: 'test-model', queue_id: 'job' })),
    });
    expect(seller.answers().map((answer) => answer.status)).toEqual([200, 200]);
    expect(acquireSlot).toHaveBeenCalledOnce();
  });

  it('closes the channel of a refused video create once, also when the buyer resends it', async () => {
    const acquireSlot = vi.fn(async () => ({ refused: 'cold_full' as const }));
    const seller = makeSeller(acquireSlot, { video: true });
    await seller.send('video-1');
    await seller.send('video-1');
    expect(seller.answers()).toMatchObject([{ status: 429, code: 'seller_busy' }, { status: 409, code: 'one_off_channel_used' }]);
    expect(seller.spm.closeOneOffChannel).toHaveBeenCalledOnce();
    expect(acquireSlot).toHaveBeenCalledOnce();
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
  });

  it('tells a buyer without a channel that it is full before it asks for one', async () => {
    const queue = makeQueue();
    let full = true;
    const refusesNewBuyer = vi.fn(() => full);
    const seller = makeSeller(queue.acquireSlot, { refusesNewBuyer });
    seller.channel.open = false;
    await seller.send();
    expect(refusesNewBuyer).toHaveBeenCalledWith(BUYER, 'test-model');
    expect(seller.answers()).toMatchObject([{ status: 429, code: 'seller_busy', headers: { 'x-antseed-lane-refusal': 'cold_full' } }]);
    expect(await seller.signatures(null)).toEqual(['valid']);
    full = false;
    await seller.send();
    expect(seller.answers()[1]!.status).toBe(402);
    expect(queue.acquireSlot).not.toHaveBeenCalled();
    // A buyer with a channel queues instead: only its prompt tells whether it is new here.
    full = true;
    seller.channel.open = true;
    const sent = seller.send();
    await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
    queue.grant();
    await sent;
    expect(seller.answers()[2]!.status).toBe(200);
  });

  describe('free requests', () => {
    const oneFree = () => new SellerFreeTierLimiter({ maxRequestsPerAddress: 1 });
    const onePaidFree = () => new SellerFreeTierLimiter({ services: { 'test-model': { maxRequestsPerAddress: 1 } } });

    it('uses up no free request for one refused in the queue', async () => {
      const answers: ProviderSlotAnswer[] = [{ refused: 'cold_full' }, { slot: slot(() => {}) }];
      const seller = makeSeller(async () => answers.shift()!, { price: 0, freeTier: oneFree() });
      for (const id of ['r1', 'r2', 'r3']) await seller.send(id);
      expect(seller.answers()).toMatchObject([{ status: 429, code: 'seller_busy' }, { status: 200 }, { status: 429, code: 'free_tier_exhausted' }]);
      expect(answers).toEqual([]);
    });

    it('gives the last free place to one of two waiting requests, and the slot of the other back', async () => {
      const queue = makeQueue();
      const seller = makeSeller(queue.acquireSlot, { freeTier: onePaidFree() });
      seller.channel.open = false;
      const sent = [seller.send('r1'), seller.send('r2')];
      await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledTimes(2));
      queue.grant();
      queue.grant();
      await Promise.all(sent);
      expect(seller.answers().map((answer) => answer.status).sort()).toEqual([200, 429]);
      expect(seller.provider.handleRequest).toHaveBeenCalledOnce();
      expect(queue.release).toHaveBeenCalledTimes(2);
      expect(seller.spm.recordSpend).not.toHaveBeenCalled();
      // The retry finds it used up and is asked to pay, without a slot.
      await seller.send('r2');
      expect(seller.answers().at(-1)!.status).toBe(402);
      expect(queue.acquireSlot).toHaveBeenCalledTimes(2);
    });

    it('checks payment before the slot for a request no free place covers', async () => {
      const queue = makeQueue();
      const seller = makeSeller(queue.acquireSlot, { freeTier: onePaidFree() });
      seller.channel.open = false;
      const first = seller.send('r1');
      await vi.waitFor(() => expect(queue.acquireSlot).toHaveBeenCalledOnce());
      queue.grant();
      await first;
      seller.channel.open = true;
      seller.channel.spent = seller.channel.accepted = seller.channel.reserveMax;
      await seller.send('r2');
      expect(seller.answers()[1]!.status).toBe(402);
      expect(queue.acquireSlot).toHaveBeenCalledOnce();
    });
  });

  it.each<[string, boolean, Provider['handleRequestStream']]>([
    ['an answer', false, async (req) => ({ requestId: req.requestId, statusCode: 200, headers: {}, body: Buffer.from('{"choices":[]}') })],
    ['an error answer', true, async (req) => ({ requestId: req.requestId, statusCode: 502, headers: {}, body: Buffer.from('{"error":{}}') })],
    ['a provider that throws after its stream started', true, async (req, callbacks) => {
      callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
      throw new Error('upstream down');
    }],
  ])('tells the slot whether the request failed: %s', async (_name, failed, handleRequestStream) => {
    const release = vi.fn();
    const seller = makeSeller(async () => ({ slot: slot(release) }));
    seller.provider.handleRequestStream = handleRequestStream;
    await seller.send('req-1', { body: Buffer.from(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })) });
    expect(release.mock.calls).toEqual([[failed]]);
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
    expect(seller.answers()[1]).toMatchObject({ status: 429, code: 'seller_busy' });
    expect(seller.spm.closeOneOffChannel.mock.calls).toEqual([['one-off-video-1', 'seller busy']]);
    expect(seller.provider.handleRequest).not.toHaveBeenCalled();
  });
});
