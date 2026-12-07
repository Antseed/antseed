/**
 * Deciding whether a failed request is the *peer's* fault.
 *
 * The dispatch path funnels nearly every error into a single catch, where a
 * dead seller is indistinguishable from a dropped wifi connection, a suspended
 * laptop, an unreachable chain RPC, or one of our own state-machine bugs. If we
 * cooled a peer down on every failure, closing the laptop lid would exile the
 * entire peer set — and the cooldown is persisted, so it would survive the
 * restart too.
 *
 * So attribution is evidence-based and fails safe: a failure escalates a peer's
 * cooldown only when we have positive evidence that the buyer itself is
 * healthy. Three independent gates provide that evidence, and each one alone is
 * enough to stop a buyer-side outage from mass-penalizing innocent peers.
 */

import { PEER_HEALTH_COOLDOWN_THRESHOLD, PEER_HEALTH_WINDOW_MS } from './peer-health.js'

/** A success on another peer older than this no longer vouches for the buyer. */
export const CORROBORATION_WINDOW_MS = 10 * 60_000
/** Distinct peers that must fail together before we blame ourselves instead. */
export const CORRELATED_DISTINCT_PEERS = 3
/** How close together those failures must land to count as one outage. */
export const CORRELATION_WINDOW_MS = 60_000
/**
 * A peer that has failed in this many stretches, each ended by another peer's
 * answer, with no answer of its own since, is failing on its own: such peers
 * do not make an outage by themselves. Three is what a cooldown takes. The
 * stretch of the failure being classified is not counted.
 */
export const ESTABLISHED_FAILURE_STRETCHES = PEER_HEALTH_COOLDOWN_THRESHOLD
/**
 * How long a peer's count of failing stretches lasts after its last failure:
 * as long as peer health keeps its failure streak.
 */
export const FAILURE_STRETCH_MEMORY_MS = PEER_HEALTH_WINDOW_MS
/** How long we keep suppressing after concluding the buyer is the problem. */
export const CORRELATION_SUPPRESSION_MS = 60_000
/** Heartbeat cadence used to notice the wall clock jumping forward. */
export const HEARTBEAT_MS = 10_000
/** Extra slack past the heartbeat before a gap reads as suspend, not lag. */
export const SUSPEND_JUMP_MS = 30_000
/** Quarantine after a detected suspend, covering the wake-up failure storm. */
export const SUSPEND_QUARANTINE_MS = 60_000
/**
 * Slack applied before the last good heartbeat when rolling back a suspend. The
 * failures that matter are the ones recorded during the untrusted gap, plus any
 * that landed just as the machine was going down.
 */
export const ROLLBACK_LOOKBACK_MS = 15_000

export type AttributionSuppressionReason =
  | 'no-corroborating-success'
  | 'correlated-failure'
  | 'suspend-detected'
  | 'buyer-fault'
  | 'non-escalating-reason'

export type AttributionVerdict =
  | { escalate: true }
  | { escalate: false; suppressedBy: AttributionSuppressionReason }

export type AttributionInput<Undo = unknown> = {
  peerId: string
  /** False for reasons that are informational only, e.g. 429 or a buyer fault. */
  reasonEscalates: boolean
  /** Fault attribution derived from the thrown error, when it is known. */
  fault?: 'buyer' | 'peer' | 'unknown'
  now: number
  /**
   * The caller's value for undoing this failure (its peer health from just
   * before it). Kept on the mark and handed back on a rollback, never read.
   */
  undo?: Undo
}

export type RecordSuccessOptions = {
  /**
   * The answer comes together with the peer's own failure (a cooling peer's
   * 5xx). It still vouches for the buyer against other peers' failures
   * (gate 1a), but it does not move the outage correlation cutoff (gate 1b).
   */
  withOwnFailure?: boolean
}

export type AttributionResult<Undo = unknown> = {
  verdict: AttributionVerdict
  /**
   * Only when this failure reveals a buyer-side outage: each peer to roll
   * back, with its `undo` from its first failure since the last answer.
   * `undefined` means it had none, or was reset since (`forgetUndo`), so it
   * goes back to zero.
   */
  rollbackByPeer?: ReadonlyMap<string, Undo | undefined>
}

/**
 * `seq` orders failures and answers that share a millisecond.
 * `completedStretches` is the peer's count when the failure was recorded.
 */
type FailureMark<Undo> = { peerId: string; at: number; seq: number; completedStretches: number; undo: Undo | undefined }
/**
 * A peer's latest failure, and the stretches of its failing that another
 * peer's answer has ended (the stretch of that failure is not counted).
 */
type FailureStretches = { at: number; seq: number; completed: number }
/**
 * What gate 1b makes of the failures since the last answer: an outage rolls
 * back and suppresses every peer in `firstSince`; `protect` rolls back the
 * one peer in it and suppresses nothing.
 */
type OutageSuspects<Undo> = { kind: 'outage' | 'protect'; firstSince: Map<string, FailureMark<Undo>> }

export type AttributionSnapshot = {
  lastAnySuccessAt: number
  /** 0 when not currently suppressing. */
  suppressedUntil: number
  lastSuppressedBy: AttributionSuppressionReason | null
}

/** Bound on remembered per-peer stamps; only the freshest ones matter. */
const MAX_TRACKED_SUCCESS_PEERS = 512

/**
 * Tracks the buyer-health evidence needed to attribute failures. Deliberately
 * holds no peer-health state of its own: it answers "may this failure count
 * against the peer?" and hands back the set of peers whose recent failures the
 * caller should roll back when it turns out the buyer was the problem. It
 * carries the caller's undo value for each failure without reading it.
 */
export class PeerAttributionTracker<Undo = unknown> {
  private _lastAnySuccessAt = 0
  /** Every recorded response: proof the buyer could reach the peer. Read by gate 1a. */
  private readonly _lastReachableAtByPeer = new Map<string, number>()
  /**
   * Each peer's latest failure and its count of failing stretches, kept apart
   * from the outage buffer, which forgets failures after a minute. A suspend
   * clears it; `forgetUndo` leaves it, since a reset by the caller is no
   * answer from the peer.
   */
  private readonly _failureStretchesByPeer = new Map<string, FailureStretches>()
  private _recentFailures: FailureMark<Undo>[] = []
  private _seq = 0
  /**
   * `seq` of the latest answer recorded without its own failure: the outage
   * correlation cutoff (gate 1b), and the end of failure stretches.
   */
  private _lastRecordedAnswerSeq = 0
  /** The time of the latest answer or failure recorded, to notice the clock moving backwards. */
  private _lastEventAt = 0
  private _suppressedUntil = 0
  private _lastSuppressedBy: AttributionSuppressionReason | null = null
  private _lastHeartbeatAt: number | null = null

  /**
   * Record a response from a peer. Every response the caller records, error
   * statuses included, is proof the buyer could reach the peer (gate 1a). Only
   * one recorded without `withOwnFailure` moves the outage correlation
   * cutoff (gate 1b).
   *
   * Either kind of answer clears the caller's streak for the peer. One
   * without its own failure also ends the peer's failing, so its failure
   * marks and its count of failing stretches go. One with its own failure
   * keeps them, since the peer is still failing, but drops their undo values
   * (`forgetUndo`).
   */
  recordSuccess(peerId: string, now: number, options: RecordSuccessOptions = {}): void {
    this._noteTime(now)
    remember(this._lastReachableAtByPeer, peerId, now)
    if (options.withOwnFailure) {
      this.forgetUndo(peerId)
    } else {
      this._lastRecordedAnswerSeq = ++this._seq
      this._recentFailures = this._recentFailures.filter((f) => f.peerId !== peerId)
      this._failureStretchesByPeer.delete(peerId)
    }
    if (now > this._lastAnySuccessAt) this._lastAnySuccessAt = now
  }

  /**
   * The caller has reset the peer's health outside a failure. The undo values
   * of its failure marks describe health from before that reset, so they are
   * dropped: a later rollback takes the peer to zero, where the reset left it.
   */
  forgetUndo(peerId: string): void {
    for (const mark of this._recentFailures) {
      if (mark.peerId === peerId) mark.undo = undefined
    }
  }

  /**
   * Decide whether a failure may escalate, and register it toward correlation
   * detection. Returns the peers to roll back when this failure is the one that
   * reveals a buyer-side outage.
   */
  classify(input: AttributionInput<Undo>): AttributionResult<Undo> {
    const { peerId, reasonEscalates, fault, now } = input
    this._noteTime(now)

    if (fault === 'buyer') {
      return { verdict: { escalate: false, suppressedBy: 'buyer-fault' } }
    }
    if (!reasonEscalates) {
      return { verdict: { escalate: false, suppressedBy: 'non-escalating-reason' } }
    }

    this._pruneFailures(now)
    const seq = ++this._seq
    // Every failure counts here, suppressed and rolled-back ones included: a
    // rollback cannot tell an outage from dead sellers tried in turn, and the
    // count is what tells them apart on the next requests.
    const completedStretches = this._countFailureStretches(peerId, now, seq)
    this._recentFailures.push({ peerId, at: now, seq, completedStretches, undo: input.undo })

    // Gate 1c: the machine slept. Nothing recorded around the wake-up is
    // trustworthy, including failures that landed just before we noticed.
    if (now < this._suppressedUntil && this._lastSuppressedBy === 'suspend-detected') {
      return { verdict: { escalate: false, suppressedBy: 'suspend-detected' } }
    }

    // Gate 1b: several distinct peers failing at once means the common factor
    // is us. Trip suppression and undo what this outage already recorded.
    // Failures from before the last answer count for less: a peer that failed
    // while the buyer could demonstrably reach sellers failed on its own.
    const suspects = this._outageSuspects()
    if (suspects?.kind === 'outage') {
      this._suppressedUntil = now + CORRELATION_SUPPRESSION_MS
      this._lastSuppressedBy = 'correlated-failure'
      return {
        verdict: { escalate: false, suppressedBy: 'correlated-failure' },
        rollbackByPeer: this._rebaseUndoForOutage(suspects.firstSince),
      }
    }
    // Two peers already failing and one that was not: the outage may be real,
    // but only that one is protected. Its failures since the answer are not
    // counted; the others, and any suppression, are left as they are.
    const protectedRollback = suspects ? this._rebaseUndoForOutage(suspects.firstSince) : undefined
    const result = (verdict: AttributionVerdict): AttributionResult<Undo> =>
      protectedRollback ? { verdict, rollbackByPeer: protectedRollback } : { verdict }
    if (suspects?.firstSince.has(peerId)) {
      return result({ escalate: false, suppressedBy: 'correlated-failure' })
    }
    if (now < this._suppressedUntil) {
      return result({ escalate: false, suppressedBy: this._lastSuppressedBy ?? 'correlated-failure' })
    }

    // Gate 1a: without a recent success on some *other* peer we have no proof
    // the buyer is healthy, so we cannot fairly blame this one. A buyer that
    // only ever talks to one peer never escalates it — correct, since there is
    // nothing to fail over to anyway.
    if (!this._hasCorroboratingSuccess(peerId, now)) {
      return result({ escalate: false, suppressedBy: 'no-corroborating-success' })
    }

    return result({ escalate: true })
  }

  /**
   * Heartbeat tick. A wall-clock gap far larger than the cadence means the
   * process was suspended; every pending timeout and keepalive fires at once on
   * wake, so quarantine and roll back the resulting storm.
   *
   * Returns the peers to roll back, each to zero (possibly none), or null when
   * nothing unusual happened.
   */
  onHeartbeat(now: number): ReadonlyMap<string, undefined> | null {
    const previous = this._lastHeartbeatAt
    this._lastHeartbeatAt = now
    if (previous === null) return null

    const elapsed = now - previous
    if (elapsed <= HEARTBEAT_MS + SUSPEND_JUMP_MS) return null

    this._suppressedUntil = now + SUSPEND_QUARANTINE_MS
    this._lastSuppressedBy = 'suspend-detected'

    // Everything recorded since the last trustworthy tick is suspect: the
    // suspend itself is what killed those requests, not the peers.
    const untrustedFrom = previous - ROLLBACK_LOOKBACK_MS
    const rollback = new Map<string, undefined>()
    for (const mark of this._recentFailures) {
      if (mark.at >= untrustedFrom) rollback.set(mark.peerId, undefined)
    }
    this._failureStretchesByPeer.clear()
    this._recentFailures = []
    return rollback
  }

  snapshot(now: number): AttributionSnapshot {
    return {
      lastAnySuccessAt: this._lastAnySuccessAt,
      suppressedUntil: now < this._suppressedUntil ? this._suppressedUntil : 0,
      lastSuppressedBy: this._lastSuppressedBy,
    }
  }

  /** Whether the buyer currently has evidence it is healthy at all. */
  isBuyerHealthy(now: number): boolean {
    return now >= this._suppressedUntil
      && this._lastAnySuccessAt > 0
      && now - this._lastAnySuccessAt <= CORROBORATION_WINDOW_MS
  }

  private _hasCorroboratingSuccess(failedPeerId: string, now: number): boolean {
    for (const [peerId, at] of this._lastReachableAtByPeer) {
      if (peerId === failedPeerId) continue
      if (now - at <= CORROBORATION_WINDOW_MS && at <= now) return true
    }
    return false
  }

  /**
   * When the failures in the correlation window look like a buyer-side outage,
   * the peers to roll back, each with its first failure since the last answer;
   * else null. T is the latest answer recorded, ordered by event, so an answer
   * and failures in the same millisecond keep the order they came in; a clock
   * that moves backwards drops the failure marks (`_noteTime`), so every mark
   * left was recorded in order with T. A peer is failing since T when it
   * has a failure after T. It was already failing when, at its first failure
   * since T, it had failed in `ESTABLISHED_FAILURE_STRETCHES` stretches ended
   * by another peer's answer, as when the same dead sellers are tried in turn
   * on every request; the stretch of the current failures is not counted, so
   * an outage cannot make a peer look as if it was already failing. It is an
   * outage when at least three peers are failing since T and at least two of
   * them were not already failing: a failure before T on one or two of the
   * peers does not hide an outage, and a peer that answers between its
   * failures starts its count again, so it cannot make dead sellers look like
   * an outage on each of its failures. Every peer failing since T is rolled
   * back to where it stood before its first failure since T that is still in
   * the window, so a failure from before T is kept. When exactly one of them
   * was not already failing, that one alone is returned to protect: the
   * others' failures are their own, but nothing shows that this one's are.
   */
  private _outageSuspects(): OutageSuspects<Undo> | null {
    if (this._recentFailures.length < CORRELATED_DISTINCT_PEERS) return null
    const firstSince = new Map<string, FailureMark<Undo>>()
    for (const mark of this._recentFailures) {
      if (mark.seq > this._lastRecordedAnswerSeq && !firstSince.has(mark.peerId)) firstSince.set(mark.peerId, mark)
    }
    if (firstSince.size < CORRELATED_DISTINCT_PEERS) return null
    const notAlreadyFailing = new Map<string, FailureMark<Undo>>()
    for (const [peerId, first] of firstSince) {
      if (first.completedStretches < ESTABLISHED_FAILURE_STRETCHES) notAlreadyFailing.set(peerId, first)
    }
    if (notAlreadyFailing.size >= CORRELATED_DISTINCT_PEERS - 1) return { kind: 'outage', firstSince }
    if (notAlreadyFailing.size === 1) return { kind: 'protect', firstSince: notAlreadyFailing }
    return null
  }

  /**
   * A clock that moved backwards can hide the answers recorded after the new
   * time, so failures from before them could be taken for one outage with the
   * failures that follow. Drop the failure marks, the outage correlation
   * evidence, when that happens.
   */
  private _noteTime(now: number): void {
    if (now < this._lastEventAt) this._recentFailures = []
    this._lastEventAt = now
  }

  /**
   * Record a failure in the peer's count of failing stretches and return the
   * stretches completed before it. A stretch is completed when another peer
   * answered after the peer's previous failure. The count starts again when
   * the previous failure is older than `FAILURE_STRETCH_MEMORY_MS`.
   */
  private _countFailureStretches(peerId: string, now: number, seq: number): number {
    const previous = this._failureStretchesByPeer.get(peerId)
    const live = previous !== undefined && previous.at <= now && now - previous.at <= FAILURE_STRETCH_MEMORY_MS
    const answeredSince = live && this._lastRecordedAnswerSeq > previous.seq
    const completed = live ? previous.completed + (answeredSince ? 1 : 0) : 0
    remember(this._failureStretchesByPeer, peerId, { at: now, seq, completed })
    return completed
  }

  /**
   * The rollback for an outage: each peer goes back to its first mark's value.
   * Its later marks, recorded over health this rollback undoes, take that
   * value too, so a later trip, once the first mark has left the window, does
   * not restore what this one removed.
   */
  private _rebaseUndoForOutage(outage: ReadonlyMap<string, FailureMark<Undo>>): ReadonlyMap<string, Undo | undefined> {
    for (const mark of this._recentFailures) {
      const first = outage.get(mark.peerId)
      if (first && mark.seq > first.seq) mark.undo = first.undo
    }
    return new Map([...outage].map(([peerId, first]) => [peerId, first.undo]))
  }

  private _pruneFailures(now: number): void {
    // A backwards clock jump would otherwise strand marks in the buffer.
    this._recentFailures = this._recentFailures.filter(
      (f) => f.at <= now && now - f.at <= CORRELATION_WINDOW_MS,
    )
  }
}

/** Set a peer's latest stamp, keeping the map least-recently-stamped first and bounded. */
function remember<V>(stamps: Map<string, V>, peerId: string, stamp: V): void {
  stamps.delete(peerId)
  stamps.set(peerId, stamp)
  while (stamps.size > MAX_TRACKED_SUCCESS_PEERS) {
    const oldest = stamps.keys().next()
    if (oldest.done) break
    stamps.delete(oldest.value)
  }
}
