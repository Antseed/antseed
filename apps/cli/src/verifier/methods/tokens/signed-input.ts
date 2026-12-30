import { canonicalJsonStringify } from '@antseed/fingerprints'
import { signedResponseInputTokensBeforeDetailsSubset, signedResponseInputUsage } from '@antseed/node/payments'
import { sendSignedRequest, signedExchange, type SignedSellerRequestInput } from '../shared/signed-seller-request.js'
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

/** How a stored count is read from its signed response: as this CLI reads it, or as a CLI from before the details subset did. */
export type SignedCountReading = 'current' | 'beforeDetailsSubset'

/** A stored request's signed input tokens as a CLI from before the details subset read them; null with no verified response. */
function olderSignedInputTokens(request: TokenizerSellerRequestV1): number | null {
  const preimages = request.responseAuth?.status === 'verified' ? request.responseAuth.signedPreimages : null
  return preimages ? signedResponseInputTokensBeforeDetailsSubset(Buffer.from(preimages.responseBase64, 'base64')) : null
}

const EMPTY_SIGNED_USAGE: ReturnType<typeof signedUsage> = { inputTokens: null, cachedInput: false, cache: {} }

/** Whether a request's verified signed bytes carry only `content` (`requestAsksOnly`). */
export function signedRequestMatches(request: TokenizerSellerRequestV1, content: string): boolean {
  const exchange = signedExchange(request)
  return exchange !== null && requestAsksOnly(exchange.requestBody, content)
}

/**
 * Checks a stored request against its verified signed exchange for `content`: returns `'mismatch'` when stored
 * usage was taken from a signed request that does not match `content`, `'usage'` when the stored count/cache does not
 * match the signed response, or `null` when it holds. A verified exchange whose signed request does not match `content`
 * (for example, an encrypted or rewritten request) carries no usable count and is valid only when stored unmeasured.
 * The count is read by `reading`; a tokenizer record is checked as a whole under one reading.
 */
export function checkSignedInput(
  request: TokenizerSellerRequestV1, content: string, reading: SignedCountReading = 'current',
): 'usage' | 'mismatch' | null {
  const matches = signedRequestMatches(request, content)
  const usage = !matches ? EMPTY_SIGNED_USAGE
    : reading === 'current' ? signedUsage(request) : { ...signedUsage(request), inputTokens: olderSignedInputTokens(request) }
  if (signedAsStored(request, usage)) return null
  const hasVerifiedPreimages = request.responseAuth?.status === 'verified' && request.responseAuth.signedPreimages != null
  if (!matches && hasVerifiedPreimages && (request.signedInputTokens !== null || request.cachedInput || request.cache !== undefined)) {
    return 'mismatch'
  }
  return 'usage'
}

/** Whether a stored request's count and cache flag are the ones its kept signed response gives. */
export function signedAsStored(request: TokenizerSellerRequestV1, signed: ReturnType<typeof signedUsage>): boolean {
  // A stored cache is the signed one; a record from before it was kept has none, and then never cancels.
  const cacheAsSigned = request.cache === undefined || canonicalJsonStringify(request.cache) === canonicalJsonStringify(signed.cache)
  return signed.inputTokens === request.signedInputTokens && signed.cachedInput === request.cachedInput && cacheAsSigned
}

/**
 * One request of a text to a seller (`sendSignedRequest`), as the tokenizer pre-check and the input overhead check send
 * it: a try is enough only when the signed request matches `content` and the response the seller signed reports its
 * input tokens, which are stored exactly as the validators read the kept bytes again, also when there is no count (a
 * response can report cached input and no count that can be read). `onRecord` is told the request's record before its
 * first try (it fills as tries leave and answers come back); `onSend` each time a try leaves the limiter for the
 * seller.
 */
export async function askSignedInput(
  input: Omit<SignedSellerRequestInput, 'onSend'>,
  maxTokens: number,
  content: string,
  onRecord?: (record: TokenizerSellerRequestV1) => void,
  onSend?: () => void,
): Promise<TokenizerSellerRequestV1> {
  const record: TokenizerSellerRequestV1 = {
    requestIds: [], statusCode: null, signedInputTokens: null, cachedInput: false, attemptCosts: [], responseAuth: null, failureReason: null,
  }
  onRecord?.(record)
  const body = new TextEncoder().encode(JSON.stringify({ model: input.service, messages: [{ role: 'user', content }], max_tokens: maxTokens, stream: false }))
  return sendSignedRequest({ ...input, ...(onSend ? { onSend } : {}) }, body, record, {
    reset: (request) => {
      request.signedInputTokens = null
      request.cachedInput = false
      delete request.cache
    },
    inspect: (request) => {
      if (!signedRequestMatches(request, content)) {
        return 'the request the seller signed is not the call\'s request'
      }
      const usage = signedUsage(request)
      request.signedInputTokens = usage.inputTokens
      request.cachedInput = usage.cachedInput
      if (usage.cachedInput) request.cache = { ...usage.cache }
      return usage.inputTokens === null ? 'the response the seller signed reports no input tokens' : null
    },
  })
}
