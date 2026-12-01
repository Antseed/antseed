import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { getUiStateRef, initStore } from '../../../core/store';
import { SLOW_AFTER_MS, SLOW_MESSAGE } from '../chat/thinking-status';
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
  expect(markup).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
});

it('says the Studio agent is still at work in one quiet line when a warning covers the ant', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(`<p class="${chatViewStyles.chatCoveredWorkLine}" aria-hidden="true">Thinking...</p>`);
  expect(markup).not.toContain(`class="${walkingAntStyles.container}"`);
});

it('names the real step in that line', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  getUiStateRef().chatThinkingPhase = 'Co-signing request cost';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(`<p class="${chatViewStyles.chatCoveredWorkLine}" aria-hidden="true">Co-signing request cost...</p>`);
});

it('says on the ant when the provider has sent nothing for a while, and in the line when the ant is covered', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(`aria-hidden="true">${SLOW_MESSAGE}</span>`);
  expect(markup).toContain(`aria-live="polite">${SLOW_MESSAGE}</span>`);

  draft.attachmentWarning = 'This model cannot read images.';
  const covered = renderToStaticMarkup(<ChatView embedded />);
  expect(covered).toContain(`<p class="${chatViewStyles.chatCoveredWorkLine}" aria-hidden="true">${SLOW_MESSAGE}</p>`);
});

it('moves the status to that line while the draft\'s attachments sit where it shows', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  draft.attachedFiles = [{ id: 'file-1', name: 'notes.txt', mimeType: 'text/plain', size: 12, base64: 'aGVsbG8=' }];
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain(`<p class="${chatViewStyles.chatCoveredWorkLine}" aria-hidden="true">${SLOW_MESSAGE}</p>`);
  // The ant itself still thinks above the box, with nothing to carry when there is no status.
  expect(markup).toContain('aria-label="The Antseed ant is thinking"');
  getUiStateRef().chatProviderWaitStartedAt = null;
  expect(renderToStaticMarkup(<ChatView embedded />)).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
});

it('puts that line just above the box, outside the messages, so it shows while the user reads back', () => {
  getUiStateRef().chatProviderWaitStartedAt = Date.now() - SLOW_AFTER_MS - 1_000;
  draft.attachedFiles = [{ id: 'file-1', name: 'notes.txt', mimeType: 'text/plain', size: 12, base64: 'aGVsbG8=' }];
  const markup = renderToStaticMarkup(<ChatView embedded />);
  const line = markup.indexOf(`<p class="${chatViewStyles.chatCoveredWorkLine}"`);
  expect(markup.indexOf(`class="${chatViewStyles.chatMessages}"`)).toBeGreaterThan(-1);
  expect(line).toBeGreaterThan(markup.indexOf(`class="${chatViewStyles.chatInputArea}"`));
  expect(line).toBeGreaterThan(markup.indexOf(`class="${chatViewStyles.chatAttachmentTray}"`));
  expect(line).toBeLessThan(markup.indexOf('data-composer'));
});

it('adds no line while an image request\'s placeholder says what it does', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  getUiStateRef().chatThinkingPhase = 'Generating image';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
});

it('moves the status to that line while the funding note sits where it shows', () => {
  getUiStateRef().chatThinkingPhase = 'Switching to Private';
  funding.tone = 'warning';
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).toContain('Every session is reserved');
  expect(markup).toContain(`<p class="${chatViewStyles.chatCoveredWorkLine}" aria-hidden="true">Switching to Private...</p>`);
  // In-flight info is not shown in the chat, so it covers nothing.
  funding.tone = 'info';
  expect(renderToStaticMarkup(<ChatView embedded />)).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
});

it('says nothing of a slow provider once output has arrived', () => {
  getUiStateRef().chatProviderWaitStartedAt = null;
  const markup = renderToStaticMarkup(<ChatView embedded />);
  expect(markup).not.toContain(SLOW_MESSAGE);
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
  expect(markup).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
});

it('adds no line in the main chat, which keeps its walking ant', () => {
  draft.attachmentWarning = 'This model cannot read images.';
  const markup = renderToStaticMarkup(<ChatView />);
  expect(markup).not.toContain(`class="${chatViewStyles.chatCoveredWorkLine}"`);
  expect(markup).toContain(`class="${walkingAntStyles.container}"`);
});
