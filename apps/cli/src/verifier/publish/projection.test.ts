import assert from 'node:assert/strict'
import test from 'node:test'
import { BILLING_VERDICT, KBF_V2_VERDICT, type BillingCheckConfig } from '@antseed/node/payments'
import type { CheckReading } from '../audit-checks.js'
import { projectBilling, projectModel, raisedBillingBits } from './projection.js'

const reading = (check: CheckReading['check'], subject: CheckReading['subject'], outcome: CheckReading['outcome']): CheckReading => ({ check, subject, outcome })
const OFF: BillingCheckConfig = { enabled: false, penaltyBps: 0 }
const OBSERVE: BillingCheckConfig = { enabled: true, penaltyBps: 0 }
const cut = (penaltyBps: number): BillingCheckConfig => ({ enabled: true, penaltyBps })
/** The contract's defaults: 10%, 50%, 50%, observe-only, 50%, 50%. */
const DEFAULT = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, cut(5_000), cut(5_000)]

test('a billing flag never makes a model DIFF', () => {
  const readings = [reading('billing', 'billing', 'flag'), reading('output-echo', 'billing', 'flag'), reading('kbf', 'model', 'pass')]
  const model = projectModel({ readings, questions: 'SAME', confirming: null })
  assert.equal(model.verdict, 'SAME')
  assert.equal(model.value, KBF_V2_VERDICT.SAME)
  assert.deepEqual(model.flaggedBy, [])
})

test('a model finding makes the model DIFF and never reaches billing', () => {
  const readings = [reading('kbf', 'model', 'flag'), reading('billing', 'billing', 'pass'), reading('input-overhead', 'billing', 'pass')]
  assert.equal(projectModel({ readings, questions: 'DIFF', confirming: null }).value, KBF_V2_VERDICT.DIFF)
  const billing = projectBilling({ readings, billing: { diffFindings: [], findings: [] }, checks: DEFAULT })
  assert.equal(billing.verdict, BILLING_VERDICT.CLEAN)
  assert.equal(billing.flags, 0)
})

test('a confirmation keeps only the model tests it repeats', () => {
  const readings = [reading('kbf', 'model', 'pass'), reading('billing', 'billing', 'flag')]
  // Confirming only a billing test: the model verdict is the first-look rule on the model tests.
  assert.equal(projectModel({ readings, questions: 'SAME', confirming: ['billing'] }).verdict, 'SAME')
})

test('a model DIFF names its statistical tests\' check bits: questions 0, randomness 1', () => {
  const readings = [reading('kbf', 'model', 'pass'), reading('tokens', 'billing', 'flag'), reading('flips', 'model', 'flag')]
  const model = projectModel({ readings, questions: 'SAME', confirming: null })
  assert.equal(model.verdict, 'DIFF')
  assert.equal(model.checks, 1 << 1)
  assert.equal(projectModel({ readings: [reading('kbf', 'model', 'flag')], questions: 'DIFF', confirming: null }).checks, 1 << 0)
  assert.equal(projectModel({ readings: [reading('kbf', 'model', 'pass')], questions: 'SAME', confirming: null }).checks, 0)
})

test('a DIFF no check flagged is sent as UNDETERMINED, so it never reverts the batch', () => {
  // The questions say DIFF but left no reading of their own: no check names the DIFF, and the contract refuses a DIFF
  // with no check (InvalidResults), which would revert every seller of the model's submission.
  const model = projectModel({ readings: [reading('flips', 'model', 'pass')], questions: 'DIFF', confirming: null })
  assert.equal(model.verdict, 'UNDETERMINED')
  assert.equal(model.value, KBF_V2_VERDICT.UNDETERMINED)
  assert.equal(model.checks, 0)
})

test('a model test whose check is disabled does not count', () => {
  const readings = [reading('kbf', 'model', 'pass'), reading('flips', 'model', 'flag')]
  const model = projectModel({ readings, questions: 'SAME', confirming: null }, 1 << 0)
  assert.equal(model.verdict, 'SAME')
  assert.equal(model.checks, 0)
  // With the questions off, their verdict decides nothing: a flag of theirs makes no DIFF and a pass no SAME.
  assert.equal(projectModel({ readings: [reading('kbf', 'model', 'flag')], questions: 'DIFF', confirming: null }, 1 << 1).verdict, 'UNDETERMINED')
  assert.equal(projectModel({ readings: [reading('kbf', 'model', 'pass')], questions: 'SAME', confirming: null }, 1 << 1).verdict, 'UNDETERMINED')
})

test('each billing finding raises its check bit', () => {
  const flagged = [reading('billing', 'billing', 'flag')]
  assert.equal(raisedBillingBits({ readings: [reading('input-overhead', 'billing', 'flag')] }), 1 << 0)
  assert.equal(raisedBillingBits({ readings: flagged, billing: { diffFindings: ['INFLATED_INPUT'], findings: [] } }), 1 << 0)
  assert.equal(raisedBillingBits({ readings: flagged, billing: { diffFindings: ['OUTPUT_INFLATED'], findings: [] } }), 1 << 1)
  assert.equal(raisedBillingBits({ readings: [reading('output-offset', 'billing', 'flag')] }), 1 << 1)
  // A reply past the requested limit is not overbilling by itself: output-cap raises no bit.
  assert.equal(raisedBillingBits({ readings: [reading('output-cap', 'billing', 'flag')] }), 0)
  assert.equal(raisedBillingBits({ readings: flagged, billing: { diffFindings: ['READ_PAST_EDIT'], findings: [] } }), 1 << 2)
  // PAID_ABOVE_USAGE is a local cumulative-step diagnostic only and never raises CLAIM_OVERCHARGE (bit 3).
  assert.equal(raisedBillingBits({ readings: [reading('billing', 'billing', 'pass')], billing: { diffFindings: [], findings: ['PAID_ABOVE_USAGE'] } }), 0)
  assert.equal(raisedBillingBits({ readings: flagged, billing: { diffFindings: [], findings: ['PAID_ABOVE_USAGE'] } }), 0)
  assert.equal(raisedBillingBits({ excessive: { outcome: 'flag' } }), 1 << 4)
  assert.equal(raisedBillingBits({ readings: [reading('tokens', 'billing', 'flag')] }), 1 << 5)
  // Tokenizer mismatch makes a billing FAULT (bit 5) and never a KBF DIFF.
  const tokBilling = projectBilling({ readings: [reading('tokens', 'billing', 'flag')], checks: DEFAULT })
  assert.equal(tokBilling.verdict, BILLING_VERDICT.FAULT)
  assert.equal(tokBilling.flags, 1 << 5)
  // Accusations count only when the check flagged.
  assert.equal(raisedBillingBits({ readings: [reading('billing', 'billing', 'pass')], billing: { diffFindings: ['INFLATED_INPUT'], findings: [] } }), 0)
})

test('an observe-only finding rides on CLEAN, never a FAULT; PAID_ABOVE_USAGE stays local', () => {
  const readings = [reading('billing', 'billing', 'pass'), reading('input-overhead', 'billing', 'pass')]
  const localOnly = projectBilling({ readings, billing: { diffFindings: [], findings: ['PAID_ABOVE_USAGE'] }, checks: DEFAULT })
  assert.equal(localOnly.verdict, BILLING_VERDICT.CLEAN)
  assert.equal(localOnly.flags, 0)
  const observed = projectBilling({
    readings,
    billing: { diffFindings: [], findings: [] },
    excessive: { outcome: 'flag', reason: 'priced above' },
    checks: [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE, cut(5_000)],
  })
  assert.equal(observed.verdict, BILLING_VERDICT.CLEAN)
  assert.equal(observed.flags, 1 << 4)
})

test('a FAULT carries every enabled raised bit and drops disabled ones', () => {
  const readings = [reading('billing', 'billing', 'flag'), reading('input-overhead', 'billing', 'flag')]
  const billing = { diffFindings: ['OUTPUT_INFLATED'], findings: ['PAID_ABOVE_USAGE'] }
  const result = projectBilling({
    readings,
    billing,
    excessive: { outcome: 'flag', reason: 'priced above' },
    checks: [OFF, cut(5_000), cut(5_000), OBSERVE, OBSERVE],
  })
  assert.equal(result.verdict, BILLING_VERDICT.FAULT)
  assert.equal(result.flags, (1 << 1) | (1 << 4))
  assert.equal(result.disabled, 1 << 0)
})

test('a flag whose only bits are disabled leaves UNDETERMINED with no flags', () => {
  const readings = [reading('input-overhead', 'billing', 'flag'), reading('billing', 'billing', 'pass')]
  const result = projectBilling({ readings, billing: { diffFindings: [], findings: [] }, checks: [OFF, cut(5_000), cut(5_000), OBSERVE, cut(5_000)] })
  assert.equal(result.verdict, BILLING_VERDICT.UNDETERMINED)
  assert.equal(result.flags, 0)
})

test('CLEAN needs both the billing and input-overhead tests passed', () => {
  const result = projectBilling({ readings: [reading('billing', 'billing', 'pass'), reading('input-overhead', 'billing', 'not-run')], billing: null, checks: DEFAULT })
  assert.equal(result.verdict, BILLING_VERDICT.UNDETERMINED)
})

test('no verdict when no billing test ran', () => {
  const result = projectBilling({ readings: [reading('kbf', 'model', 'pass'), reading('billing', 'billing', 'not-run')], checks: DEFAULT })
  assert.equal(result.verdict, null)
})

test('the excessive-price flag is a FAULT under a penalty and an observation when observe-only', () => {
  const excessive = { outcome: 'flag' as const, reason: 'priced above' }
  const penalized = projectBilling({ excessive, checks: DEFAULT })
  assert.equal(penalized.verdict, BILLING_VERDICT.FAULT)
  assert.equal(penalized.flags, 1 << 4)
  const observe = projectBilling({ excessive, checks: [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE] })
  assert.equal(observe.verdict, BILLING_VERDICT.UNDETERMINED)
  assert.equal(observe.flags, 1 << 4)
  // A pass on public data alone says nothing about the seller's billing: no verdict at all, so nothing is sent (a bare
  // UNDETERMINED would replace the seller's live CLEAN without any billing test behind it).
  assert.equal(projectBilling({ excessive: { outcome: 'pass', reason: '' }, checks: DEFAULT }).verdict, null)
})
