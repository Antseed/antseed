import test from 'node:test';
import assert from 'node:assert/strict';
import type { UserMessage } from '@mariozechner/pi-ai';
import type { AgentSession } from '@mariozechner/pi-coding-agent';

import { replyLimit } from './chat-compaction.js';

const user = (tokens: number): UserMessage => ({ role: 'user', content: 'a'.repeat(tokens * 4), timestamp: 1 });
const reply = (stopReason: string, tokens: number) => ({ role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(tokens * 4) }], stopReason });
/** A chat right after a summary, on a window of 64,000 tokens with replies of up to 16,000. */
const session = (...messages: unknown[]) => ({
  model: { contextWindow: 64_000, maxTokens: 16_000, input: ['text'] }, messages, agent: { state: { systemPrompt: '', tools: [] } },
}) as unknown as AgentSession;

test('after a summary, the reply is as long as what is sent leaves room for', () => {
  const summary = { role: 'compactionSummary', summary: 'a'.repeat(20_000) };
  // A full reply only if it also fits when the seller counts 5% more. `[]` is the empty tool list.
  assert.equal(replyLimit(session(summary, user(40_713))), 16_000);
  assert.equal(replyLimit(session(summary, user(40_714))), 64_000 - Math.ceil(45_715 * 1.05));
  assert.equal(replyLimit(session(summary, user(42_999))), 64_000 - 48_000 * 1.05);
  assert.equal(replyLimit(session(summary, user(3_000)), user(47_000)), 64_000 - Math.ceil(55_001 * 1.05));
  // A failed or stopped try is not sent, an answer is.
  for (const failed of ['error', 'aborted']) assert.equal(replyLimit(session(summary, user(40_713), reply(failed, 5_000))), 16_000, failed);
  assert.equal(replyLimit(session(summary, user(42_999), reply('toolUse', 5_000))), 64_000 - Math.ceil(53_000 * 1.05));
  // Never none, also when nothing is left.
  for (const tokens of [55_000, 90_000]) assert.equal(replyLimit(session(summary, user(tokens))), 1_024);
});
