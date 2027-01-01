import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ProcessManager } from '../runtime/process-manager.js';
import type { ChatModel } from '../../shared/chat-gateway-types.js';

// The app's folders are fixed when its modules load, so the throwaway home comes first.
const home = mkdtempSync(path.join(tmpdir(), 'antseed-engine-models-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
delete process.env['ANTSEED_DESKTOP_CONNECT_DATA_DIR'];
after(() => { rmSync(home, { recursive: true, force: true }); });
const electron = `data:text/javascript,${encodeURIComponent(`
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString() };
export const app = { commandLine: { appendSwitch() {} }, setName() {}, setPath() {}, getPath: () => ${JSON.stringify(home)}, getAppPath: () => ${JSON.stringify(home)}, isPackaged: false, getVersion: () => '0.0.0', on() {} };
export const BrowserWindow = {}, net = {}, dialog = {}, shell = {}, ipcMain = {}, nativeImage = {}, clipboard = {};`)}`;
type Resolve = (specifier: string, context: object, next: (specifier: string, context: object) => object) => object;
(nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void }).registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: electron, shortCircuit: true } : next(specifier, context)),
});
mkdirSync(path.join(home, '.antseed'), { recursive: true });
writeFileSync(path.join(home, '.antseed', 'desktop-gateway.json'), JSON.stringify({
  mode: 'local', keyMode: 'shared', privacy: 'anonymous', privacyVersion: 2,
  localKeys: { desktop: { id: 'desktop', label: 'Desktop', secretEnc: Buffer.from('antseed_desktop-key').toString('base64') } },
}));

/** What happens while the gateway reads its models. */
let meanwhile = (): void => undefined;
const offer = (teeTier: string, usd: number, extra: object = {}) => ({ peerId: 'aa', inputUsdPerMillion: usd, outputUsdPerMillion: usd, cachedInputUsdPerMillion: usd, teeTier, advertisedVerifierIds: ['antseed-verifier'], ...extra });
globalThis.fetch = (async (url: string | URL | Request) => {
  if (String(url).includes('/_antseed/')) return new Response('', { status: 404 });
  if (new URL(String(url)).pathname === '/v1/key') return new Response(JSON.stringify({ data: { id: 'desktop' } }));
  if (!String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }));
  meanwhile();
  return new Response(JSON.stringify({ data: [{ id: 'example-model', type: 'text', peers: [offer('none', 1, { teeOffer: offer('private', 4) })] }] }));
}) as typeof fetch;

const { updateGatewaySettings } = await import('../gateway/settings.js');
const { initGatewayService } = await import('../gateway/service.js');
const { registerPiChatHandlers } = await import('./engine.js');
initGatewayService({ processManager: { getState: () => [{ mode: 'gateway', running: true }], runCliCommand: async () => ({ stdout: '[]' }) } as unknown as ProcessManager, appendLog: () => undefined });
const handlers = new Map<string, (event: unknown, payload?: unknown) => Promise<unknown>>();
registerPiChatHandlers({
  ipcMain: { handle: (channel: string, handler: never) => { handlers.set(channel, handler); } },
  sendToRenderer: () => undefined, configPath: path.join(home, '.antseed', 'config.json'), appendSystemLog: () => undefined,
} as unknown as Parameters<typeof registerPiChatHandlers>[0]);

test('the chat\'s model list has the prices of the mode it is marked with, also when the mode changes while it is read', async () => {
  const price = { anonymous: 1, sealed: 4, private: 4 };
  for (const [before, during] of [['anonymous', 'private'], ['private', 'anonymous'], ['private', 'private'], ['anonymous', 'anonymous']] as const) {
    updateGatewaySettings({ privacy: before });
    meanwhile = () => { updateGatewaySettings({ privacy: during }); };
    const answer = await handlers.get('chat:list-models')!({}, { force: true }) as { ok: boolean; data: ChatModel[]; privacy: keyof typeof price };
    assert.deepEqual([answer.ok, answer.privacy, answer.data.map(({ inputUsdPerMillion }) => inputUsdPerMillion)], [true, before, [price[before]]], `${before}, then ${during}`);
  }
});
