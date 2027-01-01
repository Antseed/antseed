import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  const waiting: Array<{ headers: http.IncomingHttpHeaders; model: string; text: string; answer: (status: number, say?: object) => void }> = [];
  /** How requests are answered at once, where the library sends a refused one again. */
  let always: number | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(text) as { model: string; stream?: boolean };
      const answer = (status: number, say: object = { content: 'Answer' }) => {
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'permission_error', code: 'tee_policy_blocked', teeLevel: 'sealed', blockedReason: 'no_tee_attestation', availableTier: 'none', upstreams: [], message: 'No Sealed seller, so nothing was sent.' } }));
          return;
        }
        const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`${chunk({ role: 'assistant', ...say }, null)}${chunk({}, 'tool_calls' in say ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
      };
      // A title request streams nothing, and isn't what is tested.
      if (!body.stream) answer(502);
      else if (always !== null) answer(always);
      else waiting.push({ headers: req.headers, model: body.model, text, answer });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    next: async () => {
      await vi.waitFor(() => { if (waiting.length === 0) throw new Error('no request yet'); }, { timeout: 5000 });
      return waiting.shift()!;
    },
    waiting: () => waiting.length,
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
  /** Off: the window is not there yet to hear what the run says. */
  const events = { heard: true };
  const emit = (channel: string, data: unknown) => { if (events.heard) handlers.get(channel)?.(data); };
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
    requestToolApproval: async () => 'allow_once',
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
    // As the engine stops a run.
    chatAiAbort: async (id: string) => {
      const stopped = active.get(id);
      stopped.aborted = true;
      stopped.session.abortCompaction();
      await stopped.session.abort();
      clear(stopped);
    },
    chatListModels: async () => ({ ok: true, data: listed.now }),
    onChatAiStreamStart: on('chat:ai-stream-start'), onChatAiReplyMeta: on('chat:ai-reply-meta'),
    onChatAiStreamBlockStart: on('chat:ai-stream-block-start'), onChatAiStreamDelta: on('chat:ai-stream-delta'), onChatAiStreamBlockStop: on('chat:ai-stream-block-stop'),
    onChatAiDone: on('chat:ai-done'), onChatAiStreamDone: on('chat:ai-stream-done'), onChatAiStreamError: on('chat:ai-stream-error'),
  };
  const uiState = createInitialUiState();
  uiState.chatModels = listed.now as never;
  uiState.creditsBalanceKnown = true;
  uiState.creditsTotalOwnedUsdc = '5';
  return { run, events, uiState, api: initChatModule({ bridge: bridge as never, uiState, appendSystemLog: () => undefined }) };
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

describe('keeping a chat that a Private run of several turns is in', () => {
  const callTool = (name: string, tool = 'ls', args: object = {}) => ({ content: `${name} turn`, tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] });

  /** `opened`: when the user opens the chat. The run is asked for with no options, as from Telegram. */
  async function runOf(opened: 'before the run' | 'during it' | 'in a window started during it') {
    const server = await gateway();
    const workspace = path.join(home, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const store = new PiConversationStore();
    const { id } = await store.create('open-model', workspace);
    const { api, uiState, run, events } = app(server.origin, store, { now: [open] });
    privacyResource.setData(privacy('private') as never);
    if (opened === 'before the run') await api.openConversation(id);
    events.heard = opened !== 'in a window started during it';
    const answered = run(id, 'private question', 'open-model');
    (await server.next()).answer(200, callTool('first'));
    const second = await server.next();
    if (opened !== 'before the run') await api.openConversation(id);
    events.heard = true;
    const keep = () => {
      privacyResource.setData(privacy('sealed') as never);
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: id });
    };
    const finish = async () => {
      second.answer(200, callTool('second'));
      (await server.next()).answer(200, { content: 'LATER-PRIVATE-SECRET' });
      expect(await answered).toEqual({ ok: true });
      await vi.waitFor(() => expect(JSON.stringify(uiState.chatMessages)).toContain('LATER-PRIVATE-SECRET'));
    };
    const goesOut = async () => {
      api.sendMessage('next');
      const request = await server.next();
      expect(request.text).toContain('LATER-PRIVATE-SECRET');
      request.answer(200);
      await vi.waitFor(() => expect(uiState.chatSending).toBe(false));
      await tick(20);
    };
    return { server, api, uiState, keep, finish, goesOut };
  }

  for (const opened of ['during it', 'in a window started during it'] as const) {
    it(`asks again for the turns written after the yes (opened ${opened})`, async () => {
      const { server, api, uiState, keep, finish, goesOut } = await runOf(opened);
      try {
        expect(JSON.stringify(uiState.chatMessages)).toContain('first turn');
        keep();
        await finish();
        api.sendMessage('next');
        await vi.waitFor(() => expect(uiState.chatError ?? server.waiting()).toMatch(/sent in Private/));
        await tick(50);
        expect(server.waiting()).toBe(0);
        // Now they are on screen: a new yes covers the whole run, in the window and in the main process.
        keep();
        await goesOut();
      } finally {
        server.close();
      }
    }, 20_000);
  }

  it('covers every turn of a run the window showed live, once it is over', async () => {
    const { server, keep, finish, goesOut } = await runOf('before the run');
    try {
      await finish();
      keep();
      await goesOut();
    } finally {
      server.close();
    }
  }, 20_000);

  it('covers a run stopped while a tool ran, with the empty turn that is saved after it', async () => {
    const server = await gateway();
    try {
      const workspace = path.join(home, 'workspace');
      mkdirSync(workspace, { recursive: true });
      const store = new PiConversationStore();
      const { id } = await store.create('open-model', workspace);
      const { api, uiState } = app(server.origin, store, { now: [open] });
      privacyResource.setData(privacy('private') as never);
      await api.openConversation(id);
      api.sendMessage('private question');
      const started = path.join(home, 'tool-started');
      (await server.next()).answer(200, callTool('first', 'bash', { command: `touch '${started}'; sleep 15` }));
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
      await api.abortChat();
      await vi.waitFor(async () => expect((await store.get(id))!.messages.filter(({ role }) => role === 'assistant')).toHaveLength(2));

      privacyResource.setData(privacy('sealed') as never);
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: id });
      api.sendMessage('next');
      const request = await server.next();
      expect(request.text).toContain('first turn');
      request.answer(200);
      await vi.waitFor(() => expect(uiState.chatSending).toBe(false));
      await tick(20);
    } finally {
      server.close();
    }
  }, 20_000);
});
