import type { AttestationRound } from '../interfaces/plugin.js'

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
/** The verifier reads attestation responses of at most this many bytes, so a round's base64 evidence fits in it. */
export const MAX_ATTESTATION_EVIDENCE_LENGTH = 2 * 1024 * 1024

export interface AttestedSellerConfig {
  platform: 'dstack' | 'confidential-space'
  /**
   * A fixed list of fields of the attested seller config, as JSON: per provider in `seller.providers`
   * its `plugin`, `baseUrl` (origin only, absent when not configured), `endpoint` (`protocol` and `url` a Chat Completions
   * question is sent on to, without a query; absent when it is not a known API path), `fallbackUpstreams` (`baseUrl` as origin,
   * `upstreamModel` per service) and `services` (`upstreamModel`, `imageEditModel`, `extraProtocols`, `enabled`).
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
  /** The raw round behind a passing verdict; only in a read of this one seller. */
  attestation?: AttestationRound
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

/** Whether `value` is the nonce that names an attestation round: 32 bytes as lowercase hex. */
export function isAttestationNonce(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/**
 * Validate and copy an untrusted `attestation` from a verifier plugin. Undefined unless every field
 * is there and well-formed, so a round from a verifier that does not report its overrides is none.
 */
export function parseAttestationRound(raw: unknown): AttestationRound | undefined {
  try {
    if (!isPlainObject(raw)) return undefined
    const { nonce, channelBinding, evidence, boundUpstream, localOverrides } = raw
    if (boundUpstream !== undefined && typeof boundUpstream !== 'string') return undefined
    if (!isAttestationNonce(nonce)) return undefined
    if (channelBinding !== undefined && (typeof channelBinding !== 'string' || !/^[0-9a-f]{64}$/i.test(channelBinding))) return undefined
    if (!Array.isArray(localOverrides) || !localOverrides.every((name): name is string => typeof name === 'string')) return undefined
    if (!isPlainObject(evidence)) return undefined
    const entries = Object.entries(evidence)
    if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string')) return undefined
    if (entries.reduce((size, [id, bytes]) => size + id.length + bytes.length, 0) > MAX_ATTESTATION_EVIDENCE_LENGTH) return undefined
    return { nonce, ...(channelBinding !== undefined ? { channelBinding } : {}), evidence: Object.fromEntries(entries), ...(boundUpstream !== undefined ? { boundUpstream } : {}), localOverrides: [...localOverrides] }
  } catch {
    return undefined
  }
}
