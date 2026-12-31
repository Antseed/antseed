/**
 * The alerts a workspace can receive, and the words and data each one carries.
 * `data` is part of the webhook contract (snake_case, USD as exact decimal
 * strings), so a receiver can act on it: top up the wallet, page someone.
 */
import { randomUUID } from 'node:crypto'
import { minTopupBaseUnits } from '../../proxy/deposit-watcher.js'
import { formatUsdc, optionalUsdcToDecimalString as usd, usdcToDecimalString } from '../money.js'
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
  | VerifierIssueType
  | VerifierRecoveryType
  | 'test'

export type VerifierIssueType =
  | 'verifier.stopped'
  | 'verifier.deposit_shortfall'
  | 'verifier.gas_low'
  | 'verifier.gas_out'
  | 'verifier.run_failed'
  | 'verifier.submit_failed'
  | 'verifier.deadline_risk'

export type VerifierRecoveryType =
  | 'verifier.running'
  | 'verifier.deposit_ok'
  | 'verifier.gas_ok'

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

const CENT_USDC = 10_000

export interface BalanceFacts {
  walletAddress: string | null
  /** The credits; null when unread. */
  availableUsdc: number | null
  /** Credits locked in open channels; null when unread. */
  reservedUsdc?: number | null
  /** USDC in the wallet itself, not yet moved into the credits; null when unread. */
  walletUsdc: number | null
  /** The buyer's deposits credit limit; null when unread. */
  creditLimitUsdc?: number | null
  thresholdUsdc: number | null
  topupTargetUsdc: number | null
  /** What a sweep into the credits costs, and what the wallet must hold for one; null when unread. */
  sweepFeeUsdc: number | null
  sweepMinUsdc: number | null
  /** True when the buyer omitted `sweep` (needs an update before reporting sweep terms). */
  sweepUnsupported?: boolean
  consoleUrl: string | null
}

/**
 * What the workspace can still spend: its credits plus the USDC in its wallet,
 * which the buyer moves into the credits as they free up (deposits are capped
 * at the buyer's credit limit, so a large top-up waits in the wallet). Null when
 * either is unread: an unread value is never guessed, nor is a number that needs it.
 */
export function fundsUsdc(facts: Pick<BalanceFacts, 'availableUsdc' | 'walletUsdc'>): number | null {
  if (facts.availableUsdc === null || facts.walletUsdc === null) return null
  return Math.max(0, facts.availableUsdc) + Math.max(0, facts.walletUsdc)
}

/**
 * What a top-up should add: up to the target when one is set, else back over the threshold, plus the sweep's
 * fee and at least its minimum, rounded up to a cent unless rounding would make the watcher defer a fitting
 * sweep (below its top-up floor). Null without a goal or when a value it needs is unread.
 */
export function suggestedTopup(facts: BalanceFacts): number | null {
  const goal = facts.topupTargetUsdc ?? facts.thresholdUsdc
  const funds = fundsUsdc(facts)
  if (goal === null || funds === null) return null
  if (funds >= goal) return 0
  if (facts.sweepFeeUsdc === null || facts.sweepMinUsdc === null) return null
  const wallet = Math.max(0, facts.walletUsdc ?? 0)
  const needed = Math.max(goal - funds + facts.sweepFeeUsdc, facts.sweepMinUsdc - wallet)
  const rounded = Math.ceil(needed / CENT_USDC) * CENT_USDC
  if (facts.creditLimitUsdc != null && facts.reservedUsdc != null) {
    const headroom = facts.creditLimitUsdc - Math.max(0, facts.availableUsdc ?? 0) - Math.max(0, facts.reservedUsdc)
    // Mirrors the deposit watcher's rule: rounding past the limit defers the sweep only below its top-up floor.
    if (headroom < Number(minTopupBaseUnits(BigInt(facts.creditLimitUsdc))) && wallet + needed - facts.sweepFeeUsdc <= headroom && wallet + rounded - facts.sweepFeeUsdc > headroom) return needed
  }
  return rounded
}

/** The amount to add, never rounded: cents as usual, or every digit it needs ("$4.055"). */
function formatTopup(amount: number): string {
  return amount % CENT_USDC === 0 ? formatUsdc(amount) : `$${Number(usdcToDecimalString(amount))}`
}

/** "$X" or, with USDC still in the wallet, "$X ($C in credits, $W in the wallet)"; "$C in credits" with the wallet unread. */
function fundsPhrase(facts: BalanceFacts): string {
  const funds = fundsUsdc(facts)
  if (funds === null) return `${formatUsdc(Math.max(0, facts.availableUsdc ?? 0))} in credits`
  const total = formatUsdc(funds)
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
  const goal = facts.topupTargetUsdc ?? facts.thresholdUsdc
  const topup = suggestedTopup(facts)
  if (topup) {
    const reach = facts.topupTargetUsdc === null ? '' : ` to reach ${formatUsdc(facts.topupTargetUsdc)}`
    const fee = facts.sweepFeeUsdc ? `, including the ${formatUsdc(facts.sweepFeeUsdc)} deposit fee` : ''
    parts.push(`Top up ${formatTopup(topup)}${reach}${fee}.`)
  } else if (topup === null && goal !== null) {
    if (fundsUsdc(facts) === null) {
      parts.push("The balance can't be read right now, so this alert can't say how much to add. You can still add funds.")
    } else if (facts.sweepUnsupported) {
      parts.push('The buyer needs an update before alerts can say how much to add. You can still add funds.')
    } else {
      parts.push("The deposit fee and minimum can't be read right now, so this alert can't say how much to add. You can still add funds.")
    }
  }
  parts.push(facts.walletAddress ? `Send USDC on Base to ${facts.walletAddress}, or add funds in the console.` : 'Add funds in the console.')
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
  const left = fundsUsdc(facts) === null ? '' : ` ${fundsPhrase(facts)} left.`
  return {
    ...base('balance.empty', 'balance', 'critical', workspace, now),
    title: `${workspace.name}: out of credits`,
    message: `Requests are being refused: the workspace wallet has too few credits to pay sellers.${left}${topupSentence(facts)}`,
    data: balanceData(facts),
  }
}

export function balanceOkEvent(workspace: Workspace, facts: BalanceFacts, now: number): AlertEvent {
  return {
    ...base('balance.ok', 'balance', 'info', workspace, now),
    title: `${workspace.name}: credits topped up`,
    message: `${fundsPhrase(facts)} available again.`,
    data: balanceData(facts),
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

/** One thing wrong with the verifier on the gateway's host (`verifier.ts` finds them). */
export interface VerifierIssue {
  type: VerifierIssueType
  incident: string
  severity: 'warning' | 'critical'
  title: string
  message: string
  data: Record<string, unknown>
}

export function verifierIssueEvent(workspace: Workspace, issue: VerifierIssue, consoleUrl: string | null, now: number): AlertEvent {
  return {
    ...base(issue.type, 'verifier', issue.severity, workspace, now),
    title: `${workspace.name}: ${issue.title.charAt(0).toLowerCase()}${issue.title.slice(1)}`,
    message: issue.message,
    data: { ...issue.data, ...(consoleUrl ? { console_url: consoleUrl } : {}) },
  }
}

const VERIFIER_RECOVERY: Record<VerifierRecoveryType, { title: string; message: string }> = {
  'verifier.running': { title: 'verifier is running again', message: 'The verifier on the gateway host is running its ticks again.' },
  'verifier.deposit_ok': { title: 'verifier deposit shortfall is over', message: 'The latest verifier run was not stopped by the buyer’s USDC deposit.' },
  'verifier.gas_ok': { title: 'auditor wallet has enough ETH again', message: 'The auditor wallet has enough ETH on Base to submit results.' },
}

export function verifierRecoveryEvent(workspace: Workspace, type: VerifierRecoveryType, consoleUrl: string | null, now: number): AlertEvent {
  const { title, message } = VERIFIER_RECOVERY[type]
  return {
    ...base(type, 'verifier', 'info', workspace, now),
    title: `${workspace.name}: ${title}`,
    message,
    data: consoleUrl ? { console_url: consoleUrl } : {},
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
