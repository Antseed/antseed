import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANE_REFUSAL_HEADER as NODE_LANE_REFUSAL_HEADER, SELLER_BUSY_CODE as NODE_SELLER_BUSY_CODE, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { BaseProvider } from './base-provider.js';
import { HttpRelay, type RelayConfig } from './http-relay.js';
import { LANE_REFUSAL_HEADER, SELLER_BUSY_CODE, promptBoundaries, type SellerLanes } from './seller-lanes.js';

const SERVICE = 'test-model';
const text = (tokens: number, seed = 'x') => seed.repeat(tokens * 4);

/** A chat request from `buyer`; `turns` user messages of 3000 tokens each, so a later turn extends an earlier one. */
function chat(requestId: string, buyer: string, turns = 1): SerializedHttpRequest {
  const messages = Array.from({ length: turns }, (_, i) => ({ role: 'user', content: `${i} ${text(i === 0 ? 3000 : 1000)}` }));
  return {
    requestId,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer },
    body: new TextEncoder().encode(JSON.stringify({ model: SERVICE, messages })),
  };
}

function config(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    baseUrl: 'https://primary.example.com',
    authHeaderName: 'authorization',
    authHeaderValue: 'Bearer key',
    maxConcurrency: 1,
    allowedServices: [SERVICE],
    lanes: true,
    ...overrides,
  };
}

const promptBoundariesOf = (request: SerializedHttpRequest) => promptBoundaries(JSON.parse(new TextDecoder().decode(request.body)));
const lanesOf = (relay: HttpRelay): SellerLanes => (relay as unknown as { _lanes: SellerLanes })._lanes;
const json = (status: number) => new Response('{"ok":true}', { status, headers: { 'content-type': 'application/json' } });

describe('HttpRelay with seller lanes', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** A relay whose one slot is held by an upstream call until `finish` is called. */
  async function busyRelay(overrides: Partial<RelayConfig> = {}) {
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(config(overrides), { onResponse: (response) => responses.push(response) });
    let finish!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    const first = relay.handleRequest(chat('busy', 'holder'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    return { relay, responses, first, finish };
  }

  it('shares its lane constants with the node, which passes its refusals on', () => {
    expect(LANE_REFUSAL_HEADER).toBe(NODE_LANE_REFUSAL_HEADER);
    expect(SELLER_BUSY_CODE).toBe(NODE_SELLER_BUSY_CODE);
  });

  it('refuses a cold request at the limit with a seller-busy 429 that names the lane and has no retry-after', async () => {
    const { relay, responses, first, finish } = await busyRelay();
    await relay.handleRequest(chat('cold', 'b'));
    const refusal = responses.find((response) => response.requestId === 'cold')!;
    expect(refusal.statusCode).toBe(429);
    expect(refusal.headers).toEqual({ 'content-type': 'application/json', [LANE_REFUSAL_HEADER]: 'cold_full' });
    expect(JSON.parse(new TextDecoder().decode(refusal.body))).toEqual({
      error: { type: 'seller_busy', code: 'seller_busy', message: 'Max concurrency reached' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(json(200));
    await first;
  });

  it('runs the plain limit when lanes are off', async () => {
    const { relay, responses, first, finish } = await busyRelay({ lanes: false });
    expect(lanesOf(relay)).toBeNull();
    expect(relay.checkRequest(chat('check', 'b'))).toBeNull();
    await relay.handleRequest(chat('cold', 'b'));
    const refusal = responses.find((response) => response.requestId === 'cold')!;
    expect(refusal.statusCode).toBe(429);
    expect(refusal.headers).toEqual({ 'content-type': 'application/json' });
    finish(json(200));
    await first;
  });

  it('cuts its limit for a 429 from the upstream the buyer gets, not from one it failed over from', async () => {
    const relay = new HttpRelay(config({
      maxConcurrency: 4,
      fallbackUpstreams: [{ baseUrl: 'https://backup.example.com' }],
    }), { onResponse: () => undefined });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(json(429)).mockResolvedValueOnce(json(200));
    await relay.handleRequest(chat('r1', 'a'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lanesOf(relay).cap).toBe(4);
    expect(lanesOf(relay).stats.ceffDrops).toBe(0);

    // Both upstreams answer 429: the buyer gets the backup's, and the limit drops.
    fetchMock.mockResolvedValueOnce(json(429)).mockResolvedValueOnce(json(429));
    await relay.handleRequest(chat('r2', 'a'));
    expect(lanesOf(relay).cap).toBe(2);
    expect(lanesOf(relay).stats.ceffDrops).toBe(1);
  });

  it('drops a lane refusal header an upstream sends, so its 429 stays the upstream\'s', async () => {
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(config(), { onResponse: (response) => responses.push(response) });
    fetchMock.mockResolvedValueOnce(new Response('{}', {
      status: 429,
      headers: { 'content-type': 'application/json', 'X-Antseed-Lane-Refusal': 'cold_full', 'x-antseed-plugin-note': 'kept' },
    }));
    await relay.handleRequest(chat('r1', 'a'));
    expect(responses[0]!.statusCode).toBe(429);
    expect(Object.keys(responses[0]!.headers).map((name) => name.toLowerCase())).not.toContain(LANE_REFUSAL_HEADER);
    expect(responses[0]!.headers['x-antseed-plugin-note']).toBe('kept');
  });

  it('logs its lanes on the first request, then only when a queue, a refusal or the limit changed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let clock = 1_000_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const relay = new HttpRelay(config({ maxConcurrency: 4 }), { onResponse: () => undefined });
      fetchMock.mockImplementation(async () => json(200));
      await relay.handleRequest(chat('r1', 'a'));
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0]![0]).toMatch(/^\[seller-lanes\] cap=4\/4 /);
      // Steady traffic that never waits changes only the arrival counts.
      for (let i = 2; i <= 4; i += 1) {
        clock += 11_000;
        await relay.handleRequest(chat(`r${i}`, 'a'));
      }
      expect(log).toHaveBeenCalledOnce();
      // An upstream 429 cuts the limit: the next request logs it.
      fetchMock.mockImplementationOnce(async () => json(429));
      clock += 11_000;
      await relay.handleRequest(chat('r5', 'b'));
      clock += 11_000;
      await relay.handleRequest(chat('r6', 'b'));
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls[1]![0]).toContain('cap=2/4');
    } finally {
      log.mockRestore();
      dateNow.mockRestore();
    }
  });

  it('measures service time from 2xx answers only, and learns a prompt only from a 2xx', async () => {
    const relay = new HttpRelay(config(), { onResponse: () => undefined });
    const lanes = lanesOf(relay);
    fetchMock.mockResolvedValueOnce(json(500));
    await relay.handleRequest(chat('r1', 'a'));
    fetchMock.mockRejectedValueOnce(new Error('connection reset'));
    await relay.handleRequest(chat('r2', 'a'));
    expect(lanes.mu).toBe(2000);
    expect(lanes.active).toBe(0);
    expect(relay.checkRequest(chat('r3', 'a', 2))).toBeNull();
    expect(lanes.stats.admittedWarm).toBe(0);

    fetchMock.mockResolvedValueOnce(json(200));
    await relay.handleRequest(chat('r3', 'a'));
    expect(lanes.mu).toBeLessThan(2000);
    fetchMock.mockResolvedValueOnce(json(200));
    await relay.handleRequest(chat('r4', 'a', 2));
    expect(lanes.stats.admittedWarm).toBe(1);
  });

  it('learns no prompt and no service time from a stream the upstream cuts', async () => {
    const chunks: string[] = [];
    const relay = new HttpRelay(config(), { onResponse: () => undefined, onResponseChunk: (chunk) => { chunks.push(new TextDecoder().decode(chunk.data)); } });
    const lanes = lanesOf(relay);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
        controller.error(new Error('connection reset'));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    await relay.handleRequest(chat('r1', 'a'));
    expect(chunks.join('')).toContain('event: error');
    expect(lanes.mu).toBe(2000);
    expect(lanes.active).toBe(0);
    // The next turn is cold: the cut answer was not recorded.
    expect(lanes.classify('a', promptBoundariesOf(chat('r2', 'a', 2))).warm).toBe(false);

    // The same stream, complete: recorded, and its time counts.
    fetchMock.mockResolvedValueOnce(new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    await relay.handleRequest(chat('r1', 'a'));
    expect(lanes.mu).toBeLessThan(2000);
    expect(lanes.classify('a', promptBoundariesOf(chat('r2', 'a', 2))).warm).toBe(true);
  });

  it('logs the first request even when the clock reads under 10 s', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => 5000);
    try {
      const relay = new HttpRelay(config(), { onResponse: () => undefined });
      fetchMock.mockResolvedValueOnce(json(200));
      await relay.handleRequest(chat('r1', 'a'));
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
      dateNow.mockRestore();
    }
  });

  describe('checkRequest (before payment)', () => {
    it('prepares the request only when the cold lane would refuse it', async () => {
      const relay = new HttpRelay(config(), { onResponse: () => undefined });
      const prepare = vi.fn((request: SerializedHttpRequest) => request);
      expect(relay.checkRequest(chat('idle', 'b'), prepare)).toBeNull();
      expect(prepare).not.toHaveBeenCalled();
      const { relay: busy, first, finish } = await busyRelay();
      expect(busy.checkRequest(chat('check', 'b'), prepare)).toMatchObject({ statusCode: 429 });
      expect(prepare).toHaveBeenCalledOnce();
      // A request the provider would not relay has nothing to refuse.
      expect(busy.checkRequest(chat('check', 'b'), () => null)).toBeNull();
      finish(json(200));
      await first;
    });

    it('refuses a cold request while the cold lane is full, with the lane header and no retry-after', async () => {
      const { relay, first, finish } = await busyRelay();
      const before = JSON.stringify(lanesOf(relay).stats);
      expect(relay.checkRequest(chat('check', 'b'))).toEqual({
        statusCode: 429,
        code: 'seller_busy',
        message: 'Max concurrency reached',
        headers: { [LANE_REFUSAL_HEADER]: 'cold_full' },
      });
      // A check changes nothing in the lanes.
      expect(JSON.stringify(lanesOf(relay).stats)).toBe(before);
      finish(json(200));
      await first;
      expect(relay.checkRequest(chat('check', 'b'))).toBeNull();
    });

    it('never refuses a warm request', async () => {
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(config(), { onResponse: (response) => responses.push(response) });
      fetchMock.mockResolvedValueOnce(json(200));
      await relay.handleRequest(chat('turn1', 'a'));
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
      const busy = relay.handleRequest(chat('busy', 'holder'));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      // One cold waiter fills the cold lane: a second cold request would wait too long.
      const queued = relay.handleRequest(chat('queued', 'q'));
      expect(lanesOf(relay).queued).toBe(1);
      expect(lanesOf(relay).wouldRefuseCold('a')).toBe(true);
      expect(relay.checkRequest(chat('turn2', 'a', 2))).toBeNull();
      expect(relay.checkRequest(chat('turn2', 'other', 2))).toMatchObject({ statusCode: 429 });
      fetchMock.mockResolvedValue(json(200));
      finish(json(200));
      await Promise.all([busy, queued]);
    });

    it('is what BaseProvider checks', async () => {
      const provider = new BaseProvider({ name: 'p', services: [SERVICE], pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, relay: config() });
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
      const busy = provider.handleRequest(chat('busy', 'holder'));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(provider.checkRequest(chat('check', 'b'))).toMatchObject({ statusCode: 429, code: 'seller_busy', headers: { [LANE_REFUSAL_HEADER]: 'cold_full' } });
      finish(json(200));
      await busy;
      expect(provider.checkRequest(chat('check', 'b'))).toBeNull();
    });
  });
});
