import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSlot, SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROVIDER_BUSY_HEADER } from '../../node/src/interfaces/seller-provider.js';
import { SellerRequestHandler } from '../../node/src/seller-request-handler.js';
import { decodeHttpResponse, encodeHttpRequest } from '../../node/src/proxy/request-codec.js';
import { decodeFrame } from '../../node/src/p2p/message-protocol.js';
import { MessageType } from '../../node/src/types/protocol.js';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import { BaseProvider } from './base-provider.js';
import { SLOT_IDLE_MS } from './lane-slot.js';
import type { HttpRelay, RelayConfig } from './http-relay.js';
import type { SellerLanes } from './seller-lanes.js';

const SERVICE = 'test-model';

/** A chat request from `buyer`; each turn adds a long user message, so a later turn extends an earlier one. */
function chat(requestId: string, buyer: string, turns = 1, overrides: Partial<SerializedHttpRequest> & { model?: string } = {}): SerializedHttpRequest {
  const { model = SERVICE, ...request } = overrides;
  const messages = Array.from({ length: turns }, (_, i) => ({ role: 'user', content: `${i} ${'x'.repeat(i === 0 ? 12_000 : 4000)}` }));
  return {
    requestId, method: 'POST', path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer, 'x-antseed-service': model },
    body: new TextEncoder().encode(JSON.stringify({ model, messages })),
    ...request,
  };
}

function seller(relay: Partial<RelayConfig> = {}) {
  const services = relay.allowedServices ?? [SERVICE];
  const provider = new BaseProvider({
    name: 'p', services, pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    relay: {
      baseUrl: 'https://primary.example.com', authHeaderName: 'authorization', authHeaderValue: 'Bearer key',
      maxConcurrency: 1, allowedServices: services, lanes: true, ...relay,
    },
  });
  const lanes = (provider as unknown as { _relay: HttpRelay })._relay.lanes as SellerLanes;
  /** The slot of a request, bound to it as the seller does. */
  const take = async (request: SerializedHttpRequest): Promise<ProviderSlot> => {
    const answer = await provider.acquireSlot!(request);
    if (!('slot' in answer)) throw new Error(`no slot: ${answer.refused}`);
    answer.slot.bind(request);
    return answer.slot;
  };
  /** One whole request, as the seller runs it: whether it was warm, and its status. */
  const serve = async (request: SerializedHttpRequest) => {
    const warmBefore = lanes.stats.admittedWarm;
    const slot = await take(request);
    const { statusCode } = await provider.handleRequest(request);
    slot.release();
    return { warm: lanes.stats.admittedWarm > warmBefore, statusCode };
  };
  return { provider, lanes, take, serve };
}

const json = (status: number) => new Response('{"ok":true}', { status, headers: { 'content-type': 'application/json' } });
const cutStream = () => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
    controller.error(new Error('connection reset'));
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

let fetchMock: ReturnType<typeof vi.fn>;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => json(200));
  vi.stubGlobal('fetch', fetchMock);
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('a slot held for one request', () => {
  it('runs every call of the request, also one made from a copy, and counts as capacity until its one release', async () => {
    const { provider, lanes, take } = seller({ maxConcurrency: 2 });
    const request = chat('r1', 'a');
    const slot = await take(request);
    expect(provider.getCapacity()).toEqual({ current: 1, max: 2 });
    // An agent's rounds: each a copy with another body.
    for (const turns of [2, 3]) {
      const round = { ...request, headers: { ...request.headers }, body: chat('r1', 'a', turns).body };
      expect((await provider.handleRequest(round)).statusCode).toBe(200);
      expect(provider.getCapacity()).toEqual({ current: 1, max: 2 });
    }
    expect(lanes.stats.admittedCold).toBe(1);
    slot.release();
    slot.release();
    expect(provider.getCapacity()).toEqual({ current: 0, max: 2 });
  });

  it('leaves no trace of itself in the request as sent or logged', async () => {
    const { provider, take } = seller();
    const request = chat('r1', 'a');
    const before = JSON.stringify(request);
    await take(request);
    expect(JSON.stringify(request)).toBe(before);
    expect(Object.keys(request)).toEqual(['requestId', 'method', 'path', 'headers', 'body']);
    await provider.handleRequest(request);
    const sent = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(Object.keys(sent.headers).filter((name) => /slot|lane|x-antseed/i.test(name))).toEqual([]);
  });

  it.each<[string, (request: SerializedHttpRequest, slot: ProviderSlot) => SerializedHttpRequest]>([
    ['another buyer', (request) => ({ ...request, headers: { ...request.headers, 'x-antseed-buyer-peer-id': 'b' } })],
    ['another service', (request) => ({ ...request, headers: { ...request.headers, 'x-antseed-service': 'other' } })],
    ['a request after the slot was released', (request, slot) => { slot.release(); return request; }],
  ])('is not taken for %s, which needs a slot of its own', async (_name, change) => {
    const { provider, lanes, take } = seller({ maxConcurrency: 2 });
    const request = chat('r1', 'a');
    const slot = await take(request);
    await provider.handleRequest(change(request, slot));
    expect(lanes.stats.admittedCold).toBe(2);
    slot.release();
    expect(lanes.active).toBe(0);
  });

  it('is lost to a tool that never comes back, and a late call queues again', async () => {
    const { provider, lanes, take } = seller();
    const request = chat('r1', 'a');
    const slot = await take(request);
    await provider.handleRequest(request);
    // The tool runs, with no call on the slot: a buyer waiting for it gets it in the end.
    vi.advanceTimersByTime(SLOT_IDLE_MS - 1);
    expect(lanes.active).toBe(1);
    vi.advanceTimersByTime(1);
    expect(lanes.active).toBe(0);
    const other = await take(chat('r2', 'b'));
    // Thirty idle seconds are no service time.
    expect(lanes.mu).toBe(2000);
    const late = provider.handleRequest({ ...request });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await late).statusCode).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    slot.release();
    expect(lanes.active).toBe(1);
    other.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is kept while an upstream call runs on it, however long', async () => {
    const { provider, lanes, take } = seller({ timeoutMs: SLOT_IDLE_MS * 10 });
    let finish!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    const request = chat('r1', 'a');
    const slot = await take(request);
    const running = provider.handleRequest(request);
    await vi.advanceTimersByTimeAsync(SLOT_IDLE_MS * 3);
    expect(lanes.active).toBe(1);
    finish(json(200));
    expect((await running).statusCode).toBe(200);
    slot.release();
  });

  it('teaches the lanes nothing when its request never ran', async () => {
    const { lanes, take, serve } = seller();
    const slot = await take(chat('r1', 'a'));
    vi.advanceTimersByTime(9000);
    slot.release();
    expect(lanes).toMatchObject({ mu: 2000, wShare: 0.5, active: 0 });
    expect(await serve(chat('r2', 'a', 2))).toMatchObject({ warm: false });
  });

  it('counts no service time when one of an agent\'s calls was cut, and keeps the prompt that was answered', async () => {
    const { provider, lanes, take, serve } = seller();
    const request = chat('r1', 'a');
    const slot = await take(request);
    await provider.handleRequest(request);
    fetchMock.mockResolvedValueOnce(cutStream());
    await provider.handleRequestStream({ ...request }, { onResponseStart: () => {}, onResponseChunk: () => {} });
    slot.release();
    expect(lanes.mu).toBe(2000);
    expect(await serve(chat('r2', 'a', 2))).toMatchObject({ warm: true });
    expect(lanes.mu).toBeLessThan(2000);
  });
});

describe('what makes a request warm', () => {
  it.each([500, 'cut'] as const)('is no answer that failed (%s)', async (failure) => {
    const { lanes, serve } = seller();
    fetchMock.mockResolvedValueOnce(failure === 'cut' ? cutStream() : json(failure));
    await serve(chat('r1', 'a'));
    expect(lanes.mu).toBe(2000);
    expect(await serve(chat('r2', 'a', 2))).toMatchObject({ warm: false });
    expect(await serve(chat('r3', 'a', 3))).toMatchObject({ warm: true });
  });

  it('is the cache of the upstream it goes to first, not of another one that answered before', async () => {
    const { serve } = seller({ fallbackUpstreams: [{ baseUrl: 'https://backup.example.com' }] });
    fetchMock.mockResolvedValueOnce(json(500)).mockResolvedValueOnce(json(200));
    expect(await serve(chat('r1', 'a'))).toEqual({ warm: false, statusCode: 200 });
    // The first upstream cools down, so the backup that answered is asked first.
    expect(await serve(chat('r2', 'a', 2))).toMatchObject({ warm: true });
    vi.advanceTimersByTime(60_000);
    // Now the first upstream is: it never answered this buyer.
    expect(await serve(chat('r3', 'a', 3))).toMatchObject({ warm: false });
    expect(await serve(chat('r4', 'a', 4))).toMatchObject({ warm: true });
  });

  it('is no speech or embeddings input, whatever it repeats', async () => {
    const { serve } = seller();
    const speech = (id: string) => chat(id, 'a', 1, {
      path: '/v1/embeddings', body: new TextEncoder().encode(JSON.stringify({ model: SERVICE, input: ['x'.repeat(12_000)] })),
    });
    await serve(speech('r1'));
    expect(await serve(speech('r2'))).toEqual({ warm: false, statusCode: 200 });
  });

  it('is a session\'s own cache when the provider caches per session', async () => {
    const { serve } = seller({ laneWarmScope: (request) => request.headers['session'] ?? null });
    const inSession = (id: string, turns: number, session?: string) => {
      const request = chat(id, 'a', turns);
      if (session) request.headers['session'] = session;
      return request;
    };
    await serve(inSession('r1', 1, 's1'));
    expect(await serve(inSession('r2', 2, 's2'))).toMatchObject({ warm: false });
    expect(await serve(inSession('r3', 2, 's1'))).toMatchObject({ warm: true });
    await serve(inSession('r4', 1));
    expect(await serve(inSession('r5', 2))).toMatchObject({ warm: false });
  });
});

describe('a provider with lanes', () => {
  it('serves a request that comes without a slot on one of its own, and marks its own refusal as busy', async () => {
    const { provider, lanes, take } = seller();
    expect((await provider.handleRequest(chat('probe', ''))).statusCode).toBe(200);
    expect(lanes.active).toBe(0);
    const slot = await take(chat('r1', 'a'));
    const waiting = provider.handleRequest(chat('probe-2', ''));
    await vi.advanceTimersByTimeAsync(3000);
    const refused = await waiting;
    expect(refused.statusCode).toBe(429);
    // A health probe reads this as busy, not as a failing model.
    expect(refused.headers).toEqual({ 'content-type': 'application/json', [PROVIDER_BUSY_HEADER]: '1' });
    slot.release();
  });

  it('refuses a second request under an id still being served, and serves the id again afterwards', async () => {
    const { provider, lanes, take } = seller({ maxConcurrency: 2 });
    let finish!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    const [first, second] = [chat('same', 'a'), chat('same', 'b')];
    const slots = [await take(first), await take(second)];
    const running = provider.handleRequest(first);
    expect((await provider.handleRequest(second)).statusCode).toBe(409);
    slots[1]!.release();
    finish(json(200));
    expect((await running).statusCode).toBe(200);
    slots[0]!.release();
    expect(lanes.active).toBe(0);
    const again = chat('same', 'b');
    const slot = await take(again);
    expect((await provider.handleRequest(again)).statusCode).toBe(200);
    slot.release();
  });

  it('drops a waiter whose buyer left, and every waiter when it stops', async () => {
    const { provider, lanes, take, serve } = seller();
    await serve(chat('r0', 'a'));
    const slot = await take(chat('r1', 'holder'));
    const gone = new AbortController();
    const left = provider.acquireSlot!(chat('r2', 'a', 2), { signal: gone.signal });
    const waiting = provider.acquireSlot!(chat('r3', 'a', 2));
    gone.abort();
    expect(await left).toEqual({ refused: 'cancelled' });
    await provider.stop!();
    expect(await waiting).toEqual({ refused: 'warm_full' });
    slot.release();
    expect(await provider.acquireSlot!(chat('r4', 'a', 2))).toEqual({ refused: 'warm_full' });
    expect(lanes.active).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tells a new buyer it is full without queueing it', async () => {
    const { provider, lanes, take } = seller();
    expect(provider.refusesNewBuyer!('B', SERVICE)).toBe(false);
    const slot = await take(chat('r1', 'a'));
    expect(provider.refusesNewBuyer!('B', SERVICE)).toBe(true);
    expect(lanes.queued).toBe(0);
    slot.release();
  });

  it('cuts its limit for a 429 the buyer gets, not for one it failed over from, and shows it as capacity', async () => {
    const { provider, lanes, serve } = seller({ maxConcurrency: 4, fallbackUpstreams: [{ baseUrl: 'https://backup.example.com' }] });
    fetchMock.mockResolvedValueOnce(json(429)).mockResolvedValueOnce(json(200));
    await serve(chat('r1', 'a'));
    expect(lanes.cap).toBe(4);
    fetchMock.mockResolvedValueOnce(json(429)).mockResolvedValueOnce(json(429));
    await serve(chat('r2', 'a'));
    expect(lanes.cap).toBe(2);
    expect(provider.getCapacity()).toEqual({ current: 0, max: 2 });
  });

  it.each<[string, Partial<RelayConfig>]>([
    ['one upstream', {}],
    ['a backup for the other service', { fallbackUpstreams: [{ baseUrl: 'https://backup.example.com', services: ['model-b'] }] }],
    ['a backup for the failing service', { fallbackUpstreams: [{ baseUrl: 'https://backup.example.com', services: ['model-a'] }] }],
  ])('limits only the service whose upstream is busy, with %s', async (_name, relay) => {
    const { lanes, serve } = seller({ maxConcurrency: 4, allowedServices: ['model-a', 'model-b'], ...relay });
    fetchMock.mockImplementation(async () => json(429));
    // The second request finds the first upstream cooling down and asks the other one first.
    await serve(chat('r1', 'a', 1, { model: 'model-a' }));
    await serve(chat('r2', 'a', 1, { model: 'model-a' }));
    expect(lanes.cap).toBe(4);
    expect(lanes.serviceCap('model-a')).toBeLessThan(4);
    expect(lanes.serviceCap('model-b')).toBe(4);
  });

  it('logs its lanes at first, then only when a queue, a refusal or the limit changed', async () => {
    const { serve } = seller({ maxConcurrency: 4 });
    const requests = async (count: number) => { for (let i = 0; i < count; i += 1) { vi.advanceTimersByTime(11_000); await serve(chat(`r${i}`, 'a')); } };
    await requests(3);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toMatch(/^\[seller-lanes\] cap=4\/4 /);
    fetchMock.mockResolvedValueOnce(json(429));
    await requests(2);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]![0]).toContain('cap=2/4');
  });

  it('imports nothing at runtime that a node before the lanes does not export', () => {
    const src = fileURLToPath(new URL('.', import.meta.url));
    for (const file of ['base-provider.ts', 'http-relay.ts', 'http-headers.ts', 'lane-slot.ts', 'seller-lanes.ts']) {
      expect(readdirSync(src)).toContain(file);
      const names = [...readFileSync(`${src}/${file}`, 'utf8').matchAll(/^import (?!type\b)([^;]*?) from '@antseed\/node'/gm)].map((match) => match[1]);
      expect(names.every((name) => name === '{ ANTSEED_STREAMING_RESPONSE_HEADER }')).toBe(true);
    }
  });
});

describe('a provider without lanes', () => {
  it.each([undefined, 'off'])('has no slot to ask for and refuses over the limit at once, a repeated prompt too (setting %s)', async (setting) => {
    if (setting) vi.stubEnv('ANTSEED_SELLER_LANES', setting);
    const { provider } = seller({ lanes: undefined });
    expect([provider.acquireSlot, provider.refusesNewBuyer, provider.stop]).toEqual([undefined, undefined, undefined]);
    await provider.handleRequest(chat('seen', 'b'));
    let finish!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    const running = provider.handleRequest(chat('busy', 'a'));
    const timers = vi.getTimerCount();
    const refused: SerializedHttpResponse = await provider.handleRequest(chat('again', 'b', 2));
    expect(refused).toEqual({
      requestId: 'again', statusCode: 429, headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ error: 'Max concurrency reached' })),
    });
    expect(vi.getTimerCount()).toBe(timers);
    expect(provider.getCapacity()).toEqual({ current: 1, max: 1 });
    finish(json(200));
    await running;
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps its whole limit after an upstream 429', async () => {
    const { provider } = seller({ lanes: undefined, maxConcurrency: 4 });
    fetchMock.mockResolvedValueOnce(json(429));
    await provider.handleRequest(chat('r1', 'a'));
    expect(provider.getCapacity()).toEqual({ current: 0, max: 4 });
  });

  it('runs the lanes once the setting is on', () => {
    vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
    expect(seller({ lanes: undefined }).provider.acquireSlot).toBeTypeOf('function');
  });
});

describe('an agent on a slot', () => {
  const toolCall = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
    { id: 't1', type: 'function', function: { name: 'antseed_lookup', arguments: '{}' } },
  ] }, finish_reason: 'tool_calls' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const done = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const agentOver = (inner: BaseProvider, execute: () => Promise<string>) => new AntAgentProvider(
    inner,
    { name: 'agent', guardrails: [], knowledge: [], tools: [{ name: 'lookup', description: 'Looks it up', parameters: { type: 'object', properties: {} }, execute }] } as never,
  );

  it('keeps it through its tool calls while another buyer waits and a health probe asks', async () => {
    const { provider, lanes, take } = seller();
    fetchMock.mockResolvedValueOnce(toolCall()).mockResolvedValueOnce(done());
    let finishTool!: (result: string) => void;
    const agent = agentOver(provider, () => new Promise((resolve) => { finishTool = resolve; }));
    const request = chat('r1', 'a');
    const slot = await take(request);
    const running = agent.handleRequest(request);
    await vi.waitFor(() => expect(finishTool).toBeDefined());
    // Between its calls the seller is still full, so the health checker leaves it alone.
    expect(agent.getCapacity()).toEqual({ current: 1, max: 1 });
    const other = lanes.acquire({ buyer: 'b', warm: true, matchedTokens: 3000 });
    finishTool('42');
    expect((await running).statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lanes.queued).toBe(1);
    slot.release();
    expect(await other).toMatchObject({ admitted: true });
  });

  it('loses it to a tool that stalls, and its late call sends nothing on it', async () => {
    const { provider, lanes, take } = seller();
    fetchMock.mockResolvedValueOnce(toolCall());
    let finishTool!: (result: string) => void;
    const agent = agentOver(provider, () => new Promise((resolve) => { finishTool = resolve; }));
    const request = chat('r1', 'a');
    const slot = await take(request);
    const running = agent.handleRequest(request);
    await vi.waitFor(() => expect(finishTool).toBeDefined());
    await vi.advanceTimersByTimeAsync(SLOT_IDLE_MS);
    const other = await take(chat('r2', 'b'));
    await provider.stop!();
    finishTool('late');
    expect((await running).statusCode).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    slot.release();
    expect(lanes.active).toBe(1);
    other.release();
  });
});

it('gives back every slot, byte and billable hold, whatever ends the requests of several buyers', async () => {
  // A seller with lanes behind the node's own request handler, under more requests than it has slots.
  const { provider, lanes } = seller({ maxConcurrency: 3 });
  let seed = 7;
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
  fetchMock.mockImplementation(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 20 + random() * 400); });
    const kind = random();
    if (kind < 0.1) throw new Error('connection reset');
    if (kind < 0.2) return cutStream();
    if (kind < 0.25) return json(429);
    return new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 100 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const spent = new Map<string, bigint>();
  const accepted = new Map<string, bigint>();
  const waiters = new Set<() => void>();
  const billable = new Map<string, number>();
  const hold = (buyer: string, by: number) => billable.set(buyer, (billable.get(buyer) ?? 0) + by);
  const spm = {
    connectionsClosed: false, hasSession: () => true, getChannelByPeer: (buyer: string) => ({ sessionId: buyer, authMax: '1000000' }),
    getAcceptedCumulative: (id: string) => accepted.get(id) ?? 0n, getCumulativeSpend: (id: string) => spent.get(id) ?? 0n,
    getEffectiveReserveMax: () => 1_000_000_000n, isChannelBlocked: () => false, hasClosingChannel: () => false,
    waitForPendingAuths: async () => {}, isTopUpRunning: () => false, isTopUpPendingFor: () => false,
    awaitAcceptedAtLeast: (id: string, target: bigint, timeoutMs: number) => new Promise<boolean>((resolve) => {
      const check = () => { if ((accepted.get(id) ?? 0n) >= target) { waiters.delete(check); resolve(true); } };
      waiters.add(check);
      setTimeout(() => { waiters.delete(check); resolve(false); }, timeoutMs);
      check();
    }),
    beginBillableRequest: (buyer: string) => hold(buyer, 1), endBillableRequest: (buyer: string) => hold(buyer, -1),
    recordSpend: (id: string, cost: bigint) => {
      const total = (spent.get(id) ?? 0n) + cost;
      spent.set(id, total);
      setTimeout(() => { accepted.set(id, total); for (const check of [...waiters]) check(); }, 60);
    },
    getPaymentRequirements: () => ({ minBudgetPerRequest: '1', suggestedAmount: '1' }), isOneOffChannel: () => false,
  };
  const handler = new SellerRequestHandler({
    identity: { peerId: 's'.repeat(40), privateKey: new Uint8Array(32).fill(7) } as never, providers: [provider as never], sellerPaymentManager: spm as never,
    sessionTracker: null, channelsClient: {} as never, announcer: null, emit: () => false,
  });
  const statuses = new Map<string, number[]>();
  const sent: Array<Promise<void>> = [];
  for (const buyer of ['a', 'b', 'c', 'd'].map((name) => name.repeat(40))) {
    const conn = { on: () => {}, hasRemoteCapability: () => false, remoteAddress: '203.0.113.7', send: (frame: Uint8Array) => {
      const { message } = decodeFrame(frame)!;
      if (message.type !== MessageType.HttpResponse) return;
      const { requestId, statusCode } = decodeHttpResponse(message.payload);
      statuses.set(requestId, [...(statuses.get(requestId) ?? []), statusCode]);
    } };
    const { mux } = handler.handleConnection(conn as never, buyer, { sendNeedAuth: () => {}, sendPaymentRequired: () => {} } as never);
    for (let i = 0; i < 40; i += 1) {
      const request = chat(`${buyer[0]}${i}`, buyer, 1 + (i % 3));
      const later = i * 90 + random() * 90;
      setTimeout(() => { sent.push(mux.handleFrame({ type: MessageType.HttpRequest, messageId: i, payload: encodeHttpRequest(request) } as never) as Promise<void>); }, later);
      if (random() < 0.05) setTimeout(() => mux.abortRequests(), later + 50);
    }
  }
  await vi.advanceTimersByTimeAsync(60_000);
  await Promise.all(sent);
  expect(sent).toHaveLength(160);
  // One answer each, and every kind of end seen.
  expect([...statuses.values()].every((answers) => answers.length === 1)).toBe(true);
  expect(statuses.size).toBe(160);
  expect(new Set([...statuses.values()].flat())).toEqual(new Set([200, 429, 502]));
  expect(lanes.stats.warmQueueAdmitted).toBeGreaterThan(0);
  expect({ active: lanes.active, queued: lanes.queued, billable: [...billable.values()] }).toEqual({ active: 0, queued: 0, billable: [0, 0, 0, 0] });
  expect((handler as unknown as { _inFlightRequestBytes: { used?: number } })._inFlightRequestBytes).toMatchObject({ _used: 0 });
  expect(vi.getTimerCount()).toBe(0);
});
