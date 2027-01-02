import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../core/state';
import { initStore } from '../../core/store';
import { ChatView } from '../../ui/components/views/ChatView';
import { VprHomeView } from '../../ui/components/views/VprHomeView';
import { privacyResource, requestPrivacyMode } from '../app/vpr-resources';
import { initChatModule } from './controller';
import { openChatLoaded } from './private-history';

vi.mock('../../ui/hooks/useActions', () => ({ useActions: () => ({}) }));
vi.mock('../../ui/hooks/useFundingStatus', () => ({
  useFundingStatus: () => ({ kind: 'ok', tone: 'ok', title: '', body: '', sendMoreBaseUnits: null, actions: [], sessions: [] }),
}));

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}
const model = (id: string, type = 'text', tee = true) => ({ id, label: id, type, protocol: type === 'text' ? 'openai-chat-completions' : null, supportsImages: false, sellers: 1, free: false, minImageUsd: null, freeSellerId: null, freeForStakers: false, tee, toolUse: true, reasoning: false, inputUsdPerMillion: null, outputUsdPerMillion: null });
const conv = (id: string, service: string) => ({ id, title: id, service, messages: [], createdAt: 1, updatedAt: 1, usage: { inputTokens: 0, outputTokens: 0 } });
const lowFunds = { ok: false, error: 'Too low.', stopReason: { kind: 'payment_required', message: 'Too low.' } };
const privacy = (mode: 'anonymous' | 'sealed' | 'private') => ({ mode, editable: true, requiredAbove: false });

type StreamHandler = (data: { conversationId: string; error?: string; stopReason?: unknown; sendId?: number }) => void;

function setup(options: { lastModel?: string; listModels?: () => Promise<unknown>; stored?: Record<string, string>; send?: () => Promise<unknown>; image?: () => Promise<unknown>; models?: unknown[]; conversations?: Array<ReturnType<typeof conv>> } = {}) {
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => options.stored?.[key] ?? (key === 'antseed:chat:lastModel' ? options.lastModel ?? null : null),
      setItem: (key: string, value: string) => { if (options.stored) options.stored[key] = value; },
    },
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  });
  const uiState = createInitialUiState();
  uiState.chatModels = (options.models ?? [model('model-a'), model('model-b'), model('image-model', 'image')]) as never;
  uiState.chatSelectedModelId = 'model-a';
  uiState.creditsBalanceKnown = true;
  uiState.creditsTotalOwnedUsdc = '5';
  const conversations = options.conversations ?? [conv('conv-1', 'model-b')];
  const chatAiSendStream = vi.fn(options.send ?? (async () => ({ ok: true })));
  const chatGenerateImage = vi.fn(options.image ?? (async () => ({ ok: true, user: { role: 'user', content: 'a cat' }, assistant: { role: 'assistant', content: 'done' } })));
  const chatAiCreateConversation = vi.fn(async (service: string) => {
    const created = conv(`conv-${conversations.length + 1}`, service);
    conversations.push(created);
    return { ok: true, data: created };
  });
  const events: { error?: StreamHandler; done?: StreamHandler } = {};
  const run: Record<string, (data: Record<string, unknown>) => void> = {};
  const onRun = Object.fromEntries(['onChatAiStreamStart', 'onChatAiReplyMeta', 'onChatAiStreamBlockStart', 'onChatAiStreamDelta']
    .map((name) => [name, (handler: (data: Record<string, unknown>) => void) => { run[name] = handler; }]));
  const bridge = {
    chatAiListConversations: async () => ({ ok: true, data: [...conversations] }),
    chatAiGetConversation: async (id: string) => ({ ok: true, data: { ...conversations.find((candidate) => candidate.id === id)! } }),
    chatAiCreateConversation,
    chatAiSetModel: vi.fn(async () => ({ ok: true })),
    chatAiAbort: vi.fn(async () => undefined),
    chatPrepareAttachments: async () => ({ ok: true, data: [] }),
    chatAiSendStream,
    chatGenerateImage,
    onChatAiStreamError: (handler: StreamHandler) => { events.error = handler; },
    onChatAiStreamDone: (handler: StreamHandler) => { events.done = handler; },
    ...onRun,
    ...(options.listModels ? { chatListModels: options.listModels } : {}),
  };
  (globalThis as unknown as { __lastBridge?: unknown }).__lastBridge = bridge;
  const api = initChatModule({ bridge: bridge as never, uiState, appendSystemLog: () => undefined });
  return { api, uiState, bridge, conversations, chatAiSendStream, chatGenerateImage, chatAiCreateConversation, chatAiSetModel: bridge.chatAiSetModel, events, run };
}

describe('privacy at the moment a request leaves', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { querySelector: () => null });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  });

  it('holds a send made while switching to Private, then sends it requiring Private', async () => {
    const { api, uiState, chatAiSendStream } = setup();
    await api.openConversation('conv-1');
    privacyResource.setData(privacy('anonymous'));
    const write = deferred<unknown>();
    (window as unknown as { antseedDesktop: unknown }).antseedDesktop = { gatewaySetPrivacy: () => write.promise };
    void requestPrivacyMode('private');

    api.sendMessage('hello');
    await tick();
    expect(chatAiSendStream).not.toHaveBeenCalled();
    expect(uiState.chatThinkingPhase).toBe('Switching to Private (TEE)');

    write.resolve({ ok: true, privacy: privacy('private') });
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(chatAiSendStream.mock.calls[0]?.[5]).toEqual({ requirePrivacy: 'private', sendId: expect.any(Number) });
    expect(uiState.chatPrivacyByConversation).toEqual({ 'conv-1': 'private' });
  });

  it('a held send that is stopped never goes out', async () => {
    const { api, chatAiSendStream } = setup();
    await api.openConversation('conv-1');
    privacyResource.setData(privacy('anonymous'));
    const write = deferred<unknown>();
    (window as unknown as { antseedDesktop: unknown }).antseedDesktop = { gatewaySetPrivacy: () => write.promise, chatAiAbort: async () => undefined };
    void requestPrivacyMode('private');
    api.sendMessage('hello');
    await tick();
    await api.abortChat();
    write.resolve({ ok: true, privacy: privacy('private') });
    await tick();
    expect(chatAiSendStream).not.toHaveBeenCalled();
  });

  it('a held send that is stopped stays stopped when a new one is sent before the switch lands', async () => {
    const { api, chatAiSendStream } = setup();
    await api.openConversation('conv-1');
    privacyResource.setData(privacy('anonymous'));
    const write = deferred<unknown>();
    (window as unknown as { antseedDesktop: unknown }).antseedDesktop = { gatewaySetPrivacy: () => write.promise };
    void requestPrivacyMode('private');
    api.sendMessage('first');
    await tick();
    await api.abortChat();
    api.sendMessage('second');
    await tick();
    write.resolve({ ok: true, privacy: privacy('private') });
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(chatAiSendStream.mock.calls[0]?.[1]).toBe('second');
  });

  it('remembers every chat sent in Private, not only the latest few hundred', async () => {
    const ids = ['conv-1', ...Array.from({ length: 600 }, (_, index) => `other-${index}`)];
    const stored: Record<string, string> = { 'antseed:privateChats': JSON.stringify(ids) };
    const { api, uiState, chatAiSendStream } = setup({ stored, conversations: [conv('conv-1', 'model-b'), conv('conv-2', 'model-b')] });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-2');
    api.sendMessage('hello');
    await tick();
    expect(JSON.parse(stored['antseed:privateChats']!)).toContain('conv-1');

    privacyResource.setData(privacy('anonymous'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    // Remembered before the modes were split, so nothing checked its model provider: Sealed, not Private.
    expect(uiState.chatError).toMatch(/sent in Sealed \(TEE\)/);
  });

  it('a message sent while switching to Private, when the switch fails, is not sent Anonymous', async () => {
    const { api, uiState, chatAiSendStream } = setup();
    await api.openConversation('conv-1');
    privacyResource.setData(privacy('anonymous'));
    const write = deferred<unknown>();
    (window as unknown as { antseedDesktop: unknown }).antseedDesktop = {
      gatewaySetPrivacy: () => write.promise,
      gatewayGetPrivacy: async () => ({ ok: true, privacy: privacy('anonymous') }),
    };
    void requestPrivacyMode('private');
    api.sendMessage('hello');
    await tick();
    write.resolve({ ok: false, error: 'policy write failed' });
    await tick(20);
    expect(chatAiSendStream).not.toHaveBeenCalled();
    expect(uiState.chatError).toMatch(/Private \(TEE\) couldn.t be turned on/);
  });

  it('stopping a new chat while its chat is being made sends nothing, and leaves other chats running', async () => {
    const created = deferred<unknown>();
    const abort = vi.fn(async () => undefined);
    const { api, chatAiSendStream } = setup({ conversations: [] });
    // Swap in a slow create and an abort spy on the same bridge.
    const bridge = (globalThis as unknown as { __lastBridge?: Record<string, unknown> }).__lastBridge;
    if (bridge) { bridge.chatAiCreateConversation = () => created.promise; bridge.chatAiAbort = abort; }
    privacyResource.setData(privacy('anonymous'));
    api.sendMessage('hello');
    await tick();
    await api.abortChat();
    expect(abort).not.toHaveBeenCalled();
    created.resolve({ ok: true, data: conv('conv-new', 'model-a') });
    await tick(20);
    expect(chatAiSendStream).not.toHaveBeenCalled();
  });

  it('Try again does not send a chat sent in Private once Private was turned off elsewhere', async () => {
    const { api, uiState, chatAiSendStream } = setup({ send: async () => lowFunds });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    expect(uiState.chatFundsNotice).not.toBeNull();

    // The console turned Private off; the screen learns it from the next read.
    privacyResource.setData(privacy('anonymous'));
    api.retryAfterPayment();
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/sent in Private/);
    // Still one to try again: back in Private, Try again sends the same prompt.
    expect(uiState.chatFundsNotice).not.toBeNull();
    privacyResource.setData(privacy('private'));
    api.retryAfterPayment();
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream.mock.calls[1]?.[1]).toBe('hello');
    expect(chatAiSendStream.mock.calls[1]?.[5]).toMatchObject({ requirePrivacy: 'private' });
  });

  it('Try again on an image of a chat sent in Private stays put once Private is off', async () => {
    const { api, uiState, chatGenerateImage } = setup({ image: async () => lowFunds });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    uiState.chatImageModelId = 'image-model';
    api.generateImage('a cat');
    await tick();
    expect(chatGenerateImage.mock.calls[0]?.[0]).toMatchObject({ requirePrivacy: 'private' });

    privacyResource.setData(privacy('anonymous'));
    api.retryAfterPayment();
    await tick();
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/sent in Private/);
    // Still one to try again: back in Private, Try again makes the same image.
    expect(uiState.chatFundsNotice).not.toBeNull();
    privacyResource.setData(privacy('private'));
    api.retryAfterPayment();
    await tick();
    expect(chatGenerateImage).toHaveBeenCalledTimes(2);
    expect(chatGenerateImage.mock.calls[1]?.[0]).toMatchObject({ prompt: 'a cat', requirePrivacy: 'private' });
  });

  it('a chat the user chose to keep goes on in Anonymous without requiring Private', async () => {
    const { api, chatAiSendStream } = setup();
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true });
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream.mock.calls[1]?.[5]).toEqual({ requirePrivacy: 'anonymous', historyAllowedIn: { mode: 'anonymous', replies: [] }, sendId: expect.any(Number) });
  });

  it('keeping a chat covers its history so far: a later Private turn needs asking again', async () => {
    const { api, uiState, chatAiSendStream } = setup();
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true, conversationId: 'conv-1' });
    // Back in Private for one more turn, then Anonymous again with no new consent.
    privacyResource.setData(privacy('private'));
    api.sendMessage('secret');
    await tick();
    privacyResource.setData(privacy('anonymous'));
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(uiState.chatError).toMatch(/sent in Private/);
  });

  for (const [when, createdAt] of [['earlier than', 3], ['later than', Date.now() + 60_000]] as const) {
    it(`keeping a chat covers the replies on screen then: a Private one it did not show needs asking again, even one dated ${when} the yes`, async () => {
      const { api, uiState, bridge, chatAiSendStream } = setup();
      const reply = (replyId: string, at: number) => ({ role: 'assistant', content: 'secret', createdAt: at, meta: { privacy: 'private', teeLevel: 'private', replyId } });
      const saved: unknown[] = [{ role: 'user', content: 'hi', createdAt: 1 }, reply('r1', 2)];
      bridge.chatAiGetConversation = (async () => ({ ok: true, data: { ...conv('conv-1', 'model-a'), messages: [...saved] } })) as never;
      privacyResource.setData(privacy('sealed'));
      await api.openConversation('conv-1');
      // A turn from Telegram under Private, saved but not read by this window yet.
      saved.push(reply('r2', createdAt));
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
      api.sendMessage('again');
      await tick();

      await api.openConversation('conv-1');
      await tick();
      api.sendMessage('once more');
      await tick();
      expect(chatAiSendStream).toHaveBeenCalledTimes(1);
      expect(uiState.chatError).toMatch(/sent in Private/);
      // A new yes, with that reply on screen, covers it too.
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
      api.sendMessage('once more');
      await tick();
      expect(chatAiSendStream).toHaveBeenCalledTimes(2);
      // The main process, which reads the saved chat, is told what each yes covers.
      const told = chatAiSendStream.mock.calls.map((call) => (call as unknown[])[5]);
      expect(told).toMatchObject([['r1'], ['r1', 'r2']].map((replies) => ({ historyAllowedIn: { mode: 'sealed', replies } })));
    });
  }

  it('keeping a chat covers a streamed reply once it has ended, and one to this window\'s prompt that ended before a word', async () => {
    const { api, uiState, chatAiSendStream, events, run } = setup({ send: () => new Promise(() => undefined) });
    const ask = async (text: string): Promise<number> => {
      api.sendMessage(text);
      await tick();
      return (chatAiSendStream.mock.calls.at(-1)?.[5] as unknown as { sendId: number }).sendId;
    };
    const begin = (replyId: string, sendId?: number, text?: string): void => {
      const from = { conversationId: 'conv-1', ...(sendId === undefined ? {} : { sendId }) };
      run['onChatAiStreamStart']!({ ...from, turn: 0 });
      run['onChatAiReplyMeta']!({ ...from, meta: { privacy: 'private', teeLevel: 'private', replyId } });
      if (!text) return;
      run['onChatAiStreamBlockStart']!({ ...from, index: 0, blockType: 'text' });
      run['onChatAiStreamDelta']!({ ...from, index: 0, blockType: 'text', text });
    };
    const keep = (): void => {
      privacyResource.setData(privacy('sealed'));
      api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
    };
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');

    // A yes given while the reply is still being written does not cover what it goes on to say.
    const first = await ask('one');
    begin('r1', first, 'sec');
    keep();
    run['onChatAiStreamDelta']!({ conversationId: 'conv-1', sendId: first, index: 0, blockType: 'text', text: 'ret' });
    events.done!({ conversationId: 'conv-1', sendId: first });
    await ask('refused');
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/sent in Private/);

    // One that failed, one that was stopped, and one to a Telegram prompt this window never showed.
    privacyResource.setData(privacy('private'));
    const second = await ask('two');
    begin('r2', second);
    events.error!({ conversationId: 'conv-1', sendId: second, error: 'The seller went away.' });
    begin('r3', await ask('three'));
    await api.abortChat();
    begin('t1');
    events.error!({ conversationId: 'conv-1', error: 'The seller went away.' });
    keep();
    await ask('four');
    expect(chatAiSendStream).toHaveBeenCalledTimes(4);
    expect(chatAiSendStream.mock.calls[3]?.[5]).toMatchObject({ historyAllowedIn: { mode: 'sealed', replies: ['r1', 'r2', 'r3'] } });
  });

  it('consent is for the chat the user was warned about, not another chat opened since', async () => {
    const { api, chatAiSendStream } = setup({ conversations: [conv('conv-1', 'model-a'), conv('conv-2', 'model-a')] });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    await api.openConversation('conv-2');
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true, conversationId: 'conv-1' });
    await api.openConversation('conv-1');
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
  });

  it('gives no consent for a chat whose own history is still loading over another one\'s, or never loaded', async () => {
    const { api, uiState, bridge, chatAiSendStream } = setup({ conversations: [conv('conv-1', 'model-a'), conv('conv-2', 'model-a')] });
    const privateReply = { role: 'assistant', content: 'secret', meta: { privacy: 'private', teeLevel: 'private' } };
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    expect(openChatLoaded(uiState)).toBe(true);

    const read = deferred<unknown>();
    const readChat = bridge.chatAiGetConversation;
    bridge.chatAiGetConversation = (async () => read.promise) as never;
    const opening = api.openConversation('conv-2');
    // conv-2 is active, but conv-1's messages are still on screen.
    expect([uiState.chatActiveConversation, uiState.chatMessagesConversationId, openChatLoaded(uiState)]).toEqual(['conv-2', 'conv-1', false]);
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true, conversationId: 'conv-2' });
    read.resolve({ ok: true, data: { ...conv('conv-2', 'model-a'), messages: [{ role: 'user', content: 'hi' }, privateReply] } });
    await opening;
    expect(openChatLoaded(uiState)).toBe(true);
    privacyResource.setData(privacy('anonymous'));
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream).not.toHaveBeenCalled();
    expect(uiState.chatError).toMatch(/Private/);

    // A chat that failed to open shows the previous one's messages too.
    bridge.chatAiGetConversation = (async () => ({ ok: false, error: 'unreadable' })) as never;
    await api.openConversation('conv-1');
    expect([uiState.chatOpeningConversationId, openChatLoaded(uiState)]).toEqual([null, false]);
    bridge.chatAiGetConversation = readChat;
    await api.openConversation('conv-1');
    expect(openChatLoaded(uiState)).toBe(true);
  });
});

describe('Sealed and Private', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { querySelector: () => null });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  });
  const block = { teeLevel: 'private' as const, blockedReason: 'tee_level_unmet', availableTier: 'sealed' as const, upstreams: ['api.example.com'], message: 'No private seller' };
  const blocked = { ok: false, error: block.message, stopReason: { kind: 'http_error', message: block.message, errorCode: 'tee_policy_blocked', teeBlock: block } };

  it('a chat sent in Private needs a yes to go on in Sealed, and another for Anonymous', async () => {
    const stored: Record<string, string> = {};
    const { api, uiState, chatAiSendStream } = setup({ stored });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick();
    // An older desktop reads the first list, so it holds the chat back too.
    expect(JSON.parse(stored['antseed:privateChats']!)).toEqual(['conv-1']);
    expect(JSON.parse(stored['antseed:privateTeeChats']!)).toEqual(['conv-1']);

    privacyResource.setData(privacy('sealed'));
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/sent in Private \(TEE\).*in plain text/);

    api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
    api.sendMessage('again');
    await tick();
    expect(chatAiSendStream.mock.calls[1]?.[5]).toEqual({ requirePrivacy: 'sealed', historyAllowedIn: { mode: 'sealed', replies: [] }, sendId: expect.any(Number) });

    privacyResource.setData(privacy('anonymous'));
    api.sendMessage('once more');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(uiState.chatError).toMatch(/sent in Sealed \(TEE\)/);
  });

  it('a message written in Private is not sent in Sealed because the switch failed', async () => {
    const { api, uiState, chatAiSendStream } = setup();
    privacyResource.setData(privacy('sealed'));
    await api.openConversation('conv-1');
    api.sendMessage('hello', undefined, { privacyAtSubmit: 'private' });
    await tick();
    expect(chatAiSendStream).not.toHaveBeenCalled();
    expect(uiState.chatError).toMatch(/Private \(TEE\) couldn.t be turned on.*or send it in Sealed \(TEE\)/);
  });

  it('a TEE refusal is explained, not retried, and goes out again only when asked', async () => {
    let answer: unknown = blocked;
    const { api, uiState, chatAiSendStream } = setup({ send: async () => answer });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick(20);
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });
    expect(uiState.chatError).toBeNull();
    expect(uiState.chatFundsNotice).toBeNull();
    expect(privacyResource.getSnapshot().data?.mode).toBe('private');

    // The user switches to Sealed and keeps the chat; still nothing goes out by itself.
    answer = { ok: true };
    privacyResource.setData(privacy('sealed'));
    api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    api.retryAfterPayment();
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream.mock.calls[1]?.[1]).toBe('hello');
    expect(uiState.chatTeeNotice).toBeNull();
  });

  it('a prompt refused before it was sent leaves the chat as private as it was, so Sealed needs no yes', async () => {
    for (const kind of ['chat', 'image'] as const) {
      const stored: Record<string, string> = {};
      let answer: unknown = blocked;
      const { api, uiState, chatAiSendStream, chatGenerateImage } = setup({ stored, send: async () => answer, image: async () => answer });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      uiState.chatImageModelId = 'image-model';
      if (kind === 'chat') api.sendMessage('hello');
      else api.generateImage('a cat');
      await tick(20);
      expect(uiState.chatTeeNotice).not.toBeNull();
      expect(uiState.chatPrivacyByConversation).toEqual({});
      expect([stored['antseed:privateChats'], stored['antseed:privateTeeChats']]).toEqual(['[]', '[]']);

      // "Switch to Sealed (TEE)", then "Try again", with no question about a history that isn't there.
      answer = { ok: false, error: 'down', stopReason: { kind: 'http_error', message: 'down' } };
      privacyResource.setData(privacy('sealed'));
      api.privacyModeChosen('sealed');
      api.retryAfterPayment();
      await tick(20);
      const sent = kind === 'chat' ? chatAiSendStream.mock.calls[1]?.[5] : chatGenerateImage.mock.calls[1]?.[0];
      expect(sent).toMatchObject({ requirePrivacy: 'sealed' });
      // Any other failure may have reached a seller, so that mark stays.
      expect(uiState.chatPrivacyByConversation).toEqual({ 'conv-1': 'sealed' });
    }
  });

  it('a refusal restores the mark and the consent an earlier message left, and keeps a mark for a prompt that went out', async () => {
    let answer: unknown = { ok: true };
    const { api, uiState, chatAiSendStream } = setup({ send: async () => answer });
    privacyResource.setData(privacy('sealed'));
    await api.openConversation('conv-1');
    api.sendMessage('one');
    await tick(20);
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true, conversationId: 'conv-1' });

    answer = blocked;
    privacyResource.setData(privacy('private'));
    api.sendMessage('two');
    await tick(20);
    expect(uiState.chatPrivacyByConversation).toEqual({ 'conv-1': 'sealed' });
    privacyResource.setData(privacy('anonymous'));
    api.sendMessage('three');
    await tick(20);
    expect(chatAiSendStream.mock.calls[2]?.[5]).toMatchObject({ requirePrivacy: 'anonymous', historyAllowedIn: { mode: 'anonymous' } });

    // An earlier request of the run, or a routing service, had the prompt before the refusal.
    answer = { ...blocked, stopReason: { ...blocked.stopReason, teeBlock: { ...block, promptSent: true } } };
    privacyResource.setData(privacy('private'));
    api.sendMessage('four');
    await tick(20);
    expect(uiState.chatPrivacyByConversation).toEqual({ 'conv-1': 'private' });
  });

  it('a refusal for good is sent once, whatever its message says', async () => {
    const message = 'A request is already in progress for this conversation.';
    const send = async (stopReason: object | undefined) => {
      const { api, bridge, uiState, chatAiSendStream } = setup({ send: async () => ({ ok: false, error: message, ...(stopReason ? { stopReason } : {}) }) });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('hello');
      await tick(20);
      return { sends: chatAiSendStream.mock.calls.length, aborts: bridge.chatAiAbort.mock.calls.length, uiState };
    };
    const tee = await send({ kind: 'http_error', source: 'transport', retryable: false, errorCode: 'tee_policy_blocked', message, teeBlock: block });
    expect([tee.sends, tee.aborts, tee.uiState.chatTeeNotice]).toEqual([1, 0, { model: 'model-b', block }]);
    for (const stopReason of [
      { kind: 'http_error', message, errorCode: 'tee_policy_blocked' },
      { kind: 'http_error', message, retryable: false },
    ]) expect(await send(stopReason)).toMatchObject({ sends: 1, aborts: 0 });
    // A request really stuck is still stopped and sent again once.
    expect(await send(undefined)).toMatchObject({ sends: 2, aborts: 1 });
  });

  it('a TEE refusal of an image is explained the same way, and Try again makes the same image', async () => {
    const { api, uiState, chatGenerateImage, chatAiSendStream } = setup({ image: async () => blocked });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    uiState.chatImageModelId = 'image-model';
    api.generateImage('a cat');
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block });
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream).not.toHaveBeenCalled();
  });

  const picture = { type: 'file', generated: true, attachmentId: 'image-1', mimeType: 'image/png', name: 'cat.png' };
  const imageModels = [model('model-a'), model('model-b'), { ...model('image-model', 'image'), supportsImages: true }, model('image-plain', 'image'), { ...model('image-edits', 'image'), supportsImages: true }];
  /** An image request for conv-1 refused in Private; with `editing`, one that edits the chat's last image. Later requests succeed. */
  async function refusedImage({ editing = false, on = 'image-model', refusal = blocked as unknown, stored = {} as Record<string, string> } = {}) {
    let refusals = 1;
    const chat = { ...conv('conv-1', 'model-b'), messages: (editing ? [{ role: 'user', content: 'a cat', createdAt: 1 }, { role: 'assistant', content: [picture], createdAt: 2 }] : []) as never[] };
    const context = setup({
      models: imageModels, conversations: [chat], stored,
      image: async () => (refusals-- > 0 ? refusal : { ok: true, user: { role: 'user', content: 'x' }, assistant: { role: 'assistant', content: 'done' } }),
    });
    privacyResource.setData(privacy('private'));
    await context.api.openConversation('conv-1');
    context.api.selectChatModel(on);
    context.api.generateImage('make it blue');
    await tick(20);
    expect(context.chatGenerateImage).toHaveBeenCalledTimes(1);
    if (refusal === blocked) expect(context.uiState.chatTeeNotice).toEqual({ model: 'image-model', block, ...(on.includes('@') ? { pinned: true } : {}) });
    return context;
  }

  it('an image refused for its TEE level can be tried again on another image model, once', async () => {
    const { api, uiState, chatGenerateImage, chatAiSendStream } = await refusedImage();
    api.selectChatModel('image-plain');
    expect(uiState.chatImageModelId).toBe('image-plain');
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(2);
    expect((chatGenerateImage.mock.calls as unknown[][])[1]![0]).toEqual({ conversationId: 'conv-1', prompt: 'make it blue', model: 'image-plain', requirePrivacy: 'private' });
    expect(uiState.chatTeeNotice).toBeNull();
    expect(uiState.chatMessages.filter((message) => (message as { role: string }).role === 'user')).toHaveLength(1);
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream).not.toHaveBeenCalled();
  });

  it('an image model picked while the refused request was still out is the one tried again', async () => {
    const answer = deferred<unknown>();
    const { api, uiState, chatGenerateImage } = setup({ models: imageModels, image: () => answer.promise });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.selectChatModel('image-model');
    api.generateImage('a cat');
    await tick(20);
    api.selectChatModel('image-plain');
    answer.resolve(blocked);
    await tick(20);
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });
    api.retryAfterPayment();
    await tick(20);
    expect((chatGenerateImage.mock.calls as unknown[][])[1]![0]).toMatchObject({ prompt: 'a cat', model: 'image-plain' });
  });

  it('back on the image model it was refused on, the notice reads as it did', async () => {
    const { api, uiState } = await refusedImage();
    api.selectChatModel('image-plain');
    api.selectChatModel('image-model');
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block });
  });

  it('a refused image is over once the chat picks a model that makes none', async () => {
    const { api, uiState, chatGenerateImage, chatAiSendStream } = await refusedImage();
    api.selectChatModel('model-a');
    expect(uiState.chatTeeNotice).toBeNull();
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(chatAiSendStream).not.toHaveBeenCalled();
  });

  const prompts = (uiState: { chatMessages: unknown[] }) => uiState.chatMessages.filter((message) => (message as { role: string }).role === 'user').map((message) => {
    const { content } = message as { content: string | Array<{ text?: string }> };
    return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  });
  const sent = { ...block, promptSent: true };
  const blockedAfterSending = { ...blocked, stopReason: { ...blocked.stopReason, teeBlock: sent } };

  it('a refused image is gone once dismissed, also one tried again, and takes no saved prompt with it', async () => {
    for (const tries of [1, 2]) {
      const { api, uiState, chatGenerateImage } = setup({ models: imageModels, image: async () => blocked, conversations: [{ ...conv('conv-1', 'model-b'), messages: [{ role: 'user', content: 'saved', createdAt: 1 }] as never[] }] });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.selectChatModel('image-model');
      api.generateImage('a cat');
      await tick(20);
      if (tries > 1) { api.retryAfterPayment(); await tick(20); }
      expect(chatGenerateImage).toHaveBeenCalledTimes(tries);
      expect(Object.keys((chatGenerateImage.mock.calls as unknown[][]).at(-1)![0] as object)).not.toContain('sendId');
      expect(prompts(uiState)).toEqual(['saved', 'a cat']);
      api.dismissFundsNotice();
      expect(prompts(uiState)).toEqual(['saved']);
    }
  });

  it('dismissing the TEE refusal of a run the chat did not start, such as Telegram\'s, takes no prompt off the screen', async () => {
    const { api, uiState, events } = setup({ conversations: [{ ...conv('conv-1', 'model-b'), messages: [{ role: 'user', content: 'saved', createdAt: 1 }] as never[] }] });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    events.error!({ conversationId: 'conv-1', error: blocked.error, stopReason: blocked.stopReason });
    await tick();
    expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });
    api.dismissFundsNotice();
    expect(uiState.chatTeeNotice).toBeNull();
    expect(prompts(uiState)).toEqual(['saved']);
  });

  for (const early of [false, true]) {
    it(`a refused image is over once the chat picks a text model ${early ? 'before' : 'after'} the refusal arrives, its prompt too unless that may have gone out`, async () => {
      for (const [answer, kept] of [[blocked, []], [blockedAfterSending, ['a cat']]] as const) {
        const reply = deferred<unknown>();
        const { api, uiState, chatGenerateImage, chatAiSendStream } = setup({ models: imageModels, image: () => reply.promise });
        privacyResource.setData(privacy('private'));
        await api.openConversation('conv-1');
        api.selectChatModel('image-model');
        api.generateImage('a cat');
        await tick(20);
        if (early) api.selectChatModel('model-a');
        reply.resolve(answer);
        await tick(20);
        if (!early) api.selectChatModel('model-a');
        expect(uiState.chatImageModelId).toBeNull();
        expect(uiState.chatError).toBe(early ? block.message : null);
        expect(uiState.chatTeeNotice).toBeNull();
        api.retryAfterPayment();
        await tick(20);
        expect(chatGenerateImage).toHaveBeenCalledTimes(1);
        expect(prompts(uiState)).toEqual(kept);
        api.sendMessage('hello');
        await tick(20);
        expect(prompts(uiState)).toEqual([...kept, 'hello']);
        expect(chatAiSendStream).toHaveBeenCalledTimes(1);
      }
    });
  }

  for (const [what, refusal] of [['a TEE refusal partway', blockedAfterSending], ['a stop for funds', lowFunds]] as const) {
    it(`Try again after ${what} is a new turn on screen, as it is in the saved chat`, async () => {
      const chat = conv('conv-1', 'model-b');
      const saved = chat.messages as unknown[];
      let answer: unknown = refusal;
      // As the runner does: a prompt that may have gone out stays in the session, and one sent again is added to it.
      const { api, uiState, chatAiSendStream } = setup({ conversations: [chat], send: async () => {
        saved.push({ role: 'user', content: 'hello', createdAt: Date.now() });
        return answer;
      } });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('hello');
      await tick(20);
      expect(prompts(uiState)).toEqual(['hello']);
      answer = { ok: true };
      api.retryAfterPayment();
      await tick(20);
      expect(chatAiSendStream).toHaveBeenCalledTimes(2);
      const live = prompts(uiState);
      expect(live).toEqual(['hello', 'hello']);
      api.startNewChat();
      await api.openConversation('conv-1');
      expect(prompts(uiState)).toEqual(live);
    });
  }

  it('Try again on a prompt that never went out keeps it one turn, on screen and in the saved chat', async () => {
    const chat = conv('conv-1', 'model-b');
    let answer: unknown = blocked;
    // As the runner does: the refused prompt is taken back out of the session.
    const { api, uiState } = setup({ conversations: [chat], send: async () => {
      if (answer !== blocked) (chat.messages as unknown[]).push({ role: 'user', content: 'hello', createdAt: Date.now() });
      return answer;
    } });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello');
    await tick(20);
    answer = { ok: true };
    api.retryAfterPayment();
    await tick(20);
    expect(prompts(uiState)).toEqual(['hello']);
    api.startNewChat();
    await api.openConversation('conv-1');
    expect(prompts(uiState)).toEqual(['hello']);
  });

  it('a held edit that was stopped is over once the chat picks a text model, also when the list it waited for arrives', async () => {
    const { api, uiState, bridge, chatGenerateImage } = await refusedImage({ editing: true });
    api.selectChatModel('image-edits');
    uiState.chatModelsPrivacyMode = 'sealed';
    const list = deferred<unknown>();
    (bridge as { chatListModels?: unknown }).chatListModels = () => list.promise;
    api.retryAfterPayment();
    await tick();
    await api.abortChat();
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });
    api.selectChatModel('model-a');
    list.resolve({ ok: true, privacy: 'private', data: imageModels });
    await tick(20);
    expect(uiState.chatTeeNotice).toBeNull();
    expect(uiState.chatImageModelId).toBeNull();
    expect(prompts(uiState)).toEqual(['a cat']);
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
  });

  it('a chat opened again shows the image model its Try again uses', async () => {
    const { api, uiState, chatGenerateImage } = await refusedImage();
    api.selectChatModel('image-plain');
    api.startNewChat();
    api.selectChatModel('model-a');
    expect(uiState.chatImageModelId).toBeNull();
    const opening = api.openConversation('conv-1');
    expect(uiState.chatImageModelId).toBe('image-plain');
    await opening;
    expect(uiState.chatImageModelId).toBe('image-plain');
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });
    api.retryAfterPayment();
    await tick(20);
    expect((chatGenerateImage.mock.calls as unknown[][])[1]![0]).toMatchObject({ prompt: 'make it blue', model: 'image-plain' });
  });

  it('an image model the list leaves out stays shown only while its refused request can be tried again', async () => {
    const { api, uiState, bridge } = await refusedImage();
    (bridge as { chatListModels?: unknown }).chatListModels = async () => ({ ok: true, privacy: 'private', data: [model('model-a'), model('model-b')] });
    await api.refreshChatModels({ force: true });
    expect(uiState.chatImageModelId).toBe('image-model');
    api.dismissFundsNotice();
    await api.refreshChatModels({ force: true });
    expect(uiState.chatImageModelId).toBeNull();
  });

  /** A refused image whose model the list has left out since. */
  async function refusedUnlisted(options: Parameters<typeof refusedImage>[0] = {}) {
    const context = await refusedImage(options);
    (context.bridge as { chatListModels?: unknown }).chatListModels = async () => ({ ok: true, privacy: 'private', data: [model('model-a'), model('model-b')] });
    await context.api.refreshChatModels({ force: true });
    initStore(context.uiState);
    return context;
  }
  /** The composer's button, which decides where a prompt goes. */
  const composer = () => {
    const html = renderToStaticMarkup(createElement(ChatView));
    return ['Generate image', 'Send message'].filter((label) => html.includes(`aria-label="${label}"`)).join();
  };

  for (const [way, chat] of [['Dismiss', 'conv-1'], ['deleting the chat', 'conv-2'], ['New chat', 'conv-2'], ['opening another chat', 'conv-0']] as const) {
    it(`after ${way} a prompt goes to the text model, not to an image model that is no longer listed`, async () => {
      const { api, uiState, bridge, conversations, chatGenerateImage, chatAiSendStream } = await refusedUnlisted();
      expect(composer()).toBe('Generate image');
      if (way === 'Dismiss') api.dismissFundsNotice();
      else if (way === 'New chat') api.startNewChat();
      else if (way === 'opening another chat') {
        conversations.push(conv('conv-0', 'model-a'));
        void api.openConversation('conv-0');
      } else {
        (bridge as { chatAiDeleteConversation?: unknown }).chatAiDeleteConversation = async () => ({ ok: true });
        await api.deleteConversation('conv-1');
      }
      expect(uiState.chatImageModelId).toBeNull();
      await tick(20);
      expect(composer()).toBe('Send message');
      api.sendMessage('follow up');
      await tick(20);
      expect(chatAiSendStream).toHaveBeenCalledTimes(1);
      expect((chatAiSendStream.mock.calls as unknown[][])[0]!.slice(0, 2)).toEqual([chat, 'follow up']);
      expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    });
  }

  const IMAGE_PIN = `${'a'.repeat(40)}@image-model`;
  const OTHER_IMAGE_PIN = `${'b'.repeat(40)}@image-model`;

  for (const [change, from, to] of [['Auto', IMAGE_PIN, 'image-model'], ['a pinned seller', 'image-model', IMAGE_PIN], ['another pinned seller', IMAGE_PIN, OTHER_IMAGE_PIN]] as const) {
    it(`${change} for an unlisted image model moves its Try again there and leaves the chat's text model`, async () => {
      const stored: Record<string, string> = {};
      const { api, uiState, chatAiSetModel, chatGenerateImage, chatAiSendStream } = await refusedUnlisted({ on: from, stored });
      const lastModel = stored['antseed:chat:lastModel'];
      api.selectChatModel(to);
      expect(uiState.chatSelectedModelId).toBe('model-b');
      expect(uiState.chatImageModelId).toBe(to);
      expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true, ...(from.includes('@') ? { pinned: true } : {}) });
      expect(composer()).toBe('Generate image');
      expect(chatAiSetModel).not.toHaveBeenCalled();
      expect(stored['antseed:chat:lastModel']).toBe(lastModel);
      api.retryAfterPayment();
      await tick(20);
      expect(chatGenerateImage).toHaveBeenCalledTimes(2);
      expect((chatGenerateImage.mock.calls as unknown[][])[1]![0]).toMatchObject({ prompt: 'make it blue', model: to });
      expect(chatAiSendStream).not.toHaveBeenCalled();
    });

    it(`${change} for an unlisted image model that lacked funds ends its Try again and leaves the chat's text model`, async () => {
      const stored: Record<string, string> = {};
      const { api, uiState, chatAiSetModel, chatGenerateImage, chatAiSendStream } = await refusedUnlisted({ on: from, refusal: lowFunds, stored });
      const lastModel = stored['antseed:chat:lastModel'];
      expect(uiState.chatFundsNotice).not.toBeNull();
      expect(composer()).toBe('Generate image');
      api.selectChatModel(to);
      expect(uiState.chatSelectedModelId).toBe('model-b');
      expect(uiState.chatImageModelId).toBeNull();
      expect(uiState.chatFundsNotice).toBeNull();
      expect(composer()).toBe('Send message');
      expect(chatAiSetModel).not.toHaveBeenCalled();
      expect(stored['antseed:chat:lastModel']).toBe(lastModel);
      api.sendMessage('follow up');
      await tick(20);
      expect((chatAiSendStream.mock.calls as unknown[][]).map((call) => call.slice(0, 3))).toEqual([['conv-1', 'follow up', 'model-b']]);
      expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    });
  }

  it('an unlisted image model is gone once its Try again was answered or stopped', async () => {
    for (const stop of [false, true]) {
      const { api, uiState, chatGenerateImage } = await refusedUnlisted();
      const reply = deferred<unknown>();
      chatGenerateImage.mockImplementation((() => reply.promise) as never);
      api.retryAfterPayment();
      await tick(20);
      expect(chatGenerateImage).toHaveBeenCalledTimes(2);
      if (stop) await api.abortChat();
      else reply.resolve({ ok: true, user: { role: 'user', content: 'x' }, assistant: { role: 'assistant', content: 'done' } });
      await tick(20);
      expect(uiState.chatImageModelId).toBeNull();
      expect(composer()).toBe('Send message');
    }
  });

  it('Home, which starts a new chat, shows the text model beside a chat whose Try again uses an unlisted image model', async () => {
    const { uiState } = await refusedUnlisted();
    expect(uiState.chatImageModelId).toBe('image-model');
    const html = renderToStaticMarkup(createElement(VprHomeView));
    expect(html).toContain('model-b');
    expect(html).not.toContain('image-model');
  });

  it('the composer makes images on an unlisted model only while its stop shows', () => {
    const state = createInitialUiState();
    state.chatImageModelId = 'image-model';
    initStore(state);
    expect(composer()).toBe('Send message');
    state.chatTeeNotice = { model: 'image-model', block } as never;
    expect(composer()).toBe('Generate image');
  });

  it('Dismiss also clears why Try again did not send an edit', async () => {
    const { api, uiState } = await refusedImage({ editing: true });
    api.selectChatModel('image-plain');
    api.retryAfterPayment();
    expect(uiState.chatError).toMatch(/can't edit images/);
    api.dismissFundsNotice();
    expect(uiState.chatError).toBeNull();
    expect(uiState.chatTeeNotice).toBeNull();
    expect(prompts(uiState)).toEqual(['a cat']);
  });

  it('a refused edit goes only to an image model that can edit, with its source image', async () => {
    const { api, uiState, chatGenerateImage } = await refusedImage({ editing: true });
    api.selectChatModel('image-plain');
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toBe("image-plain can't edit images, so this request wasn't sent. Pick an image model that can, then try again.");
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });

    api.selectChatModel('image-edits');
    expect(uiState.chatError).toBeNull();
    const listed = uiState.chatModels;
    uiState.chatModels = listed.filter((entry) => entry.id !== 'image-edits');
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toBe("Can't tell right now whether image-edits can edit images, so this request wasn't sent. Try again in a moment, or pick another image model.");

    uiState.chatModels = listed;
    api.retryAfterPayment();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(2);
    expect((chatGenerateImage.mock.calls as unknown[][])[1]![0]).toMatchObject({ prompt: 'make it blue', model: 'image-edits', sourceImageAttachmentId: 'image-1' });
  });

  /** conv-1, with an image made under Sealed whose sellers edit; `list` answers what Private's sellers can do. */
  async function followUpWhileSwitching(list: () => Promise<unknown>) {
    const chat = { ...conv('conv-1', 'model-b'), messages: [{ role: 'user', content: 'a cat', createdAt: 1 }, { role: 'assistant', content: [picture], createdAt: 2 }] as never[] };
    const context = setup({ models: imageModels, conversations: [chat] });
    privacyResource.setData(privacy('sealed'));
    await context.api.openConversation('conv-1');
    context.api.selectChatModel('image-model');
    context.uiState.chatModelsPrivacyMode = 'sealed';
    (context.bridge as { chatListModels?: unknown }).chatListModels = list;
    const settle = holdSwitchToPrivate();
    context.api.generateImage('make it blue');
    await tick();
    expect(prompts(context.uiState)).toEqual(['a cat', 'make it blue']);
    expect(context.chatGenerateImage).not.toHaveBeenCalled();
    settle();
    await tick(20);
    return context;
  }

  it('a follow-up sent while switching to Private makes a new image where only Sealed sellers edit, and edits where Private ones do', async () => {
    for (const edits of [false, true]) {
      const { uiState, chatGenerateImage } = await followUpWhileSwitching(async () => ({ ok: true, privacy: 'private', data: [model('model-b'), { ...model('image-model', 'image'), supportsImages: edits }] }));
      expect(chatGenerateImage).toHaveBeenCalledTimes(1);
      const request = (chatGenerateImage.mock.calls as unknown[][])[0]![0] as { prompt: string; sourceImageAttachmentId?: string; requirePrivacy: string };
      expect([request.sourceImageAttachmentId, request.requirePrivacy]).toEqual([edits ? 'image-1' : undefined, 'private']);
      // A new image is asked for with everything said so far, and the chat shows what was asked.
      if (edits) expect(request.prompt).toBe('make it blue');
      else expect(request.prompt).toMatch(/a cat[\s\S]*make it blue/);
      expect(prompts(uiState)).toEqual(['a cat', request.prompt]);
      expect(uiState.chatUnsentDrafts).toEqual({});
    }
  });

  it('a follow-up goes back to the composer, and says why, when nobody can tell whether its model edits in the new mode', async () => {
    for (const list of [async () => ({ ok: false, error: 'unreachable' }), async () => { throw new Error('unreachable'); }, async () => ({ ok: true, privacy: 'private', data: [model('model-b')] }),
      // The same id as a text model only: it says nothing of the image model.
      async () => ({ ok: true, privacy: 'private', data: [model('model-b'), model('image-model')] }), async () => ({ ok: true, privacy: 'private', data: [model('model-b'), { ...model('image-model'), supportsImages: true }] })]) {
      const { api, uiState, chatGenerateImage } = await followUpWhileSwitching(list);
      expect(chatGenerateImage).not.toHaveBeenCalled();
      expect(uiState.chatError).toBe("Can't tell right now whether image-model can edit images, so this request wasn't sent. Try again in a moment, or pick another image model.");
      expect(prompts(uiState)).toEqual(['a cat']);
      expect(uiState.chatUnsentDrafts).toEqual({ 'conv-1': 'make it blue' });
      expect(uiState.chatSending).toBe(false);
      api.takeUnsentDraft('conv-1');
      expect(uiState.chatUnsentDrafts).toEqual({});
    }
  });

  it('a TEE refusal keeps in its notice that it was about the pinned seller', async () => {
    for (const [selection, pinned] of [[`${'ab'.repeat(20)}@model-b`, true], ['model-b', undefined]] as const) {
      const { api, uiState } = setup({ send: async () => blocked, conversations: [conv('conv-1', selection)] });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('hello');
      await tick();
      expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block, ...(pinned ? { pinned } : {}) });
    }
  });

  it.each([['image', false], ['text', true]])('a refused edit is checked again after a privacy switch it waited for, and stays one to try again (now listed as %s)', async (type, supportsImages) => {
    const { api, uiState, bridge, chatGenerateImage } = await refusedImage({ editing: true });
    api.selectChatModel('image-edits');
    // The list on screen is Sealed's; Private's sellers of the replacement take no image input, or only as a text model.
    uiState.chatModelsPrivacyMode = 'sealed';
    (bridge as { chatListModels?: unknown }).chatListModels = async () => ({ ok: true, privacy: 'private', data: [model('model-b'), { ...model('image-edits', type), supportsImages }] });
    const settle = holdSwitchToPrivate();
    api.retryAfterPayment();
    await tick();
    settle();
    await tick(20);
    expect(chatGenerateImage).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/^image-edits can't edit images/);
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block, modelChanged: true });
    expect(uiState.chatSending).toBe(false);
  });

  for (const [state, listed, refusal] of [
    ['a refused edit', true, blocked], ['a refused edit whose model the new list leaves out', false, blocked], ['an edit that lacked funds', true, lowFunds],
  ] as const) {
    it(`${state} stays one to try again when a privacy switch moves the chat's text model`, async () => {
      const { api, uiState, bridge, chatAiSetModel, chatGenerateImage, chatAiSendStream } = await refusedImage({ editing: true, refusal });
      initStore(uiState);
      const { chatTeeNotice, chatFundsNotice } = uiState;
      // Only a TEE refusal says the prompt never left Private: otherwise the switch asks first.
      const agreed = refusal === lowFunds ? { historyAllowedIn: { mode: 'sealed', replies: [] } } : {};
      if (refusal === lowFunds) api.privacyModeChosen('sealed', { keepPrivateHistory: true, conversationId: 'conv-1' });
      // Sealed lists no seller of the chat's own text model.
      (bridge as { chatListModels?: unknown }).chatListModels = async () => ({
        ok: true, privacy: 'sealed', data: [model('model-a'), ...(listed ? [{ ...model('image-model', 'image'), supportsImages: true }] : [])],
      });
      privacyResource.setData(privacy('sealed'));
      await api.privacySwitchLanded('sealed');
      expect(uiState.chatSelectedModelId).toBe('model-a');
      expect(chatAiSetModel).toHaveBeenLastCalledWith('conv-1', 'model-a');

      expect(prompts(uiState)).toEqual(['a cat', 'make it blue']);
      expect(uiState.chatImageModelId).toBe('image-model');
      expect(uiState.chatTeeNotice).toEqual(chatTeeNotice);
      expect(uiState.chatFundsNotice).toEqual(chatFundsNotice);
      expect(composer()).toBe('Generate image');
      api.retryAfterPayment();
      await tick(20);
      expect((chatGenerateImage.mock.calls as unknown[][]).slice(1).map(([request]) => request)).toEqual([
        { conversationId: 'conv-1', prompt: 'make it blue', model: 'image-model', sourceImageAttachmentId: 'image-1', requirePrivacy: 'sealed', ...agreed },
      ]);
      expect(prompts(uiState)).toEqual(['a cat', 'make it blue']);
      expect(uiState.chatTeeNotice).toBeNull();
      expect(uiState.chatFundsNotice).toBeNull();
      expect(uiState.chatImageModelId).toBe(listed ? 'image-model' : null);
      expect(chatAiSendStream).not.toHaveBeenCalled();
    });
  }

  it('an edit kept through a privacy switch that moved the chat still ends with Dismiss', async () => {
    const { api, uiState, bridge } = await refusedImage({ editing: true });
    (bridge as { chatListModels?: unknown }).chatListModels = async () => ({ ok: true, privacy: 'sealed', data: [model('model-a')] });
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    expect(uiState.chatImageModelId).toBe('image-model');
    api.dismissFundsNotice();
    expect(prompts(uiState)).toEqual(['a cat']);
    expect(uiState.chatImageModelId).toBeNull();
    expect(uiState.chatTeeNotice).toBeNull();
  });

  const tier = (id: string, extra: object) => ({ ...model(id), ...extra });
  const closed = tier('closed-model', { teeTier: 'sealed', teeHasSealed: true });
  const open = tier('open-model', { teeTier: 'private', teeHasPrivate: true });

  it('Private leaves a chat on a model only Sealed sellers serve, so the screen can say why', async () => {
    let listed: unknown[] = [closed, open];
    const { api, uiState, chatAiSetModel } = setup({ models: [], conversations: [conv('conv-a', 'closed-model')], listModels: async () => ({ ok: true, data: listed }) });
    privacyResource.setData(privacy('sealed'));
    await api.refreshChatModels();
    await api.openConversation('conv-a');
    privacyResource.setData(privacy('private'));
    // Private's list can arrive before the switch has landed.
    listed = [open];
    await api.refreshChatModels({ force: true });
    await api.privacySwitchLanded('private');
    expect(uiState.chatSelectedModelId).toBe('closed-model');
    expect(chatAiSetModel).not.toHaveBeenCalled();
  });

  it('a chat Private moved goes back once Sealed lists its own model', async () => {
    const plain = model('closed-model', 'text', false);
    let listed: unknown[] = [open];
    const { api, uiState, chatAiSetModel } = setup({ models: [plain, open], conversations: [conv('conv-a', 'closed-model')], listModels: async () => ({ ok: true, data: listed }) });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    await api.privacySwitchLanded('private');
    expect(uiState.chatSelectedModelId).toBe('open-model');

    listed = [closed, open];
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    expect(uiState.chatSelectedModelId).toBe('closed-model');
    expect(chatAiSetModel).toHaveBeenLastCalledWith('conv-a', 'closed-model');
  });

  const PIN = 'a'.repeat(40);
  /** conv-a, pinned to a seller, was moved to open-model by Private, and is closed (unless `stayOpen`) when Sealed lands. */
  async function pinnedChatFromPrivateToSealed(sealedSellers: string[], stayOpen = false) {
    const pinned = `${PIN}@closed-model`;
    let listed: unknown[] = [open];
    const chats = [conv('conv-a', pinned), conv('conv-b', 'open-model')];
    const { api, uiState, bridge, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), open], conversations: chats, listModels: async () => ({ ok: true, data: listed }) });
    bridge.chatAiSetModel = vi.fn(async (id: string, service: string) => {
      const chat = chats.find((candidate) => candidate.id === id);
      if (chat) chat.service = service;
      return { ok: true };
    }) as typeof chatAiSetModel;
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    await api.privacySwitchLanded('private');
    expect(uiState.chatSelectedModelId).toBe('open-model');
    if (!stayOpen) await api.openConversation('conv-b');

    listed = [{ ...closed, sellers: sealedSellers.length, sellerIds: sealedSellers }, open];
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    if (!stayOpen) {
      expect(uiState.chatSelectedModelId).toBe('open-model');
      await api.openConversation('conv-a');
    }
    return { api, uiState, bridge, pinned, list: (next: unknown[]) => { listed = next; } };
  }

  it('a chat pinned to a seller Sealed leaves out gets its model back without the pin, and the pin once Anonymous', async () => {
    for (const stayOpen of [false, true]) {
      const { api, uiState, pinned, list } = await pinnedChatFromPrivateToSealed(['b'.repeat(40)], stayOpen);
      expect(uiState.chatSelectedModelId).toBe('closed-model');

      list([model('closed-model', 'text', false), open]);
      privacyResource.setData(privacy('anonymous'));
      await api.privacySwitchLanded('anonymous');
      expect(uiState.chatSelectedModelId).toBe(pinned);
    }
  });

  it('a closed chat pinned to a seller that qualifies for Sealed gets its pin back', async () => {
    const { uiState, pinned } = await pinnedChatFromPrivateToSealed([PIN, 'b'.repeat(40)]);
    expect(uiState.chatSelectedModelId).toBe(pinned);
  });

  it('an open chat and a new one keep a pin whose seller qualifies for Sealed', async () => {
    const { uiState, pinned } = await pinnedChatFromPrivateToSealed([PIN, 'b'.repeat(40)], true);
    expect(uiState.chatSelectedModelId).toBe(pinned);

    // As an older version saved it: uppercase, with 0x.
    const saved = `0x${PIN.toUpperCase()}@closed-model`;
    let listed: unknown[] = [open];
    const draft = setup({ models: [model('closed-model', 'text', false), open], conversations: [], listModels: async () => ({ ok: true, data: listed }) });
    privacyResource.setData(privacy('anonymous'));
    draft.api.startNewChatOnModel(saved);
    privacyResource.setData(privacy('private'));
    await draft.api.privacySwitchLanded('private');
    expect(draft.uiState.chatSelectedModelId).toBe('open-model');
    listed = [{ ...closed, sellers: 2, sellerIds: [PIN, 'b'.repeat(40)] }, open];
    privacyResource.setData(privacy('sealed'));
    await draft.api.privacySwitchLanded('sealed');
    expect(draft.uiState.chatSelectedModelId).toBe(saved);
  });

  it('a chat Private moved waits for a list read under Sealed, open or closed, and goes back by that one', async () => {
    for (const stayOpen of [false, true]) {
      const pinned = `${PIN}@closed-model`;
      let answer: unknown = { ok: true, privacy: 'private', data: [open] };
      const { api, uiState, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), open], conversations: [conv('conv-a', pinned), conv('conv-b', 'open-model')], listModels: async () => answer });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-a');
      await api.privacySwitchLanded('private');
      expect(chatAiSetModel).toHaveBeenLastCalledWith('conv-a', 'open-model');
      if (!stayOpen) await api.openConversation('conv-b');
      // The pinned seller shows up in Private's list later on.
      answer = { ok: true, privacy: 'private', data: [{ ...closed, sellerIds: [PIN] }, open] };
      await api.refreshChatModels({ force: true });
      chatAiSetModel.mockClear();

      answer = { ok: false, error: 'unreachable' };
      privacyResource.setData(privacy('sealed'));
      await api.privacySwitchLanded('sealed');
      expect(chatAiSetModel).not.toHaveBeenCalled();
      expect(uiState.chatSelectedModelId).toBe('open-model');

      answer = { ok: true, privacy: 'sealed', data: [{ ...closed, sellerIds: ['b'.repeat(40)] }, open] };
      await api.refreshChatModels({ force: true });
      expect(chatAiSetModel.mock.calls).toEqual([['conv-a', 'closed-model']]);
      expect(uiState.chatSelectedModelId).toBe(stayOpen ? 'closed-model' : 'open-model');
      // A later list with the pinned seller brings the pin back, once.
      answer = { ok: true, privacy: 'sealed', data: [{ ...closed, sellerIds: [PIN] }, open] };
      for (let read = 0; read < 2; read += 1) await api.refreshChatModels({ force: true });
      expect(chatAiSetModel.mock.calls).toEqual([['conv-a', 'closed-model'], ['conv-a', pinned]]);
    }
  });

  it('a pin missing from the first Sealed list comes back with a later one, while the chat is still where Sealed put it', async () => {
    for (const stayOpen of [false, true]) {
      const { api, uiState, bridge, pinned, list } = await pinnedChatFromPrivateToSealed(['b'.repeat(40)], stayOpen);
      const later = [{ ...closed, sellers: 2, sellerIds: ['b'.repeat(40), PIN] }, open];
      expect(uiState.chatSelectedModelId).toBe('closed-model');
      if (!stayOpen) await api.openConversation('conv-b');
      // Nothing new in this one, so nothing moves.
      await api.refreshChatModels({ force: true });
      const saves = vi.mocked(bridge.chatAiSetModel).mock.calls.length;
      list(later);
      for (let read = 0; read < 2; read += 1) await api.refreshChatModels({ force: true });
      expect(vi.mocked(bridge.chatAiSetModel).mock.calls.slice(saves)).toEqual([['conv-a', pinned]]);
      await api.openConversation('conv-a');
      expect(uiState.chatSelectedModelId).toBe(pinned);
    }

    // The model alone, chosen by the user since, is a choice: the pin stays away.
    const chosen = await pinnedChatFromPrivateToSealed(['b'.repeat(40)], true);
    chosen.api.selectChatModel('closed-model');
    chosen.list([{ ...closed, sellers: 1, sellerIds: [PIN] }, open]);
    await chosen.api.refreshChatModels({ force: true });
    expect(chosen.uiState.chatSelectedModelId).toBe('closed-model');
  });

  const B = 'b'.repeat(40);
  const sold = (sellers: string[], freeSellers: string[] = []) => ({ ...closed, sellers: sellers.length, sellerIds: sellers, free: freeSellers.length > 0, ...(freeSellers.length > 0 ? { freeSellerIds: freeSellers } : {}) });

  it('a pinned seller that comes back leaves an image to try again alone', async () => {
    const { api, uiState, bridge, pinned, list } = await pinnedChatFromPrivateToSealed([B], true);
    const image = model('image-model', 'image');
    list([sold([B]), open, image]);
    await api.refreshChatModels({ force: true });
    vi.mocked(bridge.chatGenerateImage).mockImplementation(async () => blocked);
    api.selectChatModel('image-model');
    api.generateImage('a cat');
    await tick(20);
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block });

    list([sold([B, PIN]), open, image]);
    await api.refreshChatModels({ force: true });
    expect(uiState.chatSelectedModelId).toBe(pinned);
    expect(uiState.chatImageModelId).toBe('image-model');
    expect(uiState.chatTeeNotice).toEqual({ model: 'image-model', block });
    api.retryAfterPayment();
    await tick(20);
    expect(vi.mocked(bridge.chatGenerateImage).mock.calls.map(([sent]) => (sent as { prompt: string }).prompt)).toEqual(['a cat', 'a cat']);
  });

  it('a pin comes back only once a request of the chat is over, also one that was stopped', async () => {
    for (const [mode, stop] of [['sealed', false], ['sealed', true], ['anonymous', false]] as const) {
      const { api, uiState, bridge, pinned, list } = await pinnedChatFromPrivateToSealed([B], true);
      const answer = deferred<unknown>();
      vi.mocked(bridge.chatAiSendStream).mockImplementation(() => answer.promise as never);
      api.sendMessage('hello');
      await tick(20);
      if (stop) void api.abortChat();
      const saves = vi.mocked(bridge.chatAiSetModel).mock.calls.length;
      list([sold([B, PIN]), open]);
      if (mode === 'anonymous') {
        privacyResource.setData(privacy('anonymous'));
        await api.privacySwitchLanded('anonymous');
      } else await api.refreshChatModels({ force: true });
      await tick();
      expect(vi.mocked(bridge.chatAiSetModel), `${mode} ${stop}`).toHaveBeenCalledTimes(saves);

      answer.resolve(stop ? { ok: false, error: 'Aborted' } : blocked);
      await tick(20);
      expect(vi.mocked(bridge.chatAiSetModel).mock.calls.slice(saves), `${mode} ${stop}`).toEqual([['conv-a', pinned]]);
      expect(uiState.chatSelectedModelId).toBe(pinned);
      // The note names the model that was refused, and says the chat is on another selection now.
      if (!stop) expect(uiState.chatTeeNotice).toMatchObject({ model: 'closed-model', modelChanged: true });
    }
  });

  it('a pin that comes back after a request that lacked funds leaves its note and Try again, which a model picked by hand ends', async () => {
    for (const [mode, usdc, pick] of [['sealed', '5', false], ['sealed', '0', false], ['anonymous', '5', false], ['sealed', '5', true]] as const) {
      const { api, uiState, bridge, pinned, list } = await pinnedChatFromPrivateToSealed([B], true);
      uiState.creditsTotalOwnedUsdc = usdc;
      const answer = deferred<unknown>();
      const send = vi.mocked(bridge.chatAiSendStream).mockImplementation(() => answer.promise as never);
      api.sendMessage('hello');
      await tick(20);
      list([sold([B, PIN], [PIN]), open]);
      if (mode === 'anonymous') {
        privacyResource.setData(privacy('anonymous'));
        // Nothing to agree to: only what comes after the refusal is tested here.
        api.privacyModeChosen('anonymous', { keepPrivateHistory: true, conversationId: 'conv-a' });
        await api.privacySwitchLanded('anonymous');
      } else await api.refreshChatModels({ force: true });
      answer.resolve(lowFunds);
      await tick(20);
      expect(uiState.chatSelectedModelId).toBe(pinned);
      expect(uiState.chatFundsNotice, `${mode} ${usdc}`).toMatchObject({ message: 'Too low.' });

      if (pick) api.selectChatModel('open-model');
      else expect(uiState.chatMessages).toHaveLength(1);
      expect(uiState.chatFundsNotice === null).toBe(pick);
      api.retryAfterPayment();
      await tick(20);
      expect(send.mock.calls.map((call) => (call as unknown[]).slice(0, 3))).toEqual([['conv-a', 'hello', 'closed-model'], ...(pick ? [] : [['conv-a', 'hello', pinned]])]);
    }
  });

  it('without funds a paid pin stays away, whether or not another seller is free, and a free one comes back', async () => {
    const { api, uiState, pinned, list } = await pinnedChatFromPrivateToSealed([B], true);
    uiState.creditsTotalOwnedUsdc = '0';
    for (const listed of [sold([PIN]), sold([PIN, B], [B])]) {
      list([listed, open]);
      await api.refreshChatModels({ force: true });
      expect(uiState.chatSelectedModelId).toBe('closed-model');
    }
    list([sold([PIN, B], [PIN]), open]);
    await api.refreshChatModels({ force: true });
    expect(uiState.chatSelectedModelId).toBe(pinned);
  });

  /** conv-a, pinned to a seller, was moved to open-model, free, by Private; its user has no funds. */
  async function brokeChatFromPrivate(stayOpen: boolean) {
    const freeOpen = { ...open, free: true };
    let listed: unknown[] = [freeOpen];
    const { api, uiState, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), freeOpen], conversations: [conv('conv-a', `${PIN}@closed-model`), conv('conv-b', 'open-model')], listModels: async () => ({ ok: true, data: listed }) });
    uiState.creditsTotalOwnedUsdc = '0';
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    await api.privacySwitchLanded('private');
    if (!stayOpen) await api.openConversation('conv-b');
    chatAiSetModel.mockClear();
    const land = async (first: object) => {
      listed = [first, freeOpen];
      privacyResource.setData(privacy('sealed'));
      await api.privacySwitchLanded('sealed');
    };
    const list = async (next: object) => {
      listed = [next, freeOpen];
      await api.refreshChatModels({ force: true });
    };
    return { api, uiState, chatAiSetModel, land, list };
  }

  it('without funds a chat stays on its free stand-in under Sealed until its own pinned seller is free', async () => {
    for (const stayOpen of [true, false]) {
      for (const first of [sold([B]), sold([B, PIN])]) {
        const { chatAiSetModel, land, list } = await brokeChatFromPrivate(stayOpen);
        await land(first);
        expect(chatAiSetModel.mock.calls.filter(([, id]) => id !== 'open-model')).toEqual([]);
        chatAiSetModel.mockClear();
        for (let read = 0; read < 2; read += 1) await list(sold([B, PIN], [PIN]));
        expect(chatAiSetModel.mock.calls).toEqual([['conv-a', `${PIN}@closed-model`]]);
      }
    }
  });

  it('a pin Anonymous gave back and Sealed left out again comes back with a later Sealed list, unless the user chose a model', async () => {
    for (const choose of [null, 'closed-model', 'open-model']) {
      const { api, uiState, pinned, list } = await pinnedChatFromPrivateToSealed([B], true);
      list([model('closed-model', 'text', false), open]);
      privacyResource.setData(privacy('anonymous'));
      await api.privacySwitchLanded('anonymous');
      expect(uiState.chatSelectedModelId).toBe(pinned);
      list([sold([B]), open]);
      privacyResource.setData(privacy('sealed'));
      await api.privacySwitchLanded('sealed');
      expect(uiState.chatSelectedModelId).toBe('closed-model');

      if (choose) api.selectChatModel(choose);
      list([sold([B, PIN]), open]);
      for (let read = 0; read < 2; read += 1) await api.refreshChatModels({ force: true });
      expect(uiState.chatSelectedModelId).toBe(choose ?? pinned);
    }
  });

  it('a later Sealed list moves no chat to a pin its user can\'t pay for', async () => {
    const { api, uiState, bridge, list } = await pinnedChatFromPrivateToSealed(['b'.repeat(40)], true);
    uiState.creditsTotalOwnedUsdc = '0';
    const saves = vi.mocked(bridge.chatAiSetModel).mock.calls.length;
    list([{ ...closed, sellers: 1, sellerIds: [PIN] }, { ...open, free: true }]);
    for (let read = 0; read < 2; read += 1) await api.refreshChatModels({ force: true });
    expect(vi.mocked(bridge.chatAiSetModel)).toHaveBeenCalledTimes(saves);
    expect(uiState.chatSelectedModelId).toBe('closed-model');
  });

  it('a Sealed list read that comes back after Private is on again moves no chat', async () => {
    const sealedList = deferred<unknown>();
    let answer: Promise<unknown> = Promise.resolve({ ok: true, privacy: 'private', data: [open] });
    const { api, uiState, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), open], conversations: [conv('conv-a', 'closed-model'), conv('conv-b', 'open-model')], listModels: () => answer });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    await api.privacySwitchLanded('private');
    await api.openConversation('conv-b');
    chatAiSetModel.mockClear();

    answer = sealedList.promise;
    privacyResource.setData(privacy('sealed'));
    const sealedLanding = api.privacySwitchLanded('sealed');
    privacyResource.setData(privacy('private'));
    const privateLanding = api.privacySwitchLanded('private');
    // Private now lists a Private seller of the chat's own model, which must not count as Sealed's answer.
    answer = Promise.resolve({ ok: true, privacy: 'private', data: [{ ...closed, teeHasPrivate: true }, open] });
    sealedList.resolve({ ok: true, privacy: 'sealed', data: [closed, open] });
    await Promise.all([sealedLanding, privateLanding]);
    await api.refreshChatModels({ force: true });
    expect(chatAiSetModel).not.toHaveBeenCalled();

    answer = Promise.resolve({ ok: true, privacy: 'sealed', data: [closed, open] });
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    expect(chatAiSetModel.mock.calls).toEqual([['conv-a', 'closed-model']]);
    expect(uiState.chatSelectedModelId).toBe('open-model');
  });

  it('a chat waits for this switch\'s own Sealed list when an earlier one is all there is', async () => {
    for (const stayOpen of [false, true]) {
      const pinned = `${PIN}@closed-model`;
      const failed = { ok: false, error: 'unreachable' };
      const sealedList = deferred<unknown>();
      let answer: Promise<unknown> = Promise.resolve({ ok: true, privacy: 'private', data: [open] });
      const { api, uiState, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), open], conversations: [conv('conv-a', pinned), conv('conv-b', 'open-model')], listModels: () => answer });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-a');
      await api.privacySwitchLanded('private');
      if (!stayOpen) await api.openConversation('conv-b');
      chatAiSetModel.mockClear();

      // Sealed's list lands once Private is on again, and Private's own read fails.
      answer = sealedList.promise;
      privacyResource.setData(privacy('sealed'));
      const sealedLanding = api.privacySwitchLanded('sealed');
      privacyResource.setData(privacy('private'));
      const privateLanding = api.privacySwitchLanded('private');
      answer = Promise.resolve(failed);
      sealedList.resolve({ ok: true, privacy: 'sealed', data: [{ ...closed, sellerIds: [PIN] }, open] });
      await Promise.all([sealedLanding, privateLanding]);

      privacyResource.setData(privacy('sealed'));
      await api.privacySwitchLanded('sealed');
      expect(uiState.chatModelsError).toBe('unreachable');
      expect(chatAiSetModel).not.toHaveBeenCalled();

      answer = Promise.resolve({ ok: true, privacy: 'sealed', data: [{ ...closed, sellerIds: ['b'.repeat(40)] }, open] });
      await api.refreshChatModels({ force: true });
      expect(chatAiSetModel.mock.calls).toEqual([['conv-a', 'closed-model']]);
      expect(uiState.chatSelectedModelId).toBe(stayOpen ? 'closed-model' : 'open-model');
    }
  });

  it('a chat started from Home on the model shown there takes no other chat\'s model later', async () => {
    let listed: unknown[] = [open];
    const { api, uiState, chatAiCreateConversation, chatAiSetModel } = setup({ models: [model('closed-model', 'text', false), open], conversations: [conv('conv-x', `${PIN}@closed-model`), conv('conv-y', 'open-model')], listModels: async () => ({ ok: true, data: listed }) });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-x');
    await api.privacySwitchLanded('private');
    await api.openConversation('conv-y');
    api.startNewChatOnModel('open-model');
    api.sendMessage('hello');
    await tick(20);
    expect(chatAiCreateConversation).toHaveBeenCalledWith('open-model');
    expect(uiState.chatActiveConversation).toBe('conv-3');

    listed = [{ ...closed, sellerIds: [PIN] }, open];
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    expect(uiState.chatSelectedModelId).toBe('open-model');
    expect(chatAiSetModel.mock.calls.filter((call) => (call as unknown[])[0] === 'conv-3')).toEqual([]);
  });

  /** Sealed is on and Private is asked for: the write is held until the returned function lets it through. */
  function holdSwitchToPrivate(): () => void {
    privacyResource.setData(privacy('sealed'));
    const write = deferred<unknown>();
    (window as unknown as { antseedDesktop: unknown }).antseedDesktop = { gatewaySetPrivacy: () => write.promise };
    void requestPrivacyMode('private');
    return () => write.resolve({ ok: true, privacy: privacy('private') });
  }

  it('a held Try again that was stopped comes back, on the model picked since, but not after a newer message', async () => {
    for (const kind of ['chat', 'image'] as const) {
      for (const newer of [true, false]) {
        let answer: unknown = blocked;
        const { api, uiState, chatAiSendStream, chatGenerateImage } = setup({ send: async () => answer, image: async () => answer });
        privacyResource.setData(privacy('private'));
        await api.openConversation('conv-1');
        uiState.chatImageModelId = 'image-model';
        if (kind === 'chat') api.sendMessage('describe');
        else api.generateImage('a cat');
        await tick(20);
        expect(uiState.chatTeeNotice).not.toBeNull();
        answer = { ok: true, user: { role: 'user', content: 'a cat' }, assistant: { role: 'assistant', content: 'done' } };

        const settle = holdSwitchToPrivate();
        api.retryAfterPayment();
        await tick();
        await api.abortChat();
        if (newer) api.sendMessage('new turn');
        else if (kind === 'chat') api.selectChatModel('model-a');
        await tick();
        settle();
        await tick(20);
        const calls = () => chatAiSendStream.mock.calls.length + chatGenerateImage.mock.calls.length;
        expect(calls()).toBe(newer ? 2 : 1);

        await api.openConversation('conv-1');
        if (!newer) {
          expect(uiState.chatTeeNotice).toMatchObject(kind === 'chat' ? { block, modelChanged: true } : { block });
          continue;
        }
        expect(uiState.chatTeeNotice).toBeNull();
        api.retryAfterPayment();
        await tick(20);
        expect(calls()).toBe(2);
      }
    }
  });

  it('Try again pressed while switching to Private is not sent in Sealed when the switch fails', async () => {
    for (const kind of ['chat', 'image'] as const) {
      let answer: unknown = blocked;
      const { api, uiState, chatAiSendStream, chatGenerateImage } = setup({ send: async () => answer, image: async () => answer });
      const sent = kind === 'chat' ? chatAiSendStream : chatGenerateImage;
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      uiState.chatImageModelId = 'image-model';
      if (kind === 'chat') api.sendMessage('hello');
      else api.generateImage('a cat');
      await tick(20);
      if (kind === 'chat') api.selectChatModel('model-a');
      const notice = uiState.chatTeeNotice;
      expect(notice).not.toBeNull();

      answer = { ok: true, user: { role: 'user', content: 'a cat' }, assistant: { role: 'assistant', content: 'done' } };
      privacyResource.setData(privacy('sealed'));
      const write = deferred<unknown>();
      (window as unknown as { antseedDesktop: unknown }).antseedDesktop = {
        gatewaySetPrivacy: () => write.promise,
        gatewayGetPrivacy: async () => ({ ok: true, privacy: privacy('sealed') }),
      };
      void requestPrivacyMode('private');
      api.retryAfterPayment();
      await tick();
      expect(uiState.chatThinkingPhase).toBe('Switching to Private (TEE)');
      write.resolve({ ok: false, error: 'policy write failed' });
      await tick(20);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(uiState.chatError).toMatch(/Private \(TEE\) couldn.t be turned on/);
      expect(uiState.chatTeeNotice).toEqual(notice);

      // Pressed again with Sealed on screen, it is the user's choice.
      api.retryAfterPayment();
      await tick(20);
      expect(sent).toHaveBeenCalledTimes(2);
    }
  });

  describe('Try again on a prompt with an image', () => {
    const picture = { attachmentId: 'image-1', name: 'photo.png', mimeType: 'image/png', size: 5, kind: 'image', status: 'ready', image: { data: 'aW1n', mimeType: 'image/png' } };
    const seeing = (id: string) => ({ ...model(id), supportsImages: true });
    async function refusedWithImage(models: unknown[], first: unknown) {
      const state = { answer: first };
      const chat = setup({ send: async () => state.answer, models, conversations: [conv('conv-1', 'model-b')] });
      chat.bridge.chatPrepareAttachments = (async () => ({ ok: true, data: [picture] })) as never;
      privacyResource.setData(privacy('private'));
      await chat.api.openConversation('conv-1');
      chat.api.sendMessage('describe', [{ id: 'raw-1', name: 'photo.png', mimeType: 'image/png', size: 5, base64: 'aW1n' }] as never);
      await tick(20);
      state.answer = { ok: true };
      return chat;
    }

    it('is held back on a replacement that takes no images, and goes out with the image on one that does', async () => {
      const { api, uiState, chatAiSendStream } = await refusedWithImage([seeing('model-b'), model('model-a'), seeing('model-c')], blocked);
      api.selectChatModel('model-a');
      api.retryAfterPayment();
      await tick(20);
      expect(chatAiSendStream).toHaveBeenCalledTimes(1);
      expect(uiState.chatError).toMatch(/model-a doesn.t accept images/);
      expect(uiState.chatTeeNotice).not.toBeNull();

      api.selectChatModel('model-c');
      expect(uiState.chatError).toBeNull();
      api.retryAfterPayment();
      await tick(20);
      expect(chatAiSendStream.mock.calls[1]?.slice(0, 4)).toEqual(['conv-1', 'describe', 'model-c', [picture]]);
    });

    it('is held back when the replacement stops taking images, or can\'t be looked up, while a switch holds it', async () => {
      const both = [seeing('model-b'), seeing('model-c')];
      for (const [later, reason] of [
        [[seeing('model-b'), model('model-c')], /model-c doesn.t accept images/],
        [[seeing('model-b')], /whether model-c accepts images/],
      ] as const) {
        const { api, uiState, chatAiSendStream } = await refusedWithImage(both, blocked);
        api.selectChatModel('model-c');
        const settle = holdSwitchToPrivate();
        api.retryAfterPayment();
        await tick();
        uiState.chatModels = [...later] as never;
        settle();
        await tick(20);
        expect(chatAiSendStream).toHaveBeenCalledTimes(1);
        expect(uiState.chatError).toMatch(reason);
        expect(uiState.chatTeeNotice).toMatchObject({ modelChanged: true });
        // It never left, so the chat's history isn't Private's.
        expect(uiState.chatPrivacyByConversation).toEqual({});
        // Pressed again on the same list, it is still held back.
        api.retryAfterPayment();
        await tick(20);
        expect(chatAiSendStream).toHaveBeenCalledTimes(1);

        uiState.chatModels = both as never;
        api.retryAfterPayment();
        await tick(20);
        expect(chatAiSendStream.mock.calls[1]?.slice(0, 4)).toEqual(['conv-1', 'describe', 'model-c', [picture]]);
      }
    });

    it('goes by the list of the mode it goes out in, not the one before the switch', async () => {
      for (const [list, sends] of [
        [{ ok: true, privacy: 'private', data: [seeing('model-b'), seeing('model-c')] }, 2],
        [{ ok: true, privacy: 'private', data: [seeing('model-b'), model('model-c')] }, 1],
        [{ ok: false, error: 'unreachable' }, 1],
      ] as const) {
        const { api, uiState, bridge, chatAiSendStream } = await refusedWithImage([seeing('model-b'), seeing('model-c')], blocked);
        api.selectChatModel('model-c');
        uiState.chatModelsPrivacyMode = 'sealed';
        (bridge as { chatListModels?: unknown }).chatListModels = async () => list;
        const settle = holdSwitchToPrivate();
        api.retryAfterPayment();
        await tick();
        settle();
        await tick(20);
        expect(chatAiSendStream).toHaveBeenCalledTimes(sends);
        expect(uiState.chatTeeNotice === null).toBe(sends === 2);
      }
    });

    it('on the model it was written for, is held back only when that one stopped taking images since', async () => {
      for (const [later, sends] of [[[model('model-b')], 1], [[model('model-a')], 2]] as const) {
        const { api, uiState, chatAiSendStream } = await refusedWithImage([seeing('model-b')], blocked);
        const settle = holdSwitchToPrivate();
        api.retryAfterPayment();
        await tick();
        uiState.chatModels = [...later] as never;
        settle();
        await tick(20);
        expect(chatAiSendStream).toHaveBeenCalledTimes(sends);
        expect(uiState.chatTeeNotice === null).toBe(sends === 2);
      }
    });

    it('goes out on the model it was written for, with the same warning as the first time', async () => {
      const { api, uiState, chatAiSendStream } = await refusedWithImage([model('model-b')], lowFunds);
      expect(uiState.chatFundsNotice).not.toBeNull();
      api.retryAfterPayment();
      await tick(20);
      expect(chatAiSendStream).toHaveBeenCalledTimes(2);
      expect(uiState.chatError).toMatch(/model-b doesn.t accept images\. Sending without image input/);
    });
  });

  it('going back to the refused selection, pin included, explains it as before', async () => {
    for (const refused of ['model-b', `${PIN}@model-b`]) {
      const { api, uiState } = setup({ send: async () => blocked, conversations: [conv('conv-1', refused)] });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('hello');
      await tick(20);
      const other = refused === 'model-b' ? `${PIN}@model-b` : 'model-b';
      for (const pick of ['model-a', other]) {
        api.selectChatModel(pick);
        expect(uiState.chatTeeNotice).toMatchObject({ modelChanged: true });
      }
      api.selectChatModel(refused);
      expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block, ...(refused === 'model-b' ? {} : { pinned: true }) });
    }
  });

  it('a refused prompt and its files go out again on the model picked instead, through the privacy checks', async () => {
    let answer: unknown = blocked;
    const { api, uiState, bridge, chatAiSendStream } = setup({ send: async () => answer });
    const file = { attachmentId: 'file-1', name: 'notes.txt', mimeType: 'text/plain', size: 5, kind: 'text', status: 'ready', text: 'notes' };
    bridge.chatPrepareAttachments = (async () => ({ ok: true, data: [file] })) as never;
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-1');
    api.sendMessage('hello', [{ id: 'raw-1', name: 'notes.txt', mimeType: 'text/plain', size: 5, base64: 'bm90ZXM=' }] as never);
    await tick(20);
    expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });

    // Browse, then a pick: nothing goes out by itself, and Try again is still on screen.
    api.selectChatModel('model-a');
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block, modelChanged: true });

    // The checks still hold it back: the chat went out in Private before, and Private is off now.
    uiState.chatPrivacyByConversation = { 'conv-1': 'private' };
    privacyResource.setData(privacy('sealed'));
    api.retryAfterPayment();
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(1);
    expect(uiState.chatError).toMatch(/sent in Private/);
    expect(uiState.chatTeeNotice).not.toBeNull();

    answer = { ok: true };
    privacyResource.setData(privacy('private'));
    api.retryAfterPayment();
    await tick(20);
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
    expect(chatAiSendStream.mock.calls[1]?.slice(0, 4)).toEqual(['conv-1', 'hello', 'model-a', [file]]);
    expect(chatAiSendStream.mock.calls[1]?.[5]).toMatchObject({ requirePrivacy: 'private' });
    expect(uiState.chatTeeNotice).toBeNull();
    api.retryAfterPayment();
    await tick();
    expect(chatAiSendStream).toHaveBeenCalledTimes(2);
  });

  describe('a refusal reported by both the answer and the error event', () => {
    const history = [{ role: 'user', content: 'older', createdAt: 1 }, { role: 'assistant', content: 'answer', createdAt: 2 }];
    const ORDERS = [['event', 'answer'], ['answer', 'event']] as const;
    /** A chat whose sends are answered, and their error events raised, when the test says so. */
    async function openChat(messages: unknown[] = history) {
      const answers: Array<(value: unknown) => void> = [];
      const chat = setup({
        send: () => new Promise((resolve) => { answers.push(resolve); }),
        conversations: [{ ...conv('conv-1', 'model-b'), messages: messages as never[] }, conv('conv-2', 'model-b')],
      });
      privacyResource.setData(privacy('private'));
      await chat.api.openConversation('conv-1');
      const sendIdOf = (index: number) => (chat.chatAiSendStream.mock.calls[index]?.[5] as { sendId: number }).sendId;
      const report = async (index: number, by: 'event' | 'answer', refusal: { error: string; stopReason?: unknown } = blocked): Promise<void> => {
        if (by === 'answer') answers[index]!({ ...refusal, ok: false });
        else chat.events.error!({ conversationId: 'conv-1', error: refusal.error, stopReason: refusal.stopReason, sendId: sendIdOf(index) });
        await tick();
      };
      return {
        ...chat,
        report,
        answer: async (index: number) => { answers[index]!({ ok: true }); await tick(); },
        finish: async (index: number) => {
          chat.events.done!({ conversationId: 'conv-1', sendId: sendIdOf(index) });
          answers[index]!({ ok: true });
          await tick();
        },
        prompts: () => chat.chatAiSendStream.mock.calls.map((call) => (call as unknown[])[1]),
        shown: () => (chat.uiState.chatMessages as Array<{ role: string; content: string | Array<{ text?: string }> }>)
          .map(({ content }) => (typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''))),
      };
    }

    it('leaves the failure of a run the chat did not start, such as Telegram\'s, to be shown on its own', async () => {
      const { api, uiState, events, report } = await openChat();
      const other = { conversationId: 'conv-1', error: 'The other run failed', stopReason: { kind: 'network_error', message: 'The other run failed' } };
      api.sendMessage('new');
      await tick();
      for (const by of ORDERS[0]) await report(0, by, { error: 'The send failed' });
      expect(uiState.chatError).toContain('The send failed');
      events.error!(other);
      await tick();
      expect(uiState.chatError).toContain('The other run failed');
      // Each such run is one of its own: none is taken for a repeat of the last.
      events.error!({ ...other, stopReason: { ...other.stopReason, message: 'It failed again' } });
      await tick();
      expect(uiState.chatError).toContain('It failed again');
    });

    for (const order of ORDERS) {
      const first = `${order[0]} first`;

      it(`Try again sends the refused prompt, not an older one, however often it is refused (${first})`, async () => {
        for (const messages of [history, []]) {
          const before = messages.map(({ content }) => content);
          const { api, uiState, report, answer, prompts, shown } = await openChat(messages);
          api.sendMessage('new refused');
          await tick();
          expect(shown()).toEqual([...before, 'new refused']);
          for (const attempt of [0, 1]) {
            for (const by of order) {
              await report(attempt, by);
              // From the first report on. The prompt stays on screen, once, to be tried again.
              expect(shown()).toEqual([...before, 'new refused']);
              expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });
              expect(uiState.chatPrivacyByConversation).toEqual({});
            }
            api.retryAfterPayment();
            await tick();
            expect(shown()).toEqual([...before, 'new refused']);
          }
          await answer(2);
          expect(prompts()).toEqual(['new refused', 'new refused', 'new refused']);
          expect(shown()).toEqual([...before, 'new refused']);
          expect(uiState.chatTeeNotice).toBeNull();
        }
      });

      it(`Try again between the two reports sends the prompt once, and the second one leaves it alone (${first})`, async () => {
        const { api, uiState, report, answer, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        await report(0, order[0]);
        api.retryAfterPayment();
        await tick();
        await report(0, order[1]);
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
        expect(uiState.chatTeeNotice).toBeNull();
        expect(uiState.chatSending).toBe(true);
        await answer(1);
        expect(prompts()).toEqual(['new refused', 'new refused']);
      });

      it(`a message sent between the two reports keeps its place, its privacy mark and its state (${first})`, async () => {
        const { api, uiState, report, finish, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        await report(0, order[0]);
        api.sendMessage('follow-up');
        await tick();
        await report(0, order[1]);
        expect(shown()).toEqual(['older', 'answer', 'follow-up']);
        expect(uiState.chatSending).toBe(true);
        await finish(1);
        expect(uiState.chatTeeNotice).toBeNull();
        expect(uiState.chatPrivacyByConversation).toEqual({ 'conv-1': 'private' });
        expect(prompts()).toEqual(['new refused', 'follow-up']);
      });

      it(`the refused prompt keeps its files (${first})`, async () => {
        const file = { attachmentId: 'file-1', name: 'notes.txt', mimeType: 'text/plain', size: 5, kind: 'text', status: 'ready', text: 'notes' };
        const { api, bridge, chatAiSendStream, report, shown } = await openChat();
        bridge.chatPrepareAttachments = (async () => ({ ok: true, data: [file] })) as never;
        api.sendMessage('read this', [{ id: 'raw-1', name: 'notes.txt', mimeType: 'text/plain', size: 5, base64: 'bm90ZXM=' }] as never);
        await tick();
        for (const by of order) await report(0, by);
        api.retryAfterPayment();
        await tick();
        expect(shown()).toHaveLength(3);
        expect(chatAiSendStream.mock.calls[1]?.slice(0, 4)).toEqual(['conv-1', 'read this', 'model-b', [file]]);
      });

      it(`a refusal that arrives while another chat is open waits in its own (${first})`, async () => {
        const { api, uiState, report, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        await api.openConversation('conv-2');
        await report(0, order[0]);
        await api.openConversation('conv-1');
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
        await api.openConversation('conv-2');
        await report(0, order[1]);
        expect([uiState.chatTeeNotice, shown()]).toEqual([null, []]);

        await api.openConversation('conv-1');
        expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });
        api.retryAfterPayment();
        await tick();
        expect(prompts()).toEqual(['new refused', 'new refused']);
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
      });
    }

    it('an event that comes after a newer message was refused or answered changes nothing', async () => {
      for (const newer of ['refused', 'answered'] as const) {
        const { api, uiState, report, finish, prompts, shown } = await openChat();
        api.sendMessage('first');
        await tick();
        await report(0, 'answer');
        api.sendMessage('second');
        await tick();
        if (newer === 'refused') await report(1, 'answer');
        else await finish(1);
        await report(0, 'event');
        expect(shown()).toEqual(['older', 'answer', 'second']);
        expect(uiState.chatTeeNotice === null).toBe(newer === 'answered');
        api.retryAfterPayment();
        await tick();
        expect(prompts()).toEqual(['first', 'second', ...(newer === 'refused' ? ['second'] : [])]);
      }
    });

    it('a stopped prompt that turns out refused can be tried again, and is gone once dismissed', async () => {
      for (const order of ORDERS) {
        const { api, uiState, report, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        await api.abortChat();
        for (const by of order) await report(0, by);
        expect(uiState.chatTeeNotice).not.toBeNull();
        api.retryAfterPayment();
        await tick();
        expect(prompts()).toEqual(['new refused', 'new refused']);
        for (const by of order) await report(1, by);
        api.dismissFundsNotice();
        expect(shown()).toEqual(['older', 'answer']);
      }
    });

    it('a prompt first stopped for funds stays, and the turn Try again added is the one a dismissal takes off once refused', async () => {
      for (const order of ORDERS) {
        const { api, uiState, report, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        for (const by of order) await report(0, by, lowFunds);
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
        expect(uiState.chatFundsNotice).not.toBeNull();
        api.retryAfterPayment();
        await tick();
        for (const by of order) await report(1, by);
        api.retryAfterPayment();
        await tick();
        expect(prompts()).toEqual(['new refused', 'new refused', 'new refused']);
        // The one stopped for funds is in the saved chat; the refused one is not, so it is sent again in place.
        expect(shown()).toEqual(['older', 'answer', 'new refused', 'new refused']);
        for (const by of order) await report(2, by);
        api.dismissFundsNotice();
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
      }
    });

    it('a dismissal between the two reports is not undone by the second, and a late one repeats nothing', async () => {
      for (const order of ORDERS) {
        const { api, uiState, report, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        await report(0, order[0]);
        api.dismissFundsNotice();
        for (const by of [order[1], 'event', 'event'] as const) await report(0, by);
        expect(uiState.chatTeeNotice).toBeNull();
        expect(shown()).toEqual(['older', 'answer']);
      }
    });

    it('a refused prompt never on screen is not replaced by an older one on Try again', async () => {
      for (const order of ORDERS) {
        const { api, uiState, report, prompts, shown } = await openChat();
        api.sendMessage('new refused');
        await tick();
        // As when the chat was read again from its history, which doesn't have it.
        await api.abortChat();
        await api.openConversation('conv-1');
        expect(shown()).toEqual(['older', 'answer']);
        for (const by of order) await report(0, by);
        expect(uiState.chatTeeNotice).not.toBeNull();
        api.retryAfterPayment();
        await tick();
        expect(prompts()).toEqual(['new refused', 'new refused']);
        expect(shown()).toEqual(['older', 'answer', 'new refused']);
      }
    });

    it('a model the chat got while its image was out is not taken for the refused one, so Try again holds the image back', async () => {
      const image = { attachmentId: 'file-1', name: 'cat.png', mimeType: 'image/png', size: 5, kind: 'image', status: 'ready' };
      for (const order of ORDERS) {
        const { api, uiState, bridge, chatAiSendStream, report } = await openChat();
        uiState.chatModels = [{ ...model('model-b'), supportsImages: true }, model('model-c')] as never;
        bridge.chatPrepareAttachments = (async () => ({ ok: true, data: [image] })) as never;
        api.sendMessage('what is this', [{ id: 'raw-1', name: 'cat.png', mimeType: 'image/png', size: 5, base64: 'cG5n' }] as never);
        await tick();
        api.selectChatModel('model-c');
        for (const by of order) await report(0, by);
        expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block, modelChanged: true });

        api.retryAfterPayment();
        await tick();
        expect(chatAiSendStream).toHaveBeenCalledTimes(1);
        expect(uiState.chatError).toMatch(/model-c doesn't accept images, so this message wasn't sent/);
        expect(uiState.chatTeeNotice).not.toBeNull();

        api.selectChatModel('model-b');
        expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block });
        api.retryAfterPayment();
        await tick();
        expect(chatAiSendStream.mock.calls[1]?.slice(0, 4)).toEqual(['conv-1', 'what is this', 'model-b', [image]]);
      }
    });

    it('a pinned seller given back while an image is out is not taken for the refused one either', async () => {
      for (const order of ORDERS) {
        const { api, uiState, report } = await openChat();
        uiState.chatModels = [{ ...model('model-b'), sellers: 1, sellerIds: ['a'.repeat(40)] }] as never;
        api.sendMessage('hello');
        await tick();
        api.selectChatModel(`${'a'.repeat(40)}@model-b`);
        for (const by of order) await report(0, by);
        expect(uiState.chatTeeNotice).toEqual({ model: 'model-b', block, modelChanged: true });
      }
    });

    it('an automatic Sealed catalog restoration while an image request is in flight still holds back an incompatible Try again, for TEE and funds notices', async () => {
      const image = { attachmentId: 'file-1', name: 'cat.png', mimeType: 'image/png', size: 5, kind: 'image', status: 'ready' };
      const vision = { ...model('open-model'), supportsImages: true };
      const textOnlyPinned = { ...model('closed-model'), sellers: 1, sellerIds: [PIN], supportsImages: false };
      for (const order of ORDERS) {
        for (const kind of ['tee', 'funds'] as const) {
          let listed: ChatModel[] = [vision];
          let currentPrivacy: GatewayPrivacyMode = 'private';
          const sends: Array<{ sendId?: number; resolve: (value: unknown) => void }> = [];
          const { api, uiState, bridge, chatAiSendStream, events } = setup({
            models: [textOnlyPinned, vision],
            conversations: [conv('conv-a', `${PIN}@closed-model`)],
            listModels: async () => ({ ok: true, privacy: currentPrivacy, data: listed }),
            send: (_convId, _content, _modelId, _attachments, _perm, opts) =>
              new Promise((resolve) => { sends.push({ sendId: opts?.sendId, resolve }); }),
          });
          bridge.chatPrepareAttachments = (async () => ({ ok: true, data: [image] })) as never;
          // Private moves conv-a from pinned text-only closed-model to image-capable open-model.
          privacyResource.setData(privacy('private'));
          await api.openConversation('conv-a');
          await api.privacySwitchLanded('private');
          expect(uiState.chatSelectedModelId).toBe('open-model');

          // Switch to Sealed with closed-model still absent from the first list so conv-a stays on open-model.
          currentPrivacy = 'sealed';
          privacyResource.setData(privacy('sealed'));
          await api.privacySwitchLanded('sealed');
          expect(uiState.chatSelectedModelId).toBe('open-model');

          // Send an image on open-model; while it is in flight, Sealed's catalog brings pinned text-only closed-model back.
          api.sendMessage('describe this', [{ id: 'raw-1', name: 'cat.png', mimeType: 'image/png', size: 5, base64: 'cG5n' }] as never);
          await tick();
          expect(sends).toHaveLength(1);
          listed = [textOnlyPinned, vision];
          await api.refreshChatModels({ force: true });

          const failure = kind === 'tee'
            ? blocked
            : { ok: false, error: 'Insufficient balance', stopReason: { kind: 'payment_required', message: 'Insufficient balance', errorCode: 'insufficient_balance' } };
          for (const by of order) {
            if (by === 'event') events.error?.({ conversationId: 'conv-a', error: failure.error, stopReason: failure.stopReason, sendId: sends[0]!.sendId });
            else sends[0]!.resolve(failure);
            await tick();
          }

          // Automatic restoration moved conv-a back to pinned text-only closed-model once the request ended.
          expect(uiState.chatSelectedModelId).toBe(`${PIN}@closed-model`);
          if (kind === 'tee') expect(uiState.chatTeeNotice).toEqual({ model: 'open-model', block, modelChanged: true });
          else expect(uiState.chatFundsNotice).not.toBeNull();

          // Try again must hold the image back instead of dropping it onto text-only closed-model.
          api.retryAfterPayment();
          await tick();
          expect(chatAiSendStream).toHaveBeenCalledTimes(1);
          expect(uiState.chatError).toMatch(/closed-model doesn't accept images, so this message wasn't sent/);
        }
      }
    });
  });

  it('a refused prompt kept for another model belongs to its chat, and a new message or Dismiss ends it', async () => {
    for (const end of ['message', 'dismiss'] as const) {
      let answer: unknown = blocked;
      const { api, uiState, chatAiSendStream } = setup({ send: async () => answer, conversations: [conv('conv-1', 'model-b'), conv('conv-2', 'model-b')] });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('hello');
      await tick(20);
      api.selectChatModel('model-a');
      await api.openConversation('conv-2');
      expect(uiState.chatTeeNotice).toBeNull();
      api.retryAfterPayment();
      await tick();
      expect(chatAiSendStream).toHaveBeenCalledTimes(1);

      await api.openConversation('conv-1');
      expect(uiState.chatTeeNotice).not.toBeNull();
      answer = { ok: true };
      if (end === 'message') api.sendMessage('something else');
      else api.dismissFundsNotice();
      await tick(20);
      expect(uiState.chatTeeNotice).toBeNull();
      const sends = chatAiSendStream.mock.calls.length;
      api.retryAfterPayment();
      await tick();
      expect(chatAiSendStream).toHaveBeenCalledTimes(sends);
    }
  });

  it('a prompt refused unsent stays on screen to try again, and is gone once dismissed or replaced', async () => {
    const texts = (messages: unknown[]) => (messages as Array<{ content: unknown }>).map((message) => JSON.stringify(message.content));
    for (const [end, left] of [['message', 1], ['image', 1], ['dismiss', 0], ['retry', 1]] as const) {
      let answer: unknown = blocked;
      const { api, uiState } = setup({ send: async () => answer });
      privacyResource.setData(privacy('private'));
      await api.openConversation('conv-1');
      api.sendMessage('my private question');
      await tick(20);
      expect(texts(uiState.chatMessages)).toEqual([expect.stringContaining('my private question')]);

      answer = { ok: true };
      privacyResource.setData(privacy(end === 'retry' ? 'private' : 'anonymous'));
      uiState.chatImageModelId = 'image-model';
      if (end === 'message') api.sendMessage('something else');
      else if (end === 'image') api.generateImage('a cat');
      else if (end === 'dismiss') api.dismissFundsNotice();
      else api.retryAfterPayment();
      await tick(20);
      const prompts = texts(uiState.chatMessages.filter((message) => (message as { role: string }).role === 'user'));
      expect(prompts, end).toHaveLength(left);
      expect(prompts.join().includes('my private question'), end).toBe(end === 'retry');
    }

    // One that may have gone out is part of the chat, whatever follows.
    const sent = setup({ send: async () => ({ ...blocked, stopReason: { ...blocked.stopReason, teeBlock: { ...block, promptSent: true } } }) });
    privacyResource.setData(privacy('private'));
    await sent.api.openConversation('conv-1');
    sent.api.sendMessage('my private question');
    await tick(20);
    sent.api.dismissFundsNotice();
    expect(texts(sent.uiState.chatMessages)).toHaveLength(1);
  });

  it('a prompt refused in a chat Private had moved can still go out once Sealed gives the chat its model back', async () => {
    let answer: unknown = blocked;
    let listed: unknown[] = [open];
    const { api, uiState, chatAiSendStream } = setup({ send: async () => answer, models: [model('closed-model', 'text', false), open], conversations: [conv('conv-a', 'closed-model')], listModels: async () => ({ ok: true, data: listed }) });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    await api.privacySwitchLanded('private');
    api.sendMessage('hello');
    await tick(20);
    expect(uiState.chatTeeNotice).not.toBeNull();

    answer = { ok: true };
    listed = [closed, open];
    privacyResource.setData(privacy('sealed'));
    await api.privacySwitchLanded('sealed');
    expect(uiState.chatSelectedModelId).toBe('closed-model');
    expect(uiState.chatTeeNotice).not.toBeNull();
    api.retryAfterPayment();
    await tick(20);
    expect(chatAiSendStream.mock.calls[1]?.slice(0, 3)).toEqual(['conv-a', 'hello', 'closed-model']);
  });
});

describe('a new chat from Home', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { querySelector: () => null });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  });

  it('does not pick a model by prices read under another mode, and picks once the new list arrives', async () => {
    const free = { ...model('free-model'), free: true };
    const landed = deferred<unknown>();
    let list: Promise<unknown> = Promise.resolve({ ok: true, privacy: 'anonymous', data: [free, model('model-b')] });
    const { api, uiState } = setup({ listModels: () => list, conversations: [] });
    uiState.chatSelectedModelId = null as never;
    privacyResource.setData(privacy('private'));
    await api.refreshChatModels({ force: true });
    // Free among Anonymous sellers says nothing about Private ones.
    expect(uiState.chatModelsPrivacyMode).toBe('anonymous');
    expect(uiState.chatSelectedModelId).toBeFalsy();

    list = landed.promise;
    const refreshed = api.privacySwitchLanded('private');
    await tick();
    expect(uiState.chatSelectedModelId).toBeFalsy();
    landed.resolve({ ok: true, privacy: 'private', data: [model('model-b')] });
    await refreshed;
    expect(uiState.chatModelsPrivacyMode).toBe('private');
    expect(uiState.chatSelectedModelId).toBe('model-b');
  });

  it('keeps the model Home showed, not the last one used', async () => {
    const { api, chatAiCreateConversation } = setup({ lastModel: 'model-a' });
    privacyResource.setData(privacy('anonymous'));
    await api.openConversation('conv-1');
    api.startNewChatOnModel('model-b');
    api.sendMessage('hello');
    await tick();
    expect(chatAiCreateConversation).toHaveBeenCalledWith('model-b');
  });
});

describe('a model Private chose', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { querySelector: () => null });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
  });

  it('moves only once the switch lands, and goes back in each chat it moved, open or not', async () => {
    const { api, uiState, chatAiSetModel } = setup({
      models: [model('model-x', 'text', false), model('model-y')],
      conversations: [conv('conv-a', 'model-x'), conv('conv-b', 'model-y')],
    });
    privacyResource.setData(privacy('anonymous'));
    await api.openConversation('conv-a');
    // The toggle alone changes nothing: a switch that fails must leave the chat as it was.
    api.privacyModeChosen('private');
    expect(uiState.chatSelectedModelId).toBe('model-x');
    expect(chatAiSetModel).not.toHaveBeenCalled();

    privacyResource.setData(privacy('private'));
    uiState.chatModels = [model('model-y')] as never;
    await api.privacySwitchLanded('private');
    expect(uiState.chatSelectedModelId).toBe('model-y');
    expect(chatAiSetModel).toHaveBeenLastCalledWith('conv-a', 'model-y');

    // Private ends while another chat is open: that one keeps its model, the moved one goes back.
    await api.openConversation('conv-b');
    chatAiSetModel.mockClear();
    uiState.chatModels = [model('model-x', 'text', false), model('model-y')] as never;
    privacyResource.setData(privacy('anonymous'));
    await api.privacySwitchLanded('anonymous');
    expect(uiState.chatSelectedModelId).toBe('model-y');
    expect(chatAiSetModel.mock.calls).toEqual([['conv-a', 'model-x']]);
  });

  it('goes back in a chat started on it while Private was on', async () => {
    const { api, uiState, chatAiSetModel } = setup({
      models: [model('model-x', 'text', false), model('model-y')],
      conversations: [],
    });
    privacyResource.setData(privacy('private'));
    uiState.chatSelectedModelId = 'model-x';
    uiState.chatModels = [model('model-y')] as never;
    await api.privacySwitchLanded('private');
    expect(uiState.chatSelectedModelId).toBe('model-y');
    api.sendMessage('hello');
    await tick(20);
    expect(uiState.chatActiveConversation).toBe('conv-1');
    uiState.chatModels = [model('model-x', 'text', false), model('model-y')] as never;
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true });
    await api.privacySwitchLanded('anonymous');
    expect(uiState.chatSelectedModelId).toBe('model-x');
    expect(chatAiSetModel).toHaveBeenCalledWith('conv-1', 'model-x');
  });

  it('goes back when Private\'s shorter list replaced it on its own', async () => {
    const { api, uiState, chatAiSetModel } = setup({
      models: [model('model-x', 'text', false), model('model-y')],
      conversations: [],
    });
    privacyResource.setData(privacy('private'));
    uiState.chatSelectedModelId = 'model-x';
    uiState.chatModels = [model('model-y')] as never;
    api.startNewChat();
    expect(uiState.chatSelectedModelId).toBe('model-y');
    api.sendMessage('hello');
    await tick(20);
    uiState.chatModels = [model('model-x', 'text', false), model('model-y')] as never;
    privacyResource.setData(privacy('anonymous'));
    api.privacyModeChosen('anonymous', { keepPrivateHistory: true });
    await api.privacySwitchLanded('anonymous');
    expect(uiState.chatSelectedModelId).toBe('model-x');
    expect(chatAiSetModel).toHaveBeenCalledWith('conv-1', 'model-x');
  });

  it('a list read that lands after the user opened another chat leaves that chat\'s model alone', async () => {
    const listed = deferred<{ ok: boolean; data: unknown[] }>();
    const { api, uiState, chatAiSetModel } = setup({
      models: [model('model-x', 'text', false), model('model-y')],
      conversations: [conv('conv-a', 'model-x'), conv('conv-b', 'model-x')],
      listModels: () => listed.promise,
    });
    privacyResource.setData(privacy('private'));
    await api.openConversation('conv-a');
    const landing = api.privacySwitchLanded('private');
    await api.openConversation('conv-b');
    listed.resolve({ ok: true, data: [model('model-y')] });
    await landing;
    expect(uiState.chatActiveConversation).toBe('conv-b');
    expect(chatAiSetModel).not.toHaveBeenCalled();
  });

  it('a model picked for a new chat while Private\'s list loads survives the list and the switch back', async () => {
    const listed = deferred<{ ok: boolean; data: unknown[] }>();
    const { api, uiState } = setup({
      models: [model('model-x', 'text', false), model('model-a'), model('model-b')],
      conversations: [],
      listModels: () => listed.promise,
      // The pick is saved as the last model, as the app's storage keeps it.
      stored: {},
    });
    privacyResource.setData(privacy('private'));
    api.startNewChat();
    uiState.chatSelectedModelId = 'model-x';
    const landing = api.privacySwitchLanded('private');
    // The dropdown stays usable while the list loads.
    api.selectChatModel('model-b');
    listed.resolve({ ok: true, data: [model('model-a'), model('model-b')] });
    await landing;
    expect(uiState.chatActiveConversation).toBeNull();
    expect(uiState.chatSelectedModelId).toBe('model-b');

    privacyResource.setData(privacy('anonymous'));
    await api.privacySwitchLanded('anonymous');
    expect(uiState.chatSelectedModelId).toBe('model-b');
  });

  it('a fallback for a saved model that is no longer listed moves to a free model once one appears', async () => {
    const free = { ...model('model-free'), free: true };
    const { api, uiState } = setup({ lastModel: 'model-gone', models: [model('model-paid')], conversations: [] });
    privacyResource.setData(privacy('anonymous'));
    uiState.creditsBalanceKnown = true;
    uiState.creditsTotalOwnedUsdc = '0';
    api.startNewChat();
    expect(uiState.chatSelectedModelId).toBe('model-paid');
    uiState.chatModels = [model('model-paid'), free] as never;
    api.startNewChat();
    expect(uiState.chatSelectedModelId).toBe('model-free');
  });
});

describe('opening a chat while its model is being saved', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { querySelector: () => null });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 0));
    privacyResource.setData(privacy('anonymous'));
  });

  it('keeps the newest pick when a read started during an older save comes back last', async () => {
    const { api, uiState } = setup({ conversations: [conv('conv-1', 'model-x')], models: [model('model-x'), model('model-a'), model('model-b')] });
    await api.openConversation('conv-1');
    const bridge = (globalThis as unknown as { __lastBridge: Record<string, unknown> }).__lastBridge;
    const olderSave = deferred<{ ok: boolean }>();
    bridge.chatAiSetModel = vi.fn(() => olderSave.promise);
    api.selectChatModel('model-a');
    const read = deferred<{ ok: boolean; data: unknown }>();
    bridge.chatAiGetConversation = vi.fn(() => read.promise);
    const opening = api.openConversation('conv-1');
    bridge.chatAiSetModel = vi.fn(async () => ({ ok: true }));
    api.selectChatModel('model-b');
    await tick();
    olderSave.resolve({ ok: true });
    await tick();
    read.resolve({ ok: true, data: conv('conv-1', 'model-x') });
    await opening;
    expect(uiState.chatSelectedModelId).toBe('model-b');
  });
});
