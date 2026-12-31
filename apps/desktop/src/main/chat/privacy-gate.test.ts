import assert from 'node:assert/strict';
import test from 'node:test';
import { passPrivacyGate, PRIVATE_REQUIRED_ERROR, REMOTE_PRIVATE_ERROR, requiresPrivate } from './privacy-gate.js';

test('a request waits for a privacy switch before reading the mode it goes out under', async () => {
  let mode: 'anonymous' | 'private' = 'anonymous';
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const passing = passPrivacyGate({ whenSettled: () => settled, mode: () => mode }, true);
  mode = 'private';
  settle();
  assert.equal(await passing, null);
});

test('a request that needs Private is refused once Private is off, and others go', async () => {
  const anonymous = { whenSettled: async () => undefined, mode: () => 'anonymous' as const };
  assert.equal(await passPrivacyGate(anonymous, true), PRIVATE_REQUIRED_ERROR);
  assert.equal(await passPrivacyGate(anonymous, false), null);
  // A remote gateway can't be confirmed to honor the request's TEE requirement: protected requests fail closed.
  assert.equal(await passPrivacyGate({ whenSettled: async () => undefined, mode: () => null }, true), REMOTE_PRIVATE_ERROR);
  assert.equal(await passPrivacyGate({ whenSettled: async () => undefined, mode: () => null }, false), null);
  assert.equal(await passPrivacyGate(undefined, true), null);
});

test('a chat with replies sent in Private needs Private, whoever sends, unless the user chose to keep it in Anonymous', async () => {
  // A caller that knows nothing of the history (the Telegram bridge) passes no options.
  assert.equal(requiresPrivate({}, true), true);
  assert.equal(requiresPrivate({ allowPrivateHistory: true }, true), false);
  assert.equal(requiresPrivate({}, false), false);
  assert.equal(requiresPrivate({ requirePrivate: true, allowPrivateHistory: true }, false), true);
  // So a Telegram turn on that chat is refused once Private is off.
  const anonymous = { whenSettled: async () => undefined, mode: () => 'anonymous' as const };
  assert.equal(await passPrivacyGate(anonymous, requiresPrivate({}, true)), PRIVATE_REQUIRED_ERROR);
});

test('a Telegram turn on a chat sent in Private is refused on a remote gateway, even one that would accept it', async () => {
  const remote = { whenSettled: async () => undefined, mode: () => null };
  assert.equal(await passPrivacyGate(remote, requiresPrivate({}, true)), REMOTE_PRIVATE_ERROR);
  assert.equal(await passPrivacyGate(remote, requiresPrivate({}, false)), null);
});
