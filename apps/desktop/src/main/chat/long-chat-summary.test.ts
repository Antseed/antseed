import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentSession, SessionManager } from '@mariozechner/pi-coding-agent';

import './testing/without-electron.js';
import { gateway } from './testing/gateway-service.js';
import { completionsCalls, completionsChoice, completionsChunk, messagesReply, responsesReply } from './testing/reply-stream.js';
import type { RegisterPiChatHandlersOptions } from './engine-types.js';

// Chats live under a temporary folder, never the user's own: set before the store's paths are read.
const home = mkdtempSync(path.join(tmpdir(), 'long-chat-'));
// The same for the home folder: pi adds the skills found there to the system prompt, and the chats here are sized to fit or not.
process.env.HOME = home;
process.env.ANTSEED_DESKTOP_ATTACH_ONLY = '1';
process.env.ANTSEED_DESKTOP_CONNECT_DATA_DIR = home;
const { CHAT_AGENT_DIR, CHAT_SESSIONS_DIR, PiConversationStore } = await import('./conversation-store.js');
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
  /** How long each reply takes in ms. */
  replyMs?: number;
  /** The models the gateway lists, by window. Each then counts the prompt itself, and refuses one that is too long. Changed later, it is another seller's window, which the list doesn't show. */
  windows?: Record<string, number>;
  /** What the gateway waits for before it lists them. */
  beforeListing?: () => Promise<void>;
  /** How many old questions the chat has, of about 9,000 tokens each. */
  old?: number;
  /** Whether no seller takes a request. */
  unserved?: () => boolean;
  /** Only the code of its refusal says what is too long. */
  terse?: boolean;
  /** Also refuses a prompt that leaves no room for the reply it asks for. */
  strict?: boolean;
  /** The replies count no tokens. */
  uncounted?: boolean;
  /** Words every summary repeats if it was given them. */
  remembers?: string;
  /** How many of the oldest questions went out in Private. */
  oldPrivate?: number;
  /** How long each request's summary is, in characters: pi asks for one in two halves when it ends within a turn. Or as long as the request allows. */
  summaryLength?: number | 'longest';
  /** What it is made that long with. */
  summaryFill?: string;
  /** How long a reply is, in characters. */
  replyLength?: number;
  /** Tokens the last old reply counted. */
  counted?: number;
  /** The model that wrote the old replies, if the chat was switched from it since. */
  answeredBy?: string;
  /** How the first summaries fail: with this status, after this long. The next ones are answered. */
  summaryFailures?: Array<{ status: number; ms: number }>;
  /** The first message gets a reply of this many characters, then the connection to its seller breaks off. */
  brokenOff?: number;
  /** The first message gets this much of a reply, after its token count if it has one, and then nothing more until it is stopped. */
  stalls?: { delta: object; counted?: number };
  /** The message with this number, from 1, finds its seller overloaded. */
  overloaded?: number;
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
  tools?: Array<{ name: string; arguments: object | null }>;
  rounds?: number;
  /** Those replies are cut off at their limit. */
  cutCalls?: boolean;
  /** What the message with this number, from 1, is answered with instead, and how that ends. */
  replies?: (message: number) => { delta: object; finish: string } | undefined;
  /** The files the model read for the first old question: with null, its call came without arguments. */
  filesRead?: Array<string | null>;
  /** The API the seller speaks: Chat Completions unless given. */
  protocol?: 'openai-responses' | 'anthropic-messages';
  /** How long the ids of its tool calls are, in characters: in Responses, those of their items are 54. */
  idLength?: number;
  /** What the chat was last summarized as, with all of it left. */
  lastSummary?: string;
};
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/** A local server that plays the seller, and what it was asked. */
async function startSeller(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], failSummaries = false, summaryEnds, replyMs = 0, windows, beforeListing, unserved, terse, strict, uncounted, summaryLength = 0, summaryFill = ' s', remembers, replyLength = 0, summaryFailures = [], overloaded, brokenOff, stalls, textOnly, maxOutput, density = 4, tools, rounds, cutCalls, replies, protocol, idLength = 0 }: Seller) {
  const requests: string[] = [];
  /** Everything each message carried. */
  const bodies: string[] = [];
  /** The longest reply each message asked for. */
  const replyLimits: number[] = [];
  /** The longest summary each request for one asked for. */
  const summaryLimits: number[] = [];
  const announced = { ...windows };
  let summaries = 0;
  let toolRounds = 0;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const tooLong = (most: number, asked: number) => json(400, { error: { message: terse ? 'too long' : `This model's maximum context length is ${most} tokens. However, you requested about ${asked} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
    if (req.url === '/v1/models' && windows) {
      await beforeListing?.();
      return json(200, { data: Object.entries(announced).map(([model, window]) => ({
        id: model, type: 'text', context_length: window, ...(maxOutput ? { max_output_tokens: maxOutput } : {}), architecture: { input_modalities: textOnly ? ['text'] : ['text', 'image'] }, ...(protocol ? { supported_protocols: [protocol] } : {}),
      })) });
    }
    if (new URL(req.url!, 'http://localhost').pathname !== { 'openai-responses': '/v1/responses', 'anthropic-messages': '/v1/messages', none: '/v1/chat/completions' }[protocol ?? 'none']) return res.writeHead(404).end();
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const sent = JSON.parse(raw) as { model: string; max_tokens: number; max_output_tokens: number; messages: Array<{ content: unknown }>; input: Array<{ content: unknown }> };
    const body = protocol === 'openai-responses' ? { ...sent, max_tokens: sent.max_output_tokens, messages: sent.input } : sent;
    // In the middle of a turn, the last message is what a tool answered.
    const asked = /question \w+/.exec(JSON.stringify(body.messages.at(-1)?.content))?.[0];
    const question = asked ?? (tools && 'question A');
    const summary = raw.includes('<conversation>');
    (summary ? summaryLimits : replyLimits).push(body.max_tokens);
    requests.push(summary ? 'summary' : String(question));
    /** Which request for a summary this is, from 1, or 0 if it is none. */
    const summaryNumber = summary ? requests.filter((request) => request === 'summary').length : 0;
    const ends = summary ? summaryEnds?.(summaryNumber) : undefined;
    if (unserved?.()) return json(400, { error: { message: 'no seller for this', type: 'invalid_request_error' } });
    const failure = summary ? summaryFailures[summaryNumber - 1] : undefined;
    if (failure) {
      await sleep(failure.ms);
      res.setHeader('retry-after-ms', '50');
      return json(failure.status, { error: { message: 'no summary now', type: 'invalid_request_error' } });
    }
    if (brokenOff && requests.length === 1) {
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`${completionsChoice({ delta: { role: 'assistant', content: 'b'.repeat(brokenOff) } })}${completionsChoice({ delta: {}, finish_reason: 'network_error' })}data: [DONE]\n\n`);
    }
    const tokens = Math.ceil(raw.length / density);
    if (windows && tokens + (strict ? body.max_tokens : 0) > windows[body.model]!) {
      return tooLong(windows[body.model]!, tokens);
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
        return tooLong(limit, used);
      }
    }
    if (stalls && requests.length === 1) {
      const usage = { prompt_tokens: stalls.counted, completion_tokens: 0, total_tokens: stalls.counted };
      return res.writeHead(200, { 'content-type': 'text/event-stream' })
        .write(`${stalls.counted ? completionsChunk({ choices: [], usage }) : ''}${completionsChoice({ delta: { role: 'assistant', ...stalls.delta } })}`);
    }
    const input = windows ? tokens : long ? used : 21_000;
    const text = summary ? `the summary${remembers && raw.includes(remembers) ? ` ${remembers}` : ''}`.padEnd(summaryLength === 'longest' ? Math.floor(body.max_tokens * density) : summaryLength, summaryFill) : `reply to ${question}`.padEnd(replyLength, ' b');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const calls = !summary && question === 'question A' && (rounds ? toolRounds < rounds : asked) ? tools?.map((call, index) => ({ ...call, id: `call-${index}`.padEnd(idLength, 'a') })) : undefined;
    if (calls) toolRounds += 1;
    const instead = summary ? undefined : replies?.(bodies.length);
    if (protocol) return res.end((protocol === 'openai-responses' ? responsesReply : messagesReply)({ text, calls, input }));
    const delta = instead?.delta ?? (calls ? completionsCalls(calls) : ends === 'blank' ? { content: ' \n', reasoning_content: 'a long thought' } : { content: text });
    const finish = instead?.finish ?? (calls ? (cutCalls ? 'length' : 'tool_calls') : ends === 'length' ? 'length' : 'stop');
    res.end([
      completionsChoice({ delta: { role: 'assistant', ...delta } }),
      ...(ends === 'closed' ? [] : [completionsChoice({ delta: {}, finish_reason: finish })]),
      ...(uncounted ? [] : [completionsChunk({ choices: [], usage: { prompt_tokens: input, completion_tokens: 50, total_tokens: input + 50 } })]),
      ...(ends === 'closed' ? [] : ['data: [DONE]\n\n']),
    ].join(''));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, requests, bodies, replyLimits, summaryLimits };
}

/** A stored chat of 20 long questions with short replies. */
function storeChat({ old = 20, oldPrivate = 0, counted = 1_010, answeredBy = 'm', sizes, images = 0, filesRead = [], protocol, lastSummary }: Seller): SessionManager {
  mkdirSync(CHAT_SESSIONS_DIR, { recursive: true });
  const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
  manager.appendModelChange('antseed-gateway', 'm');
  manager.appendSessionInfo('Already named');
  const start = Date.now() - 1_000_000;
  for (let i = 0; i < old; i++) {
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `old ${i} `.padEnd(sizes?.[i] ?? 36_000, 'a') }, ...Array.from({ length: images }, () => ({ type: 'image' as const, data: 'A'.repeat(4_800), mimeType: 'image/png' }))], timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: protocol ?? 'openai-completions', provider: 'antseed-gateway', model: answeredBy, stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: i === old - 1 ? counted : 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      ...(i < oldPrivate ? { meta: { privacy: 'private' } } : {}),
    });
    if (i > 0 || filesRead.length === 0) continue;
    manager.appendMessage({
      role: 'assistant', content: filesRead.map((file, n) => ({ type: 'toolCall', id: `old-${n}`, name: 'read', arguments: file === null ? null as never : { path: file } })), api: protocol ?? 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'toolUse', timestamp: start + 1_100,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    filesRead.forEach((_, n) => manager.appendMessage({ role: 'toolResult', toolCallId: `old-${n}`, toolName: 'read', content: [{ type: 'text', text: 'short' }], isError: false, timestamp: start + 1_200 }));
  }
  if (lastSummary) manager.appendCompaction(lastSummary, manager.getBranch().find((entry) => entry.type === 'message')!.id, 64_000, {});
  if (answeredBy !== 'm') manager.appendModelChange('antseed-gateway', 'm');
  return manager;
}

/**
 * That chat on that seller, driven by the app's own chat engine and pi. Unless the
 * gateway lists models, their window is the default: 200,000 tokens.
 */
async function longChat(t: TestContext, seller: Seller) {
  const { origin, ...asked } = await startSeller(t, seller);
  const manager = storeChat(seller);
  const id = manager.getSessionId();
  /** Everything sent to the window. */
  const shown: Array<{ channel: string; payload: unknown }> = [];
  let whenShown = (_channel: string) => {};
  Object.assign(gateway, { origin, privacy: 'anonymous' });
  const handlers = new Map<string, (event: null, ...args: unknown[]) => Promise<unknown>>();
  let replyShown = () => {};
  const engine = registerPiChatHandlers({
    ipcMain: { handle: (channel: string, handler: (event: null, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } as unknown as RegisterPiChatHandlersOptions['ipcMain'],
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel, payload) => {
      shown.push({ channel, payload: structuredClone(payload) });
      if (channel === 'chat:ai-stream-done') replyShown();
      whenShown(channel);
    },
    appendSystemLog: () => {},
  });
  return {
    ...asked,
    /** What the window got over this channel. */
    events: (channel: string) => shown.filter((event) => event.channel === channel).map(({ payload }) => payload as { message: { content: unknown[] } } & Record<string, unknown>),
    /** The chat's file. */
    saved: () => readFileSync(manager.getSessionFile()!, 'utf8'),
    /** What the tools answered, as saved in the chat. */
    results: () => readFileSync(manager.getSessionFile()!, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { message?: { role: string; content: Array<{ text: string }> } }).message)
      .filter((message) => message?.role === 'toolResult').map((message) => message!.content.map((block) => block.text).join('')),
    engine,
    /** As the Telegram bridge sends: without the window's privacy options. */
    send: (question: string) => engine.sendMessageStream(id, question),
    /** As the window sends, once the user chose to carry what went out in Private into Anonymous. */
    sendAllowed: (question: string) => handlers.get('chat:ai-send-stream')!(null, id, question, undefined, undefined, undefined, { allowPrivateHistory: true }) as Promise<{ ok: boolean }>,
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
    /** Stops the chat as soon as the window gets something over this channel. */
    stopWhenShown: (when: string) => new Promise<void>((resolve, reject) => {
      whenShown = (channel) => {
        if (channel !== when) return;
        whenShown = () => {};
        engine.abort(id).then(resolve, reject);
      };
    }),
    generateImage: () => handlers.get('chat:generate-image')!(null, { conversationId: id, prompt: 'draw a cat', model: 'an-image-model' }) as Promise<{ ok: boolean; error?: string }>,
    /** The chat, read again as after a restart. */
    messages: async () => (await new PiConversationStore().get(id))!.messages,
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

test('a refusal that only its code explains also gets the chat summarized', async (t) => {
  for (const protocol of [undefined, 'openai-responses'] as const) {
    const chat = await longChat(t, { old: 7, counted: 40_000, windows: { m: 64_000 }, protocol, terse: true });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, error);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question A'], protocol);
    assert.deepEqual(chat.events('chat:ai-stream-error'), []);
  }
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
  beforeSaved(t, () => true, () => sleep(20));
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A']);
});

test('when the seller is overloaded before or after such a summary, the run waits for the next try, and its reply is kept', async (t) => {
  for (const [name, seller, requests] of [
    ['after', { limit: 180_000, overloaded: 2 }, ['question A', 'summary', 'question A', 'question A']],
    ['before', { limit: 180_000, overloaded: 1 }, ['question A', 'question A', 'summary', 'question A']],
  ] satisfies Array<[string, Seller, string[]]>) {
    const chat = await longChat(t, seller);
    const { ok, error } = await chat.send('question A');
    assert.deepEqual(chat.requests, requests, name);
    // Neither the overload nor the refusal is shown once a later try is answered.
    assert.equal(ok, true, `${name}: ${error}`);
    assert.deepEqual(chat.events('chat:ai-stream-error'), [], name);
    assert.deepEqual(chat.events('chat:ai-done').map(({ message }) => message.content), [[{ type: 'text', text: 'reply to question A' }]], name);
    assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A'], name);
  }
});

/** The chat settings a person can change, for one test. */
const settings = (t: TestContext, values: object) => {
  const file = path.join(CHAT_AGENT_DIR, 'settings.json');
  mkdirSync(CHAT_AGENT_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(values));
  t.after(() => rmSync(file, { force: true }));
};

test('a tool call of a reply that was cut off at its limit is not run', async (t) => {
  const { chat } = await readingChat(t, 1, 100, { old: 1, sizes: [100], rounds: 1, cutCalls: true });
  await chat.send('question A');
  assert.equal(chat.results().length, 1);
  assert.doesNotMatch(chat.results()[0]!, /exact value/);
});

test('a tool call cut off after a summary is refused with the limit its reply had', async (t) => {
  const call = { delta: { tool_calls: [{ index: 0, id: 'cut', type: 'function', function: { name: 'write', arguments: '{"path":"big.txt","content":"the first' } }] }, finish: 'length' };
  const { chat } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, strict: true, replies: (message) => (message === 2 ? call : undefined) });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  const limit = chat.replyLimits[2]!;
  assert.ok(limit < chat.replyLimits[0]!, String(chat.replyLimits));
  assert.match(chat.results().at(-1)!, new RegExp(`output limit \\(${limit} tokens\\)`));
});

test('a turn whose retry answered still ends with an error when it fails or is stopped later', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const tools = [{ name: 'read', arguments: { path: path.join(home, 'no such file') } }];
  // Overloaded, then answered with a tool call, then refused.
  const failing = await longChat(t, { old: 1, sizes: [100], overloaded: 1, tools, rounds: 1, unserved: () => failing.bodies.length === 2 });
  const { ok, error } = await failing.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /no seller for this/);
  const chats = [failing];
  // Stopped in the retry itself, or after it answered with a tool call.
  for (const [requests, seller] of [[2, {}], [3, { tools, rounds: 1 }]] as const) {
    const stopped = await longChat(t, { old: 1, sizes: [100], overloaded: 1, replyMs: 200, ...seller });
    const sent = stopped.send('question A');
    await until(() => stopped.bodies.length === requests);
    await stopped.stop();
    const { ok, stopReason } = await sent;
    assert.deepEqual([ok, stopReason?.kind], [false, 'aborted'], String(requests));
    chats.push(stopped);
  }
  for (const chat of chats) {
    assert.equal(chat.events('chat:ai-stream-error').length, 1);
    assert.deepEqual(chat.events('chat:ai-done'), []);
  }
});

/** Before pi hands on and saves a reply that ended like this, runs `then`. */
/** pi hands on and saves each event after its extensions had it: runs `then` between the two for the messages `ended` picks. */
const beforeSaved = (t: TestContext, ended: (reply: { stopReason?: string; errorMessage?: string }) => boolean, then: () => Promise<void>) => {
  const session = AgentSession.prototype as unknown as { _emitExtensionEvent: (event: { type: string; message?: object }) => Promise<void> };
  const emit = session._emitExtensionEvent;
  t.mock.method(session, '_emitExtensionEvent', async function (this: typeof session, event: { type: string; message?: object }) {
    await emit.call(this, event);
    if (event.type === 'message_end' && ended(event.message as object)) await then();
  });
};

test('the window is told which turns ask again for a reply that failed, and no others', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const file = path.join(home, 'a short file');
  writeFileSync(file, 'short');
  const tools = [{ name: 'read', arguments: { path: file } }];
  const short = { old: 1, sizes: [100] };
  const broken = { delta: { content: 'bad tail' }, finish: 'network_error' };
  const again = (turn: number) => ({ turn, retry: true });
  for (const [name, seller, turns] of [
    ['a tool, then an answer', { ...short, tools, rounds: 1 }, [{ turn: 0 }, { turn: 1 }]],
    ['two tries that broke off', { ...short, replies: (message) => (message < 3 ? broken : undefined) }, [{ turn: 0 }, again(1), again(2)]],
    ['a try that broke off between two tools', { ...short, tools, rounds: 3, replies: (message) => (message === 2 ? broken : undefined) }, [{ turn: 0 }, { turn: 1 }, again(2), { turn: 3 }]],
    ['a summary after a refusal', { limit: 180_000 }, [{ turn: 0 }, again(1)]],
    ['a refusal that is not tried again', { ...short, unserved: () => true }, [{ turn: 0 }]],
  ] satisfies Array<[string, Seller, object[]]>) {
    const chat = await longChat(t, seller);
    assert.equal((await chat.send('question A')).ok, !('unserved' in seller), name);
    assert.deepEqual(chat.events('chat:ai-stream-start').map(({ conversationId: _, ...start }: Record<string, unknown>) => start), turns, name);
    assert.doesNotMatch(JSON.stringify(chat.events('chat:ai-done')), /bad tail/, name);
  }
});

test('a chat opened again shows the last try of each reply, and not those it replaced', async (t) => {
  const file = path.join(home, 'another short file');
  writeFileSync(file, 'short');
  const bad = (message: number) => ({ delta: { content: `bad ${message}` }, finish: 'network_error' });
  const short = { old: 1, sizes: [100] };
  for (const [name, maxRetries, seller, shown, tries] of [
    ['answered', 2, { ...short, replies: (message) => (message < 3 ? bad(message) : undefined) }, ['reply to question A'], [1, 2]],
    ['after a tool', 1, { ...short, tools: [{ name: 'read', arguments: { path: file } }], rounds: 2, replies: (message) => (message === 2 ? bad(message) : undefined) }, ['tool_use', 'tool_result', 'reply to question A'], [2]],
    ['never answered', 2, { ...short, replies: bad }, ['bad 3'], [1, 2, 3]],
    ['not asked again', 0, { ...short, replies: bad }, ['bad 1'], [1]],
    ['refused, then summarized', 0, { limit: 180_000 }, ['reply to question A'], []],
  ] satisfies Array<[string, number, Seller, string[], number[]]>) {
    settings(t, { retry: { baseDelayMs: 10, maxRetries } });
    const chat = await longChat(t, seller);
    await chat.send('question A');
    const messages = await chat.messages();
    const after = messages.slice(messages.findIndex((message) => JSON.stringify(message.content).includes('"question A"')) + 1);
    assert.deepEqual(after.flatMap(({ content }) => (typeof content === 'string' ? [content] : content.map((block) => ('text' in block ? block.text : block.type)))), shown, name);
    // All of them stay in the chat's file.
    assert.deepEqual([1, 2, 3].filter((message) => chat.saved().includes(`bad ${message}`)), tries, name);
  }
  // Stopped before another try: nothing replaced it, also not the answer to the next question.
  settings(t, { retry: { baseDelayMs: 2_000 } });
  const stopped = await longChat(t, { ...short, replies: (message) => (message === 1 ? bad(1) : undefined) });
  const sent = stopped.send('question A');
  await until(() => stopped.saved().includes('bad 1'));
  await ended(stopped.stop());
  await ended(sent);
  assert.match(JSON.stringify((await stopped.messages()).at(-1)!.content), /bad 1/);
  assert.equal((await stopped.send('question B')).ok, true);
  assert.match(JSON.stringify((await stopped.messages()).at(-3)!.content), /bad 1/);
});

test('a try that a later one replaced is not shown in a chat opened again, but the tokens saved with it count', async () => {
  mkdirSync(CHAT_SESSIONS_DIR, { recursive: true });
  const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
  manager.appendMessage({ role: 'user', content: 'question A', timestamp: 1 });
  for (const [text, stopReason, inputTokens, outputTokens] of [['bad', 'error', 1_000, 20], ['good', 'stop', 1_100, 300]] as const) {
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason, timestamp: 2, usage: { inputTokens, outputTokens } as never });
  }
  // A reply that also names its tokens in what the app adds to it.
  manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'more' }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: 3, usage: { inputTokens: 1, outputTokens: 1 } as never, ...{ meta: { inputTokens: 500, outputTokens: 7 } } });
  const store = new PiConversationStore();
  const id = manager.getSessionId();
  const { messages, usage } = (await store.get(id))!;
  assert.deepEqual(messages.slice(1).map(({ content }) => content), [[{ type: 'text', text: 'good' }], [{ type: 'text', text: 'more' }]]);
  assert.deepEqual(usage, { inputTokens: 2_600, outputTokens: 327 });
  assert.equal((await store.list()).find((chat) => chat.id === id)?.totalTokens, 2_927);
});

test('Stop ends a retried turn that waits for an approval or is about to ask for one, and the next message goes out', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const file = path.join(home, 'not written.txt');
  const tools = [{ name: 'write', arguments: { path: file, content: 'x' } }];
  for (const [when, asked] of [['chat:tool-approval-requested', 1], ['chat:ai-tool-executing', 0]] as const) {
    for (const seller of [{ old: 1, sizes: [100], overloaded: 1 }, { limit: 180_000, overloaded: 2 }] satisfies Seller[]) {
      const chat = await longChat(t, { ...seller, tools, rounds: 1 });
      const stopped = chat.stopWhenShown(when);
      const sent = chat.send('question A');
      await ended(stopped);
      const next = chat.send('question B');
      assert.equal((await ended(sent)).stopReason?.kind, 'aborted', when);
      assert.equal((await ended(next)).ok, true, when);
      assert.match(chat.bodies.at(-1)!, /question B/);
      for (const channel of ['chat:tool-approval-requested', 'chat:tool-approval-cleared']) assert.equal(chat.events(channel).length, asked, `${when}: ${channel}`);
      assert.deepEqual(chat.results(), ['Request aborted.'], when);
      assert.ok(!existsSync(file));
    }
  }
});

test('a turn stopped while its last error is being saved ends as stopped, and the error is saved with its privacy mode', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  // Overloaded, then answered with a tool call, then refused.
  const chat = await longChat(t, { old: 1, sizes: [100], overloaded: 1, tools: [{ name: 'read', arguments: { path: path.join(home, 'no such file') } }], rounds: 1, unserved: () => chat.bodies.length === 2 });
  let stopped: Promise<void> | undefined;
  beforeSaved(t, (reply) => /no seller/.test(reply.errorMessage ?? ''), async () => {
    stopped = chat.stop();
    await sleep(50);
  });
  assert.equal((await ended(chat.send('question A'))).stopReason?.kind, 'aborted');
  await ended(stopped!);
  assert.deepEqual(chat.events('chat:ai-done'), []);
  assert.equal(chat.events('chat:ai-stream-error').length, 1);
  const last = JSON.parse(chat.saved().trim().split('\n').at(-1)!) as { message: { errorMessage: string; meta?: { privacy?: string } } };
  assert.match(last.message.errorMessage, /no seller/);
  assert.equal(last.message.meta?.privacy, 'anonymous');
});

test('Stop while pi waits to retry ends the turn as stopped, and no other request goes out', async (t) => {
  settings(t, { retry: { baseDelayMs: 2_000 } });
  for (const seller of [{ old: 1, sizes: [100], overloaded: 1 }, { limit: 180_000, overloaded: 2 }] satisfies Seller[]) {
    const chat = await longChat(t, seller);
    const sent = chat.send('question A');
    await until(() => chat.saved().includes('503 overloaded'));
    await sleep(50);
    await ended(chat.stop());
    const { ok, stopReason } = await ended(sent);
    assert.deepEqual([ok, stopReason?.kind], [false, 'aborted']);
    const { length } = chat.requests;
    await sleep(50);
    assert.equal(chat.bodies.length, seller.overloaded);
    assert.equal(chat.requests.length, length);
  }
  // Before pi starts to wait: it doesn't wait either.
  const chat = await longChat(t, { old: 1, sizes: [100], overloaded: 1 });
  let stopped: Promise<void> | undefined;
  beforeSaved(t, (reply) => /overloaded/.test(reply.errorMessage ?? ''), async () => { stopped = chat.stop(); });
  const start = Date.now();
  assert.equal((await ended(chat.send('question A'))).stopReason?.kind, 'aborted');
  await ended(stopped!);
  assert.ok(Date.now() - start < 1_500, `${Date.now() - start} ms`);
  assert.equal(chat.requests.length, 1);
});

test('Stop right after pi set up its retry still keeps that request back', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const chat = await longChat(t, { old: 1, sizes: [100], overloaded: 1 });
  const session = AgentSession.prototype as unknown as { _handleRetryableError: (message: object) => Promise<boolean> };
  const retry = session._handleRetryableError;
  let stopped: Promise<void> | undefined;
  t.mock.method(session, '_handleRetryableError', async function (this: typeof session, message: object) {
    const retries = await retry.call(this, message);
    stopped ??= chat.stop();
    return retries;
  });
  assert.equal((await ended(chat.send('question A'))).stopReason?.kind, 'aborted');
  await ended(stopped!);
  await sleep(100);
  assert.deepEqual(chat.requests, ['question A']);
});

test('a reply without words or tool calls is no answer', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const replied = async (seller: Seller) => {
    const chat = await longChat(t, { old: 1, sizes: [100], uncounted: true, ...seller });
    const { ok, error } = await chat.send('question A');
    assert.equal(chat.events('chat:ai-done').length, ok ? 1 : 0);
    assert.equal(chat.events('chat:ai-stream-error').length, ok ? 0 : 1);
    return { ok, error, done: chat.events('chat:ai-stream-done').map(({ unfinished }) => unfinished) };
  };
  const nothing = [{ content: '' }, { content: ' \n', reasoning_content: 'a long thought' }];
  for (const delta of nothing) {
    // After an overload its error stays. Without one, the reply itself is the error.
    const retried = await replied({ overloaded: 1, replies: () => ({ delta, finish: 'stop' }) });
    assert.equal(retried.ok, false);
    assert.match(retried.error!, /overloaded/);
    const first = await replied({ replies: () => ({ delta, finish: 'stop' }) });
    assert.equal(first.ok, false);
    assert.match(first.error!, /empty reply/);
    // One cut off while it thinks has its own note, also as the retry of one that failed.
    for (const overloaded of [0, 1]) {
      const cut = await replied({ overloaded, replies: () => ({ delta, finish: 'length' }) });
      assert.equal(cut.ok, true, `${overloaded}: ${cut.error}`);
      assert.deepEqual(cut.done, ['length']);
    }
  }
  // Words that were cut off are an answer, also of a retry.
  assert.equal((await replied({ overloaded: 1, replies: () => ({ delta: { content: 'a few words' }, finish: 'length' }) })).ok, true);
});

test('a model may end without words only once it wrote something or a tool did its work', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const file = path.join(home, 'there.txt');
  writeFileSync(file, 'words');
  const read = (args: object | null): Seller => ({ tools: [{ name: 'read', arguments: args }], rounds: 1 });
  const missing = read({ path: path.join(home, 'no such file') });
  const silence = { delta: { content: '' }, finish: 'stop' };
  const withWords = { delta: { content: 'a few words', tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish: 'tool_calls' };
  for (const [name, seller, last, ok] of [
    ['missing file', missing, silence, false],
    ['cut-off call', { ...read({ path: file }), cutCalls: true }, silence, false],
    ['wrong arguments', read({}), silence, false],
    ['words after a failed call', missing, undefined, true],
    ['a file that was read', read({ path: file }), silence, true],
    ['words before a failed call', {}, silence, true],
  ] satisfies Array<[string, Seller, { delta: object; finish: string } | undefined, boolean]>) {
    for (const overloaded of [0, 1]) {
      const chat = await longChat(t, { old: 1, sizes: [100], ...seller, overloaded, replies: (message) => (message === overloaded + 2 ? last : name === 'words before a failed call' ? withWords : undefined) });
      const sent = await chat.send('question A');
      assert.equal(sent.ok, ok, `${name}, ${overloaded}: ${sent.error}`);
      if (!ok) assert.match(sent.error!, overloaded ? /overloaded/ : /empty reply/, name);
      assert.equal(chat.requests.length, overloaded + 2, name);
      assert.deepEqual([chat.events('chat:ai-done').length, chat.events('chat:ai-stream-error').length], ok ? [1, 0] : [0, 1], name);
    }
  }
  // Once it got somewhere, an overload in the middle of the turn is over when the retry ends normally, also without words.
  for (const [name, seller, first] of [['a file that was read', read({ path: file }), undefined], ['words before a failed call', {}, withWords]] as const) {
    for (const finish of ['stop', 'length']) {
      const chat = await longChat(t, { old: 1, sizes: [100], ...seller, overloaded: 2, replies: (message) => (message === 1 ? first : { ...silence, finish }) });
      const { ok, error } = await chat.send('question A');
      assert.equal(ok, true, `${name}, ${finish}: ${error}`);
      assert.equal(chat.requests.length, 3, name);
      assert.deepEqual([chat.events('chat:ai-done').length, chat.events('chat:ai-stream-error').length], [1, 0], name);
    }
  }
  // A refusal that a summary answered is no longer the error.
  const refused = await longChat(t, { limit: 180_000, replies: () => silence });
  assert.match((await refused.send('question A')).error!, /empty reply/);
});

test('an overload after a summary is no answer: refused again, the chat gets no second summary', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  const chat = await longChat(t, { limit: 0, overloaded: 2 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /maximum context length/);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question A', 'question A']);
  assert.equal(chat.saved().split('"type":"compaction"').length - 1, 1);
});

test('a chat too long for the model to summarize at once is not sent for a summary', async (t) => {
  // As after a switch from a model with a larger window: what it can't read doesn't fit after a summary either.
  const chat = await longChat(t, { windows: { m: 32_000 }, old: 7, counted: 63_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, false);
  assert.match(error!, /even with a summary\. Choose a model with a larger context window/);
  assert.deepEqual(chat.requests, ['question A']);
});

test('a summary that leaves little room to write it asks for no more than that, as the seller may count more', async (t) => {
  // 27,000 tokens to summarize, which the seller counts as 4% more.
  const chat = await longChat(t, { windows: { m: 32_000 }, strict: true, density: 4 / 1.04, old: 3, sizes: [54_000, 54_000, 24_000], counted: 33_500 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['summary', 'question A']);
  assert.ok(chat.summaryLimits[0]! < 4_000, String(chat.summaryLimits));
  assert.match(chat.bodies.at(-1)!, /the summary/);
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

test('a summary is asked to be short enough for a seller that counts it too', async (t) => {
  const chat = await longChat(t, { windows: { m: 32_000 }, strict: true, old: 3, sizes: [36_000, 52_000, 36_000], counted: 32_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['summary', 'question A']);
});

test('a refused message is answered after a summary, however long the reply was that broke off before', async (t) => {
  settings(t, { retry: { baseDelayMs: 10 } });
  // That reply is as long as the window, but it is not sent again.
  const chat = await longChat(t, { old: 4, windows: { m: 32_000 }, brokenOff: 120_000 });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'question A']);
  assert.ok(!chat.bodies.at(-1)!.includes('bbbb'));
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
const readingChat = async (t: TestContext, calls: number, tokens: number, seller: Seller = { windows: { m: 32_000 } }, line = 'a line of the answer that is a bit longer\n') => {
  const files = Array.from({ length: calls }, (_, n) => path.join(home, `answer-${n}.txt`));
  files.forEach((file, n) => writeFileSync(file, `${line.repeat(tokens * 4 / line.length)}exact value ${n}`));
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
  const question = 'question A '.padEnd(88_000, 'a');
  const { ok, error } = await chat.send(question);
  assert.equal(ok, true, error);
  for (const body of chat.bodies.slice(-2)) assert.match(body, /the summary old 0 /);
  // The first summary is asked for in two halves.
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question A', 'question A', 'summary', 'question A']);
  // Opened again, the chat shows the question too, which only the summary still tells the model.
  assert.ok(!chat.bodies.at(-1)!.includes(question));
  assert.deepEqual(await chat.reopened(), [question, 'reply to question A']);
});

test('a chat opened again shows the question of a turn its last summary split, once, and no older ones', async () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (const [summaries, shown] of [
    [[], ['one', 'reply one', 'two', 'step two', 'reply two']],
    // From a question on, also when a choice of model before it is kept with it.
    [['two'], ['two', 'step two', 'reply two']],
    [['model'], ['two', 'step two', 'reply two']],
    [['reply one'], ['one', 'reply one', 'two', 'step two', 'reply two']],
    [['step two'], ['two', 'step two', 'reply two']],
    // Only the last one counts.
    [['reply one', 'reply two'], ['two', 'reply two']],
    [['reply one', 'two'], ['two', 'step two', 'reply two']],
  ] as const) {
    const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
    const ids = new Map<string, string>();
    const say = (role: 'user' | 'assistant', text: string) => ids.set(text, manager.appendMessage(role === 'user' ? { role, content: text, timestamp: 1 } : {
      role, content: [{ type: 'text', text }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: 1, usage,
    }));
    say('user', 'one');
    say('assistant', 'reply one');
    ids.set('model', manager.appendModelChange('antseed-gateway', 'm'));
    say('user', 'two');
    say('assistant', 'step two');
    say('assistant', 'reply two');
    for (const kept of summaries) manager.appendCompaction('a summary', ids.get(kept)!, 1);
    say('user', 'three');
    const { messages } = (await new PiConversationStore().get(manager.getSessionId()))!;
    const words = messages.map(({ content }) => (typeof content === 'string' ? content : content.map((block) => ('text' in block ? block.text : '')).join('')));
    assert.deepEqual(words, [...shown, 'three'], summaries.join());
  }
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

test('a summary as long as its request allows still leaves room for the turn to go on', async (t) => {
  const strict: Seller = { windows: { m: 64_000 }, strict: true, summaryLength: 'longest' };
  // In a refused turn, in two halves.
  const { chat, files } = await readingChat(t, 4, 12_000, strict);
  const refused = await chat.send('question A');
  assert.equal(refused.ok, true, refused.error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'summary', 'summary', 'question A']);
  for (const n of files.keys()) assert.ok(chat.bodies.at(-1)!.includes(`exact value ${n}`));
  // Before a message that is sent for the first time.
  const before = await longChat(t, { ...strict, old: 3, counted: 40_000 });
  const { ok, error } = await before.send('question A '.padEnd(180_000, 'a'));
  assert.equal(ok, true, error);
  assert.deepEqual(before.requests.filter((request) => request !== 'summary'), ['question A']);
  // About a useful reply's 4,000 tokens, by the app's own count.
  for (const limit of [chat.replyLimits.at(-1)!, before.replyLimits[0]!]) assert.ok(limit > 3_500, String(limit));
});

test('a model that writes short replies goes on after one summary, also when the seller counts the reply', async (t) => {
  const strict: Seller = { old: 2, windows: { m: 32_768 }, strict: true, maxOutput: 1_024, summaryLength: 'longest' };
  const { chat, files } = await readingChat(t, 4, 6_000, strict);
  const refused = await chat.send('question A');
  assert.equal(refused.ok, true, refused.error);
  for (const n of files.keys()) assert.ok(chat.bodies.at(-1)!.includes(`exact value ${n}`));
  const before = await longChat(t, { ...strict, windows: { m: 32_000 }, sizes: [38_000, 9_000], counted: 32_000 });
  const { ok, error } = await before.send('question A '.padEnd(94_000, 'a'));
  assert.equal(ok, true, error);
  for (const { saved, requests } of [chat, before]) {
    assert.equal(saved().split('"type":"compaction"').length - 1, 1);
    assert.equal(requests.at(-1), 'question A');
  }
  assert.equal(before.requests.filter((request) => request !== 'summary').length, 1);
});

test('no summary is paid for that leaves no room once the request is JSON, or the seller counts a little more', async (t) => {
  const small: Seller = { old: 2, windows: { m: 32_768 }, strict: true, maxOutput: 1_024, summaryLength: 'longest' };
  const short = `${'x'.repeat(14)}\n`;
  for (const [name, tokens, seller, line, fits] of [
    ['short lines', 6_250, small, short, false],
    ['fewer short lines', 5_600, small, short, true],
    ['counts more', 6_250, { ...small, density: 3.9 }, undefined, false],
    ['counts more, larger window', 12_000, { windows: { m: 64_000 }, strict: true, summaryLength: 'longest', density: 3.9 }, undefined, true],
  ] satisfies Array<[string, number, Seller, string | undefined, boolean]>) {
    const { chat } = await readingChat(t, 4, tokens, seller, line);
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, fits, `${name}: ${error}`);
    assert.equal(chat.requests.includes('summary'), fits, name);
    assert.equal(chat.saved().includes('"type":"compaction"'), fits, name);
  }
});

test('a tool call that the model sent without arguments does not keep a chat from being summarized', async (t) => {
  const chat = await longChat(t, { windows: { m: 64_000 }, strict: true, old: 3, tools: [{ name: 'read', arguments: null }], rounds: 1 });
  assert.equal((await chat.send('question A')).ok, true);
  assert.match(chat.saved(), /"arguments":null/);
  const { ok, error } = await chat.send('question B '.padEnd(120_000, 'b'));
  assert.equal(ok, true, error);
  assert.ok(chat.requests.includes('summary'));
});

const PROTOCOLS = [undefined, 'openai-responses', 'anthropic-messages'] as const;

test('the ids of many tool calls count when a turn has to fit after its summary, on every protocol', async (t) => {
  const plain = path.join(home, 'sample.txt');
  writeFileSync(plain, 'x'.repeat(400));
  const quoted = path.join(home, 'a "quoted" näme.txt');
  writeFileSync(quoted, 'é'.repeat(720));
  const small: Seller = { old: 1, windows: { m: 32_768 }, strict: true, summaryLength: 128 };
  const reads = (count: number, file: string) => Array.from({ length: count }, () => ({ name: 'read', arguments: { path: file } }));
  for (const [name, seller] of [
    ...PROTOCOLS.map((protocol) => [protocol, { ...small, protocol, idLength: 64, tools: reads(100, plain) }] as const),
    ['counts more', { ...small, protocol: 'openai-responses', idLength: 29, density: 3.9, tools: reads(64, quoted) }],
  ] satisfies Array<readonly [string | undefined, Seller]>) {
    const chat = await longChat(t, seller);
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, `${name}: ${error}`);
    assert.equal(chat.saved().split('"type":"compaction"').length - 1, 1, name);
    assert.ok(chat.bodies.at(-1)!.includes('call-63'), name);
    assert.match(chat.results().join(''), /^(x+|é+)$/, name);
    // With room for a useful reply, but a shorter one than usual.
    assert.ok(chat.replyLimits.at(-1)! >= 4_000 && chat.replyLimits.at(-1)! < chat.replyLimits[0]!, `${name}: ${chat.replyLimits}`);
  }
});

test('a last summary full of quotes and line breaks still leaves the next one room to be written, on every protocol', async (t) => {
  for (const protocol of PROTOCOLS) {
    const chat = await longChat(t, { windows: { m: 64_000 }, strict: true, old: 9, sizes: Array<number>(6).fill(34_666), lastSummary: 'summary'.padEnd(16_000, '"\n'), protocol });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, `${protocol}: ${error}`);
    assert.deepEqual([...new Set(chat.requests)], ['summary', 'question A'], protocol);
    assert.equal(chat.requests.at(-1), 'question A', protocol);
    assert.equal(chat.requests.filter((request) => request === 'question A').length, 1, protocol);
    assert.equal(chat.saved().split('"type":"compaction"').length - 1, 2, protocol);
  }
});

test('a tool call without arguments can be summarized too, and the chat keeps it as it was', async (t) => {
  const before = await longChat(t, { windows: { m: 64_000 }, strict: true, old: 6, counted: 64_000, filesRead: [null] });
  const sent = await before.send('question A');
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual([...new Set(before.requests)], ['summary', 'question A']);
  assert.match(before.saved(), /"arguments":null/);
  // At the start of a split turn, which pi summarizes on its own.
  const files = [0, 1].map((n) => path.join(home, `half-${n}.txt`));
  files.forEach((file) => writeFileSync(file, 'a line of text\n'.repeat(1_900)));
  const within = await longChat(t, { windows: { m: 64_000 }, old: 1, rounds: 5, tools: [{ name: 'read', arguments: null }, ...files.map((file) => ({ name: 'read', arguments: { path: file } }))] });
  const refused = await within.send('question A');
  assert.equal(refused.ok, true, refused.error);
  assert.match(within.requests.join(), /summary,summary/);
  assert.match(within.saved(), /"arguments":null/);
});

test('the files pi lists after a summary count when it has to fit', async (t) => {
  const filesRead = (count: number) => Array.from({ length: count }, (_, n) => `/${`${n}-`.padEnd(158, 'f')}`);
  const seller: Seller = { windows: { m: 64_000 }, strict: true, summaryLength: 'longest' };
  const { chat } = await readingChat(t, 4, 12_000, { ...seller, filesRead: filesRead(60) });
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.match(chat.bodies.at(-1)!, /<read-files>/);
  // Their names alone leave no room for a summary: none is paid for.
  const { chat: full } = await readingChat(t, 4, 12_000, { ...seller, filesRead: filesRead(160) });
  assert.equal((await full.send('question A')).ok, false);
  assert.ok(!full.requests.includes('summary'));
  assert.ok(!full.saved().includes('"type":"compaction"'));
});

test('a summary too long for the turn to go on is not saved', async (t) => {
  // Each half would fit, but not both: the seller wrote more than it was asked for. Line breaks take twice the room.
  for (const summary of [{ summaryLength: 21_000 }, { summaryLength: 10_000, summaryFill: '\n' }]) {
    const { chat } = await readingChat(t, 4, 12_000, { windows: { m: 64_000 }, ...summary });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, false);
    assert.match(error!, /maximum context length/);
    assert.deepEqual(chat.requests.slice(-2), ['summary', 'summary']);
    assert.ok(chat.summaryLimits.every((limit) => limit < summary.summaryLength / 4), String(chat.summaryLimits));
    assert.ok(!chat.saved().includes('"type":"compaction"'));
  }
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

test('a message that leaves room only for a shorter reply asks for one at once when there is nothing to summarize', async (t) => {
  // The system prompt and the tools take 3,900 tokens.
  const small: Seller = { windows: { m: 16_000 }, maxOutput: 8_000, strict: true, counted: 4_000 };
  for (const [name, seller, length] of [
    ['a short chat', { old: 1, sizes: [100] }, 24_000],
    // The summary fails, so all of the chat is sent.
    ['a failed summary', { old: 3, sizes: [6_000, 6_000, 6_000], counted: 8_500, failSummaries: true }, 4_000],
  ] satisfies Array<[string, Seller, number]>) {
    const chat = await longChat(t, { ...small, ...seller });
    const { ok, error } = await chat.send('question A '.padEnd(length, 'a'));
    assert.equal(ok, true, `${name}: ${error}`);
    assert.deepEqual(chat.requests, [...('failSummaries' in seller ? ['summary'] : []), 'question A'], name);
    assert.ok(chat.replyLimits[0]! > 4_000 && chat.replyLimits[0]! < 8_000, `${name}: ${chat.replyLimits}`);
  }
  // A full one when it fits.
  const short = await longChat(t, { ...small, old: 1, sizes: [100] });
  assert.equal((await short.send('question A')).ok, true);
  assert.deepEqual(short.replyLimits, [8_000]);
});

test('the length of a reply goes by what the last one counted, not by an estimate that is higher', async (t) => {
  // By its letters the chat takes 180,000 tokens, which would leave little room; the seller counted 60,000.
  const chat = await longChat(t, { counted: 60_000, windows: { m: 200_000 }, maxOutput: 32_000, density: 12 });
  assert.equal((await chat.send('question A')).ok, true);
  assert.deepEqual(chat.replyLimits, [32_000]);
});

test('a turn refused after its tools answered goes on with a shorter reply when there is nothing to summarize', async (t) => {
  const small: Seller = { windows: { m: 16_000 }, maxOutput: 8_000, strict: true, old: 1, sizes: [100] };
  const { chat } = await readingChat(t, 1, 6_000, small);
  const { ok, error } = await chat.send('question A');
  assert.equal(ok, true, error);
  assert.deepEqual(chat.requests, ['question A', 'question A', 'question A']);
  assert.ok(chat.replyLimits[2]! > 2_000 && chat.replyLimits[2]! < 8_000, String(chat.replyLimits));
  assert.equal(chat.results().length, 1);
  assert.deepEqual(chat.events('chat:ai-stream-error'), []);
  // Once: a seller that still refuses it ends the turn, with what to do about it.
  const { chat: refused } = await readingChat(t, 1, 6_000, { ...small, density: 2.5 });
  const end = await refused.send('question A');
  assert.equal(end.ok, false);
  assert.match(end.error!, /too long for .*larger context window/);
  assert.deepEqual(refused.requests, ['question A', 'question A', 'question A']);
  // Not at all when the answer alone fills the window.
  const { chat: full } = await readingChat(t, 1, 12_000, small);
  assert.equal((await full.send('question A')).ok, false);
  assert.deepEqual(full.requests, ['question A', 'question A']);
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

test('quitting while a message waits for the list of models keeps a summary from starting, unless the app does not quit after all', async (t) => {
  const waiting = async (seller: Seller) => {
    let list = () => {};
    let asked = false;
    const listed = new Promise<void>((resolve) => { list = resolve; });
    const chat = await longChat(t, { windows: { m: 200_000 }, ...seller, beforeListing: () => { asked = true; return listed; } });
    const sent = chat.send('question A');
    await until(() => asked);
    chat.engine.stopSummaries();
    return { chat, sent, list };
  };
  const long = { counted: 190_000 };
  const stopped = await waiting(long);
  stopped.list();
  assert.equal((await ended(stopped.sent)).stopReason?.kind, 'aborted');
  assert.deepEqual(stopped.chat.requests, []);
  // The question stays in the chat, once.
  assert.deepEqual(await stopped.chat.reopened(), ['question A']);
  stopped.chat.engine.resumeSummaries();
  assert.equal((await stopped.chat.send('question B')).ok, true);
  assert.deepEqual(stopped.chat.requests, ['summary', 'question B']);

  // The app stayed open before the list came.
  const resumed = await waiting(long);
  resumed.chat.engine.resumeSummaries();
  resumed.list();
  assert.equal((await resumed.sent).ok, true);
  assert.deepEqual(resumed.chat.requests, ['summary', 'question A']);

  // A message that needs no summary goes out as before.
  const short = await waiting({ old: 1, sizes: [100] });
  short.list();
  assert.equal((await short.sent).ok, true);
  assert.deepEqual(short.chat.requests, ['question A']);
});

test('a summary that was cut off or is blank does not replace the chat', async (t) => {
  for (const how of ['length', 'blank', 'closed'] as const) {
    const chat = await longChat(t, { summaryEnds: () => how });
    assert.equal((await chat.send('question A')).ok, true);
    assert.equal((await chat.send('question B')).ok, true);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question B'], how);
    assert.doesNotMatch(chat.saved(), /"type":"compaction"/, how);
    // The next message carries the whole chat.
    assert.match(chat.bodies.at(-1)!, /old 0 .*reply to question A/, how);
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

test('a message after a failed summary still carries the last reply', async (t) => {
  // The seller takes more than the window the chat counts with, so the reply itself is fine.
  const chat = await longChat(t, { used: 250_000, failSummaries: true });
  await chat.send('question A');
  await chat.send('question B');
  for (const text of ['old 0 ', 'question A', 'reply to question A']) assert.ok(chat.bodies.at(-1)!.includes(text), text);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
});

test('a chat is summarized once its last reply and the next message pass the window minus the room for a reply', async (t) => {
  // The window is 200,000 and a reply may take 16,384; the reply itself counts 50, and question B 23 with the JSON around it.
  for (const [used, summaries] of [[200_000 - 16_384 - 73, 0], [200_000 - 16_384 - 72, 1]] as const) {
    const chat = await longChat(t, { used });
    await chat.send('question A');
    await chat.send('question B');
    assert.equal(chat.requests.filter((request) => request === 'summary').length, summaries, String(used));
  }
});

test('a stopped reply, which is not sent again, does not get a chat summarized', async (t) => {
  // 47,616 tokens leave room for a reply. The chat takes 40,000, and with what the first message got more than that.
  const words = 'b'.repeat(48_000);
  for (const [name, stalls] of [
    ['words', { delta: { content: words } }],
    ['thoughts', { delta: { reasoning_content: words } }],
    ['a token count', { delta: { content: 'b' }, counted: 52_000 }],
    ['words and a token count', { delta: { content: words }, counted: 52_000 }],
  ] as const) {
    const chat = await longChat(t, { old: 4, counted: 40_000, windows: { m: 64_000 }, stalls });
    const stopped = chat.stopWhenShown('chat:ai-stream-delta');
    const sent = chat.send('question A');
    await ended(stopped);
    assert.equal((await ended(sent)).stopReason?.kind, 'aborted', name);
    assert.match(chat.saved(), /"stopReason":"aborted"/, name);
    assert.equal(chat.saved().includes('"totalTokens":52000'), 'counted' in stalls, name);
    const { ok, error } = await chat.send('question B');
    assert.equal(ok, true, `${name}: ${error}`);
    assert.deepEqual(chat.requests, ['question A', 'question B'], name);
    assert.ok(!chat.bodies.at(-1)!.includes('bbbb'), name);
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

test('the count of another model, which was sent images, does not get a chat summarized after a switch to one that takes none', async (t) => {
  // 30,000 tokens of text. The first model also counted 21 images, which is too much for this window.
  const seller: Seller = { old: 3, sizes: [40_000, 40_000, 40_000], images: 7, counted: 55_000, windows: { m: 64_000, 'sees-images': 64_000 }, textOnly: true };
  for (const [answeredBy, requests] of [['sees-images', ['question A']], ['m', ['summary', 'question A']]] as const) {
    const chat = await longChat(t, { ...seller, answeredBy });
    const { ok, error } = await chat.send('question A');
    assert.equal(ok, true, error);
    assert.deepEqual(chat.requests, requests, answeredBy);
    assert.doesNotMatch(chat.bodies[0]!, /image_url/);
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
    ['a longer question', { images: 20, sizes: short, maxOutput: 2_000 }, 'question A '.padEnd(732_000, 'a'), 12],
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
