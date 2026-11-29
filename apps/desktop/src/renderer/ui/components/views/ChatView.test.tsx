import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import walkingAntStyles from '../chat/WalkingAnt.module.scss';
import { ChatView } from './ChatView';
import chatViewStyles from './ChatView.module.scss';

vi.mock('../../hooks/useActions', () => ({ useActions: () => ({}) }));

// The draft's warning lives in the view's own state; a test sets it here.
const draft = vi.hoisted(() => ({ attachmentWarning: null as string | null }));
vi.mock('../../hooks/useRetainedState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useRetainedState')>();
  return {
    ...actual,
    useRetainedState: ((cache: object, key: never, clone?: never) => {
      const [value, setValue] = actual.useRetainedState(cache, key, clone);
      return key === 'attachmentWarning' && draft.attachmentWarning ? [draft.attachmentWarning, setValue] : [value, setValue];
    }) as typeof actual.useRetainedState,
  };
});

beforeEach(() => {
  draft.attachmentWarning = null;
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

it('keeps the walking ant in the main chat', () => {
  const markup = renderToStaticMarkup(<ChatView />);
  expect(markup).toContain(`class="${walkingAntStyles.container}"`);
});
