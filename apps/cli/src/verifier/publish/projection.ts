import {
  INTEGRITY_CHECK, INTEGRITY_VERDICT, KBF_V2_CHECK, VERIFIER_VERDICT, integrityCheckMode, integrityFlag, kbfV2CheckFlag,
  type IntegrityCheckBit, type IntegrityCheckConfig, type KbfV2CheckBit, type VerifierVerdict,
} from '@antseed/node/payments'
import { checksWith, verdictOf, type AuditCheckId, type AuditVerdict, type CheckReading } from '../audit-checks.js'
import { IMPOSSIBLE_CACHE_CODES } from '../methods/billing/billing-judge.js'
import type { ResultReadings } from '../model-audit.js'

/**
 * How one seller audit splits into the two V2 audits. KBF V2 gets the model's verdict from the statistical model tests
 * it has a check bit for (the questions and FLIPS). The billing audits get one flag per check bit from the definitive
 * tests (`subject === 'billing'`: billing, input overhead, the output checks, the token-count pre-check). A billing flag
 * never makes a model DIFF, and a model finding never reaches the billing audits.
 */

export type ModelProjection = Pick<AuditVerdict, 'verdict' | 'flaggedBy' | 'passedBy'> & {
  value: VerifierVerdict
  /** For a DIFF, the check bits of the model tests that flagged it (`KBF_V2_CHECK`); 0 for any other verdict. */
  checks: number
}

/** Which model test is which KBF V2 check bit. A test without a bit never reaches the contract. */
export const MODEL_CHECK_BITS: Readonly<Partial<Record<AuditCheckId, KbfV2CheckBit>>> = {
  kbf: KBF_V2_CHECK.QUESTIONS,
  flips: KBF_V2_CHECK.RANDOMNESS,
}

/** A test's check as its flag in a result's `checks`; 0 for a test the contract has no bit for. */
export function modelCheckFlag(check: AuditCheckId): number {
  const bit = MODEL_CHECK_BITS[check]
  return bit === undefined ? 0 : kbfV2CheckFlag(bit)
}

/** Both check bits of `AntseedKbfAuditsV2`. */
export const ALL_MODEL_CHECKS: number = Object.values(MODEL_CHECK_BITS).reduce<number>((mask, bit) => mask | kbfV2CheckFlag(bit!), 0)

/**
 * The model's verdict, from the readings of the tests with a check bit alone. A confirmation keeps only those it repeats.
 * A DIFF names the check of every test that flagged it. A DIFF no check names (the questions' DIFF without a reading of
 * theirs) is sent as UNDETERMINED: the contract refuses a DIFF with no check, and would revert the whole submission.
 */
export function projectModel(input: Pick<ResultReadings, 'readings' | 'questions' | 'confirming'>): ModelProjection {
  const readings = input.readings.filter((reading) => modelCheckFlag(reading.check) !== 0)
  const ids = new Set(readings.map((reading) => reading.check))
  const confirming = input.confirming?.filter((check) => ids.has(check)) ?? null
  const audit = verdictOf(readings, input.questions, confirming)
  const checks = audit.verdict === 'DIFF' ? audit.flaggedBy.reduce((mask, check) => mask | modelCheckFlag(check), 0) : 0
  const verdict = audit.verdict === 'DIFF' && checks === 0 ? 'UNDETERMINED' : audit.verdict
  return { verdict, flaggedBy: audit.flaggedBy, passedBy: audit.passedBy, value: VERIFIER_VERDICT[verdict], checks }
}

const SIGNATURE_NOT_RAISED = 'not raised: the signature check is recorded only for now, so it stays in the evidence'

/** Which billing test or finding raises which check bit. */
export const BILLING_BIT_SOURCES: Readonly<Record<IntegrityCheckBit, string>> = {
  [INTEGRITY_CHECK.INPUT_OVERBILL]: 'input-overhead flag, or billing INFLATED_INPUT',
  [INTEGRITY_CHECK.OUTPUT_OVERBILL]: 'billing OUTPUT_INFLATED, or the echo or fixed-amount check flag',
  [INTEGRITY_CHECK.IMPOSSIBLE_CACHE]: 'billing CACHED_ABOVE_INPUT, READ_PAST_EDIT, READ_ABOVE_PREFIX or FIRST_CALL_READ',
  [INTEGRITY_CHECK.CLAIM_OVERCHARGE]: 'not raised: PAID_ABOVE_USAGE compares cumulative payments, so it stays in the local report',
  [INTEGRITY_CHECK.TOKENIZER]: 'token-count pre-check flag',
  [INTEGRITY_CHECK.SIGNATURE_ANTHROPIC]: SIGNATURE_NOT_RAISED,
  [INTEGRITY_CHECK.SIGNATURE_OPENAI]: SIGNATURE_NOT_RAISED,
  [INTEGRITY_CHECK.SIGNATURE_GOOGLE]: SIGNATURE_NOT_RAISED,
}

/**
 * The output tests behind bit 1. `output-cap` stays unmapped: a reply past the requested limit, billed for exactly the
 * tokens delivered, is not overbilling.
 */
const OUTPUT_TESTS: readonly AuditCheckId[] = ['output-echo', 'output-offset']

/**
 * The bits a test's flag can stand for, as another auditor's report names them: the billing test can raise any of its
 * three. 0 for a test the billing audits have no bit for.
 */
export function billingCheckFlags(check: AuditCheckId): number {
  switch (check) {
    case 'input-overhead': return integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
    case 'output-echo':
    case 'output-offset': return integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL)
    case 'tokens': return integrityFlag(INTEGRITY_CHECK.TOKENIZER)
    case 'billing': return integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL) | integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL) | integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
    default: return 0
  }
}

/**
 * The bits one flagged test really raised, given the billing test's accusations (`diffFindings`): what a published report's
 * evidence proves, where `billingCheckFlags` says only what it could stand for.
 */
export function raisedBillingFlags(check: AuditCheckId, diffFindings: readonly string[]): number {
  return raisedBillingBits({ readings: [{ check, subject: 'billing', outcome: 'flag' }], billing: { diffFindings: [...diffFindings], findings: [] } })
}

/**
 * Each test of one result that flagged on replies the buyer paid for, with the contract's check bits it raised
 * (`raisedFlags`). A confirmation repeats the tests this names for the bits that wait, whether it reads them from the
 * published evidence or from the auditor channel.
 */
export function raisedByTest(
  { readings, billing }: Pick<ResultReadings, 'readings' | 'billing'>, raisedFlags: (check: AuditCheckId, billingFindings: readonly string[]) => number,
): Record<string, number> {
  return Object.fromEntries(checksWith(readings.filter((reading) => !reading.unpaid), 'flag')
    .map((check) => [check, raisedFlags(check, billing?.diffFindings ?? [])] as const)
    .filter(([, flags]) => flags !== 0))
}

export interface BillingProjection {
  /** The billing audits' verdict value (`INTEGRITY_VERDICT`), or null when nothing about the seller's billing was judged. */
  verdict: VerifierVerdict | null
  /** The bits sent with the verdict: on a FAULT every enabled raised bit, otherwise only observe-only bits. */
  flags: number
  /** Every bit the tests raised, before the check configs. */
  raised: number
  /** The raised bits whose check has a penalty: the ones that make the FAULT. */
  fault: number
  /** Whether none of those checks needs a second auditor (`provenAlone`): the FAULT is recorded with this report. */
  provenAlone: boolean
  /** Bits no test here judged (one this CLI does not know too), so a CLEAN never counts against a report or live FAULT that names one. */
  unjudged: number
  /** Raised bits dropped because their check is disabled on chain. */
  disabled: number
  /** The active billing tests that flagged, and that passed. */
  flaggedBy: AuditCheckId[]
  passedBy: AuditCheckId[]
  reason: string
}

/** The bits the tests in `readings` raised, with each one's source (`BILLING_BIT_SOURCES`). */
export function raisedBillingBits(input: Pick<ResultReadings, 'readings' | 'billing'>): number {
  const flagged = (check: AuditCheckId) => input.readings.some((reading) => (
    reading.check === check && reading.inactive === undefined && reading.outcome === 'flag'
  ))
  const diff = flagged('billing') ? new Set<string>(input.billing?.diffFindings ?? []) : new Set<string>()
  let bits = 0
  if (flagged('input-overhead') || diff.has('INFLATED_INPUT')) bits |= integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
  if (diff.has('OUTPUT_INFLATED') || OUTPUT_TESTS.some(flagged)) bits |= integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL)
  if ([...diff].some((code) => (IMPOSSIBLE_CACHE_CODES as ReadonlySet<string>).has(code))) bits |= integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
  // CLAIM_OVERCHARGE is not raised from `PAID_ABOVE_USAGE`: that finding compares the channel's cumulative payment step
  // against one probe's fair cost, and an honest catch-up step covers other requests still owed on the same channel.
  if (flagged('tokens')) bits |= integrityFlag(INTEGRITY_CHECK.TOKENIZER)
  return bits
}

/** Whether one auditor confirms every check in `fault`: the FAULT then counts at once and waits for nobody. */
export function provenAlone(fault: number, checks: readonly IntegrityCheckConfig[]): boolean {
  return fault !== 0 && checks.every((config, bit) => (fault & (1 << bit)) === 0 || config.requiredReports === 1)
}

/**
 * The billing verdict under the contract's current check configs (`checkConfigs()`, indexed by bit):
 * - a disabled bit is dropped (the contract refuses it);
 * - FAULT when a raised bit's check has a penalty, with every enabled raised bit;
 * - otherwise CLEAN when the billing and input-overhead tests both ran and passed and no billing test flagged (the only
 *   seller of a model passes input-overhead without a crowd: `loneInputClean`), with any observe-only bits (penalty 0)
 *   riding on it; else UNDETERMINED with them. So an observe-only finding never sends a FAULT and a batch never reverts
 *   `InvalidResults`;
 * - no verdict when no billing test ran: nothing is sent for the seller.
 *
 * A confirmation of a waiting billing FAULT (`confirming`, in the billing audits' checks alone) is decided by the tests it
 * repeats: FAULT when one raised a bit with a penalty, CLEAN when each passed, else UNDETERMINED. Another billing test's
 * flag neither confirms nor keeps the report it answers; that test is judged by a first look of its own. Only a flag that
 * needs no second auditor (`provenAlone`, a tokenizer mismatch) counts in every audit, whatever it was made for. No verdict when
 * this auditor had no reference for any test it repeats: its own failure says nothing about the seller.
 *
 * A flag on replies the buyer paid nothing for counts as undecided everywhere here: nobody was charged for what it shows.
 */
export function projectBilling(
  input: Pick<ResultReadings, 'readings' | 'billing'> & { checks: readonly IntegrityCheckConfig[]; confirming?: readonly AuditCheckId[] | null },
): BillingProjection {
  const ran = input.readings.filter((reading): reading is CheckReading => (
    reading.subject === 'billing' && reading.inactive === undefined && reading.outcome !== 'not-run'
  )).map((reading) => (reading.unpaid && reading.outcome === 'flag' ? { ...reading, outcome: 'inconclusive' as const } : reading))
  const confirmed = (input.confirming ?? []).filter((check) => billingCheckFlags(check) !== 0)
  const penalized = input.checks.reduce((mask, config, bit) => (integrityCheckMode(config) === 'penalty' ? mask | (1 << bit) : mask), 0)
  const countsAlone = ({ check, outcome }: CheckReading) => outcome === 'flag'
    && provenAlone(raisedBillingFlags(check, input.billing?.diffFindings ?? []) & penalized, input.checks)
  const tests = confirmed.length === 0 ? ran : ran.filter((reading) => confirmed.includes(reading.check) || countsAlone(reading))
  const testsWith = (outcome: CheckReading['outcome']) => tests.filter((reading) => reading.outcome === outcome).map((reading) => reading.check)
  const flaggedBy = testsWith('flag')
  const passedBy = testsWith('pass')
  const raised = raisedBillingBits({ readings: tests, billing: input.billing })
  let fault = 0
  let observe = 0
  input.checks.forEach((config, bit) => {
    const flag = 1 << bit
    if ((raised & flag) === 0) return
    const mode = integrityCheckMode(config)
    if (mode === 'observe') observe |= flag
    else if (mode !== 'disabled') fault |= flag
  })
  const disabled = raised & ~(fault | observe)
  // A pass the buyer paid nothing for judges nothing: a seller can bill honestly while it is free.
  const passed = (check: AuditCheckId) => ran.some((reading) => reading.check === check && reading.outcome === 'pass' && !reading.unpaid)
  const judged = ((passed('billing') && !input.billing?.inputUnjudged) || passed('input-overhead') ? integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL) : 0)
    | ((passed('billing') && !input.billing?.outputUnjudged) || OUTPUT_TESTS.some((check) => passedBy.includes(check) && passed(check)) ? integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL) : 0)
    | (passed('billing') && !input.billing?.cacheUnjudged ? integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE) : 0)
    | (passed('tokens') ? integrityFlag(INTEGRITY_CHECK.TOKENIZER) : 0)
  const unjudged = 0xffff & ~judged
  const found = { raised, fault, provenAlone: provenAlone(fault, input.checks), unjudged, disabled, flaggedBy, passedBy }
  if (ran.length === 0) return { ...found, verdict: null, flags: 0, reason: 'no billing test ran for this seller' }
  if (fault !== 0) return { ...found, verdict: INTEGRITY_VERDICT.FAULT, flags: fault | observe, reason: `raised ${describeBits(fault)}` }
  if (confirmed.length > 0 && confirmed.every((check) => input.readings.some((reading) => reading.check === check && reading.inactive?.cause === 'run'))) {
    return { ...found, verdict: null, flags: 0, reason: `this auditor had no reference for the confirmed ${confirmed.join(', ')}` }
  }
  const note = `${observe !== 0 ? `, observed ${describeBits(observe)}` : ''}${disabled !== 0 ? `, ${describeBits(disabled)} disabled on chain` : ''}`
  if (confirmed.length > 0) {
    const cleared = confirmed.every((check) => passedBy.includes(check))
    return {
      ...found, verdict: cleared ? INTEGRITY_VERDICT.CLEAN : INTEGRITY_VERDICT.UNDETERMINED, flags: observe,
      reason: `the confirmed ${confirmed.join(', ')} ${cleared ? 'passed' : 'neither flagged with a penalty nor passed'}${note}`,
    }
  }
  if (flaggedBy.length === 0 && passedBy.includes('billing') && (passedBy.includes('input-overhead') || input.billing?.loneInputClean)) {
    return { ...found, verdict: INTEGRITY_VERDICT.CLEAN, flags: observe, reason: `billing and input overhead passed${note}` }
  }
  return {
    ...found, verdict: INTEGRITY_VERDICT.UNDETERMINED, flags: observe,
    reason: `${flaggedBy.length > 0 ? 'a billing test flagged, on no check with a penalty that the buyer paid for' : 'the billing tests did not both pass'}${note}`,
  }
}

const BILLING_BIT_NAMES = Object.fromEntries(Object.entries(INTEGRITY_CHECK).map(([name, bit]) => [bit, name])) as Record<number, string>

/** The names of the billing check bits in `flags`; a bit this CLI does not know is named by its number. */
export function describeBits(flags: number): string {
  return Array.from({ length: 16 }, (_, bit) => bit)
    .filter((bit) => (flags & (1 << bit)) !== 0)
    .map((bit) => BILLING_BIT_NAMES[bit] ?? `bit ${bit}`)
    .join(', ')
}
