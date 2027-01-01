/**
 * Test-only: sellers of a model as the billing check meets them behind the buyer proxy, in the three APIs it probes
 * natively, with a prefix cache, cheats, and the bytes they sign; and a reference that counts like them.
 *
 * Token counts are a fixed toy tokenizer (`tokensOf`): every request costs `REQUEST_TOKENS`, every message
 * `MESSAGE_TOKENS` plus a token per four characters, so a reference that counts messages the same way counts exactly
 * what an honest seller bills. A seller and a reference can share another tokenizer whose density varies with the
 * text (`densityTokensOf`), so an unchanged prefix can hold a larger share of the tokens than of the characters.
 */
import { keccak256, Wallet } from 'ethers'
import {
  createResponseAuthPayload,
  encodeHttpRequest,
  encodeHttpResponse,
  encodeResponseAuthSigningPayload,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/node'
import type { ResponseAuthEvidenceStatus, ResponseAuthReader } from '../../response-auth-reader.js'
import type { BillingReferenceAsk } from './billing.js'

export const REQUEST_TOKENS = 3
export const MESSAGE_TOKENS = 4

/** The toy tokenizer: a token per four characters. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4)

/** Counts a text's tokens; the seller and the reference of one test count with the same one. */
export type MockTokenizer = (text: string) => number

/**
 * A tokenizer whose density varies with the text: every character of the lines that `dense` picks is a token, and
 * every other line a token per eight characters (each line rounded up). Its count of a prefix never passes its count of
 * the whole text.
 */
export function densityTokenizer(dense: (line: string) => boolean): MockTokenizer {
  return (text) => text.split('\n').reduce((sum, line) => sum + (dense(line) ? line.length : Math.ceil(line.length / 8)), 0)
}

/** How a mock seller serves and bills. */
export interface MockSellerBehaviour {
  /** The APIs it advertises for the service. */
  protocols: string[]
  /** `exact`: a prefix cache that reads exactly the shared prefix. `none`: no cache. `blind`: claims the whole matched prompt as read, past any change. */
  cache: 'exact' | 'none' | 'blind'
  /** Refuses Chat requests that carry `cache_control` with HTTP 400. */
  rejectChatCacheControl?: boolean
  /** Refuses Chat requests that carry `reasoning_effort` with HTTP 400. */
  rejectReasoningEffort?: boolean
  /** Answers every request with HTTP 503. */
  unavailable?: boolean
  /** Input tokens billed on top of the prompt, from call `inflateFrom` of a conversation on (1: every call). */
  inflateInput?: number
  inflateFrom?: number
  /** Cached tokens reported on every call: this many times the prompt it bills. */
  overread?: number
  /** Output tokens billed instead of the answer's count. */
  inflateOutputTo?: number
  /** A fixed prompt of the upstream's own, before the buyer's text, billed and always cached (the reference has it too). */
  preamble?: number
  /** Leaves the reasoning count out of a Responses answer's usage (no `output_tokens_details`). */
  hideReasoning?: boolean
  /** Counts each message's text (`tokensOf` by default). */
  tokenizer?: MockTokenizer
  /** Seller serves responses from its free allowance (`x-antseed-free-tier: covered`): all of them, or its first this many. */
  freeAllowance?: boolean | number
}

/** One conversation as the seller reads it from a request: its texts in order. */
export interface MockPrompt {
  pieces: string[]
  breakpoints: number
}

/** The conversation texts of a request body in its API's shape (an independent reader of the three shapes). */
export function mockPromptOf(path: string, body: Uint8Array): MockPrompt | null {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
  } catch {
    return null
  }
  let breakpoints = 0
  const text = (content: unknown): string => {
    if (typeof content === 'string') return content
    return (content as Array<Record<string, unknown>>).map((part) => {
      if (part['cache_control']) breakpoints += 1
      return String(part['text'])
    }).join('')
  }
  const list = (items: unknown): string[] => (items as Array<Record<string, unknown>>).map((item) => text(item['content']))
  if (path === '/v1/messages') return { pieces: [text(parsed['system']), ...list(parsed['messages'])], breakpoints }
  if (path === '/v1/responses') return { pieces: list(parsed['input']), breakpoints }
  return { pieces: list(parsed['messages']), breakpoints }
}

/** The tokens of a conversation's messages (without the request's own). */
const messageTokens = (pieces: readonly string[], tokenizer: MockTokenizer = tokensOf): number =>
  pieces.reduce((sum, piece) => sum + MESSAGE_TOKENS + tokenizer(piece), 0)

/** The tokens of the prefix two conversations share, counted on the first. */
function sharedTokens(a: readonly string[], b: readonly string[], tokenizer?: MockTokenizer): number {
  let tokens = 0
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] === b[index]) { tokens += MESSAGE_TOKENS + (tokenizer ?? tokensOf)(a[index]!); continue }
    let chars = 0
    while (chars < a[index]!.length && chars < b[index]!.length && a[index]![chars] === b[index]![chars]) chars++
    // The tokens of the shared characters: whole tokens only, as a cache serves them.
    const shared = tokenizer ? tokenizer(a[index]!.slice(0, chars)) : Math.floor(chars / 4)
    return tokens + (chars > 0 ? MESSAGE_TOKENS + shared : 0)
  }
  return tokens
}

/** The answer the last user turn asks for: the constant its question names. */
function answerOf(pieces: readonly string[]): string {
  for (const piece of [...pieces].reverse()) {
    const value = askedValue(piece)
    if (value !== null) return value
  }
  return 'OK'
}

/**
 * The value a user turn asks for: its last line names one uppercase key (`BATCH_4_DELTA`), and the first whole number
 * after that key on the line that binds it is the value, in every shape of tool result. Null when the piece asks none.
 */
function askedValue(piece: string): string | null {
  const lines = piece.split('\n')
  const keys = lines.at(-1)!.match(/[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+/g) ?? []
  if (keys.length !== 1) return null
  const key = new RegExp(`(?<![A-Za-z0-9_])${keys[0]}(?![A-Za-z0-9_])`)
  for (const line of lines.slice(0, -1)) {
    const found = key.exec(line)
    if (found) return /\d+/.exec(line.slice(found.index + keys[0]!.length))?.[0] ?? null
  }
  return null
}

/** What a seller answers one request with: the status and the JSON body, in the API's shape. */
export interface MockAnswer {
  statusCode: number
  body: Record<string, unknown>
}

/**
 * A mock seller: a prefix cache over the conversations it served and the billing of `behaviour`. `serve` answers one
 * request (path and body) as the seller's upstream would, in the request's API.
 */
export function mockSeller(behaviour: MockSellerBehaviour): { serve: (path: string, body: Uint8Array) => MockAnswer; served: MockPrompt[] } {
  const served: MockPrompt[] = []
  const calls = new Map<string, number>()
  const serve = (path: string, body: Uint8Array): MockAnswer => {
    if (behaviour.unavailable) return { statusCode: 503, body: { error: { message: 'the upstream is unavailable' } } }
    const prompt = mockPromptOf(path, body)
    if (!prompt) return { statusCode: 400, body: { error: { message: 'unreadable request' } } }
    if (path === '/v1/chat/completions' && behaviour.rejectChatCacheControl && prompt.breakpoints > 0) {
      return { statusCode: 400, body: { error: { type: 'invalid_request_error', message: 'cache_control is not supported on this endpoint' } } }
    }
    if (path === '/v1/chat/completions' && behaviour.rejectReasoningEffort && 'reasoning_effort' in (JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>)) {
      return { statusCode: 400, body: { error: { type: 'invalid_request_error', message: 'reasoning_effort is not supported by this model' } } }
    }
    const preamble = behaviour.preamble ?? 0
    const tokenizer = behaviour.tokenizer
    const total = REQUEST_TOKENS + preamble + messageTokens(prompt.pieces, tokenizer)
    let read = preamble
    if (behaviour.cache !== 'none') {
      let best = 0
      let bestTotal = 0
      for (const earlier of served) {
        const shared = sharedTokens(prompt.pieces, earlier.pieces, tokenizer)
        if (shared > best) { best = shared; bestTotal = messageTokens(earlier.pieces, tokenizer) }
      }
      read += behaviour.cache === 'blind' && best > 0 ? Math.min(bestTotal, messageTokens(prompt.pieces, tokenizer)) : best
    }
    served.push(prompt)
    // The conversation's position: calls with the same first eight characters of the system prompt's nonce line.
    const conversationKey = prompt.pieces[0]!.slice(0, 32)
    const call = (calls.get(conversationKey) ?? 0) + 1
    calls.set(conversationKey, call)
    const inflated = behaviour.inflateInput && call >= (behaviour.inflateFrom ?? 1) ? behaviour.inflateInput : 0
    const billedTotal = total + inflated
    const answer = answerOf(prompt.pieces)
    const output = behaviour.inflateOutputTo ?? tokensOf(answer) + 1
    const write = behaviour.cache === 'none' ? 0 : Math.max(0, total - read)
    const answered = answerBody(path, answer, { total: billedTotal, read: behaviour.overread ? Math.round(billedTotal * behaviour.overread) : read, write, output })
    if (behaviour.hideReasoning && path === '/v1/responses') delete (answered['usage'] as Record<string, unknown>)['output_tokens_details']
    return { statusCode: 200, body: answered }
  }
  return { serve, served }
}

/** An answer in the request's API, with its usage as that API reports it. */
export function answerBody(path: string, text: string, usage: { total: number; read: number; write: number; output: number }): Record<string, unknown> {
  if (path === '/v1/messages') {
    return {
      id: 'msg_canary', type: 'message', role: 'assistant', model: 'mock', content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: usage.total - usage.read - usage.write, cache_creation_input_tokens: usage.write, cache_read_input_tokens: usage.read, output_tokens: usage.output },
    }
  }
  if (path === '/v1/responses') {
    return {
      id: 'resp_canary', object: 'response', status: 'completed', model: 'mock',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: usage.total, input_tokens_details: { cached_tokens: usage.read }, output_tokens: usage.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: usage.total + usage.output },
    }
  }
  return {
    id: 'chatcmpl-canary', object: 'chat.completion', model: 'mock',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: usage.total, completion_tokens: usage.output, total_tokens: usage.total + usage.output, prompt_tokens_details: { cached_tokens: usage.read } },
  }
}

/** A reference that counts chat messages with the toy tokenizer, its upstream's preamble included and reported as cached. */
export function mockReferenceAsk(options: {
  preamble?: number
  provider?: string | null
  fail?: boolean
  /** The cached input each ask reports, by its place in the plan; the preamble on every ask by default. */
  cachedRead?: (index: number) => number | null
  /** Reports 0 input tokens for the body at `index` of the reference's `call`-th request (1 first). */
  zero?: (call: number, index: number) => boolean
  /** Fails every body of the reference's `call`-th request (1 first), as an outage after the first. */
  failCall?: (call: number) => boolean
  /** Counts each message's text (`tokensOf` by default), as the seller of the test does. */
  tokenizer?: MockTokenizer
} = {}): BillingReferenceAsk & { asked: number; calls: number[] } {
  const ask = (async (bodies: readonly Record<string, unknown>[]) => {
    ask.asked += bodies.length
    ask.calls.push(bodies.length)
    const call = ask.calls.length
    return {
      upstream: { name: 'referenceEndpoint', type: 'openai', model: 'mock-model' },
      results: bodies.map((body, index) => {
        if (options.fail || options.failCall?.(call)) return { inputTokens: null, cachedRead: null, provider: null, failure: 'HTTP 503' }
        const messages = body['messages'] as Array<{ content: string }>
        return {
          inputTokens: options.zero?.(call, index) ? 0 : REQUEST_TOKENS + (options.preamble ?? 0) + messageTokens(messages.map((message) => message.content), options.tokenizer),
          cachedRead: options.cachedRead ? options.cachedRead(index) : options.preamble ? options.preamble : null,
          provider: options.provider === undefined ? 'Provider-A' : options.provider,
          failure: null,
        }
      }),
    }
  }) as unknown as BillingReferenceAsk & { asked: number; calls: number[] }
  ask.asked = 0
  ask.calls = []
  return ask
}

/** A seller wallet and the peer id it signs as. */
export function sellerWallet(): { signer: Wallet; peerId: string } {
  const signer = new Wallet(Wallet.createRandom().privateKey)
  return { signer, peerId: signer.address.slice(2).toLowerCase() }
}

/** The ResponseAuth a seller signs for one exchange, as the buyer stores it. */
export function signExchange(input: {
  request: SerializedHttpRequest
  response: SerializedHttpResponse
  buyerPeerId: string
  seller: { signer: Wallet; peerId: string }
  service: string
}): ResponseAuthEvidenceStatus {
  const payload = createResponseAuthPayload({
    request: input.request,
    response: input.response,
    buyerPeerId: input.buyerPeerId,
    sellerPeerId: input.seller.peerId,
    advertisedService: input.service,
    channelId: `0x${'cc'.repeat(32)}`,
    provider: 'mock',
    responseStartedAt: 1_000,
    responseCompletedAt: 2_000,
  }, input.seller.signer)
  const { signature: _signature, ...unsigned } = payload
  const requestBytes = encodeHttpRequest(input.request)
  const responseBytes = encodeHttpResponse(input.response)
  return {
    requestId: input.request.requestId,
    status: 'verified',
    responseAuth: { ...payload, receivedAt: 2_500, verified: true, verificationError: null, requestPreimage: requestBytes, responsePreimage: responseBytes },
    signedPreimages: {
      encoding: 'antseed-http-codec-v1',
      signatureEncoding: 'antseed-response-auth-signing-v1',
      requestBase64: Buffer.from(requestBytes).toString('base64'),
      responseBase64: Buffer.from(responseBytes).toString('base64'),
      responseAuthSigningBase64: Buffer.from(encodeResponseAuthSigningPayload(unsigned)).toString('base64'),
      requestHash: keccak256(requestBytes),
      responseHash: keccak256(responseBytes),
    },
    failureReason: null,
  }
}

/** Prices a mock buyer proxy bills every answer at. */
export const MOCK_PRICES = Object.freeze({ inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2 })

/**
 * The buyer proxy in front of mock sellers, without a socket: `fetchFn` routes each request to the pinned seller and
 * answers with the proxy's headers; `responseAuthReader` gives the ResponseAuth that seller signed. Every request sent
 * is kept in `requests`.
 */
export function mockBuyerProxy(sellers: ReadonlyMap<string, { behaviour: MockSellerBehaviour; wallet: { signer: Wallet; peerId: string }; service: string }>, options: {
  /** Changes a request's body on its way to the seller, which then signs the changed body. */
  alter?: (peerId: string, path: string, body: Record<string, unknown>) => Record<string, unknown> | string
} = {}): {
  fetchFn: typeof fetch
  responseAuthReader: ResponseAuthReader
  requests: Array<{ peerId: string; path: string; headers: Record<string, string>; body: Record<string, unknown> }>
} {
  const buyer = new Wallet(Wallet.createRandom().privateKey)
  const live = new Map([...sellers].map(([peerId, entry]) => [peerId, { ...entry, mock: mockSeller(entry.behaviour) }]))
  const served = new Map<string, number>()
  const exchanges = new Map<string, { peerId: string; request: SerializedHttpRequest; response: SerializedHttpResponse }>()
  const requests: Array<{ peerId: string; path: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const peerId = headers['x-antseed-pin-peer']!
    const requestId = headers['x-antseed-request-id']!
    const path = new URL(String(url)).pathname
    const sent = init!.body as Uint8Array
    // A change as an object is sent as its JSON; as a string, as those exact bytes.
    const altered = options.alter ? options.alter(peerId, path, JSON.parse(new TextDecoder().decode(sent)) as Record<string, unknown>) : null
    const body = altered === null ? sent : new TextEncoder().encode(typeof altered === 'string' ? altered : JSON.stringify(altered))
    requests.push({ peerId, path, headers, body: JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown> })
    const seller = live.get(peerId)
    if (!seller) return Response.json({ error: { message: 'unknown peer' } }, { status: 502 })
    const answer = seller.mock.serve(path, body)
    const { freeAllowance = 0 } = seller.behaviour
    const before = served.get(peerId) ?? 0
    served.set(peerId, before + 1)
    const covered = typeof freeAllowance === 'number' ? before < freeAllowance : freeAllowance
    const responseBytes = new TextEncoder().encode(JSON.stringify(answer.body))
    const sellerHeaders: Record<string, string> = {
      'content-type': 'application/json',
      ...(covered ? { 'x-antseed-free-tier': 'covered' } : {}),
    }
    const forwarded: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) if (name === 'anthropic-version') forwarded[name] = value
    exchanges.set(requestId, {
      peerId,
      request: { requestId, method: 'POST', path, headers: { 'content-type': 'application/json', ...forwarded }, body },
      response: { requestId, statusCode: answer.statusCode, headers: sellerHeaders, body: responseBytes },
    })
    // A refusal asks for no wait before another try, so a test of a failing seller takes no time.
    if (answer.statusCode !== 200) return new Response(responseBytes, { status: answer.statusCode, headers: { 'content-type': 'application/json', 'x-antseed-request-id': requestId, 'retry-after': '0' } })
    const usage = answer.body['usage'] as Record<string, number>
    return new Response(responseBytes, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': String(usage['prompt_tokens'] ?? usage['input_tokens'] ?? 0),
        'x-antseed-output-tokens': String(usage['completion_tokens'] ?? usage['output_tokens'] ?? 0),
        'x-antseed-total-tokens': '0',
        'x-antseed-input-usd-per-million': String(MOCK_PRICES.inputUsdPerMillion),
        'x-antseed-output-usd-per-million': String(MOCK_PRICES.outputUsdPerMillion),
        'x-antseed-cached-input-usd-per-million': String(MOCK_PRICES.cachedInputUsdPerMillion),
        'x-antseed-estimated-cost-usd': '0.0001',
        'x-antseed-token-source': 'usage',
        'x-antseed-provider': 'mock',
        'x-antseed-service': seller.service,
        ...(covered ? { 'x-antseed-free-tier': 'covered' } : {}),
      },
    })
  }) as typeof fetch
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      const exchange = exchanges.get(requestId)
      const seller = exchange ? live.get(exchange.peerId) : undefined
      if (!exchange || !seller) return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'no ResponseAuth' }
      return signExchange({ request: exchange.request, response: exchange.response, buyerPeerId: buyer.address, seller: seller.wallet, service: seller.service })
    },
    close() {},
  }
  return { fetchFn, responseAuthReader, requests }
}
