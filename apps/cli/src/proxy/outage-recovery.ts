import { SELLER_HEALTH_HALF_LIFE_MS } from '@antseed/node'
import { CORRELATION_WINDOW_MS } from './peer-attribution.js'
import { PEER_HEALTH_COOLDOWN_STREAK } from './peer-health.js'

/**
 * How a seller that was set aside comes back soon after it is up again.
 *
 * A cooldown lasts 30 seconds to 8 minutes, and the failures behind it keep a
 * seller ranked last for longer still, also when it only restarted. So one
 * request at a time may try a cooling seller early (a probe), with a healthy
 * seller behind it, and an answer takes back what is left of the outage's
 * failures of the model that answered. It says nothing about other models.
 *
 * Only a seller that failed quickly is probed: a refused connection or a fast
 * 5xx costs the request next to nothing. One that accepts requests and then
 * hangs would hold a real request until its deadline, and one that breaks its
 * streams would cost the client an answer, so both wait out their cooldowns
 * until they answer again, also when quick failures follow. Hangs and broken
 * streams are no outage either: the failures they earn are never taken back.
 */

/** A probe goes out this long after the failure that set the seller aside, twice as long after each further one... */
export const PROBE_BASE_DELAY_MS = 10_000
/** ...and never later than this. */
export const PROBE_MAX_DELAY_MS = 60_000
/** A failure that took longer than this makes a probe too dear. */
export const PROBE_MAX_FAILURE_MS = 3_000
/** A seller's outage is forgiven at most this often: one that keeps going down keeps its failures. */
export const FORGIVE_INTERVAL_MS = 15 * 60_000
const MAX_SELLERS = 512

/**
 * Why a seller is not probed until it answers: it was reached and answered late or broke a stream (`seller`), or
 * nothing came for long (`connection`), which an outage on the buyer's side explains as well.
 */
export type ProbeBlock = 'seller' | 'connection'

type Outage = {
  /** When the next probe may go out; null while the seller is not to be probed. */
  probeAt: number | null
  /** It failed slowly or broke a stream since it last answered: no probe until it answers, whatever fails next. */
  probeBlocked: ProbeBlock | null
  /** When that first happened. */
  probeBlockedAt: number | null
  /** It was set aside since it last answered. */
  setAside: boolean
  /** Outage failures counted against each of its models since it last answered, fading like those in its health record. */
  failures: Map<string | null, { count: number; at: number }>
  /** The latest failures that a seller and an outage on the buyer's side explain alike. */
  doubtful: Array<{ serviceId: string | null; weight: number; at: number }>
  forgivenAt: number | null
}

function fadedCount(failure: { count: number; at: number } | undefined, now: number): number {
  return failure ? failure.count * 0.5 ** (Math.max(0, now - failure.at) / SELLER_HEALTH_HALF_LIFE_MS) : 0
}

/** Whether a rollback can be about it: failures count toward one outage of the buyer for this long. An older hang is the seller's. */
function isRecent(at: number, now: number): boolean {
  return at <= now && now - at <= CORRELATION_WINDOW_MS
}

export class OutageRecovery {
  private readonly _outages = new Map<string, Outage>()
  /** Sellers with a probe under way, by the claim that holds them. Apart from the schedule: other requests' failures still set that. */
  private readonly _probing = new Map<string, symbol>()

  /**
   * A failure set the seller aside (or kept it there): `failureStreak` as its cooldown counts it, `tookMs` infinite
   * when no other seller could take over.
   */
  setAside(peerId: string, failureStreak: number, tookMs: number, now: number): void {
    const outage = this._outage(peerId)
    outage.setAside = true
    if (tookMs > PROBE_MAX_FAILURE_MS) this.stopProbes(peerId, 'connection', now)
    outage.probeAt = outage.probeBlocked === null
      ? now + Math.min(PROBE_MAX_DELAY_MS, PROBE_BASE_DELAY_MS * 2 ** Math.max(0, failureStreak - PEER_HEALTH_COOLDOWN_STREAK))
      : null
  }

  /** An outage's failure was counted against the health of one of the seller's models. */
  countFailure(peerId: string, serviceId: string | null, weight: number, now: number): void {
    const { failures } = this._outage(peerId)
    failures.set(serviceId, { count: fadedCount(failures.get(serviceId), now) + weight, at: now })
  }

  /** One of the seller's models took long to fail and nothing came: kept, unless the buyer's side soon turns out to be at fault. */
  countDoubtful(peerId: string, serviceId: string | null, weight: number, now: number): void {
    const outage = this._outage(peerId)
    outage.doubtful = [...outage.doubtful.filter(({ at }) => isRecent(at, now)), { serviceId, weight, at: now }]
  }

  isProbeDue(peerId: string, now: number): boolean {
    const probeAt = this._outages.get(peerId)?.probeAt
    return probeAt != null && now >= probeAt && !this._probing.has(peerId)
  }

  /**
   * A probe goes out: no other one until it is over, and then only after the seller next failed quickly (`setAside`).
   * Returns what ends the claim; calling it again does nothing.
   */
  claimProbe(peerId: string): () => void {
    const claim = Symbol(peerId)
    this._probing.set(peerId, claim)
    const outage = this._outages.get(peerId)
    if (outage) outage.probeAt = null
    return () => { if (this._probing.get(peerId) === claim) this._probing.delete(peerId) }
  }

  /** The claimed probe was never sent: the next request may be it, unless something else has set the schedule since. */
  returnProbe(peerId: string, now: number): void {
    const outage = this._outages.get(peerId)
    if (outage?.setAside && outage.probeBlocked === null) outage.probeAt ??= now
  }

  /** The seller failed slowly or broke a stream, set aside or not: no probe until it answers. */
  stopProbes(peerId: string, why: ProbeBlock, now: number): void {
    const outage = this._outage(peerId)
    outage.probeAt = null
    if (outage.probeBlocked !== 'seller') outage.probeBlocked = why
    // The first one counts: a later failure, perhaps in an outage of the buyer, must not make an old hang look recent.
    outage.probeBlockedAt ??= now
  }

  /**
   * The buyer's side was at fault: the seller's next outage may be probed again, and the latest doubtful failures are
   * taken back like an outage's. `keepSellerOnly`: what only the seller can cause still stops the probes, and so does
   * a hang from before the buyer's outage.
   */
  rollBack(peerId: string, keepSellerOnly: boolean, now: number): void {
    const outage = this._outages.get(peerId)
    if (!outage) return
    const { probeBlocked, probeBlockedAt } = outage
    if (!keepSellerOnly || (probeBlocked === 'connection' && probeBlockedAt !== null && isRecent(probeBlockedAt, now))) {
      outage.probeBlocked = null
      outage.probeBlockedAt = null
    }
    for (const { serviceId, weight, at } of outage.doubtful) {
      // Faded since it was counted, as in the health record: no more is taken back than is left there.
      if (isRecent(at, now)) this.countFailure(peerId, serviceId, fadedCount({ count: weight, at }, now), now)
    }
    outage.doubtful = []
  }

  /** How many of a model's failures an answer would take back now: none unless the seller was set aside. */
  forgivable(peerId: string, serviceId: string | null, now: number): number {
    const outage = this._outages.get(peerId)
    if (!outage?.setAside || (outage.forgivenAt !== null && now - outage.forgivenAt < FORGIVE_INTERVAL_MS)) return 0
    return fadedCount(outage.failures.get(serviceId), now)
  }

  /** The seller's health record of a model is gone, and the failures counted here with it. */
  dropFailures(peerId: string, serviceId: string | null): void {
    const outage = this._outages.get(peerId)
    if (!outage) return
    outage.failures.delete(serviceId)
    outage.doubtful = outage.doubtful.filter((failure) => failure.serviceId !== serviceId)
  }

  /** The seller served an answer of a model. Returns how many of that model's failures to take back. */
  answered(peerId: string, serviceId: string | null, now: number): number {
    const outage = this._outages.get(peerId)
    if (!outage) return 0
    const count = this.forgivable(peerId, serviceId, now)
    if (count > 0) outage.forgivenAt = now
    outage.probeAt = null
    outage.probeBlocked = null
    outage.probeBlockedAt = null
    outage.setAside = false
    outage.failures = new Map()
    outage.doubtful = []
    return count
  }

  forget(peerId: string): void {
    this._outages.delete(peerId)
  }

  private _outage(peerId: string): Outage {
    const outage = this._outages.get(peerId) ?? { probeAt: null, probeBlocked: null, probeBlockedAt: null, setAside: false, failures: new Map(), doubtful: [], forgivenAt: null }
    // Set again at the end, so the bound drops the seller that failed longest ago.
    this._outages.delete(peerId)
    this._outages.set(peerId, outage)
    if (this._outages.size > MAX_SELLERS) {
      const oldest = this._outages.keys().next()
      if (!oldest.done) this._outages.delete(oldest.value)
    }
    return outage
  }
}
