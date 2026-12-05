import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyReplyEndCandidate } from './stream-stop.js';

const message = (stopReason: 'stop' | 'length', output: number, text = 'partial answer') => ({
  stopReason,
  content: [{ type: 'text' as const, text }],
  usage: { input: 10, output, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

test('text with no output tokens counted means the stream may have been cut', () => {
  assert.equal(classifyReplyEndCandidate(message('stop', 0)), 'cut_off');
});

test('a counted reply, or one with nothing shown, finished', () => {
  assert.equal(classifyReplyEndCandidate(message('stop', 12)), undefined);
  assert.equal(classifyReplyEndCandidate(message('stop', 0, '  ')), undefined);
});

test('a reply that reached the output limit did not finish, counted or not', () => {
  assert.equal(classifyReplyEndCandidate(message('length', 0)), 'length');
  assert.equal(classifyReplyEndCandidate(message('length', 12)), 'length');
});
