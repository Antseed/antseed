import type { Provider } from './seller-provider.js'
import type { Router } from './buyer-router.js'

export interface ConfigField {
  key: string
  label: string
  type: 'string' | 'number' | 'boolean' | 'secret' | 'string[]'
  required?: boolean
  default?: unknown
  description?: string
}

/** @deprecated Use ConfigField instead */
export type PluginConfigKey = ConfigField

export interface AntseedPluginBase {
  name: string
  displayName: string
  version: string
  description: string
  configSchema?: ConfigField[]
  /** @deprecated Use configSchema instead */
  configKeys?: ConfigField[]
}

export interface AntseedProviderPlugin extends AntseedPluginBase {
  type: 'provider'
  createProvider(config: Record<string, string>): Provider | Promise<Provider>
}

export interface AntseedRouterPlugin extends AntseedPluginBase {
  type: 'router'
  createRouter(config: Record<string, string>): Router | Promise<Router>
}

export interface ClaimResult {
  /** Namespaced claim id, e.g. 'antseed-tee/dcap:hardware-genuine'. */
  claim: string
  ok: boolean
  detail?: string
}

export interface VerifyResult {
  /** Overall pass/fail. The buyer applies its own policy (optional vs required). */
  ok: boolean
  claims: ClaimResult[]
}

/** A request the verifier issues to the seller over the existing buyer<->seller comms. */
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
   * Buyer-local, never sent by the seller: hex session hash of the buyer's encrypted
   * connection to the seller (see ANTSEED_CHANNEL_BINDING_HEADER).
   */
  channelBinding?: string
}

export interface VerifyContext {
  peerId: string
  /** Verifier id selected by the buyer; must match the SDK name. */
  verifierId: string
  /** Seller prover path for this verifier. */
  attestPath: string
  fetchFromSeller(req: SellerRequest): Promise<SellerResponse>
  signal?: AbortSignal
  /**
   * The upstream routes the caller allows per seller service. When present, the verifier
   * reports whether each named service sends requests only to allowed routes. Absent: no
   * upstream policy claim at all.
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

/** One upstream a service may send requests to, with what it may send there. */
export interface AllowedUpstreamRoute {
  /** Absent: any base URL; `provider` is then required. */
  baseUrl?: string
  /** The exact model name the seller may send to that base URL. */
  upstreamModel: string
  /** The body injects the route may carry, each compared whole. Absent or empty: none. */
  allowBodyInject?: Record<string, unknown>[]
  /** The exact path rewrite map the route may carry. Absent: none. */
  pathRewrite?: Record<string, string>
  /** The upstream must attest itself in the same round. */
  provider?: ProviderRequirement
}

/** What an upstream's own attestation must show. */
export interface ProviderRequirement {
  /** The quote's measurements must equal one entry: mrtd, and each RTMR the entry gives. */
  measurements?: { mrtd: string; rtmr0?: string; rtmr1?: string; rtmr2?: string; rtmr3?: string }[]
  /** Requires a passing GPU attestation in the round. */
  gpu?: boolean
  /** Named provider claims, each attested by the quote and equal to the given value. */
  claims?: Record<string, string>
}

export interface AntseedVerifierPlugin extends AntseedPluginBase {
  type: 'verifier'
  verify(ctx: VerifyContext): VerifyResult | Promise<VerifyResult>
}

export const ANTSEED_ATTEST_PATH = '/_antseed/attest'

/**
 * Header the seller node sets on attestation requests it hands to its prover: the hex session
 * hash of the connection the request arrived on (any buyer-sent value is replaced). A TEE
 * prover binds it into its quote so the buyer can check its own connection ends in the TEE.
 */
export const ANTSEED_CHANNEL_BINDING_HEADER = 'x-antseed-channel-binding'

export interface Prover extends AntseedPluginBase {
  type: 'prover'
  prove(req: SellerRequest): SellerResponse | Promise<SellerResponse>
}

export type AntseedPlugin = AntseedProviderPlugin | AntseedRouterPlugin | AntseedVerifierPlugin | Prover
