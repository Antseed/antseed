import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { HttpRelay, RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST, RATE_LIMIT_HANDLED_BY_HEADER, RATE_LIMIT_RETRIES_SKIPPED_HEADER, fallbackServesService, type RelayConfig, type RelayCallbacks } from './http-relay.js';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  RATE_LIMIT_HANDLED_BY_BUYER,
  RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST as NODE_RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST,
  RATE_LIMIT_HANDLED_BY_HEADER as NODE_RATE_LIMIT_HANDLED_BY_HEADER,
  RATE_LIMIT_RETRIES_SKIPPED_HEADER as NODE_RATE_LIMIT_RETRIES_SKIPPED_HEADER,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
  type SerializedHttpResponseChunk,
} from '@antseed/node';

function makeRequest(overrides?: Partial<SerializedHttpRequest>): SerializedHttpRequest {
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'claude-sonnet-4-20250514', messages: [] })),
    ...overrides,
  };
}

function makeConfig(overrides?: Partial<RelayConfig>): RelayConfig {
  return {
    baseUrl: 'https://api.example.com',
    authHeaderName: 'x-api-key',
    authHeaderValue: 'sk-test-key',
    maxConcurrency: 2,
    allowedServices: ['claude-sonnet-4-20250514'],
    ...overrides,
  };
}

describe('HttpRelay', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('relays a successful non-streaming response', async () => {
    const responseBody = JSON.stringify({ id: 'msg_1', content: [{ text: 'Hello' }] });
    fetchMock.mockResolvedValueOnce(new Response(responseBody, {
      status: 200,
      headers: { 'content-type': 'application/json', 'request-id': 'upstream-1' },
    }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    await relay.handleRequest(makeRequest());

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(200);
    expect(responses[0]!.requestId).toBe('req-1');
    expect(responses[0]!.headers['content-type']).toBe('application/json');

    // Verify fetch was called with the right URL and auth
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/messages');
    expect((opts.headers as Record<string, string>)['x-api-key']).toBe('sk-test-key');
  });

  it('drops the buyer User-Agent and names none of its own', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(makeConfig(), { onResponse: () => undefined });

    await relay.handleRequest(makeRequest({
      headers: {
        'content-type': 'application/json',
        'User-Agent': 'Python-urllib/3.12',
      },
    }));

    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = opts.headers as Record<string, string>;
    expect(Object.keys(sentHeaders).filter((key) => key.toLowerCase() === 'user-agent')).toEqual([]);
  });

  it.each([
    ['extraHeaders', 'custom-plugin/1.0'],
    ['defaultHeaders', 'default-plugin/2.0'],
  ] as const)('preserves a seller plugin User-Agent from %s', async (source, userAgent) => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ [source]: { 'User-Agent': userAgent } }),
      { onResponse: () => undefined },
    );
    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'user-agent': 'Python-urllib/3.12' },
    }));
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = opts.headers as Record<string, string>;
    expect(sentHeaders['User-Agent']).toBe(userAgent);
    expect(sentHeaders['user-agent']).toBeUndefined();
  });

  it('sends the extraHeadersProvider User-Agent a 401 refresh supplies, after none on the first attempt', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const extraHeadersProvider = vi.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValue({ 'User-Agent': 'refreshed-plugin/3.0' });

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: '',
        retryOn401: true,
        tokenProvider: {
          getToken: async () => 'token-1',
          forceRefresh: async () => 'token-2',
        },
        extraHeadersProvider,
      }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'user-agent': 'Python-urllib/3.12' },
    }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(new Headers(firstHeaders).get('user-agent')).toBeNull();

    const retryHeaders = (fetchMock.mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(retryHeaders['User-Agent']).toBe('refreshed-plugin/3.0');
    expect(retryHeaders['user-agent']).toBeUndefined();
    expect(new Headers(retryHeaders).get('user-agent')).toBe('refreshed-plugin/3.0');
  });

  it('keeps the extraHeadersProvider User-Agent on a 401 retry when the refresh names none', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const extraHeadersProvider = vi.fn()
      .mockResolvedValueOnce({ 'User-Agent': 'dynamic-plugin/1.0' })
      .mockResolvedValue({});

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: '',
        retryOn401: true,
        tokenProvider: {
          getToken: async () => 'token-1',
          forceRefresh: async () => 'token-2',
        },
        extraHeaders: { 'user-agent': 'static-plugin/1.0' },
        extraHeadersProvider,
      }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'user-agent': 'Python-urllib/3.12' },
    }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const sent = (call as [string, RequestInit])[1].headers as Record<string, string>;
      expect(Object.keys(sent).filter((key) => key.toLowerCase() === 'user-agent')).toHaveLength(1);
      expect(new Headers(sent).get('user-agent')).toBe('dynamic-plugin/1.0');
    }
  });

  it("keeps a forwarded buyer's User-Agent on a 401 retry", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: '',
        retryOn401: true,
        tokenProvider: {
          getToken: async () => 'token-1',
          forceRefresh: async () => 'token-2',
        },
        extraHeadersProvider: async () => ({ 'chatgpt-account-id': 'account-1' }),
        forwardClientUserAgent: /^codex/i,
      }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'User-Agent': 'codex_cli_rs/0.1.0' },
    }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const sent = (call as [string, RequestInit])[1].headers as Record<string, string>;
      expect(Object.keys(sent).filter((key) => key.toLowerCase() === 'user-agent')).toHaveLength(1);
      expect(new Headers(sent).get('user-agent')).toBe('codex_cli_rs/0.1.0');
    }
  });

  it.each([
    ['non-blank static', 'static-plugin/1.0'],
    ['blank static', '   '],
  ] as const)('resolves mixed-case extraHeaders (%s) and extraHeadersProvider User-Agent consistently on initial and 401 retry', async (_label, staticUa) => {
    fetchMock
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const extraHeadersProvider = vi.fn()
      .mockResolvedValueOnce({ 'User-Agent': 'dynamic-first/1.0' })
      .mockResolvedValue({ 'User-Agent': 'dynamic-retry/2.0' });

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: '',
        retryOn401: true,
        extraHeaders: { 'user-agent': staticUa },
        defaultHeaders: { 'User-Agent': 'default-plugin/0.1' },
        tokenProvider: {
          getToken: async () => 'token-1',
          forceRefresh: async () => 'token-2',
        },
        extraHeadersProvider,
      }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'user-agent': 'Python-urllib/3.12' },
    }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(firstHeaders['User-Agent']).toBe('dynamic-first/1.0');
    expect(firstHeaders['user-agent']).toBeUndefined();
    expect(new Headers(firstHeaders).get('user-agent')).toBe('dynamic-first/1.0');

    const retryHeaders = (fetchMock.mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(retryHeaders['User-Agent']).toBe('dynamic-retry/2.0');
    expect(retryHeaders['user-agent']).toBeUndefined();
    expect(new Headers(retryHeaders).get('user-agent')).toBe('dynamic-retry/2.0');
  });

  it('hands fetch a body it does not rewrite without copying it first', async () => {
    fetchMock.mockResolvedValueOnce(new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const relay = new HttpRelay(makeConfig(), { onResponse: () => undefined });
    const body = new TextEncoder().encode('not json');

    await relay.handleRequest(makeRequest({ headers: { 'content-type': 'text/plain' }, body }));

    const sent = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as Buffer;
    expect(sent.buffer).toBe(body.buffer);
    expect(Buffer.from(sent).toString()).toBe('not json');
  });

  it('rejects disallowed service', async () => {
    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-4', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(403);
    const body = JSON.parse(new TextDecoder().decode(responses[0]!.body)) as { error: string };
    expect(body.error).toContain('not in the allowed list');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows any service when allowedServices is empty', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig({ allowedServices: [] }), callbacks);
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'any-model', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(200);
  });

  it('does not inject chat-only fields into image requests', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const relay = new HttpRelay(
      makeConfig({
        allowedServices: ['venice-sd35'],
        injectJsonFields: {
          venice_parameters: { include_venice_system_prompt: false },
        },
      }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      path: '/v1/images/generations',
      body: new TextEncoder().encode(JSON.stringify({
        model: 'venice-sd35',
        prompt: 'A seedling',
      })),
    }));

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const upstreamBody = JSON.parse(
      new TextDecoder().decode(options.body as Uint8Array),
    ) as Record<string, unknown>;
    expect(upstreamBody).toEqual({ model: 'venice-sd35', prompt: 'A seedling' });
  });

  it('judges a media request by the path it sends, however the path is written', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ allowedServices: ['venice-sd35'], injectJsonFields: { venice_parameters: { include_venice_system_prompt: false } } }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({
      path: '/v1/./images/generations',
      body: new TextEncoder().encode(JSON.stringify({ model: 'venice-sd35', prompt: 'A seedling' })),
    }));

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(new TextDecoder().decode(options.body as Uint8Array))).toEqual({ model: 'venice-sd35', prompt: 'A seedling' });
  });

  it('applies a path rewrite to the path it sends, however the path is written', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' } }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({ path: '/v1/./chat/completions' }));

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v4/chat/completions');
  });

  it('matches a path rewrite key exactly, query string included', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ pathRewrite: { '/v1/chat/completions?api-version=1': '/v4/chat/completions?api-version=2' } }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({ path: '/v1/chat/completions?api-version=1' }));
    await relay.handleRequest(makeRequest({ path: '/v1/chat/completions?client_version=1' }));

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.example.com/v4/chat/completions?api-version=2',
      'https://api.example.com/v1/chat/completions?client_version=1',
    ]);
  });

  it('asks for usage when a path rewrite points at a completions path', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ pathRewrite: { '/generate': '/v1/chat/completions' } }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({ path: '/generate', body: new TextEncoder().encode(JSON.stringify({ model: 'claude-sonnet-4-20250514', stream: true })) }));

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(JSON.parse(new TextDecoder().decode(options.body as Uint8Array)).stream_options).toEqual({ include_usage: true });
  });

  it('asks for usage on a completions path rewritten to one that does not look like it', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ pathRewrite: { '/v1/chat/completions': '/v1/text/chatcompletion_v2' } }),
      { onResponse: () => undefined },
    );

    await relay.handleRequest(makeRequest({ path: '/v1/chat/completions', body: new TextEncoder().encode(JSON.stringify({ model: 'claude-sonnet-4-20250514', stream: true })) }));

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/text/chatcompletion_v2');
    expect(JSON.parse(new TextDecoder().decode(options.body as Uint8Array)).stream_options).toEqual({ include_usage: true });
  });

  it('does not inject chat-only fields into speech requests', async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));

    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(
      makeConfig({
        allowedServices: ['tts-kokoro'],
        injectJsonFields: { venice_parameters: { include_venice_system_prompt: false } },
      }),
      { onResponse: (response) => responses.push(response) },
    );

    await relay.handleRequest(makeRequest({
      path: '/v1/audio/speech',
      body: new TextEncoder().encode(JSON.stringify({ model: 'tts-kokoro', input: 'Hi', voice: 'af_sky' })),
    }));

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(new TextDecoder().decode(options.body as Uint8Array))).toEqual({ model: 'tts-kokoro', input: 'Hi', voice: 'af_sky' });
    expect(Array.from(responses[0]!.body)).toEqual([1, 2]);
    expect(responses[0]!.headers['content-type']).toBe('audio/mpeg');
  });

  it('rewrites a multipart modelId field in place instead of adding a model field', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const relay = new HttpRelay(
      makeConfig({ allowedServices: ['edit-model'] }),
      { onResponse: () => undefined },
    );
    const form = new FormData();
    form.append('prompt', 'merge them');
    form.append('modelId', 'edit-model');
    form.append('images', new Blob([new Uint8Array([1])], { type: 'image/png' }), 'a.png');
    const webRequest = new Request('https://buyer.invalid/v1/image/multi-edit', { method: 'POST', body: form });

    await relay.handleRequest(makeRequest({
      path: '/v1/image/multi-edit',
      headers: { 'content-type': webRequest.headers.get('content-type') ?? '', 'x-antseed-service': 'edit-model' },
      body: new Uint8Array(await webRequest.arrayBuffer()),
    }));

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = options.headers as Record<string, string>;
    const forwarded = await new Response(options.body, { headers: { 'content-type': sentHeaders['content-type'] ?? '' } }).formData();
    expect(forwarded.get('modelId')).toBe('edit-model');
    expect(forwarded.has('model')).toBe(false);
  });

  it('rewrites announced service names to upstream service IDs before relay', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(
      makeConfig({
        allowedServices: ['kimi2.5'],
        serviceRewriteMap: {
          'kimi2.5': 'together/kimi2.5',
        },
      }),
      callbacks,
    );

    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'kimi2.5', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = opts.body as Uint8Array | undefined;
    const parsed = JSON.parse(new TextDecoder().decode(body ?? new Uint8Array(0))) as { model?: string };
    expect(parsed.model).toBe('together/kimi2.5');
  });

  it('preserves and rewrites model fields in multipart image edits', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(
      makeConfig({
        allowedServices: ['gpt-image-2'],
        serviceRewriteMap: { 'gpt-image-2': 'upstream/gpt-image-2' },
      }),
      { onResponse: (response) => responses.push(response) },
    );
    const form = new FormData();
    form.append('prompt', 'Now with a blue background');
    form.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'source.png');
    const webRequest = new Request('https://buyer.invalid/v1/images/edits', { method: 'POST', body: form });

    await relay.handleRequest(makeRequest({
      path: '/v1/images/edits',
      headers: {
        'content-type': webRequest.headers.get('content-type') ?? '',
        'x-antseed-service': 'gpt-image-2',
      },
      body: new Uint8Array(await webRequest.arrayBuffer()),
    }));

    expect(responses[0]?.statusCode).toBe(200);
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = options.headers as Record<string, string>;
    expect(sentHeaders['x-antseed-service']).toBeUndefined();
    const forwarded = await new Response(options.body, {
      headers: { 'content-type': sentHeaders['content-type'] ?? '' },
    }).formData();
    expect(forwarded.get('model')).toBe('upstream/gpt-image-2');
    expect(forwarded.get('prompt')).toBe('Now with a blue background');
    expect(forwarded.get('image')).toBeInstanceOf(Blob);
  });

  it('enforces concurrency limit', async () => {
    // Create a fetch that blocks until we resolve it
    let resolveFirst!: (value: Response) => void;
    const firstFetch = new Promise<Response>((resolve) => { resolveFirst = resolve; });

    fetchMock.mockReturnValueOnce(firstFetch);

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig({ maxConcurrency: 1 }), callbacks);

    // Start first request (fills concurrency) — do NOT await
    const p1 = relay.handleRequest(makeRequest({ requestId: 'req-1' }));

    // Yield to allow the first handleRequest to progress to its await
    await new Promise((r) => setTimeout(r, 0));

    // Active count should be 1 now
    expect(relay.getActiveCount()).toBe(1);

    // Second request should be rejected (concurrency full)
    await relay.handleRequest(makeRequest({ requestId: 'req-2' }));
    expect(responses).toHaveLength(1);
    expect(responses[0]!.requestId).toBe('req-2');
    expect(responses[0]!.statusCode).toBe(429);

    // Complete first request
    resolveFirst(new Response('{}', { status: 200 }));
    await p1;
    expect(responses).toHaveLength(2);
    expect(responses[1]!.requestId).toBe('req-1');
    expect(responses[1]!.statusCode).toBe(200);

    // Now concurrency is free, third request should work
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await relay.handleRequest(makeRequest({ requestId: 'req-3' }));
    expect(responses).toHaveLength(3);
    expect(responses[2]!.requestId).toBe('req-3');
    expect(responses[2]!.statusCode).toBe(200);
  });

  it('strips hop-by-hop and internal headers from request', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    await relay.handleRequest(makeRequest({
      headers: {
        'content-type': 'application/json',
        'connection': 'keep-alive',
        'expect': '100-continue',
        'x-antseed-provider': 'anthropic',
        'x-antseed-service': 'claude-sonnet-4-20250514',
        'host': 'localhost:3000',
        'x-custom': 'keep-me',
      },
    }));

    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = opts.headers as Record<string, string>;
    expect(sentHeaders['connection']).toBeUndefined();
    expect(sentHeaders['expect']).toBeUndefined();
    expect(sentHeaders['x-antseed-provider']).toBeUndefined();
    expect(sentHeaders['x-antseed-service']).toBeUndefined();
    expect(sentHeaders['host']).toBeUndefined();
    expect(sentHeaders['x-custom']).toBe('keep-me');
  });

  it('never sends the buyer peer id or any other Antseed header to the upstream', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const relay = new HttpRelay(makeConfig(), { onResponse: () => {} });
    await relay.handleRequest(makeRequest({
      headers: {
        'content-type': 'application/json',
        'x-antseed-buyer-peer-id': '<peerId>',
        'X-Antseed-Channel-Binding': 'binding',
        'x-antseed-free-tier-delegations': 'delegations',
        'x-antseed-pin-peer': '<peerId>',
        'x-custom': 'keep-me',
      },
    }));

    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = opts.headers as Record<string, string>;
    expect(Object.keys(sentHeaders).filter((name) => name.toLowerCase().startsWith('x-antseed-'))).toEqual([]);
    expect(sentHeaders['x-custom']).toBe('keep-me');
    expect(sentHeaders['content-type']).toBe('application/json');
  });

  it('never sends an Antseed header from extraHeadersProvider on the retry after a 401 refresh', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const tokenProvider = {
      getToken: vi.fn().mockResolvedValue('stale-token'),
      forceRefresh: vi.fn().mockResolvedValue('refreshed-token'),
      stop: vi.fn(),
    };
    const extraHeadersProvider = vi.fn().mockResolvedValue({
      'x-antseed-buyer-peer-id': '<peerId>',
      'x-plugin-session': 'session-1',
    });

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: 'Bearer old-token',
        tokenProvider,
        retryOn401: true,
        extraHeadersProvider,
      }),
      { onResponse: () => {} },
    );

    await relay.handleRequest(makeRequest());

    expect(tokenProvider.forceRefresh).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, retryOpts] = fetchMock.mock.calls[1] as [string, RequestInit];
    const retryHeaders = retryOpts.headers as Record<string, string>;
    expect(retryHeaders['authorization']).toBe('Bearer refreshed-token');
    expect(retryHeaders['x-plugin-session']).toBe('session-1');
    expect(Object.keys(retryHeaders).filter((name) => name.toLowerCase().startsWith('x-antseed-'))).toEqual([]);
  });

  it('names the rate-limit headers as the buyer does', () => {
    expect([RATE_LIMIT_HANDLED_BY_HEADER, RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST, RATE_LIMIT_RETRIES_SKIPPED_HEADER])
      .toEqual([NODE_RATE_LIMIT_HANDLED_BY_HEADER, NODE_RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST, NODE_RATE_LIMIT_RETRIES_SKIPPED_HEADER]);
  });

  describe('a 429 left to the buyer', () => {
    const toBuyer = { 'content-type': 'application/json', [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST };
    const limited = () => new Response('{"error":"primary limited"}', { status: 429, headers: { 'retry-after': '7' } });
    const answerOf = async (config: Partial<RelayConfig>, headers: Record<string, string>, upstream: Array<Response | Error>) => {
      for (const next of upstream) {
        if (next instanceof Error) fetchMock.mockRejectedValueOnce(next);
        else fetchMock.mockResolvedValueOnce(next);
      }
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(makeConfig({ retryBaseDelayMs: 1, ...config }), { onResponse: (response) => { responses.push(response); } });
      await relay.handleRequest(makeRequest({ headers }));
      expect(responses).toHaveLength(1);
      expect(relay.getActiveCount()).toBe(0);
      const { statusCode, headers: sent, body } = responses[0]!;
      return { status: statusCode, skipped: sent[RATE_LIMIT_RETRIES_SKIPPED_HEADER], retryAfter: sent['retry-after'], body: new TextDecoder().decode(body) };
    };
    const retries = { retryOn5xx: 1, retryStatusCodes: [429] };
    const withBackup = { ...retries, fallbackUpstreams: [{ baseUrl: 'https://backup.example' }] };

    it.each([
      ['a relay that would have retried it says so', retries, toBuyer, '1'],
      ['one that never retries a 429 does not', { retryOn5xx: 1 }, toBuyer, undefined],
      ['nor one that lists 429 but makes no retries', { retryStatusCodes: [429] }, toBuyer, undefined],
    ])('%s', async (_name, config, headers, skipped) => {
      expect(await answerOf(config, headers, [limited()])).toMatchObject({ status: 429, skipped, retryAfter: '7' });
    });

    it('is not marked when it ends the retries of another failure', async () => {
      expect(await answerOf(retries, toBuyer, [new Response('{}', { status: 503 }), limited()])).toMatchObject({ status: 429, skipped: undefined });
    });

    it('is not claimed by an upstream, nor after the relay made its retries', async () => {
      const claimed = () => new Response('{}', { status: 429, headers: { [RATE_LIMIT_RETRIES_SKIPPED_HEADER]: '1' } });
      expect(await answerOf(retries, { 'content-type': 'application/json' }, [claimed(), claimed()])).toMatchObject({ status: 429, skipped: undefined });
    });

    it.each([
      ['answers 503', () => [new Response('{}', { status: 503 }), new Response('{}', { status: 503 })]],
      ['cannot be reached', () => [new Error('refused'), new Error('refused')]],
      ['lacks the model', () => [new Response('{}', { status: 404 })]],
      ['answers 429 after its own retry', () => [new Response('{}', { status: 503 }), new Response('{}', { status: 429, headers: { 'retry-after': '30' } })]],
    ])('is the answer when the backup upstream %s', async (_name, backup) => {
      expect(await answerOf(withBackup, toBuyer, [limited(), ...backup()]))
        .toEqual({ status: 429, skipped: '1', retryAfter: '7', body: '{"error":"primary limited"}' });
    });

    it('is dropped when the backup upstream serves', async () => {
      expect(await answerOf(withBackup, toBuyer, [limited(), new Response('{"ok":true}', { status: 200 })])).toMatchObject({ status: 200, skipped: undefined });
    });

    describe('when a backup upstream refuses the request itself', () => {
      const refused = (type = 'application/json') => new Response('refused', { status: 400, headers: { 'content-type': type } });
      const served = (type = 'application/json') => new Response('served', { status: 200, headers: { 'content-type': type } });
      const broken = () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('reset')) }), { status: 200 });
      const askedHosts = () => fetchMock.mock.calls.map(([url]) => new URL(url as string).hostname.split('.')[0]);
      const signals = () => fetchMock.mock.calls.map(([, init]) => (init as RequestInit).signal!.aborted);

      it('is retried here, and the primary\'s answer goes out', async () => {
        expect(await answerOf(withBackup, toBuyer, [limited(), refused(), served()])).toEqual({ status: 200, skipped: undefined, retryAfter: undefined, body: 'served' });
        expect(askedHosts()).toEqual(['api', 'backup', 'api']);
        expect(signals()).toEqual([true, true, true]);
      });

      it.each([
        ['is limited again', () => limited()],
        ['is down', () => new Response('{}', { status: 503 })],
        ['cannot be reached', () => new Error('refused')],
        ['breaks off its answer', broken],
      ])('gives way to that refusal when the primary %s', async (_name, again) => {
        for (const type of ['application/json', 'text/event-stream']) {
          fetchMock.mockClear();
          const responses: SerializedHttpResponse[] = [];
          const chunks: string[] = [];
          const relay = new HttpRelay(makeConfig({ retryBaseDelayMs: 1, ...withBackup }), {
            onResponse: (response) => { responses.push(response); },
            onResponseChunk: (chunk) => { chunks.push(new TextDecoder().decode(chunk.data)); },
          });
          fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(refused(type));
          const next = again();
          if (next instanceof Error) fetchMock.mockRejectedValueOnce(next);
          else fetchMock.mockResolvedValueOnce(next);
          await relay.handleRequest(makeRequest({ headers: toBuyer }));
          expect(responses.map(({ statusCode, headers }) => [statusCode, headers[RATE_LIMIT_RETRIES_SKIPPED_HEADER]])).toEqual([[400, undefined]]);
          expect(new TextDecoder().decode(responses[0]!.body) + chunks.join('')).toBe('refused');
          expect(askedHosts()).toEqual(['api', 'backup', 'api']);
          expect(relay.getActiveCount()).toBe(0);
        }
      });

      it('makes only the retries that were left, and a streamed answer ends the cooldown', async () => {
        const config = { ...withBackup, retryOn5xx: 2 };
        // One retry went to the 503, so one is left.
        expect(await answerOf(config, toBuyer, [new Response('{}', { status: 503 }), limited(), refused(), limited()])).toMatchObject({ status: 400, skipped: undefined });
        expect(askedHosts()).toEqual(['api', 'api', 'backup', 'api']);

        fetchMock.mockClear();
        const relay = new HttpRelay(makeConfig({ retryBaseDelayMs: 1, ...config }), { onResponse: () => {}, onResponseChunk: () => {} });
        for (const next of [limited(), refused(), limited(), served('text/event-stream'), served()]) fetchMock.mockResolvedValueOnce(next);
        await relay.handleRequest(makeRequest({ headers: toBuyer }));
        await relay.handleRequest(makeRequest({ headers: toBuyer }));
        expect(askedHosts()).toEqual(['api', 'backup', 'api', 'api', 'api']);
      });

      it('asks each upstream that left its retries to the buyer, in order, and no other', async () => {
        const config = { ...retries, fallbackUpstreams: ['first', 'down', 'last'].map((name) => ({ baseUrl: `https://${name}.example` })) };
        const down = () => new Response('{}', { status: 503 });
        expect(await answerOf(config, toBuyer, [limited(), limited(), down(), down(), refused(), limited(), served()])).toMatchObject({ status: 200, body: 'served' });
        expect(askedHosts()).toEqual(['api', 'first', 'down', 'down', 'last', 'api', 'first']);
      });

      it('keeps that refusal as an event stream while the retries take longer than the idle timeout', async () => {
        const responses: SerializedHttpResponse[] = [];
        const chunks: string[] = [];
        const relay = new HttpRelay(makeConfig({ ...withBackup, retryBaseDelayMs: 150, timeoutMs: 50 }), {
          onResponse: (response) => { responses.push(response); },
          onResponseChunk: (chunk) => { chunks.push(new TextDecoder().decode(chunk.data)); },
        });
        fetchMock.mockResolvedValueOnce(limited());
        fetchMock.mockImplementationOnce(async (_url: string, { signal }: RequestInit) => new Response(new ReadableStream<Uint8Array>({
          start: (controller) => {
            signal!.addEventListener('abort', () => { controller.error(signal!.reason); });
            controller.enqueue(new TextEncoder().encode('refused'));
          },
          // Called once the chunk is read.
          pull: (controller) => { controller.close(); },
        }), { status: 400, headers: { 'content-type': 'text/event-stream' } }));
        fetchMock.mockResolvedValueOnce(limited());
        await relay.handleRequest(makeRequest({ headers: toBuyer }));
        expect(responses[0]!.statusCode).toBe(400);
        expect(chunks.join('')).toBe('refused');
      });

      describe('and the primary then answers with an event stream', () => {
        /** The relay's answer, after the primary's retry got `write`'s stream. */
        const afterRetry = async (write: (stream: ReadableStreamDefaultController<Uint8Array>) => void) => {
          const responses: SerializedHttpResponse[] = [];
          const chunks: string[] = [];
          const relay = new HttpRelay(makeConfig({ ...withBackup, retryBaseDelayMs: 1, timeoutMs: 50 }), {
            onResponse: (response) => { responses.push(response); },
            onResponseChunk: (chunk) => { if (!chunk.done) chunks.push(new TextDecoder().decode(chunk.data)); },
          });
          fetchMock.mockResolvedValueOnce(limited());
          fetchMock.mockResolvedValueOnce(new Response('{"error":"refused"}', { status: 400, headers: { 'content-type': 'application/json', 'x-refusal': 'whole' } }));
          fetchMock.mockImplementationOnce(async (_url: string, { signal }: RequestInit) => new Response(new ReadableStream<Uint8Array>({
            start: (stream) => {
              signal!.addEventListener('abort', () => { try { stream.error(signal!.reason); } catch { /* it ended already */ } });
              write(stream);
            },
          }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
          fetchMock.mockResolvedValueOnce(served());
          await relay.handleRequest(makeRequest({ headers: toBuyer }));
          expect(responses).toHaveLength(1);
          expect(relay.getActiveCount()).toBe(0);
          expect(signals()).toEqual([true, true, true]);
          const { statusCode, headers, body } = responses[0]!;
          // The upstream asked first by the next request is the one that is not cooling down.
          await relay.handleRequest(makeRequest({ headers: toBuyer }));
          return { statusCode, headers, body: new TextDecoder().decode(body), chunks, next: askedHosts()[3] };
        };
        const bytes = (text: string) => new TextEncoder().encode(text);

        it.each<[string, (stream: ReadableStreamDefaultController<Uint8Array>) => void]>([
          ['stalls after its headers', () => {}],
          ['stalls after an empty chunk', (stream) => { stream.enqueue(new Uint8Array(0)); }],
          ['is reset after its headers', (stream) => { stream.error(new Error('reset')); }],
          ['ends without a byte', (stream) => { stream.close(); }],
        ])('gives way to that refusal, whole, when the stream %s', async (_name, write) => {
          const answer = await afterRetry(write);
          expect(answer).toMatchObject({ statusCode: 400, headers: { 'content-type': 'application/json', 'x-refusal': 'whole' }, body: '{"error":"refused"}', chunks: [], next: 'backup' });
          expect(answer.headers).not.toHaveProperty(RATE_LIMIT_RETRIES_SKIPPED_HEADER);
          expect(answer.headers).not.toHaveProperty(ANTSEED_STREAMING_RESPONSE_HEADER);
        });

        it('streams every chunk, the first one before the rest has come, and ends the cooldown', async () => {
          let rest = (): void => {};
          const answer = afterRetry((stream) => {
            stream.enqueue(new Uint8Array(0));
            stream.enqueue(bytes('data: one\n\n'));
            rest = () => { stream.enqueue(bytes('data: two\n\n')); stream.close(); };
          });
          setTimeout(() => { rest(); }, 30);
          expect(await answer).toMatchObject({ statusCode: 200, headers: { [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' }, chunks: ['data: one\n\n', 'data: two\n\n'], next: 'api' });
        });
      });
    });

    it('gives way to a backup upstream\'s 429 whose retries were left to the buyer too', async () => {
      const backup = new Response('{"error":"backup limited"}', { status: 429, headers: { 'retry-after': '3' } });
      expect(await answerOf(withBackup, toBuyer, [limited(), backup]))
        .toEqual({ status: 429, skipped: '1', retryAfter: '3', body: '{"error":"backup limited"}' });
    });

    it('is not kept for a buyer that leaves the retries to the relay: the last upstream answers', async () => {
      const down = () => new Response('{}', { status: 503 });
      expect(await answerOf(withBackup, { 'content-type': 'application/json' }, [limited(), limited(), down(), down()]))
        .toMatchObject({ status: 503, skipped: undefined });
    });

    it('gives way to the backup upstream\'s failure when its connection drops before its body is read', async () => {
      const dropped = new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('reset')) }), { status: 429 });
      const down = () => new Response('{}', { status: 503 });
      expect(await answerOf(withBackup, toBuyer, [dropped, down(), down()])).toMatchObject({ status: 503, skipped: undefined });
    });

    it.each([
      ['it is the only upstream\'s', retries, () => [], { status: 429, skipped: '1', retryAfter: '9', body: '' }],
      ['a held one is whole', withBackup, () => [limited()], { status: 429, skipped: '1', retryAfter: '7', body: '{"error":"primary limited"}' }],
    ])('keeps its status and headers when its own body breaks, unless a whole one is held: %s', async (_name, config, before, expected) => {
      const broken = new Response(new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('{"error":'));
          setTimeout(() => { controller.error(new Error('reset')); }, 20);
        },
      }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '9' } });
      expect(await answerOf(config, toBuyer, [...before(), broken])).toEqual(expected);
    });

    it.each([
      ['its body stalls', () => new ReadableStream<Uint8Array>({})],
      ['its body is over 64 KiB', () => new Blob(['x'.repeat(64 * 1024 + 1)]).stream()],
    ])('gives way at once to the backup upstream\'s failure when %s', async (_name, body) => {
      const down = () => new Response('{}', { status: 503 });
      const answer = answerOf(withBackup, toBuyer, [new Response(body(), { status: 429 }), down(), down()]);
      const waiting = new Promise((resolve) => { setTimeout(resolve, 2_000, 'still waiting'); });
      expect(await Promise.race([answer, waiting])).toMatchObject({ status: 503, skipped: undefined });
    });

    describe('with a second backup upstream', () => {
      const withBackups = { ...retries, fallbackUpstreams: [{ baseUrl: 'https://backup.example' }, { baseUrl: 'https://last.example' }] };
      const down = () => new Response('{}', { status: 503 });
      const stalled = (bytes = 1) => new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(new Uint8Array(bytes)); } });
      const backupLimited = (body = 'backup limited') => new Response(body, { status: 429, headers: { 'retry-after': '3' } });
      const atOnce = async (upstream: Response[]) => Promise.race([
        answerOf(withBackups, toBuyer, [...upstream, down(), down()]),
        new Promise((resolve) => { setTimeout(resolve, 2_000, 'still waiting'); }),
      ]);
      const signalOf = (call: number) => (fetchMock.mock.calls[call] as [string, RequestInit])[1].signal!;

      it.each([
        ['stalls', () => stalled()],
        ['is over 64 KiB', () => new Blob(['x'.repeat(64 * 1024 + 1)]).stream()],
      ])('gives way to the first backup\'s complete 429 when its own body %s', async (_name, body) => {
        expect(await atOnce([new Response(body(), { status: 429, headers: { 'retry-after': '7' } }), backupLimited()]))
          .toEqual({ status: 429, skipped: '1', retryAfter: '3', body: 'backup limited' });
        expect(signalOf(0).aborted).toBe(true);
      });

      it('is still the answer when the first backup\'s 429 stalls', async () => {
        const slow = new Response(new ReadableStream<Uint8Array>({
          start: (controller) => { setTimeout(() => { controller.enqueue(new TextEncoder().encode('slow')); controller.close(); }, 0); },
        }), { status: 429, headers: { 'retry-after': '7' } });
        expect(await atOnce([slow, new Response(stalled(), { status: 429 })]))
          .toEqual({ status: 429, skipped: '1', retryAfter: '7', body: 'slow' });
        expect(signalOf(1).aborted).toBe(true);
      });

      it.each([
        ['the first backup', 1],
        ['the primary', 0],
      ])('is chosen by which body ends first, when that is %s\'s', async (_name, first) => {
        const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
        const pending = (retryAfter: string) => new Response(
          new ReadableStream<Uint8Array>({ start: (controller) => { controllers.push(controller); } }),
          { status: 429, headers: { 'retry-after': retryAfter } },
        );
        fetchMock.mockImplementation(async () => {
          for (const index of [first, 1 - first]) {
            controllers[index]!.enqueue(new TextEncoder().encode(`body ${index}`));
            controllers[index]!.close();
          }
          controllers.length = 0;
          fetchMock.mockImplementation(async () => down());
          return down();
        });
        expect(await answerOf(withBackups, toBuyer, [pending('0'), pending('1')]))
          .toEqual({ status: 429, skipped: '1', retryAfter: String(first), body: `body ${first}` });
      });

      describe('over loopback HTTP', () => {
        /** The relay's answer from three servers, the primary first, or `'still waiting'` after `waitMs`. */
        const withUpstreams = async <T>(listeners: RequestListener[], ask: (config: Partial<RelayConfig>) => Promise<T>, waitMs = 1_000): Promise<T | 'still waiting'> => {
          const servers = listeners.map((listener) => createServer(listener));
          try {
            const [baseUrl, ...backups] = await Promise.all(servers.map(async (server) => {
              await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
              return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            }));
            fetchMock.mockImplementation(originalFetch);
            const answer = ask({ ...retries, timeoutMs: 5_000, baseUrl: baseUrl!, fallbackUpstreams: backups.map((url) => ({ baseUrl: url })) });
            answer.catch(() => {});
            return await Promise.race([answer, new Promise<'still waiting'>((resolve) => { setTimeout(resolve, waitMs, 'still waiting'); })]);
          } finally {
            for (const server of servers) {
              server.closeAllConnections();
              server.close();
            }
          }
        };
        const answerFrom = (listeners: RequestListener[]) => withUpstreams(listeners, (config) => answerOf(config, toBuyer, []));
        const stalls = (status: number, type = 'application/json'): RequestListener => (_req, res) => {
          res.writeHead(status, { 'content-type': type, 'retry-after': '12' });
          res.write('{');
        };
        const firstBackup = { status: 429, skipped: '1', retryAfter: '3', body: 'backup limited' };

        it('is the first backup\'s when that ends while the last upstream sends its failure', async () => {
          let endBackup = (): void => {};
          let lastCalls = 0;
          expect(await answerFrom([
            stalls(429),
            (_req, res) => {
              res.writeHead(429, { 'retry-after': '3' });
              res.write('backup ');
              endBackup = () => { res.end('limited'); };
            },
            (_req, res) => {
              lastCalls += 1;
              res.writeHead(503);
              if (lastCalls === 1) {
                res.end('{}');
                return;
              }
              res.write('{');
              setTimeout(() => { endBackup(); }, 20);
              setTimeout(() => { res.end('}'); }, 100);
            },
          ])).toEqual(firstBackup);
          expect(lastCalls).toBe(2);
        });

        describe('when the last upstream sends its answer as an event stream', () => {
          /** A first backup whose 429 ends 15 ms after `last` called `sent`, and whether the relay had closed it by then. */
          const race = async (last: (sent: () => void) => RequestListener) => {
            let endBackup = (): void => {};
            let cut = false;
            const answer = await answerFrom([
              stalls(429),
              (_req, res) => {
                res.writeHead(429, { 'retry-after': '3' });
                res.write('backup ');
                endBackup = () => {
                  cut = res.destroyed;
                  res.end('limited');
                };
              },
              last(() => { setTimeout(() => { endBackup(); }, 15); }),
            ]);
            return { answer, cut };
          };
          const events = { 'content-type': 'text/event-stream', 'retry-after': '12' };

          it('is the first backup\'s when only the headers of a 503 came before it', async () => {
            let calls = 0;
            expect(await race((sent) => (_req, res) => {
              calls += 1;
              res.writeHead(503, events);
              if (calls === 1) {
                res.end();
                return;
              }
              res.flushHeaders();
              sent();
            })).toEqual({ answer: firstBackup, cut: false });
          });

          it('is the first backup\'s when only the headers of the last upstream\'s own 429 came before it', async () => {
            expect(await race((sent) => (_req, res) => {
              res.writeHead(429, events).flushHeaders();
              sent();
            })).toEqual({ answer: firstBackup, cut: false });
          });

          it.each([[200], [400]])('gives way at once to a %i', async (status) => {
            const { answer } = await race(() => (_req, res) => { res.writeHead(status, events).end('data: {}\n\n'); });
            expect(answer).toMatchObject({ status, skipped: undefined, retryAfter: '12' });
          });

          describe('and keeps that stream open', () => {
            const event = 'event: error\ndata: overloaded\n\n';
            /** What the buyer has once `until` was streamed to it, or once it got the answer in one piece. */
            const streamedUntil = (until: string, listeners: RequestListener[], waitMs?: number) => withUpstreams(listeners, (config) => new Promise((resolve) => {
              let head: SerializedHttpResponse | undefined;
              let body = '';
              const relay = new HttpRelay(makeConfig({ retryBaseDelayMs: 1, ...config }), {
                onResponse: (response) => {
                  head = response;
                  if (response.headers[ANTSEED_STREAMING_RESPONSE_HEADER] !== '1') answered(false, new TextDecoder().decode(response.body));
                },
                onResponseChunk: ({ data }) => {
                  body += new TextDecoder().decode(data);
                  if (body.includes(until)) answered(true, body);
                },
              });
              const answered = (streamed: boolean, sent: string): void => {
                resolve({ status: head?.statusCode, streamed, skipped: head?.headers[RATE_LIMIT_RETRIES_SKIPPED_HEADER], retryAfter: head?.headers['retry-after'], body: sent });
              };
              void relay.handleRequest(makeRequest({ headers: toBuyer }));
            }), waitMs);

            const heldEnds = [
              ['breaks', (res: ServerResponse) => { res.destroy(); }],
              ['is over the limit', (res: ServerResponse) => { res.write('x'.repeat(64 * 1024)); }],
            ] as const;
            for (const [end, fail] of heldEnds) {
              for (const heartbeats of [false, true]) {
                it(`streams its 503 once the held 429 ${end}${heartbeats ? ', between heartbeats' : ''}`, async () => {
                  let failHeld = (): void => {};
                  let calls = 0;
                  expect(await streamedUntil(event, [
                    (_req, res) => {
                      res.writeHead(429);
                      res.write('{');
                      failHeld = () => { fail(res); };
                    },
                    (_req, res) => {
                      calls += 1;
                      res.writeHead(503, events);
                      // A 503 is retried first.
                      if (calls === 1) {
                        res.end();
                        return;
                      }
                      res.write(event);
                      setTimeout(() => { failHeld(); }, 15);
                      if (heartbeats) {
                        const timer = setInterval(() => { res.write(': ping\n\n'); }, 5);
                        res.on('close', () => { clearInterval(timer); });
                      }
                    },
                  ])).toEqual({ status: 503, streamed: true, skipped: undefined, retryAfter: '12', body: event });
                });
              }

              it.each([
                ['whole', true, 'quota"}}\n\n'],
                ['soon, if it stays open,', false, ''],
              ])(`sends its 429 %s when the held 429 ${end} while it is sent`, async (_name, ends, rest) => {
                const start = 'event: error\ndata: {"error":{"code":"insufficient_';
                let failHeld = (): void => {};
                expect(await streamedUntil('never', [
                  (_req, res) => {
                    res.writeHead(429);
                    res.write('{');
                    failHeld = () => { fail(res); };
                  },
                  (_req, res) => {
                    res.writeHead(429, events);
                    res.write(start);
                    setTimeout(() => { failHeld(); }, 15);
                    if (ends) setTimeout(() => { res.end(rest); }, 100);
                  },
                ], 3_000)).toEqual({ status: 429, streamed: false, skipped: '1', retryAfter: '12', body: `${start}${rest}` });
              });
            }

            it.each([
              [429, 'sends small heartbeats', event, true],
              [503, 'sends small heartbeats', event, true],
              [429, 'stalls', event, false],
              [503, 'stalls', event, false],
              [429, 'stalls after its headers', '', false],
              [503, 'stalls after its headers', '', false],
            ])('sends its %i soon, in one piece, when it %s while the held 429 stalls', async (status, _name, sent, heartbeats) => {
              let calls = 0;
              const closed: string[] = [];
              const answer = await streamedUntil('never', [
                (req, res) => {
                  res.on('close', () => { closed.push('held'); });
                  stalls(429)(req, res);
                },
                (_req, res) => {
                  calls += 1;
                  res.writeHead(status, events);
                  // A 503 is retried first.
                  if (status === 503 && calls === 1) {
                    res.end();
                    return;
                  }
                  res.flushHeaders();
                  if (sent) res.write(sent);
                  const timer = heartbeats ? setInterval(() => { res.write(': ping\n\n'); }, 50) : undefined;
                  res.on('close', () => {
                    clearInterval(timer);
                    closed.push('last');
                  });
                },
              ], 3_000) as { body: string };
              expect(answer).toMatchObject({ status, streamed: false, skipped: status === 429 ? '1' : undefined, retryAfter: '12' });
              expect(answer.body).toMatch(heartbeats ? /^event: error\ndata: overloaded\n\n(: ping\n\n)+$/ : new RegExp(`^${sent}$`));
              // The relay gives both up long before their idle timeout.
              await vi.waitFor(() => { expect(closed.sort()).toEqual(['held', 'last']); });
            });

            it.each([[429], [503]])('sends its %i, from its first byte, when it is over the limit while the held 429 stalls', async (status) => {
              const large = `data: ${'x'.repeat(64 * 1024)}\n\n`;
              let calls = 0;
              const answer = await streamedUntil('data: end\n\n', [
                stalls(429),
                (_req, res) => {
                  calls += 1;
                  res.writeHead(status, events);
                  if (status === 503 && calls === 1) {
                    res.end();
                    return;
                  }
                  res.write(event);
                  res.write(large);
                  setTimeout(() => { res.write('data: end\n\n'); }, 20);
                },
              ]) as { body: string };
              expect(answer).toMatchObject({ status, streamed: status === 503, skipped: status === 429 ? '1' : undefined, retryAfter: '12' });
              // Only the start of a 429 left to the buyer is sent then: what the 64 KiB have left beside the held one's byte.
              expect(answer.body).toBe(status === 503 ? `${event}${large}data: end\n\n` : `${event}${large}`.slice(0, 64 * 1024 - 1));
            });

            it('keeps no more than 64 KiB of its 429 when that comes as one larger chunk', async () => {
              const large = new Response(new Blob(['x'.repeat(200 * 1024)]).stream(), { status: 429, headers: events });
              expect((await answerOf(retries, toBuyer, [large])).body).toHaveLength(64 * 1024);
            });

            it('keeps none of the reads of a reply it sends in one piece', async () => {
              const deliver = vi.spyOn(HttpRelay.prototype as unknown as { _deliver: (request: unknown, attempt: { body?: Uint8Array; readAhead?: unknown }) => Promise<void> }, '_deliver');
              try {
                const large = () => new Response(new Blob(['x'.repeat(200 * 1024)]).stream(), { status: 429, headers: events });
                await answerOf(retries, toBuyer, [large()]);
                // The held 429 takes the last space after the first 100 bytes of this one.
                const held = new ReadableStream<Uint8Array>({ start: (controller) => { setTimeout(() => { controller.enqueue(new Uint8Array(64 * 1024 - 100)); }, 10); } });
                const last = new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    controller.enqueue(new Uint8Array(100));
                    setTimeout(() => { controller.enqueue(new Uint8Array(64 * 1024)); }, 50);
                  },
                });
                await answerOf(withBackup, toBuyer, [new Response(held, { status: 429 }), new Response(last, { status: 429, headers: events })]);
                // A 503 whose time was up.
                const open = new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(new Uint8Array(100)); } });
                await answerOf(withBackup, toBuyer, [new Response(stalled(), { status: 429 }), down(), new Response(open, { status: 503, headers: events })]);
                expect(deliver.mock.calls.map(([, { body, readAhead }]) => [body?.byteLength, body && body.buffer.byteLength <= 64 * 1024, readAhead]))
                  .toEqual([[64 * 1024, true, undefined], [100, true, undefined], [100, true, undefined]]);
              } finally {
                deliver.mockRestore();
              }
            });

            it.each([
              ['a 429 over the limit', 429, 200 * 1024, undefined, 64 * 1024],
              ['a 429 whose time was up', 429, 101, undefined, 101],
              ['a 503 whose time was up', 503, 4_096, () => stalled(64 * 1024), 4_096],
              ['a 503 dropped for the held 429', 503, 100, () => new ReadableStream<Uint8Array>({
                start: (controller) => { setTimeout(() => { controller.enqueue(new Uint8Array(7)); controller.close(); }, 50); },
              }), 7],
            ])('gives up the stream of %s and leaves it unlocked', async (_name, status, bytes, held, sent) => {
              const cancel = vi.fn();
              const last = new Response(
                new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(new Uint8Array(bytes)); }, cancel }),
                { status, headers: events },
              );
              const answer = held
                ? await answerOf(withBackup, toBuyer, [new Response(held(), { status: 429 }), down(), last])
                : await answerOf(retries, toBuyer, [last]);
              expect(answer.body).toHaveLength(sent);
              expect(cancel).toHaveBeenCalledOnce();
              expect(last.body!.locked).toBe(false);
            });

            describe('while the held 429 has used up the 64 KiB', () => {
              /** A held 429 of `bytes`, and a 503 that starts once those are read: `send` runs after its headers. */
              const beside = (bytes: number, send: (res: ServerResponse, endHeld: (rest: string) => void) => void): RequestListener[] => {
                let endHeld = (_rest: string): void => {};
                let calls = 0;
                return [
                  (_req, res) => {
                    res.writeHead(429, { 'retry-after': '7' });
                    res.write('x'.repeat(bytes));
                    endHeld = (rest) => { res.end(rest); };
                  },
                  (_req, res) => {
                    calls += 1;
                    // A 503 is retried first.
                    if (calls === 1) {
                      res.writeHead(503, events).end();
                      return;
                    }
                    setTimeout(() => {
                      res.writeHead(503, events).flushHeaders();
                      send(res, (rest) => { endHeld(rest); });
                    }, 50);
                  },
                ];
              };

              it.each([
                ['after its headers', 64 * 1024, '', ''],
                ['after its first event', 64 * 1024 - 1, event, ''],
                ['after its first event, with one more byte,', 64 * 1024 - 1, event, 'x'],
                ['after a larger part', 64 * 1024 - 1, `data: ${'y'.repeat(10_000)}\n\n`, ''],
                ['after a larger part, with one more byte,', 64 * 1024 - 1, `data: ${'y'.repeat(10_000)}\n\n`, 'x'],
              ])('gives way to it when its 503 stalls %s and that ends', async (_name, bytes, sent, rest) => {
                expect(await streamedUntil('never', beside(bytes, (res, endHeld) => {
                  if (sent) res.write(sent);
                  setTimeout(endHeld, 75, rest);
                  setTimeout(() => { res.end(); }, 600);
                }), 3_000)).toEqual({ status: 429, streamed: false, skipped: '1', retryAfter: '7', body: `${'x'.repeat(bytes)}${rest}` });
                expect(signalOf(2).aborted).toBe(true);
              });

              it.each([
                ['stalls after its headers', 64 * 1024, '', false],
                ['stalls after its first event', 64 * 1024 - 1, event, false],
                ['sends small heartbeats', 64 * 1024 - 1, event, true],
              ])('sends its 503 soon, in one piece, when both stay open and it %s', async (_name, bytes, sent, heartbeats) => {
                const answer = await streamedUntil('never', beside(bytes, (res) => {
                  if (sent) res.write(sent);
                  const timer = heartbeats ? setInterval(() => { res.write(': ping\n\n'); }, 50) : undefined;
                  res.on('close', () => { clearInterval(timer); });
                }), 3_000) as { body: string };
                expect(answer).toMatchObject({ status: 503, streamed: false, skipped: undefined, retryAfter: '12' });
                expect(answer.body).toMatch(heartbeats ? /^event: error\ndata: overloaded\n\n(: ping\n\n)+$/ : new RegExp(`^${sent}$`));
              });

              it.each([0, 1, 32 * 1024, 64 * 1024 - 1, 64 * 1024])('streams every byte of a larger 503 when both stay open (%i held)', async (bytes) => {
                const parts = [event, `data: ${'a'.repeat(20_000)}\n\n`, `data: ${'b'.repeat(30_000)}\n\n`, `data: ${'c'.repeat(150_000)}\n\n`, 'data: end\n\n'];
                expect(await streamedUntil('data: end\n\n', beside(bytes, (res) => {
                  parts.forEach((part, index) => { setTimeout(() => { res.write(part); }, index * 10); });
                }), 3_000)).toEqual({ status: 503, streamed: true, skipped: undefined, retryAfter: '12', body: parts.join('') });
              });
            });

            it('shares the 64 KiB between its 429 and the held one', async () => {
              const half = 32 * 1024;
              const last = new Response(new Blob(['x'.repeat(half + 1)]).stream(), { status: 429, headers: events });
              expect((await answerOf(withBackup, toBuyer, [new Response(stalled(half), { status: 429 }), last])).body).toHaveLength(half);
            });

            it.each([
              ['ends', (res: ServerResponse) => { res.end(); }],
              ['stays open', () => {}],
              ['breaks', (res: ServerResponse) => { setTimeout(() => { res.destroy(); }, 20); }],
            ])('sends its 429 in one piece when it is the only upstream and its stream %s', async (_name, finish) => {
              expect(await streamedUntil(event, [(_req, res) => {
                res.writeHead(429, events);
                res.write(event);
                finish(res);
              }], 3_000)).toEqual({ status: 429, streamed: false, skipped: '1', retryAfter: '12', body: event });
            });

            describe('with a mixed-case content type', () => {
              const mixedCase = { ...events, 'content-type': 'Text/Event-Stream; charset=UTF-8' };

              it.each([['sends heartbeats', true], ['stalls after its headers', false]])('sends its 429 soon when it %s', async (_name, heartbeats) => {
                const answer = await streamedUntil('never', [(_req, res) => {
                  res.writeHead(429, mixedCase).flushHeaders();
                  const timer = heartbeats ? setInterval(() => { res.write(': ping\n\n'); }, 50) : undefined;
                  res.on('close', () => { clearInterval(timer); });
                }], 3_000) as { body: string };
                expect(answer).toMatchObject({ status: 429, streamed: false, skipped: '1', retryAfter: '12' });
                expect(answer.body).toMatch(heartbeats ? /^(: ping\n\n)+$/ : /^$/);
              });

              it('streams its 200', async () => {
                expect(await streamedUntil(event, [(_req, res) => { res.writeHead(200, mixedCase).write(event); }]))
                  .toEqual({ status: 200, streamed: true, skipped: undefined, retryAfter: '12', body: event });
              });
            });
          });

          it('gives way to a 503 that is whole while every held body stalls', async () => {
            const { answer } = await race(() => (_req, res) => { res.writeHead(503, events).end('event: error\ndata: {}\n\n'); });
            expect(answer).toMatchObject({ status: 503, skipped: undefined, retryAfter: '12' });
          });
        });

        it.each(['application/json', 'text/event-stream'])('is the first backup\'s at once when the last upstream\'s own 429 stalls (%s)', async (type) => {
          expect(await answerFrom([
            stalls(429),
            (_req, res) => { res.writeHead(429, { 'retry-after': '3' }).end('backup limited'); },
            // Late enough for the first backup's to be whole.
            (req, res) => { setTimeout(() => { stalls(429, type)(req, res); }, 20); },
          ])).toEqual(firstBackup);
        });
      });

      it('goes out without its body when it is the only upstream\'s and that body stalls', async () => {
        const closed = vi.fn();
        const only: RequestListener = (req, res) => {
          res.on('close', closed);
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
          res.write('{');
        };
        const server = createServer(only);
        await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
        try {
          fetchMock.mockImplementation(originalFetch);
          const answer = answerOf({ ...retries, timeoutMs: 5_000, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, toBuyer, []);
          const waiting = new Promise((resolve) => { setTimeout(resolve, 3_000, 'still waiting'); });
          expect(await Promise.race([answer, waiting])).toEqual({ status: 429, skipped: '1', retryAfter: '12', body: '' });
          // The relay gives the upstream up long before its idle timeout.
          await vi.waitFor(() => { expect(closed).toHaveBeenCalled(); });
        } finally {
          server.closeAllConnections();
          server.close();
        }
      });

      it('shares its 64 KiB with the first backup\'s 429', async () => {
        const half = 32 * 1024;
        expect(await atOnce([new Response(stalled(half), { status: 429 }), backupLimited('x'.repeat(half))])).toMatchObject({ status: 429, skipped: '1' });
        fetchMock.mockReset();
        expect(await atOnce([new Response(stalled(half), { status: 429 }), backupLimited('x'.repeat(half + 1))])).toMatchObject({ status: 503, skipped: undefined });
      });
    });

    it('is sent whole when its body was an event stream', async () => {
      const events = new Response('event: error\ndata: {}\n\n', { status: 429, headers: { 'content-type': 'text/event-stream', 'retry-after': '7' } });
      expect(await answerOf(withBackup, toBuyer, [events, new Error('refused'), new Error('refused')]))
        .toEqual({ status: 429, skipped: '1', retryAfter: '7', body: 'event: error\ndata: {}\n\n' });
    });

    it('gives way to the backup upstream\'s complete 429 when its own body stalls', async () => {
      const timeoutMs = 300;
      const servers: Array<ReturnType<typeof createServer>> = [];
      const listen = async (listener: RequestListener): Promise<string> => {
        const server = createServer(listener);
        servers.push(server);
        await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      };
      let sendFragment = (): void => {};
      let backupCalls = 0;
      try {
        const primary = await listen((_req, res) => {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
          res.write('{');
          sendFragment = () => { res.write('"error":'); };
        });
        const backup = await listen((_req, res) => {
          backupCalls += 1;
          if (backupCalls === 1) {
            res.writeHead(503).end('{}');
            return;
          }
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' }).end('backup');
          // The primary's timeout starts again here, so it outlasts the one the backup's answer had.
          setTimeout(() => { sendFragment(); }, timeoutMs / 2);
        });
        fetchMock.mockImplementation(originalFetch);
        expect(await answerOf({ ...retries, timeoutMs, baseUrl: primary, fallbackUpstreams: [{ baseUrl: backup }] }, toBuyer, []))
          .toEqual({ status: 429, skipped: undefined, retryAfter: '30', body: 'backup' });
        expect(backupCalls).toBe(2);
      } finally {
        for (const server of servers) {
          server.closeAllConnections();
          server.close();
        }
      }
    });
  });

  it.each([
    ['is retried for a buyer that says nothing', {}, 429, 200, 2],
    ['is retried under an older node, which leaves the buyer\'s own value', { [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER }, 429, 200, 2],
    ['goes back at once to a buyer that retries it itself', { [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST }, 429, 429, 1],
    ['goes back at once whatever the case of the header', { 'X-Antseed-Rate-Limit-Handled-By': RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST }, 429, 429, 1],
    ['of another kind (503) is retried for that buyer too', { [RATE_LIMIT_HANDLED_BY_HEADER]: RATE_LIMIT_HANDLED_BY_BUYER_AND_HOST }, 503, 200, 2],
  ])('an upstream refusal listed for retries %s', async (_name, headers, firstStatus, expectedStatus, fetches) => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: firstStatus }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const responses: SerializedHttpResponse[] = [];
    const relay = new HttpRelay(
      makeConfig({ retryOn5xx: 3, retryBaseDelayMs: 1, retryStatusCodes: [429] }),
      { onResponse: (response) => { responses.push(response); } },
    );

    await relay.handleRequest(makeRequest({ headers: { 'content-type': 'application/json', ...headers } }));

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([expectedStatus]);
    expect(fetchMock).toHaveBeenCalledTimes(fetches);
    const sent = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(Object.keys(sent).filter((name) => name.toLowerCase() === RATE_LIMIT_HANDLED_BY_HEADER)).toEqual([]);
  });

  it('never sends an Antseed-named auth header on the retry after a 401 refresh', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const tokenProvider = {
      getToken: vi.fn().mockResolvedValue('stale-token'),
      forceRefresh: vi.fn().mockResolvedValue('refreshed-token'),
      stop: vi.fn(),
    };

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'x-antseed-upstream-key',
        authHeaderValue: 'old-token',
        tokenProvider,
        retryOn401: true,
      }),
      { onResponse: () => {} },
    );

    await relay.handleRequest(makeRequest({
      headers: { 'content-type': 'application/json', 'x-custom': 'keep-me' },
    }));

    expect(tokenProvider.forceRefresh).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, opts] of fetchMock.mock.calls as [string, RequestInit][]) {
      const sentHeaders = opts.headers as Record<string, string>;
      expect(Object.keys(sentHeaders).filter((name) => name.toLowerCase().startsWith('x-antseed-'))).toEqual([]);
      expect(sentHeaders['x-custom']).toBe('keep-me');
    }
  });

  it('uses tokenProvider when present', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const tokenProvider = {
      getToken: vi.fn().mockResolvedValue('fresh-token'),
      stop: vi.fn(),
    };

    const relay = new HttpRelay(
      makeConfig({
        authHeaderName: 'authorization',
        authHeaderValue: 'Bearer old-token',
        tokenProvider,
      }),
      callbacks,
    );

    await relay.handleRequest(makeRequest());

    expect(tokenProvider.getToken).toHaveBeenCalledOnce();
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentHeaders = opts.headers as Record<string, string>;
    expect(sentHeaders['authorization']).toBe('Bearer fresh-token');
  });

  it('returns 502 on fetch failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Connection refused'));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    await relay.handleRequest(makeRequest());

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(502);
    const body = JSON.parse(new TextDecoder().decode(responses[0]!.body)) as { error: string };
    expect(body.error).toContain('Connection refused');
  });

  it('forwards SSE as response-start plus chunks', async () => {
    const sseChunks = [
      'event: message\ndata: {"text":"Hello"}\n\n',
      'event: message\ndata: {"text":"World"}\n\n',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });

    fetchMock.mockResolvedValueOnce(new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));

    const responses: SerializedHttpResponse[] = [];
    const responseChunks: SerializedHttpResponseChunk[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    await relay.handleRequest(makeRequest());

    expect(responses).toHaveLength(1);
    expect(responses[0]!.statusCode).toBe(200);
    expect(responses[0]!.headers['x-antseed-streaming']).toBe('1');
    expect(responses[0]!.body.length).toBe(0);

    expect(responseChunks).toHaveLength(3);
    expect(responseChunks[0]!.done).toBe(false);
    expect(responseChunks[1]!.done).toBe(false);
    expect(responseChunks[2]!.done).toBe(true);

    const bodyText = new TextDecoder().decode(Buffer.concat(
      responseChunks
        .filter((chunk) => chunk.data.length > 0)
        .map((chunk) => Buffer.from(chunk.data))
    ));
    expect(bodyText).toContain('Hello');
    expect(bodyText).toContain('World');
  });

  it('waits for the chunks that close a stream and drops ones the buyer cannot take', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"text":"Hello"}\n\n'));
      },
      pull(controller) {
        controller.error(new Error('upstream reset'));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));

    const events: string[] = [];
    const relay = new HttpRelay(makeConfig(), {
      onResponse: () => undefined,
      onResponseChunk: async (chunk) => {
        const name = chunk.done ? 'done' : new TextDecoder().decode(chunk.data).includes('event: error') ? 'error' : 'data';
        events.push(`${name} begins`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push(`${name} ends`);
        if (name !== 'data') throw new Error('buyer disconnected');
      },
    });

    await expect(relay.handleRequest(makeRequest())).resolves.toBeUndefined();

    expect(events).toEqual(['data begins', 'data ends', 'error begins', 'error ends', 'done begins', 'done ends']);
    expect(relay.getActiveCount()).toBe(0);
  });

  it('allows GET requests through service validation', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(makeConfig({ allowedServices: ['claude-sonnet-4-20250514'] }), callbacks);
    await relay.handleRequest(makeRequest({
      method: 'GET',
      path: '/v1/models',
      body: new Uint8Array(0),
    }));

    expect(responses[0]!.statusCode).toBe(200);
  });

  it('accepts upstream (full) service names via serviceRewriteMap', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = {
      onResponse: (res) => responses.push(res),
    };

    const relay = new HttpRelay(
      makeConfig({
        allowedServices: ['kimi-k2.5'],
        serviceRewriteMap: { 'kimi-k2.5': 'moonshotai/kimi-k2.5' },
      }),
      callbacks,
    );

    // Buyer sends the full upstream name — should still be accepted
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'moonshotai/kimi-k2.5', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses[0]!.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Body should pass through unchanged (no rewrite entry for the full name)
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(new TextDecoder().decode(opts.body as Uint8Array)) as { model?: string };
    expect(parsed.model).toBe('moonshotai/kimi-k2.5');
  });

  it('accepts service names case-insensitively', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = { onResponse: (res) => responses.push(res) };

    // Provider configured with mixed-case service names (as they appear in upstream APIs)
    const relay = new HttpRelay(
      makeConfig({ allowedServices: ['DeepSeek-R1', 'Kimi-K2.5'] }),
      callbacks,
    );

    // Buyer sends lowercase (DHT topics are normalized to lowercase)
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'deepseek-r1', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses[0]!.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes body.service to body.model for upstream API compatibility', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = { onResponse: (res) => responses.push(res) };

    const relay = new HttpRelay(makeConfig({ allowedServices: ['claude-sonnet-4-20250514'] }), callbacks);
    // Client sends "service" instead of "model"
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ service: 'claude-sonnet-4-20250514', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses[0]!.statusCode).toBe(200);
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(new TextDecoder().decode(opts.body as Uint8Array)) as Record<string, unknown>;
    // "service" should be removed, "model" should be set
    expect(parsed.model).toBe('claude-sonnet-4-20250514');
    expect(parsed.service).toBeUndefined();
  });

  describe('stream_options.include_usage injection (chat-completions streaming)', () => {
    function chatCompletionsRequest(body: Record<string, unknown>): SerializedHttpRequest {
      return makeRequest({
        path: '/v1/chat/completions',
        body: new TextEncoder().encode(JSON.stringify(body)),
      });
    }

    function relayWith(allowedServices: string[] = ['minimax-m2.7-highspeed']) {
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(
        makeConfig({ allowedServices }),
        { onResponse: (r) => responses.push(r) },
      );
      return { relay, responses };
    }

    function upstreamBody(): Record<string, unknown> {
      const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
      return JSON.parse(new TextDecoder().decode(opts.body as Uint8Array)) as Record<string, unknown>;
    }

    it('injects include_usage=true on streaming chat-completions requests', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay, responses } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }));
      expect(responses[0]!.statusCode).toBe(200);
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it('preserves caller-supplied stream_options fields', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_obfuscation: false },
      }));
      expect(upstreamBody().stream_options).toEqual({ include_obfuscation: false, include_usage: true });
    });

    it('asks for usage even when the caller sets include_usage:false', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: false, include_obfuscation: false },
      }));
      expect(upstreamBody().stream_options).toEqual({ include_usage: true, include_obfuscation: false });
    });

    it.each([
      ['a dot segment', '/v1/./chat/completions'],
      ['a parent segment', '/x/../v1/chat/completions'],
      ['an encoded dot segment', '/v1/%2e/chat/completions'],
      ['backslashes', '/v1\\chat\\completions'],
      ['no leading slash', 'v1/chat/completions'],
    ])('asks for usage on a chat path written with %s, and sends the path it decided by', async (_shape, path) => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(makeRequest({
        path,
        body: new TextEncoder().encode(JSON.stringify({
          model: 'minimax-m2.7-highspeed',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        })),
      }));
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.example.com/v1/chat/completions');
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it.each([
      ['no version prefix', '/chat/completions'],
      ['a deployment prefix', '/openai/deployments/d1/chat/completions'],
      ['legacy completions', '/v1/completions'],
      ['a trailing slash', '/v1/chat/completions/'],
      ['a leading double slash', '//v1/chat/completions'],
    ])('asks for usage on a completions path with %s', async (_shape, path) => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(makeRequest({
        path,
        body: new TextEncoder().encode(JSON.stringify({ model: 'minimax-m2.7-highspeed', stream: true })),
      }));
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://api.example.com${path}`);
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it('judges the path alone, not a query string that names a completions path', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(makeRequest({
        path: '/v1/messages?next=/chat/completions',
        body: new TextEncoder().encode(JSON.stringify({ model: 'minimax-m2.7-highspeed', messages: [], stream: true })),
      }));
      expect(upstreamBody().stream_options).toBeUndefined();
    });

    it('keeps the query string of a chat path it normalizes', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(makeRequest({
        path: '/v1/./chat/completions?beta=true',
        body: new TextEncoder().encode(JSON.stringify({ model: 'minimax-m2.7-highspeed', messages: [], stream: true })),
      }));
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.example.com/v1/chat/completions?beta=true');
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it('asks for usage when stream is truthy but not the literal true, as lenient upstreams accept', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: 1,
      }));
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it('leaves non-streaming chat-completions requests untouched', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }));
      expect(upstreamBody().stream_options).toBeUndefined();
    });

    it('leaves non-chat-completions paths untouched (e.g. /v1/responses)', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(
        makeConfig({ allowedServices: ['gpt-5.4'] }),
        { onResponse: (r) => responses.push(r) },
      );
      await relay.handleRequest(makeRequest({
        path: '/v1/responses',
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: true })),
      }));
      expect(upstreamBody().stream_options).toBeUndefined();
    });

    it('leaves Anthropic /v1/messages requests untouched even with stream:true', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(
        makeConfig({ allowedServices: ['claude-sonnet-4-20250514'] }),
        { onResponse: (r) => responses.push(r) },
      );
      await relay.handleRequest(makeRequest({
        path: '/v1/messages',
        body: new TextEncoder().encode(JSON.stringify({
          model: 'claude-sonnet-4-20250514',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        })),
      }));
      const body = upstreamBody();
      // Anthropic /v1/messages does not understand stream_options.
      expect(body.stream_options).toBeUndefined();
    });

    it('is a no-op when the protocol transform already injected include_usage:true', async () => {
      // Simulates traffic from the Anthropic→Chat or Responses→Chat transform:
      // the request reaches the relay with path=/v1/chat/completions and
      // stream_options.include_usage already set to true.
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const { relay } = relayWith();
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      }));
      // Body unchanged — we do not duplicate or mutate when the option is
      // already correctly set by an upstream transform.
      expect(upstreamBody().stream_options).toEqual({ include_usage: true });
    });

    it('still defers to operator injectJsonFields override', async () => {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      // Operator can still force their own value via OPENAI_BODY_INJECT_JSON.
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(
        makeConfig({
          allowedServices: ['minimax-m2.7-highspeed'],
          injectJsonFields: { stream_options: { include_usage: false, include_obfuscation: true } },
        }),
        { onResponse: (r) => responses.push(r) },
      );
      await relay.handleRequest(chatCompletionsRequest({
        model: 'minimax-m2.7-highspeed',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }));
      // injectJsonFields runs after our default injection and deep-merges,
      // so an explicit operator override of include_usage wins.
      expect(upstreamBody().stream_options).toEqual({ include_usage: false, include_obfuscation: true });
    });
  });

  describe('defaultHeaders', () => {
    async function sentHeaders(headers: Record<string, string>, config?: Partial<RelayConfig>): Promise<Record<string, string>> {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const relay = new HttpRelay(
        makeConfig({ defaultHeaders: { 'anthropic-version': '2023-06-01' }, ...config }),
        { onResponse: () => undefined },
      );
      await relay.handleRequest(makeRequest({ headers: { 'content-type': 'application/json', ...headers } }));
      const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
      return opts.headers as Record<string, string>;
    }

    it('adds a header the request does not carry', async () => {
      expect((await sentHeaders({}))['anthropic-version']).toBe('2023-06-01');
    });

    it('keeps the header the request carries, whatever its case', async () => {
      const headers = await sentHeaders({ 'Anthropic-Version': '2026-10-21' });
      expect(headers['Anthropic-Version']).toBe('2026-10-21');
      expect(headers['anthropic-version']).toBeUndefined();
    });

    it('replaces a blank header', async () => {
      const headers = await sentHeaders({ 'Anthropic-Version': ' ' });
      expect(headers['anthropic-version']).toBe('2023-06-01');
      expect(headers['Anthropic-Version']).toBeUndefined();
    });

    it('does not override a header the seller forces', async () => {
      const headers = await sentHeaders({}, { extraHeaders: { 'anthropic-version': '2024-01-01' } });
      expect(headers['anthropic-version']).toBe('2024-01-01');
    });
  });

  describe('omitJsonFields', () => {
    const seen: Array<{ path: string; model: string | undefined }> = [];
    const omitTemperatureForUpstreamB = (request: { path: string; model: string | undefined }) => {
      seen.push(request);
      return request.model === 'upstream-b' ? ['temperature', 'top_k'] : [];
    };

    let warn: MockInstance<typeof console.warn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    async function sentBody(
      body: Record<string, unknown>,
      config?: Partial<RelayConfig>,
      request?: Partial<SerializedHttpRequest>,
    ): Promise<Record<string, unknown>> {
      seen.length = 0;
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const relay = new HttpRelay(
        makeConfig({ allowedServices: [], omitJsonFields: omitTemperatureForUpstreamB, ...config }),
        { onResponse: () => undefined },
      );
      await relay.handleRequest(makeRequest({ body: new TextEncoder().encode(JSON.stringify(body)), ...request }));
      const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
      return JSON.parse(new TextDecoder().decode(opts.body as Uint8Array)) as Record<string, unknown>;
    }

    it('drops the named fields and keeps the rest', async () => {
      const body = await sentBody({ model: 'upstream-b', temperature: 0.2, top_p: 0.9, max_tokens: 8 });
      expect(body).toEqual({ model: 'upstream-b', top_p: 0.9, max_tokens: 8 });
      // Only the field that was there is reported.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('dropped temperature (');
    });

    it('leaves a model it names nothing for untouched, without a log line', async () => {
      expect(await sentBody({ model: 'upstream-a', temperature: 0.2 })).toEqual({ model: 'upstream-a', temperature: 0.2 });
      expect(warn).not.toHaveBeenCalled();
    });

    it('judges the model the upstream will see, and the path without its query', async () => {
      const body = await sentBody(
        { model: 'announced', temperature: 0.2 },
        { allowedServices: ['announced'], serviceRewriteMap: { announced: 'upstream-b' } },
        { path: '/v1/messages?beta=true' },
      );
      expect(body).toEqual({ model: 'upstream-b' });
      expect(seen).toEqual([{ path: '/v1/messages', model: 'upstream-b' }]);
    });

    it('logs a dropped field once per model', async () => {
      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
      const relay = new HttpRelay(
        makeConfig({ allowedServices: [], omitJsonFields: omitTemperatureForUpstreamB }),
        { onResponse: () => undefined },
      );
      const body = new TextEncoder().encode(JSON.stringify({ model: 'upstream-b', temperature: 0 }));
      await relay.handleRequest(makeRequest({ requestId: 'a', body }));
      await relay.handleRequest(makeRequest({ requestId: 'b', body }));
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('quotes the model in the log line and stops logging after 100 models', async () => {
      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
      const relay = new HttpRelay(
        makeConfig({ allowedServices: [], omitJsonFields: () => ['temperature'] }),
        { onResponse: () => undefined },
      );
      for (let i = 0; i < 105; i += 1) {
        const body = new TextEncoder().encode(JSON.stringify({ model: `m${i}\nfake log line`, temperature: 0 }));
        await relay.handleRequest(makeRequest({ requestId: `r${i}`, body }));
      }
      expect(warn).toHaveBeenCalledTimes(100);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('\n');
    });

    it('runs before injectJsonFields, so an operator can still set a field', async () => {
      const body = await sentBody(
        { model: 'upstream-b', temperature: 0.2 },
        { injectJsonFields: { temperature: 1 } },
      );
      expect(body).toEqual({ model: 'upstream-b', temperature: 1 });
    });
  });

  it('strips body.service when body.model is already present', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const responses: SerializedHttpResponse[] = [];
    const callbacks: RelayCallbacks = { onResponse: (res) => responses.push(res) };

    const relay = new HttpRelay(makeConfig({ allowedServices: ['claude-sonnet-4-20250514'] }), callbacks);
    // Client sends both "service" and "model"
    const req = makeRequest({
      body: new TextEncoder().encode(JSON.stringify({ model: 'claude-sonnet-4-20250514', service: 'claude-sonnet-4-20250514', messages: [] })),
    });
    await relay.handleRequest(req);

    expect(responses[0]!.statusCode).toBe(200);
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(new TextDecoder().decode(opts.body as Uint8Array)) as Record<string, unknown>;
    expect(parsed.model).toBe('claude-sonnet-4-20250514');
    expect(parsed.service).toBeUndefined();
  });

  it('tracks active count correctly', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));

    const callbacks: RelayCallbacks = {
      onResponse: () => {},
    };

    const relay = new HttpRelay(makeConfig(), callbacks);
    expect(relay.getActiveCount()).toBe(0);

    await relay.handleRequest(makeRequest());
    expect(relay.getActiveCount()).toBe(0); // decremented after completion
  });

  describe('fallback upstreams', () => {
    const kimiConfig = (overrides?: Partial<RelayConfig>) => makeConfig({
      baseUrl: 'https://primary.example.com',
      authHeaderName: 'authorization',
      authHeaderValue: 'Bearer primary-key',
      allowedServices: ['kimi-k3.1-pro', 'glm-5'],
      fallbackUpstreams: [{ baseUrl: 'https://backup.example.com', authHeaderValue: 'Bearer backup-key' }],
      ...overrides,
    });
    const kimiRequest = (overrides?: Partial<SerializedHttpRequest>) => makeRequest({
      path: '/v1/chat/completions',
      body: new TextEncoder().encode(JSON.stringify({ model: 'kimi-k3.1-pro', messages: [] })),
      ...overrides,
    });
    const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    const fail = (status: number, headers?: Record<string, string>) => new Response(JSON.stringify({ error: { code: 'exceeded_current_quota_error' } }), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
    const calls = () => fetchMock.mock.calls.map(([url, opts]) => ({
      url: url as string,
      auth: ((opts as RequestInit).headers as Record<string, string>)['authorization'],
      model: JSON.parse(Buffer.from((opts as RequestInit).body as Buffer).toString()).model as string,
    }));
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
      vi.useRealTimers();
    });

    it('serves from the next upstream when the primary is out of quota', async () => {
      fetchMock.mockResolvedValueOnce(fail(429)).mockResolvedValueOnce(ok());
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig(), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest());

      expect(responses).toHaveLength(1);
      expect(responses[0]!.statusCode).toBe(200);
      expect(calls()).toEqual([
        { url: 'https://primary.example.com/v1/chat/completions', auth: 'Bearer primary-key', model: 'kimi-k3.1-pro' },
        { url: 'https://backup.example.com/v1/chat/completions', auth: 'Bearer backup-key', model: 'kimi-k3.1-pro' },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('kimi-k3.1-pro: primary upstream primary.example.com failed (HTTP 429); trying fallback backup.example.com'));
      expect(relay.getActiveCount()).toBe(0);
    });

    it('reads the request body as JSON once per upstream it is written for', async () => {
      const decode = vi.spyOn(TextDecoder.prototype, 'decode');
      try {
        const request = kimiRequest();
        const decodes = () => decode.mock.calls.filter(([input]) => input === request.body).length;
        fetchMock.mockResolvedValueOnce(ok());
        const relay = new HttpRelay(kimiConfig(), { onResponse: () => undefined });

        await relay.handleRequest(request);
        expect(decodes()).toBe(1);

        decode.mockClear();
        fetchMock.mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(ok());
        await relay.handleRequest(request);
        expect(decodes()).toBe(2);
      } finally {
        decode.mockRestore();
      }
    });

    it('fails over on network errors', async () => {
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(ok());
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig(), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest());

      expect(responses.map((res) => res.statusCode)).toEqual([200]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('returns buyer request errors without failing over', async () => {
      fetchMock.mockResolvedValueOnce(fail(400));
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig(), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest());

      expect(responses.map((res) => res.statusCode)).toEqual([400]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns the last upstream response when every upstream fails', async () => {
      fetchMock.mockResolvedValueOnce(fail(429)).mockResolvedValueOnce(fail(503));
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig(), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest());

      expect(responses.map((res) => res.statusCode)).toEqual([503]);
    });

    it('uses the fallback model name and the primary key when the fallback has none', async () => {
      fetchMock.mockResolvedValueOnce(fail(404)).mockResolvedValueOnce(ok());
      const relay = new HttpRelay(kimiConfig({
        serviceRewriteMap: { 'kimi-k3.1-pro': 'kimi-k3.1-pro-2026' },
        fallbackUpstreams: [{ baseUrl: 'https://openrouter.example.com/api', serviceRewriteMap: { 'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro' } }],
      }), { onResponse: () => undefined });

      await relay.handleRequest(kimiRequest());

      expect(calls()).toEqual([
        { url: 'https://primary.example.com/v1/chat/completions', auth: 'Bearer primary-key', model: 'kimi-k3.1-pro-2026' },
        { url: 'https://openrouter.example.com/api/v1/chat/completions', auth: 'Bearer primary-key', model: 'moonshotai/kimi-k3.1-pro' },
      ]);
    });

    it('lets a fallback send the advertised service id when the primary renames it', async () => {
      fetchMock.mockResolvedValueOnce(fail(429)).mockResolvedValueOnce(ok());
      const relay = new HttpRelay(kimiConfig({
        serviceRewriteMap: { 'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro' },
        fallbackUpstreams: [{ baseUrl: 'https://backup.example.com', serviceRewriteMap: { 'kimi-k3.1-pro': 'kimi-k3.1-pro' } }],
      }), { onResponse: () => undefined });

      await relay.handleRequest(kimiRequest());

      expect(calls().map((call) => call.model)).toEqual(['moonshotai/kimi-k3.1-pro', 'kimi-k3.1-pro']);
    });

    it('fails over when a complete response body breaks before delivery', async () => {
      const broken = new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          controller.error(new Error('ECONNRESET'));
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
      fetchMock.mockResolvedValueOnce(broken).mockResolvedValueOnce(ok());
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig(), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest());

      expect(responses).toHaveLength(1);
      expect(responses[0]!.statusCode).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(responses[0]!.body))).toEqual({ ok: true });
      expect(calls().map((call) => new URL(call.url).host)).toEqual(['primary.example.com', 'backup.example.com']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('primary upstream primary.example.com failed (ECONNRESET)'));
    });

    it('never switches upstreams once a stream has started', async () => {
      const broken = new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"partial":true}\n\n'));
          controller.error(new Error('ECONNRESET'));
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      fetchMock.mockResolvedValueOnce(broken).mockResolvedValueOnce(ok());
      const responses: SerializedHttpResponse[] = [];
      const chunks: SerializedHttpResponseChunk[] = [];
      const relay = new HttpRelay(kimiConfig(), {
        onResponse: (res) => responses.push(res),
        onResponseChunk: (chunk) => chunks.push(chunk),
      });

      await relay.handleRequest(kimiRequest());

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(responses.map((res) => res.statusCode)).toEqual([200]);
      expect(chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join('')).toContain('event: error');
      expect(chunks.at(-1)!.done).toBe(true);
    });

    it('ends a stream cut mid-line or mid-event with an error event of its own', async () => {
      for (const [streamed, closing] of [['data: {"choices":[{"delta":{"content":"Se', '\n\n'], ['data: {"partial":true}\n', '\n'], ['data: {"partial":true}\n\n', '']] as const) {
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(streamed));
          },
          // The cut comes on the next read, after the bytes above were delivered.
          pull(controller) {
            controller.error(new Error('ECONNRESET'));
          },
        }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        const chunks: SerializedHttpResponseChunk[] = [];
        const relay = new HttpRelay(kimiConfig(), { onResponse: () => {}, onResponseChunk: (chunk) => chunks.push(chunk) });

        await relay.handleRequest(kimiRequest());

        expect(chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join('')).toBe(`${streamed}${closing}event: error\ndata: ECONNRESET\n\n`);
      }
    });

    it('only uses a fallback for the services it lists', async () => {
      fetchMock.mockResolvedValue(fail(429));
      const responses: SerializedHttpResponse[] = [];
      const relay = new HttpRelay(kimiConfig({
        fallbackUpstreams: [{ baseUrl: 'https://backup.example.com', services: ['kimi-k3.1-pro'] }],
      }), { onResponse: (res) => responses.push(res) });

      await relay.handleRequest(kimiRequest({
        body: new TextEncoder().encode(JSON.stringify({ model: 'glm-5', messages: [] })),
      }));

      expect(responses.map((res) => res.statusCode)).toEqual([429]);
      expect(calls().map((call) => call.url)).toEqual(['https://primary.example.com/v1/chat/completions']);
    });

    it('says which services a fallback serves by the rule the relay picks fallbacks by', () => {
      const listed = { services: ['Kimi-K3.1-Pro '] };
      expect(fallbackServesService(listed, 'kimi-k3.1-pro')).toBe(true);
      expect(fallbackServesService(listed, ' KIMI-K3.1-PRO')).toBe(true);
      expect(fallbackServesService(listed, 'glm-5')).toBe(false);
      expect(fallbackServesService({}, 'glm-5')).toBe(true);
    });

    it('tries a failed upstream last until its cooldown ends, per service', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      fetchMock.mockImplementation(async (url: string) => (url.startsWith('https://primary') ? fail(429, { 'retry-after': '60' }) : ok()));
      const relay = new HttpRelay(kimiConfig(), { onResponse: () => undefined });

      await relay.handleRequest(kimiRequest());
      await relay.handleRequest(kimiRequest());
      await relay.handleRequest(kimiRequest({
        body: new TextEncoder().encode(JSON.stringify({ model: 'glm-5', messages: [] })),
      }));
      vi.advanceTimersByTime(61_000);
      await relay.handleRequest(kimiRequest());

      expect(calls().map((call) => `${new URL(call.url).host} ${call.model}`)).toEqual([
        'primary.example.com kimi-k3.1-pro',
        'backup.example.com kimi-k3.1-pro',
        // Cooling down: the backup is tried first.
        'backup.example.com kimi-k3.1-pro',
        // Another service still starts at the primary.
        'primary.example.com glm-5',
        'backup.example.com glm-5',
        // Cooldown over: the primary is tried first again.
        'primary.example.com kimi-k3.1-pro',
        'backup.example.com kimi-k3.1-pro',
      ]);
    });

    it('fails over before streaming starts and streams from the fallback', async () => {
      fetchMock.mockResolvedValueOnce(fail(502)).mockResolvedValueOnce(new Response('data: {"ok":true}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }));
      const responses: SerializedHttpResponse[] = [];
      const chunks: SerializedHttpResponseChunk[] = [];
      const relay = new HttpRelay(kimiConfig(), {
        onResponse: (res) => responses.push(res),
        onResponseChunk: (chunk) => chunks.push(chunk),
      });

      await relay.handleRequest(kimiRequest());

      expect(responses.map((res) => res.statusCode)).toEqual([200]);
      expect(responses[0]!.headers['x-antseed-streaming']).toBe('1');
      expect(new TextDecoder().decode(chunks[0]!.data)).toBe('data: {"ok":true}\n\n');
      expect(chunks.at(-1)!.done).toBe(true);
    });

    it('fails over when the primary token provider cannot produce a token', async () => {
      fetchMock.mockResolvedValueOnce(ok());
      const relay = new HttpRelay(kimiConfig({
        tokenProvider: { getToken: async () => { throw new Error('refresh failed'); } } as unknown as RelayConfig['tokenProvider'],
      }), { onResponse: () => undefined });

      await relay.handleRequest(kimiRequest());

      expect(calls()).toEqual([
        { url: 'https://backup.example.com/v1/chat/completions', auth: 'Bearer backup-key', model: 'kimi-k3.1-pro' },
      ]);
    });
  });
});
