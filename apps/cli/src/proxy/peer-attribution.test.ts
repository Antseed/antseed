import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PeerAttributionTracker,
  type AttributionResult,
  CORROBORATION_WINDOW_MS,
  CORRELATION_WINDOW_MS,
  FAILURE_STRETCH_MEMORY_MS,
  HEARTBEAT_MS,
  SUSPEND_JUMP_MS,
  SUSPEND_QUARANTINE_MS,
} from './peer-attribution.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const D = 'd'.repeat(40)

/** The peers a result rolls back, in order. */
function rolledBack(result: AttributionResult<unknown>): string[] {
  return [...(result.rollbackByPeer?.keys() ?? [])]
}

function fail<Undo>(tracker: PeerAttributionTracker<Undo>, peerId: string, now: number, undo?: Undo) {
  return tracker.classify({ peerId, reasonEscalates: true, fault: 'unknown', now, undo })
}

test('a failure never escalates without a prior success anywhere', () => {
  const tracker = new PeerAttributionTracker()
  const { verdict } = fail(tracker, A, 1_000_000)
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'no-corroborating-success' })
})

test('a recent success on another peer lets the failure escalate', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(B, 1_000_000)
  const { verdict } = fail(tracker, A, 1_001_000)
  assert.deepEqual(verdict, { escalate: true })
})

test('a success on the failing peer itself does not vouch for the buyer', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(A, 1_000_000)
  const { verdict } = fail(tracker, A, 1_001_000)
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'no-corroborating-success' })
})

test('a success older than the corroboration window stops vouching', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(B, 1_000_000)
  const { verdict } = fail(tracker, A, 1_000_000 + CORROBORATION_WINDOW_MS + 1)
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'no-corroborating-success' })
})

test('three distinct peers failing together blames the buyer and rolls them back', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)

  assert.deepEqual(fail(tracker, A, 1_000_100).verdict, { escalate: true })
  assert.deepEqual(fail(tracker, B, 1_000_200).verdict, { escalate: true })

  const third = fail(tracker, C, 1_000_300)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(rolledBack(third).sort(), [A, B, C].sort())
})

test('three sellers failing in turn while another seller answers between them are not blamed on the buyer', () => {
  const tracker = new PeerAttributionTracker()
  const start = 1_000_000
  // D keeps answering; each failure comes right after one of its answers.
  tracker.recordSuccess(D, start + 10_000)
  assert.deepEqual(fail(tracker, A, start + 10_000).verdict, { escalate: true })
  tracker.recordSuccess(D, start + 20_000)
  assert.deepEqual(fail(tracker, B, start + 20_000).verdict, { escalate: true })
  tracker.recordSuccess(D, start + 30_000)
  const third = fail(tracker, C, start + 30_000)
  assert.deepEqual(third.verdict, { escalate: true }, 'D answered a moment ago: the buyer is healthy')
  assert.deepEqual(rolledBack(third), [], 'the cooldowns of A and B are the sellers\' own')
})

test('an earlier failure and answer do not hide three sellers failing after the answer', () => {
  const tracker = new PeerAttributionTracker()
  const E = 'e'.repeat(40)
  tracker.recordSuccess(D, 1_000_000)
  fail(tracker, E, 1_000_000) // E fails on its own
  tracker.recordSuccess(D, 1_005_000) // D answers; then the buyer's network drops
  assert.deepEqual(fail(tracker, A, 1_020_000).verdict, { escalate: true })
  assert.deepEqual(fail(tracker, B, 1_021_000).verdict, { escalate: true })
  const third = fail(tracker, C, 1_022_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(rolledBack(third).sort(), [A, B, C].sort(), 'E failed before the answer and keeps its own failure')
})

test('an answer recorded with its own failure does not move the outage correlation cutoff', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000)
  // A cooling peer's 5xx records an answer and a failure together.
  tracker.recordSuccess(B, 1_001_000, { withOwnFailure: true })
  fail(tracker, B, 1_001_000)
  const third = fail(tracker, C, 1_002_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(rolledBack(third).sort(), [A, B, C].sort())
})

test('a seller that failed and then answered vouches for the buyer', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, D, 1_000_000)
  fail(tracker, A, 1_001_000)
  tracker.recordSuccess(D, 1_002_000)
  fail(tracker, B, 1_003_000)
  const fourth = fail(tracker, C, 1_004_000)
  assert.deepEqual(fourth.verdict, { escalate: true }, 'only B and C failed since D answered')
  assert.deepEqual(rolledBack(fourth), [])
})

test('a seller that answered and then failed still vouches for the buyer up to its answer', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  for (const at of [1_000_000, 1_005_000, 1_010_000]) fail(tracker, A, at)
  tracker.recordSuccess(B, 1_015_000)
  fail(tracker, B, 1_020_000)
  const last = fail(tracker, C, 1_025_000)
  assert.deepEqual({ verdict: last.verdict, rollback: rolledBack(last) }, { verdict: { escalate: true }, rollback: [] },
    'B answered after A failed: A\'s failures are its own')
})

test('a seller that failed before the answer counts toward an outage with two new ones, and keeps its earlier failure', () => {
  // The undo value stands for the peer's health from just before each failure.
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000, 'A clean')
  tracker.recordSuccess(D, 1_005_000) // then the buyer's network drops
  fail(tracker, A, 1_020_000, 'A after its own failure')
  fail(tracker, A, 1_022_000, 'A cooling')
  fail(tracker, B, 1_023_000, 'B clean')
  const third = fail(tracker, C, 1_024_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...third.rollbackByPeer ?? []], [[A, 'A after its own failure'], [B, 'B clean'], [C, undefined]],
    'every seller failing since the answer; A goes back to where it stood after its earlier failure; C passed no value')
})

test('two sellers with one earlier failure each count toward an outage with one new one', () => {
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000, 'A clean')
  fail(tracker, B, 1_001_000, 'B clean')
  tracker.recordSuccess(D, 1_005_000) // then the buyer's network drops
  fail(tracker, A, 1_020_000, 'A after its own failure')
  fail(tracker, B, 1_021_000, 'B after its own failure')
  const third = fail(tracker, C, 1_022_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...third.rollbackByPeer ?? []], [[A, 'A after its own failure'], [B, 'B after its own failure'], [C, undefined]],
    'A and B go back to their own earlier failure')
})

test('a peer reset outside a failure has no earlier health to go back to', () => {
  for (const reset of ['its answer with its own failure', 'forgetUndo'] as const) {
    const tracker = new PeerAttributionTracker<string>()
    tracker.recordSuccess(D, 900_000)
    fail(tracker, A, 1_000_000, 'A cooling')
    if (reset === 'forgetUndo') tracker.forgetUndo(A)
    else tracker.recordSuccess(A, 1_001_000, { withOwnFailure: true })
    fail(tracker, A, 1_001_000, 'A cleared')
    fail(tracker, B, 1_002_000, 'B clean')
    const third = fail(tracker, C, 1_003_000)
    assert.deepEqual([...third.rollbackByPeer ?? []], [[A, undefined], [B, 'B clean'], [C, undefined]],
      `${reset}: A goes back to zero, where the reset left it`)
  }
})

test('a second trip after the first mark leaves the window restores what the first trip restored', () => {
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000, 'A before the outage')
  fail(tracker, A, 1_010_000, 'A cooling from the outage')
  fail(tracker, B, 1_020_000, 'B clean')
  const first = fail(tracker, C, 1_030_000)
  assert.deepEqual([...first.rollbackByPeer ?? []], [[A, 'A before the outage'], [B, 'B clean'], [C, undefined]])
  // The outage goes on after A's first failure has left the window.
  const second = fail(tracker, B, 1_061_000, 'B clean')
  assert.deepEqual([...second.rollbackByPeer ?? []], [[A, 'A before the outage'], [B, 'B clean'], [C, undefined]])
})

test('two sellers that failed and then answered count as new when they fail again with a third', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000)
  fail(tracker, B, 1_001_000)
  tracker.recordSuccess(A, 1_005_000)
  tracker.recordSuccess(B, 1_006_000) // then the buyer's network drops
  fail(tracker, A, 1_020_000)
  fail(tracker, B, 1_021_000)
  const third = fail(tracker, C, 1_022_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(rolledBack(third), [A, B, C], 'their own answers ended their earlier failures')
})

test('failures from before an answer are not correlated with later ones after the clock moves back past a newer answer', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 900_000)
  fail(tracker, A, 1_000_000)
  fail(tracker, B, 1_001_000)
  tracker.recordSuccess(D, 1_002_000)
  tracker.recordSuccess(D, 1_010_000)
  // The clock moves back to between D's two answers; D's map entry now holds the newer one.
  const third = fail(tracker, C, 1_005_000)
  // D's only answer on record is now ahead of the clock, so nothing vouches for the buyer either.
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'no-corroborating-success' })
  assert.deepEqual(rolledBack(third), [], 'A and B failed before D answered')
})

test('failures and an answer in the same millisecond keep the order they came in', () => {
  const before = new PeerAttributionTracker()
  before.recordSuccess(D, 900_000)
  fail(before, A, 1_000_000)
  fail(before, B, 1_000_000)
  before.recordSuccess(D, 1_000_000)
  const afterAnswer = fail(before, C, 1_001_000)
  assert.deepEqual({ verdict: afterAnswer.verdict, rollback: rolledBack(afterAnswer) }, { verdict: { escalate: true }, rollback: [] },
    'A and B failed before D answered: only C failed since')

  const after = new PeerAttributionTracker()
  after.recordSuccess(D, 1_000_000)
  fail(after, A, 1_000_000)
  fail(after, B, 1_000_000)
  const third = fail(after, C, 1_001_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' }, 'all three failed after D answered')
})

test('the same sellers tried in turn on each request, the live one answering last, are blamed after the third trip', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  const round = (start: number) => [A, B, C].map((peerId, i) => fail(tracker, peerId, start + i * 3_000))

  const first = round(1_000_000)
  assert.deepEqual(first[2]!.verdict, { escalate: false, suppressedBy: 'correlated-failure' }, 'could be the buyer')

  tracker.recordSuccess(D, 1_007_000)
  const second = round(1_010_000)
  assert.deepEqual(rolledBack(second[2]!), [A, B, C], 'failures in one stretch before the answer can still be an outage')

  tracker.recordSuccess(D, 1_017_000)
  const third = round(1_020_000)
  assert.deepEqual(rolledBack(third[2]!), [A, B, C], 'and in two')
  const suppressedUntil = tracker.snapshot(1_026_000).suppressedUntil

  tracker.recordSuccess(D, 1_027_000)
  const fourth = round(1_030_000)
  assert.deepEqual(fourth.map(rolledBack), [[], [], []], 'failing in three stretches ended by answers: their own failures')
  assert.equal(tracker.snapshot(1_036_000).suppressedUntil, suppressedUntil, 'not renewed')

  tracker.recordSuccess(D, 1_037_000)
  const fifth = round(suppressedUntil + 1_000)
  assert.deepEqual(fifth.map((r) => r.verdict), [{ escalate: true }, { escalate: true }, { escalate: true }])
})

/** One request trying the dead sellers A, B and C in turn before D answers it; returns C's result. */
function failoverRound(tracker: PeerAttributionTracker, start: number) {
  fail(tracker, A, start)
  fail(tracker, B, start + 1_000)
  const last = fail(tracker, C, start + 2_000)
  tracker.recordSuccess(D, start + 3_000)
  return last
}

/** `rounds` such requests, every `gapMs`, after an answer from D. */
function failoverRounds(tracker: PeerAttributionTracker, rounds: number, gapMs: number) {
  tracker.recordSuccess(D, 999_000)
  return Array.from({ length: rounds }, (_, i) => failoverRound(tracker, 1_000_000 + i * gapMs))
}

test('the same sellers tried in turn by a buyer sending a request every 40 s are blamed after the third trip', () => {
  const results = failoverRounds(new PeerAttributionTracker(), 5, 40_000)
  assert.deepEqual(results.map((r) => r.verdict), [
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: true },
  ])
  assert.deepEqual(results.map((r) => rolledBack(r).length), [3, 3, 3, 0, 0], 'the fourth request no longer trips the gate')
})

test('the same sellers tried in turn by a buyer sending a request every 65 s are blamed after the third trip', () => {
  const results = failoverRounds(new PeerAttributionTracker(), 5, 65_000)
  assert.deepEqual(results.map((r) => r.verdict), [
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: false, suppressedBy: 'correlated-failure' },
    { escalate: true },
    { escalate: true },
  ], 'the count outlives the minute the outage buffer keeps')
  assert.deepEqual(results.map((r) => rolledBack(r).length), [3, 3, 3, 0, 0])
})

test("a seller's count of failing stretches lasts five minutes after its last failure", () => {
  const tracker = new PeerAttributionTracker()
  const results = failoverRounds(tracker, 4, 10_000)
  assert.deepEqual(results.map((r) => rolledBack(r).length), [3, 3, 3, 0])
  // Each seller's last failure was in the fourth round, 1_030_000 to 1_032_000.
  const atTheEdge = failoverRound(tracker, 1_030_000 + FAILURE_STRETCH_MEMORY_MS)
  assert.deepEqual({ verdict: atTheEdge.verdict, rollback: rolledBack(atTheEdge) }, { verdict: { escalate: true }, rollback: [] })
  const past = failoverRound(tracker, 1_030_000 + 2 * FAILURE_STRETCH_MEMORY_MS + 1_000)
  assert.deepEqual(rolledBack(past), [A, B, C], 'the count starts again')
})

test('two sellers that failed in two earlier stretches count toward an outage with a new one', () => {
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 1_000_000)
  fail(tracker, A, 1_000_000, 'A before')
  fail(tracker, B, 1_001_000, 'B before')
  tracker.recordSuccess(D, 1_002_000)
  fail(tracker, A, 1_010_000, 'A after one')
  fail(tracker, B, 1_011_000, 'B after one')
  tracker.recordSuccess(D, 1_012_000)
  // The buyer's network drops. The stretch of these failures has no answer
  // after it, so it does not make A and B look as if they were already failing.
  assert.deepEqual(fail(tracker, A, 1_020_000, 'A after two').verdict, { escalate: true })
  assert.deepEqual(fail(tracker, B, 1_021_000, 'B after two').verdict, { escalate: true })
  const third = fail(tracker, C, 1_022_000)
  assert.deepEqual(third.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...third.rollbackByPeer!], [[A, 'A after two'], [B, 'B after two'], [C, undefined]])
})

test('two sellers already failing do not get a third seller blamed for an outage', () => {
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 999_000)
  // A and B fail in four requests that D answers: they are failing on their own.
  for (let i = 0; i < 4; i += 1) {
    fail(tracker, A, 1_000_000 + i * 10_000)
    fail(tracker, B, 1_001_000 + i * 10_000)
    tracker.recordSuccess(D, 1_003_000 + i * 10_000)
  }
  // Then the buyer's network drops, and C, which had been fine, fails with them.
  assert.deepEqual(fail(tracker, A, 1_040_000).verdict, { escalate: true })
  assert.deepEqual(fail(tracker, B, 1_041_000).verdict, { escalate: true })
  const first = fail(tracker, C, 1_042_000, 'C before the outage')
  assert.deepEqual(first.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...first.rollbackByPeer ?? []], [[C, 'C before the outage']], 'only C goes back')
  const again = fail(tracker, C, 1_050_000, 'C after one')
  assert.deepEqual({ verdict: again.verdict, rollback: [...again.rollbackByPeer ?? []] },
    { verdict: { escalate: false, suppressedBy: 'correlated-failure' }, rollback: [[C, 'C before the outage']] })
  assert.equal(tracker.snapshot(1_050_000).suppressedUntil, 0, 'nothing is suppressed: A and B keep cooling down')
})

test('a third seller that failed first in an outage goes back when two sellers already failing fail after it', () => {
  const tracker = new PeerAttributionTracker<string>()
  tracker.recordSuccess(D, 999_000)
  for (let i = 0; i < 4; i += 1) {
    fail(tracker, A, 1_000_000 + i * 10_000)
    fail(tracker, B, 1_001_000 + i * 10_000)
    tracker.recordSuccess(D, 1_003_000 + i * 10_000)
  }
  // The buyer's network drops and C fails first: nothing yet tells an outage.
  assert.deepEqual(fail(tracker, C, 1_040_000, 'C before the outage').verdict, { escalate: true })
  assert.deepEqual(fail(tracker, C, 1_041_000, 'C after one').verdict, { escalate: true })
  const a = fail(tracker, A, 1_042_000)
  assert.deepEqual({ verdict: a.verdict, rollback: rolledBack(a) }, { verdict: { escalate: true }, rollback: [] })
  // B makes three failing since the answer, two of them already failing: C goes back.
  const b = fail(tracker, B, 1_043_000)
  assert.deepEqual(b.verdict, { escalate: true }, "B's failure is its own")
  assert.deepEqual([...b.rollbackByPeer ?? []], [[C, 'C before the outage']])
})

test("a seller's own answer ends its count of failing stretches after its failures have left the window", () => {
  const tracker = new PeerAttributionTracker()
  const results = failoverRounds(tracker, 4, 10_000)
  assert.deepEqual(results.map((r) => rolledBack(r).length), [3, 3, 3, 0], 'A, B and C are failing on their own')
  // More than a minute later, A and B answer again; then the buyer's network drops.
  tracker.recordSuccess(A, 1_110_000)
  tracker.recordSuccess(B, 1_111_000)
  fail(tracker, A, 1_120_000)
  fail(tracker, B, 1_121_000)
  const third = fail(tracker, C, 1_122_000)
  assert.deepEqual(rolledBack(third), [A, B, C], 'A and B are new again; C alone was already failing')
})

test('a suspend clears the counts of failing stretches', () => {
  const tracker = new PeerAttributionTracker()
  const results = failoverRounds(tracker, 4, 10_000)
  assert.deepEqual(results.map((r) => rolledBack(r).length), [3, 3, 3, 0])
  const tick = 1_040_000
  assert.equal(tracker.onHeartbeat(tick), null)
  const wake = tick + HEARTBEAT_MS + SUSPEND_JUMP_MS + 1_000
  assert.ok(tracker.onHeartbeat(wake), 'expected the clock jump to be detected')
  const after = wake + SUSPEND_QUARANTINE_MS + 1_000
  tracker.recordSuccess(D, after)
  const round = [A, B, C].map((peerId, j) => fail(tracker, peerId, after + 1_000 + j * 1_000))
  assert.deepEqual(rolledBack(round[2]!), [A, B, C], 'nothing from before the suspend counts')
})

test('two dead sellers and a third that answers between its failures are blamed after the second trip', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  // A and B are down. C fails now and then, and answers in between.
  const cycle = (start: number) => {
    fail(tracker, A, start)
    fail(tracker, B, start + 1_000)
    tracker.recordSuccess(C, start + 2_000)
    fail(tracker, A, start + 10_000)
    fail(tracker, B, start + 11_000)
    return fail(tracker, C, start + 12_000)
  }
  assert.deepEqual(rolledBack(cycle(1_000_000)), [A, B, C], 'failures in one stretch before the answer can still be an outage')
  assert.deepEqual(rolledBack(cycle(1_020_000)), [A, B, C], 'and in two')

  // Until C answers again, nothing tells this from the same outage going on.
  fail(tracker, A, 1_040_000)
  fail(tracker, B, 1_041_000)
  const suppressedUntil = tracker.snapshot(1_041_000).suppressedUntil
  tracker.recordSuccess(C, 1_042_000)
  fail(tracker, A, 1_050_000)
  fail(tracker, B, 1_051_000)
  const third = fail(tracker, C, 1_052_000)
  assert.deepEqual(rolledBack(third), [C], 'A and B are failing on their own and keep their failures; only C is protected')
  assert.equal(tracker.snapshot(1_052_000).suppressedUntil, suppressedUntil, 'not renewed')
})

test('once another seller answers, suppression is no longer renewed and lapses', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  fail(tracker, A, 1_000_100)
  fail(tracker, B, 1_000_200)
  fail(tracker, C, 1_000_300)
  const suppressedUntil = tracker.snapshot(1_000_300).suppressedUntil
  assert.ok(suppressedUntil > 1_000_300)

  tracker.recordSuccess(D, 1_010_000)
  const during = fail(tracker, A, 1_020_000)
  assert.deepEqual(during.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(rolledBack(during), [])
  assert.equal(tracker.snapshot(1_020_000).suppressedUntil, suppressedUntil, 'not renewed')

  assert.deepEqual(fail(tracker, A, suppressedUntil + 1).verdict, { escalate: true })
})

test('repeated failures on a single peer do not trip correlation suppression', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)

  for (let i = 1; i <= 5; i += 1) {
    const { verdict } = fail(tracker, A, 1_000_000 + i * 1_000)
    assert.deepEqual(verdict, { escalate: true }, `failure ${i} should still escalate`)
  }
})

test('failures spread beyond the correlation window are not correlated', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)

  // Three distinct peers, but far enough apart that they are three separate
  // incidents rather than one buyer-side outage. Each is judged on its own.
  const spacing = CORRELATION_WINDOW_MS + 1_000
  assert.deepEqual(fail(tracker, A, 1_000_100).verdict, { escalate: true })
  assert.deepEqual(fail(tracker, B, 1_000_100 + spacing).verdict, { escalate: true })
  assert.deepEqual(fail(tracker, C, 1_000_100 + spacing * 2).verdict, { escalate: true })
})

test('suppression persists for the window after a correlation trip', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  fail(tracker, A, 1_000_100)
  fail(tracker, B, 1_000_200)
  fail(tracker, C, 1_000_300)

  const later = fail(tracker, A, 1_000_400)
  assert.deepEqual(later.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
})

test('a buyer-attributed fault never escalates, even with corroboration', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(B, 1_000_000)
  const { verdict } = tracker.classify({
    peerId: A, reasonEscalates: true, fault: 'buyer', now: 1_001_000,
  })
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'buyer-fault' })
})

test('a non-escalating reason is recorded but never cools a peer down', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(B, 1_000_000)
  const { verdict } = tracker.classify({
    peerId: A, reasonEscalates: false, fault: 'peer', now: 1_001_000,
  })
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'non-escalating-reason' })
})

test('a wall-clock jump reads as suspend, quarantines, and rolls back the storm', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  assert.equal(tracker.onHeartbeat(1_000_000), null)

  // Two peers fail as the machine goes down; the jump is noticed on the next tick.
  fail(tracker, A, 1_000_100)
  fail(tracker, B, 1_000_200)

  const wake = 1_000_200 + HEARTBEAT_MS + SUSPEND_JUMP_MS + 1_000
  const result = tracker.onHeartbeat(wake)
  assert.ok(result, 'expected the clock jump to be detected')
  assert.deepEqual([...result.keys()].sort(), [A, B].sort())

  const afterWake = fail(tracker, C, wake + 100)
  assert.deepEqual(afterWake.verdict, { escalate: false, suppressedBy: 'suspend-detected' })
})

test('a normal heartbeat cadence is not mistaken for suspend', () => {
  const tracker = new PeerAttributionTracker()
  assert.equal(tracker.onHeartbeat(1_000_000), null)
  assert.equal(tracker.onHeartbeat(1_000_000 + HEARTBEAT_MS), null)
  assert.equal(tracker.onHeartbeat(1_000_000 + HEARTBEAT_MS * 2 + 500), null)
})

test('isBuyerHealthy tracks corroboration and suppression', () => {
  const tracker = new PeerAttributionTracker()
  assert.equal(tracker.isBuyerHealthy(1_000_000), false)

  tracker.recordSuccess(B, 1_000_000)
  assert.equal(tracker.isBuyerHealthy(1_000_100), true)
  assert.equal(tracker.isBuyerHealthy(1_000_000 + CORROBORATION_WINDOW_MS + 1), false)

  fail(tracker, A, 1_000_100)
  fail(tracker, B, 1_000_200)
  fail(tracker, C, 1_000_300)
  assert.equal(tracker.isBuyerHealthy(1_000_400), false)
})

test('snapshot reports the active suppression window and clears once it lapses', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)
  fail(tracker, A, 1_000_100)
  fail(tracker, B, 1_000_200)
  fail(tracker, C, 1_000_300)

  const during = tracker.snapshot(1_000_400)
  assert.ok(during.suppressedUntil > 1_000_400)
  assert.equal(during.lastSuppressedBy, 'correlated-failure')
  assert.equal(during.lastAnySuccessAt, 1_000_000)

  const after = tracker.snapshot(1_000_300 + 120_000)
  assert.equal(after.suppressedUntil, 0)
})

test('a backwards clock jump does not strand failures in the correlation buffer', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 2_000_000)
  fail(tracker, A, 2_000_100)
  fail(tracker, B, 2_000_200)

  // Clock steps backwards past the earlier marks; they must be discarded, so
  // this third distinct peer does not trip correlation on stale data.
  const { verdict } = fail(tracker, C, 1_000_000)
  assert.notEqual(
    verdict.escalate === false ? verdict.suppressedBy : null,
    'correlated-failure',
  )
})
