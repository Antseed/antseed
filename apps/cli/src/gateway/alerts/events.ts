/**
 * The alerts a workspace can receive, and the words and data each one carries.
 * `data` is part of the webhook contract (snake_case, USD as exact decimal
 * strings), so a receiver can act on it: top up the wallet, page someone.
 */
import { randomUUID } from 'node:crypto'
import { formatUsdc, optionalUsdcToDecimalString as usd } from '../money.js'
import type { BudgetLevel, BudgetPeriod } from '../limits.js'
import type { AlertEventGroup } from '../store.js'

export type AlertEventType =
  | 'balance.low'
  | 'balance.empty'
  | 'balance.ok'
  | 'limit.near'
  | 'limit.reached'
  | 'spend_tracking.down'
  | 'spend_tracking.ok'
  | 'test'

export type AlertSeverity = 'info' | 'warning' | 'critical'

export interface AlertEvent {
  /** Unique per alert (resends keep it), so a receiver can drop duplicates. */
  id: string
  type: AlertEventType
  /** Which subscription it goes to; null for a test, which goes only to the destination tested. */
  group: AlertEventGroup | null
  severity: AlertSeverity
  createdAt: number
  workspace: { id: string; name: string }
  title: string
  message: string
  data: Record<string, unknown>
}

type Workspace = { id: string; name: string }

function base(type: AlertEventType, group: AlertEventGroup | null, severity: AlertSeverity, workspace: Workspace, now: number): Omit<AlertEvent, 'title' | 'message' | 'data'> {
  return { id: `evt_${randomUUID()}`, type, group, severity, createdAt: now, workspace: { id: workspace.id, name: workspace.name } }
}

export interface BalanceFacts {
  walletAddress: string | null
  availableUsdc: number | null
  /** USDC in the wallet itself, not yet moved into the credits; null when unread. */
  walletUsdc: number | null
  thresholdUsdc: number | null
  topupTargetUsdc: number | null
  /** What a request needs in the credits to be sure to go through. */
  holdUsdc: number
  consoleUrl: string | null
}

/**
 * What the workspace can still spend: its credits plus the USDC in its wallet,
 * which the buyer moves into the credits as they free up (deposits are capped
 * at the buyer's credit limit, so a large top-up waits in the wallet).
 * Null while either is unread: counted as empty, a top-up would ask for USDC it may already hold.
 */
export function fundsUsdc(facts: Pick<BalanceFacts, 'availableUsdc' | 'walletUsdc'>): number | null {
  return facts.availableUsdc === null || facts.walletUsdc === null ? null : Math.max(0, facts.availableUsdc) + Math.max(0, facts.walletUsdc)
}

/** What a top-up should add: up to the target when one is set, else back over the threshold. */
export function suggestedTopup(facts: Pick<BalanceFacts, 'availableUsdc' | 'walletUsdc' | 'thresholdUsdc' | 'topupTargetUsdc' | 'holdUsdc'>): number | null {
  const goal = facts.topupTargetUsdc ?? facts.thresholdUsdc
  return goal === null || fundsUsdc(facts) === null ? null : shortfallUsdc(facts)
}

/** The relay fee of a sweep, and the least it takes: that fee and the contract's $1 minimum deposit (DepositWatcher reads both). */
const SWEEP_FEE_USDC = 50_000
const MIN_SWEEP_USDC = 1_000_000 + SWEEP_FEE_USDC

/** What brings the funds to the threshold and a request's hold after the sweep's fee, or up to the target, and is enough to be swept; 0 while unread. */
export function shortfallUsdc(facts: Pick<BalanceFacts, 'availableUsdc' | 'walletUsdc' | 'thresholdUsdc' | 'topupTargetUsdc' | 'holdUsdc'>): number {
  const funds = fundsUsdc(facts)
  const floor = Math.max(facts.thresholdUsdc ?? 0, facts.holdUsdc)
  const wallet = Math.max(0, facts.walletUsdc ?? 0)
  if (funds === null) return 0
  const alone = wallet >= MIN_SWEEP_USDC // what is there is swept first, for its own fee; a top-up after it must be enough on its own
  const left = alone ? funds - SWEEP_FEE_USDC : funds
  if (funds >= floor && ((facts.availableUsdc ?? 0) >= facts.holdUsdc || (alone && left >= floor))) return 0 // the first ends the alert as it is
  return Math.max(floor + SWEEP_FEE_USDC - left, (facts.topupTargetUsdc ?? 0) - funds, MIN_SWEEP_USDC - (alone ? 0 : wallet))
}

/** "$X" or, with USDC still in the wallet, "$X ($C in credits, $W in the wallet)". */
function fundsPhrase(facts: BalanceFacts): string {
  const total = formatUsdc(fundsUsdc(facts) ?? Math.max(0, facts.availableUsdc ?? 0))
  if (!facts.walletUsdc || facts.walletUsdc <= 0) return total
  return `${total} (${formatUsdc(Math.max(0, facts.availableUsdc ?? 0))} in credits, ${formatUsdc(facts.walletUsdc)} in the wallet)`
}

function balanceData(facts: BalanceFacts): Record<string, unknown> {
  return {
    wallet_address: facts.walletAddress,
    funds_usd: usd(fundsUsdc(facts)),
    available_usd: usd(facts.availableUsdc),
    wallet_usd: usd(facts.walletUsdc),
    threshold_usd: usd(facts.thresholdUsdc),
    topup_target_usd: usd(facts.topupTargetUsdc),
    suggested_topup_usd: usd(suggestedTopup(facts)),
    ...(facts.consoleUrl ? { console_url: facts.consoleUrl } : {}),
  }
}

/** What to do about low credits: how much to add, where to send it, and USDC already on its way in. */
function topupSentence(facts: BalanceFacts): string {
  const parts: string[] = []
  if (facts.walletUsdc === null) parts.push(`The ${facts.availableUsdc === null ? 'credits and the ' : ''}USDC in the wallet could not be confirmed, so check before you top up.`)
  const topup = suggestedTopup(facts)
  if (topup) {
    const reach = facts.topupTargetUsdc === null || topup !== facts.topupTargetUsdc - (fundsUsdc(facts) ?? 0) ? '' : ` to reach ${formatUsdc(facts.topupTargetUsdc)}`
    parts.push(`Top up ${formatUsdc(Math.ceil(topup / 10_000) * 10_000)}${reach}.`) // whole cents, rounded up: less may not be enough
  }
  if (shortfallUsdc(facts) > 0) parts.push(facts.walletAddress ? `Send USDC on Base to ${facts.walletAddress}, or add funds in the console.` : 'Add funds in the console.')
  else if (facts.walletUsdc !== null) parts.push(`It holds ${fundsPhrase(facts)} now. If requests are still refused, add funds in the console.`)
  if (facts.walletUsdc) parts.push(`${formatUsdc(facts.walletUsdc)} is in the wallet and not yet in the credits.`)
  return parts.map((part) => ` ${part}`).join('')
}

export function balanceLowEvent(workspace: Workspace, facts: BalanceFacts & { thresholdUsdc: number }, now: number): AlertEvent {
  return {
    ...base('balance.low', 'balance', 'warning', workspace, now),
    title: `${workspace.name}: credits are low`,
    message: `${fundsPhrase(facts)} left, below the alert threshold of ${formatUsdc(facts.thresholdUsdc)}.${topupSentence(facts)}`,
    data: balanceData(facts),
  }
}

export function balanceEmptyEvent(workspace: Workspace, facts: BalanceFacts, now: number): AlertEvent {
  return {
    ...base('balance.empty', 'balance', 'critical', workspace, now),
    title: `${workspace.name}: credits ran out`,
    message: `Requests were refused because the workspace wallet had too few credits to pay sellers.${topupSentence(facts)}`,
    data: balanceData(facts),
  }
}

export function balanceOkEvent(workspace: Workspace, facts: BalanceFacts, now: number): AlertEvent {
  return {
    ...base('balance.ok', 'balance', 'info', workspace, now),
    title: `${workspace.name}: credits topped up`,
    message: `${fundsPhrase(facts)} available again.`,
    data: { ...balanceData(facts), suggested_topup_usd: usd(suggestedTopup(facts) && 0) },
  }
}

export interface LimitFacts {
  level: BudgetLevel
  /** The key, member or workspace id. */
  scopeId: string
  scopeLabel: string
  period: BudgetPeriod
  limitUsdc: number
  spentUsdc: number
  resetsAt: number | null
  consoleUrl: string | null
}

const PERIOD_LABEL: Record<BudgetPeriod, string> = { daily: 'daily', weekly: 'weekly', monthly: 'monthly', total: 'lifetime' }
const LEVEL_LABEL: Record<BudgetLevel, string> = { key: 'API key', member: 'Member', workspace: 'Workspace' }

function limitData(facts: LimitFacts): Record<string, unknown> {
  return {
    level: facts.level,
    scope_id: facts.scopeId,
    scope_label: facts.scopeLabel,
    period: facts.period,
    limit_usd: usd(facts.limitUsdc),
    spent_usd: usd(facts.spentUsdc),
    remaining_usd: usd(Math.max(0, facts.limitUsdc - facts.spentUsdc)),
    resets_at: facts.resetsAt === null ? null : new Date(facts.resetsAt).toISOString(),
    ...(facts.consoleUrl ? { console_url: facts.consoleUrl } : {}),
  }
}

function resets(facts: LimitFacts): string {
  return facts.resetsAt === null ? '' : ` It resets ${new Date(facts.resetsAt).toISOString().replace('T', ' ').slice(0, 16)} UTC.`
}

export function limitNearEvent(workspace: Workspace, facts: LimitFacts, percent: number, now: number): AlertEvent {
  const holder = `${LEVEL_LABEL[facts.level]} “${facts.scopeLabel}”`
  return {
    ...base('limit.near', 'limits', 'warning', workspace, now),
    title: `${workspace.name}: ${holder} is near its ${PERIOD_LABEL[facts.period]} spend limit`,
    message: `${holder} has spent ${formatUsdc(facts.spentUsdc)} of its ${PERIOD_LABEL[facts.period]} limit of ${formatUsdc(facts.limitUsdc)} (${percent}% alert).${resets(facts)}`,
    data: { ...limitData(facts), warn_percent: percent },
  }
}

export function limitReachedEvent(workspace: Workspace, facts: LimitFacts, now: number): AlertEvent {
  const holder = `${LEVEL_LABEL[facts.level]} “${facts.scopeLabel}”`
  return {
    ...base('limit.reached', 'limits', 'critical', workspace, now),
    title: `${workspace.name}: ${holder} reached its ${PERIOD_LABEL[facts.period]} spend limit`,
    message: `${holder} has spent ${formatUsdc(facts.spentUsdc)} of its ${PERIOD_LABEL[facts.period]} limit of ${formatUsdc(facts.limitUsdc)}; its requests are refused until the limit is raised or resets.${resets(facts)}`,
    data: limitData(facts),
  }
}

export function spendTrackingDownEvent(workspace: Workspace, state: string, sinceMs: number, now: number): AlertEvent {
  return {
    ...base('spend_tracking.down', 'gateway', 'critical', workspace, now),
    title: `${workspace.name}: spend tracking is down`,
    message: `The gateway cannot read spend from its buyer (${state}), so API keys under a spend limit are refused until it recovers.`,
    data: { state, since: new Date(sinceMs).toISOString() },
  }
}

export function spendTrackingOkEvent(workspace: Workspace, now: number): AlertEvent {
  return {
    ...base('spend_tracking.ok', 'gateway', 'info', workspace, now),
    title: `${workspace.name}: spend tracking recovered`,
    message: 'The gateway reads spend from its buyer again; API keys under a spend limit are served.',
    data: {},
  }
}

export function testEvent(workspace: Workspace, now: number): AlertEvent {
  return {
    ...base('test', null, 'info', workspace, now),
    title: `${workspace.name}: test alert`,
    message: 'Alerts from this Antseed gateway reach this destination.',
    data: {},
  }
}
