import { describe, expect, it, vi } from 'vitest';
import type { Hex, ReplacementReason } from 'viem';
import { confirmPoolTransaction, isWalletRejection, sameWallet, sendPoolTransaction, UnconfirmedTransactionError, WalletStepError, type ReceiptClient } from './pool-transaction';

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

  it('stops the action, naming the sent hash, when the wait for its receipt fails: it may have landed, so it is no revert', async () => {
    const unreadable: ReceiptClient = { waitForTransactionReceipt: async () => { throw new Error('HTTP request failed'); } };
    const waited = confirmPoolTransaction(unreadable, SENT);
    await expect(waited).rejects.toBeInstanceOf(UnconfirmedTransactionError);
    await expect(waited).rejects.toBeInstanceOf(WalletStepError);
    await expect(waited).rejects.toThrow(new RegExp(`${SENT} was sent, but its result couldn’t be read`));
    await expect(waited).rejects.not.toThrow(/reverted/);
    await expect(waited).rejects.toMatchObject({ hash: SENT });
  });
});

describe('sendPoolTransaction', () => {
  const rejected = () => Object.assign(new Error('User rejected the request.'), { name: 'UserRejectedRequestError' });

  it('switches the network, sends and returns the transaction that landed', async () => {
    const ensureNetwork = vi.fn(async () => {});
    await expect(sendPoolTransaction(client('success'), { ensureNetwork, write: async () => SENT })).resolves.toEqual({ hash: SENT, block: 7n });
    expect(ensureNetwork).toHaveBeenCalledOnce();
  });

  it('stops the action, sending nothing, when the wallet rejects the network switch', async () => {
    const write = vi.fn(async () => SENT);
    const sent = sendPoolTransaction(client('success'), { ensureNetwork: async () => { throw new Error('Switch failed', { cause: rejected() }); }, write });
    await expect(sent).rejects.toBeInstanceOf(WalletStepError);
    await expect(sent).rejects.toThrow(/rejected the network switch/);
    expect(write).not.toHaveBeenCalled();
  });

  it('stops the action the same way when the wallet cannot be put on the payments network', async () => {
    const write = vi.fn(async () => SENT);
    const sent = sendPoolTransaction(client('success'), { ensureNetwork: async () => { throw new Error('Please switch your wallet to Base and try again.'); }, write });
    await expect(sent).rejects.toBeInstanceOf(WalletStepError);
    await expect(sent).rejects.toThrow(/Please switch your wallet to Base/);
    expect(write).not.toHaveBeenCalled();
  });

  it('stops the action when the wallet rejects the transaction, and passes any other send failure through', async () => {
    const ok = async () => {};
    await expect(sendPoolTransaction(client('success'), { ensureNetwork: ok, write: async () => { throw rejected(); } })).rejects.toBeInstanceOf(WalletStepError);
    const failed = sendPoolTransaction(client('success'), { ensureNetwork: ok, write: async () => { throw new Error('gas estimation failed'); } });
    await expect(failed).rejects.toThrow(/gas estimation failed/);
    await expect(failed).rejects.not.toBeInstanceOf(WalletStepError);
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
