import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { readJsonOrMoveAside, writeJsonAtomic } from './atomic-files.js'
import {
  epochDirectory,
  type ModelAuditSummaryV1,
  type VerifierRunManifestV1,
} from './audit-artifacts.js'
import {
  confirmationAnswers, confirmationCannotDecideOnRetry, readingsOfSummary, scopeConfirmation, type AuditCheckId, type CheckSlot, type ConfirmationIdentity,
} from './audit-checks.js'
import { epochRunManifests } from './epoch-overview.js'
import { auditDecision, latestExtension } from './close-call.js'
import { finalAuditVerdict, retiredRecheckResult } from './model-audit.js'
import type {
  ModelVerificationFailure,
  ModelVerificationSkip,
  ModelVerificationTargetResult,
} from './model-run.js'
import { addAuditCostSummaries, emptyAuditCostSummary } from './proxy-evidence.js'
import { billingCheckFlags, modelCheckFlag } from './publish/projection.js'
import { safeServiceSlug } from './slug.js'
import { normalized } from './utils.js'

export { failureBlame, type FailureBlame } from './failure-blame.js'
import { failureBlame, type FailureBlame, type ReasonLike } from './failure-blame.js'
import { EXTRA_QUESTIONS_PUBLISHED } from './outcome-reason.js'
import type { TestTimingConfig } from './test-timing.js'

/** Auditor failures that the same configuration repeats on every attempt, so they are not retried. */
const PERMANENT_AUDITOR_TEXT = [
  /outside your buyer routing policy/i,
]

/** Whether an auditor failure would repeat on every attempt this epoch (see `PERMANENT_AUDITOR_TEXT`). */
export function permanentAuditorFailure(reason: ReasonLike | null | undefined, text?: string | null): boolean {
  const summary = [reason?.summary ?? '', text ?? ''].join(' ')
  return PERMANENT_AUDITOR_TEXT.some((pattern) => pattern.test(summary))
}

export type EpochCellState =
  | 'same' | 'diff' | 'undetermined' | 'pending_extension' | 'failed' | 'skipped'
export type EpochCellAction = 'done' | 'retry' | 'extend' | 'audit'

/**
 * The report a confirmation answers, as one key: the service, the report's chain time and the tests it repeats. Null for
 * a result that confirms nothing.
 */
export function confirmationReportKey(result: { service: string; confirmsDiff?: boolean; confirming?: readonly string[]; confirmingReportedAt?: number }): string | null {
  if (!result.confirming) return null
  return reportKey(result.service, result.confirmingReportedAt, result.confirming)
}

/** The same key for a live report waiting for this auditor. */
export function reportKey(service: string, reportedAt: number | undefined, checks: readonly string[]): string {
  return [service.trim().toLowerCase(), reportedAt ?? '-', [...new Set(checks)].sort().join(',')].join('|')
}

export interface EpochCell {
  model: string
  peerId: string
  runId: string
  state: EpochCellState
  /**
   * Audits that count toward the seller's retries this epoch: results and failures, and skips found
   * at runtime, but not failures caused by the auditor (`auditorAttempts`).
   */
  attempts: number
  /** Audits this epoch that failed because of the auditor; they have their own limit. */
  auditorAttempts: number
  /** The auditor failure repeats on every attempt (`permanentAuditorFailure`), so it is not retried. */
  permanent: boolean
  /** When the run holding the cell's latest audit finished, in seconds; null when unknown. */
  lastAttemptAt: number | null
  blame: FailureBlame | null
  reason: string | null
  /** Set on a failed cell whose audit a test did not start (`ModelVerificationFailure.notStartedBy`): nothing was asked. */
  notStartedBy?: CheckSlot
  skipCode: string | null
  /** The result submitted for this cell, when there is one. */
  result: ModelVerificationTargetResult | null
  /** The seller agent and service of the cell's latest entry (result, failure or skip), when it names them. */
  agentId?: string
  service?: string
  action: EpochCellAction
  /** Set when the cell's retry or extra questions were given up (`RetryGiveUpV1`); its action is then `done`. */
  givenUp?: RetryGiveUpV1
  /** A `pending_extension` cell's close call, waiting for its extra questions. */
  pending?: ModelVerificationTargetResult
  /**
   * The report the cell's confirmation attempts are for (`confirmationReportKey`): its attempts, its cooldown and its
   * result answer that report only, never a newer one.
   */
  confirmationReport?: string
  /**
   * Set on a confirmation's close call whose extra questions were published (`RetryGiveUpV1` with
   * `confirmsDiff`): the cell is then an undecided confirmation attempt, audited again like a failed one.
   */
  extraQuestionsPublished?: RetryGiveUpV1
}

export interface EpochState {
  epoch: string
  manifests: VerifierRunManifestV1[]
  /** Each seller's latest state over everything this epoch: for the overview and the printed plan. */
  cells: Map<string, EpochCell>
  /** First looks only (no report named): what plans a seller with no report waiting for this auditor. */
  ordinaryCells?: Map<string, EpochCell>
  /**
   * One cell per seller and report it was confirmed for (`reportCellKey`): its result, attempts and spacing together,
   * a report starting at zero. What plans a confirmation of that report; another report's never answers or holds it.
   */
  reportCells?: Map<string, EpochCell>
}

/** The key of one seller's cell for one report (`confirmationReportKey`). */
export function reportCellKey(model: string, peerId: string, report: string): string {
  return `${epochCellKey(model, peerId)}\u0000${report}`
}

/** The report a summary row confirms, as its row names it (`confirming`, `confirmingReportedAt`). */
export function summaryConfirming(result: { confirming?: ConfirmationIdentity['checks']; confirmingReportedAt?: number }): ConfirmationIdentity | undefined {
  return result.confirming ? { checks: result.confirming, ...(result.confirmingReportedAt !== undefined ? { reportedAt: result.confirmingReportedAt } : {}) } : undefined
}

/**
 * The finished cell of a confirmation that answered two contracts' reports at once (`mergeConfirmationTargets`), one of
 * which is the report waiting now: once the other contract recorded its part, this contract's alone still waits, and the
 * result already made answers it. Submit reads it the same way (`confirmationAnswers`).
 */
export function sharedConfirmationCell(
  state: Pick<EpochState, 'reportCells'>, model: string, peerId: string,
  live: { service: string; firstChecks?: readonly AuditCheckId[]; firstReportedAt?: number },
): EpochCell | undefined {
  if (!live.firstChecks) return undefined
  const report = { checks: live.firstChecks, ...(live.firstReportedAt !== undefined ? { reportedAt: live.firstReportedAt } : {}) }
  const seller = `${epochCellKey(model, peerId)}\u0000`
  for (const [key, cell] of state.reportCells ?? []) {
    if (!key.startsWith(seller) || cell.action !== 'done' || !cell.result || normalized(cell.result.service) !== normalized(live.service)) continue
    const confirming = summaryConfirming(cell.result)
    const answers = [modelCheckFlag, billingCheckFlags].some((checkFlags) => {
      const scoped = scopeConfirmation(confirming, checkFlags)
      return scoped?.shared === true && confirmationAnswers(scoped, report)
    })
    if (answers) return cell
  }
  return undefined
}

/**
 * The epoch's runs split by the report each entry was made for: first looks apart, and each report's results,
 * failures and skips merged on their own (`mergeEpochRuns`), so each has its own result, attempts and spacing.
 */
export function splitEpochRuns(epoch: string, runs: readonly RunSummaries[], timing?: TestTimingConfig | null): { ordinary: Map<string, EpochCell>; reports: Map<string, EpochCell> } {
  const partitions = partitionRunsByReport(runs)
  const reports = new Map<string, EpochCell>()
  for (const [report, history] of partitions) {
    if (report === null) continue
    for (const [key, cell] of mergeEpochRuns(epoch, history, timing)) {
      reports.set(`${key}\u0000${report}`, { ...cell, confirmationReport: report })
    }
  }
  return { ordinary: mergeEpochRuns(epoch, partitions.get(null) ?? [], timing), reports }
}

/**
 * The runs' entries by the report each was made for (null: a first look), in one pass: each partition holds the runs
 * and summaries that have an entry of it, in their order, with those entries in their order. A run or summary without
 * an entry of a report is not in that report's partition: `mergeEpochRuns` reads entries only.
 */
function partitionRunsByReport(runs: readonly RunSummaries[]): Map<string | null, RunSummaries[]> {
  const keyOf = (entry: { service?: string; confirming?: readonly string[]; confirmingReportedAt?: number }): string | null => (
    typeof entry.service === 'string' ? confirmationReportKey(entry as { service: string }) : null
  )
  const partitions = new Map<string | null, RunSummaries[]>()
  for (const { manifest, summaries } of runs) {
    const ofRun = new Map<string | null, RunSummaries>()
    for (const summary of summaries) {
      const ofSummary = new Map<string | null, ModelAuditSummaryV1>()
      const copyFor = (key: string | null): ModelAuditSummaryV1 => {
        let copy = ofSummary.get(key)
        if (!copy) {
          copy = { ...summary, results: [], failures: [], skipped: [] }
          ofSummary.set(key, copy)
          let run = ofRun.get(key)
          if (!run) {
            run = { manifest, summaries: [] }
            ofRun.set(key, run)
            let history = partitions.get(key)
            if (!history) {
              history = []
              partitions.set(key, history)
            }
            history.push(run)
          }
          run.summaries.push(copy)
        }
        return copy
      }
      for (const entry of summary.results ?? []) copyFor(keyOf(entry)).results!.push(entry)
      for (const entry of summary.failures ?? []) copyFor(keyOf(entry)).failures!.push(entry)
      for (const entry of summary.skipped ?? []) copyFor(keyOf(entry)).skipped!.push(entry)
    }
  }
  return partitions
}

export function epochCellKey(model: string, peerId: string): string {
  return `${model.trim().toLowerCase()}\u0000${peerId.trim().replace(/^0x/i, '').toLowerCase()}`
}

/** Seller and unclear failures get this many audits per epoch (the first plus one retry). */
export const SELLER_FAILURE_ATTEMPTS = 2

/**
 * A seller or unclear failure is retried no sooner than this after the audit that failed, and
 * audits closer together than this count as one attempt. A retry minutes later would fail the same
 * way and use up the seller's only retry, but a model's results wait for its retries, so the wait
 * stays short. An outage longer than this ends the seller UNDETERMINED for the epoch.
 */
export const SELLER_RETRY_SPACING_SECONDS = 30 * 60

/**
 * Audits per epoch that may fail because of the auditor before the seller is left alone for the
 * epoch. Without a limit, a cause that lasts (a refusing buyer, an empty deposit) would audit the
 * same seller every run.
 */
export const AUDITOR_FAILURE_ATTEMPTS = 3

/**
 * Audits per epoch for a seller whose DIFF waits for this auditor's confirmation and whose audit
 * ended UNDETERMINED because of a failure. That UNDETERMINED is held and the seller audited again until
 * a SAME or DIFF, or the last attempt; submitted, it leaves the DIFF waiting for the next auditor.
 */
export const CONFIRMATION_ATTEMPTS = 2

/** A confirmation is audited again at least this long after its last attempt finished. */
export const CONFIRMATION_RECHECK_SPACING_SECONDS = 10 * 60

/**
 * When a seller or unclear failure may be audited again (seconds), or null when the cell is not
 * such a retry. Confirmation re-checks are spaced by `CONFIRMATION_RECHECK_SPACING_SECONDS` instead.
 * `timing` is a dry run's `verifier.testTiming` (`test-timing.ts`); without it, the rules' spacing.
 */
export function sellerRetryDueAt(
  cell: Pick<EpochCell, 'state' | 'action' | 'blame' | 'result' | 'attempts' | 'lastAttemptAt'> & Partial<Pick<EpochCell, 'confirmationReport'>>,
  timing?: TestTimingConfig | null,
): number | null {
  if (cell.action !== 'retry' || cell.lastAttemptAt === null) return null
  // A report's attempt that failed on the auditor's side waits a confirmation's spacing before it is tried again, so
  // it is not tried on every tick; any other failure on the auditor's side is retried at once, as before.
  if (cell.blame === 'auditor') {
    return cell.confirmationReport !== undefined ? cell.lastAttemptAt + (timing?.confirmationRecheckSpacingSeconds ?? CONFIRMATION_RECHECK_SPACING_SECONDS) : null
  }
  if (cell.state !== 'failed' && cell.state !== 'undetermined') return null
  if (cell.result?.confirmsDiff) return null
  return cell.lastAttemptAt + (timing?.sellerRetrySpacingSeconds ?? SELLER_RETRY_SPACING_SECONDS)
}

/**
 * When a seller's failed audit may run again, or null when it may run now. Automatic resumes (retry
 * cells of this epoch and interrupted runs) wait like a fresh retry, so an outage is not hit again
 * at once; only an explicit `--resume-run` repair skips the spacing.
 */
export function sellerRetryWaitUntil(
  cell: Pick<EpochCell, 'state' | 'action' | 'blame' | 'result' | 'attempts' | 'lastAttemptAt'> | undefined,
  nowSeconds: number,
  explicitResume: boolean,
  timing?: TestTimingConfig | null,
): number | null {
  if (!cell || explicitResume) return null
  const dueAt = sellerRetryDueAt(cell, timing)
  return dueAt !== null && dueAt > nowSeconds ? dueAt : null
}

/**
 * A retry or close call's extra questions that a run gave up, because the seller stopped listing the
 * model after its last audit. The cell keeps its result and only stops counting as work left, so the
 * model's audit window can close. It lasts while the cell has no newer audit, and until a run sees
 * the seller list the model again before the window closes.
 */
export interface RetryGiveUpV1 {
  model: string
  peerId: string
  displayName: string | null
  /** The cell's run and last attempt: a newer audit of the seller ends the give-up. */
  runId: string
  /** Null only on a close call whose extra questions were published and whose run's end is unknown. */
  lastAttemptAt: number | null
  attempts: number
  givenUpAt: string
  reason: string
  /**
   * A close call whose first audit was made on a question set a submit has since published: its extra
   * questions can never be asked. Never restored. Without `confirmsDiff` it is finished undecided and
   * submitted as UNDETERMINED; with it, it counts as an undecided confirmation attempt (`applyRetryGiveUps`).
   */
  extraQuestionsPublished?: true
  /** A first look's recovery given up (`recoveringFirstLooks`): its seller no longer offers the model. */
  recovery?: true
  /** The close call answered a DIFF waiting for this auditor's confirmation. */
  confirmsDiff?: true
}

interface RetryGiveUpsFileV1 {
  version: 1
  kind: 'antseed-verifier-retry-give-ups'
  epoch: string
  entries: RetryGiveUpV1[]
}

function retryGiveUpsPath(evidenceDir: string, epoch: string): string {
  return join(epochDirectory(evidenceDir, epoch), 'retry-give-ups.json')
}

export async function readRetryGiveUps(evidenceDir: string, epoch: string): Promise<RetryGiveUpV1[]> {
  const file = await readJsonOrMoveAside<RetryGiveUpsFileV1>(retryGiveUpsPath(evidenceDir, epoch), 'the list of retries given up')
  return file?.kind === 'antseed-verifier-retry-give-ups' && file.epoch === epoch ? file.entries : []
}

export async function writeRetryGiveUps(evidenceDir: string, epoch: string, entries: readonly RetryGiveUpV1[]): Promise<void> {
  const file: RetryGiveUpsFileV1 = { version: 1, kind: 'antseed-verifier-retry-give-ups', epoch, entries: [...entries] }
  await writeJsonAtomic(retryGiveUpsPath(evidenceDir, epoch), file)
}

/**
 * Marks the cells whose latest attempt was given up as done. A confirmation's close call whose extra
 * questions were published is not done: it becomes an undecided confirmation attempt, so it is held and
 * the seller audited again from the start, up to `CONFIRMATION_ATTEMPTS` (`heldForConfirmationRecheck`).
 */
export function applyRetryGiveUps(
  cells: Map<string, EpochCell>,
  entries: readonly RetryGiveUpV1[],
  /** The seller key of a cell key (report cells hold the report after it). */
  sellerOf: (key: string) => string = (key) => key,
): void {
  // The cells' keys by seller, once: `applyRetryGiveUp` replaces values and adds or removes no key.
  const keysBySeller = new Map<string, string[]>()
  for (const key of cells.keys()) {
    const seller = sellerOf(key)
    const keys = keysBySeller.get(seller)
    if (keys) keys.push(key)
    else keysBySeller.set(seller, [key])
  }
  for (const entry of entries) {
    for (const key of keysBySeller.get(epochCellKey(entry.model, entry.peerId)) ?? []) {
      applyRetryGiveUp(cells, key, entry)
    }
  }
}

function applyRetryGiveUp(cells: Map<string, EpochCell>, key: string, entry: RetryGiveUpV1): void {
  const cell = cells.get(key)
  // A first look's recovery given up: the cell keeps its result and is done; it is no longer waited for.
  if (cell && entry.recovery && cell.action === 'done' && cell.runId === entry.runId && cell.lastAttemptAt === entry.lastAttemptAt) {
    cells.set(key, { ...cell, givenUp: entry })
    return
  }
  if (!cell || cell.action === 'done' || cell.action === 'audit') return
  if (cell.runId !== entry.runId || cell.lastAttemptAt !== entry.lastAttemptAt) return
  if (entry.extraQuestionsPublished && entry.confirmsDiff && cell.state === 'pending_extension' && cell.pending) {
    // Its first look's own status stays (submit checks it against the evidence); the reason marks it undecided.
    const result: ModelVerificationTargetResult = { ...cell.pending, outcomeReason: EXTRA_QUESTIONS_PUBLISHED }
    const attempt: Omit<EpochCell, 'action'> = {
      ...cell, state: 'undetermined', result, blame: failureBlame(result.outcomeReason), permanent: false,
      reason: EXTRA_QUESTIONS_PUBLISHED.summary, extraQuestionsPublished: entry,
    }
    cells.set(key, { ...attempt, action: epochCellAction(attempt) })
    return
  }
  cells.set(key, { ...cell, action: 'done', givenUp: entry })
}

/**
 * What a run changes. With a fresh buyer peer list (`offersModel`), a retry is given up once it could
 * have run (the spacing after its last attempt has passed, so a brief disappearance costs nothing) and
 * the seller doesn't offer the model, or offers it but a run would skip it (`refusal`: priced above the
 * model's cap, under the reputation floor, without ResponseAuth): no run audits it again, so its retry would
 * otherwise hold the model's window open to the end of the epoch. Such a give-up ends when the seller offers
 * the model again and a run would audit it, unless the model's window has closed: `windowClosed` cells keep
 * theirs, since nothing audits them any more.
 * A close call whose extra questions were published (`extraQuestionsPublished`) is given up for good,
 * whatever the peer list says, like a close call in a closed window. Without a fresh peer list
 * (`offersModel` null) nothing else is given up or restored.
 */
export function decideRetryGiveUps(input: {
  cells: Iterable<EpochCell>
  nowSeconds: number
  offersModel: ((cell: EpochCell) => boolean) | null
  /** Why a run would skip the seller although it offers the model, or null when a run would audit it. */
  refusal?: (cell: EpochCell) => string | null
  windowClosed: (cell: EpochCell) => boolean
  extraQuestionsPublished?: (cell: EpochCell) => boolean
  /** A first look still to be recovered (`recoveringFirstLooks`): given up like a retry when its seller is gone. */
  recovering?: (cell: EpochCell) => boolean
  /** A dry run's `verifier.testTiming`; without it, the rules' retry spacing. */
  timing?: TestTimingConfig | null
}): { entries: RetryGiveUpV1[]; added: RetryGiveUpV1[]; restored: RetryGiveUpV1[] } {
  const entries: RetryGiveUpV1[] = []
  const added: RetryGiveUpV1[] = []
  const restored: RetryGiveUpV1[] = []
  for (const cell of input.cells) {
    // A confirmation attempt made from a published close call keeps its record (it is never restored).
    if (cell.extraQuestionsPublished) entries.push(cell.extraQuestionsPublished)
    if (cell.givenUp) {
      // A first look gets its retry back only while its window is open; a confirmation is no part of any window, so a
      // returning seller gets its report's retry back whether the model's window has closed or not.
      const windowAllows = cell.confirmationReport !== undefined || !input.windowClosed(cell)
      const auditable = input.offersModel?.(cell) === true && (input.refusal?.(cell) ?? null) === null
      if (!cell.givenUp.extraQuestionsPublished && auditable && windowAllows) restored.push(cell.givenUp)
      else entries.push(cell.givenUp)
      continue
    }
    if (cell.action === 'extend' && input.extraQuestionsPublished?.(cell)) {
      const entry: RetryGiveUpV1 = {
        model: cell.model,
        peerId: cell.peerId,
        displayName: cell.pending?.displayName ?? null,
        runId: cell.runId,
        lastAttemptAt: cell.lastAttemptAt,
        attempts: cell.attempts,
        givenUpAt: new Date(input.nowSeconds * 1_000).toISOString(),
        reason: 'its extra questions were published before they could be asked',
        extraQuestionsPublished: true,
        ...(cell.pending?.confirmsDiff ? { confirmsDiff: true as const } : {}),
      }
      entries.push(entry)
      added.push(entry)
      continue
    }
    if (!input.offersModel) continue
    const recovery = cell.action === 'done' && input.recovering?.(cell) === true
    if (cell.action !== 'retry' && cell.action !== 'extend' && !recovery) continue
    if (cell.lastAttemptAt === null) continue
    if (input.nowSeconds < cell.lastAttemptAt + (input.timing?.sellerRetrySpacingSeconds ?? SELLER_RETRY_SPACING_SECONDS)) continue
    const offers = input.offersModel(cell)
    const refusal = offers ? input.refusal?.(cell) ?? null : null
    if (offers && refusal === null) continue
    const due = cell.action === 'extend' ? 'extra questions were' : recovery ? 'new audit (its result cannot be sent) was' : 'retry was'
    const entry: RetryGiveUpV1 = {
      model: cell.model,
      peerId: cell.peerId,
      displayName: cell.result?.displayName ?? null,
      runId: cell.runId,
      lastAttemptAt: cell.lastAttemptAt,
      attempts: cell.attempts,
      givenUpAt: new Date(input.nowSeconds * 1_000).toISOString(),
      reason: refusal === null
        ? `its ${due} due and the buyer's peers show it no longer offers ${cell.model}`
        : `its ${due} due and a run would skip it: ${refusal}`,
      ...(recovery ? { recovery: true as const } : {}),
    }
    entries.push(entry)
    added.push(entry)
  }
  return { entries, added, restored }
}

/**
 * The cells a run considers giving up (`decideRetryGiveUps`): each seller's latest cell, and a report's cell still to be
 * audited again when the seller's latest cell reads done. The latest cell merges every entry of the seller, so with a
 * first look of it finished it is done, and a confirmation of a seller that no longer offers the model would never be
 * given up: it would wait, and hold its model's submit (`confirmationsHoldingSubmit`), to the end of the epoch.
 */
export function retryGiveUpCells(state: Pick<EpochState, 'cells' | 'reportCells'>): EpochCell[] {
  const reports = [...state.reportCells?.values() ?? []].filter((cell) => (cell.action === 'retry' || cell.action === 'extend' || cell.givenUp)
    && state.cells.get(epochCellKey(cell.model, cell.peerId))?.action === 'done')
  return [...state.cells.values(), ...reports]
}

/** Whether a cell is a confirmation's UNDETERMINED that is audited again before it is submitted. */
export function heldForConfirmationRecheck(cell: Pick<EpochCell, 'state' | 'action' | 'result' | 'attempts'>): boolean {
  return cell.state === 'undetermined' && cell.action === 'retry' && cell.result?.confirmsDiff === true
    && cell.attempts < CONFIRMATION_ATTEMPTS
}

/**
 * Whether an undecided confirmation that answers both contracts' reports decided one of them (`verdictOf`). That part is
 * a result of its own: the submission offers it whatever becomes of the open one (`openPartHeld`), so it is not lost
 * when the epoch ends or the auditor's own failures stop the attempts. While the confirmation is still to be asked
 * again, the whole model waits (`confirmationsHoldingSubmit`).
 */
export function partlyDecidedConfirmation(
  result: ModelVerificationTargetResult,
  /** The contracts asked about, by their check bits: whether one of them is decided. */
  contracts: ReadonlyArray<(check: AuditCheckId) => number> = [modelCheckFlag, billingCheckFlags],
): boolean {
  const open = auditDecision(result).audit.undecidedConfirmation
  if (!open) return false
  return contracts.some((checkFlags) => {
    const part = scopeConfirmation(summaryConfirming(result), checkFlags)
    return part !== undefined && !part.checks.some((check) => open.includes(check))
  })
}

/**
 * Whether an undecided confirmation has a part to send by itself: one contract's report decided, or a tokenizer
 * mismatch, which counts whatever the audit was made for (`projectBilling`).
 */
function hasDecidedPart(result: ModelVerificationTargetResult): boolean {
  return partlyDecidedConfirmation(result) || (summaryConfirming(result) !== undefined && readingsOfSummary(result).some((reading) => (
    reading.check === 'tokens' && reading.outcome === 'flag' && reading.inactive === undefined
  )))
}

/**
 * The cell a confirmation's attempts count in: the one of the report it was made for. A seller's merged cell also counts
 * its first looks and the attempts on other reports.
 */
export function confirmationCell(state: Pick<EpochState, 'reportCells'>, cell: EpochCell): EpochCell {
  const report = cell.result ? confirmationReportKey(cell.result) : null
  return (report !== null && state.reportCells?.get(reportCellKey(cell.model, cell.peerId, report))) || cell
}

/** The reason a result's attempt is blamed by: an undecided confirmation's own cause when it kept one, else its outcome. */
function blameReasonOf(result: ModelVerificationTargetResult): ModelVerificationTargetResult['outcomeReason'] {
  return result.undecidedCause ?? result.outcomeReason ?? null
}

export function epochCellAction(cell: Omit<EpochCell, 'action'>): EpochCellAction {
  switch (cell.state) {
    case 'same':
    case 'diff':
      return 'done'
    case 'pending_extension':
      return 'extend'
    case 'skipped':
      // A skip is decided before any request, so it is re-evaluated each run (a seller may have
      // lowered its price, or the model is advertised again). A report's runtime skips count as its attempts: they stop
      // at the confirmation limit like any other.
      if (cell.confirmationReport !== undefined && cell.attempts >= CONFIRMATION_ATTEMPTS) return 'done'
      return 'audit'
    case 'undetermined':
      // The retired DIFF self-recheck's UNDETERMINED cannot be submitted (`retiredRecheckResult`).
      if (cell.result && retiredRecheckResult(cell.result)) return 'audit'
      // A seller that answered and was simply too close to call is a finished UNDETERMINED: asking
      // again would only repeat it.
      if (!cell.result || !failedUndetermined(cell.result)) return 'done'
      // A close call whose extra questions failed is final too, unless a waiting DIFF depends on it:
      // a confirmation's failure is retried like one in its first set.
      // So is a confirmation for both contracts whose KBF V2 part decided after an extra set: a retry asks other questions
      // again (such an audit is not resumed), so it would pay twice and could replace the decided part.
      if (cell.result.extension && (!cell.result.confirmsDiff || partlyDecidedConfirmation(cell.result, [modelCheckFlag]))) return 'done'
      // A confirmation that a retry cannot decide (its open tests are carried as they are) is finished now.
      if ((cell.result.confirmsDiff || cell.confirmationReport !== undefined) && cell.result.outcomeReason?.code === 'confirmation_undecided'
        && confirmationCannotDecideOnRetry(cell.result)) return 'done'
      // falls through
    case 'failed':
      if (cell.blame === 'auditor') {
        // A report's attempts end only on the seller's side: the auditor's own failures (a reference route down, a
        // buyer routing policy) neither finish it nor count, so the report stays open while the seller has attempts.
        if (cell.confirmationReport !== undefined) return cell.attempts < CONFIRMATION_ATTEMPTS ? 'retry' : 'done'
        return !cell.permanent && cell.auditorAttempts < AUDITOR_FAILURE_ATTEMPTS ? 'retry' : 'done'
      }
      // A confirmation, or any attempt on a report (a failure names its report, not `confirmsDiff`), gets the
      // confirmation limit.
      return cell.attempts < (cell.result?.confirmsDiff || cell.confirmationReport !== undefined ? CONFIRMATION_ATTEMPTS : SELLER_FAILURE_ATTEMPTS) ? 'retry' : 'done'
  }
}

/**
 * Whether an UNDETERMINED came from a failure rather than from a seller that answered and was too
 * close to call: an outcome reason, or a last extra set whose answers lacked verified ResponseAuth.
 */
function failedUndetermined(result: ModelVerificationTargetResult): boolean {
  return Boolean(result.outcomeReason) || latestExtension(result)?.responseAuthVerified === false
}

interface RunSummaries {
  manifest: VerifierRunManifestV1
  summaries: ModelAuditSummaryV1[]
}

/**
 * Merges runs oldest first. The latest submittable result per (model, seller) wins; a close call
 * waiting for its extra questions replaces it only when nothing submittable came after. Failures
 * and skips fill cells without a result.
 */
export function mergeEpochRuns(epoch: string, runs: readonly RunSummaries[], timing?: TestTimingConfig | null): Map<string, EpochCell> {
  const retrySpacing = timing?.sellerRetrySpacingSeconds ?? SELLER_RETRY_SPACING_SECONDS
  interface Acc {
    model: string
    peerId: string
    runId: string
    attempts: number
    auditorAttempts: number
    /** When the last counted seller attempt finished (seconds), for `SELLER_RETRY_SPACING_SECONDS`. */
    countedAt: number | null
    lastAttemptAt: number | null
    result: ModelVerificationTargetResult | null
    resultRunId: string | null
    pending: { result: ModelVerificationTargetResult; runId: string } | null
    failure: { entry: ModelVerificationFailure; runId: string } | null
    skip: { entry: ModelVerificationSkip; runId: string } | null
    last: 'result' | 'pending' | 'failure' | 'skip'
    /** Audit IDs of the results already counted, so a confirmation's close call carried on counts once. */
    countedAuditIds: Set<string>
    confirmationReport: string | null
    /** The latest entry's seller agent and service. */
    agentId: string | null
    service: string | null
  }
  const acc = new Map<string, Acc>()
  const get = (model: string, peerId: string, runId: string): Acc => {
    const key = epochCellKey(model, peerId)
    let entry = acc.get(key)
    if (!entry) {
      entry = {
        model, peerId, runId, attempts: 0, auditorAttempts: 0, countedAt: null, lastAttemptAt: null,
        result: null, resultRunId: null,
        pending: null, failure: null, skip: null, last: 'skip', countedAuditIds: new Set(), confirmationReport: null, agentId: null, service: null,
      }
      acc.set(key, entry)
    }
    return entry
  }
  // The report the cell's latest keyed entry was for (a merge of one report's entries has only that one).
  const switchReport = (entry: Acc, report: string | null, row: { agentId?: string | null; service?: string }): void => {
    if (report !== null) entry.confirmationReport = report
    if (typeof row.agentId === 'string') entry.agentId = row.agentId
    if (typeof row.service === 'string') entry.service = row.service
  }
  for (const { manifest, summaries } of runs) {
    const finishedAt = Number.isFinite(Date.parse(manifest.completedAt)) ? Date.parse(manifest.completedAt) / 1_000 : null
    // A seller attempt counts unless one was counted less than SELLER_RETRY_SPACING_SECONDS before
    // it. Confirmation re-checks have their own spacing and limit, so each of them counts.
    const countSellerAttempt = (entry: Acc, spaced: boolean): void => {
      entry.lastAttemptAt = finishedAt ?? entry.lastAttemptAt
      if (spaced && finishedAt !== null && entry.countedAt !== null
        && finishedAt - entry.countedAt < retrySpacing) return
      entry.attempts += 1
      entry.countedAt = finishedAt ?? entry.countedAt
    }
    for (const summary of summaries) {
      if (summary.epoch !== epoch || summary.runId !== manifest.runId) continue
      for (const result of summary.results ?? []) {
        const entry = get(summary.model, result.peerId, manifest.runId)
        switchReport(entry, confirmationReportKey(result), result)
        // A confirmation's close call carried on to a later run is written into that run's summary again,
        // with the same audit ID: it is the same audit still waiting for its extra questions, not another
        // attempt (confirmation attempts are unspaced, so counting it again would use up their limit). Nor is
        // the result those questions then gave it.
        const carriedOn = result.confirmsDiff === true && (finalAuditVerdict(result) === null
          ? entry.countedAuditIds.has(result.auditId)
          : entry.pending?.result.auditId === result.auditId)
        // Blamed by its cause: an undecided confirmation of the auditor's own making counts on the auditor's side.
        if (blameReasonOf(result) && failureBlame(blameReasonOf(result)) === 'auditor') {
          entry.auditorAttempts += 1
          entry.lastAttemptAt = finishedAt ?? entry.lastAttemptAt
        } else if (carriedOn) {
          entry.lastAttemptAt = finishedAt ?? entry.lastAttemptAt
        } else countSellerAttempt(entry, result.confirmsDiff !== true)
        entry.countedAuditIds.add(result.auditId)
        if (finalAuditVerdict(result) === null) {
          entry.pending = { result, runId: manifest.runId }
          entry.last = 'pending'
        } else {
          entry.result = result
          entry.resultRunId = manifest.runId
          entry.pending = null
          entry.last = 'result'
        }
      }
      for (const failure of summary.failures ?? []) {
        if (failure.peerId.startsWith('model:')) continue
        const entry = get(summary.model, failure.peerId, manifest.runId)
        switchReport(entry, confirmationReportKey(failure), failure)
        if (failureBlame(failure.outcomeReason, failure.reason, failure.notStartedBy) === 'auditor') {
          entry.auditorAttempts += 1
          entry.lastAttemptAt = finishedAt ?? entry.lastAttemptAt
          // A confirmation's attempts have their own spacing and limit (as its results do): each one counts.
        } else countSellerAttempt(entry, confirmationReportKey(failure) === null)
        entry.failure = { entry: failure, runId: manifest.runId }
        entry.last = 'failure'
      }
      for (const skip of summary.skipped ?? []) {
        const entry = get(summary.model, skip.peerId, manifest.runId)
        switchReport(entry, confirmationReportKey(skip), skip)
        if (skip.source === 'runtime') {
          if (failureBlame(skip.outcomeReason, skip.reason) === 'auditor') {
            entry.auditorAttempts += 1
            entry.lastAttemptAt = finishedAt ?? entry.lastAttemptAt
          } else countSellerAttempt(entry, confirmationReportKey(skip) === null)
        }
        entry.skip = { entry: skip, runId: manifest.runId }
        entry.last = 'skip'
      }
    }
  }

  const cells = new Map<string, EpochCell>()
  for (const [key, entry] of acc) {
    let cell: Omit<EpochCell, 'action'>
    const base = {
      model: entry.model, peerId: entry.peerId, attempts: entry.attempts, auditorAttempts: entry.auditorAttempts,
      permanent: false, lastAttemptAt: entry.lastAttemptAt, skipCode: null,
      ...(entry.confirmationReport !== null ? { confirmationReport: entry.confirmationReport } : {}),
      ...(entry.agentId !== null ? { agentId: entry.agentId } : {}),
      ...(entry.service !== null ? { service: entry.service } : {}),
    }
    if (entry.pending) {
      // A close call newer than any submittable result: its extra questions decide the cell.
      cell = {
        ...base, runId: entry.pending.runId, state: 'pending_extension', blame: null,
        reason: entry.pending.result.extensionPending?.reason ?? null,
        result: null, pending: entry.pending.result,
      }
    } else if (entry.result) {
      const verdict = finalAuditVerdict(entry.result)!
      const state = verdict === 'SAME' ? 'same' : verdict === 'DIFF' ? 'diff' : 'undetermined'
      const reason = entry.result.outcomeReason ?? null
      const cause = blameReasonOf(entry.result)
      cell = {
        ...base, runId: entry.resultRunId!, state, result: entry.result,
        blame: state === 'undetermined' ? failureBlame(cause) : null,
        permanent: state === 'undetermined' && permanentAuditorFailure(cause),
        reason: reason?.summary ?? null,
      }
    } else if (entry.failure && (entry.last === 'failure' || !entry.skip)) {
      cell = {
        ...base, runId: entry.failure.runId, state: 'failed', result: null,
        blame: failureBlame(entry.failure.entry.outcomeReason, entry.failure.entry.reason, entry.failure.entry.notStartedBy),
        permanent: permanentAuditorFailure(entry.failure.entry.outcomeReason, entry.failure.entry.reason),
        reason: entry.failure.entry.reason,
        ...(entry.failure.entry.notStartedBy !== undefined ? { notStartedBy: entry.failure.entry.notStartedBy } : {}),
      }
    } else {
      const skip = entry.skip!
      cell = {
        ...base, runId: skip.runId, state: 'skipped', result: null, blame: null,
        reason: skip.entry.reason, skipCode: skip.entry.code,
      }
    }
    cells.set(key, { ...cell, action: epochCellAction(cell) })
  }
  return cells
}

async function readSummary(path: string): Promise<ModelAuditSummaryV1 | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as ModelAuditSummaryV1
    return parsed.kind === 'antseed-verifier-model-summary' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Every completed run of the epoch, merged into one state per (model, seller). `timing` is a dry run's
 * `verifier.testTiming`; without it, attempts are spaced as the rules say.
 */
export async function loadEpochState(evidenceDir: string, epoch: string, timing?: TestTimingConfig | null): Promise<EpochState> {
  const manifests = await epochRunManifests(evidenceDir, epoch)
  const runs: RunSummaries[] = []
  for (const manifest of manifests) {
    const summaries: ModelAuditSummaryV1[] = []
    for (const entry of manifest.models) {
      const summary = await readSummary(entry.summaryPath)
      if (summary) summaries.push(summary)
    }
    runs.push({ manifest, summaries })
  }
  const cells = mergeEpochRuns(epoch, runs, timing)
  const { ordinary, reports } = splitEpochRuns(epoch, runs, timing)
  const giveUps = await readRetryGiveUps(evidenceDir, epoch)
  // A give-up names the seller and its last attempt: it applies to whichever cell holds that attempt.
  applyRetryGiveUps(cells, giveUps)
  applyRetryGiveUps(ordinary, giveUps)
  applyRetryGiveUps(reports, giveUps, (key) => key.split('\u0000').slice(0, 2).join('\u0000'))
  return { epoch, manifests, cells, ordinaryCells: ordinary, reportCells: reports }
}

export interface EpochPlanCounts {
  done: number
  retryAuditor: number
  retrySeller: number
  /** Close calls waiting for their extra questions. */
  extend: number
  audit: number
}

export function countPlan(cells: Iterable<EpochCell>): EpochPlanCounts {
  const counts: EpochPlanCounts = { done: 0, retryAuditor: 0, retrySeller: 0, extend: 0, audit: 0 }
  for (const cell of cells) {
    if (cell.action === 'done') counts.done += 1
    else if (cell.action === 'extend') counts.extend += 1
    else if (cell.action === 'audit') counts.audit += 1
    else if (cell.blame === 'auditor') counts.retryAuditor += 1
    else counts.retrySeller += 1
  }
  return counts
}

export interface EpochModelRow {
  model: string
  same: number
  diff: number
  undetermined: number
  /** Close calls waiting for their extra questions. */
  closeCalls: number
  failed: number
  skipped: number
  left: number
}

/** Per-model totals of the merged epoch, for the end-of-run table. */
export function epochModelRows(cells: Iterable<EpochCell>, models?: readonly string[]): EpochModelRow[] {
  const rows = new Map<string, EpochModelRow>()
  const row = (model: string): EpochModelRow => {
    const key = model.toLowerCase()
    let entry = rows.get(key)
    if (!entry) {
      entry = { model, same: 0, diff: 0, undetermined: 0, closeCalls: 0, failed: 0, skipped: 0, left: 0 }
      rows.set(key, entry)
    }
    return entry
  }
  for (const model of models ?? []) row(model)
  for (const cell of cells) {
    const entry = row(cell.model)
    if (cell.state === 'same') entry.same += 1
    else if (cell.state === 'diff') entry.diff += 1
    else if (cell.state === 'undetermined') entry.undetermined += 1
    else if (cell.state === 'pending_extension') entry.closeCalls += 1
    else if (cell.state === 'failed') entry.failed += 1
    else entry.skipped += 1
    if (cell.action === 'retry' || cell.action === 'extend') entry.left += 1
  }
  return [...rows.values()].sort((left, right) => left.model.localeCompare(right.model))
}

/**
 * One manifest for `verifier submit` that covers the whole epoch: per model, the merged result for
 * each seller. Its summaries are written under `epochs/<epoch>/submission/<id>/`; the evidence
 * files they point to stay in their runs. The id changes whenever another run is added.
 */
/** The run id of an epoch's merged submission: one per set of runs (in completion order). */
export function epochSubmissionRunId(epoch: string, runIds: readonly string[]): string {
  return canonicalHashBytes32({ domain: 'antseed-verifier-epoch-submission-v1', epoch, runIds: [...runIds] })
}

export async function writeEpochSubmissionManifest(
  evidenceDir: string,
  state: EpochState,
): Promise<VerifierRunManifestV1> {
  const { epoch, manifests } = state
  if (manifests.length === 0) throw new Error(`no completed verifier run found for epoch ${epoch}; run \`antseed verifier run\` first`)
  const runId = epochSubmissionRunId(epoch, manifests.map((manifest) => manifest.runId))
  const directory = join(epochDirectory(evidenceDir, epoch), 'submission', safeServiceSlug(runId))
  const models: string[] = []
  for (const manifest of manifests) {
    for (const model of manifest.modelOrder) {
      if (!models.some((entry) => normalized(entry) === normalized(model))) models.push(model)
    }
  }
  const summaries = new Map<string, ModelAuditSummaryV1[]>()
  for (const manifest of manifests) {
    for (const entry of manifest.models) {
      const summary = await readSummary(entry.summaryPath)
      if (!summary || summary.runId !== manifest.runId || summary.epoch !== epoch) continue
      const list = summaries.get(normalized(summary.model)) ?? []
      list.push(summary)
      summaries.set(normalized(summary.model), list)
    }
  }
  const startedAt = manifests.map((manifest) => manifest.startedAt).sort()[0]!
  const completedAt = manifests.map((manifest) => manifest.completedAt).sort().at(-1)!
  const modelEntries: VerifierRunManifestV1['models'] = []
  const isHeld = (cell: EpochCell) => heldForConfirmationRecheck(confirmationCell(state, cell))
  for (const model of models) {
    const runSummaries = summaries.get(normalized(model)) ?? []
    const results: ModelVerificationTargetResult[] = []
    const failures: ModelVerificationFailure[] = []
    const skipped: ModelVerificationSkip[] = []
    for (const cell of state.cells.values()) {
      if (normalized(cell.model) !== normalized(model)) continue
      const peer = normalized(cell.peerId)
      if (cell.state === 'pending_extension') {
        const pending = latestBy(runSummaries, (summary) => summary.results, peer, (result) => finalAuditVerdict(result) === null)
        if (pending) results.push(pending)
      } else if (cell.result && (isHeld(cell) || cell.blame === 'auditor') && hasDecidedPart(cell.result)) {
        results.push({ ...cell.result, openPartHeld: true })
      } else if (isHeld(cell)) {
        // Not submitted yet: the seller is audited again for the DIFF waiting for this auditor's confirmation.
        const result = cell.result!
        failures.push({
          peerId: result.peerId,
          displayName: result.displayName,
          agentId: result.agentId,
          service: result.service,
          status: 'FAILED',
          reason: `held: UNDETERMINED (${cell.reason ?? 'audit failed'}) on a DIFF waiting for this auditor's confirmation; `
            + `audited again before it is submitted (attempt ${confirmationCell(state, cell).attempts} of ${CONFIRMATION_ATTEMPTS})`,
          ...(result.outcomeReason ? { outcomeReason: result.outcomeReason } : {}),
          // Still the report's: the hold keeps the report it answers.
          ...(result.confirming ? { confirming: result.confirming } : {}),
          ...(result.confirmingReportedAt !== undefined ? { confirmingReportedAt: result.confirmingReportedAt } : {}),
          confirmationHeld: true,
        })
      } else if (cell.result && cell.state === 'undetermined' && cell.blame === 'auditor') {
        // The auditor's own failure says nothing about the seller's model: never submitted.
        const result = cell.result
        failures.push({
          peerId: result.peerId,
          displayName: result.displayName,
          agentId: result.agentId,
          service: result.service,
          status: 'FAILED',
          reason: `not submitted: UNDETERMINED caused by this auditor (${cell.reason ?? 'audit failed'})`
            + (cell.action === 'retry'
              ? `; audited again (attempt ${cell.auditorAttempts} of ${AUDITOR_FAILURE_ATTEMPTS})`
              : cell.permanent ? '; not retried, since every attempt would fail the same way' : ''),
          ...(result.outcomeReason ? { outcomeReason: result.outcomeReason } : {}),
        })
      } else if (cell.result) {
        results.push(cell.result)
      } else if (cell.state === 'failed') {
        const failure = latestBy(runSummaries, (summary) => summary.failures, peer)
        if (failure) failures.push(failure)
      } else {
        const skip = latestBy(runSummaries, (summary) => summary.skipped, peer)
        if (skip) skipped.push(skip)
      }
    }
    // Each report's own decided result is offered too, after the seller's latest one: when the report waiting now is
    // not the one the latest result was made for, submit sends the one made for it (`model-audit.ts`), not nothing.
    for (const cell of state.reportCells?.values() ?? []) {
      if (normalized(cell.model) !== normalized(model) || !cell.result || finalAuditVerdict(cell.result) === null) continue
      const partly = cell.state === 'undetermined' && hasDecidedPart(cell.result)
      if (cell.state !== 'same' && cell.state !== 'diff' && !partly) continue
      if (results.some((result) => result.auditId === cell.result!.auditId)) continue
      results.push({ ...cell.result, offeredAsAlternate: true, ...(partly ? { openPartHeld: true as const } : {}) })
    }
    for (const failure of runSummaries.flatMap((summary) => summary.failures)) {
      if (failure.peerId.startsWith('model:') && results.length === 0) failures.push(failure)
    }
    const byPeer = <T extends { peerId: string }>(values: T[]): T[] => values.sort((a, b) => a.peerId.localeCompare(b.peerId))
    const summary: ModelAuditSummaryV1 = {
      version: 1,
      kind: 'antseed-verifier-model-summary',
      runId,
      epoch,
      model,
      startedAt,
      completedAt,
      results: byPeer(results),
      failures: byPeer(failures),
      skipped: byPeer(skipped),
      cost: addAuditCostSummaries(emptyAuditCostSummary(), ...runSummaries.map((entry) => entry.cost)),
    }
    const summaryPath = join(directory, `${safeServiceSlug(model)}.summary.json`)
    await writeJsonAtomic(summaryPath, summary)
    modelEntries.push({
      model,
      summaryPath,
      reportPath: '',
      resultCount: results.length,
      failureCount: failures.length,
      skippedCount: skipped.length,
      cost: summary.cost,
      reasonCounts: {},
    })
  }
  return {
    version: 1,
    kind: 'antseed-verifier-run-manifest',
    runId,
    state: 'completed',
    epoch,
    epochSource: manifests.every((manifest) => manifest.epochSource === 'onchain') ? 'onchain' : 'utc-day',
    epochStartedAt: manifests[0]!.epochStartedAt,
    epochEndsAt: manifests[0]!.epochEndsAt,
    startedAt,
    completedAt,
    summaryPath: join(directory, 'manifest.json'),
    modelOrder: models,
    models: modelEntries,
    failureCount: modelEntries.reduce((total, entry) => total + entry.failureCount, 0),
    // A dry run's shortened waits, the latest run's that had them, so its published evidence says so too.
    ...(testTimingOfRuns(manifests) ? { testTiming: testTimingOfRuns(manifests)! } : {}),
  }
}

/** The shortened waits (`verifier.testTiming`) of the latest of these runs that had them, or undefined. */
function testTimingOfRuns(manifests: readonly VerifierRunManifestV1[]): TestTimingConfig | undefined {
  return [...manifests].reverse().find((manifest) => manifest.testTiming !== undefined)?.testTiming
}

function latestBy<T extends { peerId: string }>(
  summaries: readonly ModelAuditSummaryV1[],
  pick: (summary: ModelAuditSummaryV1) => readonly T[] | undefined,
  peer: string,
  filter: (value: T) => boolean = () => true,
): T | null {
  for (let index = summaries.length - 1; index >= 0; index -= 1) {
    const found = (pick(summaries[index]!) ?? []).find((value) => normalized(value.peerId) === peer && filter(value))
    if (found) return found
  }
  return null
}
