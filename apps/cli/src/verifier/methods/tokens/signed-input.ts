import { canonicalJsonStringify } from '@antseed/fingerprints'
import { signedResponseInputUsage } from '@antseed/node/payments'
import { signedExchange } from '../shared/signed-seller-request.js'
import type { TokenizerSellerRequestV1 } from './tokenizer-precheck.js'
import { requestAsksOnly } from './tokenizer-request.js'

/**
 * How the tokenizer pre-check and the input overhead check read a stored request's signed input: one reader and its two
 * checks, so both checks interpret the same evidence the same way.
 */

/** What a stored request's signed response carries: the whole input as the buyer bills it, read as the run read it. */
export function signedUsage(request: TokenizerSellerRequestV1): { inputTokens: number | null; cachedInput: boolean; cache: Readonly<Record<string, number>> } {
  const preimages = request.responseAuth?.status === 'verified' ? request.responseAuth.signedPreimages : null
  return preimages ? signedResponseInputUsage(Buffer.from(preimages.responseBase64, 'base64')) : { inputTokens: null, cachedInput: false, cache: {} }
}

/**
 * Whether a request whose signed response gives a count or a cache was sent `content`, read from the request bytes the
 * seller signed with that response: so a count is the one the seller signed for the text the record compares, never one
 * it signed for another prompt. A request whose signed response gives neither measures nothing.
 */
export function signedFor(request: TokenizerSellerRequestV1, content: string, usage: ReturnType<typeof signedUsage>): boolean {
  if (usage.inputTokens === null && !usage.cachedInput) return true
  const exchange = signedExchange(request)
  return exchange !== null && requestAsksOnly(exchange.requestBody, content)
}

/** Whether a stored request's count and cache flag are the ones its kept signed response gives. */
export function signedAsStored(request: TokenizerSellerRequestV1, signed: ReturnType<typeof signedUsage>): boolean {
  // A stored cache is the signed one; a record from before it was kept has none, and then never cancels.
  const cacheAsSigned = request.cache === undefined || canonicalJsonStringify(request.cache) === canonicalJsonStringify(signed.cache)
  return signed.inputTokens === request.signedInputTokens && signed.cachedInput === request.cachedInput && cacheAsSigned
}
