import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createInitialUiState } from '../../core/state';
import { initStore } from '../../core/store';
import { registerActions, type AppActions } from '../actions';
import { ChatListPanel, ChatSearchModal } from './ChatListPanel';

registerActions({} as AppActions);

/** The chat in the list, with its tooltip, and in the search. */
function render(conv: Record<string, unknown>) {
  const conversations = [{ id: 'a', title: 'A chat', service: 'm', updatedAt: 1, ...conv }];
  const state = createInitialUiState();
  state.chatConversations = conversations;
  initStore(state);
  return [
    renderToStaticMarkup(<ChatListPanel onOpenConversation={() => {}} onOpenConversationDeleted={() => {}} highlightActive={false} />),
    renderToStaticMarkup(<ChatSearchModal conversations={conversations} activeConvId={null} sendingConvIds={new Set()} modelLabelById={new Map()} onSelectConv={() => {}} onClose={() => {}} />),
  ];
}

it('shows only the tokens of a chat whose cost is not known, not $0', () => {
  for (const markup of render({ totalTokens: 21_000 })) {
    expect(markup).toContain('21K tokens');
    expect(markup).not.toContain('$');
  }
});

it('shows the cost with the tokens when it is known', () => {
  for (const markup of render({ totalTokens: 21_000, totalEstimatedCostUsd: 0.25 })) expect(markup).toContain('$0.25/21K');
});

it('shows neither for a chat without counted tokens', () => {
  for (const markup of render({ totalTokens: 0 })) {
    expect(markup).toContain('A chat');
    expect(markup).not.toMatch(/\$|tokens/);
  }
});
