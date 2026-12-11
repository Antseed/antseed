import type { Hex, ReplacementReason, TransactionReceipt } from 'viem';

/** The part of a viem public client that waits for a pool transaction. */
export interface ReceiptClient {
  waitForTransactionReceipt(args: {
    hash: Hex;
    onReplaced?: (replacement: { reason: ReplacementReason }) => void;
  }): Promise<Pick<TransactionReceipt, 'status' | 'transactionHash' | 'blockNumber'>>;
}

/** A pool transaction that confirmed: the hash that landed and its block. */
export interface SentTransaction {
  hash: Hex;
  block: bigint;
}

/**
 * The user stopped a wallet step: they rejected the request, or canceled or replaced the
 * transaction in the wallet. An action that sends several transactions stops at this rather than
 * ask for the next one; a transaction that reverted on-chain is a plain Error.
 */
export class WalletStepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletStepError';
  }
}

/** Whether `error` (or an error it wraps) is the wallet's rejection of a request (EIP-1193 4001). */
export function isWalletRejection(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current); current = (current as { cause?: unknown }).cause) {
    seen.add(current);
    const { code, name } = current as { code?: unknown; name?: unknown };
    if (code === 4001 || name === 'UserRejectedRequestError') return true;
  }
  return false;
}

/**
 * Waits for a pool transaction and returns the hash that landed, with its block. Viem
 * resolves with the replacement's receipt when the wallet sends another
 * transaction at the same nonce: only a gas-only speed-up ('repriced') still
 * makes the call. A cancel or a different transaction did not, so it never
 * counts, however its own receipt ended.
 */
export async function confirmPoolTransaction(client: ReceiptClient, hash: Hex): Promise<SentTransaction> {
  let replaced = null as ReplacementReason | null;
  const receipt = await client.waitForTransactionReceipt({ hash, onReplaced: ({ reason }) => { replaced = reason; } });
  if (replaced === 'cancelled') throw new WalletStepError('The transaction was canceled in the wallet, so it did nothing.');
  if (replaced === 'replaced') throw new WalletStepError('The wallet replaced the transaction with a different one, so it did nothing.');
  if (receipt.status !== 'success') throw new Error('The transaction reverted.');
  return { hash: receipt.transactionHash, block: receipt.blockNumber };
}

/** The wallet a page sends from: its account and the connector that holds it. */
export interface ActiveWallet {
  address: string | undefined;
  connector: string | undefined;
}

/** The wallet switched accounts or connectors while an action was running. */
export class WalletChangedError extends Error {
  constructor() {
    super('The wallet switched accounts while this was running, so nothing more was sent. Connect the payout wallet and try again.');
    this.name = 'WalletChangedError';
  }
}

/** Whether `now` is still the wallet `start` sent from: the same account through the same connector. */
export function sameWallet(start: ActiveWallet, now: ActiveWallet): boolean {
  return Boolean(start.address && now.address)
    && start.address!.toLowerCase() === now.address!.toLowerCase()
    && start.connector === now.connector;
}
