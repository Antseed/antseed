import { getAddress, isHexString, keccak256 } from 'ethers'
import { buyerFetch } from './buyer-control.js'
import { errorMessage } from './errors.js'
import { formatUsdc } from './money.js'
import type { GatewayStore, LedgerEntryInput, TopupNotPaidReason, TopupPaymentRecord } from './store.js'
import type { TopupChain, TopupChainOutcome, TopupPaymentOnChain } from './topup-chain.js'
import { DEFAULT_MAX_TIMEOUT_SECONDS, type PaymentPayload, type PaymentRequirements, type X402Facilitator } from './x402.js'

/** The key a top-up is for: its id and the buyer identity whose wallet it pays. */
export interface TopupKey {
  id: string
  buyerIdentity: string
}

/**
 * How a top-up stands, as the gateway answers it.
 * paid    — 200: the USDC is in the wallet of `keyId` (the key the payment was first sent for), in `transaction`.
 * failed  — 402: the payment did not pay and never will; nothing was charged (`errorReason`).
 * pending — 202: handed to the network and not decided yet; the same payment sent again answers it.
 */
export type TopupAnswer =
  | { kind: 'paid'; transaction: string; payer: string; keyId: string; buyerIdentity: string; amountUsdc: number }
  | { kind: 'failed'; errorReason: string }
  | { kind: 'pending' }

type PaidAnswer = Extract<TopupAnswer, { kind: 'paid' }>

export interface TopupSettler {
  /** What a payer is told about when its credits can be spent, once paid. */
  readonly creditsAvailable: string
  /** The least validity a new payment must have left; the x402 default when unset. */
  readonly minValiditySecs?: number
  /** The most validity a new payment may have left; no limit when unset. */
  readonly maxValiditySecs?: number
  /**
   * A payment this settlement has seen before, answered from its record and the chain whatever its
   * validity now (and whatever a smart account's signer approves now); null for one it has not seen.
   */
  recall?(payment: PaymentPayload, requirements: PaymentRequirements): Promise<TopupAnswer | null>
  /**
   * Settle a payment the gateway checked (amount, recipient, signature, validity) for `key`. A paid
   * answer is already booked to the ledger.
   */
  settle(payment: PaymentPayload, requirements: PaymentRequirements, key: TopupKey): Promise<TopupAnswer>
}

/**
 * The ledger credit of a paid top-up. Its reference is one per payment, so it is booked once.
 * EIP-3009 nonces are per payer, so two payers may choose the same one; the payer is part of it.
 * (Top-ups a facilitator settled before this left the payer out; a facilitator never settles the
 * same payment twice.)
 */
function topupCredit(paid: PaidAnswer, network: string, payer: string, nonce: string): LedgerEntryInput {
  return {
    kind: 'credit',
    keyId: paid.keyId,
    buyerIdentity: paid.buyerIdentity,
    amountUsdc: paid.amountUsdc,
    externalRef: `x402:${network}:${payer.toLowerCase()}:${nonce.toLowerCase()}`,
    note: `x402 top-up from ${paid.payer}, tx ${paid.transaction}`,
    createdAt: Date.now(),
  }
}

/**
 * Settlement by an x402 facilitator (`--x402-facilitator cdp|payai|<url>`): it submits the transfer
 * into the key's wallet, and the buyer's deposit watcher sweeps the wallet into its credits.
 * `recall` answers payments handed to the network before the gateway switched to the facilitator,
 * so one of them sent again is never settled a second time for another key.
 */
export function facilitatorSettler(
  facilitator: X402Facilitator,
  store: GatewayStore,
  log: (message: string) => void = () => {},
  recall?: TopupSettler['recall'],
): TopupSettler {
  return {
    creditsAvailable: 'within about a minute',
    ...(recall ? { recall } : {}),
    async settle(payment, requirements, key) {
      let paid: PaidAnswer
      try {
        const verified = await facilitator.verify(payment, requirements)
        if (!verified.isValid) return { kind: 'failed', errorReason: verified.invalidReason ?? 'unexpected_verify_error' }
        const settled = await facilitator.settle(payment, requirements)
        if (!settled.success) return { kind: 'failed', errorReason: settled.errorReason ?? 'unexpected_settle_error' }
        paid = {
          kind: 'paid',
          transaction: settled.transaction,
          payer: settled.payer || payment.payload.authorization.from,
          keyId: key.id,
          buyerIdentity: key.buyerIdentity,
          amountUsdc: Number(requirements.amount),
        }
      } catch (error) {
        log(`gateway facilitator error: ${errorMessage(error)}`)
        return { kind: 'failed', errorReason: 'unexpected_settle_error' }
      }
      try {
        store.recordLedgerEntry(topupCredit(paid, requirements.network, payment.payload.authorization.from, payment.payload.authorization.nonce))
      } catch (error) {
        // The USDC has already moved; a failed bookkeeping write must not turn the payment into an error.
        log(`gateway top-up settled but NOT recorded in the ledger: key=${key.id} amount=${formatUsdc(paid.amountUsdc)} tx=${paid.transaction}: ${errorMessage(error)}`)
      }
      return paid
    },
  }
}

/** Blocks before the head a payment is searched from, for an RPC whose head is a little behind another's. */
const FROM_BLOCK_MARGIN = 5
/** How long a request waits for the chain to decide a payment it handed on, before answering pending. */
const DEFAULT_ANSWER_WAIT_MS = 45_000
const DEFAULT_POLL_MS = 2_000
/** A relayer refuses a payment with less than 30 s left; offering it can take a few relayers' turns. */
export const NETWORK_MIN_VALIDITY_SECS = 60
/** Seconds a pending answer suggests waiting before the payment is sent again. */
export const TOPUP_RETRY_AFTER_SECS = 15

const FAILURE = {
  alreadyUsed: 'payment_already_used: this authorization was already used or cancelled; sign a new payment',
  expiredUnpaid: 'settlement_failed: the payment expired before it landed and nothing was charged; sign a new one',
  expired: 'invalid_exact_evm_payload_authorization_valid_before',
  unavailable: 'settlement_unavailable: no peer that settles top-ups is reachable; try again later',
  belowMinimum: 'amount_below_minimum: the top-up does not cover the relay fee and the deposit minimum',
  creditLimit: 'credit_limit_exceeded: this key\'s wallet is at its credit limit; spend some credits first',
} as const

/** What the gateway sends its buyer's `POST /_antseed/deposits/transfer`. */
export interface TransferTopupBody {
  identity: string
  transfer: { from: string; value: string; validAfter: number; validBefore: number; nonce: string; signature: string }
}

export interface NetworkSettlementOptions {
  store: GatewayStore
  /** The x402 network the chain reader reads, `eip155:<chainId>`. */
  network: string
  chain: TopupChain
  buyerPort: number
  secret: string
  log?: (message: string) => void
  /** Longest a request waits for the chain before answering pending. */
  answerWaitMs?: number
  pollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/**
 * Settlement by the Antseed network, with no facilitator. The gateway records the payment, hands it
 * to its buyer (`POST /_antseed/deposits/transfer`), which offers it to sellers that relay transfers;
 * one submits it into the key's wallet, and the buyer's deposit watcher sweeps it into credits like
 * any deposit. What the payer is told comes only from the chain (see `topup-chain.ts`):
 *
 * - refused before anyone else saw it (below the minimum, over the credit limit, no relayer): 402,
 *   and the record is dropped, so the same payment may be sent again;
 * - handed on: 200 once the chain shows it paid this key's wallet, 402 once it shows it never will
 *   (used otherwise, cancelled, or expired unused), and 202 while it has not decided. The record
 *   keeps the key it was sent for, so a lost answer, a restart or a retry on another key of the same
 *   wallet never books it twice or elsewhere; {@link resolvePending} settles records nobody asks about.
 */
export class NetworkTopupSettlement implements TopupSettler {
  readonly creditsAvailable = 'within about a minute'
  readonly minValiditySecs = NETWORK_MIN_VALIDITY_SECS
  // A pending payment is decided once it expires: no later than the 402 asks for, give or take a minute.
  readonly maxValiditySecs = DEFAULT_MAX_TIMEOUT_SECONDS + 60
  private readonly _o: Required<Omit<NetworkSettlementOptions, 'log'>> & { log: (message: string) => void }
  private _resolving = false

  constructor(options: NetworkSettlementOptions) {
    this._o = {
      answerWaitMs: DEFAULT_ANSWER_WAIT_MS,
      pollMs: DEFAULT_POLL_MS,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: () => {},
      ...options,
    }
  }

  async recall(payment: PaymentPayload, requirements: PaymentRequirements): Promise<TopupAnswer | null> {
    const { authorization, signature } = payment.payload
    // A signature that is not bytes was never recorded: the gateway's own checks refuse it.
    if (!isHexString(signature, true)) return null
    const record = this._o.store.getTopupPayment(requirements.network, authorization.from, authorization.nonce)
    if (!record) return null
    // The same payment is the same signature, for the same wallet and amount. Anything else under
    // this payer's nonce is another payment, and only one of them can ever land.
    const same = record.signatureHash === keccak256(signature).toLowerCase()
      && sameAddress(record.payTo, requirements.payTo) && sameAddress(record.payTo, authorization.to)
      && String(record.amountUsdc) === requirements.amount && String(record.amountUsdc) === authorization.value
    if (!same) return { kind: 'failed', errorReason: FAILURE.alreadyUsed }
    return this._answer(record, this._o.now() + this._o.answerWaitMs)
  }

  async settle(payment: PaymentPayload, requirements: PaymentRequirements, key: TopupKey): Promise<TopupAnswer> {
    const { authorization, signature } = payment.payload
    const until = this._o.now() + this._o.answerWaitMs
    let fromBlock: number
    try {
      // Only a payment still open is handed on; one used already did not come through this gateway.
      fromBlock = Math.max(0, await this._o.chain.head() - FROM_BLOCK_MARGIN)
      const before = await this._o.chain.outcome({
        payer: authorization.from, payTo: requirements.payTo, value: BigInt(requirements.amount),
        nonce: authorization.nonce, validBefore: Number(authorization.validBefore), fromBlock,
      })
      if (before.state === 'expired') return { kind: 'failed', errorReason: FAILURE.expired }
      if (before.state !== 'open') return { kind: 'failed', errorReason: FAILURE.alreadyUsed }
    } catch (error) {
      this._o.log(`gateway top-up: chain unreadable before settling: key=${key.id}: ${errorMessage(error)}`)
      return { kind: 'failed', errorReason: FAILURE.unavailable }
    }

    const record = {
      network: requirements.network,
      payer: authorization.from,
      nonce: authorization.nonce,
      keyId: key.id,
      buyerIdentity: key.buyerIdentity,
      payTo: requirements.payTo,
      amountUsdc: Number(requirements.amount),
      validBefore: Number(authorization.validBefore),
      fromBlock,
      signatureHash: keccak256(signature),
      createdAt: this._o.now(),
    }
    // Written before anyone else sees the payment. A concurrent copy of it answers from the first.
    if (!this._o.store.insertTopupPayment(record)) return (await this.recall(payment, requirements))!

    const refused = await this._handToBuyer(key, {
      identity: key.buyerIdentity,
      transfer: {
        from: authorization.from,
        value: authorization.value,
        validAfter: Number(authorization.validAfter),
        validBefore: Number(authorization.validBefore),
        nonce: authorization.nonce,
        signature,
      },
    })
    if (refused) {
      this._o.store.deleteUnsentTopupPayment(record)
      return { kind: 'failed', errorReason: refused }
    }
    return this._answer(this._o.store.getTopupPayment(record.network, record.payer, record.nonce)!, until)
  }

  /**
   * Settle every pending payment the chain has decided; run on a timer, so a payment is booked even
   * if its payer never asks again, and whatever settles new top-ups now. Never overlaps itself.
   */
  async resolvePending(): Promise<void> {
    if (this._resolving) return
    this._resolving = true
    try {
      // Only this chain's: a payment made on another (the gateway's chain was changed since) waits for it.
      for (const record of this._o.store.pendingTopupPayments(this._o.network)) await this._resolve(record)
    } finally {
      this._resolving = false
    }
  }

  /** The answer for a recorded payment, reading the chain until it decides or `until` passes. */
  private async _answer(record: TopupPaymentRecord, until: number): Promise<TopupAnswer> {
    for (;;) {
      const current = record.status === 'pending' ? await this._resolve(record) : record
      if (current.status === 'paid') return paidAnswer(current, current.transactionHash!)
      if (current.status === 'not_paid') {
        return { kind: 'failed', errorReason: current.reason === 'expired' ? FAILURE.expiredUnpaid : FAILURE.alreadyUsed }
      }
      if (this._o.now() + this._o.pollMs > until) return { kind: 'pending' }
      await this._o.sleep(this._o.pollMs)
      record = current
    }
  }

  /**
   * Read the chain for a pending record and settle it when the chain has decided: the record as it
   * stands. A payment found paid whose ledger credit cannot be written stays pending in the store
   * (the resolver tries again), but is answered as paid.
   */
  private async _resolve(record: TopupPaymentRecord): Promise<TopupPaymentRecord> {
    let outcome: TopupChainOutcome
    try {
      outcome = await this._o.chain.outcome(onChain(record))
    } catch (error) {
      this._o.log(`gateway top-up: chain unreadable for payment ${record.nonce.slice(0, 10)}...: ${errorMessage(error)}`)
      return record
    } finally {
      this._o.store.markTopupPaymentChecked(record)
    }
    if (outcome.state === 'open' || outcome.state === 'unknown') return record
    const at = this._o.now()
    if (outcome.state === 'paid') {
      const paid = paidAnswer(record, outcome.transaction)
      try {
        this._o.store.settleTopupPayment(record, {
          status: 'paid',
          transactionHash: outcome.transaction,
          credit: topupCredit(paid, record.network, record.payer, record.nonce),
        }, at)
        this._o.log(`gateway top-up: key=${record.keyId} identity=${record.buyerIdentity} amount=${formatUsdc(record.amountUsdc)} tx=${outcome.transaction}`)
      } catch (error) {
        this._o.log(`gateway top-up paid but NOT recorded yet, retrying: key=${record.keyId} amount=${formatUsdc(record.amountUsdc)} tx=${outcome.transaction}: ${errorMessage(error)}`)
        return { ...record, status: 'paid', transactionHash: outcome.transaction, settledAt: at }
      }
    } else {
      const reason: TopupNotPaidReason = outcome.state === 'not-paid' ? outcome.reason : 'expired'
      this._o.store.settleTopupPayment(record, { status: 'not_paid', reason }, at)
      this._o.log(`gateway top-up did not pay: key=${record.keyId} payment=${record.nonce.slice(0, 10)}... (${reason})`)
    }
    return this._o.store.getTopupPayment(record.network, record.payer, record.nonce) ?? record
  }

  /**
   * Hand the payment to the buyer: a 402 reason only when the buyer certainly sent it nowhere (it
   * refused it, or could not be reached at all), else null. Any other outcome (handed on, a timeout,
   * a failure partway) may have reached a relayer, so the chain decides.
   */
  private async _handToBuyer(key: TopupKey, body: TransferTopupBody): Promise<string | null> {
    let response: Response
    try {
      response = await buyerFetch(
        { buyerPort: this._o.buyerPort, secret: this._o.secret, timeoutMs: this._o.answerWaitMs },
        '/_antseed/deposits/transfer',
        { method: 'POST', body },
      )
    } catch (error) {
      if (connectionRefused(error)) return FAILURE.unavailable
      this._o.log(`gateway top-up: buyer did not answer: key=${key.id}: ${errorMessage(error)}`)
      return null
    }
    if (response.ok) return null
    // 4xx and 503 are answered before the payment goes anywhere; a 5xx otherwise may come after.
    if (response.status >= 500 && response.status !== 503) return null
    const refusal = await response.json().catch(() => ({})) as { code?: string; maxBaseUnits?: string; minBaseUnits?: string; error?: string }
    this._o.log(`gateway top-up refused by the buyer: key=${key.id} status=${response.status} ${refusal.code ?? refusal.error ?? ''}`)
    if (refusal.code === 'below-minimum') {
      const min = baseUnits(refusal.minBaseUnits)
      return min > 0 ? `amount_below_minimum: a top-up must be at least ${formatUsdc(min)}` : FAILURE.belowMinimum
    }
    if (refusal.code === 'credit-limit') {
      const max = baseUnits(refusal.maxBaseUnits)
      return max > 0 ? `credit_limit_exceeded: this key's wallet can take at most ${formatUsdc(max)} right now` : FAILURE.creditLimit
    }
    return FAILURE.unavailable
  }
}

/** The paid answer for a recorded payment: always for the key it was first sent for. */
function paidAnswer(record: TopupPaymentRecord, transaction: string): PaidAnswer {
  return {
    kind: 'paid',
    transaction,
    payer: getAddress(record.payer),
    keyId: record.keyId,
    buyerIdentity: record.buyerIdentity,
    amountUsdc: record.amountUsdc,
  }
}

function onChain(record: TopupPaymentRecord): TopupPaymentOnChain {
  return {
    payer: record.payer,
    payTo: record.payTo,
    value: BigInt(record.amountUsdc),
    nonce: record.nonce,
    validBefore: record.validBefore,
    fromBlock: record.fromBlock,
  }
}

/** A positive safe-integer amount of base units from a decimal string, else 0. */
function baseUnits(value: string | undefined): number {
  const parsed = value && /^\d+$/.test(value) ? Number(value) : 0
  return Number.isSafeInteger(parsed) ? parsed : 0
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function connectionRefused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } } | null)?.cause
  return cause?.code === 'ECONNREFUSED'
}
