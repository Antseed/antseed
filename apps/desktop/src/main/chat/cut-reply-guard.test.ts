import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutReplyGuard } from './cut-reply-guard.js';

test('a tool call from a reply cut at the output limit is not run, and the model is told why', () => {
  const guard = cutReplyGuard(() => 20_000);
  guard.messageEnded({ role: 'user' });
  guard.messageEnded({ role: 'assistant', stopReason: 'toolUse' });
  assert.equal(guard.toolCall(), undefined);

  guard.messageEnded({ role: 'assistant', stopReason: 'length' });
  const blocked = guard.toolCall();
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? '', /ended before this tool call was complete.*output limit of 20000 tokens/);
  // Every call of that reply, and the tool results that follow, don't clear it.
  assert.equal(guard.toolCall()?.block, true);
  guard.messageEnded({ role: 'toolResult' });
  assert.equal(guard.toolCall()?.block, true);

  // The next reply that ends normally runs its tools again.
  guard.messageEnded({ role: 'assistant', stopReason: 'toolUse' });
  assert.equal(guard.toolCall(), undefined);
});
