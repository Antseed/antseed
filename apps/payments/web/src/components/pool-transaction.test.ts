import { describe, expect, it } from 'vitest';
import type { Hex, ReplacementReason } from 'viem';
import { confirmPoolTransaction, isWalletRejection, sameWallet, WalletStepError, type ReceiptClient } from './pool-transaction';

const SENT = '0x01' as Hex;
const LANDED = '0x02' as Hex;

/** A client whose wait resolves with `status`, after reporting a same-nonce replacement when `replaced` is set. */
function client(status: 'success' | 'reverted', replaced?: ReplacementReason): ReceiptClient {
  return {
    async waitForTransactionReceipt({ hash, onReplaced }) {
      if (!replaced) return { status, transactionHash: hash, blockNumber: 7n };
      onReplaced?.({ reason: replaced });
      return { status, transactionHash: LANDED, blockNumber: 8n };
    },
  };
}

describe('confirmPoolTransaction', () => {
  it('returns the transaction that landed, with its block', async () => {
    await expect(confirmPoolTransaction(client('success'), SENT)).resolves.toEqual({ hash: SENT, block: 7n });
  });

  it('accepts a gas-only speed-up and returns its hash, not the one that never mined', async () => {
    await expect(confirmPoolTransaction(client('success', 'repriced'), SENT)).resolves.toEqual({ hash: LANDED, block: 8n });
  });

  it('does not count a canceled transaction, though the cancel itself succeeded, and stops the action', async () => {
    const canceled = confirmPoolTransaction(client('success', 'cancelled'), SENT);
    await expect(canceled).rejects.toThrow(/canceled in the wallet/);
    await expect(canceled).rejects.toBeInstanceOf(WalletStepError);
  });

  it('does not count a different transaction sent in its place', async () => {
    await expect(confirmPoolTransaction(client('success', 'replaced'), SENT)).rejects.toThrow(/replaced the transaction/);
    await expect(confirmPoolTransaction(client('success', 'replaced'), SENT)).rejects.toBeInstanceOf(WalletStepError);
  });

  it('throws on a revert, sped up or not, as an on-chain failure rather than a wallet stop', async () => {
    await expect(confirmPoolTransaction(client('reverted'), SENT)).rejects.toThrow(/reverted/);
    await expect(confirmPoolTransaction(client('reverted', 'repriced'), SENT)).rejects.toThrow(/reverted/);
    await expect(confirmPoolTransaction(client('reverted'), SENT)).rejects.not.toBeInstanceOf(WalletStepError);
  });
});

describe('isWalletRejection', () => {
  it('finds the wallet\'s rejection however deep viem wraps it', () => {
    const rejected = Object.assign(new Error('User rejected the request.'), { name: 'UserRejectedRequestError' });
    expect(isWalletRejection(new Error('Contract write failed', { cause: rejected }))).toBe(true);
    expect(isWalletRejection(Object.assign(new Error('denied'), { code: 4001 }))).toBe(true);
  });

  it('is not a revert or a network failure', () => {
    expect(isWalletRejection(new Error('execution reverted'))).toBe(false);
    expect(isWalletRejection(Object.assign(new Error('timeout'), { code: -32603 }))).toBe(false);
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
