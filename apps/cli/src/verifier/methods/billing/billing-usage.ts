import { extractUsage } from '@antseed/api-adapter'
import { decodeHttpRequest, decodeHttpResponse, usageForBilling } from '@antseed/node'
import { promptTokensOfBody } from '@antseed/node/payments'
import { isRecord, parseObject, readOutput } from '../shared/output-usage.js'
import type { VerifierProbePath } from '../shared/signed-seller-request.js'

/**
 * The billing check's reading of one seller-signed request and answer, in any of the three API shapes the verifier
 * probes natively (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`). Every count is read exactly as the buyer
 * bills it (`extractUsage` in `@antseed/api-adapter`, through `usageForBilling`), and agrees with the strict byte
 * reader of the signed input (`promptTokensOfBody`) and with the output reader of the output checks (`readOutput`).
 * One pure function, so the auditor that asked, `verifier submit` and a confirming auditor read the same numbers.
 */
export interface SignedBillingReadingV1 {
  shape: 'chat' | 'messages' | 'responses'
  /** Total billed input tokens (fresh + cache write + cache read), equal to `promptTokensOfBody`. */
  totalInput: number
  /** Input tokens billed at the input price: `totalInput - cachedRead`, never below zero (`extractUsage`'s fresh input). */
  freshInput: number
  /** Cached input tokens as the seller reports them. The buyer pays the cached input price for them, up to `totalInput`. */
  cachedRead: number
  /** Cache creation tokens (billed at the input price, inside `freshInput`). */
  cacheWrite: number
  /** Billed output tokens (`completion_tokens`, else `output_tokens`). */
  outputTokens: number
  /** Itemised reasoning tokens (`completion_tokens_details` / `output_tokens_details`); null when none is itemised. */
  reasoningTokens: number | null
  /** The answer shows reasoning in any form: an itemised count above zero, a reasoning field, a thinking block, a reasoning item. */
  reasoningMarker: boolean
  /** The visible answer (thinking and reasoning excluded); null when unreadable or more than one answer. */
  visibleText: string | null
  /** The model stopped on its own (`stop`, `end_turn`, `completed`), not on the limit or a filter. */
  finished: boolean
  /** The usage carries a cache member, even a zero one. */
  cacheFields: boolean
}

/** The usage counts of one signed answer, read as the buyer bills them; null when they cannot be read strictly. */
export interface SignedUsageCountsV1 {
  totalInput: number
  freshInput: number
  cachedRead: number
  cacheWrite: number
  outputTokens: number
  /** `prompt_tokens` or a Responses `input_tokens_details.cached_tokens` makes the read a part of the total. */
  subset: boolean
  cacheFields: boolean
}

/** The API shape each probe path is answered in. */
export const BILLING_SHAPE_OF_PATH: Readonly<Record<VerifierProbePath, SignedBillingReadingV1['shape']>> = Object.freeze({
  '/v1/chat/completions': 'chat',
  '/v1/messages': 'messages',
  '/v1/responses': 'responses',
})

/** The seller-signed exchange as `signedExchange` decodes it. */
export interface SignedBillingExchange {
  requestPath: string
  requestBody: Uint8Array
  response: { statusCode: number; body: Uint8Array }
}

/**
 * Reads the encoded preimages a verified ResponseAuth signed (`antseed-http-codec-v1`). Null when they do not decode,
 * or when `readBillingExchange` has no reading.
 */
export function readSignedBillingUsage(requestPreimage: Uint8Array, responsePreimage: Uint8Array): SignedBillingReadingV1 | null {
  let exchange: SignedBillingExchange
  try {
    const sent = decodeHttpRequest(requestPreimage)
    const answered = decodeHttpResponse(responsePreimage)
    exchange = { requestPath: sent.path, requestBody: sent.body, response: { statusCode: answered.statusCode, body: answered.body } }
  } catch {
    return null
  }
  return readBillingExchange(exchange)
}

/**
 * Reads one decoded exchange. Fails closed (null) on anything two readers could read differently, or that is no
 * billed answer: a status other than 200, a body that is not exactly one JSON object in strict UTF-8 (a stream, a cut
 * body, text after it), a repeated member name anywhere, an escaped member name anywhere, an error sent with 200, a
 * path other than the three probe paths or an answer of another shape than its path, a usage count that is not a
 * whole number (null counts as absent), and any disagreement between this reading, the buyer's billing reading and
 * the strict byte reader of the signed input.
 */
export function readBillingExchange(exchange: SignedBillingExchange): SignedBillingReadingV1 | null {
  const shape = shapeOfPath(exchange.requestPath)
  if (shape === null || exchange.response.statusCode !== 200) return null
  const body = exchange.response.body
  const counts = readSignedUsageCounts(body)
  if (!counts) return null
  const output = readOutput(exchange.requestBody, exchange.response)
  if (output.shape !== shape || output.billedOutputTokens === null || output.estimated) return null
  if (output.billedOutputTokens !== counts.outputTokens) return null
  // The buyer's own billing reading of the same bytes: the same input, read and output, or no reading.
  const billed = usageForBilling(exchange.requestBody, exchange.response)
  if (billed.estimated
    || billed.usage.inputTokens !== counts.totalInput
    || billed.usage.cachedInputTokens !== Math.min(counts.cachedRead, counts.totalInput)
    || billed.usage.freshInputTokens !== counts.freshInput
    || billed.usage.outputTokens !== counts.outputTokens) return null
  return {
    shape,
    totalInput: counts.totalInput,
    freshInput: counts.freshInput,
    cachedRead: counts.cachedRead,
    cacheWrite: counts.cacheWrite,
    outputTokens: counts.outputTokens,
    reasoningTokens: output.reasoningTokens,
    reasoningMarker: output.reasoningMarker,
    visibleText: output.text,
    finished: output.finished,
    cacheFields: counts.cacheFields,
  }
}

/** The usage members read, directly inside `usage`, and inside its details objects. */
const USAGE_COUNTS = [
  'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_cache_hit_tokens',
] as const
const DETAIL_COUNTS = ['cached_tokens', 'cache_write_tokens'] as const

/** Reads an already-validated whole count field without string-keyed map lookups. */
function validatedCount(value: unknown): number | undefined {
  const parsed = wholeCount(value)
  return parsed === false ? undefined : parsed
}

/**
 * The usage counts of one answer body, read exactly as `extractUsage` bills them, from the top-level `usage` only.
 * Chat Completions: `prompt_tokens` is the whole input and the read (`prompt_tokens_details.cached_tokens`, or a
 * top-level `cache_read_input_tokens` / `prompt_cache_hit_tokens`, the larger) is a part of it. Responses:
 * `input_tokens` is the whole input when `cached_tokens` is in either details object (even zero or null), and the
 * read is that member. Messages: `input_tokens` is fresh only, and `cache_creation_input_tokens` and the read are
 * added. The total must equal `promptTokensOfBody` of the same bytes. Null when there is no strict reading.
 */
export function readSignedUsageCounts(body: Uint8Array): SignedUsageCountsV1 | null {
  if (!strictJsonMembers(body)) return null
  const strictInput = promptTokensOfBody(body)
  if (strictInput === null) return null
  const answer = parseObject(body)
  if (!answer || (answer['error'] !== undefined && answer['error'] !== null)) return null
  const usage = answer['usage']
  if (!isRecord(usage)) return null
  const detailObject = (key: 'prompt_tokens_details' | 'input_tokens_details'): Record<string, unknown> | null => {
    const value = usage[key]
    if (value === undefined || value === null) return {}
    return isRecord(value) ? value : null
  }
  const promptDetails = detailObject('prompt_tokens_details')
  const inputDetails = detailObject('input_tokens_details')
  if (!promptDetails || !inputDetails) return null
  for (const key of USAGE_COUNTS) {
    if (wholeCount(usage[key]) === false) return null
  }
  for (const detail of [promptDetails, inputDetails]) {
    for (const key of DETAIL_COUNTS) {
      if (wholeCount(detail[key]) === false) return null
    }
  }
  const promptTokens = validatedCount(usage['prompt_tokens'])
  const inputTokens = validatedCount(usage['input_tokens'])
  const completionTokens = validatedCount(usage['completion_tokens'])
  const outputTokens = validatedCount(usage['output_tokens'])
  // An input and an output count must be there: `extractUsage` reads a missing one as 0.
  if ((promptTokens ?? inputTokens) === undefined) return null
  if ((completionTokens ?? outputTokens) === undefined) return null
  // The counts are what `extractUsage` bills of these accepted members; the verifier only decides which bytes pass.
  const extracted = extractUsage(answer)
  if (!Number.isSafeInteger(extracted.inputTokens) || extracted.inputTokens !== strictInput) return null
  // As `extractUsage`: `prompt_tokens`, or a `cached_tokens` in either details object, whatever its value (including
  // null), makes the input count the whole input.
  const subset = promptTokens !== undefined || promptDetails['cached_tokens'] !== undefined || inputDetails['cached_tokens'] !== undefined
  const cacheWrite = subset
    ? (validatedCount(promptDetails['cache_write_tokens']) ?? validatedCount(inputDetails['cache_write_tokens']) ?? 0)
    : (validatedCount(usage['cache_creation_input_tokens']) ?? 0)
  // `extractUsage` caps the read at the whole input. A larger one is a finding (`CACHED_ABOVE_INPUT`), so it is kept here.
  const cachedRead = Math.max(
    validatedCount(promptDetails['cached_tokens']) ?? validatedCount(inputDetails['cached_tokens']) ?? 0,
    validatedCount(usage['cache_read_input_tokens']) ?? validatedCount(usage['prompt_cache_hit_tokens']) ?? 0,
  )
  if (extracted.cachedInputTokens !== Math.min(cachedRead, extracted.inputTokens)) return null
  const cacheFields = 'cached_tokens' in promptDetails || 'cached_tokens' in inputDetails
    || 'cache_write_tokens' in promptDetails || 'cache_write_tokens' in inputDetails
    || 'cache_read_input_tokens' in usage || 'prompt_cache_hit_tokens' in usage || 'cache_creation_input_tokens' in usage
  return {
    totalInput: extracted.inputTokens,
    freshInput: extracted.freshInputTokens,
    cachedRead,
    cacheWrite,
    outputTokens: extracted.outputTokens,
    subset,
    cacheFields,
  }
}

/** The shape a probe path is answered in; null for any other path (a query string included). */
export function shapeOfPath(path: string): SignedBillingReadingV1['shape'] | null {
  return Object.prototype.hasOwnProperty.call(BILLING_SHAPE_OF_PATH, path)
    ? BILLING_SHAPE_OF_PATH[path as VerifierProbePath]
    : null
}

/** A usage count: undefined when absent or null, the number when a non-negative safe integer, false otherwise. */
function wholeCount(value: unknown): number | undefined | false {
  if (value === undefined || value === null) return undefined
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : false
}

/**
 * Whether every object member name in the JSON bytes is written without an escape and appears once in its object.
 * JSON readers disagree on a repeated member (most keep the last, some the first) and a byte reader cannot see what an
 * escaped name decodes to, so a signed body with either has no reading. This checks member names, not full JSON syntax;
 * callers must still parse the body with `parseObject`.
 */
export function strictJsonMembers(body: Uint8Array): boolean {
  try {
    return membersOnceUnescaped(body)
  } catch {
    return false
  }
}

const NAME_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function membersOnceUnescaped(body: Uint8Array): boolean {
  // One frame per open object or array: the member names seen, for objects; null for arrays.
  const frames: Array<Set<string> | null> = []
  // Whether the next string in the innermost object is a member name.
  let expectName = false
  let i = 0
  const n = body.length
  while (i < n) {
    const c = body[i]!
    if (c === 0x7b) { // {
      frames.push(new Set())
      expectName = true
      i++
    } else if (c === 0x5b) { // [
      frames.push(null)
      expectName = false
      i++
    } else if (c === 0x7d || c === 0x5d) { // } ]
      const frame = frames.pop()
      if (frame === undefined || (c === 0x7d) !== (frame !== null)) return false
      expectName = false
      i++
    } else if (c === 0x2c) { // ,
      const top = frames[frames.length - 1]
      if (top === undefined) return false
      expectName = top !== null
      i++
    } else if (c === 0x22) { // "
      let j = i + 1
      let escaped = false
      while (j < n && body[j] !== 0x22) {
        if (body[j] === 0x5c) { escaped = true; j += 2 } else j++
      }
      if (j >= n) return false
      if (expectName) {
        if (escaped) return false
        const frame = frames[frames.length - 1]
        if (!frame) return false
        const name = NAME_DECODER.decode(body.subarray(i + 1, j))
        if (frame.has(name)) return false
        frame.add(name)
        expectName = false
      }
      i = j + 1
    } else {
      i++
    }
  }
  return frames.length === 0
}
