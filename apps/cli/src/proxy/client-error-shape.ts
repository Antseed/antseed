import type { ServiceApiProtocol } from '@antseed/node'

/**
 * An error the buyer proxy writes itself (no seller wrote it), in the error shape of the API the client speaks.
 *
 * - Anthropic Messages: "The API always returns errors as JSON, with a top-level `error` object that always
 *   includes a `type` and `message` value. The response also includes a `request_id` field"
 *   (`{ type: 'error', error: { type, message }, request_id }`, the API errors page), `error.type` one of a fixed set.
 * - The OpenAI APIs: the error object `{ error: { message, type, param, code } }`.
 *
 * A body already in the client's shape is kept as it is, as is one whose `error` is no object (the payment
 * control messages), so writing a body through this twice changes nothing.
 */

type Json = Record<string, unknown>

/** The Messages API's error types, by HTTP status (the API errors page). */
const MESSAGES_ERROR_TYPES = new Set([
  'invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error',
  'conflict_error', 'request_too_large', 'rate_limit_error', 'api_error', 'timeout_error', 'overloaded_error',
])
const MESSAGES_ERROR_TYPE_BY_STATUS: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'conflict_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  504: 'timeout_error',
  529: 'overloaded_error',
}
/** Buyer error types the Messages set names otherwise. */
const MESSAGES_ERROR_TYPE_BY_OPENAI_TYPE: Record<string, string> = {
  model_not_found: 'not_found_error',
}

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

/** The Messages `error.type` for an error of `statusCode` the buyer typed `type`. */
export function messagesErrorType(statusCode: number, type?: unknown): string {
  if (typeof type === 'string' && MESSAGES_ERROR_TYPES.has(type)) return type
  if (typeof type === 'string' && MESSAGES_ERROR_TYPE_BY_OPENAI_TYPE[type]) return MESSAGES_ERROR_TYPE_BY_OPENAI_TYPE[type]!
  // "The API might also use this error type for other 4XX status codes not listed".
  return MESSAGES_ERROR_TYPE_BY_STATUS[statusCode] ?? (statusCode < 500 ? 'invalid_request_error' : 'api_error')
}

/**
 * `body` (JSON or plain text) as the error body a client of `protocol` reads, or null when it is one already, or
 * when `protocol` is not one of the three LLM APIs (whose clients read the body as it is).
 */
export function inClientErrorShape(protocol: ServiceApiProtocol | null, statusCode: number, body: Uint8Array, requestId: string): Json | null {
  const messages = protocol === 'anthropic-messages'
  if (!messages && protocol !== 'openai-chat-completions' && protocol !== 'openai-responses') return null
  const text = Buffer.from(body).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const json = asObject(parsed)
  if (json) {
    const error = asObject(json['error'])
    // Not an error object this can rewrite (a payment control message names its error as a string).
    if (!error) return null
    const messagesShaped = json['type'] === 'error'
    if (messages === messagesShaped) return null
    return messages
      ? { type: 'error', error: { ...error, type: messagesErrorType(statusCode, error['type']) }, request_id: requestId }
      : { error }
  }
  const message = text.trim() || `Request failed with status ${statusCode}.`
  return messages
    ? { type: 'error', error: { type: messagesErrorType(statusCode), message }, request_id: requestId }
    : { error: { message, type: statusCode < 500 ? 'invalid_request_error' : 'server_error', param: null, code: null } }
}
