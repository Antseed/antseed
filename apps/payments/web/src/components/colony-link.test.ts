import { describe, expect, it, vi } from 'vitest';
import type { Address } from 'viem';
import type { ColonyPoolCode } from '../api';
import { colonyPoolProblem, linkColonyPayout } from './colony-link';

const POOL = '0x2000000000000000000000000000000000000002';
const WORKER = '0x4000000000000000000000000000000000000004';
const WALLET = '0x3000000000000000000000000000000000000003';
const ZERO = '0x0000000000000000000000000000000000000000';
const authorization = { chainId: 8453, pool: POOL, worker: WORKER, payout: WALLET, deadline: 2_000_000_000, signature: `0x${'11'.repeat(65)}` };

function chain({ code = true, records = true }: { code?: boolean; records?: boolean } = {}) {
  let payout: string = ZERO;
  const send = vi.fn(async () => { if (records) payout = WALLET; return { hash: '0xabc' as const, block: 1n }; });
  const payoutOf = vi.fn(async () => payout as Address);
  const reviewed = { pool: POOL, poolCode: 'verified' as ColonyPoolCode, worker: WORKER, payout: WALLET, chainId: 8453 };
  return { send, payoutOf, actions: { reviewed, hasCode: async () => code, payoutOf, send, wait: async () => {} } };
}

describe('linkColonyPayout', () => {
  it('links and returns the transaction once the pool records the wallet', async () => {
    const { send, actions } = chain();
    await expect(linkColonyPayout(authorization, actions)).resolves.toBe('0xabc');
    expect(send).toHaveBeenCalledWith(POOL, expect.objectContaining({ functionName: 'setPayout' }), WALLET);
  });

  it('sends nothing when the Mac app signed for another pool, Mac, wallet or chain than the page showed', async () => {
    const changes = [
      { pool: '0x5000000000000000000000000000000000000005' },
      { worker: '0x6000000000000000000000000000000000000006' },
      { payout: '0x7000000000000000000000000000000000000007' },
      { chainId: 84532 },
    ];
    for (const change of changes) {
      const { send, actions } = chain();
      await expect(linkColonyPayout({ ...authorization, ...change }, actions)).rejects.toThrow(/nothing was sent/);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('accepts the reviewed link whatever the address case', async () => {
    const { actions } = chain();
    await expect(linkColonyPayout({ ...authorization, pool: POOL.toUpperCase().replace('0X', '0x') }, actions)).resolves.toBe('0xabc');
  });

  it('links only to a pool the Mac app recognized as an Antseed Colony pool contract', async () => {
    for (const poolCode of ['unverified', 'noContract', 'unknown'] as const) {
      const { send, actions } = chain();
      await expect(linkColonyPayout(authorization, { ...actions, reviewed: { ...actions.reviewed, poolCode } })).rejects.toThrow(colonyPoolProblem({ pool: POOL, poolCode })!);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('asks the wallet for nothing when the pool address has no code', async () => {
    const { send, actions } = chain({ code: false });
    await expect(linkColonyPayout(authorization, actions)).rejects.toThrow(/not a colony pool/);
    expect(send).not.toHaveBeenCalled();
  });

  it('asks the wallet for nothing when the contract does not answer payoutOf', async () => {
    const { send, payoutOf, actions } = chain();
    payoutOf.mockRejectedValueOnce(new Error('could not decode'));
    await expect(linkColonyPayout(authorization, actions)).rejects.toThrow(/not a colony pool/);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not report a link the pool did not record', async () => {
    const { actions } = chain({ records: false });
    await expect(linkColonyPayout(authorization, actions)).rejects.toThrow(/did not record this wallet/);
  });

  it('retries a payout read that fails right after the receipt', async () => {
    const { payoutOf, actions } = chain();
    payoutOf.mockResolvedValueOnce(ZERO).mockRejectedValueOnce(new Error('timeout'));
    await expect(linkColonyPayout(authorization, actions)).resolves.toBe('0xabc');
  });
});

describe('colonyPoolProblem', () => {
  it('lets the page link and claim only against a verified pool', () => {
    expect(colonyPoolProblem({ pool: POOL, poolCode: 'verified' })).toBeNull();
    expect(colonyPoolProblem({ pool: POOL, poolCode: 'unverified' })).toMatch(/isn’t a known Antseed Colony pool/);
    expect(colonyPoolProblem({ pool: POOL, poolCode: 'noContract' })).toMatch(/nothing to link or claim/);
    expect(colonyPoolProblem({ pool: POOL, poolCode: 'unknown' })).toMatch(/hasn’t checked/);
    expect(colonyPoolProblem({ pool: null, poolCode: 'unknown' })).toMatch(/Join a pool/);
    expect(colonyPoolProblem(null)).toMatch(/Join a pool/);
  });
});
