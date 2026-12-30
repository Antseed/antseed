import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY, CHUTE_ID, FakeChutes, fakeInstance, MODEL, passGpu, sealResponse, sealStream, verifyChutesQuote } from './fake-chutes.fixture.js';
import plugin, { createChutesE2eeProvider } from './index.js';
import type { ChutesSessionDeps } from './session.js';

const SERVICE = 'example-model';
const PROMPT = 'a very secret prompt';
const OTHER_CHUTE = '99999999-9999-4999-8999-999999999999';
let chutes: FakeChutes;
let warnings: string[];

beforeEach(() => {
  chutes = new FakeChutes();
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((line: string) => void warnings.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const settings = (extra: Record<string, string> = {}) => ({
  CHUTES_API_KEY: API_KEY,
  ANTSEED_ALLOWED_SERVICES: SERVICE,
  ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: MODEL }),
  ...extra,
});
const provider = (extra?: Record<string, string>, deps: ChutesSessionDeps = {}) =>
  createChutesE2eeProvider(settings(extra), { fetchFn: chutes.fetch, verifyQuote: verifyChutesQuote, verifyGpu: passGpu, ...deps });
const request = (body: unknown = {}, path = '/v1/chat/completions'): SerializedHttpRequest => ({
  requestId: 'request-1',
  method: 'POST',
  path,
  headers: { 'content-type': 'application/json', authorization: 'Bearer buyer-token', 'user-agent': 'buyer-client' },
  body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify({ model: SERVICE, messages: [{ role: 'user', content: PROMPT }], ...(body as object) })),
});
const bodyText = (response: SerializedHttpResponse) => new TextDecoder().decode(response.body);
const errorOf = (response: SerializedHttpResponse) => (JSON.parse(bodyText(response)) as { error: { message: string } }).error.message;

/** Runs a streamed request, keeping what the buyer gets. */
async function streamed(target = provider(), onChunk: () => void | Promise<void> = () => {}, signal?: AbortSignal) {
  const starts: SerializedHttpResponse[] = [];
  const chunks: { text: string; done: boolean }[] = [];
  const response = await target.handleRequestStream!(request({ stream: true, stream_options: { other: 1, include_usage: false } }), {
    onResponseStart: (start) => void starts.push(start),
    onResponseChunk: async ({ data, done }) => {
      chunks.push({ text: new TextDecoder().decode(data), done });
      await onChunk();
    },
    ...(signal ? { signal } : {}),
  });
  return { starts, chunks, response };
}

describe('configuration', () => {
  it('announces its services, prices and formats', () => {
    const made = provider({
      ANTSEED_ALLOWED_SERVICES: 'a,b',
      ANTSEED_CACHED_INPUT_USD_PER_MILLION: '0.5',
      ANTSEED_MAX_CONCURRENCY: '3',
      ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"b":["anthropic-messages","openai-responses"]}',
    });
    expect(made.name).toBe('chutes-e2ee');
    expect(made.services).toEqual(['a', 'b']);
    expect(made.pricing.defaults).toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 });
    expect(made.serviceApiProtocols).toEqual({
      a: ['openai-chat-completions'],
      b: ['openai-chat-completions', 'anthropic-messages', 'openai-responses'],
    });
    expect(made.getCapacity()).toEqual({ current: 0, max: 3 });
  });

  it.each([
    [{ CHUTES_API_KEY: ' ' }, 'CHUTES_API_KEY is required'],
    [{ ANTSEED_ALLOWED_SERVICES: '' }, 'ANTSEED_ALLOWED_SERVICES is required'],
    [{ CHUTES_BASE_URL: 'http://api.chutes.ai' }, 'must use https'],
    [{ CHUTES_BASE_URL: 'https://user:pass@api.chutes.ai' }, 'without credentials'],
    [{ ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: `{"${SERVICE}":["openai-images"]}` }, 'supports only'],
    [{ ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON: '{"other":[]}' }, 'unknown service'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: '{"m":"not-a-uuid"}' }, 'not a chute id'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: '{"m":7}' }, 'not a chute id'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: `{"m":" ${CHUTE_ID}"}` }, 'not a chute id'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: 'nonsense' }, 'must be valid JSON'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: '[]' }, 'must be a JSON object'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: `{"m":"${CHUTE_ID}","m":"${OTHER_CHUTE}"}` }, 'repeats the key'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: `{"m":"${CHUTE_ID}","M":"${OTHER_CHUTE}"}` }, 'differ only by case'],
    [{ CHUTES_E2EE_CHUTE_IDS_JSON: `{" ":"${CHUTE_ID}"}` }, 'empty name'],
    [{ ANTSEED_ALLOWED_SERVICES: 'one,Model-A,model-a' }, 'Services Model-A, model-a differ only by case'],
  ])('refuses to start with %j', (extra, message) => {
    expect(() => plugin.createProvider(settings(extra))).toThrow(message);
  });

  it('takes a plain http URL on this machine', () => {
    expect(() => plugin.createProvider(settings({ CHUTES_BASE_URL: 'http://localhost:9000' }))).not.toThrow();
  });

  it('lists the setting that pins a chute, or the CLI would not pass it on', () => {
    expect(plugin.configSchema!.map(({ key }) => key)).toContain('CHUTES_E2EE_CHUTE_IDS_JSON');
  });

  it('has no setting that would send a prompt elsewhere or change it', () => {
    const keys = plugin.configSchema!.map(({ key }) => key);
    expect(keys.filter((key) => /FALLBACK|INJECT/.test(key))).toEqual([]);
  });
});

describe('requests', () => {
  it('sends Chutes only the encrypted request and returns the decrypted answer', async () => {
    const answer = '{"choices":[{"message":{"content":"hi"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}';
    chutes.answer = (payload) => new Response(new Uint8Array(sealResponse(payload['e2e_response_pk'], answer)));
    const response = await provider().handleRequest(request({ temperature: 0.5 }, '/v1/chat/completions?beta=1'));
    expect(response).toMatchObject({ requestId: 'request-1', statusCode: 200, headers: { 'content-type': 'application/json' } });
    expect(bodyText(response)).toBe(answer);

    const [invoke] = chutes.invokes;
    expect(Object.fromEntries(invoke!.headers)).toEqual({
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/octet-stream',
      'x-chute-id': CHUTE_ID,
      'x-instance-id': 'instance-1',
      'x-e2e-nonce': 'nonce-1',
      'x-e2e-stream': 'false',
      'x-e2e-path': '/v1/chat/completions',
    });
    for (const call of chutes.calls) {
      const wire = `${call.url} ${JSON.stringify([...call.headers])} ${call.body.toString('latin1')}`;
      expect(wire).not.toContain(PROMPT);
      expect(wire).not.toContain('buyer-');
      expect(call.redirect).toBe('error');
    }
    const { e2e_response_pk: _responsePk, ...payload } = chutes.payloads[0]!;
    expect(payload).toEqual({ model: MODEL, messages: [{ role: 'user', content: PROMPT }], temperature: 0.5 });
  });

  it('streams the decrypted answer, asking for the usage it is billed by', async () => {
    const usage = '{"usage":{"prompt_tokens":3,"completion_tokens":2}}';
    chutes.answer = (payload) => {
      const stream = sealStream(payload['e2e_response_pk']);
      return new Response([stream.init, stream.chunk('data: {"n":1}'), stream.chunk('data: {"n":2}'), `data: ${usage}\n\n`, 'data: [DONE]\n\n'].join(''));
    };
    const { starts, chunks, response } = await streamed();
    expect(chutes.payloads[0]!['stream_options']).toEqual({ other: 1, include_usage: true });
    expect(chutes.invokes[0]!.headers.get('x-e2e-stream')).toBe('true');
    expect(starts).toEqual([{
      requestId: 'request-1',
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
      body: new Uint8Array(0),
    }]);
    const events = ['data: {"n":1}\n\n', 'data: {"n":2}\n\n', `data: ${usage}\n\n`, 'data: [DONE]\n\n'];
    expect(chunks).toEqual([...events.map((text) => ({ text, done: false })), { text: '', done: true }]);
    expect(response.headers).toEqual({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    expect(bodyText(response)).toBe(events.join(''));

    const buffered = await provider().handleRequest(request({ stream: true }));
    expect(buffered.headers).toEqual(response.headers);
    expect(bodyText(buffered)).toBe(events.join(''));
  });

  it('finishes the answer when the buyer has gone', async () => {
    chutes.answer = (payload) => {
      const stream = sealStream(payload['e2e_response_pk']);
      return new Response(stream.init + stream.chunk('data: 1') + stream.chunk('data: 2') + stream.chunk('data: [DONE]'));
    };
    const { chunks, response } = await streamed(provider(), () => {
      throw new Error('Cannot send in state closed');
    });
    expect(chunks.length).toBe(1);
    expect(response.statusCode).toBe(200);
    expect(bodyText(response)).toBe('data: 1\n\ndata: 2\n\ndata: [DONE]\n\n');
  });

  it('ends a stream that breaks with an error event', async () => {
    chutes.answer = (payload) => {
      const stream = sealStream(payload['e2e_response_pk']);
      const foreign = sealStream(payload['e2e_response_pk']);
      return new Response(stream.init + stream.chunk('data: 1') + foreign.chunk('data: 2'));
    };
    const { chunks, response } = await streamed();
    expect(chunks.map(({ done }) => done)).toEqual([false, false, true]);
    expect(bodyText(response)).toMatch(/^data: 1\n\nevent: error\ndata: [^\n]+\n\n$/);
    expect((await provider().handleRequest(request({ stream: true }))).statusCode).toBe(502);
  });

  describe('a stream that proves no complete answer', () => {
    const answerWith = (events: (stream: ReturnType<typeof sealStream>) => string) => {
      chutes.answer = (payload) => new Response(events(sealStream(payload['e2e_response_pk'])));
    };
    const ERROR_EVENT = /event: error\ndata: [^\n]+\n\n$/;

    it.each<[string, (stream: ReturnType<typeof sealStream>) => string]>([
      ['nothing at all', () => ''],
      ['only the key', ({ init }) => init],
      ['no encrypted chunk before [DONE]', ({ init }) => `${init}data: [DONE]\n\n`],
      ['only token usage', ({ init }) => `${init}data: {"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n`],
      ['a plain-text answer', ({ init }) => `${init}data: {"choices":[{"delta":{"content":"injected"}}]}\n\ndata: [DONE]\n\n`],
      ['usage with an answer in it', ({ init, chunk }) => `${init}data: {"usage":{"completion_tokens":9},"choices":[{"delta":{"content":"injected"}}]}\n\n${chunk('data: 1')}`],
      ['usage null', ({ init }) => `${init}data: {"usage":null}\n\n`],
    ])('fails as a whole, before any 200, with %s', async (_name, events) => {
      answerWith(events);
      const { starts, chunks, response } = await streamed();
      expect([starts, chunks, response.statusCode]).toEqual([[], [], 502]);
      expect(bodyText(response)).not.toContain('injected');
      expect((await provider().handleRequest(request({ stream: true }))).statusCode).toBe(502);
    });

    it('ends with an error event when it stops before [DONE]', async () => {
      answerWith(({ init, chunk }) => init + chunk('data: 1') + chunk('data: 2'));
      const { starts, chunks, response } = await streamed();
      expect(starts.length).toBe(1);
      expect(chunks.at(-1)).toEqual({ text: '', done: true });
      expect(bodyText(response)).toMatch(/^data: 1\n\ndata: 2\n\nevent: error\n/);
      expect(bodyText(response)).toMatch(ERROR_EVENT);
      // Without a stream to the buyer nothing was delivered yet, so the request fails.
      expect((await provider().handleRequest(request({ stream: true }))).statusCode).toBe(502);
    });

    it('delivers no text injected beside usage in the middle', async () => {
      answerWith(({ init, chunk }) => `${init}${chunk('data: 1')}data: {"usage":{"completion_tokens":9},"choices":[{"delta":{"content":"injected"}}]}\n\n${chunk('data: [DONE]')}`);
      const { chunks, response } = await streamed();
      expect(bodyText(response)).toMatch(/^data: 1\n\nevent: error\n/);
      expect(JSON.stringify(chunks)).not.toContain('injected');
    });

    it.each([
      ['the instance', ({ init, chunk }: ReturnType<typeof sealStream>) => init + chunk('data: {"error":{"message":"overloaded"}}')],
      ['Chutes', ({ init }: ReturnType<typeof sealStream>) => `${init}data: {"error":{"message":"overloaded"}}\n\n`],
    ])('passes on an error %s reports, without another one after it', async (_name, events) => {
      answerWith(events);
      const { starts, response } = await streamed();
      expect(starts.length).toBe(1);
      expect(bodyText(response)).toBe('data: {"error":{"message":"overloaded"}}\n\n');
    });

    /** An answer that sends `events` and then stays open. */
    const stalled = (events: (stream: ReturnType<typeof sealStream>) => string) => {
      const state = { cancelled: false };
      chutes.answer = (payload) => new Response(new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode(events(sealStream(payload['e2e_response_pk']))));
          // As the body of a real fetch does.
          const signal = chutes.invokes.at(-1)!.signal!;
          signal.addEventListener('abort', () => controller.error(signal.reason));
        },
        cancel: () => void (state.cancelled = true),
      }));
      return state;
    };

    it('ends at a changed chunk at once, though Chutes keeps the stream open', async () => {
      const state = stalled((stream) => `${stream.init}${stream.chunk('data: 1')}data: {"e2e":"${Buffer.alloc(40).toString('base64')}"}\n\n`);
      const { chunks, response } = await streamed();
      expect(bodyText(response)).toMatch(/^data: 1\n\nevent: error\n/);
      expect(chunks.at(-1)!.done).toBe(true);
      expect(state.cancelled).toBe(true);
    });

    it('stops reading when the request\'s own signal ends it', async () => {
      stalled((stream) => stream.init + stream.chunk('data: 1'));
      const controller = new AbortController();
      const { response } = await streamed(provider(), () => controller.abort(), controller.signal);
      expect(bodyText(response)).toMatch(/^data: 1\n\nevent: error\n/);
      expect(chutes.invokes[0]!.signal!.aborted).toBe(true);
    });

    it('stops at 32 MiB over all its events', async () => {
      const line = `data: ${'x'.repeat(2 * 1024 * 1024)}`;
      chutes.answer = (payload) => {
        const { init, chunk } = sealStream(payload['e2e_response_pk']);
        const events = [init, ...Array.from({ length: 17 }, () => chunk(line)), chunk('data: [DONE]')];
        return new Response(new ReadableStream({
          pull: (controller) => {
            const event = events.shift();
            if (event === undefined) controller.close();
            else controller.enqueue(new TextEncoder().encode(event));
          },
        }));
      };
      const { response } = await streamed();
      expect(response.body.length).toBeLessThanOrEqual(32 * 1024 * 1024 + 1024);
      expect(Buffer.from(response.body.subarray(-300)).toString()).toMatch(ERROR_EVENT);
    });
  });

  it('gets a new nonce once when Chutes refuses the first', async () => {
    chutes.noncesPerListing = 1;
    chutes.refuse = () => (chutes.invokes.length === 1 ? Response.json({ detail: 'Invalid nonce' }, { status: 400 }) : undefined);
    expect((await provider().handleRequest(request())).statusCode).toBe(200);
    expect(chutes.invokes.map(({ headers }) => headers.get('x-e2e-nonce'))).toEqual(['nonce-1', 'nonce-2']);
    expect(chutes.count('/evidence')).toBe(1);
    // Encrypted again: neither the key nor the bytes of the first attempt are used twice.
    expect(chutes.invokes[0]!.body.equals(chutes.invokes[1]!.body)).toBe(false);

    chutes.refuse = () => Response.json({ detail: 'Nonce expired' }, { status: 409 });
    const before = chutes.invokes.length;
    const refused = await provider().handleRequest(request());
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused)).toBe('Nonce expired');
    expect(chutes.invokes.length - before).toBe(2);
  });

  it('passes on what Chutes answers to a request it refuses, without a second try', async () => {
    chutes.refuse = () => Response.json({ detail: 'context too long' }, { status: 400 });
    expect(errorOf(await provider().handleRequest(request()))).toBe('context too long');
    chutes.refuse = () => new Response('busy', { status: 429, headers: { 'retry-after': '7' } });
    const { starts, response } = await streamed();
    expect(starts).toEqual([]);
    expect(response).toMatchObject({ statusCode: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } });
    expect(chutes.invokes.length).toBe(2);
    expect(warnings.join('\n')).toContain('context too long');
  });

  it('logs only the status in content-free mode', async () => {
    vi.stubEnv('ANTSEED_CONTENT_FREE_LOGS', '1');
    chutes.refuse = () => Response.json({ detail: PROMPT }, { status: 400 });
    await provider().handleRequest(request());
    expect(warnings).toEqual(['[chutes-e2ee] Chutes answered HTTP 400']);
  });

  it('answers 503 without a verified instance and sends the prompt nowhere', async () => {
    chutes.instances = [{ ...fakeInstance(), listedPubkey: fakeInstance().keys.e2ePubkey }];
    for (const body of [{}, { stream: true }]) expect((await provider().handleRequest(request(body))).statusCode).toBe(503);
    chutes.instances = [fakeInstance()];
    chutes.tee = false;
    expect((await provider().handleRequest(request())).statusCode).toBe(503);
    expect(chutes.invokes).toEqual([]);
  });

  it('says when to come back while Chutes limits every instance\'s evidence', async () => {
    chutes.chuteEvidenceStatus = 429;
    chutes.instanceEvidence = () => new Response('{}', { status: 429, headers: { 'retry-after': '42' } });
    const limited = await provider({}, { now: () => 0 }).handleRequest(request());
    expect(limited).toMatchObject({ statusCode: 503, headers: { 'retry-after': '42' } });
    chutes.instanceEvidence = () => Response.json({ quote: 'AAAA' });
    expect((await provider().handleRequest(request())).headers).not.toHaveProperty('retry-after');
    expect(chutes.invokes).toEqual([]);
  });

  it.each(['service', 'model'])('sends a pinned chute\'s %s to that chute, without a lookup', async (by) => {
    // Two confidential chutes have this name, so looking it up would be refused.
    chutes.lookupItems = [CHUTE_ID, OTHER_CHUTE].map((chute_id) => ({ name: MODEL, chute_id, tee: true }));
    expect((await provider().handleRequest(request())).statusCode).toBe(503);
    const pinned = provider({ CHUTES_E2EE_CHUTE_IDS_JSON: JSON.stringify({ [by === 'service' ? SERVICE.toUpperCase() : MODEL]: CHUTE_ID }) });
    chutes.calls.length = 0;
    expect((await pinned.handleRequest(request())).statusCode).toBe(200);
    expect(chutes.count('/chutes/')).toBe(1); // the evidence only
    expect(chutes.invokes[0]!.headers.get('x-chute-id')).toBe(CHUTE_ID);
    expect(chutes.payloads[0]!['model']).toBe(MODEL);
  });

  it.each(['GET', 'HEAD', 'PUT', 'DELETE'])('answers %s with 405, without calling Chutes', async (method) => {
    const response = await provider().handleRequest({ ...request(), method, body: new Uint8Array(0) });
    expect(response.statusCode).toBe(405);
    expect(chutes.calls).toEqual([]);
  });

  it('keeps the status of a refused key', async () => {
    expect((await provider({ CHUTES_API_KEY: 'cpk-wrong' }).handleRequest(request())).statusCode).toBe(401);
  });

  it('refuses a request it can\'t serve without calling Chutes', async () => {
    const send = async (...args: Parameters<typeof request>) => (await provider().handleRequest(request(...args))).statusCode;
    expect(await send({ model: 'another-model' })).toBe(403);
    // Buyers call the announced service, not what it maps to.
    expect(await send({ model: MODEL })).toBe(403);
    expect(await send('not json')).toBe(400);
    expect(await send('[]')).toBe(400);
    expect(await send('{}')).toBe(400);
    for (const path of ['//evil.example/x', '/v1/../admin', '/v1/a@b', '/v1/%2e%2e/x', 'v1/chat', '/v1/a\r\nx: y']) expect(await send({}, path)).toBe(400);
    expect(chutes.calls).toEqual([]);
  });

  it('names the model as the chute does, and by the service for a chute id', async () => {
    await provider().handleRequest(request({ service: SERVICE.toUpperCase(), model: undefined }));
    await provider({ ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ [SERVICE]: CHUTE_ID }) }).handleRequest(request());
    expect(chutes.payloads.map(({ model }) => model)).toEqual([MODEL, SERVICE]);
    expect(chutes.payloads[0]).not.toHaveProperty('service');
  });

  it('refuses requests over its concurrency', async () => {
    const made = provider({ ANTSEED_MAX_CONCURRENCY: '1' });
    const first = made.handleRequest(request());
    expect(made.getCapacity().current).toBe(1);
    expect((await made.handleRequest(request())).statusCode).toBe(429);
    expect((await first).statusCode).toBe(200);
    expect(made.getCapacity().current).toBe(0);
  });

  it('does not follow a redirect with a request', async () => {
    let redirected = 0;
    const server = createServer((req, res) => {
      if (req.url === '/elsewhere') redirected += 1;
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const fetchFn: typeof fetch = (input, init) => (String(input).endsWith('/e2e/invoke') ? fetch(`http://127.0.0.1:${port}/e2e/invoke`, init) : chutes.fetch(input, init));
      expect((await provider({}, { fetchFn }).handleRequest(request())).statusCode).toBe(502);
      expect(redirected).toBe(0);
    } finally {
      server.close();
    }
  });
});
