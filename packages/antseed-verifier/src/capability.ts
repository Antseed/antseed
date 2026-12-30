import type { ClaimResult } from './antseed-node-types.js'
import type { AttestedSellerConfig } from './seller-config-rules.js'

/**
 * A Capability is one independent seller attestation. The SDK offers a menu of them.
 * A seller produces evidence for the caps its infra supports (collect), and a buyer
 * verifies each one (verify) into a single ClaimResult. Caps are generic — no provider
 * hostnames or schemas. Provider differences live only in config-driven collectors.
 */

/** Input to a capability's buyer-side check. */
export interface CapabilityVerifyInput {
  /** The buyer's fresh nonce for this attestation round. */
  nonce: Uint8Array
  /** The seller's peer id (EVM address, normalized by the caller). */
  peerId: string
  /** This capability's own evidence bytes, if the seller returned any. */
  evidence?: Uint8Array
  /**
   * The already-DCAP-verified TDX quote this cap consumes (a ParsedTdxQuote from
   * caps/tee-tdx). A TDX cap reads its own; a derived cap (measured-image) reads the
   * quote it targets. `unknown` keeps this core module free of any cap-specific type.
   */
  parsedQuote?: unknown
  /** Buyer policy for this capability (e.g. approved measurements). Data, never fetched. */
  policy?: unknown
  /**
   * Session hash of the buyer's own connection that carried this round (64 hex), when the
   * buyer's node has one. The node cap requires its quote to commit to it.
   */
  channelBinding?: string
  /**
   * The full per-cap evidence map returned this round. seller-bound digests it (minus its
   * own entry) to verify one seller signature covers the entire bundle.
   */
  evidenceBundle?: Record<string, Uint8Array>
  /** Shared by the caps of one round, in registration order: what an earlier cap verified. */
  round?: VerifyRound
}

/** What a round proved about the downstream provider, set by the cap that checked each part. */
export interface ProviderFacts {
  /** The provider TEE cap passed. */
  teeVerified: boolean
  /** The provider's quote declared a report_data scheme and matched it for this round's nonce. */
  freshnessBound: boolean
  /** The report_data scheme it matched. */
  bindingScheme?: string
  /** The https origin the passing quote was fetched from, which is the seller node's only upstream. */
  origin?: string
  /** measured-image passed, on a quote bound to this round. */
  measured?: boolean
  gpuCcStatus?: 'passed' | 'failed'
}

/** What the caps of one round learn for the caps verified after them. */
export interface VerifyRound {
  providerFacts?: Partial<ProviderFacts>
  /**
   * Set by a passing seller node cap: the https origins its measured config sends prompts to, the
   * plugins that send them (short names, e.g. "openai"), plus optional bounded attested config.
   */
  sellerNode?: { upstreams: string[]; plugins: string[]; sellerConfig?: AttestedSellerConfig }
}

/**
 * What one round proved, typed: buyers classify a seller by these and the claims, never by a claim's
 * wording. Mirrors `AttestedTeeFacts` in `@antseed/node/tee-status`.
 */
export interface AttestedTeeFacts {
  schemaVersion: 1
  nodeVerified: boolean
  providerTeeVerified: boolean
  /** True only when the provider's quote matched a declared report_data scheme for this round. */
  providerFreshnessBound: boolean
  /** The scheme it matched: Chutes' own ones show the provider is Chutes, whatever address it was reached at. */
  providerBindingScheme?: string
  /** True only when measured-image passed on a quote bound to this round. */
  providerMeasured: boolean
  providerGpuCcStatus: 'passed' | 'failed' | 'absent'
  /** The provider quote's origin, checked to be the seller node's only upstream. */
  providerOrigin?: string
  /** The buyer's measured-image policy is set but unusable. */
  malformedPolicy?: boolean
}

/** Input to a capability's seller-side evidence collection. */
export interface CapabilityCollectInput {
  nonce: Uint8Array
  peerId: string
  /** Generic, provider-neutral config (source, url, field path, prior evidence, ...). */
  config: Record<string, string>
  /** Signs a 32-byte digest with the seller's identity key; absent when unavailable. */
  sign?: (msg: Uint8Array) => Promise<Uint8Array>
}

export interface Capability {
  id: string
  /** Most caps yield one ClaimResult; a granular cap (provider-claims) yields one per sub-claim. */
  verify(input: CapabilityVerifyInput): ClaimResult | ClaimResult[] | Promise<ClaimResult | ClaimResult[]>
  /** Present only for caps a seller can produce evidence for. A throw means "not offered". */
  collect?(input: CapabilityCollectInput): Promise<Uint8Array>
}

/** Registry — insertion order defines the menu order and the buyer's verify order. */
const registry = new Map<string, Capability>()

export function registerCapability(cap: Capability): void {
  registry.set(cap.id, cap)
}

export function getCapability(id: string): Capability | undefined {
  return registry.get(id)
}

export function listCapabilities(): Capability[] {
  return [...registry.values()]
}

export function capabilityIds(): string[] {
  return [...registry.keys()]
}
