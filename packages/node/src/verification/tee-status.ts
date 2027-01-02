export const TEE_VERIFIER_ID = 'antseed-verifier'
export const TEE_MAX_AGE_MS = 5 * 60_000
export const TEE_BADGE_MAX_AGE_MS = 24 * 60 * 60_000
export const TEE_REQUIRED_CLAIMS = [
  'antseed-verifier:seller-node-tee-genuine',
  'antseed-verifier:seller-bound',
] as const
/** Optional claim: the downstream inference provider also runs in a genuine TEE. */
export const TEE_PROVIDER_CLAIM = 'antseed-verifier:seller-provider-tee-genuine'
/** Reported with a passing seller node: the https origins its measured config sends prompts to, comma-separated. */
export const TEE_UPSTREAMS_CLAIM = 'antseed-verifier:seller-node-upstreams'

export const MAX_ATTESTED_CONFIG_JSON_LENGTH = 262_144
export const MAX_ATTESTED_BODY_INJECT_LENGTH = 8_192

export interface AttestedSellerConfig {
  platform: 'dstack' | 'confidential-space'
  /**
   * A fixed list of fields of the attested seller config, as JSON: per provider in `seller.providers`
   * its `plugin`, `baseUrl` (origin only, absent when not configured), `fallbackUpstreams` (`baseUrl` as origin, `upstreamModel`
   * per service) and `services` (`upstreamModel`, `imageEditModel`, `extraProtocols`, `enabled`).
   */
  configJson: string
  bodyInject?: string
  bodyInjectOmitted?: boolean
}

export interface TeeClaim {
  claim: string
  ok: boolean
  detail?: string
}
/** Buyer-facing badge of a TEE + Wasm seller: `private` ranks above `sealed`, `none` shows nothing. */
export type TeeUiBadgeKind = 'private' | 'sealed' | 'none'
/** Which badge a buyer requires of a seller: any, at least `sealed`, or `private`. */
export type TeeRoutingPolicy = 'auto' | 'sealed_only' | 'private_only'
/**
 * What a TEE + Wasm seller's receipts prove, evaluated by `@antseed/tee-wasm`. The strings are its
 * `tier`, `privacyScope` and `disclosures` ids; they are not listed here so that a newer evaluator
 * can add to them.
 */
export interface TeeWasmBadge {
  kind: TeeUiBadgeKind
  tier: string
  privacyScope: string
  disclosures: string[]
  claimSummary: string
}
export interface TeeEvidence {
  peerId: string
  verifierId: string
  verifierVersion?: string
  fingerprint: string
  checkedAt: number
  expiresAt: number
  sellerNodeVerified: boolean
  claims: TeeClaim[]
  sellerConfig?: AttestedSellerConfig
  /** Only for sellers that run the TEE + Wasm runtime. It adds to the claims and never replaces them. */
  wasmBadge?: TeeWasmBadge
  reason?: string
  checking?: boolean
  unavailable?: boolean
}
export interface TeeSnapshot {
  sessionId: string
  verificationEnabled: boolean
  evidence: TeeEvidence[]
}
export interface DesktopTeeStatus {
  snapshot: TeeSnapshot | null
  error?: string
}

/**
 * How far a verified seller's TEE reaches: `end-to-end` when the upstream provider is attested
 * too, `seller-node` when only the seller node is (e.g. it forwards to a non-TEE model API).
 */
export type TeeScope = 'end-to-end' | 'seller-node'

function passedClaim(claims: readonly TeeClaim[], required: string): boolean {
  const matches = claims.filter((claim) => claim.claim === required)
  return matches.length > 0 && matches.every((claim) => claim.ok === true)
}

export function passedSellerNodeClaims(claims: readonly TeeClaim[]): boolean {
  return TEE_REQUIRED_CLAIMS.every((required) => passedClaim(claims, required))
}

export function teeScope(evidence: Pick<TeeEvidence, 'claims'>): TeeScope {
  return passedClaim(evidence.claims, TEE_PROVIDER_CLAIM) ? 'end-to-end' : 'seller-node'
}

/** The hosts a verified seller node forwards prompts to, as its attested config names them. */
export function teeUpstreams(evidence: Pick<TeeEvidence, 'claims'>): string[] {
  if (!passedClaim(evidence.claims, TEE_UPSTREAMS_CLAIM)) return []
  const detail = evidence.claims.find((claim) => claim.claim === TEE_UPSTREAMS_CLAIM)?.detail ?? ''
  const hosts = detail.split(',').flatMap((origin) => {
    try {
      return [new URL(origin.trim()).host]
    } catch {
      return []
    }
  })
  return [...new Set(hosts)]
}

export function isFreshSellerNodeEvidence(evidence: TeeEvidence | undefined, now = Date.now()): boolean {
  return evidence?.sellerNodeVerified === true && !evidence.checking
    && !evidence.unavailable && evidence.expiresAt > now
}

export function teeControlFileName(port: number): string {
  return `buyer-verification-${port}.json`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and copy an untrusted `metadata.sellerConfig` payload from a verifier plugin.
 *
 * Caps enforced:
 * - `configJson`: non-empty JSON object string of at most `MAX_ATTESTED_CONFIG_JSON_LENGTH` (262,144) chars.
 * - `bodyInject`: optional non-empty string of at most `MAX_ATTESTED_BODY_INJECT_LENGTH` (8,192) chars.
 *   Oversized strings preserve `configJson`, omit `bodyInject`, and set `bodyInjectOmitted: true`.
 *
 * Never throws; returns `undefined` for malformed or oversized `configJson` without affecting `sellerNodeVerified`.
 */
export function parseAttestedSellerConfig(raw: unknown): AttestedSellerConfig | undefined {
  try {
    if (!isPlainObject(raw)) return undefined
    const platform = raw['platform']
    if (platform !== 'dstack' && platform !== 'confidential-space') return undefined

    const configJson = raw['configJson']
    if (typeof configJson !== 'string' || configJson.length === 0 || configJson.length > MAX_ATTESTED_CONFIG_JSON_LENGTH) {
      return undefined
    }
    const parsedConfig: unknown = JSON.parse(configJson)
    if (!isPlainObject(parsedConfig)) return undefined

    const rawBodyInjectOmitted = raw['bodyInjectOmitted']
    if (rawBodyInjectOmitted !== undefined && typeof rawBodyInjectOmitted !== 'boolean') {
      return undefined
    }

    const rawBodyInject = raw['bodyInject']
    if (rawBodyInject !== undefined) {
      if (typeof rawBodyInject !== 'string' || rawBodyInject.length === 0) return undefined
      if (rawBodyInjectOmitted === true) return undefined
      if (rawBodyInject.length > MAX_ATTESTED_BODY_INJECT_LENGTH) {
        return { platform, configJson, bodyInjectOmitted: true }
      }
      return { platform, configJson, bodyInject: rawBodyInject }
    }
    if (rawBodyInjectOmitted === true) {
      return { platform, configJson, bodyInjectOmitted: true }
    }
    return { platform, configJson }
  } catch {
    return undefined
  }
}
