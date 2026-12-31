import test from 'node:test';
import assert from 'node:assert/strict';

import type { Message } from '@mariozechner/pi-ai';
import { convertPersistedAttachmentPromptToBlocks, convertPiMessagesToUi, deriveUsageAndCost, toUsage } from './message-projection.js';

test('uploaded image id tags are hidden from projected user text', () => {
  assert.equal(convertPersistedAttachmentPromptToBlocks('<uploaded-image id="att-2" name="a.png" mime="image/png">'), '');
  assert.equal(
    convertPersistedAttachmentPromptToBlocks('Use this as the start frame\n\n<uploaded-image id="att-2" name="a.png" mime="image/png">'),
    'Use this as the start frame',
  );
});

test('uploaded video tags become their attachment cards again', () => {
  assert.deepEqual(
    convertPersistedAttachmentPromptToBlocks('Put me in this dance\n\n<uploaded-video id="att-3" name="dance.mp4" mime="video/mp4" size="1024">'),
    [
      { type: 'text', text: 'Put me in this dance' },
      { type: 'file', fileName: 'dance.mp4', mimeType: 'video/mp4', size: 1024, status: 'ready', truncated: false, attachmentId: 'att-3' },
    ],
  );
});

test('a failed try is hidden only when a later one in the same turn answered', () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const question = (text: string): Message => ({ role: 'user', content: text, timestamp: 1 });
  const reply = (text: string, stopReason: 'stop' | 'error' | 'aborted'): Message => (
    { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'p', model: 'm', usage, stopReason, timestamp: 1 });
  const shown = (...messages: Message[]) => convertPiMessagesToUi(messages)
    .map(({ content }) => (typeof content === 'string' ? content : content.map((block) => ('text' in block ? block.text : '')).join('')));
  assert.deepEqual(shown(question('A'), reply('one', 'error'), reply('two', 'error'), reply('three', 'stop')), ['A', 'three']);
  assert.deepEqual(shown(question('A'), reply('one', 'error'), reply('two', 'aborted')), ['A', 'one', 'two']);
  assert.deepEqual(shown(question('A'), reply('one', 'aborted'), reply('two', 'stop')), ['A', 'one', 'two']);
  assert.deepEqual(shown(question('A'), reply('one', 'error'), question('B'), reply('two', 'stop')), ['A', 'one', 'B', 'two']);
});

test('token counts are read under the names pi gives them, and under those of the APIs', () => {
  for (const usage of [{ input: 700, output: 30 }, { inputTokens: 700, outputTokens: 30 }, { prompt_tokens: 700, completion_tokens: 30 }]) {
    const { input, output, totalTokens } = toUsage(usage);
    assert.deepEqual({ input, output, totalTokens }, { input: 700, output: 30, totalTokens: 730 });
  }
});

test('a total counts what was read from and written to the cache', () => {
  const usage = toUsage({ input: 100, output: 10, cacheRead: 600, cacheWrite: 40 });
  const reply: Message = { role: 'assistant', content: [], api: 'openai-completions', provider: 'p', model: 'm', usage, stopReason: 'stop', timestamp: 1 };
  assert.deepEqual(deriveUsageAndCost([reply, reply].map((message, n) => ({ type: 'message', id: `${n}`, parentId: null, timestamp: '', message }))).usage, { inputTokens: 200, outputTokens: 20, totalTokens: 1_500 });
});

test('a chat has a cost only when all the tokens it counts have one', () => {
  const entry = (tokens: number, cost?: number, meta?: object) => ({ type: 'message', message: { role: 'assistant', usage: { input: tokens, output: 0, cost: { total: cost } }, ...(meta ? { meta } : {}) } });
  const summary = (cost?: number) => ({ type: 'custom', customType: 'antseed-summary-usage', data: { input: 700, output: 0, cost: { total: cost } } });
  const cost = (...entries: object[]) => deriveUsageAndCost(entries as never).cost;
  assert.equal(cost(entry(700, 0.25), entry(700, 0.5), summary(0.25)), 1);
  assert.equal(cost(entry(700, 0, { estimatedCostUsd: 0.25 })), 0.25);
  // Part of it would look like the whole.
  assert.equal(cost(entry(700, 0.25), entry(700)), undefined);
  assert.equal(cost(entry(700, 0.25), summary()), undefined);
  // What used no tokens, or is no reply, has nothing to name.
  assert.equal(cost(entry(700, 0.25), entry(0), { type: 'message', message: { role: 'user', content: 'a' } }, { type: 'compaction' }), 0.25);
  assert.equal(cost(entry(0)), undefined);
  // Only a real amount is a cost.
  for (const none of [0, -1, Number.NaN, Infinity]) assert.equal(cost(entry(700, 0.25), entry(700, 0, { estimatedCostUsd: none })), undefined, String(none));
});
