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
// Outside the app there is no keychain: secrets are saved as they are, and no wallet is made.
const electron = `data:text/javascript,${encodeURIComponent(`
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString() };
export const app = { commandLine: { appendSwitch() {} }, setName() {}, setPath() {}, getPath: () => ${JSON.stringify(home)}, isPackaged: false, getVersion: () => '0.0.0', on() {} };
export const BrowserWindow = {}, net = {};`)}`;
type Resolve = (specifier: string, context: object, next: (specifier: string, context: object) => object) => object;
(nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void }).registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: electron, shortCircuit: true } : next(specifier, context)),
});
// Nothing here reaches a real gateway or buyer: the gateway answers, the buyer doesn't say whose it is.
globalThis.fetch = (async (url: string | URL | Request) => (String(url).includes('/_antseed/')
  ? new Response('', { status: 404 })
  : new Response('{}', { status: 200 }))) as typeof fetch;

const dataDir = path.join(home, '.antseed');
mkdirSync(dataDir, { recursive: true });
const saved = (id: string) => ({ id, label: id, secretEnc: Buffer.from(`secret-${id}`).toString('base64') });
writeFileSync(path.join(dataDir, 'desktop-gateway.json'), JSON.stringify({ mode: 'local', keyMode: 'per-app', privacy: 'anonymous', privacyVersion: 2, localKeys: { desktop: saved('desktop'), app: saved('app') } }));

type Policy = { requireTee?: boolean; teeLevel?: string; maxInputUsdPerMillion?: number };
let keys: Record<string, { admin: Policy; owner: Policy | null }>;
const rank = (policy: Policy | null) => ['none', 'sealed', 'private'].indexOf(policy?.teeLevel ?? (policy?.requireTee ? 'sealed' : 'none'));
const cap = (policy: Policy | null) => policy?.maxInputUsdPerMillion ?? Infinity;

/** The gateway's `key policy` commands: an owner layer that asks for less than the admins' is refused unless accepted. */
async function runCliCommand(args: string[]): Promise<{ stdout: string }> {
  const [, , , action, id] = args.slice(args.indexOf('gateway'));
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
const { getGatewaySettings, updateGatewaySettings } = await import('./settings.js');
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
