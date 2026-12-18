/**
 * `<evidence>/health.json`: one small snapshot of how the verifier on this host is doing, written by
 * `verifier watch`, `run` and `submit` and read by the gateway's alerts (`gateway/alerts/verifier.ts`).
 * Writing it never breaks an audit or a submit: every write is best effort.
 */
import { join } from 'node:path'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { ANTSEED_BUYER_FAULT_ERROR_CODE } from '@antseed/node'
import { ReceiptWaitTimeoutError, serviceHash } from '@antseed/node/payments'
import { redactUrlsIn } from '../proxy/chain-rpc.js'
import { acquirePidFileLock, isPidFileLockHeld, LockHeldError, readJsonIfExists, writeJsonAtomic, type FileLock } from './atomic-files.js'
import { readVerifierRunManifest, readVerifierStatus, writeVerifierStatus, type VerifierStatusV1 } from './audit-artifacts.js'
import { failureBlame } from './failure-blame.js'
import type { ModelVerificationFailure, ModelVerificationTargetResult } from './model-run.js'
import { sanitizeOutcomeSummary } from './outcome-reason.js'
import { PreRunError } from './pre-run-checks.js'
import { emptyAuditCostSummary } from './proxy-evidence.js'
import { asError, sleep } from './utils.js'

export interface WatchHealth {
  pid: number
  intervalMs: number
  startedAt: number
  lastTickStartedAt: number
  /** The end of the last finished tick; null before the first one. */
  lastTickFinishedAt: number | null
  /** Last meaningful audit/build progress during an active tick; reset when a new tick starts. */
  lastProgressAt?: number | null
  tickCount: number
  /** Checksummed auditor address this watch session monitors when explicitly selected (`--auditor` or `--keystore`). */
  auditor?: string
  /** `--once`: its process is gone between ticks on purpose. */
  once?: true
}

export interface EpochHealth {
  epoch: string
  /** Unix seconds. */
  endsAt: number
  /** Models with results of this epoch that are not on-chain yet, as the latest submit saw it. */
  unsubmittedModels: string[]
  /** Seconds left, at `confirmationCheckedAt`, to answer the most urgent DIFF waiting for this auditor. */
  minConfirmationRemainingSec: number | null
  /** Unix ms. */
  confirmationCheckedAt: number | null
}

export type RunHealthKind = 'ok' | 'deposit_shortfall' | 'rpc_error' | 'failed'

export interface RunHealth {
  at: number
  ok: boolean
  kind: RunHealthKind
  consecutiveRpcErrors: number
  message: string | null
  failedModels: string[]
  depositShortfall: string | null
}

export type SubmitHealthKind = 'ok' | 'gas_out' | 'stuck_tx' | 'rpc_error' | 'failed'

export interface SubmitHealth {
  at: number
  ok: boolean
  kind: SubmitHealthKind
  consecutiveStuckTicks: number
  consecutiveRpcErrors: number
  pendingTxCount: number
  message: string | null
  /** The auditor's ETH on Base as a submit last read it; null when none has. */
  ethBalanceWei: string | null
  /** When `ethBalanceWei` was actually read from the chain; null before any read. */
  ethBalanceAt?: number | null
  auditorAddress: string | null
  /** True when `submit` fell back to the buyer signing identity instead of a separate auditor keystore. */
  usesBuyerIdentity?: boolean
  /** Active gas-out failure; stays set across unrelated errors until a send succeeds or a fresh balance exceeds it. */
  gasOut?: { at: number; balanceWei: string | null } | null
  /** Results of an earlier epoch that never reached the chain. */
  unsentPreviousEpoch: { epoch: string; summary: string; discoveredEpoch?: string } | null
}

/** Times are Unix ms unless a field says otherwise. */
export interface VerifierHealthV1 {
  version: 1
  updatedAt: number
  watch?: WatchHealth
  epoch?: EpochHealth
  run?: RunHealth
  submit?: SubmitHealth
}

/** Below this an auditor wallet counts as low on gas: 0.001 ETH. */
export const LOW_GAS_WEI = 1_000_000_000_000_000n

export function verifierEvidenceDir(config: { evidenceDir?: string } | undefined, dataDir: string): string {
  return config?.evidenceDir ?? join(dataDir, 'verifier', 'evidence')
}

export function verifierHealthPath(evidenceDir: string): string {
  return join(evidenceDir, 'health.json')
}

export function verifierWatchLockPath(evidenceDir: string): string {
  return join(evidenceDir, '.watch.lock')
}

export function verifierRunLockPath(evidenceDir: string): string {
  return join(evidenceDir, '.run.lock')
}

/** Reads and checks the snapshot's version; returns null when missing or another version, and throws on read/parse errors. */
export async function readVerifierHealthFile(evidenceDir: string): Promise<VerifierHealthV1 | null> {
  const value = await readJsonIfExists<VerifierHealthV1>(verifierHealthPath(evidenceDir))
  return value?.version === 1 ? value : null
}

/** The snapshot, or null when there is none this version can read. */
export async function readVerifierHealth(evidenceDir: string): Promise<VerifierHealthV1 | null> {
  return readVerifierHealthFile(evidenceDir).catch(() => null)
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

/** Whether `watch` is currently inside an unfinished tick. Shared by progress recording and stall checks. */
export function isWatchTickActive(watch: Pick<WatchHealth, 'lastTickStartedAt' | 'lastTickFinishedAt'>): boolean {
  return watch.lastTickFinishedAt === null || watch.lastTickStartedAt > watch.lastTickFinishedAt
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

async function writeVerifierHealthUpdate(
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

/** Merges the sections `change` returns into the snapshot, or skips writing when `change` returns null. Never throws. */
export async function updateVerifierHealth(
  evidenceDir: string, change: (current: VerifierHealthV1) => Partial<Omit<VerifierHealthV1, 'version' | 'updatedAt'>> | null, now = Date.now(),
): Promise<void> {
  await writeVerifierHealthUpdate(evidenceDir, change, now)
}

/**
 * Durably persists a newly discovered expired-epoch notice into `health.json` before marking the
 * epoch reported on disk, so an interrupted submit cannot drop the gateway alert.
 */
export async function recordUnsentPreviousEpoch(
  evidenceDir: string,
  notice: NonNullable<SubmitHealth['unsentPreviousEpoch']>,
  now = Date.now(),
): Promise<boolean> {
  return writeVerifierHealthUpdate(evidenceDir, (current) => ({
    submit: { ...(current.submit ?? IDLE_SUBMIT), unsentPreviousEpoch: notice },
  }), now)
}

const PROBE_BANK_UNUSABLE = /the probe bank for epoch (\d+) can't be used \(.*\);\s*move .+ aside and run again to build a new one/gi

/** The text of an error for the snapshot: one plain line, without URLs, local paths, tokens or keys. */
export function healthMessage(error: unknown): string {
  // ethers puts the whole request in `message` and the sentence in `shortMessage`.
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage
  const text = typeof error === 'string' ? error : typeof short === 'string' ? short : asError(error).message
  return sanitizeOutcomeSummary(redactUrlsIn(text)
    .replace(PROBE_BANK_UNUSABLE, "the probe bank for epoch $1 cannot be used; move the model's epoch probe bank folder aside and run again to build a new one")
    .replace(/`/g, '')
    .replace(/\b(?:https?|wss?|file):\/\/[^\s'"<>()]+/gi, '[url]')
    .replace(/(^|[\s('":=,])(?:~\/[^\s'",;:()[\]{}]*|\/(?:[^\s'",;:()[\]{}]+\/)+[^\s'",;:()[\]{}]*)/g, '$1[path]')
    .replace(/\b[A-Za-z]:\\[^\s'",;:()[\]{}]+/g, '[path]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b(?:0x)?[0-9a-f]{64,}\b/gi, '[redacted]'))
}

const RPC_CODES = new Set(['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'RPC_UNAVAILABLE'])

/** The codes of an error and its causes (ethers', `RpcUnavailableError`'s). */
function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (typeof code === 'string') codes.push(code)
    current = cause
  }
  return codes
}

/** Whether the chain could not be reached, as opposed to anything else that went wrong. */
export function isRpcError(error: unknown): boolean {
  return errorCodes(error).some((code) => RPC_CODES.has(code))
}

/** The chain could not be read, so nothing was audited. */
export class ChainUnreadableError extends Error {
  readonly code = 'RPC_UNAVAILABLE'
}

/** Seconds left to answer the most urgent confirmation this auditor can run, or null when none waits. */
export function minConfirmationDeadlineSeconds(
  pending: ReadonlyArray<{ mine: boolean; model: string; agentId: bigint; serviceHash?: string; turnEndsAt: number | null }>,
  targets: ReadonlyMap<string, ReadonlyMap<string, { service?: string }>>,
  epochEndsAt: number,
  nowSec: number,
): number | null {
  let earliest: number | null = null
  for (const entry of pending) {
    if (!entry.mine) continue
    const target = targets.get(entry.model)?.get(entry.agentId.toString())
    if (!target) continue
    if (target.service !== undefined) {
      if (!entry.serviceHash || entry.serviceHash.toLowerCase() !== serviceHash(target.service).toLowerCase()) continue
    }
    const remaining = Math.min(entry.turnEndsAt ?? Infinity, epochEndsAt) - nowSec
    if (earliest === null || remaining < earliest) earliest = remaining
  }
  return earliest
}

/** Records the current epoch; what is known about its submissions and confirmations is kept within the epoch. */
export function epochHealth(
  current: EpochHealth | undefined,
  next: Pick<EpochHealth, 'epoch' | 'endsAt'> & {
    unsubmittedModels?: string[]
    addUnsubmittedModels?: readonly string[]
    minConfirmationRemainingSec?: number | null
    /** Unix ms when `minConfirmationRemainingSec` was observed; defaults to `now`. */
    confirmationCheckedAt?: number
  },
  now = Date.now(),
): EpochHealth {
  const known = current?.epoch === next.epoch ? current : undefined
  const base = next.unsubmittedModels ?? known?.unsubmittedModels ?? []
  const unsubmittedModels = [...base]
  for (const model of next.addUnsubmittedModels ?? []) {
    if (!unsubmittedModels.some((entry) => entry.toLowerCase() === model.toLowerCase())) unsubmittedModels.push(model)
  }
  return {
    epoch: next.epoch,
    endsAt: next.endsAt,
    unsubmittedModels,
    ...(next.minConfirmationRemainingSec === undefined
      ? { minConfirmationRemainingSec: known?.minConfirmationRemainingSec ?? null, confirmationCheckedAt: known?.confirmationCheckedAt ?? null }
      : { minConfirmationRemainingSec: next.minConfirmationRemainingSec, confirmationCheckedAt: next.confirmationCheckedAt ?? now }),
  }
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

/** The operator's problems in a run's models. A failure of one seller, or a model nobody sells, is not one. */
export function runAuditProblems(models: ReadonlyArray<ModelAuditOutcomeLike>): RunAuditProblems {
  const problems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
  for (const model of models) addModelAuditProblems(problems, model)
  return problems
}

/**
 * Whether the run that stopped with `error` is not the data dir's run: another one, or a submit that is publishing,
 * holds it. A run can stop before it tries the lock, and its own is released by the time this is asked.
 */
async function anotherRunActive(evidenceDir: string, error: unknown): Promise<boolean> {
  return error instanceof LockHeldError || await isPidFileLockHeld(verifierRunLockPath(evidenceDir)).catch(() => false)
}

export async function recordRunHealth(
  evidenceDir: string, problems: RunAuditProblems & { error?: unknown }, now = Date.now(),
): Promise<void> {
  const { error, failedModels } = problems
  // Nothing is wrong with the verifier, and the run that has the data dir records its own outcome.
  const busy = error !== undefined && await anotherRunActive(evidenceDir, error)
  const depositShortfall = error instanceof PreRunError ? error.depositShortfall : problems.depositShortfall
  const kind: RunHealthKind = depositShortfall ? 'deposit_shortfall'
    : error !== undefined ? (isRpcError(error) ? 'rpc_error' : 'failed')
      : failedModels.size > 0 ? 'failed' : 'ok'
  const reasons = [...failedModels].map(([model, reason]) => `${model}: ${reason}`)
  const message = depositShortfall ?? (error !== undefined ? error : reasons.length > 0
    ? `${reasons[0]}${reasons.length > 1 ? ` (and ${reasons.length - 1} more model(s))` : ''}` : null)
  await updateVerifierHealth(evidenceDir, ({ run }) => ({
    run: busy && run ? { ...run, at: now } : {
      at: now,
      ok: busy || kind === 'ok',
      kind: busy ? 'ok' : kind,
      consecutiveRpcErrors: kind === 'rpc_error' ? (run?.consecutiveRpcErrors ?? 0) + 1 : 0,
      message: busy || message === null ? null : healthMessage(message),
      failedModels: [...failedModels.keys()],
      depositShortfall: depositShortfall ? healthMessage(depositShortfall) : null,
    },
  }), now)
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

/** What one submit learned, filled in as it goes and recorded when it ends (`recordSubmitHealth`). */
export interface SubmitReport {
  /** Nothing was tried (a dry run, or another submit has the data dir): the last outcome stands. */
  skipped?: boolean
  /** There was no run to submit, so nothing but the epoch was checked: an earlier failure still stands. */
  idle?: boolean
  /** What stopped it, or stopped some of its models. */
  errors: unknown[]
  epoch?: Pick<EpochHealth, 'epoch' | 'endsAt'>
  /** Authoritative epoch-wide unsubmitted models (set only after an epoch-wide reconciliation). */
  unsubmittedModels?: string[]
  /** Pending models from a scoped submit (`--run-id`), merged without clearing other runs' pending models. */
  addUnsubmittedModels?: string[]
  /** Updated confirmation deadline when this submit re-checked pending confirmations on-chain. */
  minConfirmationRemainingSec?: number | null
  /** Unix ms when `minConfirmationRemainingSec` was read, so slow sends do not stretch the deadline. */
  confirmationCheckedAt?: number
  auditorAddress?: string | null
  /** True when `submit` is signing with the buyer hot wallet rather than a separate auditor keystore. */
  auditorUsesBuyerIdentity?: boolean
  ethBalanceWei?: bigint | null
  /** Transactions still pending, so nothing (more) was sent. */
  pendingTxCount?: number
  /** Something of this epoch reached the chain. */
  sent?: boolean
  unsentPreviousEpoch?: SubmitHealth['unsentPreviousEpoch']
}

function submitErrorKind(error: unknown): SubmitHealthKind {
  if (error instanceof ReceiptWaitTimeoutError) return 'stuck_tx'
  if (errorCodes(error).includes('INSUFFICIENT_FUNDS') || /insufficient funds/i.test(asError(error).message)) return 'gas_out'
  return isRpcError(error) ? 'rpc_error' : 'failed'
}

const SUBMIT_FAILURE_PRIORITY: readonly SubmitHealthKind[] = ['gas_out', 'failed', 'stuck_tx', 'rpc_error']

/** The error the operator has to act on first, by severity order. */
function primarySubmitFailure(errors: readonly unknown[]): { error: unknown; kind: SubmitHealthKind } | undefined {
  const classified = errors.map((error) => ({ error, kind: submitErrorKind(error) }))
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

function nextSubmitGasState(
  previous: SubmitHealth,
  report: Pick<SubmitReport, 'auditorAddress' | 'auditorUsesBuyerIdentity' | 'ethBalanceWei' | 'sent'>,
  kind: SubmitHealthKind,
  stands: boolean,
  now: number,
): Pick<SubmitHealth, 'ethBalanceWei' | 'ethBalanceAt' | 'auditorAddress' | 'usesBuyerIdentity' | 'gasOut'> {
  const prevUsesBuyer = previous.usesBuyerIdentity === true
  const signerReported = report.auditorUsesBuyerIdentity !== undefined || report.auditorAddress !== undefined
  const usesBuyerIdentity = report.auditorUsesBuyerIdentity ?? (report.auditorAddress !== undefined ? false : prevUsesBuyer)
  const auditorAddress = usesBuyerIdentity ? null : (report.auditorAddress !== undefined ? report.auditorAddress : previous.auditorAddress)
  const sameAuditor = !signerReported || (usesBuyerIdentity === prevUsesBuyer && auditorAddress === previous.auditorAddress)
  const freshWei = report.ethBalanceWei ?? null
  const ethBalanceWei = freshWei !== null ? freshWei.toString() : (sameAuditor ? previous.ethBalanceWei : null)
  const ethBalanceAt = freshWei !== null ? now : (sameAuditor ? (previous.ethBalanceAt ?? null) : null)
  const previousGasOut = sameAuditor
    ? (previous.gasOut ?? (previous.kind === 'gas_out' ? { at: previous.at, balanceWei: previous.ethBalanceWei } : null))
    : null
  const toppedUpPastGasOut = freshWei !== null
    && freshWei >= LOW_GAS_WEI
    && (previousGasOut?.balanceWei != null
      ? (/^\d+$/.test(previousGasOut.balanceWei) && freshWei > BigInt(previousGasOut.balanceWei))
      : kind === 'ok')
  const gasOutCleared = (kind === 'ok' && report.sent === true) || toppedUpPastGasOut
  const gasOut = kind === 'gas_out'
    ? { at: now, balanceWei: ethBalanceWei }
    : stands || !gasOutCleared
      ? previousGasOut
      : null
  return {
    ethBalanceWei,
    ethBalanceAt,
    auditorAddress,
    ...(usesBuyerIdentity ? { usesBuyerIdentity: true } : {}),
    gasOut,
  }
}

export async function recordSubmitHealth(evidenceDir: string, report: SubmitReport, now = Date.now()): Promise<void> {
  await updateVerifierHealth(evidenceDir, (current) => {
    const previous = current.submit ?? IDLE_SUBMIT
    const lost = report.unsentPreviousEpoch ?? previous.unsentPreviousEpoch
    if (report.skipped) return { submit: { ...previous, at: now, unsentPreviousEpoch: lost } }
    const worst = primarySubmitFailure(report.errors)
    const kind = worst?.kind ?? (report.pendingTxCount ? 'stuck_tx' : 'ok')
    // Lost results are reported until this epoch's reach the chain, or the discovery epoch is over too.
    const expiredNotice = report.epoch !== undefined && lost !== null && (
      lost.discoveredEpoch !== undefined
        ? epochsApart(lost.discoveredEpoch, report.epoch.epoch) >= 1n
        : epochsApart(lost.epoch, report.epoch.epoch) > 1n
    )
    const reported = !report.unsentPreviousEpoch && lost !== null
      && ((kind === 'ok' && report.sent === true) || expiredNotice)
    const stands = report.idle === true && kind === 'ok' && !previous.ok && previous.kind !== 'rpc_error'
    const gas = nextSubmitGasState(previous, report, kind, stands, now)
    return {
      ...(report.epoch ? {
        epoch: epochHealth(current.epoch, {
          ...report.epoch,
          unsubmittedModels: report.unsubmittedModels,
          addUnsubmittedModels: report.addUnsubmittedModels,
          ...(report.minConfirmationRemainingSec !== undefined ? {
            minConfirmationRemainingSec: report.minConfirmationRemainingSec,
            confirmationCheckedAt: report.confirmationCheckedAt,
          } : {}),
        }, now),
      } : {}),
      submit: {
        ...(stands ? previous : {
          ok: kind === 'ok',
          kind,
          consecutiveStuckTicks: kind === 'stuck_tx' ? previous.consecutiveStuckTicks + 1 : 0,
          consecutiveRpcErrors: kind === 'rpc_error' ? previous.consecutiveRpcErrors + 1 : 0,
          pendingTxCount: report.pendingTxCount ?? (kind === 'stuck_tx' ? 1 : 0),
          message: kind === 'ok' ? null : kind === 'stuck_tx' ? STUCK_MESSAGE : worst ? healthMessage(worst.error) : null,
        }),
        at: now,
        ...gas,
        unsentPreviousEpoch: reported ? null : lost,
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
  const error = new Error(`verifier ${step} exited with ${code} before it recorded a result; see the output of verifier watch`)
  if (step === 'run') await recordRunHealth(evidenceDir, { failedModels: new Map(), depositShortfall: null, error }, now)
  else await recordSubmitHealth(evidenceDir, { errors: [error] }, now)
}
