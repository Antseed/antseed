import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKeyMayBeRecreated, keyIsUsable, readStoredKey, rotateKeys, unusedAppKeyScopes } from './rotate-keys.js';

function store(keys: Record<string, { id: string | null; secret: string }>) {
  return {
    keys,
    ops: {
      get: (scope: string) => keys[scope],
      identify: async (_scope: string): Promise<string | null> => null,
      rotate: async (id: string): Promise<string | null> => `new-${id}`,
      save: (scope: string, secret: string, id: string) => { keys[scope] = { id, secret }; },
      forget: (scope: string) => { delete keys[scope]; },
    },
  };
}

test('keeps the same key on the gateway with a new secret', async () => {
  const s = store({ desktop: { id: 'a', secret: 'old-a' }, zed: { id: 'b', secret: 'old-b' } });
  await rotateKeys(['desktop', 'zed'], s.ops);
  assert.deepEqual(s.keys, { desktop: { id: 'a', secret: 'new-a' }, zed: { id: 'b', secret: 'new-b' } });
});

test('a failure keeps the key for another try, reports it and still replaces the rest', async () => {
  const s = store({ desktop: { id: 'a', secret: 'old-a' }, zed: { id: 'b', secret: 'old-b' } });
  s.ops.rotate = async (id) => {
    if (id === 'a') throw new Error('database is locked');
    return `new-${id}`;
  };
  await assert.rejects(rotateKeys(['desktop', 'zed'], s.ops), /desktop key could not be changed and still works.*database is locked/);
  assert.deepEqual(s.keys, { desktop: { id: 'a', secret: 'old-a' }, zed: { id: 'b', secret: 'new-b' } });
});

test('a key saved without an id is replaced once found, and kept while it may still work', async () => {
  const s = store({ zed: { id: null, secret: 'old-z' }, codex: { id: null, secret: 'old-c' } });
  s.ops.identify = async (scope) => {
    if (scope === 'codex') throw new Error('more than one key fits');
    return 'z';
  };
  await assert.rejects(rotateKeys(['codex', 'zed'], s.ops), /codex key could not be changed and still works.*more than one key fits/);
  assert.deepEqual(s.keys, { zed: { id: 'z', secret: 'new-z' }, codex: { id: null, secret: 'old-c' } });
});

test('a key is kept when the search for its id fails, even with the words for a key that is gone', async () => {
  const s = store({ codex: { id: null, secret: 'old-c' } });
  s.ops.identify = async () => { throw new Error('Unknown key column in the list'); };
  await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed and still works/);
  assert.deepEqual(s.keys, { codex: { id: null, secret: 'old-c' } });
});

test('a key that cannot come back, is saved without an id and no longer accepted, or is unknown to the gateway is forgotten', async () => {
  const s = store({ revoked: { id: 'r', secret: 'x' }, bare: { id: null, secret: 'y' }, gone: { id: 'g', secret: 'z' } });
  s.ops.rotate = async (id) => {
    if (id === 'g') throw new Error('Command failed (exit 1): Unknown key "g". Run `antseed gateway key list`.');
    return null;
  };
  await rotateKeys(['revoked', 'bare', 'gone'], s.ops);
  assert.deepEqual(s.keys, {});
});

test('keyIsUsable: active and not expired', () => {
  assert.equal(keyIsUsable({ status: 'active', expiresAt: null }), true);
  assert.equal(keyIsUsable({ status: 'active', expiresAt: 2_000 }, 1_000), true);
  assert.equal(keyIsUsable({ status: 'active', expiresAt: 1_000 }, 1_000), false);
  assert.equal(keyIsUsable({ status: 'revoked', expiresAt: null }), false);
  // The shape `key show --json` really prints.
  assert.equal(keyIsUsable({ status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' }), false);
  assert.equal(keyIsUsable({ status: 'active', expiresAt: '2999-01-01T00:00:00.000Z' }), true);
  assert.equal(keyIsUsable({ status: 'active', expiresAt: 'garbage' }), false);
});

test('a rejected key the gateway has a record of is not quietly recreated', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'revoked' })),
    /"Desktop" key was revoked, expired or replaced/,
  );
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'active' })),
    /Replace keys in Settings/,
  );
});

test('a rejected key the gateway forgot may be recreated', async () => {
  await assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => {
    throw new Error('Command failed (exit 1): Unknown key "a".');
  });
  await assertKeyMayBeRecreated({ id: null, label: 'Desktop' }, async () => ({ status: 'active' }));
});

test('failing to read the record stops rather than creating a key', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => { throw new Error('database is locked'); }),
    /database is locked/,
  );
});

test('per-app keys are revoked only on a local gateway in shared key mode', () => {
  const scopes = ['desktop', 'codex', 'pi'];
  assert.deepEqual(unusedAppKeyScopes({ mode: 'local', keyMode: 'shared' }, scopes, 'desktop'), ['codex', 'pi']);
  assert.deepEqual(unusedAppKeyScopes({ mode: 'local', keyMode: 'per-app' }, scopes, 'desktop'), []);
  // After a switch to a remote gateway the local one is stopped: its keys wait for the next local switch.
  assert.deepEqual(unusedAppKeyScopes({ mode: 'remote', keyMode: 'shared' }, scopes, 'desktop'), []);
});

test('a saved key that cannot be decrypted is an error, not a missing key to replace', () => {
  const entry = { id: 'key_1', label: 'Antseed Desktop', secretEnc: 'enc' };
  assert.equal(readStoredKey(undefined, () => 'secret'), null);
  assert.deepEqual(readStoredKey(entry, () => 'secret'), { id: 'key_1', label: 'Antseed Desktop', secret: 'secret' });
  assert.throws(() => readStoredKey(entry, () => null), /can't be read.*Replace keys/);
});
