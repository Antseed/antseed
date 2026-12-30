/**
 * The Antseed plugin contract this SDK implements, vendored so the published package is
 * self-contained (no external type dependency, no peer dependency to build). These interfaces
 * mirror the Antseed runtime's plugin surface, which loads this SDK's default and `prover` exports
 * structurally. Keep them in sync if that contract changes.
 */

export interface AntseedPluginBase {
  name: string
  displayName: string
  version: string
  description: string
}

/** One capability's verdict. `claim` is a namespaced id, e.g. 'antseed-verifier:seller-bound'. */
export interface ClaimResult {
  claim: string
  ok: boolean
  detail?: string
}

/** One attestation round as the verifier judged it, so that it can be judged again later. */
export interface AttestationRound {
  /** Hex of the round's fresh 32-byte nonce, which also names the round. */
  nonce: string
  /** Hex session hash of the buyer's connection that carried the evidence. */
  channelBinding?: string
  /** Capability id to base64 of the exact evidence bytes the seller returned. */
  evidence: Record<string, string>
  /** The upstream origin whose own TEE quote passed and is bound to this round's nonce; absent when none is proven fresh. */
  boundUpstream?: string
  /** Names of this buyer's own settings in force that accept more than the verifier's published rules. */
  localOverrides: string[]
}

/** Overall verify result; the buyer applies its own required-vs-optional policy. */
export interface VerifyResult {
  ok: boolean
  claims: ClaimResult[]
  /** Optional structured metadata from the verifier plugin (e.g. attested seller config). */
  readonly metadata?: Record<string, unknown>
  /** The round this verdict judged; absent when the seller returned no readable evidence. */
  attestation?: AttestationRound
}

/** A request the verifier sends to the seller over the existing buyer↔seller comms. */
export interface SellerRequest {
  method: string
  path: string
  headers?: Record<string, string>
  body?: Uint8Array
}

export interface SellerResponse {
  statusCode: number
  headers: Record<string, string>
  body: Uint8Array
  /**
   * Buyer-local, never sent by the seller: hex session hash of the buyer's encrypted connection
   * that carried this response. The seller node passes its side of it to the prover in the
   * x-antseed-channel-binding request header.
   */
  channelBinding?: string
}

export interface VerifyContext {
  peerId: string
  /** Verifier id selected by the buyer; must match this SDK's name. */
  verifierId: string
  /** Seller prover path for this verifier. */
  attestPath: string
  fetchFromSeller(req: SellerRequest): Promise<SellerResponse>
  signal?: AbortSignal
}

/** Buyer half (the default export). */
export interface AntseedVerifierPlugin extends AntseedPluginBase {
  type: 'verifier'
  verify(ctx: VerifyContext): VerifyResult | Promise<VerifyResult>
}

/** Seller half (the `prover` export) — serves reserved attestation requests. */
export interface Prover extends AntseedPluginBase {
  type: 'prover'
  prove(req: SellerRequest): SellerResponse | Promise<SellerResponse>
}
