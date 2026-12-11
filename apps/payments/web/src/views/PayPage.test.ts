import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PayPage, type PayPageAction } from './PayPage';

const state = vi.hoisted(() => ({ onDone: null as ((txHash: string | null) => unknown) | null }));

vi.mock('../context/AuthorizedWalletContext', () => ({
  useAuthorizedWallet: () => ({ requireAuthorization: vi.fn(), operatorSet: null }),
}));
vi.mock('../components/PayColony', () => {
  const capture = (props: { onDone: (txHash: string | null) => unknown }) => {
    state.onDone = props.onDone;
    return null;
  };
  return { PayColonyLink: capture, PayColonyClaim: capture, useColony: () => ({ colony: null, error: null, reload: vi.fn() }) };
});
vi.mock('../api', () => ({ openRewardsDashboard: vi.fn(), notifyPaymentCompleted: vi.fn(async () => {}) }));

describe('PayPage Colony actions', () => {
  it.each<PayPageAction>(['colony-link', 'colony-claim'])('finishes %s without refreshing a buyer balance the Mac app does not serve', async (action) => {
    state.onDone = null;
    const refreshBalance = vi.fn(async () => {});
    renderToStaticMarkup(createElement(PayPage, {
      action, amount: null, channelId: null, popup: null, config: null, balance: null, buyerEvmAddress: null, refreshBalance,
    }));
    expect(state.onDone).not.toBeNull();
    await state.onDone!('0xabc');
    expect(refreshBalance).not.toHaveBeenCalled();
  });
});
