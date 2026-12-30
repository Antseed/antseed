/**
 * The JSON-RPC client every chain read in the buyer and gateway processes
 * goes through: one provider per chain per process (`sharedChainProvider`),
 * so public endpoints (mainnet.base.org and friends) that throttle per IP
 * see as few requests as possible.
 *
 * - Identical reads in flight at once share one request.
 * - `eth_call`s issued together (a `Promise.all` of contract reads, one
 *   tick of the deposit watcher for N wallets) are folded into a single
 *   Multicall3 `aggregate3` call, for an allow-list of caller-independent
 *   views (`BATCHABLE_SELECTORS`).
 * - Chain constants (`eth_chainId`, deployed contract code) are remembered.
 * - An endpoint that answers 429 / JSON-RPC -32005 / 5xx / 401 / 403 / 404 /
 *   a network error is skipped for an exponentially growing, jittered period
 *   and the call moves to the next endpoint. Any other HTTP error moves the
 *   call on without the back-off, and so does any failure but a rate limit of
 *   a read of another block than the latest: an endpoint without an archive
 *   refuses those and serves the rest, also as a JSON-RPC error with HTTP 200.
 *   Such a read is refused only when no endpoint was merely unavailable. When every endpoint is backing off the
 *   call fails at once with `RpcUnavailableError` without touching the
 *   network, so callers serve cached data instead of hammering.
 * - Requests are paced per endpoint so a burst never exceeds a few per second.
 * - Errors name the primary by its redacted origin and a fallback by its
 *   position: a fallback can be a secret, and its origin alone gives it away.
 * - With a chain id given, a fallback answers only after its `eth_chainId`
 *   matches; one on another chain backs off for the longest delay. A wrong
 *   chain's zero balance would otherwise read as the real one.
 */
import { Interface, JsonRpcProvider, Network, type JsonRpcPayload, type JsonRpcResult } from 'ethers'
import { replaceHttpUrls, withUrlCredentials } from '@antseed/node/payments'
import { recordRpcCall } from './rpc-sources.js'
import { parseRetryAfter } from './retry-after.js'

export interface RpcTransportResponse {
  status: number
  /** Parsed JSON body, or null when the body is not JSON. */
  body: unknown
  /** From a `Retry-After` header, when the endpoint sent one. */
  retryAfterMs?: number | null
}
export type RpcTransport = (url: string, body: string) => Promise<RpcTransportResponse>

export interface ChainRpcOptions {
  transport?: RpcTransport
  now?: () => number
  random?: () => number
  /** How long concurrent `eth_call`s are collected into one Multicall3 call; null disables batching. */
  batchWindowMs?: number | null
  /** Calls per Multicall3 batch. */
  maxBatchSize?: number
  /** First back-off after an endpoint throttles or fails; doubles per consecutive failure. */
  backoffBaseMs?: number
  backoffMaxMs?: number
  /** Sustained requests per second per endpoint (bursts of the same size are allowed). */
  requestsPerSecond?: number
  multicallAddress?: string
}

export interface ChainRpcStats {
  /** HTTP requests sent to RPC endpoints. */
  requests: number
  /** JSON-RPC calls asked of the provider, by method (before coalescing, batching and caching). */
  calls: Record<string, number>
  coalesced: number
  /** `eth_call`s that went out inside a Multicall3 batch. */
  batchedCalls: number
  cacheHits: number
  rateLimited: number
  /** Calls refused locally because every endpoint was backing off. */
  shortCircuited: number
}

/** Every endpoint is backing off (or just failed); serve cached data and retry after `retryAt`. */
export class RpcUnavailableError extends Error {
  readonly code = 'RPC_UNAVAILABLE'
  constructor(message: string, readonly retryAt: number) {
    super(message)
    this.name = 'RpcUnavailableError'
  }
}

export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11'
const REQUEST_TIMEOUT_MS = 10_000
const RATE_LIMIT_CODE = -32005
const CODE_CACHE_MS = 60 * 60_000
const EMPTY_CODE_CACHE_MS = 10 * 60_000
const COALESCED_METHODS = new Set(['eth_call', 'eth_getCode', 'eth_getBalance', 'eth_blockNumber', 'eth_getTransactionReceipt', 'eth_chainId', 'eth_getTransactionCount'])
const MULTICALL = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)',
])
/**
 * The reads folded into Multicall3 batches (as declared in the USDC,
 * AntseedDeposits and DepositRelay ABIs the buyer and gateway use, and the
 * registry, emissions and usage-rewards reads behind the console's buyer
 * rewards, and the seller standing reads). Inside
 * `aggregate3` a call runs with `msg.sender` = Multicall3, so only views whose
 * answer does not depend on the caller belong here; any other `eth_call` is
 * sent on its own.
 */
const BATCHABLE_SELECTORS = (() => {
  const reads = new Interface([
    'function balanceOf(address owner) view returns (uint256)',
    'function name() view returns (string)',
    'function version() view returns (string)',
    'function DOMAIN_SEPARATOR() view returns (bytes32)',
    'function getBuyerBalance(address buyer) view returns (uint256 available, uint256 reserved, uint256 lastActivityAt)',
    'function getBuyerCreditLimit(address buyer) view returns (uint256)',
    'function getOperator(address buyer) view returns (address)',
    'function getOperatorNonce(address buyer) view returns (uint256)',
    'function FEE() view returns (uint256)',
    // Buyer rewards (`createRewardsReader`): protocol pointers and epoch configuration...
    'function emissions() view returns (address)',
    'function staking() view returns (address)',
    'function currentEpoch() view returns (uint256)',
    'function effectiveEpoch() view returns (uint256)',
    'function genesis() view returns (uint256)',
    'function epochDuration() view returns (uint256)',
    'function EPOCH_DURATION() view returns (uint256)',
    'function currentEmissionRate() view returns (uint256)',
    'function sellerRewardsPool() view returns (address)',
    // ...and the buyer's own rewards, which name the buyer.
    'function buyerEpochClaimed(address buyer, uint256 epoch) view returns (bool)',
    'function pendingBuyerReward(address buyer, uint256 epoch) view returns (uint256)',
    'function pendingEmissions(address account, uint256[] epochs) view returns (uint256 seller, uint256 buyer)',
    // Seller standing (seller dashboard, `antseed seller status|reputation`): registration, pool and seller rewards, all naming the seller or agent.
    'function getAgentId(address owner) view returns (uint256)',
    'function agentSeller(uint256 agentId) view returns (address)',
    'function getStake(address seller) view returns (uint256)',
    'function isStakedAboveMin(address seller) view returns (bool)',
    'function legacyStakeEligibilityEnabled() view returns (bool)',
    'function minSellerPoolStake() view returns (uint256)',
    'function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
    'function stakeActivationDelay() view returns (uint256)',
    'function agentInitialized(uint256 agentId) view returns (bool)',
    'function remainingInits() view returns (uint256)',
    'function initAmount() view returns (uint256)',
    'function initEndEpoch() view returns (uint256)',
    'function agentEpochClaimed(uint256 agentId, uint256 epoch) view returns (bool)',
    'function pendingAgentReward(uint256 agentId, uint256 epoch) view returns (uint256)',
    'function lockedRewards(address seller) view returns (uint256)',
    'function sellerClaimPolicy() view returns (address)',
  ])
  const selectors = new Set<string>()
  reads.forEachFunction((fragment) => selectors.add(fragment.selector))
  return selectors
})()

interface Endpoint {
  url: string
  /** How errors name the endpoint (see the header). */
  label: string
  /** Set once the endpoint's `eth_chainId` matched; the primary needs no check. */
  chainVerified: boolean
  chainCheck: Promise<ChainCheck> | null
  failures: number
  openUntil: number
  tokens: number
  refilledAt: number
}

/** What an endpoint's `eth_chainId` answer says about it. */
type ChainCheck = 'matched' | 'wrong-chain' | 'probe-failed'

interface QueuedCall {
  payload: JsonRpcPayload
  tx: { to: string; data: string }
  resolve: (result: JsonRpcResult) => void
  reject: (error: unknown) => void
}

let nextInternalId = 1_000_000_000

export class ChainRpcProvider extends JsonRpcProvider {
  private readonly endpoints: Endpoint[]
  private readonly transport: RpcTransport
  private readonly now: () => number
  private readonly random: () => number
  private readonly batchWindowMs: number | null
  private readonly maxBatchSize: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly rps: number
  private readonly multicallAddress: string
  private readonly expectedChainId: bigint | null
  private readonly inflight = new Map<string, Promise<JsonRpcResult>>()
  private readonly constants = new Map<string, { result: unknown; until: number }>()
  private queue: QueuedCall[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private multicall: Promise<boolean> | null = null
  private readonly counters: ChainRpcStats = { requests: 0, calls: {}, coalesced: 0, batchedCalls: 0, cacheHits: 0, rateLimited: 0, shortCircuited: 0 }

  constructor(urls: string[], evmChainId?: number, options: ChainRpcOptions = {}) {
    const unique = [...new Set(urls.map((url) => url.trim()).filter(Boolean))]
    if (unique.length === 0) throw new Error('At least one RPC endpoint is required.')
    super(unique[0], evmChainId ? Network.from(evmChainId) : undefined, { staticNetwork: !!evmChainId, batchMaxCount: 1 })
    this.now = options.now ?? Date.now
    this.rps = options.requestsPerSecond ?? 8
    this.endpoints = unique.map((url, index) => ({ url, label: index === 0 ? redact(url) : `RPC fallback ${index}`, chainVerified: index === 0, chainCheck: null, failures: 0, openUntil: 0, tokens: this.rps, refilledAt: this.now() }))
    this.transport = options.transport ?? fetchTransport
    this.random = options.random ?? Math.random
    this.batchWindowMs = options.batchWindowMs === undefined ? 5 : options.batchWindowMs
    this.maxBatchSize = options.maxBatchSize ?? 50
    this.backoffBaseMs = options.backoffBaseMs ?? 2_000
    // Capped at a minute: with a single endpoint, every read waits this out,
    // and a sweep confirmation (two minutes) must outlive it.
    this.backoffMaxMs = options.backoffMaxMs ?? 60_000
    this.multicallAddress = options.multicallAddress ?? MULTICALL3_ADDRESS
    this.expectedChainId = evmChainId ? BigInt(evmChainId) : null
  }

  get urls(): string[] {
    return this.endpoints.map((endpoint) => endpoint.url)
  }

  stats(): ChainRpcStats {
    return { ...this.counters, calls: { ...this.counters.calls } }
  }

  /** When the next request could go out; 0 while some endpoint is usable. */
  get unavailableUntil(): number {
    const now = this.now()
    if (this.endpoints.some((endpoint) => endpoint.openUntil <= now)) return 0
    return Math.min(...this.endpoints.map((endpoint) => endpoint.openUntil))
  }

  /**
   * Counts the call for its source here, where the caller's async context is
   * still current: ethers drains its request queue from one shared timer, so
   * by `_send` concurrent callers all look like whoever scheduled it.
   */
  override send(method: string, params: Array<unknown> | Record<string, unknown>): Promise<any> {
    recordRpcCall()
    return super.send(method, params)
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    if (Array.isArray(payload)) return Promise.all(payload.map((entry) => this.one(entry)))
    return [await this.one(payload)]
  }

  private async one(payload: JsonRpcPayload): Promise<JsonRpcResult> {
    this.counters.calls[payload.method] = (this.counters.calls[payload.method] ?? 0) + 1
    const key = JSON.stringify([payload.method, payload.params])
    const constant = this.constants.get(key)
    if (constant && constant.until > this.now()) {
      this.counters.cacheHits++
      return { id: payload.id, result: constant.result } as JsonRpcResult
    }
    const coalesce = COALESCED_METHODS.has(payload.method)
    const pending = coalesce ? this.inflight.get(key) : undefined
    if (pending) {
      this.counters.coalesced++
      return { ...await pending, id: payload.id }
    }
    const task = this.batchable(payload) ? this.enqueue(payload) : this.request(payload)
    if (coalesce) this.inflight.set(key, task)
    try {
      const result = await task
      this.remember(key, payload, result)
      return { ...result, id: payload.id }
    } finally {
      if (coalesce && this.inflight.get(key) === task) this.inflight.delete(key)
    }
  }

  /** `eth_chainId` forever; contract code for an hour (an empty account for ten minutes). */
  private remember(key: string, payload: JsonRpcPayload, result: JsonRpcResult): void {
    if (!('result' in result)) return
    if (payload.method === 'eth_chainId') {
      this.constants.set(key, { result: result.result, until: Number.POSITIVE_INFINITY })
    } else if (payload.method === 'eth_getCode' && Array.isArray(payload.params) && (payload.params[1] ?? 'latest') === 'latest') {
      const empty = result.result === '0x'
      this.constants.set(key, { result: result.result, until: this.now() + (empty ? EMPTY_CODE_CACHE_MS : CODE_CACHE_MS) })
    }
  }

  private batchable(payload: JsonRpcPayload): boolean {
    if (this.batchWindowMs === null || payload.method !== 'eth_call' || !Array.isArray(payload.params)) return false
    const [tx, block] = payload.params as [Record<string, unknown> | undefined, unknown]
    if (!tx || typeof tx !== 'object' || (block !== undefined && block !== 'latest')) return false
    if (typeof tx['to'] !== 'string' || tx['to'].toLowerCase() === this.multicallAddress.toLowerCase()) return false
    const data = tx['data'] ?? tx['input']
    if (typeof data !== 'string' || !BATCHABLE_SELECTORS.has(data.slice(0, 10).toLowerCase())) return false
    return Object.keys(tx).every((field) => field === 'to' || field === 'data' || field === 'input')
  }

  private enqueue(payload: JsonRpcPayload): Promise<JsonRpcResult> {
    const tx = (payload.params as Array<Record<string, string>>)[0]!
    return new Promise((resolve, reject) => {
      this.queue.push({ payload, tx: { to: tx['to']!, data: tx['data'] ?? tx['input'] ?? '0x' }, resolve, reject })
      if (this.queue.length >= this.maxBatchSize) {
        this.flushSoon(0)
      } else {
        this.flushSoon(this.batchWindowMs ?? 0)
      }
    })
  }

  private flushSoon(delayMs: number): void {
    if (this.flushTimer && delayMs > 0) return
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      while (this.queue.length > 0) void this.flush(this.queue.splice(0, this.maxBatchSize))
    }, delayMs)
  }

  private async flush(batch: QueuedCall[]): Promise<void> {
    if (batch.length === 1 || !await this.multicallDeployed().catch(() => false)) {
      await this.sendEach(batch)
      return
    }
    const data = MULTICALL.encodeFunctionData('aggregate3', [batch.map((call) => ({ target: call.tx.to, allowFailure: true, callData: call.tx.data }))])
    let response: unknown
    try {
      response = await this.transmit({ jsonrpc: '2.0', id: nextInternalId++, method: 'eth_call', params: [{ to: this.multicallAddress, data }, 'latest'] })
    } catch (error) {
      // Every endpoint is backing off: the individual calls would fail the same way.
      if (error instanceof RpcUnavailableError) {
        for (const call of batch) call.reject(error)
        return
      }
      // The endpoint refused the aggregate request itself (e.g. HTTP 400 or
      // 413 on a large body): send one call each.
      await this.sendEach(batch)
      return
    }
    const body = response as { result?: string; error?: unknown } | null
    let decoded: Array<{ success: boolean; returnData: string }> | null = null
    if (body && typeof body.result === 'string') {
      try {
        decoded = MULTICALL.decodeFunctionResult('aggregate3', body.result)[0] as Array<{ success: boolean; returnData: string }>
      } catch {
        decoded = null
      }
    }
    if (!decoded || decoded.length !== batch.length) {
      // The aggregate itself failed (gas cap, a node quirk): fall back to one call each.
      await this.sendEach(batch)
      return
    }
    this.counters.batchedCalls += batch.length
    batch.forEach((call, index) => {
      const entry = decoded![index]!
      call.resolve(entry.success
        ? { id: call.payload.id, result: entry.returnData } as JsonRpcResult
        : { id: call.payload.id, error: { code: 3, message: 'execution reverted', data: entry.returnData } } as unknown as JsonRpcResult)
    })
  }

  private async sendEach(batch: QueuedCall[]): Promise<void> {
    await Promise.all(batch.map(async (call) => {
      try {
        call.resolve(await this.request(call.payload))
      } catch (error) {
        call.reject(error)
      }
    }))
  }

  /** Multicall3 is probed once per process (its code is then cached like any other). */
  private multicallDeployed(): Promise<boolean> {
    if (this.multicall) return this.multicall
    recordRpcCall('multicall-probe')
    this.multicall = this.one({ jsonrpc: '2.0', id: nextInternalId++, method: 'eth_getCode', params: [this.multicallAddress, 'latest'] } as JsonRpcPayload)
      .then((result) => 'result' in result && typeof result.result === 'string' && result.result !== '0x')
      .catch((error: unknown) => {
        this.multicall = null
        throw error
      })
    return this.multicall
  }

  private async request(payload: JsonRpcPayload): Promise<JsonRpcResult> {
    const body = await this.transmit(payload)
    const entry = Array.isArray(body) ? body[0] : body
    if (!entry || typeof entry !== 'object') throw new Error('The RPC endpoint returned an empty response.')
    return { ...(entry as JsonRpcResult), id: payload.id }
  }

  /** Sends one payload to the first endpoint not backing off, moving on when one throttles or fails. */
  private async transmit(payload: object): Promise<unknown> {
    const body = JSON.stringify(payload)
    /** Why the last endpoint was unusable, and until when it backs off (null: until the provider's own retry time). */
    let unavailable: { message: string; retryAt: number | null } | null = null
    /** An endpoint answered but refused this request (e.g. 413 on a large aggregate). */
    let refusal: string | null = null
    /** The answer of an endpoint that does not have the block asked for. */
    let withoutBlock: unknown = null
    let attempted = false
    const otherBlock = readsOtherBlock(payload)
    for (const endpoint of this.endpoints) {
      if (endpoint.openUntil > this.now()) {
        if (otherBlock) unavailable = { message: `${endpoint.label} is backing off`, retryAt: endpoint.openUntil }
        continue
      }
      attempted = true
      await this.pace(endpoint)
      // A failed check has already backed the endpoint off, once for all the calls that shared it.
      const chain = await this.onExpectedChain(endpoint)
      if (chain !== 'matched') {
        const detail = chain === 'wrong-chain' ? 'is on another chain' : 'did not answer eth_chainId'
        unavailable = { message: `${endpoint.label} ${detail}`, retryAt: endpoint.openUntil }
        continue
      }
      this.counters.requests++
      let response: RpcTransportResponse
      try {
        response = await this.transport(endpoint.url, body)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        unavailable = { message: `${endpoint.label} did not answer: ${replaceHttpUrls(message, () => endpoint.label)}`, retryAt: null }
        if (!otherBlock) this.trip(endpoint, null)
        continue
      }
      const { status, body: responseBody, retryAfterMs } = response
      const rateLimited = status === 429 || isRateLimited(responseBody)
      if (rateLimited || (!otherBlock && (status >= 500 || status === 401 || status === 403 || status === 404))) {
        if (rateLimited) this.counters.rateLimited++
        this.trip(endpoint, retryAfterMs ?? null)
        const detail = rateLimited ? 'is rate limiting requests' : `responded with HTTP ${status}`
        unavailable = { message: `${endpoint.label} ${detail}`, retryAt: endpoint.openUntil }
        continue
      }
      if (otherBlock && (status === 408 || status > 501)) {
        unavailable = { message: `${endpoint.label} responded with HTTP ${status}`, retryAt: null }
        continue
      }
      if (status < 200 || status >= 300) {
        refusal = `${endpoint.label} responded with HTTP ${status}`
        continue
      }
      endpoint.failures = 0
      if (otherBlock && isBlockUnavailable(responseBody)) {
        withoutBlock ??= responseBody
        continue
      }
      return responseBody
    }
    if (!attempted) {
      this.counters.shortCircuited++
      const retryAt = this.unavailableUntil
      throw new RpcUnavailableError(`Every RPC endpoint is backing off after errors or rate limits; retrying in ${Math.max(1, Math.ceil((retryAt - this.now()) / 1000))} s.`, retryAt)
    }
    if (withoutBlock && !unavailable) return withoutBlock
    // Not RpcUnavailableError: a refused Multicall3 aggregate is then sent as one call each.
    if (refusal && !(otherBlock && unavailable)) throw new Error(refusal)
    throw new RpcUnavailableError(unavailable?.message ?? 'The RPC endpoints did not answer.', unavailable?.retryAt ?? (this.unavailableUntil || this.now()))
  }

  /**
   * Whether the endpoint is on the configured chain. Concurrent calls share one check, which backs
   * the endpoint off once when it fails (the longest delay for another chain); a match is remembered.
   */
  private async onExpectedChain(endpoint: Endpoint): Promise<ChainCheck> {
    if (endpoint.chainVerified || this.expectedChainId === null) return 'matched'
    const check = endpoint.chainCheck ??= this.probeEndpointChain(endpoint)
    const chain = await check
    if (endpoint.chainCheck === check) endpoint.chainCheck = null
    return chain
  }

  /** One `eth_chainId` request: remembers a match, backs the endpoint off otherwise. */
  private async probeEndpointChain(endpoint: Endpoint): Promise<ChainCheck> {
    this.counters.requests++
    let retryAfterMs: number | null = null
    let chain: ChainCheck = 'probe-failed'
    try {
      const response = await this.transport(endpoint.url, JSON.stringify({ jsonrpc: '2.0', id: nextInternalId++, method: 'eth_chainId', params: [] }))
      const result = (response.body as { result?: unknown } | null)?.result
      if (response.status === 429 || isRateLimited(response.body)) this.counters.rateLimited++
      retryAfterMs = response.retryAfterMs ?? null
      if (response.status >= 200 && response.status < 300 && typeof result === 'string') {
        chain = BigInt(result) === this.expectedChainId ? 'matched' : 'wrong-chain'
      }
    } catch {
      chain = 'probe-failed'
    }
    if (chain === 'matched') endpoint.chainVerified = true
    else this.trip(endpoint, chain === 'wrong-chain' ? this.backoffMaxMs : retryAfterMs)
    return chain
  }

  /** Exponential back-off with "equal jitter": half the delay fixed, half random. */
  private trip(endpoint: Endpoint, retryAfterMs: number | null): void {
    endpoint.failures++
    const exponential = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(endpoint.failures - 1, 20))
    const delay = exponential / 2 + this.random() * exponential / 2
    endpoint.openUntil = this.now() + Math.max(delay, Math.min(retryAfterMs ?? 0, this.backoffMaxMs))
  }

  private async pace(endpoint: Endpoint): Promise<void> {
    for (;;) {
      const now = this.now()
      endpoint.tokens = Math.min(this.rps, endpoint.tokens + (now - endpoint.refilledAt) * this.rps / 1000)
      endpoint.refilledAt = now
      if (endpoint.tokens >= 1) {
        endpoint.tokens -= 1
        return
      }
      await new Promise((resolve) => setTimeout(resolve, Math.ceil((1 - endpoint.tokens) * 1000 / this.rps)))
    }
  }

  override destroy(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    for (const call of this.queue.splice(0)) call.reject(new Error('provider destroyed'))
    super.destroy()
  }
}

/** Whether a request reads the chain at another block than the latest. */
function readsOtherBlock(payload: object): boolean {
  const { method, params } = payload as { method?: string; params?: unknown }
  if (!Array.isArray(params) || !['eth_call', 'eth_getCode', 'eth_getBlockByNumber'].includes(method ?? '')) return false
  return (params[method === 'eth_getBlockByNumber' ? 0 : 1] ?? 'latest') !== 'latest'
}

/** Whether the endpoint says it does not have a block or its state, as one without an archive does. A contract's revert is an answer, whatever its reason. */
function isBlockUnavailable(body: unknown): boolean {
  const error = (body as { error?: { code?: number; message?: string; data?: unknown } } | null)?.error
  const message = String(error?.message ?? '')
  if (!error || error.code === 3 || /revert/i.test(message)) return false
  return /missing trie node|\bpruned\b|\barchive\b|historical state|state .*(?:not|un)\s?available|(?:header|block) not found|unknown block/i.test(message)
}

function isRateLimited(body: unknown): boolean {
  const entries = Array.isArray(body) ? body : [body]
  return entries.some((entry) => {
    const error = (entry as { error?: { code?: number; message?: string } } | null)?.error
    return !!error && (error.code === RATE_LIMIT_CODE || /rate.?limit|too many requests|exceeded .*capacity/i.test(String(error.message ?? '')))
  })
}

/**
 * An RPC URL reduced to its http(s) origin, safe to print or log. Providers put API keys in the
 * path, the query or the userinfo, so any of those becomes "/…". Anything that is not an http(s)
 * URL becomes a fixed placeholder, never the input or the parser's error.
 */
export function redact(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return '<invalid RPC URL>'
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '<invalid RPC URL>'
  const hidden = parsed.pathname.length > 1 || parsed.search || parsed.hash || parsed.username || parsed.password
  return `${parsed.origin}${hidden ? '/…' : ''}`
}

/**
 * `text` with every http(s) URL in it passed through `redact`. For error messages that can quote
 * an RPC URL, such as ethers' `info.requestUrl`. A URL runs to the next space, double quote or angle bracket.
 */
export function redactUrlsIn(text: string): string {
  return replaceHttpUrls(text, redact)
}

function retryAfter(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = parseRetryAfter(value)
  if (!parsed) return null
  return Math.max(0, parsed.kind === 'seconds' ? parsed.seconds * 1000 : parsed.at - Date.now())
}

/**
 * One POST, aborted once REQUEST_TIMEOUT_MS has passed in total. ethers' FetchRequest only times
 * out a socket that goes quiet, so a response that kept trickling in never failed, and a write
 * waiting on it held its signer's nonce lock for good.
 */
async function fetchTransport(url: string, body: string): Promise<RpcTransportResponse> {
  const target = withUrlCredentials(url, { 'content-type': 'application/json' })
  const response = await fetch(target.url, {
    method: 'POST',
    headers: target.headers,
    body,
    // Like ethers' own transport: an RPC POST is never redirected, so an HTTPS endpoint can't move it to plain HTTP.
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, retryAfterMs: retryAfter(response.headers.get('retry-after')) }
}

export interface ChainRpcTarget {
  evmChainId: number
  rpcUrl: string
  fallbackRpcUrls?: string[]
}

const shared = new Map<string, ChainRpcProvider>()

/**
 * The process's provider for a chain and endpoint list; built once, reused by every reader.
 * Batched reads run inside Multicall3, with `msg.sender` = Multicall3 rather
 * than the zero address or a `from`: a read whose answer depends on the caller
 * must not be added to `BATCHABLE_SELECTORS`.
 */
export function sharedChainProvider(chain: ChainRpcTarget, options?: ChainRpcOptions): ChainRpcProvider {
  const urls = [chain.rpcUrl, ...(chain.fallbackRpcUrls ?? [])]
  const key = `${chain.evmChainId}|${urls.join('|')}`
  let provider = shared.get(key)
  if (!provider) {
    provider = new ChainRpcProvider(urls, chain.evmChainId, options)
    shared.set(key, provider)
  }
  return provider
}

/** For tests. */
export function resetSharedChainProviders(): void {
  for (const provider of shared.values()) provider.destroy()
  shared.clear()
}
