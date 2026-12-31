import assert from 'node:assert/strict';
import test from 'node:test';
import { PendingRuns, registerActiveRun } from './pending-runs.js';

/** A privacy gate the test opens by hand. */
function heldGate() {
  let open = (): void => undefined;
  const settled = new Promise<void>((resolve) => { open = resolve; });
  return { settled, open };
}

test('a Stop while the privacy gate holds a run keeps its prompt from going out', async () => {
  const pending = new PendingRuns();
  const gate = heldGate();
  let sent = false;
  const run = (async () => {
    const { signal, end } = pending.begin('chat-1');
    try {
      await gate.settled;
      if (signal.aborted) return 'stopped';
      sent = true;
      return 'sent';
    } finally {
      end();
    }
  })();
  pending.abort('chat-1');
  gate.open();
  assert.equal(await run, 'stopped');
  assert.equal(sent, false);
});

test('aborting one conversation leaves the others pending', () => {
  const pending = new PendingRuns();
  const a = pending.begin('a');
  const b = pending.begin('b');
  pending.abort('a');
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  pending.abort();
  assert.equal(b.signal.aborted, true);
});

test('a new run in the same conversation cancels the one it replaces, and only its own end clears it', () => {
  const pending = new PendingRuns();
  const first = pending.begin('chat');
  const second = pending.begin('chat');
  assert.equal(first.signal.aborted, true);
  first.end();
  pending.abort('chat');
  assert.equal(second.signal.aborted, true);
  second.end();
  const third = pending.begin('chat');
  pending.abort('other');
  assert.equal(third.signal.aborted, false);
});

test('a chat has ended once all its runs have, also a stopped one a newer one replaced', async () => {
  const pending = new PendingRuns();
  const older = pending.begin('chat');
  const newer = pending.begin('chat');
  pending.begin('other');
  let ended = false;
  const waiting = pending.ended('chat').then(() => { ended = true; });
  newer.end();
  await new Promise(setImmediate);
  assert.equal(ended, false);
  older.end();
  await waiting;
  await pending.ended('chat');
});

test('a run stopped during setup never takes the place of the newer run on its chat', () => {
  const pending = new PendingRuns();
  const runs = new Map<string, { conversationId: string; name: string }>();
  const older = pending.begin('c1');
  // A resend starts the newer run, which cancels the older one still in setup.
  const newer = pending.begin('c1');
  assert.equal(registerActiveRun(runs, { conversationId: 'c1', name: 'newer' }, newer.signal), true);
  // The older run finishes its setup afterwards.
  assert.equal(registerActiveRun(runs, { conversationId: 'c1', name: 'older' }, older.signal), false);
  assert.equal(runs.get('c1')?.name, 'newer');
});
