import { describe, expect, it } from 'vitest';
import type { Hex, ReplacementReason } from 'viem';
import { confirmPoolTransaction, sameWallet, type ReceiptClient } from './pool-transaction';

const SENT = '0x01' as Hex;
const LANDED = '0x02' as Hex;

/** A client whose wait resolves with `status`, after reporting a same-nonce replacement when `replaced` is set. */
function client(status: 'success' | 'reverted', replaced?: ReplacementReason): ReceiptClient {
  return {
    async waitForTransactionReceipt({ hash, onReplaced }) {
      if (!replaced) return { status, transactionHash: hash };
      onReplaced?.({ reason: replaced });
      return { status, transactionHash: LANDED };
    },
  };
}

describe('confirmPoolTransaction', () => {
  it('returns the transaction that landed', async () => {
    await expect(confirmPoolTransaction(client('success'), SENT)).resolves.toBe(SENT);
  });

  it('accepts a gas-only speed-up and returns its hash, not the one that never mined', async () => {
    await expect(confirmPoolTransaction(client('success', 'repriced'), SENT)).resolves.toBe(LANDED);
  });

  it('does not count a canceled transaction, though the cancel itself succeeded', async () => {
    await expect(confirmPoolTransaction(client('success', 'cancelled'), SENT)).rejects.toThrow(/canceled in the wallet/);
  });

  it('does not count a different transaction sent in its place', async () => {
    await expect(confirmPoolTransaction(client('success', 'replaced'), SENT)).rejects.toThrow(/replaced the transaction/);
  });

  it('throws on a revert, sped up or not', async () => {
    await expect(confirmPoolTransaction(client('reverted'), SENT)).rejects.toThrow(/reverted/);
    await expect(confirmPoolTransaction(client('reverted', 'repriced'), SENT)).rejects.toThrow(/reverted/);
  });
});

describe('sameWallet', () => {
  const start = { address: '0x3000000000000000000000000000000000000003', connector: 'injected' };

  it('is the same account through the same connector, whatever the address case', () => {
    expect(sameWallet(start, { ...start, address: start.address.toUpperCase().replace('0X', '0x') })).toBe(true);
  });

  it('is not another account, another connector, or a disconnected wallet', () => {
    expect(sameWallet(start, { ...start, address: '0x5000000000000000000000000000000000000005' })).toBe(false);
    expect(sameWallet(start, { ...start, connector: 'walletConnect' })).toBe(false);
    expect(sameWallet(start, { address: undefined, connector: undefined })).toBe(false);
  });
});
