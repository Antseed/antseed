import type { BuyerChannelStore } from './channel-store-types.js';
import { buyerFault } from './errors.js';

interface OpenBuyer {
  readonly wallet: string;
  readonly capped: boolean;
}

const openBuyers = new WeakMap<BuyerChannelStore, Set<OpenBuyer>>();

/**
 * A total budget counts only what its own payment manager is signing, so while
 * one is set no other manager may sign for the wallet, and no other process on
 * the store's data. Throws when one already does. Returns the release.
 */
export function openBuyer(store: BuyerChannelStore, address: string, capped: boolean): () => void {
  const buyers = openBuyers.get(store) ?? new Set();
  const buyer = { wallet: address.toLowerCase(), capped };
  if ([...buyers].some((other) => other.wallet === buyer.wallet && (capped || other.capped))) {
    throw buyerFault(
      'This wallet already has an open payment manager on this channel store. With maxTotalBudgetUsdc set for either, only one may run: close the other one first',
      'buyer-reserve-misconfigured',
    );
  }
  store.lockForBuyer?.(capped);
  openBuyers.set(store, buyers.add(buyer));
  return () => { buyers.delete(buyer); };
}
