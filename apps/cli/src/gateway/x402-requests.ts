import { readFileSync } from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { finished } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { chatResponseFailure } from '@antseed/api-adapter'
import { canonicalHash, sha256Hex } from '@antseed/fingerprints'
import { ANTSEED_FAULT_ATTRIBUTION_HEADER } from '@antseed/node'
import { asJsonObject } from '@antseed/provider-core'
import { z } from 'zod'
import { ChainReadCache } from '../proxy/chain-read-cache.js'
import { effectiveKeyLimits } from './accounting.js'
import { errorMessage } from './errors.js'
import { hasSpendLimits } from './limits.js'
import { parseUsdToUsdc } from './money.js'
import { resolvePolicy } from './policy-resolver.js'
import { CHAT_COMPLETIONS_PATH, MAX_BODY_BYTES, firstHeader, internalKeyHeaders, parseErrorBody, parseJsonBody, readBody, sendError } from './request-http.js'
import { END_USER_HEADER } from './request-shaping.js'
import type { GatewayServerOptions } from './server.js'
import type { GatewayStore, SoldRequestRecord } from './store.js'
import { sendPaymentRequired } from './x402-http.js'
import { DEFAULT_MAX_TIMEOUT_SECONDS, PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER, X402Facilitator, decodeHeaderJson, encodeHeaderJson, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './x402.js'

/**
 * Sold requests are paid in USDCx, which USDC backs one to one. Its IDs are the ones that Circle publishes:
 * https://developers.circle.com/xreserve/references/supported-blockchains-and-domains
 */
const NETWORK = 'canton:mainnet'
const USDCX = { id: 'USDCx', admin: 'decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef' }
/** Amounts on Canton have 10 decimals, USD amounts here 6. */
const CANTON_UNITS_PER_USDC_UNIT = 10_000n
/** The least memory to keep free for a request: 32 KiB of headers can take up as much once they are read. */
const MIN_REQUEST_BYTES = 256 * 1024
/** Requests with a payment at once: clients without an API key must not pile up. */
const MAX_SALES = 100
/** How many answers of a day one payer can leave unpaid: a seller may be paid for each before its payment settles. */
const MAX_UNPAID_ANSWERS = 4
/** A longer response is no answer to a sold request, whose output is limited. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** What the stored answers can take up: they must not fill the disk, which the gateway needs for its other data. */
const MAX_STORED_BYTES = 1024 ** 3
/** How long a client can take to send its request, which takes up memory until then. */
const UPLOAD_TIMEOUT_MS = 30_000
/** How long a client can take to read its answer, which takes up memory until then. */
const SEND_TIMEOUT_MS = 60_000
/** How long a stopping gateway waits for payments that still settle: less than the 30 seconds of slack in `SERVICE_STOP_TIMEOUT_S`. */
const SETTLEMENT_WAIT_MS = 15_000
/** Told to a client that gets no answer; the log says why. */
const REQUEST_FAILED = "The request can't be answered now. Send it again, with the same PAYMENT-SIGNATURE if it had one. Sign a new payment only if that one has expired without charging your wallet."
const CLIENT_LEFT = 'the client has left before it paid'
/** The answer of a facilitator that remembers settling the payment before. */
const ALREADY_SETTLED = 'invalid_exact_canton_payment_already_settled'
/** The refusal of a payment that was sent to be settled for another request, or that has bought another answer. */
const DUPLICATE = 'duplicate_settlement'
/** What providers say in `finish_reason`, besides `error`, when an answer with status 200 broke off: not `length`, the limit that the client set. */
const INTERRUPTED = ['', 'abort', 'aborted', 'insufficient_system_resource', 'network_error']

/** Where a gateway that sells can listen: it sends each sold request to itself, and takes it only over loopback. */
export const SALE_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '0.0.0.0', '::1', '::']

const ConfigSchema = z.strictObject({
  /** The API key sold requests run under: its spend limits and routing policy apply. */
  keyId: z.string(),
  /** Gets signed payments: over HTTPS, or on this computer. The log shows it, and paths are added to it. */
  facilitator: z.union([z.url({ protocol: /^https$/ }), z.url({ protocol: /^http$/, hostname: /^(localhost|127\.0\.0\.1|\[::1\])$/ })], 'Not an https URL')
    .refine((url) => !/[?#@]/.test(url), 'A URL with a user name, a query or a fragment'),
  /** The Canton party that is paid. */
  payTo: z.string().regex(/^\S+::\S+$/, 'Not a Canton party ID'),
  /** US dollars per request, by model. */
  prices: z.record(z.string().regex(/^[^@\s]+$/), z.string().transform(parseUsdToUsdc).pipe(z.int().positive())),
  maxInputBytes: z.int().positive().max(MAX_BODY_BYTES),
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

/** Whether the key of the sales can buy answers. One client can be many payers, so only its spend limit bounds what unpaid answers cost. */
export function buysAnswers(store: GatewayStore, keyId: string): boolean {
  const key = store.getKey(keyId)
  if (key?.status !== 'active' || (key.expiresAt ?? Infinity) <= Date.now()) return false
  if (key.ownerMemberId && store.getMember(key.ownerMemberId)?.status === 'disabled') return false
  return hasSpendLimits(effectiveKeyLimits(key))
}

/** A list, checked up to its first wrong entry: anyone can send one with thousands of them. */
function listOf(entry: z.ZodType) {
  return z.array(z.unknown()).min(1).check(({ value, issues }) => {
    for (const [index, input] of value.entries()) {
      const { error } = entry.safeParse(input)
      if (error) return error.issues.forEach(({ path, message }) => issues.push({ code: 'custom', input, path: [index, ...path], message }))
    }
  })
}

/** What a fixed price covers: text and a limited answer. Other fields can cost more (`n`, web search, files). */
function soldRequest({ prices, maxOutputTokens }: X402RequestsConfig) {
  const text = z.union([z.string(), listOf(z.strictObject({ type: z.literal('text'), text: z.string() }))])
  return z.strictObject({
    model: z.enum(Object.keys(prices)),
    messages: listOf(z.strictObject({ role: z.enum(['system', 'developer', 'user', 'assistant']), content: text })),
    max_tokens: z.int().positive().max(maxOutputTokens),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stream: z.literal(false).optional(),
  })
}

/** What the gateway reads of a payment on Canton: the facilitator checks the rest, and that these fit it. */
const PayloadSchema = z.looseObject({
  /** The hash of the transaction that the payer signed. Some write it with the prefix that says SHA-256. */
  preparedTxHash: z.string().regex(/^(1220)?[0-9a-f]{64}$/i),
  signature: z.string(),
})

/** What a request costs, and its body as a seller gets it. */
interface Quote {
  model: string
  priceUsdc: number
  body: Buffer
}

/** Why the file does not sell a request. */
interface NotSold { refused: string }

/** Set by the facilitator: who relays the payment, and where it settles. */
type FacilitatorExtra = { feePayer: string; synchronizerId: string }

type CantonExtra = FacilitatorExtra & {
  assetTransferMethod: 'transfer-factory'
  instrumentId: typeof USDCX
  executeBeforeSeconds: number
  memo: string
}

/** A request that came with a payment, until its client has read the answer. */
interface Sale {
  quote: Quote | NotSold
  /** The same however the client writes the JSON of its request. */
  requestHash: string
  payment: PaymentPayload<unknown>
  /** The transaction that the payer signed, whatever else the header says: the ledger executes it once, so it buys one answer. */
  paymentId: string
  signature: string
  /** Who signed the payment, once it is checked. */
  payer: string
  /** Whether a seller is asked for the answer, which is not in the store yet. */
  answering: boolean
  /** Ends its calls to the facilitator when the gateway has to stop. Sales don't share one: in Node.js 22, every call that was joined to a signal takes up memory and time until that signal is gone. */
  stop: AbortController
}

/** The gateway that sells, and where it listens: null once it is stopping. */
type Gateway = Pick<GatewayServerOptions, 'controlSecret' | 'onLog'> & { address: () => AddressInfo | null }

type Settlement = Omit<SettlementResponse, 'network' | 'payer'>

/** The gateway's own answer to a sold request. */
interface GatewayAnswer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/**
 * Chat completions sold to clients without an API key, paid with x402 on Canton: the `exact` scheme
 * in its default `authorization` flow. A payment is checked first, and settled only once the answer is
 * there, so nobody pays for a request that fails; the client gets the answer when its payment has settled.
 * See https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_canton.md
 *
 * The answer comes from the gateway's own API, asked as the key of the sales (see `internalKeyHeaders`), so
 * a sold request is checked, routed, accounted and logged like any other of that key.
 */
export class X402Requests {
  /** By payment ID. */
  private readonly _sales = new Map<string, Sale>()
  /** The memory that requests without an API key can take up now. All of them together get as much as one with a key. */
  private _reservedBytes = 0
  /**
   * Names this gateway: its payers sign it, and a facilitator refuses a payment with another one. So a payment for this
   * gateway buys nothing at another one, nor at a copy of its data folder on a computer with another name.
   */
  private readonly _memo: string
  private readonly _request: ReturnType<typeof soldRequest>
  private readonly _extras = new ChainReadCache()

  constructor(private readonly _config: X402RequestsConfig, private readonly _store: GatewayStore) {
    this._memo = sha256Hex(JSON.stringify([os.hostname(), _config.keyId])).slice(0, 16)
    this._request = soldRequest(_config)
  }

  /** Answers a chat completion request of a client without an API key. */
  async sell(req: http.IncomingMessage, res: http.ServerResponse, gateway: Gateway): Promise<void> {
    const header = firstHeader(req.headers[PAYMENT_SIGNATURE_HEADER])
    const signed = readPayment(header)
    // An SDK that tries again by itself would pay again: x402 libraries sign a new payment for every call.
    if (header) res.setHeader('x-should-retry', 'false')
    // The request that a payment was used for can be longer than those that the file sells now.
    const maxBytes = Math.max(this._config.maxInputBytes, signed ? this._store.getSoldInputLimit(signed.paymentId) : 0)
    const reserved = Math.max(maxBytes, MIN_REQUEST_BYTES)
    let sale: Sale | null = null
    this._reservedBytes += reserved
    try {
      if (this._reservedBytes > MAX_BODY_BYTES) throw new Error(`there is no room for another request in ${MAX_BODY_BYTES} bytes`)
      const late = setTimeout(() => req.destroy(new Error('the client took too long to send it')), UPLOAD_TIMEOUT_MS)
      const body = await readBody(req, maxBytes).finally(() => clearTimeout(late))
      if (!body) return sendError(res, 413, 'invalid_request_error', 'request_too_large', `Requests without an API key are limited to ${maxBytes} bytes`)
      const request = parseJsonBody(body, req.headers['content-type'])
      const quote = this._quote(req.headers, request)
      const askToPay = async (reason: string): Promise<void> => {
        // It can name thousands of fields that a request should not have.
        if ('refused' in quote) return sendError(res, 400, 'invalid_request_error', 'request_not_sold', `Not sold without an API key: ${quote.refused.slice(0, 1000)}`)
        this._checkKey()
        sendPaymentRequired(req, res, CHAT_COMPLETIONS_PATH, `One ${quote.model} request`, await this._requirements(quote), reason)
      }
      if (!signed) return await askToPay(header ? 'invalid_payload' : 'PAYMENT-SIGNATURE header is required')
      sale = this._start({ ...signed, quote, requestHash: canonicalHash(request), payer: '', answering: false, stop: new AbortController() })
      const refusal = await this._deliver(sale, res, gateway)
      if (refusal) await askToPay(refusal)
    } catch (error) {
      log(gateway, `gateway did not answer a sold request: ${sale?.payer ? `payer=${sale.payer} ` : ''}${errorMessage(error)}`)
      sendError(res, 503, 'api_error', 'request_failed', REQUEST_FAILED)
    } finally {
      this._reservedBytes -= reserved
      if (sale) this._sales.delete(sale.paymentId)
    }
  }

  /**
   * Waits for the sales in work once all connections are closed: a payment can still settle, and its outcome belongs in the store.
   * The store is closed next, so sales that take longer end too: then the outcome is unknown until the client sends its payment again.
   */
  async finish(): Promise<void> {
    const wait = AbortSignal.timeout(SETTLEMENT_WAIT_MS)
    // No longer than that: Node.js 20 and 22 don't tell a response queued behind another one that its connection has closed.
    while (this._sales.size > 0 && !wait.aborted) await sleep(50)
    for (const { stop } of this._sales.values()) stop.abort(new Error('the gateway is stopping'))
  }

  private _checkKey(): void {
    if (!buysAnswers(this._store, this._config.keyId)) throw new Error('the key that requests are sold with is not active, or has no spend limit')
  }

  /** What an answer is for sale under: this file, and the routing policy that its key has now. Throws when the key can't buy answers. */
  private _terms(): string {
    this._checkKey()
    return canonicalHash([this._config, resolvePolicy(this._store, { keyId: this._config.keyId }).policy])
  }

  /** The price of a request, or why it is not sold. */
  private _quote(headers: http.IncomingHttpHeaders, body: unknown): Quote | NotSold {
    // These would have no effect: a sold request goes on without its client's headers.
    const header = Object.keys(headers).find((name) => name.startsWith('x-antseed-'))
    if (header) return { refused: `${header} needs an API key` }
    const { data, error } = this._request.safeParse(body)
    if (error) return { refused: error.issues.map(({ path, message }) => [...path, message].join(': ')).join('; ') }
    // A seller gets what was checked, not the client's bytes: parsers disagree about a field that is there twice.
    const sold = Buffer.from(JSON.stringify(data))
    // Bytes that are not UTF-8 have become longer.
    if (sold.length > this._config.maxInputBytes) return { refused: `The request is longer than ${this._config.maxInputBytes} bytes in UTF-8` }
    return { model: data.model, priceUsdc: this._config.prices[data.model]!, body: sold }
  }

  /** What has to be paid for a request. */
  private async _requirements({ priceUsdc }: Quote): Promise<PaymentRequirements<CantonExtra>> {
    const { value: extra } = await this._extras.read(NETWORK, { ttlMs: 600_000, errorRetryMs: 1_000 }, () => this._lookUpExtra())
    return {
      scheme: 'exact',
      network: NETWORK,
      amount: String(BigInt(priceUsdc) * CANTON_UNITS_PER_USDC_UNIT),
      asset: USDCX.id,
      payTo: this._config.payTo,
      maxTimeoutSeconds: DEFAULT_MAX_TIMEOUT_SECONDS,
      extra: { assetTransferMethod: 'transfer-factory', ...extra, instrumentId: USDCX, executeBeforeSeconds: DEFAULT_MAX_TIMEOUT_SECONDS, memo: this._memo },
    }
  }

  private async _lookUpExtra(): Promise<FacilitatorExtra> {
    const { feePayer, synchronizerId } = await facilitatorAt(this._config.facilitator).supportedExtra(NETWORK)
    if (typeof feePayer !== 'string' || typeof synchronizerId !== 'string') throw new Error('Facilitator /supported names no feePayer or synchronizerId')
    return { feePayer, synchronizerId }
  }

  /** Starts a sale. Throws when it has to wait. */
  private _start(sale: Sale): Sale {
    if (this._sales.has(sale.paymentId)) throw new Error('another request uses its payment')
    if (this._sales.size >= MAX_SALES) throw new Error(`there are ${MAX_SALES} other requests`)
    this._sales.set(sale.paymentId, sale)
    return sale
  }

  /** Gets the answer, then the money, and sends the answer. Returns why the payment buys nothing, or null once the client is answered. */
  private async _deliver(sale: Sale, res: http.ServerResponse, gateway: Gateway): Promise<string | null> {
    const { quote, requestHash, payment, paymentId, signature, stop } = sale
    // The payment was sent to be settled then, and its client did not get the answer, or lost it. It gets that whatever the file sells now.
    const soldBefore = this._store.getSoldRequest(paymentId)
    if (soldBefore) {
      if (soldBefore.requestHash !== requestHash || soldBefore.signature !== signature) return DUPLICATE
      sale.payer = soldBefore.payer
      return this._settleAndRespond(sale, soldBefore, res, gateway)
    }
    if ('refused' in quote) return quote.refused
    const requirements = await this._requirements(quote)
    const { isValid, invalidReason, payer } = await facilitatorAt(this._config.facilitator, stop.signal).verifyOrThrow(payment, requirements)
    if (!isValid) return invalidReason || 'invalid_payload'
    // Without it, one payer could leave any number of answers unpaid.
    if (!payer) throw new Error('Facilitator /verify names no payer')
    sale.payer = payer
    const answerId = await this._getAnswer(sale, quote.body, res, gateway)
    if (answerId === null) return null
    // Its answer waits for it.
    if (res.destroyed) throw new Error(CLIENT_LEFT)
    // The key and its routing policy can have changed while a seller worked.
    const { facilitator, maxInputBytes } = this._config
    const sold = this._store.startAnswerPayment({ answerId, termsHash: this._terms(), paymentId, signature, maxInputBytes, facilitator, requirements })
    return this._settleAndRespond(sale, sold, res, gateway)
  }

  /** Settles the payment of a sale, if it has not settled yet, and sends the answer that is kept for it. Returns what `_deliver` does. */
  private async _settleAndRespond(sale: Sale, sold: SoldRequestRecord, res: http.ServerResponse, gateway: Gateway): Promise<string | null> {
    const { requirements, settledAt, transaction, answer } = sold
    const settlement: SettlementResponse = {
      ...(settledAt ? { success: true, transaction } : await this._settle(sale, sold)),
      network: requirements.network,
      payer: sale.payer,
    }
    res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeaderJson(settlement))
    if (!settlement.success) {
      log(gateway, `gateway got no payment for an answer: payer=${sale.payer} ${settlement.errorReason}`)
      return settlement.errorReason ?? 'unexpected_settle_error'
    }
    log(gateway, `gateway ${settledAt ? 'sent the answer to a sold request again' : 'sold a request'}: payer=${sale.payer} tx=${settlement.transaction || 'unknown'}`)
    res.writeHead(200, { 'content-type': 'application/json' }).end(answer)
    // It takes up memory until the client has read it. A client that takes too long can ask for it again.
    await finished(res, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }).catch(() => res.destroy())
    return null
  }

  /** Gets the answer to a sold request, unless one waits for its payer, and returns its ID in the store. Null once the client is told why there is none. */
  private async _getAnswer(sale: Sale, request: Buffer, res: http.ServerResponse, gateway: Gateway): Promise<number | null> {
    const { payer, requestHash } = sale
    // Nobody would pay for it.
    if (res.destroyed) throw new Error(CLIENT_LEFT)
    const terms = this._terms()
    const waiting = this._store.findUnpaidAnswer(payer, requestHash, terms)
    if (waiting !== null) return waiting
    const others = [...this._sales.values()].filter((other) => other.answering)
    if (others.filter((other) => other.payer === payer).length + this._store.countUnpaidAnswers(payer, terms) >= MAX_UNPAID_ANSWERS) {
      sendError(res, 429, 'rate_limit_error', 'too_many_unpaid_requests', `This payer has ${MAX_UNPAID_ANSWERS} other requests that are not paid for. Wait for them, or send one again to pay for it.`)
      return null
    }
    // The answers that sellers still work on are stored too.
    if (this._store.soldAnswerBytes() + (others.length + 1) * MAX_ANSWER_BYTES > MAX_STORED_BYTES) throw new Error(`there is no room for another answer in ${MAX_STORED_BYTES} bytes`)
    sale.answering = true
    const answer = await this._askGateway(payer, request, gateway)
    const { status, headers, body } = answer
    // What a seller says is wrong with the request is for its client to change; other failures are the operator's to know.
    if ([400, 413, 422].includes(status) && headers[ANTSEED_FAULT_ATTRIBUTION_HEADER] === 'peer') {
      const { code, message } = parseErrorBody(body, status)
      sendError(res, status, 'invalid_request_error', code ?? 'request_refused', message ?? 'The request was refused')
      return null
    }
    if (status !== 200 || !isChatAnswer(body)) throw failureOf(answer)
    const answerId = this._store.insertUnpaidAnswer(payer, requestHash, terms, body)
    sale.answering = false
    return answerId
  }

  /** Settles the payment for an answer. Throws when the outcome is not known: the client may have paid. */
  private async _settle({ payment, paymentId, stop }: Sale, { facilitator, requirements }: SoldRequestRecord): Promise<Settlement> {
    // If so, the outcome of an earlier attempt is unknown, or another gateway on the same data folder still waits for it.
    const sentBefore = this._store.incrementAnswerPaymentAttempts(paymentId) > 1
    const { success, transaction, errorReason } = await facilitatorAt(facilitator, stop.signal).settleOrThrow(payment, requirements)
    // A payment that was sent before and has settled since has paid for this sale: its `memo` names this gateway, and the store keeps one sale for it.
    const settled = success || (sentBefore && errorReason === ALREADY_SETTLED)
    // A facilitator need not name the transaction that it settled before. Then the receipt does not either.
    const settlement = { success: true, transaction: transaction || '' }
    if (settled && this._store.settleAnswerPayment(paymentId, settlement.transaction)) return settlement
    const refusal = settled ? DUPLICATE : errorReason
    // The ledger refuses a payment that it has executed, so this one may have settled the other time.
    if (!this._store.cancelAnswerPayment(paymentId)) throw new Error(`a payment that was sent more than once is refused: ${refusal}`)
    return { success: false, transaction, errorReason: refusal }
  }

  /** Sends a sold request to the gateway itself, as the key of the sales. */
  private async _askGateway(payer: string, request: Buffer, { controlSecret, address }: Gateway): Promise<GatewayAnswer> {
    const headers = {
      'content-type': 'application/json',
      ...internalKeyHeaders(this._config.keyId, controlSecret ?? ''),
      [END_USER_HEADER]: payer,
    }
    const own = address()
    if (!own) throw new Error('the gateway is stopping')
    // One that listens on `::` takes IPv4 too, and a computer can have no IPv6 address.
    const host = ['0.0.0.0', '::'].includes(own.address) ? '127.0.0.1' : own.address
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      // A new connection: the gateway could just be closing one that was kept open.
      http.request({ host, port: own.port, agent: false, method: 'POST', path: CHAT_COMPLETIONS_PATH, headers }, resolve).on('error', reject).end(request)
    })
    const answer = await readBody(response, MAX_ANSWER_BYTES)
    if (!answer) throw new Error(`the answer is longer than ${MAX_ANSWER_BYTES} bytes`)
    return { status: response.statusCode ?? 502, headers: response.headers, body: answer }
  }
}

/** Logs one line, also when a facilitator or a seller has put more into its text. */
function log({ onLog }: Gateway, line: string): void {
  onLog?.(line.replace(/\s+/g, ' '))
}

/** The payment in a header, or null if it holds none on Canton. */
function readPayment(header: string): Pick<Sale, 'payment' | 'paymentId' | 'signature'> | null {
  const payment = decodeHeaderJson<PaymentPayload<unknown>>(header)
  const { data } = PayloadSchema.safeParse(payment?.payload)
  return payment && data ? { payment, paymentId: data.preparedTxHash.slice(-64).toLowerCase(), signature: data.signature } : null
}

/** Signed payments go to this URL only: a redirect would take them elsewhere, maybe over plain HTTP. */
function facilitatorAt(url: string, stop?: AbortSignal): X402Facilitator {
  return new X402Facilitator({ url, fetchImpl: (input, init) => {
    const signals = [stop, init?.signal].filter((signal) => signal != null)
    // In Node.js 20, a time limit that only a joined signal refers to can be collected, and never ends the call.
    return fetch(input, { ...init, redirect: 'manual', signal: Object.assign(AbortSignal.any(signals), { signals }) })
  } })
}

/** Why a sold request has no answer that its client could use. */
function failureOf({ status, body }: GatewayAnswer): Error {
  return new Error(parseErrorBody(body, status).message ?? `the answer (HTTP ${status}) is no whole chat completion`)
}

/** Whether a body is a whole chat completion: a provider can fail with status 200. Its text may be empty, or null as in a refusal. */
function isChatAnswer(body: Buffer): boolean {
  const answer = parseJsonBody(body, undefined)
  const choices: unknown = answer?.['choices']
  const choice = asJsonObject(Array.isArray(choices) ? choices[0] : null)
  const message = asJsonObject(choice?.['message'])
  if (!answer || !choice || !message || chatResponseFailure(answer)) return false
  const finishReason = choice['finish_reason']
  const content = message['content']
  if (typeof finishReason !== 'string' || INTERRUPTED.includes(finishReason)) return false
  // Some providers leave out the content of a message when the model used all of its tokens to reason.
  return typeof content === 'string' || content === null || (content === undefined && finishReason === 'length')
}
