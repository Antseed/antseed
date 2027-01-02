import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { privacyResource } from '../../../modules/app/vpr-resources';
import { initChatModule, type ChatModuleApi } from '../../../modules/chat/controller';
import { ChatView } from './ChatView';

type Button = { onClick?: () => void; onKeyDown?: (event: object) => void; 'aria-label'?: string; children?: unknown };
/** The view as a browser would run it: what the last render made, and the state it keeps between renders. */
const view = vi.hoisted(() => ({ actions: {} as Record<string, unknown>, effects: [] as Array<() => void>, buttons: [] as Button[], box: null as Button | null, cache: null as Record<string, unknown> | null }));
vi.mock('../../hooks/useActions', () => ({ useActions: () => view.actions }));
vi.mock('../../hooks/useFundingStatus', () => ({
  useFundingStatus: () => ({ kind: 'ok', tone: 'ok', title: '', body: '', sendMoreBaseUnits: null, actions: [], sessions: [] }),
}));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  // Only the effects that send or take back drafts: they are the ones that use the actions.
  return { ...react, useEffect: (effect: () => void, deps?: unknown[]) => { if (deps?.includes(view.actions)) view.effects.push(effect); } };
});
/** Notes the buttons and the text box of each render. */
const watchButtons = vi.hoisted(() => async (original: () => Promise<unknown>) => {
  const jsx = await original() as Record<string, unknown>;
  const watched = (create: unknown) => (type: unknown, props: Button, ...rest: unknown[]) => {
    if (type === 'button') view.buttons.push(props);
    if (type === 'textarea') view.box = props;
    return (create as (...args: unknown[]) => unknown)(type, props, ...rest);
  };
  return { ...jsx, jsx: watched(jsx['jsx']), jsxs: watched(jsx['jsxs']), jsxDEV: watched(jsx['jsxDEV']) };
});
vi.mock('react/jsx-runtime', watchButtons);
vi.mock('react/jsx-dev-runtime', watchButtons);
vi.mock('../../hooks/useRetainedState', async (original) => ({
  ...await original<typeof import('../../hooks/useRetainedState')>(),
  useRetainedState: (cache: Record<string, unknown>, key: string) => {
    view.cache = cache;
    return [cache[key], (next: unknown) => { cache[key] = typeof next === 'function' ? (next as (current: unknown) => unknown)(cache[key]) : next; }];
  },
}));

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const privacy = (mode: 'sealed' | 'private') => privacyResource.setData({ mode, editable: true, requiredAbove: false } as never);
const model = (id: string, type: string) => ({ id, label: id, type, protocol: type === 'text' ? 'openai-chat-completions' : null, supportsImages: false, sellers: 1, free: false, minImageUsd: null, freeSellerId: null, freeForStakers: false, tee: true, toolUse: true, reasoning: false, inputUsdPerMillion: null, outputUsdPerMillion: null });
const file = { id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: 5, base64: 'aGVsbG8=' };

const conversation = { id: 'conv-1', title: 'conv-1', service: 'model-a', messages: [], createdAt: 1, updatedAt: 1, usage: { inputTokens: 0, outputTokens: 0 } };
let uiState: ReturnType<typeof createInitialUiState>;
let api: ChatModuleApi;
let on: Record<string, (data: object) => void>;
const sendStream = vi.fn((..._args: unknown[]) => new Promise(() => undefined));
const image = vi.fn((..._args: unknown[]) => new Promise(() => undefined));

/** Renders the view, and lets its effects run as often as they bring anything new. */
async function settle(): Promise<string> {
  let markup = '';
  for (let round = 0; round < 6; round += 1) {
    view.effects = [];
    view.buttons = [];
    markup = renderToStaticMarkup(<ChatView />);
    for (const effect of view.effects) effect();
    await tick();
  }
  view.effects = [];
  view.buttons = [];
  return renderToStaticMarkup(<ChatView />) || markup;
}
const click = (name: string) => {
  const found = view.buttons.filter((button) => button['aria-label'] === name || button.children === name);
  expect(found, name).toHaveLength(1);
  found[0]!.onClick!();
};
/** The cards of drafts that have not gone out: their state, text, files and reason. */
const cards = (markup: string) => [...markup.matchAll(/>(pending|not sent)<.*?<div>(.*?)<\/div>(?:<div role="status"[^>]*>(.*?)<\/div>)?/gs)]
  .map(([, state, body, reason]) => [state, body!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(), ...(reason ? [reason.replaceAll('&#x27;', '\'')] : [])]);
const sent = () => sendStream.mock.calls.map(([, text]) => text);

/** A Private reply is on its way; then what was typed meanwhile is queued. */
async function streamingInPrivate(): Promise<number> {
  privacy('private');
  await api.openConversation('conv-1');
  api.sendMessage('private question');
  await tick();
  const { sendId } = sendStream.mock.calls[0]![5] as { sendId: number };
  on['onChatAiStreamStart']!({ conversationId: 'conv-1', sendId, turn: 0 });
  on['onChatAiReplyMeta']!({ conversationId: 'conv-1', sendId, meta: { privacy: 'private', teeLevel: 'private', replyId: 'r1' } });
  on['onChatAiStreamBlockStart']!({ conversationId: 'conv-1', sendId, index: 0, blockType: 'text' });
  on['onChatAiStreamDelta']!({ conversationId: 'conv-1', sendId, index: 0, blockType: 'text', text: 'secret' });
  return sendId;
}
async function queue(text: string, files: object[] = []): Promise<void> {
  Object.assign(view.cache!, { inputValue: text, attachedFiles: files });
  await settle();
  // Enter: while a reply streams, the Send button is Stop.
  view.box!.onKeyDown!({ key: 'Enter', shiftKey: false, preventDefault: () => undefined, nativeEvent: {} });
}

beforeEach(async () => {
  vi.stubGlobal('document', { querySelector: () => null });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => undefined }, setTimeout, setInterval, clearInterval });
  sendStream.mockClear();
  image.mockClear();
  on = {};
  uiState = createInitialUiState();
  uiState.chatModels = [model('model-a', 'text'), model('image-model', 'image')] as never;
  uiState.chatSelectedModelId = 'model-a';
  uiState.creditsBalanceKnown = true;
  uiState.creditsTotalOwnedUsdc = '5';
  initStore(uiState);
  const events = ['onChatAiStreamStart', 'onChatAiReplyMeta', 'onChatAiStreamBlockStart', 'onChatAiStreamDelta', 'onChatAiStreamDone', 'onChatAiStreamError'];
  const bridge = {
    chatAiListConversations: async () => ({ ok: true, data: [conversation] }),
    chatAiGetConversation: async () => ({ ok: true, data: conversation }),
    chatAiSetModel: async () => ({ ok: true }),
    chatPrepareAttachments: async (_id: string, files: Array<{ id: string; name: string }>) => ({ ok: true, data: files.map((given) => ({ ...given, kind: 'text', status: 'ready', text: 'hello' })) }),
    chatAiSendStream: sendStream,
    chatGenerateImage: image,
    ...Object.fromEntries(events.map((name) => [name, (handler: (data: object) => void) => { on[name] = handler; }])),
  };
  api = initChatModule({ bridge: bridge as never, uiState, appendSystemLog: () => undefined });
  view.actions = { ...api };
  renderToStaticMarkup(<ChatView />);
  view.cache!['pendingQueue'] = [];
});

// With a yes, the history may go, but a draft written in Private does not follow into Sealed unasked; without one, the history may not.
for (const keep of [true, false]) {
  it(`keeps a queued draft and its file when the mode is looser by the time the reply ends (chat ${keep ? '' : 'not '}carried on), and sends it only when asked to`, async () => {
    const sendId = await streamingInPrivate();
    await queue('my long draft', [file]);
    expect(cards(await settle())).toEqual([['pending', 'my long draft· 1 file']]);
    privacy('sealed');
    api.privacyModeChosen('sealed', keep ? { keepPrivateHistory: true, conversationId: 'conv-1' } : undefined);
    on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId });

    const refused = [['not sent', 'my long draft· 1 file', expect.stringMatching(/Private/)]];
    expect(cards(await settle())).toEqual(refused);
    expect(sent()).toEqual(['private question']);
    expect(JSON.stringify(uiState.chatMessages)).not.toContain('my long draft');
    expect(uiState.chatSending).toBe(false);

    // Still not eligible: the same card again, once per click.
    click('Try again');
    if (!keep) {
      expect(cards(await settle())).toEqual(refused);
      expect(sent()).toEqual(['private question']);
      privacy('private');
      api.privacyModeChosen('private');
      expect(cards(await settle())).toEqual(refused);
      click('Try again');
    } else {
      // That yes was for what the chat showed then, before the reply had ended.
      expect(cards(await settle())).toEqual(refused);
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
      click('Try again');
    }
    expect(cards(await settle())).toEqual([]);
    expect(sent()).toEqual(['private question', 'my long draft']);
    expect(sendStream.mock.calls[1]![3]).toMatchObject([{ id: 'f1', name: 'notes.txt', status: 'ready' }]);
    expect(sendStream.mock.calls[1]![5]).toMatchObject({ requirePrivacy: keep ? 'sealed' : 'private' });
  });
}

it('takes a refused draft\'s prompt off the screen when the mode is found too loose only as it leaves', async () => {
  const sendId = await streamingInPrivate();
  await queue('my long draft', [file]);
  on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId });
  // The switch lands while the draft's files are read, and the user has agreed to carry the chat on.
  const settled = settle();
  privacy('sealed');
  api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
  await settled;
  expect(cards(await settle())).toEqual([['not sent', 'my long draft· 1 file', expect.stringMatching(/Private/)]]);
  expect(sent()).toEqual(['private question']);
  expect(JSON.stringify(uiState.chatMessages)).not.toContain('my long draft');
  click('Try again');
  expect(cards(await settle())).toEqual([]);
  expect(sent()).toEqual(['private question', 'my long draft']);
});

it('keeps a queued image prompt the same way, which the user can also remove', async () => {
  const sendId = await streamingInPrivate();
  uiState.chatImageModelId = 'image-model';
  await queue('a cat');
  privacy('sealed');
  api.privacyModeChosen('sealed');
  on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId });
  const refused = (reason: RegExp) => [['not sent', 'a cat', expect.stringMatching(reason)]];
  expect(cards(await settle())).toEqual(refused(/Private/));
  privacy('private');
  // Another model is picked meanwhile: still not lost.
  uiState.chatImageModelId = null;
  click('Try again');
  expect(cards(await settle())).toEqual(refused(/image model/));
  expect(image).not.toHaveBeenCalled();
  click('Remove queued message');
  expect(cards(await settle())).toEqual([]);
  expect([image.mock.calls.length, sent()]).toEqual([0, ['private question']]);
});

it('still sends the other queued drafts on their own, one reply at a time', async () => {
  const sendId = await streamingInPrivate();
  await queue('second');
  await queue('third', [file]);
  on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId });
  expect(cards(await settle())).toEqual([['pending', 'third· 1 file']]);
  expect(sent()).toEqual(['private question', 'second']);
  on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId: (sendStream.mock.calls[1]![5] as { sendId: number }).sendId });
  expect(cards(await settle())).toEqual([]);
  expect(sent()).toEqual(['private question', 'second', 'third']);
});

for (const choice of ['Try again', 'Dismiss']) {
  it(`holds the queue while a prompt refused for its TEE level is there to send again, until "${choice}"`, async () => {
    const sendId = await streamingInPrivate();
    await queue('second');
    await queue('third', [file]);
    on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId });
    expect(cards(await settle())).toEqual([['pending', 'third· 1 file']]);
    const sendIdOf = (call: number) => (sendStream.mock.calls[call]![5] as { sendId: number }).sendId;
    const teeBlock = { teeLevel: 'private', blockedReason: 'tee_level_unmet', availableTier: 'sealed', upstreams: ['api.example.com'], message: 'No private seller' };
    on['onChatAiStreamError']!({ conversationId: 'conv-1', sendId: sendIdOf(1), error: teeBlock.message, stopReason: { kind: 'http_error', message: teeBlock.message, errorCode: 'tee_policy_blocked', teeBlock } });

    // The refused prompt stays on screen with its notice, and the one behind it waits.
    const refused = await settle();
    expect(cards(refused)).toEqual([['pending', 'third· 1 file']]);
    expect(refused).toContain(`>${choice}<`);
    expect(sent()).toEqual(['private question', 'second']);
    expect(uiState.chatTeeNotice).not.toBeNull();
    expect(JSON.stringify(uiState.chatMessages)).toContain('second');

    if (choice === 'Try again') api.retryAfterPayment();
    else api.dismissFundsNotice();
    if (choice === 'Try again') {
      expect(cards(await settle())).toEqual([['pending', 'third· 1 file']]);
      expect(sent()).toEqual(['private question', 'second', 'second']);
      on['onChatAiStreamDone']!({ conversationId: 'conv-1', sendId: sendIdOf(2) });
    }
    expect(cards(await settle())).toEqual([]);
    expect(sent()).toEqual(['private question', 'second', ...(choice === 'Try again' ? ['second'] : []), 'third']);
  });
}
