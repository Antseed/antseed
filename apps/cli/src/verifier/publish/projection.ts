import { BILLING_CHECK, BILLING_VERDICT, KBF_V2_CHECK, KBF_V2_VERDICT, billingCheckMode, billingFlag, kbfV2CheckFlag, type BillingCheckBit, type BillingCheckConfig, type KbfV2CheckBit } from '@antseed/node/payments'
import { verdictOf, type AuditCheckId, type AuditVerdict, type CheckReading } from '../audit-checks.js'
import type { ResultReadings } from '../model-audit.js'
import { IMPOSSIBLE_CACHE_CODES } from '../methods/billing/billing-judge.js'
import type { ExcessivePriceRecordV1 } from '../methods/excessive-price/excessive-price.js'

/**
 * How one seller audit splits into the two V2 audits. KBF V2 gets the model's verdict from the statistical model tests
 * (`subject === 'model'`: the questions and flips); the billing audits get one flag per check bit from the definitive
 * tests (`subject === 'billing'`: billing, input overhead, output checks, token-count pre-check) and the
 * excessive-price check. A billing flag never makes a model DIFF, and a model finding never reaches the billing audits.
 */

export type ModelProjection = Pick<AuditVerdict, 'verdict' | 'flaggedBy' | 'passedBy'> & {
  value: number
  /** For a DIFF, the check bits of the model tests that flagged it (`KBF_V2_CHECK`); 0 for any other verdict. */
  checks: number
}

/** Which model test is which KBF V2 check bit. A model test without a bit never reaches the contract. */
export const MODEL_CHECK_BITS: Readonly<Partial<Record<AuditCheckId, KbfV2CheckBit>>> = {
  kbf: KBF_V2_CHECK.QUESTIONS,
  flips: KBF_V2_CHECK.RANDOMNESS,
}

/** Every check bit in use, as KBF V2 enables them from deployment. */
export const ALL_MODEL_CHECKS: number = Object.values(MODEL_CHECK_BITS).reduce<number>((mask, bit) => mask | kbfV2CheckFlag(bit!), 0)

function modelCheckFlag(check: AuditCheckId): number {
  const bit = MODEL_CHECK_BITS[check]
  return bit === undefined ? 0 : kbfV2CheckFlag(bit)
}

/**
 * The model's verdict, from the model tests' readings alone. A confirmation keeps only the model tests it repeats. A test
 * whose check is disabled on chain (`enabledChecks`, `AntseedKbfAuditsV2.enabledChecks`) does not count, as if it had not
 * run; a DIFF names the check of every test that flagged it. A DIFF no check names (the questions' DIFF without a reading
 * of theirs) is sent as UNDETERMINED: the contract refuses a DIFF with no check, and would revert the whole submission.
 */
export function projectModel(input: Pick<ResultReadings, 'readings' | 'questions' | 'confirming'>, enabledChecks: number = ALL_MODEL_CHECKS): ModelProjection {
  const model = input.readings.filter((reading) => reading.subject === 'model')
  const counts = (check: AuditCheckId) => (modelCheckFlag(check) & enabledChecks) !== 0
  const readings = model.filter((reading) => counts(reading.check))
  // With the questions disabled, their verdict does not count either: no test of theirs decides SAME or DIFF.
  const questions = counts('kbf') ? input.questions : 'UNDETERMINED'
  const ids = new Set(readings.map((reading) => reading.check))
  const confirming = input.confirming?.filter((check) => ids.has(check)) ?? null
  const audit = verdictOf(readings, questions, confirming && confirming.length > 0 ? confirming : null)
  const checks = audit.verdict === 'DIFF' ? audit.flaggedBy.reduce((mask, check) => mask | modelCheckFlag(check), 0) : 0
  const verdict = audit.verdict === 'DIFF' && checks === 0 ? 'UNDETERMINED' : audit.verdict
  return { verdict, flaggedBy: audit.flaggedBy, passedBy: audit.passedBy, value: KBF_V2_VERDICT[verdict], checks }
}

/** Which billing test or finding raises which check bit. */
export const BILLING_BIT_SOURCES: Readonly<Record<BillingCheckBit, string>> = {
  [BILLING_CHECK.INPUT_OVERBILL]: 'input-overhead flag, or billing INFLATED_INPUT',
  [BILLING_CHECK.OUTPUT_OVERBILL]: 'billing OUTPUT_INFLATED, or the echo or fixed-amount check flag',
  [BILLING_CHECK.IMPOSSIBLE_CACHE]: 'billing CACHED_ABOVE_INPUT, READ_PAST_EDIT, READ_ABOVE_PREFIX or FIRST_CALL_READ',
  [BILLING_CHECK.CLAIM_OVERCHARGE]: 'unmapped (cumulative-step PAID_ABOVE_USAGE stays local until per-request authenticated claims exist)',
  [BILLING_CHECK.EXCESSIVE_PRICE]: 'excessive-price flag',
  [BILLING_CHECK.TOKENIZER]: 'token-count pre-check flag',
}

/**
 * The output tests behind bit 1. `output-cap` stays unmapped: a reply past the requested limit, billed for exactly the
 * tokens delivered, is not overbilling.
 */
const OUTPUT_TESTS: readonly AuditCheckId[] = ['output-echo', 'output-offset']

export interface BillingProjection {
  /** The billing audits' verdict value (`BILLING_VERDICT`), or null when nothing about the seller's billing was judged. */
  verdict: number | null
  /** The bits sent with the verdict: on a FAULT every enabled raised bit, otherwise only observe-only bits. */
  flags: number
  /** Every bit the tests raised, before the check configs. */
  raised: number
  /** The raised bits whose check has a penalty: the ones that make the FAULT. */
  fault: number
  /** Raised bits dropped because their check is disabled on chain. */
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
  let bits = 0
  if (flagged('input-overhead') || diff.has('INFLATED_INPUT')) bits |= billingFlag(BILLING_CHECK.INPUT_OVERBILL)
  if (diff.has('OUTPUT_INFLATED') || OUTPUT_TESTS.some(flagged)) bits |= billingFlag(BILLING_CHECK.OUTPUT_OVERBILL)
  if ([...diff].some((code) => IMPOSSIBLE_CACHE_CODES.has(code as never))) bits |= billingFlag(BILLING_CHECK.IMPOSSIBLE_CACHE)
  // BILLING_CHECK.CLAIM_OVERCHARGE is intentionally not raised from `PAID_ABOVE_USAGE`: that diagnostic compares
  // the channel's cumulative SpendingAuth delta against one probe's fair cost, which falsely triggers on honest
  // catch-up steps covering other requests still owed on the same channel. Keep it as a local report finding until
  // per-request authenticated seller claims exist.
  if (input.excessive?.outcome === 'flag') bits |= billingFlag(BILLING_CHECK.EXCESSIVE_PRICE)
  if (flagged('tokens')) bits |= billingFlag(BILLING_CHECK.TOKENIZER)
  return bits
}

/**
 * The billing verdict under the contract's current check configs (`checkConfig(0..5)`, indexed by bit):
 * - a disabled bit is dropped (the contract refuses it);
 * - FAULT when a raised bit's check has a penalty, with every enabled raised bit;
 * - otherwise CLEAN when the billing and input-overhead tests both ran and passed and no billing test flagged, with
 *   any observe-only bits (penalty 0) riding on it; else UNDETERMINED with them. So an observe-only finding never
 *   sends a FAULT and a batch never reverts `InvalidResults`;
 * - no verdict when no billing test ran and no enabled bit was raised: an excessive-price `pass` alone says nothing
 *   about how the seller bills, and is never sent as a verdict.
 */
export function projectBilling(input: {
  readings?: readonly CheckReading[]
  billing?: ResultReadings['billing']
  excessive?: Pick<ExcessivePriceRecordV1, 'outcome' | 'reason'> | null
  checks: readonly BillingCheckConfig[]
}): BillingProjection {
  const readings = input.readings ?? []
  const raised = raisedBillingBits(input)
  let enabled = 0
  let fault = 0
  let observe = 0
  for (let bit = 0; bit < input.checks.length; bit += 1) {
    const flag = 1 << bit
    if ((raised & flag) === 0) continue
    const mode = billingCheckMode(input.checks[bit])
    if (mode === 'disabled') continue
    enabled |= flag
    if (mode === 'observe') observe |= flag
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
    reason: `${anyFlag ? 'a billing test flagged on an observe-only check' : 'the billing tests did not both pass'}${note}${dropped}`,
  }
}

const BIT_NAMES = Object.fromEntries(Object.entries(BILLING_CHECK).map(([name, bit]) => [bit, name])) as Record<number, string>

export function describeBits(flags: number): string {
  const names: string[] = []
  for (let bit = 0; bit < 8; bit += 1) if ((flags & (1 << bit)) !== 0) names.push(BIT_NAMES[bit] ?? `bit ${bit}`)
  return names.join(', ')
}
