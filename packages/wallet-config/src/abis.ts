/** Contract ABI fragments the browser apps call through wagmi/viem. */
import { parseAbi } from 'viem'

export const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
])

/** AntseedDeposits: buyer deposits, operator withdrawals and operator hand-over. */
export const DEPOSITS_ABI = parseAbi([
  'function deposit(address buyer, uint256 amount) external',
  'function withdraw(address buyer, uint256 amount) external',
  'function setOperator(address buyer, address operator, uint256 nonce, bytes buyerSig) external',
  'function transferOperator(address buyer, address newOperator) external',
])

/**
 * AntseedColonyPool: linking a worker's earnings to a wallet, and claiming them.
 * The same signatures as COLONY_POOL_ABI in @antseed/node's colony-pool-client.
 */
export const COLONY_POOL_ABI = parseAbi([
  'function setPayout(address worker, address payout, uint256 deadline, bytes signature)',
  'function payoutOf(address worker) view returns (address)',
  'function claimUsdc()',
  'function claimAnts(address emissions, uint256[] epochs)',
  'function claimAntsFor(address worker, address emissions, uint256[] epochs)',
  'function claimOwedAnts()',
  // Pulls name the emissions contract: the registry's current one or one the pool settled under.
  'function claimEpochEmissions(address emissions, uint256[] epochs)',
  // Claims wait until ANTS transfers open; the wallet shows this by name.
  'error AntsNotTransferableYet()',
])
