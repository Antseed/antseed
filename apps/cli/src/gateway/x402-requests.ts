import { createHash } from 'node:crypto'
import type http from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { errorMessage } from './errors.js'
import { parseUsdToUsdc } from './money.js'
import type { GatewayStore } from './store.js'
import { X402Facilitator, decodeHeaderJson, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './x402.js'

/** Canton tokens have 10 decimals, USD amounts here 6. */
const CANTON_UNITS_PER_USDC_UNIT = 10_000
/** Payments checked at once: a slow facilitator must not pile up requests that are not paid yet. */
const MAX_CHECKS = 32
/** The answer of a facilitator that remembers settling the payment before. */
const ALREADY_SETTLED = 'invalid_exact_canton_payment_already_settled'
/** The refusal of a payment whose ledger transaction has bought a request. */
const DUPLICATE = { success: false, errorReason: 'duplicate_settlement' }

const ConfigSchema = z.strictObject({
  /** The API key sold requests run under: its spend limits and routing policy apply. */
  keyId: z.string(),
  facilitator: z.url(),
  network: z.string().startsWith('canton:'),
  payTo: z.string(),
  /** A US dollar token, taken at one dollar. */
  token: z.strictObject({ id: z.string(), admin: z.string() }),
  /** US dollars per request, by model. */
  prices: z.record(z.string().regex(/^[^@\s]+$/), z.string().transform(parseUsdToUsdc)),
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
    messages: z.array(z.strictObject({ role: z.string(), content: text })),
    max_tokens: z.int().positive().max(maxOutputTokens),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    stream: z.boolean().optional(),
  })
}

/** What a request costs. */
export interface Quote {
  model: string
  priceUsdc: number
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
export interface RequestPayment {
  id: string
  model: string
  signature: string
  requirements: PaymentRequirements<CantonExtra>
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
  private _checks = 0
  private readonly _facilitator: X402Facilitator
  private readonly _request: ReturnType<typeof soldRequest>
  private _facilitatorExtra: Record<string, unknown> | null = null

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
    return { model: data.model, priceUsdc: this.config.prices[data.model]! }
  }

  async payment({ model, priceUsdc }: Quote, signature: string): Promise<RequestPayment> {
    const { network, payTo, token } = this.config
    this._facilitatorExtra ??= await this._facilitator.supportedExtra(network)
    const { feePayer, synchronizerId } = this._facilitatorExtra as FacilitatorExtra
    const requirements: PaymentRequirements<CantonExtra> = {
      scheme: 'exact',
      network,
      amount: String(priceUsdc * CANTON_UNITS_PER_USDC_UNIT),
      asset: token.id,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: 'transfer-factory', paymentFlow: 'upfront', feePayer, synchronizerId, instrumentId: token, executeBeforeSeconds: 120 },
    }
    return { id: createHash('sha256').update(`${requirements.amount} ${signature}`).digest('hex'), model, signature, requirements, owed: true }
  }

  /** What is wrong with a payment, or null. It is not settled yet. */
  async check({ id, signature, requirements }: RequestPayment): Promise<string | null> {
    if (!signature) return 'PAYMENT-SIGNATURE header is required'
    // It passed before it was sent to be settled, and by now it may have settled or expired.
    if (this._store.requestPayment(id)) return null
    const payload = decodeHeaderJson<PaymentPayload<unknown>>(signature)
    if (!payload) return 'invalid_payload'
    if (this._checks >= MAX_CHECKS) throw new Error('too many payments are being checked')
    this._checks += 1
    try {
      const { isValid, invalidReason } = await this._facilitator.verifyOrThrow(payload, requirements)
      return isValid ? null : invalidReason ?? 'invalid_payload'
    } finally {
      this._checks -= 1
    }
  }

  /**
   * Settles a checked payment and keeps it for one request, until `finish`.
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

  /** Ends the use of a settled payment. One whose request was not answered buys another try, also after a restart. */
  finish({ id }: RequestPayment, answered: boolean): void {
    if (answered) this._store.useRequestPayment(id)
    this._inUse.delete(id)
  }

  private async _settle({ id, signature, requirements }: RequestPayment): Promise<SettlementResponse> {
    const known = this._store.requestPayment(id)
    if (known?.state === 'settled') return known.receipt
    if (known?.state === 'used') return { ...known.receipt, ...DUPLICATE }
    if (!known) this._store.addRequestPayment(id)
    const answer = await this._facilitator.settleOrThrow(decodeHeaderJson<PaymentPayload<unknown>>(signature)!, requirements)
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
}
