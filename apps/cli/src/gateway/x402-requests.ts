import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as http from 'node:http'
import { ANTSEED_FAULT_ATTRIBUTION_HEADER, DEFAULT_BUYER_IDENTITY, modelRouteTotalPrice } from '@antseed/node'
import { z } from 'zod'
import type { BuyerBalances, RoutePreviewResponse } from '../proxy/buyer-proxy.js'
import { ChainReadCache } from '../proxy/chain-read-cache.js'
import type { RoutingPolicy } from '../routing-policy/policy.js'
import { newRequestTag } from './accounting.js'
import { buyerJson, defaultBuyerClient, withIdentity } from './buyer-control.js'
import { errorMessage } from './errors.js'
import { decimalToUsdc, parseUsdToUsdc } from './money.js'
import { CHAT_COMPLETIONS_PATH, GATEWAY_SALE_HEADER, firstHeader, internalKeyHeaders, jsonObject, parseErrorBody, parseJsonBody, readBody, sendError, sendPaymentRequired } from './request-http.js'
import { END_USER_HEADER } from './request-shaping.js'
import type { GatewayServerOptions } from './server.js'
import type { ApiKeyRecord, GatewayStore, RequestPaymentRecord } from './store.js'
import { PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER, X402Facilitator, decodeHeaderJson, encodeHeaderJson, type PaymentPayload, type PaymentRequirements, type SettlementResponse } from './x402.js'

/** Canton tokens have 10 decimals, USD amounts here 6. */
const CANTON_UNITS_PER_USDC_UNIT = 10_000
/** Requests with a payment at once: clients without an API key must not pile up. */
const MAX_SALES = 100
/** How many of them can be one payer's: each holds room under the spend limits before its payment has settled. */
const MAX_SALES_PER_PAYER = 4
/** How often one payment can send a request to the buyer: a seller may be paid each time, even if the client gets no answer. */
const MAX_TRIES = 5
/** How many paid sellers a try can reach. Each may take a channel reserve from the credits: for a new channel, or to top up an open one. */
const PAID_SELLERS_PER_TRY = 2
/** How many free sellers a try can reach besides. The buyer gets their IDs in a header. */
const FREE_SELLERS_PER_TRY = 20
/** For the preview, in which the buyer may have to verify sellers first: that takes up to 30 seconds. */
const PREVIEW_TIMEOUT_MS = 35_000
/** A longer response is no answer to a sold request, whose output is limited. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** Told to a client that gets no answer; the log says why. */
const REQUEST_FAILED = `The request can't be answered now. Send it again, with the same PAYMENT-SIGNATURE if it had one: a payment buys up to ${MAX_TRIES} tries within a day. Sign a new one only if your wallet was not charged.`
/** The answer of a facilitator that remembers settling the payment before. */
const ALREADY_SETTLED = 'invalid_exact_canton_payment_already_settled'
/** The refusal of a payment that buys nothing more: its ledger transaction has bought an answer or all its tries, or it is a day old. */
const DUPLICATE = 'duplicate_settlement'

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
    stream: z.literal(false).optional(),
  })
}

/** What a request costs, and its body as a seller gets it. */
interface Quote {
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

/** A request that came with a payment, while the gateway works on it. */
interface Sale extends Quote {
  /** What the request holds its room under the spend limits and is logged under. */
  tag: string
  payment: PaymentPayload<unknown>
  paymentId: string
  /** Who signed the payment, once it is checked. */
  payer: string
  /** What the store knew of the payment when the request came; null for a new one. */
  stored: RequestPaymentRecord | null
  /** `reserved` once the gateway would serve the request: it has its room, and the buyer can pay for it. */
  phase: 'pending' | 'reserved'
  /** When the buyer got the request: a seller can be paid for it from then on. */
  handedOffAt: number | null
  /** The peer IDs of the sellers that may get the request, once it is reserved. */
  sellers: string[]
  /** Whether one of them may need a new channel. */
  needsCredits: boolean
}

type Seller = RoutePreviewResponse['candidates'][number]

interface Sellers {
  free: Seller[]
  paid: Seller[]
  /** How many channel reserves the credits cover. */
  reserves: number
  /** What open channels can still pay, by peer ID. */
  room: ReadonlyMap<string, number>
}

/** The gateway that sells, and the port that it listens on: 0 once it is stopping. */
type Gateway = Pick<GatewayServerOptions, 'accounting' | 'controlSecret' | 'listenHost' | 'onLog'> & { port: () => number }

/** The gateway's own answer to a sold request. */
interface GatewayAnswer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/**
 * Chat completions sold to clients without an API key, paid with x402 on Canton: the `exact`
 * scheme in its `upfront` flow, settled before the request goes to a seller.
 * See https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_canton.md
 *
 * `sell` sends each request to the gateway's own API as the key of the sales (see `internalKeyHeaders`), so it
 * is checked, routed, accounted and logged like any other of that key. It does so twice: before the payment settles, to
 * learn whether the request would be served and to hold its room (`reserve` answers that), and then for the answer.
 */
export class X402Requests {
  /** By tag. */
  private readonly _sales = new Map<string, Sale>()
  private readonly _facilitator: X402Facilitator
  private readonly _request: ReturnType<typeof soldRequest>
  private readonly _extras = new ChainReadCache()

  constructor(
    private readonly _config: X402RequestsConfig,
    private readonly _store: GatewayStore,
    /** What the open channels of a buyer identity can still pay, in USDC base units by the seller's peer ID. */
    private readonly _channelRoom: (buyerIdentity: string) => Promise<ReadonlyMap<string, number>>,
  ) {
    this._facilitator = new X402Facilitator({ url: _config.facilitator })
    this._request = soldRequest(_config)
  }

  /** The key that sold requests run under. It serves no others: they could take what its wallet needs for one that is being paid for. */
  get keyId(): string {
    return this._config.keyId
  }

  /** Answers a chat completion request of a client without an API key. */
  async sell(req: http.IncomingMessage, res: http.ServerResponse, gateway: Gateway): Promise<void> {
    const { maxInputBytes } = this._config
    const body = await readBody(req, maxInputBytes)
    if (!body) return sendError(res, 413, 'invalid_request_error', 'request_too_large', `Requests without an API key are limited to ${maxInputBytes} bytes`)
    const quote = this._quote(req.headers, parseJsonBody(body, req.headers['content-type']))
    if ('refused' in quote) return sendError(res, 400, 'invalid_request_error', 'request_not_sold', `Not sold without an API key: ${quote.refused}`)
    const askToPay = async (reason: string): Promise<void> => {
      sendPaymentRequired(req, res, CHAT_COMPLETIONS_PATH, `One ${quote.model} request`, await this._requirements(quote), reason)
    }
    let sale: Sale | null = null
    try {
      const signature = firstHeader(req.headers[PAYMENT_SIGNATURE_HEADER])
      const payment = decodeHeaderJson<PaymentPayload<unknown>>(signature)
      if (!payment) return await askToPay(signature ? 'invalid_payload' : 'PAYMENT-SIGNATURE header is required')
      // An SDK that tries again by itself would pay again: x402 libraries sign a new payment for every call.
      res.setHeader('x-should-retry', 'false')
      sale = this._start(quote, payment)
      const { paymentId, stored } = sale
      const requestHash = sha256(quote.body)
      if (stored?.requestHash === requestHash) {
        // Its client did not get the answer, or lost it.
        gateway.onLog?.(`gateway sent the answer to a sold request again: payer=${stored.payer} tx=${stored.receipt?.transaction}`)
        res.writeHead(200, { 'content-type': 'application/json', [PAYMENT_RESPONSE_HEADER]: encodeHeaderJson(stored.receipt) }).end(stored.answer)
        return
      }
      const refusal = await this._check(sale)
      if (refusal) return await askToPay(refusal)
      const reservation = await this._askGateway(sale, gateway)
      if (reservation.status !== 204) throw failureOf(reservation)
      // A client that has left does not pay. One that leaves later can come back for its answer.
      if (res.destroyed) return
      // Nobody pays once the gateway is stopping: it could no longer send itself the request.
      portOf(gateway)
      const settlement = await this._settle(sale)
      res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeaderJson(settlement))
      if (!settlement.success) return await askToPay(settlement.errorReason ?? 'unexpected_settle_error')
      gateway.onLog?.(`gateway sold a request: tag=${sale.tag} payer=${sale.payer} tx=${settlement.transaction}`)
      const answer = await this._askGateway(sale, gateway)
      const { status, headers } = answer
      // Recorded before it is sent: nobody who has an answer can buy another one with its payment.
      if (status === 200 && isChatAnswer(answer.body)) this._store.answerRequestPayment(paymentId, requestHash, answer.body)
      // What a seller says is wrong with the request is for its client to change; other failures are the operator's to know.
      else if (![400, 413, 422].includes(status) || headers[ANTSEED_FAULT_ATTRIBUTION_HEADER] !== 'peer') throw failureOf(answer)
      res.writeHead(status, { 'content-type': headers['content-type'] ?? 'application/json' }).end(answer.body)
    } catch (error) {
      gateway.onLog?.(`gateway did not answer a sold request: ${sale ? `tag=${sale.tag} payer=${sale.payer} ` : ''}${errorMessage(error).replace(/\s+/g, ' ')}`)
      sendError(res, 503, 'api_error', 'request_failed', REQUEST_FAILED)
    } finally {
      if (sale) this._end(sale, gateway)
    }
  }

  /** The sale with this tag. Throws once it has ended. */
  get(tag: string): Sale {
    const sale = this._sales.get(tag)
    if (!sale) throw new Error('the sale of this request has ended')
    return sale
  }

  /**
   * Answers `sell` before a request is paid for: 204, or why it can't be served. Finds the sellers that may get it, so
   * that the buyer can pay each of them, whatever other sold requests do meanwhile.
   */
  async reserve(res: http.ServerResponse, sale: Sale, key: ApiKeyRecord, policy: RoutingPolicy, gateway: GatewayServerOptions): Promise<void> {
    const { accounting } = gateway
    try {
      // It could ask other sellers.
      if (gateway.buyerPolicyUnsupported?.()) throw new Error('the buyer has not confirmed that it applies routing policies')
      // What the buyer has signed for until now, its channels show when they are read below.
      await gateway.refreshSpendFeed()
      const askedAt = Date.now()
      const { free: allFree, paid: allPaid, reserves, room } = await this._findSellers(sale.model, key, policy, gateway)
      // Nothing waits from here on, so no two requests count on the same place at a seller, on the same credits, or on the
      // same room in a channel.
      const hasPlace = ({ peerId, selection }: Seller): boolean => {
        // The buyer did not have these when it was asked, so its count lacks them.
        const others = this._count(({ sellers, handedOffAt }) => sellers.includes(peerId) && (handedOffAt ?? askedAt) >= askedAt)
        return !selection?.maxConcurrency || selection.inFlight + others < selection.maxConcurrency
      }
      const free = allFree.filter(hasPlace).slice(0, FREE_SELLERS_PER_TRY)
      const paid = allPaid.filter(hasPlace)
      if (free.length + paid.length === 0) throw new Error('other sold requests may take the last places at its sellers')
      // A request that has just ended counts too: the balance can be from before its channel, and its channel can still have
      // to pay for it.
      const spare = reserves - PAID_SELLERS_PER_TRY * (accounting.openRequests(key.buyerIdentity) - 1)
      const hasRoom = ({ peerId }: Seller): boolean =>
        (room.get(peerId) ?? 0) >= accounting.openRequests(key.buyerIdentity, { peerId, since: askedAt }) * accounting.holdUsdc
      let payable: Seller[] = []
      if (spare > 0) payable = paid.slice(0, Math.min(spare, PAID_SELLERS_PER_TRY))
      // An open channel can pay without credits, but a top-up of it could take those that another request counts on.
      else if (this._count(({ needsCredits }) => needsCredits) === 0) payable = paid.filter(hasRoom).slice(0, PAID_SELLERS_PER_TRY)
      if (free.length + payable.length === 0) throw new Error('the buyer has too few credits')
      sale.needsCredits = !payable.every(hasRoom)
      sale.sellers = [...payable, ...free].map(({ peerId }) => peerId)
      sale.phase = 'reserved'
      res.writeHead(204).end()
    } catch (error) {
      // At once: another request may be waiting to learn whether there are credits for it.
      accounting.release(sale.tag)
      sendError(res, 503, 'api_error', 'request_not_sold', errorMessage(error))
    }
  }

  /** Counts a try before the buyer gets the request, so that it counts even if the gateway does not live to see the answer. */
  countTry(sale: Sale): void {
    this._store.setRequestPaymentTries(sale.paymentId, (sale.stored?.triesLeft ?? MAX_TRIES) - 1)
    sale.handedOffAt = Date.now()
  }

  /** The price of a request, or why it is not sold. */
  private _quote(headers: http.IncomingHttpHeaders, body: unknown): Quote | { refused: string } {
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
    const { network, payTo, token } = this._config
    const { value: extra } = await this._extras.read(network, { ttlMs: 600_000, errorRetryMs: 1_000 }, () => this._lookUpExtra())
    return {
      scheme: 'exact',
      network,
      amount: String(priceUsdc * CANTON_UNITS_PER_USDC_UNIT),
      asset: token.id,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: 'transfer-factory', paymentFlow: 'upfront', ...extra, instrumentId: token, executeBeforeSeconds: 120 },
    }
  }

  private async _lookUpExtra(): Promise<FacilitatorExtra> {
    const { feePayer, synchronizerId } = await this._facilitator.supportedExtra(this._config.network)
    if (typeof feePayer !== 'string' || typeof synchronizerId !== 'string') throw new Error('Facilitator /supported names no feePayer or synchronizerId')
    return { feePayer, synchronizerId }
  }

  /** Starts to sell a request for a payment. Throws when it has to wait. */
  private _start(quote: Quote, payment: PaymentPayload<unknown>): Sale {
    const paymentId = sha256(JSON.stringify([quote.priceUsdc, payment]))
    if (this._count((sale) => sale.paymentId === paymentId) > 0) throw new Error('another request uses its payment')
    if (this._sales.size >= MAX_SALES) throw new Error(`there are ${MAX_SALES} other requests`)
    const stored = this._store.requestPayment(paymentId)
    const sale: Sale = { ...quote, tag: newRequestTag(), payment, paymentId, payer: '', stored, phase: 'pending', handedOffAt: null, sellers: [], needsCredits: false }
    this._sales.set(sale.tag, sale)
    return sale
  }

  private _count(matches: (sale: Sale) => boolean): number {
    let count = 0
    for (const sale of this._sales.values()) if (matches(sale)) count += 1
    return count
  }

  private _end({ tag, handedOffAt }: Sale, { accounting }: Gateway): void {
    this._sales.delete(tag)
    // No seller can be paid for a request that the buyer did not get.
    if (handedOffAt === null) accounting.release(tag)
  }

  /** What is wrong with the payment of a sale, or null when it can be settled; its payer is known then. */
  private async _check(sale: Sale): Promise<string | null> {
    if (sale.stored) {
      // It passed before it was sent to be settled, and by now it may have settled or expired.
      if (sale.stored.triesLeft === 0) return DUPLICATE
      sale.payer = sale.stored.payer
    } else {
      const { isValid, invalidReason, payer } = await this._facilitator.verifyOrThrow(sale.payment, await this._requirements(sale))
      if (!isValid) return invalidReason || 'invalid_payload'
      // Without it, one payer could hold the room of everyone else.
      if (!payer) throw new Error('Facilitator /verify names no payer')
      sale.payer = payer
    }
    if (this._count(({ payer }) => payer === sale.payer) > MAX_SALES_PER_PAYER) throw new Error(`the payer has ${MAX_SALES_PER_PAYER} other requests`)
    return null
  }

  /** Settles a payment that passed the check. Throws when its outcome is not known: the client may have paid. */
  private async _settle(sale: Sale): Promise<SettlementResponse> {
    const { paymentId, stored } = sale
    if (stored?.receipt) return stored.receipt
    const requirements = await this._requirements(sale)
    if (!stored) this._store.addRequestPayment(paymentId, sale.payer, MAX_TRIES)
    const answer = await this._facilitator.settleOrThrow(sale.payment, requirements)
    // `stored`: this gateway sent the payment before, and the facilitator's answer got lost.
    if (answer.success || (stored && answer.transaction && answer.errorReason === ALREADY_SETTLED)) {
      const receipt = { ...answer, success: true, errorReason: undefined }
      if (this._store.settleRequestPayment(paymentId, receipt)) return receipt
    } else if (stored) {
      // It may have settled then: the ledger refuses a payment that it has executed.
      throw new Error(`a payment sent before is refused now: ${answer.errorReason}`)
    }
    this._store.deleteRequestPayment(paymentId)
    return answer.success ? { ...answer, success: false, errorReason: DUPLICATE } : answer
  }

  /** Sends a sold request to the gateway itself, as the key of the sales. */
  private async _askGateway({ tag, payer, body }: Sale, gateway: Gateway): Promise<GatewayAnswer> {
    const { listenHost, controlSecret } = gateway
    const port = portOf(gateway)
    const headers = {
      'content-type': 'application/json',
      ...internalKeyHeaders(this._config.keyId, controlSecret ?? ''),
      [GATEWAY_SALE_HEADER]: tag,
      [END_USER_HEADER]: payer,
    }
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      // A new connection: the gateway could just be closing one that was kept open.
      http.request({ host: listenHost?.startsWith('::') ? '::1' : '127.0.0.1', port, agent: false, method: 'POST', path: CHAT_COMPLETIONS_PATH, headers }, resolve).on('error', reject).end(body)
    })
    const answer = await readBody(response, MAX_ANSWER_BYTES)
    if (!answer) throw new Error(`the answer is longer than ${MAX_ANSWER_BYTES} bytes`)
    return { status: response.statusCode ?? 502, headers: response.headers, body: answer }
  }

  /** The sellers that the buyer would ask for `model`, best first, and what the wallet of the key has for the paid ones. */
  private async _findSellers(model: string, key: ApiKeyRecord, policy: RoutingPolicy, { accounting, buyerPort, controlSecret }: GatewayServerOptions): Promise<Sellers> {
    const buyer = defaultBuyerClient({ buyerPort, controlSecret: controlSecret ?? '' })
    const query = new URLSearchParams({ model, protocol: 'openai-chat-completions' })
    // Fails if the buyer can't load the key's wallet: it would refuse the request too.
    const { protocol, pinnedPeerId, maxPerRequestUsdc, maxReserveAmountUsdc, candidates } = await buyerJson(buyer, withIdentity(`/_antseed/route-preview?${query}`, key.buyerIdentity), { policy, timeoutMs: PREVIEW_TIMEOUT_MS }) as Pick<RoutePreviewResponse, 'candidates'> & Partial<RoutePreviewResponse>
    const channelUsdc = Number(maxReserveAmountUsdc)
    // An older buyer ignores the protocol: its candidates may only answer requests of other APIs.
    if (protocol !== query.get('protocol') || !maxPerRequestUsdc || !channelUsdc) throw new Error('the buyer is too old to say who answers chat completions and what they may cost: update it')
    // Pinned, the buyer asks no other seller, and doesn't remember when that one asks it to come back later.
    if (pinnedPeerId) throw new Error('the buyer is pinned to one seller: remove the pin, and allow only that seller in the policy of the key')
    const allowed = candidates.filter(({ eligible }) => eligible)
    if (allowed.length === 0) throw new Error(`the buyer knows no seller for ${model} that the key allows`)
    const sellers = allowed.filter(({ unavailable }) => !unavailable)
    if (sellers.length === 0) throw new Error(`no seller would answer ${model} now: each ${[...new Set(allowed.map(({ unavailable }) => unavailable))].join(' or ')}`)
    // The total leaves out cached input, which a seller can charge for alone.
    const isFree = (seller: Seller): boolean => modelRouteTotalPrice(seller) === 0 && !seller.cachedInputUsdPerMillion
    const free = sellers.filter(isFree)
    const found: Sellers = { free, paid: [], reserves: 0, room: new Map() }
    const paid = sellers.filter((seller) => !isFree(seller))
    if (paid.length === 0) return found
    try {
      // The gateway holds the same amount for each request, so that has to cover what the buyer may sign for one in advance,
      // and what an answer can cost. Dollars per million tokens are USDC base units per token.
      if (Number(maxPerRequestUsdc) > accounting.holdUsdc) throw new Error("the buyer's payments.maxPerRequestUsdc is higher than the gateway's: set the same for both, and restart the gateway")
      const { maxInputBytes, maxOutputTokens } = this._config
      const covered = paid.filter(({ inputUsdPerMillion, cachedInputUsdPerMillion, outputUsdPerMillion }) =>
        maxInputBytes * Math.max(inputUsdPerMillion ?? Infinity, cachedInputUsdPerMillion ?? 0) + maxOutputTokens * (outputUsdPerMillion ?? Infinity) <= accounting.holdUsdc)
      if (covered.length === 0) throw new Error('an answer could cost more than payments.maxPerRequestUsdc: lower maxInputBytes or maxOutputTokens, or raise that setting for both the gateway and the buyer')
      // Other requests could take the credits while a client pays. Those of the default wallet may not even pass the gateway.
      if (key.buyerIdentity === DEFAULT_BUYER_IDENTITY) throw new Error('its key needs a wallet of its own: create the key with --new-identity')
      if (this._store.hasOtherActiveKeyForIdentity(key.buyerIdentity, key.id)) throw new Error('another active key uses the wallet of its key: revoke that one')
      const [{ available, stale }, room] = await Promise.all([
        buyerJson(buyer, withIdentity('/_antseed/balances?fresh=1', key.buyerIdentity)) as Promise<Partial<BuyerBalances>>,
        this._channelRoom(key.buyerIdentity),
      ])
      if (stale) throw new Error('the buyer could not read its credits')
      return { free, paid: covered, reserves: Math.floor((decimalToUsdc(available ?? null) ?? 0) / channelUsdc), room }
    } catch (error) {
      // Free sellers need nothing of the wallet.
      if (free.length === 0) throw error
      return found
    }
  }
}

/** The port of the gateway. Throws once it is stopping: a request would go to port 80 then, with the control secret. */
function portOf(gateway: Gateway): number {
  const port = gateway.port()
  if (!port) throw new Error('the gateway is stopping')
  return port
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Why a sold request has no answer that its client could use. */
function failureOf({ status, body }: GatewayAnswer): Error {
  return new Error(parseErrorBody(body, status).message ?? `the answer (HTTP ${status}) is no chat completion`)
}

/** Whether a body is a chat completion with a message, which may be empty: a provider can fail with status 200. */
function isChatAnswer(body: Buffer): boolean {
  const answer = parseJsonBody(body, undefined)
  const choices: unknown = answer?.['choices']
  const choice = jsonObject(Array.isArray(choices) ? choices[0] : null)
  const message = jsonObject(choice?.['message'])
  if (!answer || !choice || !message || answer['error'] || choice['error']) return false
  const finishReason = choice['finish_reason']
  // Some providers leave out the content of a message when the model used all of its tokens to reason.
  return finishReason !== 'error' && ('content' in message || finishReason === 'length')
}
