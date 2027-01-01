import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKeyMayBeRecreated, isKeyGone, keyIsUsable, parseKeyRecord, readStoredKey, rotateKeys, unusedAppKeyScopes } from './rotate-keys.js';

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
  await assert.rejects(rotateKeys(['desktop', 'zed'], s.ops), /desktop key could not be changed.*database is locked/);
  assert.deepEqual(s.keys, { desktop: { id: 'a', secret: 'old-a' }, zed: { id: 'b', secret: 'new-b' } });
});

test('a key saved without an id is replaced once found, and kept while it may still work', async () => {
  const s = store({ zed: { id: null, secret: 'old-z' }, codex: { id: null, secret: 'old-c' } });
  s.ops.identify = async (scope) => {
    if (scope === 'codex') throw new Error('more than one key fits');
    return 'z';
  };
  await assert.rejects(rotateKeys(['codex', 'zed'], s.ops), /codex key could not be changed.*more than one key fits/);
  assert.deepEqual(s.keys, { zed: { id: 'z', secret: 'new-z' }, codex: { id: null, secret: 'old-c' } });
});

test('a key is kept when the search for its id fails, even with the words for a key that is gone', async () => {
  const s = store({ codex: { id: null, secret: 'old-c' } });
  s.ops.identify = async () => { throw new Error('Unknown key column in the list'); };
  await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed/);
  assert.deepEqual(s.keys, { codex: { id: null, secret: 'old-c' } });
});

test('a key is kept when the id found for it is not one, or an error is about another key or none', async () => {
  for (const found of ['', '  ', ' key_1']) {
    const s = store({ codex: { id: null, secret: 'old-c' } });
    s.ops.identify = async () => found;
    s.ops.rotate = async (id) => { throw new Error(`Unknown key "${id}".`); };
    await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed/);
    assert.deepEqual(s.keys, { codex: { id: null, secret: 'old-c' } });
  }
  for (const message of ['Unknown key column', 'Unknown key "codex_10".', 'Unknown key']) {
    const s = store({ codex: { id: 'codex_1', secret: 'old-c' } });
    s.ops.rotate = async () => { throw new Error(message); };
    await assert.rejects(rotateKeys(['codex'], s.ops), /codex key could not be changed/);
    assert.deepEqual(s.keys, { codex: { id: 'codex_1', secret: 'old-c' } });
    await assert.rejects(assertKeyMayBeRecreated({ id: 'codex_1', label: 'Codex' }, async () => { throw new Error(message); }, async () => null, 'invalid_api_key', async () => true), new RegExp(message));
  }
});

test('a key is gone only when the CLI\'s whole answer says so', () => {
  const says = 'Unknown key "app_1". Run `antseed gateway key list` to see key ids.';
  for (const answer of [`Error: ${says}`, `\u001b[31mError: ${says}\u001b[39m`, 'Error: Unknown key "app_1".', `Warning: the config is old\n(node:12) ExperimentalWarning: SQLite\nError: ${says}`]) {
    assert.equal(isKeyGone(new Error(`Command failed (code=1): ${answer}`), 'app_1'), true, answer);
  }
  for (const answer of [
    'Error: Failed to check for Unknown key "app_1": database is locked', 'Error: Unknown key "app_1": database is locked', `Error: Failed to check: ${says}`,
    `Error: ${says} database is locked`, `Error: Failed to check\nError: ${says}`, `Error: ${says}\nError: database is locked`, 'Error: Unknown key "app_10".', 'Error: Unknown key column',
  ]) assert.equal(isKeyGone(new Error(`Command failed (code=1): ${answer}`), 'app_1'), false, answer);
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
    if (id === 'g') throw new Error('Command failed (code=1): Error: Unknown key "g". Run `antseed gateway key list` to see key ids.');
    return null;
  };
  await rotateKeys(['revoked', 'bare', 'gone'], s.ops);
  assert.deepEqual(s.keys, {});
});

test('a saved id the gateway doesn\'t know is checked against the secret before its key is let go', async () => {
  const run = async (identify: () => Promise<string | null>) => {
    const s = store({ zed: { id: 'wrong', secret: 'old-z' } });
    s.ops.rotate = async (id) => { if (id !== 'z') throw new Error(`Command failed (code=1): Error: Unknown key "${id}".`); return 'new-z'; };
    s.ops.identify = identify;
    const failure = await rotateKeys(['zed'], s.ops).then(() => null, (err: Error) => err.message);
    return { ...s.keys, failure: failure && /\((.*)\)$/.exec(failure)![1] };
  };
  assert.deepEqual(await run(async () => 'z'), { zed: { id: 'z', secret: 'new-z' }, failure: null });
  assert.deepEqual(await run(async () => null), { failure: null });
  assert.deepEqual(await run(async () => { throw new Error('two keys fit'); }), { zed: { id: 'wrong', secret: 'old-z' }, failure: 'two keys fit' });
  // Listed as active, and yet unknown: that settles nothing.
  assert.deepEqual(await run(async () => 'wrong'), { zed: { id: 'wrong', secret: 'old-z' }, failure: 'Command failed (code=1): Error: Unknown key "wrong".' });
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
  for (const answer of [null, [], 'active', {}, { id: 'a' }, { id: 'a', status: 'paused' }, { id: 'b', status: 'revoked' }, { status: 'revoked' }, { id: 'a', status: 'active', expiresAt: 'garbage' },
    ...['', '0', '1', '2020', '2020-01-01', '2026-02-31T00:00:00.000Z', '2026-13-01T00:00:00.000Z', 'Wed, 01 Jan 2020 00:00:00 GMT'].map((expiresAt) => ({ id: 'a', status: 'active', expiresAt }))]) {
    assert.throws(() => parseKeyRecord(answer, 'a'), /record of key "a" can't be read/, JSON.stringify(answer));
  }
});

test('a rejected key the gateway has a record of is not quietly recreated', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'revoked', expiresAt: null }), async () => null, 'key_revoked', async () => true),
    /"Desktop" key was revoked, expired or replaced/,
  );
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => ({ status: 'active', expiresAt: null }), async () => null, 'invalid_api_key', async () => true),
    /Replace keys in Settings/,
  );
});

test('a rejected key the gateway forgot may be recreated, one it speaks of or has under another id may not', async () => {
  const recreate = (rejection: string, lookUp: () => Promise<string | null>, hasNoKeys = async () => true) => assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => {
    throw new Error('Command failed (code=1): Error: Unknown key "a".');
  }, lookUp, rejection, hasNoKeys);
  await recreate('invalid_api_key', async () => null);
  // With any key in the store it may be that one, given a new secret.
  await assert.rejects(recreate('invalid_api_key', async () => null, async () => false), /"Desktop" key was revoked, expired or replaced/);
  // The gateway says `key_revoked` only of a key it has, so the saved id is the wrong one.
  await assert.rejects(recreate('key_revoked', async () => null), /"Desktop" key was revoked, expired or replaced/);
  for (const rejection of ['invalid_api_key', 'key_revoked']) {
    await assert.rejects(recreate(rejection, async () => 'b'), /"Desktop" key was revoked, expired or replaced/);
    await assert.rejects(recreate(rejection, async () => { throw new Error('two keys fit'); }), /two keys fit/);
  }
  await assert.rejects(recreate('key_expired', async () => null), /"Desktop" key has expired.*later expiry date/);
  await assert.rejects(recreate('unexplained', async () => null), /"Desktop" key was revoked, expired or replaced/);
});

test('a rejected key saved without its id is looked up before a new one takes its place', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: null, label: 'Desktop' }, async (id) => ({ status: id === 'a' ? 'active' : 'revoked', expiresAt: null }), async () => 'a', 'invalid_api_key', async () => true),
    /"Desktop" key was revoked, expired or replaced/,
  );
  await assert.rejects(assertKeyMayBeRecreated({ id: null, label: 'Desktop' }, async () => ({ status: 'active', expiresAt: null }), async () => { throw new Error('two keys fit'); }, 'invalid_api_key', async () => true), /two keys fit/);
  // Not found is not gone: the console may have given it a new secret, unless the gateway lost all its keys.
  const notFound = (rejection: string, lostInReset: boolean) => assertKeyMayBeRecreated({ id: null, label: 'Desktop' }, async () => ({ status: 'active', expiresAt: null }), async () => null, rejection, async () => lostInReset);
  await notFound('invalid_api_key', true);
  await assert.rejects(notFound('invalid_api_key', false), /"Desktop" key was revoked, expired or replaced/);
  for (const rejection of ['key_revoked', 'unexplained']) await assert.rejects(notFound(rejection, true), /"Desktop" key was revoked, expired or replaced/);
});

test('failing to read the record stops rather than creating a key', async () => {
  await assert.rejects(
    assertKeyMayBeRecreated({ id: 'a', label: 'Desktop' }, async () => { throw new Error('database is locked'); }, async () => null, 'invalid_api_key', async () => true),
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
  assert.throws(() => readStoredKey(entry, () => null), /can't be read.*Revoke it on the API keys page of the Gateway Console, then use Replace keys/);
});
