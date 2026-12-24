import type { FundedTopupAnswer, FundedTopupErrorCode } from '../proxy/deposit-watcher.js'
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

/** Past the payment's expiry, how long the buyer may take to answer (its last chain reads). */
const NETWORK_SETTLE_GRACE_MS = 60_000

/**
 * Settlement by the Antseed network, with no facilitator: the gateway hands
 * the payment to its buyer (`POST /_antseed/deposits/funded`), which offers
 * it with a sweep of the same amount to sellers that relay funded sweeps. The
 * seller submits the transfer, then the sweep, and earns the relay's fee. The
 * buyer answers once the outcome is final: the transfer proven on-chain, or
 * refused or expired with nothing charged; that can take until the payment
 * expires, so the gateway waits that long.
 */
export function networkSettler(options: { buyerPort: number; secret: string }): TopupSettler {
  return async (payment, requirements, buyerIdentity) => {
    const creditsAvailable = 'within seconds'
    const authorization = payment.payload.authorization
    const validBefore = Number(authorization.validBefore)
    // The buyer may answer only once the payment expired: wait that long, and a little more.
    const timeoutMs = Math.max(0, validBefore * 1000 - Date.now()) + NETWORK_SETTLE_GRACE_MS
    let answer: FundedTopupAnswer
    try {
      const response = await buyerFetch(
        { buyerPort: options.buyerPort, secret: options.secret, timeoutMs },
        '/_antseed/deposits/funded',
        {
          method: 'POST',
          body: {
            identity: buyerIdentity,
            funding: {
              from: authorization.from,
              value: authorization.value,
              validAfter: Number(authorization.validAfter),
              validBefore,
              nonce: authorization.nonce,
              signature: payment.payload.signature,
            },
          },
        },
      )
      answer = await response.json().catch(() => ({})) as FundedTopupAnswer
    } catch {
      return { response: failure(payment, requirements, 'settlement_unavailable'), creditsAvailable }
    }
    if (answer.ok && answer.fundingTxHash) {
      return {
        response: { success: true, transaction: answer.fundingTxHash, network: requirements.network, payer: authorization.from },
        creditsAvailable,
      }
    }
    return { response: failure(payment, requirements, networkErrorReason(answer)), creditsAvailable }
  }
}

/** The 402's error for each refusal of a funded top-up by the buyer. */
const NETWORK_ERROR_REASONS: Record<FundedTopupErrorCode, string> = {
  'credit-limit': 'credit_limit_exceeded: this key\'s wallet is at its credit limit; spend some credits first',
  'below-minimum': 'amount_below_minimum',
  busy: 'settlement_busy: try again in a minute',
  expiring: 'invalid_exact_evm_payload_authorization_valid_before',
  'no-relayer': 'settlement_unavailable: no peer that settles top-ups is reachable; try again later',
  'not-settled': 'settlement_failed: the payment did not land and nothing was charged; sign a new one',
  used: 'payment_already_used: this authorization was used without paying this key; sign a new payment',
}

/** The 402's error for a refused funded top-up; a credit limit names the most the wallet takes now. */
function networkErrorReason(answer: FundedTopupAnswer): string {
  if (answer.code === 'credit-limit') {
    const max = answer.maxBaseUnits && /^\d+$/.test(answer.maxBaseUnits) ? Number(answer.maxBaseUnits) : 0
    if (max > 0 && Number.isSafeInteger(max)) return `credit_limit_exceeded: this key's wallet can take at most ${formatUsdc(max)} right now`
  }
  return (answer.code && NETWORK_ERROR_REASONS[answer.code]) ?? 'settlement_failed'
}
