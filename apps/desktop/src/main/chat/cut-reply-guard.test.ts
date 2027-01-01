import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutReplyGuard } from './cut-reply-guard.js';

test('a tool call from a reply cut at the output limit is not run, and the model is told why', () => {
  const guard = cutReplyGuard();
  guard.replyEnded('toolUse', 20_000);
  assert.equal(guard.toolCall(), undefined);

  guard.replyEnded('length', 20_000);
  const blocked = guard.toolCall();
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? '', /output limit \(20000 tokens\) before this tool call was complete/);
  // Every call of that reply is refused.
  assert.equal(guard.toolCall()?.block, true);

  // A later reply can have a lower limit.
  guard.replyEnded('length', 5_000);
  assert.match(guard.toolCall()?.reason ?? '', /output limit \(5000 tokens\)/);

  // The next reply that ends normally runs its tools again.
  guard.replyEnded('toolUse', 20_000);
  assert.equal(guard.toolCall(), undefined);
});
