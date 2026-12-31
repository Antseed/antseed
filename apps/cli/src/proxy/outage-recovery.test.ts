import assert from 'node:assert/strict'
import test from 'node:test'
import { SELLER_HEALTH_HALF_LIFE_MS, SellerHealthBook } from '@antseed/node'
import { FORGIVE_INTERVAL_MS, OutageRecovery } from './outage-recovery.js'
import { CORRELATION_WINDOW_MS } from './peer-attribution.js'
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

test('a probe that was never sent leaves its turn to the next request, unless the seller answered or hung meanwhile', () => {
  const returned = (meanwhile: (outages: OutageRecovery) => void): boolean => {
    const outages = new OutageRecovery()
    outages.setAside(A, 3, 50, T)
    const release = outages.claimProbe(A)
    meanwhile(outages)
    outages.returnProbe(A, T + 10_000)
    release()
    return outages.isProbeDue(A, T + 10_000)
  }
  assert.equal(returned(() => {}), true)
  assert.equal(returned((outages) => outages.setAside(A, 4, 50, T + 9_000)), false, 'the wait after the later failure stands')
  assert.equal(returned((outages) => outages.setAside(A, 4, 30_000, T + 9_000)), false)
  assert.equal(returned((outages) => { outages.answered(A, 'm', T + 9_000) }), false)
})

test('after a slow failure or a broken stream no quick failure brings a probe until the seller answers', () => {
  const spoil: Array<(outages: OutageRecovery) => void> = [
    (outages) => outages.setAside(A, 3, 30_000, T),
    // Before it was ever set aside.
    (outages) => outages.stopProbes(A, 'seller', T),
    (outages) => outages.stopProbes(A, 'connection', T),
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

test('an outage on the buyer side takes back what stopped the probes, except what only the seller can cause', () => {
  const probedAfter = (blocks: Array<'seller' | 'connection'>, keepSellerOnly: boolean): boolean => {
    const outages = new OutageRecovery()
    for (const why of blocks) outages.stopProbes(A, why, T)
    outages.rollBack(A, keepSellerOnly, T)
    outages.setAside(A, 3, 50, T)
    return outages.isProbeDue(A, T + 10_000)
  }
  assert.equal(probedAfter(['connection'], true), true)
  assert.equal(probedAfter(['seller', 'connection'], true), false)
  assert.equal(probedAfter(['connection', 'seller'], true), false)
  assert.equal(probedAfter(['seller'], false), true, 'the machine slept')
})

test('an outage on the buyer side does not lift what an older hang stopped', () => {
  const probedAfter = (hungAt: number, again: (outages: OutageRecovery) => void, keepSellerOnly = true): boolean => {
    const outages = new OutageRecovery()
    outages.stopProbes(A, 'connection', hungAt)
    again(outages)
    outages.rollBack(A, keepSellerOnly, T)
    outages.setAside(A, 3, 50, T)
    return outages.isProbeDue(A, T + 10_000)
  }
  const old = T - CORRELATION_WINDOW_MS - 1
  assert.equal(probedAfter(old, () => {}), false)
  assert.equal(probedAfter(old + 1, () => {}), true)
  // The seller could not be reached in the buyer's outage either: that makes the hang before it no newer.
  assert.equal(probedAfter(old, (outages) => outages.stopProbes(A, 'connection', T)), false)
  assert.equal(probedAfter(old, (outages) => outages.setAside(A, 3, 30_000, T)), false)
  assert.equal(probedAfter(old, (outages) => { outages.answered(A, 'model-x', T); outages.stopProbes(A, 'connection', T) }), true, 'it answered in between')
  assert.equal(probedAfter(old, () => {}, false), true, 'the machine slept')
})

test('a doubtful failure is taken back only when the buyer side turns out to be at fault soon after', () => {
  const takenBack = (rollBackAfter: number | null): number => {
    const outages = new OutageRecovery()
    outages.countDoubtful(A, 'model-x', 1, T - 10 * 60_000)
    outages.countDoubtful(A, 'model-x', 0.5, T)
    outages.countDoubtful(A, 'model-y', 1, T)
    if (rollBackAfter !== null) outages.rollBack(A, true, T + rollBackAfter)
    outages.setAside(A, 3, 50, T)
    return outages.answered(A, 'model-x', T + (rollBackAfter ?? 0))
  }
  assert.equal(takenBack(null), 0)
  assert.equal(takenBack(55_000), 0.5 * 0.5 ** (55_000 / SELLER_HEALTH_HALF_LIFE_MS), 'the older hang stays')
  assert.equal(takenBack(10 * 60_000), 0)
})

test('a late rollback takes back no more than is left of the doubtful failure: another one stays whole', () => {
  const outages = new OutageRecovery()
  const [mixed, unrelated] = [new SellerHealthBook(), new SellerHealthBook()]
  for (const book of [mixed, unrelated]) book.recordFailure(A, 'model-x', T, 'response failed verification')
  mixed.recordFailure(A, 'model-x', T, 'no answer within 60s')
  outages.countDoubtful(A, 'model-x', 1, T)
  outages.setAside(A, 3, 50, T)
  const now = T + 60_000
  outages.rollBack(A, true, now)
  mixed.forgiveFailures(A, 'model-x', now, outages.answered(A, 'model-x', now))
  const left = (book: SellerHealthBook): number => book.stats(A, 'model-x', now)!.failures
  assert.ok(Math.abs(left(mixed) - left(unrelated)) < 1e-9, `${left(mixed)} instead of ${left(unrelated)}`)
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
