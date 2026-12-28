import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionManager } from '@mariozechner/pi-coding-agent';

import './testing/without-electron.js';
import type { ActiveRun } from './engine-types.js';
import { PendingRuns } from './pending-runs.js';

// Chats live under a temporary folder, never the user's own: set before the store's paths are read.
const home = mkdtempSync(path.join(tmpdir(), 'long-chat-'));
process.env.ANTSEED_DESKTOP_ATTACH_ONLY = '1';
process.env.ANTSEED_DESKTOP_CONNECT_DATA_DIR = home;
const { CHAT_SESSIONS_DIR, PiConversationStore } = await import('./conversation-store.js');
const { createStreamingRunner } = await import('./streaming-run.js');
assert.ok(CHAT_SESSIONS_DIR.startsWith(home));
after(() => rmSync(home, { recursive: true, force: true }));

const WINDOW = 200_000;
type Seller = {
  /** Input tokens the seller counts for the whole chat; a summarized one counts 21,000. */
  used?: number;
  /** Refuses a longer prompt. */
  limit?: number;
  /** How long each summary, and each title, takes in ms. */
  summaryMs?: number[];
  titleMs?: number[];
  failSummaries?: boolean;
};

/**
 * A stored chat of 20 long questions with short replies, on a local server that
 * plays the seller, driven by the app's own send code and pi.
 */
async function longChat(t: TestContext, { used = 185_000, limit = Infinity, summaryMs = [], titleMs, failSummaries = false }: Seller) {
  const requests: string[] = [];
  const bodies: string[] = [];
  let summaries = 0;
  let titles = 0;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const raw = Buffer.concat(parts).toString();
    const body = JSON.parse(raw) as { stream?: boolean; messages: Array<{ content: unknown }> };
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (!body.stream) {
      await sleep(titleMs?.[titles++] ?? 0);
      return json(200, { choices: [{ message: { role: 'assistant', content: 'A fine title' } }] });
    }
    const question = /question \w+/.exec(JSON.stringify(body.messages.at(-1)?.content))?.[0];
    const summary = raw.includes('<conversation>');
    requests.push(summary ? 'summary' : String(question));
    const long = body.messages.length > 25;
    if (summary) {
      await sleep(summaryMs[summaries++] ?? 0);
      if (failSummaries) return json(400, { error: { message: 'no summary today', type: 'invalid_request_error' } });
    } else {
      bodies.push(raw);
      if (long && used > limit) {
        return json(400, { error: { message: `This model's maximum context length is ${limit} tokens. However, you requested about ${used} tokens`, type: 'invalid_request_error', code: 'context_length_exceeded' } });
      }
    }
    const chunk = (value: object) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm', ...value })}\n\n`;
    const input = long ? used : 21_000;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end([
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
  for (let i = 0; i < 20; i++) {
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `old ${i} `.padEnd(36_000, 'a') }], timestamp: start + i * 2_000 });
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: `old reply ${i}` }], api: 'openai-completions', provider: 'antseed-gateway', model: 'm', stopReason: 'stop', timestamp: start + i * 2_000 + 1_000,
      usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  const id = manager.getSessionId();

  const activeRuns = new Map<string, ActiveRun>();
  const pendingRuns = new PendingRuns();
  const clearActiveRun = (run: ActiveRun | null) => {
    if (!run) return;
    run.unsubscribe();
    run.session.dispose();
    if (activeRuns.get(run.conversationId) === run) activeRuns.delete(run.conversationId);
  };
  const abortAndClearActiveRun = async (run: ActiveRun | null) => {
    await run?.session.abort();
    clearActiveRun(run);
  };
  let replyShown = () => {};
  const run = createStreamingRunner({
    sellerName: () => null,
    store: new PiConversationStore(),
    activeRunsByConversation: activeRuns,
    pendingRuns,
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel) => { if (channel === 'chat:ai-stream-done') replyShown(); },
    appendSystemLog: () => {},
    getEndpoint: async () => ({ mode: 'local', origin, apiKey: 'k' }),
    resolveModel: async () => ({
      model: { id: 'm', label: 'm', type: 'text', protocol: 'openai-chat-completions', supportsImages: false, contextWindow: WINDOW, sellers: 1, free: false, minImageUsd: null, freeSellerId: null, freeForStakers: false, tee: false, toolUse: false, reasoning: false, inputUsdPerMillion: null, outputUsdPerMillion: null },
      offers: [],
      preferredPeerId: null,
    }),
    requestToolApproval: async () => 'deny',
    emitChatStreamError: () => {},
    clearActiveRun,
    abortAndClearActiveRun,
  });
  return {
    requests,
    bodies,
    send: (question: string) => run(id, question, 'm'),
    /** Resolves once the window shows the reply and can send again. */
    sendUntilShown: (question: string) => new Promise<void>((resolve, reject) => {
      replyShown = resolve;
      run(id, question, 'm').catch(reject);
    }),
    addImage: () => new PiConversationStore().appendImageGeneration(id, 'draw a cat', 'a cat', 'an-image-model'),
    /** What the engine does for Stop. */
    stop: async () => {
      pendingRuns.abort(id);
      await abortAndClearActiveRun(activeRuns.get(id) ?? null);
    },
    /** The chat's new messages, read again as after a restart. */
    reopened: async () => (await new PiConversationStore().get(id))!.messages
      .map((message) => (typeof message.content === 'string' ? message.content : message.content.map((block) => ('text' in block ? block.text ?? '' : '')).join('')))
      .filter((text) => text.includes('question')),
  };
}

const until = async (done: () => boolean) => { while (!done()) await sleep(5); };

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

test('a title that arrives after the next message does not hide that message', async (t) => {
  const chat = await longChat(t, { used: 100_000, titleMs: [500, 0] });
  await chat.sendUntilShown('question A');
  await chat.send('question B');
  await sleep(600);
  assert.deepEqual(await chat.reopened(), ['question A', 'reply to question A', 'question B', 'reply to question B']);
});
