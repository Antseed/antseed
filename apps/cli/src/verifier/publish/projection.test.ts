import assert from 'node:assert/strict'
import test from 'node:test'
import { INTEGRITY_CHECK, INTEGRITY_VERDICT, KBF_V2_CHECK, VERIFIER_VERDICT, integrityFlag, kbfV2CheckFlag, type IntegrityCheckConfig } from '@antseed/node/payments'
import { AUDIT_CHECK_IDS, type CheckReading } from '../audit-checks.js'
import { ALL_MODEL_CHECKS, BILLING_BIT_SOURCES, billingCheckFlags, describeBits, modelCheckFlag, projectBilling, projectModel, raisedBillingBits } from './projection.js'

const reading = (check: CheckReading['check'], outcome: CheckReading['outcome'], subject: CheckReading['subject'] = 'model'): CheckReading => ({ check, subject, outcome })
const QUESTIONS = kbfV2CheckFlag(KBF_V2_CHECK.QUESTIONS)
const RANDOMNESS = kbfV2CheckFlag(KBF_V2_CHECK.RANDOMNESS)

test('only the questions and FLIPS have a check bit on the contract', () => {
  assert.equal(ALL_MODEL_CHECKS, QUESTIONS | RANDOMNESS)
  assert.deepEqual(AUDIT_CHECK_IDS.filter((check) => modelCheckFlag(check) !== 0).sort(), ['flips', 'kbf'])
  assert.deepEqual([modelCheckFlag('kbf'), modelCheckFlag('flips'), modelCheckFlag('tokens')], [QUESTIONS, RANDOMNESS, 0])
})

test('a flag of a test without a check bit never reaches the contract', () => {
  const model = projectModel({ readings: [reading('kbf', 'pass'), reading('tokens', 'flag'), reading('output-cap', 'flag')], questions: 'SAME', confirming: null })
  assert.deepEqual([model.verdict, model.value, model.checks, model.flaggedBy], ['SAME', VERIFIER_VERDICT.SAME, 0, []])
})

test('a model DIFF names its tests\' check bits: questions 0, randomness 1', () => {
  const both = projectModel({ readings: [reading('kbf', 'flag'), reading('flips', 'flag')], questions: 'DIFF', confirming: null })
  assert.deepEqual([both.value, both.checks], [VERIFIER_VERDICT.DIFF, QUESTIONS | RANDOMNESS])
  assert.equal(projectModel({ readings: [reading('kbf', 'pass'), reading('flips', 'flag')], questions: 'SAME', confirming: null }).checks, RANDOMNESS)
  assert.equal(projectModel({ readings: [reading('kbf', 'flag')], questions: 'DIFF', confirming: null }).checks, QUESTIONS)
  assert.equal(projectModel({ readings: [reading('kbf', 'pass')], questions: 'SAME', confirming: null }).checks, 0)
})

test('a confirmation keeps only the tests with a check bit it repeats', () => {
  // Confirming only a test without a bit: the verdict is the first-look rule on the rest.
  assert.equal(projectModel({ readings: [reading('kbf', 'pass'), reading('tokens', 'flag')], questions: 'SAME', confirming: ['tokens'] }).verdict, 'SAME')
  assert.equal(projectModel({ readings: [reading('kbf', 'flag')], questions: 'DIFF', confirming: ['kbf'] }).verdict, 'DIFF')
})

test('a DIFF no check flagged is sent as UNDETERMINED, so it never reverts the batch', () => {
  // The questions say DIFF but left no reading of their own: no check names the DIFF, and the contract refuses a DIFF
  // with no check, which would revert every seller of the model's submission.
  const model = projectModel({ readings: [reading('flips', 'pass')], questions: 'DIFF', confirming: null })
  assert.deepEqual([model.verdict, model.value, model.checks], ['UNDETERMINED', VERIFIER_VERDICT.UNDETERMINED, 0])
})

const OFF: IntegrityCheckConfig = { enabled: false, penaltyBps: 0, requiredReports: 0 }
const OBSERVE: IntegrityCheckConfig = { enabled: true, penaltyBps: 0, requiredReports: 2 }
const cut = (penaltyBps: number, requiredReports = 2): IntegrityCheckConfig => ({ enabled: true, penaltyBps, requiredReports })
/** By bit: input 10%, output 50%, cache 50%, claim observe-only, and tokenizer 50% with one report. */
const DEFAULT = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, cut(5_000, 1)]
const billed = (check: CheckReading['check'], outcome: CheckReading['outcome']) => reading(check, outcome, 'billing')
const PASSED = [billed('billing', 'pass'), billed('input-overhead', 'pass')]
const found = (...diffFindings: string[]): { diffFindings: string[]; findings: string[] } => ({ diffFindings, findings: [] })

test('the integrity audits have the eight check bits 0 to 7, each with a source', () => {
  assert.deepEqual(Object.values(INTEGRITY_CHECK), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(Object.keys(BILLING_BIT_SOURCES), ['0', '1', '2', '3', '4', '5', '6', '7'])
  assert.equal(describeBits(0b11111), 'INPUT_OVERBILL, OUTPUT_OVERBILL, IMPOSSIBLE_CACHE, CLAIM_OVERCHARGE, TOKENIZER')
  assert.equal(describeBits(0b11100000), 'SIGNATURE_ANTHROPIC, SIGNATURE_OPENAI, SIGNATURE_GOOGLE')
  assert.equal(describeBits(1 << 8), 'bit 8')
  assert.equal(describeBits(0), '')
})

test('a billing flag never makes a model DIFF, and a model flag never reaches billing', () => {
  const overbilled = [billed('billing', 'flag'), billed('output-echo', 'flag'), reading('kbf', 'pass')]
  assert.deepEqual([projectModel({ readings: overbilled, questions: 'SAME', confirming: null }).value], [VERIFIER_VERDICT.SAME])
  const swapped = [...PASSED, reading('kbf', 'flag')]
  assert.equal(projectModel({ readings: swapped, questions: 'DIFF', confirming: null }).value, VERIFIER_VERDICT.DIFF)
  const clean = projectBilling({ readings: swapped, billing: found(), checks: DEFAULT })
  assert.deepEqual([clean.verdict, clean.flags], [INTEGRITY_VERDICT.CLEAN, 0])
})

test('a CLEAN from the billing tests never speaks for the signature checks', () => {
  const { verdict, unjudged } = projectBilling({ readings: PASSED, billing: found(), checks: DEFAULT })
  assert.equal(verdict, INTEGRITY_VERDICT.CLEAN)
  for (const check of [INTEGRITY_CHECK.SIGNATURE_ANTHROPIC, INTEGRITY_CHECK.SIGNATURE_OPENAI, INTEGRITY_CHECK.SIGNATURE_GOOGLE]) {
    assert.notEqual(unjudged & integrityFlag(check), 0, describeBits(integrityFlag(check)))
  }
})

test('each billing finding raises its check bit', () => {
  const flagged = [billed('billing', 'flag')]
  const raised = (readings: CheckReading[], billing: ReturnType<typeof found> | null = null) => raisedBillingBits({ readings, billing })
  assert.equal(raised([billed('input-overhead', 'flag')]), 1 << 0)
  assert.equal(raised(flagged, found('INFLATED_INPUT')), 1 << 0)
  assert.equal(raised(flagged, found('OUTPUT_INFLATED')), 1 << 1)
  assert.equal(raised([billed('output-echo', 'flag')]), 1 << 1)
  assert.equal(raised([billed('output-offset', 'flag')]), 1 << 1)
  assert.equal(raised(flagged, found('READ_PAST_EDIT')), 1 << 2)
  assert.equal(raised([billed('tokens', 'flag')]), 1 << 4)
  // A reply past the requested limit, billed for what was delivered, is not overbilling.
  assert.equal(raised([billed('output-cap', 'flag')]), 0)
  // A payment step compared with one probe's cost stays in the local report: no bit, so never an on-chain claim.
  assert.equal(raised(flagged, { diffFindings: [], findings: ['PAID_ABOVE_USAGE'] }), 0)
  // A finding counts only when its check flagged, and a check that is inactive on this network never does.
  assert.equal(raised([billed('billing', 'pass')], found('INFLATED_INPUT')), 0)
  assert.equal(raised([{ ...billed('tokens', 'flag'), inactive: 'not on this network' } as unknown as CheckReading]), 0)
})

test('the bits a test can stand for cover every bit it raises', () => {
  for (const check of ['input-overhead', 'output-echo', 'output-offset', 'tokens'] as const) {
    assert.equal(billingCheckFlags(check), raisedBillingBits({ readings: [billed(check, 'flag')], billing: null }), check)
  }
  assert.equal(billingCheckFlags('billing'), 0b111)
  assert.deepEqual(['kbf', 'flips', 'output-cap'].map((check) => billingCheckFlags(check as CheckReading['check'])), [0, 0, 0])
})

test('a FAULT carries every enabled raised bit; a disabled one is dropped', () => {
  const readings = [billed('billing', 'flag'), billed('input-overhead', 'flag'), billed('tokens', 'flag')]
  const fault = projectBilling({ readings, billing: found('OUTPUT_INFLATED'), checks: [OFF, cut(5_000), cut(5_000), OBSERVE, OBSERVE] })
  assert.equal(fault.verdict, INTEGRITY_VERDICT.FAULT)
  assert.deepEqual([fault.flags, fault.fault, fault.disabled], [(1 << 1) | (1 << 4), 1 << 1, 1 << 0])
})

test('an observe-only finding never makes a FAULT', () => {
  const observing = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE]
  const observed = projectBilling({ readings: [...PASSED, billed('tokens', 'flag')], billing: found(), checks: observing })
  assert.deepEqual([observed.verdict, observed.flags], [INTEGRITY_VERDICT.UNDETERMINED, 1 << 4])
})

test('a pass the buyer paid nothing for clears no bit, and leaves the verdict as it is', () => {
  const free = (check: CheckReading['check']) => ({ ...billed(check, 'pass'), unpaid: true as const })
  const hidden = { ...found(), inputUnjudged: true as const, outputUnjudged: true as const, cacheUnjudged: true as const }
  const judged = (...readings: CheckReading[]) => {
    const { verdict, unjudged } = projectBilling({ readings: [billed('billing', 'pass'), ...readings], billing: hidden, checks: DEFAULT })
    return [verdict, 0xffff & ~unjudged]
  }
  const tests = ['input-overhead', 'output-echo', 'output-offset', 'tokens'] as const
  assert.deepEqual(judged(...tests.map((check) => billed(check, 'pass'))), [INTEGRITY_VERDICT.CLEAN, 0b10011])
  assert.deepEqual(judged(...tests.map(free)), [INTEGRITY_VERDICT.CLEAN, 0])
})

test('a flag on replies the buyer paid nothing for raises no bit, on a first look and on a confirmation', () => {
  const tests = [['input-overhead', 0], ['output-echo', 1], ['output-offset', 1], ['tokens', 4]] as const
  const free = (check: CheckReading['check']): CheckReading => ({ ...billed(check, 'flag'), unpaid: true })
  const passedBeside = (flag: CheckReading) => [...PASSED.filter((entry) => entry.check !== flag.check), flag]
  for (const [check, bit] of tests) {
    for (const confirming of [null, [check]]) {
      const of = (flag: CheckReading) => projectBilling({ readings: passedBeside(flag), billing: found(), checks: DEFAULT, confirming })
      const paid = of(billed(check, 'flag'))
      assert.deepEqual([paid.verdict, paid.flags], [INTEGRITY_VERDICT.FAULT, 1 << bit], check)
      const unpaid = of(free(check))
      // As if the test had decided nothing: a first look still rests on the billing and input overhead tests.
      const undecided = of(billed(check, 'inconclusive'))
      assert.deepEqual(unpaid, undecided, check)
      assert.deepEqual([unpaid.raised, unpaid.fault, unpaid.flags, unpaid.flaggedBy], [0, 0, 0, []], check)
      assert.equal(unpaid.verdict, confirming || check === 'input-overhead' ? INTEGRITY_VERDICT.UNDETERMINED : INTEGRITY_VERDICT.CLEAN, check)
    }
  }
  // A paid finding beside a free one still makes the FAULT, with its own bit alone.
  const beside = projectBilling({ readings: [billed('billing', 'flag'), free('tokens')], billing: found('INFLATED_INPUT'), checks: DEFAULT })
  assert.deepEqual([beside.verdict, beside.flags], [INTEGRITY_VERDICT.FAULT, 1 << 0])
})

test('a flag whose only bit is disabled leaves UNDETERMINED with no flags', () => {
  const result = projectBilling({ readings: [billed('input-overhead', 'flag'), billed('billing', 'pass')], billing: found(), checks: [OFF, ...DEFAULT.slice(1)] })
  assert.deepEqual([result.verdict, result.flags, result.disabled], [INTEGRITY_VERDICT.UNDETERMINED, 0, 1 << 0])
})

test('CLEAN needs both the billing and the input-overhead test passed, and no verdict without any billing test', () => {
  const verdict = (readings: CheckReading[]) => projectBilling({ readings, billing: null, checks: DEFAULT }).verdict
  assert.equal(verdict(PASSED), INTEGRITY_VERDICT.CLEAN)
  assert.equal(verdict([billed('billing', 'pass'), billed('input-overhead', 'not-run')]), INTEGRITY_VERDICT.UNDETERMINED)
  assert.equal(verdict([billed('input-overhead', 'pass'), billed('output-echo', 'pass')]), INTEGRITY_VERDICT.UNDETERMINED)
  assert.equal(verdict([reading('kbf', 'pass'), billed('billing', 'not-run')]), null)
})

test('the only seller of a model passes input-overhead without a crowd on a first look, never on a confirmation', () => {
  const readings = [billed('billing', 'pass'), billed('input-overhead', 'inconclusive')]
  const lone = { ...found(), loneInputClean: true as const }
  assert.equal(projectBilling({ readings, billing: lone, checks: DEFAULT }).verdict, INTEGRITY_VERDICT.CLEAN)
  assert.equal(projectBilling({ readings, billing: found(), checks: DEFAULT }).verdict, INTEGRITY_VERDICT.UNDETERMINED)
  assert.equal(projectBilling({ readings, billing: lone, checks: DEFAULT, confirming: ['input-overhead'] }).verdict, INTEGRITY_VERDICT.UNDETERMINED)
})

test('a tokenizer mismatch needs no second auditor, and counts in an audit made to confirm another check', () => {
  const [tokenizer, input] = [1 << INTEGRITY_CHECK.TOKENIZER, 1 << INTEGRITY_CHECK.INPUT_OVERBILL]
  const of = (readings: CheckReading[], confirming: CheckReading['check'][] | null = null, checks = DEFAULT, billing = found('INFLATED_INPUT')) => {
    const { verdict, flags, provenAlone } = projectBilling({ readings, billing, checks, confirming })
    return [verdict, flags, provenAlone]
  }
  const { CLEAN, FAULT } = INTEGRITY_VERDICT
  assert.deepEqual(of([...PASSED, billed('tokens', 'flag')]), [FAULT, tokenizer, true])
  assert.deepEqual(of([billed('billing', 'flag'), billed('tokens', 'pass')]), [FAULT, input, false])
  assert.deepEqual(of([billed('billing', 'flag'), billed('tokens', 'flag')]), [FAULT, input | tokenizer, false], 'the other check still waits')
  // The repeated billing test passed, or could not be judged; the tokenizer mismatch beside it is sent either way.
  for (const outcome of ['pass', 'inconclusive'] as const) {
    assert.deepEqual(of([billed('billing', outcome), billed('tokens', 'flag')], ['billing']), [FAULT, tokenizer, true])
  }
  // Without a penalty, or once the owner asks for two auditors, it says nothing in another check's confirmation.
  for (const check of [OBSERVE, cut(5_000, 2)]) {
    assert.deepEqual(of([billed('billing', 'pass'), billed('tokens', 'flag')], ['billing'], [...DEFAULT.slice(0, 4), check]), [CLEAN, 0, false])
  }
})

test('a confirmation of a billing report is decided by the tests it repeats alone', () => {
  const confirm = (confirming: CheckReading['check'][] | null, readings: CheckReading[], checks = DEFAULT, billing = found('INFLATED_INPUT')) => {
    const { verdict, flags, flaggedBy, passedBy } = projectBilling({ readings, billing, checks, confirming })
    return [verdict, flags, flaggedBy, passedBy]
  }
  const { CLEAN, FAULT, UNDETERMINED } = INTEGRITY_VERDICT
  const alsoOverbills = [billed('billing', 'flag'), billed('input-overhead', 'pass')]
  // The tokenizer passed on the repeat while another billing test flagged: the waiting report is cleared.
  assert.deepEqual(confirm(['tokens'], [...alsoOverbills, billed('tokens', 'pass')]), [CLEAN, 0, [], ['tokens']])
  // The repeat decided nothing: no FAULT nobody's report names.
  assert.deepEqual(confirm(['tokens'], [...alsoOverbills, billed('tokens', 'inconclusive')]), [UNDETERMINED, 0, [], []])
  assert.deepEqual(confirm(['tokens'], alsoOverbills), [UNDETERMINED, 0, [], []], 'not run either')
  // The repeat flagged: a FAULT with its own bit alone.
  assert.deepEqual(confirm(['tokens'], [...alsoOverbills, billed('tokens', 'flag')]), [FAULT, 1 << 4, ['tokens'], []])
  // Every repeated test must pass; one that flags is enough.
  assert.deepEqual(confirm(['input-overhead', 'tokens'], [...alsoOverbills, billed('tokens', 'inconclusive')]), [UNDETERMINED, 0, [], ['input-overhead']])
  assert.deepEqual(confirm(['billing', 'tokens'], [...alsoOverbills, billed('tokens', 'pass')]), [FAULT, 1 << 0, ['billing'], ['tokens']])
  // An observe-only bit of the repeat rides on UNDETERMINED: it flagged, so it did not pass.
  assert.deepEqual(confirm(['tokens'], [billed('tokens', 'flag')], [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE]), [UNDETERMINED, 1 << 4, ['tokens'], []])
  // A KBF V2 confirmation is a first look here; the billing part of one for both contracts is a confirmation.
  const firstLook = confirm(null, [...alsoOverbills, billed('tokens', 'pass')])
  assert.deepEqual(confirm(['kbf'], [...alsoOverbills, billed('tokens', 'pass')]), firstLook)
  assert.equal(firstLook[0], FAULT)
  assert.equal(confirm(['kbf', 'tokens'], [...alsoOverbills, billed('tokens', 'pass')])[0], CLEAN)
  // The auditor had no reference for the only repeated test: no verdict, whatever else ran. One it could judge keeps it.
  const noReference = (check: CheckReading['check']): CheckReading => ({ ...billed(check, 'inconclusive'), inactive: { cause: 'run', reason: 'no reference' } })
  assert.equal(confirm(['billing'], [noReference('billing'), billed('tokens', 'pass')])[0], null)
  assert.equal(confirm(['billing', 'input-overhead'], [noReference('billing'), billed('input-overhead', 'inconclusive')])[0], UNDETERMINED)
  assert.equal(confirm(['billing'], [billed('billing', 'inconclusive'), billed('tokens', 'pass')])[0], UNDETERMINED, 'the seller gave no answer')
  // Nothing about billing ran: still no verdict.
  assert.equal(confirm(['tokens'], [reading('kbf', 'pass')])[0], null)
})
