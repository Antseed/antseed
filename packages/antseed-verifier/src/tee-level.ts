import type { ClaimResult, VerifyResult } from './antseed-node-types.js'
import { GPU_CAP_ID } from './caps/gpu-nvidia.js'
import { NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID } from './caps/tee-tdx.js'
import { claimId } from './shared.js'

/**
 * The attestation levels an auditor reports on chain (`AntseedTeeAttestationAudits.TeeLevel`).
 *
 * - NODE (1): the seller node runs an approved Antseed TEE seller image (by digest, from
 *   `approved-seller-images.ts` or a verified build record) in Intel TDX with an acceptable TCB,
 *   and the quote's report data binds this round and this connection: the
 *   `seller-node-tee-genuine` claim passed.
 * - FULL_STACK (2): NODE, and the upstream that serves the prompts is attested too: its own
 *   TDX quote (`seller-provider-tee-genuine`) and its GPUs in confidential-computing mode
 *   (`seller-provider-gpu-cc`) both passed.
 * - NONE (0): the node claim failed. Reported only against an agent with a live attestation, as
 *   a revocation; a seller that never claimed a TEE is not audited.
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
}

const DIGEST = /sha256:([0-9a-f]{64})/

function claimOf(result: VerifyResult, capId: string): ClaimResult | undefined {
  return result.claims.find((claim) => claim.claim === claimId(capId))
}

/** A `sha256:<hex>` image digest as the bytes32 the contract stores. */
export function imageDigestBytes32(digest: string): string {
  const match = DIGEST.exec(digest.toLowerCase())
  if (!match) throw new Error(`not a sha256 image digest: ${digest}`)
  return `0x${match[1]}`
}

/**
 * The level one verify result supports. Each claim is read by its own `ok` (not the overall
 * verdict, whose required caps are buyer policy). A NODE or FULL_STACK level without an image
 * digest in the node claim's detail drops to NONE: the contract keys reports by digest.
 */
export function teeLevelFromVerify(result: VerifyResult): TeeLevelVerdict {
  const node = claimOf(result, NODE_TEE_CAP_ID)
  if (!node?.ok) {
    return { level: TEE_LEVEL.NONE, imageDigest: null, claims: node ? [node] : [], reason: node?.detail ?? 'no node TEE claim' }
  }
  const digest = node.detail ? DIGEST.exec(node.detail) : null
  if (!digest) {
    return { level: TEE_LEVEL.NONE, imageDigest: null, claims: [node], reason: 'the node claim names no approved image digest' }
  }
  const imageDigest = `0x${digest[1]}`
  const provider = claimOf(result, PROVIDER_TEE_CAP_ID)
  const gpu = claimOf(result, GPU_CAP_ID)
  if (provider?.ok && gpu?.ok) {
    return { level: TEE_LEVEL.FULL_STACK, imageDigest, claims: [node, provider, gpu], reason: 'node, provider TDX and GPU confidential computing attested' }
  }
  const missing = [provider?.ok ? null : 'provider TDX', gpu?.ok ? null : 'GPU confidential computing'].filter(Boolean).join(' and ')
  return { level: TEE_LEVEL.NODE, imageDigest, claims: [node], reason: `node attested; ${missing} not attested` }
}
