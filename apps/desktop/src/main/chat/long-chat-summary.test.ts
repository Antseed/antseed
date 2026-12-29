import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentSession, DefaultResourceLoader, SessionManager } from '@mariozechner/pi-coding-agent';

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
const { CHAT_SESSIONS_DIR, PiConversationStore } = await import('./conversation-store.js');
const { registerPiChatHandlers } = await import('./engine.js');
assert.ok(CHAT_SESSIONS_DIR.startsWith(home));
after(() => rmSync(home, { recursive: true, force: true }));

type Seller = {
  /** Input tokens the seller counts for the whole chat; a summarized one counts 21,000. */
  used?: number;
  /** Refuses a longer prompt, or with 0 every message. */
  limit?: number;
  /** How long each summary, and each title, takes in ms. */
  summaryMs?: number[];
  titleMs?: number[];
  failSummaries?: boolean;
  /** How long each reply takes in ms. */
  replyMs?: number;
  /** The models the gateway lists, by window. Each then counts the prompt itself, and refuses one that is too long. */
  windows?: Record<string, number>;
  /** How many old questions the chat has, of about 9,000 tokens each. */
  old?: number;
  /** Requests no seller takes. */
  unserved?: (model: string, privateOnly: boolean) => boolean;
  /** How long the gateway takes to say which seller it would pick, in ms. */
  previewMs?: number[];
  /** A model that speaks Anthropic Messages. */
  anthropic?: string;
  /** The models' output limits. */
  outputs?: Record<string, number>;
  /** Also refuses a prompt that leaves no room for the reply it asks for. */
  strict?: boolean;
  /** A model whose replies count no tokens. */
  uncounted?: string;
  /** The gateway doesn't say who answered. */
  unnamed?: boolean;
  /** How the gateway writes the id of the seller that answered. */
  named?: string;
  /** What each reply says after its first words. */
  says?: string;
  /** How long a reply is, in characters. */
  replyLength?: number;
  /** How many questions of about 9,000 tokens nobody answered, after the old ones. */
  unanswered?: number;
  /** Tokens the last old reply counted. */
  counted?: number;
  /** Question B's reply breaks off after its first words, as it fails or waits for Stop, or question B is refused. */
  broken?: 'error' | 'aborted' | 'refused';
  /** How the first summaries fail: with this status, after this long. The next ones are answered. */
  summaryFailures?: Array<{ status: number; ms: number }>;
  /** The message with this number, from 1, finds its seller overloaded. */
  overloaded?: number;
  /** How long each old question is, in characters. */
  sizes?: number[];
  /** How many images each old question has, of about 1,200 tokens each. */
  images?: number;
  /** A model that takes no images. */
  textOnly?: string;
  /** Characters per token, as the seller counts them. */
  density?: number;
  /** The tools question A is answered with, once or this many times in a row. */
  tools?: Array<{ name: string; arguments: object }>;
  rounds?: number;
};
const SELLER = 'a'.repeat(40);
const OTHER_SELLER = 'b'.repeat(40);
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/**
 * A stored chat of 20 long questions with short replies, on a local server that
 * plays the seller, driven by the app's own chat engine and pi. Unless the
 * gateway lists models, their window is the default: 200,000 tokens.
 */
async function longChat(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], titleMs, failSummaries = false, replyMs = 0, windows, old = 20, unserved, previewMs = [], anthropic, outputs, strict, uncounted, unnamed, named = SELLER, says = '', replyLength = 0, unanswered = 0, counted = 1_010, broken, summaryFailures = [], overloaded, sizes, images = 0, textOnly, density = 4, tools, rounds }: Seller) {
  const requests: string[] = [];
  /** Each request with its model and whether it asks for Private sellers. */
  const sent: string[] = [];
  const previews: string[] = [];
  const approvals: string[] = [];
  /** Everything sent to the window. */
  const shown: string[] = [];
  const bodies: string[] = [];
  /** Everything each request carried, in the order of `sent`. */
  const carried: string[] = [];
  let summaries = 0;
  let titles = 0;
  let toolRounds = 0;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/v1/models' && windows) {
      return json(200, { data: Object.entries(windows).map(([model, window]) => ({
        id: model, type: window ? 'text' : 'image', context_length: window, architecture: { input_modalities: model === textOnly ? ['text'] : ['text', 'image'] },
        ...(model === anthropic ? { supported_protocols: ['anthropic-messages'] } : {}),
        ...(outputs?.[model] ? { max_output_tokens: outputs[model] } : {}),
      })) });
    }
    if (req.url === '/v1/images/generations') {
      requests.push('image');
      await sleep(replyMs);
      return json(200, { data: [{ b64_json: PIXEL }] });
    }
    if (req.url !== '/v1/chat/completions' && req.url !== '/v1/messages') {
      await sleep(previewMs[previews.push(String(req.url)) - 1] ?? 0);
      return res.writeHead(404).end();
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const body = JSON.parse(raw) as { stream?: boolean; model: string; max_tokens: number; messages: Array<{ content: unknown }> };
    if (!body.stream) {
      await sleep(titleMs?.[titles++] ?? 0);
      return json(200, { choices: [{ message: { role: 'assistant', content: 'A fine title' } }] });
    }
    // In the middle of a turn, the last message is what a tool answered.
    const asked = /question \w+/.exec(JSON.stringify(body.messages.at(-1)?.content))?.[0];
    const question = asked ?? (tools && 'question A');
    const summary = raw.includes('<conversation>');
    requests.push(summary ? 'summary' : String(question));
    const tee = Boolean(req.headers['x-antseed-require-tee']);
    sent.push(`${requests.at(-1)} on ${body.model}${tee ? ' (Private)' : ''}${req.url === '/v1/messages' ? ` over Messages, up to ${body.max_tokens}` : ''}`);
    carried.push(raw);
    const model = body.model.split('@').at(-1)!;
    if (unserved?.(body.model, tee)) return json(400, { error: { message: 'no seller for this', type: 'invalid_request_error' } });
    const failure = summary ? summaryFailures[requests.filter((request) => request === 'summary').length - 1] : undefined;
    if (failure) {
      await sleep(failure.ms);
      res.setHeader('retry-after-ms', '50');
      return json(failure.status, { error: { message: 'no summary now', type: 'invalid_request_error' } });
    }
    const tokens = Math.ceil(raw.length / density);
    if (windows && tokens + (strict ? body.max_tokens : 0) > windows[model]!) {
      return json(400, { error: { message: `This model's maximum context length is ${windows[model]} tokens. However, you requested about ${tokens} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
    }
    const long = body.messages.length > 25;
    if (summary) {
      await sleep(summaryMs[summaries++] ?? 0);
      if (failSummaries) return json(400, { error: { message: 'no summary today', type: 'invalid_request_error' } });
    } else {
      bodies.push(raw);
      await sleep(replyMs);
      if (bodies.length === overloaded) return res.writeHead(503, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end('{"error":{"message":"overloaded"}}');
      if ((long && used > limit) || limit === 0) {
        return json(400, { error: { message: `This model's maximum context length is ${limit} tokens. However, you requested about ${used} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
      }
    }
    const chunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
    const input = windows ? tokens : long ? used : 21_000;
    const text = summary ? 'the summary' : `reply to ${question}${says}`.padEnd(replyLength, ' b');
    const seller = body.model.includes('@') ? body.model.split('@')[0]! : named;
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(unnamed ? {} : { 'x-antseed-peer-id': seller }) });
    if (req.url === '/v1/messages') {
      return res.end([
        { type: 'message_start', message: { id: 'x', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: input, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } },
        { type: 'message_stop' },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    }
    if (broken && !summary && question === 'question B') {
      if (broken === 'refused') return res.end('data: {"error":{"message":"it broke","type":"invalid_request_error"}}\n\n');
      res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'half a reply' } }] }));
      return broken === 'error' ? res.end('data: {"error":{"message":"it broke","type":"invalid_request_error"}}\n\n') : undefined;
    }
    const calls = !summary && question === 'question A' && (rounds ? toolRounds < rounds : asked) ? tools : undefined;
    if (calls) toolRounds += 1;
    res.end([
      chunk({ choices: [{ index: 0, delta: calls
        ? { role: 'assistant', tool_calls: calls.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
        : { role: 'assistant', content: text } }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] }),
      ...(model === uncounted ? [] : [chunk({ choices: [], usage: { prompt_tokens: input, completion_tokens: 50, total_tokens: input + 50 } })]),
      'data: [DONE]\n\n',
    ].join(''));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(CHAT_SESSIONS_DIR, { recursive: true });
  const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
  manager.appendModelChange('antseed-gateway', 'm');
  if (!titleMs) manager.appendSessionInfo('Already named');
  const start = Date.now() - 1_000_000;
  for (let i = 0; i < old; i++) {
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `old ${i} `.padEnd(sizes?.[i] ?? 36_000, 'a') }, ...Array.from({ length: images }, () => ({ type: 'image' as const, data: 'A'.repeat(4_800), mimeType: 'image/png' }))], timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: i === old - 1 ? counted : 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  for (let i = 0; i < unanswered; i++) {
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `unanswered ${i} `.padEnd(36_000, 'a') }], timestamp: start + (old + i) * 2_000 });
  }
  const id = manager.getSessionId();

  Object.assign(gateway, { origin, privacy: 'anonymous' });
  const handlers = new Map<string, (event: null, ...args: unknown[]) => Promise<unknown>>();
  let replyShown = () => {};
  let onShown: ((channel: string) => void) | undefined;
  const engine = registerPiChatHandlers({
    ipcMain: { handle: (channel: string, handler: (event: null, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } as unknown as RegisterPiChatHandlersOptions['ipcMain'],
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel, payload) => {
      shown.push(`${channel} ${JSON.stringify(payload)}`);
      onShown?.(channel);
      if (channel === 'chat:ai-stream-done') replyShown();
      if (channel === 'chat:tool-approval-requested') approvals.push((payload as { id: string }).id);
    },
    appendSystemLog: () => {},
  });
  return {
    requests,
    sent,
    previews,
    approvals,
    shown,
    whenShown: (listener: typeof onShown) => { onShown = listener; },
    /** What the tools answered, as saved in the chat. */
    results: () => readFileSync(manager.getSessionFile()!, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { message?: { role: string; content: Array<{ text: string }> } }).message)
      .filter((message) => message?.role === 'toolResult').map((message) => message!.content.map((block) => block.text).join('')),
    /** The media files saved for the chat. */
    media: () => { const folder = path.join(CHAT_SESSIONS_DIR, '..', 'attachments', id); return existsSync(folder) ? readdirSync(folder) : []; },
    bodies,
    carried,
    engine,
    choose: (model: string) => engine.setConversationModel(id, model),
    /** The model the chat is on after a restart, and the ones that gave the new replies. */
    models: async () => {
      const chat = (await new PiConversationStore().get(id))!;
      return [chat.service, ...chat.messages.filter((message) => JSON.stringify(message.content).includes('reply to question')).map((message) => message.meta?.service)];
    },
    file: manager.getSessionFile()!,
    /** As the Telegram bridge sends: without the window's privacy options. */
    send: (question: string) => engine.sendMessageStream(id, question),
    /** As the window sends a message with this many images. */
    sendImages: (question: string, images: number) => handlers.get('chat:ai-send-stream')!(null, id, question, undefined, Array.from({ length: images }, (_, n) => ({
      id: `image-${n}`, name: `${n}.png`, mimeType: 'image/png', size: 70, kind: 'image', status: 'ready', image: { type: 'image', data: PIXEL, mimeType: 'image/png' },
    }))) as Promise<{ ok: boolean }>,
    /** Resolves once the window shows the reply and can send again. */
    sendUntilShown: (question: string) => new Promise<void>((resolve, reject) => {
      replyShown = resolve;
      engine.sendMessageStream(id, question).catch(reject);
    }),
    /** Draws an image, then goes back to the text model. */
    addImage: async () => {
      const store = new PiConversationStore();
      await store.appendImageGeneration(id, 'draw a cat', '<generated-image id="1" mime="image/png" name="cat.png">', 'an-image-model');
      await store.setModel(id, 'm');
    },
    stop: () => engine.abort(id),
    id,
    /** Deletes this chat, or what the window sends in place of its id. */
    remove: (...sent: unknown[]) => handlers.get('chat:ai-delete-conversation')!(null, ...(sent.length ? sent : [id])) as Promise<{ ok: boolean }>,
    generateImage: () => handlers.get('chat:generate-image')!(null, { conversationId: id, prompt: 'draw a cat', model: 'an-image-model' }) as Promise<{ ok: boolean }>,
    /** The chat's new messages, read again as after a restart. */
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
  assert.ok(!chat.shown.some((event) => event.startsWith('chat:ai-stream-error')));
  assert.match(chat.shown.find((event) => event.startsWith('chat:ai-done'))!, /reply to question A/);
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
    const chat = await longChat(t, { old: 5, counted: 45_000, windows: { m: 64_000 }, tools: [tool('read', { path: file })], rounds });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, `${rounds}: ${error}`);
    // Each summary is written in one or two requests, by where it ends.
    assert.equal(chat.requests.filter((request, n) => request === 'summary' && chat.requests[n - 1] !== 'summary').length, summaries, chat.requests.join());
    // No tool ran twice, and the reply shows all of them.
    assert.equal(chat.results().length, rounds);
    const done = chat.shown.filter((event) => event.startsWith('chat:ai-done'));
    assert.equal(done.length, 1);
    assert.equal(done[0]!.split('"tool_use"').length - 1, rounds);
    assert.match(done[0]!, /reply to question A/);
    assert.ok(!chat.shown.some((event) => event.startsWith('chat:ai-stream-error')));
    await sleep(300);
    assert.equal(chat.requests.at(-1), 'question A');
  }
});

test('Stop, Delete, quitting and a new message during the summary after a refusal end it, and nothing is written later', async (t) => {
  for (const how of ['Stop', 'Delete', 'quitting', 'a new message']) {
    const chat = await longChat(t, { limit: 180_000, summaryMs: [400, 0] });
    const refused = chat.send('question A');
    await until(() => chat.requests.includes('summary'));
    if (how === 'Stop') await ended(chat.stop());
    if (how === 'Delete') await ended(chat.remove());
    if (how === 'quitting') chat.engine.stopSummaries();
    if (how === 'a new message') assert.equal((await ended(chat.send('question B'))).ok, true);
    assert.equal((await ended(refused)).stopReason?.kind, 'aborted', how);
    const saved = existsSync(chat.file) && readFileSync(chat.file, 'utf8');
    await sleep(600);
    assert.deepEqual(chat.requests, ['question A', 'summary', ...(how === 'a new message' ? ['summary', 'question B'] : [])], how);
    assert.equal(existsSync(chat.file) && readFileSync(chat.file, 'utf8'), saved, how);
    if (how === 'Delete') assert.equal(saved, false);
    else assert.deepEqual(await chat.reopened(), ['question A', ...(how === 'a new message' ? ['question B', 'reply to question B'] : [])], how);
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

test('when the seller is overloaded after that summary, the run waits for the next try and keeps its reply', async (t) => {
  const chat = await longChat(t, { limit: 180_000, overloaded: 2 });
  await chat.send('question A');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', 'question A']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A']);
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

test('Stop, Delete and a new message also end the request after that summary', async (t) => {
  for (const how of ['Stop', 'Delete', 'a new message']) {
    const chat = await longChat(t, { limit: 180_000, replyMs: 200 });
    const refused = chat.send('question A');
    await until(() => chat.requests.length === 3);
    await ended<unknown>(how === 'Stop' ? chat.stop() : how === 'Delete' ? chat.remove() : chat.send('question B'));
    assert.equal((await ended(refused)).stopReason?.kind, 'aborted', how);
    await sleep(400);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', ...(how === 'a new message' ? ['question B'] : [])], how);
    if (how === 'Delete') assert.ok(!existsSync(chat.file));
    else assert.deepEqual(await chat.reopened(), ['question A', ...(how === 'a new message' ? ['question B', 'reply to question B'] : [])], how);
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

  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question C']);
  assert.ok(chat.bodies.at(-1)!.includes('question B'));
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

test('deleting a chat during its summary or a reply sends nothing more and leaves no file', async (t) => {
  for (const [seller, last] of [[{ summaryMs: [400] }, 'summary'], [{ used: 100_000, replyMs: 200 }, 'question B']] satisfies Array<[Seller, string]>) {
    const chat = await longChat(t, seller);
    await chat.send('question A');
    const deleted = chat.send('question B');
    await until(() => chat.requests.includes(last));
    await chat.remove();
    await deleted;
    await sleep(500);
    assert.deepEqual(chat.requests, ['question A', last]);
    assert.equal(existsSync(chat.file), false);
  }
});

test('deleting a chat while its message is being prepared sends nothing and leaves no file', async (t) => {
  const chat = await longChat(t, { windows: { m: 200_000 }, previewMs: [300] });
  const deleted = chat.send('question A');
  await until(() => chat.previews.length === 1);
  await chat.remove();
  assert.equal(existsSync(chat.file), false);
  assert.equal((await deleted).stopReason?.kind, 'aborted');
  await sleep(100);
  assert.deepEqual(chat.requests, []);
  assert.equal(existsSync(chat.file), false);
});

test('Delete without a chat id is refused and stops no other chat or image', async (t) => {
  for (const blank of [undefined, null, '', '   ', 7, {}]) {
    const chat = await longChat(t, { used: 100_000, replyMs: 100 });
    const reply = chat.send('question A');
    await until(() => chat.requests.includes('question A'));
    const deleted = await chat.remove(blank);
    assert.equal((await reply).ok, true, String(blank));
    assert.equal(deleted.ok, false, String(blank));
    const image = chat.generateImage();
    await until(() => chat.requests.includes('image'));
    const deletedAgain = await chat.remove(blank);
    assert.equal((await image).ok, true, String(blank));
    assert.equal(deletedAgain.ok, false, String(blank));
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A'], String(blank));
  }
});

test('Delete takes an id with spaces around it as that chat, to stop it and to remove its file', async (t) => {
  const chat = await longChat(t, { used: 100_000, replyMs: 200 });
  const reply = chat.send('question A');
  await until(() => chat.requests.includes('question A'));
  assert.equal((await chat.remove(` ${chat.id} `)).ok, true);
  assert.equal((await reply).stopReason?.kind, 'aborted');
  assert.equal(existsSync(chat.file), false);
});

test('Delete, Stop, quitting and a new message just as the summary starts keep it from being asked for', async (t) => {
  for (const [how, requests, questions] of [
    ['Delete', [], null],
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
      stopped ??= how === 'Delete' ? chat.remove() : how === 'Stop' ? chat.stop() : how === 'quitting' ? Promise.resolve(chat.engine.stopSummaries()) : chat.send('question C');
      return summary;
    });
    assert.equal((await chat.send('question B')).stopReason?.kind, 'aborted', how);
    await stopped;
    await sleep(100);
    started.mock.restore();
    assert.deepEqual(chat.requests, ['question A', ...requests], how);
    assert.equal(existsSync(chat.file), questions !== null, how);
    if (questions) assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', ...questions], how);
  }
});

test('when half of a summary fails, the other half is not asked for again, whatever then ends the fallback', async (t) => {
  const failed = ['question A on m', 'summary on m', 'summary on m', 'summary on small', 'summary on small'];
  for (const [how, more] of [
    ['Delete', []], ['Stop', []], ['quitting', []],
    ['a new message', ['summary on m', 'summary on m', 'question C on small']],
    ['nothing', ['question B on small']],
  ] as const) {
    // The long reply is cut from its question, so pi asks for two summaries at once.
    const chat = await longChat(t, { old: 5, replyLength: 100_000, windows: { m: 200_000, small: 64_000 }, summaryFailures: [{ status: 400, ms: 0 }, { status: 503, ms: 150 }], summaryMs: [400, 400] });
    await chat.send('question A');
    await chat.choose('small');
    const reply = chat.send('question B');
    await until(() => chat.sent.length === failed.length);
    if (how === 'Delete') await chat.remove();
    if (how === 'Stop') await chat.stop();
    if (how === 'quitting') chat.engine.stopSummaries();
    if (how === 'a new message') assert.equal((await chat.send('question C')).ok, true);
    assert.equal((await reply).ok, how === 'nothing', how);
    await sleep(500);
    assert.deepEqual(chat.sent, [...failed, ...more], how);
    assert.equal(existsSync(chat.file), how !== 'Delete', how);
  }
});

test('a run replaced while it looks up the old model leaves the new one its open approval', async (t) => {
  const ran = path.join(home, 'ran-after-replacement');
  const chat = await longChat(t, { old: 7, counted: 65_000, windows: { m: 200_000, small: 64_000 }, previewMs: [0, 300], tools: [{ name: 'bash', arguments: { command: `touch ${ran}` } }] });
  await chat.choose('small');
  const replaced = chat.send('question B');
  await until(() => chat.previews.length === 2);
  const reply = chat.send('question A');
  await until(() => chat.approvals.length === 1);
  assert.equal((await replaced).stopReason?.kind, 'aborted');
  assert.deepEqual(chat.shown.filter((event) => event.startsWith('chat:tool-approval-cleared')), []);
  assert.equal(chat.engine.resolveToolApproval(chat.approvals[0]!, 'allow_once'), true);
  assert.equal((await ended(reply)).ok, true);
  assert.equal(existsSync(ran), true);
});

/** A summary that ends within the last turn: pi asks for what came before the turn and for the turn's start at once. */
const HALVES = ['summary on m', 'summary on m'];

test('a question too long to keep is summarized too, once, and the chat goes on', async (t) => {
  for (const [last, strict] of [[50_000, false], [36_000, true]] as const) {
    const chat = await longChat(t, { old: 6, sizes: [36_000, 36_000, 36_000, 36_000, 36_000, last], counted: 60_000, windows: { m: 200_000, small: 16_000 }, strict });
    await chat.choose('small');
    for (const question of ['question A', 'question B', 'question C']) assert.equal((await chat.send(question)).ok, true, `${question}, ${last}`);
    assert.deepEqual(chat.sent, [...HALVES, 'question A on small', 'question B on small', 'question C on small'], String(last));
  }
});

test('a chat refused although it seems to fit keeps less in its next summary', async (t) => {
  // The seller counts more than twice the tokens the app expects.
  const chat = await longChat(t, { old: 8, counted: 157_000, density: 1.7, windows: { m: 200_000, small: 64_000 } });
  await chat.choose('small');
  assert.equal((await chat.send('question A')).ok, true);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.sent, ['summary on m', 'question A on small', 'summary on m', 'question A on small', 'question B on small']);
});

test('no summary is paid for a message that none makes fit, a model that refused one is not asked again, and a shorter message goes on', async (t) => {
  const tooLong = async (chat: Awaited<ReturnType<typeof longChat>>, question: string) => {
    const earlier = chat.sent.length;
    const { ok, error } = await chat.send(question);
    assert.equal(ok, false);
    assert.match(error!, /model with a larger context window/);
    assert.deepEqual(chat.sent.slice(earlier), []);
  };
  const long = await longChat(t, { old: 6, counted: 60_000, windows: { m: 200_000, small: 16_000 } });
  await long.choose('small');
  // Asked once: in Auto, another seller may take more than the announced window.
  assert.equal((await long.send('question A '.padEnd(60_000, 'a'))).ok, false);
  assert.deepEqual(long.sent, ['question A on small']);
  await tooLong(long, 'question B '.padEnd(60_000, 'b'));
  assert.equal((await long.reopened()).length, 2);
  assert.equal((await long.send('question C')).ok, true);
  assert.deepEqual(long.sent.slice(1), [...HALVES, 'question C on small']);

  // This seller also counts the reply, which the app learns from its first refusal.
  const strict = await longChat(t, { old: 6, counted: 60_000, windows: { m: 200_000, small: 16_000 }, strict: true });
  await strict.choose('small');
  assert.equal((await strict.send('question A '.padEnd(24_000, 'a'))).ok, false);
  assert.deepEqual(strict.sent, [...HALVES, 'question A on small']);
  // Also once the messages since then make the chat longer.
  for (let again = 0; again < 4; again++) await tooLong(strict, 'question B '.padEnd(24_000, 'b'));
  assert.equal((await strict.send('question C')).ok, true);
  assert.deepEqual(strict.sent.slice(3), [...HALVES, 'question C on small']);
});

test('a run stopped just as its session is made does not write the file of a deleted chat again', async (t) => {
  const chat = await longChat(t, { used: 100_000 });
  let deleted = false;
  const getExtensions = DefaultResourceLoader.prototype.getExtensions;
  t.mock.method(DefaultResourceLoader.prototype, 'getExtensions', function (this: DefaultResourceLoader) {
    if (!deleted) {
      // As Delete does: it stops the run, then removes the file.
      deleted = true;
      void chat.stop();
      rmSync(chat.file);
    }
    return getExtensions.call(this);
  });
  assert.equal((await chat.send('question A')).stopReason?.kind, 'aborted');
  assert.ok(deleted);
  assert.deepEqual(chat.requests, []);
  assert.equal(existsSync(chat.file), false);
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

test('without a reply counted since the last summary, a chat too long for the model chosen next is still summarized first', async (t) => {
  const small = `${OTHER_SELLER}@small`;
  for (const [name, seller, stop, next, by] of [
    ['stopped', {}, true, 'small', 'm'],
    ['stopped, pinned', {}, true, small, small],
    ['not counted', { uncounted: 'm' }, false, 'small', 'm'],
  ] as const) {
    const chat = await longChat(t, { windows: { m: 200_000, small: 24_000 }, counted: 190_000, replyMs: 50, ...seller });
    const reply = chat.send('question A');
    await until(() => chat.requests.includes('question A'));
    if (stop) await chat.stop();
    await reply;
    assert.deepEqual(chat.sent, ['summary on m', 'question A on m'], name);
    await chat.choose(next);
    assert.equal((await chat.send('question B')).ok, true, name);
    assert.deepEqual([...new Set(chat.sent.slice(2))], [`summary on ${by}`, `question B on ${next}`], name);
  }
});

test('after a message is refused as too long, also when its summary failed, nothing more goes out', async (t) => {
  let gone = false;
  const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, unserved: (model) => model === 'm' && gone });
  await chat.send('question A');
  gone = true;
  await chat.choose('small');
  assert.equal((await chat.send('question B')).ok, false);
  const requests = ['question A on m', 'summary on m', 'summary on small', 'question B on small'];
  assert.deepEqual(chat.sent, requests);
  await sleep(300);
  assert.deepEqual(chat.sent, requests);
});

test('a reply that only mentions a generated image is no image', async (t) => {
  const chat = await longChat(t, { old: 7, windows: { m: 200_000, small: 64_000 }, says: ': write `<generated-image id="1" mime="image/png">`' });
  await chat.send('question A');
  await chat.choose(`${OTHER_SELLER}@small`);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual([...new Set(chat.sent)], ['question A on m', `summary on ${SELLER}@m`, `question B on ${OTHER_SELLER}@small`]);
});

test('the pinned seller is recognized however the gateway writes its id', async (t) => {
  const chat = await longChat(t, { old: 12, windows: { m: 200_000, small: 64_000 }, named: `0x${SELLER.toUpperCase()}`, replyMs: 50 });
  await chat.send('question A');
  const stopped = chat.send('question B');
  await until(() => chat.requests.includes('question B'));
  await chat.stop();
  await stopped;
  await chat.choose(`${SELLER}@small`);
  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.sent.slice(2), [`summary on ${SELLER}@m`, `question C on ${SELLER}@small`]);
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
    // Its requests carry no images.
    ['a model without images', { images: 60, textOnly: 'm' }, 'question A', 9],
  ] satisfies Array<[string, Seller, string, number]>) {
    const chat = await longChat(t, { old: 12, counted: 190_000, windows: { m: 200_000 }, ...seller });
    assert.equal((await chat.send(question)).ok, true, name);
    // Two requests write the summary when it ends between a question and its reply.
    assert.deepEqual([...new Set(chat.requests)], ['summary', 'question A'], name);
    const questions = Array.from({ length: 12 }, (_, n) => n).filter((n) => chat.carried.at(-1)!.includes(`old ${n} `));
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

test('a chat too long for the model chosen next is summarized on the old one, once, and goes on', async (t) => {
  // The last chat still fits the new model, but not with the room a summary needs.
  for (const [old, window, by] of [[20, 64_000, 'm'], [12, 64_000, 'm'], [20, 32_000, 'm'], [6, 64_000, 'm']] as const) {
    const chat = await longChat(t, { old, windows: { m: 200_000, small: window } });
    await chat.send('question A');
    await chat.choose('small');
    assert.equal((await chat.send('question B')).ok, true);
    assert.equal((await chat.send('question C')).ok, true);
    assert.deepEqual(chat.sent, ['question A on m', `summary on ${by}`, 'question B on small', 'question C on small'], `${old}, ${window}`);
    // The prompt leaves the smaller window room for a full reply.
    const last = chat.bodies.at(-1)!;
    assert.ok(last.length / 4 + (JSON.parse(last) as { max_tokens: number }).max_tokens <= window, `${old}, ${window}`);
    assert.deepEqual(await chat.models(), ['small', 'm', 'small', 'small']);
  }
});

test('the old model also summarizes a chat the new one could still take, but not with a summary on top', async (t) => {
  const chats: Array<[number, Seller]> = [
    [64_000, { old: 6, counted: 58_050, outputs: { small: 32_000 }, strict: true }],
    [64_000, { old: 5, counted: 50_050, unanswered: 6 }],
    [32_768, { old: 4, counted: 32_000, strict: true }],
  ];
  for (const [window, seller] of chats) {
    const chat = await longChat(t, { ...seller, windows: { m: 200_000, small: window } });
    await chat.choose('small');
    assert.equal((await chat.send('question A')).ok, true, String(seller.counted));
    assert.deepEqual(chat.sent, ['summary on m', 'question A on small'], String(seller.counted));
  }
});

test('a model with a window as large as the old one summarizes the chat itself', async (t) => {
  const chat = await longChat(t, { windows: { m: 200_000, b: 200_000 } });
  await chat.send('question A');
  await chat.choose('b');
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.sent, ['question A on m', 'summary on b', 'question B on b']);
});

test('in Private, the summary on the old model asks for Private sellers like the message, and fails when there are none', async (t) => {
  for (const offered of [true, false]) {
    const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, unserved: (model, privateOnly) => privateOnly && model === 'm' && !offered });
    await chat.send('question A');
    gateway.privacy = 'private';
    await chat.choose('small');
    assert.equal((await chat.send('question B')).ok, offered);
    // All of the chat is too long for the new model's summary too.
    assert.deepEqual(chat.sent, ['question A on m', 'summary on m (Private)', ...(offered ? [] : ['summary on small (Private)']), 'question B on small (Private)']);
  }
});

test('when the old model is gone or has no chat API, the new one is asked, and the chat works again once it is back', async (t) => {
  for (const left of [{ small: 64_000 }, { small: 64_000, m: 0 }]) {
    const windows: Record<string, number> = { m: 200_000, small: 64_000 };
    const chat = await longChat(t, { windows });
    await chat.send('question A');
    await chat.choose('small');
    delete windows.m;
    Object.assign(windows, left);
    chat.engine.invalidateModelCatalog();
    assert.equal((await chat.send('question B')).ok, false);
    windows.m = 200_000;
    chat.engine.invalidateModelCatalog();
    assert.equal((await chat.send('question C')).ok, true);
    assert.deepEqual(chat.sent.slice(1), ['summary on small', 'question B on small', 'summary on m', 'question C on small']);
  }
});

test('when the old model is listed but cannot summarize, the new one does, once, for the same sellers', async (t) => {
  const small = `${OTHER_SELLER}@small`;
  for (const [next, by, mode] of [['small', 'm', ''], ['small', 'm', ' (Private)'], [small, `${SELLER}@m`, ''], [small, `${SELLER}@m`, ' (Private)']] as const) {
    let gone = false;
    // All of the chat is too long for the small model; the part a summary replaces is not.
    const chat = await longChat(t, { old: 7, windows: { m: 200_000, small: 64_000 }, strict: true, unserved: (model) => gone && model.endsWith('m') });
    await chat.send('question A');
    gone = true;
    if (mode) gateway.privacy = 'private';
    await chat.choose(next);
    assert.equal((await chat.send('question B')).ok, true, next + mode);
    assert.equal((await chat.send('question C')).ok, true, next + mode);
    assert.deepEqual(chat.sent.slice(1), [`summary on ${by}${mode}`, `summary on ${next}${mode}`, `question B on ${next}${mode}`, `question C on ${next}${mode}`]);
    assert.deepEqual(await chat.models(), [next, 'm', next, next]);
  }
});

test('Stop during the summary on the old model, or on the new one after it, asks no other model and sends nothing', async (t) => {
  for (const unserved of [false, true]) {
    const chat = await longChat(t, { old: 7, counted: 63_000, windows: { m: 200_000, small: 64_000 }, summaryMs: [300], unserved: (model) => unserved && model === 'm' });
    await chat.choose('small');
    const stopped = chat.send('question A');
    const summaries = unserved ? ['summary on m', 'summary on small'] : ['summary on m'];
    await until(() => chat.sent.length === summaries.length);
    await chat.stop();
    assert.equal((await stopped).stopReason?.kind, 'aborted');
    await sleep(400);
    assert.deepEqual(chat.sent, summaries);
    assert.deepEqual(await chat.reopened(), ['question A']);
  }
});

test('with a pinned seller, only it and the seller that gave the last reply get the chat for its summary, also when it is gone', async (t) => {
  for (const [before, offered] of [['m', true], [`${SELLER}@m`, true], ['m', false]] as const) {
    const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, unserved: (model) => model === `${SELLER}@m` && !offered });
    await chat.choose(before);
    await chat.send('question A');
    await chat.choose(`${OTHER_SELLER}@small`);
    assert.equal((await chat.send('question B')).ok, offered);
    assert.deepEqual(chat.sent.slice(1), [`summary on ${SELLER}@m`, ...(offered ? [] : [`summary on ${OTHER_SELLER}@small`]), `question B on ${OTHER_SELLER}@small`]);
    if (offered) continue;
    // Nothing is lost: with the old model from any seller, the chat goes on.
    await chat.choose('m');
    assert.equal((await chat.send('question C')).ok, true);
    assert.deepEqual(chat.sent.slice(4), ['summary on m', 'question C on m']);
  }
});

test('with a pinned seller, an earlier seller never gets what was said after it, also when the pinned one counts no tokens', async (t) => {
  const pinned = `${OTHER_SELLER}@b`;
  // The last reply is longer than what a summary keeps, so its own question is summarized on its own.
  const chat = await longChat(t, { old: 12, windows: { m: 200_000, b: 200_000, small: 32_000 }, uncounted: 'b', replyLength: 40_000 });
  await chat.send('question A');
  await chat.choose(pinned);
  await chat.send('question B');
  await chat.send('question C');
  await chat.choose(`${OTHER_SELLER}@small`);
  assert.equal((await chat.send('question D')).ok, true);
  assert.deepEqual(chat.sent, ['question A on m', `question B on ${pinned}`, `question C on ${pinned}`, `summary on ${pinned}`, `summary on ${pinned}`, `question D on ${OTHER_SELLER}@small`]);
  assert.ok(chat.carried.slice(3, 5).some((body) => body.includes('question B')) && chat.carried.slice(3, 5).some((body) => body.includes('question C')));
});

test('what the person added after the last reply goes to no other seller than the pinned one', async (t) => {
  const small = `${OTHER_SELLER}@small`;
  const stopped = async (chat: Awaited<ReturnType<typeof longChat>>) => {
    const reply = chat.send('question B');
    await until(() => chat.requests.includes('question B'));
    await chat.stop();
    await reply;
  };
  const image = (chat: Awaited<ReturnType<typeof longChat>>) => chat.addImage();
  const nothing = async () => {};
  for (const [name, before, add, next, by, seller] of [
    ['stopped, pinned', 'm', stopped, small, small, {}],
    ['stopped, pinned before too', `${OTHER_SELLER}@m`, stopped, small, `${OTHER_SELLER}@m`, {}],
    ['stopped, Auto', 'm', stopped, 'small', 'm', {}],
    ['stopped on another model, Auto', 'm', async (chat: Awaited<ReturnType<typeof longChat>>) => { await chat.choose('b'); await stopped(chat); }, 'small', 'm', {}],
    ['image, pinned', 'm', image, small, small, {}],
    ['image, Auto', 'm', image, 'small', 'm', {}],
    ['seller not named, pinned', 'm', nothing, small, small, { unnamed: true }],
  ] as const) {
    const chat = await longChat(t, { old: 12, windows: { m: 200_000, b: 200_000, small: 64_000 }, replyMs: 100, ...seller });
    await chat.choose(before);
    await chat.send('question A');
    await add(chat);
    const earlier = chat.sent.length;
    await chat.choose(next);
    // The pinned seller's small model can't take the chat, as without this summary.
    assert.equal((await chat.send('question C')).ok, by !== small, name);
    assert.deepEqual(chat.sent.slice(earlier), [`summary on ${by}`, `question C on ${next}`], name);
  }
});

test('with a pinned seller, an interrupted reply goes to no other seller either, as a summary includes it and a message does not', async (t) => {
  const small = `${OTHER_SELLER}@small`;
  for (const [broken, next, by] of [
    ['error', small, small], ['error', 'small', 'm'], ['aborted', small, small], ['aborted', 'small', 'm'],
    // Without any text there is nothing to pass on.
    ['refused', small, `${SELLER}@m`],
  ] as const) {
    const name = `${broken}, ${next}`;
    const chat = await longChat(t, { old: 12, windows: { m: 200_000, b: 200_000, small: 64_000 }, broken });
    await chat.choose(`${OTHER_SELLER}@b`);
    const interrupted = chat.send('question B');
    if (broken !== 'refused') await until(() => chat.shown.some((event) => event.includes('half a reply')));
    if (broken === 'aborted') await chat.stop();
    assert.equal((await ended(interrupted)).ok, false, name);
    await chat.choose('m');
    // Long enough that the summary keeps nothing from before it.
    assert.equal((await chat.send('question C '.padEnd(80_000, 'c'))).ok, true, name);
    await chat.choose(next);
    // The pinned seller's small model can't take the chat, as without this summary.
    assert.equal((await chat.send('question D')).ok, by !== small, name);
    // The summary takes two requests here: the older messages, and the turn it cuts through.
    assert.deepEqual(chat.sent, [`question B on ${OTHER_SELLER}@b`, 'question C on m', `summary on ${by}`, `summary on ${by}`, `question D on ${next}`], name);
    const half = chat.carried.map((body) => body.includes('half a reply'));
    assert.deepEqual([half[1], half[2] || half[3]], [false, broken !== 'refused'], name);
  }
});

test('the old model is asked over its own API, within its own output limit', async (t) => {
  // As after a restart: nothing was sent to the old model yet.
  const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, anthropic: 'm', outputs: { m: 8_000 }, counted: 184_000 });
  await chat.choose('small');
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.sent, ['summary on m over Messages, up to 8000', 'question B on small']);
});

test('a chat waiting for a tool approval is freed by Delete, Stop and a new message, and asks and runs nothing more', async (t) => {
  for (const how of ['Delete', 'Stop', 'a new message']) {
    const ran = path.join(home, 'ran');
    const chat = await longChat(t, { used: 100_000, tools: [1, 2].map((n) => ({ name: 'bash', arguments: { command: `touch ${ran}-${n}` } })) });
    const waiting = chat.send('question A');
    await until(() => chat.approvals.length === 1);
    if (how === 'Delete') await ended(chat.remove());
    if (how === 'Stop') await ended(chat.stop());
    if (how !== 'Delete') assert.equal((await ended(chat.send('question B'))).ok, true, how);
    assert.equal((await ended(waiting)).stopReason?.kind, 'aborted', how);
    await sleep(200);
    assert.equal(existsSync(chat.file), how !== 'Delete', how);
    assert.equal(chat.approvals.length, 1, how);
    assert.deepEqual(chat.requests, how === 'Delete' ? ['question A'] : ['question A', 'question B'], how);
    assert.ok(!existsSync(`${ran}-1`) && !existsSync(`${ran}-2`), how);
  }
});

const PICTURE = path.join(home, 'shot.png');
writeFileSync(PICTURE, Buffer.from(PIXEL, 'base64'));
const tool = (name: string, args: object) => ({ name, arguments: args });
const PREVIEW = tool('open_browser_preview', { url: 'http://localhost:3000' });
const MEDIA = tool('show_media', { path: PICTURE });

test('Delete, Stop and a new message during an open approval also skip the other tools of that reply', async (t) => {
  const marker = path.join(home, 'marker');
  const touch = tool('bash', { command: `touch ${marker}` });
  const read = tool('read', { path: PICTURE });
  const tools = [PREVIEW, MEDIA, read, tool('start_dev_server', { command: `touch ${marker}`, cwd: home }), touch, touch, PREVIEW, MEDIA, read, tool('bash', { command: 'ls' })];
  for (const how of ['Delete', 'Stop', 'a new message']) {
    const chat = await longChat(t, { used: 100_000, tools });
    const waiting = chat.send('question A');
    for (const allowed of [0, 1]) {
      await until(() => chat.approvals.length > allowed);
      chat.engine.resolveToolApproval(chat.approvals[allowed]!, 'allow_once');
    }
    await until(() => chat.approvals.length === 3);
    await ended<unknown>(how === 'Delete' ? chat.remove() : how === 'Stop' ? chat.stop() : chat.send('question B'));
    await ended(waiting);
    await sleep(300);
    assert.deepEqual(chat.shown.filter((event) => event.startsWith('browser-preview:open')), [], how);
    assert.deepEqual(chat.media(), [], how);
    assert.equal(existsSync(marker), false, how);
    // bash is not even started, and pi's own tools refuse by themselves.
    if (how !== 'Delete') assert.deepEqual(chat.results().sort(), ['Operation aborted', ...Array<string>(8).fill('Stopped by the user.'), 'Tool execution was denied by the user.'], how);
  }
});

test('without a Stop, the tools of a reply run as before, also after a denied one', async (t) => {
  const ran = (n: number) => path.join(home, `ran-on-${n}`);
  const chat = await longChat(t, { used: 100_000, tools: [PREVIEW, MEDIA, ...[1, 2].map((n) => tool('bash', { command: `touch ${ran(n)}` })), PREVIEW, tool('bash', { command: `ls ${PICTURE}` })] });
  const reply = chat.send('question A');
  await until(() => chat.approvals.length === 1);
  chat.engine.resolveToolApproval(chat.approvals[0]!, 'allow_once');
  await until(() => chat.approvals.length === 2);
  chat.engine.resolveToolApproval(chat.approvals[1]!, 'deny');
  assert.equal((await ended(reply)).ok, true);
  assert.equal(chat.shown.filter((event) => event.startsWith('browser-preview:open')).length, 2);
  assert.equal(chat.media().length, 1);
  assert.deepEqual([existsSync(ran(1)), existsSync(ran(2))], [true, false]);
  const results = chat.results();
  assert.equal(results.length, 6);
  assert.equal(results.filter((result) => result === 'Tool execution was denied by the user.').length, 1);
  assert.ok(results.some((result) => result.includes(PICTURE)));
});

test('Stop at any moment before an approval is asked for leaves none open', async (t) => {
  for (let steps = 0; steps < 40; steps++) {
    const chat = await longChat(t, { old: 1, tools: [tool('bash', { command: 'touch never' })] });
    let stopped: Promise<unknown> | undefined;
    chat.whenShown((channel) => {
      if (channel !== 'chat:ai-tool-executing') return;
      stopped = (async () => { for (let step = 0; step < steps; step++) await null; await chat.stop(); })();
    });
    await ended(chat.send('question A'));
    await ended(stopped!);
  }
});

test('Stop while the old model is looked up sends nothing, keeps the question, and the chat goes on', async (t) => {
  const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, previewMs: [0, 0, 300] });
  await chat.send('question A');
  await chat.choose('small');
  const stopped = chat.send('question B');
  await until(() => chat.previews.length === 3);
  await chat.stop();
  assert.equal((await stopped).stopReason?.kind, 'aborted');
  assert.deepEqual(chat.sent, ['question A on m']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B']);
  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.sent.slice(1), ['summary on m', 'question C on small']);
});

test('a title that arrives after the next message does not hide that message', async (t) => {
  const chat = await longChat(t, { used: 100_000, titleMs: [500, 0] });
  await chat.sendUntilShown('question A');
  await chat.send('question B');
  await sleep(600);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B', 'reply to question B']);
});
