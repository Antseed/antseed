/**
 * Why a successful answer ended, read from the response's own finish or stop
 * reason, for telemetry only (never used to route or change a response).
 * Unrecognized shapes are `unknown`; an unfamiliar reason is `other`.
 */
import type { FinishReason } from './buyer.js'
import {
  finishReasonOfEvent,
  isSseContentType,
  MAX_INSPECTED_ANSWER_BYTES,
  SseStreamTracker,
} from '../proxy/response-quality.js'

export { normalizeFinishReason } from '../proxy/response-quality.js'

/** Why the answer ended; `unknown` when the body says nothing this recognizes. A stream is read whatever its length. */
export function finishReasonFromBody(contentType: string | undefined, body: Uint8Array): FinishReason {
  if (isSseContentType(contentType)) {
    const tracker = new SseStreamTracker(contentType)
    tracker.feed(body)
    return tracker.finish().finishReason
  }
  if (body.length === 0 || body.length > MAX_INSPECTED_ANSWER_BYTES) return 'unknown'
  try {
    const parsed = JSON.parse(Buffer.from(body).toString('utf8')) as unknown
    const event = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
    return (event && finishReasonOfEvent(event)) ?? 'unknown'
  } catch {
    return 'unknown'
  }
}
