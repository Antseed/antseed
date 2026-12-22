import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it } from 'vitest';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { BalanceSummaryCard } from './BalanceSummaryCard';

const values = { available: '7.84', reserved: '4.69', pending: '0', wallet: '0', totalOwned: '12.53', creditLimit: '100', deposited: '12.53' };

beforeEach(() => {
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  initStore(state);
});

it('links what sessions hold to the gateway console, though plenty is available (#1463)', () => {
  const markup = renderToStaticMarkup(<BalanceSummaryCard values={values} onManageSessions={() => {}} />);
  expect(markup).toContain('$4.69');
  expect(markup).toMatch(/<button[^>]*>(<span[^>]*>)?held in sessions/);
  // Nothing held, nothing to open.
  expect(renderToStaticMarkup(<BalanceSummaryCard values={{ ...values, reserved: '0', wallet: '1' }} onManageSessions={() => {}} />)).not.toContain('<button');
});
