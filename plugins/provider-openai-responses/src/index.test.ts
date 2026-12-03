import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import plugin, {
  decodeJwtPayload,
  getJwtExpiration,
  isAuthExpiringSoon,
  readAuthContext,
  refreshAuthContext,
} from './index.js';

const originalFetch = globalThis.fetch;

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.sig`;
}

function writeAuthFile(contents: Record<string, unknown>): string {
  const dir = join(tmpdir(), `antseed-openai-responses-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'auth.json');
  writeFileSync(path, JSON.stringify(contents), 'utf8');
  return path;
}

function readAuthFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

describe('provider-openai-responses plugin', () => {
  it('has correct metadata', () => {
    expect(plugin.name).toBe('openai-responses');
    expect(plugin.displayName).toBe('OpenAI Responses');
    expect(plugin.type).toBe('provider');
    expect(plugin.version).toBe('0.1.0');
  });

  it('advertises openai-responses protocol', () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'acct-jwt',
          },
        }),
      },
    });
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });
    expect(provider.serviceApiProtocols?.['gpt-5-codex']).toEqual(['openai-responses']);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('defaults to higher seller concurrency for bursty clients', () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'acct-jwt',
          },
        }),
      },
    });
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    expect(provider.maxConcurrency).toBe(50);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('reads account id from JWT claim when available', () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'acct-jwt',
          },
        }),
      },
    });

    expect(readAuthContext(authFile)).toEqual({
      accessToken: expect.any(String),
      accountId: 'acct-jwt',
    });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('falls back to account_id from auth file', () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({ sub: 'user-1' }),
        account_id: 'acct-file',
      },
    });

    expect(readAuthContext(authFile).accountId).toBe('acct-file');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('decodes JWT payloads', () => {
    const token = makeJwt({ sub: 'abc', exp: 123 });
    expect(decodeJwtPayload(token)).toEqual({ sub: 'abc', exp: 123 });
    expect(getJwtExpiration(token)).toBe(123000);
  });

  it('detects expiring auth contexts', () => {
    expect(isAuthExpiringSoon({
      accessToken: 'token',
      accountId: 'acct',
      expiresAt: Date.now() + 1000,
    })).toBe(true);
  });

  it('returns 404 for unsupported paths like /v1/models', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex,o4-mini',
    });

    const response = await provider.handleRequest({
      requestId: 'req-models',
      method: 'GET',
      path: '/v1/models',
      headers: {},
      body: new Uint8Array(0),
    });

    expect(response.statusCode).toBe(404);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('relays /v1/responses to Codex backend with required headers', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'acct-jwt',
          },
        }),
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const response = await provider.handleRequest({
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect((init.headers as Record<string, string>)['authorization']).toMatch(/^Bearer /);
    expect((init.headers as Record<string, string>)['chatgpt-account-id']).toBe('acct-jwt');
    expect((init.headers as Record<string, string>)['openai-beta']).toBe('responses=experimental');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('preserves an explicit reasoning profile when relaying to the Codex backend', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.6-sol',
    });

    await provider.handleRequest({
      requestId: 'req-reasoning-profile',
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.6-sol',
        input: 'Return only 42',
        reasoning: { effort: 'none' },
        stream: false,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const upstreamBody = JSON.parse(
      new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0)),
    ) as Record<string, unknown>;
    expect(upstreamBody.reasoning).toEqual({ effort: 'none' });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('rewrites announced service names via alias map', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'codex',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"codex":"gpt-5-codex"}',
    });

    await provider.handleRequest({
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'codex',
        input: 'hello',
        stream: false,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as { model: string };
    expect(body.model).toBe('gpt-5-codex');
    expect(body.store).toBe(false);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('preserves an explicit store value from the caller', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    await provider.handleRequest({
      requestId: 'req-store',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        store: true,
        stream: false,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as { store: boolean };
    expect(body.store).toBe(true);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('strips unsupported fields before relaying to the upstream backend', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    await provider.handleRequest({
      requestId: 'req-metadata',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hello',
        metadata: { trace: 'abc' },
        user: 'user-123',
        temperature: 0.2,
        top_p: 0.9,
        max_output_tokens: 16000,
        stream: false,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.metadata).toBeUndefined();
    expect(body.user).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    // The upstream enforces the caller's output cap, so it must reach it.
    expect(body.max_output_tokens).toBe(16000);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('moves a developer message of input_text parts into instructions, and keeps a message it cannot fully move', async () => {
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'resp_1' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-5.5' });
    const send = async (input: unknown[]) => {
      await provider.handleRequest({
        requestId: 'req-instructions', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', input, stream: false })),
      });
      const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
      return JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as Record<string, any>;
    };
    const moved = await send([{ role: 'developer', content: [{ type: 'input_text', text: 'Use German' }] }, { role: 'user', content: 'Hello' }]);
    expect(moved.instructions).toBe('Use German');
    expect(moved.input).toEqual([{ role: 'user', content: 'Hello' }]);
    const image = { type: 'input_image', image_url: 'https://example.com/a.png' };
    const kept = await send([{ role: 'developer', content: [{ type: 'input_text', text: 'Match this.' }, image] }, { role: 'user', content: 'Hello' }]);
    expect(kept.input).toHaveLength(2);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('collapses an upstream stream for a non-stream caller by the adapter\'s rules', async () => {
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    let sse = '';
    globalThis.fetch = vi.fn().mockImplementation(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-5.5' });
    const call = async (stream: string) => {
      sse = stream;
      const response = await provider.handleRequest({
        requestId: 'req-collapse', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', input: 'hi', stream: false })),
      });
      return { status: response.statusCode, type: response.headers['content-type'], body: JSON.parse(new TextDecoder().decode(response.body)) as Record<string, any> };
    };
    // A keep-alive comment and nothing else: no answer, never the raw stream with a 200.
    const ping = await call(': ping\n\n');
    expect(ping.status).toBe(502);
    expect(ping.type).toBe('application/json');
    // Data-only events: the type is in the data.
    const dataOnly = await call(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_9', status: 'completed', output: [{ type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }] } })}\n\n`);
    expect(dataOnly.status).toBe(200);
    expect(dataOnly.body.id).toBe('resp_9');
    // A last event the stream never ended is not dispatched: the stream was cut.
    const cut = await call(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_9', status: 'completed', output: [] } })}`);
    expect(cut.status).toBe(502);
    // An incomplete answer streamed only as deltas keeps them.
    const partial = await call([
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [] } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'half' })}\n\n`,
      `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'resp_9', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })}\n\n`,
    ].join(''));
    expect(partial.body.status).toBe('incomplete');
    expect(partial.body.output[0].content[0].text).toBe('half');
    // A rate limit stays a 429, with the seller's code and param.
    const limited = await call(`event: error\ndata: ${JSON.stringify({ type: 'error', code: 'rate_limit_exceeded', message: 'Slow down', param: null })}\n\n`);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'rate_limit_exceeded', message: 'Slow down', param: null });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('sends the prompt cache key as the session_id header so the backend reuses the cache', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'resp_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });
    const send = (headers: Record<string, string>, body: Record<string, unknown>) => provider.handleRequest({
      requestId: 'req-cache',
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json', ...headers },
      body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', input: 'hello', ...body })),
    });
    const sentHeaders = (call: number) => new Headers((fetchMock.mock.calls[call] as [string, RequestInit])[1].headers);

    await send({}, { prompt_cache_key: 'conv-1' });
    await send({ session_id: 'client-session' }, { prompt_cache_key: 'conv-1' });
    await send({ 'session-id': 'codex-session' }, {});
    await send({ 'session-id': 'codex-session' }, { prompt_cache_key: 'conv-1' });
    await send({ session_id: '  ' }, { prompt_cache_key: 'conv-1' });
    await send({ 'session-id': ' ' }, { prompt_cache_key: 'conv-1' });

    expect(sentHeaders(0).get('session_id')).toBe('conv-1');
    expect(sentHeaders(1).get('session_id')).toBe('client-session');
    // The client's own session header, in Codex's hyphenated form, wins over the body key.
    expect(sentHeaders(2).get('session_id')).toBeNull();
    expect(sentHeaders(2).get('session-id')).toBe('codex-session');
    expect(sentHeaders(3).get('session_id')).toBeNull();
    expect(sentHeaders(3).get('session-id')).toBe('codex-session');
    // A blank session header counts as none.
    expect(sentHeaders(4).get('session_id')).toBe('conv-1');
    expect(sentHeaders(5).get('session_id')).toBe('conv-1');
    expect(sentHeaders(5).get('session-id')).toBeNull();
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('derives one session_id per conversation from the buyer and the conversation opening when the client sends no key', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'resp_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5,gpt-5.5-mini',
    });
    const sessionIds: Array<string | null> = [];
    const send = async (body: Record<string, unknown>, buyer = '<peerId-a>') => {
      await provider.handleRequest({
        requestId: 'req-derived-session',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', ...body })),
      });
      const calls = fetchMock.mock.calls;
      const id = new Headers((calls[calls.length - 1] as [string, RequestInit])[1].headers).get('session_id');
      sessionIds.push(id);
      return id;
    };

    const systemPrompt = 'You are a terse inventory assistant. '.repeat(40);
    const turn1 = [{ role: 'user', content: 'Which aisle holds the drums?' }];
    const turn2 = [...turn1, { role: 'assistant', content: 'Aisle 7.' }, { role: 'user', content: 'And the coils?' }];
    const tools = Array.from({ length: 8 }, (_, i) => ({
      type: 'function',
      name: `inventory_tool_${i}`,
      description: 'Looks up one inventory record by aisle, shelf and part number.',
      parameters: { type: 'object', properties: { aisle: { type: 'number' }, part: { type: 'string' } } },
    }));

    const first = await send({ instructions: systemPrompt, input: turn1 });
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // Stable as the conversation grows.
    expect(await send({ instructions: systemPrompt, input: turn2 })).toBe(first);
    // Different instructions are another session; another model is the same conversation and keeps its session.
    expect(await send({ instructions: `${systemPrompt} Answer in French.`.replace('terse', 'chatty'), input: turn1 })).not.toBe(first);
    expect(await send({ model: 'gpt-5.5-mini', instructions: systemPrompt, input: turn2 })).toBe(first);
    // Another buyer never shares a session, even with the same prompt.
    expect(await send({ instructions: systemPrompt, input: turn1 }, '<peerId-b>')).not.toBe(first);
    // Without instructions, the first message separates conversations.
    const noInstructions = await send({ input: 'Which aisle holds the drums?' });
    expect(noInstructions).toMatch(/^[0-9a-f-]{36}$/);
    expect(noInstructions).not.toBe(first);
    expect(await send({ input: 'Which shelf holds the coils?' })).not.toBe(noInstructions);
    // One buyer (a gateway, say) with many users of one agent: the same tools and system prompt, each user's
    // conversation its own session, kept through tool calls as it grows.
    // Tools and system prompt alone run far past the first 1,024 characters (which the id used to hash).
    expect(JSON.stringify(tools).length).toBeGreaterThan(1024);
    expect(systemPrompt.length).toBeGreaterThan(1024);
    const userA = [{ role: 'user', content: 'Which aisle holds the drums?' }];
    const userB = [{ role: 'user', content: 'Write a short poem about pallets.' }];
    const sessionA = await send({ tools, instructions: systemPrompt, input: userA });
    const sessionB = await send({ tools, instructions: systemPrompt, input: userB });
    expect(sessionB).not.toBe(sessionA);
    const userALater = [
      ...userA,
      { type: 'function_call', call_id: 'call_1', name: 'inventory_tool_0', arguments: '{"aisle":7}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'drums' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Aisle 7.' }] },
      { role: 'user', content: 'And the coils?' },
    ];
    expect(await send({ tools, instructions: systemPrompt, input: userALater })).toBe(sessionA);
    // The same opening message sent as text parts instead of a string is the same conversation.
    expect(await send({ tools, instructions: systemPrompt, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Which aisle holds the drums?' }] }] })).toBe(sessionA);
    // An item reference before the first user message doesn't hide it: different first messages, different sessions.
    const reference = { type: 'item_reference', id: 'msg_shared_context' };
    const refA = await send({ tools, instructions: systemPrompt, input: [reference, ...userA] });
    expect(await send({ tools, instructions: systemPrompt, input: [reference, ...userB] })).not.toBe(refA);
    expect(await send({ tools, instructions: systemPrompt, input: [reference, ...userALater] })).toBe(refA);
    // A changed tool list, or another buyer, is another session.
    expect(await send({ tools: tools.slice(1), instructions: systemPrompt, input: userA })).not.toBe(sessionA);
    expect(await send({ tools, instructions: systemPrompt, input: userA }, '<peerId-b>')).not.toBe(sessionA);

    expect(sessionIds.every((id) => typeof id === 'string')).toBe(true);
    const body = JSON.parse(new TextDecoder().decode((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as Uint8Array)) as Record<string, unknown>;
    expect(body.prompt_cache_key).toBeUndefined();
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('derives a stable session_id without a buyer id header, as when the plugin is used directly', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'resp_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });
    const send = async (input: unknown[], instructions?: string) => {
      await provider.handleRequest({
        requestId: 'req-no-buyer',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', instructions, input })),
      });
      const calls = fetchMock.mock.calls;
      return new Headers((calls[calls.length - 1] as [string, RequestInit])[1].headers).get('session_id');
    };

    const turn1 = [{ role: 'user', content: 'Which aisle holds the drums?' }];
    const turn2 = [...turn1, { role: 'assistant', content: 'Aisle 7.' }, { role: 'user', content: 'And the coils?' }];
    const systemPrompt = 'You are a terse inventory assistant. '.repeat(40);
    const first = await send(turn1, systemPrompt);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await send(turn2, systemPrompt)).toBe(first);

    // A short conversation with no instructions or tools keeps one id from its first turn.
    const conversation: unknown[] = [{ role: 'user', content: 'Hi.' }];
    const ids: Array<string | null> = [];
    while (JSON.stringify(conversation).length < 4096 * 3) {
      ids.push(await send(conversation));
      conversation.push({ role: 'assistant', content: 'Noted. '.repeat(20) }, { role: 'user', content: 'Next part, please.' });
    }
    expect(ids.length).toBeGreaterThan(5);
    expect(new Set(ids).size).toBe(1);
    expect(await send([{ role: 'user', content: 'Hello.' }])).not.toBe(ids[0]);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('moves top-level instructions into the first developer message and normalizes string input', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ id: 'resp_1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });
    const send = (body: Record<string, unknown>) => provider.handleRequest({
      requestId: 'req-instructions',
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', ...body })),
    });
    const sentBody = (call: number) => JSON.parse(new TextDecoder().decode(
      (fetchMock.mock.calls[call] as [string, RequestInit])[1].body as Uint8Array,
    )) as Record<string, unknown>;

    const user = { role: 'user', content: [{ type: 'input_text', text: 'hi' }] };
    const system = { role: 'system', content: 'Be brief.' };
    await send({ instructions: 'Be brief.', input: [user] });
    await send({ instructions: 'Be brief.', input: 'hi' });
    await send({ input: [system, user] });
    await send({ instructions: '', input: [user] });
    await send({ input: 'hi' });

    const developer = { role: 'developer', content: [{ type: 'input_text', text: 'Be brief.' }] };
    expect(sentBody(0).instructions).toBeUndefined();
    expect(sentBody(0).input).toEqual([developer, user]);
    // The backend refuses a string input, with or without instructions.
    expect(sentBody(1).input).toEqual([developer, { role: 'user', content: 'hi' }]);
    // A system message in input stays where the client put it.
    expect(sentBody(2).instructions).toBeUndefined();
    expect(sentBody(2).input).toEqual([system, user]);
    expect(sentBody(3).instructions).toBeUndefined();
    expect(sentBody(3).input).toEqual([user]);
    expect(sentBody(4).instructions).toBeUndefined();
    expect(sentBody(4).input).toEqual([{ role: 'user', content: 'hi' }]);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('forces upstream streaming and collapses SSE for non-stream callers', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event: response.created\n'
          + 'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","model":"gpt-5.5","status":"in_progress","output":[]}}\n\n'
          + 'event: response.output_item.added\n'
          + 'data: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[]}}\n\n'
          + 'event: response.content_part.added\n'
          + 'data: {"type":"response.content_part.added","sequence_number":2,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}\n\n'
          + 'event: response.output_text.delta\n'
          + 'data: {"type":"response.output_text.delta","sequence_number":3,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"h","logprobs":[]}\n\n'
          + 'event: response.output_text.delta\n'
          + 'data: {"type":"response.output_text.delta","sequence_number":4,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"i","logprobs":[]}\n\n'
          + 'event: response.output_text.done\n'
          + 'data: {"type":"response.output_text.done","sequence_number":5,"item_id":"msg_1","output_index":0,"content_index":0,"text":"hi","logprobs":[]}\n\n'
          + 'event: response.content_part.done\n'
          + 'data: {"type":"response.content_part.done","sequence_number":6,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hi","annotations":[]}}\n\n'
          + 'event: response.output_item.done\n'
          + 'data: {"type":"response.output_item.done","sequence_number":7,"output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}}\n\n'
          + 'event: response.completed\n'
          + 'data: {"type":"response.completed","sequence_number":8,"response":{"id":"resp_1","object":"response","model":"gpt-5.5","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}\n\n'
          + 'data: [DONE]\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    const response = await provider.handleRequest({
      requestId: 'req-stream-required',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hello',
        stream: false,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const upstreamBody = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as Record<string, unknown>;
    expect(upstreamBody.stream).toBe(true);
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    expect(body.id).toBe('resp_1');
    expect(body.output).toEqual([{
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hi', annotations: [] }],
    }]);
    expect(body.output_text).toBeUndefined();
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('does not stream callbacks when forced streaming serves a non-stream request', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event: response.completed\n'
          + 'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"gpt-5.5","status":"completed","output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}],"output_text":"hi","usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}\n\n'
          + 'data: [DONE]\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });
    const callbacks = {
      onResponseStart: vi.fn(),
      onResponseChunk: vi.fn(),
    };

    const response = await provider.handleRequestStream!({
      requestId: 'req-forced-stream-callbacks',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hello',
        stream: false,
      })),
    }, callbacks);

    expect(callbacks.onResponseStart).not.toHaveBeenCalled();
    expect(callbacks.onResponseChunk).not.toHaveBeenCalled();
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    expect(body.output_text).toBe('hi');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('collapses SSE for transformed non-stream callers when stream is already true', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event: response.completed\n'
          + 'data: {"type":"response.completed","response":{"id":"resp_2","object":"response","model":"gpt-5.5","status":"completed","output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hello","annotations":[]}]}],"output_text":"hello","usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    const response = await provider.handleRequest({
      requestId: 'req-transformed-non-stream',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
        'x-antseed-client-stream-requested': 'false',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hello',
        stream: true,
      })),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const upstreamHeaders = init.headers as Record<string, string>;
    const upstreamBody = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as Record<string, unknown>;
    expect(upstreamBody.stream).toBe(true);
    expect(upstreamHeaders['x-antseed-client-stream-requested']).toBeUndefined();
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    expect(body.id).toBe('resp_2');
    expect(body.output_text).toBe('hello');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('collapses a Responses SSE that hit max_output_tokens into JSON for non-stream callers', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event: response.output_item.done\n'
          + 'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"incomplete","content":[{"type":"output_text","text":"1\\n2\\n3","annotations":[]}]}}\n\n'
          + 'event: response.incomplete\n'
          + 'data: {"type":"response.incomplete","response":{"id":"resp_3","object":"response","model":"gpt-5.5","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[],"usage":{"input_tokens":3,"output_tokens":16,"total_tokens":19}}}\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    const response = await provider.handleRequest({
      requestId: 'req-incomplete-stream',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'count',
        max_output_tokens: 16,
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    expect(body.id).toBe('resp_3');
    expect(body.status).toBe('incomplete');
    expect(body.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    expect(body.usage).toEqual({ input_tokens: 3, output_tokens: 16, total_tokens: 19 });
    expect(body.output).toEqual([
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'incomplete',
        content: [{ type: 'output_text', text: '1\n2\n3', annotations: [] }],
      },
    ]);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('collapses a Responses SSE whose fields have no space after the colon', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    // The SSE format makes the space after a field's colon optional.
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event:response.output_item.done\r'
          + 'data:{"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}}\r\r'
          + 'event:response.completed\r'
          + 'data:{"type":"response.completed","response":{"id":"resp_4","object":"response","model":"gpt-5.5","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}\r\r',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    const response = await provider.handleRequest({
      requestId: 'req-no-space-stream',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hi',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    expect(body.id).toBe('resp_4');
    expect(body.status).toBe('completed');
    expect(body.output).toEqual([
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hi', annotations: [] }],
      },
    ]);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('collapses failed Responses SSE into a JSON error for non-stream callers', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        'event: response.failed\n'
          + 'data: {"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"type":"server_error","message":"backend failed"}}}\n\n'
          + 'data: [DONE]\n\n',
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    const response = await provider.handleRequest({
      requestId: 'req-failed-stream',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(502);
    expect(response.headers['content-type']).toBe('application/json');
    const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
    // An OpenAI error object: its code and param are always there, null when the upstream named none.
    expect(body).toEqual({
      error: {
        type: 'server_error',
        code: null,
        param: null,
        message: 'backend failed',
      },
    });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('does not add create-only fields to Responses subresources', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
    });

    await provider.handleRequest({
      requestId: 'req-cancel',
      method: 'POST',
      path: '/v1/responses/resp_1/cancel',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({})),
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/responses\/resp_1\/cancel$/);
    const body = JSON.parse(new TextDecoder().decode((init.body as Uint8Array) ?? new Uint8Array(0))) as Record<string, unknown>;
    expect(body).toEqual({});
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('retries transient upstream failures', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'content-type': 'text/plain' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
      if (typeof fn === 'function') fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const response = await provider.handleRequest({
      requestId: 'req-1',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('refreshes tokens and persists auth.json when expired', async () => {
    const expiredToken = makeJwt({
      exp: Math.floor((Date.now() - 60_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const freshToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-new',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: expiredToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        access_token: freshToken,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const refreshed = await refreshAuthContext(authFile);

    expect(refreshed.accountId).toBe('acct-new');
    expect(refreshed.refreshToken).toBe('refresh-2');
    const saved = readAuthFile(authFile);
    expect((saved.tokens as Record<string, unknown>).access_token).toBe(freshToken);
    expect((saved.tokens as Record<string, unknown>).refresh_token).toBe('refresh-2');
    expect(saved.last_refresh).toEqual(expect.any(String));
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('preserves existing non-token fields when refreshing auth.json', async () => {
    const expiredToken = makeJwt({
      exp: Math.floor((Date.now() - 60_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const freshToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-new',
      },
    });
    const authFile = writeAuthFile({
      OPENAI_API_KEY: 'legacy',
      tokens: {
        access_token: expiredToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        access_token: freshToken,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await refreshAuthContext(authFile);

    const saved = readAuthFile(authFile);
    expect(saved.OPENAI_API_KEY).toBe('legacy');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('times out token refresh requests', async () => {
    const expiredToken = makeJwt({
      exp: Math.floor((Date.now() - 60_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: expiredToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort('timeout'));
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      throw new Error('expected aborted signal');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(refreshAuthContext(authFile)).rejects.toThrow('timed out');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('refreshes before request when access token is expired', async () => {
    const expiredToken = makeJwt({
      exp: Math.floor((Date.now() - 60_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const freshToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-new',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: expiredToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: freshToken,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const response = await provider.handleRequest({
      requestId: 'req-expired',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://auth.openai.com/oauth/token');
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).headers as Record<string, string>).toMatchObject({
      'chatgpt-account-id': 'acct-new',
    });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('refreshes and retries once on 401', async () => {
    const currentToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const freshToken = makeJwt({
      exp: Math.floor((Date.now() + 7200_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-new',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: currentToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unauthorized', {
        status: 401,
        headers: { 'content-type': 'text/plain' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: freshToken,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const response = await provider.handleRequest({
      requestId: 'req-401',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://auth.openai.com/oauth/token');
    expect(((fetchMock.mock.calls[2]?.[1] as RequestInit).headers as Record<string, string>)['chatgpt-account-id']).toBe('acct-new');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('retries transient failures that happen after a 401 refresh', async () => {
    const currentToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-old',
      },
    });
    const freshToken = makeJwt({
      exp: Math.floor((Date.now() + 7200_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-new',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: currentToken,
        refresh_token: 'refresh-1',
        account_id: 'acct-old',
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unauthorized', {
        status: 401,
        headers: { 'content-type': 'text/plain' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: freshToken,
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response('temporary failure', {
        status: 503,
        headers: { 'content-type': 'text/plain' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'resp_2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
      if (typeof fn === 'function') fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const response = await provider.handleRequest({
      requestId: 'req-401-transient',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    expect(response.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('caches auth context between non-refreshing requests', async () => {
    const initialToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-initial',
      },
    });
    const changedToken = makeJwt({
      exp: Math.floor((Date.now() + 3600_000) / 1000),
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-changed',
      },
    });
    const authFile = writeAuthFile({
      tokens: {
        access_token: initialToken,
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'resp_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'resp_2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    await provider.handleRequest({
      requestId: 'req-cache-1',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });

    writeFileSync(authFile, JSON.stringify({
      tokens: {
        access_token: changedToken,
      },
    }), 'utf8');

    await provider.handleRequest({
      requestId: 'req-cache-2',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello again',
        stream: false,
      })),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(((fetchMock.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>)['chatgpt-account-id']).toBe('acct-initial');
    expect(((fetchMock.mock.calls[1]?.[1] as RequestInit).headers as Record<string, string>)['chatgpt-account-id']).toBe('acct-initial');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('streams SSE responses through callbacks and reconstructs the full body', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"id":"resp_1"}\n\n'));
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const starts: Array<{ statusCode: number }> = [];
    const chunks: SerializedChunk[] = [];
    const response = await provider.handleRequestStream(
      {
        requestId: 'req-stream',
        method: 'POST',
        path: '/v1/responses',
        headers: {
          'content-type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'gpt-5-codex',
          input: 'hello',
          stream: true,
        })),
      },
      {
        onResponseStart: (start) => starts.push({ statusCode: start.statusCode }),
        onResponseChunk: (chunk) => chunks.push({
          done: chunk.done,
          text: new TextDecoder().decode(chunk.data),
        }),
      },
    );

    expect(starts).toEqual([{ statusCode: 200 }]);
    expect(chunks.some((chunk) => chunk.text.includes('response.created'))).toBe(true);
    expect(chunks.at(-1)?.done).toBe(true);
    expect(new TextDecoder().decode(response.body)).toContain('[DONE]');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('does not emit SSE callbacks for retryable attempts', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    const retryStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"id":"resp_retry"}\n\n'));
        controller.close();
      },
    });
    const successStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"id":"resp_final"}\n\n'));
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(retryStream, {
        status: 503,
        headers: { 'content-type': 'text/event-stream' },
      }))
      .mockResolvedValueOnce(new Response(successStream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
      if (typeof fn === 'function') fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const starts: Array<{ statusCode: number }> = [];
    const chunks: SerializedChunk[] = [];
    const response = await provider.handleRequestStream(
      {
        requestId: 'req-stream-retry',
        method: 'POST',
        path: '/v1/responses',
        headers: {
          'content-type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'gpt-5-codex',
          input: 'hello',
          stream: true,
        })),
      },
      {
        onResponseStart: (start) => starts.push({ statusCode: start.statusCode }),
        onResponseChunk: (chunk) => chunks.push({
          done: chunk.done,
          text: new TextDecoder().decode(chunk.data),
        }),
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(starts).toEqual([{ statusCode: 200 }]);
    expect(chunks.some((chunk) => chunk.text.includes('resp_retry'))).toBe(false);
    expect(chunks.some((chunk) => chunk.text.includes('resp_final'))).toBe(true);
    expect(new TextDecoder().decode(response.body)).toContain('resp_final');
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  it('returns a 502 after upstream timeout retries are exhausted', async () => {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({}),
        account_id: 'acct-file',
      },
    });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort('timeout'));
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
      if (typeof fn === 'function') fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        if (!signal) {
          reject(new Error('missing signal'));
          return;
        }
        if (signal.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        const onAbort = () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex',
    });

    const pendingResponse = provider.handleRequest({
      requestId: 'req-timeout',
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5-codex',
        input: 'hello',
        stream: false,
      })),
    });
    const response = await pendingResponse;

    expect(response.statusCode).toBe(502);
    expect(new TextDecoder().decode(response.body)).toContain('timed out');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    rmSync(dirname(authFile), { recursive: true, force: true });
  });
});

interface SerializedChunk {
  done: boolean;
  text: string;
}
