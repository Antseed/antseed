/**
 * `<evidence>/health.json`: one small snapshot of how the verifier on this host is doing, written by
 * `verifier watch`, `run` and `submit` and read by the gateway's alerts (`gateway/alerts/verifier.ts`).
 * Writing it never breaks an audit or a submit: every write is best effort.
 */
import { join } from 'node:path'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { ANTSEED_BUYER_FAULT_ERROR_CODE } from '@antseed/node'
import { ReceiptWaitTimeoutError } from '@antseed/node/payments'
import { redactUrlsIn } from '../proxy/chain-rpc.js'
import { acquirePidFileLock, isPidFileLockHeld, LockHeldError, writeJsonAtomic, type FileLock } from './atomic-files.js'
import { readVerifierRunManifest, readVerifierStatus, writeVerifierStatus, type VerifierStatusV1 } from './audit-artifacts.js'
import { heldForConfirmationRecheck, loadEpochState } from './epoch-plan.js'
import { markUnsentReported, unsentEpochRuns, unsentEpochRunsMessage, unsentEpochRunsSummary } from './epoch-submission-record.js'
import { failureBlame } from './failure-blame.js'
import {
  isVerifierWatchChild, isWatchTickActive, LOW_GAS_WEI, readVerifierHealth, readVerifierHealthFile, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierHealthPath, verifierRunLockPath, verifierWatchLockPath,
  type ConfirmationTurn, type EpochHealth, type RunHealth, type RunHealthKind, type SubmitHealth, type SubmitHealthKind, type VerifierHealthV1, type WatchHealth,
} from './health-snapshot.js'
import { PinnedProviderMismatchError } from './errors.js'
import { ReferenceEndpointError } from './model-reference.js'
import type { ModelVerificationFailure, ModelVerificationTargetResult } from './model-run.js'
import { sanitizeOutcomeSummary } from './outcome-reason.js'
import { PreRunError } from './pre-run-checks.js'
import { emptyAuditCostSummary } from './proxy-evidence.js'
import { asError, sleep } from './utils.js'

export {
  isVerifierWatchChild, isWatchTickActive, LOW_GAS_WEI, readVerifierHealth, readVerifierHealthFile, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierHealthPath, verifierRunLockPath, verifierWatchLockPath,
  type ConfirmationTurn, type EpochHealth, type RunHealth, type RunHealthKind, type SubmitHealth, type SubmitHealthKind, type VerifierHealthV1, type WatchHealth,
}

const HEALTH_LOCK_ATTEMPTS = 40
const HEALTH_LOCK_RETRY_MS = 25

/** The snapshot's lock, held for one read and write; null when it stays taken, as the snapshot is then written anyway. */
async function lockHealth(evidenceDir: string): Promise<FileLock | null> {
  for (let attempt = 0; attempt < HEALTH_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await acquirePidFileLock(join(evidenceDir, '.health.lock'))
    } catch (error) {
      if (!(error instanceof LockHeldError)) throw error
      await sleep(HEALTH_LOCK_RETRY_MS)
    }
  }
  return null
}

/**
 * Records active-tick progress in `watch.lastProgressAt` so long runs completing audits or question-set
 * builds are not flagged as stalled. No-op outside an active watch tick.
 */
export async function recordWatchProgress(evidenceDir: string, now = Date.now()): Promise<void> {
  await updateVerifierHealth(evidenceDir, ({ watch }) => {
    if (!watch || !isWatchTickActive(watch)) return null
    return { watch: { ...watch, lastProgressAt: now } }
  }, now)
}

/** Throttled progress writer for an active run so per-audit updates do not hammer health.json. */
export function createWatchProgressReporter(evidenceDir: string, minIntervalMs = 5 * 60_000): () => void {
  let lastReported = 0
  let inFlight: Promise<void> | null = null
  return () => {
    const now = Date.now()
    if (inFlight || (lastReported > 0 && now - lastReported < minIntervalMs)) return
    lastReported = now
    inFlight = recordWatchProgress(evidenceDir, now).finally(() => { inFlight = null })
  }
}

/** Merges the sections `change` returns into the snapshot, or skips writing when `change` returns null. Never throws; false when it could not write. */
export async function updateVerifierHealth(
  evidenceDir: string,
  change: (current: VerifierHealthV1) => Partial<Omit<VerifierHealthV1, 'version' | 'updatedAt'>> | null,
  now = Date.now(),
): Promise<boolean> {
  try {
    const lock = await lockHealth(evidenceDir)
    try {
      const current = await readVerifierHealth(evidenceDir) ?? { version: 1, updatedAt: now }
      const patch = change(current)
      if (patch === null) return true
      await writeJsonAtomic(verifierHealthPath(evidenceDir), { ...current, ...patch, version: 1, updatedAt: now })
      return true
    } finally {
      await lock?.release()
    }
  } catch {
    // The snapshot only feeds alerts.
    return false
  }
}

/** Records a missed-previous-epoch notice into `submit.unsentPreviousEpoch` (used on epoch rollover). */
export async function recordUnsentPreviousEpoch(
  evidenceDir: string,
  notice: NonNullable<SubmitHealth['unsentPreviousEpoch']>,
  now = Date.now(),
): Promise<boolean> {
  return updateVerifierHealth(evidenceDir, (current) => ({
    submit: { ...(current.submit ?? IDLE_SUBMIT), unsentPreviousEpoch: notice },
  }), now)
}

/**
 * Says once, on rollover into `currentEpoch`, when `currentEpoch - 1` ended with runs no submit
 * covered. Persists the notice into `health.json` before marking the epoch reported so both
 * `verifier submit` and audit-only `verifier watch --no-submit` alert the gateway.
 */
export async function warnUnsentPreviousEpoch(
  evidenceDir: string,
  currentEpoch: bigint,
  warn: (text: string) => void = (text) => console.warn(text),
  persistNotice: (dir: string, notice: NonNullable<SubmitHealth['unsentPreviousEpoch']>) => Promise<boolean> = recordUnsentPreviousEpoch,
): Promise<SubmitHealth['unsentPreviousEpoch']> {
  if (currentEpoch === 0n) return null
  try {
    const previousEpoch = (currentEpoch - 1n).toString()
    const unsent = await unsentEpochRuns(evidenceDir, previousEpoch)
    if (!unsent) return null
    warn(unsentEpochRunsMessage(unsent))
    const notice = { epoch: previousEpoch, summary: healthMessage(unsentEpochRunsSummary(unsent)) }
    if (await persistNotice(evidenceDir, notice)) await markUnsentReported(evidenceDir, previousEpoch)
    return notice
  } catch {
    return null
  }
}

const PROBE_BANK_UNUSABLE = /the probe bank for epoch (\d+) can't be used \(.*\);\s*move .+ aside and run again to build a new one/gi

function httpStatusAdvice(status: number, credentials: string, billing: string): string {
  if (status === 401 || status === 403) return `check ${credentials}`
  if (status === 402) return `check ${billing}`
  if (status === 429) return 'rate limited'
  return 'see local verifier logs for details'
}

function upstreamHttpAlertMessage(subject: string, status: number, credentials: string, billing: string): string {
  const advice = httpStatusAdvice(status, credentials, billing)
  return status === 429 ? `${subject} HTTP 429 (${advice})` : `${subject} HTTP ${status}; ${advice}`
}

function referenceEndpointAlertMessage(status: number): string {
  return upstreamHttpAlertMessage('reference endpoint returned', status, 'the reference provider credentials', 'reference provider credits or billing')
}

/** Walks `error` and up to four chained `.cause` objects without risking cycles. */
function* errorCauses(error: unknown): Generator<object> {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    yield current
    current = (current as { cause?: unknown }).cause
  }
}

function findReferenceEndpointStatus(error: unknown): number | null {
  for (const cause of errorCauses(error)) {
    if (cause instanceof ReferenceEndpointError) return cause.status
  }
  return null
}

const PINNED_PROVIDER_ALERT = 'the reference endpoint answered from a provider outside the pinned ones; see local verifier logs for details'

/** The text of an error for the snapshot: one plain line, without upstream bodies or response fields, URLs, local paths, tokens, keys or addresses. */
export function healthMessage(error: unknown): string {
  const refStatus = findReferenceEndpointStatus(error)
  if (refStatus !== null) return referenceEndpointAlertMessage(refStatus)
  if ([...errorCauses(error)].some((cause) => cause instanceof PinnedProviderMismatchError)) return PINNED_PROVIDER_ALERT
  // ethers puts the whole request in `message` and the sentence in `shortMessage`.
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage
  const text = typeof error === 'string' ? error : typeof short === 'string' ? short : asError(error).message
  const stripped = text
    .replace(/\breference endpoint (\d{3})\b[\s\S]*/i, (_, status: string) => referenceEndpointAlertMessage(Number(status)))
    // An audit's failure reaches here as text, without its error's type.
    .replace(/\breference endpoint served [\s\S]+? from provider [\s\S]*/i, PINNED_PROVIDER_ALERT)
    .replace(/\b(reference endpoint returned no text content):[\s\S]*/i, '$1')
    .replace(
      /\b(OpenRouter [^()]+?)\s*(?:\([^)]*\)\s*)?(?:answered|failed after \d+ attempts;\s*last:)\s*HTTP (\d{3})\b[\s\S]*/i,
      (_, label: string, status: string) => upstreamHttpAlertMessage(
        `${label.trim()} returned`, Number(status), 'the reference provider credentials', 'reference provider credits or billing',
      ),
    )
    .replace(
      /\bPinata upload failed with HTTP (\d{3})\b[\s\S]*/i,
      (_, status: string) => upstreamHttpAlertMessage('Pinata upload failed with', Number(status), 'PINATA_JWT', 'Pinata plan or billing'),
    )
    // A JSON parser quotes the body it could not read, so nothing after it is kept.
    .replace(/\bOpenRouter [^()]+?\s*(?:\([^)]*\)\s*)?failed after \d+ attempts;\s*last: the response \(\d+ bytes\) was not valid JSON\b[\s\S]*/i, 'Reference catalog returned invalid JSON')
    .replace(/\b(was not valid JSON):[\s\S]*/i, '$1')
    .replace(/\bUnexpected token [\s\S]*\bis not valid JSON\b/i, 'the response was not valid JSON')
    // Hosts named without a scheme, which no URL pattern finds: the RPC a local-fork check refuses, and socket and TLS errors.
    .replace(/(\bmust be on this machine \(127\.0\.0\.1 or localhost\)), not (?!the default Base RPC)\S+?(?=\.?(?:\s|$))/i, '$1, not the configured RPC')
    .replace(/\b(getaddrinfo [A-Z_]+|connect E[A-Z]+) (?!127\.|localhost\b|::1)[^\s,;)]+/g, '$1 [host]')
    .replace(/\b(does not match certificate's altnames):[\s\S]*/i, '$1')
  return sanitizeOutcomeSummary(redactUrlsIn(stripped)
    .replace(PROBE_BANK_UNUSABLE, "the probe bank for epoch $1 cannot be used; move the model's epoch probe bank folder aside and run again to build a new one")
    .replace(/`/g, '')
    .replace(/\b(?:https?|wss?|file):\/\/[^\s'"<>()]+/gi, '[url]')
    .replace(/(^|[\s('":=,])(?:~\/[^\s'",;:()[\]{}]*|\/(?:[^\s'",;:()[\]{}]+\/)+[^\s'",;:()[\]{}]*)/g, '$1[path]')
    .replace(/\b[A-Za-z]:\\[^\s'",;:()[\]{}]+/g, '[path]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(?:0x)?[0-9a-f]{40,}\b/gi, '[redacted]'))
}

const RPC_CODES = new Set(['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'RPC_UNAVAILABLE'])

/** The codes of an error and its causes (ethers', `RpcUnavailableError`'s). */
function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  for (const cause of errorCauses(error)) {
    const { code } = cause as { code?: unknown }
    if (typeof code === 'string') codes.push(code)
  }
  return codes
}

/** Whether the chain could not be reached, as opposed to anything else that went wrong. */
export function isRpcError(error: unknown): boolean {
  return errorCodes(error).some((code) => RPC_CODES.has(code))
}

/** Records the current epoch; what is known about its submissions and confirmations is kept within the epoch. */
export function epochHealth(
  current: EpochHealth | undefined,
  next: Pick<EpochHealth, 'epoch' | 'endsAt'> & {
    unsubmittedModels?: string[]
    /** Unix ms when the submit that reports `unsubmittedModels` read the epoch's runs: models a run added since are kept. */
    runsReadAt?: number
    addUnsubmittedModels?: readonly string[]
    /** Every confirmation a scan found waiting for this auditor; omitted without a scan, ignored when a later one is recorded. */
    confirmations?: readonly ConfirmationTurn[]
    /** Unix ms of that scan; defaults to `now`. */
    confirmationCheckedAt?: number
    /** Its chain time, in Unix seconds. */
    confirmationChainNow?: number
  },
  now = Date.now(),
): EpochHealth {
  const known = current?.epoch === next.epoch ? current : undefined
  const knownAddedAt = known?.unsubmittedAddedAt ?? {}
  const { runsReadAt, addUnsubmittedModels = [] } = next
  const kept = next.unsubmittedModels === undefined ? known?.unsubmittedModels ?? []
    : runsReadAt === undefined ? []
      : (known?.unsubmittedModels ?? []).filter((model) => (knownAddedAt[model.toLowerCase()] ?? 0) >= runsReadAt)
  const unsubmittedModels: string[] = []
  for (const model of [...next.unsubmittedModels ?? [], ...kept, ...addUnsubmittedModels]) {
    if (!unsubmittedModels.some((entry) => entry.toLowerCase() === model.toLowerCase())) unsubmittedModels.push(model)
  }
  const added = new Set(addUnsubmittedModels.map((model) => model.toLowerCase()))
  const unsubmittedAddedAt = Object.fromEntries(unsubmittedModels.flatMap((model) => {
    const key = model.toLowerCase()
    const at = added.has(key) ? now : knownAddedAt[key]
    return at === undefined ? [] : [[key, at]]
  }))
  const checkedAt = next.confirmationCheckedAt ?? now
  const chainNow = next.confirmationChainNow ?? Math.floor(checkedAt / 1_000)
  // A run and a submit scan side by side: the one that looked first may write last, and knows less.
  const olderScan = known?.confirmationCheckedAt != null && checkedAt < known.confirmationCheckedAt
  return {
    epoch: next.epoch,
    endsAt: next.endsAt,
    unsubmittedModels,
    ...(Object.keys(unsubmittedAddedAt).length > 0 ? { unsubmittedAddedAt } : {}),
    ...(next.confirmations === undefined || olderScan
      ? {
        ...(known?.confirmations ? { confirmations: known.confirmations } : {}),
        confirmationCheckedAt: known?.confirmationCheckedAt ?? null,
        ...(known?.confirmationChainNow === undefined ? {} : { confirmationChainNow: known.confirmationChainNow }),
      }
      : {
        confirmations: mergeConfirmations(known?.confirmations ?? [], next.confirmations, chainNow),
        confirmationCheckedAt: checkedAt,
        confirmationChainNow: chainNow,
      }),
  }
}

/** The turns `waiting` now, then the earlier ones that no longer wait and how they ended. */
function mergeConfirmations(
  known: NonNullable<EpochHealth['confirmations']>, waiting: readonly ConfirmationTurn[], chainNow: number,
): NonNullable<EpochHealth['confirmations']> {
  const over = known.filter((turn) => !waiting.some(({ id, endsAt }) => id === turn.id && endsAt === turn.endsAt))
  return [
    ...waiting,
    // Both ends of a turn are chain time: local time would miss its end when an RPC lagged behind.
    ...over.map((turn) => ({ ...turn, over: turn.over ?? (turn.endsAt <= chainNow ? 'missed' as const : 'settled' as const) })),
  ]
}

// ── run ─────────────────────────────────────────────────────────────────

/** What a run's audits say the operator has to fix. */
export interface RunAuditProblems {
  /** Models that were not audited, or whose audits failed for more than a seller's own failure, with why. */
  failedModels: Map<string, string>
  /** The buyer refused to pay for lack of deposits. */
  depositShortfall: string | null
}

/** Result fields `addModelAuditProblems` inspects to classify operator-side failures and deposit shortfalls. */
export interface RunAuditResultLike {
  agentId?: string | null
  status?: ModelVerificationTargetResult['status']
  outcomeReason?: ModelVerificationTargetResult['outcomeReason']
  undecidedCause?: ModelVerificationTargetResult['undecidedCause']
  extensionPending?: ModelVerificationTargetResult['extensionPending']
}

/** One model's audit outcome, as `addModelAuditProblems` inspects it. */
export interface ModelAuditOutcomeLike {
  model: string
  results: readonly RunAuditResultLike[]
  failures: readonly Pick<ModelVerificationFailure, 'agentId' | 'reason' | 'outcomeReason' | 'notStartedBy'>[]
}

/** Whether an `UNDETERMINED` result was caused by the auditor itself (never submitted; needs operator attention). */
export function isAuditorCausedUndecided(result: RunAuditResultLike): boolean {
  if (result.agentId === null || result.status !== 'UNDETERMINED' || result.extensionPending) return false
  const cause = result.undecidedCause ?? result.outcomeReason ?? null
  return cause !== null && failureBlame(cause) === 'auditor'
}

/** Whether a submit may send this result: its seller is registered, and it is not undecided through the auditor's own fault. */
export function isSubmittableResult(result: RunAuditResultLike): boolean {
  return typeof result.agentId === 'string' && /^\d+$/.test(result.agentId) && BigInt(result.agentId) > 0n && !isAuditorCausedUndecided(result)
}

/** Records one model's operator-actionable problems into `into`, preserving first shortfall and latest per-model reason. */
export function addModelAuditProblems(into: RunAuditProblems, { model, results, failures }: ModelAuditOutcomeLike): void {
  // The only 402 the buyer answers itself is for its deposits. Its marker is scrubbed from what a seller sends
  // (`sanitizePeerBuyerFaultMarker`), so a seller cannot fake one.
  const unpaid = [...results, ...failures].find(({ outcomeReason }) => (
    outcomeReason?.providerCode === ANTSEED_BUYER_FAULT_ERROR_CODE && outcomeReason.upstreamStatus === 402
  ))
  into.depositShortfall ??= unpaid?.outcomeReason?.summary ?? null
  const failure = failures.find((entry) => (
    entry.agentId !== null && failureBlame(entry.outcomeReason, entry.reason, entry.notStartedBy) !== 'seller'
  ))
  if (failure) {
    into.failedModels.set(model, failure.reason)
    return
  }
  const auditorUndecided = results.find(isAuditorCausedUndecided)
  if (auditorUndecided) {
    const cause = auditorUndecided.undecidedCause ?? auditorUndecided.outcomeReason
    into.failedModels.set(model, cause?.summary || cause?.code || 'audit could not complete on the auditor side')
  }
}

/**
 * Whether the run that stopped with `error` is not the data dir's run: another one, or a submit that is publishing,
 * holds it. A run can stop before it tries the lock, and its own is released by the time this is asked.
 */
async function anotherRunActive(evidenceDir: string, error: unknown): Promise<boolean> {
  return error instanceof LockHeldError || await isPidFileLockHeld(verifierRunLockPath(evidenceDir)).catch(() => false)
}

/** The buyer's deposit covers the audits about to start. Only this ends a shortfall, not a run that never read the deposit. */
export async function recordDepositSufficient(evidenceDir: string): Promise<void> {
  await updateVerifierHealth(evidenceDir, ({ run }) => (run?.depositShortfall ? { run: { ...run, depositShortfall: null } } : null))
}

export async function recordRunHealth(
  evidenceDir: string, problems: RunAuditProblems & { error?: unknown; failureWaits?: boolean }, now = Date.now(),
): Promise<void> {
  const { error, failedModels } = problems
  // Nothing is wrong with the verifier, and the run that has the data dir records its own outcome.
  const busy = error !== undefined && await anotherRunActive(evidenceDir, error)
  const depositShortfall = error instanceof PreRunError ? error.depositShortfall : problems.depositShortfall
  const kind: RunHealthKind = depositShortfall ? 'deposit_shortfall'
    : error !== undefined ? (isRpcError(error) ? 'rpc_error' : 'failed')
      : failedModels.size > 0 ? 'failed' : 'ok'
  const reasons = [...failedModels].map(([model, reason]) => `${model}: ${healthMessage(reason)}`)
  const problem = depositShortfall ?? (error !== undefined ? error : reasons.length > 0
    ? `${reasons[0]}${reasons.length > 1 ? ` (and ${reasons.length - 1} more model(s))` : ''}` : null)
  await updateVerifierHealth(evidenceDir, ({ run, epoch }) => {
    const shortfall = depositShortfall ?? run?.depositShortfall ?? null
    const recorded = kind === 'ok' && shortfall ? 'deposit_shortfall' : kind
    const message = problem ?? shortfall
    const unproven = kind === 'ok' && problems.failureWaits === true && run?.kind !== 'rpc_error'
    // An RPC error ends no failure, and a run that proves nothing changes nothing, except a failure of an earlier epoch.
    const stands = (kind === 'rpc_error' && run?.kind === 'failed')
      || (unproven && (run?.ok === true || run?.epoch === epoch?.epoch))
    return {
      run: (busy || stands) && run ? { ...run, at: now } : {
        at: now,
        ok: busy || recorded === 'ok',
        kind: busy ? 'ok' : recorded,
        consecutiveRpcErrors: kind === 'rpc_error' ? (run?.consecutiveRpcErrors ?? 0) + 1 : 0,
        message: busy || message === null ? null : healthMessage(message),
        failedModels: [...failedModels.keys()],
        depositShortfall: shortfall ? healthMessage(shortfall) : null,
        ...(epoch ? { epoch: epoch.epoch } : {}),
        ...(unproven ? { endedUnproven: true as const } : {}),
      },
    }
  }, now)
}

/**
 * Leaves a failed `status.json` for a run that stopped before it wrote one, so `verifier status` does
 * not show the run before it. A run that did not finish keeps its id: the next run of the epoch reuses
 * its checkpoints by it.
 */
export async function recordFailedRunStatus(evidenceDir: string, startedAt: number, error: unknown, now = Date.now()): Promise<void> {
  if (await anotherRunActive(evidenceDir, error)) return
  try {
    const previous = await readVerifierStatus(evidenceDir).catch(() => null)
    // The run's own failed status, written by `runVerifierRound`.
    if (previous?.state === 'failed' && previous.completedAt && Date.parse(previous.completedAt) >= startedAt) return
    const epoch = (await readVerifierHealth(evidenceDir))?.epoch
    const unfinished = previous && previous.state !== 'completed' && (!epoch || previous.epoch === epoch.epoch)
      && !(await readVerifierRunManifest(evidenceDir, previous.runId).then(() => true, () => false)) ? previous : null
    const at = new Date(startedAt).toISOString()
    await writeVerifierStatus(evidenceDir, {
      ...(unfinished ?? {
        version: 1,
        kind: 'antseed-verifier-status',
        runId: canonicalHashBytes32({ domain: 'antseed-verifier-stopped-run-v1', startedAt }),
        epoch: epoch?.epoch ?? 'unknown',
        startedAt: at,
        epochStartedAt: at,
        epochEndsAt: epoch ? new Date(epoch.endsAt * 1_000).toISOString() : at,
        modelsCompleted: 0,
        modelsTotal: 0,
        auditsCompleted: 0,
        skipped: 0,
        failures: 0,
        cost: emptyAuditCostSummary(),
      } satisfies Partial<VerifierStatusV1>),
      state: 'failed',
      completedAt: new Date(now).toISOString(),
      currentModel: null,
      currentPeerId: null,
      activeAudits: [],
      queuedAudits: 0,
      message: healthMessage(error),
    })
  } catch {
    // The run's own error is what matters.
  }
}

// ── submit ──────────────────────────────────────────────────────────────

/** Which step of `verifier submit` threw, so non-transaction billing errors are never classified as ETH gas failures. */
export type SubmitErrorStage = 'publish' | 'transaction' | 'other'

export interface SubmitStageError {
  stage?: SubmitErrorStage
  error: unknown
}

/** What one submit learned, filled in as it goes and recorded when it ends (`recordSubmitHealth`). */
export interface SubmitReport {
  /** Nothing was tried (a dry run, cancellation, or another submit has the data dir): the last outcome stands. */
  skipped?: boolean
  /** There was nothing to send, so an earlier failure still stands. */
  idle?: boolean
  /** Confirmed on an idle tick that a previously stuck wallet has zero pending transactions left. */
  stuckCleared?: boolean
  /** What stopped it, or stopped some of its models. */
  errors: SubmitStageError[]
  epoch?: Pick<EpochHealth, 'epoch' | 'endsAt'>
  /** Models still pending submission in this epoch. */
  unsubmittedModels?: string[]
  /** The runs whose results this submit prepared: whatever of them is not in `unsubmittedModels` is on-chain. */
  runIds?: string[]
  /** Unix ms right before this submit read the epoch's runs. */
  runsReadAt?: number
  /** The confirmations still waiting for this auditor, when this submit re-checked them on-chain. */
  confirmations?: readonly ConfirmationTurn[]
  /** Unix ms when `confirmations` were read, so slow sends do not stretch the deadlines. */
  confirmationCheckedAt?: number
  /** Chain time of that read, in Unix seconds. */
  confirmationChainNow?: number
  auditorAddress?: string | null
  /** True when `submit` is signing with the buyer hot wallet rather than a separate auditor keystore. */
  auditorUsesBuyerIdentity?: boolean
  ethBalanceWei?: bigint | null
  /** As `SubmitHealth.ethBalanceBeforeSend`; unset when nothing was sent. */
  ethBalanceBeforeSend?: boolean
  /** Transactions still pending, so nothing (more) was sent. */
  pendingTxCount?: number
  /** A transaction went through now. */
  sent?: boolean
  /** Nothing was sent because all of this epoch's results are on-chain already. */
  epochOnChain?: boolean
  unsentPreviousEpoch?: SubmitHealth['unsentPreviousEpoch']
}

function submitErrorKind({ stage, error }: SubmitStageError): { error: unknown; kind: SubmitHealthKind } {
  if (error instanceof ReceiptWaitTimeoutError) return { error, kind: 'stuck_tx' }
  if (stage !== 'publish' && stage !== 'other') {
    if (errorCodes(error).includes('INSUFFICIENT_FUNDS')
      || (stage === 'transaction' && /\binsufficient funds\b/i.test(asError(error).message))) {
      return { error, kind: 'gas_out' }
    }
  }
  return { error, kind: isRpcError(error) ? 'rpc_error' : 'failed' }
}

const SUBMIT_FAILURE_PRIORITY: readonly SubmitHealthKind[] = ['gas_out', 'failed', 'stuck_tx', 'rpc_error']

/** The error the operator has to act on first, by severity order. */
function primarySubmitFailure(errors: readonly SubmitStageError[]): { error: unknown; kind: SubmitHealthKind } | undefined {
  const classified = errors.map(submitErrorKind)
  for (const priority of SUBMIT_FAILURE_PRIORITY) {
    const match = classified.find((failure) => failure.kind === priority)
    if (match) return match
  }
  return undefined
}

const STUCK_MESSAGE = 'a transaction from the auditor wallet is not mined yet, so nothing more is sent. If it stays stuck, replace it: '
  + 'send 0 ETH to your own address on the same nonce with a higher fee, or wait until the RPC drops it'

const IDLE_SUBMIT: SubmitHealth = {
  at: 0, ok: true, kind: 'ok', consecutiveStuckTicks: 0, consecutiveRpcErrors: 0, pendingTxCount: 0, message: null,
  ethBalanceWei: null, ethBalanceAt: null, auditorAddress: null, gasOut: null, unsentPreviousEpoch: null,
}

/** How many epochs `later` is after `earlier`; 0 when either is no epoch number. */
function epochsApart(earlier: string, later: string): bigint {
  return /^\d+$/.test(earlier) && /^\d+$/.test(later) ? BigInt(later) - BigInt(earlier) : 0n
}

/** Whether the epoch after `lostEpoch` is over too, so its lost results are no news any more. */
export function lostEpochNoticeExpired(lostEpoch: string, currentEpoch: string): boolean {
  return epochsApart(lostEpoch, currentEpoch) > 1n
}

function nextSubmitGasState(
  previous: SubmitHealth,
  report: SubmitReport,
  kind: SubmitHealthKind,
  now: number,
): Pick<SubmitHealth, 'ethBalanceWei' | 'ethBalanceAt' | 'ethBalanceBeforeSend' | 'auditorAddress' | 'usesBuyerIdentity' | 'gasOut'> {
  const auditorAddress = report.auditorAddress ?? previous.auditorAddress
  const usesBuyerIdentity = report.auditorAddress ? report.auditorUsesBuyerIdentity : previous.usesBuyerIdentity
  // A snapshot without an address may be of the same wallet, so its gas failure stands until a top-up or a send.
  const sameAuditor = previous.auditorAddress === null || auditorAddress === previous.auditorAddress
  const freshWei = report.ethBalanceWei ?? null
  const ethBalanceWei = freshWei !== null ? freshWei.toString() : (sameAuditor ? previous.ethBalanceWei : null)
  const ethBalanceAt = freshWei !== null ? now : (sameAuditor ? (previous.ethBalanceAt ?? null) : null)
  const ethBalanceBeforeSend = report.ethBalanceBeforeSend ?? (freshWei === null && previous.ethBalanceBeforeSend)
  const previousGasOut = sameAuditor
    ? (previous.gasOut ?? (previous.kind === 'gas_out' ? { at: previous.at, balanceWei: previous.ethBalanceWei } : null))
    : null
  const toppedUpPastGasOut = freshWei !== null
    && freshWei >= LOW_GAS_WEI
    && previousGasOut?.balanceWei != null && /^\d+$/.test(previousGasOut.balanceWei) && freshWei > BigInt(previousGasOut.balanceWei)
  // A send that went through paid for its gas, whatever else in the batch failed, once the balance read after it is enough.
  const sentWithEnoughLeft = report.sent === true && freshWei !== null && freshWei >= LOW_GAS_WEI && report.ethBalanceBeforeSend !== true
  const gasOutCleared = (kind === 'ok' && report.sent === true) || sentWithEnoughLeft || toppedUpPastGasOut
  const gasOut = kind === 'gas_out'
    ? { at: now, balanceWei: freshWei?.toString() ?? null }
    : !gasOutCleared
      ? previousGasOut
      : null
  return {
    ethBalanceWei,
    ethBalanceAt,
    // Set also when unset: it replaces the one of a failure that stands.
    ethBalanceBeforeSend: ethBalanceBeforeSend ? true : undefined,
    auditorAddress,
    ...(usesBuyerIdentity ? { usesBuyerIdentity: true } : {}),
    gasOut,
  }
}

export async function recordSubmitHealth(evidenceDir: string, report: SubmitReport, at?: number): Promise<void> {
  await updateVerifierHealth(evidenceDir, (current) => {
    const now = at ?? Date.now()
    const previous = current.submit ?? IDLE_SUBMIT
    const lost = report.unsentPreviousEpoch ?? previous.unsentPreviousEpoch
    if (report.skipped) {
      if (!current.submit && !report.unsentPreviousEpoch) return null
      return { submit: { ...previous, at: now, unsentPreviousEpoch: lost } }
    }
    const worst = primarySubmitFailure(report.errors)
    const kind = worst?.kind ?? (report.pendingTxCount ? 'stuck_tx' : 'ok')
    const expired = !report.unsentPreviousEpoch && lost !== null
      && report.epoch !== undefined && lostEpochNoticeExpired(lost.epoch, report.epoch.epoch)
    const settled = !report.unsentPreviousEpoch && lost !== null && kind === 'ok' && (report.sent === true || report.epochOnChain === true)
    const gas = nextSubmitGasState(previous, report, kind, now)
    // An RPC error hides no open failure.
    const stands = (kind === 'rpc_error' && previous.kind === 'failed')
      || (report.idle === true && kind === 'ok' && !previous.ok && (previous.kind !== 'rpc_error' || previous.pendingTxCount > 0)
        && report.stuckCleared !== true
        && !(previous.kind === 'gas_out' && gas.gasOut === null)
        && !(previous.kind === 'failed' && report.epochOnChain === true))
    // Neither a submit with nothing to send nor an RPC error proves that sending works again.
    const endedUnproven = (kind === 'rpc_error' || (kind === 'ok' && report.idle === true && report.stuckCleared !== true))
      && (previous.endedUnproven === true || previous.kind === 'failed')
    return {
      ...(report.epoch ? {
        epoch: epochHealth(current.epoch, {
          ...report.epoch,
          unsubmittedModels: report.unsubmittedModels,
          runsReadAt: report.runsReadAt,
          ...(report.confirmations !== undefined ? {
            confirmations: report.confirmations,
            confirmationCheckedAt: report.confirmationCheckedAt,
            confirmationChainNow: report.confirmationChainNow,
          } : {}),
        }, now),
      } : {}),
      submit: {
        ...(stands ? previous : {
          ok: kind === 'ok',
          kind,
          consecutiveStuckTicks: kind === 'stuck_tx' ? previous.consecutiveStuckTicks + 1 : 0,
          consecutiveRpcErrors: kind === 'rpc_error' ? previous.consecutiveRpcErrors + 1 : 0,
          // Kept across an RPC error, so the next submit with nothing to send still checks the stuck transaction.
          pendingTxCount: report.pendingTxCount ?? (kind === 'stuck_tx' ? 1 : kind === 'rpc_error' ? previous.pendingTxCount : 0),
          // A submit with nothing to send checked the earlier sender, whoever signs now.
          pendingTxFrom: report.idle || kind === 'rpc_error' ? previous.pendingTxFrom : gas.auditorAddress,
          message: kind === 'ok' ? null : kind === 'stuck_tx' ? STUCK_MESSAGE : worst ? healthMessage(worst.error) : null,
          ...(endedUnproven ? { endedUnproven: true as const } : {}),
        }),
        at: now,
        ...gas,
        unsentPreviousEpoch: expired ? null : settled ? { ...lost, settled: true } : lost,
      },
    }
  }, at)
}

/**
 * After a submit that records no health of its own (`--run-id`, `--keystore`): drops the models listed `before`
 * it that have no result left to send, so what it sent is not still reported as unsubmitted. That is every one once the
 * epoch's submission record covers every run. Otherwise it is each model whose results are all from covered runs or
 * from those `sent` prepared, and none of them is left: an older run whose results a newer one replaced holds nothing back.
 * A model a run listed again since `before` has a newer result, so it stays.
 */
export async function clearSubmittedModels(
  evidenceDir: string, before: Pick<EpochHealth, 'epoch' | 'unsubmittedModels' | 'unsubmittedAddedAt'>, sent: Pick<SubmitReport, 'runIds' | 'unsubmittedModels'> = {},
): Promise<void> {
  const { epoch, unsubmittedModels: models } = before
  if (models.length === 0) return
  let left: ReadonlySet<string>
  try {
    left = await modelsLeftToSend(evidenceDir, epoch, models, sent)
  } catch {
    return
  }
  const cleared = new Set(models.map((model) => model.toLowerCase()).filter((model) => !left.has(model)))
  if (cleared.size === 0) return
  const addedAt = (health: typeof before, model: string) => health.unsubmittedAddedAt?.[model.toLowerCase()] ?? 0
  await updateVerifierHealth(evidenceDir, ({ epoch: current }) => (current?.epoch === epoch ? {
    epoch: {
      ...current,
      unsubmittedModels: current.unsubmittedModels.filter((model) => (
        !cleared.has(model.toLowerCase()) || addedAt(current, model) > addedAt(before, model)
      )),
    },
  } : null))
}

/** Which of `models` still have a result no submit sent, in lower case. */
async function modelsLeftToSend(
  evidenceDir: string, epoch: string, models: readonly string[], sent: Pick<SubmitReport, 'runIds' | 'unsubmittedModels'>,
): Promise<Set<string>> {
  const unsent = await unsentEpochRuns(evidenceDir, epoch)
  if (unsent === null) return new Set()
  // Nothing was prepared, so nothing says which model's results are on-chain.
  if (!sent.runIds || !sent.unsubmittedModels) return new Set(models.map((model) => model.toLowerCase()))
  const left = new Set(sent.unsubmittedModels.map((model) => model.toLowerCase()))
  const uncovered = new Set(unsent.runIds.filter((runId) => !sent.runIds!.includes(runId)))
  const state = await loadEpochState(evidenceDir, epoch)
  for (const cell of [...state.cells.values(), ...state.reportCells?.values() ?? []]) {
    const waits = cell.state === 'pending_extension' || heldForConfirmationRecheck(cell)
      || (cell.result !== null && isSubmittableResult(cell.result) && uncovered.has(cell.runId))
    if (waits) left.add(cell.model.toLowerCase())
  }
  return left
}

// ── watch ───────────────────────────────────────────────────────────────

/** Records a step of `watch` that exited with an error without recording its own outcome, e.g. a crash. */
export async function recordStepExit(
  evidenceDir: string, step: 'run' | 'submit', code: number, startedAt: number, now = Date.now(),
): Promise<void> {
  if (code === 0) return
  const section = (await readVerifierHealth(evidenceDir))?.[step]
  if (section && section.at >= startedAt) return
  const error = new Error(`verifier ${step} exited with ${code} before it recorded a result; see the output of verifier watch`)
  if (step === 'run') await recordRunHealth(evidenceDir, { failedModels: new Map(), depositShortfall: null, error }, now)
  else await recordSubmitHealth(evidenceDir, { errors: [{ error }] }, now)
}
