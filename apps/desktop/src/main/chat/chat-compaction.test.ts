import test from 'node:test';
import assert from 'node:assert/strict';
import type { UserMessage } from '@mariozechner/pi-ai';
import type { AgentSession } from '@mariozechner/pi-coding-agent';

import { planSummary, replyLimit, takePartialReply } from './chat-compaction.js';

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

/** A chat of these messages, on a window of 32,000 tokens with replies of up to 16,000, that keeps 8,000. */
const chat = (messages: unknown[], lastSummary?: number) => {
  const entries = messages.map((message, n) => ({ type: 'message', id: `${n}`, message }));
  if (lastSummary) entries.unshift({ type: 'compaction', id: 'c', summary: 'a'.repeat(lastSummary * 4), firstKeptEntryId: '0' } as never);
  return {
    model: { contextWindow: 32_000, maxTokens: 16_000, input: ['text'] }, messages, agent: { state: { systemPrompt: '', tools: [] } },
    sessionManager: { getBranch: () => entries }, settingsManager: { getCompactionSettings: () => ({ keepRecentTokens: 8_000 }) },
  } as unknown as AgentSession;
};

test('no summary is planned that the model could not read in one request', () => {
  const next = user(10);
  // The newest message stays. What comes before it, pi's 500 tokens around it and a summary of 4,000 have to fit.
  assert.deepEqual(planSummary(chat([user(27_500), user(9_000)]), next), { keepRecentTokens: 9_000, maxTokens: 4_000 });
  assert.equal(planSummary(chat([user(27_501), user(9_000)]), next), undefined);
  // With more room, the summary may be longer.
  assert.equal(planSummary(chat([user(19_500), user(9_000)]), next)?.maxTokens, 32_000 - 20_000 * 1.05);
  // The last summary is read too.
  assert.ok(planSummary(chat([user(24_500), user(9_000)], 3_000), next));
  assert.equal(planSummary(chat([user(24_501), user(9_000)], 3_000), next), undefined);
  // Leaving only the last question would free room for a full reply, but could not be read: the reply before it stays, not its whole turn.
  assert.equal(planSummary(chat([user(14_000), user(1_000), reply('toolUse', 5_000), reply('stop', 15_500), user(10)]), next)?.keepRecentTokens, 15_510);
  // pi gives it only the first 2,000 characters of what a tool answered.
  const tools = [user(100), reply('toolUse', 10), { role: 'toolResult', content: [{ type: 'text', text: 'a'.repeat(160_000) }] }, reply('stop', 10)];
  assert.equal(planSummary(chat([...tools, user(9_000)]), next)?.maxTokens, 16_000);
});

test('a reply written from only part of the chat is not counted in what a summary reads', () => {
  const partial = { ...reply('stop', 10_000), usage: { input: 40_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 40_010 } };
  const messages = [user(20_000), partial, user(9_000)];
  // As an answer it is too much to read with the first question, so it stays.
  assert.equal(planSummary(chat(messages), user(10))?.keepRecentTokens, 19_000);
  assert.equal(takePartialReply({ messages: [partial] } as unknown as AgentSession, 32_000), partial);
  assert.equal(planSummary(chat(messages), user(10))?.keepRecentTokens, 9_000);
});

test('a summary leaves more of the chat when the model could not read all the usual', () => {
  const reads = (session: AgentSession, question?: UserMessage) => planSummary(session, question)?.keepRecentTokens;
  // Usually only the last question stays, which leaves 36,000 tokens to read.
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), user(9_000)]), user(10)), 21_000);
  // No more than needed, but as much as that.
  assert.equal(reads(chat([user(20_000), user(4_000), user(5_000), user(9_000)]), user(10)), 14_000);
  assert.equal(reads(chat([user(15_000), user(13_000), user(3_000), user(9_000)]), user(10)), 25_000);
  // From a question on, although less would do.
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), reply('stop', 100), user(9_000)]), user(10)), 21_100);
  // No earlier question fits after the summary, but an earlier reply does.
  assert.equal(reads(chat([user(10_000), user(24_000), reply('stop', 5_000), user(9_000)]), user(10)), 14_000);
  // What was left has to fit too, with a useful reply.
  assert.equal(reads(chat([user(12_000), user(12_000), user(18_000), user(9_000)]), user(10)), undefined);
  // A refused turn keeps what its last tools answered.
  const tools = [user(100), reply('toolUse', 10), { role: 'toolResult', content: [{ type: 'text', text: 'a'.repeat(36_000) }] }];
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), ...tools])), 12_000 + 9_110);
});

test('the two halves of a split summary are two requests, so each has to fit on its own', () => {
  // The turn is split at its reply, which stays: 20,000 tokens before it, and 18,000 of its question.
  assert.equal(planSummary(chat([user(20_000), user(18_000), reply('stop', 9_000)]), user(10))?.maxTokens, 32_000 - Math.ceil(20_500 * 1.05));
  assert.equal(planSummary(chat([user(2_000), user(27_501), reply('stop', 9_000)]), user(10)), undefined);
  // With nothing before its question there is one, with the last summary.
  assert.ok(planSummary(chat([user(24_500), reply('stop', 9_000)], 3_000), user(10)));
  assert.equal(planSummary(chat([user(24_501), reply('stop', 9_000)], 3_000), user(10)), undefined);
});
