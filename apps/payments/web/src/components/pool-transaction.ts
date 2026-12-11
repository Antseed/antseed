import type { Hex, ReplacementReason, TransactionReceipt } from 'viem';

/** The part of a viem public client that waits for a pool transaction. */
export interface ReceiptClient {
  waitForTransactionReceipt(args: {
    hash: Hex;
    onReplaced?: (replacement: { reason: ReplacementReason }) => void;
  }): Promise<Pick<TransactionReceipt, 'status' | 'transactionHash'>>;
}

/**
 * Waits for a pool transaction and returns the hash that landed. Viem
 * resolves with the replacement's receipt when the wallet sends another
 * transaction at the same nonce: only a gas-only speed-up ('repriced') still
 * makes the call. A cancel or a different transaction did not, so it never
 * counts, however its own receipt ended.
 */
export async function confirmPoolTransaction(client: ReceiptClient, hash: Hex): Promise<Hex> {
  let replaced = null as ReplacementReason | null;
  const receipt = await client.waitForTransactionReceipt({ hash, onReplaced: ({ reason }) => { replaced = reason; } });
  if (replaced === 'cancelled') throw new Error('The transaction was canceled in the wallet, so it did nothing.');
  if (replaced === 'replaced') throw new Error('The wallet replaced the transaction with a different one, so it did nothing.');
  if (receipt.status !== 'success') throw new Error('The transaction reverted.');
  return receipt.transactionHash;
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
