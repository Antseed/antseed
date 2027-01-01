import type { ClaimResult } from '../antseed-node-types.js'
import type { Capability, CapabilityVerifyInput } from '../capability.js'
import { isTcbAcceptable, type ParsedTdxQuote } from './tee-tdx.js'
import { claimId } from '../shared.js'

/**
 * Capability 'seller-provider-measured-image': proves the inference provider booted a
 * specific, approved software image. It compares the provider TDX quote's authenticated
 * measurements (MRTD + RTMR0-3) to an allow-list. The approved measurements are pure data
 * passed in via policy — never fetched, never known here — so the capability stays
 * provider-agnostic; the default list is in approved-provider-measurements.ts. With no
 * policy it returns ok:false. It derives from the provider quote, so it has no own evidence.
 */

const CAP_ID = 'seller-provider-measured-image'

/**
 * One approved image fingerprint. Hex strings (no 0x); rtmrN optional (checked when present). A match
 * passes the claim; only one that names every register counts as `providerMeasured`.
 */
export interface ApprovedMeasurement {
  mrtd: string
  rtmr0?: string
  rtmr1?: string
  rtmr2?: string
  rtmr3?: string
  /**
   * When present, the match counts only for a quote a verified seller node fetched from one of these
   * https origins, so a relay can't pass on another's.
   */
  origins?: readonly string[]
}

export interface MeasuredImagePolicy {
  approvedMeasurements?: ApprovedMeasurement[]
  /** Why the configured policy cannot be used; the claim then fails whatever the quote says. */
  malformedPolicy?: string
}

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex')
}

/**
 * A measurement matches only if every field it specifies equals the quote's value, and the quote came
 * from one of its origins. `verifiedOrigin` is the origin a verified seller node vouches for: the one
 * the quote's own evidence names is only the seller's word.
 */
function matches(m: ApprovedMeasurement, { td, origin }: ParsedTdxQuote, verifiedOrigin: string | undefined): boolean {
  if (!td) return false
  if (m.origins && (verifiedOrigin === undefined || verifiedOrigin !== origin || !m.origins.includes(verifiedOrigin))) return false
  const eq = (expected: string | undefined, actual: Uint8Array): boolean =>
    expected === undefined || expected.toLowerCase() === hex(actual)
  return (
    m.mrtd.toLowerCase() === hex(td.mrTd) &&
    eq(m.rtmr0, td.rtMr0) &&
    eq(m.rtmr1, td.rtMr1) &&
    eq(m.rtmr2, td.rtMr2) &&
    eq(m.rtmr3, td.rtMr3)
  )
}

/** Whether an entry names the whole boot chain and the workload (RTMR3). Without them any workload on that base matches. */
function pinsWorkload(m: ApprovedMeasurement): boolean {
  return [m.rtmr0, m.rtmr1, m.rtmr2, m.rtmr3].every((register) => register !== undefined)
}

export const measuredImageCapability: Capability = {
  id: CAP_ID,

  verify(input: CapabilityVerifyInput): ClaimResult {
    const claim = claimId(CAP_ID)
    const policy = input.policy as MeasuredImagePolicy | undefined
    if (policy?.malformedPolicy) return { claim, ok: false, detail: `malformed measured-image policy: ${policy.malformedPolicy}` }
    const p = input.parsedQuote as ParsedTdxQuote | undefined
    if (p?.error) return { claim, ok: false, detail: p.error }
    if (!p || !p.td) return { claim, ok: false, detail: 'no TDX measurements available (a verified tee-tdx quote is required)' }
    // Measurements count only from hardware that passes on its own: a revoked platform can report any it likes.
    if (!isTcbAcceptable(p.status)) return { claim, ok: false, detail: `provider TCB status not acceptable: ${p.status || 'unknown'}` }
    if (p.td.debug !== false) {
      return { claim, ok: false, detail: p.td.debug ? 'provider TDX debug mode is enabled' : 'provider TDX debug mode could not be determined' }
    }
    const approved = policy?.approvedMeasurements
    if (!approved || approved.length === 0) {
      return { claim, ok: false, detail: 'no approved measurement set configured' }
    }
    const facts = input.round?.providerFacts
    const matched = approved.filter((m) => matches(m, p, facts?.origin))
    if (matched.length === 0) {
      return { claim, ok: false, detail: `MRTD ${hex(p.td.mrTd).slice(0, 16)}… matches no approved measurement` }
    }
    // A matching measurement alone says nothing about freshness. Without a report_data scheme
    // that binds this quote to the round, it could be a genuine but replayed or borrowed quote.
    const workloadPinned = matched.some(pinsWorkload)
    if (workloadPinned && facts?.teeVerified && facts.freshnessBound) facts.measured = true
    const caveat = (workloadPinned ? '' : ' (workload NOT pinned — the approved entry does not name every register)')
      + (p.binding ? '' : ' (freshness/instance binding NOT verified — no report_data scheme declared)')
    return { claim, ok: true, detail: `measurements match an approved image (MRTD ${hex(p.td.mrTd).slice(0, 16)}…)${caveat}` }
  },
}
