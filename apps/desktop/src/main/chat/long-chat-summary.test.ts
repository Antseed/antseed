import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentSession, SessionManager } from '@mariozechner/pi-coding-agent';

import './testing/without-electron.js';
import type { gateway as testGateway } from './testing/gateway-service.js';
import type { RegisterPiChatHandlersOptions } from './engine-types.js';

// Chats live under a temporary folder, never the user's own: set before the store's paths are read.
const home = mkdtempSync(path.join(tmpdir(), 'long-chat-'));
// The same for the home folder: pi adds the skills found there to the system prompt, and the chats here are sized to fit or not.
process.env.HOME = home;
process.env.ANTSEED_DESKTOP_ATTACH_ONLY = '1';
process.env.ANTSEED_DESKTOP_CONNECT_DATA_DIR = home;
const { gateway } = await import('../gateway/service.js') as unknown as { gateway: typeof testGateway };
const { CHAT_AGENT_DIR, CHAT_SESSIONS_DIR, PiConversationStore } = await import('./conversation-store.js');
const { createStreamingAdapter } = await import('@antseed/node');
const { registerPiChatHandlers } = await import('./engine.js');
const { PRIVATE_REQUIRED_ERROR } = await import('./privacy-gate.js');
assert.ok(CHAT_SESSIONS_DIR.startsWith(home));
after(() => rmSync(home, { recursive: true, force: true }));

type Seller = {
  /** Input tokens the seller counts for the whole chat; a summarized one counts 21,000. */
  used?: number;
  /** Refuses a longer prompt, or with 0 every message. */
  limit?: number;
  /** How long each summary takes in ms. */
  summaryMs?: number[];
  failSummaries?: boolean;
  /** How the request for a summary with this number, from 1, ends: cut off at its limit, with thoughts and no words, or after some words without an ending, as when a connection closes. */
  summaryEnds?: (request: number) => 'length' | 'blank' | 'closed' | undefined;
  /** A seller of Anthropic Messages answers, translated as the gateway does. The message with this number, from 1, gets only some words and ends with this reason. */
  messagesEnds?: (message: number) => string | undefined;
  /** How long each reply takes in ms. */
  replyMs?: number;
  /** The models the gateway lists, by window. Each then counts the prompt itself, and refuses one that is too long. Changed later, it is another seller's window, which the list doesn't show. */
  windows?: Record<string, number>;
  /** How many old questions the chat has, of about 9,000 tokens each. */
  old?: number;
  /** Whether no seller takes a request. */
  unserved?: () => boolean;
  /** Also refuses a prompt that leaves no room for the reply it asks for. */
  strict?: boolean;
  /** The replies count no tokens. */
  uncounted?: boolean;
  /** Words every summary repeats if it was given them. */
  remembers?: string;
  /** Answers a chat longer than its window too, and reports all its tokens. */
  silent?: boolean;
  /** The window of the seller that answers, when it is not the model's smallest. Null when it announces none, beside a seller with the model's. */
  sellerWindow?: number | null;
  /** Whether the reply to this message, from 1, names its seller. */
  sellerNamed?: (message: number) => boolean;
  /** How many of the oldest questions went out in Private. */
  oldPrivate?: number;
  /** What each old reply cost. */
  oldCost?: number;
  /** Where the seller puts an image, instead of sending it. */
  imageUrl?: string;
  /** How long the list of models takes, in ms. */
  listMs?: number;
  /** The chat has no title yet, and one takes this long, in ms. */
  titleMs?: number;
  /** Prompt tokens of each reply that came from the seller's cache. */
  cached?: number;
  /** How long each request's summary is, in characters: pi asks for one in two halves when it ends within a turn. */
  summaryLength?: number;
  /** How long a reply is, in characters. */
  replyLength?: number;
  /** Tokens the last old reply counted. */
  counted?: number;
  /** How the first summaries fail: with this status, after this long. The next ones are answered. */
  summaryFailures?: Array<{ status: number; ms: number }>;
  /** The message with this number, from 1, finds its seller overloaded. */
  overloaded?: number;
  /** The messages with these numbers get some words, then the connection to their seller breaks off. */
  brokenOff?: (message: number) => boolean;
  /** How long each old question is, in characters. */
  sizes?: number[];
  /** How many images each old question has, of about 1,200 tokens each. */
  images?: number;
  /** The model takes no images. */
  textOnly?: boolean;
  /** The longest reply the seller announces. */
  maxOutput?: number;
  /** Characters per token, as the seller counts them. */
  density?: number;
  /** The tools question A is answered with, once or this many times in a row. */
  tools?: Array<{ name: string; arguments: object }>;
  rounds?: number;
};
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/**
 * A stored chat of 20 long questions with short replies, on a local server that
 * plays the seller, driven by the app's own chat engine and pi. Unless the
 * gateway lists models, their window is the default: 200,000 tokens.
 */
async function longChat(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], failSummaries = false, summaryEnds, messagesEnds, replyMs = 0, windows, old = 20, unserved, strict, uncounted, summaryLength = 0, remembers, silent, sellerWindow, sellerNamed = () => true, oldPrivate = 0, oldCost = 0, imageUrl, listMs = 0, titleMs, cached = 0, replyLength = 0, counted = 1_010, summaryFailures = [], overloaded, brokenOff, sizes, images = 0, textOnly, maxOutput, density = 4, tools, rounds }: Seller) {
  const requests: string[] = [];
  /** Everything sent to the window. */
  const shown: Array<{ channel: string; payload: unknown }> = [];
  /** Everything each message carried. */
  const bodies: string[] = [];
  /** The longest reply each message asked for. */
  const replyLimits: number[] = [];
  const announced = { ...windows };
  /** Everything each summary was written from. */
  const summarized: string[] = [];
  let lists = 0;
  let reported = 0;
  let summaries = 0;
  let toolRounds = 0;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/v1/models') {
      lists += 1;
      await sleep(listMs);
    }
    if (req.url === '/v1/models' && windows) {
      return json(200, { data: Object.entries(announced).map(([model, window]) => ({
        id: model, type: 'text', ...(sellerWindow === null ? { peers: [{ peerId: '0xABC' }, { peerId: '0xDEF', capabilities: { contextWindow: window } }] } : { context_length: window }), ...(sellerWindow ? { peers: [{ peerId: '0xABC', capabilities: { contextWindow: sellerWindow } }] } : {}), ...(maxOutput ? { max_output_tokens: maxOutput } : {}), architecture: { input_modalities: textOnly ? ['text'] : ['text', 'image'] },
      })) });
    }
    if (req.url === '/v1/images/generations') {
      requests.push('image');
      await sleep(replyMs);
      return json(200, { data: [imageUrl ? { url: imageUrl } : { b64_json: PIXEL }] });
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const body = JSON.parse(raw) as { model: string; max_tokens: number; messages: Array<{ content: unknown }>; stream?: boolean };
    if (!body.stream) {
      requests.push('title');
      await sleep(titleMs);
      return json(200, { choices: [{ message: { role: 'assistant', content: 'A fine title' } }] });
    }
    // In the middle of a turn, the last message is what a tool answered.
    const asked = /question \w+/.exec(JSON.stringify(body.messages.at(-1)?.content))?.[0];
    const question = asked ?? (tools && 'question A');
    const summary = raw.includes('<conversation>');
    if (!summary) replyLimits.push(body.max_tokens);
    requests.push(summary ? 'summary' : String(question));
    const ends = summary ? summaryEnds?.(requests.filter((request) => request === 'summary').length) : undefined;
    if (unserved?.()) return json(400, { error: { message: 'no seller for this', type: 'invalid_request_error' } });
    const failure = summary ? summaryFailures[requests.filter((request) => request === 'summary').length - 1] : undefined;
    if (failure) {
      await sleep(failure.ms);
      res.setHeader('retry-after-ms', '50');
      return json(failure.status, { error: { message: 'no summary now', type: 'invalid_request_error' } });
    }
    const tokens = Math.ceil(raw.length / density);
    if (windows && !silent && tokens + (strict ? body.max_tokens : 0) > windows[body.model]!) {
      return json(400, { error: { message: `This model's maximum context length is ${windows[body.model]} tokens. However, you requested about ${tokens} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
    }
    const long = body.messages.length > 25;
    if (summary) {
      summarized.push(raw);
      await sleep(summaryMs[summaries++] ?? 0);
      if (failSummaries) return json(400, { error: { message: 'no summary today', type: 'invalid_request_error' } });
    } else {
      bodies.push(raw);
      await sleep(replyMs);
      if (bodies.length === overloaded) return res.writeHead(503, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end('{"error":{"message":"overloaded"}}');
      if (brokenOff?.(bodies.length)) {
        const broken = (choice: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, ...choice }], usage: { prompt_tokens: 700, completion_tokens: 30, total_tokens: 730 } })}\n\n`;
        return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`${broken({ delta: { role: 'assistant', content: `partial ${question} WRONG` } })}${broken({ delta: {}, finish_reason: 'network_error' })}data: [DONE]\n\n`);
      }
      if ((long && used > limit) || limit === 0) {
        return json(400, { error: { message: `This model's maximum context length is ${limit} tokens. However, you requested about ${used} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
      }
    }
    const chunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
    const input = windows ? tokens : long ? used : 21_000;
    const text = summary ? `the summary${remembers && raw.includes(remembers) ? ` ${remembers}` : ''}`.padEnd(summaryLength, ' s') : `reply to ${question}`.padEnd(replyLength, ' b');
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(sellerWindow !== undefined && sellerNamed(bodies.length) ? { 'x-antseed-peer-id': 'abc' } : {}) });
    const reason = summary ? undefined : messagesEnds?.(bodies.length);
    if (reason) {
      reported += input + 50;
      const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-chat-completions', fallbackModel: 'm' })!;
      const frames = [
        { type: 'message_start', message: { id: 'x', model: 'm', content: [], usage: { input_tokens: input, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `half a reply to ${question}` } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 50 } },
        { type: 'message_stop' },
      ].map((frame) => new TextEncoder().encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`));
      const translated = [...frames, new Uint8Array(0)].flatMap((data, n) => adapter.adaptChunk({ requestId: 'x', data, done: n === frames.length }));
      return res.end(Buffer.concat(translated.map((part) => part.data)));
    }
    const calls = !summary && question === 'question A' && (rounds ? toolRounds < rounds : asked) ? tools : undefined;
    if (calls) toolRounds += 1;
    reported += input + 50;
    res.end([
      chunk({ choices: [{ index: 0, delta: calls
        ? { role: 'assistant', tool_calls: calls.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
        : { role: 'assistant', ...(ends === 'blank' ? { content: ' \n', reasoning_content: 'a long thought' } : { content: text }) } }] }),
      ...(ends === 'closed' ? [] : [chunk({ choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : ends === 'length' ? 'length' : 'stop' }] })]),
      ...(uncounted ? [] : [chunk({ choices: [], usage: { prompt_tokens: input, completion_tokens: 50, total_tokens: input + 50, prompt_tokens_details: { cached_tokens: cached } } })]),
      ...(ends === 'closed' ? [] : ['data: [DONE]\n\n']),
    ].join(''));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(CHAT_SESSIONS_DIR, { recursive: true });
  const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
  manager.appendModelChange('antseed-gateway', 'm');
  if (titleMs === undefined) manager.appendSessionInfo('Already named');
  const start = Date.now() - 1_000_000;
  for (let i = 0; i < old; i++) {
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `old ${i} `.padEnd(sizes?.[i] ?? 36_000, 'a') }, ...Array.from({ length: images }, () => ({ type: 'image' as const, data: 'A'.repeat(4_800), mimeType: 'image/png' }))], timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: i === old - 1 ? counted : 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: oldCost } },
      ...(i < oldPrivate ? { meta: { privacy: 'private' } } : {}),
    });
  }
  const id = manager.getSessionId();

  Object.assign(gateway, { origin, privacy: 'anonymous' });
  const handlers = new Map<string, (event: null, ...args: unknown[]) => Promise<unknown>>();
  let replyShown = () => {};
  let onShown = (_channel: string) => {};
  const engine = registerPiChatHandlers({
    ipcMain: { handle: (channel: string, handler: (event: null, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } as unknown as RegisterPiChatHandlersOptions['ipcMain'],
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel, payload) => {
      shown.push({ channel, payload: structuredClone(payload) });
      if (channel === 'chat:ai-stream-done') replyShown();
      onShown(channel);
    },
    appendSystemLog: () => {},
  });
  return {
    requests,
    /** What the window got over this channel. */
    events: (channel: string) => shown.filter((event) => event.channel === channel).map(({ payload }) => payload as { message: { content: unknown[] }; replacedTurns?: number[] }),
    summarized,
    /** How often the list of models was asked for. */
    lists: () => lists,
    whenShown: (listener: typeof onShown) => { onShown = listener; },
    /** Whether the chat's file exists. */
    exists: () => existsSync(manager.getSessionFile()!),
    /** The chat's file. */
    saved: () => readFileSync(manager.getSessionFile()!, 'utf8'),
    /** What the tools answered, as saved in the chat. */
    results: () => readFileSync(manager.getSessionFile()!, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { message?: { role: string; content: Array<{ text: string }> } }).message)
      .filter((message) => message?.role === 'toolResult').map((message) => message!.content.map((block) => block.text).join('')),
    bodies,
    replyLimits,
    /** All tokens the seller has reported. */
    reported: () => reported,
    engine,
    /** As the Telegram bridge sends: without the window's privacy options. */
    send: (question: string) => engine.sendMessageStream(id, question),
    /** As the window sends, once the user chose to carry what went out in Private into Anonymous. */
    sendAllowed: (question: string) => handlers.get('chat:ai-send-stream')!(null, id, question, undefined, undefined, undefined, { allowPrivateHistory: true }) as Promise<{ ok: boolean }>,
    /** As the window sends a message with this many images. */
    sendImages: (question: string, images: number) => handlers.get('chat:ai-send-stream')!(null, id, question, undefined, Array.from({ length: images }, (_, n) => ({
      id: `image-${n}`, name: `${n}.png`, mimeType: 'image/png', size: 70, kind: 'image', status: 'ready', image: { type: 'image', data: PIXEL, mimeType: 'image/png' },
    }))) as Promise<{ ok: boolean }>,
    /** The images saved for the chat. */
    savedImages: () => { const folder = path.join(CHAT_SESSIONS_DIR, '..', 'attachments', id); return existsSync(folder) ? readdirSync(folder) : undefined; },
    /** Resolves once the window shows the reply and can send again. */
    sendUntilShown: (question: string) => new Promise<void>((resolve, reject) => {
      replyShown = resolve;
      engine.sendMessageStream(id, question).catch(reject);
    }),
    /** What the list of chats says it cost. */
    cost: async () => (await new PiConversationStore().list()).find((chat) => chat.id === id)!.totalEstimatedCostUsd,
    /** Draws an image, then goes back to the text model. */
    addImage: async (meta?: object) => {
      const store = new PiConversationStore();
      await store.appendImageGeneration(id, 'draw a cat', '<generated-image id="1" mime="image/png" name="cat.png">', 'an-image-model', meta);
      await store.setModel(id, 'm');
    },
    stop: () => engine.abort(id),
    /** Deletes this chat, or what the window sends in place of its id. */
    remove: (sent: unknown = id) => handlers.get('chat:ai-delete-conversation')!(null, sent) as Promise<{ ok: boolean }>,
    generateImage: () => handlers.get('chat:generate-image')!(null, { conversationId: id, prompt: 'draw a cat', model: 'an-image-model' }) as Promise<{ ok: boolean; error?: string }>,
    /** The chat, read again as after a restart. */
    messages: async () => (await new PiConversationStore().get(id))!.messages,
    /** The tokens it used, in the chat and in the list of chats. */
    usage: async () => {
      const store = new PiConversationStore();
      return [(await store.get(id))!.usage, (await store.list()).find((chat) => chat.id === id)!.totalTokens] as const;
    },
    /** The same, only the words of its new messages. */
    reopened: async () => (await new PiConversationStore().get(id))!.messages
      .map((message) => (typeof message.content === 'string' ? message.content : message.content.map((block) => ('text' in block ? block.text ?? '' : '')).join('')))
      .filter((text) => text.includes('question')),
  };
}

const until = async (done: () => boolean) => {
  for (const start = Date.now(); !done(); await sleep(5)) assert.ok(Date.now() - start < 5_000, 'waited too long');
};
/** Fails instead of waiting for something that never ends. */
const ended = <T>(what: Promise<T>): Promise<T> => Promise.race([what, sleep(3_000, undefined, { ref: false }).then(() => assert.fail('never ended'))]);

test('a long chat is summarized once, before the next message, and keeps its newest reply', async (t) => {
  const chat = await longChat(t, { summaryMs: [600, 0] });
  await chat.send('question A');
  await chat.send('question B');
  await sleep(700);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B', 'reply to question B']);
});

test('a message refused as too long is sent once more after a summary, and its reply is shown and kept', async (t) => {
  const chat = await longChat(t, { limit: 180_000 });
  assert.equal((await chat.send('question A')).ok, true);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A']);
  assert.deepEqual(chat.events('chat:ai-stream-error'), []);
  assert.match(JSON.stringify(chat.events('chat:ai-done')), /reply to question A/);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', 'question B']);
});

test('a message refused again after its summary fails, with nothing more sent', async (t) => {
  const chat = await longChat(t, { limit: 0 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /maximum context length/);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A']);
});

test('a turn whose tools fill the window is summarized and goes on, each time it is refused', async (t) => {
  const file = path.join(home, 'long.txt');
  // The last summary keeps as much as the first could: keeping less each time takes one more.
  for (const [lines, rounds, summaries] of [[1_900, 3, 1], [1_900, 9, 2], [900, 24, 2]] as const) {
    writeFileSync(file, 'a line of text\n'.repeat(lines));
    const chat = await longChat(t, { old: 5, counted: 45_000, windows: { m: 64_000 }, tools: [{ name: 'read', arguments: { path: file } }], rounds });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, `${rounds}: ${error}`);
    // Each summary is written in one or two requests, by where it ends.
    assert.equal(chat.requests.filter((request, n) => request === 'summary' && chat.requests[n - 1] !== 'summary').length, summaries, chat.requests.join());
    // No tool ran twice, and the reply shows all of them.
    assert.equal(chat.results().length, rounds);
    const done = chat.events('chat:ai-done').map(({ message }) => JSON.stringify(message.content));
    assert.equal(done.length, 1);
    assert.equal(done[0]!.split('"tool_use"').length - 1, rounds);
    assert.match(done[0]!, /reply to question A/);
    assert.deepEqual(chat.events('chat:ai-stream-error'), []);
    await sleep(300);
    assert.equal(chat.requests.at(-1), 'question A');
  }
});

test('Stop, quitting and a new message during the summary after a refusal end it, and nothing is written later', async (t) => {
  for (const how of ['Stop', 'quitting', 'a new message']) {
    const chat = await longChat(t, { limit: 180_000, summaryMs: [400, 0] });
    const refused = chat.send('question A');
    await until(() => chat.requests.includes('summary'));
    if (how === 'Stop') await ended(chat.stop());
    if (how === 'quitting') chat.engine.stopSummaries();
    if (how === 'a new message') assert.equal((await ended(chat.send('question B'))).ok, true);
    assert.equal((await ended(refused)).stopReason?.kind, 'aborted', how);
    const saved = chat.saved();
    await sleep(600);
    assert.deepEqual(chat.requests, ['question A', 'summary', ...(how === 'a new message' ? ['summary', 'question B'] : [])], how);
    assert.equal(chat.saved(), saved, how);
    assert.deepEqual(await chat.reopened(), ['question A', ...(how === 'a new message' ? ['question B', 'reply to question B'] : [])], how);
  }
});

test('a refusal that is saved a moment later is still followed by a summary', async (t) => {
  const chat = await longChat(t, { limit: 180_000 });
  // pi hands on and saves each event after its extensions had it.
  const session = AgentSession.prototype as unknown as { _emitExtensionEvent: (event: { type: string }) => Promise<void> };
  const emit = session._emitExtensionEvent;
  t.mock.method(session, '_emitExtensionEvent', async function (this: typeof session, event: { type: string }) {
    await emit.call(this, event);
    if (event.type === 'message_end') await sleep(20);
  });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A']);
});

test('when the seller is overloaded, also before or after such a summary, the run waits for the next try, and its reply is shown and kept', async (t) => {
  for (const [name, seller, requests] of [
    ['after', { limit: 180_000, overloaded: 2 }, ['question A', 'summary', 'question A', 'question A']],
    ['before', { limit: 180_000, overloaded: 1 }, ['question A', 'question A', 'summary', 'question A']],
    ['no summary', { overloaded: 1 }, ['question A', 'question A']],
  ] satisfies Array<[string, Seller, string[]]>) {
    const chat = await longChat(t, seller);
    assert.equal((await chat.send('question A')).ok, true, name);
    assert.deepEqual(chat.requests, requests, name);
    assert.match(JSON.stringify(chat.events('chat:ai-done')), /reply to question A/, name);
    assert.deepEqual(chat.events('chat:ai-stream-error'), [], name);
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A'], name);
  }
});

/** The chat settings a person can change, for one test. */
const settings = (t: TestContext, values: object) => {
  const file = path.join(CHAT_AGENT_DIR, 'settings.json');
  mkdirSync(CHAT_AGENT_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(values));
  t.after(() => rmSync(file));
};

test('an overload after a summary is no answer: refused again, the chat gets no second summary', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const chat = await longChat(t, { limit: 0, overloaded: 2 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /maximum context length/);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', 'question A']);
  assert.equal(chat.saved().split('"type":"compaction"').length - 1, 1);
});

test('the words of a try that broke off go once the next one answers, and what tools did before stays', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const file = path.join(home, 'short.txt');
  writeFileSync(file, 'exact value');
  const tools = [{ name: 'read', arguments: { path: file } }];
  for (const [name, seller, replaced] of [
    ['one try', { brokenOff: (n) => n === 1 }, [[0]]],
    ['two tries', { brokenOff: (n) => n < 3 }, [[0, 1]]],
    ['before and after a tool', { brokenOff: (n) => n !== 2 && n !== 4, tools, rounds: 1 }, [[0], [2]]],
  ] satisfies Array<[string, Seller, number[][]]>) {
    const chat = await longChat(t, { old: 1, ...seller });
    assert.equal((await chat.send('question A')).ok, true, name);
    // The window hears which tries to take away.
    assert.deepEqual(chat.events('chat:ai-reply-meta').flatMap(({ replacedTurns }) => (replacedTurns ? [replacedTurns] : [])), replaced, name);
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A'], name);
    assert.equal((await chat.messages()).filter((message) => JSON.stringify(message.content).includes('"tool_use"')).length, 'tools' in seller ? 1 : 0, name);
  }
});

test('the tokens of a hidden try still count for the chat, also in the list of chats', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const chat = await longChat(t, { old: 1, brokenOff: (n) => n === 1 });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
  // The failed try is saved with pi's own counts only.
  const failed = chat.saved().split('\n').find((line) => line.includes('WRONG'))!;
  assert.match(failed, /"input":700,"output":30/);
  assert.doesNotMatch(failed, /inputTokens/);
  // The old reply, that try, and the answer.
  const [inputTokens, outputTokens] = [1_000 + 700 + 21_000, 10 + 30 + 50];
  const totalTokens = inputTokens + outputTokens;
  assert.deepEqual(await chat.usage(), [{ inputTokens, outputTokens, totalTokens }, totalTokens]);
});

test('a chat counts all tokens it used, also those of a summary, those a summary replaced and cached ones', async (t) => {
  const chat = await longChat(t, { cached: 5_000 });
  assert.equal((await chat.send('question A')).ok, true);
  const before = 20 * 1_010 + 185_050;
  assert.equal((await chat.usage())[1], before);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
  // The summary and the reply after it used 21,050 each.
  const total = before + 2 * 21_050;
  assert.deepEqual(await chat.usage(), [{ inputTokens: 20 * 1_000 + 180_000 + 2 * 16_000, outputTokens: 20 * 10 + 150, totalTokens: total }, total]);
  assert.equal(total, 20 * 1_010 + chat.reported());
});

test('the list of chats names a cost only when all the tokens it counts have one', async (t) => {
  const chat = await longChat(t, { old: 2, oldCost: 0.25 });
  await chat.addImage({ estimatedCostUsd: 0.5 });
  assert.equal(await chat.cost(), 1);
  assert.equal((await chat.send('question A')).ok, true);
  assert.ok((await chat.usage())[1] > 2 * 1_010);
  assert.equal(await chat.cost(), undefined);
});

test('both halves of a split summary count in the tokens of the chat', async (t) => {
  const { chat } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 } });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  const total = 3 * 1_010 + chat.reported();
  assert.equal((await chat.usage())[0].totalTokens, total);
  assert.equal((await chat.usage())[1], total);
});

test('a chat too long for the model to summarize at once is not sent for a summary', async (t) => {
  // As after a switch from a model with a larger window: what it can't read doesn't fit after a summary either.
  const chat = await longChat(t, { windows: { m: 32_000 }, old: 7, counted: 63_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /even with a summary\. Choose a model with a larger context window/);
  assert.deepEqual(chat.requests, ['question A']);
});

test('a summary leaves more of a chat that the model could not read at once, also in a refused turn', async (t) => {
  // 12,000 tokens in each question but the last.
  const chat = await longChat(t, { windows: { m: 32_000 }, old: 4, sizes: [48_000, 48_000, 48_000, 36_000], counted: 45_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['summary', 'question A']);
  for (const [n, kept] of [false, false, true, true].entries()) assert.equal(chat.bodies.at(-1)!.includes(`old ${n} `), kept, String(n));

  const { chat: refused } = await readingChat(t, 1, 3_000, { windows: { m: 32_000 }, old: 4, sizes: [48_000, 48_000, 48_000, 36_000] });
  assert.equal((await refused.send('question A')).ok, true);
  assert.deepEqual(refused.requests, ['question A', 'summary', 'question A', 'question A']);
  for (const part of ['old 2 ', 'question A', 'exact value 0']) assert.ok(refused.bodies.at(-1)!.includes(part), part);
});

/** Reads two files, which fill a window of 32,000 tokens. The seller answers all the same, from what it can read. */
const partialChat = async (t: TestContext, seller: Seller = {}) => (await readingChat(t, 2, 6_000, { windows: { m: 32_000 }, silent: true, old: 2, ...seller })).chat;

test('a reply from a seller that silently left out part of the chat is replaced after a summary', async (t) => {
  const chat = await partialChat(t);
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  assert.ok(!chat.bodies.at(-1)!.includes('reply to question A'));
  // Only the new reply shows, in the window and when opened again, after what the tools did.
  assert.deepEqual(chat.events('chat:ai-reply-meta').flatMap(({ replacedTurns }) => (replacedTurns ? [replacedTurns] : [])), [[1]]);
  const [done, ...more] = chat.events('chat:ai-done').map(({ message }) => JSON.stringify(message.content));
  assert.equal(more.length, 0);
  assert.equal(done!.split('reply to question A').length, 2);
  assert.equal(done!.split('"tool_use"').length, 3);
  assert.deepEqual(await chat.reopened(), ['reply to question A']);
  // Its tokens were used all the same.
  assert.equal((await chat.usage())[1], 2 * 1_010 + chat.reported());
  // Nor does it reach the next message.
  assert.equal((await chat.send('question B')).ok, true);
  assert.equal(chat.bodies.at(-1)!.split('reply to question A').length, 2);
});

test('such a reply stays when nothing replaces it', async (t) => {
  // No summary makes the question fit, also not before the next one.
  const long = await longChat(t, { windows: { m: 32_000 }, silent: true, old: 1, sizes: [100] });
  for (const question of ['question A', 'question B']) {
    const { ok, error } = await long.send(question.padEnd(140_000, ' a'));
    assert.equal(ok, true, error);
    assert.equal((await long.messages()).filter((message) => JSON.stringify(message.content).includes(`reply to ${question}`)).length, 1);
  }
  assert.deepEqual(long.requests, ['question A', 'question B']);
  assert.ok(long.bodies.at(-1)!.includes('reply to question A'));
  assert.deepEqual(long.events('chat:ai-stream-error'), []);

  // The summary fails, or the request after it.
  const unsummarized = await partialChat(t, { failSummaries: true });
  assert.equal((await unsummarized.send('question A')).ok, true);
  assert.deepEqual(await unsummarized.reopened(), ['question A', 'reply to question A']);
  let asked = 0;
  const unanswered = await partialChat(t, { unserved: () => (asked += 1) === 5 });
  assert.match((await unanswered.send('question A')).error!, /no seller for this/);
  assert.equal(unanswered.requests.at(-1), 'question A');
  assert.ok((await unanswered.reopened()).includes('reply to question A'));

  // Summaries are turned off.
  settings(t, { compaction: { enabled: false } });
  const off = await partialChat(t);
  assert.equal((await off.send('question A')).ok, true);
  assert.deepEqual(off.requests, ['question A', 'question A']);
  assert.deepEqual(await off.reopened(), ['question A', 'reply to question A']);
});

test('a seller that counts too much after the summary too gets no second one', async (t) => {
  const chat = await partialChat(t, { density: 1.8 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  assert.deepEqual(await chat.reopened(), ['reply to question A']);
});

test('a reply stays when its seller has a larger window than the model\'s smallest', async (t) => {
  const chat = await partialChat(t, { sellerWindow: 64_000 });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question A']);
});

test('a reply stays when its seller announces no window, whatever another seller announces', async (t) => {
  const chat = await partialChat(t, { sellerWindow: null });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question A']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
});

test('a reply that names no seller is not judged by the window of the one before it', async (t) => {
  const chat = await partialChat(t, { sellerWindow: 32_000, sellerNamed: (message) => message === 1 });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question A']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
  // Named, the same reply is replaced.
  const named = await partialChat(t, { sellerWindow: 32_000 });
  assert.equal((await named.send('question A')).ok, true);
  assert.ok(named.requests.includes('summary'));
});

test('a chat stays out of Anonymous when only its summary still tells of what went out in Private', async (t) => {
  const chat = await longChat(t, { oldPrivate: 5 });
  assert.equal((await chat.sendAllowed('question A')).ok, true);
  assert.equal((await chat.sendAllowed('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
  assert.ok((await chat.messages()).every((message) => message.meta?.privacy !== 'private'));
  // As the Telegram bridge sends, and for an image.
  assert.equal((await chat.send('question C')).error, PRIVATE_REQUIRED_ERROR);
  assert.equal((await chat.generateImage()).error, PRIVATE_REQUIRED_ERROR);
  assert.equal(chat.requests.length, 3);
  assert.equal((await chat.sendAllowed('question D')).ok, true);
  gateway.privacy = 'private';
  assert.equal((await chat.send('question E')).ok, true);
  assert.deepEqual(chat.requests.slice(3), ['question D', 'question E']);
});

test('a later summary is not written from a reply that was replaced', async (t) => {
  const chat = await partialChat(t);
  assert.equal((await chat.send('question A')).ok, true);
  const before = chat.summarized.length;
  for (const question of ['question B', 'question C']) assert.equal((await chat.send(question.padEnd(40_000, ' a'))).ok, true, question);
  const later = chat.summarized.slice(before).filter((raw) => raw.includes('reply to question A'));
  assert.equal(later.length, 1, chat.requests.join());
  // Once: the reply that replaced it.
  assert.equal(later[0]!.split('reply to question A').length, 2);
  // Its tokens still count.
  assert.equal((await chat.usage())[1], 2 * 1_010 + chat.reported());
});

test('a chat deleted at any moment of a message sends nothing more, and its file does not come back', async (t) => {
  const command = { name: 'bash', arguments: { command: 'touch made.txt' } };
  type Chat = Awaited<ReturnType<typeof longChat>>;
  const moments: Array<[string, Seller, (chat: Chat) => boolean, string[]]> = [
    ['before it is sent', { listMs: 200 }, (chat) => chat.lists() > 0, []],
    ['its summary', { counted: 190_000, summaryMs: [300] }, (chat) => chat.requests.includes('summary'), ['summary']],
    ['its reply', { replyMs: 300 }, (chat) => chat.requests.length > 0, ['question A']],
    ['an open approval', { tools: [command, command] }, (chat) => chat.events('chat:tool-approval-requested').length > 0, ['question A']],
    ['its title', { titleMs: 4_000 }, (chat) => chat.requests.includes('title'), ['question A', 'title']],
  ];
  for (const [moment, seller, reached, requests] of moments) {
    const chat = await longChat(t, seller);
    const run = chat.send('question A');
    await until(() => reached(chat));
    assert.deepEqual(await ended(chat.remove()), { ok: true }, moment);
    assert.equal(chat.exists(), false, moment);
    // Its run had ended before that.
    const result = await Promise.race([run, sleep(0)]);
    assert.equal(result?.stopReason?.kind, moment === 'its title' ? undefined : 'aborted', moment);
    await sleep(500);
    assert.deepEqual(chat.requests, requests, moment);
    assert.equal(chat.exists(), false, moment);
    assert.equal(chat.events('chat:tool-approval-requested').length, moment === 'an open approval' ? 1 : 0, moment);
  }
});

test('a chat deleted at any moment before a tool asks for approval does not wait for one', async (t) => {
  for (let steps = 0; steps < 40; steps++) {
    const chat = await longChat(t, { old: 1, tools: [{ name: 'bash', arguments: { command: 'touch never.txt' } }] });
    let removed: Promise<unknown> | undefined;
    chat.whenShown((channel) => {
      if (channel !== 'chat:ai-tool-executing') return;
      removed = (async () => { for (let step = 0; step < steps; step++) await null; await chat.remove(); })();
    });
    await ended(chat.send('question A'));
    await ended(removed!);
    assert.equal(chat.exists(), false, String(steps));
  }
});

test('a chat deleted while its image is made ends that request', async (t) => {
  const chat = await longChat(t, { replyMs: 300 });
  const image = chat.generateImage();
  await until(() => chat.requests.includes('image'));
  assert.deepEqual(await ended(chat.remove()), { ok: true });
  assert.deepEqual(await image, { ok: false, error: 'Request aborted' });
  assert.equal(chat.exists(), false);
});

test('an image still being downloaded is not saved once its chat is deleted or stopped', async (t) => {
  const imageUrl = 'https://8.8.8.8/cat.png';
  const originalFetch = globalThis.fetch;
  let download: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    if (String(input) !== imageUrl) return originalFetch(input, init);
    download = init!.signal!;
    // What was already on its way still arrives.
    return new Response(new ReadableStream({ start: async (stream) => { await sleep(200); stream.enqueue(Buffer.from(PIXEL, 'base64')); stream.close(); } }), { headers: { 'content-type': 'image/png' } });
  }) as typeof fetch);
  for (const how of ['Delete', 'Stop'] as const) {
    download = undefined;
    const chat = await longChat(t, { old: 1, imageUrl });
    const image = chat.generateImage();
    await until(() => download !== undefined);
    const before = chat.saved();
    if (how === 'Stop') await chat.stop();
    else {
      assert.equal((await ended(chat.remove())).ok, true);
      // It had ended before that.
      assert.equal((await Promise.race([image, sleep(0)]))?.ok, false);
    }
    assert.equal(download!.aborted, true, how);
    assert.deepEqual(await image, { ok: false, error: 'Request aborted' }, how);
    assert.equal(chat.savedImages(), undefined, how);
    if (how === 'Stop') assert.equal(chat.saved(), before);
  }
});

test('nothing new starts in a chat while it is being deleted', async (t) => {
  const imageUrl = 'https://8.8.8.8/cat.png';
  const originalFetch = globalThis.fetch;
  let arrived = () => {};
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    if (String(input) !== imageUrl) return originalFetch(input, init);
    // It goes on after its request was ended, as Delete waits for it.
    return new Response(new ReadableStream({ start: async (stream) => { await new Promise<void>((resolve) => { arrived = resolve; }); stream.enqueue(Buffer.from(PIXEL, 'base64')); stream.close(); } }), { headers: { 'content-type': 'image/png' } });
  }) as typeof fetch);
  const refused = { ok: false, error: 'This chat is being deleted.' };
  const chat = await longChat(t, { old: 1, imageUrl });
  const image = chat.generateImage();
  await until(() => chat.requests.includes('image'));
  await sleep(50);
  const removed = chat.remove();
  // As the Telegram bridge sends, as the window does, and an image: at once, and while Delete waits.
  for (const wait of [0, 50]) {
    await sleep(wait);
    assert.deepEqual(await ended(Promise.all([chat.send('question A'), chat.sendAllowed('question B'), chat.generateImage()])), [refused, refused, refused]);
  }
  assert.equal(chat.exists(), true);
  arrived();
  assert.deepEqual(await ended(removed), { ok: true });
  assert.equal((await image).ok, false);
  await sleep(200);
  assert.deepEqual(chat.requests, ['image']);
  assert.equal(chat.exists(), false);
  assert.equal(chat.savedImages(), undefined);
  // Only while it is being deleted.
  assert.equal((await chat.send('question A')).error, 'Conversation not found');

  // Also an image while a message is stopped.
  const sending = await longChat(t, { old: 1, listMs: 200 });
  const message = sending.send('question A');
  await until(() => sending.lists() > 0);
  const gone = sending.remove();
  assert.deepEqual(await sending.generateImage(), refused);
  assert.deepEqual(await ended(gone), { ok: true });
  assert.equal((await message).ok, false);
  assert.deepEqual(sending.requests, []);
  assert.equal(sending.exists(), false);
});

test('Delete stops only the chat it names', async (t) => {
  const chat = await longChat(t, { replyMs: 200 });
  const run = chat.send('question A');
  await until(() => chat.requests.length > 0);
  for (const nothing of [null, {}, ' ']) assert.equal((await chat.remove(nothing)).ok, false);
  assert.equal((await run).ok, true);
  assert.equal(chat.exists(), true);
});

test('a summary is asked to be short enough for a seller that counts it too', async (t) => {
  const chat = await longChat(t, { windows: { m: 32_000 }, strict: true, old: 3, sizes: [36_000, 52_000, 36_000], counted: 32_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['summary', 'question A']);
});

test('the words of a try that broke off stay when no later one answers, as do those of a stopped reply', async (t) => {
  settings(t, { retry: { baseDelayMs: 10, maxRetries: 1 } });
  const failed = await longChat(t, { old: 1, brokenOff: () => true });
  assert.equal((await failed.send('question A')).ok, false);
  assert.deepEqual(await failed.reopened(), ['question A', 'partial question A WRONG', 'partial question A WRONG']);
  const stopped = await longChat(t, { old: 1, brokenOff: (n) => n === 1, replyMs: 300 });
  const sent = stopped.send('question A');
  await until(() => stopped.requests.length === 2);
  await stopped.stop();
  assert.equal((await sent).ok, false);
  assert.deepEqual(await stopped.reopened(), ['question A', 'partial question A WRONG']);
  assert.ok(![...failed.events('chat:ai-reply-meta'), ...stopped.events('chat:ai-reply-meta')].some((event) => 'replacedTurns' in event));
});

test('with summaries turned off in the settings, a refused message fails without one', async (t) => {
  settings(t, { compaction: { enabled: false } });
  const chat = await longChat(t, { limit: 180_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /maximum context length/);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A']);
});

/** A chat whose question A is answered with this many tool calls at once, each reading a file of so many tokens. A summary usually keeps 8,000 tokens in its window, and the model answers within 16,000. */
const readingChat = async (t: TestContext, calls: number, tokens: number, seller: Seller = { windows: { m: 32_000 } }) => {
  const files = Array.from({ length: calls }, (_, n) => path.join(home, `answer-${n}.txt`));
  files.forEach((file, n) => writeFileSync(file, `${'a line of the answer that is a bit longer\n'.repeat(tokens * 4 / 42)}exact value ${n}`));
  const chat = await longChat(t, { old: 3, ...seller, tools: files.map((file) => ({ name: 'read', arguments: { path: file } })) });
  return { chat, files };
};

test('a refused turn goes on with what its last tools answered in full, also when a summary usually keeps less', async (t) => {
  for (const [calls, tokens] of [[1, 9_000], [3, 3_000]] as const) {
    const { chat, files } = await readingChat(t, calls, tokens);
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, `${calls}: ${error}`);
    assert.ok(chat.requests.includes('summary'), String(calls));
    for (const [n, file] of files.entries()) for (const part of [file, `exact value ${n}`]) assert.ok(chat.bodies.at(-1)!.includes(part), `${calls}: ${part}`);
  }
});

test('a second summary in a turn keeps what the first one said about the chat before it', async (t) => {
  // The first summary keeps only the question, which is long. The tools then answer too much, and the second replaces the question too.
  const { chat } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, old: 6, remembers: 'old 0 ' });
  const { ok, error } = await chat.send('question A '.padEnd(88_000, 'a'));
  assert.equal(ok, true, error);
  for (const body of chat.bodies.slice(-2)) assert.match(body, /the summary old 0 /);
  // The first summary is asked for in two halves.
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question A', 'question A', 'summary', 'question A']);
});

test('a second summary within a later turn also covers what came between the two', async (t) => {
  const { chat } = await readingChat(t, 4, 9_000, { windows: { m: 64_000 }, old: 3, remembers: 'reply to question A' });
  assert.equal((await chat.send('question A')).ok, true);
  assert.doesNotMatch(chat.bodies.at(-1)!, /reply to question A/);
  // The reply to the first message is new since its summary.
  const { ok, error } = await chat.send('question A again');
  assert.equal(ok, true, error);
  assert.match(chat.bodies.at(-1)!, /the summary reply to question A/);
  assert.deepEqual(chat.requests.slice(-4), ['question A', 'summary', 'summary', 'question A']);
});

test('a refused turn goes on with a shorter reply when what its last tools answered leaves no room for a full one', async (t) => {
  const { chat, files } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, strict: true });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  for (const n of files.keys()) assert.ok(chat.bodies.at(-1)!.includes(`exact value ${n}`));
  assert.deepEqual(chat.replyLimits.slice(0, 2), [16_384, 16_384]);
  assert.ok(chat.replyLimits[2]! >= 4_000 && chat.replyLimits[2]! < 12_000, String(chat.replyLimits[2]));
  // Only for that turn: the next message gets a full reply again.
  assert.equal((await chat.send('question B')).ok, true);
  assert.equal(chat.replyLimits.at(-1), 16_384);
});

test('a summary longer than expected leaves less room for the reply, and the message is still answered', async (t) => {
  const strict = { windows: { m: 64_000 }, strict: true };
  // It takes 5,000 tokens in two halves, not the 1,000 expected. In a refused turn:
  const { chat } = await readingChat(t, 4, 12_000, { ...strict, summaryLength: 10_000 });
  const refused = await chat.send('question A');
  assert.equal(refused.ok, true, refused.error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  // Before a message that is sent for the first time.
  const before = await longChat(t, { ...strict, old: 3, counted: 40_000, summaryLength: 10_000 });
  const { ok, error } = await before.send('question A '.padEnd(180_000, 'a'));
  assert.equal(ok, true, error);
  assert.deepEqual(before.requests, ['summary', 'summary', 'question A']);
  for (const limit of [chat.replyLimits.at(-1)!, before.replyLimits[0]!]) assert.ok(limit > 1_024 && limit < 10_000, String(limit));
});

test('a seller that counts a little more than expected still answers when a full reply only just seems to fit', async (t) => {
  const chat = await longChat(t, { windows: { m: 64_000 }, strict: true, old: 3, counted: 40_000, density: 3.85 });
  const { ok, error } = await chat.send('question A '.padEnd(172_000, 'a'));
  assert.equal(ok, true, error);
  assert.deepEqual([...new Set(chat.requests)], ['summary', 'question A']);
  assert.equal(chat.requests.filter((request) => request === 'question A').length, 1);
  // What the app expected leaves room for a full reply of 16,384 tokens, but not once it counts 5% more.
  const limit = chat.replyLimits[0]!;
  const expected = (64_000 - limit) / 1.05;
  assert.ok(limit < 16_384 && expected + 16_384 <= 64_000, `${limit}, ${expected}`);
});

test('a summary that leaves next to no room still asks for a short reply', async (t) => {
  const { chat } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, summaryLength: 21_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.equal(chat.replyLimits.at(-1), 1_024);
});

test('a refused turn fails, without a summary, when what its last tools answered leaves no room for a useful reply', async (t) => {
  const { chat } = await readingChat(t, 5, 11_200, { windows: { m: 64_000 }, strict: true });
  assert.equal((await chat.send('question A')).ok, false);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'question A']);
});

test('a refused turn fails, without a summary, when what its last tools answered does not fit', async (t) => {
  const { chat } = await readingChat(t, 4, 9_000);
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /model with a larger context window/);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'question A']);
});

test('another failure after an earlier refusal is not taken for a refusal', async (t) => {
  let gone = false;
  const chat = await longChat(t, { old: 1, sizes: [100], limit: 0, unserved: () => gone });
  await chat.send('question A '.padEnd(60_000, 'a'));
  gone = true;
  const { error } = await chat.send('question B '.padEnd(88_000, 'b'));
  assert.match(error!, /no seller for this/);
  assert.deepEqual(chat.requests, ['question A', 'question B']);
});

test('Stop and a new message also end the request after that summary', async (t) => {
  for (const how of ['Stop', 'a new message']) {
    const chat = await longChat(t, { limit: 180_000, replyMs: 200 });
    const refused = chat.send('question A');
    await until(() => chat.requests.length === 3);
    await ended<unknown>(how === 'Stop' ? chat.stop() : chat.send('question B'));
    assert.equal((await ended(refused)).stopReason?.kind, 'aborted', how);
    await sleep(400);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', ...(how === 'a new message' ? ['question B'] : [])], how);
    assert.deepEqual(await chat.reopened(), ['question A', ...(how === 'a new message' ? ['question B', 'reply to question B'] : [])], how);
  }
});

test('a reply that leaves no room starts no summary of its own, which could hide a newer message', async (t) => {
  for (const how of ['Stop', 'a new message', 'nothing']) {
    const chat = await longChat(t, { summaryMs: [300, 0] });
    await chat.sendUntilShown('question A');
    if (how === 'Stop') await chat.stop();
    if (how === 'a new message') assert.equal((await chat.send('question B')).ok, true);
    await sleep(500);
    assert.deepEqual(chat.requests, ['question A', ...(how === 'a new message' ? ['summary', 'question B'] : [])], how);
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', ...(how === 'a new message' ? ['question B', 'reply to question B'] : [])], how);
  }
});

test('Stop during the summary sends nothing and keeps the question in the chat', async (t) => {
  const chat = await longChat(t, { summaryMs: [400, 0] });
  await chat.send('question A');
  const stopped = chat.send('question B');
  await until(() => chat.requests.includes('summary'));
  await sleep(50);
  await chat.stop();
  assert.equal((await stopped).stopReason?.kind, 'aborted');
  await sleep(500);
  assert.deepEqual(chat.requests, ['question A', 'summary']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B']);
  // The tokens of the stopped summary are not saved late, where they could hide a newer message.
  assert.doesNotMatch(chat.saved(), /antseed-summary-usage/);

  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question C']);
  assert.ok(chat.bodies.at(-1)!.includes('question B'));
});

test('Stop during the summary ends with the error when the question cannot be saved', async (t) => {
  const chat = await longChat(t, { counted: 190_000, summaryMs: [400] });
  const sent = chat.send('question A');
  await until(() => chat.requests.includes('summary'));
  t.mock.method(SessionManager.prototype, 'appendMessage', () => { throw new Error('no space left on the disk'); });
  await ended(chat.stop());
  const { ok, error, stopReason } = await ended(sent);
  assert.equal(ok, false);
  assert.match(error!, /Could not save the stopped message: no space left on the disk/);
  assert.notEqual(stopReason?.kind, 'aborted');
  assert.equal(chat.events('chat:ai-stream-error').length, 1);
  await sleep(500);
  assert.deepEqual(chat.requests, ['summary']);
});

test('a question stopped in Private during the summary keeps the chat out of Anonymous, one stopped in Anonymous does not', async (t) => {
  for (const [mode, sent] of [['private', false], ['anonymous', true]] as const) {
    const chat = await longChat(t, { summaryMs: [400, 0] });
    await chat.send('question A');
    gateway.privacy = mode;
    const stopped = chat.send('question B');
    await until(() => chat.requests.includes('summary'));
    await chat.stop();
    await stopped;
    gateway.privacy = 'anonymous';
    assert.equal((await chat.send('question C')).ok, sent, mode);
    assert.equal(chat.requests.includes('question C'), sent, mode);
  }
});

test('Stop, quitting and a new message just as the summary starts keep it from being asked for', async (t) => {
  for (const [how, requests, questions] of [
    ['Stop', [], ['question B']],
    ['quitting', [], ['question B']],
    ['a new message', ['summary', 'question C'], ['question B', 'question C', 'reply to question C']],
  ] as const) {
    const chat = await longChat(t, {});
    await chat.send('question A');
    let stopped: Promise<unknown> | undefined;
    const compact = AgentSession.prototype.compact;
    const started = t.mock.method(AgentSession.prototype, 'compact', function (this: AgentSession) {
      const summary = compact.call(this);
      stopped ??= how === 'Stop' ? chat.stop() : how === 'quitting' ? Promise.resolve(chat.engine.stopSummaries()) : chat.send('question C');
      return summary;
    });
    assert.equal((await chat.send('question B')).stopReason?.kind, 'aborted', how);
    await stopped;
    await sleep(100);
    started.mock.restore();
    assert.deepEqual(chat.requests, ['question A', ...requests], how);
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', ...questions], how);
  }
});

test('when half of a summary fails, the other half is not asked for again', async (t) => {
  // The long reply is cut from its question, so pi asks for two summaries at once.
  const chat = await longChat(t, { replyLength: 100_000, summaryFailures: [{ status: 400, ms: 0 }, { status: 503, ms: 150 }] });
  await chat.send('question A');
  assert.equal((await chat.send('question B')).ok, true);
  await sleep(500);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question B']);
});

test('a question too long to keep is summarized too, once, and the chat goes on', async (t) => {
  const chat = await longChat(t, { old: 2, sizes: [36_000, 180_000], counted: 56_000, windows: { m: 64_000 } });
  for (const question of ['question A', 'question B', 'question C']) assert.equal((await chat.send(question)).ok, true, question);
  // It ends within the last turn: pi asks for what came before the turn and for the turn's start at once.
  assert.deepEqual(chat.requests, ['summary', 'summary', 'question A', 'question B', 'question C']);
});

test('a chat refused although it seems to fit keeps less than usual after its summary', async (t) => {
  // The seller counts more than twice the tokens the app expects.
  const chat = await longChat(t, { old: 3, counted: 27_100, density: 1.6, windows: { m: 64_000 } });
  assert.equal((await chat.send('question A')).ok, true);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', 'question B']);
});

test('after a turn on a shorter reply, a later summary in it makes room for a full one again', async (t) => {
  const { chat, files } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, strict: true, rounds: 2, summaryMs: [300] });
  const sent = chat.send('question A');
  await until(() => chat.requests.includes('summary'));
  // What the tools answer the second time leaves more room.
  files.forEach((file) => writeFileSync(file, 'a line of the answer\n'.repeat(600)));
  const { ok, error } = await sent;
  assert.equal(ok, true, error);
  assert.ok(chat.requests.lastIndexOf('summary') > chat.requests.indexOf('question A', chat.requests.indexOf('summary')), chat.requests.join());
  assert.ok(chat.replyLimits.some((limit) => limit < 16_384));
  assert.equal(chat.replyLimits.at(-1), 16_384);
});

test('a seller that also counts the reply answers a refused message with a shorter one after a summary', async (t) => {
  const chat = await longChat(t, { old: 3, sizes: [6_000, 6_000, 6_000], windows: { m: 16_000 }, strict: true });
  const { ok, error } = await chat.send('question A '.padEnd(24_000, 'a'));
  assert.equal(ok, true, error);
  assert.ok(chat.replyLimits.at(-1)! < chat.replyLimits[0]!);
});

test('a refused message that a summary could read but that does not fit after it is not summarized away', async (t) => {
  const chat = await longChat(t, { old: 3, sizes: [1_000, 1_000, 1_000], windows: { m: 16_000 } });
  assert.equal((await chat.send('question A '.padEnd(56_000, 'a'))).ok, false);
  assert.deepEqual(chat.requests, ['question A']);
});

test('no summary is paid for a message that none makes fit, and the chat says so each time it is refused', async (t) => {
  const chat = await longChat(t, { old: 3, sizes: [6_000, 6_000, 6_000], windows: { m: 16_000 } });
  for (const question of ['question A', 'question B', 'question C']) {
    const earlier = chat.requests.length;
    const { ok, error, stopReason } = await chat.send(`${question} `.padEnd(60_000, 'a'));
    assert.equal(ok, false);
    assert.match(error!, /model with a larger context window/);
    // The window shows this one.
    assert.equal(stopReason?.message, error);
    assert.deepEqual(chat.requests.slice(earlier), [question]);
  }
  assert.equal((await chat.reopened()).length, 3);
});

test('after a refusal, the next message is still sent, and a seller with a larger window answers it', async (t) => {
  const windows = { m: 16_000 };
  const chat = await longChat(t, { old: 3, sizes: [6_000, 6_000, 6_000], windows });
  assert.equal((await chat.send('question A '.padEnd(60_000, 'a'))).ok, false);
  // The same model in Auto, now answered by another seller. The list still shows the smaller window.
  windows.m = 64_000;
  const { ok, error } = await chat.send('question B');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question B']);
  assert.deepEqual((await chat.reopened()).slice(1), ['question B', 'reply to question B']);
});

test('quitting during the summary keeps the question in the chat, and lets a reply on its way finish', async (t) => {
  const summarizing = await longChat(t, { summaryMs: [400] });
  await summarizing.send('question A');
  const stopped = summarizing.send('question B');
  await until(() => summarizing.requests.includes('summary'));
  summarizing.engine.stopSummaries();
  assert.deepEqual(await summarizing.reopened(), ['question A', 'reply to question A', 'question B']);
  await stopped;
  assert.deepEqual(summarizing.requests, ['question A', 'summary']);

  const replying = await longChat(t, { replyMs: 200 });
  const reply = replying.send('question A');
  await until(() => replying.requests.includes('question A'));
  replying.engine.stopSummaries();
  assert.equal((await reply).ok, true);
  assert.deepEqual(await replying.reopened(), ['question A', 'reply to question A']);
});

test('a summary that was cut off or is blank does not replace the chat, and its tokens count', async (t) => {
  for (const how of ['length', 'blank', 'closed'] as const) {
    const chat = await longChat(t, { summaryEnds: () => how });
    assert.equal((await chat.send('question A')).ok, true);
    assert.equal((await chat.send('question B')).ok, true);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question B'], how);
    assert.doesNotMatch(chat.saved(), /"type":"compaction"/, how);
    // The next message carries the whole chat.
    assert.match(chat.bodies.at(-1)!, /old 0 .*reply to question A/, how);
    assert.equal((await chat.usage())[1], 20 * 1_010 + chat.reported(), how);
  }
});

test('one half of a split summary that was cut off or is blank keeps the other from replacing the chat', async (t) => {
  // The long reply is cut from its question, so pi asks for two summaries at once.
  for (const half of [1, 2, undefined]) {
    for (const how of half ? ['length', 'blank', 'closed'] as const : ['whole'] as const) {
      const chat = await longChat(t, { replyLength: 100_000, summaryEnds: (request) => (request === half && how !== 'whole' ? how : undefined) });
      assert.equal((await chat.send('question A')).ok, true);
      assert.equal((await chat.send('question B')).ok, true);
      assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question B'], `${half} ${how}`);
      assert.equal(chat.saved().includes('"type":"compaction"'), how === 'whole', `${half} ${how}`);
      assert.equal(chat.bodies.at(-1)!.includes('old 0 '), how !== 'whole', `${half} ${how}`);
    }
  }
});

test('a reply that filled the context window of a Messages seller is written again after a summary, one that reached its output limit stays', async (t) => {
  const chat = await longChat(t, { messagesEnds: (message) => (message === 1 ? 'model_context_window_exceeded' : undefined) });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A']);
  assert.deepEqual(chat.events('chat:ai-stream-error'), []);
  assert.deepEqual(chat.events('chat:ai-reply-meta').flatMap(({ replacedTurns }) => replacedTurns ?? []), [0]);
  assert.doesNotMatch(JSON.stringify(chat.events('chat:ai-done')), /half a reply/);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
  assert.equal((await chat.usage())[1], 20 * 1_010 + chat.reported());

  const limited = await longChat(t, { messagesEnds: () => 'max_tokens' });
  assert.equal((await limited.send('question A')).ok, true);
  assert.deepEqual(limited.requests, ['question A']);
  assert.deepEqual(await limited.reopened(), ['question A', 'half a reply to question A']);
});

test('a message after a failed summary still carries the last reply', async (t) => {
  // The seller takes more than the window the chat counts with, so the reply itself is fine.
  const chat = await longChat(t, { used: 250_000, failSummaries: true });
  await chat.send('question A');
  await chat.send('question B');
  for (const text of ['old 0 ', 'question A', 'reply to question A']) assert.ok(chat.bodies.at(-1)!.includes(text), text);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
});

test('a chat is summarized once its last reply and the next message pass the window minus the room for a reply', async (t) => {
  // The window is 200,000 and a reply may take 16,384; the reply itself counts 50, and question B 3.
  for (const [used, summaries] of [[200_000 - 16_384 - 53, 0], [200_000 - 16_384 - 52, 1]] as const) {
    const chat = await longChat(t, { used });
    await chat.send('question A');
    await chat.send('question B');
    assert.equal(chat.requests.filter((request) => request === 'summary').length, summaries, String(used));
  }
});

test('a reply in the same millisecond as a summary counts for the next one', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // The seller counts more tokens than the app expects, so only the reply's count tells that the next one has no room.
  const chat = await longChat(t, { old: 18, density: 3.5, windows: { m: 200_000 } });
  await chat.send('question A');
  assert.equal((await chat.send('question B '.padEnd(540_000, 'b'))).ok, true);
  const earlier = chat.requests.length;
  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual([...new Set(chat.requests.slice(earlier))], ['summary', 'question C']);
});

test('without a reply counted since the last summary, the messages tell when the chat is summarized again', async (t) => {
  const chat = await longChat(t, { old: 5, counted: 60_000, uncounted: true, windows: { m: 64_000 } });
  for (const question of ['question A', 'question B', 'question C']) assert.equal((await chat.send(`${question} `.padEnd(60_000, 'a'))).ok, true, question);
  // Before the model has to refuse it: each question is sent once.
  assert.deepEqual(chat.requests, ['summary', 'question A', 'summary', 'question B', 'summary', 'question C']);
});

test('after a message is refused as too long and its summary fails, nothing more goes out', async (t) => {
  const chat = await longChat(t, { limit: 180_000, failSummaries: true });
  assert.equal((await chat.send('question A')).ok, false);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'summary']);
  // The next message is summarized for first, and that fails too.
  assert.equal((await chat.send('question B')).ok, false);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question B']);
});

test('a long new message, or its images, counts towards the length of the chat before it is sent', async (t) => {
  // The chat alone leaves room for a reply. With the long message it is too long for the model; an image counts as 1,200 tokens.
  for (const [name, counted, send, requests] of [
    ['short message', 112_000, (chat) => chat.send('question A'), ['question A']],
    ['long message', 112_000, (chat) => chat.send('question A '.padEnd(400_000, 'a')), ['summary', 'question A']],
    ['one image', 175_000, (chat) => chat.sendImages('question A', 1), ['question A']],
    ['ten images', 175_000, (chat) => chat.sendImages('question A', 10), ['summary', 'question A']],
  ] satisfies Array<[string, number, (chat: Awaited<ReturnType<typeof longChat>>) => Promise<{ ok: boolean }>, string[]]>) {
    const chat = await longChat(t, { old: 12, counted, windows: { m: 200_000 } });
    assert.equal((await send(chat)).ok, true, name);
    assert.deepEqual(chat.requests, requests, name);
  }
});

test('images sent earlier count when a summary decides how much of the chat to keep', async (t) => {
  const short = Array<number>(12).fill(1_000);
  for (const [name, seller, question, kept] of [
    // The text alone would keep three questions of 81,000 tokens each.
    ['images and text', { images: 60 }, 'question A', 11],
    // The text alone would keep everything.
    ['mostly images', { images: 20, sizes: short }, 'question A', 11],
    // No old question fits next to this one. The model reads them all for the summary, which carries no images.
    ['a long question', { images: 20, sizes: short }, 'question A '.padEnd(720_000, 'a'), 12],
    // A full reply of this model is short, so it still fits next to an even longer question.
    ['a longer question', { images: 20, sizes: short, maxOutput: 2_000 }, 'question A '.padEnd(752_000, 'a'), 12],
    // Its requests carry no images.
    ['a model without images', { images: 60, textOnly: true }, 'question A', 9],
  ] satisfies Array<[string, Seller, string, number]>) {
    const chat = await longChat(t, { old: 12, counted: 190_000, windows: { m: 200_000 }, ...seller });
    assert.equal((await chat.send(question)).ok, true, name);
    // Two requests write the summary when it ends between a question and its reply.
    assert.deepEqual([...new Set(chat.requests)], ['summary', 'question A'], name);
    const questions = Array.from({ length: 12 }, (_, n) => n).filter((n) => chat.bodies.at(-1)!.includes(`old ${n} `));
    assert.deepEqual(questions, Array.from({ length: 12 - kept }, (_, n) => kept + n), name);
  }
});

test('a long new message after a short chat is sent without a summary, which would save nothing', async (t) => {
  const chat = await longChat(t, { old: 1, sizes: [100], windows: { m: 200_000 } });
  await chat.send('question A');
  // Fits the window, but leaves less than a full reply.
  assert.equal((await chat.send('question B '.padEnd(740_000, 'b'))).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question B']);
});

test('an image in between, which counts no tokens, does not hide how long the chat is', async (t) => {
  const chat = await longChat(t, {});
  await chat.send('question A');
  await chat.addImage();
  await chat.send('question B');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
});

test('an image in between does not hide that the chat was refused as too long', async (t) => {
  const chat = await longChat(t, { limit: 180_000, summaryFailures: [{ status: 400, ms: 0 }] });
  assert.equal((await chat.send('question A')).ok, false);
  await chat.addImage();
  await chat.send('question B');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question B']);
});
