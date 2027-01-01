import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import '../chat/testing/without-electron.js';
import { emitChatEvent } from '../chat/event-bus.js';
import type { PiChatEngine } from '../chat/engine-types.js';
import type { TgUpdate } from './bot-api.js';

// The bot's settings are saved under a temporary home folder, never the user's own: set before their path is read.
const home = mkdtempSync(path.join(tmpdir(), 'telegram-'));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { safeStorage } = await import('electron');
Object.assign(safeStorage, { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text) });
const { telegramSettingsPath } = await import('./store.js');
assert.ok(telegramSettingsPath().startsWith(home));
const { createTelegramBridge } = await import('./bridge.js');

const text = (words: string) => [{ type: 'text', text: words }];

/** A message sent to a paired bot, answered with the events that `run` emits: the drafts it showed, and what it then sent. */
async function answer(t: TestContext, run: (emit: (event: string, payload?: object) => void, shows: (draft: string) => Promise<void>) => Promise<void>): Promise<string> {
  const drafts: string[] = [];
  const sent: string[] = [];
  const updates: TgUpdate[] = [];
  const until = async (done: () => boolean, what: string, most = 500) => {
    for (let tries = 0; !done(); tries++) {
      assert.ok(tries < most, `${what}, but the drafts are ${JSON.stringify(drafts)} and the messages ${JSON.stringify(sent)}`);
      await sleep(10);
    }
  };
  t.mock.method(globalThis, 'fetch', async (url: string, { body, signal }: { body: string; signal: AbortSignal }) => {
    const params = JSON.parse(body) as { text: string; timeout?: number };
    const method = url.split('/').at(-1);
    if (method === 'sendMessage') sent.push(params.text);
    if (method === 'sendMessageDraft') drafts.push(params.text);
    if (method === 'getUpdates') {
      while (params.timeout !== 0 && updates.length === 0) await sleep(5, undefined, { signal });
      return Response.json({ ok: true, result: updates.splice(0) });
    }
    return Response.json({ ok: true, result: method === 'getMe' ? { id: 1, username: 'example_bot' } : { message_id: 1 } });
  });
  const engine: Partial<PiChatEngine> = {
    listModels: async () => [{ id: 'm', label: 'M' }] as Awaited<ReturnType<PiChatEngine['listModels']>>,
    createConversation: async () => ({ id: 'chat' }) as Awaited<ReturnType<PiChatEngine['createConversation']>>,
    sendMessageStream: async (conversationId) => {
      await run((event, payload) => emitChatEvent(`chat:ai-${event}`, { conversationId, ...payload }),
        // Before the draft is sent again anyway, every 4 seconds.
        (draft) => until(() => drafts.at(-1) === draft, `the draft should be '${draft}'`, 200));
      return { ok: true };
    },
  };
  const bridge = createTelegramBridge({ engine: engine as PiChatEngine, appendLog: () => {} });
  t.after(() => bridge.disconnect());
  const { status } = await bridge.connect('1:example');
  const write = (words: string) => updates.push({ update_id: 1, message: { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, text: words } });
  write(`/start ${new URL(status.pairingLink!).searchParams.get('start')!}`);
  await until(() => sent.length === 1, 'the bot should greet its owner');
  write('question');
  await until(() => sent.length === 2, 'the bot should answer');
  return sent[1]!;
}

test('what a failed try wrote leaves the draft when it is asked again, and is not sent as the answer', async (t) => {
  assert.equal(await answer(t, async (emit, shows) => {
    emit('stream-start', { turn: 0 });
    await shows('Thinking…');
    emit('stream-delta', { blockType: 'text', text: 'bad' });
    await shows('bad');
    emit('stream-start', { turn: 1, retry: true });
    await shows('Thinking…');
    emit('done', { message: { role: 'assistant', content: [] } });
  }), 'Done (no text reply).');
});

test('an answer that ends without words is not replaced by what was streamed', async (t) => {
  assert.equal(await answer(t, async (emit) => {
    emit('stream-start', { turn: 0 });
    emit('stream-delta', { blockType: 'text', text: 'streamed' });
    emit('done', { message: { role: 'assistant', content: [] } });
  }), 'Done (no text reply).');
});

test('a retry takes back only what its own reply had written, however often it is asked again', async (t) => {
  assert.equal(await answer(t, async (emit, shows) => {
    emit('stream-start', { turn: 0 });
    await shows('Thinking…');
    emit('stream-delta', { blockType: 'text', text: 'Looking.' });
    emit('tool-executing', { name: 'read' });
    await shows('Looking.\n\n⚙️ read…');
    emit('tool-result');
    emit('stream-start', { turn: 1 });
    for (const turn of [2, 3]) {
      emit('stream-delta', { blockType: 'text', text: ' bad' });
      emit('stream-start', { turn, retry: true });
    }
    emit('stream-delta', { blockType: 'text', text: ' good' });
    await shows('Looking. good');
    emit('done', { message: { role: 'assistant', content: [...text('Looking.'), ...text(' good')] } });
  }), 'Looking. good');
});
