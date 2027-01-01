import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SerializedHttpResponseChunk } from '@antseed/node';
import { BaseProvider } from './base-provider.js';
import { RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST, RATE_LIMIT_HANDLED_BY_HEADER, RATE_LIMIT_RETRIES_SKIPPED_HEADER, type RelayConfig } from './http-relay.js';

const MODEL = 'test-model';

function provider(relay: Partial<RelayConfig> = {}): BaseProvider {
  return new BaseProvider({
    name: 'test',
    services: [MODEL],
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    relay: { baseUrl: 'https://api.example.com', authHeaderName: 'x-api-key', authHeaderValue: 'key', maxConcurrency: 2, allowedServices: [MODEL], ...relay },
  });
}

/** An upstream SSE stream that records how many events were read from it. */
function upstream(events: string[]) {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === events.length) { controller.close(); return; }
      controller.enqueue(new TextEncoder().encode(events[pulled]));
      pulled += 1;
    },
  }, { highWaterMark: 0 });
  return { response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }), pulled: () => pulled };
}

describe('BaseProvider streaming', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => { fetchMock = vi.fn(); globalThis.fetch = fetchMock; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const request = () => ({
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: MODEL, stream: true })),
  });

  it('stops reading the upstream while a chunk is still being delivered', async () => {
    const source = upstream(['data: one\n\n', 'data: two\n\n', 'data: three\n\n']);
    fetchMock.mockResolvedValueOnce(source.response);
    let deliver!: () => void;
    const delivered = new Promise<void>((resolve) => { deliver = resolve; });
    const chunks: SerializedHttpResponseChunk[] = [];

    const done = provider().handleRequestStream(request(), {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => {
        chunks.push(chunk);
        return chunks.length === 1 ? delivered : undefined;
      },
    });

    await vi.waitFor(() => expect(chunks).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chunks).toHaveLength(1);
    expect(source.pulled()).toBe(1);

    deliver();
    const response = await done;
    expect(source.pulled()).toBe(3);
    expect(new TextDecoder().decode(response.body)).toBe('data: one\n\ndata: two\n\ndata: three\n\n');
  });

  it('keeps reading when delivering a chunk fails', async () => {
    fetchMock.mockResolvedValueOnce(upstream(['data: one\n\n', 'data: two\n\n']).response);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await provider().handleRequestStream(request(), {
      onResponseStart: () => {},
      onResponseChunk: async () => { throw new Error('Cannot send in state closed'); },
    });

    expect(new TextDecoder().decode(response.body)).toBe('data: one\n\ndata: two\n\n');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each([
    ['its only upstream', undefined],
    ['its backup upstream', [{ baseUrl: 'https://backup.example.com' }]],
  ])('ends with a 429 left to the buyer when %s claims to stream it with the marker of this network', async (_name, fallbackUpstreams) => {
    const body = 'event: error\ndata: {"error":{"code":"rate_limited"}}\n\n';
    if (fallbackUpstreams) fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({}), { status: 429 }));
    fetchMock.mockResolvedValueOnce(new Response(body, {
      status: 429,
      headers: { 'content-type': 'text/event-stream', 'retry-after': '12', 'x-antseed-streaming': '1' },
    }));
    const limited = provider({ retryOn5xx: 1, retryStatusCodes: [429], fallbackUpstreams });
    const starts: number[] = [];
    const answer = limited.handleRequestStream(
      { ...request(), headers: { 'content-type': 'application/json', [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST } },
      { onResponseStart: ({ statusCode }) => { starts.push(statusCode); }, onResponseChunk: () => {} },
    );
    const response = await Promise.race([answer, new Promise<undefined>((resolve) => { setTimeout(resolve, 1_000, undefined); })]);
    expect(response).toMatchObject({ statusCode: 429, headers: { 'retry-after': '12', [RATE_LIMIT_RETRIES_SKIPPED_HEADER]: '1' } });
    expect(new TextDecoder().decode(response?.body)).toBe(body);
    expect(response?.headers).not.toHaveProperty('x-antseed-streaming');
    expect(starts).toEqual([]);
    expect(limited.getCapacity().current).toBe(0);
  });

  it('starts throttled requests in order, one at a time and as far apart as set', async () => {
    const starts: number[] = [];
    const asked: string[] = [];
    let running = 0;
    fetchMock.mockImplementation(async (_url: string, { headers }: RequestInit) => {
      starts.push(performance.now());
      asked.push((headers as Record<string, string>)['x-order']!);
      expect(running++).toBe(0);
      await new Promise((resolve) => { setTimeout(resolve, asked.length === 1 ? 90 : 5); });
      running--;
      return new Response('{}');
    });
    const relayed = provider({ maxConcurrency: 3, throttle: { minTime: 50, maxConcurrent: 1 } });
    await Promise.all(['1', '2', '3'].map((order) => relayed.handleRequest({ ...request(), requestId: order, headers: { 'content-type': 'application/json', 'x-order': order } })));
    expect(asked).toEqual(['1', '2', '3']);
    // The second waits for the first one's headers, the third for the time between two requests.
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(88);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(48);
  });

  describe('once the caller aborts', () => {
    const limitedRequest = () => ({ ...request(), headers: { 'content-type': 'application/json', [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST } });
    const withBackup = { retryOn5xx: 2, retryStatusCodes: [429], retryBaseDelayMs: 100, fallbackUpstreams: [{ baseUrl: 'https://backup.example.com' }] };
    const limited = () => new Response('{}', { status: 429 });
    const refused = () => new Response('refused', { status: 400 });
    /** An upstream that never answers, until its request is aborted. */
    const silent = (_url: string, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => { reject(signal!.reason as Error); });
    });
    const abortedAfter = async (relay: Partial<RelayConfig>, asked: number, req = limitedRequest()) => {
      const caller = new AbortController();
      const relayed = provider({ timeoutMs: 5_000, ...relay });
      const answer = relayed.handleRequestStream(req, { signal: caller.signal, onResponseStart: () => {}, onResponseChunk: () => {} });
      await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(asked); }, { interval: 1 });
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      caller.abort(new Error('buyer left'));
      const response = await Promise.race([answer, new Promise<undefined>((resolve) => { setTimeout(resolve, 40, undefined); })]);
      const current = relayed.getCapacity().current;
      // Long enough for a retry that was still waiting.
      await new Promise((resolve) => { setTimeout(resolve, 250); });
      expect(fetchMock).toHaveBeenCalledTimes(asked);
      return { status: response?.statusCode, body: new TextDecoder().decode(response?.body), current };
    };

    it('makes no retry it was waiting for, and sends the backup upstream\'s refusal at once', async () => {
      fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused()).mockImplementation(async () => new Response('recovered'));
      expect(await abortedAfter(withBackup, 2)).toMatchObject({ status: 400, body: 'refused', current: 0 });
    });

    it('stops a retry that is running, and asks no upstream after it', async () => {
      const first = { baseUrl: 'https://first.example.com' };
      fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused()).mockImplementationOnce(silent)
        .mockImplementation(async () => new Response('recovered'));
      const config = { ...withBackup, retryBaseDelayMs: 1, fallbackUpstreams: [first, ...withBackup.fallbackUpstreams] };
      expect(await abortedAfter(config, 4)).toMatchObject({ status: 400, body: 'refused', current: 0 });
    });

    it('waits for no ordinary retry and asks no backup upstream', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 })).mockImplementation(async () => new Response('recovered'));
      expect(await abortedAfter(withBackup, 1, request())).toMatchObject({ status: 502, current: 0 });
    });

    it('ends an answer that is streaming, and returns what came of it', async () => {
      fetchMock.mockImplementationOnce(async (_url: string, { signal }: RequestInit) => new Response(new ReadableStream<Uint8Array>({
        start: (stream) => {
          signal!.addEventListener('abort', () => { stream.error(signal!.reason); });
          stream.enqueue(new TextEncoder().encode('data: one\n\n'));
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const answer = await abortedAfter({}, 1, request());
      expect(answer).toMatchObject({ status: 200, current: 0 });
      expect(answer.body).toBe('data: one\n\nevent: error\ndata: buyer left\n\n');
    });

    /** What listens on `signal` from now on. */
    const listenersOf = (signal: AbortSignal) => {
      const listening = new Set<unknown>();
      const { addEventListener, removeEventListener } = signal;
      vi.spyOn(signal, 'addEventListener').mockImplementation((type: string, listener: never, options?: never) => { listening.add(listener); addEventListener.call(signal, type, listener, options); });
      vi.spyOn(signal, 'removeEventListener').mockImplementation((type: string, listener: never) => { listening.delete(listener); removeEventListener.call(signal, type, listener); });
      return listening;
    };

    describe('and the upstream is throttled', () => {
      const soon = <T>(answer: Promise<T>) => Promise.race([answer, new Promise<undefined>((resolve) => { setTimeout(resolve, 60, undefined); })]);
      const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
      const streamed = (relayed: BaseProvider, req = request(), signal?: AbortSignal) => relayed.handleRequestStream(req, { signal, onResponseStart: () => {}, onResponseChunk: () => {} });
      const inUse = (relayed: BaseProvider) => [relayed.getCapacity().current, relayed['_relay'].getActiveCount(), relayed['_pending'].size];
      const limiterOf = (relayed: BaseProvider) => relayed['_relay']['_limiter']!;
      const live = () => ({ ...request(), requestId: 'live' });

      it('looks up no token and spends no permit for a request aborted before it starts', async () => {
        const getToken = vi.fn(async () => 'token');
        const extraHeadersProvider = vi.fn(async () => undefined);
        const relayed = provider({ throttle: { reservoir: 1 }, tokenProvider: { getToken } as unknown as RelayConfig['tokenProvider'], extraHeadersProvider });
        fetchMock.mockImplementation(async () => new Response('live'));
        expect(await streamed(relayed, request(), AbortSignal.abort(new Error('buyer left')))).toMatchObject({ statusCode: 502 });
        expect([getToken, extraHeadersProvider, fetchMock].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0]);
        expect(await soon(streamed(relayed, live()))).toMatchObject({ statusCode: 200 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      /** The primary's 429 and the backup's refusal spent both permits; the retry that waits for a third is given up. */
      const givenUp = async () => {
        const relayed = provider({ ...withBackup, retryOn5xx: 1, retryBaseDelayMs: 2, maxConcurrency: 1, throttle: { reservoir: 2 } });
        fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused()).mockImplementation(async () => new Response('live'));
        const caller = new AbortController();
        const answer = streamed(relayed, limitedRequest(), caller.signal);
        await vi.waitFor(() => { expect([fetchMock.mock.calls.length, limiterOf(relayed).queued()]).toEqual([2, 1]); }, { interval: 1 });
        caller.abort(new Error('buyer left'));
        const response = await soon(answer);
        expect([response?.statusCode, new TextDecoder().decode(response?.body)]).toEqual([400, 'refused']);
        expect(inUse(relayed)).toEqual([0, 0, 0]);
        return relayed;
      };

      it('frees its slot before a permit comes, and leaves that permit to a request that waits', async () => {
        const relayed = await givenUp();
        const waiting = streamed(relayed, live());
        expect(await soon(waiting)).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await limiterOf(relayed).incrementReservoir(1);
        expect(await soon(waiting)).toMatchObject({ statusCode: 200 });
        expect(await limiterOf(relayed).currentReservoir()).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(3);
      });

      it('gives back a permit that comes while no request waits', async () => {
        const relayed = await givenUp();
        await limiterOf(relayed).incrementReservoir(1);
        await pause(40);
        expect(await limiterOf(relayed).currentReservoir()).toBe(1);
        expect(await soon(streamed(relayed, live()))).toMatchObject({ statusCode: 200 });
        expect(await limiterOf(relayed).currentReservoir()).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(3);
      });

      it('asks no more of the upstream after a refill than that brings, when requests were given up before it', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
        try {
          const began = performance.now();
          const now = () => performance.now() - began;
          const starts: number[] = [];
          fetchMock.mockImplementation(async () => { starts.push(now()); return new Response('{}'); });
          const relayed = provider({
            maxConcurrency: 8,
            throttle: { reservoir: 4, reservoirRefreshAmount: 4, reservoirRefreshInterval: 500, maxConcurrent: 4, minTime: 55 },
          });
          await vi.advanceTimersByTimeAsync(455);
          const caller = new AbortController();
          const first = [0, 1, 2, 3].map((n) => streamed(relayed, { ...request(), requestId: `first-${n}` }, n === 0 ? undefined : caller.signal));
          await vi.advanceTimersByTimeAsync(25);
          expect(starts).toHaveLength(1);
          caller.abort(new Error('buyer left'));
          expect((await Promise.all(first)).map(({ statusCode }) => statusCode)).toEqual([200, 502, 502, 502]);
          await vi.advanceTimersByTimeAsync(72);
          const next = Array.from({ length: 7 }, (_, n) => streamed(relayed, { ...request(), requestId: `next-${n}` }));
          await vi.advanceTimersByTimeAsync(445);
          expect(now()).toBeLessThan(1_000);
          expect(starts.filter((start) => start >= 500)).toHaveLength(4);
          await vi.advanceTimersByTimeAsync(300);
          expect((await Promise.all(next)).map(({ statusCode }) => statusCode)).toEqual(Array(7).fill(200));
          expect(starts[5]).toBeGreaterThanOrEqual(1_000);
          expect(starts.every((start, n) => n === 0 || start - starts[n - 1]! >= 55)).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('answers every request, and holds nothing, when the limiter can permit none', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
          const relayed = provider({ maxConcurrency: 1, throttle: { maxConcurrent: 0 } });
          for (const requestId of ['req-1', 'req-2']) {
            const caller = new AbortController();
            const listening = listenersOf(caller.signal);
            expect(await soon(streamed(relayed, { ...request(), requestId }, caller.signal))).toMatchObject({ statusCode: 502 });
            expect([...inUse(relayed), listening.size]).toEqual([0, 0, 0, 0]);
          }
          await pause(10);
          expect(fetchMock).not.toHaveBeenCalled();
          expect(unhandled).not.toHaveBeenCalled();
        } finally {
          process.off('unhandledRejection', unhandled);
        }
      });

      it('goes on when a permit cannot be given back, and passes on what a request throws', async () => {
        const relayed = await givenUp();
        const limiter = limiterOf(relayed);
        const giveBack = vi.spyOn(limiter, 'incrementReservoir');
        await limiter.incrementReservoir(1);
        giveBack.mockRejectedValueOnce(new Error('no store'));
        await vi.waitFor(() => { expect(giveBack).toHaveBeenCalledTimes(2); });
        const waiting = streamed(relayed, live());
        expect(await soon(waiting)).toBeUndefined();
        await limiter.incrementReservoir(1);
        expect(await soon(waiting)).toMatchObject({ statusCode: 200 });
        await limiter.incrementReservoir(1);
        await expect(limiter.run(() => { throw new Error('at once'); }, undefined)).rejects.toThrow('at once');
      });

      it.each([
        ['at once, after the time between requests is over', 220, 0],
        ['after the time between requests, before it is over', 0, 150],
      ])('frees its slot before the time between requests is over, and starts the next request %s', async (_name, arrivesAfter, notBefore) => {
        const relayed = provider({ retryOn5xx: 1, retryBaseDelayMs: 2, maxConcurrency: 1, throttle: { minTime: 200, maxConcurrent: 1 } });
        const starts: number[] = [];
        fetchMock.mockImplementation(async () => {
          starts.push(performance.now());
          return new Response('{}', { status: starts.length === 1 ? 503 : 200 });
        });
        const caller = new AbortController();
        const answer = streamed(relayed, request(), caller.signal);
        await vi.waitFor(() => { expect(starts).toHaveLength(1); }, { interval: 1 });
        await pause(20);
        caller.abort(new Error('buyer left'));
        expect(await soon(answer)).toMatchObject({ statusCode: 502 });
        expect(inUse(relayed)).toEqual([0, 0, 0]);
        await pause(arrivesAfter);
        const arrived = performance.now();
        expect(await streamed(relayed, live())).toMatchObject({ statusCode: 200 });
        expect(starts).toHaveLength(2);
        expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(198);
        expect(starts[1]! - arrived).toBeGreaterThanOrEqual(notBefore);
        expect(starts[1]! - arrived).toBeLessThan(notBefore + 100);
      });
    });

    it.each([
      ['a throttled upstream', { throttle: { reservoir: 9, minTime: 5 } }],
      ['any other', {}],
    ])('leaves nothing listening on its signal, with %s', async (_name, throttle) => {
      fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused()).mockResolvedValueOnce(new Response('recovered'));
      const caller = new AbortController();
      const listening = listenersOf(caller.signal);
      const response = await provider({ ...withBackup, ...throttle, retryBaseDelayMs: 1 }).handleRequestStream(limitedRequest(), { signal: caller.signal, onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(new TextDecoder().decode(response.body)).toBe('recovered');
      expect(caller.signal.addEventListener).toHaveBeenCalled();
      expect(listening.size).toBe(0);
    });
  });
});
