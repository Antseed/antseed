import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutReplyGuard } from './cut-reply-guard.js';

test('a tool call from a reply cut at the output limit is not run, and the model is told why', () => {
  const guard = cutReplyGuard(20_000);
  guard.replyEnded('toolUse');
  assert.equal(guard.toolCall(), undefined);

  guard.replyEnded('length');
  const blocked = guard.toolCall();
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? '', /output limit \(20000 tokens\) before this tool call was complete/);
  // Every call of that reply is refused.
  assert.equal(guard.toolCall()?.block, true);

  // The next reply that ends normally runs its tools again.
  guard.replyEnded('toolUse');
  assert.equal(guard.toolCall(), undefined);
});
