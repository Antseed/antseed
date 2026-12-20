import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { transformResponse, transformResponseWithOutcome } from '@antseed/api-adapter';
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

  async function upstreamUserAgent(userAgent: string): Promise<string | null> {
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-jwt' } }) } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'resp_1' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-5-codex' });
    try {
      await provider.handleRequest({
        requestId: 'req-ua',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json', 'user-agent': userAgent },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5-codex', input: 'hello', stream: false })),
      });
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      return new Headers(init.headers as Record<string, string>).get('user-agent');
    } finally {
      rmSync(dirname(authFile), { recursive: true, force: true });
    }
  }

  it("sends a Codex buyer's own user agent upstream, since the login is the Codex CLI's", async () => {
    expect(await upstreamUserAgent('codex_cli_rs/0.1.0 (Mac OS 26.0.0; arm64) xterm')).toBe('codex_cli_rs/0.1.0 (Mac OS 26.0.0; arm64) xterm');
  });

  it('drops the user agent of a buyer that is not Codex', async () => {
    expect(await upstreamUserAgent('Python-urllib/3.12')).toBeNull();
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

  it('names the upstream session only from the client\'s session header or prompt cache key, never one of its own', async () => {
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
    const send = async (headers: Record<string, string>, body: Record<string, unknown>) => {
      await provider.handleRequest({
        requestId: 'req-session',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json', ...headers },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', input: 'hello', ...body })),
      });
      const calls = fetchMock.mock.calls;
      const sent = new Headers((calls[calls.length - 1] as [string, RequestInit])[1].headers);
      return { sessionId: sent.get('session_id'), clientSessionId: sent.get('session-id') };
    };

    expect(await send({}, { prompt_cache_key: 'conv-1' })).toEqual({ sessionId: 'conv-1', clientSessionId: null });
    expect(await send({ session_id: 'client-session' }, { prompt_cache_key: 'conv-1' }))
      .toEqual({ sessionId: 'client-session', clientSessionId: null });
    // The client's own session header, in Codex's hyphenated form, wins over the body key.
    expect(await send({ 'session-id': 'codex-session' }, {})).toEqual({ sessionId: null, clientSessionId: 'codex-session' });
    expect(await send({ 'session-id': 'codex-session' }, { prompt_cache_key: 'conv-1' }))
      .toEqual({ sessionId: null, clientSessionId: 'codex-session' });
    // A blank session header counts as none.
    expect(await send({ session_id: '  ' }, { prompt_cache_key: 'conv-1' })).toEqual({ sessionId: 'conv-1', clientSessionId: null });
    expect(await send({ 'session-id': ' ' }, { prompt_cache_key: 'conv-1' })).toEqual({ sessionId: 'conv-1', clientSessionId: null });
    // Without a session header or a key the request goes without a session, as it would to the backend directly,
    // however long its prompt and whoever the buyer is.
    const systemPrompt = 'You are a terse inventory assistant. '.repeat(40);
    const turn1 = [{ role: 'user', content: 'Which aisle holds the drums?' }];
    expect(await send({ 'x-antseed-buyer-peer-id': '<peerId>' }, { instructions: systemPrompt, input: turn1 }))
      .toEqual({ sessionId: null, clientSessionId: null });
    expect(await send({}, { input: turn1 })).toEqual({ sessionId: null, clientSessionId: null });
    expect(await send({}, { prompt_cache_key: '  ' })).toEqual({ sessionId: null, clientSessionId: null });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  describe('shapes input the way the backend takes it', () => {
    const user = { role: 'user', content: [{ type: 'input_text', text: 'hi' }] };
    const system = { role: 'system', content: 'Be brief.' };
    const developer = { role: 'developer', content: [{ type: 'input_text', text: 'Be brief.' }] };
    const session = { prompt_cache_key: 'conv-1' };

    type InputCase = { name: string; request: Record<string, unknown>; headers?: Record<string, string>; sentInstructions?: string; sentInput: unknown };
    const cases: InputCase[] = [
      // On gpt-6.2 the backend leaves `instructions` out of the cached prompt; a leading developer message is cached.
      { name: 'instructions open the input as a developer message', request: { ...session, instructions: 'Be brief.', input: [user] }, sentInput: [developer, user] },
      { name: 'a client session header counts as a session', request: { instructions: 'Be brief.', input: [user] }, headers: { 'session-id': 'conv-1' }, sentInput: [developer, user] },
      // The backend refuses a string input, with or without instructions.
      { name: 'a string input becomes a user message after the instructions', request: { ...session, instructions: 'Be brief.', input: 'hi' }, sentInput: [developer, { role: 'user', content: 'hi' }] },
      { name: 'a string input without instructions becomes a user message', request: { input: 'hi' }, sentInput: [{ role: 'user', content: 'hi' }] },
      { name: 'instructions alone become the only input message', request: { ...session, instructions: 'Be brief.' }, sentInput: [developer] },
      { name: 'a system message stays where the client put it', request: { ...session, input: [system, user] }, sentInput: [system, user] },
      { name: 'a developer message stays where the client put it', request: { ...session, input: [developer, user] }, sentInput: [developer, user] },
      { name: 'a null previous response id chains nothing', request: { ...session, store: false, previous_response_id: null, instructions: 'Be brief.', input: [user] }, sentInput: [developer, user] },
      // Kept as sent: no session (nothing to cache), empty instructions, an input that is not a list, and stored or
      // chained responses, which keep their instructions to their own turn as the Responses API does.
      { name: 'a request without a session keeps its instructions', request: { instructions: 'Be brief.', input: [user] }, sentInstructions: 'Be brief.', sentInput: [user] },
      { name: 'empty instructions stay as sent', request: { ...session, instructions: '', input: [user] }, sentInstructions: '', sentInput: [user] },
      { name: 'an input that is not a list keeps its instructions', request: { ...session, instructions: 'Be brief.', input: user }, sentInstructions: 'Be brief.', sentInput: user },
      { name: 'a stored response keeps its instructions', request: { ...session, instructions: 'Be brief.', input: [user], store: true }, sentInstructions: 'Be brief.', sentInput: [user] },
      { name: 'a chained response keeps its instructions', request: { ...session, instructions: 'Be brief.', input: [user], previous_response_id: 'resp_1' }, sentInstructions: 'Be brief.', sentInput: [user] },
      { name: 'a conversation turn keeps its instructions', request: { ...session, instructions: 'Be brief.', input: [user], conversation: 'conv_1' }, sentInstructions: 'Be brief.', sentInput: [user] },
    ];

    it.each(cases)('$name', async ({ request, headers = {}, sentInstructions, sentInput }) => {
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
      await provider.handleRequest({
        requestId: 'req-input-shape',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json', ...headers },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', ...request })),
      });
      const sent = JSON.parse(new TextDecoder().decode(
        (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as Uint8Array,
      )) as Record<string, unknown>;

      expect(sent.instructions).toBe(sentInstructions);
      expect(sent.input).toEqual(sentInput);
      rmSync(dirname(authFile), { recursive: true, force: true });
    });
  });

  describe('echoes the instructions the client sent in the response', () => {
    const created = '{"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","model":"gpt-5.5","status":"in_progress","instructions":null,"output":[]}}';
    const delta = '{"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"hi"}';
    const completed = '{"type":"response.completed","sequence_number":2,"response":{"id":"resp_1","object":"response","model":"gpt-5.5","status":"completed","instructions":null,"output":[{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}],"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}';
    const sse = `event: response.created\ndata: ${created}\n\nevent: response.output_text.delta\ndata: ${delta}\n\nevent: response.completed\ndata: ${completed}\n\ndata: [DONE]\n\n`;
    const responseEvents = (text: string) => text.split('\n\n')
      .map((block) => block.split('\n').find((line) => line.startsWith('data: '))?.slice('data: '.length))
      .filter((data): data is string => data !== undefined && data !== '[DONE]')
      .map((data) => JSON.parse(data) as { response?: { instructions?: unknown } })
      .filter((event) => event.response !== undefined);

    const setup = (body: Uint8Array | ReadableStream<Uint8Array>) => {
      const authFile = writeAuthFile({
        tokens: {
          access_token: makeJwt({}),
          account_id: 'acct-file',
        },
      });
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;
      const provider = plugin.createProvider({
        OPENAI_RESPONSES_AUTH_FILE: authFile,
        ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
      });
      return { provider, cleanup: () => rmSync(dirname(authFile), { recursive: true, force: true }) };
    };
    const request = (stream: boolean, extra: Record<string, unknown> = { prompt_cache_key: 'conv-1' }) => ({
      requestId: 'req-echo',
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json', 'x-antseed-client-stream-requested': String(stream) },
      body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', instructions: 'Be brief.', input: 'hi', stream, ...extra })),
    });

    it('in a buffered answer', async () => {
      const { provider, cleanup } = setup(new TextEncoder().encode(sse));
      const response = await provider.handleRequest(request(false));
      const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
      expect(body.instructions).toBe('Be brief.');
      expect(body.usage).toEqual({ input_tokens: 3, output_tokens: 1, total_tokens: 4 });
      cleanup();
    });

    it('in every streamed response event, however the stream is cut', async () => {
      const bytes = new TextEncoder().encode(sse);
      const cut = [0, 37, 150, 151, bytes.length - 9, bytes.length];
      const { provider, cleanup } = setup(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 1; i < cut.length; i++) controller.enqueue(bytes.slice(cut[i - 1], cut[i]));
          controller.close();
        },
      }));
      const chunks: SerializedChunk[] = [];
      const response = await provider.handleRequestStream!(request(true), {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => chunks.push({ done: chunk.done, text: new TextDecoder().decode(chunk.data) }),
      });
      const streamed = chunks.map((chunk) => chunk.text).join('');
      expect(responseEvents(streamed).map((event) => event.response?.instructions)).toEqual(['Be brief.', 'Be brief.']);
      expect(streamed).toContain('"delta":"hi"');
      expect(streamed).toContain('data: [DONE]');
      expect(chunks.at(-1)?.done).toBe(true);
      expect(responseEvents(new TextDecoder().decode(response.body)).map((event) => event.response?.instructions))
        .toEqual(['Be brief.', 'Be brief.']);
      cleanup();
    });

    it('in events whose JSON spans several data lines, with CR line endings cut across chunks', async () => {
      const [head, tail] = [completed.slice(0, completed.indexOf('"response":')), completed.slice(completed.indexOf('"response":'))];
      const crSse = `event: response.created\rdata: ${created}\r\revent: response.completed\rid: 7\rdata: ${head}\rdata: ${tail}\r\rdata: [DONE]\r\r`;
      const bytes = new TextEncoder().encode(crSse);
      const cut = [0, 20, crSse.indexOf('\r\r') + 1, crSse.indexOf('id: 7') + 3, bytes.length - 1, bytes.length];
      const { provider, cleanup } = setup(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 1; i < cut.length; i++) controller.enqueue(bytes.slice(cut[i - 1], cut[i]));
          controller.close();
        },
      }));
      const chunks: string[] = [];
      await provider.handleRequestStream!(request(true), {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => { chunks.push(new TextDecoder().decode(chunk.data)); },
      });
      const streamed = chunks.join('');
      const events = streamed.split('\r\r').filter((block) => block.length > 0);
      const responses = events
        .map((block) => block.split('\r').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n'))
        .filter((data) => data !== '[DONE]')
        .map((data) => JSON.parse(data) as { response: { instructions: unknown } });
      expect(responses.map((event) => event.response.instructions)).toEqual(['Be brief.', 'Be brief.']);
      // The completed event keeps its other fields and its CR framing.
      expect(events[1]).toMatch(/^event: response\.completed\rid: 7\rdata: \{/);
      expect(streamed.endsWith('data: [DONE]\r\r')).toBe(true);
      cleanup();
    });

    it('waits for the buyer connection to drain before reading on', async () => {
      const events = [created, delta, completed].map((data) => new TextEncoder().encode(`data: ${data}\n\n`));
      let pulled = 0;
      const { provider, cleanup } = setup(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled < events.length) controller.enqueue(events[pulled]!);
          else controller.close();
          pulled++;
        },
      }, { highWaterMark: 0 }));
      let release!: () => void;
      const drained = new Promise<void>((resolve) => { release = resolve; });
      const delivered: string[] = [];
      const done = provider.handleRequestStream!(request(true), {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => {
          delivered.push(new TextDecoder().decode(chunk.data));
          return delivered.length === 1 ? drained : undefined;
        },
      });
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(delivered).toHaveLength(1);
      release();
      await done;
      expect(delivered.length).toBeGreaterThan(1);
      cleanup();
    });

    it('leaves the stream untouched when nothing was moved', async () => {
      const bytes = new TextEncoder().encode(sse);
      const { provider, cleanup } = setup(bytes);
      const chunks: string[] = [];
      await provider.handleRequestStream!(request(true, {}), {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => chunks.push(new TextDecoder().decode(chunk.data)),
      });
      expect(chunks.join('')).toBe(sse);
      cleanup();
    });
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
    expect(body).toEqual({
      error: {
        type: 'server_error',
        message: 'backend failed',
      },
    });
    rmSync(dirname(authFile), { recursive: true, force: true });
  });

  describe('collapses a stream whose terminal event leaves out the output', () => {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const created = event('response.created', { response: { id: 'resp_1', object: 'response', model: 'gpt-5.5', usage: { input_tokens: 3, output_tokens: 0 } } });
    const ended = event('response.completed', { response: { object: 'response', status: 'completed', output: [], usage: { output_tokens: 2 } } });

    const collapse = async (sse: string, { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {}) => {
      const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
      // A fresh Response for each fetch, since the relay retries a 429 or 5xx.
      globalThis.fetch = vi.fn().mockImplementation(async () => new Response(sse, {
        status, headers: { 'content-type': 'text/event-stream', ...headers },
      })) as unknown as typeof fetch;
      const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-5.5' });
      const response = await provider.handleRequest({
        requestId: 'req-collapse',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', instructions: 'Be brief.', input: 'hi', prompt_cache_key: 'conv-1', stream: false })),
      });
      rmSync(dirname(authFile), { recursive: true, force: true });
      return { response, text: new TextDecoder().decode(response.body) };
    };

    it.each([
      ['output_text.done', event('response.output_text.done', { text: 'hi' }), { type: 'output_text', text: 'hi' }],
      ['output_text.delta', event('response.output_text.delta', { delta: 'h' }) + event('response.output_text.delta', { delta: 'i' }), { type: 'output_text', text: 'hi' }],
      ['refusal.done', event('response.refusal.done', { refusal: 'No.' }), { type: 'refusal', refusal: 'No.' }],
      ['content_part.done', event('response.content_part.done', { part: { type: 'output_text', text: 'hi', annotations: [] } }), { type: 'output_text', text: 'hi', annotations: [] }],
    ])('keeping text from %s', async (_name, frames, part) => {
      const { response, text } = await collapse(created + frames + ended);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(text)).toEqual({
        id: 'resp_1', object: 'response', model: 'gpt-5.5', status: 'completed', instructions: 'Be brief.',
        output: [{ type: 'message', content: [part] }],
        usage: { input_tokens: 3, output_tokens: 2 },
      });
      // The buyer's translation finds the same text.
      const chat = transformResponse(response, { from: 'openai-responses', to: 'openai-chat-completions' });
      const { choices } = JSON.parse(new TextDecoder().decode(chat?.body)) as { choices: Array<{ message: { content: string } }> };
      expect(choices[0]?.message.content).toBe(part.text ?? part.refusal);
    });

    it('keeping a call whose arguments only their own events carried', async () => {
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
      const { text } = await collapse(created
        + event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } })
        + event('response.function_call_arguments.delta', { output_index: 0, delta: '{"x":' })
        + event('response.function_call_arguments.done', { output_index: 0, arguments: '{"x":1}' }) + ended);
      expect((JSON.parse(text) as { output: unknown }).output).toEqual([{ ...item, arguments: '{"x":1}' }]);
    });

    it('rejecting a call the stream left open without any arguments, but keeping a closed one or explicit {}', async () => {
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
      const added = (args: object) => event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...args } });
      for (const opened of [added({ arguments: '' }), added({}), added({ arguments: ' ' })]) {
        const { response, text } = await collapse(created + opened + ended);
        expect(response.statusCode).toBe(502);
        expect(JSON.parse(text)).toEqual({ error: { type: 'api_error', message: 'The upstream ended a tool call without finishing its arguments' } });
      }
      for (const finished of [
        added({ arguments: '' }) + event('response.output_item.done', { output_index: 0, item: { ...item, arguments: '', status: 'completed' } }),
        added({ arguments: '' }) + event('response.function_call_arguments.delta', { output_index: 0, delta: '{}' }),
      ]) {
        const { response, text } = await collapse(created + finished + ended);
        expect(response.statusCode).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ output: [{ ...item }] });
      }
    });

    it('reporting an error event or a cancelled response with its details and the status a JSON reply would have', async () => {
      const error = { type: 'invalid_request_error', code: 'context_length_exceeded', param: 'input', message: 'too long' };
      const rateLimit = { type: 'requests', code: 'rate_limit_exceeded', message: 'slow down' };
      const serverError = { type: 'server_error', message: 'backend failed' };
      for (const [frames, expected, status] of [
        [event('error', { error }), error, 400],
        [event('error', { error: rateLimit }), rateLimit, 429],
        [event('response.failed', { response: { status: 'failed', error: serverError } }), serverError, 502],
        ['event: error\ndata: upstream read failed\n\n', { type: 'error', message: 'upstream read failed' }, 502],
        [event('response.failed', { message: 'backend failed' }), { type: 'api_error', message: 'backend failed' }, 502],
        [event('response.cancelled', { response: { status: 'cancelled', error: null } }), { type: 'api_error', message: 'The response was cancelled' }, 502],
        [event('response.cancelled', { response: { status: 'cancelled', error: { message: ' ' } } }), { type: 'api_error', message: 'The response was cancelled' }, 502],
      ] as const) {
        const { response, text } = await collapse(created + frames);
        expect(response.statusCode).toBe(status);
        expect(response.headers['content-type']).toBe('application/json');
        expect(JSON.parse(text)).toEqual({ error: expected });
      }
    });

    it('reporting an upstream failure that follows contradictory tool arguments with its own status and details, and 502 on EOF', async () => {
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
      const rateLimit = { type: 'requests', code: 'rate_limit_exceeded', message: 'slow down' };
      const conflictPrefix = created
        + event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } })
        + event('response.function_call_arguments.delta', { output_index: 0, delta: '{"a":' })
        + event('response.function_call_arguments.done', { output_index: 0, arguments: '{"b":2}' });
      const failed = event('response.failed', { response: { status: 'failed', error: rateLimit } });
      for (const tail of [failed, failed.slice(0, -2)]) {
        const { response, text } = await collapse(conflictPrefix + tail);
        expect(response.statusCode).toBe(429);
        expect(response.headers['content-type']).toBe('application/json');
        expect(JSON.parse(text)).toEqual({ error: rateLimit });
      }
      // Without an explicit upstream failure, EOF still surfaces the synthetic contradiction as 502.
      const eof = await collapse(conflictPrefix);
      expect(eof.response.statusCode).toBe(502);
      expect(eof.response.headers['content-type']).toBe('application/json');
      expect(JSON.parse(eof.text).error.message).toMatch(/contradict/);
    });

    it('returning a job the stream left queued or in progress as its JSON Response, with its ID', async () => {
      const queued = event('response.queued', { response: { id: 'resp_1', object: 'response', status: 'queued', background: true } });
      const inProgress = event('response.created', { response: { id: 'resp_1', object: 'response', status: 'in_progress', background: true } });
      for (const [sse, status] of [[queued, 'queued'], [inProgress, 'in_progress']] as const) {
        // A last event cut before its blank line counts too.
        for (const cut of [sse, sse.trimEnd(), sse.slice(0, -1)]) {
          const { response, text } = await collapse(cut);
          expect(response.statusCode).toBe(200);
          expect(response.headers['content-type']).toBe('application/json');
          expect(JSON.parse(text)).toEqual({
            id: 'resp_1', object: 'response', status, background: true, output: [], instructions: 'Be brief.',
          });
          // A translated client still gets no second dispatch: the buyer reads the accepted job.
          const translated = transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' });
          expect(translated?.response.statusCode).toBe(502);
          expect(translated?.acceptedJob).toBe(true);
        }
      }
      // A later event cut mid-JSON at EOF leaves the queued job standing.
      const cutLater = await collapse(`${queued}event: response.in_progress\ndata: {"type":`);
      expect(JSON.parse(cutLater.text)).toMatchObject({ id: 'resp_1', status: 'queued' });
      // A foreground answer cut short, or an event with broken JSON, stays as sent, with no accepted job.
      for (const cut of [created.trimEnd(), queued.slice(0, -6)]) {
        const { response, text } = await collapse(cut);
        expect(text).toBe(cut);
        const translated = transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' });
        expect(translated?.acceptedJob).toBeUndefined();
      }
    });

    it('reading a terminal event that carries the output, or only its text, without a response object', async () => {
      const output = [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }];
      for (const type of ['response.completed', 'response.incomplete']) {
        const { response, text } = await collapse(created + event(type, { output }));
        expect(response.statusCode).toBe(200);
        expect(response.headers['content-type']).toBe('application/json');
        expect(JSON.parse(text)).toMatchObject({ output });
        const flat = await collapse(created + event(type, { output_text: 'only text' }));
        expect(JSON.parse(flat.text)).toMatchObject({ id: 'resp_1', output_text: 'only text', output: [{ type: 'message', content: [{ type: 'output_text', text: 'only text' }] }] });
        const chat = transformResponse(flat.response, { from: 'openai-responses', to: 'openai-chat-completions' });
        expect(JSON.parse(new TextDecoder().decode(chat?.body)).choices[0].message.content).toBe('only text');
      }
    });

    it('skipping empty heartbeat data before the terminal event', async () => {
      for (const heartbeat of ['data:\n\n', 'data:   \n\n']) {
        const { response, text } = await collapse(created + heartbeat + event('response.output_text.delta', { delta: 'hi' }) + ended);
        expect(response.statusCode).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] });
      }
    });

    it('keeping the code of a flat response.failed, mapped to a request error for native and translated clients', async () => {
      const { response, text } = await collapse(event('response.failed', { code: 'context_length_exceeded', message: 'too long' }));
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(text)).toEqual({ error: { type: 'api_error', code: 'context_length_exceeded', message: 'too long' } });
      expect(transformResponse(response, { from: 'openai-responses', to: 'openai-chat-completions' })?.statusCode).toBe(400);
    });

    const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });
    const terminal = (type: string, output: unknown[]) => event(type, {
      response: type === 'response.incomplete'
        ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output }
        : { status: 'completed', output },
    });
    const outputOf = (text: string) => (JSON.parse(text) as { output: unknown }).output;

    it('taking corrected text from the terminal output or an item snapshot over the streamed text', async () => {
      const delta = event('response.output_text.delta', { output_index: 0, delta: 'Meet on Monday' });
      for (const type of ['response.completed', 'response.incomplete']) {
        for (const text of ['Meet on Tuesday', 'Meet']) {
          const { response, text: body } = await collapse(created + delta + terminal(type, [message(text)]));
          expect(response.statusCode).toBe(200);
          expect(outputOf(body)).toEqual([message(text)]);
        }
        const item = event('response.output_item.done', { output_index: 0, item: message('Meet on Tuesday') });
        expect(outputOf((await collapse(created + delta + item + terminal(type, []))).text)).toEqual([message('Meet on Tuesday')]);
      }
    });

    it('leaving out a streamed call a non-empty completed output omits unless the stream closed it whole', async () => {
      const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
      const added = (item: object) => event('response.output_item.added', { output_index: 0, item: { ...call, arguments: '', ...item } });
      const args = (delta: string) => event('response.function_call_arguments.delta', { output_index: 0, delta });
      const argsDone = event('response.function_call_arguments.done', { output_index: 0, arguments: '{"x":1}' });
      const closed = (item: object) => event('response.output_item.done', { output_index: 0, item: { ...call, ...item } });
      for (const stream of [
        added({ status: 'in_progress' }) + args('{"x":1}'),
        added({}) + args('{"x":1}'),
        added({ status: 'in_progress' }) + args('{"x":1}') + argsDone,
        added({}) + args('{"x":') + closed({}),
        added({}) + args('{"x":') + closed({ arguments: '' }),
      ]) {
        const { response, text } = await collapse(created + stream + terminal('response.completed', [message('done')]));
        expect(response.statusCode).toBe(200);
        expect(outputOf(text)).toEqual([message('done')]);
        const chat = transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' });
        expect(chat?.response.statusCode).toBe(200);
        expect(JSON.parse(new TextDecoder().decode(chat?.response.body)).choices[0]).toMatchObject({ message: { content: 'done' }, finish_reason: 'stop' });
      }
      // Arguments pieced together from the stream that make no whole object are no answer, for a native client too,
      // whether the terminal output is empty or repeats an empty shell of the call.
      for (const output of [[], [{ ...call, arguments: '' }]]) {
        const { response, text } = await collapse(created + added({}) + args('{"x":') + closed({ arguments: '' }) + terminal('response.completed', output));
        expect(response.statusCode).toBe(502);
        expect(JSON.parse(text)).toEqual({ error: { type: 'api_error', message: 'The upstream returned invalid tool arguments' } });
      }
      // Arguments the terminal output states are the upstream's own: a native client gets them as sent, a translated one a 502.
      const stated = { ...call, arguments: '{"x":' };
      const { response, text } = await collapse(created + added({}) + args('{"x":') + terminal('response.completed', [stated]));
      expect(response.statusCode).toBe(200);
      expect(outputOf(text)).toEqual([stated]);
      expect(transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' })?.response.statusCode).toBe(502);
    });

    it('leaving out an item other than a message or call that a completed stream never closed', async () => {
      const custom = event('response.output_item.added', {
        output_index: 0, item: { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'apply_patch', input: '', status: 'in_progress' },
      });
      expect(outputOf((await collapse(created + custom + ended)).text)).toEqual([]);
      const done = event('response.output_item.done', { output_index: 1, item: message('done') });
      expect(outputOf((await collapse(created + custom + done + ended)).text)).toEqual([message('done')]);
    });

    it('taking a renamed terminal message at the same position as the streamed one, without repeating it', async () => {
      const delta = event('response.output_text.delta', { output_index: 0, item_id: 'msg_a', delta: 'Meet on Monday' });
      const { text } = await collapse(created + delta + terminal('response.completed', [{ id: 'msg_b', ...message('Meet on Tuesday') }]));
      expect(outputOf(text)).toEqual([{ id: 'msg_b', ...message('Meet on Tuesday') }]);
    });

    it('matching streamed text without an item_id to the terminal message that repeats it', async () => {
      const { text } = await collapse(created + event('response.output_text.delta', { output_index: 1, delta: 'ok' })
        + terminal('response.completed', [message('ok')]));
      expect(outputOf(text)).toEqual([message('ok')]);
    });

    it('ignoring a leading colonless id or unknown field, with LF and CRLF', async () => {
      for (const field of ['id\n', 'vendor-extension: ignored\n']) {
        for (const crlf of [false, true]) {
          const sse = field + created + terminal('response.completed', [message('done')]);
          const { response, text } = await collapse(crlf ? sse.replaceAll('\n', '\r\n') : sse);
          expect(response.headers['content-type']).toBe('application/json');
          expect(JSON.parse(text)).toMatchObject({ id: 'resp_1', status: 'completed', output: [message('done')] });
        }
      }
    });

    it('skipping a keepalive named as no Responses event, but never broken data of a Responses event', async () => {
      const ping = 'event: ping\ndata: keepalive\n\n';
      const delta = (text: string) => event('response.output_text.delta', { output_index: 0, delta: text });
      for (const sse of [created + ping + delta('do') + delta('ne') + ended, created + delta('do') + ping + delta('ne') + ping + ended]) {
        const { response, text } = await collapse(sse);
        expect(response.headers['content-type']).toBe('application/json');
        expect(outputOf(text)).toEqual([message('done')]);
      }
      const broken = created + delta('do') + 'event: response.output_text.delta\ndata: broken\n\n' + delta('ne') + ended;
      expect((await collapse(broken)).text).toBe(broken);
    });

    it('keeping an explicit upstream error status, and its Retry-After, over what its stream error says', async () => {
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
        if (typeof fn === 'function') fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
      const plain = await collapse('event: error\ndata: slow down\n\n', { status: 429, headers: { 'retry-after': '7' } });
      expect(plain.response.statusCode).toBe(429);
      expect(plain.response.headers['retry-after']).toBe('7');
      expect(plain.response.headers['content-type']).toBe('application/json');
      expect(JSON.parse(plain.text)).toMatchObject({ error: { message: 'slow down' } });
      for (const [status, error] of [
        [503, { code: 'rate_limit_exceeded', message: 'busy' }],
        [429, { code: 'context_length_exceeded', message: 'too long' }],
        [400, { type: 'server_error', message: 'bad' }],
      ] as const) {
        const { response, text } = await collapse(event('error', { error }), { status });
        expect(response.statusCode).toBe(status);
        expect(JSON.parse(text)).toMatchObject({ error });
      }
      // A Response that is no error keeps its status too, and gets its instructions back.
      const answer = await collapse(created + ended, { status: 503 });
      expect(answer.response.statusCode).toBe(503);
      expect(JSON.parse(answer.text)).toMatchObject({ id: 'resp_1', status: 'completed', instructions: 'Be brief.' });
    });

    it('keeping the outer message of a stream error whose nested error has none', async () => {
      const nested = { code: 'context_length_exceeded' };
      for (const frames of [
        event('error', { message: 'Input is too long', error: nested }),
        event('response.failed', { message: 'Input is too long', error: nested }),
        event('response.failed', { message: 'Input is too long', response: { error: nested } }),
        event('response.failed', { message: 'Input is too long', response: { error: { ...nested, message: ' ' } } }),
      ]) {
        const { response, text } = await collapse(created + frames);
        expect(response.statusCode).toBe(400);
        expect(JSON.parse(text).error).toMatchObject({ code: 'context_length_exceeded', message: 'Input is too long' });
      }
      const own = await collapse(created + event('response.failed', { message: 'outer', response: { error: { ...nested, message: 'inner' } } }));
      expect(JSON.parse(own.text).error.message).toBe('inner');
    });

    it('keeping the outer message of a stream error whose error is a blank string, but never replacing a written one', async () => {
      for (const type of ['error', 'response.failed', 'response.cancelled']) {
        for (const error of ['', ' ']) {
          const { text } = await collapse(created + event(type, { message: 'Input is too long', error }));
          expect(JSON.parse(text).error.message).toBe('Input is too long');
        }
      }
      const own = await collapse(created + event('error', { message: 'outer', error: 'inner' }));
      expect(JSON.parse(own.text).error.message).toBe('inner');
    });

    it('never returning the stale job a queued stream left before broken data, but the failure that follows it', async () => {
      const queued = event('response.queued', { response: { id: 'resp_1', object: 'response', status: 'queued', background: true } });
      const broken = 'event: response.output_text.delta\ndata: broken\n\n';
      const failed = event('response.failed', { response: { id: 'resp_1', status: 'failed', error: { message: 'failed' } } });
      const reported = await collapse(queued + broken + failed);
      expect(reported.response.statusCode).toBe(502);
      expect(JSON.parse(reported.text)).toEqual({ error: { type: 'api_error', message: 'failed' } });
      const unread = await collapse(queued + broken);
      expect(unread.text).toBe(queued + broken);
      for (const { response } of [reported, unread]) {
        const translated = transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' });
        expect(translated?.response.statusCode).toBe(502);
        expect(translated?.acceptedJob).toBeUndefined();
      }
    });

    it('returning, after broken data, a self-contained terminal response as JSON and leaving an incomplete one as SSE', async () => {
      const broken = 'event: response.output_text.delta\ndata: broken\n\n';
      const stale = event('response.output_text.delta', { output_index: 0, delta: 'stale' });
      const recovered = await collapse(created + stale + broken + terminal('response.completed', [message('Final')]));
      expect(recovered.response.statusCode).toBe(200);
      expect(recovered.response.headers['content-type']).toBe('application/json');
      expect(outputOf(recovered.text)).toEqual([message('Final')]);

      const unrecoveredSse = created + stale + broken + ended;
      const unrecovered = await collapse(unrecoveredSse);
      expect(unrecovered.response.statusCode).toBe(200);
      expect(unrecovered.response.headers['content-type']).toContain('text/event-stream');
      expect(unrecovered.text).toBe(unrecoveredSse);
    });

    it('leaving out a closed function or custom tool call the terminal [message] omits, but keeping one beside flat text', async () => {
      const calls = [
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"x":1}', status: 'completed' },
        { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch', status: 'completed' },
      ];
      for (const item of calls) {
        const closed = event('response.output_item.done', { output_index: 0, item });
        const { response, text } = await collapse(created + closed + terminal('response.completed', [message('done')]));
        expect(response.statusCode).toBe(200);
        expect(outputOf(text)).toEqual([message('done')]);
        const flat = await collapse(created + closed + event('response.completed', { response: { status: 'completed', output: [], output_text: 'done' } }));
        expect(outputOf(flat.text)).toEqual([item, message('done')]);
      }
    });

    it('keeping a terminal content part it does not assemble at its place', async () => {
      const custom = (n: number) => ({ type: 'x_relay_part', data: `kept ${n}` });
      const textPart = { type: 'output_text', text: 'answer', annotations: [{ type: 'url_citation', url: 'https://example.com' }] };
      const delta = (content_index: number, value: string) => event('response.output_text.delta', { output_index: 0, content_index, delta: value });
      const contentOf = async (sse: string) => (outputOf((await collapse(created + sse)).text) as Array<{ content: unknown }>)[0]?.content;
      const whole = (content: unknown[]) => terminal('response.completed', [{ type: 'message', content }]);
      expect(await contentOf(delta(1, 'ans') + whole([custom(0), textPart, custom(2)]))).toEqual([custom(0), textPart, custom(2)]);
      expect(await contentOf(delta(1, 'hi') + whole([custom(0)]))).toEqual([custom(0), { type: 'output_text', text: 'hi' }]);
      expect(await contentOf(delta(0, 'draft') + whole([custom(0)]))).toEqual([custom(0)]);
      // An empty terminal text part keeps its citations over earlier empty streamed annotations.
      const annotated = { type: 'output_text', text: '', annotations: textPart.annotations };
      const earlierEmpty = event('response.content_part.done', { output_index: 0, content_index: 0, part: { type: 'output_text', text: 'answer', annotations: [] } });
      expect(await contentOf(earlierEmpty + whole([annotated, custom(1)]))).toEqual([textPart, custom(1)]);
    });

    const chatOf = (response: { statusCode: number; headers: Record<string, string>; body: Uint8Array }) => {
      const translated = transformResponseWithOutcome(response, { from: 'openai-responses', to: 'openai-chat-completions' });
      return { status: translated?.response.statusCode, noAnswer: translated?.noAnswer, text: new TextDecoder().decode(translated?.response.body) };
    };

    it('exposing reconciled terminal messages and complete flat output_text after partial multi-part deltas as JSON', async () => {
      const delta = (output_index: number, value: string, content_index = 0) => event('response.output_text.delta', { output_index, content_index, delta: value });
      const { response, text: body } = await collapse(created + delta(0, 'First. ') + delta(1, 'Second.') + terminal('response.completed', [message('First. Second.')]));
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/json');
      expect(outputOf(body)).toEqual([message('First. Second.')]);
      expect(JSON.parse(chatOf(response).text).choices[0].message.content).toBe('First. Second.');

      const flatCompleted = event('response.completed', { response: { status: 'completed', output: [], output_text: 'First. Second.' } });
      const multipart = await collapse(created + delta(0, 'First. ', 0) + delta(0, 'Sec', 1) + flatCompleted);
      expect(multipart.response.statusCode).toBe(200);
      expect(multipart.response.headers['content-type']).toBe('application/json');
      expect(outputOf(multipart.text)).toEqual([message('First. Second.')]);
      expect(JSON.parse(chatOf(multipart.response).text).choices[0].message.content).toBe('First. Second.');

      // Terminal output order is preserved when a matched item streamed earlier at index 0.
      const itemA = { id: 'msg_a', ...message('First') };
      const itemB = { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'lookup', arguments: '{"x":1}', status: 'completed' };
      const reordered = await collapse(
        created
        + event('response.output_item.done', { output_index: 0, item: itemB })
        + terminal('response.completed', [itemA, { ...itemB, arguments: '' }]),
      );
      expect(reordered.response.statusCode).toBe(200);
      expect(outputOf(reordered.text)).toEqual([itemA, itemB]);
    });

    it('giving flat output_text to empty message shells, or beside a part of another kind', async () => {
      const shell = { type: 'message', content: [] };
      const flat = (output: unknown[], text: string) => event('response.completed', { response: { status: 'completed', output, output_text: text } });
      const twoShells = await collapse(created + flat([shell, shell], 'Final'));
      expect(outputOf(twoShells.text)).toEqual([message('Final'), shell]);
      expect(chatOf(twoShells.response).noAnswer).toBeFalsy();
      expect(JSON.parse(chatOf(twoShells.response).text).choices[0].message.content).toBe('Final');
      const added = event('response.output_item.added', { output_index: 0, item: shell });
      const partial = await collapse(created + added + event('response.output_text.delta', { output_index: 1, delta: 'Hel' }) + flat([], 'Hello'));
      expect(outputOf(partial.text)).toEqual([shell, message('Hello')]);
      const custom = { type: 'x_relay_part', data: 'kept' };
      const beside = await collapse(created + flat([{ type: 'message', content: [custom] }], 'Final'));
      expect(outputOf(beside.text)).toEqual([{ type: 'message', content: [custom, { type: 'output_text', text: 'Final' }] }]);
    });

    it("matching a sparse terminal call to the streamed call of its name, never another call's arguments", async () => {
      const closed = (output_index: number, name: string, args: string) => event('response.output_item.done', {
        output_index, item: { type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, name, arguments: args, status: 'completed' },
      });
      const { response, text } = await collapse(created + closed(0, 'first', '{"x":1}') + closed(1, 'second', '{"x":2}')
        + terminal('response.completed', [{ type: 'function_call', name: 'second', arguments: '' }]));
      expect(outputOf(text)).toEqual([
        { type: 'function_call', id: 'fc_second', call_id: 'call_second', name: 'second', arguments: '{"x":2}', status: 'completed' },
      ]);
      expect(JSON.parse(chatOf(response).text).choices[0].message.tool_calls).toEqual([
        expect.objectContaining({ id: 'call_second', function: { name: 'second', arguments: '{"x":2}' } }),
      ]);
    });

    it('after broken data, never offering an unfinished call for execution, nor answering with an output shell', async () => {
      const broken = 'event: response.output_text.delta\ndata: broken\n\n';
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' };
      const opened = event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
      for (const [stated, status] of [[{}, 'incomplete'], [{ status: 'completed' }, 'completed']] as const) {
        const ending = terminal('response.incomplete', [{ ...item, arguments: '{"a":1}', ...stated }]);
        // Dispatched, or a last event without its blank line.
        for (const sse of [created + opened + broken + ending, created + opened + broken + ending.slice(0, -2)]) {
          const { response, text } = await collapse(sse);
          expect(response.statusCode).toBe(200);
          expect(outputOf(text)).toMatchObject([{ name: 'lookup', status }]);
          const chat = chatOf(response);
          if (status === 'completed') expect(JSON.parse(chat.text).choices[0].message.tool_calls).toHaveLength(1);
          else expect(chat.text).not.toContain('lookup');
        }
      }
      for (const shell of [[{ type: 'reasoning' }], [{ type: 'custom_tool_call', name: 'x', call_id: 'c1' }], [null]]) {
        const sse = created + broken + terminal('response.completed', shell);
        const { response, text } = await collapse(sse);
        expect(text, JSON.stringify(shell)).toBe(sse);
        expect(chatOf(response).status).toBe(502);
      }
    });

    it('keeping an explicit upstream HTTP 502 for native and translated clients, and mapping only a failure in an HTTP 200', async () => {
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
        if (typeof fn === 'function') fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
      for (const [code, mapped] of [['rate_limit_exceeded', 429], ['context_length_exceeded', 400]] as const) {
        const sse = event('error', { error: { code, message: 'no' } });
        for (const [status, expected] of [[502, 502], [200, mapped]] as const) {
          const { response } = await collapse(sse, { status });
          expect(response.statusCode, `${code} over HTTP ${status}`).toBe(expected);
          for (const to of ['openai-chat-completions', 'anthropic-messages'] as const) {
            const translated = transformResponseWithOutcome(response, { from: 'openai-responses', to });
            expect(translated?.response.statusCode, `${code} over HTTP ${status} to ${to}`).toBe(expected);
          }
        }
      }
    });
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

describe('reasoning efforts from the Codex model list', () => {
  function codexProvider(extra: Record<string, string> = {}) {
    const authFile = writeAuthFile({
      tokens: {
        access_token: makeJwt({
          exp: Math.floor(Date.now() / 1000) + 3600,
          'https://api.openai.com/auth': { chatgpt_account_id: 'acct-jwt' },
        }),
      },
    });
    const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-x', ...extra });
    return { provider, cleanup: () => rmSync(dirname(authFile), { recursive: true, force: true }) };
  }

  it('fills the levels when the host asks, with the relay token and account, and reads nothing before', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      models: [
        { slug: 'gpt-x', supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'xhigh', description: 'Deep' }] },
        { slug: 'gpt-other', supported_reasoning_levels: [{ effort: 'medium' }] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { provider, cleanup } = codexProvider();
    try {
      expect(fetchMock).not.toHaveBeenCalled();
      await provider.fillCapabilities!();
      expect(provider.serviceCapabilities?.['gpt-x']).toEqual({ reasoning: true, reasoningEfforts: ['low', 'xhigh'] });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(new URL(url).pathname).toBe('/backend-api/codex/models');
      expect(new URL(url).searchParams.get('client_version')).toMatch(/^\d+\.\d+\.\d+$/);
      const headers = init.headers as Record<string, string>;
      expect(headers['chatgpt-account-id']).toBe('acct-jwt');
      expect(headers.authorization).toMatch(/^Bearer /);
    } finally {
      cleanup();
    }
  });

  it('leaves capabilities unchanged and logs one line when the list has another shape', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { provider, cleanup } = codexProvider();
    try {
      await provider.fillCapabilities!();
      expect(provider.serviceCapabilities?.['gpt-x']).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it('offers no fill when every list is configured', () => {
    const { provider, cleanup } = codexProvider({ ANTSEED_SERVICE_CAPABILITIES_JSON: JSON.stringify({ 'gpt-x': { reasoningEfforts: ['high'] } }) });
    try {
      expect(provider.fillCapabilities).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

