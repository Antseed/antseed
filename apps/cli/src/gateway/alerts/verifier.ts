/**
 * The verifier on the gateway's host, as the gateway's alerts and console see it. Everything comes from
 * the snapshot the verifier writes (`verifier/health.ts`) and whether its process is alive: the gateway
 * makes no chain reads for it. A host where `antseed verifier watch` never ran has none.
 */
import { formatEther } from 'ethers'
import { readJsonIfExists } from '../../verifier/atomic-files.js'
import {
  isWatchTickActive, LOW_GAS_WEI, readVerifierHealthFile, verifierEvidenceDir, verifierWatchLockPath,
  type VerifierHealthV1, type WatchHealth,
} from '../../verifier/health-snapshot.js'
import type { VerifierAlertSummary } from '../console-api/types.js'
import { processExists } from '../process-exists.js'
import { CONFIRMATION_SETTLED, type VerifierIssue, type VerifierRecoveryText, type VerifierRecoveryType } from './events.js'

/** The data dir of a verifier that does not share the gateway's. */
export const VERIFIER_DATA_DIR_ENV = 'ANTSEED_VERIFIER_DATA_DIR'

/** The incident of one epoch's lost results: `verifier.epoch_unsent:<epoch>`. */
export const VERIFIER_EPOCH_UNSENT = 'verifier.epoch_unsent:'

/** Incident prefix for an epoch's deadline warnings: `verifier.deadline_risk:<epoch>` for its results, with `:confirmation:<turn>` for each confirmation. */
export const VERIFIER_DEADLINE_RISK = 'verifier.deadline_risk:'

const MINUTE = 60_000
const HOUR_SECONDS = 3_600
const IDLE_GRACE_MS = 5 * MINUTE
/** A tick audits for a long time when sellers are slow. */
const TICK_GRACE_MS = 90 * MINUTE
const EPOCH_END_WARNING_SECONDS = 2 * HOUR_SECONDS
const CONFIRMATION_WARNING_SECONDS = 3 * HOUR_SECONDS

export interface VerifierSnapshot {
  /** Null while a watch that writes no snapshot (an older CLI) runs. */
  health: VerifierHealthV1 | null
  /** Whether the watch's process exists: the one `health.watch` names or, without it, the one that holds the watch lock. */
  watchAlive: boolean
  /** A running watch holds the lock but records nothing (an older CLI), so its ticks cannot be checked. */
  unmonitored?: true
}

/** Config fields that are only set when the operator configured a verifier (absent in default gateway configs). */
export interface VerifierReaderConfig {
  evidenceDir?: string
  referenceEndpoint?: unknown
  keystore?: string
  auditor?: string
  upstreams?: Record<string, unknown>
}

function isVerifierConfigured(config: VerifierReaderConfig | undefined, verifierDataDir: string | undefined): boolean {
  if (verifierDataDir) return true
  if (!config) return false
  return Boolean(
    config.referenceEndpoint
    || config.keystore?.trim()
    || config.auditor?.trim()
    || config.evidenceDir?.trim()
    || (config.upstreams && Object.keys(config.upstreams).length > 0),
  )
}

/** Reads the verifier on this host; null without one. A file that cannot be read throws, so it is not taken for none. */
export function createVerifierReader(options: {
  dataDir: string
  config?: VerifierReaderConfig
  env?: NodeJS.ProcessEnv
  alive?: (pid: number) => boolean
}): () => Promise<VerifierSnapshot | null> {
  const verifierDataDir = (options.env ?? process.env)[VERIFIER_DATA_DIR_ENV]?.trim()
  const configured = isVerifierConfigured(options.config, verifierDataDir)
  const evidenceDir = verifierDataDir ? verifierEvidenceDir(undefined, verifierDataDir) : verifierEvidenceDir(options.config, options.dataDir)
  const exists = options.alive ?? processExists
  // Signal 0 to 0 or a negative id probes a process group.
  const alive = (pid: unknown): boolean => Number.isInteger(pid) && Number(pid) > 0 && exists(Number(pid))
  return async () => {
    const health = await readVerifierHealthFile(evidenceDir)
    if (health?.watch && alive(health.watch.pid)) return { health, watchAlive: true }
    const lock = await readJsonIfExists<{ pid?: unknown }>(verifierWatchLockPath(evidenceDir)).catch(() => null)
    if (alive(lock?.pid)) {
      // The recorded watch is gone and another one runs without a record: its times say nothing about this one.
      return { health: health && { ...health, watch: undefined }, watchAlive: true, unmonitored: true }
    }
    if (health?.watch) return { health, watchAlive: false }
    return configured ? { health, watchAlive: false } : null
  }
}

export interface VerifierCheck {
  issues: VerifierIssue[]
  /** Incidents another issue stands in for; closed without a recovery. */
  superseded: string[]
  /** What is known to be over. A condition the snapshot cannot tell is in neither list and stays as it is. */
  recovered: Array<{ type: VerifierRecoveryType; incidents: string[]; text?: VerifierRecoveryText }>
  /** Deadlines that are not close yet: one that was, by a chain clock slightly ahead, stays open rather than being alerted twice. */
  waiting: string[]
}

/** Why `watch` counts as stopped, or null while it runs. */
function stoppedReason(watch: WatchHealth, alive: boolean, now: number): string | null {
  if (watch.once) return null
  if (!alive) return 'The verifier watch process is gone, so nothing is audited or submitted.'
  const ticking = isWatchTickActive(watch)
  // Within a tick, audit and build progress refreshes `lastProgressAt` (tied to the active tick).
  const progress = watch.lastProgressAt != null && watch.lastProgressAt >= watch.lastTickStartedAt ? watch.lastProgressAt : 0
  const since = ticking ? Math.max(watch.lastTickStartedAt, progress) : watch.lastTickFinishedAt!
  if (now - since <= Math.max(2 * watch.intervalMs, ticking ? TICK_GRACE_MS : IDLE_GRACE_MS)) return null
  return `The verifier watch process exists, but it has made no progress for ${Math.round((now - since) / MINUTE)} minutes.`
}

function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`
}

function duration(seconds: number): string {
  const minutes = Math.max(1, Math.floor(seconds / 60))
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

interface VerifierCheckHelpers {
  add: (issue: Omit<VerifierIssue, 'incidents'> & { incidents?: string[] }) => void
  over: (type: VerifierRecoveryType, ...incidents: string[]) => void
  recovered: (entry: VerifierCheck['recovered'][number]) => void
  supersede: (incident: string) => void
  waiting: (incident: string) => void
}

function checkWatch(watch: WatchHealth, watchAlive: boolean, now: number, { add, over }: VerifierCheckHelpers): void {
  if (watch.once) return
  const reason = stoppedReason(watch, watchAlive, now)
  if (reason) {
    add({
      type: 'verifier.stopped', severity: 'critical', title: 'Verifier stopped',
      message: `${reason} ${watchAlive ? 'Restart antseed verifier watch.' : 'Start antseed verifier watch again.'}`,
      data: { last_tick_at: watch.lastTickFinishedAt === null ? null : new Date(watch.lastTickFinishedAt).toISOString() },
    })
  } else over('verifier.running', 'verifier.stopped')
}

function checkRun(run: NonNullable<VerifierHealthV1['run']>, { add, over, supersede }: VerifierCheckHelpers): void {
  const reason = sentence(run.message ?? 'The verifier recorded no reason')
  if (run.depositShortfall) {
    add({
      type: 'verifier.deposit_shortfall', severity: 'critical', title: 'Verifier buyer needs USDC',
      message: `Audits stopped for lack of buyer deposits: ${sentence(run.depositShortfall)}`, data: { reason: run.depositShortfall },
    })
  } else over('verifier.deposit_ok', 'verifier.deposit_shortfall')
  if (run.kind === 'failed' || (run.kind === 'rpc_error' && run.consecutiveRpcErrors >= 2)) {
    add({
      type: 'verifier.run_failed', severity: 'critical',
      title: run.failedModels.length > 0 ? `Verifier could not audit ${run.failedModels.length} model${run.failedModels.length === 1 ? '' : 's'}` : 'Verifier run failed',
      message: reason, data: { reason: run.message, failed_models: run.failedModels },
    })
  } else if (run.ok && run.endedUnproven) supersede('verifier.run_failed')
  else if (run.ok) over('verifier.run_ok', 'verifier.run_failed')
}

function checkGas(submit: NonNullable<VerifierHealthV1['submit']>, { add, over, supersede }: VerifierCheckHelpers): void {
  const balance = /^\d+$/.test(submit.ethBalanceWei ?? '') ? BigInt(submit.ethBalanceWei!) : null
  const gasData = { eth_balance: balance === null ? null : formatEther(balance) }
  // No address: the keystore may hold a buyer's wallet by mistake, and the verifier does not know every buyer identity.
  const advice = submit.usesBuyerIdentity
    ? 'Configure a separate approved auditor keystore (verifier.keystore) and fund that wallet with ETH on Base instead of sending funds to the buyer signing wallet.'
    : 'Top up ETH on Base in the wallet of your separate approved auditor keystore (verifier.keystore). '
      + 'Check first that it is not the buyer’s wallet, which should not hold ETH.'
  const gasOutActive = submit.kind === 'gas_out' || (submit.gasOut !== undefined && submit.gasOut !== null)
  const freshBalance = submit.ethBalanceAt === undefined || submit.ethBalanceAt === submit.at
  if (gasOutActive) {
    add({
      type: 'verifier.gas_out', severity: 'critical', title: 'Auditor wallet is out of ETH',
      message: `A submit failed because it cannot pay for gas. ${advice}`,
      data: gasData,
    })
    supersede('verifier.gas_low')
  } else if (balance !== null && balance < LOW_GAS_WEI) {
    add({
      type: 'verifier.gas_low', severity: 'warning', title: 'Auditor wallet is low on ETH',
      message: `${formatEther(balance)} ETH left, below ${formatEther(LOW_GAS_WEI)} ETH. ${advice}`,
      data: gasData,
    })
    supersede('verifier.gas_out')
  } else if (balance !== null && !submit.ethBalanceBeforeSend && (freshBalance || submit.ok)) {
    over('verifier.gas_ok', 'verifier.gas_low', 'verifier.gas_out')
  }
}

function checkSubmit(submit: NonNullable<VerifierHealthV1['submit']>, helpers: VerifierCheckHelpers): void {
  checkGas(submit, helpers)
  const { add, over, supersede } = helpers
  const reason = sentence(submit.message ?? 'The verifier recorded no reason')
  if (submit.kind === 'failed' || (submit.kind === 'stuck_tx' && submit.consecutiveStuckTicks >= 2)
    || (submit.kind === 'rpc_error' && submit.consecutiveRpcErrors >= 2)) {
    add({
      type: 'verifier.submit_failed', severity: 'critical',
      title: submit.kind === 'stuck_tx' ? 'Verifier transaction is stuck' : 'Verifier submit failed',
      message: reason.charAt(0).toUpperCase() + reason.slice(1), data: { reason: submit.message, pending_tx_count: submit.pendingTxCount },
    })
  } else if (submit.ok && submit.endedUnproven) supersede('verifier.submit_failed')
  else if (submit.ok) over('verifier.submit_ok', 'verifier.submit_failed')
  const lost = submit.unsentPreviousEpoch
  if (lost) {
    add({
      type: 'verifier.submit_failed', incidents: [`${VERIFIER_EPOCH_UNSENT}${lost.epoch}`], severity: 'critical',
      title: `Verifier results of epoch ${lost.epoch} were not all submitted`,
      message: `The epoch ended first, so they may be lost: ${sentence(lost.summary)} Keep antseed verifier watch running through the end of an epoch.`,
      data: { reason: lost.summary, unsent_epoch: lost.epoch },
    })
  }
}

/** Results of an epoch that ends soon. */
function checkResultsDeadline(epoch: NonNullable<VerifierHealthV1['epoch']>, now: number, { add, recovered, supersede }: VerifierCheckHelpers): void {
  const incident = `${VERIFIER_DEADLINE_RISK}${epoch.epoch}`
  const untilEnd = epoch.endsAt - Math.floor(now / 1_000)
  const { unsubmittedModels: models } = epoch
  // The end of the epoch alone proves nothing was sent, so it closes the warning silently.
  if (untilEnd <= 0) supersede(incident)
  else if (models.length === 0 || untilEnd > EPOCH_END_WARNING_SECONDS) recovered({ type: 'verifier.deadline_ok', incidents: [incident] })
  else {
    add({
      type: 'verifier.deadline_risk', incidents: [incident], severity: 'warning', title: 'Verifier deadline is close',
      // The snapshot does not tell finished audits from open ones, so each command says when it helps.
      message: `Epoch ${epoch.epoch} ends in ${duration(untilEnd)} and ${models.length} ${models.length === 1 ? 'model is' : 'models are'} not submitted: ${models.join(', ')}. `
        + 'Send finished results with antseed verifier submit; if audits are still open, finish them with antseed verifier run first.',
      data: { epoch: epoch.epoch, epoch_ends_at: new Date(epoch.endsAt * 1_000).toISOString(), unsubmitted_models: models, confirmation_remaining_seconds: null },
    })
  }
}

/**
 * Confirmations whose turn ends soon. Each turn is an incident of its own, so a new one is alerted while an earlier
 * one, or unsent results, are still open; the turns that are due share one alert.
 */
function checkConfirmations(epoch: NonNullable<VerifierHealthV1['epoch']>, now: number, { add, recovered, supersede, waiting }: VerifierCheckHelpers): void {
  const elapsed = Math.floor((now - (epoch.confirmationCheckedAt ?? now)) / 1_000)
  const chainNow = (epoch.confirmationChainNow ?? Math.floor(now / 1_000)) + elapsed
  const epochOver = epoch.endsAt <= Math.floor(now / 1_000)
  const due: Array<{ incident: string; left: number }> = []
  const settled: string[] = []
  for (const { id, endsAt, over } of epoch.confirmations ?? []) {
    const incident = `${VERIFIER_DEADLINE_RISK}${epoch.epoch}:confirmation:${id}:${endsAt}`
    const left = endsAt - chainNow
    if (over === 'settled') settled.push(incident)
    // A turn that ran out unanswered closes silently, never as a recovery.
    else if (over === 'missed' || epochOver || left <= 0) supersede(incident)
    else if (left <= CONFIRMATION_WARNING_SECONDS) due.push({ incident, left })
    else waiting(incident)
  }
  if (settled.length > 0) recovered({ type: 'verifier.deadline_ok', incidents: settled, text: CONFIRMATION_SETTLED })
  if (due.length === 0) return
  const first = Math.min(...due.map(({ left }) => left))
  add({
    type: 'verifier.deadline_risk', incidents: due.map(({ incident }) => incident), severity: 'warning', title: 'Verifier confirmation is due soon',
    message: due.length === 1
      ? `A DIFF waits for this auditor’s confirmation, due in ${duration(first)}. Confirm it with antseed verifier run, then send it with antseed verifier submit.`
      : `${due.length} DIFFs wait for this auditor’s confirmation, the first due in ${duration(first)}. Confirm them with antseed verifier run, then send them with antseed verifier submit.`,
    data: { epoch: epoch.epoch, epoch_ends_at: new Date(epoch.endsAt * 1_000).toISOString(), unsubmitted_models: [], confirmation_remaining_seconds: first },
  })
}

export function checkVerifier({ health, watchAlive, unmonitored }: VerifierSnapshot, now: number): VerifierCheck {
  const check: VerifierCheck = { issues: [], superseded: [], recovered: [], waiting: [] }
  const helpers: VerifierCheckHelpers = {
    add: (issue) => check.issues.push({ incidents: [issue.type], ...issue }),
    over: (type, ...incidents) => check.recovered.push({ type, incidents }),
    recovered: (entry) => check.recovered.push(entry),
    supersede: (incident) => check.superseded.push(incident),
    waiting: (incident) => check.waiting.push(incident),
  }
  if (unmonitored) helpers.over('verifier.running', 'verifier.stopped')
  if (!health) return check
  if (health.watch) checkWatch(health.watch, watchAlive, now, helpers)
  if (health.run) checkRun(health.run, helpers)
  if (health.submit) checkSubmit(health.submit, helpers)
  if (health.epoch) {
    checkResultsDeadline(health.epoch, now, helpers)
    checkConfirmations(health.epoch, now, helpers)
  }
  return check
}

export function verifierSummary(snapshot: VerifierSnapshot, now: number): VerifierAlertSummary {
  const lost = snapshot.health?.submit?.unsentPreviousEpoch
  const settled = lost?.settled ? `${VERIFIER_EPOCH_UNSENT}${lost.epoch}` : null
  const issues = checkVerifier(snapshot, now).issues.filter((issue) => settled === null || !issue.incidents.includes(settled))
  const watch = snapshot.health?.watch
  const notStarted = !watch && !snapshot.watchAlive
  const idle = Boolean(watch?.once && !snapshot.watchAlive)
  return {
    running: !notStarted && !idle && !issues.some((issue) => issue.type === 'verifier.stopped'),
    ...(notStarted ? { notStarted: true } : {}),
    ...(idle ? { idle: true } : {}),
    ...(snapshot.unmonitored ? { unmonitored: true } : {}),
    lastTickAt: watch?.lastTickFinishedAt ?? null,
    epoch: snapshot.health?.epoch?.epoch ?? null,
    issues: issues.map(({ type, severity, title, message }) => ({ code: type, severity, title, message })),
  }
}
