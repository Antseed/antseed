import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import walkingAntStyles from '../chat/WalkingAnt.module.scss';
import { ChatView } from './ChatView';

vi.mock('../../hooks/useActions', () => ({ useActions: () => ({}) }));

beforeEach(() => {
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
});

it('keeps the walking ant in the main chat', () => {
  const markup = renderToStaticMarkup(<ChatView />);
  expect(markup).toContain(`class="${walkingAntStyles.container}"`);
});
