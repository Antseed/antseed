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

    it('leaves nothing listening on its signal', async () => {
      fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused()).mockResolvedValueOnce(new Response('recovered'));
      const caller = new AbortController();
      const listening = new Set<unknown>();
      const { addEventListener, removeEventListener } = caller.signal;
      vi.spyOn(caller.signal, 'addEventListener').mockImplementation((type: string, listener: never, options?: never) => { listening.add(listener); addEventListener.call(caller.signal, type, listener, options); });
      vi.spyOn(caller.signal, 'removeEventListener').mockImplementation((type: string, listener: never) => { listening.delete(listener); removeEventListener.call(caller.signal, type, listener); });
      const response = await provider({ ...withBackup, retryBaseDelayMs: 1 }).handleRequestStream(limitedRequest(), { signal: caller.signal, onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(new TextDecoder().decode(response.body)).toBe('recovered');
      expect(caller.signal.addEventListener).toHaveBeenCalled();
      expect(listening.size).toBe(0);
    });
  });
});
