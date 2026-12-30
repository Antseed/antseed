/**
 * The gateway's alerts. Each condition is an incident, kept in the store:
 * alerted once when it opens (and again every `repeatMinutes`, or
 * `verifierRepeatMinutes` for the verifier's, while it stays open, when set), with a recovery alert when it closes after one was sent.
 * Conditions are found by a poll (credits, spend limits, spend tracking, the
 * verifier on this host) and
 * by the request path (a cap refusing a request, the buyer out of credits).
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
import type { AlertDestinationRecord, AlertEventGroup, AlertIncidentRecord, AlertSettingsRecord, ApiKeyRecord, BudgetScope, GatewayStore, WorkspaceRecord } from '../store.js'
import type { AlertTransport } from './channels.js'
import {
  balanceEmptyEvent, balanceLowEvent, balanceOkEvent, fundsUsdc, limitNearEvent, limitReachedEvent,
  spendTrackingDownEvent, spendTrackingOkEvent, testEvent, verifierIssueEvent, verifierRecoveryEvent,
  type AlertEvent, type BalanceFacts, type LimitFacts,
} from './events.js'
import { checkVerifier, verifierSummary, VERIFIER_DEADLINE_RISK, VERIFIER_EPOCH_UNSENT, type VerifierCheck, type VerifierSnapshot } from './verifier.js'

/** What the engine reads about a workspace wallet; USD amounts as the buyer's decimal strings. */
export interface AlertWalletBalance {
  available: string
  wallet: string | null
  stale: boolean
}

export interface GatewayAlertsOptions {
  store: GatewayStore
  transport: AlertTransport
  balance: (buyerIdentity: string) => Promise<AlertWalletBalance | null>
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
const SPEND_TRACKING = 'spend_tracking.down'

/** `limit.<near|reached>:<level>:<id>:<period>:<period start>`: a new period is a new incident. */
export function limitIncident(kind: 'near' | 'reached', level: BudgetLevel, id: string, period: BudgetPeriod, now: number): string {
  return `limit.${kind}:${level}:${id}:${period}:${periodStart(period, now)}`
}

/**
 * One alert or recovery sent for some incidents. Superseded (`current` false,
 * for good) by the next one about any of them or once all of them have closed,
 * so a resend still waiting is dropped.
 */
interface Dispatch {
  keys: string[]
  /** What the next attempt sends. */
  event: AlertEvent
  current: boolean
  /** Destinations whose delivery has not finished, resends included. */
  pending: number
}

/** One incident of one workspace, as a map key. */
function incidentKey(workspaceId: string, incident: string): string {
  return `${workspaceId}\n${incident}`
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
  /** One-time notices this process has sent or taken up again (see `incidentKey`). */
  private readonly _noticesHandled = new Set<string>()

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
    this._noticesHandled.clear()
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
      await this._raise(workspace, [limitIncident('reached', level, scope.id, breach.period, now)], limitReachedEvent(workspace, facts, now))
    })
  }

  /** The buyer refused a request of this key for lack of credits (from the request path). */
  outOfCredits(key: ApiKeyRecord): void {
    void this._safely(async () => {
      const workspace = this._store.getWorkspace(key.workspaceId)
      if (!workspace || key.buyerIdentity !== workspace.buyerIdentity) return
      // Open already: only a reminder can be due, and the balance is read only then.
      const open = this._store.getAlertIncident(workspace.id, BALANCE_EMPTY)
      if (open && !this._reminderDue(workspace.id, open)) return
      const settings = this._store.getAlertSettings(workspace.id)
      // Unread, the alert still goes out: requests are failing either way.
      const facts = await this._balanceFacts(workspace, settings) ?? { ...this._settingsFacts(settings), walletAddress: null, availableUsdc: 0, walletUsdc: null }
      await this._raise(workspace, [BALANCE_EMPTY], balanceEmptyEvent(workspace, facts, this._now()))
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
      if (destinations.length === 0 && !verifierOpen) continue
      const settings = this._store.getAlertSettings(workspace.id)
      const groups = new Set(destinations.flatMap((destination) => destination.events))
      if (groups.has('limits')) await this._safely(() => this._checkLimits(workspace, settings))
      if (groups.has('balance')) await this._safely(() => this._checkBalance(workspace, settings))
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
      await this._safely(() => this._raise(workspace, [SPEND_TRACKING], spendTrackingDownEvent(workspace, state, since, this._now())))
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
        await this._raise(workspace, [incident], limitReachedEvent(workspace, facts, this._now()))
      } else if (settings.limitWarnPercent !== null && row.spent * 100 >= row.limit * settings.limitWarnPercent) {
        const incident = limitIncident('near', row.level, row.id, row.period, now)
        open.add(incident)
        await this._raise(workspace, [incident], limitNearEvent(workspace, facts, settings.limitWarnPercent, this._now()))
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
    // An unread or stale balance changes nothing: an alert says only what the buyer reports now.
    if (!facts) return
    const threshold = settings.lowBalanceUsdc
    // The threshold is about everything the workspace can still spend: credits plus the USDC in its wallet
    // (deposits are capped at the buyer's credit limit, so a large top-up waits there until credits free up).
    const funds = fundsUsdc(facts)
    // Out of credits is over once requests can pay again (one request's hold in the credits) and the funds
    // are above the threshold or, without one, that same hold.
    const emptyOver = facts.availableUsdc >= this._options.emptyRecoveryUsdc && funds >= (threshold ?? this._options.emptyRecoveryUsdc)
    if (emptyOpen && !emptyOver) {
      // Still out: its reminder is due on schedule even with no request refused since; it says all low would.
      await this._raise(workspace, [BALANCE_EMPTY], balanceEmptyEvent(workspace, facts, this._now()))
      return
    }
    if (threshold !== null && funds < threshold) {
      await this._raise(workspace, [BALANCE_LOW], balanceLowEvent(workspace, { ...facts, thresholdUsdc: threshold }, this._now()))
      return
    }
    await this._resolve(workspace, emptyOver ? [BALANCE_LOW, BALANCE_EMPTY] : [BALANCE_LOW], () => balanceOkEvent(workspace, facts, this._now()))
  }

  /** The host no longer has a verifier: whatever was open about it is over, and nothing recovered. */
  private _closeVerifier(workspaceId: string): void {
    for (const { incident } of this._store.listAlertIncidents(workspaceId)) {
      if (incident.startsWith('verifier.')) this._close(workspaceId, incident)
    }
  }

  private async _checkVerifier(workspace: WorkspaceRecord, { issues, superseded, recovered, waiting }: VerifierCheck): Promise<void> {
    // The console opens the workspace the member used last, which may not show the verifier.
    const consoleUrl = this._link(`/alerts?workspace=${encodeURIComponent(workspace.id)}`)
    for (const issue of issues) {
      await this._raise(workspace, issue.incidents, verifierIssueEvent(workspace, issue, consoleUrl, this._now()), {
        // Lost results cannot be recovered, so they are never repeated.
        notice: issue.incidents.find((incident) => incident.startsWith(VERIFIER_EPOCH_UNSENT)),
        refresh: true,
      })
    }
    for (const incident of superseded) this._close(workspace.id, incident)
    for (const { type, incidents, text } of recovered) {
      await this._resolve(workspace, incidents, () => verifierRecoveryEvent(workspace, type, consoleUrl, this._now(), text))
    }
    // Expired-epoch notices and earlier-epoch deadline warnings close quietly once no longer active.
    const open = new Set([...issues.flatMap((issue) => issue.incidents), ...waiting])
    for (const { incident } of this._store.listAlertIncidents(workspace.id)) {
      if ((incident.startsWith(VERIFIER_EPOCH_UNSENT) || incident.startsWith(VERIFIER_DEADLINE_RISK)) && !open.has(incident)) {
        this._close(workspace.id, incident)
      }
    }
  }

  /** The wallet as the buyer reports it now; null when it is unread or stale. */
  private async _balanceFacts(workspace: WorkspaceRecord, settings: AlertSettingsRecord): Promise<BalanceFacts | null> {
    const balance = await this._options.balance(workspace.buyerIdentity).catch(() => null)
    if (!balance || balance.stale) return null
    const available = decimalToUsdc(balance.available)
    if (available === null) return null
    const walletAddress = await this._options.walletAddress(workspace.buyerIdentity).catch(() => null)
    return { ...this._settingsFacts(settings), walletAddress, availableUsdc: available, walletUsdc: decimalToUsdc(balance.wallet) }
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
   * Opens `incidents` and alerts them together when any was not open, or, while they stay open, alerts them again once a
   * reminder is due. `notice` is the incident of a one-time notice, which gets no reminder. Nothing opens without a
   * destination for it, so one added later still hears of a condition that is still there. With `refresh`, a resend still
   * waiting says what `event` does now: one about several confirmations leaves out those settled since.
   */
  private async _raise(
    workspace: WorkspaceRecord,
    incidents: string[],
    event: AlertEvent,
    { notice, refresh = false }: { notice?: string; refresh?: boolean } = {},
  ): Promise<void> {
    const destinations = this._destinations(workspace.id, event.group ?? undefined)
    if (destinations.length === 0) return
    const handled = notice !== undefined && this._noticesHandled.has(incidentKey(workspace.id, notice))
    if (notice !== undefined) this._noticesHandled.add(incidentKey(workspace.id, notice))
    const opened = incidents.filter((incident) => this._store.openAlertIncident(workspace.id, incident))
    if (opened.length === 0) {
      if (notice !== undefined) {
        if (!handled) this._resumeNotice(destinations, event, notice)
        return
      }
      const due = incidents.some((incident) => {
        const open = this._store.getAlertIncident(workspace.id, incident)
        return open !== null && this._reminderDue(workspace.id, open)
      })
      if (!due) {
        const [first] = incidents
        const waiting = refresh && first !== undefined ? this._dispatches.get(incidentKey(workspace.id, first)) : undefined
        // The same event for the receiver, with the attempts it has left.
        if (waiting) waiting.event = { ...event, id: waiting.event.id }
        return
      }
    }
    for (const incident of incidents) this._store.touchAlertIncident(workspace.id, incident, event.id)
    this._dispatch(destinations, event, incidents)
  }

  /**
   * Takes up a one-time notice an earlier gateway process opened: its resends stopped with that process, and no reminder
   * follows. The delivery log tells what is left; each destination gets the attempts it still had, under the logged id.
   */
  private _resumeNotice(destinations: AlertDestinationRecord[], event: AlertEvent, incident: string): void {
    const open = this._store.getAlertIncident(event.workspace.id, incident)
    if (!open) return
    // Never by its text, which a renamed workspace changes. Null when that process ended before it sent anything.
    const id = open.lastEventId ?? event.id
    const tried = new Map<string, { attempts: number; delivered: boolean }>()
    for (const { destinationId, ok } of this._store.alertDeliveriesOf(event.workspace.id, id)) {
      const before = tried.get(destinationId)
      tried.set(destinationId, { attempts: (before?.attempts ?? 0) + 1, delivered: ok || before?.delivered === true })
    }
    const attempts = (id: string) => tried.get(id)?.attempts ?? 0
    // A destination added since then was never due this notice.
    const left = destinations.filter(({ id, createdAt }) => createdAt <= open.openedAt
      && !tried.get(id)?.delivered && attempts(id) <= this._retryDelays.length)
    if (open.lastEventId === null) this._store.touchAlertIncident(event.workspace.id, incident, id)
    this._dispatch(left, { ...event, id }, [incident], attempts)
  }

  /** Whether an open incident is due its reminder. The verifier's have their own setting, which workspace admins cannot change. */
  private _reminderDue(workspaceId: string, { incident, lastSentAt }: AlertIncidentRecord): boolean {
    const settings = this._store.getAlertSettings(workspaceId)
    const repeat = incident.startsWith('verifier.') ? settings.verifierRepeatMinutes : settings.repeatMinutes
    return repeat !== null && lastSentAt !== null && this._now() - lastSentAt >= repeat * 60_000
  }

  /** Closes the incidents; one recovery alert when any of them had been alerted. */
  private async _resolve(workspace: WorkspaceRecord, incidents: string[], build: () => AlertEvent): Promise<void> {
    let alerted = false
    for (const incident of incidents) {
      const closed = this._close(workspace.id, incident)
      if (closed && closed.lastSentAt !== null) alerted = true
    }
    if (!alerted) return
    const event = build()
    this._dispatch(this._destinations(workspace.id, event.group ?? undefined), event, incidents)
  }

  /**
   * Closes an incident; resends of its alerts still waiting are dropped, once every incident they are about is closed. Closing one that is not open
   * changes nothing, so a recovery still being resent is kept through the polls that find it over.
   */
  private _close(workspaceId: string, incident: string): AlertIncidentRecord | null {
    const closed = this._store.closeAlertIncident(workspaceId, incident)
    if (!closed) return null
    const key = incidentKey(workspaceId, incident)
    const previous = this._dispatches.get(key)
    this._dispatches.delete(key)
    if (previous && !previous.keys.some((other) => this._dispatches.get(other) === previous)) previous.current = false
    return closed
  }

  /** Delivers `event` about `incidents` to each destination, after the `attempts` it had; it supersedes what was sent about them before. */
  private _dispatch(destinations: AlertDestinationRecord[], event: AlertEvent, incidents: string[], attempts: (destinationId: string) => number = () => 0): void {
    if (destinations.length === 0) return
    const dispatch: Dispatch = { keys: incidents.map((incident) => incidentKey(event.workspace.id, incident)), event, current: true, pending: destinations.length }
    for (const key of dispatch.keys) {
      const previous = this._dispatches.get(key)
      if (previous) previous.current = false
      this._dispatches.set(key, dispatch)
    }
    for (const destination of destinations) void this._deliverWithRetry(destination.id, dispatch, attempts(destination.id))
  }

  private async _deliverWithRetry(destinationId: string, dispatch: Dispatch, attempt: number): Promise<void> {
    const done = await this._attempt(destinationId, dispatch)
    if (!done && attempt < this._retryDelays.length && !this._stopped) {
      const timer = setTimeout(() => {
        this._retries.delete(timer)
        void this._deliverWithRetry(destinationId, dispatch, attempt + 1)
      }, this._retryDelays[attempt])
      timer.unref?.()
      this._retries.add(timer)
      return
    }
    dispatch.pending -= 1
    if (dispatch.pending > 0) return
    for (const key of dispatch.keys) {
      if (this._dispatches.get(key) === dispatch) this._dispatches.delete(key)
    }
  }

  /** One delivery attempt; true when nothing is left to resend (delivered, superseded, or the destination no longer takes it). */
  private async _attempt(destinationId: string, dispatch: Dispatch): Promise<boolean> {
    if (this._stopped || !dispatch.current) return true
    const { event } = dispatch
    // Read again on every attempt: a destination edited, disabled or deleted since gets the change.
    const destination = this._store.getAlertDestination(destinationId)
    if (!destination || !takes(destination, event.group ?? undefined)) return true
    return (await this._deliver(destination, event)).ok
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
      this._store.markAlertDestination(destination.id, {
        ok: error === null,
        error,
        verifier: event.group === 'verifier',
      })
    } catch (failure) {
      this._log(`gateway alerts: could not log a delivery: ${errorMessage(failure)}`)
    }
    return { ok: error === null, error }
  }

  private _link(path: string): string | null {
    const origin = this._options.consoleUrl?.()
    return origin ? `${origin.replace(/\/+$/, '')}/console${path}` : null
  }

  private async _safely(work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      this._log(`gateway alerts: ${errorMessage(error)}`)
    }
  }
}
