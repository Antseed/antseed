import { debugWarn } from '@antseed/node'
import { sanitizeOutcomeSummary } from '../../outcome-reason.js'
import { asError } from '../../utils.js'
import { REFERENCE_ROUTE_AMBIGUOUS } from '../tokens/tokenizer-precheck.js'
import type { SignedSellerRequestV1 } from './signed-seller-request.js'

/**
 * Failure categories and validated HTTP statuses stored in input-overhead and billing evidence records.
 * Default warnings (`onFailure`) receive only the allowlisted category or validated HTTP status plus
 * locally generated context; raw request and transport error text goes only to explicit debug logging
 * (`onRawFailure` / `debugFailureDetail`), never to default warnings or evidence.
 */

export interface FailureLogOptions {
  /** Receives only allowlisted categories / validated HTTP statuses with local context, safe for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives credential-scrubbed raw error text for Antseed's debug channel (`ANTSEED_DEBUG` / `DEBUG`) only; never in default warnings or evidence. */
  onRawFailure?: (detail: string) => void
  /** Context prefix for warning and debug log lines (check, seller label, call id). */
  label?: string
}

export interface SanitizeFailureOptions extends FailureLogOptions {
  /** Whether the audit or request stop signal was already aborted. */
  stopped?: boolean
}

const RESPONSE_AUTH_CODES: ReadonlySet<string> = new Set([
  'request_hash_mismatch',
  'response_hash_mismatch',
  'request_id_mismatch',
  'status_code_mismatch',
  'buyer_peer_mismatch',
  'seller_peer_mismatch',
  'advertised_service_mismatch',
  'channel_id_mismatch',
  'invalid_signature',
])

const STRUCTURAL_RESPONSE_AUTH_FAILURES: ReadonlySet<string> = new Set([
  'seller audit deadline exceeded while waiting for ResponseAuth',
  'ResponseAuth is not verified',
  'ResponseAuth request ID mismatch',
  'ResponseAuth seller peer ID mismatch',
  'ResponseAuth advertised service mismatch',
  'verified ResponseAuth is missing exact signed request/response preimages; restart the rebuilt buyer proxy',
  'the answer has no verified ResponseAuth',
])

const FAILURE_CATEGORIES: ReadonlySet<string> = new Set([
  'connection failed',
  'the request timed out',
  'the request was aborted',
  'the audit was stopped',
  'rate limited',
  'payment lock timeout',
  'request failed',
])

const STRUCTURAL_SELLER_FAILURES: ReadonlySet<string> = new Set([
  ...FAILURE_CATEGORIES,
  'the buyer proxy answered without this request\'s ID',
  'the answer has no verified ResponseAuth',
  'the response the seller signed reports no input tokens',
  'the seller did not sign the answer',
  'the request the seller signed is not the call\'s request',
  'the response the seller signed has no usage the billing check can read',
  'the verifier does not probe the path',
])

const STRUCTURAL_REFERENCE_FAILURES: ReadonlySet<string> = new Set([
  REFERENCE_ROUTE_AMBIGUOUS,
  'the reference reported no input tokens',
  'the reference reported no input tokens on an ask',
  'the reference endpoint reported no input tokens',
  'the reference gave no count',
  'the reference did not answer every ask',
  'the reference was not asked the skeleton\'s plan',
  'the reference stores an ask whose retry is not one',
  'the reference returned no text content',
  ...FAILURE_CATEGORIES,
])

const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EHOSTUNREACH',
  'ENETUNREACH', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT',
])

const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

const TIMEOUT_PATTERN = /\bTimeoutError\b|\bETIMEDOUT\b|\bUND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT\b|\btim(?:e|ed)[ -]?out\b|\bdid not answer(?: the long text)? within\b|\btime (?:for the reference )?is up\b/i
const CONNECTION_PATTERN = /\bECONN(?:REFUSED|RESET|ABORTED)\b|\bE(?:NOTFOUND|HOSTUNREACH|NETUNREACH|AI_AGAIN|PIPE)\b|\bUND_ERR_(?:SOCKET|CONNECT)\b|\bsocket\b|\bfetch failed\b|\bnetwork\b|\bconnection (?:refused|reset|closed|failed)\b|\btransport[ _]error\b/i
const ABORT_PATTERN = /\bAbortError\b|\babort(?:ed)?\b|\bcancell?ed\b/i
const RATE_LIMIT_PATTERN = /\brate[ _-]?limit(?:ed)?\b/i
const PAYMENT_LOCK_PATTERN = /\bpayment[ _-]lock\b/i
const HTTP_STATUS_PREFIX = /^(?:the (?:seller|reference) answered HTTP|reference endpoint(?: returned HTTP)?|HTTP)\s+([1-5]\d{2})\b/i

/** A validated integer HTTP status code in 100..599, or null. */
export function validHttpStatus(status: unknown): number | null {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
}

/** Parses a leading validated HTTP status from a verifier or endpoint failure message. */
function parseHttpStatusFromText(text: string): number | null {
  const match = HTTP_STATUS_PREFIX.exec(text.trim())
  return match ? validHttpStatus(Number(match[1])) : null
}

/** Emits an allowlisted failure summary to default warning callbacks only (never raw upstream text). */
export function logFailure(options: FailureLogOptions | undefined, summary: string): void {
  if (!options?.onFailure || !summary) return
  options.onFailure(options.label ? `${options.label}: ${summary}` : summary)
}

/** Emits raw error text to explicit debug callbacks only, with credentials scrubbed. */
export function logRawFailure(options: FailureLogOptions | undefined, raw: string): void {
  if (!options?.onRawFailure) return
  const cleaned = sanitizeOutcomeSummary(raw)
  if (!cleaned) return
  options.onRawFailure(options.label ? `${options.label}: ${cleaned}` : cleaned)
}

/** Emits credential-scrubbed failure detail to Antseed's debug channel (`ANTSEED_DEBUG` / `DEBUG`) only (silent by default). */
export function debugFailureDetail(prefix: string, detail: string): void {
  const cleaned = sanitizeOutcomeSummary(detail)
  if (!cleaned) return
  debugWarn(`[verifier] ${prefix}: ${cleaned}`)
}

/** Collects raw text, error names, error codes and any validated HTTP status from an error and its cause chain. */
function inspectError(error: unknown): {
  text: string
  names: string[]
  codes: string[]
  status: number | null
} {
  if (typeof error === 'string') return { text: error, names: [], codes: [], status: null }
  const messages: string[] = []
  const names: string[] = []
  const codes: string[] = []
  let status: number | null = null
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== undefined && current !== null && !seen.has(current); depth += 1) {
    seen.add(current)
    const asObj = typeof current === 'object' ? (current as Record<string, unknown>) : null
    if (asObj) {
      if (typeof asObj['name'] === 'string' && asObj['name']) names.push(asObj['name'])
      if (typeof asObj['code'] === 'string' && asObj['code']) codes.push(asObj['code'])
      status ??= validHttpStatus(asObj['status']) ?? validHttpStatus(asObj['statusCode'])
      if (typeof asObj['message'] === 'string' && asObj['message'] && !messages.includes(asObj['message'])) {
        messages.push(asObj['message'])
      }
      current = asObj['cause']
    } else {
      const msg = asError(current).message
      if (msg && !messages.includes(msg)) messages.push(msg)
      break
    }
  }
  return {
    text: messages.length > 0 ? messages.join(': ') : asError(error).message,
    names,
    codes,
    status,
  }
}

/** Maps a raw error or failure text to an allowlisted category or validated HTTP status. */
function classifyFailureCategory(input: {
  text: string
  names?: readonly string[]
  codes?: readonly string[]
  status?: number | null
  stopped?: boolean
  side: 'seller' | 'reference' | 'crowd'
}): string {
  const text = input.text.trim()
  const names = input.names ?? []
  const codes = input.codes ?? []
  if (text === 'the audit was stopped') return 'the audit was stopped'
  const status = validHttpStatus(input.status) ?? parseHttpStatusFromText(text)
  if (status !== null) {
    if (input.side === 'reference') return `the reference answered HTTP ${status}`
    if (input.side === 'seller') return `the seller answered HTTP ${status}`
    return `HTTP ${status}`
  }
  if (PAYMENT_LOCK_PATTERN.test(text)) return 'payment lock timeout'
  if (names.includes('TimeoutError') || codes.some((code) => TIMEOUT_CODES.has(code)) || TIMEOUT_PATTERN.test(text)) {
    return 'the request timed out'
  }
  if (RATE_LIMIT_PATTERN.test(text)) return 'rate limited'
  if (codes.some((code) => CONNECTION_CODES.has(code)) || CONNECTION_PATTERN.test(text)) return 'connection failed'
  if (names.includes('AbortError') || ABORT_PATTERN.test(text)) {
    return input.stopped ? 'the audit was stopped' : 'the request was aborted'
  }
  return 'request failed'
}

/** Maps a ResponseAuth failure reason to an allowlisted structural message. */
export function sanitizeResponseAuthFailure(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (!trimmed) return 'ResponseAuth is not verified'
  if (RESPONSE_AUTH_CODES.has(trimmed) || STRUCTURAL_RESPONSE_AUTH_FAILURES.has(trimmed)) return trimmed
  const persisted = /^ResponseAuth was not persisted within (\d{1,9})ms$/.exec(trimmed)
  if (persisted) return `ResponseAuth was not persisted within ${Number(persisted[1])}ms`
  if (/^request ID mismatch\b/.test(trimmed)) return 'ResponseAuth request ID mismatch'
  if (/^seller peer ID mismatch\b/.test(trimmed)) return 'ResponseAuth seller peer ID mismatch'
  if (/^advertised service mismatch\b/.test(trimmed)) return 'ResponseAuth advertised service mismatch'
  if (trimmed === 'no ResponseAuth') return 'the answer has no verified ResponseAuth'
  return 'ResponseAuth is not verified'
}

/**
 * Sanitizes a seller request record in place for compat-6 evidence storage: validates `statusCode`,
 * replaces raw HTTP error bodies and raw transport errors with allowlisted failure categories, and
 * forwards raw failure text only to `options.onRawFailure`.
 */
export function sanitizeSellerRequest<Request extends SignedSellerRequestV1>(
  record: Request,
  options?: SanitizeFailureOptions,
): Request {
  const validatedStatus = validHttpStatus(record.statusCode)
  record.statusCode = validatedStatus

  let loggedAuthRaw = false
  const rawAuthFailure = record.responseAuth?.failureReason ?? null
  if (record.responseAuth) {
    let auth = record.responseAuth
    if (auth.failureReason !== null) {
      const safeAuth = sanitizeResponseAuthFailure(auth.failureReason)
      if (safeAuth !== auth.failureReason) {
        logRawFailure(options, auth.failureReason)
        loggedAuthRaw = true
        auth = { ...auth, failureReason: safeAuth }
      }
    }
    const authRecord = auth.record
    if (
      authRecord
      && typeof authRecord.verificationError === 'string'
      && authRecord.verificationError !== 'ResponseAuth is not verified'
      && !RESPONSE_AUTH_CODES.has(authRecord.verificationError)
    ) {
      logRawFailure(options, authRecord.verificationError)
      auth = { ...auth, record: { ...authRecord, verificationError: 'ResponseAuth is not verified' } }
    }
    record.responseAuth = auth
  }

  if (record.failureReason === null) return record
  const raw = record.failureReason
  let safe: string
  if (STRUCTURAL_SELLER_FAILURES.has(raw)) {
    safe = raw
  } else if (raw.startsWith('the verifier does not probe the path')) {
    safe = 'the verifier does not probe the path'
  } else if (/^the seller answered HTTP ([1-5]\d{2})$/.test(raw)) {
    safe = raw
  } else if (raw.startsWith('the seller answered HTTP ')) {
    const status = parseHttpStatusFromText(raw) ?? (validatedStatus !== 200 ? validatedStatus : null)
    safe = status !== null ? `the seller answered HTTP ${status}` : 'request failed'
  } else if (rawAuthFailure !== null && raw === rawAuthFailure) {
    safe = sanitizeResponseAuthFailure(raw) ?? 'ResponseAuth is not verified'
  } else if (/^request failed:\s*/i.test(raw)) {
    const inner = raw.replace(/^request failed:\s*/i, '')
    safe = classifyFailureCategory({ text: inner, stopped: options?.stopped, side: 'seller' })
  } else if (
    RESPONSE_AUTH_CODES.has(raw)
    || /^(?:ResponseAuth\b|seller audit deadline exceeded while waiting for ResponseAuth$|verified ResponseAuth is missing\b|(?:request ID|seller peer ID|advertised service) mismatch\b)/.test(raw)
  ) {
    safe = sanitizeResponseAuthFailure(raw) ?? 'ResponseAuth is not verified'
  } else {
    safe = classifyFailureCategory({
      text: raw,
      status: validatedStatus !== 200 ? validatedStatus : null,
      stopped: options?.stopped,
      side: 'seller',
    })
  }
  if (safe !== raw) {
    logFailure(options, safe)
    if (!(loggedAuthRaw && raw === rawAuthFailure)) logRawFailure(options, raw)
    record.failureReason = safe
  }
  return record
}

/** Structural multi-provider message derived directly from stored reference asks, or null when fewer than two providers answered. */
function multiProviderFailure(asks: ReadonlyArray<{ provider: string | null }> | undefined): string | null {
  if (!asks || asks.length === 0) return null
  const providers = [...new Set(asks.map((ask) => ask.provider))]
  if (providers.length <= 1) return null
  return `the reference answered from more than one provider (${providers.map((provider) => provider ?? 'unnamed').join(', ')})`
}

/**
 * Sanitizes a stored reference failure string into a structural verifier message, a validated HTTP
 * status, or an allowlisted failure category. Idempotent on already-sanitized values.
 */
export function sanitizeReferenceFailure(
  value: string | null,
  options?: SanitizeFailureOptions & { asks?: ReadonlyArray<{ provider: string | null }> },
): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (!trimmed) return 'request failed'
  if (STRUCTURAL_REFERENCE_FAILURES.has(trimmed)) return trimmed
  const within = /^the reference did not answer within (\d{1,9})ms$/.exec(trimmed)
  if (within) return `the reference did not answer within ${Number(within[1])}ms`
  const askedCount = /^the reference was asked (\d{1,4}) of (\d{1,4}) times$/.exec(trimmed)
  if (askedCount) return `the reference was asked ${Number(askedCount[1])} of ${Number(askedCount[2])} times`
  if (/^the reference did not agree with itself \(\d+(?:, \d+)*\)$/.test(trimmed)) return trimmed
  const expectedMultiProvider = multiProviderFailure(options?.asks)
  if (expectedMultiProvider !== null && trimmed === expectedMultiProvider) return trimmed
  if (/^the reference answered from more than one provider \([A-Za-z0-9._\-\s,/+]+\)$/.test(trimmed)) return trimmed
  const answeredHttp = /^the reference answered HTTP ([1-5]\d{2})$/.exec(trimmed)
  if (answeredHttp) {
    const status = validHttpStatus(Number(answeredHttp[1]))
    if (status !== null) return `the reference answered HTTP ${status}`
  }
  if (/^the reference could not be asked: (?:connection failed|the request timed out|the request was aborted|the audit was stopped|rate limited|payment lock timeout|request failed)$/.test(trimmed)) {
    return trimmed
  }
  let safe: string
  if (/^reference endpoint returned no text content(?::|$)/i.test(trimmed)) {
    safe = 'the reference returned no text content'
  } else {
    safe = classifyFailureCategory({ text: trimmed, stopped: options?.stopped, side: 'reference' })
  }
  if (safe !== trimmed) {
    logFailure(options, safe)
    logRawFailure(options, value)
  }
  return safe
}

/**
 * Normalizes a failed reference record using `sanitizeReferenceFailure`: returns the original reference
 * untouched when it already has a count or no failure string, otherwise replaces only its `failure`.
 */
export function sanitizeFailedReference<
  T extends { count: number | null; failure: string | null; asks: readonly { provider: string | null }[] },
>(
  reference: T,
  options?: Pick<FailureLogOptions, 'onFailure' | 'onRawFailure' | 'label'>,
): T {
  if (reference.count !== null || reference.failure === null) return reference
  const failure = sanitizeReferenceFailure(reference.failure, {
    ...options,
    asks: reference.asks,
  })
  return failure === reference.failure ? reference : { ...reference, failure }
}

/**
 * Sanitizes a thrown reference-ask error into either a validated HTTP status or
 * `the reference could not be asked: <category>`, while sending the category to `options.onFailure`
 * and the raw error text only to `options.onRawFailure`.
 */
export function sanitizeReferenceError(error: unknown, options?: SanitizeFailureOptions): string {
  const { text, names, codes, status } = inspectError(error)
  logRawFailure(options, text)
  let safe: string
  if (/^reference endpoint returned no text content(?::|$)/i.test(text.trim())) {
    safe = 'the reference returned no text content'
  } else {
    const httpStatus = validHttpStatus(status) ?? parseHttpStatusFromText(text)
    if (httpStatus !== null) {
      safe = `the reference answered HTTP ${httpStatus}`
    } else {
      const category = classifyFailureCategory({ text, names, codes, status: null, stopped: options?.stopped, side: 'reference' })
      safe = `the reference could not be asked: ${category}`
    }
  }
  logFailure(options, safe)
  return safe
}

/** Sanitizes a thrown error into an allowlisted failure category and logs safe/raw channels separately. */
export function sanitizeThrownCategory(error: unknown, options?: SanitizeFailureOptions): string {
  const { text, names, codes, status } = inspectError(error)
  logRawFailure(options, text)
  const safe = classifyFailureCategory({ text, names, codes, status, stopped: options?.stopped, side: 'crowd' })
  logFailure(options, safe)
  return safe
}
