import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { getUiStateRef, initStore } from '../../../core/store';
import { SLOW_AFTER_MS, SLOW_MESSAGE, SLOW_SHORT_MESSAGE } from '../chat/thinking-status';
import walkingAntStyles from '../chat/WalkingAnt.module.scss';
import { ChatView } from './ChatView';
import chatViewStyles from './ChatView.module.scss';

vi.mock('../../hooks/useActions', () => ({ useActions: () => ({}) }));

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

it('shows the slow-provider note on that line once the provider has sent nothing for a while', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(slowNoteLine);
  expect(markup).toContain(`aria-live="polite">${SLOW_MESSAGE}</span>`);
});

it('keeps the slow-provider note to one line in a narrow pane: its first sentence, with the whole note as its tooltip and announced', () => {
  expect(SLOW_MESSAGE.startsWith(SLOW_SHORT_MESSAGE)).toBe(true);
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(`<span class="${chatViewStyles.chatStatusShort}">${SLOW_SHORT_MESSAGE}</span>`);
  expect(markup).toContain(`title="${SLOW_MESSAGE}"`);
  expect(markup).toContain(`aria-live="polite">${SLOW_MESSAGE}</span>`);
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
