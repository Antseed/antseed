/**
 * The gateway's alerts. Each condition is an incident, kept in the store:
 * alerted once when it opens (and again every `repeatMinutes`, or
 * `verifierRepeatMinutes` for the verifier's, while it stays open, when set),
 * with a recovery alert when it closes after one was sent. Conditions are
 * found by a poll (credits, spend limits, spend tracking, the verifier on this
 * host) and by the request path (a cap refusing a request, the buyer out of
 * credits).
 * A failed delivery is retried a few times, unless its incident has closed,
 * opened again or been alerted again since, or its destination no longer takes
 * it; every attempt is logged.
 */
import { effectiveKeyLimits } from '../accounting.js'
import { errorMessage } from '../errors.js'
import { cappedPeriods, periodResetsAt, periodStart, type BudgetLevel, type BudgetLimits, type BudgetPeriod, type LimitBreach } from '../limits.js'
import { decimalToUsdc } from '../money.js'
import type { VerifierAlertSummary } from '../console-api/types.js'
import type { SpendFeedState } from '../spend-feed.js'
import type { AlertDestinationRecord, AlertEventGroup, AlertIncidentRecord, AlertSettingsRecord, ApiKeyRecord, BudgetScope, GatewayStore, PendingAlertDelivery, WorkspaceRecord } from '../store.js'
import type { AlertTransport } from './channels.js'
import {
  balanceEmptyEvent, balanceLowEvent, balanceOkEvent, fundsUsdc, limitNearEvent, limitReachedEvent,
  spendTrackingDownEvent, spendTrackingOkEvent, suggestedTopup, testEvent, verifierIssueEvent, verifierRecoveryEvent,
  type AlertEvent, type BalanceFacts, type LimitFacts,
} from './events.js'
import { checkVerifier, verifierSummary, VERIFIER_DEADLINE_RISK, VERIFIER_EPOCH_UNSENT, type VerifierCheck, type VerifierSnapshot } from './verifier.js'

/** What the engine reads about a workspace wallet; USD amounts as the buyer's decimal strings. */
export interface AlertWalletBalance {
  address?: string | null
  available: string
  reserved?: string
  wallet: string | null
  creditLimit?: string | null
  sweep?: { fee: string; minimum: string } | null
  stale: boolean
}

export interface GatewayAlertsOptions {
  store: GatewayStore
  transport: AlertTransport
  balance: (buyerIdentity: string, options?: { now?: boolean }) => Promise<AlertWalletBalance | null>
  walletAddress: (buyerIdentity: string) => Promise<string | null>
  spendFeedState: () => SpendFeedState
  /** Whether any key, member or workspace is capped (spend tracking only matters then). */
  anyBudgets?: () => boolean
  /** The console's public origin, for links in alerts; null leaves them out. */
  consoleUrl?: () => string | null
  /** Credits that close an out-of-credits incident in a workspace without a low-balance threshold (one request's hold). */
  emptyRecoveryUsdc: number
  /** Reads the verifier on this host; null without one. */
  verifier?: () => Promise<VerifierSnapshot | null>
  now?: () => number
  log?: (line: string) => void
  /** How often limits and spend tracking are checked. */
  intervalMs?: number
  /** How often each alerting workspace's credits are read. */
  balanceIntervalMs?: number
  /** How long spend tracking may be down before it is alerted (a buyer restart takes a moment). */
  spendTrackingGraceMs?: number
  /** Waits before each resend of a failed delivery. */
  retryDelaysMs?: number[]
}

export const DEFAULT_ALERT_INTERVAL_MS = 60_000
export const DEFAULT_BALANCE_INTERVAL_MS = 2 * 60_000
export const DEFAULT_SPEND_TRACKING_GRACE_MS = 3 * 60_000
export const DEFAULT_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000]

const BALANCE_LOW = 'balance.low'
const BALANCE_EMPTY = 'balance.empty'
/** Kept open while an incident's usable top-up amount is owed (see `_raiseBalance`). */
const BALANCE_OWED = 'balance.empty.owed'
const SPEND_TRACKING = 'spend_tracking.down'

/** `limit.<near|reached>:<level>:<id>:<period>:<period start>`: a new period is a new incident. */
export function limitIncident(kind: 'near' | 'reached', level: BudgetLevel, id: string, period: BudgetPeriod, now: number): string {
  return `limit.${kind}:${level}:${id}:${period}:${periodStart(period, now)}`
}

/**
 * One alert or recovery sent for some incidents. Superseded (`current` false,
 * for good) by the next one about any of them or by the incident closing, so a
 * resend still waiting is dropped.
 */
interface Dispatch {
  keys: string[]
  incidents: string[]
  current: boolean
  /** Destinations whose delivery has not finished, resends included. */
  pending: number
  /** Its pending deliveries were saved, so one that is gone was dropped. */
  saved: boolean
}

/** One incident of one workspace, as a map key. */
function incidentKey(workspaceId: string, incident: string): string {
  return `${workspaceId}\n${incident}`
}

/** Whether a script may pay on this alert. A recovery can carry an amount too, and an alert no address to pay to. */
function asksForMoney(event: AlertEvent): boolean {
  return event.type !== 'balance.ok' && event.data['wallet_address'] !== null && Number(event.data['suggested_topup_usd'] ?? 0) > 0
}

/** Whether a destination is on and subscribed to `group` (to any group when undefined). */
function takes(destination: AlertDestinationRecord, group: AlertEventGroup | undefined): boolean {
  return destination.enabled && (group === undefined ? destination.events.length > 0 : destination.events.includes(group))
}

export class GatewayAlerts {
  private readonly _store: GatewayStore
  private readonly _now: () => number
  private readonly _log: (line: string) => void
  private readonly _retryDelays: number[]
  private _timer: ReturnType<typeof setInterval> | null = null
  private readonly _retries = new Set<ReturnType<typeof setTimeout>>()
  private _ticking: Promise<void> | null = null
  private _stopped = false
  private readonly _lastBalanceRead = new Map<string, number>()
  private _spendTrackingDownSince: number | null = null
  /** The latest dispatch about each incident (see `incidentKey`), kept while its deliveries are pending. */
  private readonly _dispatches = new Map<string, Dispatch>()
  /** Workspaces currently handling an out-of-credits refusal, so concurrent refusals share one read. */
  private readonly _refusalsInFlight = new Set<string>()

  constructor(private readonly _options: GatewayAlertsOptions) {
    this._store = _options.store
    this._now = _options.now ?? Date.now
    this._log = _options.log ?? (() => undefined)
    this._retryDelays = _options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  }

  start(): void {
    if (this._timer) return
    this._stopped = false
    this._timer = setInterval(() => void this.tick(), this._options.intervalMs ?? DEFAULT_ALERT_INTERVAL_MS)
    this._timer.unref?.()
    void this.tick()
  }

  async stop(): Promise<void> {
    this._stopped = true
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    for (const timer of this._retries) clearTimeout(timer)
    this._retries.clear()
    this._dispatches.clear()
    await this._ticking?.catch(() => undefined)
  }

  /** One pass over every workspace; a pass still running is joined rather than doubled. */
  tick(): Promise<void> {
    if (!this._ticking) {
      this._ticking = this._tick().catch((error) => {
        this._log(`gateway alerts: check failed: ${errorMessage(error)}`)
      }).finally(() => { this._ticking = null })
    }
    return this._ticking
  }

  /** A cap refused a request (from the request path): the same incident the poll opens once spend reaches it. */
  limitRefused(key: ApiKeyRecord, breach: LimitBreach): void {
    void this._safely(async () => {
      const workspace = this._store.getWorkspace(key.workspaceId)
      if (!workspace) return
      const level = breach.level ?? 'key'
      const scope = this._scope(level, key, workspace)
      if (!scope) return
      // A cap refused while spend is under it is full of requests in flight, not reached: the poll alerts it when spend gets there.
      if (breach.spentUsdc < breach.limitUsdc) return
      const facts: LimitFacts = {
        level, scopeId: scope.id, scopeLabel: scope.label, period: breach.period,
        limitUsdc: breach.limitUsdc, spentUsdc: breach.spentUsdc, resetsAt: breach.resetsAt, consoleUrl: this._link('/keys'),
      }
      const now = this._now()
      await this._raise(workspace, limitIncident('reached', level, scope.id, breach.period, now), limitReachedEvent(workspace, facts, now))
    })
  }

  /** The buyer refused a request of this key for lack of credits (from the request path). */
  outOfCredits(key: ApiKeyRecord): void {
    void this._safely(async () => {
      const workspace = this._store.getWorkspace(key.workspaceId)
      if (!workspace || key.buyerIdentity !== workspace.buyerIdentity) return
      if (this._refusalsInFlight.has(workspace.id)) return
      // Nobody to tell: no incident would open, and every refusal would read the balance again.
      if (this._destinations(workspace.id, 'balance').length === 0) return
      // Open already: only a reminder can be due, and the balance is read only then.
      const open = this._store.getAlertIncident(workspace.id, BALANCE_EMPTY)
      if (open && !this._reminderDue(workspace.id, open)) return
      this._refusalsInFlight.add(workspace.id)
      try {
        const settings = this._store.getAlertSettings(workspace.id)
        // Unread, the alert still goes out: requests are failing either way.
        const facts = await this._balanceFacts(workspace, settings, true)
        if (this._stopped) return
        await this._raiseBalance(workspace, BALANCE_EMPTY, facts, balanceEmptyEvent(workspace, facts, this._now()))
      } finally {
        this._refusalsInFlight.delete(workspace.id)
      }
    })
  }

  /** Sends a test alert to one destination now (no retries); the delivery is logged like any other. */
  async sendTest(destination: AlertDestinationRecord): Promise<{ ok: boolean; error: string | null }> {
    const workspace = this._store.getWorkspace(destination.workspaceId)
    if (!workspace) return { ok: false, error: 'Workspace not found.' }
    return this._deliver(destination, testEvent(workspace, this._now()))
  }

  /** The verifier on this host for the console, or null without one. */
  async verifierSummary(): Promise<VerifierAlertSummary | null> {
    try {
      const snapshot = await this._options.verifier?.()
      return snapshot ? verifierSummary(snapshot, this._now()) : null
    } catch (error) {
      this._log(`gateway alerts: could not read the verifier: ${errorMessage(error)}`)
      return {
        running: false,
        readError: 'The gateway cannot read the verifier health snapshot. Check file permissions or ANTSEED_VERIFIER_DATA_DIR and gateway logs.',
        lastTickAt: null,
        epoch: null,
        issues: [{
          code: 'verifier.unreadable',
          severity: 'warning',
          title: 'Verifier monitoring unavailable',
          message: 'The gateway cannot read the verifier health snapshot, so verifier alerts are paused. Check file permissions or ANTSEED_VERIFIER_DATA_DIR and gateway logs.',
        }],
      }
    }
  }

  private async _tick(): Promise<void> {
    const workspaces = this._store.listWorkspaces()
    await this._checkSpendTracking(workspaces)
    for (const workspace of workspaces) {
      if (this._stopped) return
      // Host-wide verifier alerts belong only to the default workspace; clear any stale incidents elsewhere.
      if (!workspace.isDefault) this._closeVerifier(workspace.id)
      const destinations = this._destinations(workspace.id)
      // Also without a destination: an open incident that ends meanwhile closes, so the next one alerts again.
      const verifierOpen = workspace.isDefault && this._store.listAlertIncidents(workspace.id).some(({ incident }) => incident.startsWith('verifier.'))
      const settings = this._store.getAlertSettings(workspace.id)
      const groups = new Set(destinations.flatMap((destination) => destination.events))
      if (groups.has('limits')) await this._safely(() => this._checkLimits(workspace, settings))
      if (groups.has('balance')) await this._safely(() => this._checkBalance(workspace, settings))
      await this._safely(async () => this._resume(workspace.id))
      if (workspace.isDefault && (groups.has('verifier') || verifierOpen) && this._options.verifier) {
        const read = this._options.verifier
        await this._safely(async () => {
          const snapshot = await read()
          if (snapshot) await this._checkVerifier(workspace, checkVerifier(snapshot, this._now()))
          else this._closeVerifier(workspace.id)
        })
      }
    }
  }

  private async _checkSpendTracking(workspaces: WorkspaceRecord[]): Promise<void> {
    const state = this._options.spendFeedState()
    const now = this._now()
    if (state === 'reporting') {
      this._spendTrackingDownSince = null
      for (const workspace of workspaces) {
        await this._safely(() => this._resolve(workspace, [SPEND_TRACKING], () => spendTrackingOkEvent(workspace, this._now())))
      }
      return
    }
    this._spendTrackingDownSince ??= now
    if (now - this._spendTrackingDownSince < (this._options.spendTrackingGraceMs ?? DEFAULT_SPEND_TRACKING_GRACE_MS)) return
    if (this._options.anyBudgets && !this._options.anyBudgets()) return
    const since = this._spendTrackingDownSince
    for (const workspace of workspaces) {
      await this._safely(() => this._raise(workspace, SPEND_TRACKING, spendTrackingDownEvent(workspace, state, since, this._now())))
    }
  }

  private async _checkLimits(workspace: WorkspaceRecord, settings: AlertSettingsRecord): Promise<void> {
    const now = this._now()
    const open = new Set<string>()
    const check = (level: BudgetLevel, id: string, label: string, limits: BudgetLimits, scope: BudgetScope) => {
      const periods = cappedPeriods(limits)
      if (periods.length === 0) return []
      const spent = this._store.spendByPeriod(scope, now, periods)
      return periods.map((period) => ({ level, id, label, period, limit: limits[period] ?? 0, spent: spent[period] ?? 0 }))
    }
    const rows = [
      ...check('workspace', workspace.id, workspace.name, workspace.limits, { workspaceId: workspace.id }),
      ...this._store.workspaceMembers(workspace.id).flatMap(({ member }) => check('member', member.id, member.label, member.limits, { memberId: member.id })),
      ...this._store.listKeys({ workspaceId: workspace.id }).filter((key) => key.status === 'active')
        .flatMap((key) => check('key', key.id, key.label, effectiveKeyLimits(key), { keyId: key.id })),
    ]
    for (const row of rows) {
      const facts: LimitFacts = {
        level: row.level, scopeId: row.id, scopeLabel: row.label, period: row.period,
        limitUsdc: row.limit, spentUsdc: row.spent, resetsAt: periodResetsAt(row.period, now), consoleUrl: this._link('/keys'),
      }
      if (row.spent >= row.limit) {
        const incident = limitIncident('reached', row.level, row.id, row.period, now)
        // Reached says everything near would: a near incident of the same period is left out of `open`, so it closes quietly.
        open.add(incident)
        await this._raise(workspace, incident, limitReachedEvent(workspace, facts, this._now()))
      } else if (settings.limitWarnPercent !== null && row.spent * 100 >= row.limit * settings.limitWarnPercent) {
        const incident = limitIncident('near', row.level, row.id, row.period, now)
        open.add(incident)
        await this._raise(workspace, incident, limitNearEvent(workspace, facts, settings.limitWarnPercent, this._now()))
      }
    }
    // A limit incident of a past period, a raised cap or a removed key is over; limits have no recovery alert.
    for (const incident of this._store.listAlertIncidents(workspace.id)) {
      if (incident.incident.startsWith('limit.') && !open.has(incident.incident)) this._close(workspace.id, incident.incident)
    }
  }

  private async _checkBalance(workspace: WorkspaceRecord, settings: AlertSettingsRecord): Promise<void> {
    const emptyOpen = this._store.getAlertIncident(workspace.id, BALANCE_EMPTY) !== null
    const lowOpen = this._store.getAlertIncident(workspace.id, BALANCE_LOW) !== null
    if (settings.lowBalanceUsdc === null && !emptyOpen && !lowOpen) return
    const now = this._now()
    const last = this._lastBalanceRead.get(workspace.id)
    if (last !== undefined && now - last < (this._options.balanceIntervalMs ?? DEFAULT_BALANCE_INTERVAL_MS)) return
    this._lastBalanceRead.set(workspace.id, now)
    const facts = await this._balanceFacts(workspace, settings)
    if (this._stopped) return
    const credits = facts.availableUsdc
    // An alert says only what the buyer reports now: unread or stale credits prove nothing.
    if (credits === null) return
    const threshold = settings.lowBalanceUsdc
    const hold = this._options.emptyRecoveryUsdc
    // The threshold is about everything the workspace can still spend: credits plus the USDC in its wallet
    // (deposits are capped at the buyer's credit limit, so a large top-up waits there until credits free up).
    // With the wallet unread, the funds are at least the credits, and no more is known.
    const walletRead = facts.walletUsdc !== null
    const funds = fundsUsdc(facts) ?? Math.max(0, credits)
    // Out of credits is over once requests can pay again (one request's hold in the credits) and the funds
    // are above the threshold or, without one, that same hold. Null: not known until the wallet is read.
    const emptyOver = credits >= hold && funds >= (threshold ?? hold) ? true : walletRead || credits < hold ? false : null
    const low = threshold === null || funds >= threshold ? false : walletRead ? true : null
    // Looked up again: a refused request can have opened it during the read.
    if (this._store.getAlertIncident(workspace.id, BALANCE_EMPTY) && emptyOver !== true) {
      // Still out: its reminder is due on schedule even with no request refused since; it says all low would.
      // Not known: a due reminder waits, still due, for a reading that proves it.
      if (emptyOver === false) await this._raiseBalance(workspace, BALANCE_EMPTY, facts, balanceEmptyEvent(workspace, facts, this._now()), true)
      return
    }
    if (low === null) return
    if (low && threshold !== null) {
      await this._raiseBalance(workspace, BALANCE_LOW, facts, balanceLowEvent(workspace, { ...facts, thresholdUsdc: threshold }, this._now()), true)
      return
    }
    await this._resolve(workspace, emptyOver ? [BALANCE_LOW, BALANCE_OWED, BALANCE_EMPTY] : [BALANCE_LOW, BALANCE_OWED], () => balanceOkEvent(workspace, facts, this._now()))
  }

  /** The host no longer has a verifier: whatever was open about it is over, and nothing recovered. */
  private _closeVerifier(workspaceId: string): void {
    for (const { incident } of this._store.listAlertIncidents(workspaceId)) {
      if (incident.startsWith('verifier.')) this._close(workspaceId, incident)
    }
  }

  private async _checkVerifier(workspace: WorkspaceRecord, { issues, recovered, closed }: VerifierCheck): Promise<void> {
    const consoleUrl = this._link('/alerts')
    for (const issue of issues) await this._raise(workspace, issue.incident, verifierIssueEvent(workspace, issue, consoleUrl, this._now()))
    for (const incident of closed) this._close(workspace.id, incident)
    for (const { type, incidents } of recovered) {
      await this._resolve(workspace, incidents, () => verifierRecoveryEvent(workspace, type, consoleUrl, this._now()))
    }
    // Lost results of an expired epoch and deadline warnings close once they are no longer issues.
    const open = new Set(issues.map(({ incident }) => incident))
    for (const { incident } of this._store.listAlertIncidents(workspace.id)) {
      if ((incident.startsWith(VERIFIER_EPOCH_UNSENT) || incident.startsWith(VERIFIER_DEADLINE_RISK)) && !open.has(incident)) {
        this._close(workspace.id, incident)
      }
    }
  }

  /**
   * The wallet as the buyer reports it now, each value null when unread or stale. The address comes with
   * the balance; without one it is looked up, for a refused request or readable credits.
   */
  private async _balanceFacts(workspace: WorkspaceRecord, settings: AlertSettingsRecord, refused = false): Promise<BalanceFacts> {
    const balance = await this._options.balance(workspace.buyerIdentity, { now: true }).catch(() => null)
    const fresh = balance && !balance.stale ? balance : null
    const availableUsdc = decimalToUsdc(fresh?.available ?? null)
    const walletAddress = fresh?.address
      || (availableUsdc !== null || refused ? await this._options.walletAddress(workspace.buyerIdentity).catch(() => null) : null)
    return {
      ...this._settingsFacts(settings), walletAddress, availableUsdc,
      reservedUsdc: decimalToUsdc(fresh?.reserved ?? null),
      walletUsdc: decimalToUsdc(fresh?.wallet ?? null),
      creditLimitUsdc: decimalToUsdc(fresh?.creditLimit ?? null),
      sweepFeeUsdc: decimalToUsdc(fresh?.sweep?.fee ?? null),
      sweepMinUsdc: decimalToUsdc(fresh?.sweep?.minimum ?? null),
      sweepUnsupported: fresh !== null && fresh.sweep === undefined,
    }
  }

  private _settingsFacts(settings: AlertSettingsRecord): Pick<BalanceFacts, 'thresholdUsdc' | 'topupTargetUsdc' | 'consoleUrl'> {
    return { thresholdUsdc: settings.lowBalanceUsdc, topupTargetUsdc: settings.topupTargetUsdc, consoleUrl: this._link('/wallet') }
  }

  private _scope(level: BudgetLevel, key: ApiKeyRecord, workspace: WorkspaceRecord): { id: string; label: string } | null {
    if (level === 'key') return { id: key.id, label: key.label }
    if (level === 'workspace') return { id: workspace.id, label: workspace.name }
    const member = key.ownerMemberId ? this._store.getMember(key.ownerMemberId) : null
    return member ? { id: member.id, label: member.label } : null
  }

  private _destinations(workspaceId: string, group?: AlertEventGroup): AlertDestinationRecord[] {
    return this._store.listAlertDestinations(workspaceId).filter((destination) => takes(destination, group))
  }

  /**
   * Opens `incident` and alerts it, or, while it stays open, alerts it again
   * once `repeatMinutes` have passed, or at once with `now`. Nothing opens without
   * a destination for it, so one added later still hears of a condition that is
   * still there. `onSent` commits with it. True when it was sent.
   */
  private async _raise(workspace: WorkspaceRecord, incident: string, event: AlertEvent, now = false, onSent?: () => void): Promise<boolean> {
    const destinations = this._destinations(workspace.id, event.group ?? undefined)
    if (destinations.length === 0) return false
    const open = this._store.getAlertIncident(workspace.id, incident)
    if (open && !now && !this._reminderDue(workspace.id, open)) return false
    const saved = this._store.transaction(() => {
      this._store.openAlertIncident(workspace.id, incident)
      this._store.touchAlertIncident(workspace.id, incident)
      onSent?.()
      return this._keepPending(destinations, event, [incident])
    })
    this._dispatch(destinations, event, [incident], saved)
    return true
  }

  /**
   * Raises a credits alert. One that opens without an amount a top-up can use leaves `BALANCE_OWED`
   * open, until an alert with one goes out: at the first regular check (`check`) that has something to add.
   */
  private async _raiseBalance(workspace: WorkspaceRecord, incident: string, facts: BalanceFacts, event: AlertEvent, check = false): Promise<void> {
    const topup = suggestedTopup(facts)
    const usable = topup === 0 || (topup !== null && facts.walletAddress !== null)
    const noGoal = facts.topupTargetUsdc === null && facts.thresholdUsdc === null && fundsUsdc(facts) !== null
    const opening = this._store.getAlertIncident(workspace.id, incident) === null
    const payable = check && usable && topup > 0
    const owed = payable && this._store.getAlertIncident(workspace.id, BALANCE_OWED) !== null
    const sent = await this._raise(workspace, incident, event, owed, () => {
      if (usable || noGoal) this._store.closeAlertIncident(workspace.id, BALANCE_OWED)
      else if (opening) this._store.openAlertIncident(workspace.id, BALANCE_OWED)
    })
    if (!sent && payable) this._resume(workspace.id, { incident, event })
  }

  /** Keeps a credits alert until it is delivered, also across a restart; it replaces what was kept about `incidents`. True when saved. */
  private _keepPending(destinations: AlertDestinationRecord[], event: AlertEvent, incidents: string[]): boolean {
    if (event.group !== 'balance') return false
    return this._bookkeep(() => {
      this._store.dropPendingAlerts(event.workspace.id, incidents)
      this._store.savePendingAlertDeliveries(event, incidents, destinations.map(({ id }) => id))
    })
  }

  /**
   * Sends again what a restart interrupted, under the same event ID. Money may have arrived since the first
   * try, so an alert that asks for some waits, also without a restart, for `current`: the one a regular
   * check would send about its incident now.
   */
  private _resume(workspaceId: string, current?: { incident: string; event: AlertEvent }): void {
    if (this._stopped) return
    const interrupted = new Map<string, PendingAlertDelivery[]>()
    for (const row of this._store.listPendingAlertDeliveries(workspaceId)) {
      // Being delivered by this process.
      if (row.incidents.some((incident) => this._dispatches.has(incidentKey(workspaceId, incident)))) continue
      if (current ? !row.incidents.includes(current.incident) : asksForMoney(row.event)) continue
      interrupted.set(row.event.id, [...interrupted.get(row.event.id) ?? [], row])
    }
    for (const [id, rows] of interrupted) {
      const first = rows[0]
      if (!first) continue
      this._dispatch(rows.map(({ destinationId, attempts }) => ({ id: destinationId, attempts })), current ? { ...current.event, id } : first.event, first.incidents, true)
    }
  }

  /**
   * Whether an open incident is due its reminder. The verifier's have their own setting, which workspace admins cannot
   * change; lost results cannot be recovered, so they get none.
   */
  private _reminderDue(workspaceId: string, { incident, lastSentAt }: AlertIncidentRecord): boolean {
    if (incident.startsWith(VERIFIER_EPOCH_UNSENT)) return false
    const settings = this._store.getAlertSettings(workspaceId)
    const repeat = incident.startsWith('verifier.') ? settings.verifierRepeatMinutes : settings.repeatMinutes
    return repeat !== null && lastSentAt !== null && this._now() - lastSentAt >= repeat * 60_000
  }

  /** Closes the incidents; one recovery alert when any of them had been alerted. */
  private async _resolve(workspace: WorkspaceRecord, incidents: string[], build: () => AlertEvent): Promise<void> {
    const recovery = this._store.transaction(() => {
      let alerted = false
      for (const incident of incidents) {
        const closed = this._close(workspace.id, incident)
        if (closed && closed.lastSentAt !== null) alerted = true
      }
      if (!alerted) return null
      const event = build()
      const destinations = this._destinations(workspace.id, event.group ?? undefined)
      const saved = this._keepPending(destinations, event, incidents)
      return { event, destinations, saved }
    })
    if (recovery) this._dispatch(recovery.destinations, recovery.event, incidents, recovery.saved)
  }

  /**
   * Closes an incident; resends of its alerts still waiting are dropped. Closing one that is not open
   * changes nothing, so a recovery still being resent is kept through the polls that find it over.
   */
  private _close(workspaceId: string, incident: string): AlertIncidentRecord | null {
    const closed = this._store.closeAlertIncident(workspaceId, incident)
    if (!closed) return null
    const key = incidentKey(workspaceId, incident)
    const previous = this._dispatches.get(key)
    if (previous) previous.current = false
    this._dispatches.delete(key)
    return closed
  }

  /** Delivers `event` about `incidents` to each destination; it supersedes what was sent about them before. */
  private _dispatch(destinations: Array<{ id: string; attempts?: number }>, event: AlertEvent, incidents: string[], saved: boolean): void {
    if (destinations.length === 0) return
    const dispatch: Dispatch = { keys: incidents.map((incident) => incidentKey(event.workspace.id, incident)), incidents, current: true, pending: destinations.length, saved }
    for (const key of dispatch.keys) {
      const previous = this._dispatches.get(key)
      if (previous) previous.current = false
      this._dispatches.set(key, dispatch)
    }
    for (const { id, attempts } of destinations) void this._deliverWithRetry(id, event, dispatch, attempts ?? 0)
  }

  private async _deliverWithRetry(destinationId: string, event: AlertEvent, dispatch: Dispatch, attempt: number): Promise<void> {
    const done = await this._attempt(destinationId, event, dispatch)
    const retry = !done && attempt < this._retryDelays.length
    if (event.group === 'balance') {
      this._bookkeep(() => retry
        ? this._store.countPendingAlertAttempt(event.id, destinationId)
        : this._store.deletePendingAlertDelivery(event.id, destinationId))
    }
    if (retry && !this._stopped) {
      const timer = setTimeout(() => {
        this._retries.delete(timer)
        const dropped = event.group === 'balance' && dispatch.saved && !this._hasPending(event.id, destinationId)
        if (!dispatch.current || (!asksForMoney(event) && !dropped)) return void this._deliverWithRetry(destinationId, event, dispatch, attempt + 1)
        // The amount is old by now: a check with a fresh balance sends it again (see `_resume`), from what is saved.
        if (!dispatch.saved) this._bookkeep(() => this._store.savePendingAlertDeliveries(event, dispatch.incidents, this._destinations(event.workspace.id, 'balance').map(({ id }) => id).filter((id) => id === destinationId)))
        this._finish(dispatch)
        if (!asksForMoney(event) || dispatch.pending > 0) return
        this._lastBalanceRead.delete(event.workspace.id)
        void this.tick()
      }, this._retryDelays[attempt])
      timer.unref?.()
      this._retries.add(timer)
      return
    }
    this._finish(dispatch)
  }

  /** Whether a saved credits-alert delivery is still pending; true on read error so a resend is not lost. */
  private _hasPending(eventId: string, destinationId: string): boolean {
    try {
      return this._store.hasPendingAlertDelivery(eventId, destinationId)
    } catch (error) {
      this._log(`gateway alerts: could not check pending delivery: ${errorMessage(error)}`)
      return true
    }
  }

  /** One of the dispatch's deliveries is over, or handed to a check. */
  private _finish(dispatch: Dispatch): void {
    dispatch.pending -= 1
    if (dispatch.pending > 0) return
    for (const key of dispatch.keys) {
      if (this._dispatches.get(key) === dispatch) this._dispatches.delete(key)
    }
  }

  /** One delivery attempt; true when nothing is left to resend (delivered, superseded, or the destination no longer takes it). */
  private async _attempt(destinationId: string, event: AlertEvent, dispatch: Dispatch): Promise<boolean> {
    if (!dispatch.current) return true
    if (this._stopped) return false
    // Read again on every attempt: a destination edited, disabled or deleted since gets the change.
    const destination = this._store.getAlertDestination(destinationId)
    if (!destination || !takes(destination, event.group ?? undefined)) return true
    return (await this._deliver(destination, event)).ok
  }

  /** Keeping track of pending deliveries never stops an alert. False when it failed. */
  private _bookkeep(work: () => void): boolean {
    try {
      work()
      return true
    } catch (error) {
      this._log(`gateway alerts: could not update pending deliveries: ${errorMessage(error)}`)
      return false
    }
  }

  private async _deliver(destination: AlertDestinationRecord, event: AlertEvent): Promise<{ ok: boolean; error: string | null }> {
    let error: string | null = null
    try {
      await this._options.transport.send(destination, event)
    } catch (failure) {
      error = errorMessage(failure)
      this._log(`gateway alerts: ${event.type} to ${destination.kind} ${destination.id} failed: ${error}`)
    }
    try {
      this._store.recordAlertDelivery({
        workspaceId: destination.workspaceId, destinationId: destination.id, eventId: event.id,
        eventType: event.type, summary: event.title, ok: error === null, error,
      })
      // Someone who may not see the verifier's alerts can see this status once the destination no longer takes them.
      if (event.group !== 'verifier' || this._store.getAlertDestination(destination.id)?.events.includes('verifier')) {
        this._store.markAlertDestination(destination.id, { ok: error === null, error })
      }
    } catch (failure) {
      this._log(`gateway alerts: could not log a delivery: ${errorMessage(failure)}`)
    }
    return { ok: error === null, error }
  }

  private _link(path: string): string | null {
    const origin = this._options.consoleUrl?.()
    return origin ? `${origin.replace(/\/+$/, '')}/console${path}` : null
  }

  private async _safely(work: () => Promise<unknown>): Promise<void> {
    try {
      await work()
    } catch (error) {
      this._log(`gateway alerts: ${errorMessage(error)}`)
    }
  }
}
