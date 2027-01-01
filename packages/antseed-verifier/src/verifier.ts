import { randomBytes } from 'node:crypto'
import type { AntseedVerifierPlugin, ClaimResult, VerifyContext, VerifyResult } from './antseed-node-types.js'
import './caps/index.js' // side-effect: register the capability menu
import { capabilityIds, getCapability, type AttestedTeeFacts, type VerifyRound } from './capability.js'
import type { VerifyConfidentialSpaceTokenFn } from './confidential-space.js'
import {
  NODE_TEE_CAP_ID,
  PROVIDER_TEE_CAP_ID,
  coversEveryUpstream,
  defaultVerifyQuote,
  verifyTdxEvidence,
  type ParsedTdxQuote,
  type VerifyQuoteFn,
} from './caps/tee-tdx.js'
import { PROVIDER_CLAIMS_CAP_ID } from './caps/provider-claims.js'
import { readFileSync } from 'node:fs'
import type { ApprovedMeasurement, MeasuredImagePolicy } from './caps/measured-image.js'
import { APPROVED_PROVIDER_MEASUREMENTS } from './approved-provider-measurements.js'
import { readApprovedNodeBuilds } from './approved-node-measurements.js'
import { isObj } from './seller-config-rules.js'
import { parseStrictJson } from './strict-json.js'
import {
  NONCE_BYTES,
  VERIFIER_ID,
  claimId,
  decodeAttestResponse,
  encodeAttestRequest,
  normalizePeerId,
} from './shared.js'

/**
 * Buyer half. It fetches per-capability evidence from the seller in one attestation round,
 * verifies each requested capability, and returns one ClaimResult per capability. The
 * overall verdict passes only when every required capability passed; extra caps the seller
 * evidenced are reported as informational claims.
 */

/** measured-image derives from (targets) the provider quote; it has no own evidence. */
const MEASURED_IMAGE_ID = 'seller-provider-measured-image'
const SELLER_BOUND_ID = 'seller-bound'

/**
 * The caps that must pass for ok=true. It defaults to the seller node's genuine TDX hardware
 * and the seller-identity binding (the provider TEE, measured-image, and gpu are then
 * informational). A buyer can override the set via ANTSEED_VERIFIER_REQUIRED_CAPS
 * (comma-separated cap ids) to gate on a different guarantee — e.g. a provenance-focused
 * buyer that requires the downstream provider's TEE: "seller-provider-tee-genuine,seller-bound".
 * Note: requiring the provider TEE proves genuine, round-bound provider hardware, not that
 * the seller node kept the buyer's data private (a non-TEE seller node still sees plaintext).
 */
const DEFAULT_REQUIRED_CAPS = [NODE_TEE_CAP_ID, SELLER_BOUND_ID]

/**
 * Buyer's required-cap set. Reads ANTSEED_VERIFIER_REQUIRED_CAPS (comma-separated), else the
 * default. An unknown or absent required cap never has a passing claim, so ok fails closed.
 */
export function readRequiredCaps(): string[] {
  const ids = (process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean)
  return ids.length > 0 ? ids : DEFAULT_REQUIRED_CAPS
}
/** The TDX caps whose own evidence is DCAP-verified independently into a per-cap parse. */
const TDX_CAP_IDS = [NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID]
/** Derived cap (no own evidence): always worth reporting; verifies the provider quote. */
const DERIVED_CAPS = [MEASURED_IMAGE_ID]
/** Which TDX parse each cap's verify consumes (TDX caps read their own; provider-derived caps the provider's). */
const PARSE_SOURCE: Record<string, string> = {
  [NODE_TEE_CAP_ID]: NODE_TEE_CAP_ID,
  [PROVIDER_TEE_CAP_ID]: PROVIDER_TEE_CAP_ID,
  [MEASURED_IMAGE_ID]: PROVIDER_TEE_CAP_ID,
  [PROVIDER_CLAIMS_CAP_ID]: PROVIDER_TEE_CAP_ID,
}

/** Answers that say the seller could not be reached for now. A 500 is its prover's own answer, so it counts. */
const TRANSIENT_STATUS_CODES: ReadonlySet<number> = new Set([502, 503, 504])

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Buyer measured-image policy: the approved-measurement allow-list, read from
 * ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY — inline JSON, or "@/path/to/policy.json". Without it,
 * the built-in APPROVED_PROVIDER_MEASUREMENTS apply; a policy that is set replaces them, and an empty
 * list approves no image. One that is
 * set but is not exactly a list of approved measurements (an unknown field or a mistyped hash included)
 * is returned as `malformedPolicy`, which fails measured-image: it never counts as no policy.
 */
export function readMeasuredImagePolicy(): MeasuredImagePolicy {
  const raw = process.env['ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY']?.trim()
  if (!raw) return { approvedMeasurements: [...APPROVED_PROVIDER_MEASUREMENTS] }
  try {
    const json = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw
    const policy = parseStrictJson(json)
    if (!isObj(policy)) throw new Error('not a JSON object')
    const unknown = Object.keys(policy).find((key) => key !== 'approvedMeasurements')
    if (unknown !== undefined) throw new Error(`unknown field "${unknown}"`)
    const approved = policy['approvedMeasurements']
    if (!Array.isArray(approved) || !approved.every(isApprovedMeasurement)) {
      throw new Error('approvedMeasurements must be a list of { mrtd, rtmr0?, rtmr1?, rtmr2?, rtmr3?, origins? }, each register 96 hex characters and origins a non-empty list of https origins')
    }
    return { approvedMeasurements: approved }
  } catch (err) {
    process.stderr.write(`[verifier] ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY cannot be used: ${msg(err)}\n`)
    return { malformedPolicy: msg(err) }
  }
}

const MEASUREMENT_FIELDS: ReadonlySet<string> = new Set(['mrtd', 'rtmr0', 'rtmr1', 'rtmr2', 'rtmr3'])

function isApprovedMeasurement(value: unknown): value is ApprovedMeasurement {
  return isObj(value) && value['mrtd'] !== undefined && Object.entries(value).every(([key, field]) => key === 'origins'
    ? Array.isArray(field) && field.length > 0 && field.every(isHttpsOrigin)
    : MEASUREMENT_FIELDS.has(key) && typeof field === 'string' && /^[0-9a-fA-F]{96}$/.test(field))
}

/** An https origin exactly as quotes report theirs: no credentials, path, query, fragment or default port. */
function isHttpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}

/**
 * When no evidence is available, fail every required cap with the same reason. `transient` says the
 * round never got an answer, so the buyer keeps no verdict against the seller.
 */
function failAll(detail: string, requiredCaps: string[], transient = false): VerifyResult {
  return {
    ok: false,
    claims: requiredCaps.map((id) => ({ claim: claimId(id), ok: false, detail })),
    ...(transient ? { metadata: { transient: true } } : {}),
  }
}

/** Core orchestration; the DCAP check is injectable for testing. */
export async function runVerify(
  ctx: VerifyContext,
  verifyQuote: VerifyQuoteFn = defaultVerifyQuote,
  verifyConfidentialSpaceToken?: VerifyConfidentialSpaceTokenFn,
): Promise<VerifyResult> {
  const requiredCaps = readRequiredCaps()
  let peerId: string
  try {
    peerId = normalizePeerId(ctx.peerId)
  } catch (err) {
    return failAll(msg(err), requiredCaps)
  }

  const nonce = randomBytes(NONCE_BYTES)
  // Offer the whole menu; the seller returns evidence only for the caps its infra supports.
  const requested = capabilityIds()

  let resp
  try {
    resp = await ctx.fetchFromSeller({
      method: 'POST',
      path: ctx.attestPath,
      headers: { 'content-type': 'application/json' },
      body: encodeAttestRequest(nonce, requested, true),
    })
  } catch (err) {
    return failAll(`attestation request failed: ${msg(err)}`, requiredCaps, true)
  }

  if (resp.statusCode !== 200) {
    return failAll(`attestation service returned HTTP ${resp.statusCode}`, requiredCaps, TRANSIENT_STATUS_CODES.has(resp.statusCode))
  }

  let evidence: Record<string, Uint8Array>
  try {
    evidence = decodeAttestResponse(resp.body)
  } catch (err) {
    return failAll(`malformed attestation response: ${msg(err)}`, requiredCaps)
  }

  // DCAP-verify each TDX cap's own evidence independently; share each parse with its dependents.
  const now = Math.floor(Date.now() / 1000)
  const parsedByCap = new Map<string, ParsedTdxQuote>()
  for (const id of TDX_CAP_IDS) {
    const ev = evidence[id]
    if (ev) parsedByCap.set(id, await verifyTdxEvidence(ev, verifyQuote, now, verifyConfidentialSpaceToken))
  }

  // Verify the required caps, any cap the seller returned evidence for, and derived caps.
  const wanted = new Set([...requiredCaps, ...Object.keys(evidence), ...DERIVED_CAPS])
  const measuredImagePolicy = readMeasuredImagePolicy()
  const approvedNodeBuilds = readApprovedNodeBuilds()
  const channelBinding = resp.channelBinding
  const claims: ClaimResult[] = []
  const round: VerifyRound = {}
  for (const capId of capabilityIds()) {
    if (!wanted.has(capId)) continue
    const cap = getCapability(capId)
    if (!cap) continue
    const source = PARSE_SOURCE[capId]
    const parsed = source ? parsedByCap.get(source) : undefined
    const policy = capId === MEASURED_IMAGE_ID ? measuredImagePolicy : capId === NODE_TEE_CAP_ID ? approvedNodeBuilds : undefined
    try {
      const out = await cap.verify({ nonce, peerId, evidence: evidence[capId], parsedQuote: parsed, evidenceBundle: evidence, policy, channelBinding, round })
      claims.push(...(Array.isArray(out) ? out : [out]))
    } catch (err) {
      claims.push({ claim: claimId(capId), ok: false, detail: `verify threw: ${msg(err)}` })
    }
  }

  // The verdict is for the whole seller, so a required proof of its provider must cover all its upstreams.
  const ok = requiredCaps.every((id) => claims.some((c) => c.claim === claimId(id) && c.ok)
    && ((id !== PROVIDER_TEE_CAP_ID && id !== MEASURED_IMAGE_ID) || coversEveryUpstream(round)))
  const nodeClaimPassed = claims.some((c) => c.claim === claimId(NODE_TEE_CAP_ID) && c.ok)
  const sellerConfig = nodeClaimPassed ? round.sellerNode?.sellerConfig : undefined
  const malformedPolicy = measuredImagePolicy.malformedPolicy !== undefined
  // Without a verified node the facts describe nothing a buyer may rely on.
  if (!nodeClaimPassed && !malformedPolicy) return { ok, claims }
  const provider = round.providerFacts
  const teeFacts: AttestedTeeFacts = {
    schemaVersion: 1,
    nodeVerified: nodeClaimPassed,
    providerTeeVerified: provider?.teeVerified === true,
    providerFreshnessBound: provider?.freshnessBound === true,
    providerMeasured: provider?.measured === true,
    providerGpuCcStatus: provider?.gpuCcStatus ?? 'absent',
    ...(provider?.origin ? { providerOrigin: provider.origin } : {}),
    ...(malformedPolicy ? { malformedPolicy } : {}),
  }
  return { ok, claims, metadata: { ...(sellerConfig ? { sellerConfig } : {}), teeFacts } }
}

const verifierPlugin: AntseedVerifierPlugin = {
  type: 'verifier',
  name: VERIFIER_ID,
  displayName: 'TEE attestation verifier (Intel TDX / DCAP)',
  version: '0.1.17',
  description:
    'Capability-based seller attestation: one claim per capability. Requires the seller node\'s genuine Intel TDX hardware running an approved seller build on the buyer\'s own connection (seller-node-tee-genuine) and a seller-identity binding over the whole bundle (seller-bound); also reports the provider TEE (seller-provider-tee-genuine), measured-image and gpu-cc when available.',
  verify: (ctx) => runVerify(ctx),
}

export default verifierPlugin
