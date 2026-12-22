import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Button } from '@antseed/ui';
import { createInitialUiState } from '../../../core/state';
import { initStore } from '../../../core/store';
import { BalanceSummaryCard } from './BalanceSummaryCard';

const buttons: ComponentProps<typeof Button>[] = [];
vi.mock('@antseed/ui', async (original) => ({
  ...await original<object>(),
  Button: (props: ComponentProps<typeof Button>) => { buttons.push(props); return null; },
}));

const values = { available: '7.84', reserved: '4.69', pending: '0', wallet: '0', totalOwned: '12.53', creditLimit: '100', deposited: '12.53' };

beforeEach(() => {
  buttons.length = 0;
  const state = createInitialUiState();
  state.creditsBalanceKnown = true;
  initStore(state);
});

it('links what sessions hold to the console wallet, though plenty is available (#1463)', () => {
  const gatewayOpenConsole = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('window', { antseedDesktop: { gatewayOpenConsole } });
  renderToStaticMarkup(<BalanceSummaryCard values={values} />);
  expect(buttons.map((button) => button.children)).toEqual(['held in sessions']);
  (buttons[0]!.onClick as () => void)();
  expect(gatewayOpenConsole).toHaveBeenCalledWith('/wallet');
  vi.unstubAllGlobals();
});

it('has nothing to open when sessions hold nothing', () => {
  renderToStaticMarkup(<BalanceSummaryCard values={{ ...values, reserved: '0', wallet: '1' }} />);
  expect(buttons).toEqual([]);
});
