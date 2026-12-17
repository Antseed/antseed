import { KBF_V2_CHECK, VERIFIER_VERDICT, kbfV2CheckFlag, type KbfV2CheckBit, type VerifierVerdict } from '@antseed/node/payments'
import { verdictOf, type AuditCheckId, type AuditVerdict } from '../audit-checks.js'
import type { ResultReadings } from '../model-audit.js'

/**
 * What of one seller audit KBF V2 takes: the model's verdict from the statistical model tests the contract has a check
 * bit for (the questions and FLIPS). The other tests (token-count pre-check, cap, echo) stay in the evidence and never
 * reach the contract, whatever they found.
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
export function projectModel(input: ResultReadings): ModelProjection {
  const readings = input.readings.filter((reading) => modelCheckFlag(reading.check) !== 0)
  const ids = new Set(readings.map((reading) => reading.check))
  const confirming = input.confirming?.filter((check) => ids.has(check)) ?? null
  const audit = verdictOf(readings, input.questions, confirming)
  const checks = audit.verdict === 'DIFF' ? audit.flaggedBy.reduce((mask, check) => mask | modelCheckFlag(check), 0) : 0
  const verdict = audit.verdict === 'DIFF' && checks === 0 ? 'UNDETERMINED' : audit.verdict
  return { verdict, flaggedBy: audit.flaggedBy, passedBy: audit.passedBy, value: VERIFIER_VERDICT[verdict], checks }
}
