import { createHash } from 'node:crypto'
import type http from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { newRequestTag } from './accounting.js'
import { errorMessage } from './errors.js'
import { parseUsdToUsdc } from './money.js'
import type { GatewayStore } from './store.js'
import { X402Facilitator, decodeHeaderJson, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './x402.js'

/** Canton tokens have 10 decimals, USD amounts here 6. */
const CANTON_UNITS_PER_USDC_UNIT = 10_000
/** Payments checked at once, and settled at once: requests that are not paid yet must not pile up, nor keep out one that passed the check. */
const MAX_PENDING = 32
/** How often one payment can send a request to the buyer: a seller may be paid each time, even if the client gets no answer. */
export const MAX_TRIES = 5
/** The answer of a facilitator that remembers settling the payment before. */
const ALREADY_SETTLED = 'invalid_exact_canton_payment_already_settled'
/** The refusal of a payment whose ledger transaction has bought an answer, or all its tries. */
const DUPLICATE = { success: false, errorReason: 'duplicate_settlement' }

const party = z.string().regex(/^\S+::\S+$/, 'Not a Canton party ID')
const ConfigSchema = z.strictObject({
  /** The API key sold requests run under: its spend limits and routing policy apply. */
  keyId: z.string(),
  facilitator: z.url(),
  network: z.string().startsWith('canton:'),
  payTo: party,
  /** A US dollar token, taken at one dollar. */
  token: z.strictObject({ id: z.string().min(1), admin: party }),
  /** US dollars per request, by model. */
  prices: z.record(z.string().regex(/^[^@\s]+$/), z.string().transform(parseUsdToUsdc).pipe(z.int().positive())),
  maxInputBytes: z.int().positive(),
  maxOutputTokens: z.int().positive(),
})
export type X402RequestsConfig = z.infer<typeof ConfigSchema>

/** Reads the file given to `--x402-requests`. */
export function readX402Requests(file: string): X402RequestsConfig {
  try {
    return ConfigSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    throw new Error(`Could not read ${file}: ${error instanceof z.ZodError ? z.prettifyError(error) : errorMessage(error)}`)
  }
}

/** What a fixed price covers: text and a limited answer. Other fields can cost more (`n`, web search, files). */
function soldRequest({ prices, maxOutputTokens }: X402RequestsConfig) {
  const text = z.union([z.string(), z.array(z.strictObject({ type: z.literal('text'), text: z.string() }))])
  return z.strictObject({
    model: z.enum(Object.keys(prices)),
    messages: z.array(z.strictObject({ role: z.enum(['system', 'developer', 'user', 'assistant']), content: text })).min(1),
    max_tokens: z.int().positive().max(maxOutputTokens),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stream: z.boolean().optional(),
  })
}

/** What a request costs, and its body as a seller gets it. */
export interface Quote {
  /** What the request holds its room and is logged under. */
  tag: string
  model: string
  priceUsdc: number
  body: Buffer
}

/** Set by the facilitator: who relays the payment, and where it settles. */
type FacilitatorExtra = { feePayer: string; synchronizerId: string }

type CantonExtra = FacilitatorExtra & {
  assetTransferMethod: 'transfer-factory'
  paymentFlow: 'upfront'
  instrumentId: X402RequestsConfig['token']
  executeBeforeSeconds: number
}

/** The payment a request came with, if any, and what it has to pay. */
export interface RequestPayment extends Quote {
  id: string
  /** Who signed it, once it is checked. */
  payer: string
  signature: string
  /** How often it can still send its request to the buyer, this time included. */
  triesLeft: number
  /** Whether this time counts as a try: a seller may be paid for it. */
  tried: boolean
  /** Whether the client is still owed an answer: the buyer does not have its request yet, or it failed. */
  owed: boolean
}

/**
 * Chat completions sold to clients without an API key, paid with x402 on Canton: the `exact`
 * scheme in its `upfront` flow, settled before the request goes to a seller.
 * See https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_canton.md
 */
export class X402Requests {
  /** Payments being settled, or whose request is being answered: two requests never share one. */
  private readonly _inUse = new Set<string>()
  private readonly _pending = { check: 0, settle: 0 }
  private readonly _facilitator: X402Facilitator
  private readonly _request: ReturnType<typeof soldRequest>
  private _extra?: Promise<FacilitatorExtra>
  private _extraUntil = 0
  /** The facilitator's last good answer. */
  private _lastExtra?: FacilitatorExtra

  constructor(readonly config: X402RequestsConfig, private readonly _store: GatewayStore) {
    this._facilitator = new X402Facilitator({ url: config.facilitator })
    this._request = soldRequest(config)
  }

  /** The price of a request, or why it is not sold. */
  quote(headers: http.IncomingHttpHeaders, body: unknown): Quote | { refused: string } {
    // These can pick the seller, and a client's own seller could charge the gateway more than the price.
    const header = Object.keys(headers).find((name) => name.startsWith('x-antseed-'))
    if (header) return { refused: `${header} needs an API key` }
    const { data, error } = this._request.safeParse(body)
    if (error) return { refused: error.issues.map(({ path, message }) => [...path, message].join(': ')).join('; ') }
    // A seller gets what was checked, not the client's bytes: parsers disagree about a field that is there twice.
    const sold = Buffer.from(JSON.stringify(data))
    // Bytes that are not UTF-8 have become longer.
    if (sold.length > this.config.maxInputBytes) return { refused: `The request is longer than ${this.config.maxInputBytes} bytes in UTF-8` }
    return { tag: newRequestTag(), model: data.model, priceUsdc: this.config.prices[data.model]!, body: sold }
  }

  payment(quote: Quote, signature: string): RequestPayment {
    const id = createHash('sha256').update(`${quote.priceUsdc} ${signature}`).digest('hex')
    return { ...quote, id, payer: '', signature, triesLeft: MAX_TRIES, tried: false, owed: true }
  }

  /** What has to be paid for a request. */
  async requirements({ priceUsdc }: Quote): Promise<PaymentRequirements<CantonExtra>> {
    const { network, payTo, token } = this.config
    if (!this._extra || Date.now() >= this._extraUntil) this._extra = this._lookUpExtra()
    const { feePayer, synchronizerId } = await this._extra
    return {
      scheme: 'exact',
      network,
      amount: String(priceUsdc * CANTON_UNITS_PER_USDC_UNIT),
      asset: token.id,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: 'transfer-factory', paymentFlow: 'upfront', feePayer, synchronizerId, instrumentId: token, executeBeforeSeconds: 120 },
    }
  }

  /** What is wrong with a payment, or null when it can be settled; its payer is known then. */
  async check(payment: RequestPayment): Promise<string | null> {
    if (!payment.signature) return 'PAYMENT-SIGNATURE header is required'
    // It passed before it was sent to be settled, and by now it may have settled or expired.
    const known = this._store.requestPaymentState(payment.id)
    if (known) {
      payment.payer = known.payer
      return known.triesLeft > 0 ? null : DUPLICATE.errorReason
    }
    const payload = decodeHeaderJson<PaymentPayload<unknown>>(payment.signature)
    if (!payload) return 'invalid_payload'
    const requirements = await this.requirements(payment)
    const { isValid, invalidReason, payer } = await this._limited('check', () => this._facilitator.verifyOrThrow(payload, requirements))
    if (!isValid) return invalidReason ?? 'invalid_payload'
    // Without it, one payer could hold the room of everyone else.
    if (!payer) throw new Error('Facilitator /verify names no payer')
    payment.payer = payer
    return null
  }

  /**
   * Settles a payment that passed the check, and keeps it for one request, until `finish`.
   * Throws when its outcome is not known: the client may have paid.
   */
  async settle(payment: RequestPayment): Promise<SettlementResponse> {
    if (this._inUse.has(payment.id)) throw new Error('the payment is in use')
    this._inUse.add(payment.id)
    let settled = false
    try {
      const settlement = await this._settle(payment)
      settled = settlement.success
      return settlement
    } finally {
      if (!settled) this._inUse.delete(payment.id)
    }
  }

  /** Counts a try before the buyer gets its request, so that it counts even if the gateway does not live to see the answer. */
  countTry({ id, triesLeft }: RequestPayment): void {
    this._store.setRequestPaymentTries(id, triesLeft - 1)
  }

  /** Ends the use of a settled payment, once. One whose request was not answered can buy the tries that are left, also after a restart. */
  finish({ id, triesLeft, tried }: RequestPayment, answered: boolean): void {
    if (!this._inUse.has(id)) return
    this._store.setRequestPaymentTries(id, answered ? 0 : tried ? triesLeft - 1 : triesLeft)
    this._inUse.delete(id)
  }

  private async _settle(payment: RequestPayment): Promise<SettlementResponse> {
    const { id, payer, signature } = payment
    const known = this._store.requestPayment(id)
    if (known?.receipt) {
      payment.triesLeft = known.triesLeft
      return known.triesLeft > 0 ? known.receipt : { ...known.receipt, ...DUPLICATE }
    }
    const requirements = await this.requirements(payment)
    const answer = await this._limited('settle', () => {
      if (!known) this._store.addRequestPayment(id, payer, MAX_TRIES)
      return this._facilitator.settleOrThrow(decodeHeaderJson<PaymentPayload<unknown>>(signature)!, requirements)
    })
    // `known`: this gateway sent the payment before, and the facilitator's answer got lost.
    if (answer.success || (known && answer.transaction && answer.errorReason === ALREADY_SETTLED)) {
      const receipt = { ...answer, success: true, errorReason: undefined }
      if (this._store.settleRequestPayment(id, receipt)) return receipt
    } else if (known) {
      // It may have settled then: the ledger refuses a payment that it has executed.
      throw new Error(`a payment sent before is refused now: ${answer.errorReason}`)
    }
    this._store.deleteRequestPayment(id)
    return answer.success ? { ...answer, ...DUPLICATE } : answer
  }

  /** One lookup for all requests, repeated after ten minutes, or a second after it failed. */
  private async _lookUpExtra(): Promise<FacilitatorExtra> {
    this._extraUntil = Infinity
    let keepMs = 1_000
    try {
      const { feePayer, synchronizerId } = await this._facilitator.supportedExtra(this.config.network)
      if (typeof feePayer !== 'string' || typeof synchronizerId !== 'string') throw new Error('Facilitator /supported names no feePayer or synchronizerId')
      keepMs = 600_000
      return (this._lastExtra = { feePayer, synchronizerId })
    } catch (error) {
      if (this._lastExtra) return this._lastExtra
      throw error
    } finally {
      this._extraUntil = Date.now() + keepMs
    }
  }

  private async _limited<T>(step: 'check' | 'settle', call: () => Promise<T>): Promise<T> {
    if (this._pending[step] >= MAX_PENDING) throw new Error(`too many payments are pending (${step})`)
    this._pending[step] += 1
    try {
      return await call()
    } finally {
      this._pending[step] -= 1
    }
  }
}
