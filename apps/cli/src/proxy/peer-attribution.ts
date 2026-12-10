import { isIP } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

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

/** A success on another peer older than this no longer vouches for the buyer. */
export const CORROBORATION_WINDOW_MS = 10 * 60_000
/** Distinct peers that must fail together before we blame ourselves instead. */
export const CORRELATED_DISTINCT_PEERS = 3
/** How close together those failures must land to count as one outage. */
export const CORRELATION_WINDOW_MS = 60_000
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

/** Recent success or probe proof fresh enough to skip an active connectivity probe. */
export const FRESH_PROOF_OF_LIFE_MS = 10_000
/** Upper bound on a single DHT/P2P reachability probe. */
export const CONNECTIVITY_PROBE_TIMEOUT_MS = 2_000
/** Minimum interval between active connectivity probes. */
export const CONNECTIVITY_PROBE_MIN_INTERVAL_MS = 5_000

/**
 * True when `host` refers to the local machine (`127.*`, `::1`, `localhost`).
 * Loopback peers are exempt from the OS external-interface check so local tests
 * and offline loopback setups keep normal attribution gates.
 */
export function isLoopbackHost(host?: string): boolean {
  if (!host) return false
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === 'localhost') return true
  if (isIP(normalized) === 4) return normalized.startsWith('127.')
  if (isIP(normalized) === 6) {
    if (normalized === '::1') return true
    if (/^(?:0{1,4}:){7}0{0,3}1$/.test(normalized)) return true
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice('::ffff:'.length)
      return isIP(mapped) === 4 && mapped.startsWith('127.')
    }
  }
  return false
}

/**
 * True when the OS reports at least one non-internal, non-link-local IP
 * address. Zero-latency local signal that Wi-Fi or Ethernet is down.
 */
export function hasExternalNetworkInterface(
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  let table: NodeJS.Dict<NetworkInterfaceInfo[]>
  try {
    table = interfaces ?? networkInterfaces()
  } catch {
    return true
  }
  for (const entries of Object.values(table)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.internal) continue
      const addr = entry.address?.trim().toLowerCase()
      if (!addr) continue
      if (addr === '0.0.0.0' || addr.startsWith('127.') || addr.startsWith('169.254.')) continue
      if (addr === '::' || addr === '::1' || /^fe[89ab][0-9a-f]:/.test(addr)) continue
      return true
    }
  }
  return false
}

export type ExternalOutageReason =
  | 'network-interface-down'
  | 'connectivity-probe-offline'

export type AttributionSuppressionReason =
  | 'no-corroborating-success'
  | 'correlated-failure'
  | 'suspend-detected'
  | ExternalOutageReason
  | 'buyer-fault'
  | 'non-escalating-reason'

export function isExternalOutageReason(
  reason: AttributionSuppressionReason | null | undefined,
): reason is ExternalOutageReason {
  return reason === 'network-interface-down' || reason === 'connectivity-probe-offline'
}

export type AttributionVerdict =
  | { escalate: true }
  | { escalate: false; suppressedBy: AttributionSuppressionReason }

export type AttributionInput = {
  peerId: string
  /** False for reasons that are informational only, e.g. 429 or a buyer fault. */
  reasonEscalates: boolean
  /** Fault attribution derived from the thrown error, when it is known. */
  fault?: 'buyer' | 'peer' | 'unknown'
  /** True when the OS reports no external network interface. */
  networkOffline?: boolean
  /** True when the peer is on a loopback host (exempt from OS link-down and external outage suppression/rollback). */
  loopback?: boolean
  /** True when the peer's host is externally routable (public IP or hostname). Defaults to `!loopback`. */
  external?: boolean
  now: number
}

type FailureMark = { peerId: string; at: number; transport: boolean; loopback: boolean; external: boolean }

export type AttributionSnapshot = {
  lastAnySuccessAt: number
  /** 0 when not currently suppressing. */
  suppressedUntil: number
  lastSuppressedBy: AttributionSuppressionReason | null
}

/** Bound on remembered per-peer successes; only the freshest ones matter. */
const MAX_TRACKED_SUCCESS_PEERS = 512

/**
 * Tracks the buyer-health evidence needed to attribute failures. Deliberately
 * holds no peer-health state of its own: it answers "may this failure count
 * against the peer?" and hands back the set of peers whose recent failures the
 * caller should roll back when it turns out the buyer was the problem.
 */
type SuccessMark = { at: number; external: boolean }

type SuppressionRecord<Reason extends AttributionSuppressionReason> = {
  until: number
  reason: Reason
}

export class PeerAttributionTracker {
  private _lastAnySuccessAt = 0
  private _lastProbeSuccessAt = 0
  private readonly _lastSuccessByPeer = new Map<string, SuccessMark>()
  private _recentFailures: FailureMark[] = []
  private _suspendSuppression: SuppressionRecord<'suspend-detected'> | null = null
  private _remoteSuppression: SuppressionRecord<ExternalOutageReason | 'correlated-failure'> | null = null
  private _lanSuppression: SuppressionRecord<'correlated-failure'> | null = null
  private _loopbackSuppression: SuppressionRecord<'correlated-failure'> | null = null
  private _lastSuppressedBy: AttributionSuppressionReason | null = null
  private _lastHeartbeatAt: number | null = null

  /**
   * Record proof of reachability. Any peer response establishes that the buyer
   * can reach that peer over P2P. A public response (`external: true`) also
   * supplies external connectivity evidence; it does not independently
   * establish DHT, RPC, or wallet health. Non-external responses vouch for
   * other non-external peers without clearing external-outage suppression or
   * proving external connectivity.
   */
  recordSuccess(
    peerId: string,
    now: number,
    { external = true }: { external?: boolean } = {},
  ): void {
    // Re-insert so map order stays least-recently-successful first.
    this._lastSuccessByPeer.delete(peerId)
    this._lastSuccessByPeer.set(peerId, { at: now, external })
    while (this._lastSuccessByPeer.size > MAX_TRACKED_SUCCESS_PEERS) {
      const oldest = this._lastSuccessByPeer.keys().next()
      if (oldest.done) break
      this._lastSuccessByPeer.delete(oldest.value)
    }
    this._recordConnectivitySuccess(now, external)
  }

  /**
   * Record proof of buyer connectivity from an active P2P/DHT reachability probe.
   * Vouches for Gate 1a and clears any prior connectivity-outage suppression.
   */
  recordProbeSuccess(now: number): void {
    this._lastProbeSuccessAt = now
    this._recordConnectivitySuccess(now, true)
  }

  /**
   * Whether another peer or an active reachability probe proved the buyer is
   * online recently enough to skip probing again.
   */
  hasFreshConnectivityProof(failedPeerId: string, now: number): boolean {
    return this._hasConnectivityProof(failedPeerId, now, FRESH_PROOF_OF_LIFE_MS, false)
  }

  /**
   * Suppress transport-failure escalation after an OS link-down or offline
   * public probe signal, and return peers with recent transport failures to
   * roll back along with the cutoff timestamp used to select them.
   * Non-transport marks (e.g. HTTP 5xx where a seller answered) and loopback
   * marks are preserved across external outages; public-probe outages also
   * preserve LAN marks.
   */
  recordConnectivityOutage(
    now: number,
    reason: ExternalOutageReason,
    outageStartedAt = now,
  ): { rollbackPeerIds: string[]; rollbackFrom: number } {
    const untrustedFrom = Math.min(outageStartedAt, now) - ROLLBACK_LOOKBACK_MS
    if (this._suspendSuppression && now < this._suspendSuppression.until) {
      return { rollbackPeerIds: [], rollbackFrom: untrustedFrom }
    }
    this._remoteSuppression = { until: now + CORRELATION_SUPPRESSION_MS, reason }
    this._lastSuppressedBy = reason

    const rollbackSet = new Set<string>()
    const kept: FailureMark[] = []
    for (const mark of this._recentFailures) {
      const inOutageScope = reason === 'connectivity-probe-offline' ? mark.external : !mark.loopback
      if (mark.transport && inOutageScope && mark.at >= untrustedFrom && mark.at <= now) {
        rollbackSet.add(mark.peerId)
      } else {
        kept.push(mark)
      }
    }
    this._recentFailures = kept
    return { rollbackPeerIds: [...rollbackSet], rollbackFrom: untrustedFrom }
  }

  /**
   * Decide whether a failure may escalate, and register it toward correlation
   * detection. Returns the peers to roll back (and the cutoff timestamp) when
   * this failure is the one that reveals a buyer-side outage.
   */
  classify(input: AttributionInput): {
    verdict: AttributionVerdict
    rollbackPeerIds: string[]
    rollbackFrom?: number
  } {
    const {
      peerId,
      reasonEscalates,
      fault,
      networkOffline = false,
      loopback = false,
      external = !loopback,
      now,
    } = input

    if (fault === 'buyer') {
      return { verdict: { escalate: false, suppressedBy: 'buyer-fault' }, rollbackPeerIds: [] }
    }
    if (!reasonEscalates) {
      return { verdict: { escalate: false, suppressedBy: 'non-escalating-reason' }, rollbackPeerIds: [] }
    }
    if (networkOffline) {
      return {
        verdict: { escalate: false, suppressedBy: 'network-interface-down' },
        rollbackPeerIds: [],
      }
    }

    const transport = fault !== 'peer'
    this._pruneFailures(now)
    this._recentFailures.push({ peerId, at: now, transport, loopback, external })

    // Gate 1c: the machine slept. Nothing recorded around the wake-up is
    // trustworthy, including failures that landed just before we noticed.
    if (this._suspendSuppression && now < this._suspendSuppression.until) {
      return {
        verdict: { escalate: false, suppressedBy: this._suspendSuppression.reason },
        rollbackPeerIds: [],
      }
    }

    // Active domain-scoped quarantine: loopback, LAN, and public external
    // domains keep independent correlation timers, and public-only probe
    // outages apply only to external peers while OS link-down covers all
    // non-loopback peers.
    const domainSuppression = this._activeDomainSuppression(now, loopback, external)
    if (domainSuppression) {
      return {
        verdict: { escalate: false, suppressedBy: domainSuppression.reason },
        rollbackPeerIds: [],
      }
    }

    // Gate 1b: several distinct peers failing at once in the same network domain
    // means the common factor is us. Only transport failures count here — an
    // HTTP 5xx/408 (`fault: 'peer'`) arrived over the network, so the buyer was
    // reachable and must not be rolled back. Loopback, LAN, and external
    // failures are tracked separately so one domain never rolls back or
    // suppresses another.
    if (transport) {
      const distinctTransportPeers = new Set<string>()
      for (const mark of this._recentFailures) {
        if (mark.transport && mark.loopback === loopback && mark.external === external) {
          distinctTransportPeers.add(mark.peerId)
        }
      }
      if (distinctTransportPeers.size >= CORRELATED_DISTINCT_PEERS) {
        const record: SuppressionRecord<'correlated-failure'> = {
          until: now + CORRELATION_SUPPRESSION_MS,
          reason: 'correlated-failure',
        }
        if (loopback) {
          this._loopbackSuppression = record
        } else if (external) {
          this._remoteSuppression = record
        } else {
          this._lanSuppression = record
        }
        this._lastSuppressedBy = 'correlated-failure'
        return {
          verdict: { escalate: false, suppressedBy: 'correlated-failure' },
          rollbackPeerIds: [...distinctTransportPeers],
          rollbackFrom: now - CORRELATION_WINDOW_MS,
        }
      }
    }

    // Gate 1a: without a recent success on some *other* peer — or a fresh
    // online reachability probe — we have no proof the buyer is healthy, so we
    // cannot fairly blame this peer yet.
    if (!this._hasConnectivityProof(peerId, now, CORROBORATION_WINDOW_MS, loopback || !external)) {
      return {
        verdict: { escalate: false, suppressedBy: 'no-corroborating-success' },
        rollbackPeerIds: [],
      }
    }

    return { verdict: { escalate: true }, rollbackPeerIds: [] }
  }

  /**
   * Heartbeat tick. A wall-clock gap far larger than the cadence means the
   * process was suspended; every pending timeout and keepalive fires at once on
   * wake, so quarantine and roll back the resulting storm.
   *
   * Returns the peers to roll back, or null when nothing unusual happened.
   */
  onHeartbeat(now: number): { rollbackPeerIds: string[] } | null {
    const previous = this._lastHeartbeatAt
    this._lastHeartbeatAt = now
    if (previous === null) return null

    const elapsed = now - previous
    if (elapsed <= HEARTBEAT_MS + SUSPEND_JUMP_MS) return null

    this._suspendSuppression = { until: now + SUSPEND_QUARANTINE_MS, reason: 'suspend-detected' }
    this._lastSuppressedBy = 'suspend-detected'

    // Everything recorded since the last trustworthy tick is suspect: the
    // suspend itself is what killed those requests, not the peers.
    const untrustedFrom = previous - ROLLBACK_LOOKBACK_MS
    const rollbackPeerIds = [
      ...new Set(
        this._recentFailures
          .filter((f) => f.at >= untrustedFrom)
          .map((f) => f.peerId),
      ),
    ]
    this._recentFailures = []
    return { rollbackPeerIds }
  }

  snapshot(now: number): AttributionSnapshot {
    const active = this._activeSuppression(now)
    return {
      lastAnySuccessAt: this._lastAnySuccessAt,
      suppressedUntil: active ? active.until : 0,
      lastSuppressedBy: active ? active.reason : this._lastSuppressedBy,
    }
  }

  /**
   * Whether the buyer currently has evidence it is healthy.
   * When domain options are supplied, checks global suspend plus that domain's
   * suppression and connectivity evidence; when omitted (diagnostics), requires
   * no suppression active in either domain.
   */
  isBuyerHealthy(now: number, options?: { loopback?: boolean; external?: boolean }): boolean {
    if (options?.loopback === undefined && options?.external === undefined) {
      return this._activeSuppression(now) === null
        && this._lastAnySuccessAt > 0
        && now - this._lastAnySuccessAt <= CORROBORATION_WINDOW_MS
    }
    if (this._suspendSuppression && now < this._suspendSuppression.until) {
      return false
    }
    const loopback = options.loopback ?? false
    const external = options.external ?? !loopback
    if (this._activeDomainSuppression(now, loopback, external)) {
      return false
    }
    return this._hasConnectivityProof(null, now, CORROBORATION_WINDOW_MS, loopback || !external)
  }

  private _activeDomainSuppression(
    now: number,
    loopback: boolean,
    external: boolean,
  ): SuppressionRecord<AttributionSuppressionReason> | null {
    if (loopback) {
      return this._loopbackSuppression && now < this._loopbackSuppression.until
        ? this._loopbackSuppression
        : null
    }
    if (external) {
      return this._remoteSuppression && now < this._remoteSuppression.until
        ? this._remoteSuppression
        : null
    }
    if (
      this._remoteSuppression
      && now < this._remoteSuppression.until
      && this._remoteSuppression.reason === 'network-interface-down'
    ) {
      return this._remoteSuppression
    }
    return this._lanSuppression && now < this._lanSuppression.until
      ? this._lanSuppression
      : null
  }

  private _activeSuppression(now: number): SuppressionRecord<AttributionSuppressionReason> | null {
    let active: SuppressionRecord<AttributionSuppressionReason> | null = null
    for (const record of [
      this._suspendSuppression,
      this._remoteSuppression,
      this._lanSuppression,
      this._loopbackSuppression,
    ]) {
      if (record && now < record.until && (!active || record.until > active.until)) {
        active = record
      }
    }
    return active
  }

  private _recordConnectivitySuccess(now: number, clearsExternalOutage: boolean): void {
    if (now > this._lastAnySuccessAt) this._lastAnySuccessAt = now
    if (
      clearsExternalOutage
      && this._remoteSuppression
      && isExternalOutageReason(this._remoteSuppression.reason)
    ) {
      const publicOnly = this._remoteSuppression.reason === 'connectivity-probe-offline'
      this._remoteSuppression = null
      this._recentFailures = this._recentFailures.filter(
        (m) => !(m.transport && (publicOnly ? m.external : !m.loopback)),
      )
    }
  }

  private _hasConnectivityProof(
    failedPeerId: string | null,
    now: number,
    maxAgeMs: number,
    allowNonExternal: boolean,
  ): boolean {
    if (
      this._lastProbeSuccessAt > 0
      && this._lastProbeSuccessAt <= now
      && now - this._lastProbeSuccessAt <= maxAgeMs
    ) {
      return true
    }
    for (const [peerId, mark] of this._lastSuccessByPeer) {
      if (failedPeerId !== null && peerId === failedPeerId) continue
      if (!allowNonExternal && !mark.external) continue
      if (mark.at <= now && now - mark.at <= maxAgeMs) return true
    }
    return false
  }

  private _pruneFailures(now: number): void {
    // A backwards clock jump would otherwise strand marks in the buffer.
    this._recentFailures = this._recentFailures.filter(
      (f) => f.at <= now && now - f.at <= CORRELATION_WINDOW_MS,
    )
  }
}
