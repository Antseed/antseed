import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ColonyState } from '../api';
import { PayColonyClaim, PayColonyLink } from './PayColony';

const PAYOUT = '0x3000000000000000000000000000000000000003';
const EARLIER = '0x5000000000000000000000000000000000000005';
const state = vi.hoisted(() => ({ address: '0x3000000000000000000000000000000000000003' }));

vi.mock('wagmi', () => ({
  useAccount: () => ({ address: state.address, isConnected: true }),
  useConfig: () => ({}),
  usePublicClient: () => ({}),
  useWriteContract: () => ({ writeContractAsync: vi.fn() }),
}));
vi.mock('wagmi/actions', () => ({ getAccount: () => ({}) }));
vi.mock('../payment-network', () => ({
  usePaymentNetwork: () => ({ targetChainName: 'Base', wrongChain: false, isSwitchingChain: false, expectedChainId: 8453, ensureCorrectNetwork: vi.fn() }),
  getErrorMessage: (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback),
}));
vi.mock('./ConnectWalletAction', () => ({ ConnectWalletAction: () => null }));

/** The Mac app's answer for `account` on a verified pool that pays `PAYOUT`, owing `usdc`. */
function colony({ account = PAYOUT, usdc = '0', poolCode = 'verified' }: { account?: string; usdc?: string; poolCode?: ColonyState['poolCode'] } = {}): ColonyState {
  return {
    pool: '0x2000000000000000000000000000000000000002', poolCode, worker: '0x4000000000000000000000000000000000000004', payout: PAYOUT, account,
    claim: { usdc, ants: '0', antsEpochs: [], unpulledEpochs: [], emissions: '0x8000000000000000000000000000000000000008', workerAntsEpochs: [], antsTransferable: true, outrightAnts: '0', block: 100, antsError: null },
    claimFresh: true,
  };
}

function claimPage(answer: ColonyState, address = PAYOUT): string {
  state.address = address;
  return renderToStaticMarkup(createElement(PayColonyClaim, { config: null, colony: answer, onDone: () => {}, reload: vi.fn(async () => null) }));
}

function linkPage(answer: ColonyState, address = EARLIER): string {
  state.address = address;
  return renderToStaticMarkup(createElement(PayColonyLink, { config: null, colony: answer, onDone: () => {} }));
}

const disabled = (html: string) => /<button[^>]*disabled=""/.test(html);

describe('PayColony pages', () => {
  it('refuse to link or claim against a pool that is not a recognized Antseed Colony pool contract', () => {
    for (const poolCode of ['unverified', 'noContract', 'unknown'] as const) {
      const claim = claimPage(colony({ usdc: '7', poolCode }));
      expect(disabled(claim), poolCode).toBe(true);
      const link = linkPage(colony({ poolCode }));
      expect(disabled(link), poolCode).toBe(true);
    }
    expect(claimPage(colony({ usdc: '7', poolCode: 'unverified' }))).toContain('isn’t a known Antseed Colony pool');
    expect(linkPage(colony({ poolCode: 'noContract' }))).toContain('nothing to link or claim');
    expect(disabled(claimPage(colony({ usdc: '7' })))).toBe(false);
    expect(disabled(linkPage(colony()))).toBe(false);
  });

  it('let an earlier payout wallet claim what the pool still owes it, and say which wallet the Mac pays now', () => {
    const html = claimPage(colony({ account: EARLIER, usdc: '7' }), EARLIER);
    expect(disabled(html)).toBe(false);
    expect(html).toContain('This Mac now pays to');
    expect(html).toContain('Claim $');
  });

  it('send a wallet with nothing in the pool to the payout wallet', () => {
    const html = claimPage(colony({ account: EARLIER }), EARLIER);
    expect(disabled(html)).toBe(true);
    expect(html).toContain('Connect that wallet to claim');
  });

  it('claim nothing until the Mac app has read what the connected wallet is owed', () => {
    const html = claimPage(colony({ usdc: '7' }), EARLIER);
    expect(disabled(html)).toBe(true);
    expect(html).toContain('Reading what this wallet can claim');
  });
});
