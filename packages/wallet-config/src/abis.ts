/** Contract ABI fragments the browser apps call through wagmi/viem. */
import { parseAbi } from 'viem'
import { COLONY_POOL_CLAIM_FRAGMENTS } from '@antseed/protocol/colony-pool'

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
 * AntseedColonyPool: linking a worker's earnings to a wallet, and claiming them. The signatures
 * @antseed/node's COLONY_POOL_ABI starts with too.
 */
export const COLONY_POOL_ABI = parseAbi(COLONY_POOL_CLAIM_FRAGMENTS)
