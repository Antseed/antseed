/**
 * The verifier id and the capability claim ids, with no imports: `tee-level.ts` reads claims by these ids, and a host
 * that imports only `@antseed/antseed-verifier/tee-level` must not load the quote-verification stack.
 */

/**
 * The advertised and pinned verifier id (also the seller-side prover's name).
 * Hyphenated — no '@' or '/' — so capability strings satisfy PEER_CAPABILITY_PATTERN.
 */
export const VERIFIER_ID = 'antseed-verifier'

/**
 * A claim id is the verifier id namespaced by the capability id, e.g.
 * 'antseed-verifier:seller-node-tee-genuine'. One claim per capability.
 */
export function claimId(capId: string): string {
  return `${VERIFIER_ID}:${capId}`
}

/** The Antseed seller node's own TEE (mints its quote locally via configfs). */
export const NODE_TEE_CAP_ID = 'seller-node-tee-genuine'
/** The seller's identity signature binding the evidence bundle to this peer and round. */
export const SELLER_BOUND_CAP_ID = 'seller-bound'
/** The downstream inference provider's TEE (quote fetched from the provider's evidence route). */
export const PROVIDER_TEE_CAP_ID = 'seller-provider-tee-genuine'
/** The downstream inference provider's GPUs in confidential-computing mode. */
export const GPU_CAP_ID = 'seller-provider-gpu-cc'
