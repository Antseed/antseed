import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentSession, SessionManager } from '@mariozechner/pi-coding-agent';

import './testing/without-electron.js';
import { gateway } from './testing/gateway-service.js';
import type { RegisterPiChatHandlersOptions } from './engine-types.js';

// Chats live under a temporary folder, never the user's own: set before the store's paths are read.
const home = mkdtempSync(path.join(tmpdir(), 'long-chat-'));
process.env.HOME = home;
process.env.ANTSEED_DESKTOP_ATTACH_ONLY = '1';
process.env.ANTSEED_DESKTOP_CONNECT_DATA_DIR = home;
const { CHAT_AGENT_DIR, CHAT_SESSIONS_DIR, PiConversationStore } = await import('./conversation-store.js');
const { registerPiChatHandlers } = await import('./engine.js');
assert.ok(CHAT_SESSIONS_DIR.startsWith(home));
after(() => rmSync(home, { recursive: true, force: true }));

type Seller = {
  /** Input tokens the seller counts for the whole chat; a summarized one counts 21,000. */
  used?: number;
  /** Model m refuses a longer prompt. */
  limit?: number;
  /** How long each summary takes in ms. */
  summaryMs?: number[];
  /** With which status each summary fails. */
  summaryFailures?: number[];
  /** The message with this number, from 1, fails. */
  failed?: number;
  /** How long each reply takes in ms. */
  replyMs?: number;
  /** How long a reply is, in characters. */
  replyLength?: number;
  /** What the gateway waits for before it lists its models. */
  beforeListing?: () => Promise<void>;
  /** How many old questions the chat has, of about 9,000 tokens each. */
  old?: number;
  /** Tokens the last old reply counted. */
  counted?: number;
};

/** A local server that plays the gateway and its seller, and what it was asked. */
async function startSeller(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], summaryFailures = [], failed, replyMs = 0, replyLength = 0, beforeListing }: Seller) {
  const requests: string[] = [];
  /** Everything each message carried. */
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/v1/models' && beforeListing) {
      await beforeListing();
      return json(200, { data: [{ id: 'm', type: 'text', context_length: 200_000 }] });
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const { model, messages } = JSON.parse(raw) as { model: string; messages: Array<{ content: unknown }> };
    const summary = raw.includes('<conversation>');
    const question = summary ? 'summary' : /question \w+/.exec(JSON.stringify(messages.at(-1)?.content))![0];
    requests.push(question);
    const input = messages.length > 25 ? used : 21_000;
    if (summary) {
      const number = requests.filter((request) => request === 'summary').length - 1;
      await sleep(summaryMs[number] ?? 0);
      if (summaryFailures[number]) return json(summaryFailures[number], { error: { message: 'no summary today' } });
    } else {
      bodies.push(raw);
      await sleep(replyMs);
      if (bodies.length === failed) return json(400, { error: { message: 'not now' } });
      if (model === 'm' && input > limit) return json(400, { error: { message: `This model's maximum context length is ${limit} tokens`, code: 'context_length_exceeded' } });
    }
    const text = summary ? 'the summary' : `reply to ${question}`.padEnd(replyLength, ' b');
    const chunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end([
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      chunk({ choices: [], usage: { prompt_tokens: input, completion_tokens: 50, total_tokens: input + 50 } }),
      'data: [DONE]\n\n',
    ].join(''));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, bodies };
}

/** A stored chat of long questions with short replies. */
function storeChat({ old = 20, counted = 1_010 }: Seller): SessionManager {
  mkdirSync(CHAT_SESSIONS_DIR, { recursive: true });
  const manager = SessionManager.create(mkdtempSync(path.join(home, 'work-')), CHAT_SESSIONS_DIR);
  manager.appendModelChange('antseed-gateway', 'm');
  manager.appendSessionInfo('Already named');
  const start = Date.now() - 1_000_000;
  for (let i = 0; i < old; i++) {
    manager.appendMessage({ role: 'user', content: `old ${i} `.padEnd(36_000, 'a'), timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: i === old - 1 ? counted : 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  return manager;
}

/** That chat on that seller, driven by the app's own chat engine and pi. The model's window is 200,000 tokens. */
async function longChat(t: TestContext, seller: Seller) {
  const { origin, ...asked } = await startSeller(t, seller);
  const manager = storeChat(seller);
  const id = manager.getSessionId();
  Object.assign(gateway, { origin, privacy: 'anonymous' });
  let replyShown = () => {};
  const engine = registerPiChatHandlers({
    ipcMain: { handle: () => {} } as unknown as RegisterPiChatHandlersOptions['ipcMain'],
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel) => { if (channel === 'chat:ai-stream-done') replyShown(); },
    appendSystemLog: () => {},
  });
  return {
    ...asked,
    engine,
    send: (question: string) => engine.sendMessageStream(id, question),
    /** Resolves once the window shows the reply and can send again. */
    sendUntilShown: (question: string) => new Promise<void>((resolve, reject) => {
      replyShown = resolve;
      engine.sendMessageStream(id, question).catch(reject);
    }),
    stop: () => engine.abort(id),
    switchModel: (model: string) => engine.setConversationModel(id, model),
    /** Draws an image, then goes back to the text model. */
    addImage: async () => {
      const store = new PiConversationStore();
      await store.appendImageGeneration(id, 'draw a cat', '<generated-image id="1" mime="image/png" name="cat.png">', 'an-image-model');
      await store.setModel(id, 'm');
    },
    /** The chat's file. */
    saved: () => readFileSync(manager.getSessionFile()!, 'utf8'),
    /** The words of its new messages, read again as after a restart. */
    reopened: async () => (await new PiConversationStore().get(id))!.messages
      .map(({ content }) => (typeof content === 'string' ? content : content.map((block) => ('text' in block ? block.text ?? '' : '')).join('')))
      .filter((text) => text.includes('question')),
  };
}

const until = async (done: () => boolean) => {
  for (const start = Date.now(); !done(); await sleep(5)) assert.ok(Date.now() - start < 5_000, 'waited too long');
};

test('a long chat is summarized once, before the next message, and keeps its newest reply', async (t) => {
  const chat = await longChat(t, { summaryMs: [600, 0] });
  await chat.send('question A');
  await chat.send('question B');
  await sleep(700);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B', 'reply to question B']);
  // That reply counted the summarized chat.
  await chat.send('question C');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B', 'question C']);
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
  await chat.stop();
  assert.equal((await stopped).stopReason?.kind, 'aborted');
  await sleep(500);
  assert.deepEqual(chat.requests, ['question A', 'summary']);
  assert.doesNotMatch(chat.saved(), /"type":"compaction"/);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B']);

  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'summary', 'question C']);
  assert.ok(chat.bodies.at(-1)!.includes('question B'));
});

test('Stop during the summary still ends the message when its question cannot be saved', async (t) => {
  const chat = await longChat(t, { counted: 190_000, summaryMs: [400] });
  const sent = chat.send('question A');
  await until(() => chat.requests.includes('summary'));
  t.mock.method(SessionManager.prototype, 'appendMessage', () => { throw new Error('no space left on the disk'); });
  await chat.stop();
  assert.equal((await sent).stopReason?.kind, 'aborted');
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

test('quitting during the summary keeps the question in the chat, and lets a reply on its way finish', async (t) => {
  const summarizing = await longChat(t, { summaryMs: [400, 0] });
  await summarizing.send('question A');
  const stopped = summarizing.send('question B');
  await until(() => summarizing.requests.includes('summary'));
  summarizing.engine.stopSummaries();
  assert.deepEqual(await summarizing.reopened(), ['question A', 'reply to question A', 'question B']);
  assert.equal((await stopped).stopReason?.kind, 'aborted');
  assert.deepEqual(summarizing.requests, ['question A', 'summary']);
  // The app did not quit after all.
  summarizing.engine.resumeSummaries();
  assert.equal((await summarizing.send('question C')).ok, true);
  assert.deepEqual(summarizing.requests, ['question A', 'summary', 'summary', 'question C']);

  const replying = await longChat(t, { replyMs: 200 });
  const reply = replying.send('question A');
  await until(() => replying.requests.includes('question A'));
  replying.engine.stopSummaries();
  assert.equal((await reply).ok, true);
  assert.deepEqual(await replying.reopened(), ['question A', 'reply to question A']);
});

test('quitting while a message waits for the list of models keeps a summary from starting, unless the app does not quit after all', async (t) => {
  for (const [how, counted, requests] of [
    ['quits', 190_000, []],
    ['stays open', 190_000, ['summary', 'question A']],
    ['quits, and no summary is needed', 1_010, ['question A']],
  ] as const) {
    let list = () => {};
    let asked = false;
    const listed = new Promise<void>((resolve) => { list = resolve; });
    const chat = await longChat(t, { counted, beforeListing: () => { asked = true; return listed; } });
    const sent = chat.send('question A');
    await until(() => asked);
    chat.engine.stopSummaries();
    if (how === 'stays open') chat.engine.resumeSummaries();
    list();
    assert.equal((await sent).ok, requests.length > 0, how);
    assert.deepEqual(chat.requests, requests, how);
    // The question stays in the chat, once.
    assert.equal((await chat.reopened()).filter((text) => text === 'question A').length, 1, how);
  }
});

test('a message after a failed summary carries the whole chat, and the summary is asked for once, also when it ends within a turn', async (t) => {
  // The longer reply is cut from its question: pi would ask for two summaries at once, and ask again for the one that is overloaded.
  for (const replyLength of [0, 100_000]) {
    const chat = await longChat(t, { replyLength, summaryFailures: [400, 503] });
    await chat.send('question A');
    assert.equal((await chat.send('question B')).ok, true);
    await sleep(1_000);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
    for (const text of ['old 0 ', 'question A', 'reply to question A']) assert.ok(chat.bodies.at(-1)!.includes(text), text);
  }
});

test('a chat is not summarized again when the message after its summary failed', async (t) => {
  const chat = await longChat(t, { failed: 2 });
  await chat.send('question A');
  // Long enough that there is something to summarize again.
  assert.equal((await chat.send('question B '.padEnd(100_000, 'b'))).ok, false);
  assert.equal((await chat.send('question C')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B', 'question C']);
});

test('Stop during the reply after a summary keeps the question in the chat once', async (t) => {
  const chat = await longChat(t, { counted: 190_000, replyMs: 300 });
  const sent = chat.send('question A');
  await until(() => chat.requests.includes('question A'));
  await chat.stop();
  await sent;
  assert.deepEqual(await chat.reopened(), ['question A']);
});

test('a chat refused as too long is summarized before the next message, also after an image in between', async (t) => {
  for (const image of [false, true]) {
    const chat = await longChat(t, { limit: 180_000 });
    assert.equal((await chat.send('question A')).ok, false);
    if (image) await chat.addImage();
    assert.equal((await chat.send('question B')).ok, true);
    assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
  }
});

test('a refusal by another model does not get the chat summarized after a switch', async (t) => {
  const chat = await longChat(t, { limit: 180_000 });
  assert.equal((await chat.send('question A')).ok, false);
  await chat.switchModel('n');
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'question B']);
});

test('a chat is summarized once its last reply and the next message leave no room for a reply', async (t) => {
  // The window is 200,000 and a reply may take 16,384; the reply itself counts 50, and question B 3.
  const most = 200_000 - 16_384 - 53;
  for (const [name, used, summaries, image] of [['fits', most, 0, false], ['does not fit', most + 1, 1, false], ['an image, which counts nothing, in between', most + 1, 1, true]] as const) {
    const chat = await longChat(t, { used });
    await chat.send('question A');
    if (image) await chat.addImage();
    await chat.send('question B');
    assert.equal(chat.requests.filter((request) => request === 'summary').length, summaries, name);
  }
});

test('no summary is asked for when it would replace nothing, or when summaries are turned off in the settings', async (t) => {
  const short = await longChat(t, { old: 1 });
  assert.equal((await short.send('question A '.padEnd(740_000, 'b'))).ok, true);
  assert.deepEqual(short.requests, ['question A']);

  const file = path.join(CHAT_AGENT_DIR, 'settings.json');
  mkdirSync(CHAT_AGENT_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ compaction: { enabled: false } }));
  t.after(() => rmSync(file, { force: true }));
  const off = await longChat(t, { counted: 190_000, limit: 180_000 });
  for (const question of ['question A', 'question B']) assert.equal((await off.send(question)).ok, false);
  assert.deepEqual(off.requests, ['question A', 'question B']);
});
