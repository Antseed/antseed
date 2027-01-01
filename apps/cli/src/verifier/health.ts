/**
 * `<evidence>/health.json`: one small snapshot of how the verifier on this host is doing, written by
 * `verifier watch`, `run`, `submit` and `exchange` and read by the gateway's alerts (`gateway/alerts/verifier.ts`).
 * Writing it never breaks an audit or a submit: every write is best effort.
 */
import { join } from 'node:path'
import { ANTSEED_BUYER_FAULT_ERROR_CODE } from '@antseed/node'
import { ReceiptWaitTimeoutError } from '@antseed/node/payments'
import { acquirePidFileLock, isPidFileLocked, LockHeldError, writeJsonAtomic, type FileLock } from './atomic-files.js'
import { markUnsentReported, unsentEpochRuns, unsentEpochRunsMessage, unsentEpochRunsSummary } from './epoch-submission-record.js'
import { failureBlame } from './failure-blame.js'
import {
  isVerifierWatchChild, isWatchTickActive, LOW_GAS_WEI, readVerifierHealth, readVerifierHealthFile, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierHealthPath, verifierRunLockPath, verifierWatchLockPath,
  type ConfirmationScan, type EpochHealth, type RunHealth, type RunHealthKind, type SubmitHealth, type SubmitHealthKind, type VerifierHealthV1, type WatchHealth,
} from './health-snapshot.js'
import { PinnedProviderMismatchError } from './errors.js'
import { ReferenceEndpointError } from './model-reference.js'
import type { ModelVerificationFailure, ModelVerificationTargetResult } from './model-run.js'
import type { VerificationOutcomeReasonCode } from './outcome-reason.js'
import { PreRunError } from './pre-run-checks.js'
import { asError, sleep } from './utils.js'

export {
  isVerifierWatchChild, isWatchTickActive, LOW_GAS_WEI, readVerifierHealth, readVerifierHealthFile, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierHealthPath, verifierRunLockPath, verifierWatchLockPath,
  type ConfirmationScan, type EpochHealth, type RunHealth, type RunHealthKind, type SubmitHealth, type SubmitHealthKind, type VerifierHealthV1, type WatchHealth,
}

const HEALTH_LOCK_ATTEMPTS = 40
const HEALTH_LOCK_RETRY_MS = 25

/** The snapshot's lock, held for one read and write. Throws when it stays taken: a write without it could undo the holder's. */
async function lockHealth(evidenceDir: string): Promise<FileLock> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await acquirePidFileLock(join(evidenceDir, '.health.lock'))
    } catch (error) {
      if (!(error instanceof LockHeldError) || attempt >= HEALTH_LOCK_ATTEMPTS) throw error
      await sleep(HEALTH_LOCK_RETRY_MS)
    }
  }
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
      await lock.release()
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
    const notice = { epoch: previousEpoch, summary: unsentEpochRunsSummary(unsent) }
    if (await persistNotice(evidenceDir, notice)) await markUnsentReported(evidenceDir, previousEpoch)
    return notice
  } catch {
    return null
  }
}

/** Walks `error` and up to four chained `.cause` objects without risking cycles. */
function* errorCauses(error: unknown): Generator<object> {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    yield current
    current = (current as { cause?: unknown }).cause
  }
}

/**
 * Why something failed, for the snapshot and the alerts made from it: one of a few fixed reasons, else `otherwise`. An
 * error's own text can hold upstream bodies, seller ids, paths or keys, so it stays in the output and the verifier's logs.
 */
export function healthReason(error: unknown, otherwise: string): string {
  for (const cause of errorCauses(error)) {
    if (cause instanceof ReferenceEndpointError) return `reference endpoint HTTP ${cause.status}`
    if (cause instanceof PinnedProviderMismatchError) return 'the reference endpoint answered from a provider outside the pinned ones'
  }
  return isRpcError(error) ? 'the Base RPC did not answer' : otherwise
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

/** Records the current epoch; what is known about its submissions and confirmations is kept within the epoch. A late write of an older epoch changes nothing. */
export function epochHealth(
  current: EpochHealth | undefined,
  next: Pick<EpochHealth, 'epoch' | 'endsAt'> & {
    unsubmittedModels?: readonly string[]
    /** Unix ms when the submit that reports `unsubmittedModels` read the epoch's runs: models a run added since are kept. */
    runsReadAt?: number
    addUnsubmittedModels?: readonly string[]
    /** Omitted without a scan. */
    confirmation?: ConfirmationScan
  },
  now = Date.now(),
): EpochHealth {
  // A submit that began in an earlier epoch can end after a run recorded this one.
  if (current && epochsApart(next.epoch, current.epoch) > 0n) return current
  const known = current?.epoch === next.epoch ? current : undefined
  const unsubmittedAddedAt = { ...known?.unsubmittedAddedAt }
  const { runsReadAt = Infinity, addUnsubmittedModels = [] } = next
  const kept = (known?.unsubmittedModels ?? [])
    .filter((model) => next.unsubmittedModels === undefined || (unsubmittedAddedAt[model.toLowerCase()] ?? 0) >= runsReadAt)
  for (const model of addUnsubmittedModels) unsubmittedAddedAt[model.toLowerCase()] = now
  const unsubmittedModels: string[] = []
  for (const model of [...next.unsubmittedModels ?? [], ...kept, ...addUnsubmittedModels]) {
    if (!unsubmittedModels.some((entry) => entry.toLowerCase() === model.toLowerCase())) unsubmittedModels.push(model)
  }
  const scanned = known?.confirmation ?? null
  // A run and a submit can scan side by side: the one that looked first may write last, and knows less.
  const newer = next.confirmation !== undefined && next.confirmation.checkedAt >= (scanned?.checkedAt ?? 0)
  return { epoch: next.epoch, endsAt: next.endsAt, unsubmittedModels, unsubmittedAddedAt, confirmation: newer ? next.confirmation! : scanned }
}

// ── run ─────────────────────────────────────────────────────────────────

/** What a run's audits say the operator has to fix. */
export interface RunAuditProblems {
  /** Models that were not audited, or whose audits failed for more than a seller's own failure, each with a fixed reason. */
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

const AUDITOR_FAILURE = 'an audit could not complete on the auditor side'

const AUDITOR_FAILURES: Partial<Record<VerificationOutcomeReasonCode, string>> = {
  payment_lock_timeout: 'a payment channel stayed locked',
  policy_rejected: "the buyer's routing policy refused a seller",
  reputation_below_minimum: "the buyer's routing policy refused a seller",
}

/** `healthReason` for a failed audit, which reaches here as text: only the reference endpoint's status is taken from it. */
function auditFailureReason({ reason, outcomeReason }: ModelAuditOutcomeLike['failures'][number]): string {
  const status = /\breference endpoint (\d{3})\b/.exec(reason)?.[1]
  return status ? `reference endpoint HTTP ${status}` : (outcomeReason && AUDITOR_FAILURES[outcomeReason.code]) ?? AUDITOR_FAILURE
}

/** Records one model's operator-actionable problems into `into`, preserving first shortfall and latest per-model reason. */
export function addModelAuditProblems(into: RunAuditProblems, { model, results, failures }: ModelAuditOutcomeLike): void {
  // The only 402 the buyer answers itself is for its deposits. Its marker is scrubbed from what a seller sends
  // (`sanitizePeerBuyerFaultMarker`), so a seller cannot fake one.
  const unpaid = [...results, ...failures].find(({ outcomeReason }) => (
    outcomeReason?.providerCode === ANTSEED_BUYER_FAULT_ERROR_CODE && outcomeReason.upstreamStatus === 402
  ))
  if (unpaid) into.depositShortfall ??= 'the buyer refused a request because its USDC deposit does not cover it; add to it with antseed buyer deposit'
  const failure = failures.find((entry) => (
    entry.agentId !== null && failureBlame(entry.outcomeReason, entry.reason, entry.notStartedBy) !== 'seller'
  ))
  if (failure) into.failedModels.set(model, auditFailureReason(failure))
  else if (results.some(isAuditorCausedUndecided)) into.failedModels.set(model, AUDITOR_FAILURE)
}

/**
 * Whether the run that stopped with `error` is not the data dir's run: another one, or a submit that is publishing,
 * holds it. A run can stop before it tries the lock, and its own is released by the time this is asked.
 */
async function anotherRunActive(evidenceDir: string, error: unknown): Promise<boolean> {
  return error instanceof LockHeldError || await isPidFileLocked(verifierRunLockPath(evidenceDir)).catch(() => false)
}

/** The buyer's deposit covers the audits about to start. Only this ends a shortfall, not a run that never read the deposit. */
export async function recordDepositSufficient(evidenceDir: string): Promise<void> {
  await updateVerifierHealth(evidenceDir, ({ run }) => (run?.depositShortfall ? { run: { ...run, depositShortfall: null } } : null))
}

/** A run that waits for free deposit is short of it now, not only once it ends. The run's last outcome stands. */
export async function recordDepositPause(evidenceDir: string, depositShortfall: string): Promise<void> {
  await updateVerifierHealth(evidenceDir, ({ run }) => ({
    run: {
      ...(run ?? { at: 0, ok: true, kind: 'ok', consecutiveRpcErrors: 0, message: null, failedModels: [] }), depositShortfall,
    },
  }))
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
  const [first] = failedModels
  const problem = depositShortfall ?? (error !== undefined ? healthReason(error, 'the run stopped with an error')
    : first ? `${first[0]}: ${first[1]}${failedModels.size > 1 ? ` (and ${failedModels.size - 1} more model(s))` : ''}` : null)
  await updateVerifierHealth(evidenceDir, ({ run, epoch }) => {
    const shortfall = depositShortfall ?? run?.depositShortfall ?? null
    const recorded = kind === 'ok' && shortfall ? 'deposit_shortfall' : kind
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
        message: busy ? null : problem ?? shortfall,
        failedModels: [...failedModels.keys()],
        depositShortfall: shortfall,
        ...(epoch ? { epoch: epoch.epoch } : {}),
      },
    }
  }, now)
}

// ── submit ──────────────────────────────────────────────────────────────

/** Which step of `verifier submit` threw; `held` when nothing did, but some results wait for the next submit. */
export type SubmitErrorStage = 'publish' | 'transaction' | 'held' | 'exchange' | 'other'

export interface SubmitStageError {
  stage: SubmitErrorStage
  /** The model it stopped, when only one. */
  model?: string
  error: unknown
}

const SUBMIT_REASONS: Record<SubmitErrorStage, string> = {
  publish: 'the audit evidence could not be published to IPFS',
  transaction: 'the submission transaction failed',
  held: 'some results are not sent yet; the next submit prepares them again',
  exchange: 'an exchange with the other auditors failed',
  other: 'the submit stopped with an error',
}

/** What one submit learned, filled in as it goes and recorded when it ends (`recordSubmitHealth`). */
/** The first confirmation to end over several contracts' scans; undefined, so the last known one stays, unless all of them were read. */
export function earliestConfirmation(scans: ReadonlyArray<ConfirmationScan | undefined>): ConfirmationScan | undefined {
  return scans.includes(undefined) ? undefined
    : scans.reduce((first, scan) => (scan!.endsAt !== null && (!first || first.endsAt === null || scan!.endsAt < first.endsAt) ? scan : first), scans[0])
}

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
  /** This was a `verifier exchange`. It changes a submit's outcome only where it proves something, and looks past the models (lower case) a run is working on. */
  exchange?: { workingModels: ReadonlySet<string> }
  /** Unix ms before it read the epoch's runs. */
  runsReadAt?: number
  /** Its latest scan for the confirmations still waiting for this auditor. */
  confirmation?: ConfirmationScan
  auditorAddress?: string | null
  /** True when `submit` is signing with the buyer hot wallet rather than a separate auditor keystore. */
  auditorUsesBuyerIdentity?: boolean
  /** Read once, when the submit ends; never while a transaction may still be unmined, as its gas is not paid yet. */
  ethBalanceWei?: bigint | null
  /** Transactions still pending, so nothing (more) was sent. */
  pendingTxCount?: number
  /** A transaction went through now. */
  sent?: boolean
  /** Nothing was sent because all of this epoch's results are on-chain already. */
  epochOnChain?: boolean
  unsentPreviousEpoch?: SubmitHealth['unsentPreviousEpoch']
}

/** Whether the RPC refused a transaction, unsent, because the wallet cannot pay for its gas. */
export function isOutOfGas(error: unknown): boolean {
  return errorCodes(error).includes('INSUFFICIENT_FUNDS') || /\binsufficient funds\b/i.test(asError(error).message)
}

function submitErrorKind({ stage, model, error }: SubmitStageError): { kind: SubmitHealthKind; message: string } {
  if (error instanceof ReceiptWaitTimeoutError) return { kind: 'stuck_tx', message: STUCK_MESSAGE }
  // A 402 of the publication service is no lack of ETH.
  const gasOut = stage === 'transaction' && isOutOfGas(error)
  const reason = gasOut ? 'the auditor wallet cannot pay for gas' : healthReason(error, SUBMIT_REASONS[stage])
  return { kind: gasOut ? 'gas_out' : isRpcError(error) ? 'rpc_error' : 'failed', message: model ? `${model}: ${reason}` : reason }
}

const SUBMIT_FAILURE_PRIORITY: readonly SubmitHealthKind[] = ['gas_out', 'failed', 'stuck_tx', 'rpc_error']

/** The error the operator has to act on first, by severity order. */
function primarySubmitFailure(errors: readonly SubmitStageError[]): ReturnType<typeof submitErrorKind> | undefined {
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
  ethBalanceWei: null, auditorAddress: null, gasOut: null, unsentPreviousEpoch: null,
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
): Pick<SubmitHealth, 'ethBalanceWei' | 'auditorAddress' | 'usesBuyerIdentity' | 'gasOut'> {
  const auditorAddress = report.auditorAddress ?? previous.auditorAddress
  const usesBuyerIdentity = report.auditorAddress ? report.auditorUsesBuyerIdentity : previous.usesBuyerIdentity
  const sameAuditor = auditorAddress === previous.auditorAddress
  const fresh = report.ethBalanceWei ?? null
  const enough = fresh !== null && fresh >= LOW_GAS_WEI
  const gasOut = sameAuditor ? previous.gasOut : null
  // A send that went through paid for its gas, whatever else in the batch failed, once enough is left.
  const over = (report.sent === true && (kind === 'ok' || enough))
    || (enough && gasOut?.balanceWei != null && fresh > BigInt(gasOut.balanceWei))
  return {
    // A send spent some of the last balance, so without a new reading it is not known.
    ethBalanceWei: fresh?.toString() ?? (sameAuditor && report.sent !== true ? previous.ethBalanceWei : null),
    auditorAddress,
    ...(usesBuyerIdentity ? { usesBuyerIdentity: true } : {}),
    gasOut: kind === 'gas_out' ? { balanceWei: fresh?.toString() ?? null } : over ? null : gasOut,
  }
}

/** The exchange and the submit of one watch tick follow each other: what stops both counts as one failure. */
const SAME_TRY_MS = 5 * 60_000

/** The report's unsubmitted models, with those known before that the exchange did not look at. */
function unsubmittedNow({ epoch, unsubmittedModels, exchange }: SubmitReport, known: EpochHealth | undefined): string[] | undefined {
  if (!unsubmittedModels || !exchange || known?.epoch !== epoch?.epoch) return unsubmittedModels
  return [...unsubmittedModels, ...known!.unsubmittedModels.filter((model) => exchange.workingModels.has(model.toLowerCase()))]
}

/** Whether an exchange without an error ends the failure recorded last: its own, or one that what it did disproves. */
function exchangeEnds(previous: SubmitHealth, sent: boolean): boolean {
  if (previous.kind === 'failed') return previous.exchangeFailedAt !== undefined
  return sent || (previous.kind === 'rpc_error' && previous.pendingTxCount === 0)
}

export async function recordSubmitHealth(evidenceDir: string, report: SubmitReport, now = Date.now()): Promise<void> {
  await updateVerifierHealth(evidenceDir, (current) => {
    const previous = current.submit ?? IDLE_SUBMIT
    const known = previous.unsentPreviousEpoch
    const reported = report.unsentPreviousEpoch
    // As in `epochHealth`: a late submit does not bring back the notice of an earlier epoch.
    const lost = reported && known && epochsApart(reported.epoch, known.epoch) > 0n ? known : reported ?? known
    if (report.skipped) {
      if (!current.submit && !report.unsentPreviousEpoch) return null
      return { submit: { ...previous, at: now, unsentPreviousEpoch: lost } }
    }
    const worst = primarySubmitFailure(report.errors)
    const kind = worst?.kind ?? (report.pendingTxCount ? 'stuck_tx' : 'ok')
    const expired = !report.unsentPreviousEpoch && lost !== null
      && report.epoch !== undefined && lostEpochNoticeExpired(lost.epoch, report.epoch.epoch)
    const settled = !report.unsentPreviousEpoch && lost !== null
      && report.epoch !== undefined && epochsApart(lost.epoch, report.epoch.epoch) > 0n
      && kind === 'ok' && (report.sent === true || report.epochOnChain === true)
    const gas = nextSubmitGasState(previous, report, kind)
    const isSameTry = (report.exchange || previous.exchangeFailedAt !== undefined) && now - (previous.exchangeFailedAt ?? previous.at) < SAME_TRY_MS
    const tries = (count: number) => (isSameTry ? Math.max(1, count) : count + 1)
    // A submit's own failure stays its own, and an exchange that did nothing says nothing about it.
    const outlastsExchange = report.exchange !== undefined && (kind === 'ok'
      ? previous.ok || !exchangeEnds(previous, report.sent === true)
      : kind === 'failed' && previous.kind === 'failed' && previous.exchangeFailedAt === undefined)
    // An RPC error hides no open failure.
    const stands = outlastsExchange || (kind === 'rpc_error' && previous.kind === 'failed')
      || (report.idle === true && kind === 'ok' && !previous.ok && (previous.kind !== 'rpc_error' || previous.pendingTxCount > 0)
        && report.stuckCleared !== true
        && !(previous.kind === 'gas_out' && gas.gasOut === null)
        && !(previous.kind === 'failed' && report.epochOnChain === true))
    return {
      ...(report.epoch ? {
        epoch: epochHealth(current.epoch, {
          ...report.epoch, unsubmittedModels: unsubmittedNow(report, current.epoch), runsReadAt: report.runsReadAt, confirmation: report.confirmation,
        }, now),
      } : {}),
      submit: {
        ...(stands ? previous : {
          ok: kind === 'ok',
          kind,
          consecutiveStuckTicks: kind === 'stuck_tx' ? tries(previous.consecutiveStuckTicks) : 0,
          consecutiveRpcErrors: kind === 'rpc_error' ? tries(previous.consecutiveRpcErrors) : 0,
          // Kept across an RPC error, so the next submit with nothing to send still checks the stuck transaction.
          pendingTxCount: report.pendingTxCount ?? (kind === 'stuck_tx' ? 1 : kind === 'rpc_error' ? previous.pendingTxCount : 0),
          // A submit with nothing to send checked the earlier sender, whoever signs now.
          pendingTxFrom: report.idle || kind === 'rpc_error' ? previous.pendingTxFrom : gas.auditorAddress,
          message: kind === 'ok' ? null : worst?.message ?? STUCK_MESSAGE,
          ...(report.exchange && kind !== 'ok' ? { exchangeFailedAt: isSameTry ? previous.exchangeFailedAt ?? now : now } : {}),
        }),
        at: now,
        ...gas,
        unsentPreviousEpoch: expired ? null : settled ? { ...lost, settled: true } : lost,
      },
    }
  }, now)
}

// ── watch ───────────────────────────────────────────────────────────────

/** Records a step of `watch` that exited with an error without recording its own outcome, e.g. a crash. */
export async function recordStepExit(
  evidenceDir: string, step: 'run' | 'submit', code: number, startedAt: number, now = Date.now(),
): Promise<void> {
  if (code === 0) return
  const section = (await readVerifierHealth(evidenceDir))?.[step]
  if (section && section.at >= startedAt) return
  const error = new Error(`verifier ${step} exited with ${code} before it recorded a result`)
  if (step === 'run') await recordRunHealth(evidenceDir, { failedModels: new Map(), depositShortfall: null, error }, now)
  else await recordSubmitHealth(evidenceDir, { errors: [{ stage: 'other', error }] }, now)
}
