import test from 'node:test'
import assert from 'node:assert/strict'
import { extractStreamErrorDetails } from '@antseed/api-adapter'
import { streamFailurePolicy, type StreamFailureEvidence, type StreamFailurePolicy } from './stream-failure-policy.js'

/** The evidence a stream gives with one parsed JSON error payload, read as the tracker reads it. */
const parsed = (error: Record<string, unknown>, contentDelivered = false): StreamFailureEvidence => ({
  error: extractStreamErrorDetails({ error }),
  contentDelivered,
})
/** No structured JSON error: a transport cut, a premature EOF, or an error event in plain text or with no payload. */
const noJsonError = (contentDelivered = false): StreamFailureEvidence => ({ error: null, contentDelivered })

const POOL_SELLER: StreamFailurePolicy = { retry: 'pool', attribution: 'seller', rateLimited: false }
const POOL_RATE_LIMITED: StreamFailurePolicy = { retry: 'pool', attribution: 'seller', rateLimited: true }
const COMPARE_NEUTRAL: StreamFailurePolicy = { retry: 'compare', attribution: 'neutral', rateLimited: false }
const COMPARE_COMPARE: StreamFailurePolicy = { retry: 'compare', attribution: 'compare', rateLimited: false }
const FORWARD_SELLER: StreamFailurePolicy = { retry: 'forward', attribution: 'seller', rateLimited: false }
const FORWARD_RATE_LIMITED: StreamFailurePolicy = { retry: 'forward', attribution: 'seller', rateLimited: true }
const FORWARD_NEUTRAL: StreamFailurePolicy = { retry: 'forward', attribution: 'neutral', rateLimited: false }
const FORWARD_COMPARE: StreamFailurePolicy = { retry: 'forward', attribution: 'compare', rateLimited: false }

const table: Array<[string, StreamFailureEvidence, StreamFailurePolicy]> = [
  // Seller-caused: the whole eligible pool, counted against the seller.
  ['overload code', parsed({ code: 'server_is_overloaded' }), POOL_SELLER],
  ['overloaded_error type', parsed({ type: 'overloaded_error' }), POOL_SELLER],
  ['server error', parsed({ code: 'server_error' }), POOL_SELLER],
  ['unknown code with a listed seller type', parsed({ code: 'vendor_capacity', type: 'api_error' }), POOL_SELLER],
  ['numeric 503 code', parsed({ code: 503 }), POOL_SELLER],
  ['numeric 408 code', parsed({ code: 408, message: 'slow upstream' }), POOL_SELLER],
  // Rate limits: still the pool, but busy rather than broken.
  ['rate_limit_exceeded', parsed({ code: 'rate_limit_exceeded' }), POOL_RATE_LIMITED],
  ['rate_limit_error type', parsed({ type: 'rate_limit_error' }), POOL_RATE_LIMITED],
  ['slow_down', parsed({ code: 'slow_down' }), POOL_RATE_LIMITED],
  ['numeric 429 code', parsed({ code: 429, message: 'too many requests' }), POOL_RATE_LIMITED],
  // Request-caused: one comparison, counted for no one.
  ['context_length_exceeded', parsed({ code: 'context_length_exceeded' }), COMPARE_NEUTRAL],
  ['invalid_request_error type', parsed({ type: 'invalid_request_error' }), COMPARE_NEUTRAL],
  ['unknown code with invalid_request_error type', parsed({ code: 'vendor_custom_rule', type: 'invalid_request_error' }), COMPARE_NEUTRAL],
  ['numeric 400 code', parsed({ code: 400 }), COMPARE_NEUTRAL],
  // Unknown: one comparison, counted against the seller only once a later seller serves.
  ['unfamiliar vendor code', parsed({ code: 'unknown_vendor_code' }), COMPARE_COMPARE],
  ['private policy code', parsed({ code: 'custom_policy_code' }), COMPARE_COMPARE],
  ['contradictory request code and seller type', parsed({ code: 'context_length_exceeded', type: 'server_error' }), COMPARE_COMPARE],
  ['seller credential code with a request type', parsed({ code: 'invalid_api_key', type: 'invalid_request_error' }), COMPARE_COMPARE],
  ['code-less message only', parsed({ message: 'server overloaded' }), COMPARE_COMPARE],
  ['unlisted numeric code', parsed({ code: 404 }), COMPARE_COMPARE],
  ['JSON error event with an empty payload (`event: error` + `data: {}`)', { error: extractStreamErrorDetails({}, 'error'), contentDelivered: false }, COMPARE_COMPARE],
  // No structured JSON error: a broken stream, the seller's, through the whole pool.
  ['plain-text error frame or a missing error payload', noJsonError(), POOL_SELLER],
  // After content nothing is retried. A request-caused error is neutral; a rate
  // limit is busy; a structured error of unknown cause counts only once a later
  // seller serves; a drop or a known seller error stays the seller's.
  ['transport cut after content', noJsonError(true), FORWARD_SELLER],
  ['unknown error after content', parsed({ code: 'unknown_vendor_code' }, true), FORWARD_COMPARE],
  ['code-less error after content', parsed({ message: 'something went wrong' }, true), FORWARD_COMPARE],
  ['overload after content', parsed({ code: 'server_is_overloaded' }, true), FORWARD_SELLER],
  ['rate limit after content', parsed({ code: 'rate_limit_exceeded' }, true), FORWARD_RATE_LIMITED],
  ['numeric 429 after content', parsed({ code: 429 }, true), FORWARD_RATE_LIMITED],
  ['request error after content', parsed({ code: 'context_length_exceeded' }, true), FORWARD_NEUTRAL],
]

for (const [label, evidence, expected] of table) {
  test(`streamFailurePolicy: ${label}`, () => {
    assert.deepEqual(streamFailurePolicy(evidence), expected)
  })
}

test('streamFailurePolicy reads only the computed cause and rate limit, never the message', () => {
  const details = extractStreamErrorDetails({ error: { message: 'context_length_exceeded: rate_limit_exceeded' } })
  assert.deepEqual(details, { code: null, type: null, message: 'context_length_exceeded: rate_limit_exceeded', cause: 'unknown', rateLimited: false })
  assert.deepEqual(streamFailurePolicy({ error: details, contentDelivered: false }), COMPARE_COMPARE)
})
