import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { getUiStateRef, initStore } from '../../../core/store';
import { SLOW_AFTER_MS, SLOW_MESSAGE, SLOW_SHORT_MESSAGE } from '../chat/thinking-status';
import { privacyResource } from '../../../modules/app/vpr-resources';
import walkingAntStyles from '../chat/WalkingAnt.module.scss';
import { ChatView } from './ChatView';
import chatViewStyles from './ChatView.module.scss';

vi.mock('../../hooks/useActions', () => ({ useActions: () => ({}) }));

// What the seller picker reads from its route preview; a test sets it here.
const picker = vi.hoisted(() => ({ gap: null as object | null }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  // The first `useState(null)` of the view holds the picker's gap, which only an effect would set.
  return { ...react, useState: (initial: unknown) => { const state = react.useState(initial); if (initial !== null || !picker.gap) return state; const { gap } = picker; picker.gap = null; return [gap, state[1]]; } };
});

// The funding note above the box; a test sets a blocker here.
const funding = vi.hoisted(() => ({ tone: 'ok' as 'ok' | 'info' | 'warning' }));
vi.mock('../../hooks/useFundingStatus', () => ({
  useFundingStatus: () => ({ kind: 'ok', tone: funding.tone, title: 'Every session is reserved', body: '', sendMoreBaseUnits: null, actions: [], sessions: [] }),
}));

// The draft's warning and attachments live in the view's own state; a test sets them here.
const draft = vi.hoisted(() => ({ attachmentWarning: null as string | null, attachedFiles: [] as unknown[] }));
vi.mock('../../hooks/useRetainedState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useRetainedState')>();
  return {
    ...actual,
    useRetainedState: ((cache: object, key: never, clone?: never) => {
      const [value, setValue] = actual.useRetainedState(cache, key, clone);
      if (key === 'attachmentWarning' && draft.attachmentWarning) return [draft.attachmentWarning, setValue];
      if (key === 'attachedFiles' && draft.attachedFiles.length > 0) return [draft.attachedFiles, setValue];
      return [value, setValue];
    }) as typeof actual.useRetainedState,
  };
});

/** Studio's status line as it renders: silent, on one line, with the whole status as its tooltip. */
function statusLine(status: string, shown: string = status): string {
  return `<p class="${chatViewStyles.chatStatusLine}" aria-hidden="true" title="${status}">${shown}</p>`;
}

/** The slow-provider note's line: the whole note, or its first sentence alone where the whole note won't fit. */
const slowNoteLine = statusLine(
  SLOW_MESSAGE,
  `<span class="${chatViewStyles.chatStatusFull}">${SLOW_MESSAGE}</span><span class="${chatViewStyles.chatStatusShort}">${SLOW_SHORT_MESSAGE}</span>`,
);

beforeEach(() => {
  draft.attachmentWarning = null;
  draft.attachedFiles = [];
  funding.tone = 'ok';
  const state = createInitialUiState();
  state.chatActiveConversation = 'conversation-1';
  state.chatSending = true;
  state.chatSendingConversationId = 'conversation-1';
  state.chatSendingConversationIds = ['conversation-1'];
  state.chatStreamingMessage = { role: 'assistant', content: [], createdAt: 1 };
  initStore(state);
});

it('shows the Studio agent at work on the ant above the box, without the walking ant', () => {
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(`class="${walkingAntStyles.container}"`);
  expect(markup).toContain('aria-label="The Antseed ant is thinking"');
  expect(markup).not.toContain(`class="${chatViewStyles.chatStatusLine}"`);
});

it('shows the request\'s step on one line just above the box, outside the messages, and the ant announces it', () => {
  getUiStateRef().chatThinkingPhase = 'Switching to Private';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  const line = markup.indexOf(statusLine('Switching to Private...'));
  expect(line).toBeGreaterThan(-1);
  expect(markup.indexOf(`class="${chatViewStyles.chatMessages}"`)).toBeGreaterThan(-1);
  expect(line).toBeGreaterThan(markup.indexOf(`class="${chatViewStyles.chatInputArea}"`));
  expect(line).toBeLessThan(markup.indexOf('data-composer'));
  expect(markup).toContain('aria-live="polite">Switching to Private...</span>');
});

it('renders both slow-note variants and announces the full text', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(slowNoteLine);
  expect(markup).toContain(`aria-live="polite">${SLOW_MESSAGE}</span>`);
});

it('shows a fresh payment step on that line, and announces it, in place of the slow-provider note', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  getUiStateRef().chatThinkingPhase = 'Co-signing request cost';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(statusLine('Co-signing request cost...'));
  expect(markup).toContain('aria-live="polite">Co-signing request cost...</span>');
  expect(markup).not.toContain(SLOW_SHORT_MESSAGE);
});

it('keeps that line between the box and the draft\'s attachments or the funding note', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  draft.attachedFiles = [{ id: 'file-1', name: 'notes.txt', mimeType: 'text/plain', size: 12, base64: 'aGVsbG8=' }];
  funding.tone = 'warning';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  const line = markup.indexOf(slowNoteLine);
  expect(line).toBeGreaterThan(markup.indexOf('Every session is reserved'));
  expect(line).toBeGreaterThan(markup.indexOf(`class="${chatViewStyles.chatAttachmentTray}"`));
  expect(line).toBeLessThan(markup.indexOf('data-composer'));
});

it('says the Studio agent is still at work on that line when a warning covers the ant', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(statusLine('Thinking...'));
  expect(markup).not.toContain(`class="${walkingAntStyles.container}"`);
  getUiStateRef().chatThinkingPhase = 'Co-signing request cost';
  expect(renderToStaticMarkup(<ChatView embedded />)).toContain(statusLine('Co-signing request cost...'));
});

it('adds no line while an image request\'s placeholder says what it does', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  getUiStateRef().chatThinkingPhase = 'Generating image';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(`class="${chatViewStyles.chatStatusLine}"`);
});

it('says nothing of a slow provider once output has arrived', () => {
  getUiStateRef().chatProviderWaitStartedAt = null;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(SLOW_SHORT_MESSAGE);
});

it('adds no line while an approval card says what the agent waits on', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  getUiStateRef().chatToolApprovalRequests = [{
    id: 'approval-1',
    conversationId: 'conversation-1',
    toolCallId: 'tool-1',
    toolName: 'bash',
    permissionKey: 'bash',
    permissionLabel: 'Run commands',
    input: { command: 'ls' },
    workspacePath: '/workspace',
    modelId: null,
    modelName: null,
    title: 'Run a command?',
    description: 'The agent wants to list the files.',
    subject: 'ls',
    alwaysAllowLabel: 'Always allow',
    canAlwaysAllow: false,
  }];
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(`class="${chatViewStyles.chatStatusLine}"`);
});

it('adds no line in the main chat, which keeps its walking ant', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  const markup = renderToStaticMarkup(<ChatView />);
  expect(markup).not.toContain(`class="${chatViewStyles.chatStatusLine}"`);
  expect(markup).toContain(`class="${walkingAntStyles.container}"`);
});

const refusal = { teeLevel: 'private' as const, blockedReason: 'private_hardware_required', availableTier: 'none' as const, upstreams: [], message: 'No seller meets the level.' };

it('says a prompt refused before anything left was not sent', () => {
  for (const block of [refusal, { ...refusal, promptSent: false }]) {
    getUiStateRef().chatTeeNotice = { model: 'Example Model', block };
    const markup = renderToStaticMarkup(<ChatView />);
    expect(markup).toContain('Not sent. No seller offers Example Model with Private (TEE) right now, so nothing is sent.');
    expect(markup).not.toContain('may already have been sent');
  }
});

it('never says a turn was not sent when an earlier request of it may have left', () => {
  for (const availableTier of ['none', 'sealed'] as const) {
    getUiStateRef().chatTeeNotice = { model: 'Example Model', block: { ...refusal, availableTier, promptSent: true } };
    const markup = renderToStaticMarkup(<ChatView />);
    expect(markup).toContain('Stopped partway. Your message may already have been sent in an earlier step.');
    expect(markup).toContain('No seller offers Example Model with Private (TEE) right now');
    expect(markup).not.toMatch(/not sent|nothing is sent/i);
  }
});

it('puts Try again first once another model was picked for a refused prompt', () => {
  privacyResource.setData({ mode: 'private', editable: true, requiredAbove: false });
  getUiStateRef().chatTeeNotice = { model: 'Example Model', block: refusal };
  expect(renderToStaticMarkup(<ChatView />)).toContain('Browse Private (TEE) models');
  getUiStateRef().chatTeeNotice = { model: 'Example Model', block: refusal, modelChanged: true };
  const markup = renderToStaticMarkup(<ChatView />);
  expect(markup).toContain('Not sent. No seller offers Example Model');
  expect(markup).toContain('Try again');
  expect(markup).not.toContain('Browse Private (TEE) models');
});

it('offers Auto, not a looser mode, when only the pinned seller misses the level', () => {
  privacyResource.setData({ mode: 'private', editable: true, requiredAbove: false });
  getUiStateRef().chatMessagesConversationId = 'conversation-1';
  const sealed = { ...refusal, availableTier: 'sealed' as const, upstreams: ['api.example.com'] };
  const show = (othersAnswer: boolean, notice: object = {}) => {
    picker.gap = { level: 'private', available: 'sealed', upstreams: ['api.example.com'], pinned: { othersAnswer } };
    getUiStateRef().chatTeeNotice = { model: 'Example Model', block: sealed, pinned: true, ...notice };
    return renderToStaticMarkup(<ChatView />).replaceAll('&#x27;', "'");
  };
  const auto = show(true);
  expect(auto).toContain("The pinned seller doesn't offer Example Model with Private (TEE) right now");
  expect(auto).toContain('Another seller offers it with Private (TEE): pick that one or Auto.');
  expect(auto).toContain('>Use Auto<');
  expect(auto).not.toContain('>Switch to Sealed (TEE)<');
  expect(auto).not.toContain('No seller offers');
  const alone = show(false);
  expect(alone).not.toContain('>Use Auto<');
  expect(alone).toContain('>Switch to Sealed (TEE)<');
  expect(alone).not.toContain('No seller offers');
});
