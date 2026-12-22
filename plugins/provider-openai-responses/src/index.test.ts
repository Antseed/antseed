import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';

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


describe('the check before payment', () => {
  it('judges the request the relay gets, so a warm follow-up with moved instructions is not refused', async () => {
    vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    const sse = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","output":[]}}\n\n';
    const answer = () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const fetchMock = vi.fn().mockImplementationOnce(async () => answer());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
      ANTSEED_MAX_CONCURRENCY: '1',
    });
    const turn1 = [{ role: 'user', content: `first ${'u'.repeat(12_000)}` }];
    const turn2 = [...turn1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and then?' }];
    const request = (requestId: string, buyer: string, input: unknown[]) => ({
      requestId,
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer },
      // With a session the instructions go to the upstream as the opening input message.
      body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-5.5', instructions: 'Be brief.', prompt_cache_key: 'conv-1', input })),
    });
    try {
      await provider.handleRequest(request('turn1', 'a', turn1));
      // Another buyer holds the only slot and a third waits for it, so the cold lane is full.
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
      const busy = provider.handleRequest(request('busy', 'holder', [{ role: 'user', content: 'hold' }]));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const queued = provider.handleRequest(request('queued', 'q', [{ role: 'user', content: 'wait' }]));
      expect(provider.checkRequest!(request('turn2', 'other', turn2))).toMatchObject({ statusCode: 429, code: 'seller_busy' });
      expect(provider.checkRequest!(request('turn2', 'a', turn2))).toBeNull();
      fetchMock.mockImplementation(async () => answer());
      finish(answer());
      await Promise.all([busy, queued]);
    } finally {
      rmSync(dirname(authFile), { recursive: true, force: true });
    }
  });

  it('reads no request body while the seller has room', () => {
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    const provider = plugin.createProvider({ OPENAI_RESPONSES_AUTH_FILE: authFile, ANTSEED_ALLOWED_SERVICES: 'gpt-5.5' });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(provider.checkRequest!({
        requestId: 'idle',
        method: 'POST',
        path: '/v1/responses',
        headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': 'a' },
        body: new TextEncoder().encode('{"model":"gpt-5.5","input":"hi"}'),
      })).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      rmSync(dirname(authFile), { recursive: true, force: true });
    }
  });

  it('scopes warm priority to the effective upstream cache session and skips sessionless requests', async () => {
    vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    const sse = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","output":[]}}\n\n';
    const answer = () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const fetchMock = vi.fn().mockImplementation(async () => answer());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'gpt-5.5',
      ANTSEED_MAX_CONCURRENCY: '1',
    });
    const turn1 = [{ role: 'user', content: `first ${'u'.repeat(12_000)}` }];
    const turn2 = [...turn1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next?' }];
    const makeReq = (
      requestId: string,
      buyer: string,
      input: unknown[],
      opts: { headerSession?: string; promptCacheKey?: string } = {},
    ) => ({
      requestId,
      method: 'POST',
      path: '/v1/responses',
      headers: {
        'content-type': 'application/json',
        'x-antseed-buyer-peer-id': buyer,
        ...(opts.headerSession ? { 'session-id': opts.headerSession } : {}),
      },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'gpt-5.5',
        instructions: 'Be brief.',
        ...(opts.promptCacheKey ? { prompt_cache_key: opts.promptCacheKey } : {}),
        input,
      })),
    });
    try {
      // Complete one sessionless request and one session-scoped request for buyer 'a'.
      await provider.handleRequest(makeReq('no-sess-1', 'a', turn1));
      await provider.handleRequest(makeReq('sess-1', 'a', turn1, { headerSession: 'sess-A' }));

      // Fill the cold lane with holder + waiter.
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
      const busy = provider.handleRequest(makeReq('busy', 'holder', [{ role: 'user', content: 'hold' }], { headerSession: 'h' }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      const queued = provider.handleRequest(makeReq('queued', 'q', [{ role: 'user', content: 'wait' }], { headerSession: 'q' }));

      // Same buyer + same session (via header OR promoted prompt_cache_key) -> warm (not refused).
      expect(provider.checkRequest!(makeReq('same-hdr', 'a', turn2, { headerSession: 'sess-A' }))).toBeNull();
      expect(provider.checkRequest!(makeReq('same-key', 'a', turn2, { promptCacheKey: 'sess-A' }))).toBeNull();
      // Same buyer + different session -> cold (refused).
      expect(provider.checkRequest!(makeReq('diff-sess', 'a', turn2, { headerSession: 'sess-B' }))).toMatchObject({ statusCode: 429, code: 'seller_busy' });
      // Same buyer + no session -> cold (refused; sessionless turn1 did not seed warm index).
      expect(provider.checkRequest!(makeReq('no-sess-2', 'a', turn2))).toMatchObject({ statusCode: 429, code: 'seller_busy' });

      fetchMock.mockImplementation(async () => answer());
      finish(answer());
      await Promise.all([busy, queued]);
    } finally {
      rmSync(dirname(authFile), { recursive: true, force: true });
    }
  });

  it('preserves the advertised service alias in preflight and dispatch even when x-antseed-service is omitted', async () => {
    vi.stubEnv('ANTSEED_SELLER_LANES', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const authFile = writeAuthFile({ tokens: { access_token: makeJwt({}), account_id: 'acct-file' } });
    const sse = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","output":[]}}\n\n';
    const answer = () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const provider = plugin.createProvider({
      OPENAI_RESPONSES_AUTH_FILE: authFile,
      ANTSEED_ALLOWED_SERVICES: 'alias-a',
      ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"alias-a":"upstream-a"}',
      ANTSEED_MAX_CONCURRENCY: '4',
    });
    const sellerReq = (requestId: string, buyer: string) => ({
      requestId,
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json', 'x-antseed-buyer-peer-id': buyer, 'x-antseed-service': 'alias-a' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'alias-a', input: 'hi' })),
    });
    const probeReq = {
      requestId: 'probe-1',
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'alias-a', input: 'ping' })),
    };
    try {
      // Cut alias-a's per-service cap to 2 (leaving relay-wide cap at 4).
      const lanes = ((provider as unknown as { inner: { _relay: { _lanes: { upstreamStatus: (s: number, o?: object) => void; serviceCap: (s: string) => number } } } }).inner._relay._lanes);
      lanes.upstreamStatus(429, { service: 'alias-a', sharedCapacity: false });
      lanes.upstreamStatus(429, { service: 'alias-a', sharedCapacity: false });
      expect(lanes.serviceCap('alias-a')).toBe(2);

      let f1!: (r: Response) => void;
      let f2!: (r: Response) => void;
      fetchMock
        .mockReturnValueOnce(new Promise<Response>((resolve) => { f1 = resolve; }))
        .mockReturnValueOnce(new Promise<Response>((resolve) => { f2 = resolve; }));
      const r1 = provider.handleRequest(sellerReq('r1', 'b1'));
      const r2 = provider.handleRequest(sellerReq('r2', 'b2'));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const r3 = provider.handleRequest(sellerReq('r3', 'b3'));

      // Even without x-antseed-service on the incoming probe, checkRequest preserves 'alias-a' and refuses.
      expect(provider.checkRequest!(probeReq)).toMatchObject({ statusCode: 429, code: 'seller_busy' });

      fetchMock.mockImplementation(async () => answer());
      f1(answer());
      f2(answer());
      await Promise.all([r1, r2, r3]);
    } finally {
      rmSync(dirname(authFile), { recursive: true, force: true });
    }
  });
});
