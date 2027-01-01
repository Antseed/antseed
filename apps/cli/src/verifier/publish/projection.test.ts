import assert from 'node:assert/strict'
import test from 'node:test'
import { KBF_V2_CHECK, VERIFIER_VERDICT, kbfV2CheckFlag } from '@antseed/node/payments'
import { AUDIT_CHECK_IDS, type CheckReading } from '../audit-checks.js'
import { ALL_MODEL_CHECKS, modelCheckFlag, projectModel } from './projection.js'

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
