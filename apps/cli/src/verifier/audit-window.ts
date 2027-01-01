import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DamagedFileError, readJsonIfExists, writeJsonAtomic } from './atomic-files.js'
import { epochDirectory } from './audit-artifacts.js'
import type { EpochCell, EpochState } from './epoch-plan.js'
import { FLIPS_WAITING_FOR_REFERENCE } from './methods/flips/flips.js'
import { epochCellKey } from './epoch-plan.js'
import { safeServiceSlug } from './slug.js'
import { normalized } from './utils.js'

/**
 * Audit windows: each auditor audits each of its models once per epoch. The first run of a model
 * in the epoch opens its window and fixes its sellers (the eligible ones it found); later runs only
 * finish those sellers: their retries (`SELLER_FAILURE_ATTEMPTS`, `AUDITOR_FAILURE_ATTEMPTS`, spaced
 * like before) and their close calls' extra questions. A seller that turns up later gets no result
 * this epoch, and one that stops listing the model, or that a run would now skip (priced above the
 * model's cap, under the reputation floor, without ResponseAuth), is given up once its retry is due
 * (`decideRetryGiveUps`), keeping its result. Once none of the window's sellers has anything left,
 * the window closes and `verifier submit` sends the model's results together; nothing is submitted while it is open, so
 * the epoch's questions are not published before every seller has been asked them.
 *
 * Confirmations of other auditors' DIFFs are not windowed: they are audited and submitted as before.
 */
export interface AuditWindowV1 {
  version: 1
  kind: 'antseed-verifier-audit-window'
  epoch: string
  model: string
  state: 'open' | 'closed'
  openedAt: string
  openedByRunId: string
  /** The sellers the window audits, fixed when it opens. */
  sellers: string[]
  closedAt?: string
  closeReason?: string
  /** Sellers whose retry was given up when the window closed (`RetryGiveUpV1`, also in the epoch's events). */
  givenUpSellers?: string[]
}

/** No window opens, and every open one closes, with less than this left in the epoch, so there is time to submit. */
export const MIN_SECONDS_FOR_ANOTHER_ROUND = 45 * 60

/** The buyer's peer list counts as fresh if it saw a peer this recently; it refreshes every 5 minutes. */
export const PEER_LIST_MAX_AGE_MS = 30 * 60_000

/** How long a buyer looks for sellers after its start before a window opens on what it found. */
export const BUYER_SETTLING_MS = 15 * 60_000

/** The longest a model's window waits for sellers, from the first run that could have opened it. */
export const WINDOW_WAIT_SECONDS = 3 * 60 * 60

/** With less than this left in the epoch no window waits, so that its audits and a `DIFF`'s confirmation still fit. */
const NO_WAIT_BEFORE_EPOCH_END_SECONDS = 24 * 60 * 60

/**
 * A window fixes its sellers when it opens, so one that opens before the buyer found them leaves sellers without an audit
 * for the whole epoch. It waits while the peer list is out of date, while the buyer has only just started, and while a
 * seller of the model with a verdict from this epoch or the last isn't in the list. A seller that left for good looks the
 * same as one not found yet, so the wait is bounded; then the window opens with the sellers there are. Returns why it
 * waits and until when (Unix seconds), or null to open it now; `expired` says that something was still missing.
 */
export async function auditWindowWait<P extends { lastSeen: number; onChainAgentId?: number | bigint | string | null }>(input: {
  evidenceDir: string
  epoch: string
  model: string
  epochEndsAt: number
  /** Unix seconds, the clock of `epochEndsAt`. */
  now: number
  buyer: { peers: readonly P[]; startedAt?: number | null }
  /** Whether a peer of the list offers the model, at whatever price. */
  offersModel: (peer: P) => boolean
  /** Agent ids of the model's sellers that the chain has a verdict on since the last epoch began. */
  knownSellers: () => Promise<Iterable<string>>
  /** This machine's clock in milliseconds, which the buyer's times are from. */
  nowMs?: number
}): Promise<{ reason: string; until: number; expired: boolean } | null> {
  const nowMs = input.nowMs ?? Date.now()
  const missing = async (): Promise<string | null> => {
    if (nowMs - Math.max(...input.buyer.peers.map((peer) => peer.lastSeen)) > PEER_LIST_MAX_AGE_MS) return 'the buyer\'s peer list is out of date'
    if (input.buyer.startedAt != null && nowMs - input.buyer.startedAt < BUYER_SETTLING_MS) return 'the buyer has only just started to look for sellers'
    let known: Set<string>
    try {
      known = new Set(await input.knownSellers())
    } catch {
      return 'the sellers audited last epoch can\'t be read from the chain'
    }
    const found = new Set(input.buyer.peers.filter(input.offersModel).map((peer) => String(peer.onChainAgentId)))
    const gone = [...known].filter((agentId) => !found.has(agentId)).length
    return gone > 0 ? `the buyer hasn't found ${gone} of the ${known.size} seller(s) audited since last epoch` : null
  }
  const reason = await missing()
  if (!reason) return null
  const path = join(epochDirectory(input.evidenceDir, input.epoch), 'windows', `${safeServiceSlug(input.model)}.waiting.json`)
  // Not readable: the wait starts again, once.
  let since = (await readJsonIfExists<{ since?: unknown }>(path).catch(() => null))?.since
  if (typeof since !== 'number' || since > input.now) {
    since = input.now
    await writeJsonAtomic(path, { version: 1, kind: 'antseed-verifier-audit-window-wait', epoch: input.epoch, model: input.model, since })
  }
  const until = Math.min(Number(since) + WINDOW_WAIT_SECONDS, input.epochEndsAt - NO_WAIT_BEFORE_EPOCH_END_SECONDS)
  return { reason, until, expired: input.now >= until }
}

export function auditWindowPath(evidenceDir: string, epoch: string, model: string): string {
  return join(epochDirectory(evidenceDir, epoch), 'windows', `${safeServiceSlug(model)}.json`)
}

export async function readAuditWindow(evidenceDir: string, epoch: string, model: string): Promise<AuditWindowV1 | null> {
  const path = auditWindowPath(evidenceDir, epoch, model)
  const damaged = () => new DamagedFileError(path, `the audit window of ${model}`, 'the next `antseed verifier run` opens it again; the model is not submitted before that')
  const value = await readJsonIfExists<AuditWindowV1>(path).catch((error: unknown) => { throw error instanceof SyntaxError ? damaged() : error })
  if (value === null) return null
  if (value.version !== 1 || value.kind !== 'antseed-verifier-audit-window' || value.epoch !== epoch
    || normalized(value.model) !== normalized(model) || !Array.isArray(value.sellers)) {
    throw damaged()
  }
  return value
}

export async function listAuditWindows(evidenceDir: string, epoch: string): Promise<AuditWindowV1[]> {
  let names: string[]
  try {
    names = await readdir(join(epochDirectory(evidenceDir, epoch), 'windows'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const windows: AuditWindowV1[] = []
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const value = await readJsonIfExists<AuditWindowV1>(join(epochDirectory(evidenceDir, epoch), 'windows', name)).catch((error: unknown) => {
      if (error instanceof SyntaxError) return null // `readAuditWindow` reports it, and a run opens it again.
      throw error
    })
    if (value?.kind === 'antseed-verifier-audit-window' && value.epoch === epoch) windows.push(value)
  }
  return windows
}

/** Opens the model's window with `sellers`; an existing window (open or closed) is kept as it is. */
export async function openAuditWindow(input: {
  evidenceDir: string
  epoch: string
  model: string
  runId: string
  sellers: readonly string[]
  now?: () => number
}): Promise<AuditWindowV1> {
  const existing = await readAuditWindow(input.evidenceDir, input.epoch, input.model)
  if (existing) return existing
  const window: AuditWindowV1 = {
    version: 1,
    kind: 'antseed-verifier-audit-window',
    epoch: input.epoch,
    model: input.model,
    state: 'open',
    openedAt: new Date(input.now?.() ?? Date.now()).toISOString(),
    openedByRunId: input.runId,
    sellers: [...new Set(input.sellers.map(normalizePeer))].sort(),
  }
  await writeJsonAtomic(auditWindowPath(input.evidenceDir, input.epoch, input.model), window)
  return window
}

/** Whether the window audits this seller. */
export function windowIncludesSeller(window: Pick<AuditWindowV1, 'sellers'>, peerId: string): boolean {
  return window.sellers.includes(normalizePeer(peerId))
}

/**
 * The window's sellers that still have something left: a retry or a close call's extra questions,
 * or no result yet while no run of the window has completed (its first run was interrupted). A
 * seller still without a result after a completed run was not reachable again, and is done.
 */
export function auditWindowSellersLeft(
  window: AuditWindowV1,
  state: Pick<EpochState, 'cells' | 'manifests'> & Partial<Pick<EpochState, 'ordinaryCells'>>,
  /** Cells (`epochCellKey`) that read done but are still to be audited again: a first look submit would refuse. */
  recovering?: ReadonlySet<string>,
): string[] {
  // Each seller's latest cell, as the planner reads it: a finished confirmation answers a first look still due a retry,
  // and a close call waiting for its extra questions holds the window. One exception: a confirmation that was not
  // started because its FLIPS reference was not whole (nothing was asked) holds nothing; the seller's first look counts.
  const cellOf = (peerId: string) => {
    const key = epochCellKey(window.model, peerId)
    const latest = state.cells.get(key)
    return latest && notStartedForReference(latest) ? state.ordinaryCells?.get(key) : latest
  }
  const completedRun = state.manifests.some((manifest) => (
    // The opening run started before its window: a model's build comes first.
    (manifest.runId === window.openedByRunId || Date.parse(manifest.startedAt) >= Date.parse(window.openedAt) - 1_000)
    && manifest.modelOrder.some((model) => normalized(model) === normalized(window.model))
  ))
  return window.sellers.filter((peerId) => {
    const cell = cellOf(peerId)
    if (!cell) return !completedRun
    return cell.action === 'retry' || cell.action === 'extend' || (recovering?.has(epochCellKey(window.model, peerId)) ?? false)
  })
}

/**
 * Closes every open window of the epoch whose sellers have nothing left, and, with less than
 * `MIN_SECONDS_FOR_ANOTHER_ROUND` left in the epoch, every open window. Returns the windows it closed.
 */
export async function closeFinishedAuditWindows(input: {
  evidenceDir: string
  epoch: string
  state: Pick<EpochState, 'cells' | 'manifests'> & Partial<Pick<EpochState, 'ordinaryCells'>>
  secondsLeftInEpoch: number
  now?: () => number
  /** First looks still to be recovered (`auditWindowSellersLeft`): their window stays open. */
  recovering?: ReadonlySet<string>
  /** Models in lower case a run is still working on: their windows stay as they are. */
  skipModels?: ReadonlySet<string>
}): Promise<AuditWindowV1[]> {
  const closed: AuditWindowV1[] = []
  for (const window of await listAuditWindows(input.evidenceDir, input.epoch)) {
    if (window.state !== 'open' || input.skipModels?.has(window.model.toLowerCase())) continue
    const left = auditWindowSellersLeft(window, input.state, input.recovering)
    const givenUp = window.sellers.filter((peerId) => input.state.cells.get(epochCellKey(window.model, peerId))?.givenUp)
    const reason = left.length === 0
      ? 'every seller of the window is finished'
        + (givenUp.length > 0 ? `; retry given up for ${givenUp.length} seller(s) that no longer offer the model` : '')
      : input.secondsLeftInEpoch < MIN_SECONDS_FOR_ANOTHER_ROUND
        ? `the epoch is nearly over; ${left.length} seller(s) left undecided`
        : null
    if (!reason) continue
    const next: AuditWindowV1 = {
      ...window,
      state: 'closed',
      closedAt: new Date(input.now?.() ?? Date.now()).toISOString(),
      closeReason: reason,
      ...(givenUp.length > 0 ? { givenUpSellers: givenUp } : {}),
    }
    await writeJsonAtomic(auditWindowPath(input.evidenceDir, input.epoch, window.model), next)
    closed.push(next)
  }
  return closed
}

function normalizePeer(peerId: string): string {
  return peerId.trim().replace(/^0x/i, '').toLowerCase()
}

/**
 * A confirmation not started because its FLIPS reference was not whole this run: the auditor's attempt, nothing asked.
 * Read from the mark a test leaves when it does not start an audit (`AuditNotStarted`), or, for a failure written
 * before that mark, from its text.
 */
export function notStartedForReference(cell: Pick<EpochCell, 'state' | 'blame' | 'reason' | 'notStartedBy'>): boolean {
  return cell.state === 'failed' && cell.blame === 'auditor'
    && (cell.notStartedBy !== undefined || (cell.reason ?? '').includes(FLIPS_WAITING_FOR_REFERENCE))
}
