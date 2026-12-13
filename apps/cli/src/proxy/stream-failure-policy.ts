import type { StreamErrorDetails } from '@antseed/api-adapter'

/**
 * What the buyer proxy does about a seller's stream that failed or ended early.
 *
 * - `retry`: `pool` fails over through every eligible seller; `compare` asks
 *   one more seller only while the request's single comparison is unused, and
 *   otherwise forwards the seller's own error intact; `forward` never retries.
 * - `attribution`, whom the failure counts against:
 *   - `seller`: the seller, at once (router result, peer health) and among the
 *     request's failed sellers even when no other seller serves it.
 *   - `compare`: the seller only once a later seller serves the same request,
 *     like an HTTP client error; never at once, and never when none serves it.
 *   - `neutral`: no one, whoever serves the request.
 * - `rateLimited`: a seller-caused rate or capacity limit, recorded like an
 *   HTTP 429 (busy, half weight, counted only when another seller serves it)
 *   rather than a broken seller.
 */
export interface StreamFailurePolicy {
  retry: 'pool' | 'compare' | 'forward'
  attribution: 'seller' | 'compare' | 'neutral'
  rateLimited: boolean
}

/** What the stream showed about its failure. */
export interface StreamFailureEvidence {
  /**
   * The upstream error, only when the stream carried a structured JSON error
   * payload (`event: error` with a JSON `data:`, `response.failed`, an inline
   * `{ error }`), even one with no code. Null for everything else: a transport
   * interruption, a premature EOF, a missing end signal, an error event whose
   * payload is plain text or never arrived. Those are the seller's broken stream.
   */
  error: Pick<StreamErrorDetails, 'cause' | 'rateLimited'> | null
  /** Content reached the stream before the failure, so it can no longer be retried. */
  contentDelivered: boolean
}

/**
 * Decides retry and attribution for one failed stream. Pure: no budgets, no
 * router and no health state; the proxy applies the decision.
 */
export function streamFailurePolicy(evidence: StreamFailureEvidence): StreamFailurePolicy {
  const { error, contentDelivered } = evidence
  switch (error?.cause) {
    case 'request': return { retry: contentDelivered ? 'forward' : 'compare', attribution: 'neutral', rateLimited: false }
    case 'unknown': return { retry: contentDelivered ? 'forward' : 'compare', attribution: 'compare', rateLimited: false }
    default: return { retry: contentDelivered ? 'forward' : 'pool', attribution: 'seller', rateLimited: error?.rateLimited === true }
  }
}
