import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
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
type Resolve = (specifier: string, context: object, next: (specifier: string, context: object) => object) => object;
(nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void }).registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: electron, shortCircuit: true } : next(specifier, context)),
});
// Nothing here reaches a real gateway or buyer: the gateway takes any key but the `dead` ones, the buyer doesn't say whose it is.
const dead = new Set<string>();
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => (String(url).includes('/_antseed/')
  ? new Response('', { status: 404 })
  : new Response('{}', { status: dead.has(String((init?.headers as Record<string, string> | undefined)?.['authorization']).replace('Bearer ', '')) ? 401 : 200 }))) as typeof fetch;

const dataDir = path.join(home, '.antseed');
mkdirSync(dataDir, { recursive: true });
const saved = (id: string) => ({ id, label: id, secretEnc: Buffer.from(`secret-${id}`).toString('base64') });
writeFileSync(path.join(dataDir, 'desktop-gateway.json'), JSON.stringify({ mode: 'local', keyMode: 'per-app', privacy: 'anonymous', privacyVersion: 2, localKeys: { desktop: saved('desktop'), app: saved('app') } }));

type Policy = { requireTee?: boolean; teeLevel?: string; maxInputUsdPerMillion?: number };
let keys: Record<string, { admin: Policy; owner: Policy | null }>;
const rank = (policy: Policy | null) => ['none', 'sealed', 'private'].indexOf(policy?.teeLevel ?? (policy?.requireTee ? 'sealed' : 'none'));
const cap = (policy: Policy | null) => policy?.maxInputUsdPerMillion ?? Infinity;

/** What `key list` answers, and the keys given a new secret or revoked. */
let listing: Array<{ id: string; label: string; hint: string; status?: string }> | Error = [];
let changed: string[] = [];

/** The gateway's `key policy` commands: an owner layer that asks for less than the admins' is refused unless accepted. */
async function runCliCommand(args: string[]): Promise<{ stdout: string }> {
  const [, , command, action, id] = args.slice(args.indexOf('gateway'));
  if (command === 'list') {
    if (listing instanceof Error) throw listing;
    return { stdout: JSON.stringify(listing) };
  }
  if (command === 'show') return { stdout: JSON.stringify({ status: 'active' }) };
  if (command === 'rotate' || command === 'revoke') {
    changed.push(`${command} ${action}`);
    return { stdout: command === 'rotate' ? JSON.stringify({ id: action, apiKey: `new-secret-${action}` }) : '' };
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
const { getGatewaySettings, getLocalKey, listLocalKeys, setLocalKey, updateGatewaySettings } = await import('./settings.js');
const { apiKeyHint } = await import('@antseed/node/gateway-process');
service.initGatewayService({
  processManager: { getState: () => [{ mode: 'gateway', running: true }], runCliCommand } as unknown as ProcessManager,
  appendLog: () => undefined,
});
const SEALED = { requireTee: true, teeLevel: 'sealed' };
const PRIVATE = { requireTee: true, teeLevel: 'private' };

beforeEach(() => { updateGatewaySettings({ privacy: 'anonymous' }); });
after(() => { rmSync(home, { recursive: true, force: true }); });

test('a switch to Sealed goes through beside an app its admins hold at Private, which stays Private', async () => {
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
    dead.clear();
    keys = { desktop: { admin: {}, owner: null }, app_1: { admin: {}, owner: null } };
  };

  // The lookup fails, finds two keys that fit, or none: the app may still use the key under its old policy.
  for (const answer of [new Error('database is locked'), [entry('app_1'), entry('app_2')], []]) {
    reset();
    listing = answer;
    await assert.rejects(service.rotateLocalKeys(), /app key could not be changed and still works/);
    assert.deepEqual(appKey(), { scope: 'app', id: null, label });
    assert.equal(getLocalKey('app')!.secret, secret);
    assert.deepEqual(changed, ['rotate desktop']);
    await assert.rejects(service.setGatewayPrivacy('sealed'), /can't cover every connected app/);
    assert.deepEqual([getGatewaySettings().privacy, keys['desktop']!.owner], ['anonymous', null]);
    // Back on one shared key it is not dropped unrevoked either.
    updateGatewaySettings({ keyMode: 'shared' });
    await assert.rejects(service.revokeUnusedAppKeys(), /app key could not be changed and still works/);
    updateGatewaySettings({ keyMode: 'per-app' });
    assert.ok(appKey());
  }

  // Found by its secret, it gets a new one, and a stricter mode reaches it.
  reset();
  listing = [entry('app_1'), entry('other', { hint: 'antseed_zzzz…zzzz' })];
  await service.rotateLocalKeys();
  assert.deepEqual(changed, ['rotate desktop', 'rotate app_1']);
  assert.deepEqual(getLocalKey('app'), { id: 'app_1', label, secret: 'new-secret-app_1' });
  await service.setGatewayPrivacy('sealed');
  assert.deepEqual(keys['app_1']!.owner, SEALED);
  updateGatewaySettings({ privacy: 'anonymous' });

  // Revoked in the console, it works nowhere: forgotten, and the mode is free to change.
  reset();
  listing = [];
  dead.add(secret);
  await service.rotateLocalKeys();
  assert.equal(appKey(), undefined);
  await service.setGatewayPrivacy('sealed');
  assert.equal(getGatewaySettings().privacy, 'sealed');
});

test('an app key with no id and a secret this computer can\'t read is kept, whatever the gateway lists', async () => {
  const label = 'Desktop · App';
  const row = { id: 'app_1', label, hint: 'antseed_abcd…wxyz', status: 'active' };
  let reopened = 0;
  /** The keys and mode a restarted app reads from its settings file. */
  const savedNow = async () => {
    reopened += 1;
    const fresh = await import(`./settings.js?reopened=${reopened}`) as typeof import('./settings.js');
    return { app: fresh.listLocalKeys().find(({ scope }) => scope === 'app'), privacy: fresh.getGatewaySettings().privacy };
  };
  dead.clear();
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
