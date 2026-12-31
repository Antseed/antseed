import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { ChatStreamStopReason, OutgoingPrivacy } from '../../shared/chat-gateway-types.js';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import type { PreparedChatAttachment } from './attachments/prepare.js';
import type { ActiveRun } from './engine-types.js';

// The runner's own session files, under a home of their own: the chat folder follows the home
// directory and is read on import. Its web tool names Electron, which plain Node doesn't have.
const home = mkdtempSync(path.join(tmpdir(), 'antseed-streaming-run-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
assert.equal(homedir(), home);
after(() => rmSync(home, { recursive: true, force: true }));
const electron = `data:text/javascript,${encodeURIComponent('export const app = {}; export class BrowserWindow {}')}`;
register(`data:text/javascript,${encodeURIComponent(`export const resolve = (specifier, context, next) => specifier === 'electron'
  ? { url: ${JSON.stringify(electron)}, shortCircuit: true } : next(specifier, context);`)}`);
const { createStreamingRunner } = await import('./streaming-run.js');
const { PiConversationStore } = await import('./conversation-store.js');

type Sent = Array<{ role: string; content: unknown }>;

/** A gateway that refuses what it is told to, answers the rest, and keeps every request body it got. */
async function gateway() {
  const bodies: Array<{ stream?: boolean; messages?: Sent }> = [];
  let refusal: number | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as (typeof bodies)[number]);
      if (refusal !== null) {
        res.writeHead(refusal, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: {
          type: 'permission_error', code: 'tee_policy_blocked', teeLevel: 'private', blockedReason: 'no_tee_attestation', availableTier: 'none', upstreams: [], message: 'No Private seller, so nothing was sent.',
        } }));
        return;
      }
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'model-a', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-antseed-peer-id': 'a'.repeat(40) });
      res.end(`${chunk({ role: 'assistant', content: 'Answer' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    refuseWith: (status: number | null) => { refusal = status; },
    /** The user turns of the latest chat request (a title request streams nothing). */
    lastUserTurns: () => (bodies.filter((body) => body.stream === true).at(-1)?.messages ?? [])
      .filter((message) => message.role === 'user').map((message) => JSON.stringify(message.content)),
    all: () => JSON.stringify(bodies),
    forget: () => { bodies.length = 0; },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

async function chat(origin: string) {
  let mode: GatewayPrivacyMode = 'anonymous';
  const workspace = path.join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  let store = new PiConversationStore();
  const conversation = await store.create('model-a', workspace);
  const errors: ChatStreamStopReason[] = [];
  const active = new Map<string, ActiveRun>();
  const clear = (run: ActiveRun | null): void => {
    if (!run) return;
    run.unsubscribe();
    run.session.dispose();
    active.delete(run.conversationId);
  };
  const runner = () => createStreamingRunner({
    store, activeRunsByConversation: active, configPath: path.join(home, 'config.json'), sellerName: () => null,
    privacy: { whenSettled: async () => {}, mode: () => mode },
    sendToRenderer: () => {}, appendSystemLog: () => {},
    getEndpoint: async () => ({ origin, apiKey: 'test-key', mode: 'local' }) as never,
    resolveModel: async () => ({ model: null, offers: [], preferredPeerId: null }),
    requestToolApproval: async () => 'deny',
    emitChatStreamError: (payload) => { errors.push(payload.stopReason); },
    clearActiveRun: clear, abortAndClearActiveRun: async (run) => clear(run),
  });
  return {
    errors,
    send: (text: string, under: GatewayPrivacyMode, attachments?: PreparedChatAttachment[]) => {
      mode = under;
      const options: OutgoingPrivacy = { requirePrivacy: under };
      return runner()(conversation.id, text, undefined, attachments, undefined, options);
    },
    /** As after a restart: only what is on disk. */
    reopen: () => { store = new PiConversationStore(); },
    saved: async () => (await store.get(conversation.id))?.messages.filter((message) => message.role === 'user').map((message) => JSON.stringify(message.content)) ?? [],
  };
}

const SECRET = 'my private question';
const FILE_TEXT = 'text of my private file';
const file = { id: 'file-1', name: 'notes.txt', kind: 'text', mimeType: 'text/plain', size: 23, status: 'ready', text: FILE_TEXT } as unknown as PreparedChatAttachment;

// An automatic route is refused with 502, which the agent library would retry, and a pinned one with 403.
for (const status of [502, 403]) {
  for (const [place, startsChat, reopened] of [['the first message', true, false], ['a later message', false, false], ['a later message, reopened from disk', false, true]] as const) {
    test(`a prompt refused unsent in Private (${status}, ${place}) is in no later request in another mode`, async (t) => {
      const server = await gateway();
      t.after(server.close);
      const conversation = await chat(server.origin);
      if (!startsChat) assert.equal((await conversation.send('hello', 'anonymous')).ok, true);

      server.refuseWith(status);
      const refused = await conversation.send(SECRET, 'private', [file]);
      assert.equal(refused.stopReason?.errorCode, 'tee_policy_blocked');
      assert.deepEqual(conversation.errors.map((reason) => reason.errorCode), ['tee_policy_blocked']);
      if (reopened) conversation.reopen();

      server.refuseWith(null);
      server.forget();
      assert.equal((await conversation.send('something else', 'anonymous')).ok, true);
      for (const text of [SECRET, FILE_TEXT]) assert.ok(!server.all().includes(text), `"${text}" went out`);
      const turns = server.lastUserTurns();
      assert.equal(turns.length, startsChat ? 1 : 2);
      assert.match(turns.at(-1)!, /something else/);
      assert.ok(!(await conversation.saved()).join().includes(SECRET));
    });
  }

  test(`trying a prompt refused unsent (${status}) again sends it once`, async (t) => {
    const server = await gateway();
    t.after(server.close);
    const conversation = await chat(server.origin);
    assert.equal((await conversation.send('hello', 'anonymous')).ok, true);
    server.refuseWith(status);
    // Refused twice before a seller turns up.
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await conversation.send(SECRET, 'private', [file])).ok, false);

    server.refuseWith(null);
    assert.equal((await conversation.send(SECRET, 'private', [file])).ok, true);
    const turns = server.lastUserTurns();
    assert.equal(turns.length, 2);
    assert.equal(turns.filter((turn) => turn.includes(SECRET) && turn.includes(FILE_TEXT)).length, 1);
    assert.equal((await conversation.saved()).filter((turn) => turn.includes(SECRET)).length, 1);
  });
}
