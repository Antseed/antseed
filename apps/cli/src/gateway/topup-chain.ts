import { Contract, Interface, zeroPadValue, type AbstractProvider, type Log } from 'ethers'

/**
 * What the chain says about an x402 payment (a USDC `transferWithAuthorization`) the gateway handed
 * to relayers. The gateway answers a payer only from this, never from what a buyer or relayer reports.
 *
 * paid      — a transaction used the payer's authorization and, in the same call, moved exactly the
 *             signed amount from the payer to the key's wallet (`transaction`).
 * not-paid  — the authorization was used without paying the key's wallet (`reason`): cancelled by the
 *             payer, or spent by another transfer signed with the same nonce. It can never pay now.
 * expired   — unused at a block whose timestamp is at or past `validBefore`: USDC refuses it from
 *             then on, so it can never pay.
 * open      — unused, and still able to land.
 * unknown   — used, but the logs that say how are not readable yet (an RPC behind, or failing).
 */
export type TopupChainOutcome =
  | { state: 'paid'; transaction: string }
  | { state: 'not-paid'; reason: 'cancelled' | 'used-otherwise' }
  | { state: 'expired' | 'open' | 'unknown' }

export interface TopupPaymentOnChain {
  payer: string
  payTo: string
  value: bigint
  nonce: string
  validBefore: number
  /** A block no later than the one the payment was handed on at: it cannot have landed before it. */
  fromBlock: number
}

export interface TopupChain {
  /** The latest block number: what a payment handed on now records as its `fromBlock`. */
  head(): Promise<number>
  outcome(payment: TopupPaymentOnChain): Promise<TopupChainOutcome>
}

const USDC_INTERFACE = new Interface([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])
const AUTHORIZATION_USED = USDC_INTERFACE.getEvent('AuthorizationUsed')!.topicHash
const AUTHORIZATION_CANCELED = USDC_INTERFACE.getEvent('AuthorizationCanceled')!.topicHash
const TRANSFER = USDC_INTERFACE.getEvent('Transfer')!.topicHash
/**
 * How many blocks after `fromBlock` the payment's use is searched for. A payment is valid for minutes
 * (the 402 asks for at most five), about 150 blocks on Base; this leaves a wide margin and keeps each
 * log query within what public RPCs serve.
 */
export const TOPUP_LOG_SPAN_BLOCKS = 2_000

/** {@link TopupChain} over USDC at `usdcAddress`, read through `provider`. */
export function usdcTopupChain(provider: AbstractProvider, usdcAddress: string): TopupChain {
  const usdc = new Contract(usdcAddress, USDC_INTERFACE, provider)
  return {
    head: () => provider.getBlockNumber(),
    async outcome(payment) {
      // State and time at one block: an unused nonce at a block already past validBefore stays unused.
      const block = await provider.getBlock('latest')
      if (!block) return { state: 'unknown' }
      const used = await usdc.getFunction('authorizationState')(payment.payer, payment.nonce, { blockTag: block.number }) as boolean
      if (!used) return { state: block.timestamp >= payment.validBefore ? 'expired' : 'open' }

      const range = { fromBlock: payment.fromBlock, toBlock: Math.min(block.number, payment.fromBlock + TOPUP_LOG_SPAN_BLOCKS) }
      const topics = (event: string) => [event, zeroPadValue(payment.payer, 32), payment.nonce]
      const uses = await provider.getLogs({ address: usdcAddress, topics: topics(AUTHORIZATION_USED), ...range })
      for (const use of uses) {
        // A log comes only from a successful transaction; a receipt not served yet says nothing.
        const receipt = await provider.getTransactionReceipt(use.transactionHash)
        if (!receipt) return { state: 'unknown' }
        if (paysWithUse(receipt.logs, use, usdcAddress, payment)) return { state: 'paid', transaction: use.transactionHash }
      }
      if (uses.length > 0) return { state: 'not-paid', reason: 'used-otherwise' }
      const cancels = await provider.getLogs({ address: usdcAddress, topics: topics(AUTHORIZATION_CANCELED), ...range })
      return cancels.length > 0 ? { state: 'not-paid', reason: 'cancelled' } : { state: 'unknown' }
    },
  }
}

/**
 * Whether the log right after `use` in its transaction is the transfer that authorization made:
 * from the payer to the key's wallet, of exactly the signed value. USDC emits `AuthorizationUsed` and
 * then that `Transfer` in one call, so a transfer elsewhere in the transaction never counts for it.
 */
function paysWithUse(logs: readonly Log[], use: Log, usdcAddress: string, payment: TopupPaymentOnChain): boolean {
  // The very next log of the transaction: USDC makes no call between the two, so nothing comes between.
  const next = logs.find((log) => log.index === use.index + 1)
  if (!next || !sameAddress(next.address, usdcAddress) || next.topics[0] !== TRANSFER) return false
  const transfer = USDC_INTERFACE.parseLog(next)
  return transfer !== null
    && sameAddress(transfer.args.from as string, payment.payer)
    && sameAddress(transfer.args.to as string, payment.payTo)
    && (transfer.args.value as bigint) === payment.value
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}
