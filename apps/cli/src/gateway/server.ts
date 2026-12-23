import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isStreamError, nativeVideoAcceptance, nativeVideoRoute, type NativeVideoRoute } from '@antseed/api-adapter'
import { ANTSEED_BUYER_FAULT_ERROR_CODE, ANTSEED_FAULT_ATTRIBUTION_HEADER, ANTSEED_REQUIRE_TEE_HEADER, ANTSEED_SPENDING_AUTH_HEADER, DEFAULT_BUYER_IDENTITY, VIDEO_JOB_HOLD_CODES, VIDEO_JOB_RETIRED_HEADER, VIDEO_PRICE_HEADER } from '@antseed/node'
import { FREE_ONLY_ROUTING_CAPABILITY, SPEND_ATTRIBUTION_HEADER, VIDEO_BUDGET_CAPABILITY } from '../proxy/spend-attribution.js'
import { decodeServedSelection, ROUTE_SELECTION_HEADER, type ServedSelection } from '../proxy/route-selection.js'
import { coveredByFreeAllowance, ROUTER_PEER_ID_HEADER, ROUTER_RANK_HEADER, ROUTER_SERVICE_HEADER } from '../proxy/telemetry.js'
import { BUYER_IDENTITY_HEADER, MAX_VIDEO_COST_HEADER } from '../proxy/request-utils.js'
import { EXCLUDE_VIDEO_MODELS_HEADER, FREE_ONLY_PRICE_CAPS, GATEWAY_CONTROL_HEADER, ROUTING_POLICY_HEADER, encodePolicyHeader, isFreeOnlyPolicy, meaningfulPolicy, narrowPolicy, policyAllowsModel, withoutPriceCaps, type RoutingPolicy } from '../routing-policy/policy.js'
import { effectiveKeyLimits, newRequestTag, videoJobKey, type AdmitOptions, type GatewayAccounting, type KeyContext } from './accounting.js'
import { probeBuyerCapability } from './buyer-capability-probe.js'
import { buyerFetch } from './buyer-control.js'
import { withDeadlineFallback } from './deadline.js'
import { errorMessage } from './errors.js'
import { isClientCredentialHeader } from '../proxy/credential-headers.js'
import { isBrowserContextHeader } from '../proxy/local-request-guard.js'
import { parseBearerToken } from './keys.js'
import { BUDGET_PERIODS, type LimitBreach } from './limits.js'
import { formatUsdc, optionalUsdcToDecimalString, parseUsdToUsdc, usdcToDecimalString } from './money.js'
import { OtlpExporter, observabilitySettings } from './observability.js'
import { isEmptyPolicy, resolvePolicy } from './policy-resolver.js'
import { END_USER_HEADER, applyPreset, effectiveRequestModel, extractEndUser, presetSlug, requestedPolicy } from './request-shaping.js'
import { keySavings, savingsJson } from './key-savings.js'
import { ResponseUsageReader } from './response-usage.js'
import { SPEND_FEED_UNAUTHORIZED_HINT, type SpendFeedState } from './spend-feed.js'
import {
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  X402_VERSION,
  buildPaymentRequirements,
  checkPaymentPayload,
  decodeHeaderJson,
  encodeHeaderJson,
  type ContractSignatureCheck,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type X402Asset,
  type X402Facilitator,
} from './x402.js'
import { MAX_TRIES, type Quote, type RequestPayment, type X402Requests } from './x402-requests.js'
import type { ApiKeyRecord, GatewayStore, PresetRecord, RequestError, RequestRouter } from './store.js'
import { GATEWAY_SHUTDOWN_DRAIN_MS } from '../shutdown-timeouts.js'
import { observeResponseInterruption, readStreamErrorTrailer } from '../http/stream-interruption.js'
import { SseStreamTracker } from '../proxy/response-quality.js'
import { streamFingerprint, type ResumableStream, type StreamResumeStore } from './stream-resume.js'
import type { RetailPriceMap } from '@antseed/node/retail-prices'

/** Largest 402 body the gateway holds back to check for the buyer's out-of-credits answer (which is well under 1 KiB). */
const OUT_OF_CREDITS_REWRITE_MAX_BYTES = 16 * 1024
/** A seller's video job hold lists at most a few dozen short job IDs. */
const VIDEO_JOB_HOLD_MAX_BYTES = 64 * 1024
const VIDEO_JOB_HOLD_CODE_SET: ReadonlySet<string> = new Set(Object.values(VIDEO_JOB_HOLD_CODES))
/** Told to a key held back by video jobs that other keys of its buyer started. */
const VIDEO_JOBS_HELD_MESSAGE = 'This seller is not starting new videos for this gateway until earlier videos are downloaded and paid for. Try again later, or use another seller.'

/**
 * The gateway's own components (the console chat agent) call `/v1` as a key
 * by its id, without its secret: this header plus the control secret, from
 * loopback only. Stripped from everything forwarded to the buyer.
 */
export const GATEWAY_INTERNAL_KEY_HEADER = 'x-antseed-gateway-key'

/** How long an out-of-credits 402 waits for the buyer's live wallet address before leaving it out. */
const OUT_OF_CREDITS_ADDRESS_TIMEOUT_MS = 1_000

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

/**
 * Largest request body the gateway accepts, matching the buyer's default
 * upload limit. Every accepted body is parsed to read its model, the way the
 * buyer reads it: that model decides the preset, the allow list and the
 * accounting, so the two must never disagree about it.
 */
const MAX_BODY_BYTES = 64 * 1024 * 1024
/** The path sold to clients without an API key (see x402-requests.ts). */
const CHAT_COMPLETIONS_PATH = '/v1/chat/completions'
/** A payment on Canton is a header of up to 16 KiB, which is Node's default limit for all headers together. */
const MAX_SOLD_HEADER_BYTES = 32 * 1024
/** A longer response is no answer to a sold request, whose output is limited. */
const MAX_SOLD_ANSWER_BYTES = 4 * 1024 * 1024
/** Requests of one payer that can hold room without an answer. With more, one payment could keep everybody else out. */
const MAX_UNANSWERED_PER_PAYER = 4
/** How long a model is not sold after the buyer had no credits for the first seller of a request that was paid. */
const OUT_OF_CREDITS_PAUSE_MS = 60_000
/** Told to a client without an API key when its request cannot be served: the reason is not its business. */
const SOLD_OUT = { error: { message: 'Sold out for now. Send the request again later, with the same PAYMENT-SIGNATURE.', type: 'api_error', code: 'sold_out' } }
/** Told to it when its request failed or has no whole answer, also at the end of a stream. */
const REQUEST_FAILED = { error: { message: `The request failed. Send it again, with the same PAYMENT-SIGNATURE, which buys up to ${MAX_TRIES} tries.`, type: 'api_error', code: 'request_failed' } }
/** How much of a failed response is read for its error code and message. */
const MAX_ERROR_BODY_BYTES = 16 * 1024
const MAX_ERROR_MESSAGE_CHARS = 500
/** Request and response bodies kept per request while content logging is on. */
const MAX_LOGGED_CONTENT_BYTES = 64 * 1024
/**
 * A buyer that refuses connections is restarting (an update, a console
 * restart): requests wait this long for it instead of failing. It covers the
 * buyer's shutdown drain and its startup.
 */
const BUYER_RESTART_HOLD_MS = 120_000
const BUYER_RETRY_INTERVAL_MS = 500
/** On shutdown, requests in flight get this long to finish before they are closed. */
const SHUTDOWN_DRAIN_MS = GATEWAY_SHUTDOWN_DRAIN_MS
const RETENTION_SWEEP_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** Why a key with caps cannot be served while its buyer's spend feed is not reporting. */
const SPEND_FEED_UNAVAILABLE_MESSAGES: Record<Exclude<SpendFeedState, 'reporting'>, string> = {
  unsupported: 'The buyer for this API key does not report spend; upgrade it to enforce spend limits',
  unauthorized: `The buyer for this API key does not report spend to this gateway; ${SPEND_FEED_UNAUTHORIZED_HINT}`,
  unreachable: 'The buyer for this API key is not reachable',
}
const KEY_INFO_PATH = '/v1/key'
const SPEECH_PATH = '/v1/audio/speech'
/** Set by the buyer: `1` when the served service also charges per unit, `0` when it does not. */
const UNIT_PRICED_HEADER = 'x-antseed-unit-priced'
const TOPUP_PATH = '/v1/key/topup'
const KEY_REWARDS_PATH = '/v1/key/rewards'
const KEY_SAVINGS_PATH = '/v1/key/savings'
const MODELS_PATH = '/v1/models'
/** `GET /v1/models/<id>`: one model of the catalog, logged and policed as `/v1/models`. */
const MODEL_DETAIL_PREFIX = `${MODELS_PATH}/`

/**
 * `paid` routes reach a seller; the others are answered by the buyer for
 * free, or (`local`) by the gateway itself.
 */
const ALLOWED_ROUTES: ReadonlyArray<{ method: string; prefix: string; paid: boolean; local?: boolean }> = [
  { method: 'GET', prefix: KEY_INFO_PATH, paid: false, local: true },
  { method: 'POST', prefix: TOPUP_PATH, paid: false, local: true },
  { method: 'GET', prefix: KEY_REWARDS_PATH, paid: false, local: true },
  { method: 'GET', prefix: KEY_SAVINGS_PATH, paid: false, local: true },
  { method: 'GET', prefix: MODELS_PATH, paid: false },
  { method: 'POST', prefix: '/v1/messages', paid: true },
  { method: 'POST', prefix: '/v1/messages/count_tokens', paid: false },
  { method: 'POST', prefix: CHAT_COMPLETIONS_PATH, paid: true },
  { method: 'POST', prefix: '/v1/responses', paid: true },
  { method: 'POST', prefix: '/v1/images/generations', paid: true },
  { method: 'POST', prefix: '/v1/images/edits', paid: true },
  // Decision models (SystemOne): JSON with a `model`, answered like any model request.
  { method: 'POST', prefix: '/v1/systemone', paid: true },
  // Text to speech: JSON in, the audio file streamed back as it is.
  { method: 'POST', prefix: SPEECH_PATH, paid: true },
  // Native video jobs, as the buyer serves them: queue, then poll retrieve until it streams the MP4 (charged on delivery).
  { method: 'POST', prefix: '/api/v1/video/queue', paid: true },
  { method: 'POST', prefix: '/api/v1/video/retrieve', paid: true },
  { method: 'POST', prefix: '/fal/v1/video/queue', paid: true },
  { method: 'POST', prefix: '/fal/v1/video/retrieve', paid: true },
]

interface CanonicalRoute {
  /** The allowed route's path plus the request's query. */
  path: string
  prefix: string
  paid: boolean
  local: boolean
}

/** An admitted request on its way to the buyer. */
interface ForwardedRequest {
  tag: string
  key: ApiKeyRecord
  method: string
  /** As the client sent it, for the log. */
  path: string
  /** The canonical path, query included, sent to the buyer. */
  buyerPath: string
  /** `buyerPath` without the query (the route's prefix), as recorded and exported. */
  requestPath: string
  model: string | null
  endUser: string | null
  startedAt: number
  body: Buffer
  /** The routing policy and the secret that vouches for it; empty without a policy. */
  policyHeaders: Record<string, string>
  /**
   * For `GET /v1/models` (or `/v1/models/<id>`) under a model allow list: the
   * policy the answer is narrowed to here, since without a control secret the
   * buyer never sees it.
   */
  modelListPolicy: RoutingPolicy | null
  /** True for `GET /v1/models` under an effective `$0` spend limit, which refuses video creates. */
  hideVideoModels: boolean
  /** A native video create or retrieve: only the retrieve that delivers the file is charged. */
  video: NativeVideoRoute | null
  /** Room left under the key's caps at admission (a video create's reserved allowance); null when nothing is capped. */
  remainingUsdc: number | null
  /** Single-socket keep-alive agent already verified to belong to a capable buyer for this request. */
  buyerAgent?: http.Agent
  /** Identifies a retry of this request (`streamFingerprint`); null when its stream is not kept for one. */
  resumeKey: string | null
  /** What a client without an API key bought it with; null for a request with a key. */
  payment: RequestPayment | null
}

/** A buyer wallet's deposits, as decimal USDC strings. */
export interface KeyWalletBalance {
  available: string
  reserved: string
  /** Signed to sellers but not settled on-chain yet: still in `reserved`, no longer the buyer's to spend. */
  pending: string
  /** USDC in the wallet itself, not yet swept into deposits; null when unread. */
  wallet: string | null
  /** The most the wallet may hold in deposits; null when unread. */
  creditLimit: string | null
  /** The wallet's AntseedDeposits operator (withdrawals and rewards go there); null when none. */
  operator: string | null
  /** The buyer couldn't reach the chain; these are its last known values. */
  stale: boolean
}

/** Buyer ANTS rewards for a key's paying wallet, on the gateway's chain. */
export interface KeyRewards {
  /** False when the chain has no rewards contracts. */
  available: boolean
  pendingAnts: string
  currentEpoch: number | null
  transfersEnabled: boolean
}

/** Retail vs paid for a key's requests with a retail price match, in USD. */
export interface KeySavings {
  retailUsd: number
  paidUsd: number
  matchedRequests: number
}

export interface GatewayServerOptions {
  store: GatewayStore
  accounting: GatewayAccounting
  buyerPort: number
  /** Wallet address of a buyer identity, for key holders' usage view. */
  identityAddress: (buyerIdentity: string) => Promise<string | null>
  /** What the wallet paying for a key holds in deposits; `GET /v1/key` reports it. */
  identityBalance?: (buyerIdentity: string, options?: { fresh?: boolean }) => Promise<KeyWalletBalance | null>
  /** Rewards for a wallet address on the gateway's chain; `GET /v1/key/rewards` reports them. */
  walletRewards?: (address: string) => Promise<KeyRewards | null>
  /** Retail prices by canonical model key; `GET /v1/key/savings` compares them with what a key paid. Null when unreadable. */
  retailPrices?: () => Promise<RetailPriceMap | null>
  spendFeedState: () => SpendFeedState
  refreshSpendFeed: () => Promise<void>
  /**
   * Whether the buyer, as last read on its spend feed, advertises a gateway
   * capability (such as `video-budget` or `free-only-routing`). Without it,
   * features that rely on buyer enforcement fail closed or keep normal caps.
   */
  buyerHasCapability?: (capability: string) => boolean
  /** x402 top-ups into a key's buyer wallet; null disables `POST /v1/key/topup`. */
  topup?: GatewayTopupOptions | null
  /** Sells chat completions to clients without an API key; null refuses them. */
  x402Requests?: X402Requests | null
  listenPort?: number
  listenHost?: string
  onLog?: (message: string) => void
  /**
   * Secret the buyer trusts routing policies with (see buyer-control.ts).
   * Without it no policy header is sent, and keys whose policy restricts
   * sellers are refused rather than routed unrestricted.
   */
  controlSecret?: string | null
  /** True while the buyer has not confirmed it applies routing policies (see buyer-policy-probe.ts). */
  buyerPolicyUnsupported?: () => boolean
  /** Console (`/console`, `/console/api/*`), answered before API-key auth. */
  console?: { handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> } | null
  /** Span exporter; defaults to one reading the observability settings from the store. */
  exporter?: OtlpExporter
  /** How long a request waits for a buyer that refuses connections (restarting); default BUYER_RESTART_HOLD_MS. */
  buyerRestartHoldMs?: number
  /** How long `stop()` lets requests in flight finish before closing them; default SHUTDOWN_DRAIN_MS. */
  shutdownDrainMs?: number
  /**
   * Keeps streamed answers whose client dropped, so the client's retry gets
   * the answer still being generated. Without it a dropped client cancels
   * its generation.
   */
  streamResume?: StreamResumeStore | null
  /** Told when a cap refuses a request or the buyer runs out of credits, so workspace alerts go out at once. */
  alerts?: GatewayRequestAlerts | null
}

export interface GatewayRequestAlerts {
  limitRefused(key: ApiKeyRecord, breach: LimitBreach): void
  outOfCredits(key: ApiKeyRecord): void
}

export interface GatewayTopupOptions {
  asset: () => Promise<X402Asset>
  facilitator: X402Facilitator
  /** Accepts smart-account (ERC-1271) payers; without it only ECDSA signatures are accepted. */
  checkContractSignature?: ContractSignatureCheck
  minUsdc: number
  maxUsdc: number
}

/**
 * Authenticated front door to a buyer. Each API key names the buyer identity
 * (wallet) that pays for it, carries optional spend caps, and gets its signed
 * spend attributed back through the buyer's spend feed.
 */
export class GatewayServer {
  private _server: http.Server | null = null
  private _port = 0
  private _retentionTimer: ReturnType<typeof setInterval> | null = null
  private _backfilling: Promise<void> | null = null
  private _pruning: Promise<number> | null = null
  /** By model. */
  private readonly _outOfCreditsUntil = new Map<string, number>()
  private readonly _exporter: OtlpExporter

  constructor(private readonly _options: GatewayServerOptions) {
    this._exporter = _options.exporter ?? new OtlpExporter(() => observabilitySettings(_options.store), { onLog: (m) => this._log(m) })
  }

  get port(): number {
    return this._port
  }

  async start(): Promise<number> {
    if (this._server) return this._port
    this._server = http.createServer(this._options.x402Requests ? { maxHeaderSize: MAX_SOLD_HEADER_BYTES } : {}, (req, res) => {
      this._handle(req, res).catch((error: unknown) => {
        this._log(`gateway error: ${errorMessage(error)}`)
        if (!res.headersSent) sendError(res, 500, 'api_error', 'internal_error', 'Gateway error')
        else res.destroy()
      })
    })
    await new Promise<void>((resolve, reject) => {
      this._server!.once('error', reject)
      this._server!.listen(this._options.listenPort ?? 0, this._options.listenHost ?? '127.0.0.1', () => resolve())
    })
    this._port = (this._server.address() as AddressInfo).port
    this._maintain()
    this._backfillRollups()
    void this.pruneRequestLog()
    this._retentionTimer = setInterval(() => {
      this._maintain()
      void this.pruneRequestLog()
    }, RETENTION_SWEEP_MS)
    this._retentionTimer.unref?.()
    return this._port
  }

  /** The store's housekeeping (the rollup's planner statistics and empty rows); never fatal. */
  private _maintain(): void {
    try {
      this._options.store.runMaintenance()
    } catch (error) {
      this._log(`gateway could not maintain its database: ${errorMessage(error)}`)
    }
  }

  /**
   * Rolls up usage and spend recorded before the hourly usage and monthly
   * statement rollups existed, in the background, one chunk per event-loop
   * turn; usage pages and statements read the request log and the ledger until
   * each is done. Stops with the gateway (the next start resumes it), then
   * applies the retention the usage rollup held back.
   */
  private _backfillRollups(): void {
    const store = this._options.store
    if (this._backfilling || (store.usageRollupReady() && store.statementRollupReady())) return
    const shouldStop = () => this._server === null
    this._backfilling = (async () => {
      if (!store.usageRollupReady()) {
        const startedAt = Date.now()
        this._log('gateway is rolling up the usage recorded so far; usage pages read the request log until it is done')
        if (!await store.backfillUsageRollup({ shouldStop })) return
        this._log(`gateway rolled up the usage recorded so far in ${Math.round((Date.now() - startedAt) / 1000)} s`)
        void this.pruneRequestLog()
      }
      if (!store.statementRollupReady()) {
        const startedAt = Date.now()
        this._log('gateway is rolling up the spend recorded so far for purchase statements; statements read the ledger until it is done')
        if (!await store.backfillStatementRollup({ shouldStop })) return
        this._log(`gateway rolled up the spend recorded so far for purchase statements in ${Math.round((Date.now() - startedAt) / 1000)} s`)
      }
    })()
      .catch((error: unknown) => {
        this._log(`gateway could not roll up usage and spend: ${errorMessage(error)}`)
      })
      .finally(() => { this._backfilling = null })
  }

  /**
   * Applies the request-log retention setting; resolves to rows removed. A
   * large backlog is pruned one chunk per event-loop turn, and a sweep that
   * is still running is joined rather than started twice.
   */
  pruneRequestLog(now = Date.now()): Promise<number> {
    if (this._pruning) return this._pruning
    const { retentionDays } = observabilitySettings(this._options.store)
    if (!retentionDays) return Promise.resolve(0)
    this._pruning = this._options.store.pruneRequests(now - retentionDays * DAY_MS)
      .then((removed) => {
        if (removed > 0) this._log(`pruned ${removed} request log row(s) older than ${retentionDays} day(s)`)
        return removed
      }, (error: unknown) => {
        this._log(`gateway could not prune the request log: ${errorMessage(error)}`)
        return 0
      })
      .finally(() => { this._pruning = null })
    return this._pruning
  }

  async stop(): Promise<void> {
    const server = this._server
    this._server = null
    this._port = 0
    if (this._retentionTimer) clearInterval(this._retentionTimer)
    this._retentionTimer = null
    // The backfill sees the gateway stopping and ends after its current chunk.
    await this._backfilling
    // No retry can reach a stopping gateway: cancel the streams waiting for one. Streams a client is
    // reading finish through the drain below, like any other request in flight.
    const streamResume = this._options.streamResume ?? null
    streamResume?.close()
    if (!server) {
      streamResume?.disposeAll()
      await this._exporter.stop()
      return
    }
    // Stop accepting (a proxy in front retries elsewhere or waits for the next
    // process), let requests in flight finish, then close what is left.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    const drain = setTimeout(() => server.closeAllConnections(), this._options.shutdownDrainMs ?? SHUTDOWN_DRAIN_MS)
    drain.unref?.()
    await closed
    clearTimeout(drain)
    streamResume?.disposeAll()
    await this._exporter.stop()
  }

  /** Whether the gateway should keep waiting for a buyer that has refused connections since `since`. */
  private _holdForBuyer(since: number): boolean {
    return this._server !== null && Date.now() - since < (this._options.buyerRestartHoldMs ?? BUYER_RESTART_HOLD_MS)
  }

  private _log(message: string): void {
    this._options.onLog?.(message)
  }

  private async _handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const path = req.url ?? '/'
    const pathname = path.split('?')[0]!
    // Keyless, so a liveness check doesn't read as a failed sign-in in the log.
    if (method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' })
      return
    }
    if (this._options.console && (pathname === '/console' || pathname.startsWith('/console/'))) {
      if (await this._options.console.handle(req, res)) return
    }
    const route = canonicalizeRoute(method, path)
    if (!route) {
      this._log(`gateway rejected route: ${method} ${path}`)
      sendError(res, 404, 'invalid_request_error', 'not_found', 'Not found')
      return
    }
    const requestKey = this._requestKey(req)
    // A request that names no API key can be bought; one with a wrong key is still refused.
    const sales = !req.headers.authorization && !requestKey && route.prefix === CHAT_COMPLETIONS_PATH ? this._options.x402Requests : null
    if (sales) await this._sell(req, res, route, sales)
    else await this._serve(req, res, route, requestKey)
  }

  /** Serves a request under `apiKey`, if its settings allow that. `payment`: what a client without an API key bought it with. */
  private async _serve(req: http.IncomingMessage, res: http.ServerResponse, route: CanonicalRoute, apiKey: ApiKeyRecord | null, payment: RequestPayment | null = null): Promise<void> {
    const method = req.method ?? 'GET'
    const path = req.url ?? '/'
    const sold = payment !== null
    const authenticated = this._authenticate(res, `${method} ${path}`, apiKey, sold)
    if (!authenticated) return
    const { key, context } = authenticated

    if (route.local) {
      const fresh = new URLSearchParams(path.split('?')[1] ?? '').get('fresh') === '1'
      if (route.prefix === TOPUP_PATH) await this._topup(req, res, key)
      else if (route.prefix === KEY_REWARDS_PATH) sendJson(res, 200, { data: await this._keyRewards(key) })
      else if (route.prefix === KEY_SAVINGS_PATH) sendJson(res, 200, { data: await this._keySavings(key) })
      else sendJson(res, 200, { data: await this._keyInfo(key, fresh) })
      return
    }
    if (ANTSEED_SPENDING_AUTH_HEADER in req.headers) {
      sendError(res, 400, 'invalid_request_error', 'spending_auth_not_allowed', 'Client-supplied spending authorizations are not allowed on the API gateway')
      return
    }

    let body = payment ? payment.body : await readBody(req)
    if (!body) return sendBodyTooLarge(res)
    const contentType = req.headers['content-type']
    let parsed = payment ? null : parseJsonBody(body, contentType)
    // What the buyer routes by (`service ?? model`), so the allow list and
    // the request log see the model that is actually bought.
    let model = payment ? payment.model : effectiveRequestModel(parsed, body, contentType)

    // `model: "@preset/<slug>"` runs the workspace's (or org's) preset.
    const slug = presetSlug(model)
    const preset = slug ? this._options.store.findPresetBySlug(slug, key.workspaceId) : null
    if (slug) {
      if (!parsed) {
        sendError(res, 400, 'invalid_request_error', 'preset_requires_json', 'Presets can only be used with JSON request bodies')
        return
      }
      if (!preset) {
        sendError(res, 400, 'invalid_request_error', 'preset_not_found', `No preset named "${slug}"`)
        return
      }
      parsed = applyPreset(parsed, preset, route.prefix)
      body = Buffer.from(JSON.stringify(parsed), 'utf8')
      model = preset.model
    }

    const video = nativeVideoRoute({ method, path: route.prefix, body })
    const videoJob = video?.action === 'retrieve' && video.resourceId ? videoJobKey(video.protocol, video.resourceId) : undefined
    if (video?.action === 'retrieve') {
      // Retry any failed commitment load before ownership and policy checks so
      // the first retrieve after a transient DB error still sees its commitment.
      this._options.accounting.videoCommitmentsReady()
    }
    const committedVideoRetrieve = video?.action === 'retrieve' && videoJob !== undefined && this._options.accounting.hasCommittedVideo(key.id, videoJob)
    const requested = requestedPolicy(firstHeader(req.headers[ANTSEED_REQUIRE_TEE_HEADER]) || undefined)
    const policy = this._routingPolicy(res, route, key, context, preset, model, { requested, committedVideoRetrieve, sold })
    if (!policy.allowed) return
    // Only the key that created a video job may retrieve it: its delivery is charged to the key that downloads it.
    if (video?.action === 'retrieve' && !this._ownsVideoJob(key, videoJob, video.resourceId)) {
      sendError(res, 404, 'invalid_request_error', 'video_route_not_found', 'Unknown video job')
      return
    }
    // A client that lost its connection mid-stream sends the same request again: replay the
    // retained answer before probing the buyer or running admission, since replay starts no new work.
    const streamResume = this._options.streamResume ?? null
    const resumeKey = streamResume && route.paid && !video && !sold && method === 'POST'
      ? streamFingerprint(key.id, method, route.path, generationRequirements(req.headers, policy.headers), body)
      : null
    const resumed = resumeKey ? streamResume!.claim(resumeKey) : null
    if (resumed) {
      this._log(`gateway resumed a dropped stream for its retry: key=${key.id} tag=${resumed.tag}`)
      resumed.resume(res)
      return
    }
    // Any request carrying a free-only policy (inference, video creates, or model discovery)
    // must reach a buyer verified on the forwarding socket to advertise `free-only-routing`.
    // Only non-video paid routes skip budget admission once bound; video stays accounted.
    const needsFreeOnlyBuyer = (route.paid || route.prefix === MODELS_PATH)
      && !committedVideoRetrieve
      && isFreeOnlyPolicy(policy.policy)
      && ROUTING_POLICY_HEADER in policy.headers
    let buyerAgent: http.Agent | null = null
    if (needsFreeOnlyBuyer) {
      const bound = await this._bindCapableBuyerForResponse(res, FREE_ONLY_ROUTING_CAPABILITY)
      if (bound === 'client-closed') return
      buyerAgent = bound
      if (!buyerAgent && (policy.explicitFreeOnly || !route.paid)) {
        this._sendFreeOnlyUpgradeRequired(res, sold)
        return
      }
    }
    let handedOff = false
    try {
      const skipBudgetAdmission = route.paid && !video && buyerAgent !== null
      const needsBudgetAdmission = route.paid && !skipBudgetAdmission
      const admission = await this._admit(res, needsBudgetAdmission, key, context, { videoCreate: video?.action === 'create', ...(videoJob ? { videoJob } : {}), payment })
      if (!admission) return
      if (needsFreeOnlyBuyer && !buyerAgent) {
        // A $0 spend limit was raised while probing an unverified buyer; refuse rather than
        // forwarding stale free-only headers to a buyer that has not proven it enforces them.
        this._options.accounting.cancelAdmission(admission.tag)
        this._sendFreeOnlyUpgradeRequired(res, sold)
        return
      }
      const { tag } = admission

      const request: ForwardedRequest = {
        tag,
        key,
        method,
        path,
        buyerPath: payment ? route.prefix : route.path,
        requestPath: route.prefix,
        model: model ? model.slice(0, 200) : null,
        endUser: extractEndUser(parsed, firstHeader(req.headers[END_USER_HEADER]) || undefined),
        startedAt: Date.now(),
        body,
        policyHeaders: policy.headers,
        modelListPolicy: route.prefix === MODELS_PATH && policy.policy.allowedModels ? policy.policy : null,
        hideVideoModels: route.prefix === MODELS_PATH && policy.hasZeroBudget,
        video,
        remainingUsdc: admission.remainingUsdc,
        ...(buyerAgent ? { buyerAgent } : {}),
        resumeKey,
        payment,
      }
      try {
        this._options.store.startRequest({
          tag,
          keyId: key.id,
          buyerIdentity: key.buyerIdentity,
          method,
          path: request.requestPath,
          model: request.model,
          startedAt: request.startedAt,
          workspaceId: key.workspaceId,
          memberId: key.ownerMemberId,
          endUser: request.endUser,
          video: request.video && { action: request.video.action === 'create' ? 'create' : 'poll', jobId: request.video.resourceId ?? null },
        })
        this._options.store.touchKey(key.id)
      } catch (error) {
        // Nothing was sent; the hold (and a create's reservation) must not keep counting against the caps.
        this._options.accounting.cancelAdmission(tag)
        throw error
      }
      handedOff = true
      this._forward(req, res, request)
    } finally {
      if (!handedOff) buyerAgent?.destroy()
    }
  }

  /** `key` when it is active, and who it is accounted to; answers 401 itself otherwise, or 503 when it is the key of sold requests. */
  private _authenticate(res: http.ServerResponse, requestLine: string, key: ApiKeyRecord | null, sold: boolean): { key: ApiKeyRecord; context: KeyContext } | null {
    const store = this._options.store
    const refuse = (code: string, message: string): null => {
      if (sold) return this._soldOut(res, message)
      sendUnauthorized(res, code, message)
      return null
    }
    if (!key || key.status !== 'active') {
      this._log(`gateway rejected authentication: ${requestLine}`)
      return key ? refuse('key_revoked', 'API key has been revoked') : refuse('invalid_api_key', 'Invalid API key')
    }
    if (key.expiresAt !== null && key.expiresAt <= Date.now()) return refuse('key_expired', 'API key has expired')
    // Loaded once and shared by policy resolution and budget admission.
    const member = key.ownerMemberId ? store.getMember(key.ownerMemberId) : null
    if (member?.status === 'disabled') return refuse('key_revoked', 'API key has been revoked')
    return { key, context: { member, workspace: store.getWorkspace(key.workspaceId) } }
  }

  /** Answers with an error, or with `sold_out` to a client without an API key. */
  private _refuse(res: http.ServerResponse, sold: boolean, status: number, type: string, code: string, message: string): void {
    if (sold) this._soldOut(res, message)
    else sendError(res, status, type, code, message)
  }

  /** Why requests cannot be sold now is for the operator to know, not for a client without an API key. */
  private _soldOut(res: http.ServerResponse, reason: string): null {
    this._log(`gateway cannot sell a request: ${reason}`)
    sendJson(res, 503, SOLD_OUT)
    return null
  }

  /**
   * The key a request names: by id for the gateway's own components (see
   * GATEWAY_INTERNAL_KEY_HEADER), else by its Bearer secret. The id header is
   * only honored from an internal caller; from anyone else it is ignored, so
   * it can neither stand in for a key nor block a valid Bearer one.
   */
  private _requestKey(req: http.IncomingMessage): ApiKeyRecord | null {
    const internalKeyId = firstHeader(req.headers[GATEWAY_INTERNAL_KEY_HEADER])
    if (internalKeyId && this._internalCaller(req)) return this._options.store.getKey(internalKeyId)
    const secret = parseBearerToken(req.headers.authorization)
    return secret ? this._options.store.findKeyBySecret(secret) : null
  }

  /** A request from the gateway process itself: loopback, carrying the control secret. */
  private _internalCaller(req: http.IncomingMessage): boolean {
    const expected = this._options.controlSecret
    const sent = firstHeader(req.headers[GATEWAY_CONTROL_HEADER])
    if (!expected || !sent || !isLoopback(req.socket.remoteAddress)) return false
    const a = Buffer.from(sent)
    const b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  /** Whether the buyer reports spend, refreshing the feed once; answers 503 itself when it does not. */
  private async _spendFeedReporting(res: http.ServerResponse, sold: boolean): Promise<boolean> {
    if (this._options.spendFeedState() === 'reporting') return true
    await this._options.refreshSpendFeed()
    let state = this._options.spendFeedState()
    // A buyer that is restarting reports again once it is back.
    const since = Date.now()
    while (state === 'unreachable' && !res.destroyed && this._holdForBuyer(since)) {
      await new Promise((resolve) => setTimeout(resolve, BUYER_RETRY_INTERVAL_MS))
      await this._options.refreshSpendFeed()
      state = this._options.spendFeedState()
    }
    if (res.destroyed) return false
    if (state === 'reporting') return true
    this._refuse(res, sold, 503, 'api_error', 'spend_tracking_unavailable', SPEND_FEED_UNAVAILABLE_MESSAGES[state])
    return false
  }

  /**
   * The key's effective routing policy: refuses (answering itself) a model
   * it does not allow, or a seller restriction the buyer would not apply.
   * Settings that change nothing (the default sort, flags set to false) are
   * not sent: a request without restrictions reaches the buyer exactly like
   * one through a gateway without policies.
   */
  private _routingPolicy(
    res: http.ServerResponse,
    route: CanonicalRoute,
    key: ApiKeyRecord,
    context: KeyContext,
    preset: PresetRecord | null,
    model: string | null,
    { requested = null, committedVideoRetrieve = false, sold = false }: { requested?: RoutingPolicy | null; committedVideoRetrieve?: boolean; sold?: boolean } = {},
  ): { allowed: false } | { allowed: true; headers: Record<string, string>; policy: RoutingPolicy; explicitFreeOnly: boolean; hasZeroBudget: boolean } {
    const resolved = resolvePolicy(this._options.store, { key, preset, member: context.member, workspace: context.workspace }).policy
    // The request's own requirements only narrow its key's.
    let policy = requested ? narrowPolicy(resolved, requested) : resolved
    const explicitFreeOnly = !committedVideoRetrieve && isFreeOnlyPolicy(policy)
    const hasZeroBudget = !committedVideoRetrieve && (route.paid || route.prefix === MODELS_PATH) && this._options.accounting.hasZeroBudget(key, context)
    if (committedVideoRetrieve) {
      // An already-committed video job's price was accepted when it was queued:
      // suppress inferred $0 spend-limit caps, and grandfather an explicit switch
      // to free-only routing while preserving ordinary non-zero configured price caps
      // and all seller/access rules.
      if (isFreeOnlyPolicy(policy)) policy = withoutPriceCaps(policy)
    } else if (hasZeroBudget) {
      // A $0 spend limit can never pay a seller: such a key may only discover and use free ones.
      policy = narrowPolicy(policy, FREE_ONLY_PRICE_CAPS)
    }
    if ((route.paid || model) && !policyAllowsModel(policy, model)) {
      this._refuse(res, sold, 403, 'permission_error', 'model_not_allowed', model
        ? `Model "${model}" is not allowed for this API key`
        : 'This API key may only use specific models; name one in the request')
      return { allowed: false }
    }
    const routed = meaningfulPolicy(policy)
    if (isEmptyPolicy(routed)) return { allowed: true, headers: {}, policy, explicitFreeOnly, hasZeroBudget }
    const controlSecret = this._options.controlSecret ?? null
    const sellersRestricted = restrictsSellers(routed)
    if (!controlSecret && sellersRestricted) {
      this._refuse(res, sold, 503, 'api_error', 'routing_policy_unavailable', 'This API key has a routing policy the gateway cannot pass to the buyer')
      return { allowed: false }
    }
    if (route.paid && sellersRestricted && this._options.buyerPolicyUnsupported?.()) {
      this._refuse(res, sold, 503, 'api_error', 'buyer_policy_unsupported', "The buyer does not apply this API key's routing policy; upgrade it or check the gateway control secret")
      return { allowed: false }
    }
    if (!controlSecret) return { allowed: true, headers: {}, policy, explicitFreeOnly, hasZeroBudget }
    return {
      allowed: true,
      headers: {
        [ROUTING_POLICY_HEADER]: encodePolicyHeader(routed),
        [GATEWAY_CONTROL_HEADER]: controlSecret,
        ...(route.prefix === MODELS_PATH && hasZeroBudget ? { [EXCLUDE_VIDEO_MODELS_HEADER]: '1' } : {}),
      },
      policy,
      explicitFreeOnly,
      hasZeroBudget,
    }
  }

  /** The request's tag; a request needing budget admission runs preflight and checks its caps first (when one is spent, 402 is answered here, or 503 to a client that pays per request). */
  private async _admit(res: http.ServerResponse, needsBudgetAdmission: boolean, key: ApiKeyRecord, context: KeyContext, options: AdmitOptions): Promise<{ tag: string; remainingUsdc: number | null } | null> {
    const sold = Boolean(options.payment)
    // A sold request always holds something: that is how the requests of its payer are counted.
    if (!needsBudgetAdmission && !sold) return { tag: newRequestTag(), remainingUsdc: null }
    const capped = needsBudgetAdmission && this._options.accounting.hasBudgets(key, context)
    // Caps are only as good as the spend that reaches the ledger, so a key
    // with caps fails closed while its buyer is not reporting spend.
    if (capped) {
      if (!await this._spendFeedReporting(res, sold)) return null
      // Caps count accepted video jobs; refuse rather than admit against commitments that could be lost.
      if (!this._options.accounting.videoCommitmentsReady()) {
        this._refuse(res, sold, 503, 'api_error', 'spend_tracking_unavailable', 'Spend limits cannot be applied right now: video jobs could not be stored. Try again shortly.')
        return null
      }
      // Read from the buyer now, not from the last poll: a buyer just replaced by an older one must not start the job.
      if (options.videoCreate && !await this._buyerSupports(VIDEO_BUDGET_CAPABILITY)) {
        sendError(res, 503, 'api_error', 'buyer_upgrade_required', 'Videos cannot be started on a key with spend limits until the Antseed buyer is updated: this buyer cannot check a video\'s price against the limit before it starts.')
        return null
      }
    }
    const admission = this._options.accounting.admit(key, context, { ...options, free: !needsBudgetAdmission })
    if (admission.ok) return { tag: admission.tag, remainingUsdc: admission.remainingUsdc }
    if (admission.breach === null) {
      if (admission.reason === 'video_pricing') {
        res.setHeader('retry-after', '5')
        this._refuse(res, sold, 429, 'rate_limit_error', 'video_pricing_in_progress', 'A video started on this spend limit is still being priced and holds the room it may cost. Retry in a few seconds.')
      } else {
        sendError(res, 503, 'api_error', 'spend_tracking_unavailable', 'Spend limits cannot be applied right now: video jobs could not be stored. Try again shortly.')
      }
      return null
    }
    this._log(`gateway spend limit reached: key=${key.id} level=${admission.breach.level ?? 'key'} period=${admission.breach.period}`)
    // To a client without an API key a 402 means to pay.
    if (sold) this._soldOut(res, 'a spend limit has too little left')
    else sendJson(res, 402, { error: spendLimitError(admission.breach) })
    this._options.alerts?.limitRefused(key, admission.breach)
    return null
  }

  /** Read from the buyer now, not from the last poll: a replacement buyer may predate `capability`. */
  private async _buyerSupports(capability: string): Promise<boolean> {
    if (!this._options.buyerHasCapability) return false
    try {
      await this._options.refreshSpendFeed()
    } catch {
      return false
    }
    return this._options.buyerHasCapability(capability)
  }

  /** Whether the buyer knows a seller now that it could send a chat completion for `model` to. */
  private async _buyerHasSeller(model: string, policy: RoutingPolicy): Promise<boolean> {
    const { buyerPort, controlSecret } = this._options
    const query = new URLSearchParams({ model, protocol: 'openai-chat-completions' })
    const response = await buyerFetch({ buyerPort, secret: controlSecret ?? '' }, `/_antseed/route-preview?${query}`, { policy })
    if (!response.ok) throw new Error(`the buyer answered a route preview with ${response.status}`)
    const { protocol, candidates } = await response.json() as { protocol?: string | null; candidates: Array<{ eligible: boolean }> }
    // An older buyer ignores the protocol: its candidates may only answer requests of other APIs.
    if (protocol !== query.get('protocol')) throw new Error('the buyer is too old to say who answers chat completions: update it')
    return candidates.some(({ eligible }) => eligible)
  }

  /** Binds one live keep-alive connection to a buyer advertising `capability`, tied to `res`'s lifecycle. */
  private async _bindCapableBuyerForResponse(res: http.ServerResponse, capability: string): Promise<http.Agent | null | 'client-closed'> {
    if (res.destroyed || res.writableEnded) return 'client-closed'
    if (!this._options.buyerHasCapability) return null
    const probeAbort = new AbortController()
    const onClientClose = (): void => {
      if (!res.writableFinished) probeAbort.abort()
    }
    res.once('close', onClientClose)
    let agent: http.Agent | null = null
    try {
      agent = await probeBuyerCapability({
        port: this._options.buyerPort,
        controlSecret: this._options.controlSecret,
        capability,
        signal: probeAbort.signal,
      })
    } finally {
      res.removeListener('close', onClientClose)
    }
    if (probeAbort.signal.aborted || res.destroyed || res.writableEnded) {
      agent?.destroy()
      return 'client-closed'
    }
    return agent
  }

  private _sendFreeOnlyUpgradeRequired(res: http.ServerResponse, sold: boolean): void {
    this._refuse(res, sold, 503, 'api_error', 'buyer_upgrade_required',
      'Free-only routing policies require an updated Antseed buyer that enforces free-only routing.')
  }

  /** Whether `key` created the video job, as remembered by its commitment or, for older jobs, the request log. */
  private _ownsVideoJob(key: ApiKeyRecord, job: string | undefined, jobId: string | undefined): boolean {
    if (!job || !jobId) return false
    const owner = this._options.accounting.videoJobOwner(job) ?? this._options.store.findVideoJobCreator(jobId)
    return owner === key.id
  }

  /**
   * Accounting for a video request once answered. An accepted create records
   * its job: the key that owns it and, for a key with caps, the price it keeps
   * counted until the buyer's charge for its delivery arrives. That price is
   * the buyer's (set only by the buyer), never more than the allowance the
   * create held; without a readable price the whole allowance stays held. A
   * retrieve the buyer marks as retiring the job (it failed, its seller no
   * longer has it, or the buyer has no record of it) releases the job: it can
   * never be delivered or charged. Nothing a seller sends can release it.
   */
  private _settleVideo(request: ForwardedRequest, outcome: { videoJobId: string | null; priceHeader: string; retired: boolean; delivered: boolean }): void {
    const video = request.video
    if (!video) return
    const accounting = this._options.accounting
    if (video.action === 'create') {
      if (!outcome.videoJobId) {
        accounting.videoNotAccepted(request.tag)
        return
      }
      const allowance = request.remainingUsdc
      const price = readVideoPrice(outcome.priceHeader)
      if (price === null && allowance !== null) {
        this._log(`gateway could not read the price of video job ${outcome.videoJobId}: it holds the whole ${formatUsdc(allowance)} its create was allowed until it is charged or retired`)
      }
      // A key without caps has no allowance: it records the buyer's price, so caps added later count the job.
      const amount = allowance === null ? price ?? 0 : Math.min(allowance, price ?? allowance)
      accounting.commitVideo(request.tag, videoJobKey(video.protocol, outcome.videoJobId), amount)
      return
    }
    if (!video.resourceId) return
    const job = videoJobKey(video.protocol, video.resourceId)
    if (outcome.retired) accounting.dropVideo(job)
    else if (outcome.delivered) accounting.videoDelivered(job)
  }

  /**
   * A seller's video job hold as `key` may see it: only the jobs it created.
   * When none of the listed jobs are the key's, it is told the gateway is held
   * back, with no job. Any other 409, and one that is not a JSON object (it
   * cannot carry a list), passes on unchanged; null for an empty body.
   */
  private _ownVideoJobHold(key: ApiKeyRecord, body: Buffer): Buffer | null {
    if (body.length === 0) return null
    const error = jsonObject(parseJsonBody(body, undefined)?.['error'])
    const code = error?.['code']
    if (!error || typeof code !== 'string' || !VIDEO_JOB_HOLD_CODE_SET.has(code)) return body
    const listed = error['jobs']
    const jobs = Array.isArray(listed)
      ? listed.flatMap((entry): Array<{ id: string; protocol: string }> => {
        const job = jsonObject(entry)
        const id = job?.['id']
        const protocol = job?.['protocol']
        if (typeof id !== 'string' || typeof protocol !== 'string' || id.length === 0 || id.length > 256) return []
        try {
          return this._ownsVideoJob(key, videoJobKey(protocol, id), id) ? [{ id, protocol }] : []
        } catch {
          return []
        }
      })
      : []
    const message = error['message']
    const answer = jobs.length > 0 && typeof message === 'string'
      ? { error: { code, message, jobs } }
      : { error: { code: 'video_jobs_held', message: VIDEO_JOBS_HELD_MESSAGE, jobs: [] } }
    return Buffer.from(JSON.stringify(answer))
  }

  /** The buyer's out-of-credits 402 rewritten for the key's workspace, or null to pass it on unchanged. */
  private async _workspaceOutOfCredits(key: ApiKeyRecord, body: Buffer): Promise<Buffer | null> {
    // Any other 402 (a seller's own, say) passes through without a store read or an address lookup.
    const parsed = parseBuyerOutOfCredits(body)
    if (!parsed) return null
    this._options.alerts?.outOfCredits(key)
    try {
      const workspace = this._options.store.getWorkspace(key.workspaceId)
      if (!workspace) return null
      // Name a transfer address only when the key pays from the workspace's wallet, and only as the
      // running buyer reports it: the address cached on the workspace is for display and can be stale
      // (a replaced identity, or one the buyer was handed in its environment). No live answer in time,
      // no address: the console instructions still apply.
      const walletAddress = key.buyerIdentity === workspace.buyerIdentity
        ? await this._liveIdentityAddress(key.buyerIdentity, OUT_OF_CREDITS_ADDRESS_TIMEOUT_MS)
        : null
      return renderWorkspaceOutOfCredits(parsed, { name: workspace.name, walletAddress })
    } catch (error) {
      this._log(`gateway could not read workspace ${key.workspaceId}: ${errorMessage(error)}`)
      return null
    }
  }

  /** The buyer's live address for an identity, or null when it fails or takes longer than `timeoutMs`. */
  private async _liveIdentityAddress(buyerIdentity: string, timeoutMs: number): Promise<string | null> {
    return withDeadlineFallback(() => this._options.identityAddress(buyerIdentity).catch(() => null), timeoutMs, null)
  }

  /**
   * Sends an admitted request to the buyer and streams the answer back.
   * Every path must finish the request (and so release or start expiring
   * its hold); an unexpected throw must not leak it.
   */
  private _forward(req: http.IncomingMessage, res: http.ServerResponse, request: ForwardedRequest): void {
    const { tag, key, method, startedAt, endUser, body } = request
    const buyerPort = this._options.buyerPort
    let finish: ((status: number, buyerRequestId: string | null, acceptanceStatus?: number) => void) | null = null
    let sentToBuyer = false
    try {
      this._log(`gateway request: key=${key.id} identity=${key.buyerIdentity} ${method} ${request.path} -> ${request.buyerPath}`)

      const observability = observabilitySettings(this._options.store)
      const requestContent = observability.logContent ? truncateContent(body) : null
      let responseChunks: Buffer[] = []
      // The start of a failed response, read whatever the content setting, for its error code and message.
      let errorChunks: Buffer[] = []
      let gatewayError: RequestError | null = null
      let sellerPeerId: string | null = null
      let servedModel: string | null = null
      let routeSelection: ServedSelection | null = null
      let router: RequestRouter | null = null
      let reportedLatency: number | null = null
      // Streamed answers: the buyer's time to the seller's first frame, and when that frame reached the gateway.
      let firstTokenMs: number | null = null
      let respondedAt = 0
      let servedFree = false
      // Video: the start of a create's answer (it names the job) and whether a retrieve delivered the file.
      let videoCreateChunks: Buffer[] | null = null
      let videoDelivered = false
      // A retrieve answered with the file; it is delivered (and charged) only once that stream ends.
      let videoStream = false
      // The buyer's price for an accepted create, and whether the buyer retired a retrieved job.
      let videoPriceHeader = ''
      let videoRetired = false
      // Token counts the response reports, kept on the request until (or if
      // the buyer never reports) its spend.
      let usageReader: ResponseUsageReader | null = null

      let clientClosed = false
      let upstreamInterrupted = false
      let finished = false
      // The answer, when it is kept for a retry of this request (see stream-resume.ts).
      let resumable: ResumableStream | null = null
      finish = (status: number, buyerRequestId: string | null, acceptanceStatus: number = status): void => {
        if (finished) return
        finished = true
        // A client that left (499) has used its payment if the buyer has its request.
        if (request.payment?.state === 'sent' && status >= 400 && status !== 499) request.payment.state = 'failed'
        const finishedAt = Date.now()
        const latencyMs = reportedLatency ?? finishedAt - startedAt
        const responseContent = observability.logContent ? truncateContent(Buffer.concat(responseChunks)) : null
        const store = this._options.store
        // Read from the answer itself: the job's accounting must not depend on the request log being writable.
        let videoJobId: string | null = null
        try {
          videoJobId = videoCreateChunks && request.video
            ? nativeVideoAcceptance(request.video.protocol, { requestId: tag, statusCode: acceptanceStatus, headers: {}, body: Buffer.concat(videoCreateChunks) })
            : null
        } catch (error) {
          this._log(`gateway could not read video acceptance for ${tag}: ${errorMessage(error)}`)
        }
        const usage = usageReader?.result() ?? null
        const tokensPerSecond = firstTokenMs !== null ? outputTokensPerSecond(usage?.outputTokens ?? 0, finishedAt - respondedAt) : null
        try {
          // First, and apart from the rest: the job ID is what lets its key retrieve it after a restart.
          // With its price: a restart that finds the create's reservation still stored recovers the job at that price.
          const videoPriceUsdc = videoJobId ? readVideoPrice(videoPriceHeader) : null
          store.recordRequestOutcome(tag, { sellerPeerId, latencyMs, firstTokenMs, tokensPerSecond, endUser, servedFree, videoJobId, videoPriceUsdc, videoDelivered, router, servedModel, routeSelection })
        } catch (error) {
          this._log(`gateway could not record request ${tag}: ${errorMessage(error)}`)
        }
        try {
          const error = status >= 400 ? gatewayError ?? parseErrorBody(Buffer.concat(errorChunks), status) : null
          // The outcome and its tokens in one commit.
          store.transaction(() => {
            store.finishRequest(tag, { status, buyerRequestId, error })
            if (usage) store.recordResponseUsage(tag, usage)
          })
          if (observability.logContent) store.recordRequestContent(tag, { requestBody: requestContent, responseBody: responseContent })
        } catch (error) {
          this._log(`gateway could not record request ${tag}: ${errorMessage(error)}`)
        }
        const accounting = this._options.accounting
        try {
          this._settleVideo(request, { videoJobId, priceHeader: videoPriceHeader, retired: videoRetired, delivered: videoDelivered })
        } catch (error) {
          this._log(`gateway could not account for video request ${tag}: ${errorMessage(error)}`)
        }
        // Only the retrieve that delivers a video is charged, and a job that still holds its price covers that
        // charge until it arrives: a create, a status poll or such a delivery holds nothing once answered.
        const job = request.video?.resourceId ? videoJobKey(request.video.protocol, request.video.resourceId) : null
        if (request.video && (!videoDelivered || (job !== null && accounting.videoJobHeldUsdc(job) > 0))) accounting.release(tag)
        else accounting.finish(tag)
        request.buyerAgent?.destroy()
        this._exporter.record({
          tag, method, path: request.requestPath, model: request.model, status, startedAt, finishedAt,
          keyId: key.id, workspaceId: key.workspaceId, memberId: key.ownerMemberId, endUser, sellerPeerId, latencyMs,
          ...(observability.logContent ? { requestBody: requestContent, responseBody: responseContent } : {}),
        })
      }

      // Without an API key a client is told less than the log, which has it under this tag.
      if (request.payment) res.setHeader('x-antseed-gateway-tag', tag)
      // Of a sold request only the body is checked, so its client's headers stay here.
      const clientHeaders = request.payment ? { 'content-type': 'application/json' } : req.headers
      const headers: http.OutgoingHttpHeaders = { ...forwardedHeaders(clientHeaders), ...request.policyHeaders }
      headers.host = `127.0.0.1:${buyerPort}`
      headers.connection = 'close'
      headers['content-length'] = String(body.length)
      headers['x-antseed-system-proxy-source'] = tunnelRequestSource(clientHeaders)
      headers[SPEND_ATTRIBUTION_HEADER] = tag
      // The buyer prices the video and refuses one that costs more than the key has left.
      if (request.video?.action === 'create' && request.remainingUsdc !== null) {
        headers[MAX_VIDEO_COST_HEADER] = String(Math.max(0, Math.floor(request.remainingUsdc)))
      }
      if (key.buyerIdentity !== DEFAULT_BUYER_IDENTITY) {
        headers[BUYER_IDENTITY_HEADER] = key.buyerIdentity
        // The buyer lets only its gateway pay from a non-default wallet.
        const controlSecret = this._options.controlSecret
        if (controlSecret) headers[GATEWAY_CONTROL_HEADER] = controlSecret
      }

      let upstream: http.ClientRequest
      let onUpstreamResponseError: ((detail?: string) => void) | null = null
      // Set while the request waits for a restarting buyer.
      let retryTimer: ReturnType<typeof setTimeout> | null = null
      let refusedSince: number | null = null
      const send = (): void => {
        retryTimer = null
        onUpstreamResponseError = null
        if (request.payment) request.payment.state = 'sent'
        upstream = http.request({
          hostname: '127.0.0.1',
          port: buyerPort,
          method,
          path: request.buyerPath,
          headers,
          ...(request.buyerAgent ? { agent: request.buyerAgent } : {}),
        }, (upstreamRes) => {
          const upstreamStatus = upstreamRes.statusCode ?? 502
          // A sold request is paid for: a 402 here is about the gateway's credits, not its client's.
          const status = request.payment && upstreamStatus === 402 ? 503 : upstreamStatus
          // A client can leave as soon as it has read the error.
          if (request.payment && status >= 400) request.payment.state = 'failed'
          const buyerRequestId = firstHeader(upstreamRes.headers['x-antseed-request-id']) || null
          sellerPeerId = firstHeader(upstreamRes.headers['x-antseed-peer-id']).slice(0, 200) || null
          servedModel = firstHeader(upstreamRes.headers['x-antseed-service']).slice(0, 200) || null
          router = routerHeaders(upstreamRes.headers)
          routeSelection = decodeServedSelection(upstreamRes.headers[ROUTE_SELECTION_HEADER])
          reportedLatency = latencyHeader(firstHeader(upstreamRes.headers['x-antseed-latency-ms']))
          firstTokenMs = status < 400 ? latencyHeader(firstHeader(upstreamRes.headers['x-antseed-first-token-ms'])) : null
          respondedAt = Date.now()
          const contentType = firstHeader(upstreamRes.headers['content-type']).toLowerCase()
          // Videos are priced per second, not per token: zero token prices do not make them
          // free. Other services are free at zero token prices unless the buyer says a unit
          // price applies (images, speech characters); a buyer too old to say so is trusted
          // for everything but speech, which only it can price. A priced model's response the
          // seller's free allowance covered is free too (video jobs excepted).
          const unitPriced = firstHeader(upstreamRes.headers[UNIT_PRICED_HEADER])
          const perUnit = unitPriced === '1' || (unitPriced !== '0' && request.requestPath === SPEECH_PATH)
          servedFree = !request.video
            && (coveredByFreeAllowance(upstreamRes.headers) || (!perUnit && freeSellerPricing(upstreamRes.headers)))
          if (request.video?.action === 'create' && status >= 200 && status < 300) {
            videoCreateChunks = collectPrefix(upstreamRes, MAX_ERROR_BODY_BYTES)
            videoPriceHeader = firstHeader(upstreamRes.headers[VIDEO_PRICE_HEADER])
          }
          videoStream = request.video?.action === 'retrieve' && status === 200 && contentType.startsWith('video/')
          videoRetired = request.video?.action === 'retrieve' && firstHeader(upstreamRes.headers[VIDEO_JOB_RETIRED_HEADER]) === '1'
          if (observability.logContent) responseChunks = collectPrefix(upstreamRes, MAX_LOGGED_CONTENT_BYTES)
          if (status >= 400) errorChunks = collectPrefix(upstreamRes, MAX_ERROR_BODY_BYTES)
          // A delivered video is an MP4 stream with no usage to read.
          else if (request.model !== null && !contentType.startsWith('video/') && !contentType.startsWith('audio/')) usageReader = readUsage(upstreamRes, (message) => this._log(message))
          const responseHeaders: http.OutgoingHttpHeaders = {}
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            // Which seller answered, and at what cost, is not the business of a client without an API key.
            if (request.payment && name.startsWith('x-antseed-')) continue
            if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) responseHeaders[name] = value
          }
          responseHeaders.connection = 'close'
          // The request log is keyed by this tag. The buyer's x-antseed-request-id is a different id.
          responseHeaders['x-antseed-gateway-tag'] = tag
          // A streamed answer is kept while it streams, so a client that drops can take it up again with a retry.
          if (request.resumeKey !== null && status === 200 && contentType.startsWith('text/event-stream') && !request.modelListPolicy) {
            resumable = this._options.streamResume?.start(request.resumeKey, tag, status, responseHeaders, upstreamRes, () => {
              // Nobody came back for it: cancel the generation and log it as a client that left.
              clientClosed = true
              closedByClient()
              upstream.destroy()
            }) ?? null
          }
          const abortUpstreamStream = (detail?: string): void => {
            if (finished || upstreamInterrupted || clientClosed || upstreamRes.complete) return
            upstreamInterrupted = true
            const message = detail
              ? `Upstream response stream interrupted: ${detail}`
              : 'Upstream response stream ended before completing'
            this._log(`gateway upstream stream interrupted: key=${key.id} tag=${tag} (${message})`)
            if (!gatewayError) {
              gatewayError = { code: 'upstream_stream_interrupted', message }
            }
            const recordedStatus = !res.headersSent ? 502 : (status >= 400 ? status : 502)
            finish!(recordedStatus, buyerRequestId, status)
            // The buyer's answer broke off: abort the client's transfer too, rather than leave it waiting.
            if (resumable) resumable.fail()
            else if (!res.headersSent) {
              if (!res.destroyed && !res.writableEnded) {
                if (request.payment) sendJson(res, 502, REQUEST_FAILED)
                else sendError(res, 502, 'api_error', 'upstream_stream_interrupted', message)
              }
            } else if (!res.destroyed && !res.writableEnded) {
              upstreamRes.unpipe(res)
              res.destroy()
            }
          }
          onUpstreamResponseError = abortUpstreamStream
          observeResponseInterruption(upstreamRes, abortUpstreamStream)
          // A client that dropped while its answer is kept is not finished yet: the answer is still being generated.
          res.once('close', () => { if (!resumable?.waitingForRetry) finish!(status, buyerRequestId) })
          const modelListPolicy = request.modelListPolicy
          if ((modelListPolicy || request.hideVideoModels) && status === 200) {
            const chunks: Buffer[] = []
            upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk))
            upstreamRes.once('end', () => {
              if (upstreamInterrupted) return
              const answer = filterModelAnswer(Buffer.concat(chunks), modelListPolicy, request.hideVideoModels)
              res.writeHead(answer.status, { ...responseHeaders, 'content-length': String(answer.body.length) })
              res.end(answer.body)
              finish!(answer.status, buyerRequestId)
            })
            return
          }
          if (request.payment) {
            const finishSold = (error: RequestError | null): void => {
              gatewayError = error
              finish!(error ? 502 : status, buyerRequestId, status)
            }
            const end = this._forwardSoldResponse(upstreamRes, res, { key, payment: request.payment, status, headers: responseHeaders, errorChunks, routeSelection, finish: finishSold })
            upstreamRes.once('end', () => { if (!upstreamInterrupted) end() })
            return
          }
          // The buyer's out-of-credits answer names the desktop app and the CLI; here the funds are the workspace's.
          // Only a small body can be that answer; a larger one streams through unchanged, with backpressure.
          if (status === 402 && contentType.startsWith('application/json')) {
            const chunks: Buffer[] = []
            let buffered = 0
            let passThrough = false
            const collect = (chunk: Buffer): void => {
              chunks.push(chunk)
              buffered += chunk.length
              if (buffered <= OUT_OF_CREDITS_REWRITE_MAX_BYTES) return
              passThrough = true
              upstreamRes.off('data', collect)
              res.writeHead(status, responseHeaders)
              res.write(Buffer.concat(chunks))
              upstreamRes.pipe(res)
            }
            upstreamRes.on('data', collect)
            upstreamRes.once('end', async () => {
              if (upstreamInterrupted) return
              if (passThrough) {
                finish!(status, buyerRequestId)
                return
              }
              const original = Buffer.concat(chunks)
              const answer = await this._workspaceOutOfCredits(key, original) ?? original
              delete responseHeaders['transfer-encoding']
              res.writeHead(status, { ...responseHeaders, 'content-length': String(answer.length) })
              res.end(answer)
              finish!(status, buyerRequestId)
            })
            return
          }
          // A seller holding back a video create lists the buyer's jobs that hold it back. The buyer is shared by
          // every key of its identity, so the key is shown only the jobs it created.
          if (status === 409 && request.video?.action === 'create' && contentType.startsWith('application/json')) {
            const chunks: Buffer[] = []
            let buffered = 0
            let passThrough = false
            const collect = (chunk: Buffer): void => {
              chunks.push(chunk)
              buffered += chunk.length
              if (buffered <= VIDEO_JOB_HOLD_MAX_BYTES) return
              // Too large to be a hold: nothing is forwarded rather than an unfiltered list.
              passThrough = true
              upstreamRes.off('data', collect)
              upstreamRes.resume()
            }
            upstreamRes.on('data', collect)
            upstreamRes.once('end', () => {
              if (upstreamInterrupted) return
              const answer = passThrough ? null : this._ownVideoJobHold(key, Buffer.concat(chunks))
              const body = answer ?? Buffer.from(JSON.stringify({ error: { code: 'video_jobs_held', message: VIDEO_JOBS_HELD_MESSAGE, jobs: [] } }))
              delete responseHeaders['transfer-encoding']
              res.writeHead(status, { ...responseHeaders, 'content-length': String(body.length) })
              res.end(body)
              finish!(status, buyerRequestId)
            })
            return
          }
          res.writeHead(status, responseHeaders)
          const finishCompleteStream = (): boolean => {
            const streamError = readStreamErrorTrailer(upstreamRes)
            if (streamError) {
              gatewayError = streamError
              finish!(status >= 400 ? status : 502, buyerRequestId, status)
              return true
            }
            // An interrupted download is not charged: the job stays committed until it is downloaded in full.
            videoDelivered = videoStream
            finish!(status, buyerRequestId)
            return false
          }
          if (resumable) {
            const kept = resumable
            kept.attach(res)
            upstreamRes.on('data', (chunk: Buffer) => kept.append(chunk))
            upstreamRes.once('end', () => {
              if (upstreamInterrupted) return
              const failed = finishCompleteStream()
              kept.end({ keepForRetry: !failed })
            })
            return
          }
          upstreamRes.once('end', () => {
            if (upstreamInterrupted) return
            finishCompleteStream()
          })
          upstreamRes.pipe(res)
        })

        upstream.on('error', (error) => {
          // Destroying the buyer request for a client that left fails it too; that is the client's cancel, not a buyer outage.
          if (clientClosed) {
            closedByClient()
            return
          }
          if (onUpstreamResponseError) {
            onUpstreamResponseError(error.message)
            return
          }
          // Refused: the buyer never saw the request and is restarting, so it is safe to send again.
          const refused = (error as NodeJS.ErrnoException).code === 'ECONNREFUSED'
          if (refused) {
            if (request.payment) request.payment.state = 'untried'
            if (refusedSince === null) {
              refusedSince = Date.now()
              this._log(`gateway holding request until the buyer is back: key=${key.id}`)
            }
            // A capped video create or a request bound to a verified buyer socket is not held across a
            // buyer restart: the replacement buyer may predate the required price-enforcement capability.
            if (!request.buyerAgent && !(request.video?.action === 'create' && request.remainingUsdc !== null) && this._holdForBuyer(refusedSince)) {
              retryTimer = setTimeout(send, BUYER_RETRY_INTERVAL_MS)
              return
            }
          }
          this._log(`gateway upstream error: ${error.message}`)
          gatewayError = { code: 'buyer_unavailable', message: 'Antseed buyer proxy is unavailable' }
          finish!(502, null)
          // Never accepted, so never signed for: no spend can follow.
          if (refused) this._options.accounting.release(tag)
          if (!res.headersSent) {
            if (request.payment) sendJson(res, 502, REQUEST_FAILED)
            else sendError(res, 502, 'api_error', 'buyer_unavailable', 'Antseed buyer proxy is unavailable')
          } else {
            res.destroy()
          }
        })
        upstream.end(body)
      }
      const closedByClient = (): void => {
        // stop() closes what is left after its drain; that is not the client's cancel.
        if (this._server === null) {
          this._log(`gateway stopped before the buyer answered: key=${key.id}`)
          gatewayError = { code: 'gateway_stopping', message: 'The gateway stopped before the buyer answered' }
          finish!(503, null)
          return
        }
        this._log(`gateway client closed before the buyer answered: key=${key.id}`)
        gatewayError = { code: 'client_closed_request', message: 'Client closed the request before the buyer answered' }
        finish!(499, null)
      }
      // A client that disconnects mid-stream should stop the paid request too, unless its answer is kept for its retry.
      res.once('close', () => {
        if (res.writableFinished || upstreamInterrupted) return
        if (resumable?.detach(res)) {
          this._log(`gateway client dropped a stream, kept for its retry: key=${key.id} tag=${tag}`)
          return
        }
        clientClosed = true
        if (retryTimer) {
          // Waiting for the buyer, which never saw this request.
          clearTimeout(retryTimer)
          retryTimer = null
          closedByClient()
          this._options.accounting.release(tag)
        } else {
          upstream.destroy()
        }
      })
      if (request.payment) this._options.x402Requests!.countTry(request.payment)
      sentToBuyer = true
      send()
    } catch (error) {
      this._log(`gateway error after admission: ${errorMessage(error)}`)
      request.buyerAgent?.destroy()
      if (finish) finish(500, null)
      else {
        try {
          this._options.store.finishRequest(tag, { status: 500, buyerRequestId: null, error: { code: 'internal_error', message: 'Gateway error' } })
        } catch {
          // Already logged above; the hold still goes.
        }
      }
      // A request the buyer never saw cannot be signed for: drop its hold now.
      if (!sentToBuyer) this._options.accounting.release(tag)
      if (!res.headersSent) sendError(res, 500, 'api_error', 'internal_error', 'Gateway error')
      else res.destroy()
    }
  }

  /**
   * Answers a sold request with the buyer's response. Its client must not take a part of an answer, or an error with
   * status 200, for what it paid for. So the gateway ends the answer itself, with the function that this returns, once
   * the response has ended.
   */
  private _forwardSoldResponse(response: http.IncomingMessage, res: http.ServerResponse, { key, payment, status, headers, errorChunks, routeSelection, finish }: {
    key: ApiKeyRecord
    payment: RequestPayment
    status: number
    headers: http.OutgoingHttpHeaders
    /** The body of an error, once the response has ended. */
    errorChunks: Buffer[]
    routeSelection: ServedSelection | null
    /** Records the outcome. */
    finish: (error: RequestError | null) => void
  }): () => void {
    if (status >= 400) {
      return () => {
        const body = Buffer.concat(errorChunks)
        if (parseBuyerOutOfCredits(body)) {
          this._options.alerts?.outOfCredits(key)
          // A client can make the first seller refuse its request, and the next request may still be served by that one.
          if (routeSelection?.attempt === 0) {
            this._outOfCreditsUntil.set(payment.model, Date.now() + OUT_OF_CREDITS_PAUSE_MS)
            payment.state = 'untried'
          }
        }
        finish(null)
        sendJson(res, status, soldRequestError(response, body))
      }
    }
    const contentType = firstHeader(response.headers['content-type']).toLowerCase()
    const events = contentType.startsWith('text/event-stream') ? new SseStreamTracker(contentType, isFailedAnswer) : null
    if (events) {
      delete headers['content-length']
      res.writeHead(status, headers)
    }
    // The answer, or the end of a streamed one, waits here until its payment is recorded as used.
    const rest: Buffer[] = []
    let bytes = 0
    response.on('data', (chunk: Buffer) => {
      events?.feed(chunk)
      // A client can leave as soon as it has read the error.
      if (events?.failed) payment.state = 'failed'
      if (!events || events.ending) {
        bytes += chunk.length
        if (bytes <= MAX_SOLD_ANSWER_BYTES) rest.push(chunk)
      } else if (!res.write(chunk)) {
        response.pause()
        res.once('drain', () => response.resume())
      }
    })
    return () => {
      const body = Buffer.concat(rest)
      const whole = bytes <= MAX_SOLD_ANSWER_BYTES && (events ? isWholeStream(events) : isWholeAnswer(body))
      const error = soldAnswerError(response, whole) ?? this._finishSale(payment, true)
      finish(error)
      if (!error) {
        if (!events) res.writeHead(status, { ...headers, 'content-length': String(body.length) })
        res.end(body)
      } else if (events) {
        // An SDK reads the event. To others, the transfer has failed.
        res.write(`\n\ndata: ${JSON.stringify(REQUEST_FAILED)}\n\n`, () => res.destroy())
      } else {
        sendJson(res, 502, REQUEST_FAILED)
      }
    }
  }

  /** Sells a chat completion to a client without an API key: once it is paid, it is served under the key of the sales. */
  private async _sell(req: http.IncomingMessage, res: http.ServerResponse, route: CanonicalRoute, sales: X402Requests): Promise<void> {
    const { keyId, maxInputBytes } = sales.config
    // Its connection can close after the answer to a request before it, and nobody pays for what cannot be answered.
    if (!res.socket) await once(res, 'socket')
    const authenticated = this._authenticate(res, `${req.method} ${req.url}`, this._options.store.getKey(keyId), true)
    if (!authenticated) return
    const { key, context } = authenticated
    const body = await readBody(req, maxInputBytes)
    if (!body) return sendBodyTooLarge(res, maxInputBytes)
    const quote = sales.quote(req.headers, parseJsonBody(body, req.headers['content-type']))
    if ('refused' in quote) return sendError(res, 400, 'invalid_request_error', 'request_not_sold', `Not sold without an API key: ${quote.refused}`)
    const policy = this._routingPolicy(res, route, key, context, null, quote.model, { sold: true })
    if (!policy.allowed) return
    let payment: RequestPayment | null = null
    try {
      payment = await this._takePayment(req, res, sales, quote, key, context, policy.policy)
      // Settling can take minutes, so the key, its owner and its workspace are read again.
      if (payment) await this._serve(req, res, route, this._options.store.getKey(keyId), payment)
    } finally {
      // Nothing can be charged for a request that the buyer did not get.
      if (!payment || payment.state === 'untried') this._options.accounting.release(quote.tag)
    }
  }

  /**
   * The settled x402 payment of a sold request. Null when the client was answered instead: 402 asks for
   * another payment, 503 means that this one cannot be taken now, or that its outcome is not known.
   */
  private async _takePayment(req: http.IncomingMessage, res: http.ServerResponse, sales: X402Requests, quote: Quote, key: ApiKeyRecord, context: KeyContext, policy: RoutingPolicy): Promise<RequestPayment | null> {
    const freeOnly = isFreeOnlyPolicy(policy)
    const signature = firstHeader(req.headers[PAYMENT_SIGNATURE_HEADER])
    // An SDK that tries again by itself would pay again: x402 libraries sign a new payment for every call.
    if (signature) res.setHeader('x-should-retry', 'false')
    try {
      const payment = sales.payment(quote, signature)
      const refuse = async (reason: string): Promise<null> => {
        if (signature) this._log(`gateway refused an x402 payment: model=${quote.model} reason=${reason}`)
        sendPaymentRequired(req, res, CHAT_COMPLETIONS_PATH, `One ${quote.model} request`, await sales.requirements(quote), reason)
        return null
      }
      const refusal = await sales.check(payment)
      if (refusal !== null) return await refuse(refusal)
      // Nobody pays while the buyer is away, or cannot serve the request.
      if (!await this._spendFeedReporting(res, true)) return null
      if (freeOnly && !await this._buyerSupports(FREE_ONLY_ROUTING_CAPABILITY)) {
        this._sendFreeOnlyUpgradeRequired(res, true)
        return null
      }
      if (Date.now() < (this._outOfCreditsUntil.get(quote.model) ?? 0)) return this._soldOut(res, 'the buyer is out of credits')
      // Held before it is paid, or another request could take its room meanwhile, and its client would pay for nothing.
      // It takes a checked payment to get here, and one payer can hold the room of four requests.
      if (!await this._admit(res, !freeOnly, key, context, { payment })) return null
      if (this._options.accounting.unansweredBefore(payment) >= MAX_UNANSWERED_PER_PAYER) return this._soldOut(res, `${payment.payer} has ${MAX_UNANSWERED_PER_PAYER} other requests without an answer`)
      if (!await this._buyerHasSeller(quote.model, policy)) return this._soldOut(res, `the buyer knows no seller for ${quote.model} that the key allows`)
      // A client that has left by now does not pay.
      if (res.destroyed) return null
      const settlement = await sales.settle(payment)
      res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeaderJson(settlement))
      if (!settlement.success) return await refuse(settlement.errorReason ?? 'unexpected_settle_error')
      this._log(`gateway sold a request: tag=${payment.tag} model=${payment.model} payer=${settlement.payer} tx=${settlement.transaction}`)
      if (res.destroyed) {
        this._finishSale(payment, false)
        return null
      }
      res.once('close', () => {
        // A client that leaves once the buyer has its request has used its payment: a seller may have been paid.
        // When the request failed or this gateway stopped first, the payment buys another try, if it has one left.
        this._finishSale(payment, payment.state === 'sent' && this._server !== null)
      })
      return payment
    } catch (error) {
      this._log(`gateway x402 payment: ${errorMessage(error)}`)
      sendError(res, 503, 'api_error', 'payment_unavailable', 'The payment could not be settled now, or its outcome is not known. Send the request again, with the same PAYMENT-SIGNATURE if you sent one. Sign another payment only if this one has not left your wallet.')
      return null
    }
  }

  /**
   * Records whether a payment is used: before its client gets the end of an answer, or else when the client is gone.
   * Until then no other request can use it. Returns what went wrong, if anything.
   */
  private _finishSale(payment: RequestPayment, answered: boolean): RequestError | null {
    try {
      this._options.x402Requests!.finish(payment, answered)
      return null
    } catch (error) {
      const message = `could not record the payment: ${errorMessage(error)}`
      this._log(`gateway ${message}: tag=${payment.tag}`)
      return { code: 'payment_not_recorded', message }
    }
  }

  /**
   * x402 top-up: the key holder pays USDC straight to the key's buyer wallet.
   * The buyer's deposit watcher then sweeps it into that identity's credits.
   * Without a PAYMENT-SIGNATURE the answer is the 402 an x402 client pays.
   */
  private async _topup(req: http.IncomingMessage, res: http.ServerResponse, key: ApiKeyRecord): Promise<void> {
    const topup = this._options.topup
    if (!topup) {
      sendError(res, 501, 'invalid_request_error', 'topup_unavailable', 'This gateway does not accept top-ups')
      return
    }
    if (key.buyerIdentity === DEFAULT_BUYER_IDENTITY) {
      sendError(res, 403, 'invalid_request_error', 'topup_not_available', 'This key is paid from the operator\'s wallet and cannot be topped up')
      return
    }
    if (!key.topupEnabled) {
      sendError(res, 403, 'invalid_request_error', 'topup_not_allowed', 'Top-ups are not enabled for this API key')
      return
    }
    const payTo = await this._options.identityAddress(key.buyerIdentity).catch(() => null)
    if (!payTo) {
      sendError(res, 503, 'api_error', 'buyer_wallet_unknown', 'The wallet behind this API key is not available')
      return
    }

    const raw = await readBody(req)
    if (!raw) return sendBodyTooLarge(res)
    let amountUsdc: number
    try {
      const body = JSON.parse(raw.toString('utf8') || '{}') as { amount_usd?: unknown }
      amountUsdc = parseUsdToUsdc(String(body.amount_usd ?? ''))
    } catch {
      sendError(res, 400, 'invalid_request_error', 'invalid_amount', 'Send {"amount_usd": "<USD amount>"}')
      return
    }
    if (amountUsdc < topup.minUsdc || amountUsdc > topup.maxUsdc) {
      sendError(res, 400, 'invalid_request_error', 'invalid_amount',
        `Top-ups must be between ${formatUsdc(topup.minUsdc)} and ${formatUsdc(topup.maxUsdc)}`)
      return
    }

    const asset = await topup.asset()
    const requirements = buildPaymentRequirements(asset, payTo, amountUsdc)
    const paymentRequired = (error: string): void =>
      sendPaymentRequired(req, res, TOPUP_PATH, `Add ${formatUsdc(amountUsdc)} of credits to API key ${key.id}`, requirements, error)

    const signature = firstHeader(req.headers[PAYMENT_SIGNATURE_HEADER])
    if (!signature) {
      paymentRequired('PAYMENT-SIGNATURE header is required')
      return
    }
    const payment = decodeHeaderJson<PaymentPayload>(signature)
    if (!payment) {
      sendError(res, 400, 'invalid_request_error', 'invalid_payload', 'PAYMENT-SIGNATURE is not base64-encoded JSON')
      return
    }
    let localError: string | null
    try {
      localError = await checkPaymentPayload(payment, requirements, asset, Math.floor(Date.now() / 1000), topup.checkContractSignature)
    } catch (error) {
      this._log(`gateway top-up: smart-account signature check failed: key=${key.id}: ${errorMessage(error)}`)
      localError = 'unexpected_verify_error'
    }
    if (localError) {
      paymentRequired(localError)
      return
    }
    const settled = await this._settleTopup(topup, payment, requirements)
    if (!settled.success) {
      this._log(`gateway top-up failed: key=${key.id} reason=${settled.errorReason ?? 'unknown'}`)
      res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeaderJson(settled))
      paymentRequired(settled.errorReason ?? 'unexpected_settle_error')
      return
    }

    const authorization = payment.payload.authorization
    // The USDC has already moved; a failed bookkeeping write must not turn
    // the settled payment into an error the client would retry.
    try {
      this._options.store.recordLedgerEntry({
        kind: 'credit',
        keyId: key.id,
        buyerIdentity: key.buyerIdentity,
        amountUsdc,
        externalRef: `x402:${requirements.network}:${authorization.nonce.toLowerCase()}`,
        note: `x402 top-up from ${settled.payer || authorization.from}, tx ${settled.transaction}`,
        createdAt: Date.now(),
      })
    } catch (error) {
      this._log(`gateway top-up settled but NOT recorded in the ledger: key=${key.id} amount=${formatUsdc(amountUsdc)} tx=${settled.transaction}: ${errorMessage(error)}`)
    }
    this._log(`gateway top-up: key=${key.id} identity=${key.buyerIdentity} amount=${formatUsdc(amountUsdc)} tx=${settled.transaction}`)
    res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeaderJson(settled))
    sendJson(res, 200, {
      data: {
        topped_up_usd: usdcToDecimalString(amountUsdc),
        buyer_address: requirements.payTo,
        transaction: settled.transaction,
        network: settled.network,
        payer: settled.payer || authorization.from,
        // The buyer sweeps the wallet into its deposits on its next check.
        credits_available: 'within about a minute',
      },
    })
  }

  private async _settleTopup(topup: GatewayTopupOptions, payment: PaymentPayload, requirements: PaymentRequirements) {
    const failure = (errorReason: string) => ({
      success: false, errorReason, transaction: '', network: requirements.network, payer: payment.payload.authorization.from,
    })
    try {
      const verified = await topup.facilitator.verify(payment, requirements)
      if (!verified.isValid) return failure(verified.invalidReason ?? 'unexpected_verify_error')
      return await topup.facilitator.settle(payment, requirements)
    } catch (error) {
      this._log(`gateway facilitator error: ${errorMessage(error)}`)
      return failure('unexpected_settle_error')
    }
  }

  /** `GET /v1/key/rewards`: the paying wallet's buyer rewards; null when they can't be read. */
  private async _keyRewards(key: ApiKeyRecord) {
    const address = await this._options.identityAddress(key.buyerIdentity).catch(() => null)
    if (!address || !this._options.walletRewards) return null
    const rewards = await this._options.walletRewards(address).catch(() => null)
    if (!rewards) return null
    return {
      available: rewards.available,
      address,
      pending_ants: rewards.pendingAnts,
      current_epoch: rewards.currentEpoch,
      transfers_enabled: rewards.transfersEnabled,
    }
  }

  /**
   * `GET /v1/key/savings`: this key's requests at retail prices vs what it
   * paid, over the models with a retail price. Null when prices can't be read
   * or nothing matched.
   */
  private async _keySavings(key: ApiKeyRecord) {
    const prices = this._options.retailPrices ? await this._options.retailPrices().catch(() => null) : null
    if (!prices) return null
    return savingsJson(keySavings(this._options.store.usageByModel(key.id), prices))
  }

  private async _keyInfo(key: ApiKeyRecord, fresh = false) {
    const spent = this._options.store.spendByPeriod({ keyId: key.id })
    const usage = this._options.store.usageStats(key.id)
    const [buyerAddress, balance] = await Promise.all([
      this._options.identityAddress(key.buyerIdentity).catch(() => null),
      this._options.identityBalance?.(key.buyerIdentity, { fresh }).catch(() => null) ?? Promise.resolve(null),
    ])
    const held = this._options.accounting.heldBreakdown(key.id)
    // The caps admission enforces: the lower of the admins' and the owner's.
    const caps = effectiveKeyLimits(key)
    const limits = Object.fromEntries(BUDGET_PERIODS.map((period) => {
      const limit = caps[period]
      return [period, {
        limit_usd: optionalUsdcToDecimalString(limit),
        spent_usd: usdcToDecimalString(spent[period]),
        remaining_usd: optionalUsdcToDecimalString(limit === null ? null : Math.max(0, limit - spent[period])),
      }]
    }))
    return {
      id: key.id,
      label: key.label,
      created_at: new Date(key.createdAt).toISOString(),
      expires_at: key.expiresAt === null ? null : new Date(key.expiresAt).toISOString(),
      // Whether POST /v1/key/topup accepts payments for this key.
      topup_enabled: key.topupEnabled && key.buyerIdentity !== DEFAULT_BUYER_IDENTITY && Boolean(this._options.topup),
      // The wallet that pays sellers for this key's requests.
      buyer_address: buyerAddress,
      // Its deposits (public on-chain for that address), so an app on this key
      // can show the balance it spends from. Null when the buyer can't say.
      balance: balance
        ? {
            available_usd: balance.available,
            reserved_usd: balance.reserved,
            pending_usd: balance.pending,
            wallet_usd: balance.wallet,
            credit_limit_usd: balance.creditLimit,
            operator: balance.operator,
            stale: balance.stale,
          }
        : null,
      usage: {
        requests: usage.requests,
        spent_usd: usdcToDecimalString(usage.spentUsdc),
        topped_up_usd: usdcToDecimalString(usage.creditedUsdc),
        input_tokens: usage.inputTokens,
        cached_input_tokens: usage.cachedInputTokens,
        output_tokens: usage.outputTokens,
      },
      limits,
      // What counts against the caps on top of spend: requests in flight, and videos not yet charged.
      held: {
        held_usd: usdcToDecimalString(held.requestsUsdc + held.videoUsdc),
        requests_usd: usdcToDecimalString(held.requestsUsdc),
        video_usd: usdcToDecimalString(held.videoUsdc),
      },
    }
  }
}

/** The buyer's price for an accepted video create (`x-antseed-video-price-usdc`), or null when missing or unreadable. */
function readVideoPrice(header: string): number | null {
  return /^\d{1,15}$/.test(header) ? Number(header) : null
}

/**
 * 402 is the status a client-facing payment flow will answer with, so a key
 * that hits its cap already gets the shape a top-up offer can extend.
 */
export function spendLimitError(breach: LimitBreach) {
  const label = breach.period === 'total' ? 'lifetime' : breach.period
  const level = breach.level ?? 'key'
  const remaining = Math.max(0, breach.limitUsdc - breach.spentUsdc)
  return {
    type: 'insufficient_quota',
    code: 'spend_limit_reached',
    message: spendLimitMessage(budgetHolder(level), label, breach, remaining),
    limit: {
      level,
      period: breach.period,
      limit_usd: usdcToDecimalString(breach.limitUsdc),
      spent_usd: usdcToDecimalString(breach.spentUsdc),
      remaining_usd: usdcToDecimalString(remaining),
      held_usd: usdcToDecimalString(breach.heldUsdc),
      // What the hold is: requests in flight, and video jobs (creates being priced, accepted jobs not yet charged).
      ...(breach.heldRequestsUsdc !== undefined ? { held_requests_usd: usdcToDecimalString(breach.heldRequestsUsdc) } : {}),
      ...(breach.heldVideoUsdc !== undefined ? { held_video_usd: usdcToDecimalString(breach.heldVideoUsdc) } : {}),
      resets_at: breach.resetsAt === null ? null : new Date(breach.resetsAt).toISOString(),
    },
  }
}

/**
 * A limit is also refused before it is spent: requests still running (or not yet charged) hold up to
 * the per-request maximum each, so a small cap can be full while little is spent. Say so, with what is left.
 */
function spendLimitMessage(holder: string, label: string, breach: LimitBreach, remaining: number): string {
  const limit = formatUsdc(breach.limitUsdc)
  if (remaining === 0) return `${holder} reached its ${label} spend limit of ${limit}.`
  const held = breach.heldUsdc > 0
    ? `, and requests still running or not yet charged may use up to ${formatUsdc(breach.heldUsdc)} of it${heldParts(breach)}`
    : ''
  return `${holder} has ${formatUsdc(remaining)} left of its ${label} spend limit of ${limit} (${formatUsdc(breach.spentUsdc)} spent)${held}. `
    + 'The next request could cost more than what is left, so it was not sent. Try again once running requests are charged, or raise the limit.'
}

/** ` (… for requests in flight, … for video jobs not yet charged)`, naming only the parts that hold something. */
function heldParts(breach: LimitBreach): string {
  const parts: string[] = []
  if (breach.heldRequestsUsdc) parts.push(`${formatUsdc(breach.heldRequestsUsdc)} for requests in flight`)
  if (breach.heldVideoUsdc) parts.push(`${formatUsdc(breach.heldVideoUsdc)} for video jobs not yet charged`)
  return parts.length > 0 ? ` (${parts.join(', ')})` : ''
}

function budgetHolder(level: NonNullable<LimitBreach['level']>): string {
  if (level === 'key') return 'This API key'
  if (level === 'member') return 'The member who owns this API key'
  return 'This API key\'s workspace'
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function sendError(res: http.ServerResponse, status: number, type: string, code: string, message: string): void {
  sendJson(res, status, { error: { message, type, code } })
}

/** Asks for an x402 payment for `path`. */
function sendPaymentRequired(req: http.IncomingMessage, res: http.ServerResponse, path: string, description: string, requirements: PaymentRequirements, error: string): void {
  const proto = firstHeader(req.headers['x-forwarded-proto']) || 'http'
  const resource = { url: `${proto}://${req.headers.host ?? 'localhost'}${path}`, description, mimeType: 'application/json' }
  const body: PaymentRequired = { x402Version: X402_VERSION, error, resource, accepts: [requirements] }
  res.setHeader(PAYMENT_REQUIRED_HEADER, encodeHeaderJson(body))
  sendJson(res, 402, body)
}

function sendUnauthorized(res: http.ServerResponse, code: string, message: string): void {
  res.setHeader('www-authenticate', 'Bearer')
  sendError(res, 401, 'authentication_error', code, message)
}

/** The request body, or null once it exceeds `maxBytes` (the rest is drained, not kept). */
async function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer | null> {
  if (Number(req.headers['content-length']) > maxBytes) {
    req.resume()
    return null
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= maxBytes) chunks.push(chunk as Buffer)
  }
  return size > maxBytes ? null : Buffer.concat(chunks)
}

function sendBodyTooLarge(res: http.ServerResponse, maxBytes?: number): void {
  const limit = maxBytes ? `${maxBytes} bytes without an API key` : `${MAX_BODY_BYTES / 1024 / 1024} MiB`
  sendError(res, 413, 'invalid_request_error', 'request_too_large', `Request bodies are limited to ${limit}`)
}

/** A JSON object body, or null (empty, not JSON, not an object). */
function parseJsonBody(body: Buffer, contentType: string | undefined): Record<string, unknown> | null {
  if (body.length === 0) return null
  if (contentType && !contentType.includes('json')) return null
  try {
    return jsonObject(JSON.parse(body.toString('utf8')))
  } catch {
    return null
  }
}

/** What a gateway key holder is told when the workspace wallet cannot pay a seller. */
export function workspaceOutOfCreditsMessage(workspace: { name: string; walletAddress: string | null }): string {
  const send = workspace.walletAddress ? `, or send USDC on Base to the workspace wallet ${workspace.walletAddress}` : ''
  return `This API key's workspace (${workspace.name}) is out of Antseed credits for this request. `
    + `A workspace admin can add funds in the gateway console under Wallet & Funding${send}, then retry. `
    + 'Free sellers need no funds: pin one as <peerId>@<model>.'
}

/** The buyer's out-of-credits 402, parsed: its JSON root, the error object and which API format it is in. */
type BuyerOutOfCredits = { root: Record<string, unknown>; error: Record<string, unknown>; anthropic: boolean }

/** Parses `body` as the buyer's 402 for a wallet with too few credits; null for any other body. */
function parseBuyerOutOfCredits(body: Buffer): BuyerOutOfCredits | null {
  const root = parseJsonBody(body, undefined)
  const error = jsonObject(root?.['error'])
  const message = typeof error?.['message'] === 'string' ? error['message'] : null
  if (!root || !error || message === null) return null
  // OpenAI format: code antseed_buyer_fault, param insufficient_deposits.
  // Anthropic format: type antseed_buyer_fault, the reason in brackets at the end of the message.
  const openAi = error['code'] === ANTSEED_BUYER_FAULT_ERROR_CODE && error['param'] === 'insufficient_deposits'
  const anthropic = error['type'] === ANTSEED_BUYER_FAULT_ERROR_CODE && message.endsWith('(insufficient_deposits)')
  if (!openAi && !anthropic) return null
  return { root, error, anthropic }
}

/**
 * The parsed out-of-credits 402 with its message pointed at the workspace's funding instead of the
 * desktop app and the CLI. Only the message changes: the status, type, code and param stay as the
 * buyer sent them.
 */
function renderWorkspaceOutOfCredits(parsed: BuyerOutOfCredits, workspace: { name: string; walletAddress: string | null }): Buffer {
  const text = workspaceOutOfCreditsMessage(workspace)
  parsed.error['message'] = parsed.anthropic ? `${text} (insufficient_deposits)` : text
  return Buffer.from(JSON.stringify(parsed.root))
}

/** The buyer's out-of-credits 402 rewritten for the workspace (see renderWorkspaceOutOfCredits). Null for any other body. */
export function workspaceOutOfCreditsBody(body: Buffer, workspace: { name: string; walletAddress: string | null }): Buffer | null {
  const parsed = parseBuyerOutOfCredits(body)
  return parsed ? renderWorkspaceOutOfCredits(parsed, workspace) : null
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * Error code and message of a failed response: the OpenAI/Anthropic envelope
 * (`{ error: { code | type, message } }`, `{ error: "…" }`), a top-level
 * `{ code, message }`, or the start of a non-JSON body.
 */
export function parseErrorBody(body: Buffer, status: number): RequestError {
  const text = body.subarray(0, MAX_ERROR_BODY_BYTES).toString('utf8').trim()
  const fallback = `http_${status}`
  const clip = (value: string | null): string | null => value ? value.slice(0, MAX_ERROR_MESSAGE_CHARS) : null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { code: fallback, message: clip(text.replace(/\s+/g, ' ')) }
  }
  const pick = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null
  const root = jsonObject(parsed) ?? {}
  const envelope = root['error']
  if (typeof envelope === 'string') return { code: pick(root['code']) ?? fallback, message: clip(envelope) }
  const inner = jsonObject(envelope) ?? root
  return {
    code: (pick(inner['code']) ?? pick(inner['type']) ?? fallback).slice(0, 100),
    message: clip(pick(inner['message']) ?? pick(root['message']) ?? pick(root['detail'])),
  }
}

/** Keeps the first `maxBytes` (or so) of a stream as it flows past. */
function collectPrefix(stream: http.IncomingMessage, maxBytes: number): Buffer[] {
  const chunks: Buffer[] = []
  let bytes = 0
  stream.on('data', (chunk: Buffer) => {
    if (bytes >= maxBytes) return
    chunks.push(chunk)
    bytes += chunk.length
  })
  return chunks
}

/**
 * What the client of a failed sold request is told. It can change what a seller says is wrong with the request. Which
 * seller failed, or what the gateway pays at most, is for the log.
 */
function soldRequestError(response: http.IncomingMessage, body: Buffer): object {
  const status = response.statusCode ?? 502
  if (status === 402) return SOLD_OUT
  if (![400, 413, 422].includes(status) || response.headers[ANTSEED_FAULT_ATTRIBUTION_HEADER] !== 'peer') return REQUEST_FAILED
  const { code, message } = parseErrorBody(body, status)
  // The buyer words some errors anew, for whoever picks its sellers.
  const original = jsonObject(parseJsonBody(body, undefined)?.['error'])?.['peer_message']
  const reason = typeof original === 'string' ? original.slice(0, MAX_ERROR_MESSAGE_CHARS) : message
  return reason ? { error: { message: reason, type: 'invalid_request_error', code } } : REQUEST_FAILED
}

/** What is wrong with the answer to a sold request, if anything: a stream that the buyer did not translate has no error trailer. */
function soldAnswerError(response: http.IncomingMessage, whole: boolean): RequestError | null {
  return readStreamErrorTrailer(response) ?? (whole ? null : { code: 'upstream_stream_interrupted', message: 'The seller sent no whole answer' })
}

/** An empty answer is whole, here and below: a seller was paid for it, and any prompt can ask for one. */
function isWholeStream(events: SseStreamTracker): boolean {
  const { hasError, streamState, hasAnswer, finishReason } = events.finish()
  // If it does not say why it ended, it has to hold an answer: it could be an error in a format that is not known.
  return !hasError && (finishReason === 'unknown' ? streamState === 'answered' && hasAnswer : streamState !== 'unfinished')
}

/** A provider can fail with status 200. */
function isWholeAnswer(body: Buffer): boolean {
  const answer = parseJsonBody(body, undefined)
  return answer !== null && choicesOf(answer).length > 0 && !isFailedAnswer(answer)
}

function choicesOf(answer: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(answer['choices']) ? answer['choices'].map(jsonObject).filter((choice) => choice !== null) : []
}

/** Whether a chat answer, or an event of a streamed one, reports a failure, in any of the ways that providers have for it. */
function isFailedAnswer(answer: Record<string, unknown>): boolean {
  return isStreamError(answer) || Boolean(answer['error']) || answer['object'] === 'error'
    || choicesOf(answer).some((choice) => choice['error'] || choice['finish_reason'] === 'error')
}

/** Feeds a successful model response to a usage reader as it streams; a reader error only stops reading. */
function readUsage(stream: http.IncomingMessage, log: (message: string) => void): ResponseUsageReader {
  const reader = new ResponseUsageReader(firstHeader(stream.headers['content-type']))
  const onData = (chunk: Buffer): void => {
    try {
      reader.push(chunk)
    } catch (error) {
      stream.off('data', onData)
      log(`gateway could not read response usage: ${errorMessage(error)}`)
    }
  }
  stream.on('data', onData)
  return reader
}

/** The buyer's own latency measurement, when it sent a usable one. */
/**
 * Whether the seller's advertised prices (the buyer's pricing headers) are
 * all zero: a free seller, for which the buyer never reports spend. Unknown
 * input or output prices are not free.
 */
function freeSellerPricing(headers: http.IncomingHttpHeaders): boolean {
  const price = (name: string): number | null => {
    const value = firstHeader(headers[name])
    const amount = Number(value)
    return value && Number.isFinite(amount) ? amount : null
  }
  const cached = price('x-antseed-cached-input-usd-per-million')
  return price('x-antseed-input-usd-per-million') === 0 && price('x-antseed-output-usd-per-million') === 0 && (cached === null || cached === 0)
}

/** Answers with fewer output tokens say little about generation speed (the buyer ranks by the same rule). */
const MIN_SPEED_OUTPUT_TOKENS = 20

function outputTokensPerSecond(outputTokens: number, streamMs: number): number | null {
  return outputTokens >= MIN_SPEED_OUTPUT_TOKENS && streamMs > 0 ? Math.round((outputTokens / (streamMs / 1000)) * 10) / 10 : null
}

/** The routing service that ranked a request, from the buyer's router headers; null when none did. */
function routerHeaders(headers: http.IncomingHttpHeaders): RequestRouter | null {
  const peerId = firstHeader(headers[ROUTER_PEER_ID_HEADER]).trim().toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(peerId)) return null
  const rank = Number(firstHeader(headers[ROUTER_RANK_HEADER]))
  return {
    peerId,
    service: firstHeader(headers[ROUTER_SERVICE_HEADER]).slice(0, 200) || null,
    rank: Number.isSafeInteger(rank) && rank > 0 ? rank : null,
  }
}

function latencyHeader(value: string): number | null {
  const latency = Number(value)
  return value && Number.isFinite(latency) && latency >= 0 ? Math.floor(latency) : null
}

/**
 * Client headers never forwarded: the gateway sets its own `host` and
 * `content-length`, and the key (never the client) decides who pays, how
 * spend is tagged and which sellers may serve.
 */
const STRIPPED_HEADERS = new Set([
  'host',
  'content-length',
  SPEND_ATTRIBUTION_HEADER,
  BUYER_IDENTITY_HEADER,
  MAX_VIDEO_COST_HEADER,
  ROUTING_POLICY_HEADER,
  EXCLUDE_VIDEO_MODELS_HEADER,
  GATEWAY_CONTROL_HEADER,
  GATEWAY_INTERNAL_KEY_HEADER,
  END_USER_HEADER,
  ANTSEED_REQUIRE_TEE_HEADER,
  ANTSEED_SPENDING_AUTH_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  // Proxy-internal hooks for the local verifier; a key holder must not choose them.
  'x-antseed-request-id',
  'x-antseed-capture-response-auth-preimages',
])

/** Client headers passed on to the buyer, minus everything the key (not the client) decides. */
function forwardedHeaders(incoming: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(incoming)) {
    const normalized = name.toLowerCase()
    // The client's key authenticated it to this gateway; its other
    // credentials are never needed downstream (see credential-headers.ts).
    if (isClientCredentialHeader(normalized) || STRIPPED_HEADERS.has(normalized)) continue
    if (normalized.startsWith('x-forwarded-') || HOP_BY_HOP.has(normalized)) continue
    // The key, not the client's page, decides access; the buyer refuses
    // requests that look like they came from a web page.
    if (isBrowserContextHeader(normalized)) continue
    headers[name] = value
  }
  return headers
}

/**
 * What decides which seller generates a request and how, besides its body: the
 * effective routing policy sent to the buyer, and the forwarded headers that
 * pick a seller or shape the answer (`x-antseed-*`, such as a pinned peer or a
 * TEE requirement, and `anthropic-*`). A retry only takes over a dropped stream
 * generated under the same ones. Headers a client changes between attempts
 * (ids, retry counts) are not among them.
 */
function generationRequirements(incoming: http.IncomingHttpHeaders, policyHeaders: Record<string, string>): string[] {
  const requirements: string[] = []
  const policy = policyHeaders[ROUTING_POLICY_HEADER]
  if (policy) requirements.push(`policy:${policy}`)
  for (const [name, value] of Object.entries(forwardedHeaders(incoming))) {
    const normalized = name.toLowerCase()
    if (value === undefined || (!normalized.startsWith('x-antseed-') && !normalized.startsWith('anthropic-'))) continue
    requirements.push(`${normalized}:${Array.isArray(value) ? value.join(',') : String(value)}`)
  }
  return requirements
}

function truncateContent(body: Buffer): string {
  return body.subarray(0, MAX_LOGGED_CONTENT_BYTES).toString('utf8')
}

/** Whether a policy says anything the buyer must apply (the gateway enforces `allowedModels` itself). */
function restrictsSellers(policy: RoutingPolicy): boolean {
  return Object.keys(policy).some((field) => field !== 'allowedModels' && field !== 'sort' && field !== 'preferFreePeers')
}

function tunnelRequestSource(headers: http.IncomingHttpHeaders): string {
  const originator = normalizeSource(firstHeader(headers.originator))
  if (originator) return originator.startsWith('cursor') ? 'cursor' : originator

  if (Object.keys(headers).some((name) => name.toLowerCase().startsWith('x-cursor-'))) {
    return 'cursor'
  }

  const userAgent = firstHeader(headers['user-agent']).trim()
  const product = normalizeSource(userAgent.split(/[/\s]/, 1)[0] ?? '')
  return product.startsWith('cursor') ? 'cursor' : 'public-tunnel'
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

function normalizeSource(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}

function modelEntryAllowed(
  entry: { id?: unknown; aliases?: unknown; type?: unknown } | null | undefined,
  policy: RoutingPolicy | null,
  hideVideoModels = false,
): boolean {
  if (hideVideoModels && entry?.type === 'video') return false
  if (!policy) return true
  const names = [entry?.id, ...(Array.isArray(entry?.aliases) ? entry.aliases : [])]
  return names.some((name) => typeof name === 'string' && policyAllowsModel(policy, name))
}

/**
 * A `/v1/models` listing without the models the policy or `$0` video budget
 * restriction does not allow, or for `/v1/models/<id>` a 404 when not allowed.
 */
function filterModelAnswer(body: Buffer, policy: RoutingPolicy | null, hideVideoModels = false): { status: number; body: Buffer } {
  let answer: { data?: unknown; id?: unknown; aliases?: unknown; type?: unknown }
  try {
    answer = JSON.parse(body.toString('utf8')) as typeof answer
  } catch {
    return { status: 200, body }
  }
  if (answer && Array.isArray(answer.data)) {
    answer.data = answer.data.filter((entry: { id?: unknown; aliases?: unknown; type?: unknown }) => modelEntryAllowed(entry, policy, hideVideoModels))
    return { status: 200, body: Buffer.from(JSON.stringify(answer), 'utf8') }
  }
  if (answer && typeof answer.id === 'string' && !modelEntryAllowed(answer, policy, hideVideoModels)) {
    // The same answer the buyer gives for a model it does not know, so the key learns nothing about it.
    return {
      status: 404,
      body: Buffer.from(JSON.stringify({ error: { message: `Model "${answer.id}" was not found on the network.`, type: 'invalid_request_error', code: 'model_not_found' } }), 'utf8'),
    }
  }
  return { status: 200, body }
}

function canonicalizeRoute(method: string, path: string): CanonicalRoute | null {
  const queryIndex = path.indexOf('?')
  const pathname = (queryIndex === -1 ? path : path.slice(0, queryIndex)).toLowerCase()
  const query = queryIndex === -1 ? '' : path.slice(queryIndex)
  const candidates = new Set([pathname])

  if (!pathname.startsWith('/v1/')) candidates.add(`/v1${pathname}`)
  if (pathname.startsWith('/v1/v1/')) candidates.add(pathname.slice(3))

  const route = ALLOWED_ROUTES.find((allowed) =>
    allowed.method === method && candidates.has(allowed.prefix),
  )
  if (route) return { path: `${route.prefix}${query}`, prefix: route.prefix, paid: route.paid, local: route.local ?? false }

  if (method === 'GET') {
    for (const candidate of candidates) {
      if (!candidate.startsWith(MODEL_DETAIL_PREFIX) || candidate.length === MODEL_DETAIL_PREFIX.length) continue
      // The id as the client sent it (ids are percent-encoded ASCII, so lowercasing kept its length); the buyer decodes and matches it.
      const rawPathname = queryIndex === -1 ? path : path.slice(0, queryIndex)
      const id = rawPathname.slice(rawPathname.length - (candidate.length - MODEL_DETAIL_PREFIX.length))
      return { path: `${MODEL_DETAIL_PREFIX}${id}${query}`, prefix: MODELS_PATH, paid: false, local: false }
    }
  }
  return null
}
