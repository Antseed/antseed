import type { SellerStreamVerdict, StreamAnswerState } from './response-quality.js'

/**
 * A dispatch to one seller that finished: the buyer proxy's own result, also
 * what telemetry records for the attempt.
 *
 * - `completed`: a reply was sent (an answer, or an error status the reply
 *   carries itself).
 * - `empty`: the answer had no text and no tool call.
 * - `accepted-job`: the seller accepted a Responses background job that has
 *   not ended. No answer yet, and no failure: retrying would start another job.
 * - `incomplete-client-answer`: the answer the client got was incomplete, but
 *   dispatch did not classify it as a seller interruption. Used for answer
 *   attribution: `empty` (no body, no events, or emptied by the protocol
 *   adapter) or `unfinished` (a stream that ended without its protocol's end
 *   signal).
 * - `seller-interrupted`: the seller never completed the answer, so it is no
 *   proof it served the request: `stream-error` (its stream broke after its
 *   headers, or carried an error event) or `missing-end-signal` (its stream
 *   ended without its protocol's end signal).
 * - `buyer-interrupted`: the buyer's own side broke the stream.
 * - `cancelled`: the client went away, or the upstream cancelled a Responses job.
 */
export type CompletedPeerDispatch =
  | { done: true; outcome: 'completed' }
  | { done: true; outcome: 'empty' }
  | { done: true; outcome: 'accepted-job' }
  | { done: true; outcome: 'incomplete-client-answer'; reason: 'empty' | 'unfinished' }
  | { done: true; outcome: 'seller-interrupted'; reason: 'stream-error' | 'missing-end-signal' }
  | { done: true; outcome: 'buyer-interrupted' | 'cancelled' }

/** Whose side broke an answer that never completed; null for one that did. */
export function dispatchInterruption(result: CompletedPeerDispatch): 'seller' | 'buyer' | 'cancelled' | null {
  switch (result.outcome) {
    case 'seller-interrupted': return 'seller'
    case 'buyer-interrupted': return 'buyer'
    case 'cancelled': return 'cancelled'
    case 'completed':
    case 'empty':
    case 'accepted-job':
    case 'incomplete-client-answer':
      return null
  }
}

/**
 * How a dispatch whose seller started streaming with a success status
 * finished, from the seller's verdict (`classifySellerStream`) and
 * what each side's stream amounted to. `states` is null when the answer is
 * not checked further (not a completion, or not a stream that started well).
 */
export function completedStreamDispatch(
  sellerVerdict: SellerStreamVerdict,
  states: { seller: StreamAnswerState; client: StreamAnswerState } | null,
): CompletedPeerDispatch {
  if (sellerVerdict === 'error') return { done: true, outcome: 'seller-interrupted', reason: 'stream-error' }
  if (sellerVerdict === 'unfinished') return { done: true, outcome: 'seller-interrupted', reason: 'missing-end-signal' }
  if (sellerVerdict === 'empty') return { done: true, outcome: 'empty' }
  if (states === null) return { done: true, outcome: 'completed' }
  if (states.client === 'empty' || states.client === 'no_events') return { done: true, outcome: 'incomplete-client-answer', reason: 'empty' }
  // An adapter ends a stream the seller left unfinished, so the seller's own end signal is required too.
  if (states.client === 'unfinished' || states.seller === 'unfinished') return { done: true, outcome: 'incomplete-client-answer', reason: 'unfinished' }
  return { done: true, outcome: 'completed' }
}

/**
 * How a buffered dispatch that is being returned to the client finished, in
 * precedence order: an accepted background job, a native SSE stream error, a
 * cancelled job, a recognized empty answer, an incomplete client reply, or a
 * completed reply.
 */
export function completedBufferedDispatch(outcome: {
  acceptedJob: boolean
  streamError: boolean
  cancelled: boolean
  recognizedEmptyAnswer: boolean
  incompleteClientEmpty: boolean
}): CompletedPeerDispatch {
  if (outcome.acceptedJob) return { done: true, outcome: 'accepted-job' }
  if (outcome.streamError) return { done: true, outcome: 'seller-interrupted', reason: 'stream-error' }
  if (outcome.cancelled) return { done: true, outcome: 'cancelled' }
  if (outcome.recognizedEmptyAnswer) return { done: true, outcome: 'empty' }
  if (outcome.incompleteClientEmpty) return { done: true, outcome: 'incomplete-client-answer', reason: 'empty' }
  return { done: true, outcome: 'completed' }
}
