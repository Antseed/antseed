/**
 * A dispatch to one seller that finished: the buyer proxy's own result, also
 * what telemetry records for the attempt.
 *
 * - `completed`: a reply was sent (an answer, or an error status the reply
 *   carries itself).
 * - `empty`: the answer had no text and no tool call.
 * - `incomplete-client-answer`: the seller's answer was whole, but the answer
 *   the client got fell short, for answer attribution: `empty` (no body, no
 *   events, or emptied by the protocol adapter) or `unfinished` (a stream that
 *   ended without its protocol's end signal).
 * - `seller-interrupted`: the seller never completed the answer, so it is no
 *   proof it served the request: `stream-error` (its stream broke after its
 *   headers, or carried an error event) or `missing-end-signal` (its stream
 *   ended without its protocol's end signal).
 * - `buyer-interrupted`: the buyer's own side broke the stream.
 * - `cancelled`: the client went away.
 */
export type CompletedPeerDispatch =
  | { done: true; outcome: 'completed' }
  | { done: true; outcome: 'empty' }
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
    case 'incomplete-client-answer':
      return null
  }
}
