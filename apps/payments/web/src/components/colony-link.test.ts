import { describe, expect, it, vi } from 'vitest';
import type { Address } from 'viem';
import { linkColonyPayout } from './colony-link';

const POOL = '0x2000000000000000000000000000000000000002';
const WORKER = '0x4000000000000000000000000000000000000004';
const WALLET = '0x3000000000000000000000000000000000000003';
const ZERO = '0x0000000000000000000000000000000000000000';
const authorization = { chainId: 8453, pool: POOL, worker: WORKER, payout: WALLET, deadline: 2_000_000_000, signature: `0x${'11'.repeat(65)}` };

function chain({ code = true, records = true }: { code?: boolean; records?: boolean } = {}) {
  let payout: string = ZERO;
  const send = vi.fn(async () => { if (records) payout = WALLET; return '0xabc' as const; });
  const payoutOf = vi.fn(async () => payout as Address);
  return { send, payoutOf, actions: { hasCode: async () => code, payoutOf, send, wait: async () => {} } };
}

describe('linkColonyPayout', () => {
  it('links and returns the transaction once the pool records the wallet', async () => {
    const { send, actions } = chain();
    await expect(linkColonyPayout(authorization, actions)).resolves.toBe('0xabc');
    expect(send).toHaveBeenCalledWith(POOL, expect.objectContaining({ functionName: 'setPayout' }));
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
