import assert from 'node:assert/strict'
import test from 'node:test'
import { FORGIVE_INTERVAL_MS, OutageRecovery, PROBE_HOLD_MS } from './outage-recovery.js'

const A = 'a'.repeat(40)
const T = 1_000_000

test('a seller that failed quickly is probed after 10 s, and later after each further failure, up to a minute', () => {
  const outages = new OutageRecovery()
  assert.equal(outages.isProbeDue(A, T), false)
  for (const [streak, delay] of [[3, 10_000], [4, 20_000], [5, 40_000], [6, 60_000], [20, 60_000]] as const) {
    outages.setAside(A, streak, 50, T)
    assert.equal(outages.isProbeDue(A, T + delay - 1), false)
    assert.equal(outages.isProbeDue(A, T + delay), true)
  }
})

test('a seller that hung is not probed', () => {
  const outages = new OutageRecovery()
  outages.setAside(A, 3, 50, T)
  outages.setAside(A, 4, 30_000, T)
  assert.equal(outages.isProbeDue(A, T + 24 * 60 * 60_000), false)
})

test('one probe is out at a time, and a lost one does not block the next for good', () => {
  const outages = new OutageRecovery()
  outages.setAside(A, 3, 50, T)
  outages.startProbe(A, T + 10_000)
  assert.equal(outages.isProbeDue(A, T + 10_001), false)
  assert.equal(outages.isProbeDue(A, T + 10_000 + PROBE_HOLD_MS), true)
})

test('an answer takes back the failures of an outage, not those of a seller never set aside', () => {
  const outages = new OutageRecovery()
  outages.countFailure(A, 'model-x', 1)
  assert.deepEqual(outages.answered(A, T), [])
  outages.countFailure(A, 'model-x', 1)
  outages.countFailure(A, 'model-x', 0.5)
  outages.countFailure(A, 'model-y', 1)
  outages.setAside(A, 3, 50, T)
  assert.deepEqual(outages.answered(A, T), [['model-x', 1.5], ['model-y', 1]])
  assert.equal(outages.isProbeDue(A, T + 60_000), false)
  assert.deepEqual(outages.answered(A, T), [])
})

test('a seller that keeps going down is forgiven once in a while only', () => {
  const outages = new OutageRecovery()
  const outageAt = (at: number) => {
    outages.countFailure(A, 'model-x', 1)
    outages.setAside(A, 3, 50, at)
    return outages.answered(A, at)
  }
  assert.equal(outageAt(T).length, 1)
  assert.equal(outageAt(T + FORGIVE_INTERVAL_MS - 1).length, 0)
  assert.equal(outageAt(T + FORGIVE_INTERVAL_MS).length, 1)
})
