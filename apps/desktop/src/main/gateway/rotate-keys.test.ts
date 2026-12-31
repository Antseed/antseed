import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKeyMayBeRecreated, keyIsUsable, parseKeyRecord, readStoredKey, rotateKeys, unusedAppKeyScopes } from './rotate-keys.js';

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

test('a key is kept when the id found for it is not one, or an error is about another key or none', async () => {
  for (const found of ['', '  ', ' key_1']) {
    const s = store({ codex: { id: null, secret: 'old-c' } });
    s.ops.identify = async () => found;
    s.ops.rotate = async (id) => { throw new Error(`Unknown key "${id}".`); };
    await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed and still works/);
    assert.deepEqual(s.keys, { codex: { id: null, secret: 'old-c' } });
  }
  for (const message of ['Unknown key column', 'Unknown key "codex_10".', 'Unknown key']) {
    const s = store({ codex: { id: 'codex_1', secret: 'old-c' } });
    s.ops.rotate = async () => { throw new Error(message); };
    await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed and still works/);
    assert.deepEqual(s.keys, { codex: { id: 'codex_1', secret: 'old-c' } });
    await assert.rejects(assertKeyMayBeRecreated({ id: 'codex_1', label: 'Codex' }, async () => { throw new Error(message); }), new RegExp(message));
  }
});

test('a key saved with an empty or padded id is looked for like one without', async () => {
  for (const id of ['', '  ', ' z ']) {
    const s = store({ zed: { id, secret: 'old-z' } });
    s.ops.identify = async () => 'z';
    await rotateKeys(['zed'], s.ops);
    assert.deepEqual(s.keys, { zed: { id: 'z', secret: 'new-z' } });
  }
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
});

test('a key\'s record is read as `key show --json` prints it, and one that can\'t be read is an error', () => {
  assert.deepEqual(parseKeyRecord({ id: 'a', status: 'active', expiresAt: null, label: 'A' }, 'a'), { status: 'active', expiresAt: null });
  assert.deepEqual(parseKeyRecord({ id: 'a', status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' }, 'a'), { status: 'active', expiresAt: Date.UTC(2020, 0, 1) });
  assert.deepEqual(parseKeyRecord({ id: 'a', status: 'revoked' }, 'a'), { status: 'revoked', expiresAt: null });
  for (const answer of [null, [], 'active', {}, { id: 'a' }, { id: 'a', status: 'paused' }, { id: 'b', status: 'revoked' }, { status: 'revoked' }, { id: 'a', status: 'active', expiresAt: 'garbage' }]) {
    assert.throws(() => parseKeyRecord(answer, 'a'), /record of key "a" can't be read/, JSON.stringify(answer));
  }
});

test('a rejected key the gateway has a record of is not quietly recreated', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'revoked', expiresAt: null })),
    /"Desktop" key was revoked, expired or replaced/,
  );
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'active', expiresAt: null })),
    /Replace keys in Settings/,
  );
});

test('a rejected key the gateway forgot may be recreated', async () => {
  await assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => {
    throw new Error('Command failed (exit 1): Unknown key "a".');
  });
  await assertKeyMayBeRecreated({ id: null, label: 'Desktop' }, async () => ({ status: 'active', expiresAt: null }));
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
  assert.equal(readStoredKey({ ...entry, id: '  ' }, () => 'secret')!.id, null);
  assert.throws(() => readStoredKey(entry, () => null), /can't be read.*Replace keys/);
});
