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
 *   TDX quote (`seller-provider-tee-genuine`), bound to this round, and its GPUs in
 *   confidential-computing mode (`seller-provider-gpu-cc`) both passed.
 * - NONE (0): the node claim failed. Reported only against an agent with a live attestation, as
 *   a revocation; a seller that never claimed a TEE is not audited.
 *
 * A NONE is a revocation vote only when the round judged a quote: `inconclusive` marks a NONE the
 * round could not decide (the seller unreachable, an HTTP error, a malformed answer, no quote, no
 * connection binding on the buyer's side, no build record for an image that is not on the approved list, the
 * quote's collateral not reachable or out of date, the token's signing keys not reachable, a passing node claim whose `seller-bound` claim is missing or
 * failed, a passing node claim without an image digest, or a provider or GPU claim that failed only because a service it
 * is checked against was out of reach, so the round can't tell NODE from FULL_STACK). Nothing is reported for an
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
  /**
   * A NODE whose seller sent no provider or no GPU evidence, and none that was judged and failed. Without a provider
   * quote, a GPU failure that can come from checking it against the wrong nonce is not a judgement.
   */
  upstreamAbsent?: boolean
}

const DIGEST = /sha256:([0-9a-f]{64})(?![0-9a-f])/i

/** A network failure (fetch says "terminated" for a response cut short). Never a bare "network": a URL's host can contain it. */
const NETWORK_ERROR = String.raw`fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|timed? ?out|network (?:error|timeout)|\bterminated$`
/** jose's errors when it could not fetch or read the signing keys. */
const KEY_SET_ERROR = String.raw`Expected 200 OK from the JSON Web Key Set|Failed to parse the JSON Web Key Set|JSON Web Key Set (?:malformed|members)|.*(?:${NETWORK_ERROR}|ERR_JWKS_TIMEOUT|\bHTTP (?:429|5\d\d)\b)`

/** A TDX quote or Confidential Space token that could not be checked: its collateral was out of reach or out of date, or Google's keys were out of reach. */
const UNREACHABLE_COLLATERAL: readonly RegExp[] = [
  // @phala/dcap-qvl's HTTP errors. Only a 404 for the platform's own certificate or TCB info judges the platform the quote
  // names; the CRLs and the QE identity are the same for every platform.
  /^quote verification failed: Failed to fetch (?:(?:PCK CRL|QE identity|https?:\/\/\S+): \d{3}|(?:TCB info|PCK certificate from \S+): (?!404)\d{3})$/i,
  // A 200 from the PCCS without the issuer chain its answer needs.
  /^quote verification failed: Missing (?:SGX-)?[\w-]+-Issuer-Chain$/i,
  // Out-of-date collateral from the PCCS, or a wrong clock here. The seller's prover sends no collateral of its own.
  /^quote verification failed: (?:TCBInfo|QE Identity) (?:expired|issue date is in the future)$/i,
  new RegExp(`^quote verification failed: (?!Failed to fetch ).*(?:${NETWORK_ERROR})`, 'i'),
  // "Extension Header Parameter" errors quote a name the seller put in its token, so they never count, whatever it says.
  new RegExp(`^Confidential Space token verification failed: (?!Extension Header Parameter )(?:${KEY_SET_ERROR})`, 'i'),
]

/** An image that is not on the approved list, from a seller that sent no build record: its lookup of the record may have failed. */
const NO_IMAGE_RECORD = /is not an approved Antseed TEE seller image \(the seller sent no build record\)$/

/**
 * Node-claim details that say nothing about the seller's TEE: the round never got a quote to judge
 * (`runVerify`'s transport failures, the cap's missing quote), the buyer had no connection binding
 * of its own to check the quote or token against, the seller sent no build record for an image that
 * is not on the approved list, or the quote or Confidential Space token could not be checked because
 * its collateral was out of reach or out of date, or Google's signing keys were out of reach. A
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
  NO_IMAGE_RECORD,
  ...UNREACHABLE_COLLATERAL,
]

/**
 * GPU-claim details of a check that reached no verdict: the cap's `[transient]` mark (NVIDIA's service failed, or the
 * buyer's GPU mode can't check), or NVIDIA's signing keys out of reach. `invalid GPU evidence` quotes the seller's bytes,
 * so it never counts.
 */
const INCONCLUSIVE_GPU_DETAILS: readonly RegExp[] = [
  /^\[transient\] /,
  new RegExp(`^EAR signature verification failed: (?!Extension Header Parameter )(?:${KEY_SET_ERROR})`, 'i'),
]

/** How the provider claim's detail ends when its quote answers this round's nonce; without it the quote may be an old or borrowed one. */
const BOUND_PROVIDER = /; bound to this round \([\w-]+\)$/
/** The caps' details for evidence the seller did not send. */
const NO_EVIDENCE = /^seller returned no (?:TDX quote|GPU CC evidence)$/

/**
 * GPU failures that a wrong nonce gives valid evidence too. A provider's quote can name what its GPU nonce derives from
 * (`gpuNonce` in report-data.ts); without the quote, the cap checks the GPUs against the round's own nonce.
 */
const NONCE_DEPENDENT_GPU_DETAILS: readonly RegExp[] = [
  /^NRAS EAR nonce does not match this attestation round$/,
  /^NRAS overall attestation result was not success$/,
  /^NRAS request failed: NRAS returned HTTP (?:400|422)$/,
]

const matchesAny = (patterns: readonly RegExp[], detail: string | undefined): boolean =>
  detail !== undefined && patterns.some((pattern) => pattern.test(detail))

/** Whether a failed node claim's detail says the round could not judge the TEE at all. */
export function isInconclusiveNodeDetail(detail: string | undefined): boolean {
  return matchesAny(INCONCLUSIVE_DETAILS, detail)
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
 * affirmative NONE only when the round judged a quote. A provider or GPU claim that failed on an
 * outage is inconclusive too, so a live FULL_STACK is not reported as NODE; one that is absent, was
 * judged and failed, or (the provider's) is not bound to this round leaves NODE. A GPU outage does not
 * hide a provider quote that was judged and failed: that is NODE.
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
  const imageDigest = `0x${digest[1]!.toLowerCase()}`
  const provider = claimOf(result, PROVIDER_TEE_CAP_ID)
  const gpu = claimOf(result, GPU_CAP_ID)
  const providerBound = provider?.ok === true && BOUND_PROVIDER.test(provider.detail ?? '')
  if (providerBound && gpu?.ok) {
    return { level: TEE_LEVEL.FULL_STACK, imageDigest, claims: [node, bound, provider, gpu], reason: 'node, provider TDX and GPU confidential computing attested', inconclusive: false }
  }
  // A provider quote that was judged and failed rules out FULL_STACK, whatever the GPU check would have said.
  const providerFailed = provider?.ok === false && !matchesAny(INCONCLUSIVE_DETAILS, provider.detail)
  // Only an outage counts for the provider: a host that requires its claim gets a failed one from a NODE-only seller too.
  const undecided = provider && !provider.ok && matchesAny(UNREACHABLE_COLLATERAL, provider.detail) ? provider
    : gpu && !gpu.ok && !providerFailed && matchesAny(INCONCLUSIVE_GPU_DETAILS, gpu.detail) ? gpu
    : undefined
  if (undecided) {
    return {
      level: TEE_LEVEL.NONE,
      imageDigest: null,
      claims: [node, bound, undecided],
      reason: `node attested, but the ${undecided === provider ? 'provider TDX' : 'GPU'} check reached no verdict: ${undecided.detail}`,
      inconclusive: true,
    }
  }
  const missing = [providerBound ? null : provider?.ok ? 'provider TDX (its quote is not bound to this round)' : 'provider TDX', gpu?.ok ? null : 'GPU confidential computing']
    .filter(Boolean).join(' and ')
  const absent = (claim: ClaimResult | undefined) => !claim || (!claim.ok && NO_EVIDENCE.test(claim.detail ?? ''))
  const gpuUnjudged = absent(gpu) || (absent(provider) && matchesAny(NONCE_DEPENDENT_GPU_DETAILS, gpu?.detail))
  const upstreamAbsent = (absent(provider) || providerBound) && (gpuUnjudged || gpu?.ok === true)
  return { level: TEE_LEVEL.NODE, imageDigest, claims: [node, bound], reason: `node attested; ${missing} not attested`, inconclusive: false, upstreamAbsent }
}
