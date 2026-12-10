import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PeerAttributionTracker,
  CORROBORATION_WINDOW_MS,
  CORRELATION_WINDOW_MS,
  FRESH_PROOF_OF_LIFE_MS,
  HEARTBEAT_MS,
  SUSPEND_JUMP_MS,
  hasExternalNetworkInterface,
  isLoopbackHost,
} from './peer-attribution.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const D = 'd'.repeat(40)

function fail(tracker: PeerAttributionTracker, peerId: string, now: number) {
  return tracker.classify({ peerId, reasonEscalates: true, fault: 'unknown', now })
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
  assert.deepEqual([...third.rollbackPeerIds].sort(), [A, B, C].sort())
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
  assert.deepEqual([...result.rollbackPeerIds].sort(), [A, B].sort())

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

test('hasExternalNetworkInterface distinguishes loopback/link-local-only from external IPv4/IPv6', () => {
  const mk = (address: string, internal: boolean, family: 'IPv4' | 'IPv6') => (
    family === 'IPv4'
      ? { address, netmask: '255.255.255.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal, cidr: null }
      : { address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6' as const, mac: '00:00:00:00:00:00', internal, scopeid: 0, cidr: null }
  )
  assert.equal(hasExternalNetworkInterface({}), false)
  assert.equal(hasExternalNetworkInterface({
    lo0: [mk('127.0.0.1', true, 'IPv4'), mk('::1', true, 'IPv6')],
    en0: [mk('169.254.12.34', false, 'IPv4'), mk('fe80::1', false, 'IPv6')],
  }), false)
  assert.equal(hasExternalNetworkInterface({
    lo0: [mk('127.0.0.1', true, 'IPv4')],
    en0: [mk('192.168.1.42', false, 'IPv4')],
  }), true)
  assert.equal(hasExternalNetworkInterface({
    en0: [mk('2001:db8::1', false, 'IPv6')],
  }), true)
})

test('isLoopbackHost recognizes IPv4, IPv6, bracketed IPv6, and localhost', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.0.1.1'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('0:0:0:0:0:0:0:1'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('127.example.com'), false)
  assert.equal(isLoopbackHost('::ffff:127.example.com'), false)
  assert.equal(isLoopbackHost('203.0.113.10'), false)
  assert.equal(isLoopbackHost(undefined), false)
})

test('networkOffline suppresses immediately with network-interface-down', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(B, 1_000_000)
  const { verdict, rollbackPeerIds } = tracker.classify({
    peerId: A, reasonEscalates: true, fault: 'unknown', networkOffline: true, now: 1_001_000,
  })
  assert.deepEqual(verdict, { escalate: false, suppressedBy: 'network-interface-down' })
  assert.deepEqual(rollbackPeerIds, [])
})

test('recordProbeSuccess vouches for Gate 1a after idle and clears connectivity-probe-offline suppression', () => {
  const tracker = new PeerAttributionTracker()
  assert.deepEqual(fail(tracker, A, 1_000_000).verdict, { escalate: false, suppressedBy: 'no-corroborating-success' })

  tracker.recordConnectivityOutage(1_001_000, 'connectivity-probe-offline', 1_000_000)
  assert.deepEqual(fail(tracker, A, 1_002_000).verdict, { escalate: false, suppressedBy: 'connectivity-probe-offline' })

  tracker.recordProbeSuccess(1_003_000)
  assert.equal(tracker.isBuyerHealthy(1_003_500), true)
  assert.equal(tracker.hasFreshConnectivityProof(A, 1_003_500), true)
  assert.equal(tracker.hasFreshConnectivityProof(A, 1_003_000 + FRESH_PROOF_OF_LIFE_MS + 1), false)
  assert.deepEqual(fail(tracker, A, 1_004_000).verdict, { escalate: true })
})

test('recordConnectivityOutage rolls back recent transport failures while preserving fault:peer 5xx marks', () => {
  const tracker = new PeerAttributionTracker()
  tracker.recordSuccess(D, 1_000_000)

  // Peer A answered HTTP 503 (fault: 'peer'), Peer B had a transport timeout (fault: 'unknown').
  assert.deepEqual(
    tracker.classify({ peerId: A, reasonEscalates: true, fault: 'peer', now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker.classify({ peerId: B, reasonEscalates: true, fault: 'unknown', now: 1_002_000 }).verdict,
    { escalate: true },
  )

  const { rollbackPeerIds } = tracker.recordConnectivityOutage(1_003_000, 'connectivity-probe-offline', 1_002_000)
  assert.deepEqual(rollbackPeerIds, [B])
  assert.deepEqual(fail(tracker, C, 1_004_000).verdict, { escalate: false, suppressedBy: 'connectivity-probe-offline' })
})

test('recordSuccess from any peer immediately clears connectivity-probe-offline and network-interface-down suppression', () => {
  for (const reason of ['connectivity-probe-offline', 'network-interface-down'] as const) {
    const tracker = new PeerAttributionTracker()
    tracker.recordConnectivityOutage(1_000_000, reason, 1_000_000)
    assert.deepEqual(fail(tracker, A, 1_001_000).verdict, { escalate: false, suppressedBy: reason })

    tracker.recordSuccess(B, 1_002_000)
    assert.equal(tracker.isBuyerHealthy(1_002_500), true)
    assert.deepEqual(fail(tracker, A, 1_003_000).verdict, { escalate: true })
  }
})

test('Gate 1b counts only transport failures and excludes fault:peer 5xx/408 marks from rollback', () => {
  // (a) Three distinct peers failing with fault:'peer' inside 60s all escalate without tripping Gate 1b.
  const trackerA = new PeerAttributionTracker()
  trackerA.recordSuccess(D, 1_000_000)
  for (const [index, peerId] of [A, B, C].entries()) {
    const res = trackerA.classify({
      peerId, reasonEscalates: true, fault: 'peer', now: 1_001_000 + index * 100,
    })
    assert.deepEqual(res.verdict, { escalate: true })
    assert.deepEqual(res.rollbackPeerIds, [])
  }

  // (b) With A failing as fault:'peer' and B, C, E failing as fault:'unknown', the third transport
  // failure trips correlated-failure and rollbackPeerIds excludes A.
  const trackerB = new PeerAttributionTracker()
  const E = 'e'.repeat(40)
  trackerB.recordSuccess(D, 1_000_000)
  assert.deepEqual(
    trackerB.classify({ peerId: A, reasonEscalates: true, fault: 'peer', now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(fail(trackerB, B, 1_001_100).verdict, { escalate: true })
  assert.deepEqual(fail(trackerB, C, 1_001_200).verdict, { escalate: true })
  const thirdTransport = fail(trackerB, E, 1_001_300)
  assert.deepEqual(thirdTransport.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...thirdTransport.rollbackPeerIds].sort(), [B, C, E].sort())
  assert.equal(thirdTransport.rollbackPeerIds.includes(A), false)
})

test('loopback routes bypass external connectivity outage suppression and rollback while keeping Gates 1b and 1c', () => {
  for (const reason of ['network-interface-down', 'connectivity-probe-offline'] as const) {
    const tracker = new PeerAttributionTracker()
    tracker.recordSuccess(D, 1_000_000)

    // Loopback peer fails first; then remote connectivity outage must not roll it back.
    assert.deepEqual(
      tracker.classify({ peerId: A, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_000 }).verdict,
      { escalate: true },
    )
    const outage = tracker.recordConnectivityOutage(1_002_000, reason, 1_002_000)
    assert.deepEqual(outage.rollbackPeerIds, [])

    // During external outage suppression, remote fails are suppressed while loopback still escalates.
    assert.deepEqual(
      tracker.classify({ peerId: B, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_003_000 }).verdict,
      { escalate: false, suppressedBy: reason },
    )
    assert.deepEqual(
      tracker.classify({ peerId: A, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_003_100 }).verdict,
      { escalate: true },
    )

    // Gate 1c (suspend) still suppresses loopback peers.
    assert.equal(tracker.onHeartbeat(1_003_200), null)
    const wake = 1_003_200 + HEARTBEAT_MS + SUSPEND_JUMP_MS + 1_000
    const wakeResult = tracker.onHeartbeat(wake)
    assert.ok(wakeResult)
    assert.deepEqual(
      tracker.classify({ peerId: A, reasonEscalates: true, fault: 'unknown', loopback: true, now: wake + 100 }).verdict,
      { escalate: false, suppressedBy: 'suspend-detected' },
    )
  }
})

test('Gate 1b correlated-failure counting, suppression, and rollback are scoped per network domain', () => {
  const L1 = '1'.repeat(40)
  const L2 = '2'.repeat(40)
  const L3 = '3'.repeat(40)
  const R1 = '4'.repeat(40)
  const R2 = '5'.repeat(40)
  const R3 = '6'.repeat(40)

  // (a) Loopback correlated failures must not count, roll back, or suppress remote peers.
  const trackerA = new PeerAttributionTracker()
  trackerA.recordSuccess(D, 1_000_000)
  assert.deepEqual(
    trackerA.classify({ peerId: R1, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    trackerA.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_100 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    trackerA.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_200 }).verdict,
    { escalate: true },
  )
  const localTrip = trackerA.classify({ peerId: L3, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_300 })
  assert.deepEqual(localTrip.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...localTrip.rollbackPeerIds].sort(), [L1, L2, L3].sort())
  assert.equal(localTrip.rollbackPeerIds.includes(R1), false, 'loopback correlation must not roll back remote peer')
  assert.deepEqual(
    trackerA.classify({ peerId: R2, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_002_000 }).verdict,
    { escalate: true },
  )

  // (b) Remote correlated failures must not count, roll back, or suppress loopback peers.
  const trackerB = new PeerAttributionTracker()
  trackerB.recordSuccess(D, 1_000_000)
  assert.deepEqual(
    trackerB.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    trackerB.classify({ peerId: R1, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_001_100 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    trackerB.classify({ peerId: R2, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_001_200 }).verdict,
    { escalate: true },
  )
  const remoteTrip = trackerB.classify({ peerId: R3, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_001_300 })
  assert.deepEqual(remoteTrip.verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual([...remoteTrip.rollbackPeerIds].sort(), [R1, R2, R3].sort())
  assert.equal(remoteTrip.rollbackPeerIds.includes(L1), false, 'remote correlation must not roll back loopback peer')
  assert.deepEqual(
    trackerB.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_002_000 }).verdict,
    { escalate: true },
  )
})

test('overlapping remote and loopback suppressions stay independent in both orders while suspend remains global', () => {
  const L1 = '1'.repeat(40)
  const L2 = '2'.repeat(40)
  const L3 = '3'.repeat(40)
  const L4 = '4'.repeat(40)
  const R1 = '5'.repeat(40)
  const R2 = '6'.repeat(40)

  // Order 1: external remote outage first, then loopback Gate 1b trips.
  const tracker1 = new PeerAttributionTracker()
  tracker1.recordSuccess(D, 1_000_000)
  tracker1.recordConnectivityOutage(1_001_000, 'connectivity-probe-offline', 1_001_000)

  assert.deepEqual(
    tracker1.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_100 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker1.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_200 }).verdict,
    { escalate: true },
  )
  const localTrip1 = tracker1.classify({ peerId: L3, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_001_300 })
  assert.deepEqual(localTrip1.verdict, { escalate: false, suppressedBy: 'correlated-failure' })

  // Remote failure must still see the active external outage, and loopback must still see correlated-failure.
  assert.deepEqual(
    tracker1.classify({ peerId: R1, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_002_000 }).verdict,
    { escalate: false, suppressedBy: 'connectivity-probe-offline' },
  )
  assert.deepEqual(
    tracker1.classify({ peerId: L4, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_002_100 }).verdict,
    { escalate: false, suppressedBy: 'correlated-failure' },
  )

  // A remote success clears only the remote external outage, leaving loopback correlation active.
  tracker1.recordSuccess(D, 1_002_500)
  assert.deepEqual(
    tracker1.classify({ peerId: R2, reasonEscalates: true, fault: 'unknown', loopback: false, now: 1_002_600 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker1.classify({ peerId: L4, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_002_700 }).verdict,
    { escalate: false, suppressedBy: 'correlated-failure' },
  )

  // Order 2: loopback Gate 1b trips first, then remote external outage occurs.
  const tracker2 = new PeerAttributionTracker()
  tracker2.recordSuccess(D, 2_000_000)
  assert.deepEqual(
    tracker2.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_100 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker2.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_200 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker2.classify({ peerId: L3, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_300 }).verdict,
    { escalate: false, suppressedBy: 'correlated-failure' },
  )

  tracker2.recordConnectivityOutage(2_002_000, 'connectivity-probe-offline', 2_002_000)

  // Loopback correlation timer must survive the external outage, and remote outage must suppress remote failures.
  assert.deepEqual(
    tracker2.classify({ peerId: L4, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_002_500 }).verdict,
    { escalate: false, suppressedBy: 'correlated-failure' },
  )
  assert.deepEqual(
    tracker2.classify({ peerId: R1, reasonEscalates: true, fault: 'unknown', loopback: false, now: 2_002_600 }).verdict,
    { escalate: false, suppressedBy: 'connectivity-probe-offline' },
  )

  // Suspend quarantine overrides both domains globally.
  assert.equal(tracker2.onHeartbeat(2_003_000), null)
  const wake = 2_003_000 + HEARTBEAT_MS + SUSPEND_JUMP_MS + 1_000
  assert.ok(tracker2.onHeartbeat(wake))
  assert.deepEqual(
    tracker2.classify({ peerId: L4, reasonEscalates: true, fault: 'unknown', loopback: true, now: wake + 100 }).verdict,
    { escalate: false, suppressedBy: 'suspend-detected' },
  )
  assert.deepEqual(
    tracker2.classify({ peerId: R2, reasonEscalates: true, fault: 'unknown', loopback: false, now: wake + 200 }).verdict,
    { escalate: false, suppressedBy: 'suspend-detected' },
  )
})

test('outage longer than CORRELATION_SUPPRESSION_MS re-trips from trailing quarantine marks while remote recovery clears outage-era marks', () => {
  const L1 = '1'.repeat(40)
  const L2 = '2'.repeat(40)
  const L3 = '3'.repeat(40)
  const R1 = '4'.repeat(40)
  const R2 = '5'.repeat(40)
  const R3 = '6'.repeat(40)
  const R4 = '7'.repeat(40)

  // (a) A correlated outage lasting past the 60s quarantine re-trips on the first failure after lapse.
  const trackerA = new PeerAttributionTracker()
  trackerA.recordSuccess(D, 1_000_000)
  assert.deepEqual(fail(trackerA, R1, 1_001_000).verdict, { escalate: true })
  assert.deepEqual(fail(trackerA, R2, 1_001_100).verdict, { escalate: true })
  assert.deepEqual(fail(trackerA, R3, 1_001_200).verdict, { escalate: false, suppressedBy: 'correlated-failure' })

  // Failures land during the quarantine (at +40s, inside the 60s correlation window after lapse).
  assert.deepEqual(fail(trackerA, R1, 1_041_000).verdict, { escalate: false, suppressedBy: 'correlated-failure' })
  assert.deepEqual(fail(trackerA, R2, 1_041_100).verdict, { escalate: false, suppressedBy: 'correlated-failure' })

  // Immediately after the 60s quarantine lapses, R3 re-trips Gate 1b instead of escalating.
  const afterLapse = fail(trackerA, R3, 1_061_300)
  assert.deepEqual(afterLapse.verdict, { escalate: false, suppressedBy: 'correlated-failure' })

  // (b) When a remote external outage recovers via recordSuccess, outage-era remote marks are cleared
  // so a single dead remote peer afterwards escalates, while snapshot reports the active loopback reason.
  const trackerB = new PeerAttributionTracker()
  trackerB.recordSuccess(D, 2_000_000)
  trackerB.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_000 })
  trackerB.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_100 })
  trackerB.classify({ peerId: L3, reasonEscalates: true, fault: 'unknown', loopback: true, now: 2_001_200 })

  trackerB.recordConnectivityOutage(2_002_000, 'connectivity-probe-offline', 2_002_000)
  assert.deepEqual(fail(trackerB, R1, 2_002_100).verdict, { escalate: false, suppressedBy: 'connectivity-probe-offline' })
  assert.deepEqual(fail(trackerB, R2, 2_002_200).verdict, { escalate: false, suppressedBy: 'connectivity-probe-offline' })
  assert.deepEqual(fail(trackerB, R3, 2_002_300).verdict, { escalate: false, suppressedBy: 'connectivity-probe-offline' })

  trackerB.recordSuccess(D, 2_003_000)
  assert.equal(trackerB.snapshot(2_003_100).lastSuppressedBy, 'correlated-failure')
  assert.ok(trackerB.snapshot(2_003_100).suppressedUntil > 2_003_100)
  assert.deepEqual(fail(trackerB, R4, 2_003_200).verdict, { escalate: true })
})

test('isBuyerHealthy scopes suppression and corroboration by network domain while keeping suspend global', () => {
  const L1 = '1'.repeat(40)
  const L2 = '2'.repeat(40)
  const L3 = '3'.repeat(40)
  const tracker = new PeerAttributionTracker()

  // Loopback-only success proves loopback health but not remote or LAN health.
  tracker.recordSuccess(L1, 1_000_000, { external: false, loopback: true })
  assert.equal(tracker.isBuyerHealthy(1_000_100, { loopback: true }), true)
  assert.equal(tracker.isBuyerHealthy(1_000_100, { loopback: false, external: false }), false)
  assert.equal(tracker.isBuyerHealthy(1_000_100, { loopback: false }), false)

  // Remote external outage suppresses remote health and combined diagnostic view, but not loopback health.
  tracker.recordConnectivityOutage(1_000_200, 'network-interface-down', 1_000_200)
  assert.equal(tracker.isBuyerHealthy(1_000_300), false)
  assert.equal(tracker.isBuyerHealthy(1_000_300, { loopback: false }), false)
  assert.equal(tracker.isBuyerHealthy(1_000_300, { loopback: true }), true)

  // Remote recovery + loopback correlation suppresses loopback health while leaving remote health true.
  tracker.recordSuccess(D, 1_000_400, { external: true })
  tracker.classify({ peerId: L1, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_000_500 })
  tracker.classify({ peerId: L2, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_000_600 })
  tracker.classify({ peerId: L3, reasonEscalates: true, fault: 'unknown', loopback: true, now: 1_000_700 })
  assert.equal(tracker.isBuyerHealthy(1_000_800), false)
  assert.equal(tracker.isBuyerHealthy(1_000_800, { loopback: true }), false)
  assert.equal(tracker.isBuyerHealthy(1_000_800, { loopback: false }), true)

  // Suspend quarantine overrides both domains globally.
  assert.equal(tracker.onHeartbeat(1_001_000), null)
  const wake = 1_001_000 + HEARTBEAT_MS + SUSPEND_JUMP_MS + 1_000
  assert.ok(tracker.onHeartbeat(wake))
  assert.equal(tracker.isBuyerHealthy(wake + 100, { loopback: true }), false)
  assert.equal(tracker.isBuyerHealthy(wake + 100, { loopback: false }), false)
})

test('connectivity-probe-offline scopes suppression and rollback to external peers while leaving LAN peers unmasked, whereas network-interface-down suppresses both', () => {
  const LAN_A = '1'.repeat(40)
  const LAN_B = '2'.repeat(40)
  const PUB_A = '3'.repeat(40)
  const PUB_B = '4'.repeat(40)
  const tracker = new PeerAttributionTracker()

  tracker.recordSuccess(LAN_B, 1_000_000, { external: false })
  tracker.recordSuccess(PUB_B, 1_000_000, { external: true })

  // Both LAN_A and PUB_A record transport failures just before a public-only probe reports offline.
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: false, now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker.classify({ peerId: PUB_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: true, now: 1_001_100 }).verdict,
    { escalate: true },
  )

  // Public probe offline rolls back only external peer PUB_A, never LAN_A.
  const outage = tracker.recordConnectivityOutage(1_002_000, 'connectivity-probe-offline', 1_001_000)
  assert.deepEqual(outage.rollbackPeerIds, [PUB_A])

  // During connectivity-probe-offline, two suppressed public failures plus one LAN transport failure
  // must NOT pool into Gate 1b or overwrite connectivity-probe-offline; LAN peers still escalate.
  assert.deepEqual(
    tracker.classify({ peerId: PUB_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: true, now: 1_003_000 }).verdict,
    { escalate: false, suppressedBy: 'connectivity-probe-offline' },
  )
  assert.deepEqual(
    tracker.classify({ peerId: PUB_B, reasonEscalates: true, fault: 'unknown', loopback: false, external: true, now: 1_003_050 }).verdict,
    { escalate: false, suppressedBy: 'connectivity-probe-offline' },
  )
  const lanTransport = tracker.classify({
    peerId: LAN_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: false, now: 1_003_075,
  })
  assert.deepEqual(lanTransport.verdict, { escalate: true })
  assert.deepEqual(lanTransport.rollbackPeerIds, [])
  assert.equal(tracker.snapshot(1_003_080).lastSuppressedBy, 'connectivity-probe-offline')
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'peer', loopback: false, external: false, now: 1_003_100 }).verdict,
    { escalate: true },
  )
  assert.equal(tracker.isBuyerHealthy(1_003_200, { loopback: false, external: true }), false)
  assert.equal(tracker.isBuyerHealthy(1_003_200, { loopback: false, external: false }), true)

  // OS network-interface-down suppresses and rolls back both external and LAN peers.
  const linkDown = tracker.recordConnectivityOutage(1_004_000, 'network-interface-down', 1_001_000)
  assert.deepEqual([...linkDown.rollbackPeerIds].sort(), [LAN_A, PUB_A, PUB_B].sort())
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'peer', loopback: false, external: false, now: 1_004_100 }).verdict,
    { escalate: false, suppressedBy: 'network-interface-down' },
  )
  assert.equal(tracker.isBuyerHealthy(1_004_200, { loopback: false, external: false }), false)
})

test('confirmed seller HTTP errors (fault: peer) escalate in a mixed public/LAN pool without unrelated public reachability proof', () => {
  const LAN_B = '1'.repeat(40)
  const PUB_A = '2'.repeat(40)
  const tracker = new PeerAttributionTracker()

  // Only a LAN seller has answered; no public peer has answered yet.
  tracker.recordSuccess(LAN_B, 1_000_000, { external: false })

  // A public seller returning HTTP 503/408 (fault: 'peer') already proved reachability by replying.
  const verdict = tracker.classify({
    peerId: PUB_A,
    reasonEscalates: true,
    fault: 'peer',
    loopback: false,
    external: true,
    now: 1_001_000,
  }).verdict
  assert.deepEqual(verdict, { escalate: true })

  // A public transport timeout still requires independent public corroboration.
  const transportVerdict = tracker.classify({
    peerId: PUB_A,
    reasonEscalates: true,
    fault: 'unknown',
    loopback: false,
    external: true,
    now: 1_002_000,
  }).verdict
  assert.deepEqual(transportVerdict, { escalate: false, suppressedBy: 'no-corroborating-success' })
})

test('recordProbeSuccess with respondedHost corroborates other hosts without self-corroborating the responding host', () => {
  const A = '1'.repeat(40)
  const B = '2'.repeat(40)
  const tracker = new PeerAttributionTracker()

  tracker.recordProbeSuccess(1_000_000, '203.0.113.20')

  assert.equal(tracker.hasFreshConnectivityProof(A, 1_001_000, '203.0.113.10'), true)
  assert.equal(tracker.hasFreshConnectivityProof(B, 1_001_000, '203.0.113.20'), false)
  assert.equal(tracker.isBuyerHealthy(1_001_000, { loopback: false, external: true, peerHost: '203.0.113.10' }), true)
  assert.equal(tracker.isBuyerHealthy(1_001_000, { loopback: false, external: true, peerHost: '203.0.113.20' }), false)
  assert.deepEqual(
    tracker.classify({ peerId: A, reasonEscalates: true, fault: 'unknown', peerHost: '203.0.113.10', now: 1_001_000 }).verdict,
    { escalate: true },
  )
  assert.deepEqual(
    tracker.classify({ peerId: B, reasonEscalates: true, fault: 'unknown', peerHost: '203.0.113.20', now: 1_001_000 }).verdict,
    { escalate: false, suppressedBy: 'no-corroborating-success' },
  )
})

test('LAN reply clears LAN network-interface-down suppression after link recovery without clearing public suppression, whereas loopback reply clears neither', () => {
  const LAN_A = '1'.repeat(40)
  const LOOP = '2'.repeat(40)
  const PUB_A = '3'.repeat(40)
  const tracker = new PeerAttributionTracker()

  tracker.recordConnectivityOutage(1_000_000, 'network-interface-down', 1_000_000)

  // Loopback reply must NOT clear LAN or public network-interface-down suppression.
  tracker.recordSuccess(LOOP, 1_001_000, { external: false, loopback: true })
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'peer', loopback: false, external: false, now: 1_001_500 }).verdict,
    { escalate: false, suppressedBy: 'network-interface-down' },
  )

  // LAN reply clears LAN link-down suppression so confirmed LAN 503s escalate immediately,
  // while leaving public network-interface-down suppression active until a public peer/probe succeeds.
  tracker.recordSuccess(LAN_A, 1_002_000, { external: false, loopback: false })
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'peer', loopback: false, external: false, now: 1_002_100 }).verdict,
    { escalate: true },
  )
  assert.equal(tracker.isBuyerHealthy(1_002_200, { loopback: false, external: false }), true)
  assert.deepEqual(
    tracker.classify({ peerId: PUB_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: true, now: 1_002_300 }).verdict,
    { escalate: false, suppressedBy: 'network-interface-down' },
  )
})

test('loopback replies do not corroborate LAN transport failures in classify or isBuyerHealthy', () => {
  const LAN_A = '1'.repeat(40)
  const LOOP = '2'.repeat(40)
  const tracker = new PeerAttributionTracker()

  tracker.recordSuccess(LOOP, 1_000_000, { external: false, loopback: true })

  assert.equal(tracker.isBuyerHealthy(1_001_000, { loopback: true, external: false }), true)
  assert.equal(tracker.isBuyerHealthy(1_001_000, { loopback: false, external: false }), false)
  assert.deepEqual(
    tracker.classify({ peerId: LAN_A, reasonEscalates: true, fault: 'unknown', loopback: false, external: false, now: 1_001_000 }).verdict,
    { escalate: false, suppressedBy: 'no-corroborating-success' },
  )
})
