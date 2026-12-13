import { BILLING_CHECK, BILLING_SEVERITY, BILLING_VERDICT, KBF_V2_VERDICT, billingFlag, type BillingCheckBit } from '@antseed/node/payments'
import { verdictOf, type AuditCheckId, type AuditVerdict, type CheckReading } from '../audit-checks.js'
import type { ResultReadings } from '../model-audit.js'
import { IMPOSSIBLE_CACHE_CODES } from '../methods/billing/billing-judge.js'
import type { ExcessivePriceRecordV1 } from '../methods/excessive-price/excessive-price.js'

/**
 * How one seller audit splits into the two V2 audits. KBF V2 gets the model's verdict from the tests that judge which
 * model answers (`subject === 'model'`: the questions, tokens, flips); the billing audits get one flag per check bit
 * from the tests that judge how the seller bills (`subject === 'billing'`) and the excessive-price check. A billing
 * flag never makes a model DIFF, and a model finding never reaches the billing audits.
 */

export type ModelProjection = Pick<AuditVerdict, 'verdict' | 'flaggedBy' | 'passedBy'> & { value: number }

/** The model's verdict, from the model tests' readings alone. A confirmation keeps only the model tests it repeats. */
export function projectModel(input: Pick<ResultReadings, 'readings' | 'questions' | 'confirming'>): ModelProjection {
  const readings = input.readings.filter((reading) => reading.subject === 'model')
  const ids = new Set(readings.map((reading) => reading.check))
  const confirming = input.confirming?.filter((check) => ids.has(check)) ?? null
  const audit = verdictOf(readings, input.questions, confirming && confirming.length > 0 ? confirming : null)
  return { verdict: audit.verdict, flaggedBy: audit.flaggedBy, passedBy: audit.passedBy, value: KBF_V2_VERDICT[audit.verdict] }
}

/** Which billing test or finding raises which check bit. */
export const BILLING_BIT_SOURCES: Readonly<Record<BillingCheckBit, string>> = {
  [BILLING_CHECK.INPUT_OVERBILL]: 'input-overhead flag, or billing INFLATED_INPUT',
  [BILLING_CHECK.OUTPUT_OVERBILL]: 'billing OUTPUT_INFLATED, or the echo, fixed-amount or cap check flag',
  [BILLING_CHECK.IMPOSSIBLE_CACHE]: 'billing CACHED_ABOVE_INPUT, READ_PAST_EDIT, READ_ABOVE_PREFIX or FIRST_CALL_READ',
  [BILLING_CHECK.CLAIM_OVERCHARGE]: 'billing PAID_ABOVE_USAGE',
  [BILLING_CHECK.EXCESSIVE_PRICE]: 'excessive-price flag',
}

/**
 * The output tests behind bit 1. `output-cap` (does a seller bill beyond the reply limit it was given?) is mapped to
 * bit 1 too, and is inert today: `AUDIT_TEST_COUNTS` does not count it, so its reading is always inactive and never
 * flags. It becomes a bit 1 flag the day the table counts it, with no change here.
 */
const OUTPUT_TESTS: readonly AuditCheckId[] = ['output-echo', 'output-offset', 'output-cap']

export interface BillingProjection {
  /** The billing audits' verdict value (`BILLING_VERDICT`), or null when nothing about the seller's billing was judged. */
  verdict: number | null
  /** The bits sent with the verdict: on a FAULT every enabled raised bit, otherwise only OBSERVE bits. */
  flags: number
  /** Every bit the tests raised, before the severities. */
  raised: number
  /** The raised bits whose check is above OBSERVE: the ones that make the FAULT. */
  fault: number
  /** Raised bits dropped because their check is DISABLED on chain. */
  disabled: number
  reason: string
}

function readingOf(readings: readonly CheckReading[], check: AuditCheckId): CheckReading | undefined {
  return readings.find((reading) => reading.check === check && reading.inactive === undefined)
}

/** The bits the tests raised, with each one's source. */
export function raisedBillingBits(input: { readings?: readonly CheckReading[]; billing?: ResultReadings['billing']; excessive?: Pick<ExcessivePriceRecordV1, 'outcome'> | null }): number {
  const readings = input.readings ?? []
  const flagged = (check: AuditCheckId) => readingOf(readings, check)?.outcome === 'flag'
  const billingFlagged = flagged('billing')
  const diff = billingFlagged ? new Set(input.billing?.diffFindings ?? []) : new Set<string>()
  const findings = new Set(input.billing?.findings ?? [])
  let bits = 0
  if (flagged('input-overhead') || diff.has('INFLATED_INPUT')) bits |= billingFlag(BILLING_CHECK.INPUT_OVERBILL)
  if (diff.has('OUTPUT_INFLATED') || OUTPUT_TESTS.some(flagged)) bits |= billingFlag(BILLING_CHECK.OUTPUT_OVERBILL)
  if ([...diff].some((code) => IMPOSSIBLE_CACHE_CODES.has(code as never))) bits |= billingFlag(BILLING_CHECK.IMPOSSIBLE_CACHE)
  if (findings.has('PAID_ABOVE_USAGE')) bits |= billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE)
  if (input.excessive?.outcome === 'flag') bits |= billingFlag(BILLING_CHECK.EXCESSIVE_PRICE)
  return bits
}

/**
 * The billing verdict under the contract's current severities (`checkSeverity(0..4)`, indexed by bit):
 * - a DISABLED bit is dropped (the contract refuses it);
 * - FAULT when a raised bit is above OBSERVE, with every enabled raised bit;
 * - otherwise CLEAN when the billing and input-overhead tests both ran and passed and no billing test flagged, with
 *   any OBSERVE bits riding on it; else UNDETERMINED with them. So an OBSERVE-only finding never sends a FAULT and a
 *   batch never reverts `InvalidResults`;
 * - no verdict when no billing test ran and no enabled bit was raised: an excessive-price `pass` alone says nothing
 *   about how the seller bills, and is never sent as a verdict.
 */
export function projectBilling(input: {
  readings?: readonly CheckReading[]
  billing?: ResultReadings['billing']
  excessive?: Pick<ExcessivePriceRecordV1, 'outcome' | 'reason'> | null
  severities: readonly number[]
}): BillingProjection {
  const readings = input.readings ?? []
  const raised = raisedBillingBits(input)
  let enabled = 0
  let fault = 0
  let observe = 0
  for (let bit = 0; bit < input.severities.length; bit += 1) {
    const flag = 1 << bit
    if ((raised & flag) === 0) continue
    const severity = input.severities[bit] ?? BILLING_SEVERITY.DISABLED
    if (severity === BILLING_SEVERITY.DISABLED) continue
    enabled |= flag
    if (severity === BILLING_SEVERITY.OBSERVE) observe |= flag
    else fault |= flag
  }
  const disabled = raised & ~enabled
  const billingTests = readings.filter((reading) => reading.subject === 'billing' && reading.inactive === undefined && reading.outcome !== 'not-run')
  if (billingTests.length === 0 && enabled === 0) {
    return { verdict: null, flags: 0, raised, fault, disabled, reason: 'no billing test ran for this seller' }
  }
  if (fault !== 0) {
    return { verdict: BILLING_VERDICT.FAULT, flags: enabled, raised, fault, disabled, reason: `raised ${describeBits(fault)}` }
  }
  const passed = (check: AuditCheckId) => readingOf(readings, check)?.outcome === 'pass'
  const anyFlag = billingTests.some((reading) => reading.outcome === 'flag')
  const clean = passed('billing') && passed('input-overhead') && !anyFlag
  const note = observe !== 0 ? `, observed ${describeBits(observe)}` : ''
  const dropped = disabled !== 0 ? `, ${describeBits(disabled)} disabled on chain` : ''
  if (clean) return { verdict: BILLING_VERDICT.CLEAN, flags: observe, raised, fault, disabled, reason: `billing and input overhead passed${note}${dropped}` }
  return {
    verdict: BILLING_VERDICT.UNDETERMINED, flags: observe, raised, fault, disabled,
    reason: `${anyFlag ? 'a billing test flagged on a check below FAULT' : 'the billing tests did not both pass'}${note}${dropped}`,
  }
}

const BIT_NAMES = Object.fromEntries(Object.entries(BILLING_CHECK).map(([name, bit]) => [bit, name])) as Record<number, string>

export function describeBits(flags: number): string {
  const names: string[] = []
  for (let bit = 0; bit < 8; bit += 1) if ((flags & (1 << bit)) !== 0) names.push(BIT_NAMES[bit] ?? `bit ${bit}`)
  return names.join(', ')
}
