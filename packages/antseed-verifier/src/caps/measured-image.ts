import type { ClaimResult } from '../antseed-node-types.js'
import type { Capability, CapabilityVerifyInput, VerifyRound } from '../capability.js'
import { isTcbAcceptable, type ParsedTdxQuote, type TdMeasurements } from './tee-tdx.js'
import { claimId } from '../shared.js'

/**
 * Capability 'seller-provider-measured-image': proves the inference provider booted a
 * specific, approved software image. It compares the provider TDX quote's authenticated
 * measurements (MRTD + RTMR0-3) to an allow-list. The approved measurements are pure data
 * passed in via policy, never fetched: the buyer's own, or else the built-in list in
 * approved-provider-measurements.ts. With no policy it returns ok:false. It derives from the
 * provider quote, so it has no own evidence.
 */

const CAP_ID = 'seller-provider-measured-image'

/** One approved image fingerprint. Hex strings (no 0x); rtmrN optional (checked when present). */
export interface ApprovedMeasurement {
  /** Shown in the claim detail; never compared. */
  name?: string
  mrtd: string
  rtmr0?: string
  rtmr1?: string
  rtmr2?: string
  rtmr3?: string
  /** When present, the quote must also have been fetched from one of these https origins. */
  origins?: readonly string[]
  /** The provider's own version of its VM image, when the version decides how its quotes are read. */
  vmVersion?: string
  /** When present, the provider TEE cap must have passed on a quote bound to the round by one of these report_data schemes. */
  requiredBindingSchemes?: readonly string[]
  /**
   * When present, a verified seller node must send prompts only through these plugins: the ones that
   * keep them unreadable to the provider's own front end, which this image does not cover.
   */
  requiredPlugins?: readonly string[]
  /** When true, the provider's GPUs must have passed seller-provider-gpu-cc in the same round. */
  requireGpuCc?: boolean
}

export interface MeasuredImagePolicy {
  approvedMeasurements?: ApprovedMeasurement[]
  /** Why the configured policy cannot be used; the claim then fails whatever the quote says. */
  malformedPolicy?: string
}

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex')
}

/** A measurement matches only if every field it specifies equals the quote's value. */
export function matchesMeasurement(m: ApprovedMeasurement, td: TdMeasurements): boolean {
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

/** What an entry asks for besides its measurements, in the order checked: whether it holds, and why not. */
function requirements(p: ParsedTdxQuote, round: VerifyRound | undefined): { met: (m: ApprovedMeasurement) => boolean; failure: string }[] {
  const plugins = round?.sellerNode?.plugins
  return [
    {
      met: (m) => !m.origins || (p.origin !== undefined && m.origins.includes(p.origin)),
      failure: `the quote ${p.origin ? `was fetched from ${p.origin}` : 'does not say where it was fetched from'}, not from that provider`,
    },
    {
      met: (m) => !m.requiredBindingSchemes || (p.binding !== undefined && m.requiredBindingSchemes.includes(p.binding.scheme)),
      failure: p.binding ? `that image's quotes are not bound by report_data scheme "${p.binding.scheme}"` : 'the quote declares no report_data scheme, which that image requires',
    },
    {
      // A declared scheme is only the seller's word until the provider TEE cap has checked it, signature included.
      met: (m) => !m.requiredBindingSchemes || (round?.providerFacts?.teeVerified === true && round.providerFacts.freshnessBound === true),
      failure: 'the provider TEE check, which verifies that binding, did not pass',
    },
    {
      met: (m) => !m.requiredPlugins || (plugins !== undefined && plugins.length > 0 && plugins.every((plugin) => m.requiredPlugins!.includes(plugin))),
      failure: plugins && plugins.length > 0
        ? `the seller sends prompts with plugin ${plugins.join(', ')}, which does not encrypt them to that image`
        : 'no verified seller node shows that prompts are encrypted to that image',
    },
    {
      met: (m) => m.requireGpuCc !== true || round?.providerFacts?.gpuCcStatus === 'passed',
      failure: round?.providerFacts?.gpuCcStatus === 'failed' ? 'its GPU attestation did not pass' : 'the seller returned no GPU attestation, which that image requires',
    },
  ]
}

export const measuredImageCapability: Capability = {
  id: CAP_ID,

  verify(input: CapabilityVerifyInput): ClaimResult {
    const claim = claimId(CAP_ID)
    const policy = input.policy as MeasuredImagePolicy | undefined
    if (policy?.malformedPolicy) return { claim, ok: false, detail: `malformed measured-image policy: ${policy.malformedPolicy}` }
    const p = input.parsedQuote as ParsedTdxQuote | undefined
    const td = p?.td
    if (p?.error) return { claim, ok: false, detail: p.error }
    if (!p || !td) return { claim, ok: false, detail: 'no TDX measurements available (a verified tee-tdx quote is required)' }
    // Measurements count only from hardware that passes on its own: a revoked platform can report any it likes.
    if (!isTcbAcceptable(p.status)) return { claim, ok: false, detail: `provider TCB status not acceptable: ${p.status || 'unknown'}` }
    if (td.debug !== false) {
      return { claim, ok: false, detail: td.debug ? 'provider TDX debug mode is enabled' : 'provider TDX debug mode could not be determined' }
    }
    const approved = policy?.approvedMeasurements
    if (!approved || approved.length === 0) {
      return { claim, ok: false, detail: 'no approved measurement set configured' }
    }
    const mrtd = `MRTD ${hex(td.mrTd).slice(0, 16)}…`
    let candidates = approved.filter((m) => matchesMeasurement(m, td))
    if (candidates.length === 0) return { claim, ok: false, detail: `${mrtd} matches no approved measurement` }
    for (const { met, failure } of requirements(p, input.round)) {
      const { name } = candidates[0]!
      candidates = candidates.filter(met)
      if (candidates.length === 0) {
        return { claim, ok: false, detail: `measurements match approved image "${name ?? 'unnamed'}" (${mrtd}), but ${failure}` }
      }
    }
    const matched = candidates[0]!
    // A matching measurement alone says nothing about freshness. Without a report_data scheme
    // that binds this quote to the round, it could be a genuine but replayed or borrowed quote.
    const facts = input.round?.providerFacts
    if (facts?.teeVerified && facts.freshnessBound) facts.measured = true
    const caveat = p.binding ? '' : ' (freshness/instance binding NOT verified — no report_data scheme declared)'
    return { claim, ok: true, detail: `measurements match ${matched.name ? `approved image "${matched.name}"` : 'an approved image'} (${mrtd})${caveat}` }
  },
}
