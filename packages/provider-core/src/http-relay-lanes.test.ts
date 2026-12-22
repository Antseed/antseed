import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LANE_REFUSAL_HEADER as NODE_LANE_REFUSAL_HEADER,
  SELLER_BUSY_CODE as NODE_SELLER_BUSY_CODE,
  buildSellerBusyResponse as nodeBuildSellerBusyResponse,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/node';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

  it('shares its lane constants and busy response shape with the node without requiring new node runtime exports', async () => {
    expect(LANE_REFUSAL_HEADER).toBe(NODE_LANE_REFUSAL_HEADER);
    expect(SELLER_BUSY_CODE).toBe(NODE_SELLER_BUSY_CODE);
    const { relay, responses, first, finish } = await busyRelay();
    await relay.handleRequest(chat('shape', 'b'));
    expect(responses.find((r) => r.requestId === 'shape')).toEqual(nodeBuildSellerBusyResponse('shape', 'cold_full'));
    finish(json(200));
    await first;
    // Peer compatibility: provider-core must not import newly added runtime symbols from @antseed/node.
    const srcDir = fileURLToPath(new URL('.', import.meta.url));
    const forbiddenNewNodeExports = new Set([
      'LANE_REFUSAL_HEADER',
      'SELLER_BUSY_CODE',
      'buildSellerBusyResponse',
      'laneRefusalOf',
      'parseLaneRefusalHeader',
      'SellerLaneRefusalError',
      'sellerLaneRefusalErrorOf',
      'StreamOutcome',
    ]);
    const laneTouchedFiles = new Set(['index.ts', 'http-relay.ts', 'http-headers.ts', 'seller-lanes.ts', 'sse-error.ts', 'base-provider.ts']);
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
      const src = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), 'utf8');
      const runtimeStatements = [...src.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]@antseed\/node['"]/gm)];
      for (const match of runtimeStatements) {
        // A namespace import loads on any node version: a missing export is only undefined.
        if (/^import\s+\*\s+as\s/.test(match[0]) && !laneTouchedFiles.has(file)) continue;
        const named = match[0].match(/\{([^}]+)\}/);
        expect(named, `${file} has non-named runtime import from @antseed/node: ${match[0]}`).not.toBeNull();
        for (const sym of named![1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
          if (sym.startsWith('type ')) continue;
          const clean = sym.split(/\s+as\s+/)[0]!.trim();
          expect(forbiddenNewNodeExports.has(clean), `${file} imports newly added runtime symbol ${clean} from @antseed/node`).toBe(false);
          if (laneTouchedFiles.has(file)) {
            expect(clean, `${file} imports unexpected runtime symbol ${clean} from @antseed/node`).toBe('ANTSEED_STREAMING_RESPONSE_HEADER');
          }
        }
      }
    }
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

  it('keeps a service-specific fallback 429 from cutting shared cap or dropping an unrelated service waiter', async () => {
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(config({
      maxConcurrency: 2,
      allowedServices: ['model-a', 'model-b'],
      fallbackUpstreams: [{ baseUrl: 'https://fallback-a.example.com', services: ['model-a'] }],
    }), { onResponse: (response) => responses.push(response) });
    const reqFor = (requestId: string, buyer: string, model: string): SerializedHttpRequest => ({
      requestId,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer },
      body: new TextEncoder().encode(JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] })),
    });
    let finishHold!: (response: Response) => void;
    let finishAFallback!: (response: Response) => void;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('https://fallback-a.example.com')) {
        return new Promise<Response>((resolve) => { finishAFallback = resolve; });
      }
      if (fetchMock.mock.calls.length === 1) {
        return new Promise<Response>((resolve) => { finishHold = resolve; });
      }
      if (fetchMock.mock.calls.length === 2) {
        return Promise.resolve(json(503));
      }
      return Promise.resolve(json(200));
    });
    const holdB = relay.handleRequest(reqFor('hold-b', 'h', 'model-b'));
    const failA = relay.handleRequest(reqFor('fail-a', 'a', 'model-a'));
    await vi.waitFor(() => expect(finishAFallback).toBeDefined());
    // Queue an unrelated model-b request while both slots are busy.
    const queuedB = relay.handleRequest(reqFor('queued-b', 'b', 'model-b'));
    expect(lanesOf(relay).queued).toBe(1);
    // model-a's service-specific fallback returns 429: shared cap stays 2 and model-b stays queued and gets served.
    finishAFallback(json(429));
    await failA;
    expect(lanesOf(relay).cap).toBe(2);
    await queuedB;
    expect(responses.find((r) => r.requestId === 'queued-b')?.statusCode).toBe(200);
    finishHold(json(200));
    await holdB;
  });

  it('cancels a queued request when the buyer disconnects and never calls upstream for it', async () => {
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(config({ maxConcurrency: 2 }), { onResponse: (response) => responses.push(response) });
    let finishFirst!: (response: Response) => void;
    let finishSecond!: (response: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishFirst = resolve; }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishSecond = resolve; }));
    const first = relay.handleRequest(chat('first', 'a'));
    const second = relay.handleRequest(chat('second', 'c'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // With maxConcurrency=2 and mu=2000, predicted cold wait is 2000ms <= 3000ms, so buyer b queues.
    const ac = new AbortController();
    const queuedCancelled = relay.handleRequest(chat('gone', 'b'), ac.signal);
    expect(lanesOf(relay).queued).toBe(1);
    ac.abort();
    await expect(queuedCancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(lanesOf(relay).queued).toBe(0);
    fetchMock.mockResolvedValue(json(200));
    finishFirst(json(200));
    finishSecond(json(200));
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(responses.find((r) => r.requestId === 'gone')).toBeUndefined();
  });

  it('does not warm the prompt or update mu on an HTTP 200 SSE stream that emits response.failed and closes cleanly', async () => {
    const relay = new HttpRelay(config({ maxConcurrency: 1 }), { onResponse: () => undefined, onResponseChunk: () => undefined });
    const sse = 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":"upstream boom"}}}\n\n';
    fetchMock.mockResolvedValueOnce(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const beforeMu = lanesOf(relay).mu;
    const req = chat('sse-fail', 'a');
    await relay.handleRequest(req);
    expect(lanesOf(relay).mu).toBe(beforeMu);
    expect(lanesOf(relay).classify('a', promptBoundariesOf(req)).warm).toBe(false);
  });

  it('isolates per-service caps on multi-service relays across cooldown flips, per-service fallbacks, and single-upstream 429s', async () => {
    const reqFor = (requestId: string, buyer: string, model: string): SerializedHttpRequest => ({
      requestId,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer, 'x-antseed-service': model },
      body: new TextEncoder().encode(JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] })),
    });

    // (a) Request 2 cooldown flip: primary + fallback-a; primary fails then fallback-a returns 429,
    // then on request 2 fallback-a returns 429 and fails over to primary (which also returns 503).
    // Global cap and model-b's cap must stay at 4.
    const relayA = new HttpRelay(config({
      maxConcurrency: 4,
      allowedServices: ['model-a', 'model-b'],
      fallbackUpstreams: [{ baseUrl: 'https://fallback-a.example.com', services: ['model-a'] }],
    }), { onResponse: () => undefined });
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(json(url.startsWith('https://fallback-a.example.com') ? 429 : 503)),
    );
    await relayA.handleRequest(reqFor('a1', 'buyer-1', 'model-a'));
    await relayA.handleRequest(reqFor('a2', 'buyer-1', 'model-a'));
    expect(lanesOf(relayA).cap).toBe(4);
    expect(lanesOf(relayA).serviceCap('model-a')).toBeLessThan(4);
    expect(lanesOf(relayA).serviceCap('model-b')).toBe(4);
    expect(relayA.checkRequest(reqFor('b-check', 'buyer-2', 'model-b'))).toBeNull();

    // (b) Primary fails for model-a while model-b has a healthy fallback-b.
    const responsesB: SerializedHttpResponse[] = [];
    const relayB = new HttpRelay(config({
      maxConcurrency: 4,
      allowedServices: ['model-a', 'model-b'],
      fallbackUpstreams: [{ baseUrl: 'https://fallback-b.example.com', services: ['model-b'] }],
    }), { onResponse: (r) => responsesB.push(r) });
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(json(url.startsWith('https://fallback-b.example.com') ? 200 : 429)),
    );
    await relayB.handleRequest(reqFor('a-fail', 'buyer-1', 'model-a'));
    await relayB.handleRequest(reqFor('b-ok', 'buyer-2', 'model-b'));
    expect(lanesOf(relayB).cap).toBe(4);
    expect(lanesOf(relayB).serviceCap('model-b')).toBe(4);
    expect(responsesB.find((r) => r.requestId === 'b-ok')?.statusCode).toBe(200);

    // (c) Single-upstream multi-service: repeated model-a 429s throttle model-a while model-b stays uncapped.
    const relaySingle = new HttpRelay(config({
      maxConcurrency: 4,
      allowedServices: ['model-a', 'model-b'],
    }), { onResponse: () => undefined });
    fetchMock.mockResolvedValue(json(429));
    await relaySingle.handleRequest(reqFor('s1', 'buyer-1', 'model-a'));
    await relaySingle.handleRequest(reqFor('s2', 'buyer-1', 'model-a'));
    expect(lanesOf(relaySingle).cap).toBe(4);
    expect(lanesOf(relaySingle).serviceCap('model-a')).toBe(2);
    expect(lanesOf(relaySingle).serviceCap('model-b')).toBe(4);
    expect(relaySingle.checkRequest(reqFor('b-still-ok', 'buyer-2', 'model-b'))).toBeNull();
  });

  it('uses the same canonical advertised service key in preflight and dispatch even when a wrapper rewrites body.model', async () => {
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(config({
      maxConcurrency: 4,
      allowedServices: ['alias-a', 'model-b'],
      serviceRewriteMap: { 'alias-a': 'upstream-a' },
    }), { onResponse: (r) => responses.push(r) });
    const rewritten = (request: SerializedHttpRequest): SerializedHttpRequest => ({
      ...request,
      body: new TextEncoder().encode(JSON.stringify({ model: 'upstream-a', messages: [{ role: 'user', content: 'hi' }] })),
    });
    const aliasReq = (requestId: string, buyer: string): SerializedHttpRequest => ({
      requestId,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer, 'x-antseed-service': 'alias-a' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'alias-a', messages: [{ role: 'user', content: 'hi' }] })),
    });

    // Cut alias-a's per-service cap down to 2 via two 429s (while relay-wide cap stays 4).
    fetchMock.mockResolvedValueOnce(json(429)).mockResolvedValueOnce(json(429));
    await relay.handleRequest(rewritten(aliasReq('cut1', 'b0')));
    await relay.handleRequest(rewritten(aliasReq('cut2', 'b0')));
    expect(lanesOf(relay).cap).toBe(4);
    expect(lanesOf(relay).serviceCap('alias-a')).toBe(2);

    // Fill alias-a's 2 active slots + 1 cold waiter so alias-a's cold gate is full (with 2 relay-wide slots still free).
    let finish1!: (r: Response) => void;
    let finish2!: (r: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finish1 = resolve; }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finish2 = resolve; }));
    const a1 = relay.handleRequest(rewritten(aliasReq('a1', 'b1')));
    const a2 = relay.handleRequest(rewritten(aliasReq('a2', 'b2')));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    const aQueued = relay.handleRequest(rewritten(aliasReq('a-q', 'b3')));
    expect(lanesOf(relay).queued).toBe(1);

    // Preflight on the advertised alias must refuse, matching dispatch, even though relay-wide slots are free.
    expect(relay.checkRequest(aliasReq('a-check', 'b4'), rewritten)).toMatchObject({
      statusCode: 429,
      code: 'seller_busy',
      headers: { [LANE_REFUSAL_HEADER]: 'cold_full' },
    });

    fetchMock.mockResolvedValue(json(200));
    finish1(json(200));
    finish2(json(200));
    await Promise.all([a1, a2, aQueued]);
  });
});
