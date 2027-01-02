import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import { applyPrivacyToKeys, keyIdForSecret, keyPrivacy, ownerPolicyFor, publishUnderCurrentPrivacy, savedKeyIds } from './privacy-keys.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

test('Private reaches every app key before the desktop key shows it', async () => {
  const order: string[] = [];
  await applyPrivacyToKeys({ from: 'anonymous', to: 'private' }, 'desktop', () => ['codex', 'desktop', 'goose'], async (id) => { order.push(id); }, () => order.push('commit'));
  assert.deepEqual(order, ['codex', 'goose', 'desktop', 'commit']);
});

test('Sealed goes to the apps first when it tightens Anonymous, and to the desktop first when it loosens Private', async () => {
  const orderFrom = async (from: GatewayPrivacyMode) => {
    const order: string[] = [];
    await applyPrivacyToKeys({ from, to: 'sealed' }, 'desktop', () => ['codex', 'desktop'], async (id) => { order.push(id); }, () => order.push('commit'));
    return order;
  };
  assert.deepEqual(await orderFrom('anonymous'), ['codex', 'desktop', 'commit']);
  assert.deepEqual(await orderFrom('private'), ['desktop', 'codex', 'commit']);
});

test('a mode sets both TEE fields on the owner layer, Anonymous removes both, and the rest stays', () => {
  assert.deepEqual(ownerPolicyFor(null, 'private'), { requireTee: true, teeLevel: 'private' });
  assert.deepEqual(ownerPolicyFor({ sort: 'price', requireTee: true }, 'sealed'), { sort: 'price', requireTee: true, teeLevel: 'sealed' });
  assert.deepEqual(ownerPolicyFor({ requireTee: true, teeLevel: 'private' }, 'sealed'), { requireTee: true, teeLevel: 'sealed' });
  assert.deepEqual(ownerPolicyFor({ sort: 'price', requireTee: true, teeLevel: 'private' }, 'anonymous'), { sort: 'price' });
  assert.deepEqual(ownerPolicyFor({ requireTee: true }, 'anonymous'), {});
  // Already so: nothing to write.
  assert.equal(ownerPolicyFor({ requireTee: true, teeLevel: 'private' }, 'private'), null);
  assert.equal(ownerPolicyFor({ sort: 'price' }, 'anonymous'), null);
  assert.equal(ownerPolicyFor(null, 'anonymous'), null);
});

test('what the layers above a key require is a floor the user can tighten but not loosen', () => {
  const read = (owner: Record<string, unknown> | null, admin: Record<string, unknown> | null, effective: Record<string, unknown>) => keyPrivacy({
    ownerRoutingPolicy: owner, effective, sources: [{ level: 'key', policy: admin }, { level: 'key-owner', policy: owner }],
  });
  const PRIVATE = { requireTee: true, teeLevel: 'private' };
  const SEALED = { requireTee: true, teeLevel: 'sealed' };
  assert.deepEqual(read(null, null, {}), { mode: 'anonymous', owner: 'anonymous', floor: 'anonymous' });
  assert.deepEqual(read(PRIVATE, null, PRIVATE), { mode: 'private', owner: 'private', floor: 'anonymous' });
  assert.deepEqual(read(null, SEALED, SEALED), { mode: 'sealed', owner: 'anonymous', floor: 'sealed' });
  // The admin's Sealed stays the floor under the user's own Private, and equal to the user's own Sealed.
  assert.deepEqual(read(PRIVATE, SEALED, PRIVATE), { mode: 'private', owner: 'private', floor: 'sealed' });
  assert.deepEqual(read(SEALED, SEALED, SEALED), { mode: 'sealed', owner: 'sealed', floor: 'sealed' });
  assert.deepEqual(read(SEALED, PRIVATE, PRIVATE), { mode: 'private', owner: 'sealed', floor: 'private' });
  // An older policy that only requires a TEE is Sealed.
  assert.deepEqual(read({ requireTee: true }, null, { requireTee: true }), { mode: 'sealed', owner: 'sealed', floor: 'anonymous' });
  // A gateway that names no layers: what the owner layer doesn't explain comes from above.
  assert.deepEqual(keyPrivacy({ ownerRoutingPolicy: null, effective: SEALED, sources: [] }), { mode: 'sealed', owner: 'anonymous', floor: 'sealed' });
});

test('leaving Private changes the desktop key first, so a failed app key stays private', async () => {
  const order: string[] = [];
  await assert.rejects(applyPrivacyToKeys({ from: 'private', to: 'anonymous' }, 'desktop', () => ['codex', 'goose'], async (id) => {
    if (id === 'codex') throw new Error('policy write failed');
    order.push(id);
  }, () => order.push('commit')), /policy write failed/);
  assert.deepEqual(order, ['desktop']);
});

test('a failed app key leaves the desktop key, and the mode shown, unchanged', async () => {
  const order: string[] = [];
  await assert.rejects(applyPrivacyToKeys({ from: 'anonymous', to: 'private' }, 'desktop', () => ['codex'], async (id) => {
    if (id === 'codex') throw new Error('policy write failed');
    order.push(id);
  }, () => order.push('commit')), /policy write failed/);
  assert.deepEqual(order, []);
});

/** A gateway with saved keys and the saved mode, for overlapping a new key with a switch. */
function fakeGateway() {
  let mode: GatewayPrivacyMode = 'anonymous';
  const saved: string[] = [];
  const policy = new Map<string, GatewayPrivacyMode>();
  return {
    saved, policy,
    mode: () => mode,
    switchTo: (next: GatewayPrivacyMode, between: () => Promise<void> = async () => undefined) => applyPrivacyToKeys(
      { from: mode, to: next }, 'desktop', () => ['desktop', ...saved],
      async (id) => { await between(); policy.set(id, next); },
      () => { mode = next; },
    ),
    newKey: (id: string, created: Promise<void>) => publishUnderCurrentPrivacy(
      async (assumed) => { await created; policy.set(id, assumed); saved.push(id); return id; },
      () => mode,
      async (key, next) => { policy.set(key, next); },
      async () => undefined,
    ),
  };
}

test('an app key created while Private turns on, saved after the switch listed keys, still ends up Private', async () => {
  const gateway = fakeGateway();
  const created = deferred();
  const key = gateway.newKey('codex', created.promise);
  await gateway.switchTo('private');
  created.resolve();
  await key;
  assert.equal(gateway.policy.get('codex'), 'private');
});

test('an app key saved while the switch is still writing is caught up once the mode is saved', async () => {
  const gateway = fakeGateway();
  const created = deferred();
  const key = gateway.newKey('codex', created.promise);
  const switching = gateway.switchTo('private', async () => {
    // The key lands between the switch's listing and its save.
    created.resolve();
    await key;
  });
  await switching;
  assert.equal(gateway.policy.get('codex'), 'private');
});

test('a key that can\'t be brought to the new mode is discarded, not left unrestricted', async () => {
  let mode: GatewayPrivacyMode = 'anonymous';
  const discarded: string[] = [];
  await assert.rejects(publishUnderCurrentPrivacy(
    async () => { mode = 'private'; return 'codex'; },
    () => mode,
    async () => { throw new Error('policy write failed'); },
    async (key) => { discarded.push(key); },
  ), /policy write failed/);
  assert.deepEqual(discarded, ['codex']);
});

test('a saved key without an id is found by its secret, or keeps Sealed and Private from being shown', async () => {
  const keys = [
    { scope: 'desktop', id: 'key_1', label: 'Desktop' },
    { scope: 'codex', id: null, label: 'Desktop · Codex' },
  ];
  const named = (codex: () => Promise<string | null>) => (key: { scope: string }) => (key.scope === 'codex' ? codex() : Promise.resolve('key_1'));
  assert.deepEqual(await savedKeyIds(keys, 'private', named(async () => 'key_2')), ['key_1', 'key_2']);
  // A saved id is another key's as soon as the lookup says so, and counts for nothing when it can't say.
  assert.deepEqual(await savedKeyIds([keys[0]!, { ...keys[1]!, id: 'key_3' }], 'private', named(async () => 'key_2')), ['key_1', 'key_2']);
  await assert.rejects(savedKeyIds([keys[0]!, { ...keys[1]!, id: 'key_3' }], 'private', named(async () => null)), /can't identify the "Desktop · Codex" key/);

  // An empty or padded id is none: it is looked up, and one the lookup gives counts for nothing.
  for (const id of ['', '  ']) assert.deepEqual(await savedKeyIds([{ ...keys[1]!, id }], 'private', async () => 'key_2'), ['key_2']);

  for (const lookUp of [async () => null, async () => '  ', async () => { throw new Error('gateway down'); }]) {
    for (const mode of ['sealed', 'private'] as const) {
      const written: string[] = [];
      await assert.rejects(applyPrivacyToKeys({ from: 'anonymous', to: mode }, 'key_1', () => savedKeyIds(keys, mode, named(lookUp)),
        async (id) => { written.push(id); }, () => written.push('commit')), /can't identify the "Desktop · Codex" key\. Use Replace keys in Settings/);
      assert.deepEqual(written, [], 'refused before any key changes');
    }
  }
  // Going back to Anonymous passes over a key the gateway says it doesn't have. One it can't name now would stay as strict as it is, so nothing changes.
  for (const gone of [async () => null, async () => '  ']) assert.deepEqual(await savedKeyIds(keys, 'anonymous', named(gone)), ['key_1']);
  const written: string[] = [];
  await assert.rejects(applyPrivacyToKeys({ from: 'private', to: 'anonymous' }, 'key_1', () => savedKeyIds(keys, 'anonymous', named(async () => { throw new Error('gateway down'); })),
    async (id) => { written.push(id); }, () => written.push('commit')), /can't identify the "Desktop · Codex" key\./);
  assert.deepEqual(written, []);
});

test('a secret names a key only when exactly one key has its hint', () => {
  const secret = 'antseed_abcdefghijklmnopqrstuvwxyz';
  const key = { id: 'key_2', hint: 'antseed_abcd…wxyz', status: 'active' };
  assert.equal(keyIdForSecret([{ id: 'key_1', hint: 'antseed_zzzz…wxyz', status: 'active' }, key], secret), 'key_2');
  assert.equal(keyIdForSecret([{ ...key, status: 'revoked' }], secret), 'key_2');
  // Nothing settles it between two, whatever id is saved: also when the one that was revoked may be this one.
  for (const status of ['active', 'revoked']) assert.throws(() => keyIdForSecret([{ ...key, status }, { ...key, id: 'key_3' }], secret), /More than one key/);
  assert.equal(keyIdForSecret([{ id: 'key_1', hint: 'antseed_zzzz…wxyz', status: 'active' }], secret), null);
  // A row that can't be read may be a second match, or this very key.
  const unreadable = /list of keys can't be read/;
  for (const row of [{ ...key, id: 'key_3', status: undefined }, { ...key, id: 7 }, { id: 'key_3', status: 'active' }, null,
    { ...key, id: '' }, { ...key, id: '  ' }, { ...key, id: ' key_3' }, { ...key, id: 'key_3', hint: '' }, { ...key, id: 'key_3', hint: '  ' }, { ...key, id: 'key_3', hint: ` ${key.hint}` }, { ...key, id: 'key_3', hint: `${key.hint}  ` },
    // Two rows of one id: the list is broken, whichever of them fits.
    { ...key, status: 'revoked' }, { ...key, hint: 'antseed_zzzz…zzzz' }]) {
    assert.throws(() => keyIdForSecret([key, row], secret), unreadable, JSON.stringify(row));
  }
  assert.throws(() => keyIdForSecret([{ ...key, id: '  ' }], secret), unreadable);
  assert.throws(() => keyIdForSecret({ error: 'no' }, secret), unreadable);
  assert.throws(() => keyIdForSecret([{ ...key, hint: 'short…' }], 'short'), /too short/);
  assert.equal(keyIdForSecret([], secret), null);
});
