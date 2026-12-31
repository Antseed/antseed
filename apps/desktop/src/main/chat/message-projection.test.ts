import test from 'node:test';
import assert from 'node:assert/strict';

import type { Message } from '@mariozechner/pi-ai';
import { convertPersistedAttachmentPromptToBlocks, convertPiMessagesToUi, deriveCost, deriveUsage, toUsage } from './message-projection.js';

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
  assert.deepEqual(deriveUsage([reply, reply].map((message, n) => ({ type: 'message', id: `${n}`, parentId: null, timestamp: '', message }))), { inputTokens: 200, outputTokens: 20, totalTokens: 1_500 });
});

test('a chat has a cost only if one of its replies has', () => {
  const reply = (estimatedCostUsd?: number) => ({ role: 'assistant' as const, content: '', meta: { totalTokens: 700, estimatedCostUsd } });
  assert.equal(deriveCost([reply(), reply(0)]), undefined);
  assert.equal(deriveCost([reply(0.25), reply(), reply(0.5)]), 0.75);
  // Only a real amount is one.
  for (const none of [-1, Number.NaN, Infinity]) assert.equal(deriveCost([reply(none)]), undefined);
  assert.equal(deriveCost([{ ...reply(0.25), role: 'user' }]), undefined);
});
