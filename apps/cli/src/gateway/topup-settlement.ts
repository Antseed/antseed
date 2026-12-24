import { buyerFetch } from './buyer-control.js'
import { formatUsdc } from './money.js'
import type { PaymentPayload, PaymentRequirements, SettlementResponse, X402Facilitator } from './x402.js'

/** How a settled top-up reads to the payer: the x402 settlement, and when the credits can be spent. */
export interface TopupSettlement {
  response: SettlementResponse
  /** Shown as `credits_available`. */
  creditsAvailable: string
}

/**
 * Settles an x402 top-up the gateway has already checked (amount, recipient,
 * window, signature) into the wallet of `buyerIdentity`. A failed settlement
 * has `success: false` and an `errorReason` the 402 answer carries.
 */
export type TopupSettler = (payment: PaymentPayload, requirements: PaymentRequirements, buyerIdentity: string) => Promise<TopupSettlement>

function failure(payment: PaymentPayload, requirements: PaymentRequirements, errorReason: string): SettlementResponse {
  return { success: false, errorReason, transaction: '', network: requirements.network, payer: payment.payload.authorization.from }
}

/**
 * Settlement by an x402 facilitator (`--x402-facilitator cdp|payai|<url>`): it
 * submits the transfer into the key's wallet, and the buyer's deposit watcher
 * sweeps the wallet into its credits on its next check.
 */
export function facilitatorSettler(facilitator: X402Facilitator, log: (message: string) => void = () => {}): TopupSettler {
  return async (payment, requirements) => {
    const creditsAvailable = 'within about a minute'
    try {
      const verified = await facilitator.verify(payment, requirements)
      if (!verified.isValid) return { response: failure(payment, requirements, verified.invalidReason ?? 'unexpected_verify_error'), creditsAvailable }
      return { response: await facilitator.settle(payment, requirements), creditsAvailable }
    } catch (error) {
      log(`gateway facilitator error: ${error instanceof Error ? error.message : String(error)}`)
      return { response: failure(payment, requirements, 'unexpected_settle_error'), creditsAvailable }
    }
  }
}

/** A funded sweep can wait for a sweep in flight, then for the transfer to land. */
const NETWORK_SETTLE_TIMEOUT_MS = 120_000

interface FundedSweepAnswer {
  ok?: boolean
  fundingTxHash?: string | null
  code?: string
  error?: string
  maxBaseUnits?: string
}

/**
 * Settlement by the Antseed network, with no facilitator: the gateway hands
 * the payment to its buyer (`POST /_antseed/deposits/funded`), which offers
 * it with a sweep of the same amount to sellers that relay funded sweeps. The
 * seller submits the transfer, then the sweep, and earns the relay's fee, so
 * the credits can be spent right after.
 */
export function networkSettler(options: { buyerPort: number; secret: string; timeoutMs?: number }): TopupSettler {
  return async (payment, requirements, buyerIdentity) => {
    const creditsAvailable = 'within seconds'
    const authorization = payment.payload.authorization
    let answer: FundedSweepAnswer
    try {
      const response = await buyerFetch(
        { buyerPort: options.buyerPort, secret: options.secret, timeoutMs: options.timeoutMs ?? NETWORK_SETTLE_TIMEOUT_MS },
        '/_antseed/deposits/funded',
        {
          method: 'POST',
          body: {
            identity: buyerIdentity,
            funding: {
              from: authorization.from,
              value: authorization.value,
              validAfter: Number(authorization.validAfter),
              validBefore: Number(authorization.validBefore),
              nonce: authorization.nonce,
              signature: payment.payload.signature,
            },
          },
        },
      )
      answer = await response.json().catch(() => ({})) as FundedSweepAnswer
    } catch {
      return { response: failure(payment, requirements, 'settlement_unavailable'), creditsAvailable }
    }
    if (answer.ok) {
      return {
        response: { success: true, transaction: answer.fundingTxHash ?? '', network: requirements.network, payer: authorization.from },
        creditsAvailable,
      }
    }
    return { response: failure(payment, requirements, networkErrorReason(answer)), creditsAvailable }
  }
}

/** The 402's error for a refused funded sweep; a credit limit names the most the wallet takes now. */
function networkErrorReason(answer: FundedSweepAnswer): string {
  switch (answer.code) {
    case 'credit-limit': {
      const max = answer.maxBaseUnits && /^\d+$/.test(answer.maxBaseUnits) ? Number(answer.maxBaseUnits) : 0
      return max > 0 && Number.isSafeInteger(max)
        ? `credit_limit_exceeded: this key's wallet can take at most ${formatUsdc(max)} right now`
        : 'credit_limit_exceeded: this key\'s wallet is at its credit limit; spend some credits first'
    }
    case 'below-minimum': return 'amount_below_minimum'
    case 'busy': return 'settlement_busy: try again in a minute'
    case 'expiring': return 'invalid_exact_evm_payload_authorization_valid_before'
    case 'no-relayer': return 'settlement_unavailable: no peer that settles top-ups is reachable; try again later'
    case 'not-settled': return 'settlement_failed: no peer settled the payment; try again'
    case 'used': return 'payment_already_used: sign a new payment'
    default: return 'settlement_failed'
  }
}
