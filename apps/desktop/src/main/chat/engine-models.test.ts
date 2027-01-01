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

/** What the run's request held, and the one peer a model is listed with. */
let sent: string[] = [];
let listed: object[] | null = null;
/** What happens while the gateway reads its models. */
let meanwhile = (): void => undefined;
const offer = (teeTier: string, usd: number, extra: object = {}) => ({ peerId: 'aa', inputUsdPerMillion: usd, outputUsdPerMillion: usd, cachedInputUsdPerMillion: usd, teeTier, advertisedVerifierIds: ['antseed-verifier'], ...extra });
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).endsWith('/v1/chat/completions')) {
    const body = String(init?.body);
    if (body.includes('"stream":true')) sent.push(body);
    return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 400 });
  }
  if (String(url).includes('/_antseed/')) return new Response('', { status: 404 });
  if (new URL(String(url)).pathname === '/v1/key') return new Response(JSON.stringify({ data: { id: 'desktop' } }));
  if (!String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }));
  meanwhile();
  return new Response(JSON.stringify({ data: [{ id: 'example-model', type: 'text', peers: listed ?? [offer('none', 1, { teeOffer: offer('private', 4) })] }] }));
}) as typeof fetch;

const { updateGatewaySettings } = await import('../gateway/settings.js');
const { initGatewayService } = await import('../gateway/service.js');
const { registerPiChatHandlers } = await import('./engine.js');
initGatewayService({ processManager: { getState: () => [{ mode: 'gateway', running: true }], runCliCommand: async () => ({ stdout: '[]' }) } as unknown as ProcessManager, appendLog: () => undefined });
const handlers = new Map<string, (event: unknown, ...payload: unknown[]) => Promise<unknown>>();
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

test('a Private run keeps its image when the mode moves on to Sealed before its model is read, where only the Private offer takes one', async () => {
  const text = { supported_protocols: ['openai-chat-completions'], capabilities: { inputs: ['text'], toolUse: true } };
  const images = { ...text, capabilities: { inputs: ['text', 'image'], toolUse: true } };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const attachments = [{ id: 'f1', name: 'cat.png', mimeType: 'image/png', size: 70, kind: 'image', status: 'ready', image: { type: 'image', data: png, mimeType: 'image/png' } }];
  const run = async (model: string, peers: object[], before: 'private' | 'sealed' = 'private'): Promise<boolean> => {
    listed = peers;
    sent = [];
    meanwhile = () => undefined;
    updateGatewaySettings({ privacy: before });
    await handlers.get('chat:list-models')!({}, { force: true });
    const { data } = await handlers.get('chat:ai-create-conversation')!({}, model) as { data: { id: string } };
    updateGatewaySettings({ privacy: before });
    meanwhile = () => { updateGatewaySettings({ privacy: 'sealed' }); };
    await handlers.get('chat:ai-send-stream')!({}, data.id, 'What is this?', model, attachments, undefined, { requirePrivacy: before });
    assert.equal(sent.length, 1, 'one request went out');
    return sent[0]!.includes(png);
  };
  try {
    const both = [offer('sealed', 1, { ...text, teeOffer: offer('private', 4, images) })];
    for (const model of ['example-model', `${'aa'.repeat(20)}@example-model`]) {
      const peers = both.map((peer) => ({ ...peer, peerId: 'aa'.repeat(20), teeOffer: { ...(peer as { teeOffer?: object }).teeOffer, peerId: 'aa'.repeat(20) } }));
      assert.equal(await run(model, peers), true, model);
      // A Sealed run goes to the cheaper offer, which takes none.
      assert.equal(await run(model, peers, 'sealed'), false, model);
    }
    // No Private offer listed, as once its verdict went stale: what the list does show counts.
    assert.equal(await run('example-model', [offer('sealed', 1, images)]), true);
  } finally {
    listed = null;
  }
});
