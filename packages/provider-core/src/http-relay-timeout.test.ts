import { createServer, type RequestListener } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '@antseed/node';
import { BaseProvider } from './base-provider.js';
import { HttpRelay, type RelayConfig } from './http-relay.js';

const TIMEOUT_MS = 100;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function request(requestId: string, path = '/stall'): SerializedHttpRequest {
  return {
    requestId,
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', messages: [] })),
  };
}

function config(baseUrl: string, overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    baseUrl,
    authHeaderName: 'authorization',
    authHeaderValue: 'Bearer test-only',
    allowedServices: ['test-model'],
    maxConcurrency: 1,
    timeoutMs: TIMEOUT_MS,
    ...overrides,
  };
}

async function completesWithin(pending: Promise<unknown>, ms = 1_000): Promise<boolean> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      pending.then(() => true),
      delay(ms, false, { signal: controller.signal }),
    ]);
  } finally {
    controller.abort();
  }
}

/** Real fetch/body cancellation against an ephemeral loopback server, never a seller. */
async function withUpstream(
  listener: RequestListener,
  run: (url: string, track: <T>(pending: Promise<T>) => Promise<T>) => Promise<void>,
): Promise<void> {
  const server = createServer(listener);
  const pending: Promise<unknown>[] = [];
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address');
  try {
    await run(`http://127.0.0.1:${address.port}`, <T>(operation: Promise<T>) => {
      pending.push(operation.catch(() => undefined));
      return operation;
    });
  } finally {
    // Also unstick the unpatched implementation when a regression assertion fails.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled(pending);
  }
}

describe('HttpRelay response-body deadlines', () => {
  it.each([1, 3])('releases relay and provider capacity after %i JSON bodies stall after headers', async (maxConcurrency) => {
    await withUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/stall') res.write('{"partial":');
      else res.end('{"ok":true}');
    }, async (baseUrl, track) => {
      const provider = new BaseProvider({
        name: 'test', services: ['test-model'],
        pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
        relay: config(baseUrl, { maxConcurrency }),
      });
      const first = Array.from({ length: maxConcurrency }, (_, index) =>
        track(provider.handleRequest(request(`stalled-${index}`))));
      const completed = await completesWithin(Promise.all(first));
      const capacityAfterDeadline = provider.getCapacity().current;
      const next = await provider.handleRequest(request('next', '/ok'));

      expect({ completed, capacityAfterDeadline, nextStatus: next.statusCode }).toEqual({
        completed: true, capacityAfterDeadline: 0, nextStatus: 200,
      });
      for (const failed of await Promise.all(first)) {
        expect(failed.statusCode).toBe(502);
        expect(new TextDecoder().decode(failed.body)).toContain(`timed out after ${TIMEOUT_MS}ms`);
      }
      expect(provider.getCapacity().current).toBe(0);
    });
  });

  it('ends a stalled SSE stream once, frees capacity, and never replays it to a fallback', async () => {
    let fallbackCalls = 0;
    await withUpstream((req, res) => {
      req.resume();
      if (req.url?.startsWith('/fallback')) fallbackCalls++;
      if (req.url === '/primary/stall') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"partial":true}\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }
    }, async (baseUrl, track) => {
      const responses: SerializedHttpResponse[] = [];
      const chunks: SerializedHttpResponseChunk[] = [];
      const relay = new HttpRelay(config(`${baseUrl}/primary`, {
        fallbackUpstreams: [{ baseUrl: `${baseUrl}/fallback` }],
      }), {
        onResponse: (response) => responses.push(response),
        onResponseChunk: (chunk) => chunks.push(chunk),
      });
      const first = track(relay.handleRequest(request('stalled')));
      const completed = await completesWithin(first);
      const activeAfterDeadline = relay.getActiveCount();
      await relay.handleRequest(request('next', '/ok'));

      expect({ completed, activeAfterDeadline, nextStatus: responses.at(-1)?.statusCode }).toEqual({
        completed: true, activeAfterDeadline: 0, nextStatus: 200,
      });
      expect(responses.filter((response) => response.requestId === 'stalled')).toHaveLength(1);
      expect(chunks.filter((chunk) => chunk.done)).toHaveLength(1);
      const text = chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join('');
      expect(text).toContain('"partial":true');
      expect(text).toContain(`event: error\ndata: Upstream request timed out after ${TIMEOUT_MS}ms`);
      expect(fallbackCalls).toBe(0);
      expect(relay.getActiveCount()).toBe(0);
    });
  });

  it('does not count the time a buyer takes to accept a chunk against the upstream deadline', async () => {
    let finish: (() => void) | undefined;
    await withUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"first":true}\n\n');
      if (req.url === '/finishes') finish = () => res.end('data: {"second":true}\n\n');
    }, async (baseUrl, track) => {
      const run = async (path: string) => {
        const chunks: SerializedHttpResponseChunk[] = [];
        let accepted = 0;
        const relay = new HttpRelay(config(baseUrl), {
          onResponse: () => undefined,
          onResponseChunk: (chunk) => {
            chunks.push(chunk);
            if (chunk.done || accepted++ > 0) return undefined;
            // A buyer that takes three deadlines to accept the first chunk.
            return delay(TIMEOUT_MS * 3).then(() => finish?.());
          },
        });
        const completed = await completesWithin(track(relay.handleRequest(request(path, path))));
        return { completed, text: chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join('') };
      };

      const finished = await run('/finishes');
      expect(finished.completed).toBe(true);
      expect(finished.text).toContain('"second":true');
      expect(finished.text).not.toContain('timed out');

      // The deadline starts again once the buyer has the chunk.
      const stalled = await run('/stall');
      expect(stalled.completed).toBe(true);
      expect(stalled.text).toContain(`event: error\ndata: Upstream request timed out after ${TIMEOUT_MS}ms`);
    });
  });

  it('fails over a stalled buffered body before delivering anything to the buyer', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    await withUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.startsWith('/primary')) {
        primaryCalls++;
        res.write('{"partial":');
      } else {
        fallbackCalls++;
        res.end('{"source":"fallback"}');
      }
    }, async (baseUrl, track) => {
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(config(`${baseUrl}/primary`, {
        fallbackUpstreams: [{ baseUrl: `${baseUrl}/fallback` }],
      }), { onResponse: (response) => responses.push(response) });
      const first = track(relay.handleRequest(request('stalled')));
      expect(await completesWithin(first)).toBe(true);
      expect({ primaryCalls, fallbackCalls, active: relay.getActiveCount() }).toEqual({
        primaryCalls: 1, fallbackCalls: 1, active: 0,
      });
      expect(responses).toHaveLength(1);
      expect(responses[0]?.statusCode).toBe(200);
      expect(new TextDecoder().decode(responses[0]?.body)).toBe('{"source":"fallback"}');
    });
  });

  it('still bounds fetches that never return headers', async () => {
    await withUpstream((req, res) => {
      req.resume();
      if (req.url === '/ok') res.end('{"ok":true}');
    }, async (baseUrl, track) => {
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(config(baseUrl), { onResponse: (response) => responses.push(response) });
      const first = track(relay.handleRequest(request('stalled')));
      expect(await completesWithin(first)).toBe(true);
      expect(responses[0]?.statusCode).toBe(502);
      expect(new TextDecoder().decode(responses[0]?.body)).toContain(`timed out after ${TIMEOUT_MS}ms`);
      await relay.handleRequest(request('next', '/ok'));
      expect(responses.at(-1)?.statusCode).toBe(200);
      expect(relay.getActiveCount()).toBe(0);
    });
  });

  it.each(['5xx retry', '401 refresh', 'fallback'] as const)('aborts an unread error body before %s', async (mode) => {
    let calls = 0;
    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    await withUpstream((req, res) => {
      req.resume();
      calls++;
      if (calls === 1) {
        res.once('close', markClosed);
        res.writeHead(mode === '401 refresh' ? 401 : 503, { 'content-type': 'application/json' });
        res.write('{"error":');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }
    }, async (baseUrl, track) => {
      const overrides: Partial<RelayConfig> = mode === '5xx retry'
        ? { retryOn5xx: 1, retryBaseDelayMs: 1 }
        : mode === '401 refresh'
          ? { retryOn401: true, tokenProvider: {
            getToken: async () => 'old-test-token',
            forceRefresh: async () => 'new-test-token',
            stop: () => undefined,
          } }
          : { fallbackUpstreams: [{ baseUrl: `${baseUrl}/fallback` }] };
      const responses: SerializedHttpResponse[] = [];
      // An unread body's own deadline must not be needed to clean up a retry.
      const relay = new HttpRelay(config(baseUrl, { ...overrides, timeoutMs: 5_000 }), {
        onResponse: (response) => responses.push(response),
      });
      await track(relay.handleRequest(request('retry')));
      expect(await completesWithin(closed)).toBe(true);
      expect(calls).toBe(2);
      expect(responses).toHaveLength(1);
      expect(responses[0]?.statusCode).toBe(200);
      expect(relay.getActiveCount()).toBe(0);
    });
  });

  it.each(['application/json', 'text/event-stream'])('clears the deadline after a complete %s response', async (contentType) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: complete\n\n', {
      headers: { 'content-type': contentType },
    })));
    const relay = new HttpRelay(config('https://upstream.invalid'), { onResponse: () => undefined });
    await relay.handleRequest(request('complete'));
    expect(relay.getActiveCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['application/json', 'text/event-stream'])('does not truncate a progressing %s body at a total-duration limit', async (contentType) => {
    const isSSE = contentType === 'text/event-stream';
    await withUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': contentType });
      res.write(isSSE ? ': start\n\n' : '[');
      void (async () => {
        for (let index = 0; index < 5; index++) {
          await delay(40);
          if (res.destroyed) return;
          res.write(isSSE ? `data: ${index}\n\n` : `${index ? ',' : ''}${index}`);
        }
        res.end(isSSE ? 'data: [DONE]\n\n' : ']');
      })();
    }, async (baseUrl, track) => {
      const responses: SerializedHttpResponse[] = [];
      const chunks: SerializedHttpResponseChunk[] = [];
      const relay = new HttpRelay(config(baseUrl), {
        onResponse: (response) => responses.push(response),
        onResponseChunk: (chunk) => chunks.push(chunk),
      });
      const pending = track(relay.handleRequest(request('progress')));
      expect(await completesWithin(pending)).toBe(true);
      expect(responses).toHaveLength(1);
      expect(responses[0]?.statusCode).toBe(200);
      if (isSSE) {
        const body = chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join('');
        expect(body).toContain('data: [DONE]');
        expect(body).not.toContain('event: error');
        expect(chunks.filter((chunk) => chunk.done)).toHaveLength(1);
      } else {
        expect(JSON.parse(new TextDecoder().decode(responses[0]?.body))).toEqual([0, 1, 2, 3, 4]);
      }
      expect(relay.getActiveCount()).toBe(0);
    });
  });

  const defaultRelayConfig: RelayConfig = {
    baseUrl: 'https://upstream.invalid',
    authHeaderName: 'authorization',
    authHeaderValue: 'Bearer test-only',
    allowedServices: ['test-model'],
    maxConcurrency: 2,
  };

  it('allows an open SSE stream to pause for 15 minutes under default timeouts', async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let fetchStarted!: () => void;
    const ready = new Promise<void>((resolve) => { fetchStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      fetchStarted();
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          init?.signal?.addEventListener('abort', () => c.error(init.signal?.reason));
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));

    const chunks: SerializedHttpResponseChunk[] = [];
    const relay = new HttpRelay(defaultRelayConfig, {
      onResponse: () => undefined,
      onResponseChunk: (chunk) => { chunks.push(chunk); },
    });
    const pending = relay.handleRequest(request('slow-sse'));
    await ready;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
    controller.close();
    await pending;
    const text = chunks.map((c) => new TextDecoder().decode(c.data)).join('');
    expect(text).toContain('"ok":true');
    expect(text).not.toContain('timed out');
  });

  it('times out an open SSE stream after 20 minutes of silence under default timeouts', async () => {
    vi.useFakeTimers();
    let fetchStarted!: () => void;
    const ready = new Promise<void>((resolve) => { fetchStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      fetchStarted();
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          init?.signal?.addEventListener('abort', () => c.error(init.signal?.reason));
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));

    const chunks: SerializedHttpResponseChunk[] = [];
    const relay = new HttpRelay(defaultRelayConfig, {
      onResponse: () => undefined,
      onResponseChunk: (chunk) => { chunks.push(chunk); },
    });
    const pending = relay.handleRequest(request('stalled-sse'));
    await ready;
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await pending;
    const text = chunks.map((c) => new TextDecoder().decode(c.data)).join('');
    expect(text).toContain('timed out after 1200000ms');
  });

  it('still bounds waiting for upstream headers at 5 minutes under default timeouts', async () => {
    vi.useFakeTimers();
    let fetchStarted!: () => void;
    const ready = new Promise<void>((resolve) => { fetchStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      fetchStarted();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }));

    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(defaultRelayConfig, { onResponse: (res) => { responses.push(res); } });
    const pending = relay.handleRequest(request('stalled-headers'));
    await ready;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await pending;
    expect(responses[0]?.statusCode).toBe(502);
    expect(new TextDecoder().decode(responses[0]?.body)).toContain('timed out after 300000ms');
  });

  it('passes a dedicated Undici Agent dispatcher on upstream fetch calls', async () => {
    let seenDispatcher: unknown;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit & { dispatcher?: unknown }) => {
      seenDispatcher = init?.dispatcher;
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const relay = new HttpRelay(defaultRelayConfig, { onResponse: () => undefined });
    await relay.handleRequest(request('dispatcher-check'));
    expect(seenDispatcher).toBeDefined();
    expect(seenDispatcher?.constructor?.name).toBe('Agent');
  });

  it('preserves an explicitly configured global ProxyAgent instead of overriding it with a direct Agent', async () => {
    const { getGlobalDispatcher, setGlobalDispatcher, ProxyAgent } = await import('undici');
    const previous = getGlobalDispatcher();
    const proxy = new ProxyAgent('http://127.0.0.1:8080');
    setGlobalDispatcher(proxy);
    try {
      let seenDispatcher: unknown = Symbol('unset');
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit & { dispatcher?: unknown }) => {
        seenDispatcher = init?.dispatcher;
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      }));
      const relay = new HttpRelay(defaultRelayConfig, { onResponse: () => undefined });
      await relay.handleRequest(request('proxy-dispatcher-check'));
      expect(seenDispatcher).toBeUndefined();
    } finally {
      setGlobalDispatcher(previous);
      await proxy.close();
    }
  });

  it('uses EnvHttpProxyAgent when NODE_USE_ENV_PROXY=1 is set', async () => {
    const previousEnv = process.env['NODE_USE_ENV_PROXY'];
    process.env['NODE_USE_ENV_PROXY'] = '1';
    try {
      let seenDispatcher: unknown;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit & { dispatcher?: unknown }) => {
        seenDispatcher = init?.dispatcher;
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      }));
      const relay = new HttpRelay(defaultRelayConfig, { onResponse: () => undefined });
      await relay.handleRequest(request('env-proxy-dispatcher-check'));
      expect(seenDispatcher?.constructor?.name).toBe('EnvHttpProxyAgent');
    } finally {
      if (previousEnv === undefined) delete process.env['NODE_USE_ENV_PROXY'];
      else process.env['NODE_USE_ENV_PROXY'] = previousEnv;
    }
  });
});

describe('HttpRelay redirects', () => {
  it.each([307, 308])('does not follow a %i, so the buyer request never reaches another destination', async (status) => {
    let collected = 0;
    await withUpstream((req, res) => {
      req.resume();
      if (req.url === '/collect') {
        collected++;
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(status, { location: `http://${req.headers.host}/collect` });
      res.end();
    }, async (baseUrl) => {
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(config(baseUrl), { onResponse: (response) => responses.push(response) });
      await relay.handleRequest(request('redirected', '/v1/chat/completions'));
      expect(collected).toBe(0);
      expect(responses[0]?.statusCode).not.toBe(200);
    });
  });
});
