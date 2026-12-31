import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../core/state';
import { privacyResource } from '../app/vpr-resources';
import { initChatModule } from './controller';

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {} }));

// The main process keeps chats under the home directory, which it reads on import: one of the test's own.
const home = mkdtempSync(path.join(tmpdir(), 'antseed-controller-runner-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
if (homedir() !== home) throw new Error('The test must not use the real home directory.');
afterAll(() => rmSync(home, { recursive: true, force: true }));
const { createStreamingRunner } = await import('../../../main/chat/streaming-run');
const { PiConversationStore } = await import('../../../main/chat/conversation-store');

const PIN = 'a'.repeat(40);
const B = 'b'.repeat(40);
const pinned = `${PIN}@closed-model`;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const model = (id: string, extra: object = {}) => ({ id, label: id, type: 'text', protocol: 'openai-chat-completions', supportsImages: false, sellers: 1, free: false, minImageUsd: null, freeSellerId: null, freeForStakers: false, tee: true, toolUse: true, reasoning: false, inputUsdPerMillion: null, outputUsdPerMillion: null, ...extra });
const open = model('open-model', { teeTier: 'private', teeHasPrivate: true });
const sold = (sellerIds: string[]) => model('closed-model', { teeTier: 'sealed', teeHasSealed: true, sellers: sellerIds.length, sellerIds });
const privacy = (mode: 'sealed' | 'private') => ({ mode, editable: true, requiredAbove: false });

/** Holds each chat request until told how to answer it. */
async function gateway() {
  const waiting: Array<{ headers: http.IncomingHttpHeaders; model: string; answer: (status: number) => void }> = [];
  /** How requests are answered at once, where the library sends a refused one again. */
  let always: number | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string; stream?: boolean };
      const answer = (status: number) => {
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'permission_error', code: 'tee_policy_blocked', teeLevel: 'sealed', blockedReason: 'no_tee_attestation', availableTier: 'none', upstreams: [], message: 'No Sealed seller, so nothing was sent.' } }));
          return;
        }
        const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`${chunk({ role: 'assistant', content: 'Answer' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
      };
      // A title request streams nothing, and isn't what is tested.
      if (!body.stream) answer(502);
      else if (always !== null) answer(always);
      else waiting.push({ headers: req.headers, model: body.model, answer });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    next: async () => {
      await vi.waitFor(() => { if (waiting.length === 0) throw new Error('no request yet'); }, { timeout: 5000 });
      return waiting.shift()!;
    },
    always: (status: number | null) => { always = status; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

/** The window over the real runner and session files, joined as IPC joins them. `store` is what a restart would find. */
function app(origin: string, store: InstanceType<typeof PiConversationStore>, listed: { now: unknown[] }) {
  vi.stubGlobal('document', { querySelector: () => null });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => undefined }, setTimeout, setInterval, clearInterval });
  const handlers = new Map<string, (data: unknown) => void>();
  const emit = (channel: string, data: unknown) => handlers.get(channel)?.(data);
  const active = new Map();
  const clear = (run: { conversationId: string; unsubscribe: () => void; session: { dispose: () => void } } | null) => {
    if (!run) return;
    run.unsubscribe();
    run.session.dispose();
    active.delete(run.conversationId);
  };
  const run = createStreamingRunner({
    store, activeRunsByConversation: active, configPath: path.join(home, 'config.json'), sellerName: () => null,
    privacy: { whenSettled: async () => {}, mode: () => privacyResource.getSnapshot().data?.mode ?? null },
    sendToRenderer: emit, appendSystemLog: () => {},
    getEndpoint: async () => ({ origin, apiKey: 'test-key', mode: 'local' }) as never,
    resolveModel: async () => ({ model: null, offers: [], preferredPeerId: null }),
    requestToolApproval: async () => 'deny',
    emitChatStreamError: (payload) => emit('chat:ai-stream-error', payload),
    clearActiveRun: clear as never, abortAndClearActiveRun: (async (run: never) => clear(run)) as never,
  });
  const on = (channel: string) => (handler: (data: unknown) => void) => { handlers.set(channel, handler); };
  const bridge = {
    chatAiListConversations: async () => ({ ok: true, data: await store.list() }),
    chatAiGetConversation: async (id: string) => ({ ok: true, data: await store.get(id) }),
    chatAiSetModel: async (id: string, service: string) => { await store.setModel(id, service); return { ok: true }; },
    chatPrepareAttachments: async () => ({ ok: true, data: [] }),
    chatAiSendStream: run,
    chatListModels: async () => ({ ok: true, data: listed.now }),
    onChatAiDone: on('chat:ai-done'), onChatAiStreamDone: on('chat:ai-stream-done'), onChatAiStreamError: on('chat:ai-stream-error'),
  };
  const uiState = createInitialUiState();
  uiState.chatModels = listed.now as never;
  uiState.creditsBalanceKnown = true;
  uiState.creditsTotalOwnedUsdc = '5';
  return { uiState, api: initChatModule({ bridge: bridge as never, uiState, appendSystemLog: () => undefined }) };
}

describe('a pinned seller that comes back while a message is out', () => {
  // An automatic route is refused with 502, which the agent library would retry, and a pinned one with 403.
  for (const [status, turn] of [[502, 'first'], [403, 'first'], [502, 'later'], [403, 'later'], [200, 'later']] as const) {
    it(`is the chat's again on disk, on screen and in the next request (${status}, ${turn} turn)`, async () => {
      const server = await gateway();
      try {
        const workspace = path.join(home, 'workspace');
        mkdirSync(workspace, { recursive: true });
        const store = new PiConversationStore();
        const { id } = await store.create(pinned, workspace);
        const listed = { now: [open] as unknown[] };
        const { api, uiState } = app(server.origin, store, listed);
        privacyResource.setData(privacy('private') as never);
        await api.refreshChatConversations();
        await api.openConversation(id);
        await api.privacySwitchLanded('private');
        listed.now = [sold([B]), open];
        privacyResource.setData(privacy('sealed') as never);
        await api.privacySwitchLanded('sealed');
        expect(uiState.chatSelectedModelId).toBe('closed-model');
        if (turn === 'later') {
          api.sendMessage('one');
          (await server.next()).answer(200);
          await vi.waitFor(() => expect(uiState.chatSending).toBe(false));
          await tick(50);
        }

        api.sendMessage('two');
        const out = await server.next();
        listed.now = [sold([B, PIN]), open];
        await api.refreshChatModels({ force: true });
        if (status !== 200) server.always(status);
        out.answer(status);
        await vi.waitFor(() => expect(uiState.chatSending).toBe(false), { timeout: 5000 });
        await vi.waitFor(() => expect(uiState.chatSelectedModelId).toBe(pinned));
        await tick(50);

        server.always(null);
        // As after a restart: only what is on disk.
        const reopened = app(server.origin, new PiConversationStore(), listed);
        await reopened.api.refreshChatConversations();
        await reopened.api.openConversation(id);
        await reopened.api.refreshChatModels({ force: true });
        expect((await new PiConversationStore().get(id))?.service).toBe(pinned);
        expect(reopened.uiState.chatSelectedModelId).toBe(pinned);
        reopened.api.sendMessage('three');
        const request = await server.next();
        expect(`${request.model} ${JSON.stringify(request.headers)}`).toContain(PIN);
        request.answer(200);
        await vi.waitFor(() => expect(reopened.uiState.chatSending).toBe(false));
        await tick(20);
      } finally {
        server.close();
      }
    }, 20_000);
  }
});
