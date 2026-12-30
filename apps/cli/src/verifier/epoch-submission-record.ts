import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { readJsonIfExists, writeJsonAtomic } from './atomic-files.js'
import { epochDirectory } from './audit-artifacts.js'
import { epochRunManifests } from './epoch-overview.js'
import { epochSubmissionRunId } from './epoch-plan.js'
import { modelAuditsDirectory, type PreparedRowDecisionV1 } from './model-audit.js'

/**
 * What `verifier submit` last left unsent in an epoch, so the next epoch can say when results of this
 * one never reached the chain. The contract only takes results in the epoch they were audited in, so
 * whatever is not sent by the epoch's end is lost. Before this record, the next submit only said
 * "Nothing to submit".
 *
 * Two things are kept: the runs a submit covered completely (everything sent or already on-chain,
 * nothing failed, nothing held back for later in the epoch), and what the latest submit left unsent.
 */
/** Why a submit did not send something: codes, so an alert can say it without the local text, which names the seller. */
const UNSENT_REASONS = {
  'window-open': 'held while its audit window was open',
  'confirmation-waiting': 'held for confirmations waiting to be audited again',
  'confirmation-reaudit': 'confirmation waiting to be audited again on new questions',
  'confirmation-hold': 'confirmation held',
  'confirmation-recheck': 'confirmation held for its re-check',
  'close-call-waiting': 'close call waiting for its extra questions',
  superseded: 'held: older than this auditor’s own report',
  'earlier-attempt': 'not sent: an earlier attempt was on-chain',
  'no-publication': 'not sent: its evidence was not published',
  changed: 'held for a new check',
  'run-in-progress': 'held while a verifier run was in progress',
  'not-mined': 'sent but not mined',
  'after-unmined': 'not sent after an unmined transaction',
  failed: 'failed to send',
} as const

export type UnsentReason = keyof typeof UNSENT_REASONS

export interface UnsentItem {
  model: string
  reason: UnsentReason
  /** What the operator reads on this host. It can name a seller, so it stays in the record and the local output. */
  detail: string
}

interface UnsentOutstanding {
  at: string
  items: string[]
  /** The model and reason of each item; absent in a record an earlier CLI wrote. */
  causes?: Array<Pick<UnsentItem, 'model' | 'reason'>>
}

interface SubmittedRunsV1 {
  version: 1
  epoch: string
  /** Runs whose results a complete submit covered. */
  runIds: string[]
  /** What the latest submit did not send (failed, held for a re-check, or held back for later in the epoch); absent once a submit sends everything. */
  outstanding?: UnsentOutstanding
  /** Set once the next epoch has warned, so the warning is printed once. */
  unsentReportedAt?: string
}

function recordPath(evidenceDir: string, epoch: string): string {
  return join(epochDirectory(evidenceDir, epoch), 'submission', 'submitted-runs.json')
}

/**
 * Records a submit of `runIds`. With nothing `outstanding` the runs are covered; otherwise the
 * submit's unsent items replace the previous ones and the runs are not covered.
 */
export async function recordSubmitOutcome(
  evidenceDir: string, epoch: string, runIds: readonly string[], outstanding: readonly UnsentItem[], now = new Date(),
): Promise<void> {
  const path = recordPath(evidenceDir, epoch)
  const current = await readJsonIfExists<SubmittedRunsV1>(path).catch(() => null)
  const covered = new Set(current?.runIds ?? [])
  if (outstanding.length === 0) for (const runId of runIds) covered.add(runId)
  const next: SubmittedRunsV1 = {
    version: 1,
    epoch,
    runIds: [...covered].sort(),
    ...(outstanding.length > 0 ? {
      outstanding: {
        at: now.toISOString(),
        items: outstanding.map(({ detail }) => detail),
        causes: outstanding.map(({ model, reason }) => ({ model, reason })),
      },
    } : {}),
    ...(current?.unsentReportedAt ? { unsentReportedAt: current.unsentReportedAt } : {}),
  }
  if (JSON.stringify(next) === JSON.stringify(current)) return
  await writeJsonAtomic(path, next)
}

/** `recordSubmitOutcome` with nothing outstanding. */
export async function recordSubmittedRuns(evidenceDir: string, epoch: string, runIds: readonly string[]): Promise<void> {
  await recordSubmitOutcome(evidenceDir, epoch, runIds, [])
}

export interface UnsentEpochRuns {
  epoch: string
  /** Completed runs of the epoch that no complete submit covered. */
  runIds: string[]
  lastCompletedAt: string | null
  /** What the epoch's latest submit left unsent, when it left something. */
  outstanding: UnsentOutstanding | null
}

/**
 * What of `epoch` may never have reached the chain, or null when everything was covered or it was
 * already reported. A data dir from a CLI that did not keep the record yet counts as covered when the
 * epoch's merged submission has a ledger with every model submitted.
 */
export async function unsentEpochRuns(evidenceDir: string, epoch: string): Promise<UnsentEpochRuns | null> {
  const manifests = await epochRunManifests(evidenceDir, epoch)
  if (manifests.length === 0) return null
  const record = await readJsonIfExists<SubmittedRunsV1>(recordPath(evidenceDir, epoch)).catch(() => null)
  if (record?.unsentReportedAt) return null
  const covered = new Set(record?.runIds ?? [])
  const missing = manifests.filter((manifest) => !covered.has(manifest.runId))
  const outstanding = record?.outstanding && record.outstanding.items.length > 0 ? record.outstanding : null
  if (missing.length === 0 && !outstanding) return null
  if (!record && await mergedSubmissionComplete(evidenceDir, epoch, manifests.map((manifest) => manifest.runId))) return null
  return {
    epoch,
    runIds: missing.map((manifest) => manifest.runId),
    lastCompletedAt: missing.at(-1)?.completedAt ?? null,
    outstanding,
  }
}

/** Marks the epoch as reported, so the warning is not repeated every watch tick. */
export async function markUnsentReported(evidenceDir: string, epoch: string, now = new Date()): Promise<void> {
  const path = recordPath(evidenceDir, epoch)
  const current = await readJsonIfExists<SubmittedRunsV1>(path).catch(() => null)
  await writeJsonAtomic(path, {
    ...current, version: 1, epoch, runIds: current?.runIds ?? [], unsentReportedAt: now.toISOString(),
  } satisfies SubmittedRunsV1)
}

/** What `verifier submit` prints in the next epoch about results of this one that never reached the chain. */
export function unsentEpochRunsMessage(unsent: UnsentEpochRuns): string {
  const parts = [`Epoch ${unsent.epoch} ended with results that may never have reached the chain, and those are lost: the contract only takes results in the epoch they were audited in.`]
  if (unsent.outstanding) {
    const shown = unsent.outstanding.items.slice(0, 5).join('; ')
    const more = unsent.outstanding.items.length > 5 ? `; and ${unsent.outstanding.items.length - 5} more` : ''
    parts.push(`Its last submit (${unsent.outstanding.at}) did not send: ${shown}${more}.`)
  }
  if (unsent.runIds.length > 0) {
    const runs = unsent.runIds.map((runId) => runId.slice(0, 10)).join(', ')
    parts.push(`${unsent.runIds.length} run(s) were not covered by a submit that sent everything (${runs}${unsent.lastCompletedAt ? `; the last finished ${unsent.lastCompletedAt}` : ''}).`)
  }
  parts.push('Keep `verifier watch` running through the end of an epoch, or run `verifier submit` before it ends. This is reported once.')
  return parts.join(' ')
}

/** The same in a few words for an alert, from model names, counts and reason codes only: the items' own text can name a seller. */
export function unsentEpochRunsSummary({ runIds, outstanding }: UnsentEpochRuns): string {
  if (!outstanding) return `${runIds.length} run(s) were never submitted in full`
  if (!outstanding.causes?.length) return `${outstanding.items.length} item(s) of its last submit were not sent`
  const counts = new Map<string, number>()
  for (const { model, reason } of outstanding.causes) {
    const line = `${model}: ${UNSENT_REASONS[reason] ?? 'not sent'}`
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  const lines = [...counts].map(([line, count]) => (count > 1 ? `${line} (${count})` : line))
  return `${lines.slice(0, 2).join('; ')}${lines.length > 2 ? `; and ${lines.length - 2} more` : ''}`
}

async function mergedSubmissionComplete(evidenceDir: string, epoch: string, runIds: readonly string[]): Promise<boolean> {
  const directory = modelAuditsDirectory(evidenceDir, epochSubmissionRunId(epoch, runIds))
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return false
  }
  for (const name of names) {
    if (!name.startsWith('ledger-') || !name.endsWith('.json')) continue
    const ledger = await readJsonIfExists<{ models?: Record<string, { status?: string }> }>(join(directory, name)).catch(() => null)
    const entries = Object.values(ledger?.models ?? {})
    if (entries.length > 0 && entries.every((entry) => entry.status === 'submitted')) return true
  }
  return false
}

/** The format of what a submit dry run prepared (`writeDryRunPrepared`). */
export const DRY_RUN_PREPARED_FORMAT = 'antseed-verifier-dry-run-prepared' as const

/** Where a submit dry run leaves what it prepared, beside the epoch's submission record. */
export function dryRunPreparedPath(evidenceDir: string, epoch: string): string {
  return join(epochDirectory(evidenceDir, epoch), 'submission', 'dry-run-prepared.json')
}

/**
 * What `verifier submit --dry-run` prepared, row by row, with the identity the real preparation uses and its decision
 * (prepared to send, held, superseded, excluded with a reason code, already on chain), for a dry-run report to read
 * instead of the printed lines. Codes only: no reason text, no URL. Written by the dry run only, never by a real
 * submit, and never published. `state` is `incomplete` while the dry run prepares (`markDryRunPreparing`), so a file
 * left by a dry run that failed never reads as current; `runIds` and `writtenAt` say which runs and when.
 */
export async function writeDryRunPrepared(evidenceDir: string, epoch: string, input: {
  runIds: readonly string[]
  decisions: readonly PreparedRowDecisionV1[]
  alreadyOnChain: ReadonlyArray<{ model: string; count: number }>
}, now = new Date()): Promise<string> {
  const path = dryRunPreparedPath(evidenceDir, epoch)
  await writeJsonAtomic(path, {
    format: DRY_RUN_PREPARED_FORMAT, version: 1, state: 'complete', epoch, writtenAt: now.toISOString(),
    runIds: [...input.runIds], rows: [...input.decisions], alreadyOnChain: [...input.alreadyOnChain],
  })
  return path
}

/**
 * Before a dry run prepares: the file is replaced by a marker that says it is not complete, so an older file never
 * passes for this dry run's. When the marker cannot be written, the older file is removed.
 */
export async function markDryRunPreparing(evidenceDir: string, epoch: string, runIds: readonly string[], now = new Date()): Promise<boolean> {
  const path = dryRunPreparedPath(evidenceDir, epoch)
  try {
    await writeJsonAtomic(path, { format: DRY_RUN_PREPARED_FORMAT, version: 1, state: 'incomplete', epoch, writtenAt: now.toISOString(), runIds: [...runIds], rows: [] })
    return true
  } catch {
    try {
      await rm(path, { force: true })
      return true
    } catch {
      // Neither marked nor removed: an older file is still there; the caller says so.
      return false
    }
  }
}
