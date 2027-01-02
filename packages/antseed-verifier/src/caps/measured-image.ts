import type { ClaimResult } from '../antseed-node-types.js'
import type { Capability, CapabilityVerifyInput } from '../capability.js'
import type { ParsedTdxQuote, TdMeasurements } from './tee-tdx.js'
import { checkProviderCode, isProofPending, isProviderCodeRule, type ProviderCodeRule } from '../provider-code.js'
import { isObj } from '../seller-config-rules.js'
import { claimId } from '../shared.js'

/**
 * Capability 'seller-provider-measured-image': proves the inference provider booted a
 * specific, approved software image. It compares the provider TDX quote's authenticated
 * measurements (MRTD + RTMR0-3) to an allow-list. The approved measurements are pure data
 * passed in via policy — never fetched, never known here — so this capability stays
 * provider-agnostic; the default list is in approved-providers.ts. An entry proves only what it
 * pins: one with neither RTMR3 nor `code` doesn't say which app runs. With no policy it returns
 * ok:false. It derives from the provider quote, so it has no own evidence.
 *
 * It also reports `seller-provider-code-proven`, which doesn't depend on what an entry leaves out.
 */

export const MEASURED_IMAGE_ID = 'seller-provider-measured-image'

/**
 * Passes only when one entry of the policy in force proves all of: a quote bound to this round, from
 * the provider's own origin, on its base system (MRTD, RTMR1 and RTMR2), running its signed public code.
 * Informational, and not a capability a seller is asked for: the buyer computes it.
 */
export const CODE_PROVEN_ID = 'seller-provider-code-proven'

/** One approved image fingerprint. Hex strings (no 0x); rtmrN optional (checked when present). */
export interface ApprovedMeasurement {
  mrtd: string
  rtmr0?: string
  rtmr1?: string
  rtmr2?: string
  rtmr3?: string
  /**
   * When present, the entry counts only for a quote bound to this round that a verified seller node
   * fetched from one of these https origins, the only one it sends prompts to.
   */
  origins?: readonly string[]
  /** Names the provider an entry approves, for the claim's detail. */
  provider?: string
  /** When present, the measured app must also be the provider's public code. Needs `origins`. */
  code?: ProviderCodeRule
}

export interface MeasuredImagePolicy {
  approvedMeasurements?: ApprovedMeasurement[]
}

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex')
}

/** A buyer's own policy is unchecked JSON: an entry with a field of another type matches nothing. */
function isMeasurement(m: unknown): m is ApprovedMeasurement {
  return isObj(m) && typeof m['mrtd'] === 'string'
    && ['rtmr0', 'rtmr1', 'rtmr2', 'rtmr3', 'provider'].every((field) => m[field] === undefined || typeof m[field] === 'string')
    && (m['origins'] === undefined || (Array.isArray(m['origins']) && m['origins'].every((o) => typeof o === 'string')))
    && (m['code'] === undefined || isProviderCodeRule(m['code']))
}

/**
 * A measurement matches only if every field it specifies equals the quote's value. `provenOrigin` is
 * the origin the provider cap verified this round, not the one the evidence names.
 */
function matches(m: unknown, td: TdMeasurements, provenOrigin: string | undefined): m is ApprovedMeasurement {
  if (!isMeasurement(m)) return false
  if (m.origins !== undefined && (provenOrigin === undefined || !m.origins.includes(provenOrigin))) return false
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

const CLAIM = claimId(MEASURED_IMAGE_ID)

/** Compares measurements only. Without a claim yet, the code of the matching entries in `coded` decides. */
function matchMeasurements(input: CapabilityVerifyInput): { quote?: ParsedTdxQuote; measured?: ClaimResult; coded: ApprovedMeasurement[]; caveat: string } {
  const fails = (detail: string) => ({ measured: { claim: CLAIM, ok: false, detail }, coded: [], caveat: '' })
  const quote = input.parsedQuote as ParsedTdxQuote | undefined
  const td = quote?.td
  if (!quote || !td) return fails('no TDX measurements available (a verified tee-tdx quote is required)')
  const approved: unknown = (input.policy as MeasuredImagePolicy | undefined)?.approvedMeasurements
  if (!Array.isArray(approved) || approved.length === 0) return fails('no approved measurement set configured')
  const found = approved.filter((m): m is ApprovedMeasurement => matches(m, td, input.round?.provider?.origin))
  const mrtd = `${hex(td.mrTd).slice(0, 16)}…`
  if (found.length === 0) return fails(`MRTD ${mrtd} matches no approved measurement`)
  // A matching measurement alone says nothing about freshness. Without a report_data scheme
  // that binds this quote to the round, it could be a genuine but replayed or borrowed quote.
  const caveat = quote.binding ? '' : ' (freshness/instance binding NOT verified — no report_data scheme declared)'
  const coded = found.filter((m) => m.code !== undefined)
  return {
    quote, coded, caveat,
    ...(coded.length < found.length ? { measured: { claim: CLAIM, ok: true, detail: `measurements match an approved image (MRTD ${mrtd})${caveat}` } } : {}),
  }
}

/** What a round registers: the claims for measured-image and code-proven, in that order. */
export const measuredProviderCapability = {
  id: MEASURED_IMAGE_ID,

  async verify(input: CapabilityVerifyInput): Promise<[measured: ClaimResult, codeProven: ClaimResult]> {
    const notProven: ClaimResult = { claim: claimId(CODE_PROVEN_ID), ok: false, detail: 'no approved entry proves the provider\'s origin, base system and signed code in this round' }
    const match = matchMeasurements(input)
    const { quote: p, coded, caveat } = match
    let { measured } = match
    if (!p?.td) return [measured!, notProven]
    // Entries can share a base system and differ in the code they approve, so one that fails doesn't decide.
    const failed: string[] = []
    for (const { code, origins, rtmr1, rtmr2, provider: name = 'provider' } of coded) {
      if (code === undefined) continue
      // Others can run the same public code: only its origin says that this is the provider.
      const checked = origins === undefined ? { error: 'its entry names no origins' } : await checkProviderCode(code, p, p.td.rtMr3)
      if ('error' in checked) {
        failed.push(`${name}: its origin and base system match, but not its public code: ${checked.error}`)
        continue
      }
      measured ??= { claim: CLAIM, ok: true, detail: `approved provider ${name} runs ${checked.runs}${caveat}` }
      // The kernel keeps the boot log, so an entry that doesn't pin it can't prove which code runs. An
      // entry with origins matched only because the quote is bound to this round.
      if (rtmr1 !== undefined && rtmr2 !== undefined) return [measured, { claim: notProven.claim, ok: true, detail: `${name} runs ${checked.runs}` }]
    }
    if (input.round && failed.length > 0 && isProofPending(p.code)) input.round.codeProofPending = true
    return [measured ?? { claim: CLAIM, ok: false, detail: [...new Set(failed)].join('; ') }, notProven]
  },
} satisfies Capability

/** The measured-image claim alone, for callers that use the capability directly. At once, unless an entry's code decides. */
export const measuredImageCapability = {
  id: MEASURED_IMAGE_ID,
  verify: (input: CapabilityVerifyInput): ClaimResult | Promise<ClaimResult> =>
    matchMeasurements(input).measured ?? measuredProviderCapability.verify(input).then(([measured]) => measured),
} satisfies Capability
