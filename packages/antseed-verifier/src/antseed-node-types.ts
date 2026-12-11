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

/** Overall verify result; the buyer applies its own required-vs-optional policy. */
export interface VerifyResult {
  ok: boolean
  claims: ClaimResult[]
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
  /**
   * The upstream routes the caller allows per seller service. When present, the verifier
   * reports whether each named service sends requests only to allowed routes. Absent: no
   * upstream policy claim, unless `seller-node-upstream-policy` is required (then one failed
   * `no-policy` claim).
   */
  upstreamPolicy?: UpstreamPolicyRequest
}

/** Upstream routes a caller allows for each of one seller's services. */
export interface UpstreamPolicyRequest {
  version: 1
  /** 64 lowercase hex, chosen by the caller. The verifier echoes it and gives it no meaning. */
  id: string
  /** Seller service id (as the seller announces it) -> allowed routes. */
  services: Record<string, AllowedUpstreamRoute[]>
}

/**
 * One upstream a service may send requests to, with what it may send there. Version 1 names
 * every route by its base URL; routes the upstream must attest itself are not part of it yet, and
 * the verifier refuses a route with any other key.
 */
export interface AllowedUpstreamRoute {
  /** The https base URL the seller sends to (no credentials, query or fragment). */
  baseUrl: string
  /** The exact model name the seller may send to that base URL. */
  upstreamModel: string
  /** The body injects the route may carry, each compared whole. Absent or empty: none. */
  allowBodyInject?: Record<string, unknown>[]
  /** The exact path rewrite map the route may carry. Absent: none. */
  pathRewrite?: Record<string, string>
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
