import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionManager } from '@mariozechner/pi-coding-agent';

import './testing/without-electron.js';
import type { gateway as testGateway } from './testing/gateway-service.js';
import type { RegisterPiChatHandlersOptions } from './engine-types.js';

// Chats live under a temporary folder, never the user's own: set before the store's paths are read.
const home = mkdtempSync(path.join(tmpdir(), 'long-chat-'));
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
  /** Refuses a longer prompt. */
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
};
const SELLER = 'a'.repeat(40);
const OTHER_SELLER = 'b'.repeat(40);

/**
 * A stored chat of 20 long questions with short replies, on a local server that
 * plays the seller, driven by the app's own chat engine and pi. Unless the
 * gateway lists models, their window is the default: 200,000 tokens.
 */
async function longChat(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], titleMs, failSummaries = false, replyMs = 0, windows, old = 20, unserved, previewMs = [] }: Seller) {
  const requests: string[] = [];
  /** Each request with its model and whether it asks for Private sellers. */
  const sent: string[] = [];
  const previews: string[] = [];
  const bodies: string[] = [];
  let summaries = 0;
  let titles = 0;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/v1/models' && windows) {
      return json(200, { data: Object.entries(windows).map(([model, window]) => ({ id: model, type: window ? 'text' : 'image', context_length: window })) });
    }
    if (req.url !== '/v1/chat/completions') {
      await sleep(previewMs[previews.push(String(req.url)) - 1] ?? 0);
      return res.writeHead(404).end();
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const body = JSON.parse(raw) as { stream?: boolean; model: string; messages: Array<{ content: unknown }> };
    if (!body.stream) {
      await sleep(titleMs?.[titles++] ?? 0);
      return json(200, { choices: [{ message: { role: 'assistant', content: 'A fine title' } }] });
    }
    const question = /question \w+/.exec(JSON.stringify(body.messages.at(-1)?.content))?.[0];
    const summary = raw.includes('<conversation>');
    requests.push(summary ? 'summary' : String(question));
    const tee = Boolean(req.headers['x-antseed-require-tee']);
    sent.push(`${requests.at(-1)} on ${body.model}${tee ? ' (Private)' : ''}`);
    const model = body.model.split('@').at(-1)!;
    if (unserved?.(body.model, tee)) return json(400, { error: { message: 'no seller for this', type: 'invalid_request_error' } });
    const tokens = Math.ceil(raw.length / 4);
    if (windows && tokens > windows[model]!) {
      return json(400, { error: { message: `This model's maximum context length is ${windows[model]} tokens. However, you requested about ${tokens} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
    }
    const long = body.messages.length > 25;
    if (summary) {
      await sleep(summaryMs[summaries++] ?? 0);
      if (failSummaries) return json(400, { error: { message: 'no summary today', type: 'invalid_request_error' } });
    } else {
      bodies.push(raw);
      await sleep(replyMs);
      if (long && used > limit) {
        return json(400, { error: { message: `This model's maximum context length is ${limit} tokens. However, you requested about ${used} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
      }
    }
    const chunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
    const input = windows ? tokens : long ? used : 21_000;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-peer-id': SELLER }).end([
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: summary ? 'the summary' : `reply to ${question}` } }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      chunk({ choices: [], usage: { prompt_tokens: input, completion_tokens: 50, total_tokens: input + 50 } }),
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
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `old ${i} `.padEnd(36_000, 'a') }], timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  const id = manager.getSessionId();

  Object.assign(gateway, { origin, privacy: 'anonymous' });
  const handlers = new Map<string, (event: null, ...args: unknown[]) => Promise<unknown>>();
  let replyShown = () => {};
  const engine = registerPiChatHandlers({
    ipcMain: { handle: (channel: string, handler: (event: null, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) } as unknown as RegisterPiChatHandlersOptions['ipcMain'],
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel) => { if (channel === 'chat:ai-stream-done') replyShown(); },
    appendSystemLog: () => {},
  });
  return {
    requests,
    sent,
    previews,
    bodies,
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
    /** Resolves once the window shows the reply and can send again. */
    sendUntilShown: (question: string) => new Promise<void>((resolve, reject) => {
      replyShown = resolve;
      engine.sendMessageStream(id, question).catch(reject);
    }),
    /** Draws an image, then goes back to the text model. */
    addImage: async () => {
      const store = new PiConversationStore();
      await store.appendImageGeneration(id, 'draw a cat', 'a cat', 'an-image-model');
      await store.setModel(id, 'm');
    },
    stop: () => engine.abort(id),
    remove: () => handlers.get('chat:ai-delete-conversation')!(null, id),
    /** The chat's new messages, read again as after a restart. */
    reopened: async () => (await new PiConversationStore().get(id))!.messages
      .map((message) => (typeof message.content === 'string' ? message.content : message.content.map((block) => ('text' in block ? block.text ?? '' : '')).join('')))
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
});

test('a message refused as too long is not sent again by itself, and the next one summarizes the chat', async (t) => {
  const chat = await longChat(t, { limit: 180_000 });
  assert.equal((await chat.send('question A')).ok, false);
  await sleep(300);
  assert.deepEqual(chat.requests, ['question A']);
  assert.equal((await chat.send('question B')).ok, true);
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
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

test('a chat is summarized once its last reply passes the window minus the room for a reply', async (t) => {
  // The window is 200,000 and a reply may take 16,384; the reply itself counts 50.
  for (const [used, summaries] of [[200_000 - 16_384 - 50, 0], [200_000 - 16_384 - 49, 1]] as const) {
    const chat = await longChat(t, { used });
    await chat.send('question A');
    await chat.send('question B');
    assert.equal(chat.requests.filter((request) => request === 'summary').length, summaries, String(used));
  }
});

test('an image in between, which counts no tokens, does not hide how long the chat is', async (t) => {
  const chat = await longChat(t, {});
  await chat.send('question A');
  await chat.addImage();
  await chat.send('question B');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
});

test('an image in between does not hide that the chat was refused as too long', async (t) => {
  const chat = await longChat(t, { limit: 180_000 });
  await chat.send('question A');
  await chat.addImage();
  await chat.send('question B');
  assert.deepEqual(chat.requests, ['question A', 'summary', 'question B']);
});

test('a chat too long for the model chosen next is summarized on the old one, once, and goes on', async (t) => {
  // The last chat still fits the new model, which then summarizes it itself.
  for (const [old, window, by] of [[20, 64_000, 'm'], [12, 64_000, 'm'], [20, 32_000, 'm'], [6, 64_000, 'small']] as const) {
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

test('in Private, the summary on the old model asks for Private sellers like the message, and fails when there are none', async (t) => {
  for (const offered of [true, false]) {
    const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, unserved: (model, privateOnly) => privateOnly && model === 'm' && !offered });
    await chat.send('question A');
    gateway.privacy = 'private';
    await chat.choose('small');
    assert.equal((await chat.send('question B')).ok, offered);
    assert.deepEqual(chat.sent, ['question A on m', 'summary on m (Private)', 'question B on small (Private)']);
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

test('with a pinned seller, only the seller that gave the last reply gets the chat for its summary, also when it is gone', async (t) => {
  for (const [before, offered] of [['m', true], [`${SELLER}@m`, true], ['m', false]] as const) {
    const chat = await longChat(t, { windows: { m: 200_000, small: 64_000 }, unserved: (model) => model === `${SELLER}@m` && !offered });
    await chat.choose(before);
    await chat.send('question A');
    await chat.choose(`${OTHER_SELLER}@small`);
    assert.equal((await chat.send('question B')).ok, offered);
    assert.deepEqual(chat.sent.slice(1), [`summary on ${SELLER}@m`, `question B on ${OTHER_SELLER}@small`]);
    if (offered) continue;
    // Nothing is lost: with the old model from any seller, the chat goes on.
    await chat.choose('m');
    assert.equal((await chat.send('question C')).ok, true);
    assert.deepEqual(chat.sent.slice(3), ['summary on m', 'question C on m']);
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
