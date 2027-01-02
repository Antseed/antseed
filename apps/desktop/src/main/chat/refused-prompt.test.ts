import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as nodeModule from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { GatewayPrivacyMode } from '../../shared/gateway-types.js';
import type { ActiveRun } from './engine-types.js';
import type { ChatModel } from './gateway-model.js';

// The chat's folders are fixed when their module loads, so the throwaway home comes first.
const home = mkdtempSync(path.join(tmpdir(), 'antseed-refused-prompt-'));
process.env['HOME'] = home;
process.env['USERPROFILE'] = home;
// Outside the app `electron` is only the path of its binary; the web tools it is loaded for are not used here.
type Resolve = (specifier: string, context: object, next: (specifier: string, context: object) => object) => object;
(nodeModule as unknown as { registerHooks: (hooks: { resolve: Resolve }) => void }).registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron'
    ? { url: 'data:text/javascript,export const app = {}, BrowserWindow = {};', shortCircuit: true }
    : next(specifier, context)),
});
const { createStreamingRunner } = await import('./streaming-run.js');
const { PiConversationStore } = await import('./conversation-store.js');

type WireMessage = { role: string; content: unknown };
type Answer = (response: ServerResponse, body: { messages: WireMessage[] }) => void;

const MODEL = 'example-model';
/** The id each reply was shown under, in order. */
let shownReplies: string[] = [];
let bodies: Array<{ model: string; messages: WireMessage[] }> = [];
let answer: Answer;
let origin = '';
const server = createServer((request: IncomingMessage, response: ServerResponse) => {
  let raw = '';
  request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
  request.on('end', () => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw) as (typeof bodies)[number] & { stream?: boolean };
    // The title a first reply gets is asked for apart, and not streamed.
    if (!body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'A title' } }] }));
      return;
    }
    bodies.push(body);
    answer(response, body);
  });
});

/** As the gateway refuses a request that left for no seller. */
const refuseWith = (status: number): Answer => (response) => {
  response.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end(JSON.stringify({
    error: { type: 'tee_policy_blocked', code: 'tee_policy_blocked', message: 'No seller meets Private (TEE).', teeLevel: 'private', blockedReason: 'private_hardware_required', availableTier: 'sealed', upstreams: [], promptSent: false },
  }));
};
const refuse = refuseWith(502);
/** As the buyer answers while its first look for sellers is still running, `error` saying what it knows of the prompt. */
const discovering = (error: object, headers: Record<string, string> = {}): Answer => (response) => {
  response.writeHead(503, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({
    error: { type: 'api_error', code: 'discovery_in_progress', message: 'The buyer started 3 s ago and is still discovering sellers.', param: 'model', ...error },
  }));
};
const reply = (text: string, promptTokens = 5): Answer => (response) => {
  const chunk = { id: 'reply', object: 'chat.completion.chunk', created: 1, model: MODEL };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: 2, total_tokens: promptTokens + 2 } })}\n\n`);
  response.end('data: [DONE]\n\n');
};

/** A turn that calls a tool, so the run goes on with another. */
const callTool = (text: string): Answer => (response) => {
  const chunk = { id: 'reply', object: 'chat.completion.chunk', created: 1, model: MODEL };
  const tool_calls = [{ index: 0, id: `call-${text.replace(/\W/g, '-')}`, type: 'function', function: { name: 'ls', arguments: '{}' } }];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: text, tool_calls }, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
};

/** The words of the chat itself in a request, without the system prompt. */
const wireTexts = (body: { messages: WireMessage[] }): string[] => body.messages
  .filter((message) => message.role === 'user' || message.role === 'assistant')
  .map(({ content }) => (typeof content === 'string' ? content : (content as Array<{ text?: string }>).map((part) => part.text ?? '').join('')));

let mode: GatewayPrivacyMode = 'private';
let store: InstanceType<typeof PiConversationStore>;
let send: ReturnType<typeof createStreamingRunner>;
let listed: ChatModel | null = null;
let runs: Map<string, ActiveRun>;
let lastSession: ActiveRun['session'] | null = null;

/** The app opened again: everything is read back from disk. */
function restart(): void {
  store = new PiConversationStore();
  runs = new Map();
  send = createStreamingRunner({
    sellerName: () => null,
    privacy: { whenSettled: async () => undefined, mode: () => mode },
    store,
    activeRunsByConversation: runs,
    configPath: path.join(home, 'config.json'),
    sendToRenderer: (channel, payload) => { if (channel === 'chat:ai-reply-meta') shownReplies.push((payload as { meta: { replyId: string } }).meta.replyId); },
    appendSystemLog: () => undefined,
    getEndpoint: async () => ({ mode: 'local', origin, apiKey: 'test-key' }),
    resolveModel: async () => ({ model: listed, offers: [], preferredPeerId: null }),
    requestToolApproval: async () => 'deny',
    emitChatStreamError: () => undefined,
    // As the app does: a run gives up its chat only while it still owns it.
    clearActiveRun: (run) => {
      if (!run) return;
      lastSession = run.session;
      run.session.dispose();
      if (runs.get(run.conversationId) === run) runs.delete(run.conversationId);
    },
    abortAndClearActiveRun: async (run) => {
      if (!run) return;
      run.aborted = true;
      run.session.abortCompaction();
      await run.session.abort();
    },
  });
}

/** What the chat holds, now and once reopened from disk. */
async function savedTexts(id: string): Promise<string[]> {
  const texts = async (from: InstanceType<typeof PiConversationStore>): Promise<string[]> => {
    const messages = (await from.get(id))?.messages;
    assert.ok(messages);
    return messages.map(({ content }) => (typeof content === 'string' ? content : content.map((block) => ('text' in block ? String(block.text) : '')).join('')));
  };
  const now = await texts(store);
  assert.deepEqual(await texts(new PiConversationStore()), now);
  return now;
}

before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
beforeEach(() => {
  mode = 'private';
  listed = null;
  bodies = [];
  shownReplies = [];
  restart();
});
afterEach(() => { assert.equal(process.env['HOME'], home); });
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

/** The model as the list gives it, with room for `contextWindow` tokens. */
const withWindow = (contextWindow: number): ChatModel => (
  { id: MODEL, type: 'text', protocol: 'openai-chat-completions', contextWindow, maxOutputTokens: 1_000 } as ChatModel
);

/** Pi goes on with a finished turn (its compaction included) after the send has answered; this waits it out. */
async function piSettled(): Promise<void> {
  assert.ok(lastSession);
  await (lastSession as unknown as { _agentEventQueue: Promise<void> })._agentEventQueue;
}

/** The kinds of entry on the chat's current branch, as reopened from disk. */
async function savedEntryTypes(id: string): Promise<string[]> {
  const manager = await new PiConversationStore().openSessionManager(id);
  assert.ok(manager);
  return manager.getBranch().map((entry) => entry.type);
}

for (const status of [403, 502]) {
  test(`a prompt refused with ${String(status)} is not summarized by the compaction its turn sets off`, async () => {
    // The first turn nearly fills the window, so the refused prompt is what makes pi compact.
    listed = withWindow(20_000);
    const { id } = await store.create(MODEL);
    mode = 'anonymous';
    answer = reply('first answer', 9_000);
    assert.deepEqual(await send(id, 'first', MODEL), { ok: true });

    const secret = `top-secret ${'private prompt '.repeat(2_000)}`;
    answer = (response, body) => {
      refuseWith(status)(response, body);
      answer = reply('a summary');
    };
    mode = 'private';
    const result = await send(id, secret, MODEL, undefined, undefined, { requirePrivacy: 'private' });
    assert.deepEqual([result.ok, result.stopReason?.teeBlock?.teeLevel, result.stopReason?.teeBlock?.promptSent], [false, 'private', undefined]);
    await piSettled();
    // The first turn and the refused prompt: no summary was asked for, and none was saved.
    assert.equal(bodies.length, 2);
    assert.ok(!(await savedEntryTypes(id)).includes('compaction'));
    assert.deepEqual(await savedTexts(id), ['first', 'first answer']);

    mode = 'anonymous';
    answer = reply('ordinary answer');
    assert.deepEqual(await send(id, 'ordinary follow-up', MODEL), { ok: true });
    assert.deepEqual(wireTexts(bodies.at(-1)!), ['first', 'first answer', 'ordinary follow-up']);
  });
}

test('a prompt refused after pi compacted the earlier turns leaves the chat, and the summary stays', async () => {
  listed = withWindow(200_000);
  const { id } = await store.create(MODEL);
  mode = 'anonymous';
  for (const turn of ['one', 'two', 'three']) {
    answer = reply(`answer ${turn} ${'words '.repeat(2_000)}`, 12_000);
    assert.deepEqual(await send(id, `question ${turn}`, MODEL), { ok: true });
  }

  // On a smaller window the turns so far are too much: pi compacts them, which goes out, before the prompt.
  listed = withWindow(20_000);
  mode = 'private';
  const sentBefore = bodies.length;
  answer = (response, body) => {
    const answerTo = wireTexts(body).at(-1) === 'top-secret private prompt' ? refuse : reply('summary of the first turns');
    answerTo(response, body);
  };
  const result = await send(id, 'top-secret private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' });
  await piSettled();
  const outgoing = bodies.slice(sentBefore).map((body) => JSON.stringify(body).includes('top-secret'));
  assert.ok(outgoing.length > 1);
  // Only the last request, the refused one, held the prompt.
  assert.equal(outgoing.indexOf(true), outgoing.length - 1);
  assert.equal(result.stopReason?.teeBlock?.teeLevel, 'private');
  assert.equal(result.stopReason?.teeBlock?.promptSent, undefined);
  assert.ok((await savedEntryTypes(id)).includes('compaction'));
  assert.doesNotMatch((await savedTexts(id)).join('\n'), /top-secret/);

  restart();
  mode = 'anonymous';
  answer = reply('ordinary answer');
  assert.deepEqual(await send(id, 'ordinary follow-up', MODEL), { ok: true });
  const sent = wireTexts(bodies.at(-1)!);
  assert.equal(sent.at(-1), 'ordinary follow-up');
  assert.match(sent[0]!, /summary of the first turns/);
  assert.doesNotMatch(JSON.stringify(bodies.at(-1)), /top-secret/);
});

const OTHER_MODEL = 'other-model';

for (const firstTurn of [true, false]) {
  test(`a model picked while a prompt is refused stays the chat's model${firstTurn ? ', on its first turn' : ''}`, async () => {
    const { id } = await store.create(MODEL);
    if (!firstTurn) {
      mode = 'sealed';
      answer = reply('first answer');
      assert.deepEqual(await send(id, 'first', MODEL, undefined, undefined, { requirePrivacy: 'sealed' }), { ok: true });
    }
    mode = 'private';
    answer = (response, body) => {
      void store.setModel(id, OTHER_MODEL).then(() => { refuse(response, body); });
    };
    const result = await send(id, 'top-secret private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' });
    assert.equal(result.stopReason?.teeBlock?.promptSent, undefined);
    await piSettled();
    assert.deepEqual(await savedTexts(id), firstTurn ? [] : ['first', 'first answer']);
    assert.equal((await store.get(id))?.service, OTHER_MODEL);
    assert.equal((await new PiConversationStore().get(id))?.service, OTHER_MODEL);

    // The next send asks for it without being told, and a refusal that changes nothing keeps it.
    restart();
    answer = refuse;
    await send(id, 'another private prompt', undefined, undefined, undefined, { requirePrivacy: 'private' });
    assert.equal(bodies.at(-1)?.model, OTHER_MODEL);
    assert.equal((await new PiConversationStore().get(id))?.service, OTHER_MODEL);
  });
}

test('a chat carried on into Sealed sends only the Private replies the user was shown, each known by the same id on screen and saved', async () => {
  const { id } = await store.create(MODEL);
  answer = reply('first answer');
  assert.deepEqual(await send(id, 'first', MODEL), { ok: true });
  answer = (response) => { response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'No.' } })); };
  assert.equal((await send(id, 'second', MODEL)).ok, false);
  await piSettled();
  const savedIds = async (from = store): Promise<Array<string | undefined>> => (
    (await from.get(id))!.messages.filter(({ role }) => role === 'assistant').map(({ meta }) => meta?.replyId)
  );
  assert.equal(new Set(shownReplies).size, 2);
  assert.deepEqual(await savedIds(), shownReplies);

  // A reply saved without an id, as older ones are, still has one that lasts.
  await store.appendImageGeneration(id, 'third', 'third answer', MODEL, { privacy: 'private', teeLevel: 'private' });
  const all = await savedIds();
  assert.equal(new Set(all.filter(Boolean)).size, 3);
  restart();
  assert.deepEqual(await savedIds(), all);

  mode = 'sealed';
  answer = reply('sealed answer');
  const sentBefore = bodies.length;
  const carry = (replies: string[]) => send(id, 'fourth', MODEL, undefined, undefined, { requirePrivacy: 'sealed', historyAllowedIn: { mode: 'sealed', replies } });
  const refused = await carry(shownReplies);
  assert.deepEqual([refused.ok, bodies.length], [false, sentBefore]);
  assert.match(String(refused.error), /this chat went out in Private/);
  assert.deepEqual(await carry(all as string[]), { ok: true });
});

test('a chat carried on into Sealed during a Private run does not send what that run wrote afterwards', async () => {
  const { id } = await store.create(MODEL);
  const savedIds = async (): Promise<string[]> => (
    (await store.get(id))!.messages.filter(({ role }) => role === 'assistant').map(({ meta }) => meta!.replyId!)
  );
  // Asked for with no options, as from Telegram. The user opens the chat and agrees while the second turn is out.
  let agreed: string[] = [];
  const secondTurn: Answer = (response, body) => {
    void savedIds().then((ids) => {
      agreed = ids;
      mode = 'sealed';
      answer = reply('LATER-PRIVATE-SECRET');
      callTool('second turn')(response, body);
    });
  };
  answer = (response, body) => {
    answer = secondTurn;
    callTool('first turn')(response, body);
  };
  assert.deepEqual(await send(id, 'private question', MODEL), { ok: true });
  await piSettled();
  assert.deepEqual([bodies.length, agreed.length], [3, 1]);

  answer = reply('sealed answer');
  const carry = (replies: string[]) => send(id, 'next', MODEL, undefined, undefined, { requirePrivacy: 'sealed', historyAllowedIn: { mode: 'sealed', replies } });
  const refused = await carry(agreed);
  assert.deepEqual([refused.ok, bodies.length], [false, 3]);
  assert.match(String(refused.error), /this chat went out in Private/);
  // Asked again with all three on screen, it goes out.
  assert.deepEqual(await carry(await savedIds()), { ok: true });
  assert.match(JSON.stringify(bodies.at(-1)), /LATER-PRIVATE-SECRET/);
});

test('a refused run leaves the chat alone once a newer run owns it', async () => {
  const { id } = await store.create(MODEL);
  mode = 'sealed';
  answer = reply('first answer');
  assert.deepEqual(await send(id, 'first', MODEL, undefined, undefined, { requirePrivacy: 'sealed' }), { ok: true });
  mode = 'private';
  answer = (response, body) => {
    const own = runs.get(id);
    assert.ok(own);
    runs.set(id, { ...own });
    refuse(response, body);
  };
  assert.equal((await send(id, 'private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' })).ok, false);
  await piSettled();
  // No entry of the older run comes after what the newer one writes.
  assert.ok(!(await savedEntryTypes(id)).includes('custom'));
});

/** The gateway answers 503 first; the library asks again by itself, and that request is refused unsent. */
async function refusedAfterDiscovery(first: Answer): Promise<{ id: string; promptSent: boolean | undefined }> {
  const { id } = await store.create(MODEL);
  mode = 'anonymous';
  answer = reply('first answer');
  assert.deepEqual(await send(id, 'first', MODEL), { ok: true });
  const sentBefore = bodies.length;
  answer = (response, body) => {
    answer = refuse;
    first(response, body);
  };
  mode = 'private';
  const result = await send(id, 'top-secret private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' });
  await piSettled();
  assert.equal(bodies.length, sentBefore + 2);
  assert.equal(result.stopReason?.teeBlock?.teeLevel, 'private');
  return { id, promptSent: result.stopReason?.teeBlock?.promptSent };
}

test('a prompt refused after the buyer was still looking for sellers leaves the chat, also once reopened from disk', async () => {
  const { id, promptSent } = await refusedAfterDiscovery(discovering({ prompt_sent: false }));
  assert.equal(promptSent, undefined);
  assert.deepEqual(await savedTexts(id), ['first', 'first answer']);

  restart();
  mode = 'anonymous';
  answer = reply('ordinary answer');
  assert.deepEqual(await send(id, 'ordinary follow-up', MODEL), { ok: true });
  assert.deepEqual(wireTexts(bodies.at(-1)!), ['first', 'first answer', 'ordinary follow-up']);
  assert.doesNotMatch(JSON.stringify(bodies.at(-1)), /top-secret/);
});

test('stopping a request during pre-prompt compaction cancels compaction and never sends the stopped prompt', async () => {
  listed = withWindow(200_000);
  const { id } = await store.create(MODEL);
  mode = 'anonymous';
  for (const turn of ['one', 'two', 'three']) {
    answer = reply(`answer ${turn} ${'words '.repeat(2_000)}`, 12_000);
    assert.deepEqual(await send(id, `question ${turn}`, MODEL), { ok: true });
  }

  listed = withWindow(20_000);
  mode = 'private';
  const sentBefore = bodies.length;
  let stopped = false;
  const openResponses: ServerResponse[] = [];
  answer = (response, body) => {
    if (!JSON.stringify(body).includes('stopped-secret')) {
      openResponses.push(response);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!stopped) {
        stopped = true;
        // Hold the pre-prompt compaction request open until Stop fires.
        const run = runs.get(id);
        assert.ok(run);
        run.aborted = true;
        run.session.abortCompaction();
        void run.session.abort();
      }
      return;
    }
    reply('should never be sent')(response, body);
  };
  const result = await send(id, 'stopped-secret prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' });
  for (const res of openResponses) res.end();
  await piSettled();
  assert.equal(stopped, true);
  assert.equal(result.ok, false);
  assert.equal(result.stopReason?.kind, 'aborted');
  // Only pre-prompt compaction started; the stopped user prompt never reached the gateway or chat history.
  const outgoing = bodies.slice(sentBefore);
  assert.ok(outgoing.length >= 1);
  assert.ok(!outgoing.some((body) => JSON.stringify(body).includes('stopped-secret')));
  assert.doesNotMatch((await savedTexts(id)).join('\n'), /stopped-secret/);
});

test('a prompt that may have gone out before its refusal stays in the chat', async () => {
  const unsent = { prompt_sent: false };
  for (const [what, first] of [
    ['a buyer that does not say', discovering({})],
    ['a seller\'s own words', discovering(unsent, { 'x-antseed-peer-id': 'a'.repeat(40) })],
    ['another failure', discovering({ ...unsent, code: 'upstream_error' })],
    ['a dropped connection', ((response) => { response.destroy(); }) as Answer],
  ] as const) {
    const { id, promptSent } = await refusedAfterDiscovery(first);
    assert.equal(promptSent, true, what);
    assert.ok((await savedTexts(id)).includes('top-secret private prompt'), what);
  }
});

test('a prompt that stays in the chat after its refusal is a turn of its own when it is sent again', async () => {
  const lacksFunds: Answer = (response) => {
    response.writeHead(402, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end(JSON.stringify({ error: { type: 'payment_required', code: 'payment_required', message: 'You are out of Antseed credits.' } }));
  };
  for (const refused of ['partway', 'for funds'] as const) {
    let id: string;
    if (refused === 'partway') ({ id } = await refusedAfterDiscovery(discovering({})));
    else {
      ({ id } = await store.create(MODEL));
      answer = lacksFunds;
      assert.equal((await send(id, 'top-secret private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' })).stopReason?.kind, 'payment_required');
      await piSettled();
    }
    const prompts = async () => (await savedTexts(id)).filter((text) => text === 'top-secret private prompt').length;
    assert.equal(await prompts(), 1, refused);
    answer = reply('private answer');
    assert.deepEqual(await send(id, 'top-secret private prompt', MODEL, undefined, undefined, { requirePrivacy: 'private' }), { ok: true });
    assert.equal(await prompts(), 2, refused);
  }
});
