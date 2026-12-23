import { decodeHttpResponse } from '@antseed/node'
import { coveredByFreeAllowance } from '../../../proxy/telemetry.js'
import type { SignedSellerRequestV1 } from './signed-seller-request.js'

/**
 * Whether the seller's verified signed response preimage carries the free-allowance coverage header
 * (`x-antseed-free-tier: covered`, set by the seller before ResponseAuth signing and honoured by buyer-core
 * `isCoveredByFreeAllowance`). Derived directly from stored signed bytes so live judging and replay agree.
 */
export function signedFreeAllowance(request: Pick<SignedSellerRequestV1, 'responseAuth'>): boolean {
  const preimages = request.responseAuth?.status === 'verified' ? request.responseAuth.signedPreimages : null
  if (!preimages) return false
  try {
    const answered = decodeHttpResponse(Buffer.from(preimages.responseBase64, 'base64'))
    return coveredByFreeAllowance(answered.headers)
  } catch {
    return false
  }
}

/**
 * Whether the buyer paid for a request's input or output: not under the seller's free allowance, and billed at a price
 * above 0. A request without a recorded price does not count as paid.
 */
export function paidRequest(
  request: Pick<SignedSellerRequestV1, 'attemptCosts' | 'responseAuth'>, price: 'inputUsdPerMillion' | 'outputUsdPerMillion',
): boolean {
  return !signedFreeAllowance(request) && (request.attemptCosts.at(-1)?.[price] ?? 0) > 0
}
