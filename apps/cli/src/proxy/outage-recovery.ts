import { SELLER_HEALTH_HALF_LIFE_MS } from '@antseed/node'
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
 * streams would cost the client an answer, so both wait out their cooldown.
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

type Outage = {
  /** When the next probe may go out; null while the seller is not to be probed. */
  probeAt: number | null
  /** It was set aside since it last answered. */
  setAside: boolean
  /** Failures counted against each of its models since it last answered, fading like those in its health record. */
  failures: Map<string | null, { count: number; at: number }>
  forgivenAt: number | null
}

function fadedCount(failure: { count: number; at: number } | undefined, now: number): number {
  return failure ? failure.count * 0.5 ** (Math.max(0, now - failure.at) / SELLER_HEALTH_HALF_LIFE_MS) : 0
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
    outage.probeAt = tookMs <= PROBE_MAX_FAILURE_MS
      ? now + Math.min(PROBE_MAX_DELAY_MS, PROBE_BASE_DELAY_MS * 2 ** Math.max(0, failureStreak - PEER_HEALTH_COOLDOWN_STREAK))
      : null
  }

  /** A failure was counted against the health of one of the seller's models. */
  countFailure(peerId: string, serviceId: string | null, weight: number, now: number): void {
    const { failures } = this._outage(peerId)
    failures.set(serviceId, { count: fadedCount(failures.get(serviceId), now) + weight, at: now })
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
    this.stopProbes(peerId)
    return () => { if (this._probing.get(peerId) === claim) this._probing.delete(peerId) }
  }

  /** A stream broke: no probe until the seller next fails quickly (`setAside`). */
  stopProbes(peerId: string): void {
    const outage = this._outages.get(peerId)
    if (outage) outage.probeAt = null
  }

  /** How many of a model's failures an answer would take back now: none unless the seller was set aside. */
  forgivable(peerId: string, serviceId: string | null, now: number): number {
    const outage = this._outages.get(peerId)
    if (!outage?.setAside || (outage.forgivenAt !== null && now - outage.forgivenAt < FORGIVE_INTERVAL_MS)) return 0
    return fadedCount(outage.failures.get(serviceId), now)
  }

  /** The seller's health record of a model is gone, and the failures counted here with it. */
  dropFailures(peerId: string, serviceId: string | null): void {
    this._outages.get(peerId)?.failures.delete(serviceId)
  }

  /** The seller served an answer of a model. Returns how many of that model's failures to take back. */
  answered(peerId: string, serviceId: string | null, now: number): number {
    const outage = this._outages.get(peerId)
    if (!outage) return 0
    const count = this.forgivable(peerId, serviceId, now)
    if (count > 0) outage.forgivenAt = now
    outage.probeAt = null
    outage.setAside = false
    outage.failures = new Map()
    return count
  }

  forget(peerId: string): void {
    this._outages.delete(peerId)
  }

  private _outage(peerId: string): Outage {
    const outage = this._outages.get(peerId) ?? { probeAt: null, setAside: false, failures: new Map(), forgivenAt: null }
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
