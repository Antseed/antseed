import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@mariozechner/pi-ai';
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, SettingsManager } from '@mariozechner/pi-coding-agent';
import { AntseedRequestError, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest } from '@antseed/node';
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

  /** One message in a desktop chat whose seller sends `frames` first, then closes, or `fails` as the buyer sees it. Any later request gets a whole answer. */
  async function chat(protocol: Protocol, frames: string, fails?: () => Error, options: {
    /** The seller's protocol, when the buyer translates. */
    seller?: Protocol;
    contentType?: string;
    /** How long the seller is silent after `frames`. */
    silentMs?: number;
  } = {}) {
    const { seller = protocol, contentType = 'text/event-stream', silentMs = 0 } = options;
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
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());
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
        expect(reachedEnd).toBe(false);
      });
    }
  }

  for (const protocol of Object.keys(ANSWERS) as Protocol[]) {
    it(`${protocol}: a stream with no bytes: one request, and an error`, async () => {
      const { reply, sellerCalls, reachedEnd } = await chat(protocol, '');
      expect(sellerCalls).toBe(1);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
      expect(reachedEnd).toBe(false);
    });
  }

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
