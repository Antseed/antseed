import type http from 'node:http'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { errorMessage } from './errors.js'
import { parseUsdToUsdc } from './money.js'
import { X402Facilitator, decodeHeaderJson, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './x402.js'

/** Canton tokens have 10 decimals, USD amounts here 6. */
const CANTON_UNITS_PER_USDC_UNIT = 10_000

const ConfigSchema = z.strictObject({
  /** The API key sold requests run under: its spend limits and routing policy apply. */
  keyId: z.string(),
  facilitator: z.url(),
  network: z.string().startsWith('canton:'),
  payTo: z.string(),
  /** A US dollar token, taken at one dollar. */
  token: z.strictObject({ id: z.string(), admin: z.string() }),
  /** US dollars per request, by model. */
  prices: z.record(z.string().regex(/^[^@]+$/, 'must be a model name'), z.string().transform(parseUsdToUsdc)),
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

/**
 * Chat completions sold to clients without an API key, paid with x402 on Canton: the `exact`
 * scheme in its `upfront` flow, settled before the request goes to a seller.
 * See https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_canton.md
 */
export class X402Requests {
  /** Settled payments whose request failed, by amount and PAYMENT-SIGNATURE. Each buys another try. */
  private readonly _unused = new Map<string, SettlementResponse>()
  private readonly _facilitator: X402Facilitator
  private readonly _request: ReturnType<typeof soldRequest>
  private _facilitatorExtra: Record<string, unknown> | null = null

  constructor(readonly config: X402RequestsConfig) {
    this._facilitator = new X402Facilitator({ url: config.facilitator })
    this._request = soldRequest(config)
  }

  /** Why a request is not sold, or null when it is. */
  refusal(headers: http.IncomingHttpHeaders, body: unknown): string | null {
    // These can pick the seller, and a client's own seller could charge the gateway more than the price.
    const header = Object.keys(headers).find((name) => name.startsWith('x-antseed-'))
    if (header) return `${header} needs an API key`
    const { error } = this._request.safeParse(body)
    return error ? error.issues.map(({ path, message }) => [...path, message].join(': ')).join('; ') : null
  }

  async requirements(model: string): Promise<PaymentRequirements> {
    const { network, payTo, token, prices } = this.config
    this._facilitatorExtra ??= await this._facilitator.supportedExtra(network)
    const { feePayer, synchronizerId } = this._facilitatorExtra
    return {
      scheme: 'exact',
      network,
      amount: String(prices[model]! * CANTON_UNITS_PER_USDC_UNIT),
      asset: token.id,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: 'transfer-factory', paymentFlow: 'upfront', feePayer, synchronizerId, instrumentId: token, executeBeforeSeconds: 120 },
    }
  }

  /** Settles a payment, once. Throws when its outcome is not known: the client may have paid. */
  async settle(signature: string, requirements: PaymentRequirements): Promise<SettlementResponse> {
    const id = `${requirements.amount} ${signature}`
    const unused = this._unused.get(id)
    if (unused) {
      this._unused.delete(id)
      return unused
    }
    const payment = decodeHeaderJson<PaymentPayload>(signature)
    if (!payment) return { success: false, errorReason: 'invalid_payload', transaction: '', network: requirements.network, payer: '' }
    const settlement = await this._facilitator.settle(payment, requirements)
    if (typeof settlement.success !== 'boolean' || settlement.errorReason === 'settlement_pending') {
      throw new Error(settlement.errorReason ?? 'the facilitator gave no outcome')
    }
    return settlement
  }

  /** Lets a settled payment buy another try. */
  giveBack(signature: string, requirements: PaymentRequirements, settlement: SettlementResponse): void {
    this._unused.set(`${requirements.amount} ${signature}`, settlement)
  }
}
