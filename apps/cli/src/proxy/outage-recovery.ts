/**
 * How a seller that was set aside comes back soon after it is up again.
 *
 * A cooldown lasts 30 seconds to 8 minutes, and the failures behind it keep a
 * seller ranked last for longer still, also when it only restarted. So one
 * request at a time may try a cooling seller early (a probe), with a healthy
 * seller behind it, and an answer takes back the failures of the outage.
 *
 * Only a seller that failed quickly is probed: a refused connection or a fast
 * 5xx costs the request next to nothing. One that accepts requests and then
 * hangs would hold a real request until its deadline, so it waits out its
 * cooldown.
 */

/** A probe goes out this long after the failure that set the seller aside, twice as long after each further one... */
export const PROBE_BASE_DELAY_MS = 10_000
/** ...and never later than this. */
export const PROBE_MAX_DELAY_MS = 60_000
/** A failure that took longer than this makes a probe too dear. */
export const PROBE_MAX_FAILURE_MS = 3_000
/** A probe that never reported back stops holding the next one after this long. */
export const PROBE_HOLD_MS = 60_000
/** A seller's outage is forgiven at most this often: one that keeps going down keeps its failures. */
export const FORGIVE_INTERVAL_MS = 15 * 60_000
const MAX_SELLERS = 512

type Outage = {
  /** When the next probe may go out; null while the seller is not to be probed. */
  probeAt: number | null
  /** It was set aside since it last answered. */
  setAside: boolean
  /** Failures counted against each of its models since it last answered. */
  failures: Map<string | null, number>
  forgivenAt: number | null
}

export class OutageRecovery {
  private readonly _outages = new Map<string, Outage>()

  /** A failure set the seller aside (or kept it there): `failureStreak` as its cooldown counts it. */
  setAside(peerId: string, failureStreak: number, tookMs: number, now: number): void {
    const outage = this._outage(peerId)
    outage.setAside = true
    outage.probeAt = tookMs <= PROBE_MAX_FAILURE_MS
      ? now + Math.min(PROBE_MAX_DELAY_MS, PROBE_BASE_DELAY_MS * 2 ** Math.max(0, failureStreak - 3))
      : null
  }

  /** A failure was counted against the health of one of the seller's models. */
  countFailure(peerId: string, serviceId: string | null, weight: number): void {
    const { failures } = this._outage(peerId)
    failures.set(serviceId, (failures.get(serviceId) ?? 0) + weight)
  }

  isProbeDue(peerId: string, now: number): boolean {
    const probeAt = this._outages.get(peerId)?.probeAt
    return probeAt != null && now >= probeAt
  }

  /** A probe goes out: no other one until it fails (`setAside`), or for `PROBE_HOLD_MS`. */
  startProbe(peerId: string, now: number): void {
    this._outage(peerId).probeAt = now + PROBE_HOLD_MS
  }

  /** The seller served an answer. Returns the failures to take back, by model: none unless it had been set aside. */
  answered(peerId: string, now: number): Array<[serviceId: string | null, count: number]> {
    const outage = this._outages.get(peerId)
    if (!outage) return []
    const { setAside, failures, forgivenAt } = outage
    outage.probeAt = null
    outage.setAside = false
    outage.failures = new Map()
    if (!setAside || (forgivenAt !== null && now - forgivenAt < FORGIVE_INTERVAL_MS)) return []
    outage.forgivenAt = now
    return [...failures]
  }

  forget(peerId: string): void {
    this._outages.delete(peerId)
  }

  private _outage(peerId: string): Outage {
    const outage = this._outages.get(peerId) ?? { probeAt: null, setAside: false, failures: new Map(), forgivenAt: null }
    // Set again at the end, so the bound drops the seller that failed longest ago.
    this._outages.delete(peerId)
    this._outages.set(peerId, outage)
    if (this._outages.size > MAX_SELLERS) this._outages.delete(this._outages.keys().next().value!)
    return outage
  }
}
