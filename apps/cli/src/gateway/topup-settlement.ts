import type { FundedTopupAnswer, FundedTopupErrorCode } from '../proxy/deposit-watcher.js'
import { buyerFetch } from './buyer-control.js'
import { formatUsdc } from './money.js'
import type { PaymentPayload, PaymentRequirements, SettlementResponse, X402Facilitator } from './x402.js'

/** How a settled top-up reads to the payer: the x402 settlement, and when the credits can be spent. */
export interface TopupSettlement {
  response: SettlementResponse
  /** Shown as `credits_available`. */
  creditsAvailable: string
  /**
   * Not settled yet, and not failed: the transfer is on its way and can land until `validBefore`
   * (unix seconds). Settling the same payment again answers how it went.
   */
  pending?: { validBefore: number }
  /** A failure that settling the same payment again cannot change: it never landed and never will. */
  final?: boolean
}

/**
 * Settles an x402 top-up the gateway has already checked (amount, recipient,
 * window, signature) into the wallet of `buyerIdentity`. A failed settlement
 * has `success: false` and an `errorReason` the 402 answer carries.
 * `checkOnly` settles nothing: it only answers how a payment handed in before
 * went (a settler that cannot tell answers a failure).
 */
export type TopupSettler = (
  payment: PaymentPayload,
  requirements: PaymentRequirements,
  buyerIdentity: string,
  options?: { checkOnly?: boolean },
) => Promise<TopupSettlement>

function failure(payment: PaymentPayload, requirements: PaymentRequirements, errorReason: string): SettlementResponse {
  return { success: false, errorReason, transaction: '', network: requirements.network, payer: payment.payload.authorization.from }
}

/**
 * Settlement by an x402 facilitator (`--x402-facilitator cdp|payai|<url>`): it
 * submits the transfer into the key's wallet, and the buyer's deposit watcher
 * sweeps the wallet into its credits on its next check.
 */
export function facilitatorSettler(facilitator: X402Facilitator, log: (message: string) => void = () => {}): TopupSettler {
  return async (payment, requirements, _buyerIdentity, options) => {
    const creditsAvailable = 'within about a minute'
    if (options?.checkOnly) return { response: failure(payment, requirements, 'unexpected_settle_error'), creditsAvailable }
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

/**
 * Settlement by the Antseed network, with no facilitator: the gateway hands
 * the payment to its buyer (`POST /_antseed/deposits/funded`), which offers
 * it with a sweep of the same amount to sellers that relay funded sweeps. The
 * seller submits the transfer, then the sweep, and earns the relay's fee, so
 * the credits can be spent right after.
 */
export function networkSettler(options: { buyerPort: number; secret: string; timeoutMs?: number }): TopupSettler {
  return async (payment, requirements, buyerIdentity, settleOptions) => {
    const creditsAvailable = 'within seconds'
    const authorization = payment.payload.authorization
    const validBefore = Number(authorization.validBefore)
    // The buyer may have it and gave no clear answer: it may be on its way, so it is not a failure
    // the payer should answer with a new payment while it can still land.
    const indeterminate = (): TopupSettlement => validBefore > Math.floor(Date.now() / 1000)
      ? { response: failure(payment, requirements, NETWORK_ERROR_REASONS.pending), creditsAvailable, pending: { validBefore } }
      : { response: failure(payment, requirements, 'settlement_unavailable'), creditsAvailable }
    let status: number
    let answer: FundedTopupAnswer
    try {
      const response = await buyerFetch(
        { buyerPort: options.buyerPort, secret: options.secret, timeoutMs: options.timeoutMs ?? NETWORK_SETTLE_TIMEOUT_MS },
        '/_antseed/deposits/funded',
        {
          method: 'POST',
          body: {
            identity: buyerIdentity,
            ...(settleOptions?.checkOnly ? { checkOnly: true } : {}),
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
      status = response.status
      answer = await response.json() as FundedTopupAnswer
    } catch {
      // A timeout or a lost or unreadable answer: the buyer may still be settling it.
      return indeterminate()
    }
    if (answer.ok && answer.fundingTxHash) {
      return {
        response: { success: true, transaction: answer.fundingTxHash, network: requirements.network, payer: authorization.from },
        creditsAvailable,
      }
    }
    if (answer.code === 'pending') return { ...indeterminate(), pending: { validBefore: answer.validBefore ?? validBefore } }
    // The buyer failed with no refusal of its own (a 5xx): it may have offered the payment first.
    if (!answer.code && status >= 500 && status !== 503) return indeterminate()
    const settlement: TopupSettlement = { response: failure(payment, requirements, networkErrorReason(answer)), creditsAvailable }
    if (answer.code === 'not-settled' || answer.code === 'used') settlement.final = true
    return settlement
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
  pending: 'settlement_pending: the payment is on its way; send this same payment again to check, and sign no new one',
  unknown: 'settlement_failed: this payment was not handed in before; sign a new one',
  used: 'payment_already_used: sign a new payment',
}

/** The 402's error for a refused funded top-up; a credit limit names the most the wallet takes now. */
function networkErrorReason(answer: FundedTopupAnswer): string {
  if (answer.code === 'credit-limit') {
    const max = answer.maxBaseUnits && /^\d+$/.test(answer.maxBaseUnits) ? Number(answer.maxBaseUnits) : 0
    if (max > 0 && Number.isSafeInteger(max)) return `credit_limit_exceeded: this key's wallet can take at most ${formatUsdc(max)} right now`
  }
  return (answer.code && NETWORK_ERROR_REASONS[answer.code]) ?? 'settlement_failed'
}

/** A top-up the gateway answered as pending: what to record once it lands. */
export interface PendingTopup {
  keyId: string
  buyerIdentity: string
  amountUsdc: number
  payment: PaymentPayload
  requirements: PaymentRequirements
  /** When to stop asking (ms): an hour past the payment's expiry, for a buyer that cannot answer. */
  giveUpAt: number
}

/** How often pending top-ups are settled again. */
const PENDING_TOPUP_RECHECK_MS = 15_000
const PENDING_TOPUP_GRACE_MS = 60 * 60_000

/**
 * Top-ups answered as pending, settled again until they land (then `onSettled` records them), turn
 * out never to land, or give up an hour past their expiry. Kept in memory: after a restart, the
 * payer's own retry of the same payment answers from the chain.
 */
export class PendingTopups {
  private readonly _entries = new Map<string, PendingTopup>()
  private _timer: ReturnType<typeof setInterval> | null = null
  private _checking = false

  constructor(
    private readonly _settle: TopupSettler,
    private readonly _onSettled: (topup: PendingTopup, settlement: TopupSettlement) => void,
    private readonly _recheckMs = PENDING_TOPUP_RECHECK_MS,
  ) {}

  get size(): number {
    return this._entries.size
  }

  add(topup: Omit<PendingTopup, 'giveUpAt'>, validBefore: number): void {
    this._entries.set(pendingKey(topup.payment), { ...topup, giveUpAt: validBefore * 1000 + PENDING_TOPUP_GRACE_MS })
    this._timer ??= setInterval(() => { void this.recheckAll() }, this._recheckMs)
    this._timer.unref?.()
  }

  /** The pending top-up this exact payment (same nonce and signature) started, for the same key. */
  match(payment: PaymentPayload, keyId: string): PendingTopup | null {
    const entry = this._entries.get(pendingKey(payment))
    return entry && entry.keyId === keyId && entry.payment.payload.signature === payment.payload.signature ? entry : null
  }

  /** Settle one pending top-up again; records it when it landed and forgets it once that can no longer change. */
  async recheck(topup: PendingTopup): Promise<TopupSettlement> {
    const settlement = await this._settle(topup.payment, topup.requirements, topup.buyerIdentity)
    const key = pendingKey(topup.payment)
    if (settlement.response.success) {
      this._entries.delete(key)
      this._onSettled(topup, settlement)
    } else if (settlement.final || (!settlement.pending && Date.now() >= topup.giveUpAt)) {
      this._entries.delete(key)
    }
    this._stopWhenEmpty()
    return settlement
  }

  async recheckAll(): Promise<void> {
    if (this._checking) return
    this._checking = true
    try {
      for (const topup of [...this._entries.values()]) await this.recheck(topup).catch(() => undefined)
    } finally {
      this._checking = false
    }
  }

  stop(): void {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  private _stopWhenEmpty(): void {
    if (this._entries.size === 0) this.stop()
  }
}

function pendingKey(payment: PaymentPayload): string {
  const { from, nonce } = payment.payload.authorization
  return `${payment.accepted.network}:${from.toLowerCase()}:${nonce.toLowerCase()}`
}
