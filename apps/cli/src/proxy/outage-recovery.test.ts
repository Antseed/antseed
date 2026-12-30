import assert from 'node:assert/strict'
import test from 'node:test'
import { SELLER_HEALTH_HALF_LIFE_MS } from '@antseed/node'
import { FORGIVE_INTERVAL_MS, OutageRecovery } from './outage-recovery.js'
import { computeCooldownMs, PEER_HEALTH_COOLDOWN_STREAK } from './peer-health.js'

const A = 'a'.repeat(40)
const T = 1_000_000

test('a seller that failed quickly is probed after 10 s, and later after each further failure, up to a minute', () => {
  const outages = new OutageRecovery()
  assert.equal(outages.isProbeDue(A, T), false)
  for (const [further, delay] of [[0, 10_000], [1, 20_000], [2, 40_000], [3, 60_000], [17, 60_000]] as const) {
    const streak = PEER_HEALTH_COOLDOWN_STREAK + further
    assert.ok(computeCooldownMs(streak) > 0)
    outages.setAside(A, streak, 50, T)
    assert.equal(outages.isProbeDue(A, T + delay - 1), false)
    assert.equal(outages.isProbeDue(A, T + delay), true)
  }
})

test('what an answer would take back is known beforehand, and goes with the health record', () => {
  const outages = new OutageRecovery()
  outages.countFailure(A, 'model-x', 3, T)
  assert.equal(outages.forgivable(A, 'model-x', T), 0, 'not set aside')
  outages.setAside(A, PEER_HEALTH_COOLDOWN_STREAK, 50, T)
  assert.equal(outages.forgivable(A, 'model-x', T + SELLER_HEALTH_HALF_LIFE_MS), 1.5)
  assert.equal(outages.forgivable(A, 'model-y', T), 0)
  outages.dropFailures(A, 'model-x')
  assert.equal(outages.answered(A, 'model-x', T), 0)
})

test('a seller that hung is not probed', () => {
  const outages = new OutageRecovery()
  outages.setAside(A, 3, 50, T)
  outages.setAside(A, 4, 30_000, T)
  assert.equal(outages.isProbeDue(A, T + 24 * 60 * 60_000), false)
})

test('one probe is out at a time, and only a quick failure brings the next', () => {
  const outages = new OutageRecovery()
  outages.setAside(A, 3, 50, T)
  const release = outages.claimProbe(A)
  // Another request to the seller fails quickly meanwhile: that plans the next probe, but this one is still out.
  outages.setAside(A, 4, 50, T)
  assert.equal(outages.isProbeDue(A, T + 24 * 60 * 60_000), false)
  release()
  assert.equal(outages.isProbeDue(A, T + 20_000), true)
  const second = outages.claimProbe(A)
  release()
  outages.setAside(A, 4, 50, T)
  assert.equal(outages.isProbeDue(A, T + 20_000), false, 'an ended claim ends no other')
  second()
  assert.equal(outages.isProbeDue(A, T + 20_000), true)
})

test('after a slow failure or a broken stream no quick failure brings a probe until the seller answers', () => {
  const spoil: Array<(outages: OutageRecovery) => void> = [
    (outages) => outages.setAside(A, 3, 30_000, T),
    // Before it was ever set aside.
    (outages) => outages.stopProbes(A),
  ]
  for (const slow of spoil) {
    const outages = new OutageRecovery()
    slow(outages)
    outages.setAside(A, 4, 50, T)
    outages.setAside(A, 5, 50, T)
    assert.equal(outages.isProbeDue(A, T + 24 * 60 * 60_000), false)
    outages.answered(A, 'model-x', T)
    outages.setAside(A, 3, 50, T)
    assert.equal(outages.isProbeDue(A, T + 10_000), true)
  }
})

test('an answer takes back the failures of its model in an outage, not those of another or of a seller never set aside', () => {
  const outages = new OutageRecovery()
  outages.countFailure(A, 'model-x', 1, T)
  assert.equal(outages.answered(A, 'model-x', T), 0)
  outages.countFailure(A, 'model-x', 1, T)
  outages.countFailure(A, 'model-x', 0.5, T)
  outages.countFailure(A, 'model-y', 1, T)
  outages.setAside(A, 3, 50, T)
  assert.equal(outages.answered(A, 'model-x', T), 1.5)
  assert.equal(outages.isProbeDue(A, T + 60_000), false)
  assert.equal(outages.answered(A, 'model-y', T + FORGIVE_INTERVAL_MS), 0)
})

test('counted failures fade as they do in the health record', () => {
  const outages = new OutageRecovery()
  outages.countFailure(A, 'model-x', 2, T)
  outages.countFailure(A, 'model-x', 1, T + SELLER_HEALTH_HALF_LIFE_MS)
  outages.setAside(A, 3, 50, T)
  assert.equal(outages.answered(A, 'model-x', T + 2 * SELLER_HEALTH_HALF_LIFE_MS), 1)
})

test('a seller that keeps going down is forgiven once in a while only', () => {
  const outages = new OutageRecovery()
  const outageAt = (at: number) => {
    outages.countFailure(A, 'model-x', 1, at)
    outages.setAside(A, 3, 50, at)
    return outages.answered(A, 'model-x', at)
  }
  assert.equal(outageAt(T), 1)
  assert.equal(outageAt(T + FORGIVE_INTERVAL_MS - 1), 0)
  assert.equal(outageAt(T + FORGIVE_INTERVAL_MS), 1)
})
