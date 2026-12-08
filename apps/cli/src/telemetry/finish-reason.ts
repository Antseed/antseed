/**
 * Why a successful answer ended, read from the response's own finish or stop
 * reason, for telemetry only (never used to route or change a response).
 * Unrecognized shapes are `unknown`; an unfamiliar reason is `other`.
 */
import type { FinishReason } from './buyer.js'
import { readAnswerBody } from '../proxy/response-quality.js'

/** Why the answer ended; `unknown` when the body says nothing this recognizes. A stream is read whatever its length. */
export function finishReasonFromBody(contentType: string | undefined, body: Uint8Array): FinishReason {
  return readAnswerBody(contentType, body).finishReason
}
