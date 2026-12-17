// Imports nothing at runtime but the claim ids: hosts load this module alone as `@antseed/antseed-verifier/tee-level`.
import type { ClaimResult, VerifyResult } from './antseed-node-types.js'
import { GPU_CAP_ID, NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID, SELLER_BOUND_CAP_ID, claimId } from './claim-ids.js'

/**
 * The attestation levels an auditor reports on chain (`AntseedTeeAttestationAudits.TeeLevel`).
 *
 * - NODE (1): the seller node runs an approved Antseed TEE seller image (by digest, from
 *   `approved-seller-images.ts` or a verified build record) in Intel TDX with an acceptable TCB,
 *   the quote's report data binds this round and this connection (`seller-node-tee-genuine`), and
 *   the seller's identity key signed the bundle for this peer (`seller-bound`).
 * - FULL_STACK (2): NODE, and the upstream that serves the prompts is attested too: its own
 *   TDX quote (`seller-provider-tee-genuine`) and its GPUs in confidential-computing mode
 *   (`seller-provider-gpu-cc`) both passed.
 * - NONE (0): the node claim failed. Reported only against an agent with a live attestation, as
 *   a revocation; a seller that never claimed a TEE is not audited.
 *
 * A NONE is a revocation vote only when the round judged a quote: `inconclusive` marks a NONE the
 * round could not decide (the seller unreachable, an HTTP error, a malformed answer, no quote, no
 * connection binding on the buyer's side, the
 * quote's collateral or the token's signing keys not reachable, a passing node claim whose `seller-bound` claim is missing or
 * failed, or a passing node claim without an image digest). Nothing is reported for an
 * inconclusive verdict.
 */
export const TEE_LEVEL = { NONE: 0, NODE: 1, FULL_STACK: 2 } as const
export type TeeLevel = (typeof TEE_LEVEL)[keyof typeof TEE_LEVEL]

export interface TeeLevelVerdict {
  level: TeeLevel
  /** The approved image digest as bytes32 hex (`0x` + 64 hex), when the node claim names it. */
  imageDigest: string | null
  /** The claims the level rests on, for the audit's evidence. */
  claims: ClaimResult[]
  reason: string
  /** The round could not judge the seller's TEE: report nothing (only ever true with level NONE). */
  inconclusive: boolean
}

const DIGEST = /sha256:([0-9a-f]{64})/

/**
 * Node-claim details that say nothing about the seller's TEE: the round never got a quote to judge
 * (`runVerify`'s transport failures, the cap's missing quote), the buyer had no connection binding
 * of its own to check the quote or token against, or the quote or Confidential Space token could not
 * be checked because its collateral or Google's signing keys were out of reach. A
 * quote or token that was checked and failed is not here, nor is a token naming a key Google does
 * not publish (`no applicable key found`): the seller picks that key id.
 */
const INCONCLUSIVE_DETAILS: readonly RegExp[] = [
  /^attestation request failed:/,
  /^attestation service returned HTTP /,
  /^malformed attestation response:/,
  /^invalid peerId/i,
  /^seller returned no TDX quote$/,
  /^TDX quote was not verified$/,
  /^no connection binding:/,
  /^quote verification failed: .*(fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out|network)/i,
  // jose's key-set fetch errors. "Extension Header Parameter" errors quote a name the seller put in
  // its token, so they never count, whatever that name says.
  /^Confidential Space token verification failed: (?!Extension Header Parameter )(?:Expected 200 OK from the JSON Web Key Set|Failed to parse the JSON Web Key Set|JSON Web Key Set (?:malformed|members)|.*(?:fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ERR_JWKS_TIMEOUT|socket hang up|timed? ?out|network|\bHTTP (?:429|5\d\d)\b))/i,
]

/** Whether a failed node claim's detail says the round could not judge the TEE at all. */
export function isInconclusiveNodeDetail(detail: string | undefined): boolean {
  return detail !== undefined && INCONCLUSIVE_DETAILS.some((pattern) => pattern.test(detail))
}

function claimOf(result: VerifyResult, capId: string): ClaimResult | undefined {
  const matches = result.claims.filter((claim) => claim.claim === claimId(capId))
  return matches.find((claim) => !claim.ok) ?? matches[0]
}

/** A `sha256:<hex>` image digest as the bytes32 the contract stores. */
export function imageDigestBytes32(digest: string): string {
  const match = DIGEST.exec(digest.toLowerCase())
  if (!match) throw new Error(`not a sha256 image digest: ${digest}`)
  return `0x${match[1]}`
}

/**
 * The level one verify result supports. Each claim is read by its own `ok` (not the overall
 * verdict, whose required caps are buyer policy). Positive levels (`NODE` and `FULL_STACK`)
 * require both `seller-node-tee-genuine` and `seller-bound` to pass; a passing node claim whose
 * `seller-bound` claim is missing or failed, or whose detail names no image digest, drops to an
 * inconclusive NONE (never a revocation and never a positive vote). A failed node claim is an
 * affirmative NONE only when the round judged a quote.
 */
export function teeLevelFromVerify(result: VerifyResult): TeeLevelVerdict {
  const node = claimOf(result, NODE_TEE_CAP_ID)
  if (!node) {
    return { level: TEE_LEVEL.NONE, imageDigest: null, claims: [], reason: 'no node TEE claim', inconclusive: true }
  }
  if (!node.ok) {
    const inconclusive = isInconclusiveNodeDetail(node.detail)
    return { level: TEE_LEVEL.NONE, imageDigest: null, claims: [node], reason: node.detail ?? 'the node claim failed', inconclusive }
  }
  const bound = claimOf(result, SELLER_BOUND_CAP_ID)
  if (!bound || !bound.ok) {
    return {
      level: TEE_LEVEL.NONE,
      imageDigest: null,
      claims: bound ? [node, bound] : [node],
      reason: bound?.detail ?? 'the seller-bound claim did not pass',
      inconclusive: true,
    }
  }
  const digest = node.detail ? DIGEST.exec(node.detail) : null
  if (!digest) {
    return { level: TEE_LEVEL.NONE, imageDigest: null, claims: [node, bound], reason: 'the node claim names no approved image digest', inconclusive: true }
  }
  const imageDigest = `0x${digest[1]}`
  const provider = claimOf(result, PROVIDER_TEE_CAP_ID)
  const gpu = claimOf(result, GPU_CAP_ID)
  if (provider?.ok && gpu?.ok) {
    return { level: TEE_LEVEL.FULL_STACK, imageDigest, claims: [node, bound, provider, gpu], reason: 'node, provider TDX and GPU confidential computing attested', inconclusive: false }
  }
  const missing = [provider?.ok ? null : 'provider TDX', gpu?.ok ? null : 'GPU confidential computing'].filter(Boolean).join(' and ')
  return { level: TEE_LEVEL.NODE, imageDigest, claims: [node, bound], reason: `node attested; ${missing} not attested`, inconclusive: false }
}
