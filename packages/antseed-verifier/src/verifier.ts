import { randomBytes } from 'node:crypto'
import type { AntseedVerifierPlugin, ClaimResult, VerifyContext, VerifyResult } from './antseed-node-types.js'
import './caps/index.js' // side-effect: register the capability menu
import { capabilityIds, getCapability, type VerifyRound } from './capability.js'
import type { VerifyConfidentialSpaceTokenFn } from './confidential-space.js'
import {
  NODE_TEE_CAP_ID,
  PROVIDER_TEE_CAP_ID,
  defaultVerifyQuote,
  verifyTdxEvidence,
  type ParsedTdxQuote,
  type VerifyQuoteFn,
} from './caps/tee-tdx.js'
import { PROVIDER_CLAIMS_CAP_ID } from './caps/provider-claims.js'
import { UPSTREAM_POLICY_CAP_ID, upstreamPolicyMissing, upstreamPolicyNotJudged } from './caps/upstream-policy.js'
import { readUpstreamPolicyRequest, type UpstreamPolicyRead } from './upstream-policy.js'
import { readFileSync } from 'node:fs'
import type { MeasuredImagePolicy } from './caps/measured-image.js'
import { readApprovedNodeBuilds } from './approved-node-measurements.js'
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

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Buyer measured-image policy: the approved-measurement allow-list, read from
 * ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY — inline JSON, or "@/path/to/policy.json". Without it,
 * measured-image reports ok:false ("no approved measurement set configured"). A parse failure
 * disables the policy instead of throwing the whole verification round.
 */
export function readMeasuredImagePolicy(): MeasuredImagePolicy | undefined {
  const raw = process.env['ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY']?.trim()
  if (!raw) return undefined
  try {
    const json = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw
    return JSON.parse(json) as MeasuredImagePolicy
  } catch (err) {
    process.stderr.write(`[verifier] ignoring ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY: ${msg(err)}\n`)
    return undefined
  }
}

/**
 * When no evidence is available, fail every required cap with the same reason. A caller's
 * upstream policy still gets its one summary claim, saying why no service was judged, and a
 * required upstream policy capability without a policy says that none was passed.
 */
function failAll(detail: string, requiredCaps: string[], policyRead: UpstreamPolicyRead | undefined): VerifyResult {
  const claims: ClaimResult[] = requiredCaps
    .filter((id) => id !== UPSTREAM_POLICY_CAP_ID)
    .map((id) => ({ claim: claimId(id), ok: false, detail }))
  if (policyRead !== undefined) claims.push(upstreamPolicyNotJudged(policyRead))
  else if (requiredCaps.includes(UPSTREAM_POLICY_CAP_ID)) claims.push(upstreamPolicyMissing())
  return { ok: false, claims }
}

/**
 * The caller's upstream policy, read once, or undefined when the caller passed none. The round
 * judges this checked copy, whatever the caller does to its own object later; a getter that
 * throws counts as an invalid policy.
 */
function readCallerPolicy(ctx: VerifyContext): UpstreamPolicyRead | undefined {
  let value: unknown
  try {
    value = ctx.upstreamPolicy
  } catch {
    return { error: { code: 'invalid-policy', text: 'the policy could not be read' } }
  }
  return value === undefined ? undefined : readUpstreamPolicyRequest(value)
}

/** Core orchestration; the DCAP check is injectable for testing. */
export async function runVerify(
  ctx: VerifyContext,
  verifyQuote: VerifyQuoteFn = defaultVerifyQuote,
  verifyConfidentialSpaceToken?: VerifyConfidentialSpaceTokenFn,
): Promise<VerifyResult> {
  // Before the first await, so the policy is the one the caller passed.
  const policyRead = readCallerPolicy(ctx)
  const requiredCaps = readRequiredCaps()
  let peerId: string
  try {
    peerId = normalizePeerId(ctx.peerId)
  } catch (err) {
    return failAll(msg(err), requiredCaps, policyRead)
  }

  const nonce = randomBytes(NONCE_BYTES)
  // Offer the whole menu; the seller returns evidence only for the caps its infra supports. The
  // upstream policy cap has nothing to collect and stays off the menu, so the request is the same
  // with or without a policy.
  const requested = capabilityIds().filter((id) => id !== UPSTREAM_POLICY_CAP_ID)

  let resp
  try {
    resp = await ctx.fetchFromSeller({
      method: 'POST',
      path: ctx.attestPath,
      headers: { 'content-type': 'application/json' },
      body: encodeAttestRequest(nonce, requested, true),
    })
  } catch (err) {
    return failAll(`attestation request failed: ${msg(err)}`, requiredCaps, policyRead)
  }

  if (resp.statusCode !== 200) {
    return failAll(`attestation service returned HTTP ${resp.statusCode}`, requiredCaps, policyRead)
  }

  let evidence: Record<string, Uint8Array>
  try {
    evidence = decodeAttestResponse(resp.body)
  } catch (err) {
    return failAll(`malformed attestation response: ${msg(err)}`, requiredCaps, policyRead)
  }

  // DCAP-verify each TDX cap's own evidence independently; share each parse with its dependents.
  const now = Math.floor(Date.now() / 1000)
  const parsedByCap = new Map<string, ParsedTdxQuote>()
  for (const id of TDX_CAP_IDS) {
    const ev = evidence[id]
    if (ev) parsedByCap.set(id, await verifyTdxEvidence(ev, verifyQuote, now, verifyConfidentialSpaceToken))
  }

  // Verify the required caps, any cap the seller returned evidence for, and derived caps. The
  // upstream policy cap runs when the caller passed a policy or requires the cap, never because
  // the seller's answer names it.
  const wanted = new Set([
    ...requiredCaps,
    ...Object.keys(evidence).filter((id) => id !== UPSTREAM_POLICY_CAP_ID),
    ...DERIVED_CAPS,
    ...(policyRead !== undefined ? [UPSTREAM_POLICY_CAP_ID] : []),
  ])
  const measuredImagePolicy = readMeasuredImagePolicy()
  const approvedNodeBuilds = readApprovedNodeBuilds()
  const channelBinding = resp.channelBinding
  const claims: ClaimResult[] = []
  const round: VerifyRound = {}
  for (const capId of capabilityIds()) {
    if (!wanted.has(capId)) continue
    const cap = getCapability(capId)
    if (!cap) continue
    // A refused policy is answered here, from the reading taken at entry, and so is a required
    // capability without a policy (the capability is then wanted only because it is required).
    if (capId === UPSTREAM_POLICY_CAP_ID && policyRead === undefined) {
      claims.push(upstreamPolicyMissing())
      continue
    }
    if (capId === UPSTREAM_POLICY_CAP_ID && policyRead !== undefined && 'error' in policyRead) {
      claims.push(upstreamPolicyNotJudged(policyRead))
      continue
    }
    const source = PARSE_SOURCE[capId]
    const parsed = source ? parsedByCap.get(source) : undefined
    const policy = capId === MEASURED_IMAGE_ID ? measuredImagePolicy
      : capId === NODE_TEE_CAP_ID ? approvedNodeBuilds
      : undefined
    // The checked copy read at entry, so the cap neither reads nor copies the caller's object again.
    const upstreamPolicyRead = capId === UPSTREAM_POLICY_CAP_ID ? policyRead : undefined
    try {
      const out = await cap.verify({ nonce, peerId, evidence: evidence[capId], parsedQuote: parsed, evidenceBundle: evidence, policy, upstreamPolicyRead, channelBinding, round })
      claims.push(...(Array.isArray(out) ? out : [out]))
    } catch (err) {
      claims.push({ claim: claimId(capId), ok: false, detail: `verify threw: ${msg(err)}` })
    }
  }

  const ok = requiredCaps.every((id) => claims.some((c) => c.claim === claimId(id) && c.ok))
  return { ok, claims }
}

const verifierPlugin: AntseedVerifierPlugin = {
  type: 'verifier',
  name: VERIFIER_ID,
  displayName: 'TEE attestation verifier (Intel TDX / DCAP)',
  version: '0.1.7',
  description:
    'Capability-based seller attestation: one claim per capability. Requires the seller node\'s genuine Intel TDX hardware running an approved seller build on the buyer\'s own connection (seller-node-tee-genuine) and a seller-identity binding over the whole bundle (seller-bound); also reports the provider TEE (seller-provider-tee-genuine), measured-image and gpu-cc when available.',
  verify: (ctx) => runVerify(ctx),
}

export default verifierPlugin
