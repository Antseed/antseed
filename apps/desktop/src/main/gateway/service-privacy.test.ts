import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ProcessManager } from '../runtime/process-manager.js';

// The service's folders are fixed when its modules load, so the throwaway home comes first.
const home = mkdtempSync(path.join(tmpdir(), 'antseed-service-privacy-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
delete process.env['ANTSEED_DESKTOP_CONNECT_DATA_DIR'];
// Outside the app there is no keychain: secrets are saved as they are (one that says `unreadable` can't be read back), and no wallet is made.
const electron = `data:text/javascript,${encodeURIComponent(`
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => { if (bytes.includes('unreadable')) throw new Error('no key'); return bytes.toString(); } };
export const app = { commandLine: { appendSwitch() {} }, setName() {}, setPath() {}, getPath: () => ${JSON.stringify(home)}, isPackaged: false, getVersion: () => '0.0.0', on() {} };
export const BrowserWindow = {}, net = {};`)}`;
type Resolve = (specifier: string, context: { parentURL?: string }, next: (specifier: string, context: object) => { url: string }) => object;
(nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void }).registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'electron') return { url: electron, shortCircuit: true };
    const found = next(specifier, context);
    // The service of a restarted app reads its settings anew.
    return specifier === './settings.js' && context.parentURL?.endsWith('?restarted') ? { ...found, url: `${found.url}?restarted` } : found;
  },
});
// Nothing here reaches a real gateway or buyer: the gateway takes any key but the `rejected` ones, which it answers with their code, and gives the id of the `named` ones; the buyer doesn't say whose it is.
const rejected = new Map<string, string>();
const named = new Map<string, string>();
/** A key's checks that fail or get another answer, after this many that are answered as usual. */
const outage = new Map<string, { after: number; fail: () => Response }>();
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).includes('/_antseed/')) return new Response('', { status: 404 });
  const secret = String((init?.headers as Record<string, string> | undefined)?.['authorization']).replace('Bearer ', '');
  const down = outage.get(secret);
  if (down && down.after-- <= 0) return down.fail();
  return keyAnswer(rejected.get(secret), named.get(secret));
}) as typeof fetch;
const keyAnswer = (code?: string, id?: string) => (code === undefined ? new Response(JSON.stringify(id ? { data: { id } } : {})) : new Response(JSON.stringify({ error: { type: 'authentication_error', code } }), { status: 401 }));

const dataDir = path.join(home, '.antseed');
mkdirSync(dataDir, { recursive: true });
const saved = (id: string) => ({ id, label: id, secretEnc: Buffer.from(`antseed_${id}-key-saved-first-${id}`).toString('base64') });
writeFileSync(path.join(dataDir, 'desktop-gateway.json'), JSON.stringify({ mode: 'local', keyMode: 'per-app', privacy: 'anonymous', privacyVersion: 2, localKeys: { desktop: saved('desktop'), app: saved('app') } }));

type Policy = { requireTee?: boolean; teeLevel?: string; maxInputUsdPerMillion?: number };
let keys: Record<string, { admin: Policy; owner: Policy | null }>;
const rank = (policy: Policy | null) => ['none', 'sealed', 'private'].indexOf(policy?.teeLevel ?? (policy?.requireTee ? 'sealed' : 'none'));
const cap = (policy: Policy | null) => policy?.maxInputUsdPerMillion ?? Infinity;

/** What `key list` answers beside the desktop's own key, null for a gateway that was reset; and the keys given a new secret or revoked. */
let listing: Array<{ id: string; label: string; hint: string; status?: string }> | Error | null = [];
let changed: string[] = [];
/** What happens on the gateway just before it lists its keys. */
let beforeList: (() => void) | null = null;
/** What a `key show` or `key revoke` of one key answers instead, or fails with. */
const answers = new Map<string, unknown>();

/** Set while a test runs on a real gateway store instead. */
let realCli: ((args: string[]) => Promise<{ stdout: string }>) | null = null;

/** The gateway's `key policy` commands: an owner layer that asks for less than the admins' is refused unless accepted. */
async function runCliCommand(args: string[]): Promise<{ stdout: string }> {
  if (realCli) return realCli(args);
  const [, , command, action, id] = args.slice(args.indexOf('gateway'));
  if (command === 'list') {
    beforeList?.();
    if (listing instanceof Error) throw listing;
    const rows = listing ?? [];
    const desktop = listing && !rows.some(({ id }) => id === 'desktop') ? [{ id: 'desktop', label: 'Desktop', hint: apiKeyHint(getLocalKey('desktop')!.secret), status: 'active' }] : [];
    return { stdout: JSON.stringify([...desktop, ...rows]) };
  }
  const answer = answers.get(`${command} ${action}`);
  if (answer instanceof Error) throw answer;
  // Unless a test says otherwise, a record is of the secret saved with its id.
  const own = listLocalKeys().find((entry) => entry.id === action);
  const hint = () => { try { return { hint: apiKeyHint(getLocalKey(own!.scope)!.secret) }; } catch { return {}; } };
  if (command === 'show') return { stdout: JSON.stringify({ ...(own ? hint() : {}), ...(answer as object ?? { id: action, status: 'active', expiresAt: null }) }) };
  if (command === 'create') {
    changed.push('create');
    keys['created'] = { admin: {}, owner: null };
    return { stdout: JSON.stringify({ id: 'created', apiKey: 'antseed_a-new-key-for-the-app', storeWasEmpty: listing === null }) };
  }
  if (command === 'rotate' || command === 'revoke') {
    changed.push(`${command} ${action}`);
    return { stdout: command === 'rotate' ? JSON.stringify({ id: action, apiKey: `antseed_new-secret-${action}` }) : '' };
  }
  const key = keys[id!]!;
  if (action === 'show') {
    const effective = { ...key.owner, ...(rank(key.admin) > rank(key.owner) ? key.admin : {}) };
    return { stdout: JSON.stringify({ ownerRoutingPolicy: key.owner, effective, sources: [{ level: 'key', policy: key.admin }, { level: 'key-owner', policy: key.owner }] }) };
  }
  if (action === 'clear') key.owner = null;
  else {
    assert.equal(action, 'set');
    const next = JSON.parse(readFileSync(args[args.indexOf('--file') + 1]!, 'utf8')) as Policy;
    const narrowed = [...(rank(key.admin) > rank(next) ? ['teeLevel'] : []), ...(cap(key.admin) < cap(next) && cap(next) !== Infinity ? ['maxInputUsdPerMillion'] : [])];
    if (narrowed.length > 0 && !args.includes('--accept-narrowed')) throw new Error(`The levels above allow less than this asks for (${narrowed.join(', ')}); pass --accept-narrowed to save it anyway`);
    key.owner = next;
  }
  return { stdout: '' };
}

const service = await import('./service.js');
const { deleteLocalKey, getGatewaySettings, getLocalKey, listLocalKeys, setLocalKey, updateGatewaySettings } = await import('./settings.js');
const { apiKeyHint } = await import('@antseed/node/gateway-process');
const serviceDeps = {
  processManager: { getState: () => [{ mode: 'gateway', running: true }], runCliCommand } as unknown as ProcessManager,
  appendLog: () => undefined,
};
service.initGatewayService(serviceDeps);
const SEALED = { requireTee: true, teeLevel: 'sealed' };
const PRIVATE = { requireTee: true, teeLevel: 'private' };

const DESKTOP_KEY = getLocalKey('desktop')!;
/** The gateway names the desktop's own key by its secret, as it does any it takes; `named.clear()` is one that doesn't say. */
const nameDesktop = () => { named.clear(); for (const secret of [DESKTOP_KEY.secret, 'antseed_new-secret-desktop']) named.set(secret, 'desktop'); };
beforeEach(() => { updateGatewaySettings({ privacy: 'anonymous' }); nameDesktop(); });
/** The keys and mode a restarted app reads from its settings file. */
let reopened = 0;
const savedNow = async () => {
  reopened += 1;
  const fresh = await import(`./settings.js?reopened=${reopened}`) as typeof import('./settings.js');
  return { app: fresh.listLocalKeys().find(({ scope }) => scope === 'app'), privacy: fresh.getGatewaySettings().privacy };
};
after(() => { rmSync(home, { recursive: true, force: true }); });

const firstApp = () => ({ id: 'app', label: 'app', hint: apiKeyHint(getLocalKey('app')!.secret), status: 'active' });

test('a switch to Sealed goes through beside an app its admins hold at Private, which stays Private', async () => {
  listing = [firstApp()];
  for (const owner of [null, { ...PRIVATE, maxInputUsdPerMillion: 2 }]) {
    keys = { desktop: { admin: {}, owner: null }, app: { admin: { ...PRIVATE }, owner } };
    await service.setGatewayPrivacy('sealed');
    assert.equal(getGatewaySettings().privacy, 'sealed');
    assert.deepEqual(keys['desktop']!.owner, SEALED);
    assert.deepEqual(keys['app'], { admin: PRIVATE, owner: { ...SEALED, ...(owner ? { maxInputUsdPerMillion: 2 } : {}) } });
    updateGatewaySettings({ privacy: 'anonymous' });
  }
});

test('a switch is still refused when the admins allow an app less than its own policy asks for in anything else', async () => {
  listing = [firstApp()];
  const app = { admin: { ...PRIVATE, maxInputUsdPerMillion: 1 }, owner: { maxInputUsdPerMillion: 5 } };
  keys = { desktop: { admin: {}, owner: null }, app: structuredClone(app) };
  await assert.rejects(service.setGatewayPrivacy('sealed'), /\(maxInputUsdPerMillion\)/);
  assert.deepEqual(keys, { desktop: { admin: {}, owner: null }, app });
  assert.equal(getGatewaySettings().privacy, 'anonymous');
});

test('Replace keys never lets go of an app key it can\'t identify while that key still works', async () => {
  const secret = 'antseed_an-app-key-saved-without-its-id';
  const label = 'Desktop · App';
  const entry = (id: string, extra = {}) => ({ id, label, hint: apiKeyHint(secret), status: 'active', ...extra });
  const appKey = () => listLocalKeys().find(({ scope }) => scope === 'app');
  const reset = () => {
    setLocalKey('app', { id: null, label, secret });
    changed = [];
    rejected.clear();
    keys = { desktop: { admin: {}, owner: null }, app_1: { admin: {}, owner: null } };
  };

  // The lookup fails, finds two keys that fit, or none: the app may still use the key under its old policy.
  for (const answer of [new Error('database is locked'), [entry('app_1'), entry('app_2')], []]) {
    reset();
    listing = answer;
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
    assert.deepEqual(appKey(), { scope: 'app', id: null, label });
    assert.equal(getLocalKey('app')!.secret, secret);
    assert.deepEqual(changed, ['rotate desktop']);
    await assert.rejects(service.setGatewayPrivacy('sealed'), /can't cover every connected app/);
    assert.deepEqual([getGatewaySettings().privacy, keys['desktop']!.owner], ['anonymous', null]);
    // Back on one shared key it is not dropped unrevoked either.
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    updateGatewaySettings({ keyMode: 'per-app' });
    assert.ok(appKey());
  }

  // Found by its secret, it gets a new one, and a stricter mode reaches it.
  reset();
  listing = [entry('app_1'), entry('other', { hint: 'antseed_zzzz…zzzz' })];
  await service.rotateLocalKeys();
  assert.deepEqual(changed, ['rotate desktop', 'rotate app_1']);
  assert.deepEqual(getLocalKey('app'), { id: 'app_1', label, secret: 'antseed_new-secret-app_1' });
  listing = [entry('app_1', { hint: apiKeyHint('antseed_new-secret-app_1') })];
  await service.setGatewayPrivacy('sealed');
  assert.deepEqual(keys['app_1']!.owner, SEALED);
  updateGatewaySettings({ privacy: 'anonymous' });

  // Revoked in the console, it works nowhere: forgotten, and the mode is free to change.
  reset();
  listing = [];
  rejected.set(secret, 'key_revoked');
  await service.rotateLocalKeys();
  assert.equal(appKey(), undefined);
  await service.setGatewayPrivacy('sealed');
  assert.equal(getGatewaySettings().privacy, 'sealed');
});

test('an app key with no id and a secret this computer can\'t read is kept, whatever the gateway lists', async () => {
  const label = 'Desktop · App';
  const row = { id: 'app_1', label, hint: 'antseed_abcd…wxyz', status: 'active' };
  rejected.clear();
  // The console renamed it, a row says no status, the list can't be read or is empty: none of it says the key was revoked.
  for (const answer of [[{ ...row, label: 'Renamed in the console' }], [{ ...row, status: undefined }], new Error('unknown key column'), []]) {
    setLocalKey('app', { id: null, label, secret: 'unreadable' });
    keys = { desktop: { admin: {}, owner: null }, app_1: { admin: {}, owner: null } };
    listing = answer;
    changed = [];
    const kept = async () => {
      for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
      assert.deepEqual(await savedNow(), { app: { scope: 'app', id: null, label }, privacy: 'anonymous' });
      assert.equal(keys['desktop']!.owner, null);
    };
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed.*can't be read on this computer/);
    await kept();
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed.*can't be read on this computer/);
    await kept();
    updateGatewaySettings({ keyMode: 'per-app' });
    assert.deepEqual(changed, ['rotate desktop']);
  }
});

const APP_SECRET = 'antseed_an-app-key-with-a-secret-of-its-own';
const APP_LABEL = 'Desktop · App';
const appRow = (extra = {}) => ({ id: 'app_1', label: 'Renamed in the console', hint: apiKeyHint(APP_SECRET), status: 'active', ...extra });
/** An app with a working key of its own, saved under this id. */
const connectApp = (id: string | null) => {
  updateGatewaySettings({ keyMode: 'per-app', privacy: 'anonymous' });
  setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
  keys = { desktop: { admin: {}, owner: null }, app_1: { admin: {}, owner: null } };
  changed = [];
  answers.clear();
  rejected.clear();
};

test('an app key saved with an empty or padded id is found by its secret, never dropped', async (t) => {
  for (const id of ['', '  ']) await t.test(`id "${id}"`, async () => {
    listing = [appRow()];
    connectApp(id);
    await service.rotateLocalKeys();
    assert.deepEqual(changed, ['rotate desktop', 'rotate app_1']);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id: 'app_1', label: APP_LABEL });

    connectApp(id);
    await service.setGatewayPrivacy('private');
    assert.deepEqual(keys['app_1']!.owner, PRIVATE);

    connectApp(id);
    updateGatewaySettings({ keyMode: 'shared' });
    await service.revokeUnusedAppKeys();
    assert.deepEqual(changed, ['revoke app_1']);
    assert.equal((await savedNow()).app, undefined);
  });
});

test('an app key is kept when the key list has a row with no real id or hint, or one id twice', async (t) => {
  const other = { id: 'other', label: 'Other', hint: 'antseed_zzzz…zzzz', status: 'active' };
  for (const [name, list] of Object.entries({
    'its id is blank': [appRow({ id: '  ' })], 'its id is empty': [appRow({ id: '' })],
    'another hint is empty': [appRow(), { ...other, hint: '' }], 'another id is blank': [appRow(), { ...other, id: '  ' }], 'another has its id': [appRow(), { ...other, id: 'app_1' }],
  })) await t.test(name, async () => {
    listing = list;
    connectApp(null);
    for (const id of ['', '  ']) for (const command of ['show', 'rotate', 'revoke']) answers.set(`${command} ${id}`, new Error(`Unknown key "${id}".`));
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    assert.deepEqual(await savedNow(), { app: { scope: 'app', id: null, label: APP_LABEL }, privacy: 'anonymous' });
    assert.deepEqual(changed, ['rotate desktop']);
  });
});

test('an app key is let go only once the gateway confirms that it is revoked or unknown', async (t) => {
  listing = [appRow()];
  const revoked = { id: 'app_1', status: 'revoked', expiresAt: null };
  const expired = { id: 'app_1', status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' };
  const locked = new Error('Command failed (code=1): database is locked');
  const column = new Error('Command failed (code=1): Unknown key column');
  const wrapped = new Error('Command failed (code=1): Error: Failed to check for Unknown key "app_1": database is locked');
  const saved = { scope: 'app', id: 'app_1', label: APP_LABEL };
  // An answer that can't be read, a failed revoke, and an error with some of the words for a missing key.
  for (const [name, [show, revoke, rotate]] of Object.entries<[unknown, Error?, Error?]>({
    'an empty record': [{}], 'no status': [{ id: 'app_1' }], 'an unknown status': [{ ...revoked, status: 'paused' }],
    'expired': [expired],
    'the record of another key': [{ ...revoked, id: 'other' }], 'an expiry that is no date': [{ ...expired, expiresAt: 'soon' }],
    'revoked, but revoking fails': [revoked, locked], 'expired, but revoking fails': [expired, locked], 'expired, and revoking fails on a column': [expired, column],
    'reading fails on a column': [column], 'another key is unknown': [new Error('Unknown key "app_10".')],
    'reading fails on a check for it': [wrapped], 'revoking fails on a check for it': [revoked, wrapped], 'replacing fails on a check for it': [undefined, undefined, wrapped],
    'an expiry of 0': [{ ...expired, expiresAt: '0' }], 'an expiry of 1': [{ ...expired, expiresAt: '1' }], 'an expiry on February 31': [{ ...expired, expiresAt: '2026-02-31T00:00:00.000Z' }],
  })) await t.test(`kept: ${name}`, async () => {
    connectApp('app_1');
    if (show) answers.set('show app_1', show);
    if (revoke) answers.set('revoke app_1', revoke);
    if (rotate) answers.set('rotate app_1', rotate);
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
    assert.deepEqual((await savedNow()).app, saved);
    assert.deepEqual(changed, ['rotate desktop']);
  });
  for (const failure of [locked, column, wrapped]) await t.test(`kept on a switch to one shared key: ${failure.message}`, async () => {
    connectApp('app_1');
    answers.set('revoke app_1', failure);
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    assert.deepEqual((await savedNow()).app, saved);
  });
  // Confirmed: revoked and now revoked again, or not known at all, by its id or its secret.
  const missing = new Error('Command failed (code=1): Error: Unknown key "app_1". Run `antseed gateway key list` to see key ids.');
  for (const [show, revoke] of [[revoked], [missing], [revoked, missing]]) {
    connectApp('app_1');
    listing = [];
    rejected.set(APP_SECRET, 'invalid_api_key');
    answers.set('show app_1', show);
    if (revoke) answers.set('revoke app_1', revoke);
    await service.rotateLocalKeys();
    assert.equal((await savedNow()).app, undefined);
  }
  answers.clear();
});

/** Lists that leave open which key the app's is. */
const OPEN_LISTS: Record<string, Array<ReturnType<typeof appRow>> | Error> = {
  'two keys with its hint': [appRow(), appRow({ id: 'other' })],
  'another key with a blank hint': [appRow({ hint: 'antseed_zzzz…zzzz' }), appRow({ id: 'other', hint: ' ' })],
  'its own hint padded beside another key with it': [appRow({ hint: ` ${apiKeyHint(APP_SECRET)} ` }), appRow({ id: 'other' })],
  'no list': new Error('Command failed (code=1): Error: database is locked'),
};

test('an expired app key saved without a real id is kept while the key list leaves open which it is', async (t) => {
  for (const [name, list] of Object.entries(OPEN_LISTS)) for (const id of [' app_1 ', null]) for (const code of ['key_expired', 'invalid_api_key']) await t.test(`${name}, id ${JSON.stringify(id)}, ${code}`, async () => {
    connectApp(id);
    keys['other'] = { admin: {}, owner: null };
    listing = list;
    rejected.set(APP_SECRET, code);
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
    await assert.rejects(service.getGatewayEndpoint({ name: 'app' }));
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    assert.deepEqual(changed, ['rotate desktop']);
    assert.deepEqual([keys['other'], (await savedNow()).app], [{ admin: {}, owner: null }, { scope: 'app', id: null, label: APP_LABEL }]);
  });
});

test('an app key no active key fits is let go on its rejection as revoked or unknown, not as expired or for no reason', async () => {
  for (const code of ['key_expired', '', 'key_revoked', 'invalid_api_key']) {
    connectApp(null);
    listing = [];
    rejected.set(APP_SECRET, code);
    if (code === 'key_expired' || !code) {
      await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
      assert.equal(getLocalKey('app')!.secret, APP_SECRET);
    } else {
      await service.rotateLocalKeys();
      assert.equal((await savedNow()).app, undefined);
    }
  }
});

test('an app with a rejected key gets a new one only when the gateway says the old one is unknown', async (t) => {
  const endpoint = () => service.getGatewayEndpoint({ name: 'app', label: 'App' });
  const kept = async (id: string | null) => {
    assert.deepEqual(changed, []);
    assert.equal(getLocalKey('app')!.secret, APP_SECRET);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id, label: APP_LABEL });
  };
  // The gateway has it, with its limits and policy: more time brings it back.
  for (const id of ['app_1', ' app_1 ', 7, null]) await t.test(`expired, saved with id ${JSON.stringify(id)}`, async () => {
    connectApp(id as string | null);
    listing = [appRow()];
    rejected.set(APP_SECRET, 'key_expired');
    answers.set('show app_1', { id: 'app_1', status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' });
    await assert.rejects(endpoint(), /expired/);
    await kept('app_1');
  });
  // No active key fits, but its record may be there: revoked, or with a new secret from the console.
  for (const code of ['key_revoked', 'invalid_api_key', 'key_expired', '']) await t.test(`no active key fits, rejected with "${code}"`, async () => {
    connectApp(null);
    listing = [appRow({ hint: 'antseed_zzzz…zzzz' })];
    rejected.set(APP_SECRET, code);
    await assert.rejects(endpoint(), code === 'key_expired' ? /expired/ : code ? /was revoked, expired or replaced in the Gateway Console/ : /couldn't say which key/);
    await kept(null);
  });
  await t.test('unknown to the gateway by its id', async () => {
    connectApp('app_1');
    listing = null;
    rejected.set(APP_SECRET, 'invalid_api_key');
    answers.set('show app_1', new Error('Command failed (code=1): Error: Unknown key "app_1". Run `antseed gateway key list` to see key ids.'));
    assert.equal((await endpoint()).apiKey, 'antseed_a-new-key-for-the-app');
    assert.deepEqual(changed, ['create']);
    assert.equal((await savedNow()).app!.id, 'created');
  });
});

const EXPIRED = { id: 'app_1', status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' };
/** An app whose saved id is wrong, though it looks like one: the gateway knows only `app_1`, expired and held to Private. */
const connectStale = (id: string, code = 'key_expired') => {
  connectApp(id);
  keys['app_1'] = { admin: {}, owner: { ...PRIVATE } };
  listing = [appRow()];
  rejected.set(APP_SECRET, code);
  answers.set('show app_1', EXPIRED);
  for (const command of ['show', 'rotate', 'revoke']) answers.set(`${command} ${id}`, new Error(`Command failed (code=1): Error: Unknown key "${id}". Run \`antseed gateway key list\` to see key ids.`));
};
const STALE_IDS = ['app_2', 'app_', 'null'];

test('a key whose saved id is wrong is found by its secret on reconnect, never replaced by one without its limits and policy', async (t) => {
  const endpoint = () => service.getGatewayEndpoint({ name: 'app', label: 'App' });
  for (const id of STALE_IDS) for (const code of ['key_expired', 'invalid_api_key', 'key_revoked', '']) await t.test(`${id}, rejected with "${code}"`, async () => {
    connectStale(id, code);
    // No key has a secret the gateway doesn't know, so the one that looks like it is another. Without a reason it may be.
    const unknown = code === 'invalid_api_key' || !code;
    await assert.rejects(endpoint(), code === 'key_expired' ? /has expired\. Give it a later expiry date/ : !code ? /couldn't say which key/ : unknown ? /doesn't know the saved "Desktop · App" key/ : /was revoked, expired or replaced/);
    assert.deepEqual(changed, []);
    assert.equal(getLocalKey('app')!.secret, APP_SECRET);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id: unknown ? id : 'app_1', label: APP_LABEL });
  });
  // Revoked, and no longer listed.
  for (const id of STALE_IDS) await t.test(`${id}, revoked in the console`, async () => {
    connectStale(id, 'key_revoked');
    listing = [];
    await assert.rejects(endpoint(), /was revoked, expired or replaced in the Gateway Console/);
    assert.deepEqual(changed, []);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id, label: APP_LABEL });
  });
  for (const id of STALE_IDS) await t.test(`${id}, unknown to the gateway by its secret too`, async () => {
    connectStale(id, 'invalid_api_key');
    listing = null;
    assert.equal((await endpoint()).apiKey, 'antseed_a-new-key-for-the-app');
    assert.deepEqual(changed, ['create']);
  });
  for (const [name, list] of Object.entries({ ...OPEN_LISTS, 'no key with its hint': [] })) await t.test(`expired, and ${name}`, async () => {
    connectStale('app_2');
    listing = list;
    await assert.rejects(endpoint());
    assert.deepEqual(changed, []);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id: 'app_2', label: APP_LABEL });
  });
});

test('Replace keys and a switch to one shared key find a key whose saved id is wrong by its secret', async (t) => {
  for (const id of STALE_IDS) {
    await t.test(`${id}, Replace keys`, async () => {
      connectStale(id);
      await assert.rejects(service.rotateLocalKeys(), /app key could not be changed.*has expired\. Give it a later expiry date/);
      assert.deepEqual(changed, ['rotate desktop']);
      assert.deepEqual((await savedNow()).app, { scope: 'app', id: 'app_1', label: APP_LABEL });
      // With more time it gets its new secret, and is the same key as before.
      answers.delete('show app_1');
      await service.rotateLocalKeys();
      assert.deepEqual(changed.slice(1), ['rotate desktop', 'rotate app_1']);
      assert.equal(getLocalKey('app')!.secret, 'antseed_new-secret-app_1');
    });
    await t.test(`${id}, shared key`, async () => {
      connectStale(id);
      updateGatewaySettings({ keyMode: 'shared' });
      await service.revokeUnusedAppKeys();
      assert.deepEqual(changed, ['revoke app_1']);
      assert.equal((await savedNow()).app, undefined);
    });
  }
  for (const [name, list] of Object.entries({ ...OPEN_LISTS, 'no key with its hint': [] })) await t.test(`kept: ${name}`, async () => {
    connectStale('app_2');
    listing = list;
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed/);
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    assert.deepEqual(changed, ['rotate desktop']);
    assert.deepEqual((await savedNow()).app, { scope: 'app', id: 'app_2', label: APP_LABEL });
  });
});

test('Replace keys keeps an expired key, with its limits and policy, for more time in the console', async (t) => {
  for (const id of ['app_1', null]) await t.test(`saved with id ${id}`, async () => {
    connectStale('app_2');
    connectApp(id);
    keys['app_1'] = { admin: {}, owner: { ...PRIVATE } };
    answers.set('show app_1', EXPIRED);
    rejected.set(APP_SECRET, 'key_expired');
    await assert.rejects(service.rotateLocalKeys(), /has expired\. Give it a later expiry date on the API keys page of the Gateway Console, or revoke it there/);
    await assert.rejects(service.getGatewayEndpoint({ name: 'app' }), /key has expired/);
    assert.deepEqual(changed, ['rotate desktop']);
    assert.deepEqual([keys['app_1'], (await savedNow()).app], [{ admin: {}, owner: PRIVATE }, { scope: 'app', id: 'app_1', label: APP_LABEL }]);
  });
});

/** The app's saved id is that of another app's key, which works. */
const connectToOther = (list: typeof listing = [appRow(), OTHER], code = 'key_expired') => {
  connectApp('other');
  keys['other'] = { admin: {}, owner: null };
  listing = list;
  rejected.set(APP_SECRET, code);
  answers.set('show app_1', { ...EXPIRED, hint: apiKeyHint(APP_SECRET) });
  answers.set('show other', { ...OTHER, expiresAt: null });
};
const OTHER = { id: 'other', label: 'Desktop · Other', hint: 'antseed_zzzz…zzzz', status: 'active' };
const savedAs = async (id: string) => assert.deepEqual((await savedNow()).app, { scope: 'app', id, label: APP_LABEL });

test('a saved id that is another app\'s never has that key replaced or revoked', async (t) => {
  await t.test('Replace keys', async () => {
    connectToOther();
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed.*another secret under its saved id/);
    assert.deepEqual(changed, ['rotate desktop']);
    await savedAs('app_1');
    // The next try knows the right one, and with more time that one is replaced.
    await assert.rejects(service.rotateLocalKeys(), /has expired\. Give it a later expiry date/);
    answers.delete('show app_1');
    await service.rotateLocalKeys();
    assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), ['rotate app_1']);
  });
  await t.test('shared key', async () => {
    connectToOther();
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed.*another secret under its saved id/);
    assert.deepEqual(changed, []);
    await savedAs('app_1');
    await service.revokeUnusedAppKeys();
    assert.deepEqual(changed, ['revoke app_1']);
  });
  // Its own key is not to be found: given a new secret in the console, say.
  for (const [name, list] of Object.entries({ ...OPEN_LISTS, 'no key with its hint': [OTHER] })) await t.test(`kept: ${name}`, async () => {
    connectToOther(list, 'invalid_api_key');
    await assert.rejects(service.rotateLocalKeys(), /If it was replaced, revoke it there first/);
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed/);
    assert.deepEqual(changed, ['rotate desktop']);
    await savedAs('other');
  });
  // Revoked, that record has nothing to lose; the app's own secret still may.
  for (const [code, kept] of [['invalid_api_key', false], ['key_revoked', false], ['key_expired', true]] as const) await t.test(`that key is revoked, the app's own rejected with "${code}"`, async () => {
    connectToOther([], code);
    answers.set('show other', { ...OTHER, status: 'revoked' });
    const outcome = service.rotateLocalKeys();
    if (kept) await assert.rejects(outcome, /app key could not be changed/);
    else await outcome;
    assert.equal(getLocalKey('app')?.secret, kept ? APP_SECRET : undefined);
  });
});

test('an app whose key can\'t be told from one given a new secret in the console gets no new key', async (t) => {
  for (const id of STALE_IDS) await t.test(id, async () => {
    connectStale(id, 'invalid_api_key');
    listing = [appRow({ hint: 'antseed_zzzz…zzzz' })];
    await assert.rejects(service.getGatewayEndpoint({ name: 'app' }), /was revoked, expired or replaced in the Gateway Console\..*Replace keys/);
    assert.deepEqual(changed, []);
    await savedAs(id);
  });
});

/** An app whose saved id is another app's, or none the gateway knows, and what every key's owner asks for. */
const connectForSwitch = (id: string) => {
  connectApp(id);
  keys['other'] = { admin: {}, owner: null };
  listing = [appRow(), OTHER];
};
const owners = () => Object.fromEntries(Object.entries(keys).map(([id, { owner }]) => [id, owner]));

test('a privacy switch reaches the app\'s own key, never the one whose id is saved with it', async (t) => {
  for (const id of ['other', ...STALE_IDS]) for (const [mode, policy] of [['sealed', SEALED], ['private', PRIVATE]] as const) await t.test(`${id}, ${mode}`, async () => {
    connectForSwitch(id);
    await service.setGatewayPrivacy(mode);
    assert.deepEqual(owners(), { desktop: policy, app_1: policy, other: null });
    assert.deepEqual(await savedNow(), { app: { scope: 'app', id: 'app_1', label: APP_LABEL }, privacy: mode });
    // Back to Anonymous it is that one again, also with the wrong id.
    setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
    keys['other']!.owner = { ...PRIVATE };
    await service.setGatewayPrivacy('anonymous');
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: PRIVATE });
  });
  await t.test('a mode set on the desktop key in the console', async () => {
    connectForSwitch('other');
    keys['desktop']!.owner = { ...PRIVATE };
    assert.equal((await service.getGatewayPrivacy()).privacy.mode, 'private');
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: null });
  });
});

test('a privacy switch and Replace keys know each key while its wallet can\'t be read in time', async (t) => {
  const mocked = globalThis.fetch;
  // The full answer waits for the wallet and channels for longer than the desktop does.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (new URL(url).pathname === '/v1/key' && !url.includes('identityOnly=1')) throw new DOMException('The operation timed out', 'TimeoutError');
    return mocked(url, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = mocked; });
  connectForSwitch('other');
  await service.setGatewayPrivacy('private');
  assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: null });
  await service.rotateLocalKeys();
  assert.deepEqual(changed, ['rotate desktop', 'rotate app_1']);
});

test('no switch goes through while the gateway can\'t tell which key an app has, but Anonymous does without one it doesn\'t have', async (t) => {
  const { 'no list': _none, ...lists } = OPEN_LISTS;
  // The last: the console gave it a new secret, under the id it is saved with or beside another app's.
  for (const [name, id, list, secret] of [
    ...Object.entries(lists).map(([name, list]) => [name, 'app_2', list, APP_SECRET] as const),
    ['a secret this computer can\'t read', 'other', [appRow(), OTHER], 'unreadable'],
    ['a new secret under its id', 'app_1', [appRow({ hint: 'antseed_yyyy…yyyy' }), OTHER], APP_SECRET], ['a new secret, and another app\'s id', 'other', [appRow({ hint: 'antseed_yyyy…yyyy' }), OTHER], APP_SECRET],
  ] as Array<readonly [string, string, typeof listing, string]>) await t.test(name, async () => {
    named.clear();
    connectForSwitch(id);
    setLocalKey('app', { id, label: APP_LABEL, secret });
    listing = list;
    const saved = { scope: 'app', id, label: APP_LABEL };
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app: .*"Desktop · App" key.* Use Replace keys/);
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: null });
    assert.deepEqual(await savedNow(), { app: saved, privacy: 'anonymous' });
    keys = { desktop: { admin: {}, owner: { ...PRIVATE } }, app_1: { admin: {}, owner: { ...PRIVATE } }, other: { admin: {}, owner: { ...PRIVATE } } };
    updateGatewaySettings({ privacy: 'private' });
    if (/^a new secret/.test(name)) {
      await service.setGatewayPrivacy('anonymous');
      assert.deepEqual(owners(), { desktop: null, app_1: PRIVATE, other: PRIVATE });
      return;
    }
    await assert.rejects(service.setGatewayPrivacy('anonymous'), /Anonymous can't cover every connected app: .*"Desktop · App" key.* Use Replace keys/);
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: PRIVATE });
    assert.deepEqual(await savedNow(), { app: saved, privacy: 'private' });
  });
});

test('a switch to Anonymous while an app\'s key can\'t be looked up changes nothing, and reaches that app once it can', async (t) => {
  t.after(() => { outage.clear(); });
  const setBack = { 'a switch': () => service.setGatewayPrivacy('anonymous'), 'one made in the console': () => { keys['desktop']!.owner = null; return service.getGatewayPrivacy(); } };
  for (const [name, attempt] of Object.entries(setBack)) await t.test(name, async () => {
    connectForSwitch('app_1');
    for (const id of ['desktop', 'app_1']) keys[id]!.owner = { ...PRIVATE };
    updateGatewaySettings({ privacy: 'private' });
    outage.set(APP_SECRET, { after: 0, fail: () => new Response('', { status: 503 }) });
    await assert.rejects(attempt(), /can't identify the "Desktop · App" key/);
    assert.deepEqual([owners()['app_1'], getGatewaySettings().privacy], [PRIVATE, 'private']);
    if (name === 'a switch') assert.deepEqual(owners()['desktop'], PRIVATE);
    outage.clear();
    assert.equal((await attempt()).privacy.mode, 'anonymous');
    assert.deepEqual([owners(), getGatewaySettings().privacy], [{ desktop: null, app_1: null, other: null }, 'anonymous']);
  });
});

test('an app\'s own key that was revoked holds no switch back', async () => {
  connectForSwitch('app_1');
  listing = [appRow({ status: 'revoked' }), OTHER];
  await service.setGatewayPrivacy('private');
  assert.deepEqual([getGatewaySettings().privacy, keys['other']!.owner], ['private', null]);
});

test('the desktop shows and changes the mode of its own key, not of another whose id is saved with it', async (t) => {
  t.after(() => { setLocalKey('desktop', DESKTOP_KEY); });
  const connectDesktop = () => {
    named.clear();
    connectForSwitch('app_1');
    setLocalKey('desktop', { ...DESKTOP_KEY, id: 'other' });
  };
  await t.test('a switch', async () => {
    connectDesktop();
    await service.setGatewayPrivacy('private');
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: null });
    assert.equal(getLocalKey('desktop')!.id, 'desktop');
  });
  await t.test('a read', async () => {
    connectDesktop();
    keys['other']!.owner = { ...PRIVATE };
    assert.equal((await service.getGatewayPrivacy()).privacy.mode, 'anonymous');
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: PRIVATE });
    assert.equal(getGatewaySettings().privacy, 'anonymous');
  });
  await t.test('neither while it can\'t be told', async () => {
    connectDesktop();
    listing = [appRow(), OTHER, { id: 'desktop', label: 'Desktop', hint: 'antseed_yyyy…yyyy', status: 'active' }];
    for (const mode of ['sealed', 'private', 'anonymous'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't identify the "desktop" key/i);
    keys['other']!.owner = { ...PRIVATE };
    await assert.rejects(service.getGatewayPrivacy(), /can't identify the "desktop" key/i);
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: PRIVATE });
    assert.equal(getGatewaySettings().privacy, 'anonymous');
  });
});

test('the desktop shows and saves the mode of its own key, also when another\'s has the mode saved last', async (t) => {
  t.after(() => { setLocalKey('desktop', DESKTOP_KEY); });
  for (const names of [true, false]) for (const id of ['other', 'deskto', null]) for (const [own, others, mode, savedMode] of [
    [null, PRIVATE, 'anonymous', 'private'], [PRIVATE, null, 'private', 'anonymous'], [SEALED, PRIVATE, 'sealed', 'private'],
  ] as const) await t.test(`${mode}, id ${id}, ${names ? 'named by the gateway' : 'found by its secret'}`, async () => {
    if (!names) named.clear();
    connectForSwitch('app_1');
    setLocalKey('desktop', { ...DESKTOP_KEY, id });
    keys['desktop']!.owner = own && { ...own };
    keys['other']!.owner = others && { ...others };
    updateGatewaySettings({ privacy: savedMode });
    const read = await service.getGatewayPrivacy();
    assert.deepEqual([read.privacy.mode, read.changed, (await savedNow()).privacy], [mode, true, mode]);
    assert.deepEqual(owners(), { desktop: own, app_1: own, other: others });
    assert.equal(getLocalKey('desktop')!.id, 'desktop');
  });
});

test('between two keys with one hint only the gateway settles which is the app\'s or the desktop\'s, never the saved id', async (t) => {
  t.after(() => { setLocalKey('desktop', DESKTOP_KEY); });
  const twins = [appRow(), { ...OTHER, hint: apiKeyHint(APP_SECRET) }];
  await t.test('a switch, the app\'s key named', async () => {
    connectForSwitch('other');
    listing = twins;
    named.set(APP_SECRET, 'app_1');
    await service.setGatewayPrivacy('private');
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: null });
  });
  await t.test('a switch, not named', async () => {
    connectForSwitch('other');
    listing = twins;
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: null });
    for (const id of ['desktop', 'app_1', 'other']) keys[id]!.owner = { ...PRIVATE };
    await assert.rejects(service.setGatewayPrivacy('anonymous'), /can't cover every connected app/);
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: PRIVATE });
  });
  await t.test('the desktop\'s key', async () => {
    named.clear();
    connectForSwitch('app_1');
    setLocalKey('desktop', { ...DESKTOP_KEY, id: 'other' });
    listing = [appRow(), { ...OTHER, hint: apiKeyHint(DESKTOP_KEY.secret) }];
    for (const id of ['desktop', 'app_1', 'other']) keys[id]!.owner = { ...PRIVATE };
    await assert.rejects(service.setGatewayPrivacy('anonymous'), /can't identify the "Desktop" key/i);
    assert.deepEqual(owners(), { desktop: PRIVATE, app_1: PRIVATE, other: PRIVATE });
    nameDesktop();
    await service.setGatewayPrivacy('anonymous');
    assert.deepEqual(owners(), { desktop: null, app_1: null, other: PRIVATE });
  });
  for (const keyMode of ['per-app', 'shared'] as const) await t.test(`an expired app key, ${keyMode === 'shared' ? 'shared key' : 'Replace keys'}`, async () => {
    connectToOther(twins);
    answers.set('show other', { ...OTHER, hint: apiKeyHint(APP_SECRET), expiresAt: null });
    updateGatewaySettings({ keyMode });
    await assert.rejects(keyMode === 'shared' ? service.revokeUnusedAppKeys() : service.rotateLocalKeys(), /app key could not be changed/);
    assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
    await savedAs('other');
  });
});

test('a secret the gateway no longer knows never names the key that looks like it', async (t) => {
  // The app's key got a new secret in the console; the other app's key has the hint of the old one.
  const twin = [appRow({ hint: 'antseed_yyyy…yyyy' }), { ...OTHER, hint: apiKeyHint(APP_SECRET) }];
  for (const id of ['app_1', 'other', 'app_2', null]) for (const keyMode of ['per-app', 'shared'] as const) await t.test(`${id}, ${keyMode}`, async () => {
    connectForSwitch('app_1');
    setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
    listing = twin;
    rejected.set(APP_SECRET, 'invalid_api_key');
    answers.set('show app_1', { id: 'app_1', status: 'active', expiresAt: null });
    answers.set('show other', { ...OTHER, expiresAt: null });
    answers.set('show app_2', new Error('Command failed (code=1): Error: Unknown key "app_2".'));
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
    updateGatewaySettings({ keyMode });
    // The second try must not find a wrong id saved by the first.
    for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(keyMode === 'shared' ? service.revokeUnusedAppKeys() : service.rotateLocalKeys(), /app key could not be changed/);
    assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
    assert.deepEqual([owners(), (await savedNow()).app], [{ desktop: null, app_1: null, other: null }, { scope: 'app', id, label: APP_LABEL }]);
  });
});

test('a check that fails never names the key that looks like the app\'s', async (t) => {
  // The app's key got a new secret in the console; the other app's key has the hint of the old one.
  const twin = [appRow({ hint: 'antseed_yyyy…yyyy' }), { ...OTHER, hint: apiKeyHint(APP_SECRET) }];
  t.after(() => { outage.clear(); });
  const failures = { 'a 503': () => new Response('', { status: 503 }), 'no connection': () => { throw new TypeError('fetch failed'); } };
  for (const [name, fail] of Object.entries(failures)) for (const id of ['other', 'app_2', null]) await t.test(`${name}, id ${id}`, async () => {
    connectForSwitch('app_1');
    setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
    listing = twin;
    rejected.set(APP_SECRET, 'invalid_api_key');
    answers.set('show other', { ...OTHER, expiresAt: null });
    answers.set('show app_2', new Error('Command failed (code=1): Error: Unknown key "app_2".'));
    const untouched = async () => {
      assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
      assert.deepEqual([owners(), (await savedNow()).app, getLocalKey('app')!.secret], [{ desktop: null, app_1: null, other: null }, { scope: 'app', id, label: APP_LABEL }, APP_SECRET]);
    };
    // The gateway says once that it doesn't know the secret, and nothing after that.
    outage.set(APP_SECRET, { after: 1, fail });
    await assert.rejects(service.getGatewayEndpoint({ name: 'app' }), /doesn't know the saved "Desktop · App" key|was revoked, expired or replaced in the Gateway Console/);
    await untouched();
    outage.set(APP_SECRET, { after: 0, fail });
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed.*couldn't say which key "Desktop · App" is just now/);
    await untouched();
    for (const mode of ['sealed', 'private'] as const) await assert.rejects(service.setGatewayPrivacy(mode), /can't cover every connected app/);
    await untouched();
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed.*couldn't say which key "Desktop · App" is just now/);
    await untouched();
  });
});

test('a rejection without a reason never names the key that looks like the app\'s', async (t) => {
  const twin = [appRow({ hint: 'antseed_yyyy…yyyy' }), { ...OTHER, hint: apiKeyHint(APP_SECRET) }];
  t.after(() => { outage.clear(); });
  const rejections = {
    'no code': () => new Response(JSON.stringify({ error: { type: 'authentication_error' } }), { status: 401 }),
    'a blank code': () => keyAnswer('   '),
    'no body': () => new Response(null, { status: 401 }),
    'a body that breaks off': () => new Response(new ReadableStream({ start: (body) => { body.error(new TypeError('terminated')); } }), { status: 401 }),
  };
  for (const [name, fail] of Object.entries(rejections)) for (const id of ['other', 'app_2', null]) await t.test(`${name}, id ${id}`, async () => {
    for (const attempt of [
      () => assert.rejects(service.getGatewayEndpoint({ name: 'app' }), /couldn't say which key|was revoked, expired or replaced in the Gateway Console/),
      () => assert.rejects(service.rotateLocalKeys(), /app key could not be changed.*couldn't say which key "Desktop · App" is just now/),
      () => assert.rejects(service.setGatewayPrivacy('private'), /can't cover every connected app/),
      () => { updateGatewaySettings({ keyMode: 'shared' }); return assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed.*couldn't say which key "Desktop · App" is just now/); },
    ]) {
      connectForSwitch('app_1');
      setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
      listing = twin;
      answers.set('show other', { ...OTHER, expiresAt: null });
      answers.set('show app_2', new Error('Command failed (code=1): Error: Unknown key "app_2".'));
      outage.set(APP_SECRET, { after: 0, fail });
      await attempt();
      assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
      assert.deepEqual([owners(), (await savedNow()).app, getLocalKey('app')!.secret], [{ desktop: null, app_1: null, other: null }, { scope: 'app', id, label: APP_LABEL }, APP_SECRET]);
    }
  });
});

test('a key given a new secret while the gateway\'s keys are read never gives way to the one that looks like it', async (t) => {
  t.after(() => { beforeList = null; });
  const other = { ...OTHER, hint: apiKeyHint(APP_SECRET) };
  // The gateway takes the secret without an id, or says that it expired, and no longer knows it once the list is read.
  for (const code of [null, 'key_expired']) for (const id of ['other', 'app_2', null]) for (const keyMode of ['per-app', 'shared'] as const) await t.test(`${code ?? 'accepted'}, id ${id}, ${keyMode}`, async () => {
    connectForSwitch('app_1');
    setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
    if (code) rejected.set(APP_SECRET, code);
    listing = [appRow(), other];
    answers.set('show other', { ...other, expiresAt: null });
    answers.set('show app_2', new Error('Command failed (code=1): Error: Unknown key "app_2".'));
    beforeList = () => { listing = [appRow({ hint: 'antseed_yyyy…yyyy' }), other]; rejected.set(APP_SECRET, 'invalid_api_key'); };
    updateGatewaySettings({ keyMode });
    await assert.rejects(keyMode === 'shared' ? service.revokeUnusedAppKeys() : service.rotateLocalKeys(), /app key could not be changed/);
    assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
    assert.deepEqual([(await savedNow()).app, getLocalKey('app')!.secret], [{ scope: 'app', id, label: APP_LABEL }, APP_SECRET]);
  });
});

test('a key found by its hint counts only if the gateway then names no other one', async (t) => {
  t.after(() => { outage.clear(); });
  const attempts = {
    'Replace keys': { attempt: () => service.rotateLocalKeys(), done: () => assert.deepEqual(changed, ['rotate desktop', 'rotate other']) },
    'shared key': { attempt: () => { updateGatewaySettings({ keyMode: 'shared' }); return service.revokeUnusedAppKeys(); }, done: () => assert.deepEqual(changed, ['revoke other']) },
    'Private': { attempt: () => service.setGatewayPrivacy('private'), done: () => assert.deepEqual(owners(), { desktop: PRIVATE, app_1: null, other: PRIVATE }) },
  };
  // The first answer gives no id, and only `other` has the hint. The second gives this one.
  for (const [second, counts] of [['app_1', false], ['other', true], [undefined, true]] as const) for (const id of ['other', null]) for (const [name, { attempt, done }] of Object.entries(attempts)) await t.test(`then ${second}, id ${id}, ${name}`, async () => {
    connectForSwitch('app_1');
    setLocalKey('app', { id, label: APP_LABEL, secret: APP_SECRET });
    listing = [appRow({ hint: 'antseed_yyyy…yyyy' }), { ...OTHER, hint: apiKeyHint(APP_SECRET) }];
    answers.set('show other', { ...OTHER, expiresAt: null });
    outage.set(APP_SECRET, { after: 1, fail: () => keyAnswer(undefined, second) });
    if (counts) { await attempt(); done(); return; }
    await assert.rejects(attempt(), /app key could not be changed|can't cover every connected app/);
    assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
    assert.deepEqual([owners(), (await savedNow()).app, getLocalKey('app')!.secret], [{ desktop: null, app_1: null, other: null }, { scope: 'app', id, label: APP_LABEL }, APP_SECRET]);
  });
});

test('Replace keys reports each key it couldn\'t change with its own reason', async (t) => {
  t.after(() => { deleteLocalKey('zed'); });
  const reasons = async () => {
    const err = await service.rotateLocalKeys().then(() => assert.fail('must fail'), (err: unknown) => err) as { failures: Array<{ scope: string; reason: string }> };
    return Object.fromEntries(err.failures.map(({ scope, reason }) => [scope, reason]));
  };
  connectForSwitch('app_1');
  setLocalKey('zed', { id: 'other', label: 'Desktop · Zed', secret: 'antseed_a-key-of-zed-that-expired-zed' });
  named.set('antseed_a-key-of-zed-that-expired-zed', 'other');
  setLocalKey('app', { id: 'app_1', label: APP_LABEL, secret: 'unreadable' });
  answers.set('show other', { ...OTHER, expiresAt: '2020-01-01T00:00:00.000Z' });
  const perApp = await reasons();
  assert.match(perApp['app']!, /can't be read on this computer/);
  assert.match(perApp['zed']!, /has expired\. Give it a later expiry date/);
  // On one shared key too: the keys no longer used beside the desktop's own.
  updateGatewaySettings({ keyMode: 'shared' });
  answers.set('revoke other', new Error('database is locked'));
  answers.set('rotate desktop', new Error('disk is full'));
  const shared = await reasons();
  assert.match(shared['app']!, /can't be read on this computer/);
  assert.deepEqual([shared['zed'], shared['desktop']], ['database is locked', 'disk is full']);
  answers.clear();
});

test('an app key this computer can\'t read is let go only when the user confirms which key was revoked', async (t) => {
  const attempts = { 'Replace keys': () => service.rotateLocalKeys(), 'shared key': () => { updateGatewaySettings({ keyMode: 'shared' }); return service.revokeUnusedAppKeys(); } };
  for (const id of ['other', 'app_1']) for (const [name, attempt] of Object.entries(attempts)) await t.test(`${id}, ${name}`, async () => {
    connectForSwitch(id);
    setLocalKey('app', { id, label: APP_LABEL, secret: 'unreadable' });
    const kept = async () => {
      await assert.rejects(attempt(), /app key could not be changed.*can't be read on this computer.*Revoke it on the API keys page of the Gateway Console, then use Replace keys/);
      assert.deepEqual(changed.filter((change) => change !== 'rotate desktop'), []);
      await savedAs(id);
      await assert.rejects(service.setGatewayPrivacy('private'), /can't cover every connected app/);
    };
    await kept();
    assert.deepEqual(await service.listUnreadableRevokedKeys(), []);
    await assert.rejects(service.forgetUnreadableKey('app', id), /has changed since/);
    // Its saved id is a revoked key's now. That may be another key, so it takes the user's word.
    answers.set(`show ${id}`, { id, status: 'revoked', expiresAt: null, label: 'Desktop · Other', hint: OTHER.hint });
    await kept();
    assert.deepEqual(await service.listUnreadableRevokedKeys(), [{ scope: 'app', id, label: APP_LABEL, gatewayLabel: 'Desktop · Other', hint: OTHER.hint }]);
    // A record that gives no name is shown by its id.
    for (const unnamed of [{}, { label: ' ', hint: '' }, { label: null, hint: null }]) {
      answers.set(`show ${id}`, { id, status: 'revoked', expiresAt: null, ...unnamed });
      assert.deepEqual(await service.listUnreadableRevokedKeys(), [{ scope: 'app', id, label: APP_LABEL, gatewayLabel: id, hint: '' }]);
    }
    await assert.rejects(service.forgetUnreadableKey('app', 'app_9'));
    await savedAs(id);
    await service.forgetUnreadableKey('app', id);
    assert.equal((await savedNow()).app, undefined);
  });
  await t.test('never a key that can be read', async () => {
    connectForSwitch('app_1');
    answers.set('show app_1', { id: 'app_1', status: 'revoked', expiresAt: null });
    assert.deepEqual(await service.listUnreadableRevokedKeys(), []);
    await assert.rejects(service.forgetUnreadableKey('app', 'app_1'), /has changed since/);
    await savedAs('app_1');
  });
});

// The same on the gateway's own store and commands. The CLI is built after this app's other dependencies, so a build without it can't run these.
const cli = fileURLToPath(new URL('../../../../cli/dist/', import.meta.url));
test('on a real gateway store', { skip: !existsSync(path.join(cli, 'cli/index.js')) && 'needs a build of the CLI' }, async (t) => {
  type Key = { id: string; hint: string; status: string; expiresAt: number | null; limits: { total: number | null }; ownerRoutingPolicy: Policy | null };
  type Store = {
    createKey(input: object): { key: Key; secret: string }; rotateKey(id: string): unknown; revokeKey(id: string): unknown; listKeys(): Key[]; getKey(id: string): Key | null; updateKey(id: string, patch: object): unknown;
    findKeyBySecret(secret: string): Key | null; close(): void;
  };
  const { GatewayStore } = await import(pathToFileURL(path.join(cli, 'gateway/store.js')).href) as { GatewayStore: new (dataDir: string) => Store };
  const inStore = <T>(use: (store: Store) => T): T => {
    const store = new GatewayStore(dataDir);
    try { return use(store); } finally { store.close(); }
  };
  const run = (args: string[]) => new Promise<{ stdout: string }>((resolve, reject) => {
    execFile(process.execPath, [path.join(cli, 'cli/index.js'), ...args], { env: { ...process.env, HOME: home, NO_COLOR: '1' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`Command failed (code=${err.code}): ${stderr.trim()}`));
      else resolve({ stdout });
    });
  });
  const limits = { daily: null, weekly: null, monthly: null, total: 100 };
  const mocked = globalThis.fetch;
  realCli = run;
  // The gateway's answers to a key, as its server gives them.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const secret = (init?.headers as Record<string, string> | undefined)?.['authorization']?.replace('Bearer ', '');
    if (!secret || new URL(url).pathname !== '/v1/key') return mocked(url, init);
    const key = inStore((store) => store.findKeyBySecret(secret));
    return keyAnswer(!key ? 'invalid_api_key' : key.status !== 'active' ? 'key_revoked' : key.expiresAt !== null && key.expiresAt <= Date.now() ? 'key_expired' : undefined, key?.id);
  }) as typeof fetch;
  t.after(() => { realCli = null; globalThis.fetch = mocked; });

  /** The desktop's key, the app's, expired and with limits, and another app's that works. */
  const connect = (policy: Policy | null, savedId: (own: Key, other: Key) => string) => {
    rmSync(path.join(dataDir, 'gateway'), { recursive: true, force: true });
    updateGatewaySettings({ keyMode: 'per-app', privacy: 'anonymous' });
    const [desktop, own, other] = inStore((store) => [
      store.createKey({ label: 'Desktop', limits: {}, expiresAt: null }),
      store.createKey({ label: APP_LABEL, limits, ownerRoutingPolicy: policy, expiresAt: Date.now() - 1_000 }),
      store.createKey({ label: 'Desktop · Other', limits: {}, expiresAt: null }),
    ]) as [ReturnType<Store['createKey']>, ReturnType<Store['createKey']>, ReturnType<Store['createKey']>];
    setLocalKey('desktop', { id: desktop.key.id, label: 'Desktop', secret: desktop.secret });
    setLocalKey('app', { id: savedId(own.key, other.key), label: APP_LABEL, secret: own.secret });
    const untouched = () => {
      assert.equal(inStore((store) => store.findKeyBySecret(other.secret))?.status, 'active');
      const now = inStore((store) => store.getKey(own.key.id))!;
      assert.deepEqual([now.status, now.limits.total, now.ownerRoutingPolicy], ['active', 100, own.key.ownerRoutingPolicy]);
      assert.equal(inStore((store) => store.listKeys()).length, 3);
      assert.equal(getLocalKey('app')!.secret, own.secret);
    };
    return { desktop, own, other, untouched };
  };

  await t.test('Replace keys leaves the other app\'s key alone, and the app its limits and policy', async () => {
    const { own, untouched } = connect(PRIVATE, (_own, other) => other.id);
    await assert.rejects(service.rotateLocalKeys(), /another secret under its saved id/);
    untouched();
    await savedAs(own.key.id);
    await assert.rejects(service.rotateLocalKeys(), /has expired/);
    untouched();
  });
  await t.test('a switch to one shared key revokes the app\'s own key, never the other', async () => {
    const { own, other, untouched } = connect(null, (_own, other) => other.id);
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /another secret under its saved id/);
    untouched();
    await service.revokeUnusedAppKeys();
    inStore((store) => store.updateKey(own.key.id, { expiresAt: null }));
    assert.deepEqual([own, other].map(({ secret }) => inStore((store) => store.findKeyBySecret(secret))!.status), ['revoked', 'active']);
    assert.equal((await savedNow()).app, undefined);
  });
  await t.test('a key given a new secret in the console is not replaced by one without its limits and policy', async () => {
    const { own, untouched } = connect(PRIVATE, ({ id }) => `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`);
    inStore((store) => store.rotateKey(own.key.id));
    await assert.rejects(service.getGatewayEndpoint({ name: 'app' }), /was revoked, expired or replaced in the Gateway Console/);
    untouched();
  });
  await t.test('a switch to Private reaches the app\'s own key, never the other, and is refused once that key has a new secret', async () => {
    const { own, other } = connect(null, (_own, { id }) => id);
    const ownersNow = () => [own, other].map(({ key }) => inStore((store) => store.getKey(key.id))!.ownerRoutingPolicy);
    await service.setGatewayPrivacy('private');
    assert.deepEqual(ownersNow(), [PRIVATE, null]);
    assert.deepEqual(await savedNow(), { app: { scope: 'app', id: own.key.id, label: APP_LABEL }, privacy: 'private' });

    inStore((store) => store.rotateKey(own.key.id));
    for (const id of [own.key.id, other.key.id]) {
      setLocalKey('app', { id, label: APP_LABEL, secret: own.secret });
      await assert.rejects(service.setGatewayPrivacy('sealed'), /can't cover every connected app/);
      assert.deepEqual([...ownersNow(), getGatewaySettings().privacy], [PRIVATE, null, 'private']);
    }
  });
  await t.test('an app key that can\'t be read costs neither it nor the other app anything', async () => {
    for (const keyMode of ['per-app', 'shared'] as const) {
      const { own, other } = connect(PRIVATE, ({ id }) => id);
      setLocalKey('app', { id: other.key.id, label: APP_LABEL, secret: 'unreadable' });
      updateGatewaySettings({ keyMode });
      await assert.rejects(keyMode === 'shared' ? service.revokeUnusedAppKeys() : service.rotateLocalKeys(), /can't be read on this computer/);
      await savedAs(other.key.id);
      assert.equal(inStore((store) => store.findKeyBySecret(other.secret))?.status, 'active');
      const now = inStore((store) => store.getKey(own.key.id))!;
      assert.deepEqual([now.status, now.limits.total, now.ownerRoutingPolicy], ['active', 100, PRIVATE]);
    }
  });
  await t.test('a working key that can\'t be read stays saved, and holds Private back, though the key under its saved id is revoked', async () => {
    for (const keyMode of ['per-app', 'shared'] as const) {
      const { own, other } = connect(null, ({ id }) => id);
      inStore((store) => { store.updateKey(own.key.id, { expiresAt: null }); store.revokeKey(other.key.id); });
      setLocalKey('app', { id: other.key.id, label: APP_LABEL, secret: 'unreadable' });
      updateGatewaySettings({ keyMode });
      await assert.rejects(keyMode === 'shared' ? service.revokeUnusedAppKeys() : service.rotateLocalKeys(), /can't be read on this computer/);
      await savedAs(other.key.id);
      await assert.rejects(service.setGatewayPrivacy('private'), /can't cover every connected app/);
      assert.equal(inStore((store) => store.findKeyBySecret(own.secret))!.status, 'active');
      assert.deepEqual(await service.listUnreadableRevokedKeys(), [{ scope: 'app', id: other.key.id, label: APP_LABEL, gatewayLabel: 'Desktop · Other', hint: other.key.hint }]);
    }
  });
  await t.test('the desktop follows its own key\'s mode, not the other\'s whose id is saved with it', async () => {
    for (const [own, others, mode] of [[PRIVATE, null, 'private'], [null, PRIVATE, 'anonymous']] as const) {
      const { desktop, other } = connect(null, ({ id }) => id);
      inStore((store) => { store.updateKey(desktop.key.id, { ownerRoutingPolicy: own }); store.updateKey(other.key.id, { ownerRoutingPolicy: others }); });
      setLocalKey('desktop', { id: other.key.id, label: 'Desktop', secret: desktop.secret });
      updateGatewaySettings({ privacy: others ? 'private' : 'anonymous' });
      assert.equal((await service.getGatewayPrivacy()).privacy.mode, mode);
      assert.equal((await savedNow()).privacy, mode);
      assert.deepEqual(inStore((store) => store.getKey(other.key.id))!.ownerRoutingPolicy, others);
      assert.equal(getLocalKey('desktop')!.id, desktop.key.id);
    }
  });
  await t.test('a store that was reset gives every key saved by then a new one, whichever asks first, and keeps refusing for a key replaced in the console', async () => {
    const ask = { desktop: () => service.getGatewayEndpoint(), app: () => service.getGatewayEndpoint({ name: 'app' }) };
    for (const order of [['desktop', 'app'], ['app', 'desktop']] as const) {
      connect(PRIVATE, ({ id }) => id);
      rmSync(path.join(dataDir, 'gateway'), { recursive: true, force: true });
      const first = await ask[order[0]]();
      const lost = () => { const { localKeys } = JSON.parse(readFileSync(path.join(dataDir, 'desktop-gateway.json'), 'utf8')); return order.map((scope) => localKeys[scope].lostBefore); };
      const between = lost();
      const firstId = getLocalKey(order[0])!.id;
      // Another key is in the store by now.
      const second = await ask[order[1]]();
      // What is known of the reset is in the file, so a restart in between doesn't lose it.
      assert.deepEqual([between, lost()], [[undefined, firstId], [undefined, undefined]]);
      for (const { apiKey } of [first, second]) assert.equal(inStore((store) => store.findKeyBySecret(apiKey))?.status, 'active');
      assert.deepEqual([await ask[order[0]](), await ask[order[1]]()], [first, second]);
      // The new key is no lost one: given a new secret in the console, it is not replaced.
      const { id, secret } = getLocalKey('app')!;
      inStore((store) => store.rotateKey(id!));
      await assert.rejects(ask.app(), /was revoked, expired or replaced in the Gateway Console/);
      assert.deepEqual([getLocalKey('app')!.secret, inStore((store) => store.listKeys()).length], [secret, 2]);
    }
  });
  const gateway = path.join(dataDir, 'gateway');
  const resetStore = () => { rmSync(gateway, { recursive: true, force: true }); };
  const ask = (scope: string) => service.getGatewayEndpoint(scope === 'desktop' ? undefined : { name: scope });
  /** Every one of these has a key of its own that works, and the store no other. */
  const allRecovered = async (...scopes: string[]) => {
    const secrets = scopes.map((scope) => getLocalKey(scope)!.secret);
    for (const scope of scopes) assert.equal((await ask(scope)).apiKey, getLocalKey(scope)!.secret);
    assert.deepEqual(secrets.map((secret) => inStore((store) => store.findKeyBySecret(secret))?.status), scopes.map(() => 'active'));
    assert.equal(new Set(secrets).size, scopes.length);
    assert.equal(inStore((store) => store.listKeys()).length, scopes.length);
  };
  for (const [name, savedId] of Object.entries({
    'its own id': ({ id }: Key) => id,
    'a stale id': ({ id }: Key) => `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`,
  })) await t.test(`a key lost in a reset that the gateway has again from a backup, with a new secret, is not replaced: saved with ${name}`, async () => {
    const { own } = connect(PRIVATE, savedId);
    inStore((store) => store.updateKey(own.key.id, { expiresAt: null }));
    renameSync(gateway, `${gateway}-backup`);
    await ask('desktop');
    resetStore();
    renameSync(`${gateway}-backup`, gateway);
    inStore((store) => store.rotateKey(own.key.id));
    await assert.rejects(ask('app'), /was revoked, expired or replaced in the Gateway Console/);
    assert.equal(getLocalKey('app')!.secret, own.secret);
    assert.equal(inStore((store) => store.listKeys()).length, 3);
    const now = inStore((store) => store.getKey(own.key.id))!;
    assert.deepEqual([now.status, now.limits.total, now.ownerRoutingPolicy], ['active', 100, PRIVATE]);
  });
  await t.test('a store reset again before the app was back gives both a new key, the app first', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    await ask('desktop');
    resetStore();
    await ask('app');
    await ask('desktop');
    await allRecovered('app', 'desktop');
  });
  await t.test('a store that was reset gives every saved key a new one after an app that never had one', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    try {
      for (const scope of ['newcomer', 'desktop', 'app']) await ask(scope);
      await allRecovered('newcomer', 'desktop', 'app');
    } finally { deleteLocalKey('newcomer'); }
  });
  await t.test('a new key whose policy fails leaves every saved key to be replaced, its own too', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    updateGatewaySettings({ privacy: 'private' });
    realCli = (args) => (args.includes('policy') ? Promise.reject(new Error('the disk is full')) : run(args));
    try { await assert.rejects(ask('desktop'), /the disk is full/); } finally { realCli = run; }
    updateGatewaySettings({ privacy: 'anonymous' });
    for (const scope of ['desktop', 'app']) assert.equal(inStore((store) => store.findKeyBySecret(getLocalKey(scope)!.secret)), null);
    for (const scope of ['app', 'desktop']) await ask(scope);
    assert.deepEqual(inStore((store) => store.listKeys()).map(({ status }) => status).sort(), ['active', 'active', 'revoked']);
  });
  /** A backup with the app's key at $100 and Private, given a new secret in the console, which the app has saved with a stale id; the store is then lost. `restore` puts it back. */
  const backUp = () => {
    const { own } = connect(PRIVATE, ({ id }) => `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`);
    inStore((store) => { store.updateKey(own.key.id, { expiresAt: null }); store.rotateKey(own.key.id); });
    renameSync(gateway, `${gateway}-backup`);
    return {
      restore: () => { resetStore(); renameSync(`${gateway}-backup`, gateway); },
      untouched: () => {
        const now = inStore((store) => store.getKey(own.key.id))!;
        assert.deepEqual([now.status, now.limits.total, now.ownerRoutingPolicy, inStore((store) => store.listKeys()).length], ['active', 100, PRIVATE, 3]);
        assert.equal(getLocalKey('app')!.secret, own.secret);
      },
    };
  };
  /** Does `act` once, just before the gateway runs the next `key create`. */
  const beforeCreate = (act: () => void) => {
    realCli = (args) => {
      if (args.includes('create')) { realCli = run; act(); }
      return run(args);
    };
  };
  await t.test('a backup put back just before the app\'s new key is made gets no such key', async () => {
    const { restore, untouched } = backUp();
    await ask('desktop');
    beforeCreate(restore);
    await assert.rejects(ask('app'), /already has other keys/);
    untouched();
    await assert.rejects(ask('app'), /was revoked, expired or replaced in the Gateway Console/);
    untouched();
  });
  await t.test('a backup put back just before the first new key is made gets none, and no key counts as lost there', async () => {
    const { restore, untouched } = backUp();
    beforeCreate(restore);
    await assert.rejects(ask('desktop'), /already has other keys/);
    const { localKeys } = JSON.parse(readFileSync(path.join(dataDir, 'desktop-gateway.json'), 'utf8'));
    assert.deepEqual(['desktop', 'app'].map((scope) => localKeys[scope].lostBefore), [undefined, undefined]);
    await assert.rejects(ask('app'), /was revoked, expired or replaced in the Gateway Console/);
    untouched();
    // The desktop's own key is in the backup, and works again.
    assert.equal((await ask('desktop')).apiKey, getLocalKey('desktop')!.secret);
    untouched();
  });
  /** Gives the answer of the next command that `held` picks only once `release` is called; `reached` says the gateway has run it. `ran` lists the commands as they start, and that release. */
  const hold = (held: (args: string[]) => boolean) => {
    let [arrive, open] = [() => {}, () => {}];
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const ran: string[] = [];
    let holding = false;
    realCli = async (args) => {
      ran.push(args[args.indexOf('key') + 1]!);
      const holds = !holding && held(args);
      if (holds) holding = true;
      const answer = await run(args);
      if (holds) { arrive(); await gate; }
      return answer;
    };
    return { reached, ran, release: () => { ran.push('released'); open(); } };
  };
  const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** The `nth` `key list`: of a saved key the gateway doesn't know, the first two look for that key, the third for any key at all. */
  const nthList = (nth: number) => { let lists = 0; return (args: string[]) => args.includes('list') && ++lists === nth; };
  await t.test('the desktop and two requests of an app get their keys at once after a reset', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    const { reached, release } = hold(nthList(2));
    const desktop = ask('desktop');
    await reached;
    const apps = Promise.all([ask('app'), ask('app')]);
    await pause(500);
    release();
    const [first, second] = await apps;
    assert.deepEqual(first, second);
    await desktop;
    realCli = run;
    await allRecovered('app', 'desktop');
  });
  await t.test('the desktop looks for what was lost only once an app\'s first key is back, and finds it beside one made in the console meanwhile', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    try {
      const { reached, ran, release } = hold((args) => args.includes('create'));
      const newcomer = ask('newcomer');
      await reached;
      inStore((store) => store.createKey({ label: 'Console', limits: {}, expiresAt: null }));
      const desktop = ask('desktop');
      while (!ran.includes('list')) await pause(20);
      await pause(1_500);
      release();
      await Promise.all([newcomer, desktop]);
      assert.equal(ran.slice(0, ran.indexOf('released')).filter((command) => command === 'list').length, 1);
      realCli = run;
      await ask('app');
      for (const scope of ['newcomer', 'desktop', 'app']) assert.equal(inStore((store) => store.findKeyBySecret(getLocalKey(scope)!.secret))?.status, 'active');
      assert.equal(inStore((store) => store.listKeys()).length, 4);
    } finally { realCli = run; deleteLocalKey('newcomer'); }
  });
  await t.test('a key made in the console before any app\'s in a reset store shows no loss: the saved keys are not replaced', async () => {
    const { desktop } = connect(null, ({ id }) => id);
    resetStore();
    try {
      beforeCreate(() => { inStore((store) => store.createKey({ label: 'Console', limits: {}, expiresAt: null })); });
      await ask('newcomer');
      for (const scope of ['desktop', 'app']) await assert.rejects(ask(scope), /was revoked, expired or replaced in the Gateway Console/);
      assert.equal(getLocalKey('desktop')!.secret, desktop.secret);
      assert.equal(inStore((store) => store.listKeys()).length, 2);
    } finally { realCli = run; deleteLocalKey('newcomer'); }
  });
  await t.test('a store reset again while the desktop waits for its keys gives the desktop a new one all the same', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    try {
      await ask('newcomer');
      const { reached, release } = hold(nthList(2));
      const desktop = ask('desktop');
      await reached;
      resetStore();
      const app = ask('app');
      // The app's key comes first if nothing holds it back.
      await Promise.race([app.catch(() => undefined), pause(3_000)]);
      release();
      await Promise.all([desktop, app]);
      realCli = run;
      await ask('newcomer');
      await allRecovered('newcomer', 'desktop', 'app');
    } finally { realCli = run; deleteLocalKey('newcomer'); }
  });
  await t.test('a key list that can\'t be read while a new app gets the first key leaves no saved key behind', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    realCli = async (args) => (args.includes('list') ? { stdout: '{}' } : run(args));
    try {
      await ask('newcomer');
      // One the gateway can't list its keys for gets none.
      await assert.rejects(ask('desktop'));
      assert.equal(inStore((store) => store.listKeys()).length, 1);
      realCli = run;
      for (const scope of ['desktop', 'app']) await ask(scope);
      await allRecovered('newcomer', 'desktop', 'app');
    } finally { realCli = run; deleteLocalKey('newcomer'); }
  });
  await t.test('a new key is not used when the gateway doesn\'t say whether it is its first', async () => {
    for (const storeWasEmpty of [undefined, null, 'true', 1]) {
      const { desktop } = connect(null, ({ id }) => id);
      resetStore();
      realCli = async (args) => {
        const answer = await run(args);
        return args.includes('create') ? { stdout: JSON.stringify({ ...JSON.parse(answer.stdout), storeWasEmpty }) } : answer;
      };
      try { for (const scope of ['newcomer', 'desktop']) await assert.rejects(ask(scope), scope === 'newcomer' ? /did not say whether it had other keys/ : /was revoked, expired or replaced/); } finally { realCli = run; }
      assert.equal(getLocalKey('desktop')!.secret, desktop.secret);
      assert.equal(getLocalKey('newcomer'), null);
      assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'desktop-gateway.json'), 'utf8')).localKeys.app.lostBefore, undefined);
    }
  });
  await t.test('a CLI too old to say whether a key is its first makes none, so after an update and a restart every app gets its new key', async () => {
    connect(null, ({ id }) => id);
    resetStore();
    realCli = async (args) => {
      const unknown = args.find((arg) => ['--if-empty', '--if-empty-or-key', '--report-store-empty'].includes(arg));
      if (unknown) throw new Error(`Command failed (code=1): error: unknown option '${unknown}'`);
      const answer = await run(args);
      return args.includes('create') ? { stdout: JSON.stringify({ ...JSON.parse(answer.stdout), storeWasEmpty: undefined }) } : answer;
    };
    try {
      for (const scope of ['desktop', 'newcomer', 'newcomer']) await assert.rejects(ask(scope));
      assert.equal(inStore((store) => store.listKeys()).length, 0);
      assert.equal(getLocalKey('newcomer'), null);
      realCli = run;
      const updated = './service.js?restarted';
      const restarted = await import(updated) as typeof service;
      restarted.initGatewayService(serviceDeps);
      const scopes = [undefined, { name: 'newcomer' }, { name: 'app' }];
      const secrets: string[] = [];
      for (const scope of scopes) secrets.push((await restarted.getGatewayEndpoint(scope)).apiKey);
      assert.deepEqual(secrets.map((secret) => inStore((store) => store.findKeyBySecret(secret))?.status), ['active', 'active', 'active']);
      assert.equal(inStore((store) => store.listKeys()).length, 3);
      for (const [i, scope] of scopes.entries()) assert.equal((await restarted.getGatewayEndpoint(scope)).apiKey, secrets[i]);
    } finally { realCli = run; deleteLocalKey('newcomer'); }
  });
  await t.test('a CLI too old to say whether a key is its first still makes the first one, and none in place of a saved one', async () => {
    for (const { scope } of listLocalKeys()) deleteLocalKey(scope);
    resetStore();
    realCli = async (args) => {
      const unknown = args.find((arg) => ['--if-empty', '--if-empty-or-key', '--report-store-empty'].includes(arg));
      if (unknown) throw new Error(`Command failed (code=1): error: unknown option '${unknown}'`);
      return run(args);
    };
    try {
      const { apiKey } = await ask('desktop');
      assert.equal(inStore((store) => store.findKeyBySecret(apiKey))?.status, 'active');
      // Every app shares it, as by default.
      updateGatewaySettings({ keyMode: 'shared' });
      assert.equal((await ask('app')).apiKey, apiKey);
      resetStore();
      await assert.rejects(ask('desktop'));
      assert.deepEqual([getLocalKey('desktop')!.secret, inStore((store) => store.listKeys()).length], [apiKey, 0]);
    } finally { realCli = run; updateGatewaySettings({ keyMode: 'per-app' }); }
  });
  await t.test('of two keys asked for at once in an empty store, one is made', async () => {
    resetStore();
    const create = () => run(['--data-dir', dataDir, 'gateway', 'key', 'create', '--label', 'First', '--if-empty', '--json']);
    const results = await Promise.allSettled([create(), create()]);
    assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    assert.match(String((results.find(({ status }) => status === 'rejected') as PromiseRejectedResult).reason), /already has other keys/);
    assert.equal(inStore((store) => store.listKeys()).length, 1);
  });
  await t.test('a key saved without its id gets a new one after a reset, and none while the store has other keys', async () => {
    const { own } = connect(PRIVATE, ({ id }) => id);
    setLocalKey('app', { id: null, label: APP_LABEL, secret: own.secret });
    inStore((store) => store.rotateKey(own.key.id));
    await assert.rejects(ask('app'), /was revoked, expired or replaced in the Gateway Console/);
    assert.deepEqual([getLocalKey('app')!.secret, inStore((store) => store.listKeys()).length], [own.secret, 3]);
    resetStore();
    await ask('app');
    await ask('desktop');
    await allRecovered('app', 'desktop');
    // The other way round, the store has the desktop's new key by the time the app asks.
    const again = connect(PRIVATE, ({ id }) => id);
    setLocalKey('app', { id: null, label: APP_LABEL, secret: again.own.secret });
    resetStore();
    await ask('desktop');
    await ask('app');
    await allRecovered('app', 'desktop');
  });
  await t.test('a store that was reset gives the app a new key', async () => {
    connect(PRIVATE, ({ id }) => id);
    rmSync(path.join(dataDir, 'gateway'), { recursive: true, force: true });
    const { apiKey } = await service.getGatewayEndpoint({ name: 'app' });
    assert.equal(inStore((store) => store.findKeyBySecret(apiKey))?.status, 'active');
  });
});
