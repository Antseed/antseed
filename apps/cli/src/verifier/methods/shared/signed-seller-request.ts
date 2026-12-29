import { randomUUID } from 'node:crypto'
import { ANTSEED_FAULT_ATTRIBUTION_HEADER, decodeHttpRequest, decodeHttpResponse } from '@antseed/node'
import type { AuditTaskLimiter } from '../../audit-concurrency.js'
import { sanitizeOutcomeSummary } from '../../outcome-reason.js'
import {
  parseProxyAuditExchangeCost,
  type ProxyAuditEvidenceExchangeV1,
  type ProxyAuditExchangeCostV1,
} from '../../proxy-evidence.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import type { SellerClock } from './seller-clock.js'
import { asError } from '../../utils.js'

/**
 * One request to the audited seller through the buyer proxy, pinned to it, with the bytes it signed
 * captured (`sendSignedRequest`, the tokenizer pre-check's path too), for a body the caller writes. The
 * output-token checks read the answer from `responseAuth.signedPreimages`.
 */
export interface SignedSellerRequestV1 {
  requestIds: string[]
  statusCode: number | null
  attemptCosts: ProxyAuditExchangeCostV1[]
  /** The ResponseAuth of the last try, with the exact bytes the seller signed. */
  responseAuth: ProxyAuditEvidenceExchangeV1['responseAuth'] | null
  failureReason: string | null
}

/** The buyer proxy paths a verifier probe is posted to: the three inference APIs the verifier speaks natively. */
export const VERIFIER_PROBE_PATHS = Object.freeze(['/v1/chat/completions', '/v1/messages', '/v1/responses'] as const)

export type VerifierProbePath = (typeof VERIFIER_PROBE_PATHS)[number]

export interface SignedSellerRequestInput {
  proxyBaseUrl: string
  peerId: string
  service: string
  serviceAliases?: readonly string[]
  responseAuthReader: ResponseAuthReader
  limiter: AuditTaskLimiter
  requestTimeoutMs?: number
  fetchFn?: typeof fetch
  /** Stops the request; no try starts after it. */
  signal?: AbortSignal
  /** The seller's audit clock: it runs only while this request is out. */
  clock?: SellerClock
  /** Called each time a try leaves for the seller, after any wait for a slot of the limiter. */
  onSend?: () => void
  /**
   * Waits `ms` before the next try, or until `signal` fires (`SIGNED_REQUEST_RETRY_WAIT`). Tests pass a fake clock;
   * by default a timer.
   */
  wait?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
  /** The buyer proxy path the request is posted to (one of `VERIFIER_PROBE_PATHS`); `/v1/chat/completions` when absent. */
  path?: VerifierProbePath
  /**
   * Headers sent beside the mandatory ones, e.g. `anthropic-version` or a spend attribution tag. A mandatory header
   * (`content-type`, `x-antseed-pin-peer`, `x-antseed-request-id`, `x-antseed-capture-response-auth-preimages`) is never
   * taken from here, in any letter case.
   */
  extraHeaders?: Readonly<Record<string, string>>
  /**
   * The request ID of each try (1-based), sent as `x-antseed-request-id` and signed by the seller in its ResponseAuth;
   * a random UUID when absent. A check whose stored evidence must show which try a signed answer is of derives it.
   */
  requestIdForAttempt?: (attempt: number) => string
}

/** Times one request is sent before it counts as failed: the pre-check's and the output checks' alike. */
export const SIGNED_REQUEST_TRIES = 2
/** The longest a single try may take, whatever the caller's `requestTimeoutMs`. */
export const SIGNED_REQUEST_TIMEOUT_MS = 60_000

/** The transport fields of a seller request that every audit screen copies from its own input. */
export type SellerAskTransport = Pick<SignedSellerRequestInput, 'proxyBaseUrl' | 'responseAuthReader' | 'limiter' | 'requestTimeoutMs' | 'fetchFn'>

/**
 * What a request to `seller` needs: the screen's transport, the seller's identity, and what stops it (the audit's signal
 * and the seller's clock, each only when given).
 */
export function sellerAskInput(
  transport: SellerAskTransport,
  seller: { peerId: string; service: string; serviceAliases?: readonly string[] },
  stop: { signal?: AbortSignal; clock?: SellerClock },
): Omit<SignedSellerRequestInput, 'onSend'> {
  return {
    proxyBaseUrl: transport.proxyBaseUrl,
    peerId: seller.peerId,
    service: seller.service,
    serviceAliases: seller.serviceAliases,
    responseAuthReader: transport.responseAuthReader,
    limiter: transport.limiter,
    requestTimeoutMs: transport.requestTimeoutMs,
    fetchFn: transport.fetchFn,
    ...(stop.signal ? { signal: stop.signal } : {}),
    ...(stop.clock ? { clock: stop.clock } : {}),
  }
}

/**
 * The wait before the next try after a 429 or a 5xx: the seller's `Retry-After`, at most `maxMs`, or `defaultMs` when it
 * sends none (or one that does not parse). It is the auditor's wait, off the seller's clock and outside the limiter,
 * and it ends with the audit's stop signal and the seller's clock.
 */
export const SIGNED_REQUEST_RETRY_WAIT = Object.freeze({ defaultMs: 2_000, maxMs: 10_000 })

/** The wait before the next try for an answer's `Retry-After` header (seconds or an HTTP date). */
export function signedRetryWaitMs(retryAfter: string | null, now: number = Date.now()): number {
  const value = retryAfter?.trim() ?? ''
  const seconds = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1_000 : null
  const date = seconds === null && value ? Date.parse(value) : Number.NaN
  const asked = seconds ?? (Number.isFinite(date) ? Math.max(0, date - now) : null)
  return asked === null ? SIGNED_REQUEST_RETRY_WAIT.defaultMs : Math.min(SIGNED_REQUEST_RETRY_WAIT.maxMs, Math.round(asked))
}

/** A timer that ends early when `signal` fires; never rejects. */
export function waitUnlessStopped(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** What a caller of `sendSignedRequest` adds to each try: its own fields of the record and when an answer is enough. */
export interface SignedRequestHooks<SellerRequest extends SignedSellerRequestV1> {
  /** Clears the caller's own fields at the start of every try, so the record holds what the last try's answer gave. */
  reset?: (record: SellerRequest) => void
  /**
   * Reads a try's verified signed answer into the caller's fields: null when it is enough, or why it is not, and the
   * request is tried again (within `SIGNED_REQUEST_TRIES`). `responseHeaders` are the buyer proxy's headers of that
   * answer, names in lower case.
   */
  inspect?: (record: SellerRequest, responseHeaders: Readonly<Record<string, string>>) => string | null
}

/** Error reason used by a probe-local idle clock (`boundedProbeClock`) when it aborts without stopping the audit. */
export class ProbeIdleTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProbeIdleTimeoutError'
  }
}

function abortFailureReason(signal: AbortSignal | undefined): string {
  const reason = signal?.reason
  if (reason instanceof ProbeIdleTimeoutError) {
    return `request failed: ${reason.message}`.slice(0, 300)
  }
  return 'the audit was stopped'
}

/**
 * The one way an audit request reaches the seller: through the buyer proxy, pinned to the seller, with the bytes it
 * signed captured, tried up to `SIGNED_REQUEST_TRIES` times. It runs the seller's clock only while a try is out, from
 * when it leaves the limiter to its ResponseAuth, counts every try's cost (an answer after the audit was stopped too,
 * which then measures nothing), asks again after a 429, a 5xx, an answer without this request's ID or without a
 * verified ResponseAuth, and stops at any other 4xx. After a 429 or a 5xx it waits first (`SIGNED_REQUEST_RETRY_WAIT`),
 * so a seller that is busy for a moment gets that moment. Never rejects: a failure is in `failureReason`.
 */
export async function sendSignedRequest<SellerRequest extends SignedSellerRequestV1>(
  input: SignedSellerRequestInput,
  body: Uint8Array,
  record: SellerRequest,
  hooks: SignedRequestHooks<SellerRequest> = {},
): Promise<SellerRequest> {
  const timeoutMs = Math.min(input.requestTimeoutMs ?? SIGNED_REQUEST_TIMEOUT_MS, SIGNED_REQUEST_TIMEOUT_MS)
  const path = input.path ?? '/v1/chat/completions'
  // A path outside the three probe paths is never sent: nothing else is read back from the signed bytes.
  if (!VERIFIER_PROBE_PATHS.includes(path)) {
    record.failureReason = `the verifier does not probe the path ${String(path).slice(0, 64)}`
    return record
  }
  const url = `${input.proxyBaseUrl.replace(/\/$/, '')}${path}`
  // Set by a try answered 429 or 5xx: how long to wait before the next one.
  let waitMs = 0
  for (let attempt = 1; attempt <= SIGNED_REQUEST_TRIES; attempt += 1) {
    if (waitMs > 0) {
      const stops = [...(input.signal ? [input.signal] : []), ...(input.clock ? [input.clock.signal] : [])]
      const stop = stops.length > 0 ? AbortSignal.any(stops) : undefined
      await (input.wait ?? waitUnlessStopped)(waitMs, stop)
      waitMs = 0
      // The seller's clock stopped the audit during the wait: no try starts after it.
      if (input.clock?.signal.aborted && !input.signal?.aborted) break
    }
    if (input.signal?.aborted) {
      record.failureReason = abortFailureReason(input.signal)
      break
    }
    const requestId = input.requestIdForAttempt ? input.requestIdForAttempt(attempt) : randomUUID()
    let out = false
    let answered = false
    try {
      const sent = await input.limiter.run(async () => {
        // Stopped while it waited for a slot: the try never leaves, and is neither counted nor paid.
        if (input.signal?.aborted || input.clock?.signal.aborted) return null
        record.requestIds.push(requestId)
        // The record holds the last try: its ResponseAuth, and what the caller read from it.
        record.responseAuth = null
        hooks.reset?.(record)
        input.onSend?.()
        const live = input.clock?.start()
        out = input.clock !== undefined
        const signals = [AbortSignal.timeout(timeoutMs), ...(live ? [live] : []), ...(input.signal ? [input.signal] : [])]
        // The headers every probe sends itself; none is ever taken from `extraHeaders`.
        const requiredHeaders: Record<string, string> = {
          'content-type': 'application/json',
          'x-antseed-pin-peer': input.peerId,
          'x-antseed-request-id': requestId,
          'x-antseed-capture-response-auth-preimages': '1',
        }
        const answer = await (input.fetchFn ?? fetch)(url, {
          method: 'POST',
          headers: { ...optionalHeaders(input.extraHeaders, requiredHeaders), ...requiredHeaders },
          body,
          signal: AbortSignal.any(signals),
        })
        return { response: answer, text: await answer.text() }
      })
      if (sent === null) {
        record.failureReason = 'the audit was stopped'
        break
      }
      const { response, text } = sent
      record.statusCode = response.status
      const responseHeaders = Object.fromEntries(response.headers.entries())
      const cost = parseProxyAuditExchangeCost(responseHeaders)
      if (cost) record.attemptCosts.push(cost)
      // Paid for and counted, but read as nothing: the check was stopped while it was out.
      if (input.signal?.aborted) {
        record.failureReason = abortFailureReason(input.signal)
        break
      }
      if (response.status !== 200) {
        // A response carrying this request's ID without buyer-fault attribution came back from the seller,
        // so it resets the seller's silence budget even when its HTTP status triggers a retry.
        if (response.headers.get('x-antseed-request-id') === requestId
          && response.headers.get(ANTSEED_FAULT_ATTRIBUTION_HEADER)?.toLowerCase() !== 'buyer') {
          answered = true
        }
        input.responseAuthReader.noteProxyError?.(response.headers, text)
        const detail = sanitizeOutcomeSummary(text).slice(0, 160)
        record.failureReason = `the seller answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`
        // Any other 4xx is the seller refusing the request; asking again gives the same answer.
        if (response.status !== 429 && response.status < 500) break
        if (attempt < SIGNED_REQUEST_TRIES) waitMs = signedRetryWaitMs(response.headers.get('retry-after'))
        continue
      }
      if (response.headers.get('x-antseed-request-id') !== requestId) {
        record.failureReason = 'the buyer proxy answered without this request\'s ID'
        continue
      }
      answered = true
      const evidence = await input.responseAuthReader.waitForVerified({
        requestId,
        sellerPeerId: input.peerId,
        advertisedService: input.service,
        serviceAliases: input.serviceAliases,
        signal: input.signal,
      })
      record.responseAuth = {
        requestId: evidence.requestId,
        status: evidence.status,
        record: evidence.responseAuth ? withoutPreimages(evidence.responseAuth) : null,
        signedPreimages: evidence.signedPreimages ? { ...evidence.signedPreimages, hashAlgorithm: 'keccak256' } : null,
        failureReason: evidence.failureReason,
      }
      if (evidence.status !== 'verified' || !evidence.signedPreimages) {
        record.failureReason = evidence.failureReason ?? 'the answer has no verified ResponseAuth'
        continue
      }
      const notEnough = hooks.inspect?.(record, responseHeaders) ?? null
      if (notEnough !== null) {
        record.failureReason = notEnough
        continue
      }
      record.failureReason = null
      return record
    } catch (error) {
      record.failureReason = `request failed: ${asError(error).message}`.slice(0, 300)
    } finally {
      if (out) input.clock!.finish(answered)
    }
  }
  return record
}

/**
 * Sends `body` to the input's path of the buyer proxy (`/v1/chat/completions` by default); any verified signed answer is
 * enough. Never rejects.
 */
export async function askSellerSigned(
  input: SignedSellerRequestInput,
  body: Record<string, unknown>,
  /**
   * Told the request's record before its first try. The record fills as tries leave and answers come back, so a
   * caller that stops waiting can still read the tries sent and the costs known by then.
   */
  onRecord?: (record: SignedSellerRequestV1) => void,
): Promise<SignedSellerRequestV1> {
  const record: SignedSellerRequestV1 = { requestIds: [], statusCode: null, attemptCosts: [], responseAuth: null, failureReason: null }
  onRecord?.(record)
  return sendSignedRequest(input, new TextEncoder().encode(JSON.stringify(body)), record)
}

/**
 * Why a request has no verified signed answer, by whether asking it again can change that: `refused` for an answer the
 * seller gave and would give again (HTTP 4xx other than 429), `stopped` for an audit that stopped it, `may-pass` for
 * a failure that can pass (a 429, a 5xx, a timeout or a lost connection, an answer without this request's ID or
 * without a verified ResponseAuth); null when it has its verified signed answer.
 */
export function signedRequestFailure(request: SignedSellerRequestV1): 'refused' | 'stopped' | 'may-pass' | null {
  if (signedExchange(request) !== null) return null
  if (request.failureReason === 'the audit was stopped') return 'stopped'
  const status = request.statusCode
  return status !== null && status >= 400 && status < 500 && status !== 429 ? 'refused' : 'may-pass'
}

/**
 * The path and body the seller received and the status and body it answered, decoded from the bytes its verified
 * ResponseAuth signed; null for a request without them, or bytes that do not decode.
 */
export function signedExchange(request: SignedSellerRequestV1): { requestPath: string; requestBody: Uint8Array; response: { statusCode: number; body: Uint8Array } } | null {
  const preimages = request.responseAuth?.status === 'verified' ? request.responseAuth.signedPreimages : null
  if (!preimages) return null
  try {
    const sent = decodeHttpRequest(Buffer.from(preimages.requestBase64, 'base64'))
    const answered = decodeHttpResponse(Buffer.from(preimages.responseBase64, 'base64'))
    return { requestPath: sent.path, requestBody: sent.body, response: { statusCode: answered.statusCode, body: answered.body } }
  } catch {
    return null
  }
}

/** The request ID the seller signed inside a request's ResponseAuth record; null when it stores none. */
export function signedRecordRequestId(request: Pick<SignedSellerRequestV1, 'responseAuth'>): string | null {
  const id: unknown = (request.responseAuth?.record as { requestId?: unknown } | null | undefined)?.requestId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * The identities of a stored record's requests, for the check that reads it again: no request ID is used twice; the
 * request ID beside a ResponseAuth and the one its seller signed inside it are the same; no authenticated request ID,
 * beside or inside a ResponseAuth, is used twice; and each authenticated request is one of its own tries. Throws the
 * message of the first that fails.
 */
export function assertRequestIdentities(
  requests: readonly SignedSellerRequestV1[],
  messages: { duplicateAttempt: string; duplicateAuthenticated: string; authenticatedNotAttempt: string; authenticatedMismatch?: string },
): void {
  const requestIds = requests.flatMap((request) => request.requestIds)
  if (new Set(requestIds).size !== requestIds.length) throw new Error(messages.duplicateAttempt)
  const authenticated = requests.map((request) => {
    const beside = request.responseAuth?.requestId || null
    const signed = signedRecordRequestId(request)
    if (beside !== null && signed !== null && beside !== signed) {
      throw new Error(messages.authenticatedMismatch ?? 'a stored request ID is not the one its seller signed')
    }
    return { request, id: beside ?? signed }
  })
  const signedIds = authenticated.flatMap(({ id }) => (id === null ? [] : [id]))
  if (new Set(signedIds).size !== signedIds.length) throw new Error(messages.duplicateAuthenticated)
  if (authenticated.some(({ request, id }) => id !== null && !request.requestIds.includes(id))) throw new Error(messages.authenticatedNotAttempt)
}

/** The extra headers of a request, lower-cased, without any of the `required` ones or a value that is not a string. */
function optionalHeaders(extra: Readonly<Record<string, string>> | undefined, required: Readonly<Record<string, string>>): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(extra ?? {})) {
    const key = name.toLowerCase()
    if (typeof value !== 'string' || Object.hasOwn(required, key)) continue
    headers[key] = value
  }
  return headers
}

function withoutPreimages<T extends { requestPreimage?: unknown; responsePreimage?: unknown }>(
  record: T,
): Omit<T, 'requestPreimage' | 'responsePreimage'> {
  const { requestPreimage: _request, responsePreimage: _response, ...rest } = record
  return rest
}
