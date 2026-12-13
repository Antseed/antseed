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
