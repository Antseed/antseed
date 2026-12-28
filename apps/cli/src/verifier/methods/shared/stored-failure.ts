import { isContentFreeLogging, shouldEmitDebugLine } from '@antseed/node'
import { DEBUG } from '../../../proxy/request-utils.js'
import { asError } from '../../utils.js'
import { REFERENCE_ROUTE_AMBIGUOUS } from '../tokens/tokenizer-precheck.js'
import type { SignedSellerRequestV1 } from './signed-seller-request.js'

/**
 * Failure categories, validated HTTP statuses, and opaque provider labels stored in input-overhead
 * and billing evidence records. Default warnings (`onFailure`) and debug diagnostics
 * (`onDebugFailure` / `debugFailureDetail`) emit only structured, allowlisted fields — never raw
 * upstream error bodies, exception messages, or upstream provider strings.
 */

export interface FailureDebugDetail {
  /** Locally generated call/site identifier (e.g. `reference`, `seller <peer> ask#1`, `crowd <peer>`). */
  callId?: string
  /** Allowlisted failure category or structural verifier failure. */
  category: string
  /** Validated integer HTTP status in 100..599, when present. */
  httpStatus?: number | null
  /** Safe error name matching `/^[A-Z][A-Za-z0-9_]{0,40}$/`, when present. */
  errorName?: string | null
  /** Safe error code matching `/^[A-Z][A-Za-z0-9_]{0,40}$/`, when present. */
  errorCode?: string | null
}

export interface FailureLogOptions {
  /** Receives only allowlisted categories / validated HTTP statuses with local context, safe for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for Antseed's debug channel (`ANTSEED_DEBUG`) only; never raw upstream bodies or exception text. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
  /** Context prefix / local call identifier for warning and debug log lines (check, seller label, call id). */
  label?: string
}

export interface SanitizeFailureOptions extends FailureLogOptions {
  /** Whether the audit or request stop signal was already aborted. */
  stopped?: boolean
}

/** Fixed reference failure category when reference asks answered from more than one provider. */
export const REFERENCE_MULTIPLE_PROVIDERS = 'the reference answered from more than one provider'

const SAFE_ERROR_TOKEN = /^[A-Z][A-Za-z0-9_]{0,40}$/
const SAFE_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_.# -]{0,79}$/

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
  REFERENCE_MULTIPLE_PROVIDERS,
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

/** Whether a string is a safe error name/code identifier for structured debug output. */
function safeErrorToken(value: unknown): string | null {
  return typeof value === 'string' && SAFE_ERROR_TOKEN.test(value) ? value : null
}

/** Whether a string is a safe local call identifier for structured debug output. */
function safeCallId(value: unknown): string | null {
  return typeof value === 'string' && SAFE_CALL_ID.test(value) ? value : null
}

/**
 * Per-measurement provider label sanitizer mapping every distinct non-null upstream provider string
 * to a deterministic opaque label (`provider-1`, `provider-2`, ...) assigned by first appearance.
 */
export interface ProviderLabelSanitizer {
  (provider: string | null | undefined): string | null
  /** Whether `label` is an opaque label already emitted by this sanitizer instance. */
  isEmitted(label: string): boolean
}

/**
 * Creates a per-measurement provider label sanitizer: replaces every non-null upstream provider
 * label with an opaque `provider-1`, `provider-2`, ... label assigned by first appearance, so no
 * raw upstream provider text is stored while equal raw values always map to equal stored labels
 * and replay equality still holds.
 */
export function createProviderLabelSanitizer(): ProviderLabelSanitizer {
  const opaque = new Map<string, string>()
  const emitted = new Set<string>()
  let nextId = 0
  const sanitize = ((provider: string | null | undefined): string | null => {
    if (provider === null || provider === undefined) return null
    const existing = opaque.get(provider)
    if (existing !== undefined) return existing
    nextId += 1
    const label = `provider-${nextId}`
    opaque.set(provider, label)
    emitted.add(label)
    return label
  }) as ProviderLabelSanitizer
  sanitize.isEmitted = (label: string): boolean => emitted.has(label)
  return sanitize
}

/** Parses a leading validated HTTP status from a verifier or endpoint failure message. */
function parseHttpStatusFromText(text: string): number | null {
  const match = HTTP_STATUS_PREFIX.exec(text.trim())
  return match ? validHttpStatus(Number(match[1])) : null
}

/** Whether a failure category string is one of this module's allowlisted categories or structural messages. */
function isAllowlistedFailureCategory(value: string): boolean {
  if (
    FAILURE_CATEGORIES.has(value)
    || STRUCTURAL_SELLER_FAILURES.has(value)
    || STRUCTURAL_REFERENCE_FAILURES.has(value)
    || RESPONSE_AUTH_CODES.has(value)
    || STRUCTURAL_RESPONSE_AUTH_FAILURES.has(value)
  ) {
    return true
  }
  return /^(?:the (?:seller|reference) answered HTTP|HTTP) [1-5]\d{2}$/.test(value)
    || /^the reference could not be asked: (?:connection failed|the request timed out|the request was aborted|the audit was stopped|rate limited|payment lock timeout|request failed)$/.test(value)
    || /^ResponseAuth was not persisted within \d{1,9}ms$/.test(value)
    || /^the reference did not answer within \d{1,9}ms$/.test(value)
    || /^the reference was asked \d{1,4} of \d{1,4} times$/.test(value)
    || /^the reference did not agree with itself \(\d+(?:, \d+)*\)$/.test(value)
}

/** Emits an allowlisted failure summary to default warning callbacks only (never raw upstream text). */
export function logFailure(options: FailureLogOptions | undefined, summary: string): void {
  if (!options?.onFailure || !summary) return
  options.onFailure(options.label ? `${options.label}: ${summary}` : summary)
}

/** Normalizes structured failure diagnostics to allowlisted fields only (never raw upstream text). */
function normalizeDebugFailure(detail: FailureDebugDetail): FailureDebugDetail {
  const callId = safeCallId(detail.callId)
  const category = isAllowlistedFailureCategory(detail.category) ? detail.category : 'request failed'
  const httpStatus = validHttpStatus(detail.httpStatus)
  const errorName = safeErrorToken(detail.errorName)
  const errorCode = safeErrorToken(detail.errorCode)
  return {
    ...(callId !== null ? { callId } : {}),
    category,
    ...(httpStatus !== null ? { httpStatus } : {}),
    ...(errorName !== null ? { errorName } : {}),
    ...(errorCode !== null ? { errorCode } : {}),
  }
}

/** Emits only structured, validated failure fields to explicit debug callbacks (never raw upstream text). */
function logDebugFailure(options: FailureLogOptions | undefined, detail: Omit<FailureDebugDetail, 'callId'>): void {
  if (!options?.onDebugFailure) return
  options.onDebugFailure(normalizeDebugFailure({
    ...detail,
    ...(options.label !== undefined ? { callId: options.label } : {}),
  }))
}

/**
 * Emits structured failure diagnostics (check label, validated local call ID, allowlisted category,
 * validated HTTP status `100..599`, and safe error name/code matching `/^[A-Z][A-Za-z0-9_]{0,40}$/`)
 * to Antseed's debug channel (`ANTSEED_DEBUG`) only. Never logs upstream bodies or exception text.
 */
export function debugFailureDetail(checkLabel: string, detail: FailureDebugDetail): void {
  const normalized = normalizeDebugFailure(detail)
  const parts: string[] = []
  if (normalized.callId !== undefined) parts.push(`call=${normalized.callId}`)
  parts.push(`category=${normalized.category}`)
  if (normalized.httpStatus !== undefined) parts.push(`http=${normalized.httpStatus}`)
  if (normalized.errorName !== undefined) parts.push(`name=${normalized.errorName}`)
  if (normalized.errorCode !== undefined) parts.push(`code=${normalized.errorCode}`)
  const line = `[verifier] ${checkLabel}: ${parts.join(' ')}`
  if (DEBUG() && !isContentFreeLogging() && shouldEmitDebugLine(line)) console.warn(line)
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
 * emits only structured diagnostics to `options.onDebugFailure`.
 */
export function sanitizeSellerRequest<Request extends SignedSellerRequestV1>(
  record: Request,
  options?: SanitizeFailureOptions,
): Request {
  const validatedStatus = validHttpStatus(record.statusCode)
  record.statusCode = validatedStatus

  let loggedAuthDebug = false
  const rawAuthFailure = record.responseAuth?.failureReason ?? null
  if (record.responseAuth) {
    let auth = record.responseAuth
    if (auth.failureReason !== null) {
      const safeAuth = sanitizeResponseAuthFailure(auth.failureReason)
      if (safeAuth !== auth.failureReason) {
        logDebugFailure(options, { category: safeAuth ?? 'ResponseAuth is not verified', httpStatus: validatedStatus !== 200 ? validatedStatus : null })
        loggedAuthDebug = true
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
      logDebugFailure(options, { category: 'ResponseAuth is not verified', httpStatus: validatedStatus !== 200 ? validatedStatus : null })
      auth = { ...auth, record: { ...authRecord, verificationError: 'ResponseAuth is not verified' } }
    }
    record.responseAuth = auth
  }

  if (record.failureReason === null) return record
  const raw = record.failureReason
  let safe: string
  let httpStatus: number | null = validatedStatus !== 200 ? validatedStatus : null
  if (STRUCTURAL_SELLER_FAILURES.has(raw)) {
    safe = raw
  } else if (raw.startsWith('the verifier does not probe the path')) {
    safe = 'the verifier does not probe the path'
  } else if (/^the seller answered HTTP ([1-5]\d{2})$/.test(raw)) {
    safe = raw
  } else if (raw.startsWith('the seller answered HTTP ')) {
    const status = parseHttpStatusFromText(raw) ?? (validatedStatus !== 200 ? validatedStatus : null)
    httpStatus = status
    safe = status !== null ? `the seller answered HTTP ${status}` : 'request failed'
  } else if (rawAuthFailure !== null && raw === rawAuthFailure) {
    safe = sanitizeResponseAuthFailure(raw) ?? 'ResponseAuth is not verified'
  } else if (/^request failed:\s*/i.test(raw)) {
    const inner = raw.replace(/^request failed:\s*/i, '')
    httpStatus = parseHttpStatusFromText(inner) ?? httpStatus
    safe = classifyFailureCategory({ text: inner, stopped: options?.stopped, side: 'seller' })
  } else if (
    RESPONSE_AUTH_CODES.has(raw)
    || /^(?:ResponseAuth\b|seller audit deadline exceeded while waiting for ResponseAuth$|verified ResponseAuth is missing\b|(?:request ID|seller peer ID|advertised service) mismatch\b)/.test(raw)
  ) {
    safe = sanitizeResponseAuthFailure(raw) ?? 'ResponseAuth is not verified'
  } else {
    httpStatus = parseHttpStatusFromText(raw) ?? httpStatus
    safe = classifyFailureCategory({
      text: raw,
      status: validatedStatus !== 200 ? validatedStatus : null,
      stopped: options?.stopped,
      side: 'seller',
    })
  }
  if (safe !== raw) {
    logFailure(options, safe)
    if (!(loggedAuthDebug && raw === rawAuthFailure)) {
      logDebugFailure(options, { category: safe, httpStatus })
    }
    record.failureReason = safe
  }
  return record
}

/**
 * Sanitizes a stored reference failure string into a structural verifier message, a validated HTTP
 * status, or an allowlisted failure category. Idempotent on already-sanitized values.
 */
export function sanitizeReferenceFailure(
  value: string | null,
  options?: SanitizeFailureOptions,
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
  const answeredHttp = /^the reference answered HTTP ([1-5]\d{2})$/.exec(trimmed)
  if (answeredHttp) {
    const status = validHttpStatus(Number(answeredHttp[1]))
    if (status !== null) return `the reference answered HTTP ${status}`
  }
  if (/^the reference could not be asked: (?:connection failed|the request timed out|the request was aborted|the audit was stopped|rate limited|payment lock timeout|request failed)$/.test(trimmed)) {
    return trimmed
  }
  let safe: string
  let httpStatus: number | null = null
  if (/^the reference answered from more than one provider(?:\s*\(|$)/.test(trimmed)) {
    safe = REFERENCE_MULTIPLE_PROVIDERS
  } else if (/^reference endpoint returned no text content(?::|$)/i.test(trimmed)) {
    safe = 'the reference returned no text content'
  } else {
    httpStatus = parseHttpStatusFromText(trimmed)
    safe = classifyFailureCategory({ text: trimmed, stopped: options?.stopped, side: 'reference' })
  }
  if (safe !== trimmed) {
    logFailure(options, safe)
    logDebugFailure(options, { category: safe, httpStatus })
  }
  return safe
}

/**
 * Normalizes a failed reference record using `sanitizeReferenceFailure`: returns the original reference
 * untouched when it already has a count or no failure string, otherwise replaces only its `failure`.
 */
export function sanitizeFailedReference<
  T extends { count: number | null; failure: string | null },
>(
  reference: T,
  options?: Pick<FailureLogOptions, 'onFailure' | 'onDebugFailure' | 'label'>,
): T {
  if (reference.count !== null || reference.failure === null) return reference
  const failure = sanitizeReferenceFailure(reference.failure, options)
  return failure === reference.failure ? reference : { ...reference, failure }
}

/**
 * Sanitizes a thrown reference-ask error into either a validated HTTP status or
 * `the reference could not be asked: <category>`, while sending the category to `options.onFailure`
 * and structured fields only to `options.onDebugFailure`.
 */
export function sanitizeReferenceError(error: unknown, options?: SanitizeFailureOptions): string {
  const { text, names, codes, status } = inspectError(error)
  const httpStatus = validHttpStatus(status) ?? parseHttpStatusFromText(text)
  let safe: string
  if (/^reference endpoint returned no text content(?::|$)/i.test(text.trim())) {
    safe = 'the reference returned no text content'
  } else if (httpStatus !== null) {
    safe = `the reference answered HTTP ${httpStatus}`
  } else {
    const category = classifyFailureCategory({ text, names, codes, status: null, stopped: options?.stopped, side: 'reference' })
    safe = `the reference could not be asked: ${category}`
  }
  logFailure(options, safe)
  logDebugFailure(options, {
    category: safe,
    httpStatus,
    errorName: names.find((name) => SAFE_ERROR_TOKEN.test(name)) ?? null,
    errorCode: codes.find((code) => SAFE_ERROR_TOKEN.test(code)) ?? null,
  })
  return safe
}

/** Sanitizes a thrown error into an allowlisted failure category and logs safe/debug channels separately. */
export function sanitizeThrownCategory(error: unknown, options?: SanitizeFailureOptions): string {
  const { text, names, codes, status } = inspectError(error)
  const httpStatus = validHttpStatus(status) ?? parseHttpStatusFromText(text)
  const safe = classifyFailureCategory({ text, names, codes, status, stopped: options?.stopped, side: 'crowd' })
  logFailure(options, safe)
  logDebugFailure(options, {
    category: safe,
    httpStatus,
    errorName: names.find((name) => SAFE_ERROR_TOKEN.test(name)) ?? null,
    errorCode: codes.find((code) => SAFE_ERROR_TOKEN.test(code)) ?? null,
  })
  return safe
}
