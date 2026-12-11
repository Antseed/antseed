/**
 * AntseedColonyPool's payout and claim calls as the browser pages and @antseed/node's
 * ColonyPoolClient both send them: one list of signatures (viem's parseAbi and ethers' Interface
 * both read it) and the contract's per-call epoch limit. Plain data, so a browser build can import
 * it without the Node payment client.
 */
export const COLONY_POOL_CLAIM_FRAGMENTS = [
  'function setPayout(address worker, address payout, uint256 deadline, bytes signature)',
  'function payoutOf(address worker) view returns (address)',
  'function claimUsdc()',
  'function claimAnts(address emissions, uint256[] epochs)',
  'function claimAntsFor(address worker, address emissions, uint256[] epochs)',
  'function claimOwedAnts()',
  // Pulls name the emissions contract: the registry's current one or one the pool settled under.
  'function claimEpochEmissions(address emissions, uint256[] epochs)',
  // Claims wait until ANTS transfers open; a wallet shows this by name.
  'error AntsNotTransferableYet()',
] as const;

/** AntseedColonyPool.MAX_EPOCHS_PER_CLAIM: epochs per claimAnts / claimAntsFor / claimEpochEmissions call. */
export const MAX_EPOCHS_PER_CLAIM = 32;

/** Splits `epochs` into batches one claim call takes (`MAX_EPOCHS_PER_CLAIM` each). */
export function epochBatches<T>(epochs: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(epochs.length / MAX_EPOCHS_PER_CLAIM) },
    (_, index) => epochs.slice(index * MAX_EPOCHS_PER_CLAIM, (index + 1) * MAX_EPOCHS_PER_CLAIM));
}
