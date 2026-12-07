/**
 * A dispatch to one seller that finished: the buyer proxy's own result, also
 * what telemetry records for the attempt.
 *
 * `emptyAnswer`: the answer sent to the client had no text and no tool call.
 * `interrupted`: the answer never completed (a stream broke after its headers,
 * the seller's stream ended without its protocol's end signal, or the client
 * went away), so it is no proof the seller served the request; the value says
 * whose side the break was on.
 * `sellerInterruption`: why the seller interrupted it, where a stream did not
 * break: `missing-end-signal` (its stream ended without its protocol's end signal).
 * `clientAnswer`: how the answer the client got fell short where the checks
 * above do not say so, for answer attribution: `empty` (no body, no events,
 * or emptied by the protocol adapter) or `unfinished` (a stream that ended
 * without its protocol's end signal).
 */
export type CompletedPeerDispatch = {
  done: true
  emptyAnswer?: boolean
  interrupted?: 'seller' | 'buyer' | 'cancelled'
  sellerInterruption?: 'missing-end-signal'
  clientAnswer?: 'empty' | 'unfinished'
}
