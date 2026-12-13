/**
 * Who caused an upstream error, from the structured `code` and `type` that the
 * standard APIs put on it:
 *
 * - `request`: the request itself is at fault (invalid input, context
 *   overflow, a rejected prompt). Another seller is likely to refuse it too.
 * - `seller`: the seller or its upstream could not serve it (overload, server
 *   error, timeout, rate or capacity limit, its own credentials, account or
 *   model). Another seller may serve it.
 * - `unknown`: no positive evidence either way (an unfamiliar or missing code).
 *
 * Only the identifiers listed below count. An unfamiliar code is never
 * evidence against the seller: it stays `unknown`, so a new upstream rejection
 * needs no code change here. Free-form messages are never read.
 */
export type UpstreamErrorCause = 'request' | 'seller' | 'unknown';

/** The structured identifiers of one upstream error. */
export interface UpstreamErrorIdentity {
  code: string | null;
  type: string | null;
}

/** Identifiers of an invalid or rejected request: the error types and codes of the OpenAI and Anthropic APIs. */
const REQUEST_ERROR_IDS: ReadonlySet<string> = new Set([
  'invalid_request_error',
  'invalid_request',
  'context_length_exceeded',
  'model_context_window_exceeded',
  'max_tokens_exceeded',
  'request_too_large',
  'content_policy_violation',
  'invalid_prompt',
  'string_above_max_length',
  'bad_request',
  'unsupported_parameter',
  'invalid_value',
  'missing_required_parameter',
  'invalid_image',
  'invalid_image_format',
  'invalid_image_url',
  'image_too_large',
  'image_parse_error',
  'validation_error',
]);

/** Rate and request limits: capacity pressure that lifts by itself. */
const RATE_LIMIT_ERROR_IDS: ReadonlySet<string> = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'slow_down',
]);

/**
 * Failures on the seller's side. The error types and codes of the OpenAI and
 * Anthropic APIs (`api_error`, `overloaded_error`, `server_error`,
 * `rate_limit_exceeded`, `insufficient_quota`, `invalid_api_key`,
 * `authentication_error`, `permission_error`, `model_not_found`, ...), plus a
 * few widespread names for the same failures (`timeout`, `service_unavailable`,
 * `bad_gateway`, ...). The credential, account and model identifiers are about
 * the seller's own upstream access, never the buyer's.
 */
const SELLER_ERROR_IDS: ReadonlySet<string> = new Set([
  // Overload and server errors.
  'overloaded',
  'overloaded_error',
  'server_is_overloaded',
  'engine_overloaded',
  'model_overloaded',
  'capacity_exceeded',
  'server_error',
  'api_error',
  'internal_error',
  'service_unavailable',
  'unavailable',
  'bad_gateway',
  'gateway_timeout',
  'timeout',
  'timeout_error',
  // Rate limits.
  ...RATE_LIMIT_ERROR_IDS,
  // The seller's own account, credentials and model access.
  'insufficient_quota',
  'billing_error',
  'credit_balance_exhausted',
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'model_not_found',
]);

const HTTP_STATUS_ID = /^\d{3}$/;

function normalizeId(value: string | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * An HTTP status used as an error code (some upstreams put `429` or `503` in
 * `code`): a rate limit, a timeout or a server error is the seller's; a bad,
 * too large or unprocessable request is the request's; any other is unknown.
 */
function causeOfHttpStatus(status: number): UpstreamErrorCause {
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return 'seller';
  if (status === 400 || status === 413 || status === 422) return 'request';
  return 'unknown';
}

function causeOfId(id: string): UpstreamErrorCause {
  if (HTTP_STATUS_ID.test(id)) return causeOfHttpStatus(Number(id));
  if (REQUEST_ERROR_IDS.has(id)) return 'request';
  if (SELLER_ERROR_IDS.has(id)) return 'seller';
  return 'unknown';
}

function isRateLimitId(id: string): boolean {
  return RATE_LIMIT_ERROR_IDS.has(id) || id === '429';
}

/** Who caused an upstream error, and whether it is a seller's rate or request limit. */
export interface UpstreamErrorClassification {
  cause: UpstreamErrorCause;
  /** A seller-caused rate or request limit: capacity pressure that lifts by itself, like an HTTP 429. */
  rateLimited: boolean;
}

/**
 * Classifies an upstream error by exact match of its normalized `code` and
 * `type`, in one pass. A listed identifier on either side decides when the
 * other is unfamiliar; a request identifier on one side and a seller
 * identifier on the other contradict each other and stay `unknown`. Only a
 * seller-caused error can be rate-limited.
 */
export function classifyUpstreamErrorDetails(error: UpstreamErrorIdentity): UpstreamErrorClassification {
  const code = normalizeId(error.code);
  const type = normalizeId(error.type);
  const byCode = causeOfId(code);
  // A missing model is a seller availability issue wrapped as a generic bad request.
  const byType = code === 'model_not_found' && type === 'invalid_request_error' ? 'unknown' : causeOfId(type);
  const cause = byCode === 'unknown' ? byType : byType === 'unknown' || byType === byCode ? byCode : 'unknown';
  return { cause, rateLimited: cause === 'seller' && (isRateLimitId(code) || isRateLimitId(type)) };
}

/** Who caused an upstream error (`classifyUpstreamErrorDetails`). */
export function classifyUpstreamError(error: UpstreamErrorIdentity): UpstreamErrorCause {
  return classifyUpstreamErrorDetails(error).cause;
}

/** An error `code`: a non-empty string, or an integer (an HTTP status some upstreams use) as its decimal string. */
export function errorCodeOf(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return null;
}
