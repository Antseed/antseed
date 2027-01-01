import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@mariozechner/pi-ai';
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, SettingsManager } from '@mariozechner/pi-coding-agent';
import { AntseedRequestError, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest } from '@antseed/node';
import { HttpRelay } from '@antseed/provider-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayAccounting } from '../../apps/cli/src/gateway/accounting.js';
import { GatewayServer } from '../../apps/cli/src/gateway/server.js';
import { GatewayStore } from '../../apps/cli/src/gateway/store.js';
import { StreamResumeStore } from '../../apps/cli/src/gateway/stream-resume.js';
import { BuyerProxy } from '../../apps/cli/src/proxy/buyer-proxy.js';
import { GATEWAY_PROVIDER_ID, makeGatewayModel } from '../../apps/desktop/src/main/chat/gateway-model.js';
import { registerGatewayProvider } from '../../apps/desktop/src/main/chat/gateway-provider.js';
import { trackChatRun } from '../../apps/desktop/src/main/chat/served-peer.js';

const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'open-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** One answer in each protocol the desktop chat speaks: its text, and its end. */
const ANSWERS = {
  'openai-chat-completions': {
    text: chunk({ role: 'assistant', content: 'an answer' }),
    end: chunk({}, 'stop') + 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\ndata: [DONE]\n\n',
  },
  'openai-responses': {
    text: event('response.created', { response: { id: 'r1', status: 'in_progress', output: [] } })
      + event('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } })
      + event('response.content_part.added', { output_index: 0, item_id: 'm1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      + event('response.output_text.delta', { output_index: 0, item_id: 'm1', content_index: 0, delta: 'an answer' }),
    end: event('response.output_item.done', { output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'an answer', annotations: [] }] } })
      + event('response.completed', { response: { id: 'r1', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }),
  },
  'anthropic-messages': {
    text: event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'open-model', content: [], usage: { input_tokens: 5, output_tokens: 1 } } })
      + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'an answer' } }),
    end: event('content_block_stop', { index: 0 })
      + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
      + event('message_stop', {}),
  },
} as const;
type Protocol = keyof typeof ANSWERS;

/** From the seller's stream, through the buyer proxy and the gateway, to what the desktop chat makes of it. */
describe('Desktop chat: how a streamed answer ended', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** What a seller's relay makes of an upstream that sends `frames` and then fails with `reason`. */
  async function relayed(frames: string, reason: string, request: SerializedHttpRequest, callbacks: RequestStreamCallbacks): Promise<void> {
    const relay = new HttpRelay({ baseUrl: 'http://127.0.0.1:9', authHeaderName: 'authorization', authHeaderValue: 'x', maxConcurrency: 1, allowedServices: [] } as never, {
      onResponse: (response) => callbacks.onResponseStart?.(response, { streaming: true }),
      onResponseChunk: (part) => callbacks.onResponseChunk?.(part),
    });
    const response = new Response(new ReadableStream({
      start: (controller) => controller.enqueue(Buffer.from(frames)),
      pull: (controller) => controller.error(new Error(reason)),
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
    const nothing = () => {};
    await (relay as any)._deliver(request, {
      response, headers: {}, url: 'http://127.0.0.1:9', signal: new AbortController().signal, refreshTimeout: nothing, pauseTimeout: nothing, dispose: nothing,
    });
  }

  /** Passes requests on to `port` over HTTP/1.0, as reverse proxies do unless told otherwise. */
  async function reverseProxy(port: number): Promise<number> {
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const body = Buffer.concat(parts);
        const upstream = connect(port, '127.0.0.1', () => {
          upstream.write(`${req.method} ${req.url} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: ${req.headers.authorization}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
          upstream.write(body);
        });
        let head = Buffer.alloc(0);
        upstream.on('data', (data: Buffer) => {
          if (res.headersSent) return void res.write(data);
          head = Buffer.concat([head, data]);
          const end = head.indexOf('\r\n\r\n');
          if (end === -1) return;
          res.writeHead(Number(head.toString().split(' ')[1]), { 'content-type': 'text/event-stream' });
          res.write(head.subarray(end + 4));
        });
        upstream.on('end', () => res.end());
        upstream.on('error', () => res.destroy());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
    return (server.address() as AddressInfo).port;
  }

  /** One message in a desktop chat whose seller sends `frames` first, then closes, or `fails` as the buyer sees it. Any later request gets a whole answer. */
  async function chat(protocol: Protocol, frames: string, fails?: () => Error, options: {
    /** The seller's protocol, when the buyer translates. */
    seller?: Protocol;
    contentType?: string;
    /** How long the seller is silent after `frames`. */
    silentMs?: number;
    /** Why the seller's relay lost its upstream after `frames`. */
    relayFails?: string;
    /** The chat reaches the gateway through a reverse proxy that speaks HTTP/1.0 and does not pass on the buyer's own headers. */
    http10?: boolean;
  } = {}) {
    const { seller = protocol, contentType = 'text/event-stream', silentMs = 0, relayFails, http10 = false } = options;
    let sellerCalls = 0;
    const dir = mkdtempSync(join(tmpdir(), 'antseed-desktop-chat-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const peer = {
      peerId: 'b'.repeat(40), lastSeen: Date.now(), providers: ['openai'],
      providerServiceApiProtocols: { openai: { services: { 'open-model': [seller] } } },
    } as unknown as PeerInfo;
    const proxy = new BuyerProxy({
      port: 0,
      dataDir: join(dir, 'buyer'),
      node: {
        router: { allowsPeerForPolicy: () => true, onResult: () => {} },
        sendRequestStream: async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
          const head = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: new Uint8Array() };
          sellerCalls += 1;
          const first = sellerCalls === 1;
          if (first && relayFails !== undefined) {
            await relayed(frames, relayFails, sent, callbacks);
            return { ...head, body: Buffer.from(frames) };
          }
          const body = Buffer.from(first ? frames : ANSWERS[seller].text + ANSWERS[seller].end);
          callbacks.onResponseStart?.(head, { streaming: true });
          callbacks.onResponseChunk?.({ requestId: sent.requestId, data: body, done: false });
          if (first && silentMs > 0) await new Promise((resolve) => setTimeout(resolve, silentMs));
          if (first && fails) throw fails();
          callbacks.onResponseChunk?.({ requestId: sent.requestId, data: new Uint8Array(), done: true });
          return { ...head, body };
        },
      } as never,
    });
    (proxy as any)._getPeers = async () => [peer];
    (proxy as any)._cacheLastUpdatedAtMs = Date.now();
    const buyer: Server = createServer((req, res) => { void (proxy as any)._handleRequest(req, res); });
    await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => { buyer.closeAllConnections(); buyer.close(() => resolve()); }));

    const store = new GatewayStore(dir);
    cleanups.push(() => store.close());
    const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 });
    cleanups.push(() => accounting.dispose());
    const streamResume = new StreamResumeStore({ dir: join(dir, 'stream-resume'), graceMs: 10_000 });
    streamResume.prepare();
    const gateway = new GatewayServer({
      store,
      accounting,
      buyerPort: (buyer.address() as AddressInfo).port,
      identityAddress: async () => null,
      spendFeedState: () => 'reporting' as const,
      refreshSpendFeed: async () => {},
      streamResume,
    });
    const gatewayPort = await gateway.start();
    cleanups.push(() => gateway.stop());
    const port = http10 ? await reverseProxy(gatewayPort) : gatewayPort;
    const { secret } = store.createKey({
      label: 'k', expiresAt: null,
      limits: { total: null, daily: null, weekly: null, monthly: null },
    });

    const model = makeGatewayModel({ modelId: 'open-model', endpoint: { mode: 'local', origin: `http://127.0.0.1:${port}`, apiKey: secret } as never, protocol, supportsImages: false });
    // As the chat builds its session, which repeats a request by itself on some errors.
    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey(GATEWAY_PROVIDER_ID, secret);
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerGatewayProvider(modelRegistry, model.api);
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(), settingsManager: SettingsManager.inMemory(), authStorage, modelRegistry, model,
    });
    cleanups.push(() => session.dispose());
    const run = trackChatRun(() => {}, () => session.prompt('hello'));
    await run.result;
    const lastReply = () => session.messages.filter((message) => message.role === 'assistant').at(-1) as AssistantMessage | undefined;
    return { reply: lastReply()!, sellerCalls, reachedEnd: await run.lastStreamEnded(), later: () => ({ reply: lastReply(), sellerCalls }) };
  }

  /** What the buyer reports once its idle timeout is over. */
  const timedOut = () => new AntseedRequestError('Request timed out', 'request-timeout', 'unknown');
  const lost = () => new Error('Connection to seller closed during request');

  for (const protocol of Object.keys(ANSWERS) as Protocol[]) {
    const { text, end } = ANSWERS[protocol];
    it(`${protocol}: a whole answer finished`, async () => {
      const { reply, sellerCalls, reachedEnd } = await chat(protocol, text + end);
      expect(reply.errorMessage).toBeUndefined();
      expect(reply.stopReason).toBe('stop');
      expect(JSON.stringify(reply.content)).toContain('an answer');
      expect(sellerCalls).toBe(1);
      expect(reachedEnd).toBe(true);
    });

    const failures: Array<[label: string, frames: string, fails?: () => Error]> = [
      ['whole, held open until the idle timeout', text + end, timedOut],
      ['whole with CR line breaks, held open until the idle timeout', (text + end).replaceAll('\n', '\r'), timedOut],
      ['half, then a normal close', text],
      ['half, then the idle timeout', text, timedOut],
      ['half, then a lost connection', text, lost],
      ['half, then a failure in plain text', `${text}event: error\ndata: Upstream request timed out after 120000ms\n\n`],
      ['half, then [DONE] and an error', `${text}data: [DONE]\n\n${event('error', { error: { type: 'api_error', message: 'The seller did not finish the answer' } })}`],
    ];
    for (const [label, frames, fails] of failures) {
      it(`${protocol}: ${label}: one request, and an error`, async () => {
        const { reply, sellerCalls, reachedEnd } = await chat(protocol, frames, fails);
        expect(sellerCalls).toBe(1);
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(JSON.stringify(reply.content)).toContain('an answer');
        // A `[DONE]` ends no Messages stream, so it is not held back. The chat asks this only of a reply with no error.
        expect(reachedEnd).toBe(protocol === 'anthropic-messages' && frames.includes('[DONE]'));
      });
    }
  }

  for (const protocol of Object.keys(ANSWERS) as Protocol[]) {
    const { text, end } = ANSWERS[protocol];
    const last = text.trimEnd().split('\n\n').at(-1)!;
    for (const [label, frames, options] of [
      ['no bytes', '', {}],
      ['no bytes and no content type', '', { contentType: '' }],
      ['only blank lines', '\n\n', {}],
      ['only whitespace', '  \t\n\n', {}],
      ['only a comment and whitespace', ': ping\n\n \n', {}],
      ['half, an event cut in its text, and a lost upstream', text + last.slice(0, last.indexOf('an answer') + 4), { relayFails: 'terminated' }],
      ['half, an event cut in a name, and a lost upstream', `${text}data: {"cut`, { relayFails: 'terminated' }],
      ['half, and an upstream that timed out', text, { relayFails: 'Upstream request timed out after 120000ms' }],
      ['half, and an error with nothing in it', `${text}${protocol === 'anthropic-messages' ? 'event: error\n' : ''}data: {"error":{}}\n\n`, {}],
      ['half, and an error of 0', `${text}event: error\ndata: {"error":0}\n\n`, {}],
      ['half, and an error that only has its type', `${text}event: error\ndata: {"type":"error"}\n\n`, {}],
    ] as Array<[string, string, Parameters<typeof chat>[3]]>) {
      it(`${protocol}: ${label}: one request, and an error`, async () => {
        const { reply, sellerCalls, reachedEnd } = await chat(protocol, frames, undefined, options);
        expect(sellerCalls).toBe(1);
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(reachedEnd).toBe(false);
      });
    }

    it(`${protocol}, over HTTP/1.0: whole, and refused by the buyer after its end: one request, and an error`, async () => {
      const refused = () => new AntseedRequestError('failed verification', 'peer-protocol-violation', 'peer');
      const { reply, sellerCalls } = await chat(protocol, text + end, refused, { http10: true });
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
      const whole = await chat(protocol, text + end, undefined, { http10: true });
      expect(whole.reply.stopReason).toBe('stop');
    });

    for (const seller of (Object.keys(ANSWERS) as Protocol[]).filter((other) => other !== protocol)) {
      it(`${protocol}, translated from ${seller}: whole, and an upstream lost after its end: one request, and an error`, async () => {
        const { reply, sellerCalls, reachedEnd } = await chat(protocol, ANSWERS[seller].text + ANSWERS[seller].end, undefined, { seller, relayFails: 'terminated' });
        expect(sellerCalls).toBe(1);
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(reachedEnd).toBe(false);
      });

      it(`${protocol}, translated from ${seller}: half, and an upstream that timed out: one request, and an error`, async () => {
        const { reply, sellerCalls, reachedEnd } = await chat(protocol, ANSWERS[seller].text, undefined, { seller, relayFails: 'Upstream request timed out after 120000ms' });
        expect(sellerCalls).toBe(1);
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(reachedEnd).toBe(false);
      });
    }
  }

  const USAGE = 'data: {"id":"c1","object":"chat.completion.chunk","model":"example-model","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n';
  const CREATED = 'data: {"type":"response.created","response":{"id":"r1","status":"in_progress","output":[]}}\n\n';
  for (const [client, seller, label, first] of [
    ...([['openai-chat-completions', 'openai-chat-completions'], ['anthropic-messages', 'openai-chat-completions'],
      ['openai-responses', 'openai-chat-completions'], ['openai-responses', 'openai-responses']] as const)
      .flatMap(([client, seller]) => ([['[DONE]', ''], ['a usage chunk and [DONE]', USAGE]] as const).map(([label, first]) => [client, seller, label, first] as const)),
    ['openai-responses', 'openai-responses', 'its first event and [DONE]', CREATED],
  ] as const) {
    it(`${client} from ${seller}: ${label} before the answer: one request, and an error`, async () => {
      const { text, end } = ANSWERS[seller];
      const { reply, sellerCalls } = await chat(client, `${first}data: [DONE]\n\n${text}${end}`, undefined, { seller });
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
    });
  }

  it('openai-chat-completions: one object per line, with no blank lines between them, is a whole answer', async () => {
    const { text, end } = ANSWERS['openai-chat-completions'];
    const { reply, sellerCalls } = await chat('openai-chat-completions', `${`${text}${end}`.replace(/\n+/g, '\n')}\n`);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('stop');
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'an answer' })]);
  });

  it('openai-responses: a [DONE] after the end is part of a whole answer', async () => {
    const { text, end } = ANSWERS['openai-responses'];
    const { reply, sellerCalls } = await chat('openai-responses', `${text}${end}data: [DONE]\n\n`);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('stop');
  });

  it('anthropic-messages: its text in an event named ping, which the chat skips: one request, and an error', async () => {
    const { text, end } = ANSWERS['anthropic-messages'];
    const { reply, sellerCalls } = await chat('anthropic-messages', text.replace('event: content_block_delta', 'event: ping') + end);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('error');
    expect(reply.errorMessage).toContain('The seller did not finish the answer');
  });

  it('anthropic-messages: a ping before and in an answer is part of a whole one', async () => {
    const { text, end } = ANSWERS['anthropic-messages'];
    const ping = event('ping', {});
    const { reply, sellerCalls } = await chat('anthropic-messages', ping + text.replace('event: content_block_delta', `${ping}event: content_block_delta`) + ping + end);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('stop');
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'an answer' })]);
  });

  it('anthropic-messages: plain text and [DONE] in pings, which the chat skips, are part of a whole answer', async () => {
    const { text, end } = ANSWERS['anthropic-messages'];
    const pings = 'event: ping\ndata: still here\n\nevent: ping\ndata: [DONE]\n\n';
    const { reply, sellerCalls } = await chat('anthropic-messages', pings + text.replace('event: content_block_delta', `${pings}event: content_block_delta`) + end);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('stop');
    expect(reply.content).toEqual([expect.objectContaining({ type: 'text', text: 'an answer' })]);
  });

  it('anthropic-messages: an error whose name has a space after it: one request, and an error', async () => {
    const { reply, sellerCalls } = await chat('anthropic-messages', `${ANSWERS['anthropic-messages'].text}event: error \ndata: {"type":"error","error":{"message":"refused"}}\n\n`);
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('error');
    expect(reply.errorMessage).toContain('The seller did not finish the answer');
  });

  for (const seller of ['openai-chat-completions', 'anthropic-messages'] as const) {
    for (const [label, fails] of [['a normal close', undefined], ['the idle timeout', timedOut], ['a lost connection', lost]] as const) {
      it(`openai-responses, translated from ${seller}: half, then ${label}: one request, and an error`, async () => {
        const { reply, sellerCalls, reachedEnd } = await chat('openai-responses', ANSWERS[seller].text, fails, { seller });
        expect(sellerCalls).toBe(1);
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(reachedEnd).toBe(false);
      });
    }
  }

  for (const protocol of Object.keys(ANSWERS) as Protocol[]) {
    const { text, end } = ANSWERS[protocol];
    for (const contentType of ['text/plain', 'application/json']) {
      it(`${protocol} sent as ${contentType}: one request, and an error when it breaks off`, async () => {
        for (const [frames, fails] of [[text, undefined], [text, lost], [text + end, timedOut]] as const) {
          const { reply, sellerCalls } = await chat(protocol, frames, fails, { contentType });
          expect(sellerCalls).toBe(1);
          expect(reply.stopReason).toBe('error');
          expect(reply.errorMessage).toContain('The seller did not finish the answer');
        }
        const whole = await chat(protocol, text + end, undefined, { contentType });
        expect(whole.reply.stopReason).toBe('stop');
        expect(whole.reachedEnd).toBe(true);
      });
    }

    it(`${protocol}: finished, then silent for longer than fetch waits: one request, and an error`, async () => {
      // Fetch gives up on a silent answer after 5 minutes, and the buyer sends a comment every 30 seconds: here 1 second and 0.2.
      const dispatcher = Symbol.for('undici.globalDispatcher.1');
      const globals = globalThis as unknown as Record<symbol, { constructor: new (options: object) => { close(): Promise<void> } }>;
      await fetch('data:,');
      const usual = globals[dispatcher]!;
      const impatient = new usual.constructor({ bodyTimeout: 1_000 });
      globals[dispatcher] = impatient as never;
      const setIntervalFor = globalThis.setInterval;
      const intervals = vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) => setIntervalFor(run, ms === 30_000 ? 200 : ms)) as never);
      cleanups.push(() => impatient.close(), () => { intervals.mockRestore(); globals[dispatcher] = usual; });

      const { reply, sellerCalls, reachedEnd } = await chat(protocol, text + end, timedOut, { silentMs: 1_800 });
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
      expect(reachedEnd).toBe(false);
    }, 20_000);
  }

  // What of a seller's error survives translation is told; the word the chat repeats a request on is not.
  for (const [label, error, told] of [
    ['in a list', ['invalid input'], 'invalid input'],
    ['that says why, with a code of server_error', { code: 'server_error', message: 'invalid input' }, 'invalid input'],
    ['of a code no Responses client gets', { code: 'unknown_vendor_code' }, 'The seller did not finish the answer'],
    ['of nothing any client gets', { note: 'invalid input' }, 'The seller did not finish the answer'],
  ] as const) {
    it(`openai-responses, translated from openai-chat-completions: half, then an error ${label}: one request, and an error`, async () => {
      const { reply, sellerCalls, later } = await chat('openai-responses', `${ANSWERS['openai-chat-completions'].text}data: ${JSON.stringify({ error })}\n\n`, undefined, { seller: 'openai-chat-completions' });
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain(told);
      expect(reply.errorMessage).not.toContain('server_error');
      expect(JSON.stringify(reply.content)).toContain('an answer');
      expect(sellerCalls).toBe(1);
      expect(later().sellerCalls).toBe(1);
    });
  }

  for (const failure of [
    { error: ['server_error'], message: 'invalid input' },
    { error: { error: 'server_error' }, message: 'invalid input' },
    { error: 'server_error', message: 'invalid input' },
    { error: 'server_error', message: ['invalid input'] },
    { error: 'server_error', message: { message: 'invalid input' } },
    { error: ['server_error'], message: ['invalid input'] },
    { error: { error: 'server_error' }, message: { message: 'invalid input' } },
    { error: ['invalid input'], message: ['upstream/timeout'] },
    { error: ['server_error', 'invalid input'] },
    { error: { message: ['HTTP 503: server_error', 'invalid input'] } },
    { error: { message: ['HTTP 503: overloaded', 'invalid input'] } },
    { error: { message: ['HTTP 503: 超时', 'invalid input'] } },
    { message: 'HTTP 403: rateLimitExceeded', error: { message: ['Daily quota exceeded: invalid input'] } },
    { message: 'HTTP 403: RATE_LIMIT_EXCEEDED', error: { message: ['invalid input'] } },
    { message: 'HTTP 403 Forbidden (HTTP 503)', error: { message: ['invalid input'] } },
  ]) for (const client of ['anthropic-messages', 'openai-responses'] as const) {
    it(`${client}, translated from openai-chat-completions: half, then ${JSON.stringify(failure)}: one request, and the message`, async () => {
      const { text } = ANSWERS['openai-chat-completions'];
      const usage = 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n';
      const { reply, later } = await chat(client, `${text}${usage}data: ${JSON.stringify(failure)}\n\n`, undefined, { seller: 'openai-chat-completions' });
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('invalid input');
      expect(later().sellerCalls).toBe(1);
    });
  }

  for (const [status, message] of [['HTTP/1.1 503', 'refused'], ['HTTP 503', 'Invalid.'], ['HTTP/1.1 503 Service Unavailable', 'HTTP 403 Forbidden'], ['HTTP/1.1 503 Service Unavailable', 'HTTP 403 FORBIDDEN'], ['HTTP/1.1 503 Service Unavailable', 'HTTP 403 Access-denied'], ['HTTP/1.1 503 Service Unavailable', 'HTTP 403 Forbidden (403)'], ['HTTP/1.1 503 Service Unavailable', 'HTTP 403 Forbidden (HTTP 408)'], ['the server is busy', 'HTTP/1.1 401 Unauthorized']] as const) for (const client of ['anthropic-messages', 'openai-responses'] as const) {
    it(`${client}, translated from openai-chat-completions: half, then ${message} beside ${status}: one request, and the message`, async () => {
      const { text } = ANSWERS['openai-chat-completions'];
      const usage = 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n';
      const { reply, later } = await chat(client, `${text}${usage}data: ${JSON.stringify({ error: { message: [status] }, message })}\n\n`, undefined, { seller: 'openai-chat-completions' });
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain(message);
      expect(later().sellerCalls).toBe(1);
    });
  }

  for (const client of ['anthropic-messages', 'openai-responses'] as const) {
    for (const failure of [
      { error: ['server_error'] },
      { error: ['HTTP/1.1 503'] },
      { error: ['HTTP 503 / HTTP 503'] },
      { error: ['HTTP 503 (503)'] },
      { error: ['HTTP 503: timeout'] },
      { error: ['HTTP 403: timeout'] },
      { message: 'HTTP 403: RATE_LIMIT_EXCEEDED', error: { message: [] } },
      { message: 'HTTP 403: RATE_LIMIT_EXCEEDED', error: { message: '' } },
      { error: { error: 'server_error' } },
      { error: ['HTTP/503'] },
      { error: { error: 'upstream/timeout' } },
      { error: [{ message: 'invalid_prompt', error: 'HTTP/503\u0000' }] },
      { error: ['upstream/timeout\u0000'], message: ['invalid_prompt'] },
      { error: 'upstream/timeout', message: '\u200b' },
      { error: 'upstream/timeout', message: '\ufe0f' },
      { error: 'upstream/timeout', message: ['\u0000'] },
      { error: ['upstream/timeout\t!'], message: '\u200b' },
      { error: [{ message: '\u0000', error: 'HTTP/503\u000b!' }] },
      { error: [{ message: '\u0000', error: 'HTTP/503\u034f' }] },
      { error: ['upstream/timeout\ufe0f'] },
      ...['\u000b', '\f', '\t', '\r\n', '\u00a0'].map((blank) => ({ error: [`upstream/${blank}timeout`], message: ['invalid_prompt'] })),
    ]) {
      const shown = JSON.stringify(failure).replace(/[^ -~]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
      it(`${client}, translated from openai-chat-completions: half, then only a code in ${shown}: one request, and an error`, async () => {
        const { text } = ANSWERS['openai-chat-completions'];
        const usage = 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n';
        const { reply, later } = await chat(client, `${text}${usage}data: ${JSON.stringify(failure)}\n\n`, undefined, { seller: 'openai-chat-completions' });
        expect(reply.stopReason).toBe('error');
        expect(reply.errorMessage).toContain('The seller did not finish the answer');
        expect(later().sellerCalls).toBe(1);
      });
    }
  }

  for (const [label, failure] of [['response.failed with empty data', 'event: response.failed\ndata: {}\n\n'], ['an error with no type', 'event: error\ndata: {"message":"x"}\n\n']] as const) {
    it(`openai-responses: half, then ${label}: one request, and an error`, async () => {
      const { reply, sellerCalls } = await chat('openai-responses', ANSWERS['openai-responses'].text + failure);
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
    });
  }

  for (const name of ['', 'event: error\n']) {
    const sent = (error: object) => `${ANSWERS['openai-responses'].text}${name}data: ${JSON.stringify({ error })}\n\n`;
    const label = `openai-responses: half, then an error object with no type${name && ', named'}`;
    it(`${label}: one request, and the seller's own text`, async () => {
      const { reply, sellerCalls } = await chat('openai-responses', sent({ message: 'upstream refused' }));
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('upstream refused');
    });

    it(`${label}, that the context is full: the chat compacts and finishes`, async () => {
      const { later } = await chat('openai-responses', sent({ code: 'context_length_exceeded', message: "This model's maximum context length is 8000 tokens" }));
      // The refused request, the summary, and the request again; the chat goes on after the prompt has returned.
      await vi.waitFor(() => expect(later()).toMatchObject({ sellerCalls: 3, reply: { stopReason: 'stop' } }), { timeout: 5_000 });
    });
  }

  it('openai-responses: output, [DONE] and response.failed: one request, and an error', async () => {
    const { reply, sellerCalls, reachedEnd } = await chat('openai-responses', `${ANSWERS['openai-responses'].text}data: [DONE]\n\n`
      + event('response.failed', { response: { id: 'r1', status: 'failed', error: { code: 'invalid_prompt', message: 'upstream refused' } } }));
    expect(sellerCalls).toBe(1);
    expect(reply.stopReason).toBe('error');
    expect(reply.errorMessage).toContain('upstream refused');
    expect(reachedEnd).toBe(false);
  });
});
